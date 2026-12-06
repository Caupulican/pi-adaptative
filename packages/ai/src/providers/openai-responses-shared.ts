import type OpenAI from "openai";
import type {
	Tool as OpenAITool,
	ResponseFunctionCallOutputItemList,
	ResponseFunctionToolCall,
	ResponseInput,
	ResponseInputContent,
	ResponseInputImage,
	ResponseInputText,
	ResponseOutputItem,
	ResponseOutputMessage,
	ResponseOutputRefusal,
	ResponseOutputText,
	ResponseReasoningItem,
	ResponseStreamEvent,
} from "openai/resources/responses/responses.js";
import {
	countHistoryWork,
	freezeOwnedJson,
	historyWorkFallback,
	providerMessagePrefix,
	recordProviderInput,
} from "../history-work.ts";
import { INVALID_IMAGE_PLACEHOLDER, modelImageProjection, normalizeImageDataUrl } from "../image-support.ts";
import { calculateCost } from "../models.ts";
import {
	isToolSchemaSearchDetails,
	searchDeferredToolSchemas,
	TOOL_SCHEMA_SEARCH_DETAILS_KIND,
	TOOL_SCHEMA_SEARCH_NAME,
	type ToolSchemaDisclosurePlan,
} from "../tool-schema-disclosure.ts";
import type {
	Api,
	AssistantMessage,
	Context,
	ImageContent,
	Message,
	Model,
	ServiceTier,
	StopReason,
	TextContent,
	TextSignatureV1,
	ThinkingContent,
	Tool,
	ToolCall,
	Usage,
} from "../types.ts";
import { parseProviderReportedCost } from "../usage.ts";
import type { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { shortHash } from "../utils/hash.ts";
import { parseStreamingJson, settleToolArguments, stageToolArguments } from "../utils/json-parse.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import { createToolNameMap, type IndexedToolNameMap, type ToolNameMap } from "../utils/tool-names.ts";
import {
	beginResponsesFork,
	findResponsesPredecessor,
	type ResponsesFrame,
	ResponsesSearchCalls,
	rememberResponsesInput,
	withoutForeignThinking,
} from "./openai-responses-history.ts";
import { commitSuccessfulAssistantParse } from "./provider-runtime.ts";
import { joinTextContent, MessageTransformCursor } from "./transform-messages.ts";

// =============================================================================
// Utilities
// =============================================================================

const RESERVED_RESPONSES_TOOL_NAMES = new Set([
	"api_tool",
	"browser",
	"computer",
	"container",
	"file_search",
	"functions",
	"image_gen",
	"multi_tool_use",
	"python",
	"python_user_visible",
	"submodel_delegator",
	"terminal",
	"tool_search",
	"web",
]);

export function createOpenAIResponsesToolNameMap(tools: readonly Tool[]): IndexedToolNameMap {
	return createToolNameMap(tools, { reservedNames: RESERVED_RESPONSES_TOOL_NAMES });
}

function encodeTextSignatureV1(id: string, phase?: TextSignatureV1["phase"]): string {
	const payload: TextSignatureV1 = { v: 1, id };
	if (phase) payload.phase = phase;
	return JSON.stringify(payload);
}

function parseTextSignature(
	signature: string | undefined,
): { id: string; phase?: TextSignatureV1["phase"] } | undefined {
	if (!signature) return undefined;
	if (signature.startsWith("{")) {
		try {
			const parsed = JSON.parse(signature) as Partial<TextSignatureV1>;
			if (parsed.v === 1 && typeof parsed.id === "string") {
				if (parsed.phase === "commentary" || parsed.phase === "final_answer") {
					return { id: parsed.id, phase: parsed.phase };
				}
				return { id: parsed.id };
			}
		} catch {
			// Fall through to legacy plain-string handling.
		}
	}
	return { id: signature };
}

export interface OpenAIResponsesStreamOptions {
	toolNameMap?: ToolNameMap;
	toolSearch?: { plan: ToolSchemaDisclosurePlan; strict: boolean | null };
	serviceTier?: ServiceTier;
	resolveServiceTier?: (
		responseServiceTier: ServiceTier | undefined,
		requestServiceTier: ServiceTier | undefined,
	) => ServiceTier | undefined;
	applyServiceTierPricing?: (usage: Usage, serviceTier: ServiceTier | undefined) => void;
}

export interface ConvertResponsesToolsOptions {
	strict?: boolean | null;
	/** Omit the strict field for transports whose wire schema rejects it, such as the Grok CLI proxy. */
	omitStrict?: boolean;
	/**
	 * Leave a union of object alternatives without a sibling `type: "object"`. The Grok transport reads an object node
	 * that has a `type` but no `properties` as a free-form object and returns `{}` for the argument, so a tool whose
	 * argument is a union (the routine tool's `schedule`) could never be called with it.
	 */
	unionWithoutObjectType?: boolean;
	toolNameMap?: ToolNameMap;
}

export interface ConvertResponsesMessagesOptions {
	/** Native Responses transport, before SDK serialization. Reused output items must stay read-only. */
	reuseAcceptedPrefix?: boolean;
	/** null omits image detail for transports such as ChatGPT Responses Lite. */
	imageDetail?: "auto" | null;
	/** Emit the explicit Responses message discriminator required by Lite transports. */
	includeMessageType?: boolean;
	requestFormat?: "openai" | "xai-cli";
	toolNameMap?: ToolNameMap;
	/**
	 * Client-executed tool search (ChatGPT Codex). A `tool_search` call and its result are sent as
	 * `tool_search_call` / `tool_search_output` items, and the output carries the loaded definitions, so the
	 * request's tool list never changes.
	 */
	toolSearch?: ToolSchemaDisclosurePlan;
}

interface InputTokenDetailsWithOrchestration {
	cached_tokens?: number;
	cache_write_tokens?: number;
	orchestration_input_tokens?: number;
	orchestration_input_cached_tokens?: number;
}

interface OutputTokenDetailsWithOrchestration extends Partial<OpenAI.Responses.ResponseUsage.OutputTokensDetails> {
	orchestration_output_tokens?: number;
}

function createResponseInputImage(imageUrl: string, imageDetail: "auto" | null): ResponseInputImage {
	const inputImage: ResponseInputImage = {
		type: "input_image",
		detail: imageDetail ?? "auto",
		image_url: imageUrl,
	};
	if (imageDetail === null) {
		// Responses Lite requires the image detail property to be absent.
		delete (inputImage as Partial<ResponseInputImage>).detail;
	}
	return inputImage;
}

function convertResponseImageBlock(
	item: ImageContent,
	imageDetail: "auto" | null,
): ResponseInputImage | ResponseInputText {
	const imageUrl = normalizeImageDataUrl(item);
	return imageUrl
		? createResponseInputImage(imageUrl, imageDetail)
		: { type: "input_text", text: INVALID_IMAGE_PLACEHOLDER };
}

function applyFuguUltraPricing<TApi extends Api>(model: Model<TApi>, usage: Usage): void {
	if (model.provider !== "fugu" || model.id !== "fugu-ultra") return;

	// Sakana pricing has a higher Fugu Ultra tier once context exceeds 272K tokens.
	// Source: https://console.sakana.ai/pricing
	const highContext = usage.input + usage.cacheRead > 272_000;
	const inputRate = highContext ? 10 : 5;
	const outputRate = highContext ? 45 : 30;
	const cacheReadRate = highContext ? 1 : 0.5;
	usage.cost.input = (inputRate / 1_000_000) * usage.input;
	usage.cost.output = (outputRate / 1_000_000) * usage.output;
	usage.cost.cacheRead = (cacheReadRate / 1_000_000) * usage.cacheRead;
	usage.cost.cacheWrite = 0;
	usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead;
}

export function applyOpenAIServiceTierPricing<TApi extends Api>(
	usage: Usage,
	serviceTier: ServiceTier | undefined,
	model: Pick<Model<TApi>, "id">,
): void {
	if (serviceTier === "ultrafast") {
		usage.cost.estimate = "base-rates";
		return;
	}
	const multiplier =
		serviceTier === "flex" ? 0.5 : serviceTier === "priority" ? (model.id === "gpt-5.5" ? 2.5 : 2) : 1;
	if (multiplier === 1) return;

	usage.cost.input *= multiplier;
	usage.cost.output *= multiplier;
	usage.cost.cacheRead *= multiplier;
	usage.cost.cacheWrite *= multiplier;
	usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
}

// =============================================================================
// Message conversion
// =============================================================================

export function buildResponsesInstructions(context: Context): string | undefined {
	return context.systemPrompt ? sanitizeSurrogates(context.systemPrompt) : undefined;
}

export function convertResponsesMessages<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	allowedToolCallProviders: ReadonlySet<string>,
	options?: ConvertResponsesMessagesOptions,
): ResponseInput {
	const proof =
		options?.reuseAcceptedPrefix && !options.toolNameMap ? providerMessagePrefix(context.messages) : undefined;
	const scope = proof
		? JSON.stringify([
				model.provider,
				model.api,
				model.id,
				model.baseUrl,
				model.input,
				model.supportedImageMimeTypes,
				options?.requestFormat,
				options?.includeMessageType,
				options?.imageDetail,
				options?.toolSearch?.mode,
				allowedToolCallProviders.has(model.provider),
				context.tools?.map((tool) => tool.name),
			])
		: "";
	const previous = proof?.previous && findResponsesPredecessor(proof.previous);
	const priorFrame = previous?.frame;
	const reusable = priorFrame?.systemPrompt === context.systemPrompt && priorFrame?.scope === scope;
	const from = reusable && previous ? Math.min(proof!.count, previous.reusableRows) : 0;
	const frame: ResponsesFrame =
		reusable && priorFrame
			? priorFrame
			: {
					scope,
					systemPrompt: context.systemPrompt,
					transform: new MessageTransformCursor(!!proof),
					output: [],
					checkpoints: [],
					names: proof ? createOpenAIResponsesToolNameMap(context.tools ?? []) : undefined,
					searches: new ResponsesSearchCalls(!!proof),
				};
	const imageDetail = options?.imageDetail === undefined ? "auto" : options.imageDetail;
	const useXaiCliFormat = options?.requestFormat === "xai-cli";
	const includeMessageType = useXaiCliFormat || options?.includeMessageType === true;
	const names = proof ? frame.names : options?.toolNameMap;
	let msgIndex = 0;
	if (reusable && previous) {
		beginResponsesFork(previous, from);
		// Each checkpoint describes the state immediately AFTER its source row.
		const checkpoint = frame.checkpoints[from - 1];
		frame.transform.rewind(checkpoint?.transform ?? 0);
		frame.names!.rewind(checkpoint?.names ?? context.tools?.length ?? 0);
		frame.searches.rewind(checkpoint?.search ?? 0);
		frame.output.length = checkpoint?.output ?? 0;
		frame.checkpoints.length = from;
		msgIndex = checkpoint?.messageIndex ?? 0;
	} else if (proof?.previous) {
		historyWorkFallback(context.messages, previous ? "responses-scope-changed" : "responses-predecessor-unavailable");
	} else if (!proof) {
		historyWorkFallback(context.messages, "responses-unversioned-input");
	}
	if (from === 0) {
		if (useXaiCliFormat && context.systemPrompt) {
			frame.output.push({
				type: "message",
				role: "system",
				content: sanitizeSurrogates(context.systemPrompt),
			});
		}
	}
	const stableOutput = frame.output.length;
	const normalizeIdPart = (part: string): string => {
		const sanitized = part.replace(/[^a-zA-Z0-9_-]/g, "_");
		const normalized = sanitized.length > 64 ? sanitized.slice(0, 64) : sanitized;
		return normalized.replace(/_+$/, "");
	};

	const buildForeignResponsesItemId = (itemId: string): string => {
		const normalized = `fc_${shortHash(itemId)}`;
		return normalized.length > 64 ? normalized.slice(0, 64) : normalized;
	};

	const normalizeToolCallId = (id: string, _targetModel: Model<TApi>, source: AssistantMessage): string => {
		if (!allowedToolCallProviders.has(model.provider)) return normalizeIdPart(id);
		if (!id.includes("|")) return normalizeIdPart(id);
		const [callId, itemId] = id.split("|");
		const normalizedCallId = normalizeIdPart(callId);
		const isForeignToolCall = source.provider !== model.provider || source.api !== model.api;
		let normalizedItemId = isForeignToolCall ? buildForeignResponsesItemId(itemId) : normalizeIdPart(itemId);
		// OpenAI Responses API requires item id to start with "fc"
		if (!normalizedItemId.startsWith("fc_")) {
			normalizedItemId = normalizeIdPart(`fc_${normalizedItemId}`);
		}
		return `${normalizedCallId}|${normalizedItemId}`;
	};

	const render = (transformedMessages: Message[], messages: ResponseInput): void => {
		for (const msg of transformedMessages) {
			if (msg.role === "user") {
				if (typeof msg.content === "string") {
					messages.push(
						useXaiCliFormat
							? { type: "message", role: "user", content: sanitizeSurrogates(msg.content) }
							: {
									...(includeMessageType ? { type: "message" as const } : {}),
									role: "user",
									content: [{ type: "input_text", text: sanitizeSurrogates(msg.content) }],
								},
					);
				} else {
					const content: ResponseInputContent[] = msg.content.map((item) =>
						item.type === "text"
							? { type: "input_text" as const, text: sanitizeSurrogates(item.text) }
							: convertResponseImageBlock(item, imageDetail),
					);
					if (content.length === 0) continue;
					messages.push({
						...(includeMessageType ? { type: "message" as const } : {}),
						role: "user",
						content,
					});
				}
			} else if (msg.role === "assistant") {
				const output: ResponseInput = [];
				const assistantMsg = msg as AssistantMessage;
				const isDifferentModel =
					assistantMsg.model !== model.id &&
					assistantMsg.provider === model.provider &&
					assistantMsg.api === model.api;
				let textBlockIndex = 0;

				for (const block of msg.content) {
					if (block.type === "thinking") {
						if (block.thinkingSignature) {
							const reasoningItem = JSON.parse(block.thinkingSignature) as ResponseReasoningItem;
							if (useXaiCliFormat) {
								output.push({
									type: "reasoning",
									id: reasoningItem.id,
									summary: reasoningItem.summary,
									...(reasoningItem.encrypted_content
										? { encrypted_content: reasoningItem.encrypted_content }
										: {}),
								});
							} else {
								output.push(reasoningItem);
							}
						}
					} else if (block.type === "text") {
						const textBlock = block as TextContent;
						if (useXaiCliFormat) {
							output.push({
								type: "message",
								role: "assistant",
								content: sanitizeSurrogates(textBlock.text),
							});
							continue;
						}
						const parsedSignature = parseTextSignature(textBlock.textSignature);
						const fallbackMessageId =
							textBlockIndex === 0 ? `msg_pi_${msgIndex}` : `msg_pi_${msgIndex}_${textBlockIndex}`;
						textBlockIndex++;
						// OpenAI requires id to be max 64 characters
						let msgId = parsedSignature?.id;
						if (!msgId) {
							msgId = fallbackMessageId;
						} else if (msgId.length > 64) {
							msgId = `msg_${shortHash(msgId)}`;
						}
						output.push({
							type: "message",
							role: "assistant",
							content: [{ type: "output_text", text: sanitizeSurrogates(textBlock.text), annotations: [] }],
							status: "completed",
							id: msgId,
							phase: parsedSignature?.phase,
						} satisfies ResponseOutputMessage);
					} else if (block.type === "toolCall") {
						const toolCall = block as ToolCall;
						const [callId, itemIdRaw] = toolCall.id.split("|");
						let itemId: string | undefined = itemIdRaw;

						if (
							model.api === "openai-codex-responses" &&
							(toolCall.toolSearch ||
								(options?.toolSearch?.mode === "native" && toolCall.name === TOOL_SCHEMA_SEARCH_NAME))
						) {
							frame.searches.remember(callId, toolCall.toolSearch);
							output.push({
								type: "tool_search_call",
								...(toolCall.toolSearch?.id ? { id: toolCall.toolSearch.id } : {}),
								call_id: callId,
								execution: "client",
								status: "completed",
								arguments: proof ? structuredClone(toolCall.arguments) : toolCall.arguments,
							});
							continue;
						}

						// For different-model messages, set id to undefined to avoid pairing validation.
						// OpenAI tracks which fc_xxx IDs were paired with rs_xxx reasoning items.
						// By omitting the id, we avoid triggering that validation (like cross-provider does).
						if (isDifferentModel && itemId?.startsWith("fc_")) {
							itemId = undefined;
						}

						output.push({
							type: "function_call",
							id: useXaiCliFormat ? undefined : itemId,
							call_id: callId,
							name: names?.toProviderName(toolCall.name) ?? toolCall.name,
							arguments: JSON.stringify(toolCall.arguments),
						});
					}
				}
				if (output.length === 0) continue;
				messages.push(...output);
			} else if (msg.role === "toolResult") {
				const [searchCallId] = (msg.toolCallId || "").split("|");
				if (frame.searches.entries.has(searchCallId)) {
					// Old transcripts lack a captured result. Never reconstruct their past from today's registry.
					const captured = msg.toolSearch ?? frame.searches.entries.get(searchCallId);
					messages.push({
						type: "tool_search_output",
						call_id: searchCallId,
						status: "completed",
						execution: "client",
						tools: convertResponsesTools(msg.isError ? [] : (captured?.tools ?? []), {
							strict: captured?.strict ?? null,
						}).map((tool) => ({
							...tool,
							defer_loading: true,
						})),
					});
					msgIndex++;
					continue;
				}
				const textResult = joinTextContent(msg.content);
				const hasImages = msg.content.some((c): c is ImageContent => c.type === "image");
				const hasText = textResult.length > 0;
				const [callId] = (msg.toolCallId || "").split("|");

				let output: string | ResponseFunctionCallOutputItemList;
				if (hasImages && model.input.includes("image")) {
					const contentParts: ResponseFunctionCallOutputItemList = [];
					if (hasText) contentParts.push({ type: "input_text", text: sanitizeSurrogates(textResult) });
					for (const block of msg.content) {
						if (block.type === "image") contentParts.push(convertResponseImageBlock(block, imageDetail));
					}
					output = contentParts;
				} else {
					output = sanitizeSurrogates(hasText ? textResult : "(see attached image)");
				}

				messages.push({
					type: "function_call_output",
					call_id: callId,
					output,
				});
			}
			msgIndex++;
		}
	};
	const projectImages = modelImageProjection(model);
	const scratch: Message[] = [];
	for (let i = from; i < context.messages.length; i++) {
		const message = withoutForeignThinking(context.messages[i]!, model);
		frame.transform.append(projectImages ? projectImages(message) : message, model, scratch, normalizeToolCallId);
		render(scratch, frame.output);
		scratch.length = 0;
		if (proof)
			frame.checkpoints.push({
				output: frame.output.length,
				messageIndex: msgIndex,
				transform: frame.transform.checkpoint,
				names: frame.names!.checkpoint,
				search: frame.searches.checkpoint,
			});
	}
	// An open tool group is provisional. Its synthetic results are emitted but never stored in the prefix.
	if (proof) {
		for (let i = reusable && from ? stableOutput : 0; i < frame.output.length; i++) freezeOwnedJson(frame.output[i]);
		countHistoryWork(context.messages, "copiedRows", frame.output.length);
	}
	const result = proof ? frame.output.slice() : frame.output;
	frame.transform.finish(scratch);
	render(scratch, result);
	countHistoryWork(context.messages, "wireRowsConverted", context.messages.length - from);
	if (proof?.previous && proof.count > from) countHistoryWork(context.messages, "oldRowsRead", proof.count - from);
	countHistoryWork(context.messages, "emittedRows", result.length);
	if (proof) {
		for (let index = frame.output.length; index < result.length; index++) freezeOwnedJson(result[index]);
		Object.freeze(result);
		const predecessor = reusable && from ? previous?.emitted.deref() : undefined;
		recordProviderInput(result, context.messages, predecessor ? stableOutput : 0, predecessor);
		rememberResponsesInput(frame, context.messages, result);
	}
	return result;
}

