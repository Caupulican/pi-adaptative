/**
 * The addressing options a sender passes when it writes into a worker's mailbox: a peer's message, a broadcast, and the
 * orchestrator's session-root message. They name who wrote the message (`senderAgentId`, or `fromLeader` when a leader's
 * words are sent on its behalf) and the host-only tags a model-facing tool never sets. `worker-agent-control.ts` re-exports
 * these types, so callers keep importing them from there.
 */
import { parseTurnOriginRecord, type TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import type { BotPeerIdentity } from "../orchestration/bot-peer.ts";
import { MAX_WORKER_BRIEF_CHARS } from "../orchestration/worker-brief-attachment.ts";
import type { WorkerReceiptOrigin } from "../orchestration/worker-receipt-origin.ts";

/** The maximum full peer message or reply, including an attached body. */
export const MAX_WORKER_MESSAGE_CHARS = MAX_WORKER_BRIEF_CHARS;
/** On disk, older mailbox records store bodies up through this length in the content field directly. */
export const INLINE_WORKER_MESSAGE_CHARS = 4_096;

/** Preserve the established trim of inline coordination text and the exact body of an attached message. */
export function normalizeWorkerMessageContent(text: string): string {
	const trimmed = text.trim();
	return !trimmed || text.length <= INLINE_WORKER_MESSAGE_CHARS ? trimmed : text;
}

export function normalizeReplyContent(value: unknown, label = "Worker reply content"): string {
	if (typeof value !== "string") throw new TypeError(`${label} is invalid.`);
	const normalized = normalizeWorkerMessageContent(value);
	if (!normalized || normalized.length > MAX_WORKER_MESSAGE_CHARS) {
		throw new TypeError(
			`${label} must contain from 1 through ${MAX_WORKER_MESSAGE_CHARS.toLocaleString("en-US")} characters.`,
		);
	}
	return normalized;
}

/**
 * Host-only: the words are another agent's (a bot's reply to the worker's mail), written by the session but not its own,
 * so the taint of the session's run does not travel with them; theirs does (`turnOrigin`, a third party's), or none.
 */
export interface AgentWords {
	readonly turnOrigin?: TurnOriginRecord;
}

export interface WorkerAgentMessageOptions {
	/** Host-verified aliases for a bot peer; routing still uses senderAgentId. */
	botPeer?: BotPeerIdentity;
	/** Host-only: peer evidence in an admitted group; never model-selected. */
	externalEvidence?: true;
	senderAgentId?: string;
	threadId?: string;
	expectReply?: boolean;
	/** Host-derived replay identity scoped to the caller, session, tool invocation, and action. */
	idempotencyKey?: string;
	/** Host-only, from the root path (see `SessionRootWorkerAgentMessageOptions`); never a model-facing field. */
	delegationObjectiveId?: string;
	/**
	 * Host-only: the live origin a host-driven write is admitted under, when its sender is not the one whose attempt
	 * is active (a leader's words, sent by the root session). Set only by the session-root path.
	 */
	receiptOrigin?: WorkerReceiptOrigin;
	/** Host-only, from the session-root path (`SessionRootWorkerAgentMessageOptions.agentWords`). */
	agentWords?: AgentWords;
	/** Canonical host provenance: direct owner chat with a bot or group. */
	ownerDirect?: true;
}

export interface WorkerAgentBroadcastOptions {
	senderAgentId?: string;
	threadId?: string;
	expectReply?: boolean;
	/** Call-level replay identity; the coordinator derives one stable identity per canonical target. */
	idempotencyKey: string;
}

export interface SessionRootWorkerAgentMessageOptions {
	threadId?: string;
	expectReply?: boolean;
	idempotencyKey?: string;
	/**
	 * Host-only: the orchestrator's words are for this delegation (its brief, update, resume or answer to the leader).
	 * A model-facing tool never sets it; an owner's chat leaves it out, so that turn is session work.
	 */
	delegationObjectiveId?: string;
	/**
	 * Host-only: the leader whose words these are, by its runtime agent id, when a leader sends them instead of the
	 * orchestrator (a nested goal's outcome or question to its parent, a parent's update to its child). The mailbox names
	 * that leader as the sender, so a reply routes back to it. Absent, the orchestrator is the sender.
	 */
	fromLeader?: string;
	/** Host-only: the words are another agent's, which the session hands on (`AgentWords`). */
	agentWords?: AgentWords;
	/** Canonical host provenance: direct owner chat with a bot or group. */
	ownerDirect?: true;
}

/** A send may not carry a reply reference: replies go through the dedicated inferred-destination reply control. */
export function rejectGenericReplyOptions(options: WorkerAgentMessageOptions): void {
	if ("replyToMessageId" in options) {
		throw new Error("Worker replies must use the dedicated inferred-destination reply control.");
	}
}

/** Validates optional third-party `turnOrigin` and host-only `ownerDirect` provenance for mailbox or enqueue admission. */
export function parseThirdPartyTurnAndOwnerDirect(
	turnOriginRaw: unknown,
	ownerDirectRaw: unknown,
	context: "mailbox" | "enqueue",
): { readonly turnOrigin?: TurnOriginRecord; readonly ownerDirect?: true } {
	const turnOrigin = turnOriginRaw === undefined ? undefined : parseTurnOriginRecord(turnOriginRaw);
	if (turnOriginRaw !== undefined && !turnOrigin?.thirdParty) {
		throw context === "enqueue"
			? new TypeError("A worker control message carries only a third-party turn origin.")
			: new Error("Worker agent mailbox message carries an invalid turn origin.");
	}
	if (ownerDirectRaw !== undefined && ownerDirectRaw !== true) {
		throw context === "enqueue"
			? new TypeError("Worker control owner-direct flag must be true.")
			: new Error("Worker agent mailbox message carries an invalid owner-direct flag.");
	}
	return { ...(turnOrigin ? { turnOrigin } : {}), ...(ownerDirectRaw === true ? { ownerDirect: true as const } : {}) };
}
