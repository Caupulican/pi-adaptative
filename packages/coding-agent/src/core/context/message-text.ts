/**
 * Projects bounded text out of message content blocks and out of the latest user prompt and assistant response without rebuilding history.
 */
import type { AssistantMessage, ImageContent, TextContent } from "@caupulican/pi-ai";
import { assistantResultText } from "../../kernel/assistant-answer.ts";
import type { AgentMessage } from "../../kernel/index.ts";
import {
	type MessageHistoryVersion,
	messageHistoryVersion,
	unchangedMessagePrefix,
} from "../../kernel/message-revision.ts";

/** Preserve every text block, including empty ones, for exact joined text and wire measurements. */
export function textBlockParts(content: readonly (TextContent | ImageContent)[]): string[] {
	const parts: string[] = [];
	for (const part of content) {
		if (part.type === "text") parts.push(part.text);
	}
	return parts;
}

export function textContentPrefix(content: string | readonly unknown[], maxChars = Number.POSITIVE_INFINITY): string {
	if (typeof content === "string") return content.length > maxChars ? content.slice(0, maxChars) : content;
	const chunks: string[] = [];
	let length = 0;
	let found = false;
	for (const part of content) {
		if (typeof part !== "object" || part === null || (part as { type?: unknown }).type !== "text") continue;
		const blockText = (part as { text?: unknown }).text;
		if (typeof blockText !== "string") continue;
		if (found) {
			if (length >= maxChars) return chunks.join("");
			chunks.push("\n");
			length++;
		} else {
			found = true;
		}
		const remaining = maxChars - length;
		if (remaining <= 0) return chunks.join("");
		if (blockText.length >= remaining) {
			chunks.push(blockText.slice(0, remaining));
			return chunks.join("");
		}
		chunks.push(blockText);
		length += blockText.length;
	}
	return chunks.join("");
}

interface UserPromptTail {
	readonly version: MessageHistoryVersion;
	readonly length: number;
	readonly maxChars: number;
	readonly text: string;
}

const userPromptTails = new WeakMap<AgentMessage, UserPromptTail>();

/** Project the latest provider-visible user prompt without rebuilding earlier context. */
export function latestUserPromptText(messages: readonly AgentMessage[], maxChars = Number.POSITIVE_INFINITY): string {
	const version = messageHistoryVersion(messages);
	const first = version ? messages[0] : undefined;
	const previous = first && version ? userPromptTails.get(first) : undefined;
	const retained =
		version &&
		previous &&
		Object.is(previous.maxChars, maxChars) &&
		unchangedMessagePrefix(previous.version, version) >= previous.length
			? previous
			: undefined;
	if (retained && retained.version === version) return retained.text;

	let result = retained?.text ?? "";
	for (let index = messages.length - 1; index >= (retained?.length ?? 0); index--) {
		const message = messages[index];
		if (message?.role !== "user") continue;
		const text = textContentPrefix(message.content, maxChars);
		if (typeof message.content === "string" || text.length > 0) {
			result = text;
			break;
		}
	}
	if (first && version) userPromptTails.set(first, { version, length: messages.length, maxChars, text: result });
	return result;
}

/** The latest assistant message, an aborted one included, without copying or reversing session history. */
export function latestAssistantMessage(messages: readonly AgentMessage[]): AssistantMessage | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role === "assistant") return message;
	}
	return undefined;
}

/** Project the latest non-empty assistant response without copying or reversing session history. */
export function latestAssistantText(
	messages: readonly AgentMessage[],
	visible?: (message: AssistantMessage) => boolean,
): string | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const candidate = messages[index];
		if (candidate?.role !== "assistant") continue;
		if (candidate.stopReason === "aborted" && candidate.content.length === 0) continue;
		if (visible && !visible(candidate)) continue;
		const text = assistantResultText(candidate).trim();
		// A conversation copy can pass over intermediate tool rounds. SDK callers still get the last response.
		if (text || !visible) return text || undefined;
	}
	return undefined;
}
