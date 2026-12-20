import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";

type CurrentModel = NonNullable<ExtensionContext["model"]>;

interface CurrentModelSearchTarget {
	responsesUrl: string;
	useCodexEndpoint: boolean;
}

export function isAzureResponsesUrl(url: URL): boolean {
	return url.protocol === "https:" &&
		[".openai.azure.com", ".cognitiveservices.azure.com", ".services.ai.azure.com"].some((suffix) => url.hostname.endsWith(suffix)) &&
		/^\/openai\/v1(?:\/responses)?\/?$/u.test(url.pathname);
}

export function resolveCurrentModelSearchTarget(model: CurrentModel): CurrentModelSearchTarget {
	const url = new URL(model.baseUrl);
	if (url.protocol !== "https:") throw new Error("Current model base URL must use HTTPS");

	if (model.provider === "openai" && model.api === "openai-responses" && url.hostname.toLowerCase() === "api.openai.com") {
		const pathname = url.pathname.replace(/\/+$/u, "");
		url.pathname = `${pathname}/responses`;
		return { responsesUrl: url.toString(), useCodexEndpoint: false };
	}

	if (
		model.provider === "openai-codex" &&
		model.api === "openai-codex-responses" &&
		url.hostname.toLowerCase() === "chatgpt.com" &&
		url.pathname.replace(/\/+$/u, "") === "/backend-api"
	) {
		return { responsesUrl: CODEX_RESPONSES_URL, useCodexEndpoint: true };
	}

	if ((model.api === "openai-responses" || model.api === "azure-openai-responses") && isAzureResponsesUrl(url)) {
		url.pathname = "/openai/v1/responses";
		return { responsesUrl: url.toString(), useCodexEndpoint: false };
	}

	throw new Error("Current model is not backed by an official OpenAI or Azure Responses endpoint");
}

// The active model draws on a ChatGPT subscription: openai-codex, or openai signed in
// through Pi's "Sign in with ChatGPT" OAuth rather than an API key.
export function isOpenAISubscriptionModelSelected(ctx?: Pick<ExtensionContext, "model"> & { modelRegistry?: Pick<ExtensionContext["modelRegistry"], "isUsingOAuth"> }): boolean {
	const model = ctx?.model;
	if (model?.provider === "openai-codex") return true;
	return model?.provider === "openai" && ctx?.modelRegistry?.isUsingOAuth?.(model) === true;
}

export function isCurrentModelHostedSearchEligible(ctx?: Pick<ExtensionContext, "model">): boolean {
	const model = ctx?.model;
	if (!model) return false;
	try {
		resolveCurrentModelSearchTarget(model);
		// Azure model IDs are deployment names, which need not use a GPT prefix.
		return /^gpt-/iu.test(model.id) || isAzureResponsesUrl(new URL(model.baseUrl));
	} catch {
		return false;
	}
}
