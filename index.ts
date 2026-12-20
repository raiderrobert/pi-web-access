import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component, KeyId } from "@earendil-works/pi-tui";
import { Type, type TOptional, type TString, type TUnsafe } from "typebox";
export type { ProviderAvailability } from "./gemini-search.ts";
import { parseStringifiedArrays } from "./tool-arguments.ts";
import { registerWebToolActivation } from "./tool-activation.ts";
import { showUpgradeNotice } from "./upgrade-notice.ts";
import { registerCuratorRunLifecycle } from "./curator-run.ts";
import { getRetrievalOnlyPolicy, RETRIEVAL_ONLY_DESCRIPTION_SUFFIX } from "./retrieval-only.ts";
import { getAllowedSearchProviders, RESOLVED_SEARCH_PROVIDERS, type SearchProvider } from "./search-config.ts";
import { DEFAULT_TOOL_NAMES, getMaxInlineContentChars, isToolEnabled, resolveFetchModeConfig, storedContentSourceNames, WEB_SEARCH_CONFIG_PATH, type FetchMode, type ToolNames, type WebSearchConfig } from "./web-config.ts";
import { loadConfigForExtensionInit } from "./extension-config.ts";
export { getSummaryGenerationDeadlineMs, getSummaryInstructions, resolveCuratorDefaultProvider } from "./extension-config.ts";
export type CuratorProvider = SearchProvider;

// Match pi-ai's StringEnum without loading its compat barrel during registration.
function StringEnum<T extends string[]>(values: T, options?: { description?: string; default?: T[number] }) {
	return Type.Unsafe<T[number]>({
		type: "string",
		enum: values,
		...(options?.description && { description: options.description }),
		...(options?.default && { default: options.default }),
	});
}

let loadedRuntime: typeof import("./runtime.ts") | undefined;
let renderers: typeof import("./renderers.ts") | undefined;

function pendingRender(context: { invalidate(): void }): Component {
	void import("./renderers.ts").then(module => {
		renderers = module;
		context.invalidate();
	}).catch(error => console.error("Failed to load web tool renderers:", error));
	return { render: () => [], invalidate() {} };
}

// structuredContent shapes that codemode scripts receive (web-tool-contract.ts),
// on success and on isError results.
const nullableString = (description: string) => Type.Union([Type.String(), Type.Null()], { description });
const webSearchOutputSchema = Type.Object({
	responseId: Type.String({ description: "Id of the stored search results" }),
	fetchId: nullableString("Stored page content id when includeContent fetched or started fetching content, else null"),
	queries: Type.Array(Type.Object({
		query: Type.String(),
		answer: Type.String({ description: "Provider answer text, empty when the provider returned only results" }),
		error: nullableString("Why this query failed, null on success"),
		provider: Type.Optional(Type.String()),
		providers: Type.Optional(Type.Array(Type.String())),
		results: Type.Array(Type.Object({ title: Type.String(), url: Type.String(), snippet: Type.String() })),
	})),
});
const fetchContentOutputSchema = Type.Object({
	responseId: nullableString("Id of the stored content, null when nothing was stored"),
	urls: Type.Array(Type.Object({
		url: Type.String(),
		title: Type.String(),
		content: Type.String({ description: "Full extracted content, not limited by the inline character cap" }),
		error: nullableString("Why this URL failed, null on success"),
		mimeType: Type.Optional(Type.String()),
		status: Type.Optional(Type.Number()),
		duration: Type.Optional(Type.Number()),
		extraction: Type.Optional(Type.Union([
			Type.Object({
				fields: Type.Record(Type.String(), Type.Object({
					status: Type.Union([Type.Literal("extracted"), Type.Literal("uncertain"), Type.Literal("null")], { description: "null means not on the page" }),
					value: Type.Optional(Type.Unknown({ description: "Typed value when extracted" })),
					guess: Type.Optional(Type.Unknown({ description: "Unconfirmed value when uncertain" })),
					confidence: Type.Optional(Type.Number()),
					line: Type.Optional(Type.String({ description: "Page line the text or number value was found on" })),
					notFound: Type.Optional(Type.Boolean({ description: "Uncertain because the text is not on the page" })),
				})),
				cut: Type.Boolean({ description: "Only the first part of the page was read" }),
			}),
			Type.Object({ error: Type.String({ description: "Why extraction failed for this fetched page" }) }),
		], { description: "Extract mode only, for each fetched URL" })),
	})),
});

