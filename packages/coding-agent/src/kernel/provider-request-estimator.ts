import { projectMessagesForModelImageSupport } from "@caupulican/pi-ai";
import { countHistoryWork, providerMessagePrefix } from "@caupulican/pi-ai/history-work";
import type { Api, Context, ImageContent, Message, Model, TextContent } from "@caupulican/pi-ai/types";
import { charsWithinEstimatedTokens, estimateTokensFromChars } from "./compaction/token-budget.ts";
import { messageContentRevision } from "./message-revision.ts";
import { PrefixFoldByFirstItem } from "./prefix-fold.ts";
import { visitJsonTokens } from "./utils/json-traversal.ts";

export const ESTIMATED_IMAGE_TOKENS = 1_200;
export const ESTIMATED_IMAGE_CHARS = charsWithinEstimatedTokens(ESTIMATED_IMAGE_TOKENS);

type JsonStringMeasure = (value: string) => number;

function measureJsonString(value: string, utf8: boolean, maximumLength: number): number {
	let length = 2;
	if (length > maximumLength) return maximumLength + 1;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (
			code === 0x22 ||
			code === 0x5c ||
			code === 0x08 ||
			code === 0x09 ||
			code === 0x0a ||
			code === 0x0c ||
			code === 0x0d
		) {
			length += 2;
		} else if (code < 0x20) {
			length += 6;
		} else if (code >= 0xd800 && code <= 0xdbff) {
			const next = value.charCodeAt(index + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				length += utf8 ? 4 : 2;
				index++;
			} else {
				length += 6;
			}
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			length += 6;
		} else if (!utf8 || code <= 0x7f) {
			length++;
		} else if (code <= 0x7ff) {
			length += 2;
		} else {
			length += 3;
		}
		if (length > maximumLength) return maximumLength + 1;
	}
	return length;
}

function jsonStringUtf16Length(value: string): number {
	return measureJsonString(value, false, Number.POSITIVE_INFINITY);
}

/** Exact UTF-8 byte length of a JSON string, or `maximumBytes + 1` once its bound is exceeded. */
export function measureJsonStringUtf8Bytes(value: string, maximumBytes = Number.POSITIVE_INFINITY): number {
	return measureJsonString(value, true, maximumBytes);
}

function unboxMeasuredJsonValue(value: object): unknown {
	if (value instanceof Number || value instanceof String || value instanceof Boolean) return value.valueOf();
	return value;
}

/** Exact UTF-16 length of JSON data without allocating its serialized copy. */
export function measureJsonLength(value: unknown): number | undefined {
	return measureJson(value, jsonStringUtf16Length, (literal) => literal.length);
}

function utf8LiteralLength(literal: string): number {
	let bytes = 0;
	for (const character of literal) {
		const codePoint = character.codePointAt(0)!;
		bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
	}
	return bytes;
}

/** Exact UTF-8 byte length of JSON data without allocating its serialized copy. */
export function measureJsonUtf8Bytes(value: unknown): number | undefined {
	return measureJson(value, measureJsonStringUtf8Bytes, utf8LiteralLength);
}

function measureJson(
	value: unknown,
	measureString: JsonStringMeasure,
	measureLiteral: JsonStringMeasure,
): number | undefined {
	let length = 0;
	const written = visitJsonTokens(
		value,
		unboxMeasuredJsonValue,
		(literal) => {
			length += measureLiteral(literal);
		},
		(string) => {
			length += measureString(string);
		},
	);
	return written ? length : undefined;
}

function semanticImageContent(
	content: (TextContent | ImageContent)[],
	addImageChars: () => void,
): (TextContent | ImageContent)[] {
	let changed = false;
	const projected = content.map((block) => {
		if (block.type !== "image") return block;
		changed = true;
		addImageChars();
		return { type: "image" as const, data: "", mimeType: block.mimeType };
	});
	return changed ? projected : content;
}

function semanticMessage(message: Message, addImageChars: () => void): unknown {
	switch (message.role) {
		case "user":
			return {
				role: message.role,
				content: Array.isArray(message.content)
					? semanticImageContent(message.content, addImageChars)
					: message.content,
			};
		case "assistant":
			return {
				role: message.role,
				content: message.content,
				api: message.api,
				provider: message.provider,
				model: message.model,
			};
		case "toolResult":
			return {
				role: message.role,
				toolCallId: message.toolCallId,
				toolName: message.toolName,
				content: semanticImageContent(message.content, addImageChars),
				isError: message.isError,
			};
		default:
			return message satisfies never;
	}
}

