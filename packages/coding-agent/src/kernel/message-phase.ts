/** Shared message phase module relocated into its owning architectural layer. */

import type { AssistantMessage, TextContent } from "@caupulican/pi-ai";

import { isAssistantCommentary } from "./assistant-answer.ts";
import { messageSourceOf } from "./message-revision.ts";
import { NO_ADDITIONAL_ANGLE_MARKER } from "./session/parent-input-custom-types.ts";
import type { SessionManager } from "./session/session-manager.ts";

/** Callers prove this was a nudge. Hold a possible control reply until more text or its terminal arrives. */
export function isProactiveDeclineText(message: AssistantMessage, streaming = false): boolean {
	if (message.stopReason !== "stop" || !Array.isArray(message.content)) return false;
	let text = "";
	for (const block of message.content) {
		if (block?.type === "thinking") continue;
		if (block?.type !== "text" || typeof block.text !== "string") return false;
		text += block.text;
		if (!NO_ADDITIONAL_ANGLE_MARKER.startsWith(text.trim())) return false;
	}
	return streaming || text.trim() === NO_ADDITIONAL_ANGLE_MARKER;
}

/** Paged messages are detached copies. Use their saved entry ID, or the original message's identity on reload. */
export function isSavedProactiveDecline(
	manager: Pick<SessionManager, "getProactiveAngleWakeEntryIds" | "getMessageEntryId">,
	message: AssistantMessage,
	entryId?: string,
): boolean {
	if (!isProactiveDeclineText(message)) return false;
	const id = entryId ?? manager.getMessageEntryId(messageSourceOf(message));
	return id !== undefined && manager.getProactiveAngleWakeEntryIds().has(id);
}

/** User-facing prose, optionally including commentary; control payloads never become conversation. */
export function isAssistantDisplayText(content: TextContent, showCommentary = false): boolean {
	return !isAssistantCommentary(content) || (showCommentary && !isStructuredPayload(content.text.trim()));
}

/** Project prose commentary onto the bounded activity lane; structured control payloads stay inspector-only. */
export function latestAssistantCommentaryLabel(message: AssistantMessage): string | undefined {
	for (let index = message.content.length - 1; index >= 0; index--) {
		const block = message.content[index];
		if (block?.type !== "text" || !isAssistantCommentary(block)) continue;
		const normalized = block.text.replace(/\s+/g, " ").trim();
		if (!normalized || isStructuredPayload(normalized)) continue;
		return normalized;
	}
	return undefined;
}

function isStructuredPayload(value: string): boolean {
	if (!(value.startsWith("{") && value.endsWith("}")) && !(value.startsWith("[") && value.endsWith("]"))) {
		return false;
	}
	try {
		const parsed: unknown = JSON.parse(value);
		return typeof parsed === "object" && parsed !== null;
	} catch {
		return false;
	}
}