// =============================================================================
// Tool conversion
// =============================================================================

const unionTypeFreeSchemas = new WeakMap<object, unknown>();

/** The schema with `type` removed from every node that is a union (`anyOf`) of alternatives and declares no `properties` of its own. */
function withoutUnionObjectType(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(withoutUnionObjectType);
	if (typeof schema !== "object" || schema === null) return schema;
	const cached = unionTypeFreeSchemas.get(schema);
	if (cached !== undefined) return cached;
	const node = schema as Record<string, unknown>;
	const result: Record<string, unknown> = {};
	for (const key of Object.keys(node)) {
		if (key === "type" && node.type === "object" && Array.isArray(node.anyOf) && node.properties === undefined)
			continue;
		result[key] = withoutUnionObjectType(node[key]);
	}
	unionTypeFreeSchemas.set(schema, result);
	return result;
}

export function convertResponsesTools(tools: Tool[], options?: ConvertResponsesToolsOptions): OpenAITool[] {
	const strict = options?.strict === undefined ? false : options.strict;
	return tools.map((tool) => {
		const converted: Extract<OpenAITool, { type: "function" }> = {
			type: "function",
			name: options?.toolNameMap?.toProviderName(tool.name) ?? tool.name,
			description: tool.description,
			parameters: (options?.unionWithoutObjectType === true
				? withoutUnionObjectType(tool.parameters)
				: tool.parameters) as any, // TypeBox already generates JSON Schema
			strict,
		};
		if (options?.omitStrict === true) {
			// The installed Grok CLI omits this field, while the OpenAI SDK type requires it.
			delete (converted as Partial<typeof converted>).strict;
		}
		return converted;
	});
}