interface SemanticMessageMeasure {
	readonly revision: number;
	/** JSON length of the message's semantic projection, or the `null` length when unmeasurable. */
	readonly length: number;
	/** Image blocks the projection replaced, each worth ESTIMATED_IMAGE_CHARS. */
	readonly images: number;
	/** Non-text provider signatures or host-only metadata that skew chars/token calibration. */
	readonly opaqueNonText: boolean;
}

function hasOpaqueNonText(message: Message): boolean {
	if (message.role !== "assistant" || !Array.isArray(message.content)) return false;
	for (const block of message.content) {
		if (
			block.type === "thinking" &&
			(block.redacted === true ||
				(typeof block.thinkingSignature === "string" && block.thinkingSignature.length > 0))
		) {
			return true;
		}
		if (block.type === "text" && typeof block.textSignature === "string" && block.textSignature.length > 0) {
			return true;
		}
		if (
			block.type === "toolCall" &&
			((typeof block.thoughtSignature === "string" && block.thoughtSignature.length > 0) ||
				block.rawArguments !== undefined ||
				(Array.isArray(block.repairNotes) && block.repairNotes.length > 0))
		) {
			return true;
		}
	}
	return false;
}

/**
 * Per-message measurements, keyed by message identity. A request is estimated at least twice per
 * provider call (admission plus the non-compactable floor) over the WHOLE context, and messages are
 * usually keep their identity and content revision across requests,
 * so measuring every message on every request re-walked the entire transcript: 8% of host CPU over a
 * 1,500-turn session, growing with the transcript. Now only messages this process has never measured
 * or whose content revision changed are walked. `WeakMap`, so a message that leaves the context takes its measurement with it.
 */
const semanticMessageMeasures = new WeakMap<Message, SemanticMessageMeasure>();

function measureSemanticMessage(message: Message): SemanticMessageMeasure {
	const revision = messageContentRevision(message);
	const cached = semanticMessageMeasures.get(message);
	if (cached?.revision === revision) return cached;
	let images = 0;
	const projected = semanticMessage(message, () => {
		images += 1;
	});
	// `undefined` only for values JSON omits; a message is an object, so it serializes as `null` at worst.
	const measure: SemanticMessageMeasure = {
		revision,
		length: measureJsonLength(projected) ?? 4,
		images,
		opaqueNonText: hasOpaqueNonText(message),
	};
	semanticMessageMeasures.set(message, measure);
	return measure;
}

/**
 * The `[...]` length, image count, and opaque non-text count of a message array, summed once per
 * appended message: the per-message measure above is memoized, but adding up every message on every
 * request was still a full pass over the transcript, twice per provider call.
 */
const messagesMeasures = new PrefixFoldByFirstItem<
	Message,
	{ length: number; imageChars: number; opaqueCount: number }
>(
	() => ({ length: 2, imageChars: 0, opaqueCount: 0 }),
	(state, message, index) => {
		const measure = measureSemanticMessage(message);
		state.length += measure.length + (index > 0 ? 1 : 0);
		state.imageChars += measure.images * ESTIMATED_IMAGE_CHARS;
		state.opaqueCount += Number(measure.opaqueNonText);
	},
);

interface CertifiedMessageMeasure {
	readonly lengths: number[];
	readonly imageSizes: number[];
	readonly opaqueCounts: number[];
}

const certifiedMessageMeasures = new WeakMap<readonly Message[], CertifiedMessageMeasure>();
const imageFreeProviderMessages = new WeakSet<readonly Message[]>();

/** Record the planner's image-budget result only for its frozen, image-free wire. */
export function markImageFreeProviderMessages(messages: readonly Message[]): void {
	imageFreeProviderMessages.add(messages);
}

function measureProviderMessages(messages: Message[]): { length: number; imageChars: number; opaqueCount: number } {
	const proof = providerMessagePrefix(messages);
	if (!proof) return messagesMeasures.fold(messages);

	let measured = certifiedMessageMeasures.get(messages);
	if (!measured) {
		const earlier = proof.previous && certifiedMessageMeasures.get(proof.previous);
		const shared = earlier ? proof.count : 0;
		const canExtend = earlier?.lengths.length === shared + 1;
		const lengths = canExtend ? earlier.lengths : (earlier?.lengths.slice(0, shared + 1) ?? [2]);
		const imageSizes = canExtend ? earlier.imageSizes : (earlier?.imageSizes.slice(0, shared + 1) ?? [0]);
		const opaqueCounts = canExtend ? earlier.opaqueCounts : (earlier?.opaqueCounts.slice(0, shared + 1) ?? [0]);
		if (earlier && !canExtend) countHistoryWork(messages, "copiedRows", shared);
		if (!earlier) countHistoryWork(messages, "oldRowsRead", proof.count);
		for (let index = shared; index < messages.length; index++) {
			const measure = measureSemanticMessage(messages[index]!);
			lengths.push(lengths[index]! + measure.length + Number(index > 0));
			imageSizes.push(imageSizes[index]! + measure.images * ESTIMATED_IMAGE_CHARS);
			opaqueCounts.push(opaqueCounts[index]! + Number(measure.opaqueNonText));
		}
		measured = { lengths, imageSizes, opaqueCounts };
		certifiedMessageMeasures.set(messages, measured);
	}
	return {
		length: measured.lengths[messages.length]!,
		imageChars: measured.imageSizes[messages.length]!,
		opaqueCount: measured.opaqueCounts[messages.length]!,
	};
}

