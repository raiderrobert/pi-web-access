import { isRecord, resolveApiBaseUrl } from "./utils.ts";

/** The request half of a config-defined provider: where to send it and where the API key goes. */
export interface CustomProviderRequestConfig {
	url: string;
	method: "GET" | "POST";
	apiKey?: string;
	apiKeyHeader?: string;
	apiKeyPrefix?: string;
	apiKeyQuery?: string;
	headers: Record<string, string>;
	query: Record<string, string>;
	body?: Record<string, unknown>;
}

/** Placeholder values filled into `query` values and `body` strings as `{name}`. */
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const REQUEST_KEYS = ["url", "method", "apiKey", "apiKeyHeader", "apiKeyPrefix", "apiKeyQuery", "headers", "query", "body"];

export function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** Validates a `customSearchProviders`/`customFetchProviders` section; `reserved` holds names a custom provider may not take. */
export function parseCustomProviders<T>(
	section: string,
	value: unknown,
	reserved: readonly string[],
	configPath: string,
	parseEntry: (entry: unknown, label: string) => T,
): Map<string, T> {
	const providers = new Map<string, T>();
	if (value === undefined) return providers;
	if (!isRecord(value)) throw new Error(`${section} in ${configPath} must be an object`);
	for (const [name, entry] of Object.entries(value)) {
		const label = `${section}.${name} in ${configPath}`;
		if (!NAME_PATTERN.test(name)) throw new Error(`${label}: a provider name may contain only lowercase letters, digits, and "-"`);
		if (reserved.includes(name)) throw new Error(`${label}: "${name}" is already a built-in provider name`);
		try {
			providers.set(name, parseEntry(entry, `${section}.${name}`));
		} catch (err) {
			const message = errorMessage(err);
			throw new Error(message.includes(configPath) ? message : `${message} (in ${configPath})`);
		}
	}
	return providers;
}

/** The provider's key, or null when it takes none; a configured key that can't be found throws. */
export function optionalString(entry: Record<string, unknown>, key: string, label: string): string | undefined {
	const value = entry[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !value.trim()) throw new Error(`${label}.${key} must be a non-empty string`);
	return value;
}

function stringMap(entry: Record<string, unknown>, key: string, label: string): Record<string, string> {
	const value = entry[key];
	if (value === undefined) return {};
	if (!isRecord(value)) throw new Error(`${label}.${key} must be an object of strings`);
	for (const [name, item] of Object.entries(value)) {
		if (typeof item !== "string") throw new Error(`${label}.${key}.${name} must be a string`);
	}
	return value as Record<string, string>;
}

/** Validates an entry's request fields; `resultKeys` are the other fields the caller's entry allows and parses itself. */
export function parseCustomProviderRequest(value: unknown, label: string, resultKeys: readonly string[]): CustomProviderRequestConfig {
	if (!isRecord(value)) throw new Error(`${label} must be an object`);
	const unknown = Object.keys(value).filter((key) => !REQUEST_KEYS.includes(key) && !resultKeys.includes(key));
	if (unknown.length > 0) throw new Error(`${label} has unknown field${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`);
	const rawUrl = optionalString(value, "url", label);
	if (rawUrl === undefined) throw new Error(`${label}.url is required`);
	// Validated like a base URL, but sent exactly as configured: a trailing slash can be part of the endpoint.
	resolveApiBaseUrl({ configKey: `${label}.url`, configuredValue: rawUrl, defaultValue: rawUrl, environmentKey: "", environmentValue: undefined });
	const url = new URL(rawUrl.trim()).href;
	const method = value.method ?? "GET";
	if (method !== "GET" && method !== "POST") throw new Error(`${label}.method must be "GET" or "POST"`);
	const apiKey = optionalString(value, "apiKey", label);
	const apiKeyHeader = optionalString(value, "apiKeyHeader", label);
	const apiKeyPrefix = value.apiKeyPrefix === undefined ? undefined : typeof value.apiKeyPrefix === "string" ? value.apiKeyPrefix : null;
	if (apiKeyPrefix === null) throw new Error(`${label}.apiKeyPrefix must be a string`);
	const apiKeyQuery = optionalString(value, "apiKeyQuery", label);
	if (apiKey === undefined && (apiKeyHeader || apiKeyQuery || apiKeyPrefix !== undefined)) {
		throw new Error(`${label} sets where the API key goes but has no apiKey`);
	}
	if (apiKey !== undefined && (apiKeyHeader === undefined) === (apiKeyQuery === undefined)) {
		throw new Error(`${label}.apiKey needs exactly one of apiKeyHeader or apiKeyQuery`);
	}
	if (apiKeyPrefix !== undefined && apiKeyHeader === undefined) throw new Error(`${label}.apiKeyPrefix needs apiKeyHeader`);
	if (value.body !== undefined) {
		if (method !== "POST") throw new Error(`${label}.body needs method "POST"`);
		if (!isRecord(value.body)) throw new Error(`${label}.body must be a JSON object`);
	}
	return {
		url,
		method,
		...(apiKey !== undefined ? { apiKey } : {}),
		...(apiKeyHeader !== undefined ? { apiKeyHeader } : {}),
		...(apiKeyPrefix !== undefined ? { apiKeyPrefix } : {}),
		...(apiKeyQuery !== undefined ? { apiKeyQuery } : {}),
		headers: stringMap(value, "headers", label),
		query: stringMap(value, "query", label),
		...(value.body !== undefined ? { body: value.body as Record<string, unknown> } : {}),
	};
}

export interface CustomSearchProviderConfig extends CustomProviderRequestConfig {
	results: string;
	fields: { title: string; url: string; snippet?: string };
}

const RESULT_KEYS = ["results", "fields"];

function parseEntry(value: unknown, label: string): CustomSearchProviderConfig {
	const request = parseCustomProviderRequest(value, label, RESULT_KEYS);
	const entry = value as Record<string, unknown>;
	const results = entry.results ?? "";
	if (typeof results !== "string") throw new Error(`${label}.results must be a string path`);
	const fields = entry.fields;
	if (!isRecord(fields)) throw new Error(`${label}.fields must be an object with title and url`);
	const unknownFields = Object.keys(fields).filter((key) => key !== "title" && key !== "url" && key !== "snippet");
	if (unknownFields.length > 0) throw new Error(`${label}.fields has unknown field${unknownFields.length === 1 ? "" : "s"}: ${unknownFields.join(", ")}`);
	const title = optionalString(fields, "title", `${label}.fields`);
	const resultUrl = optionalString(fields, "url", `${label}.fields`);
	if (title === undefined || resultUrl === undefined) throw new Error(`${label}.fields needs title and url`);
	const snippet = optionalString(fields, "snippet", `${label}.fields`);
	return { ...request, results, fields: { title, url: resultUrl, ...(snippet !== undefined ? { snippet } : {}) } };
}

/** Validates `customSearchProviders`; `reserved` holds names a custom provider may not take. */
export function parseCustomSearchProviders(value: unknown, reserved: readonly string[], configPath: string): Map<string, CustomSearchProviderConfig> {
	return parseCustomProviders("customSearchProviders", value, ["auto", "all", ...reserved], configPath, parseEntry);
}
