import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import type { WebSearchConfig } from "./web-config.ts";

let cachedWebSearchConfigDir: string | undefined;

export function getWebSearchConfigDir(): string {
	if (cachedWebSearchConfigDir) return cachedWebSearchConfigDir;

	const explicitDir = process.env.PI_CODING_AGENT_DIR;
	if (explicitDir) return cachedWebSearchConfigDir = explicitDir;

	const xdgConfigHome = process.env.XDG_CONFIG_HOME;
	if (xdgConfigHome) {
		const xdgDir = join(xdgConfigHome, "pi");
		if (existsSync(join(xdgDir, "web-search.json"))) return cachedWebSearchConfigDir = xdgDir;

		const legacyDir = join(homedir(), ".pi");
		if (existsSync(join(legacyDir, "web-search.json"))) return cachedWebSearchConfigDir = legacyDir;
		return cachedWebSearchConfigDir = xdgDir;
	}
	const agentDir = join(homedir(), ".pi", "agent");
	if (existsSync(join(agentDir, "web-search.json"))) return cachedWebSearchConfigDir = agentDir;

	const legacyDir = join(homedir(), ".pi");
	if (existsSync(join(legacyDir, "web-search.json"))) return cachedWebSearchConfigDir = legacyDir;

	return cachedWebSearchConfigDir = agentDir;
}

export function getWebSearchConfigPath(): string {
	return join(getWebSearchConfigDir(), "web-search.json");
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

export function isToolEnabled(config: WebSearchConfig, key: keyof ToolNames): boolean {
	const override = config.tools?.[key]?.enabled;
	if (typeof override === "boolean") return override;
	return key !== "webSearch" && key !== "sourceCheck" || config.webSearch?.enabled !== false;
}

const TOOL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export function resolveToolNames(config: WebSearchConfig): ToolNames {
	const path = getWebSearchConfigPath();
	if (config.toolNames !== undefined && (!config.toolNames || typeof config.toolNames !== "object" || Array.isArray(config.toolNames))) {
		throw new Error(`toolNames in ${path} must be an object`);
	}
	const names = { ...DEFAULT_TOOL_NAMES };
	for (const key of Object.keys(DEFAULT_TOOL_NAMES) as Array<keyof ToolNames>) {
		const value = config.toolNames?.[key];
		if (value === undefined) continue;
		if (typeof value !== "string") throw new Error(`toolNames.${key} in ${path} must be a string`);
		const trimmed = value.trim();
		if (!TOOL_NAME_PATTERN.test(trimmed)) {
			throw new Error(`toolNames.${key} in ${path} must start with a letter and contain only letters, numbers, underscores, or hyphens`);
		}
		names[key] = trimmed;
	}
	const registeredKeys = (Object.keys(DEFAULT_TOOL_NAMES) as Array<keyof ToolNames>)
		.filter(key => isToolEnabled(config, key));
	const seen = new Map<string, keyof ToolNames>();
	for (const key of registeredKeys) {
		const name = names[key];
		if (name === "web_enable") throw new Error(`toolNames.${key} in ${path} uses reserved loader name web_enable`);
		const previous = seen.get(name);
		if (previous) throw new Error(`toolNames.${key} duplicates toolNames.${previous} in ${path}`);
		seen.set(name, key);
	}
	return names;
}

export type WebCapability = "search" | "source-check" | "fetch" | "stored-content";

export interface WebActivationTool {
	name: string;
	capability: WebCapability;
}

export const LOADER_NAME = "web_enable";
const CAPABILITY_LABELS: Record<WebCapability, string> = {
	search: "web search",
	"source-check": "source checking",
	fetch: "content fetching",
	"stored-content": "stored-result retrieval",
};

export function activationTools(config: WebSearchConfig, names: ToolNames): WebActivationTool[] {
	const capabilities: Record<keyof ToolNames, WebCapability> = {
		webSearch: "search", sourceCheck: "source-check", fetchContent: "fetch", getSearchContent: "stored-content",
	};
	return (Object.keys(capabilities) as Array<keyof ToolNames>)
		.filter(key => isToolEnabled(config, key))
		.map(key => ({ name: names[key], capability: capabilities[key] }));
}

export function registerLoader(pi: ExtensionAPI, tools: readonly WebActivationTool[], execute: ToolDefinition["execute"]) {
	const capabilities = tools.map(tool => CAPABILITY_LABELS[tool.capability]).join(", ");
	pi.registerTool({
		name: LOADER_NAME,
		label: "Enable Web Access",
		description: "Enable configured pi-web-access tools for web research and content retrieval. Does not search or fetch. Enabled tools are available on the next model request; disabled capabilities remain unavailable.",
		promptSnippet: `If tools for ${capabilities} are not already available, call web_enable first whenever current, external, or linked information could help; the tools appear on the next model request.`,
		parameters: { type: "object", properties: {}, additionalProperties: false },
		execute,
	});
}

export const DEFAULT_SHORTCUTS = { curate: "ctrl+shift+s", activity: "ctrl+shift+w" } satisfies Record<string, KeyId>;

export function isCommandEnabled(config: WebSearchConfig, name: "websearch" | "curator" | "search" | "google-account"): boolean {
	return config.commands?.[name]?.enabled !== false;
}

export function registerInteractions(pi: ExtensionAPI, initConfig: WebSearchConfig, activate: () => Promise<ReturnType<typeof import("./runtime.ts").createRuntime>>) {
	const curateKey = initConfig.shortcuts?.curate || DEFAULT_SHORTCUTS.curate;
	const activityKey = initConfig.shortcuts?.activity || DEFAULT_SHORTCUTS.activity;

	pi.registerShortcut(curateKey, {
		description: "Review search results",
		handler: async ctx => (await activate()).curate(ctx),
	});

	pi.registerShortcut(activityKey, {
		description: "Toggle web search activity",
		handler: async ctx => (await activate()).activity(ctx),
	});

	if (isCommandEnabled(initConfig, "websearch")) pi.registerCommand("websearch", {
		description: "Open web search curator",
		handler: async (args, ctx) => (await activate()).websearchCommand(args, ctx),
	});

	if (isCommandEnabled(initConfig, "curator")) pi.registerCommand("curator", {
		description: "Toggle or configure the search curator workflow",
		handler: async (args, ctx) => (await activate()).curatorCommand(args, ctx),
	});

	if (isCommandEnabled(initConfig, "google-account")) pi.registerCommand("google-account", {
		description: "Show the active Google account for Gemini Web, or turn its browser cookie access on or off",
		handler: async (args, ctx) => (await activate()).googleAccountCommand(args, ctx),
	});

	if (isCommandEnabled(initConfig, "search")) pi.registerCommand("search", {
		description: "Browse stored web search results",
		handler: async (args, ctx) => (await activate()).searchCommand(args, ctx),
	});
}
