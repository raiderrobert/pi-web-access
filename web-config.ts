import { existsSync, readFileSync } from "node:fs";
import type { KeyId } from "@earendil-works/pi-tui";
import { getWebSearchConfigPath } from "./utils.ts";
import { getRetrievalOnlyPolicy, retrievalOnlyExhaustedError } from "./retrieval-only.ts";
import type { WebToolCoreSettings } from "./web-tool-core.ts";

export const WEB_SEARCH_CONFIG_PATH = getWebSearchConfigPath();

export interface WebSearchConfig {
	anysearchApiKey?: unknown;
	brightdataApiKey?: unknown;
	kagiApiKey?: unknown;
	ollamaApiKey?: unknown;
	youApiKey?: unknown;
	baizhiApiKey?: unknown;
	zaiApiKey?: unknown;
	tinyfishApiKey?: unknown;
	valyuApiKey?: unknown;
	keenableApiKey?: unknown;
	ceramicApiKey?: unknown;
	linkupApiKey?: unknown;
	linkupDepth?: unknown;
	ninerouterBaseUrl?: unknown;
	ninerouterApiKey?: unknown;
	ninerouterProvider?: unknown;
	cloudflareAccountId?: unknown;
	cloudflareGatewayId?: unknown;
	cloudflareSearchProvider?: unknown;
	tabstackBaseUrl?: unknown;
	tabstackApiKey?: unknown;
	tabstackResearchMode?: unknown;
	deepseekApiKey?: unknown;
	degoogBaseUrl?: unknown;
	degoogApiKey?: unknown;
	degoogEngines?: unknown;
	degoogHeaders?: unknown;
	xaiApiKey?: unknown;
	provider?: unknown;
	searchProvider?: unknown;
	workflow?: string;
	curatorTimeoutSeconds?: unknown;
	autoOpenBrowser?: unknown;
	curatorRemote?: unknown;
	summaryModel?: string;
	queryRewriteModel?: string;
	summaryGenerationDeadlineMs?: unknown;
	summaryInstructions?: unknown;
	maxInlineContentChars?: unknown;
	retrievalOnly?: unknown;
	fetch?: {
		defaultMode?: unknown;
		allowedModes?: unknown;
	};
	webSearch?: {
		enabled?: boolean;
		allowedProviders?: unknown;
	};
	tools?: Partial<Record<keyof ToolNames, { enabled?: boolean }>>;
	toolActivation?: unknown;
	toolExposure?: unknown;
	commands?: Partial<Record<"websearch" | "curator" | "search" | "google-account", { enabled?: boolean }>>;
	toolNames?: Partial<ToolNames>;
	shortcuts?: {
		curate?: KeyId;
		activity?: KeyId;
	};
	ssrf?: {
		/** CIDR ranges exempted from the SSRF guard (e.g. fake-IP proxy ranges). */
		allowRanges?: string[];
		/** Skip local hostname DNS preflight when an HTTP(S)_PROXY env var applies. */
		trustEnvProxy?: boolean;
	};
	allowBrowserCookies?: unknown;
	browserCookies?: unknown;
}

