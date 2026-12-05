/**
 * The durable admission journal of one channel, shared by every session of the agent directory. The file is the truth:
 * an inbound event is acknowledged to its provider only after it is held here, a duplicate event id finds its earlier
 * outcome, and a delivered batch keeps the address its reply goes back to. Every list is bounded; a third party's text
 * is kept only while it waits to be delivered and in a reply draft, and a notice for the owner only until the serving
 * session sends it.
 */

import { createHash } from "node:crypto";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { harnessLog } from "../../kernel/harness-log.ts";
import { awayDayAllowanceUntil } from "../routines/routine-away-spend.ts";
import { withFileLockSync, writeFileAtomicSync } from "../util/atomic-file.ts";
import { BoundedReadError, readOptionalBoundedTextFileSync } from "../util/bounded-file.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import { isOwnerTask, isTaskCommand, type OwnerTask, type OwnerTaskCommand } from "./owner-task.ts";

const JOURNAL_VERSION = 1;
/** Above every bounded list at its largest (128 messages and 32 drafts at their character caps, 4 bytes a character). */
const MAX_JOURNAL_BYTES = 4 * 1024 * 1024;
export const MAX_PENDING_MESSAGES = 128;
const MAX_SEEN = 1024;
export const SEEN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_HELD = 64;
const MAX_BATCHES = 64;
const MAX_DRAFTS = 32;
const MAX_GAPS = 32;
const MAX_ONBOARDING = 16;
/** The owner's private chats a channel pushes to. */
export const MAX_OWNER_CONVERSATIONS = 8;
/**
 * Push records kept for dedupe and the hourly rate: the latest ones of the last week. A week at a high rate holds
 * more, and the oldest go first; the hourly rate reads only the last hour, which always fits, while a key whose record
 * went may be pushed again.
 */
const MAX_OWNER_PUSHES = 512;
/** Notices left for the owner that the serving session has not sent yet. */
const MAX_OWNER_NOTICES = 32;
export const DAY_MS = 24 * 60 * 60 * 1000;
/** A waiting message is delivered within a day or becomes a gap. */
export const PENDING_EXPIRY_MS = DAY_MS;

export type ChannelHeldReason = "unverified" | "not_allowed" | "burst";
export type ChannelSeenOutcome = "pending" | "delivered" | "held" | "ignored" | "expired";

export interface ChannelPendingMessage {
	readonly eventDigest: string;
	readonly conversationKey: string;
	readonly address: string;
	readonly senderId: string;
	readonly senderLabel: string;
	readonly verified: boolean;
	readonly kind: "message" | "reaction";
	readonly text: string;
	readonly receivedAt: number;
	readonly admittedAt: number;
	/** The session a turn holding this message is being offered to: no other session delivers it meanwhile. */
	offeredTo?: string;
	/** That session's process, when it was offered (absent in a journal written before it was recorded). */
	offeredPid?: number;
	offeredAt?: number;
	/** The batch the offer delivers: one offer of several messages is one batch. */
	offeredBatch?: string;
	/** Offered by the daemon while no session was open: the offer charges the away spend bound until accepted. */
	offeredAway?: true;
	/**
	 * That offer's host runs on a model whose spend is not metered (a subscription login), so the offer reserves no
	 * dollars of the away bound. An earlier build ignores the field and reserves the per-run bound.
	 */
	offeredUnmetered?: true;
	/**
	 * Admitted as the owner's words (`ownerAdmission`): offered only as an owner turn, never in a third party's batch; one
	 * whose authority lapsed waits and expires. An earlier build ignores the field and delivers it as a third party's.
	 */
	readonly owner?: true;
	/** The persistent session running an offered owner turn when a separate session serves the channel. */
	offeredOwnerSessionId?: string;
}

export interface ChannelBatchRecord {
	readonly id: string;
	readonly sessionId: string;
	/** The session that ran an owner request when a separate session received its channel batch. */
	readonly ownerSessionId?: string;
	/** The accepting session's process (absent in a journal written before it was recorded). */
	readonly pid?: number;
	/** The holder generation token of the accepting session (`state.holder.gen`). */
	readonly holderGen?: string;
	/** Per-acceptance attempt identity distinguishing overlapping or retried acceptance turns. */
	readonly acceptanceId?: string;
	readonly conversationKey: string;
	readonly address: string;
	readonly eventDigests: readonly string[];
	/** Every sender of the batch was verified and allowlisted when it was admitted. */
	readonly allowlisted: boolean;
	readonly acceptedAt: number;
	state: "accepted" | "replied" | "drafted" | "unanswered";
	usd?: number;
	/** Delivered by the daemon while no session was open: it charges the away spend bound (`away-channels.ts`). */
	readonly away?: true;
	/** An owner turn: it charges the channel's owner pool, never the away bound or the channel's third-party bounds. */
	readonly owner?: true;
	/**
	 * Accepted while its spend was not metered (a subscription login, `ownerDollarsApply` false for an owner turn, the
	 * daemon's host model for a turn away): it charges no dollars to the owner pool, and a turn away reserves no per-run
	 * bound of the away bound, only its recorded metered spend, until its session moves to a metered model, which reserves
	 * it in the away reservations file (`reserveAwayChannelTurns`). An owner turn's mark is cleared when its session
	 * moves to a metered model (`OwnerMeteredMoves`), so the owner pool charges it from then on. An earlier build reserves
	 * that bound for a turn away.
	 */
	quota?: true;
	/** Adopted across a process restart while ordinary-work recovery holds custody; re-checked once recovery ends. */
	recovering?: true;
	/** Explicitly released by an away host closing cleanly (`markBatchRecovering`), permitting live-PID takeover. */
	released?: true;
	/** The owner sender's digest (`ownerSenderDigest`): the answer goes back only while that sender is still listed. */
	readonly senderDigest?: string;
	/** The held draft this owner turn performs, approved from the owner's chat: at most one turn per draft. */
	readonly approval?: string;
	/**
	 * The session entry of the answer this replied owner batch was sent while its request still worked: the request's
	 * final answer after it is owed to the same chat (`owner-late-answers.ts`). Cleared before that answer is sent, or
	 * moved to `lateSpendAfter` once reply delivery expires.
	 */
	lateAnswerAfter?: string;
	/** Preserved financial settlement cursor after 7-day reply expiry so already-incurred spend still charges the pool. */
	lateSpendAfter?: string;
	/** Metered spend added when settling the late answer (`owner-late-answers.ts`). */
	lateUsd?: number;
	/** When the late answer was settled, protecting the batch row from premature pruning. */
	lateSettledAt?: number;
}