const TOOL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const DEFAULT_SHORTCUTS = { curate: "ctrl+shift+s", activity: "ctrl+shift+w" } satisfies Record<string, KeyId>;
const FETCH_MODE_DESCRIPTIONS: Record<FetchMode, string> = {
	readable: "main text as markdown",
	raw: "exact text body, direct HTTP only; no video or clone options",
	answer: "answer a prompt from fetched content only; no auth",
	extract: "read typed values named in fields; no auth",
};

function isCommandEnabled(config: WebSearchConfig, name: "websearch" | "curator" | "search" | "google-account"): boolean {
	return config.commands?.[name]?.enabled !== false;
}

function resolveToolNames(config: WebSearchConfig): ToolNames {
	if (config.toolNames !== undefined && (!config.toolNames || typeof config.toolNames !== "object" || Array.isArray(config.toolNames))) {
		throw new Error(`toolNames in ${WEB_SEARCH_CONFIG_PATH} must be an object`);
	}
	const names = { ...DEFAULT_TOOL_NAMES };
	for (const key of Object.keys(DEFAULT_TOOL_NAMES) as Array<keyof ToolNames>) {
		const value = config.toolNames?.[key];
		if (value === undefined) continue;
		if (typeof value !== "string") throw new Error(`toolNames.${key} in ${WEB_SEARCH_CONFIG_PATH} must be a string`);
		const trimmed = value.trim();
		if (!TOOL_NAME_PATTERN.test(trimmed)) {
			throw new Error(`toolNames.${key} in ${WEB_SEARCH_CONFIG_PATH} must start with a letter and contain only letters, numbers, underscores, or hyphens`);
		}
		names[key] = trimmed;
	}
	const registeredKeys = (Object.keys(DEFAULT_TOOL_NAMES) as Array<keyof ToolNames>)
		.filter(key => isToolEnabled(config, key));
	const seen = new Map<string, keyof ToolNames>();
	for (const key of registeredKeys) {
		const name = names[key];
		if (name === "web_enable") throw new Error(`toolNames.${key} in ${WEB_SEARCH_CONFIG_PATH} uses reserved loader name web_enable`);
		const previous = seen.get(name);
		if (previous) throw new Error(`toolNames.${key} duplicates toolNames.${previous} in ${WEB_SEARCH_CONFIG_PATH}`);
		seen.set(name, key);
	}
	return names;
}

