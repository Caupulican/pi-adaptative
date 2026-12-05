import type { GenerateContentConfig, GenerateContentParameters, GenerateContentResponse } from "@google/genai";
import { resolveModelThinkingLevel } from "../model-capabilities.ts";
import type {
	Context,
	Model,
	SimpleStreamOptions,
	StreamOptions,
	TextContent,
	ThinkingContent,
	ToolCall,
	UsageDetails,
} from "../types.ts";
import { calculateCost } from "../usage.ts";
import { formatProviderError, normalizeProviderError } from "../utils/error-body.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import { createToolNameMap } from "../utils/tool-names.ts";
import { isGemini4ArgonModel } from "./google-model-family.ts";
import type { GoogleApiType, GoogleThinkingEffort, GoogleThinkingLevel } from "./google-shared.ts";
import {
	convertMessages,
	convertTools,
	isThinkingPart,
	mapStopReason,
	mapToolChoice,
	resolveDisabledGoogleThinkingConfig,
	resolveGoogleThinkingConfig,
	retainThoughtSignature,
	toGoogleGenAiThinkingConfig,
} from "./google-shared.ts";
import {
	GEMINI_API_USAGE_ACCOUNTING,
	type GoogleUsageAccounting,
	type GoogleUsageMetadata,
	mergeGoogleUsage,
	projectGoogleUsage,
} from "./google-usage.ts";
import {
	applyProviderPayloadHook,
	assertProviderTransportAuthorized,
	completeAssistantStream,
	createAssistantMessage,
	executeWithAuthRecovery,
	finishTextOrThinkingBlock,
	markProviderTransportPreWire,
	prepareProviderWireSend,
	propagateProviderTransportGuard,
	terminateAssistantStreamWithError,
} from "./provider-runtime.ts";
import { buildBaseOptions } from "./simple-options.ts";

// The stream consumes wire fields, not SDK response getters or client implementation details.
export type GoogleGenAiResponse = Pick<GenerateContentResponse, "candidates" | "responseId"> & {
	usageMetadata?: GoogleUsageMetadata;
	/** A transport that already assembled a complete snapshot can retire omitted prior annotations. */
	usageMetadataMode?: "replace";
	usageCredits?: Pick<UsageDetails, "consumedCredits" | "remainingCredits">;
};

export interface GoogleGenAiClient {
	models: {
		generateContentStream: (params: GenerateContentParameters) => Promise<AsyncIterable<GoogleGenAiResponse>>;
	};
}

export interface GoogleGenAiOptions extends StreamOptions {
	toolChoice?: "auto" | "none" | "any";
	thinking?: {
		enabled: boolean;
		budgetTokens?: number;
		level?: GoogleThinkingLevel;
	};
}

function wrapGoogleGenAiWireSend<TClient extends GoogleGenAiClient>(
	client: TClient,
	options: GoogleGenAiOptions | undefined,
): TClient {
	const apiClient = (
		client as unknown as {
			apiClient?: {
				apiCall?: (
					url: string,
					requestInit: RequestInit,
					retryOptions?: Record<string, unknown>,
					timeout?: number,
					abortSignal?: AbortSignal,
				) => Promise<Response>;
			};
		}
	).apiClient;
	const baseApiCall = apiClient?.apiCall;
	if (!apiClient || typeof baseApiCall !== "function") return client;
	apiClient.apiCall = (url, requestInit, retryOptions, timeout, abortSignal) => {
		abortSignal?.throwIfAborted();
		requestInit.signal?.throwIfAborted();
		prepareProviderWireSend(options);
		const singleAttemptRetry = retryOptions ? { ...retryOptions, attempts: 1 } : retryOptions;
		return baseApiCall.call(apiClient, url, requestInit, singleAttemptRetry, timeout, abortSignal);
	};
	return client;
}