/** A private chat an owner message was admitted from: where the owner's updates are pushed. */
export interface ChannelOwnerConversation {
	readonly selection?: OwnerTask;
	readonly conversationKey: string;
	readonly address: string;
	readonly senderDigest: string;
	readonly at: number;
}

/**
 * One push to the owner's chat, recorded before it is sent: `k` is `push:<key>`. A held action's presentation gets
 * `c`, the conversation it was shown to, and `at` again, once its send resolved.
 */
export interface ChannelOwnerPushRecord {
	readonly k: string;
	at: number;
	c?: string;
	/** Conversation whose presentation send failed ambiguously, suppressing automatic retries without claiming proof of delivery. */
	u?: string;
}

/**
 * A notice for the owner left by a session that does not serve the channel: the serving session sends it as the push of
 * `key` and removes it. One not sent within a day is dropped: what it told of is old by then.
 */
export interface ChannelOwnerNoticeRecord {
	readonly key: string;
	readonly text: string;
	readonly at: number;
	readonly retryAt?: number;
	readonly attempts?: number;
	readonly deliveredTo?: readonly string[];
	readonly ambiguousTo?: readonly string[];
	readonly permanentTo?: readonly string[];
	readonly overflowCounted?: true;
	readonly retracted?: true;
	readonly inFlight?: {
		readonly attemptAt: number;
		readonly sessionId: string;
		readonly pid: number;
		readonly gen?: string;
		readonly target?: string;
		readonly phase?: "target";
		readonly k?: string;
		readonly kind?: "own" | "overflow";
		readonly debitAt?: number;
	};
	readonly overflowTargets?: {
		readonly k: string;
		readonly deliveredTo?: readonly string[];
		readonly ambiguousTo?: readonly string[];
		readonly permanentTo?: readonly string[];
	};
}

export interface ChannelDraftRecord {
	readonly id: string;
	readonly batchId: string;
	readonly conversationKey: string;
	readonly address: string;
	readonly text: string;
	readonly reason: string;
	readonly createdAt: number;
	/**
	 * `sending`: a settle claimed the draft and its send is in flight, or was cut short (`sendingBy` names the claimer);
	 * a draft whose claimer is gone has an unknown outcome and is surfaced to the owner as such, never sent again on its own.
	 */
	state: "pending" | "sending" | "sent" | "dismissed";
	settledAt?: number;
	/** The session, process, generation, and send attempt that claimed the send; present only while `state` is `sending`. */
	sendingBy?: { sessionId: string; pid: number; at: number; gen?: string; sendId?: string };
	/** Written by the daemon while no session was open; the next session that serves the channel is told. */
	readonly away?: true;
	/** An open session holding the channel told the owner of this away draft; no session tells it again. */
	told?: true;
	/**
	 * The digests, in order, of the leading parts of the reply the transport accepted (`sendReplyParts`). A send of the
	 * draft does not send those parts again, so a reply that failed part-way resumes where it stopped.
	 */
	deliveredParts?: string[];
}

export interface ChannelGapRecord {
	readonly id: string;
	readonly reason: "expired" | "unanswered" | "reset";
	readonly count: number;
	readonly at: number;
	/** The conversations were the daemon's: the owner is told of it in the summary of what the daemon left. */
	readonly away?: true;
	/** An open session holding the channel told the owner of this gap; no session tells it again. */
	told?: true;
}

/** Messages the daemon's host held, by reason, that no session told the owner of yet. */
export type ChannelHeldCounts = Partial<Record<ChannelHeldReason, number>>;

/** Owner control deferred while an away host is shutting down, replayed by the next live holder. */
export interface ChannelPendingOwnerControl {
	readonly event: {
		readonly eventId: string;
		readonly conversationKey: string;
		readonly address: string;
		readonly senderId: string;
		readonly senderLabel: string;
		readonly verified: boolean;
		readonly kind: string;
		readonly text: string;
		readonly receivedAt: number;
		readonly privateChat?: boolean;
		readonly forwarded?: boolean;
	};
	readonly eventDigest: string;
	readonly senderDigest: string;
	readonly control:
		| { readonly kind: "approve" | "deny"; readonly draftId: string }
		| { readonly kind: "status" | "stop" };
	readonly admittedAt: number;
	readonly ownerSessionId?: string;
	readonly targetRefs?: readonly string[];
	decisionReply?: string;
	replyState?: "pending" | "sending" | "failed";
	replyAttempts?: number;
	replyRetryAt?: number;
	replySendingAt?: number;
	replyPendingBy?: {
		readonly sessionId: string;
		readonly pid: number;
		readonly at: number;
		readonly gen?: string;
		readonly acceptanceId?: string;
	};
}

