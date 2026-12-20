import { existsSync, readFileSync } from "node:fs";
import { getWebSearchConfigPath } from "./utils.ts";
import { getRetrievalOnlyPolicy, isModelSearchProvider, retrievalOnlyError, retrievalOnlyExhaustedError } from "./retrieval-only.ts";
import { parseCustomSearchProviders, type CustomSearchProviderConfig } from "./custom-provider-config.ts";
import { OFFTOPIC_JUDGE_MODELS, type OffTopicJudgeModel } from "./offtopic-judge.ts";

export const RESOLVED_SEARCH_PROVIDERS = ["openai", "brave", "parallel", "parallel-mcp", "tinyfish", "searchinfinity", "querit", "tavily", "you", "firecrawl", "jina", "searxng", "degoog", "duckduckgo", "perplexity", "gemini", "kimi", "exa", "kagi", "ollama", "anysearch", "xai", "mistral", "valyu", "bocha", "baizhi", "zai", "keenable", "ceramic", "deepseek", "linkup", "ninerouter", "cloudflare", "tabstack"] as const;
// Former built-in providers. Naming one fails with a pointer to its custom-provider recipe
// instead of falling back to `auto`, unless customSearchProviders defines that name.
export const REMOVED_SEARCH_PROVIDERS = ["serper", "serpapi", "serply", "searchapi", "serpbase", "autom", "cloro", "xcrawl", "serpdive", "search1api", "outcrawl", "sofya", "specstream", "brightdata"] as const;

export type BuiltinSearchProvider = typeof RESOLVED_SEARCH_PROVIDERS[number];
/** A provider name defined under customSearchProviders in web-search.json. */
export type CustomSearchProvider = string & { readonly customSearchProvider: true };
export type ResolvedSearchProvider = BuiltinSearchProvider | CustomSearchProvider;
export type SearchProvider = "auto" | "all" | ResolvedSearchProvider;
export type SearchProviderSelection = SearchProvider | ResolvedSearchProvider[];
/** `customProviders` lists the allowed custom providers that have a credential source, in config order. */
export type ProviderAvailability = { all: boolean; customProviders?: string[] } & Record<BuiltinSearchProvider, boolean>;
export interface SearchRoutingConfig {
	providers: ResolvedSearchProvider[];
	useCurrentModel?: boolean;
	fallbackOn: Array<typeof VALID_ROUTING_KINDS[number]>;
	/** Total budget for one routed search across every candidate, in milliseconds. */
	timeoutMs?: number;
	/** Classifier that judges the "off-topic" fallback; required when fallbackOn lists it. */
	offTopicModel?: OffTopicJudgeModel;
}

const CONFIG_PATH = getWebSearchConfigPath();
// Explicit-only providers (Parallel MCP, degoog, DuckDuckGo, Kimi, AnySearch, xAI, Mistral, You.com, Valyu, Baizhi, Z.ai, Keenable, Ceramic, DeepSeek, Linkup, 9router, Cloudflare, Tabstack, and custom providers) are deliberately absent:
// `all` must never fan out to an opt-in or paid provider without the user asking for it.
export const ALL_SEARCH_PROVIDERS: BuiltinSearchProvider[] = ["searxng", "openai", "exa", "brave", "parallel", "tinyfish", "searchinfinity", "querit", "tavily", "firecrawl", "jina", "kagi", "ollama", "perplexity", "gemini", "bocha"];
const VALID_ROUTING_KINDS = ["transient", "quota", "network", "invalid-response", "unsupported", "empty", "domain-miss", "off-topic"] as const;
const MAX_ROUTING_TIMEOUT_MS = 600_000;

type SearchConfig = {
	searchProvider: SearchProviderSelection;
	searchProviderConfigured: boolean;
	searchRouting?: SearchRoutingConfig;
	searchModel?: string;
	allowedProviders?: ResolvedSearchProvider[];
	/** webSearch.allowedProviders as configured, before the retrieval-only policy narrowed it. */
	allowedBeforePolicy?: ResolvedSearchProvider[];
	customProviders: Map<string, CustomSearchProviderConfig>;
};

let cachedSearchConfig: SearchConfig | null = null;