// =============================================================================
// Stream processing
// =============================================================================

const REASONING_SUMMARY_DELIMITER_ONLY = /^<!--\s*-->$/;
const REASONING_SUMMARY_EMPTY_HTML_COMMENT = /(?:\n\s*)*<!--\s*-->\s*$/;

function isReasoningSummaryDelimiterOnly(text: string): boolean {
	return REASONING_SUMMARY_DELIMITER_ONLY.test(text.trim());
}

function cleanReasoningSummaryText(text: string): string {
	if (isReasoningSummaryDelimiterOnly(text)) return "";
	return text.replace(REASONING_SUMMARY_EMPTY_HTML_COMMENT, "").trimEnd();
}

function normalizeReasoningSummaryText(parts: readonly { text?: string }[] | undefined): string {
	return (parts ?? [])
		.map((part) => cleanReasoningSummaryText(part.text ?? ""))
		.filter((text) => text.trim().length > 0)
		.join("\n\n");
}

export async function processResponsesStream<TApi extends Api>(
	openaiStream: AsyncIterable<ResponseStreamEvent>,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	model: Model<TApi>,
	options?: OpenAIResponsesStreamOptions,
): Promise<void> {
	/** The definitions a search returns, captured at the request that made it so a replay never re-derives them. */
	const captureToolSearch = (rawArguments: unknown, id: string | undefined): NonNullable<ToolCall["toolSearch"]> => {
		const args: unknown = typeof rawArguments === "string" ? parseStreamingJson(rawArguments) : rawArguments;
		const details = {
			kind: TOOL_SCHEMA_SEARCH_DETAILS_KIND,
			...(args && typeof args === "object" && !Array.isArray(args) ? args : {}),
			maxResults: args && typeof args === "object" && "maxResults" in args ? args.maxResults : 5,
		};
		const search = options?.toolSearch;
		const tools =
			search && isToolSchemaSearchDetails(details)
				? searchDeferredToolSchemas(search.plan, details.query, details.maxResults)
				: [];
		return {
			...(id ? { id } : {}),
			strict: search?.strict ?? null,
			tools: structuredClone(
				tools.map((tool) => ({
					name: options?.toolNameMap?.toProviderName(tool.name) ?? tool.name,
					description: tool.description,
					parameters: tool.parameters,
				})),
			),
		};
	};
	const normalizeToolSearchItem = (item: ResponseOutputItem) => {
		// Responses Lite delivers the search as a plain function call named for the tool; it is answered with the same
		// `tool_search_output` item, so its definitions are captured like a native call's.
		if (item.type === "function_call") {
			const name = options?.toolNameMap?.toOriginalName(item.name) ?? item.name;
			return options?.toolSearch && name === TOOL_SCHEMA_SEARCH_NAME
				? { ...item, toolSearch: captureToolSearch(item.arguments, undefined) }
				: item;
		}
		if (item.type !== "tool_search_call") return item;
		// Server searches do not request a local execution. A missing call id cannot pair with a result.
		if (item.execution !== "client" || !item.call_id) return undefined;
		return {
			type: "function_call" as const,
			id: item.id,
			call_id: item.call_id,
			name: TOOL_SCHEMA_SEARCH_NAME,
			arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}),
			toolSearch: captureToolSearch(item.arguments, item.id),
		};
	};
	let currentItem: ResponseReasoningItem | ResponseOutputMessage | ResponseFunctionToolCall | null = null;
	let currentBlock: ThinkingContent | TextContent | (ToolCall & { partialJson?: string }) | null = null;
	let currentReasoningSummaryPartText = "";
	let sawTerminalResponseEvent = false;
	let committedSuccessfulTerminal = false;
	let reportedCost: number | undefined;
	const reasoningBlocksById = new Map<string, ThinkingContent>();
	const blocks = output.content;
	const blockIndex = () => blocks.length - 1;
	const ensureMessageOutputTextPart = (): ResponseOutputText | undefined => {
		if (currentItem?.type !== "message") return undefined;
		const lastPart = currentItem.content[currentItem.content.length - 1];
		if (lastPart?.type === "output_text") return lastPart;
		const part: ResponseOutputText = { type: "output_text", text: "", annotations: [] };
		currentItem.content.push(part);
		return part;
	};
	const ensureMessageRefusalPart = (): ResponseOutputRefusal | undefined => {
		if (currentItem?.type !== "message") return undefined;
		const lastPart = currentItem.content[currentItem.content.length - 1];
		if (lastPart?.type === "refusal") return lastPart;
		const part: ResponseOutputRefusal = { type: "refusal", refusal: "" };
		currentItem.content.push(part);
		return part;
	};
	const backfillReasoningSignatures = (responseOutput: ResponseReasoningItem[]): void => {
		for (const item of responseOutput) {
			if (!item.encrypted_content) continue;
			const block = reasoningBlocksById.get(item.id);
			if (!block?.thinkingSignature) continue;

			const storedItem = JSON.parse(block.thinkingSignature) as ResponseReasoningItem;
			if (storedItem.encrypted_content) continue;
			block.thinkingSignature = JSON.stringify({ ...storedItem, encrypted_content: item.encrypted_content });
		}
	};
	const finalizedOutputItemKeys = new Set<string>();
	const functionCallBlocksByItemId = new Map<string, ToolCall & { partialJson?: string }>();
	const functionCallBlocksByCallId = new Map<string, ToolCall & { partialJson?: string }>();
	const outputItemKeys = (item: { type: string; id?: string | null; call_id?: string }): string[] => {
		if (item.type === "reasoning" || item.type === "message") {
			return item.id ? [`${item.type}:${item.id}`] : [];
		}
		if (item.type === "function_call") {
			const keys: string[] = [];
			if (item.id) keys.push(`function_call:id:${item.id}`);
			if (item.call_id) keys.push(`function_call:call:${item.call_id}`);
			keys.push(`function_call:${item.call_id ?? ""}|${item.id ?? ""}`);
			return keys;
		}
		return [];
	};
	const registerFunctionCallBlock = (
		item: { id?: string | null; call_id?: string },
		block: ToolCall & { partialJson?: string },
	): void => {
		if (item.id) functionCallBlocksByItemId.set(item.id, block);
		if (item.call_id) functionCallBlocksByCallId.set(item.call_id, block);
	};
	const findFunctionCallBlock = (
		item: ResponseFunctionToolCall,
	): (ToolCall & { partialJson?: string }) | undefined => {
		const id = `${item.call_id}|${item.id}`;
		const byExactId = output.content.find(
			(candidate): candidate is ToolCall & { partialJson?: string } =>
				candidate.type === "toolCall" && candidate.id === id,
		);
		if (byExactId) return byExactId;
		if (item.id) {
			const byItemId = functionCallBlocksByItemId.get(item.id);
			if (byItemId) return byItemId;
		}
		if (item.call_id) {
			const byCallId = functionCallBlocksByCallId.get(item.call_id);
			if (byCallId) return byCallId;
		}
		if (currentBlock?.type === "toolCall") return currentBlock;
		return undefined;
	};
	const contentIndexOf = (block: AssistantMessage["content"][number]): number => output.content.indexOf(block);
	const applyCompletedOutputItem = (
		responseItem:
			| ResponseReasoningItem
			| ResponseOutputMessage
			| ResponseFunctionToolCall
			| Extract<ResponseOutputItem, { type: "tool_search_call" }>,
		emit: boolean,
	): void => {
		const item = normalizeToolSearchItem(responseItem);
		if (!item || (item.type !== "reasoning" && item.type !== "message" && item.type !== "function_call")) return;
		const keys = outputItemKeys(item);
		if (keys.some((key) => finalizedOutputItemKeys.has(key))) return;

		if (item.type === "reasoning") {
			if (item.summary) {
				item.summary = item.summary
					.map((part) => ({ ...part, text: cleanReasoningSummaryText(part.text ?? "") }))
					.filter((part) => part.text.trim().length > 0);
			}
			const summaryText = normalizeReasoningSummaryText(item.summary);
			const contentText = item.content?.map((part) => part.text).join("\n\n") || "";
			let block = item.id ? reasoningBlocksById.get(item.id) : undefined;
			if (!block && currentBlock?.type === "thinking") block = currentBlock;
			const isNew = !block;
			if (!block) {
				block = { type: "thinking", thinking: "" };
				output.content.push(block);
			}
			block.thinking = summaryText || contentText || block.thinking;
			block.thinkingSignature = JSON.stringify(item);
			if (item.id) reasoningBlocksById.set(item.id, block);
			if (emit) {
				const contentIndex = contentIndexOf(block);
				if (isNew) {
					stream.push({ type: "thinking_start", contentIndex, partial: output });
				}
				stream.push({
					type: "thinking_end",
					contentIndex,
					content: block.thinking,
					partial: output,
				});
			}
			if (currentBlock === block) currentBlock = null;
			for (const key of keys) finalizedOutputItemKeys.add(key);
			return;
		}

		if (item.type === "message") {
			const text = (item.content ?? [])
				.map((part) => (part.type === "output_text" ? part.text : part.refusal))
				.join("");
			let block: TextContent | undefined;
			if (currentBlock?.type === "text") {
				block = currentBlock;
			} else if (item.id) {
				block = output.content.find(
					(candidate): candidate is TextContent =>
						candidate.type === "text" && parseTextSignature(candidate.textSignature)?.id === item.id,
				);
			}
			// xAI/Grok emits message.added + deltas, then function_call items, then
			// message.done / response.output. currentBlock has already moved to the
			// tool; the live text block must be reused or the same sentence is stored
			// twice (unsigned before tools, signed after).
			if (!block) {
				block = [...output.content]
					.reverse()
					.find(
						(candidate): candidate is TextContent =>
							candidate.type === "text" &&
							!candidate.textSignature &&
							(candidate.text === "" ||
								text === "" ||
								text.startsWith(candidate.text) ||
								candidate.text.startsWith(text)),
					);
			}
			const isNew = !block;
			if (!block) {
				block = { type: "text", text: "" };
				output.content.push(block);
			}
			if (text.length > 0) block.text = text;
			if (item.id) block.textSignature = encodeTextSignatureV1(item.id, item.phase ?? undefined);
			if (emit) {
				const contentIndex = contentIndexOf(block);
				if (isNew) {
					stream.push({ type: "text_start", contentIndex, partial: output });
				}
				stream.push({ type: "text_end", contentIndex, content: block.text, partial: output });
			}
			if (currentBlock === block) currentBlock = null;
			for (const key of keys) finalizedOutputItemKeys.add(key);
			return;
		}

		const id = `${item.call_id}|${item.id}`;
		let block = findFunctionCallBlock(item);
		const isNew = !block;
		if (!block) {
			block = {
				type: "toolCall",
				id,
				name: options?.toolNameMap?.toOriginalName(item.name) ?? item.name,
				arguments: {},
			};
			output.content.push(block);
		} else {
			block.id = id;
			block.name = options?.toolNameMap?.toOriginalName(item.name) ?? item.name;
		}
		block.arguments = parseStreamingJson(
			"toolSearch" in item ? item.arguments : block.partialJson || item.arguments || "{}",
		);
		if ("toolSearch" in item) block.toolSearch = item.toolSearch;
		delete block.partialJson;
		registerFunctionCallBlock(item, block);
		if (emit) {
			const contentIndex = contentIndexOf(block);
			if (isNew) {
				stream.push({ type: "toolcall_start", contentIndex, partial: output });
			}
			stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
		}
		if (currentBlock === block) currentBlock = null;
		for (const key of keys) finalizedOutputItemKeys.add(key);
	};
	const applyResponseOutput = (
		responseOutput: NonNullable<
			Extract<ResponseStreamEvent, { type: "response.completed" | "response.incomplete" }>["response"]["output"]
		>,
	): void => {
		for (const item of responseOutput) {
			if (
				item.type === "reasoning" ||
				item.type === "message" ||
				item.type === "function_call" ||
				item.type === "tool_search_call"
			) {
				applyCompletedOutputItem(item, true);
			}
		}
		if (!currentBlock) return;
		const contentIndex = blockIndex();
		if (currentBlock.type === "text") {
			stream.push({ type: "text_end", contentIndex, content: currentBlock.text, partial: output });
		} else if (currentBlock.type === "thinking") {
			stream.push({
				type: "thinking_end",
				contentIndex,
				content: currentBlock.thinking,
				partial: output,
			});
		} else {
			delete currentBlock.partialJson;
			stream.push({ type: "toolcall_end", contentIndex, toolCall: currentBlock, partial: output });
		}
		currentBlock = null;
	};
	const finalizeResponse = (
		response: Extract<ResponseStreamEvent, { type: "response.completed" | "response.incomplete" }>["response"],
	): void => {
		sawTerminalResponseEvent = true;
		backfillReasoningSignatures((response.output ?? []).filter((item) => item.type === "reasoning"));
		if (response?.id) {
			output.responseId = response.id;
		}
		const providerCost = parseProviderReportedCost(
			(response.usage as { cost?: unknown } | undefined)?.cost,
			reportedCost,
		);
		if (response?.usage) {
			const inputDetails = response.usage.input_tokens_details as InputTokenDetailsWithOrchestration | undefined;
			const outputDetails = response.usage.output_tokens_details as OutputTokenDetailsWithOrchestration | undefined;
			const cachedTokens = inputDetails?.cached_tokens || 0;
			const cacheWriteTokens = inputDetails?.cache_write_tokens || 0;
			let inputTokens = Math.max(0, (response.usage.input_tokens || 0) - cachedTokens - cacheWriteTokens);
			let outputTokens = response.usage.output_tokens || 0;
			let cacheReadTokens = cachedTokens;
			const totalTokens = response.usage.total_tokens || 0;
			if (model.provider === "fugu") {
				const orchestrationInputTokens = inputDetails?.orchestration_input_tokens || 0;
				const orchestrationInputCachedTokens = inputDetails?.orchestration_input_cached_tokens || 0;
				const orchestrationOutputTokens = outputDetails?.orchestration_output_tokens || 0;
				inputTokens += orchestrationInputTokens;
				cacheReadTokens += orchestrationInputCachedTokens;
				outputTokens += orchestrationOutputTokens;
			}
			output.usage = {
				// OpenAI includes cached tokens in input_tokens, so subtract to get non-cached input.
				// Sakana Fugu Ultra also reports billable orchestration tokens in token details fields.
				// Source: https://console.sakana.ai/pricing#usage-field-details
				input: inputTokens,
				output: outputTokens,
				cacheRead: cacheReadTokens,
				cacheWrite: cacheWriteTokens,
				totalTokens,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: providerCost ?? 0 },
			};
			const reasoningTokens = outputDetails?.reasoning_tokens;
			if (
				typeof reasoningTokens === "number" &&
				Number.isSafeInteger(reasoningTokens) &&
				reasoningTokens >= 0 &&
				reasoningTokens <= (response.usage.output_tokens ?? 0)
			) {
				output.usage.details = { reasoningTokens };
			}
		}
		calculateCost(model, output.usage, {
			// response.usage is absent on some streams; this call sits outside the guard above.
			providerSuppliedTotal: providerCost !== undefined,
		});
		applyFuguUltraPricing(model, output.usage);
		if (options?.applyServiceTierPricing) {
			const serviceTier = options.resolveServiceTier
				? options.resolveServiceTier(response?.service_tier, options.serviceTier)
				: (response?.service_tier ?? options.serviceTier);
			options.applyServiceTierPricing(output.usage, serviceTier);
			if (output.usage.cost.estimate === "base-rates" && providerCost === undefined) {
				output.diagnostics = [
					...(output.diagnostics ?? []),
					{
						type: "service_tier_cost_estimate",
						timestamp: Date.now(),
						details: { serviceTier, estimate: "base-rates", tierPricing: "unavailable" },
					},
				];
			}
		}
		// Model/tier estimators still price the components; an actual reported total wins last.
		if (providerCost !== undefined) {
			output.usage.cost.total = providerCost;
			delete output.usage.cost.estimate;
		}
		reportedCost = providerCost;
		applyResponseOutput(response.output ?? []);
		// Map status to stop reason. An incomplete response is a length stop only when the output cap
		// ended it; any other reason (a content filter) ended the answer early and is reported as such.
		output.stopReason = mapStopReason(response?.status);
		const incompleteReason = response?.status === "incomplete" ? response.incomplete_details?.reason : undefined;
		if (incompleteReason && incompleteReason !== "max_output_tokens") {
			output.stopReason = "error";
			output.errorMessage = `Response incomplete: ${incompleteReason}`;
		}
		if (output.content.some((b) => b.type === "toolCall") && output.stopReason === "stop") {
			output.stopReason = "toolUse";
		}
		if (output.stopReason !== "error" && output.stopReason !== "aborted") {
			committedSuccessfulTerminal = true;
			commitSuccessfulAssistantParse(output);
		}
	};

	try {
		for await (const event of openaiStream) {
			if (event.type === "response.created") {
				output.responseId = event.response.id;
			} else if (event.type === "response.output_item.added") {
				const item = normalizeToolSearchItem(event.item);
				if (!item) continue;
				if (item.type === "reasoning") {
					currentItem = item;
					currentBlock = { type: "thinking", thinking: "" };
					currentReasoningSummaryPartText = "";
					output.content.push(currentBlock);
					if (item.id) reasoningBlocksById.set(item.id, currentBlock);
					stream.push({ type: "thinking_start", contentIndex: blockIndex(), partial: output });
				} else if (item.type === "message") {
					currentItem = item;
					currentBlock = { type: "text", text: "" };
					if (item.id) {
						currentBlock.textSignature = encodeTextSignatureV1(item.id, item.phase ?? undefined);
					}
					output.content.push(currentBlock);
					stream.push({ type: "text_start", contentIndex: blockIndex(), partial: output });
				} else if (item.type === "function_call") {
					currentItem = item;
					currentBlock = {
						type: "toolCall",
						id: `${item.call_id}|${item.id}`,
						name: options?.toolNameMap?.toOriginalName(item.name) ?? item.name,
						arguments: {},
						partialJson: item.arguments || "",
						...("toolSearch" in item ? { toolSearch: item.toolSearch } : {}),
					};
					output.content.push(currentBlock);
					registerFunctionCallBlock(item, currentBlock);
					stream.push({ type: "toolcall_start", contentIndex: blockIndex(), partial: output });
				}
			} else if (event.type === "response.reasoning_summary_part.added") {
				if (currentItem && currentItem.type === "reasoning") {
					currentItem.summary = currentItem.summary || [];
					currentItem.summary.push(event.part);
					currentReasoningSummaryPartText = event.part.text ?? "";
				}
			} else if (event.type === "response.reasoning_summary_text.delta") {
				if (currentItem?.type === "reasoning") {
					currentItem.summary = currentItem.summary || [];
					const lastPart = currentItem.summary[currentItem.summary.length - 1];
					if (lastPart) {
						lastPart.text += event.delta;
						currentReasoningSummaryPartText += event.delta;
					}
				}
			} else if (event.type === "response.reasoning_summary_part.done") {
				if (currentItem?.type === "reasoning" && currentBlock?.type === "thinking") {
					currentItem.summary = currentItem.summary || [];
					const lastPart = currentItem.summary[currentItem.summary.length - 1];
					const partText = cleanReasoningSummaryText(lastPart?.text ?? currentReasoningSummaryPartText);
					if (lastPart) {
						lastPart.text = partText;
					}
					if (partText.trim().length > 0) {
						const delta = `${partText}\n\n`;
						currentBlock.thinking += delta;
						stream.push({
							type: "thinking_delta",
							contentIndex: blockIndex(),
							delta,
							partial: output,
						});
					}
					currentReasoningSummaryPartText = "";
				}
			} else if (event.type === "response.reasoning_text.delta") {
				if (currentItem?.type === "reasoning" && currentBlock?.type === "thinking") {
					currentBlock.thinking += event.delta;
					stream.push({
						type: "thinking_delta",
						contentIndex: blockIndex(),
						delta: event.delta,
						partial: output,
					});
				}
			} else if (event.type === "response.content_part.added") {
				if (currentItem?.type === "message") {
					currentItem.content = currentItem.content || [];
					// Filter out ReasoningText, only accept output_text and refusal
					if (event.part.type === "output_text" || event.part.type === "refusal") {
						currentItem.content.push(event.part);
					}
				}
			} else if (event.type === "response.output_text.delta") {
				if (currentItem?.type === "message" && currentBlock?.type === "text") {
					const lastPart = ensureMessageOutputTextPart();
					if (lastPart) {
						currentBlock.text += event.delta;
						lastPart.text += event.delta;
						stream.push({
							type: "text_delta",
							contentIndex: blockIndex(),
							delta: event.delta,
							partial: output,
						});
					}
				}
			} else if (event.type === "response.refusal.delta") {
				if (currentItem?.type === "message" && currentBlock?.type === "text") {
					const lastPart = ensureMessageRefusalPart();
					if (lastPart) {
						currentBlock.text += event.delta;
						lastPart.refusal += event.delta;
						stream.push({
							type: "text_delta",
							contentIndex: blockIndex(),
							delta: event.delta,
							partial: output,
						});
					}
				}
			} else if (event.type === "response.function_call_arguments.delta") {
				if (currentItem?.type === "function_call" && currentBlock?.type === "toolCall") {
					currentBlock.partialJson = (currentBlock.partialJson ?? "") + event.delta;
					stageToolArguments(currentBlock, currentBlock.partialJson, event.delta);
					stream.push({
						type: "toolcall_delta",
						contentIndex: blockIndex(),
						delta: event.delta,
						partial: output,
					});
				}
			} else if (event.type === "response.function_call_arguments.done") {
				if (currentItem?.type === "function_call" && currentBlock?.type === "toolCall") {
					const previousPartialJson = currentBlock.partialJson;
					currentBlock.partialJson = event.arguments;
					currentBlock.arguments = parseStreamingJson(currentBlock.partialJson);
					settleToolArguments(currentBlock);

					if (previousPartialJson !== undefined && event.arguments.startsWith(previousPartialJson)) {
						const delta = event.arguments.slice(previousPartialJson.length);
						if (delta.length > 0) {
							stream.push({
								type: "toolcall_delta",
								contentIndex: blockIndex(),
								delta,
								partial: output,
							});
						}
					}
				}
			} else if (event.type === "response.output_item.done") {
				const item = event.item;
				if (
					item.type === "reasoning" ||
					item.type === "message" ||
					item.type === "function_call" ||
					item.type === "tool_search_call"
				) {
					applyCompletedOutputItem(item, true);
				}
			} else if (event.type === "response.completed" || event.type === "response.incomplete") {
				finalizeResponse(event.response);
			} else if (event.type === "error") {
				throw new Error(`Error Code ${event.code}: ${event.message}` || "Unknown error");
			} else if (event.type === "response.failed") {
				sawTerminalResponseEvent = true;
				const error = event.response?.error;
				const details = event.response?.incomplete_details;
				const msg = error
					? `${error.code || "unknown"}: ${error.message || "no message"}`
					: details?.reason
						? `incomplete: ${details.reason}`
						: "Unknown error (no error details in response)";
				throw new Error(msg);
			}
		}
	} catch (error) {
		if (committedSuccessfulTerminal) return;
		throw error;
	}
	if (!sawTerminalResponseEvent) {
		throw new Error("OpenAI Responses stream ended before a terminal response event");
	}
}

function mapStopReason(status: OpenAI.Responses.ResponseStatus | undefined): StopReason {
	if (!status) return "stop";
	switch (status) {
		case "completed":
			return "stop";
		case "incomplete":
			return "length";
		case "failed":
		case "cancelled":
			return "error";
		// These two are wonky ...
		case "in_progress":
		case "queued":
			return "stop";
		default: {
			const _exhaustive: never = status;
			throw new Error(`Unhandled stop reason: ${_exhaustive}`);
		}
	}
}
