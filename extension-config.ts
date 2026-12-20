import { loadConfig, type WebSearchConfig } from "./web-config.ts";
import { ALL_SEARCH_PROVIDERS, getAllowedSearchProviders, getConfiguredSearchRouting, type BuiltinSearchProvider, type ProviderAvailability, type ResolvedSearchProvider, type SearchProvider, type SearchProviderSelection } from "./search-config.ts";
import { isCurrentModelHostedSearchEligible, isOpenAISubscriptionModelSelected } from "./model-eligibility.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const SUMMARY_GENERATION_DEADLINE_MS = 30_000;
const MAX_SUMMARY_GENERATION_DEADLINE_MS = 600_000;

export function loadConfigForExtensionInit(): WebSearchConfig {
	try {
		return loadConfig();
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.error(`[pi-web-access] ${message}`);
		return {};
	}
}

export function getSummaryGenerationDeadlineMs(): number {
	const value = loadConfig().summaryGenerationDeadlineMs;
	if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
		return SUMMARY_GENERATION_DEADLINE_MS;
	}
	return Math.min(value, MAX_SUMMARY_GENERATION_DEADLINE_MS);
}

export function getSummaryInstructions(): string | undefined {
	const value = loadConfig().summaryInstructions;
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function shouldPreferOpenAI(options: { numResults?: number; recencyFilter?: string } | undefined, preferOpenAICodexDefault: boolean): boolean {
	if (options?.recencyFilter) return false;
	if (typeof options?.numResults === "number" && Number.isFinite(options.numResults) && Math.floor(options.numResults) !== 5) {
		return false;
	}
	return preferOpenAICodexDefault;
}

export function resolveCuratorDefaultProvider(
	provider: SearchProviderSelection,
	available: ProviderAvailability,
	ctx?: Parameters<typeof isOpenAISubscriptionModelSelected>[0],
	options?: { numResults?: number; recencyFilter?: string },
): SearchProvider {
	return resolveProvider(provider, available, options, isOpenAISubscriptionModelSelected(ctx), ctx);
}

function firstAvailableProvider(available: ProviderAvailability, preferOpenAI: boolean, fallback: ResolvedSearchProvider): ResolvedSearchProvider | "auto" {
	if (available.searxng) return "searxng";
	if (preferOpenAI && available.openai) return "openai";
	if (available.exa) return "exa";
	for (const provider of ALL_SEARCH_PROVIDERS) {
		if (provider === "ollama" && available.bocha) return "bocha";
		if (available[provider]) return provider;
	}
	const allowed = getAllowedSearchProviders();
	return allowed.includes(fallback) ? fallback : "auto";
}

function resolveProvider(
	provider: SearchProviderSelection,
	available: ProviderAvailability,
	options?: { numResults?: number; recencyFilter?: string },
	preferOpenAICodexDefault = false,
	ctx?: Pick<ExtensionContext, "model">,
): SearchProvider {
	if (Array.isArray(provider)) return "all";
	const preferOpenAI = shouldPreferOpenAI(options, preferOpenAICodexDefault);

	if (provider === "auto") {
		const routing = getConfiguredSearchRouting();
		if (routing) {
			for (const candidate of routing.providers) {
				if (candidate === "openai" && routing.useCurrentModel === true && !isCurrentModelHostedSearchEligible(ctx)) continue;
				if (available[candidate as BuiltinSearchProvider] || available.customProviders?.includes(candidate)) return candidate;
			}
			return routing.providers.find(candidate => candidate !== "openai" || routing.useCurrentModel !== true || isCurrentModelHostedSearchEligible(ctx)) ?? routing.providers[0];
		}
		return firstAvailableProvider(available, preferOpenAI, "exa");
	}
	if (provider === "all") {
		return available.all ? "all" : firstAvailableProvider(available, preferOpenAI, "exa");
	}
	if (ALL_SEARCH_PROVIDERS.includes(provider as BuiltinSearchProvider) && !available[provider as BuiltinSearchProvider]) {
		return firstAvailableProvider(available, provider === "openai" ? false : preferOpenAI, provider);
	}
	return provider;
}