export function getSearchConfig(): SearchConfig {
	if (cachedSearchConfig) return cachedSearchConfig;
	if (!existsSync(CONFIG_PATH)) {
		cachedSearchConfig = { searchProvider: "auto", searchProviderConfigured: false, customProviders: new Map() };
		return cachedSearchConfig;
	}

	const rawText = readFileSync(CONFIG_PATH, "utf-8");
	let raw: Record<string, unknown>;
	try {
		const parsed: unknown = JSON.parse(rawText);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("expected a JSON object");
		}
		raw = parsed as Record<string, unknown>;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`Failed to parse ${CONFIG_PATH}: ${message}`);
	}

	const searchModel = normalizeSearchModel(raw.searchModel);
	const customProviders = parseCustomSearchProviders(raw.customSearchProviders, RESOLVED_SEARCH_PROVIDERS, CONFIG_PATH);
	const webSearch = raw.webSearch;
	if (webSearch !== undefined && (!webSearch || typeof webSearch !== "object" || Array.isArray(webSearch))) {
		throw new Error(`webSearch in ${CONFIG_PATH} must be an object`);
	}
	let allowedProviders = webSearch && Object.hasOwn(webSearch, "allowedProviders")
		? normalizeResolvedProviderList((webSearch as Record<string, unknown>).allowedProviders, `webSearch.allowedProviders in ${CONFIG_PATH}`, customProviders)
		: undefined;
	const searchProviderConfigured = Object.hasOwn(raw, "searchProvider") || Object.hasOwn(raw, "provider");
	const searchProvider = normalizeSearchProviderSelection(raw.searchProvider ?? raw.provider, `provider in ${CONFIG_PATH}`, customProviders);
	let searchRouting = Object.hasOwn(raw, "searchRouting") ? normalizeSearchRouting(raw.searchRouting, customProviders) : undefined;
	const allowedBeforePolicy = allowedProviders;
	if (getRetrievalOnlyPolicy().enabled) {
		// A configured provider chooses where queries go, so naming a model is refused; lists are narrowed.
		for (const key of ["searchProvider", "provider"] as const) {
			if (Object.hasOwn(raw, key)) assertNoModelSearchProviders(normalizeSearchProviderSelection(raw[key], "provider", customProviders), `${key} in ${CONFIG_PATH}`);
		}
		if (allowedProviders) allowedProviders = withoutModelProviders(allowedProviders);
		if (searchRouting) searchRouting = { ...searchRouting, providers: withoutModelProviders(searchRouting.providers) };
	}
	if (allowedProviders) {
		if (Object.hasOwn(raw, "searchProvider")) {
			assertSearchProviderSelectionAllowed(normalizeSearchProviderSelection(raw.searchProvider, "provider", customProviders), `searchProvider in ${CONFIG_PATH}`, allowedProviders);
		}
		if (Object.hasOwn(raw, "provider")) {
			assertSearchProviderSelectionAllowed(normalizeSearchProviderSelection(raw.provider, "provider", customProviders), `provider in ${CONFIG_PATH}`, allowedProviders);
		}
		if (searchRouting) assertSearchProviderSelectionAllowed(searchRouting.providers, `searchRouting.providers in ${CONFIG_PATH}`, allowedProviders);
	}
	cachedSearchConfig = {
		searchProvider,
		searchProviderConfigured,
		...(searchRouting ? { searchRouting } : {}),
		...(searchModel ? { searchModel } : {}),
		...(allowedProviders ? { allowedProviders } : {}),
		...(allowedBeforePolicy ? { allowedBeforePolicy } : {}),
		customProviders,
	};
	return cachedSearchConfig;
}