export default function (pi: ExtensionAPI) {
	const initConfig = loadConfigForExtensionInit();
	// Fixes the process-wide policy, so definitions and every later check agree. Outside
	// loadConfigForExtensionInit, which logs config errors instead of throwing: a bad policy value
	// must stop the extension. An unparseable config leaves {} here (env only); every model route
	// re-reads that config and fails while it stays broken, and a fixed config applies on restart.
	const retrievalOnly = getRetrievalOnlyPolicy(initConfig);
	const retrievalOnlySuffix = retrievalOnly.enabled ? RETRIEVAL_ONLY_DESCRIPTION_SUFFIX : "";
	const fetchModeConfig = resolveFetchModeConfig(initConfig);
	const toolActivation = initConfig.toolActivation ?? "auto";
	if (toolActivation !== "auto" && toolActivation !== "dynamic" && toolActivation !== "eager" && toolActivation !== "none") {
		throw new Error(`toolActivation in ${WEB_SEARCH_CONFIG_PATH} must be "auto", "dynamic", "eager", or "none"`);
	}
	const toolExposure = initConfig.toolExposure ?? "direct";
	if (toolExposure !== "direct" && toolExposure !== "deferred") {
		throw new Error(`toolExposure in ${WEB_SEARCH_CONFIG_PATH} must be "direct" or "deferred"`);
	}
	if (toolExposure === "deferred" && toolActivation === "eager") {
		throw new Error(`toolExposure "deferred" in ${WEB_SEARCH_CONFIG_PATH} cannot be combined with toolActivation "eager"`);
	}
	if (toolActivation === "none" && toolExposure !== "deferred") {
		throw new Error(`toolActivation "none" in ${WEB_SEARCH_CONFIG_PATH} requires toolExposure "deferred"`);
	}
	const allowedSearchProviders = initConfig.webSearch?.allowedProviders === undefined ? RESOLVED_SEARCH_PROVIDERS : getAllowedSearchProviders();
	const modelProviders = retrievalOnly.enabled ? [] : allowedSearchProviders.filter(provider => provider === "openai" || provider === "xai" || provider === "mistral" || provider === "gemini");
	// Depends on config only, never on credentials, so definitions stay byte-stable across environments.
	const providerDescription = `auto, all, a name, or comma-separated names; omit for the configured default.${initConfig.webSearch?.allowedProviders === undefined ? "" : ` Allowed: ${allowedSearchProviders.join(", ")}.`}`;
	const curatorRunState = registerCuratorRunLifecycle(pi);
	const toolNames = resolveToolNames(initConfig);
	const webSearchEnabled = isToolEnabled(initConfig, "webSearch");
	const sourceCheckEnabled = isToolEnabled(initConfig, "sourceCheck");
	const fetchContentEnabled = isToolEnabled(initConfig, "fetchContent");
	const getSearchContentEnabled = isToolEnabled(initConfig, "getSearchContent");
	const coreSettings = {
		toolNames,
		enabledTools: {
			webSearch: webSearchEnabled,
			sourceCheck: sourceCheckEnabled,
			fetchContent: fetchContentEnabled,
			getSearchContent: getSearchContentEnabled,
		},
		maxInlineContentChars: getMaxInlineContentChars(initConfig),
		fetchModes: fetchModeConfig,
	};
	const storedContentSources = storedContentSourceNames(coreSettings);
	const fetchContentStorageNote = getSearchContentEnabled
		? `Full content is stored for retrieval with ${toolNames.getSearchContent}.`
		: "Full content is stored, but the retrieval tool is not registered.";
	const fetchModeDescription = fetchModeConfig.allowedModes
		.map(mode => `${mode}${mode === fetchModeConfig.defaultMode ? " (default)" : ""}: ${FETCH_MODE_DESCRIPTIONS[mode]}`)
		.join("; ");
	const curateKey = initConfig.shortcuts?.curate || DEFAULT_SHORTCUTS.curate;
	const activityKey = initConfig.shortcuts?.activity || DEFAULT_SHORTCUTS.activity;
	const googleAccountCommand = isCommandEnabled(initConfig, "google-account") ? "/google-account" : undefined;

	type Runtime = ReturnType<typeof import("./runtime.ts").createRuntime>;
	let runtime: Runtime | undefined;
	let loading: Promise<Runtime> | undefined;
	let session: ExtensionContext | undefined;

	function activate(): Promise<Runtime> {
		return loading ??= import("./runtime.ts").then(module => {
			loadedRuntime = module;
			const instance = module.createRuntime(pi, coreSettings, curatorRunState, nestedSearchCallIds, googleAccountCommand, curateKey);
			if (session) instance.startSession(session);
			runtime = instance;
			return instance;
		}).catch(error => {
			loading = undefined;
			throw error;
		});
	}

	pi.registerShortcut(curateKey, {
		description: "Review search results",
		handler: async ctx => (await activate()).curate(ctx),
	});

	pi.registerShortcut(activityKey, {
		description: "Toggle web search activity",
		handler: async ctx => (await activate()).activity(ctx),
	});

	// web_search calls a tool made, such as a codemode script, reach the tool_call
	// handlers before execute with parentToolCallId set; execute consumes the id.
	// Ids of calls a later handler blocked are dropped when the session changes.
	const nestedSearchCallIds = new Set<string>();
	if (webSearchEnabled) pi.on("tool_call", (event) => {
		if (event.parentToolCallId && event.toolName === toolNames.webSearch) nestedSearchCallIds.add(event.toolCallId);
	});

	async function startSession(ctx: ExtensionContext) {
		nestedSearchCallIds.clear();
		session = ctx;
		if (runtime) runtime.startSession(ctx);
		else if (loadedRuntime?.hasLiveSessions() && ctx.sessionManager.getBranch().some(entry => entry.type === "custom" && entry.customType === "web-search-results")) {
			await activate();
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		await startSession(ctx);
		void showUpgradeNotice(ctx).catch((error) => console.error("Failed to show the pi-web-access upgrade notice:", error));
	});
	pi.on("session_tree", async (_event, ctx) => { await startSession(ctx); });

	pi.on("session_shutdown", () => {
		nestedSearchCallIds.clear();
		session = undefined;
		runtime?.shutdown();
	});

	if (webSearchEnabled) pi.registerTool({
		name: toolNames.webSearch,
		label: "Web Search",
		prepareArguments: (args) => parseStringifiedArrays(args, ["queries", "domainFilter"]) as never,
		description:
			`Search the web for sources or answers.${getSearchContentEnabled ? ` Full results are stored for ${toolNames.getSearchContent} by responseId.` : ""} Prefer 2-4 varied queries.${retrievalOnlySuffix}`,
		promptSnippet:
			"Web research. Prefer {queries:[...]} with 2-4 varied angles; omit provider unless overriding the default.",
		parameters: Type.Object({
			queries: Type.Optional(Type.Array(Type.String(), { description: "Preferred; up to 3 run at once; vary the angle" })),
			query: Type.Optional(Type.String()),
			objective: Type.Optional(Type.String({ description: "Goal; Exa API, Parallel" })),
			numResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Default 5" })),
			includeContent: Type.Optional(Type.Boolean({ description: "Also fetch full page content" })),
			recencyFilter: Type.Optional(StringEnum(["day", "week", "month", "year"])),
			domainFilter: Type.Optional(Type.Array(Type.String(), { description: "Prefix - to exclude" })),
			category: Type.Optional(Type.String({ description: "Exa only, e.g. news" })),
			...(modelProviders.length > 0 ? { model: Type.Optional(Type.String({ description: `Model ID; needs provider ${modelProviders.join(", ")}` })) } : {}) as { model: TOptional<TString> },
			provider: Type.Optional(Type.String({ description: providerDescription })),
			// Both non-default workflows write a summary with a model, so the policy leaves nothing to choose.
			...(retrievalOnly.enabled ? {} : {
				workflow: Type.Optional(
					StringEnum(["none", "summary-review", "auto-summary"], {
						description: "Default none; summary-review opens the curator",
					}),
				),
			}) as { workflow: TOptional<TUnsafe<"none" | "summary-review" | "auto-summary">> },
			proxy: Type.Optional(Type.String({ description: "Proxy URL; omit by default; \"\" forces direct" })),
		}),
		outputSchema: webSearchOutputSchema,
		exposure: toolExposure,

		async execute(callId, params, signal, onUpdate, ctx) {
			return (await activate()).webSearch(callId, params, signal, onUpdate, ctx);
		},

		renderCall(args, theme, context) {
			if (!renderers) return pendingRender(context);
			return renderers.searchCall(args, theme);
		},

		renderResult(result, options, theme, context) {
			if (!renderers) return pendingRender(context);
			return renderers.searchResult(result, options, theme, curateKey);
		},
	});

	if (sourceCheckEnabled) pi.registerTool({
		name: toolNames.sourceCheck,
		label: "Source Check",
		description: "Gather cited web passages about a claim for manual review.",
		promptSnippet: "Gather source evidence with passage citations for a claim.",
		parameters: Type.Object({
			claim: Type.String({ description: "Assertion to check" }),
			queries: Type.Optional(Type.Array(Type.String(), { description: "Default: the claim" })),
			numResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Default 5" })),
			fetchContent: Type.Optional(Type.Boolean({ description: "Fetch top 5 pages for exact passages" })),
			recencyFilter: Type.Optional(StringEnum(["day", "week", "month", "year"])),
			domainFilter: Type.Optional(Type.Array(Type.String(), { description: "Prefix - to exclude" })),
			provider: Type.Optional(Type.String({ description: providerDescription })),
			proxy: Type.Optional(Type.String({ description: "Proxy URL; omit by default; \"\" forces direct" })),
		}),
		exposure: toolExposure,
		async execute(_callId, params, signal, _onUpdate, ctx) {
			return (await activate()).sourceCheck(params, signal, ctx);
		},
	});

	if (fetchContentEnabled) pi.registerTool({
		name: toolNames.fetchContent,
		label: "Fetch Content",
		description: `Fetch web pages, PDFs, GitHub repos, images, YouTube and local video, as the mode allows. ${fetchContentStorageNote}${retrievalOnlySuffix}`,
		promptSnippet:
			`Use to fetch URL content, direct images, GitHub repos, and videos.${fetchModeConfig.allowedModes.includes("extract") ? ' For specific values (a price, version, date or limit), use mode "extract" with fields instead of reading the whole page.' : ""}`,
		parameters: Type.Object({
			url: Type.Optional(Type.String()),
			urls: Type.Optional(Type.Array(Type.String())),
			forceClone: Type.Optional(Type.Boolean({ description: "Clone GitHub repos over the size limit" })),
			// prompt and model only steer model routes (answer mode, video analysis), which the policy closes.
			...(retrievalOnly.enabled ? {} : {
				prompt: Type.Optional(Type.String({
					description: fetchModeConfig.allowedModes.includes("answer")
						? "Question for video analysis or answer mode"
						: "Question for video analysis",
				})),
			}) as { prompt: TOptional<TString> },
			mode: Type.Optional(StringEnum(fetchModeConfig.allowedModes, {
				description: `${fetchModeDescription}.`,
			})),
			...(fetchModeConfig.allowedModes.includes("answer") ? {
				answerModel: Type.Optional(Type.String({
					description: "provider/model-id for answer mode",
				})),
			} : {}),
			...(fetchModeConfig.allowedModes.includes("extract") ? {
				fields: Type.Optional(Type.Record(Type.String(), Type.String(), {
					description: "For extract: name → \"type\" or \"type: what to find\"; types: text, number, integer, date, time, datetime, duration[.unit], list[.number|.date]",
				})),
			} : {}),
			timestamp: Type.Optional(Type.String({
				description: "Video frame time ('1:23:45') or range ('23:41-25:00'); needs ffmpeg",
			})),
			frames: Type.Optional(Type.Integer({
				minimum: 1,
				maximum: 12,
				description: "Frames over a range, 5s apart from one time, or over the video",
			})),
			...(retrievalOnly.enabled ? {} : { model: Type.Optional(Type.String({ description: "Gemini model for video analysis" })) }) as { model: TOptional<TString> },
			auth: Type.Optional(Type.Union([Type.String(), Type.Boolean()], {
				description: "authFetch profile name, or true for the only one",
			})),
			proxy: Type.Optional(Type.String({ description: "Proxy URL; omit by default; \"\" forces direct" })),
			redirects: Type.Optional(StringEnum(["same-origin"], {
				description: "Refuse cross-origin redirects",
			})),
		}),
		outputSchema: fetchContentOutputSchema,
		exposure: toolExposure,

		async execute(_toolCallId, params, signal, onUpdate, ctx): Promise<AgentToolResult<Record<string, unknown>>> {
			return (await activate()).fetchContent(params, signal, onUpdate, ctx);
		},

		renderCall(args, theme, context) {
			if (!renderers) return pendingRender(context);
			return renderers.fetchCall(args, theme);
		},

		renderResult(result, options, theme, context) {
			if (!renderers) return pendingRender(context);
			return renderers.fetchResult(result, options, theme, getSearchContentEnabled);
		},
	});

	if (getSearchContentEnabled) {
		const maxInlineContentChars = getMaxInlineContentChars(initConfig);
		pi.registerTool({
		name: toolNames.getSearchContent,
		label: "Get Search Content",
		description: `Page through or search stored content from ${storedContentSources} by responseId.`,
		promptSnippet:
			`Use after ${storedContentSources} to read stored content; findText finds passages without paging.`,
		parameters: Type.Object({
			responseId: Type.String(),
			query: Type.Optional(Type.String()),
			queryIndex: Type.Optional(Type.Integer({ minimum: 0 })),
			url: Type.Optional(Type.String()),
			urlIndex: Type.Optional(Type.Integer({ minimum: 0 })),
			offset: Type.Optional(Type.Integer({ minimum: 0 })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: maxInlineContentChars, description: `Characters to return (max ${maxInlineContentChars})` })),
			findText: Type.Optional(Type.Union([
				Type.String({ minLength: 1, maxLength: 500 }),
				Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { maxItems: 10 }),
			], { description: "Find passages instead of paging" })),
			findMode: Type.Optional(StringEnum(["exact", "case-insensitive", "fuzzy"])),
		}),
		exposure: toolExposure,

		async execute(_toolCallId, rawParams): Promise<AgentToolResult<Record<string, unknown>>> {
			return (await activate()).getSearchContent(rawParams);
		},

		renderCall(args, theme, context) {
			if (!renderers) return pendingRender(context);
			return renderers.storedCall(args, theme);
		},

		renderResult(result, options, theme, context) {
			if (!renderers) return pendingRender(context);
			return renderers.storedResult(result, options, theme);
		},
	});
	}

	// Deferred tools are never declared on registration, so web_enable must stay the model's route
	// to them: auto's eager path would leave a session with neither the tools nor the loader.
	// "none" skips it on purpose: codemode scripts and tool_search still reach deferred tools.
	if (toolActivation !== "eager" && toolActivation !== "none") registerWebToolActivation(pi, [
		...(webSearchEnabled ? [{ name: toolNames.webSearch, capability: "search" as const }] : []),
		...(sourceCheckEnabled ? [{ name: toolNames.sourceCheck, capability: "source-check" as const }] : []),
		...(fetchContentEnabled ? [{ name: toolNames.fetchContent, capability: "fetch" as const }] : []),
		...(getSearchContentEnabled ? [{ name: toolNames.getSearchContent, capability: "stored-content" as const }] : []),
	], toolExposure === "deferred" ? "dynamic" : toolActivation, activate);

	if (isCommandEnabled(initConfig, "websearch")) pi.registerCommand("websearch", {
		description: "Open web search curator",
		handler: async (args, ctx) => (await activate()).websearchCommand(args, ctx),
	});

	if (isCommandEnabled(initConfig, "curator")) pi.registerCommand("curator", {
		description: "Toggle or configure the search curator workflow",
		handler: async (args, ctx) => (await activate()).curatorCommand(args, ctx),
	});

	if (googleAccountCommand) pi.registerCommand("google-account", {
		description: "Show the active Google account for Gemini Web, or turn its browser cookie access on or off",
		handler: async (args, ctx) => (await activate()).googleAccountCommand(args, ctx),
	});

	if (isCommandEnabled(initConfig, "search")) pi.registerCommand("search", {
		description: "Browse stored web search results",
		handler: async (args, ctx) => (await activate()).searchCommand(args, ctx),
	});
}
