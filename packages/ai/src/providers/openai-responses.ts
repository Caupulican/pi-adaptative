import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses.js";
import { getModel } from "../models.ts";
import type {
	CacheRetention,
	Context,
	Model,
	OpenAIResponsesCompat,
	SimpleStreamOptions,
	StreamFunction,
	StreamOptions,
} from "../types.ts";
import { formatProviderError, normalizeProviderError } from "../utils/error-body.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { prepareCommandCodeSessionHeaders } from "./command-code-session.ts";
import { createOpenAIClient, prepareResponsesRequest } from "./openai-client.ts";
import { resolveOpenAIResponsesBaseUrl } from "./openai-endpoints.ts";
import { clampOpenAIPromptCacheKey } from "./openai-prompt-cache.ts";
import {
	applyOpenAIServiceTierPricing,
	buildResponsesInput,
	processResponsesStream,
} from "./openai-responses-shared.ts";
import {
	applyProviderPayloadHook,
	beginAssistantResponseStream,
	buildClampedSimpleOptions,
	completeAssistantStream,
	createAssistantMessage,
	executeWithAuthRecovery,
	markProviderTransportPreWire,
	propagateProviderTransportGuard,
	requireProviderApiKey,
	resolveCacheRetention,
	terminateAssistantStreamWithError,
	wrapProviderWireFetch,
} from "./provider-runtime.ts";
import { appendXaiResponseDiagnostics, wrapXaiRequestFetch } from "./xai-cli-identity.ts";
import { resolveXaiBuildModelId } from "./xai-responses-policy.ts";

const OPENAI_TOOL_CALL_PROVIDERS = new Set(["openai", "openai-codex", "opencode", "fugu"]);
const FUGU_REQUEST_DEFAULTS = { timeoutMs: 7_200_000, maxRetries: 4 };

function detectSessionAffinityFormat(model: Pick<Model<"openai-responses">, "provider" | "baseUrl">) {
	return model.provider === "openrouter" || model.baseUrl.includes("openrouter.ai") ? "openrouter" : "openai";
}

function getCompat(model: Model<"openai-responses">): Required<OpenAIResponsesCompat> {
	return {
		sessionAffinityFormat: model.compat?.sessionAffinityFormat ?? detectSessionAffinityFormat(model),
		requestFormat: model.compat?.requestFormat ?? "openai",
		supportsReasoningEffort: model.compat?.supportsReasoningEffort ?? true,
		supportsLongCacheRetention: model.compat?.supportsLongCacheRetention ?? true,
	};
}

function getPromptCacheRetention(
	compat: Required<OpenAIResponsesCompat>,
	cacheRetention: CacheRetention,
): "24h" | undefined {
	return cacheRetention === "long" && compat.supportsLongCacheRetention ? "24h" : undefined;
}

function formatOpenAIResponsesError(error: unknown): string {
	return formatProviderError(normalizeProviderError(error), "OpenAI API error");
}

// OpenAI Responses-specific options
export interface OpenAIResponsesOptions extends StreamOptions {
	reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
	reasoningSummary?: "auto" | "detailed" | "concise" | null;
	toolChoice?: ResponseCreateParamsStreaming["tool_choice"];
}

function resolvePromptCacheKey(
	cacheRetention: CacheRetention,
	options: OpenAIResponsesOptions | undefined,
): string | undefined {
	return cacheRetention === "none"
		? undefined
		: clampOpenAIPromptCacheKey(options?.promptCacheKey ?? options?.sessionId);
}

/**
 * Generate function for OpenAI Responses API
 */