export interface ChannelJournalState {
	version: number;
	/** The session serving the channel; `away` marks the daemon's host, which any open session takes over. */
	holder?: { sessionId: string; pid: number; away?: true; ownerPolicy?: string; gen?: string };
	pending: ChannelPendingMessage[];
	seen: { d: string; at: number; outcome: ChannelSeenOutcome }[];
	held: { sender: string; kind: string; reason: ChannelHeldReason; at: number }[];
	/**
	 * The journal records a told flag on each record, so a record without one is untold. Absent in a journal written
	 * before: its gaps and the daemon's drafts were told by that build's rule and are read as told.
	 */
	toldFlags?: true;
	heldTotal: number;
	/** Held while the daemon's host served the channel and not told yet; absent when there is none. */
	awayHeld?: ChannelHeldCounts;
	ignoredTotal: number;
	batches: ChannelBatchRecord[];
	drafts: ChannelDraftRecord[];
	gaps: ChannelGapRecord[];
	/**
	 * Senders the owner was told how to allowlist (sender digest prefix), so each is told at most once a day; `id` is the
	 * sender's own id when the sender chose it, kept for the owner's `channel_reply` `list` instead of the notice.
	 */
	onboarding: { sender: string; at: number; id?: string }[];
	/** The owner's private chats, newest last, at most `MAX_OWNER_CONVERSATIONS`; absent while there is none. */
	ownerConversations?: ChannelOwnerConversation[];
	ownerTaskCommands?: OwnerTaskCommand[];
	/** Pushes to the owner's chats of the last week, oldest first; absent while there is none. */
	ownerPushes?: ChannelOwnerPushRecord[];
	/** Updates the push rate bound kept from the owner's chat since `status` last reported them; absent at zero. */
	ownerPushSuppressed?: number;
	/** Notices other sessions left for the owner, oldest first, until the serving session sends them; absent while none. */
	ownerNotices?: ChannelOwnerNoticeRecord[];
	/** The persistent session the daemon's host runs the owner's turns in (the phone session); absent until it wrote. */
	ownerSession?: { sessionId: string; file: string };
	/** Owner controls admitted during away-host shutdown and deferred for replay on the next live holder. */
	pendingControls?: ChannelPendingOwnerControl[];
}

export function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

/**
 * A fresh journal. `holder`, `awayHeld` and the owner fields keep their key positions while unset (`JSON.stringify` omits them), so a
 * first value is written where `parseState` puts it and the next update that changes nothing writes nothing.
 */
function emptyState(): ChannelJournalState {
	return {
		version: JOURNAL_VERSION,
		holder: undefined,
		pending: [],
		seen: [],
		held: [],
		toldFlags: true,
		heldTotal: 0,
		awayHeld: undefined,
		ignoredTotal: 0,
		batches: [],
		drafts: [],
		gaps: [],
		onboarding: [],
		ownerConversations: undefined,
		ownerPushes: undefined,
		ownerPushSuppressed: undefined,
		ownerNotices: undefined,
		ownerSession: undefined,
		pendingControls: undefined,
	};
}

const isString = (value: unknown): value is string => typeof value === "string";
const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const isCount = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function isPending(value: unknown): value is ChannelPendingMessage {
	return (
		isPlainRecord(value) &&
		isString(value.eventDigest) &&
		isString(value.conversationKey) &&
		isString(value.address) &&
		isString(value.senderId) &&
		isString(value.senderLabel) &&
		typeof value.verified === "boolean" &&
		(value.kind === "message" || value.kind === "reaction") &&
		isString(value.text) &&
		isTime(value.receivedAt) &&
		isTime(value.admittedAt) &&
		(value.offeredTo === undefined || isString(value.offeredTo)) &&
		(value.offeredPid === undefined || isCount(value.offeredPid)) &&
		(value.offeredAt === undefined || isTime(value.offeredAt)) &&
		(value.offeredBatch === undefined || isString(value.offeredBatch)) &&
		(value.offeredAway === undefined || value.offeredAway === true) &&
		(value.offeredUnmetered === undefined || value.offeredUnmetered === true) &&
		(value.owner === undefined || value.owner === true) &&
		(value.offeredOwnerSessionId === undefined || (value.owner === true && isString(value.offeredOwnerSessionId)))
	);
}