export function streamGoogleGenAi<TApi extends GoogleApiType>(
	model: Model<TApi>,
	context: Context,
	options: GoogleGenAiOptions | undefined,
	createClient: () => GoogleGenAiClient,
	usageAccounting: GoogleUsageAccounting = GEMINI_API_USAGE_ACCOUNTING,
): AssistantMessageEventStream {
	markProviderTransportPreWire(options);
	const stream = new AssistantMessageEventStream();
	const createGuardedClient = (): GoogleGenAiClient => {
		const created = createClient();
		return model.api === "google-antigravity" ? created : wrapGoogleGenAiWireSend(created, options);
	};

	(async () => {
		const output = createAssistantMessage(model);

		try {
			let client = createGuardedClient();
			const params = await applyProviderPayloadHook(
				buildGoogleGenerateContentParameters(model, context, options),
				model,
				options?.onPayload,
			);
			const googleStream = await executeWithAuthRecovery(
				model.provider,
				options,
				async (replacementKey) => {
					if (replacementKey) {
						if (options) {
							options.apiKey = replacementKey;
						}
						client = createGuardedClient();
					}
					if (model.api !== "google-antigravity") assertProviderTransportAuthorized(options);
					return client.models.generateContentStream(params);
				},
				{ preserveTransportWireState: true },
			);
			const toolNameMap = createToolNameMap(context.tools ?? []);

			stream.push({ type: "start", partial: output });
			let currentBlock: TextContent | ThinkingContent | null = null;
			let generatedToolCallCount = 0;
			const blocks = output.content;
			const blockIndex = () => blocks.length - 1;
			let usageMetadata: GoogleUsageMetadata | undefined;
			let usageCredits: GoogleGenAiResponse["usageCredits"];
			for await (const chunk of googleStream) {
				if (chunk.usageMetadata !== undefined)
					usageMetadata = mergeGoogleUsage(
						chunk.usageMetadataMode === "replace" ? undefined : usageMetadata,
						chunk.usageMetadata,
					);
				if (chunk.usageCredits) usageCredits = { ...usageCredits, ...chunk.usageCredits };
				output.responseId ||= chunk.responseId;
				const candidate = chunk.candidates?.[0];
				if (candidate?.content?.parts) {
					for (const part of candidate.content.parts) {
						if (part.text !== undefined) {
							const isThinking = isThinkingPart(part);
							// This endpoint opens a Claude turn with an empty text part, then the
							// thought, then the answer. An empty part with no signature is not a block.
							if (part.text.length === 0 && !part.thoughtSignature) continue;
							if (
								!currentBlock ||
								(isThinking && currentBlock.type !== "thinking") ||
								(!isThinking && currentBlock.type !== "text")
							) {
								finishTextOrThinkingBlock(stream, output, currentBlock, blockIndex());
								if (isThinking) {
									currentBlock = { type: "thinking", thinking: "", thinkingSignature: undefined };
									output.content.push(currentBlock);
									stream.push({ type: "thinking_start", contentIndex: blockIndex(), partial: output });
								} else {
									currentBlock = { type: "text", text: "" };
									output.content.push(currentBlock);
									stream.push({ type: "text_start", contentIndex: blockIndex(), partial: output });
								}
							}
							if (currentBlock.type === "thinking") {
								currentBlock.thinking += part.text;
								currentBlock.thinkingSignature = retainThoughtSignature(
									currentBlock.thinkingSignature,
									part.thoughtSignature,
								);
								stream.push({
									type: "thinking_delta",
									contentIndex: blockIndex(),
									delta: part.text,
									partial: output,
								});
							} else {
								currentBlock.text += part.text;
								currentBlock.textSignature = retainThoughtSignature(
									currentBlock.textSignature,
									part.thoughtSignature,
								);
								stream.push({
									type: "text_delta",
									contentIndex: blockIndex(),
									delta: part.text,
									partial: output,
								});
							}
						}

						if (part.functionCall) {
							if (currentBlock) {
								finishTextOrThinkingBlock(stream, output, currentBlock, blockIndex());
								currentBlock = null;
							}

							const providedId = part.functionCall.id;
							const needsNewId =
								!providedId ||
								output.content.some((block) => block.type === "toolCall" && block.id === providedId);
							const toolCallId = needsNewId
								? `${part.functionCall.name}_${Date.now()}_${++generatedToolCallCount}`
								: providedId;

							const toolCall: ToolCall = {
								type: "toolCall",
								id: toolCallId,
								name: toolNameMap.toOriginalName(part.functionCall.name || ""),
								arguments: (part.functionCall.args as Record<string, unknown>) ?? {},
								...(part.thoughtSignature && { thoughtSignature: part.thoughtSignature }),
							};

							output.content.push(toolCall);
							stream.push({ type: "toolcall_start", contentIndex: blockIndex(), partial: output });
							stream.push({
								type: "toolcall_delta",
								contentIndex: blockIndex(),
								delta: JSON.stringify(toolCall.arguments),
								partial: output,
							});
							stream.push({ type: "toolcall_end", contentIndex: blockIndex(), toolCall, partial: output });
						}
					}
				}

				if (candidate?.finishReason) {
					output.stopReason = mapStopReason(candidate.finishReason);
					if (output.content.some((block) => block.type === "toolCall")) {
						output.stopReason = "toolUse";
					}
				}

				if (chunk.usageMetadata !== undefined || chunk.usageCredits !== undefined) {
					output.usage = projectGoogleUsage(usageMetadata ?? {}, usageCredits, usageAccounting);
					calculateCost(model, output.usage);
				}
			}

			finishTextOrThinkingBlock(stream, output, currentBlock, blockIndex());
			completeAssistantStream(stream, output, options?.signal);
		} catch (error) {
			terminateAssistantStreamWithError(stream, output, options?.signal, error, {
				formatError: (caught) => formatProviderError(normalizeProviderError(caught)),
				scratchFields: ["index"],
				requestOptions: options,
			});
		}
	})();

	return stream;
}