export const streamOpenAIResponses: StreamFunction<"openai-responses", OpenAIResponsesOptions> = (
	model: Model<"openai-responses">,
	context: Context,
	options?: OpenAIResponsesOptions,
): AssistantMessageEventStream => {
	markProviderTransportPreWire(options);
	const stream = new AssistantMessageEventStream();
	const buildModelId = resolveXaiBuildModelId(model, options?.serviceTier);
	// A build id the catalog does not list is a catalog/policy mismatch; it fails this request through
	// the stream's own error path below instead of throwing out of a stream function.
	let missingCatalogModelId: string | undefined;
	if (buildModelId) {
		const catalogModel = getModel("xai", buildModelId);
		if (catalogModel) {
			model = {
				...model,
				id: catalogModel.id,
				name: catalogModel.name,
				cost: catalogModel.cost,
			};
		} else {
			missingCatalogModelId = buildModelId;
		}
		options = propagateProviderTransportGuard(options, { ...options, serviceTier: undefined });
	}

	// Start async processing
	(async () => {
		const output = createAssistantMessage(model);

		try {
			if (missingCatalogModelId) {
				throw new Error(`The model catalog has no xai model "${missingCatalogModelId}" for this service tier`);
			}
			if (buildModelId) {
				const headers = new Headers({ ...model.headers, ...options?.headers });
				headers.set("x-grok-model-override", buildModelId);
				const requestHeaders = Object.fromEntries(headers);
				model = { ...model, headers: requestHeaders };
				options = propagateProviderTransportGuard(options, { ...options, headers: requestHeaders });
			}
			// Create OpenAI client
			const apiKey = requireProviderApiKey(model.provider, options?.apiKey);
			const cacheRetention = resolveCacheRetention(options?.cacheRetention);
			const promptCacheKey = resolvePromptCacheKey(cacheRetention, options);
			const compat = getCompat(model);
			const baseUrl = resolveOpenAIResponsesBaseUrl(model) ?? model.baseUrl;
			const baseFetch = wrapProviderWireFetch(options);
			const makeClient = (key: string) =>
				createOpenAIClient(model, key, {
					baseUrl,
					context,
					callerHeaders: options?.headers,
					session: promptCacheKey
						? { id: promptCacheKey, format: compat.sessionAffinityFormat, includeLegacyAffinity: false }
						: undefined,
					fetch: model.provider === "xai" ? wrapXaiRequestFetch(baseFetch, baseUrl, options?.headers) : baseFetch,
				});
			const client = makeClient(apiKey);
			const { params: payload, toolNameMap } = buildParams(model, context, options, compat, cacheRetention);
			const params = await applyProviderPayloadHook(payload, model, options?.onPayload, {
				message: output,
				accountScope: options?.providerAccountKey,
				cacheControlFormat: "openai",
				supportsLongCacheRetention: compat.supportsLongCacheRetention,
			});
			const send = prepareResponsesRequest(
				params,
				options,
				model.provider === "fugu" ? FUGU_REQUEST_DEFAULTS : { maxRetries: 0 },
				prepareCommandCodeSessionHeaders(model.api, options, model.headers),
			);
			const { data: openaiStream, response } = await executeWithAuthRecovery(
				model.provider,
				options,
				(replacementKey) => send(replacementKey ? makeClient(replacementKey) : client),
			);
			if (model.provider === "xai") appendXaiResponseDiagnostics(output, response.headers);
			await beginAssistantResponseStream(stream, output, response, model, options?.onResponse);

			await processResponsesStream(openaiStream, output, stream, model, {
				toolNameMap,
				serviceTier: options?.serviceTier,
				applyServiceTierPricing:
					model.provider === "fugu" || buildModelId
						? undefined
						: (usage, serviceTier) => applyOpenAIServiceTierPricing(usage, serviceTier, model),
			});

			completeAssistantStream(stream, output, options?.signal);
		} catch (error) {
			terminateAssistantStreamWithError(stream, output, options?.signal, error, {
				formatError: formatOpenAIResponsesError,
				scratchFields: ["index", "partialJson"],
				requestOptions: options,
			});
		}
	})();

	return stream;
};

export const streamSimpleOpenAIResponses: StreamFunction<"openai-responses", SimpleStreamOptions> = (
	model: Model<"openai-responses">,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	const { base, clampedReasoning } = buildClampedSimpleOptions(model, options, model.defaultThinkingLevel);
	const reasoningEffort = clampedReasoning === "off" || clampedReasoning === "persistent" ? "none" : clampedReasoning;

	return streamOpenAIResponses(
		model,
		context,
		propagateProviderTransportGuard(options, {
			...base,
			reasoningEffort,
		} satisfies OpenAIResponsesOptions),
	);
};