function isBatch(value: unknown): value is ChannelBatchRecord {
	return (
		isPlainRecord(value) &&
		isString(value.id) &&
		isString(value.sessionId) &&
		(value.ownerSessionId === undefined || (value.owner === true && isString(value.ownerSessionId))) &&
		(value.pid === undefined || isCount(value.pid)) &&
		(value.holderGen === undefined || isString(value.holderGen)) &&
		(value.acceptanceId === undefined || isString(value.acceptanceId)) &&
		isString(value.conversationKey) &&
		isString(value.address) &&
		Array.isArray(value.eventDigests) &&
		value.eventDigests.every(isString) &&
		typeof value.allowlisted === "boolean" &&
		isTime(value.acceptedAt) &&
		(value.state === "accepted" ||
			value.state === "replied" ||
			value.state === "drafted" ||
			value.state === "unanswered") &&
		(value.usd === undefined || isTime(value.usd)) &&
		(value.away === undefined || value.away === true) &&
		(value.owner === undefined || value.owner === true) &&
		(value.quota === undefined || value.quota === true) &&
		(value.recovering === undefined || value.recovering === true) &&
		(value.released === undefined || value.released === true) &&
		(value.senderDigest === undefined || isString(value.senderDigest)) &&
		(value.approval === undefined || isString(value.approval)) &&
		(value.lateAnswerAfter === undefined || (value.owner === true && isString(value.lateAnswerAfter))) &&
		(value.lateSpendAfter === undefined || (value.owner === true && isString(value.lateSpendAfter))) &&
		(value.lateUsd === undefined || (value.owner === true && isTime(value.lateUsd))) &&
		(value.lateSettledAt === undefined || (value.owner === true && isTime(value.lateSettledAt)))
	);
}

function isOwnerConversation(value: unknown): value is ChannelOwnerConversation {
	return (
		isPlainRecord(value) &&
		(value.selection === undefined || isOwnerTask(value.selection)) &&
		isString(value.conversationKey) &&
		isString(value.address) &&
		isString(value.senderDigest) &&
		isTime(value.at)
	);
}

function isOwnerPush(value: unknown): value is ChannelOwnerPushRecord {
	return (
		isPlainRecord(value) &&
		isString(value.k) &&
		isTime(value.at) &&
		(value.c === undefined || isString(value.c)) &&
		(value.u === undefined || isString(value.u))
	);
}

const isStringList = (value: unknown): value is readonly string[] => Array.isArray(value) && value.every(isString);

function isOwnerNotice(value: unknown): value is ChannelOwnerNoticeRecord {
	return (
		isPlainRecord(value) &&
		isString(value.key) &&
		isString(value.text) &&
		isTime(value.at) &&
		(value.retryAt === undefined || isTime(value.retryAt)) &&
		(value.attempts === undefined || isCount(value.attempts)) &&
		(value.deliveredTo === undefined || isStringList(value.deliveredTo)) &&
		(value.ambiguousTo === undefined || isStringList(value.ambiguousTo)) &&
		(value.permanentTo === undefined || isStringList(value.permanentTo)) &&
		(value.overflowCounted === undefined || value.overflowCounted === true) &&
		(value.retracted === undefined || value.retracted === true) &&
		(value.inFlight === undefined ||
			(isPlainRecord(value.inFlight) &&
				isTime(value.inFlight.attemptAt) &&
				isString(value.inFlight.sessionId) &&
				isCount(value.inFlight.pid) &&
				(value.inFlight.gen === undefined || isString(value.inFlight.gen)) &&
				(value.inFlight.target === undefined || isString(value.inFlight.target)) &&
				(value.inFlight.phase === undefined || value.inFlight.phase === "target") &&
				(value.inFlight.k === undefined || isString(value.inFlight.k)) &&
				(value.inFlight.kind === undefined ||
					value.inFlight.kind === "own" ||
					value.inFlight.kind === "overflow") &&
				(value.inFlight.debitAt === undefined || isTime(value.inFlight.debitAt)))) &&
		(value.overflowTargets === undefined ||
			(isPlainRecord(value.overflowTargets) &&
				isString(value.overflowTargets.k) &&
				(value.overflowTargets.deliveredTo === undefined || isStringList(value.overflowTargets.deliveredTo)) &&
				(value.overflowTargets.ambiguousTo === undefined || isStringList(value.overflowTargets.ambiguousTo)) &&
				(value.overflowTargets.permanentTo === undefined || isStringList(value.overflowTargets.permanentTo))))
	);
}

function isDraft(value: unknown): value is ChannelDraftRecord {
	return (
		isPlainRecord(value) &&
		isString(value.id) &&
		isString(value.batchId) &&
		isString(value.conversationKey) &&
		isString(value.address) &&
		isString(value.text) &&
		isString(value.reason) &&
		isTime(value.createdAt) &&
		(value.state === "pending" ||
			value.state === "sending" ||
			value.state === "sent" ||
			value.state === "dismissed") &&
		(value.settledAt === undefined || isTime(value.settledAt)) &&
		(value.sendingBy === undefined ||
			(isPlainRecord(value.sendingBy) &&
				isString(value.sendingBy.sessionId) &&
				isCount(value.sendingBy.pid) &&
				isTime(value.sendingBy.at) &&
				(value.sendingBy.gen === undefined || isString(value.sendingBy.gen)) &&
				(value.sendingBy.sendId === undefined || isString(value.sendingBy.sendId)))) &&
		(value.deliveredParts === undefined ||
			(Array.isArray(value.deliveredParts) && value.deliveredParts.every(isString))) &&
		(value.away === undefined || value.away === true) &&
		(value.told === undefined || value.told === true)
	);
}

function isGap(value: unknown): value is ChannelGapRecord {
	return (
		isPlainRecord(value) &&
		isString(value.id) &&
		(value.reason === "expired" || value.reason === "unanswered" || value.reason === "reset") &&
		isCount(value.count) &&
		isTime(value.at) &&
		(value.away === undefined || value.away === true) &&
		(value.told === undefined || value.told === true)
	);
}

const SEEN_OUTCOMES = new Set<unknown>(["pending", "delivered", "held", "ignored", "expired"]);
const HELD_REASONS = new Set<unknown>(["unverified", "not_allowed", "burst"]);