function normalizeSearchRouting(value: unknown, customProviders: ReadonlyMap<string, unknown>): SearchRoutingConfig {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`searchRouting in ${CONFIG_PATH} must be an object`);
	}
	const raw = value as Record<string, unknown>;
	const providers = normalizeResolvedProviderList(raw.providers, `searchRouting.providers in ${CONFIG_PATH}`, customProviders);
	const useCurrentModel = raw.useCurrentModel;
	if (useCurrentModel !== undefined && typeof useCurrentModel !== "boolean") {
		throw new Error(`searchRouting.useCurrentModel in ${CONFIG_PATH} must be a boolean`);
	}
	if (!Array.isArray(raw.fallbackOn) || raw.fallbackOn.length === 0) {
		throw new Error(`searchRouting.fallbackOn in ${CONFIG_PATH} must be a non-empty array`);
	}
	const fallbackOn: SearchRoutingConfig["fallbackOn"] = [];
	for (const kind of raw.fallbackOn) {
		if (typeof kind !== "string" || !VALID_ROUTING_KINDS.includes(kind as typeof VALID_ROUTING_KINDS[number])) {
			throw new Error(`searchRouting.fallbackOn in ${CONFIG_PATH} may only contain transient, quota, network, invalid-response, unsupported, empty, domain-miss, or off-topic`);
		}
		if (!fallbackOn.includes(kind as SearchRoutingConfig["fallbackOn"][number])) {
			fallbackOn.push(kind as SearchRoutingConfig["fallbackOn"][number]);
		}
	}
	const timeoutMs = raw.timeoutMs;
	if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_ROUTING_TIMEOUT_MS)) {
		throw new Error(`searchRouting.timeoutMs in ${CONFIG_PATH} must be an integer from 1 through ${MAX_ROUTING_TIMEOUT_MS}`);
	}
	const offTopicModel = raw.offTopicModel;
	if (offTopicModel !== undefined && (typeof offTopicModel !== "string" || !Object.hasOwn(OFFTOPIC_JUDGE_MODELS, offTopicModel))) {
		throw new Error(`searchRouting.offTopicModel in ${CONFIG_PATH} must be one of ${Object.keys(OFFTOPIC_JUDGE_MODELS).join(", ")}`);
	}
	if (fallbackOn.includes("off-topic") && offTopicModel === undefined) {
		throw new Error(`searchRouting.fallbackOn in ${CONFIG_PATH} lists off-topic, which needs searchRouting.offTopicModel`);
	}
	return {
		providers,
		...(useCurrentModel !== undefined ? { useCurrentModel: useCurrentModel as boolean } : {}),
		fallbackOn,
		...(timeoutMs !== undefined ? { timeoutMs } : {}),
		...(offTopicModel !== undefined ? { offTopicModel: offTopicModel as OffTopicJudgeModel } : {}),
	};
}

export function getConfiguredSearchRouting(): SearchRoutingConfig | undefined {
	const config = getSearchConfig();
	return config.searchProviderConfigured ? undefined : config.searchRouting;
}

function normalizeSearchModel(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim();
	return normalized.length > 0 ? normalized : undefined;
}

// Built-in names are checked first so a call naming one never needs to read the config file.
// A removed name throws instead of returning undefined, so no caller can quietly route it to `auto`.
function knownProvider(name: string, customProviders?: ReadonlyMap<string, unknown>, label?: string): ResolvedSearchProvider | undefined {
	if (RESOLVED_SEARCH_PROVIDERS.includes(name as BuiltinSearchProvider)) return name as BuiltinSearchProvider;
	if ((customProviders ?? getSearchConfig().customProviders).has(name)) return name as CustomSearchProvider;
	const removed = removedSearchProviderMessage(name);
	if (removed) throw new Error(label ? `${label}: ${removed}` : removed);
	return undefined;
}

export function removedSearchProviderMessage(name: string): string | undefined {
	if (!REMOVED_SEARCH_PROVIDERS.includes(name as typeof REMOVED_SEARCH_PROVIDERS[number])) return undefined;
	const unlocker = name === "brightdata" ? " Bright Data Web Unlocker page fetches still work." : "";
	return `${name} was removed as a built-in provider. Add it as a custom provider: see https://github.com/nicobailon/pi-web-access/blob/main/docs/custom-providers.md#${name}${unlocker}`;
}

export function normalizeResolvedProviderList(value: unknown, label: string, customProviders?: ReadonlyMap<string, unknown>): ResolvedSearchProvider[] {
	if (!Array.isArray(value) || value.length === 0) {
		throw new Error(`${label} must be a non-empty array`);
	}
	const providers: ResolvedSearchProvider[] = [];
	for (const provider of value) {
		const normalized = knownProvider(typeof provider === "string" ? provider.trim().toLowerCase() : "", customProviders, label);
		if (normalized === undefined) {
			throw new Error(`${label} contains an invalid provider: ${String(provider)}`);
		}
		if (providers.includes(normalized)) {
			throw new Error(`${label} must not contain duplicates: ${normalized}`);
		}
		providers.push(normalized);
	}
	return providers;
}