const MESSAGES_FIELD_LENGTH = jsonStringUtf16Length("messages") + 1;
const TOOLS_FIELD_LENGTH = jsonStringUtf16Length("tools") + 1;
const SYSTEM_PROMPT_FIELD_LENGTH = jsonStringUtf16Length("systemPrompt") + 1;

/**
 * The two bounded fields are still tens of kilobytes measured per request for the same answer:
 * the system prompt is one string repeated on nearly every request, and each projected tool
 * object is identity-stable across requests (provider-tool-projection memoizes it). Remembered
 * by value for the prompt and by identity per tool.
 */
let lastSystemPromptMeasure: { readonly prompt: string; readonly length: number } | undefined;
function systemPromptLength(prompt: string): number {
	if (lastSystemPromptMeasure && lastSystemPromptMeasure.prompt === prompt) return lastSystemPromptMeasure.length;
	const length = jsonStringUtf16Length(prompt);
	lastSystemPromptMeasure = { prompt, length };
	return length;
}

const toolMeasures = new WeakMap<object, number>();
function toolsLength(tools: readonly unknown[]): number {
	let length = 2;
	for (let index = 0; index < tools.length; index++) {
		const tool = tools[index];
		let measured: number | undefined;
		if (tool && typeof tool === "object") {
			measured = toolMeasures.get(tool);
			if (measured === undefined) {
				measured = measureJsonLength(tool) ?? 4;
				toolMeasures.set(tool, measured);
			}
		} else {
			measured = measureJsonLength(tool) ?? 4;
		}
		length += measured + (index > 0 ? 1 : 0);
	}
	return length;
}

/**
 * Bounded semantic planning estimate over the complete, already-materialized provider Context.
 *
 * Assembles the exact length of `{"systemPrompt":…,"messages":[…],"tools":…}` from the memoized
 * per-message measurements above plus a direct measurement of the two bounded fields, so the result
 * is byte-identical to measuring the assembled object -- pinned by test -- without walking messages
 * measured on an earlier request.
 */
function measureProviderRequest(context: Context, model?: Model<Api>) {
	const imageAwareMessages =
		model && !imageFreeProviderMessages.has(context.messages)
			? projectMessagesForModelImageSupport(context.messages, model)
			: context.messages;
	const measured = measureProviderMessages(imageAwareMessages);
	const messagesLength = measured.length;
	const imageChars = measured.imageChars;
	// Exact assembly of `{"systemPrompt":…,"messages":[…],"tools":…}`: braces, each present field's
	// name, colon and value, and a comma between fields. `undefined` fields are omitted, as JSON does.
	let serializedLength = 2;
	let fields = 0;
	if (context.systemPrompt !== undefined) {
		serializedLength += SYSTEM_PROMPT_FIELD_LENGTH + systemPromptLength(context.systemPrompt);
		fields += 1;
	}
	serializedLength += (fields > 0 ? 1 : 0) + MESSAGES_FIELD_LENGTH + messagesLength;
	fields += 1;
	if (context.tools !== undefined) {
		serializedLength += 1 + TOOLS_FIELD_LENGTH + toolsLength(context.tools);
	}
	return { serializedLength, imageChars, opaqueNonText: measured.opaqueCount > 0 };
}

export function estimateProviderRequestTokens(context: Context, model?: Model<Api>): number {
	const { serializedLength, imageChars } = measureProviderRequest(context, model);
	return estimateTokensFromChars(serializedLength + imageChars);
}

/** Measure the materialized text frame only. Images, opaque provider signatures, and host-only metadata skew chars/token calibration. */
export function measureProviderRequestChars(context: Context): number | undefined {
	try {
		const { serializedLength, imageChars, opaqueNonText } = measureProviderRequest(context);
		return imageChars || opaqueNonText ? undefined : serializedLength;
	} catch {
		// Optional calibration must never turn an otherwise usable request into a failed dispatch.
		return undefined;
	}
}
