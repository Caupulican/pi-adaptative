import OpenAI from "openai";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses.js";
import type { Api, Context, Model, SessionAffinityFormat, StreamOptions } from "../types.ts";
import { isCloudflareProvider, resolveCloudflareBaseUrl } from "./cloudflare.ts";
import { prepareCommandCodeDefaults } from "./command-code-session.ts";
import { buildCopilotDynamicHeaders, hasCopilotVisionInput } from "./github-copilot-headers.ts";
import { assertProviderTransportAuthorized, prepareSdkRequest } from "./provider-runtime.ts";
import { xaiAgentId, xaiDeploymentId } from "./xai-cli-identity.ts";

interface OpenAIClientSession {
	id: string;
	format: SessionAffinityFormat;
	includeLegacyAffinity: boolean;
}

interface OpenAIClientOptions {
	baseUrl?: string;
	callerHeaders?: Record<string, string>;
	context?: Context;
	session?: OpenAIClientSession;
	fetch?: typeof fetch;
}

export function buildOpenAIClientHeaders<TApi extends Api>(
	model: Model<TApi>,
	apiKey: string,
	options: Omit<OpenAIClientOptions, "baseUrl"> = {},
): Record<string, string | null> {
	const headers: Record<string, string | null> = { ...model.headers };
	if (model.provider === "github-copilot" && options.context) {
		Object.assign(
			headers,
			buildCopilotDynamicHeaders({
				messages: options.context.messages,
				hasImages: hasCopilotVisionInput(options.context.messages),
			}),
		);
	}

	const session = options.session;
	if (session) {
		if (session.format === "openrouter") {
			headers["x-session-id"] = session.id;
		} else {
			if (session.format === "openai") headers.session_id = session.id;
			headers["x-client-request-id"] = session.id;
			if (session.includeLegacyAffinity) headers["x-session-affinity"] = session.id;
		}
		if (model.provider === "xai") {
			headers["x-grok-conv-id"] = session.id;
			headers["x-grok-session-id"] = session.id;
			headers["x-grok-conv-group-id"] = session.id;
		}
	}
	if (model.provider === "xai") {
		headers["x-grok-agent-id"] = xaiAgentId();
		if (options.context) {
			headers["x-grok-turn-idx"] = String(options.context.messages.filter((m) => m.role === "assistant").length);
		}
		const deploymentId = xaiDeploymentId();
		if (deploymentId) headers["x-grok-deployment-id"] = deploymentId;
	}

	if (options.callerHeaders) Object.assign(headers, options.callerHeaders);
	if (model.provider !== "cloudflare-ai-gateway") return headers;
	return {
		...headers,
		Authorization: headers.Authorization ?? null,
		"cf-aig-authorization": `Bearer ${apiKey}`,
	};
}

export function createOpenAIClient<TApi extends Api>(
	model: Model<TApi>,
	apiKey: string,
	options: OpenAIClientOptions = {},
): OpenAI {
	const baseURL =
		options.baseUrl ?? (isCloudflareProvider(model.provider) ? resolveCloudflareBaseUrl(model) : model.baseUrl);
	const defaultHeaders = buildOpenAIClientHeaders(model, apiKey, options);
	prepareCommandCodeDefaults(model.api, baseURL, defaultHeaders);
	return new OpenAI({
		apiKey,
		baseURL,
		dangerouslyAllowBrowser: true,
		defaultHeaders,
		...(options.fetch ? { fetch: options.fetch } : {}),
	});
}

/** Keep the same request options when auth recovery replaces the client. */
export function prepareResponsesRequest(
	params: ResponseCreateParamsStreaming,
	options: StreamOptions | undefined,
	defaults?: Pick<StreamOptions, "timeoutMs" | "maxRetries">,
	sessionHeaders?: (baseUrl: string) => Promise<Record<string, string>> | undefined,
) {
	const send = prepareSdkRequest(options, defaults);
	return (client: OpenAI) =>
		send((request) => {
			assertProviderTransportAuthorized(options);
			return client.responses.create(params, request).withResponse();
		}, sessionHeaders?.(client.baseURL));
}