export function assertSearchProviderSelectionAllowed(
	selection: SearchProviderSelection,
	label = "provider",
	allowedProviders = getSearchConfig().allowedProviders,
): void {
	assertNoModelSearchProviders(selection);
	if (!allowedProviders) return;
	const requested = Array.isArray(selection)
		? selection
		: selection === "auto" || selection === "all" ? [] : [selection];
	const disabled = requested.filter(provider => !allowedProviders.includes(provider));
	if (disabled.length > 0) {
		throw new Error(`${label} ${disabled.length === 1 ? `references disabled provider "${disabled[0]}"` : `references disabled providers: ${disabled.join(", ")}`}; allowed by webSearch.allowedProviders: ${allowedProviders.join(", ")}`);
	}
}

export function getAllowedSearchProviders(): readonly ResolvedSearchProvider[] {
	const config = getSearchConfig();
	const providers = config.allowedProviders ?? [...RESOLVED_SEARCH_PROVIDERS, ...config.customProviders.keys() as Iterable<CustomSearchProvider>];
	return getRetrievalOnlyPolicy().enabled ? providers.filter(provider => !isModelSearchProvider(provider)) : providers;
}

function assertNoModelSearchProviders(selection: SearchProviderSelection, origin?: string): void {
	const policy = getRetrievalOnlyPolicy();
	if (!policy.enabled) return;
	const blocked = (Array.isArray(selection) ? selection : [selection]).filter(isModelSearchProvider);
	if (blocked.length === 0) return;
	throw retrievalOnlyError(`Search provider ${JSON.stringify(blocked[0])}${origin ? ` set by ${origin}` : ""}`, policy);
}

/** The candidates that config allows but the retrieval-only policy keeps out. */
export function modelProvidersSkippedByPolicy(candidates: readonly ResolvedSearchProvider[]): ResolvedSearchProvider[] {
	if (!getRetrievalOnlyPolicy().enabled) return [];
	const config = getSearchConfig();
	const configured: readonly ResolvedSearchProvider[] = config.allowedBeforePolicy ?? RESOLVED_SEARCH_PROVIDERS;
	return candidates.filter(provider => isModelSearchProvider(provider) && configured.includes(provider));
}

function withoutModelProviders(providers: ResolvedSearchProvider[]): ResolvedSearchProvider[] {
	const kept = providers.filter(provider => !isModelSearchProvider(provider));
	if (kept.length === 0) throw retrievalOnlyExhaustedError("search", providers);
	return kept;
}

export function getCustomSearchProviderNames(): string[] {
	return [...getSearchConfig().customProviders.keys()];
}

export function normalizeSearchProviderSelection(value: unknown, label = "provider", customProviders?: ReadonlyMap<string, unknown>): SearchProviderSelection {
	if (Array.isArray(value)) return normalizeResolvedProviderList(value, label, customProviders);
	const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
	if (normalized === "auto" || normalized === "all") return normalized;
	return knownProvider(normalized, customProviders, label) ?? "auto";
}

/** Strict parser for tool-call `provider` arguments; config values keep the lenient normalizer. */
export function parseProviderArgument(value: unknown): SearchProviderSelection | undefined {
	if (value === undefined) return undefined;
	if (Array.isArray(value)) return normalizeResolvedProviderList(value, "provider");
	const unknown = (name: string) => new Error(`Unknown search provider "${name}". Use auto, all, or one or more comma-separated names: ${getAllowedSearchProviders().join(", ")}`);
	if (typeof value !== "string") throw unknown(String(value));
	const normalized = value.trim().toLowerCase();
	if (normalized === "") return undefined;
	let names: string[];
	if (normalized.startsWith("[")) {
		let parsed: unknown[];
		try {
			parsed = JSON.parse(normalized);
		} catch {
			throw new Error("provider must be a provider name or comma-separated names; the given value is not valid JSON");
		}
		names = parsed.map(entry => String(entry).trim());
	} else {
		names = normalized.split(",").map(name => name.trim()).filter(Boolean);
		if (names.length < 2) {
			if (names[0] === "auto" || names[0] === "all") return names[0];
			const single = knownProvider(names[0] ?? "");
			if (single === undefined) throw unknown(names[0] ?? value);
			return single;
		}
	}
	if (names.some(name => name === "auto" || name === "all")) {
		throw new Error('"auto" and "all" cannot be combined with provider names');
	}
	const invalid = names.find(name => knownProvider(name) === undefined);
	if (invalid !== undefined) throw unknown(invalid);
	return normalizeResolvedProviderList(names, "provider");
}