function isHeldCounts(value: unknown): value is ChannelHeldCounts {
	return (
		isPlainRecord(value) && Object.entries(value).every(([key, count]) => HELD_REASONS.has(key) && isCount(count))
	);
}

function isPendingControlAction(value: unknown): value is ChannelPendingOwnerControl["control"] {
	if (!isPlainRecord(value)) return false;
	if (value.kind === "status" || value.kind === "stop") return true;
	return (value.kind === "approve" || value.kind === "deny") && isString(value.draftId);
}

function isPendingControlEvent(value: unknown): value is ChannelPendingOwnerControl["event"] {
	return (
		isPlainRecord(value) &&
		isString(value.eventId) &&
		isString(value.conversationKey) &&
		isString(value.address) &&
		isString(value.senderId) &&
		isString(value.senderLabel) &&
		typeof value.verified === "boolean" &&
		isString(value.kind) &&
		isString(value.text) &&
		isTime(value.receivedAt) &&
		(value.privateChat === undefined || typeof value.privateChat === "boolean") &&
		(value.forwarded === undefined || typeof value.forwarded === "boolean")
	);
}

function isPendingOwnerControl(value: unknown): value is ChannelPendingOwnerControl {
	return (
		isPlainRecord(value) &&
		isPendingControlEvent(value.event) &&
		isString(value.eventDigest) &&
		isString(value.senderDigest) &&
		isPendingControlAction(value.control) &&
		isTime(value.admittedAt) &&
		(value.ownerSessionId === undefined || isString(value.ownerSessionId)) &&
		(value.targetRefs === undefined || (Array.isArray(value.targetRefs) && value.targetRefs.every(isString))) &&
		(value.decisionReply === undefined || isString(value.decisionReply)) &&
		(value.replyState === undefined ||
			value.replyState === "pending" ||
			value.replyState === "sending" ||
			value.replyState === "failed") &&
		(value.replyAttempts === undefined || isCount(value.replyAttempts)) &&
		(value.replyRetryAt === undefined || isTime(value.replyRetryAt)) &&
		(value.replySendingAt === undefined || isTime(value.replySendingAt)) &&
		(value.replyPendingBy === undefined ||
			(isPlainRecord(value.replyPendingBy) &&
				isString(value.replyPendingBy.sessionId) &&
				isCount(value.replyPendingBy.pid) &&
				isTime(value.replyPendingBy.at) &&
				(value.replyPendingBy.gen === undefined || isString(value.replyPendingBy.gen)) &&
				(value.replyPendingBy.acceptanceId === undefined || isString(value.replyPendingBy.acceptanceId))))
	);
}

/** Strict: any field out of shape makes the whole file unreadable, never a partly trusted journal. */
function parseState(text: string): ChannelJournalState {
	const value: unknown = JSON.parse(text);
	if (!isPlainRecord(value) || value.version !== JOURNAL_VERSION) throw new Error("unknown journal version");
	const holder = value.holder;
	if (
		holder !== undefined &&
		!(
			isPlainRecord(holder) &&
			isString(holder.sessionId) &&
			isCount(holder.pid) &&
			(holder.away === undefined || holder.away === true) &&
			(holder.ownerPolicy === undefined || isString(holder.ownerPolicy)) &&
			(holder.gen === undefined || isString(holder.gen))
		)
	)
		throw new Error("malformed holder");
	if (value.awayHeld !== undefined && !isHeldCounts(value.awayHeld)) throw new Error("malformed held counts");
	if (value.toldFlags !== undefined && value.toldFlags !== true) throw new Error("malformed told marker");
	if (value.ownerPushSuppressed !== undefined && !isCount(value.ownerPushSuppressed))
		throw new Error("malformed push count");
	const ownerSession = value.ownerSession;
	if (
		ownerSession !== undefined &&
		!(isPlainRecord(ownerSession) && isString(ownerSession.sessionId) && isString(ownerSession.file))
	)
		throw new Error("malformed owner session");
	const list = <T>(field: unknown, check: (item: unknown) => item is T): T[] => {
		if (!Array.isArray(field) || !field.every(check)) throw new Error("malformed journal list");
		return field;
	};
	// Written before told flags: that build told its gaps and the daemon's drafts by its own rule, so none is told again
	// (a draft's reason from then may also hold a wrapper's raw error text).
	const legacy = value.toldFlags === undefined;
	const told = <T extends { told?: true }>(record: T, untold: boolean): T =>
		legacy && untold && record.told !== true ? { ...record, told: true } : record;
	return {
		version: JOURNAL_VERSION,
		holder: holder
			? {
					sessionId: holder.sessionId as string,
					pid: holder.pid as number,
					...(typeof holder.ownerPolicy === "string" ? { ownerPolicy: holder.ownerPolicy } : {}),
					...(holder.away === true ? { away: true as const } : {}),
					...(typeof holder.gen === "string" ? { gen: holder.gen } : {}),
				}
			: undefined,
		pending: list(value.pending, isPending),
		seen: list(
			value.seen,
			(item): item is ChannelJournalState["seen"][number] =>
				isPlainRecord(item) && isString(item.d) && isTime(item.at) && SEEN_OUTCOMES.has(item.outcome),
		),
		held: list(
			value.held,
			(item): item is ChannelJournalState["held"][number] =>
				isPlainRecord(item) &&
				isString(item.sender) &&
				isString(item.kind) &&
				HELD_REASONS.has(item.reason) &&
				isTime(item.at),
		),
		toldFlags: true,
		heldTotal: isCount(value.heldTotal) ? value.heldTotal : 0,
		// Absent in a journal written before the daemon's held messages were told; the key keeps its place (`emptyState`).
		awayHeld: value.awayHeld === undefined ? undefined : { ...(value.awayHeld as ChannelHeldCounts) },
		ignoredTotal: isCount(value.ignoredTotal) ? value.ignoredTotal : 0,
		batches: list(value.batches, isBatch),
		drafts: list(value.drafts, isDraft).map((draft) => told(draft, draft.away === true && draft.state === "pending")),
		gaps: list(value.gaps, isGap).map((gap) => told(gap, true)),
		// Absent in a journal written before onboarding notices existed.
		onboarding:
			value.onboarding === undefined
				? []
				: list(
						value.onboarding,
						(item): item is ChannelJournalState["onboarding"][number] =>
							isPlainRecord(item) &&
							isString(item.sender) &&
							isTime(item.at) &&
							(item.id === undefined || isString(item.id)),
					),
		// Absent in a journal written before owner channels, and while each is empty.
		ownerConversations:
			value.ownerConversations === undefined ? undefined : list(value.ownerConversations, isOwnerConversation),
		ownerTaskCommands:
			value.ownerTaskCommands === undefined ? undefined : list(value.ownerTaskCommands, isTaskCommand),
		ownerPushes: value.ownerPushes === undefined ? undefined : list(value.ownerPushes, isOwnerPush),
		ownerPushSuppressed: value.ownerPushSuppressed as number | undefined,
		ownerNotices: value.ownerNotices === undefined ? undefined : list(value.ownerNotices, isOwnerNotice),
		// Absent in a journal written before the daemon hosted the owner's session, and until that session wrote.
		ownerSession: ownerSession
			? { sessionId: ownerSession.sessionId as string, file: ownerSession.file as string }
			: undefined,
		pendingControls:
			value.pendingControls === undefined ? undefined : list(value.pendingControls, isPendingOwnerControl),
	};
}