export function parseConfigRoot(raw: string): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`Failed to parse ${WEB_SEARCH_CONFIG_PATH}: ${message}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`Invalid config in ${WEB_SEARCH_CONFIG_PATH}: expected a JSON object`);
	}
	return parsed as Record<string, unknown>;
}

export function loadConfig(): WebSearchConfig {
	if (!existsSync(WEB_SEARCH_CONFIG_PATH)) return {};
	return parseConfigRoot(readFileSync(WEB_SEARCH_CONFIG_PATH, "utf-8")) as WebSearchConfig;
}

export type ToolNames = {
	webSearch: string;
	sourceCheck: string;
	fetchContent: string;
	getSearchContent: string;
};

export const DEFAULT_TOOL_NAMES: ToolNames = {
	webSearch: "web_search",
	sourceCheck: "source_check",
	fetchContent: "fetch_content",
	getSearchContent: "get_search_content",
};
const FETCH_MODES = ["readable", "raw", "answer", "extract"] as const;
export type FetchMode = typeof FETCH_MODES[number];
export type FetchModeConfig = { defaultMode: FetchMode; allowedModes: FetchMode[] };
// Extract sends page text to Cloudflare, so it is offered only when fetch.allowedModes lists it.
const DEFAULT_FETCH_MODES: FetchMode[] = ["readable", "raw", "answer"];
// Answer and extract send page content to a model.
export const MODEL_FETCH_MODES: readonly FetchMode[] = ["answer", "extract"];

export function resolveFetchModeConfig(config: WebSearchConfig): FetchModeConfig {
	const configuredModes = config.fetch?.allowedModes ?? DEFAULT_FETCH_MODES;
	if (!Array.isArray(configuredModes) || configuredModes.length === 0 || configuredModes.some(mode => !FETCH_MODES.includes(mode as FetchMode))) {
		throw new Error(`fetch.allowedModes in ${WEB_SEARCH_CONFIG_PATH} must be a non-empty array containing only "readable", "raw", "answer", or "extract"`);
	}
	let allowedModes = configuredModes as FetchMode[];
	const duplicateMode = allowedModes.find((mode, index) => allowedModes.indexOf(mode) !== index);
	if (duplicateMode) {
		throw new Error(`fetch.allowedModes in ${WEB_SEARCH_CONFIG_PATH} must not contain duplicates: "${duplicateMode}"`);
	}
	let defaultMode = config.fetch?.defaultMode ?? "readable";
	const policy = getRetrievalOnlyPolicy(config);
	if (policy.enabled) {
		const retrievalModes = allowedModes.filter(mode => !MODEL_FETCH_MODES.includes(mode));
		if (retrievalModes.length === 0) throw retrievalOnlyExhaustedError("fetch mode", allowedModes, policy);
		// A model default only adds processing on top of the fetch, so it falls back instead of failing.
		if (MODEL_FETCH_MODES.includes(defaultMode as FetchMode)) defaultMode = retrievalModes.includes("readable") ? "readable" : retrievalModes[0];
		allowedModes = retrievalModes;
	}
	if (defaultMode === "extract") {
		throw new Error(`fetch.defaultMode in ${WEB_SEARCH_CONFIG_PATH} cannot be "extract", because extract needs fields on each call`);
	}
	if (!allowedModes.includes(defaultMode as FetchMode)) {
		throw new Error(`fetch.defaultMode in ${WEB_SEARCH_CONFIG_PATH} must be one of fetch.allowedModes`);
	}
	return { defaultMode: defaultMode as FetchMode, allowedModes };
}

export function isToolEnabled(config: WebSearchConfig, key: keyof ToolNames): boolean {
	const override = config.tools?.[key]?.enabled;
	if (typeof override === "boolean") return override;
	return key !== "webSearch" && key !== "sourceCheck" || config.webSearch?.enabled !== false;
}

function joinToolNames(names: string[]): string {
	if (names.length === 0) return "stored content";
	if (names.length === 1) return names[0];
	if (names.length === 2) return `${names[0]} or ${names[1]}`;
	return `${names.slice(0, -1).join(", ")}, or ${names[names.length - 1]}`;
}

export function normalizeQueryList(queryList: unknown[]): string[] {
	const normalized: string[] = [];
	for (const query of queryList) {
		if (typeof query !== "string") continue;
		const trimmed = query.trim();
		if (trimmed.length > 0) normalized.push(trimmed);
	}
	return normalized;
}

// Some local models serialize a multi-query list into the single-string `query`
// field as a JSON array (query: "[\"a\", \"b\"]") instead of using the
// `queries` parameter. Forwarding that raw string verbatim makes every backend
// search for the literal array text and return zero results, with no signal to
// the model that its argument shape was wrong. Expand a string that parses as a
// JSON array of strings so each element is searched independently.
export function expandQueryString(query: unknown): string[] {
	if (typeof query !== "string") return [];
	const trimmed = query.trim();
	if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			// Only expand an unambiguously string-only array. Mixed or non-string
			// arrays are kept as the literal query so we never silently drop
			// members or collapse them into an empty search.
			if (Array.isArray(parsed) && parsed.every((entry): entry is string => typeof entry === "string")) {
				return parsed
					.map((entry) => entry.trim())
					.filter((entry) => entry.length > 0);
			}
		} catch {
			// Not JSON — treat as a literal query string.
		}
	}
	return [query];
}
const DEFAULT_MAX_INLINE_CONTENT_CHARS = 30_000;
const MIN_INLINE_CONTENT_CHARS = 1_000;
const MAX_INLINE_CONTENT_CHARS = 200_000;

export function getMaxInlineContentChars(config = loadConfig()): number {
	const value = config.maxInlineContentChars;
	if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < MIN_INLINE_CONTENT_CHARS) {
		return DEFAULT_MAX_INLINE_CONTENT_CHARS;
	}
	return Math.min(value, MAX_INLINE_CONTENT_CHARS);
}

export function storedContentSourceNames(settings: WebToolCoreSettings): string {
	return joinToolNames([
		...(settings.enabledTools.webSearch ? [settings.toolNames.webSearch] : []),
		...(settings.enabledTools.sourceCheck ? [settings.toolNames.sourceCheck] : []),
		...(settings.enabledTools.fetchContent ? [settings.toolNames.fetchContent] : []),
	]);
}
