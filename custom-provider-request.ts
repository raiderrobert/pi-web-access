import { activityMonitor, type ActivityEntry } from "./activity.ts";
import { redactCredential, resolveCredential } from "./credential-source.ts";
import { fetchWithCredentialRedirects, isRecord } from "./utils.ts";
import { errorMessage, type CustomProviderRequestConfig } from "./custom-provider-config.ts";
export { optionalString, parseCustomProviders, parseCustomProviderRequest, type CustomProviderRequestConfig } from "./custom-provider-config.ts";

export type CustomProviderPlaceholders = Record<string, string | number>;

export async function resolveCustomProviderKey(name: string, section: string, config: { apiKey?: string }, signal?: AbortSignal): Promise<string | null> {
	if (config.apiKey === undefined) return null;
	const apiKey = await resolveCredential({ provider: name, configuredValue: config.apiKey, signal });
	if (!apiKey) throw new Error(`${name} API key not found: set apiKey in ${section}.${name}`);
	return apiKey;
}

function fill(template: string, placeholders: CustomProviderPlaceholders): string {
	return template.replace(/\{([a-z]+)\}/g, (match, key: string) => Object.hasOwn(placeholders, key) ? String(placeholders[key]) : match);
}

// A body value that is exactly a numeric placeholder, such as "{count}", is sent as a JSON number.
function fillBody(value: unknown, placeholders: CustomProviderPlaceholders): unknown {
	if (typeof value === "string") {
		const exact = /^\{([a-z]+)\}$/.exec(value)?.[1];
		if (exact !== undefined && Object.hasOwn(placeholders, exact) && typeof placeholders[exact] === "number") return placeholders[exact];
		return fill(value, placeholders);
	}
	if (Array.isArray(value)) return value.map((item) => fillBody(item, placeholders));
	if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillBody(item, placeholders)]));
	return value;
}

/** Reads a dot path such as "results.0.content"; a number segment indexes an array. */
export function readPath(value: unknown, path: string): unknown {
	if (path === "") return value;
	let current = value;
	for (const key of path.split(".")) {
		if (Array.isArray(current) && /^\d+$/.test(key)) current = current[Number(key)];
		else if (isRecord(current)) current = current[key];
		else return undefined;
	}
	return current;
}

export interface CustomProviderRequestOptions {
	placeholders: CustomProviderPlaceholders;
	/** The resolved key, or null when the provider takes none. */
	apiKey: string | null;
	timeoutMs: number;
	activity: Pick<ActivityEntry, "type" | "query" | "url">;
	signal?: AbortSignal;
}

/** Sends the configured request and returns the parsed JSON reply, with the key redacted from any error. */
export async function sendCustomProviderRequest(name: string, config: CustomProviderRequestConfig, options: CustomProviderRequestOptions): Promise<unknown> {
	const { apiKey, placeholders, signal, timeoutMs } = options;
	const url = new URL(config.url);
	for (const [key, value] of Object.entries(config.query)) url.searchParams.set(key, fill(value, placeholders));
	if (apiKey && config.apiKeyQuery) url.searchParams.set(config.apiKeyQuery, apiKey);
	const redact = (text: string) => redactCredential(text, apiKey);
	const activityId = activityMonitor.logStart(options.activity);
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	let response: Response;
	let data: unknown;
	try {
		// Built inside the try: an invalid header value is quoted, key included, in the error, so it must be redacted.
		// Headers matches names case-insensitively, so a configured "content-type" isn't sent twice.
		const headers = new Headers({ Accept: "application/json", ...config.headers });
		if (config.body !== undefined) headers.set("Content-Type", "application/json");
		if (apiKey && config.apiKeyHeader) headers.set(config.apiKeyHeader, (config.apiKeyPrefix ?? "") + apiKey);
		response = await fetchWithCredentialRedirects(url.toString(), {
			method: config.method,
			headers,
			...(config.body !== undefined ? { body: JSON.stringify(fillBody(config.body, placeholders)) } : {}),
			signal: signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal,
		}, config.apiKeyHeader ? [config.apiKeyHeader] : [], config.apiKeyQuery ? [config.apiKeyQuery] : []);
		if (!response.ok) {
			throw new Error(`${name} API error ${response.status}: ${redact(await response.text()).slice(0, 300)}`);
		}
		try {
			data = await response.json();
		} catch (err) {
			// Only a parse failure is invalid JSON; a dropped connection keeps its own classification.
			// The parser's message quotes the body, which can hold a partial key that redaction can't match.
			if (!(err instanceof SyntaxError)) throw err;
			throw new Error(`${name} API returned invalid JSON`);
		}
	} catch (err) {
		if (signal?.aborted) {
			activityMonitor.logComplete(activityId, 0);
			throw new Error("Aborted");
		}
		// A proxy can turn the provider timeout into a plain abort; name it so routing falls back.
		if (timeoutSignal.aborted || (err instanceof Error && err.name === "TimeoutError")) {
			const timedOut = new Error(`${name} request timed out after ${timeoutMs / 1000}s`);
			activityMonitor.logError(activityId, timedOut.message);
			throw timedOut;
		}
		const message = redact(errorMessage(err));
		activityMonitor.logError(activityId, message);
		if (message === errorMessage(err)) throw err;
		const redacted = new Error(message);
		if (err instanceof Error) redacted.name = err.name;
		throw redacted;
	}
	activityMonitor.logComplete(activityId, response.status);
	return data;
}