/** A draft the owner still has to settle: waiting, or claimed by a send whose outcome is not recorded. */
export function isDraftOpen(draft: Pick<ChannelDraftRecord, "state">): boolean {
	return draft.state === "pending" || draft.state === "sending";
}

/** Drop what retention allows; a waiting message, an unanswered batch and an open draft are kept. */
function prune(state: ChannelJournalState, now: number): void {
	state.seen = state.seen.filter((entry) => now - entry.at < SEEN_RETENTION_MS).slice(-MAX_SEEN);
	state.held = state.held.slice(-MAX_HELD);
	// An answer a request still owes its owner chat moves to spend-only at 7d, then clears past the 24h spend window.
	for (const batch of state.batches) {
		if (batch.lateAnswerAfter !== undefined && now - batch.acceptedAt >= SEEN_RETENTION_MS) {
			batch.lateSpendAfter ??= batch.lateAnswerAfter;
			delete batch.lateAnswerAfter;
		}
		if (batch.lateSpendAfter !== undefined && now - batch.acceptedAt >= SEEN_RETENTION_MS + DAY_MS)
			delete batch.lateSpendAfter;
	}
	const settledBatches = state.batches.filter(
		(batch) =>
			batch.state !== "accepted" &&
			batch.lateAnswerAfter === undefined &&
			batch.lateSpendAfter === undefined &&
			now - batch.acceptedAt >= DAY_MS &&
			(batch.lateSettledAt === undefined || now - batch.lateSettledAt >= DAY_MS),
	);
	const dropBatches = new Set(settledBatches.slice(0, Math.max(0, state.batches.length - MAX_BATCHES)));
	state.batches = state.batches.filter((batch) => !dropBatches.has(batch));
	const settledDrafts = state.drafts.filter((draft) => !isDraftOpen(draft));
	const dropDrafts = new Set(settledDrafts.slice(0, Math.max(0, state.drafts.length - MAX_DRAFTS)));
	state.drafts = state.drafts.filter((draft) => !dropDrafts.has(draft));
	// A reset gap younger than a day is kept: it charges the away spend bound until then (`readAwayChannelCharges`).
	// Of the others, told gaps go first, so a long absence keeps what no session told yet.
	const bounded = state.gaps.filter((gap) => !chargesAwayBound(gap, now));
	const toldGaps = bounded.filter((gap) => gap.told === true);
	const dropTold = new Set(toldGaps.slice(0, Math.max(0, bounded.length - MAX_GAPS)));
	const kept = bounded.filter((gap) => !dropTold.has(gap));
	const dropGaps = new Set([...dropTold, ...kept.slice(0, Math.max(0, kept.length - MAX_GAPS))]);
	state.gaps = state.gaps.filter((gap) => !dropGaps.has(gap));
	state.onboarding = state.onboarding.filter((entry) => now - entry.at < DAY_MS).slice(-MAX_ONBOARDING);
	const pushes = state.ownerPushes?.filter((entry) => now - entry.at < SEEN_RETENTION_MS).slice(-MAX_OWNER_PUSHES);
	state.ownerPushes = pushes && pushes.length > 0 ? pushes : undefined;
	const conversations = state.ownerConversations?.slice(-MAX_OWNER_CONVERSATIONS);
	state.ownerConversations = conversations && conversations.length > 0 ? conversations : undefined;
	if (state.ownerPushSuppressed === 0) state.ownerPushSuppressed = undefined;
	const commands = state.ownerTaskCommands?.filter(
		(entry) => entry.state !== "finished" || now - (entry.settledAt ?? entry.admittedAt) < DAY_MS,
	);
	state.ownerTaskCommands = commands?.length ? commands : undefined;
	const allNotices = state.ownerNotices ?? [];
	const keptUnclaimed = new Set(
		allNotices
			.filter((entry) => !entry.inFlight && entry.retracted !== true && now - entry.at < DAY_MS)
			.slice(-MAX_OWNER_NOTICES),
	);
	const notices = allNotices.filter(
		(entry) => entry.inFlight !== undefined || entry.retracted === true || keptUnclaimed.has(entry),
	);
	state.ownerNotices = notices.length > 0 ? notices : undefined;
	const pendingControls = state.pendingControls?.filter((entry) => now - entry.admittedAt < DAY_MS);
	state.pendingControls = pendingControls && pendingControls.length > 0 ? pendingControls : undefined;
}

