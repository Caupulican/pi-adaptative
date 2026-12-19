/** Page the worker’s authorized reply requests, keeping peer text bounded and marked as untrusted. */

import type { BotMessageList, BotOpenReplyRequest } from "../delegation/bot-message-contract.ts";
import type { WorkerAgentMessage } from "../delegation/worker-agent-control.ts";
import { wrapUntrustedText } from "../security/untrusted-boundary.ts";
import { codePointBoundary } from "../util/code-point-boundary.ts";

const PAGE_SIZE = 8;
const PREVIEW_CHARS = 512;
const DETAIL_CHARS = 4096;

function pageEnd(text: string, offset: number, limit: number): number {
	if (offset > text.length || codePointBoundary(text, offset) !== offset) throw new Error("Invalid reply offset.");
	const end = Math.min(offset + limit, text.length);
	return codePointBoundary(text, end);
}

function project(message: WorkerAgentMessage, offset: number, end: number): BotOpenReplyRequest {
	return {
		replyToMessageId: message.messageId,
		sender: message.botPeer?.sender ?? message.senderAgentId ?? "unknown",
		untrustedText: wrapUntrustedText(message.content.slice(offset, end), "bot reply request"),
		totalChars: message.content.length,
	};
}

/** A view of the already-authorized mailbox snapshot; no display text establishes authority. */
export function botReplyView(
	requests: readonly WorkerAgentMessage[],
	replyToMessageId: string | undefined,
	offset: number | undefined,
): Pick<BotMessageList, "openRequests" | "totalOpenRequests" | "nextOffset"> {
	if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) throw new Error("Invalid reply offset.");
	const start = offset ?? 0;
	if (replyToMessageId !== undefined) {
		const request = requests.find((message) => message.messageId === replyToMessageId);
		if (!request) throw new Error("Reply request is unavailable.");
		const end = pageEnd(request.content, start, DETAIL_CHARS);
		return {
			openRequests: [project(request, start, end)],
			totalOpenRequests: requests.length,
			...(end < request.content.length ? { nextOffset: end } : {}),
		};
	}
	if (requests.length === 0 && offset === undefined) return {};
	const page = requests.slice(start, start + PAGE_SIZE);
	return {
		openRequests: page.map((message) => project(message, 0, pageEnd(message.content, 0, PREVIEW_CHARS))),
		totalOpenRequests: requests.length,
		...(start + page.length < requests.length ? { nextOffset: start + page.length } : {}),
	};
}
