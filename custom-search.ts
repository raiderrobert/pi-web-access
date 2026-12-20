import { hasCredentialSource } from "./credential-source.ts";
import {
	readPath,
	resolveCustomProviderKey,
	sendCustomProviderRequest,
} from "./custom-provider-request.ts";
import { applyDomainFilter } from "./domain-filter-normalization.ts";
import type { SearchOptions, SearchResponse } from "./perplexity.ts";
import { formatSearchResultsAsAnswer } from "./search-answer-formatting.ts";
import { normalizeSearchResultCount } from "./search-result-count-normalization.ts";

import type { CustomSearchProviderConfig } from "./custom-provider-config.ts";
export { parseCustomSearchProviders, type CustomSearchProviderConfig } from "./custom-provider-config.ts";
const SEARCH_TIMEOUT_MS = 60_000;

export function isCustomSearchProviderAvailable(name: string, config: CustomSearchProviderConfig): boolean {
	return config.apiKey === undefined || hasCredentialSource({ provider: name, configuredValue: config.apiKey });
}

// Recency has no generic request form, so `recencyFilter` is not applied; domain filters are applied to the returned URLs.
export async function searchWithCustomProvider(
	name: string,
	config: CustomSearchProviderConfig,
	query: string,
	options: SearchOptions = {},
): Promise<SearchResponse> {
	const apiKey = await resolveCustomProviderKey(name, "customSearchProviders", config, options.signal);
	const numResults = normalizeSearchResultCount(options.numResults);
	// Domain filters run on the returned URLs, so ask for a few extra results.
	const count = options.domainFilter?.length ? Math.min(20, numResults + 5) : numResults;
	const data = await sendCustomProviderRequest(name, config, {
		placeholders: { query, count },
		apiKey,
		timeoutMs: SEARCH_TIMEOUT_MS,
		activity: { type: "api", query },
		signal: options.signal,
	});
	// SERP APIs often omit the results array when nothing matched.
	const entries = readPath(data, config.results) ?? [];
	if (!Array.isArray(entries)) {
		throw new Error(`${name} API returned invalid response: expected an array at ${config.results ? `"${config.results}"` : "the top level"}`);
	}
	const mapped: SearchResponse["results"] = [];
	for (const entry of entries) {
		const title = readPath(entry, config.fields.title);
		const link = readPath(entry, config.fields.url);
		if (typeof title !== "string" || !title.trim() || typeof link !== "string") continue;
		const parsed = URL.parse(link.trim());
		if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) continue;
		const snippet = config.fields.snippet === undefined ? undefined : readPath(entry, config.fields.snippet);
		mapped.push({ title: title.trim(), url: parsed.href, snippet: typeof snippet === "string" ? snippet.trim() : "" });
	}
	const results = applyDomainFilter(mapped, options.domainFilter).slice(0, numResults);
	return { answer: formatSearchResultsAsAnswer(results), results };
}