/**
 * Whether the gap is the reset of a journal set aside less than a day before `now`: which turns the file held is unknown,
 * so it charges the away spend bound until a day after it (`readAwayChannelCharges`).
 */
export function chargesAwayBound(gap: Pick<ChannelGapRecord, "reason" | "at">, now: number): boolean {
	return awayBoundResetUntil(gap, now) !== undefined;
}

/**
 * When the reset's charge on the away spend bound ends, or undefined when the gap charges nothing now: a day after the
 * reset, a reset dated after `now` read as set aside now (`awayDayAllowanceUntil`).
 */
export function awayBoundResetUntil(gap: Pick<ChannelGapRecord, "reason" | "at">, now: number): number | undefined {
	return gap.reason === "reset" ? awayDayAllowanceUntil(gap.at, now) : undefined;
}

/**
 * The journal's file as read: absent, parsed (with its text), or unparsable: not a journal, or larger than any journal
 * this module writes (`MAX_JOURNAL_BYTES`). A read that fails otherwise throws.
 */
type JournalFile =
	| { readonly kind: "absent" }
	| { readonly kind: "parsed"; readonly text: string; readonly state: ChannelJournalState }
	| { readonly kind: "unparsable" };

function readJournalFile(path: string): JournalFile {
	let text: string | undefined;
	try {
		text = readOptionalBoundedTextFileSync(path, MAX_JOURNAL_BYTES, "channel journal");
	} catch (error) {
		if (error instanceof BoundedReadError && error.reason === "limit") return { kind: "unparsable" };
		throw error;
	}
	if (text === undefined) return { kind: "absent" };
	try {
		return { kind: "parsed", text, state: parseState(text) };
	} catch {
		return { kind: "unparsable" };
	}
}

/** What a journal update observed besides its own result: the file was unreadable and was replaced. */
export interface ChannelJournalUpdate<T> {
	readonly result: T;
	readonly reset: boolean;
}

export class ChannelJournal {
	readonly path: string;
	private readonly channel: string;

	constructor(agentDir: string, channel: string) {
		this.path = join(agentDir, "channels", `${channel}.json`);
		this.channel = channel;
	}

	/**
	 * Read, change and write the journal under its lock. An unparsable file (`readJournalFile`) is moved aside (kept for
	 * inspection), a fresh journal starts with one `reset` gap, and the update reports it. A throw in `change` writes
	 * nothing, and so does an update that leaves the file's text as it was: every write wakes the watchers of the directory.
	 */
	update<T>(
		now: number | (() => number),
		change: (state: ChannelJournalState, lockedNow: number) => T,
	): ChannelJournalUpdate<T> {
		return withFileLockSync(this.path, () => {
			const lockedNow = typeof now === "function" ? now() : now;
			const file = readJournalFile(this.path);
			const reset = file.kind === "unparsable";
			const state =
				file.kind === "parsed" ? file.state : file.kind === "unparsable" ? this.setAside(lockedNow) : emptyState();
			const result = change(state, lockedNow);
			prune(state, lockedNow);
			const next = `${JSON.stringify(state)}\n`;
			if (file.kind !== "parsed" || next !== file.text) writeFileAtomicSync(this.path, next);
			if (file.kind === "absent")
				harnessLog.info("channels", "a channel journal was created", { channel: this.channel });
			return { result, reset };
		});
	}

	/**
	 * Read the journal, setting an unparsable file aside under its lock as an update does (`reset`: this read replaced
	 * it), for a reader that decides on what it held whether or not its channel is served (the away spend bound: a
	 * served channel's next update would set it aside, an unserved one's never). A journal that parses is read as
	 * `read` reads it, without the lock, and nothing is written.
	 */
	readSettingAside(now: number): ChannelJournalUpdate<ChannelJournalState> {
		const read = this.read();
		return read.reset ? this.update(now, (state) => state) : read;
	}

	/** Moves the unparsable file aside, kept for inspection, and starts a fresh journal with one `reset` gap. Under the lock. */
	private setAside(now: number): ChannelJournalState {
		renameSync(this.path, `${this.path}.unreadable-${now}`);
		harnessLog.warn("channels", "a channel journal could not be read; it was moved aside", { channel: this.channel });
		const state = emptyState();
		state.gaps.push({ id: digest(`${this.path}:reset:${now}`).slice(0, 16), reason: "reset", count: 0, at: now });
		return state;
	}