export function buildGoogleGenerateContentParameters<TApi extends GoogleApiType>(
	model: Model<TApi>,
	context: Context,
	options: GoogleGenAiOptions = {},
): GenerateContentParameters {
	const toolNameMap = createToolNameMap(context.tools ?? []);
	const contents = convertMessages(model, context, toolNameMap);

	const generationConfig: GenerateContentConfig = {};
	if (options.temperature !== undefined && !isGemini4ArgonModel(model.id)) {
		generationConfig.temperature = options.temperature;
	}
	if (options.maxTokens !== undefined) {
		generationConfig.maxOutputTokens = options.maxTokens;
	}

	const config: GenerateContentConfig = {
		...(Object.keys(generationConfig).length > 0 && generationConfig),
		...(context.systemPrompt && { systemInstruction: sanitizeSurrogates(context.systemPrompt) }),
		...(context.tools &&
			context.tools.length > 0 && {
				tools: convertTools(
					context.tools,
					// A non-Google upstream reads only the OpenAPI `parameters` field: without it Claude receives
					// no input_schema and GPT calls tools with no arguments.
					model.upstream !== undefined && model.upstream !== "google",
					toolNameMap,
				),
			}),
	};

	if (context.tools && context.tools.length > 0 && options.toolChoice) {
		config.toolConfig = {
			functionCallingConfig: {
				mode: mapToolChoice(options.toolChoice),
			},
		};
	} else {
		config.toolConfig = undefined;
	}

	if (options.thinking?.enabled && model.reasoning) {
		if (isGemini4ArgonModel(model.id) && options.thinking.budgetTokens !== undefined) {
			throw new Error("Gemini 4 Argon requires a thinking level, not a token budget");
		}
		const level = options.thinking.level ?? (isGemini4ArgonModel(model.id) ? "MEDIUM" : undefined);
		if (
			isGemini4ArgonModel(model.id) &&
			level !== undefined &&
			level !== "LOW" &&
			level !== "MEDIUM" &&
			level !== "HIGH"
		) {
			throw new Error("Gemini 4 Argon supports LOW, MEDIUM and HIGH thinking levels");
		}
		config.thinkingConfig = toGoogleGenAiThinkingConfig(
			{
				...(level !== undefined ? { thinkingLevel: level } : {}),
				...(options.thinking.budgetTokens !== undefined ? { thinkingBudget: options.thinking.budgetTokens } : {}),
			},
			true,
		);
	} else if (model.reasoning && options.thinking && !options.thinking.enabled) {
		config.thinkingConfig = toGoogleGenAiThinkingConfig(resolveDisabledGoogleThinkingConfig(model.id));
	} else if (model.reasoning && isGemini4ArgonModel(model.id)) {
		config.thinkingConfig = toGoogleGenAiThinkingConfig(resolveGoogleThinkingConfig(model.id, "medium"), true);
	}

	if (options.signal) {
		if (options.signal.aborted) {
			throw new Error("Request aborted");
		}
		config.abortSignal = options.signal;
	}

	return {
		model: model.id,
		contents,
		config,
	};
}

export function buildGoogleSimpleOptions<TApi extends GoogleApiType>(
	model: Model<TApi>,
	options: SimpleStreamOptions | undefined,
	apiKey: string | undefined,
): GoogleGenAiOptions {
	const base = buildBaseOptions(model, options, apiKey);
	if (options?.reasoning === "off" || (!options?.reasoning && !model.defaultThinkingLevel)) {
		return propagateProviderTransportGuard(options, { ...base, thinking: { enabled: false } });
	}

	const clampedReasoning = resolveModelThinkingLevel(model, options?.reasoning);
	if (clampedReasoning === "off") {
		return propagateProviderTransportGuard(options, { ...base, thinking: { enabled: false } });
	}
	const effort = clampedReasoning as GoogleThinkingEffort;
	const thinkingConfig = resolveGoogleThinkingConfig(model.id, effort, options?.thinkingBudgets);

	return propagateProviderTransportGuard(options, {
		...base,
		thinking: {
			enabled: true,
			...(thinkingConfig.thinkingLevel !== undefined ? { level: thinkingConfig.thinkingLevel } : {}),
			...(thinkingConfig.thinkingBudget !== undefined ? { budgetTokens: thinkingConfig.thinkingBudget } : {}),
		},
	});
}