function buildParams(
	model: Model<"openai-responses">,
	context: Context,
	options: OpenAIResponsesOptions | undefined,
	compat: Required<OpenAIResponsesCompat>,
	cacheRetention: CacheRetention,
) {
	const { prompt, limits, tools, toolNameMap } = buildResponsesInput(
		model,
		context,
		options,
		OPENAI_TOOL_CALL_PROVIDERS,
		compat.requestFormat,
	);
	// GPT-5.6 and later replace `prompt_cache_retention` with `prompt_cache_options` and bill cache
	// writes (1.25× input). Implicit mode caches through the latest eligible message; explicit
	// mode with no breakpoints neither reads nor writes the cache, which is what "none" means for
	// a one-shot request such as a compaction summary.
	// https://developers.openai.com/api/docs/guides/prompt-caching
	// GPT-6 follows the GPT-5.6 cache contract (explicit cache mode, retention none turns caching off).
	const isGpt56 = model.provider === "openai" && (model.id.startsWith("gpt-5.6") || model.id.startsWith("gpt-6"));
	const safetyIdentifier = options?.metadata?.safety_identifier;
	const params: ResponseCreateParamsStreaming = {
		model: model.id,
		...prompt,
		prompt_cache_key: resolvePromptCacheKey(cacheRetention, options),
		...(isGpt56
			? {
					prompt_cache_options:
						cacheRetention === "none"
							? { mode: "explicit" as const }
							: (options?.promptCacheOptions ?? { mode: "implicit" as const, ttl: "30m" as const }),
				}
			: { prompt_cache_retention: getPromptCacheRetention(compat, cacheRetention) }),
		store: false,
		...(typeof safetyIdentifier === "string" && safetyIdentifier ? { safety_identifier: safetyIdentifier } : {}),
		...limits,
		...(options?.serviceTier !== undefined && model.provider !== "fugu" ? { service_tier: options.serviceTier } : {}),
		...(tools ? { tools } : {}),
		...(options?.toolChoice !== undefined ? { tool_choice: options.toolChoice } : {}),
	};

	if (model.reasoning && compat.supportsReasoningEffort) {
		if (
			options?.reasoningEffort ||
			options?.reasoningSummary !== undefined ||
			options?.reasoningMode ||
			options?.reasoningContext
		) {
			const effort = options?.reasoningEffort
				? options.reasoningEffort === "none"
					? (model.thinkingLevelMap?.off ?? "none")
					: (model.thinkingLevelMap?.[options.reasoningEffort] ?? options.reasoningEffort)
				: "medium";
			const reasoningDisabled = options?.reasoningEffort === "none";
			const supportsReasoningSummary = model.provider !== "fugu" || model.id === "fugu-ultra";
			params.reasoning = {
				effort: effort as NonNullable<typeof params.reasoning>["effort"],
				...(supportsReasoningSummary && !reasoningDisabled && options?.reasoningSummary !== null
					? { summary: options?.reasoningSummary ?? (compat.requestFormat === "xai-cli" ? "concise" : "auto") }
					: {}),
				...(options?.reasoningMode ? { mode: options.reasoningMode } : {}),
				...(options?.reasoningContext ? { context: options.reasoningContext } : {}),
			};
			if (supportsReasoningSummary && !reasoningDisabled) {
				params.include = ["reasoning.encrypted_content"];
			}
		} else if (model.provider !== "github-copilot" && model.thinkingLevelMap?.off !== null) {
			params.reasoning = {
				effort: (model.thinkingLevelMap?.off ?? "none") as NonNullable<typeof params.reasoning>["effort"],
			};
		}
		// xAI always returns encrypted reasoning items that must be echoed back on the next turn,
		// even when no reasoning effort was requested (e.g. thinkingLevelMap.off === null skips the
		// branch above entirely). Without this, encrypted reasoning silently drops across turns.
		if (model.provider === "xai") {
			params.include = ["reasoning.encrypted_content"];
		}
	}

	// Custom sampling parameters (top_p, top_k, min_p, repetition_penalty, etc.)
	if (model.samplingParams) {
		Object.assign(params, model.samplingParams);
	}

	return { params, toolNameMap };
}