	/**
	 * A read that writes nothing and takes no lock: every write replaces the file atomically, so a reader sees one whole
	 * journal. An unparsable file reads as an empty journal with `reset` set; the next update (or `readSettingAside`)
	 * moves it aside and records the gap.
	 */
	read(): ChannelJournalUpdate<ChannelJournalState> {
		const file = readJournalFile(this.path);
		return file.kind === "parsed"
			? { result: file.state, reset: false }
			: { result: emptyState(), reset: file.kind === "unparsable" };
	}
}

/** What the daemon's host left that no session told the owner of: its gaps, its pending drafts, its held messages. */
export interface ChannelAwayUntold {
	readonly gaps: readonly ChannelGapRecord[];
	readonly drafts: readonly ChannelDraftRecord[];
	readonly held: ChannelHeldCounts;
}

/** What one tell covers: gaps told one by one, and what the daemon's host left when the tell covers it. */
export interface ChannelUntold {
	readonly gaps: readonly ChannelGapRecord[];
	readonly away?: ChannelAwayUntold;
}

/** Copies of the records no session told the owner of yet; `away` only when `withAway`. Reads only. */
export function untoldRecords(state: ChannelJournalState, withAway: boolean): ChannelUntold {
	const gaps = state.gaps.filter((gap) => gap.told !== true && gap.away !== true).map((gap) => ({ ...gap }));
	if (!withAway) return { gaps };
	return {
		gaps,
		away: {
			gaps: state.gaps.filter((gap) => gap.told !== true && gap.away === true).map((gap) => ({ ...gap })),
			drafts: state.drafts
				.filter((draft) => draft.away === true && draft.state === "pending" && draft.told !== true)
				.map((draft) => ({ ...draft })),
			held: { ...state.awayHeld },
		},
	};
}

/**
 * Record a gap. A gap of the daemon's host joins its untold gap of the same reason, so the bounded list keeps the
 * count of a long absence; the open sessions' gaps are told one by one and are kept apart.
 */
export function recordGap(state: ChannelJournalState, gap: ChannelGapRecord): void {
	const index =
		gap.away === true
			? state.gaps.findIndex((entry) => entry.away === true && entry.told !== true && entry.reason === gap.reason)
			: -1;
	const untold = index >= 0 ? state.gaps[index] : undefined;
	if (untold) state.gaps[index] = { ...untold, count: untold.count + gap.count };
	else state.gaps.push(gap);
}

export function heldCount(held: ChannelHeldCounts): number {
	return (held.unverified ?? 0) + (held.not_allowed ?? 0) + (held.burst ?? 0);
}

export function isUntoldEmpty(untold: ChannelUntold): boolean {
	const away = untold.away;
	return (
		untold.gaps.length === 0 &&
		(away === undefined || (away.gaps.length === 0 && away.drafts.length === 0 && heldCount(away.held) === 0))
	);
}

/**
 * Mark `untold` told in `state` (`told: true`), or, with `told: false`, take the mark back from a tell whose notice
 * was not kept. The held counts are taken off the waiting counts, or given back.
 */
export function markTold(state: ChannelJournalState, untold: ChannelUntold, told: boolean): void {
	const gapIds = new Set([...untold.gaps, ...(untold.away?.gaps ?? [])].map((gap) => gap.id));
	for (const gap of state.gaps) if (gapIds.has(gap.id)) gap.told = told ? true : undefined;
	const draftIds = new Set((untold.away?.drafts ?? []).map((draft) => draft.id));
	for (const draft of state.drafts) if (draftIds.has(draft.id)) draft.told = told ? true : undefined;
	const held = untold.away?.held;
	if (!held) return;
	const next: ChannelHeldCounts = {};
	for (const reason of ["unverified", "not_allowed", "burst"] as const) {
		const count = (state.awayHeld?.[reason] ?? 0) + (told ? -1 : 1) * (held[reason] ?? 0);
		if (count > 0) next[reason] = count;
	}
	state.awayHeld = heldCount(next) > 0 ? next : undefined;
}

/**
 * The third parties' turns delivered in the last 24 hours and what they cost: the figures a channel's daily bounds are
 * read against. Owner turns charge the owner pool alone (`ownerChannelCharges`, `owner-channel.ts`).
 */
export function channelDayUsage(
	state: Pick<ChannelJournalState, "batches">,
	now: number,
): { readonly wakes: number; readonly usd: number } {
	const recent = state.batches.filter((batch) => batch.owner !== true && now - batch.acceptedAt < DAY_MS);
	return { wakes: recent.length, usd: recent.reduce((sum, batch) => sum + (batch.usd ?? 0), 0) };
}

/**
 * When each offer not yet accepted was made, once per offered batch, among the pending entries `counts` picks: the
 * reservations a spend pool charges from the offer on.
 */
export function pendingOfferTimes(
	pending: readonly ChannelPendingMessage[],
	counts: (entry: ChannelPendingMessage) => boolean,
): number[] {
	const offers = new Map<string, number>();
	for (const entry of pending) {
		if (!counts(entry) || entry.offeredTo === undefined || entry.offeredAt === undefined) continue;
		offers.set(entry.offeredBatch ?? entry.offeredTo, entry.offeredAt);
	}
	return [...offers.values()];
}

/** Release the complete offer on a pending channel message. */
export function clearOffer(entry: ChannelPendingMessage): void {
	entry.offeredTo = undefined;
	entry.offeredPid = undefined;
	entry.offeredAt = undefined;
	entry.offeredBatch = undefined;
	entry.offeredAway = undefined;
	entry.offeredUnmetered = undefined;
	entry.offeredOwnerSessionId = undefined;
}
