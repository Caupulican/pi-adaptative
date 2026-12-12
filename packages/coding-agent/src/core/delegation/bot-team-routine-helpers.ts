import { dirname, join } from "node:path";
import { VERSION, VERSION_SOURCE_AVAILABLE } from "../../config.ts";
import { sessionMessageEntryIdOf } from "../../kernel/message-revision.ts";
import { judgeOwner, type ProcessOwner } from "../../kernel/reliability/owner-identity.ts";
import { isPositiveSafePid, probeProcessLiveness } from "../../kernel/reliability/process-tree.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { comparePackageVersions } from "../../utils/version-check.ts";
import { englishText, type InterfaceText } from "../language/interface-text.ts";
import {
	MIN_ROUTINE_INTERVAL_MS,
	nextRoutineAt,
	type RoutineDefinitionView,
	type RoutineOccurrence,
	routineEnded,
	routineOpensAt,
} from "../routines/routine-contract.ts";
import {
	LOW_LATENCY_FILE_LOCK_OPTIONS,
	readTextIfPresent,
	withFileLockSync,
	writeFileAtomicSync,
} from "../util/atomic-file.ts";
import { isRecordObject } from "../util/value-guards.ts";
import { MAX_RECENT_OUTCOME_KEYS } from "./persistent-bot-team-codecs.ts";
import {
	type PersistentBotRecord,
	type PersistentTeamMemberDelivery,
	type PersistentTeamMessage,
	type PersistentTeamRecord,
	teamIncarnation,
} from "./persistent-bot-team-store.ts";

/** What the roster and the inbox keep of a bot's latest notice to the owner: when, and its words. */
export interface BotNoticeMark {
	readonly id?: string;
	readonly at: number;
	readonly text: string;
}

export interface BotChatAckSnapshot {
	readonly replyIds: readonly string[];
	readonly noticeIds: readonly string[];
}

export interface TeamChatAckSnapshot {
	readonly messageIds: readonly string[];
	readonly incarnationId?: string;
}

/** When the bot last had news for the owner: its last answer or its last notice. */
export function botLastNewsAt(bot: Pick<PersistentBotRecord, "lastMessageAt" | "lastNotice">): number {
	return Math.max(bot.lastMessageAt ?? 0, bot.lastNotice?.at ?? 0);
}

/** Whether the bot's latest reply has not been seen by the owner. */
export function botReplyUnread(bot: PersistentBotRecord): boolean {
	if (!bot.lastSummary) return false;
	if (bot.lastReplyId !== undefined) return bot.lastReadReplyId !== bot.lastReplyId;
	return (bot.lastMessageAt ?? 0) > (bot.lastReadAt ?? 0);
}

/** Whether the bot's latest notice has not been seen by the owner. */
export function botNoticeUnread(bot: PersistentBotRecord): boolean {
	if (!bot.lastNotice) return false;
	if (bot.lastNotice.id !== undefined) return bot.lastReadNoticeId !== bot.lastNotice.id;
	return bot.lastNotice.at > (bot.lastReadAt ?? 0);
}

/** Whether the owner has not read the bot's last answer or its last notice. */
export function botUnread(bot: PersistentBotRecord): boolean {
	return botReplyUnread(bot) || botNoticeUnread(bot);
}

/** Highest inbox sequence observed across the team record and retained team messages. */
export function maxTeamInboxSeq(
	team: Pick<PersistentTeamRecord, "inboxSeq">,
	messages: readonly Pick<PersistentTeamMessage, "inboxSeq">[],
): number {
	let maxSeq = team.inboxSeq ?? 0;
	for (const msg of messages) {
		if (typeof msg.inboxSeq === "number" && Number.isInteger(msg.inboxSeq) && msg.inboxSeq > maxSeq) {
			maxSeq = msg.inboxSeq;
		}
	}
	return maxSeq;
}

/** Owner views also show messages recorded before group generations were stamped. */
export function visibleTeamMessage(msg: PersistentTeamMessage, incarnation: string): boolean {
	return !msg.teamIncarnationId || msg.teamIncarnationId === incarnation;
}

/** Whether a team message is unread in the team's active incarnation. */
export function isTeamMessageUnread(
	team: PersistentTeamRecord,
	msg: PersistentTeamMessage,
	ackedIds: ReadonlySet<string> = new Set(team.acknowledgedMessageIds),
): boolean {
	if (!visibleTeamMessage(msg, teamIncarnation(team))) return false;
	if (msg.sender.kind === "operator" || ackedIds.has(msg.messageId)) return false;
	return msg.inboxSeq !== undefined ? msg.inboxSeq > (team.lastReadSeq ?? 0) : msg.timestamp > (team.lastReadAt ?? 0);
}

/** Extracts authoritative reply and notice identities from a rendered bot chat snapshot (no text guessing). */
export function extractBotChatAckSnapshot(messages: readonly AgentMessage[]): BotChatAckSnapshot {
	const replyIds: string[] = [];
	const noticeIds: string[] = [];
	for (const message of messages) {
		if (message.role === "assistant") {
			const entryId = sessionMessageEntryIdOf(message);
			if (entryId) replyIds.push(entryId);
			continue;
		}
		if (message.role === "custom") {
			const details = isRecordObject(message.details) ? message.details : undefined;
			if (message.customType === "bot-inbox" && typeof details?.botNoticeId === "string") {
				noticeIds.push(details.botNoticeId);
			} else if (typeof details?.botReplyId === "string") {
				replyIds.push(details.botReplyId);
			}
		}
	}
	return { replyIds, noticeIds };
}

/** Extracts exact rendered message identities and incarnation from a team chat snapshot. */
export function extractTeamChatAckSnapshot(
	messages: readonly AgentMessage[],
	fallbackIncarnationId?: string,
): TeamChatAckSnapshot {
	const messageIds: string[] = [];
	let incarnationId = fallbackIncarnationId;
	for (const message of messages) {
		if (message.role !== "custom" || message.customType !== "team-message") continue;
		const details = isRecordObject(message.details) ? message.details : undefined;
		if (typeof details?.messageId === "string") messageIds.push(details.messageId);
		if (typeof details?.teamIncarnationId === "string") incarnationId = details.teamIncarnationId;
	}
	return { messageIds, ...(incarnationId === undefined ? {} : { incarnationId }) };
}

/**
 * Applies a bot chat snapshot acknowledgement strictly by authoritative reply and notice IDs. Records lacking explicit
 * IDs remain unread until explicit mark-all-read so older same-text rows never clear a newer reply or notice.
 */
export function applyBotInboxSnapshotAck(
	bot: PersistentBotRecord,
	snapshot: BotChatAckSnapshot,
): PersistentBotRecord | undefined {
	let nextLastReadReplyId = bot.lastReadReplyId;
	let nextLastReadNoticeId = bot.lastReadNoticeId;
	let changed = false;

	if (botReplyUnread(bot) && bot.lastReplyId !== undefined && snapshot.replyIds.includes(bot.lastReplyId)) {
		nextLastReadReplyId = bot.lastReplyId;
		changed = true;
	}
	const notice = bot.lastNotice;
	if (botNoticeUnread(bot) && notice?.id !== undefined && snapshot.noticeIds.includes(notice.id)) {
		nextLastReadNoticeId = notice.id;
		changed = true;
	}
	if (!changed) return undefined;
	return {
		...bot,
		...(nextLastReadReplyId === undefined ? {} : { lastReadReplyId: nextLastReadReplyId }),
		...(nextLastReadNoticeId === undefined ? {} : { lastReadNoticeId: nextLastReadNoticeId }),
	};
}

/** Records individually acknowledged team message IDs for the active incarnation without moving `lastReadSeq`. */
export function applyTeamInboxSnapshotAck(
	team: PersistentTeamRecord,
	messages: readonly PersistentTeamMessage[],
	snapshot: TeamChatAckSnapshot,
): PersistentTeamRecord | undefined {
	if (snapshot.messageIds.length === 0) return undefined;
	const currentIncarnation = teamIncarnation(team);
	if (snapshot.incarnationId && snapshot.incarnationId !== currentIncarnation) return undefined;
	const retainedValidIds = new Set(
		messages
			.filter((msg) => visibleTeamMessage(msg, currentIncarnation) && msg.sender.kind !== "operator")
			.map((msg) => msg.messageId),
	);
	const prior = new Set((team.acknowledgedMessageIds ?? []).filter((id) => retainedValidIds.has(id)));
	const next = new Set(prior);
	for (const id of snapshot.messageIds) {
		if (retainedValidIds.has(id)) next.add(id);
	}
	if (next.size === prior.size && next.size === (team.acknowledgedMessageIds?.length ?? 0)) return undefined;
	return {
		...team,
		acknowledgedMessageIds: next.size > 0 ? [...next] : undefined,
	};
}

/** Explicit mark-all-read transition for a bot record. */
export function markBotInboxRead(bot: PersistentBotRecord, readAt = Date.now()): PersistentBotRecord {
	return {
		...bot,
		lastReadAt: Math.max(readAt, botLastNewsAt(bot)),
		...(bot.lastReplyId === undefined ? {} : { lastReadReplyId: bot.lastReplyId }),
		...(bot.lastNotice?.id === undefined ? {} : { lastReadNoticeId: bot.lastNotice.id }),
	};
}

export const SYNTHETIC_BOT_REPLY_ID_PREFIX = "summary:";

/** Builds a stable synthetic reply identity for terminal or daemon summaries that may lack a chat entry. */
export function syntheticBotReplyId(kind: "terminal" | "routine", key: string): string {
	return `${SYNTHETIC_BOT_REPLY_ID_PREFIX}${kind}:${key}`;
}

/** Whether `replyId` names a synthetic summary row that `BotChatTranscript` may materialize alongside history. */
export function isSyntheticBotReplyId(replyId: string | undefined): boolean {
	return typeof replyId === "string" && replyId.startsWith(SYNTHETIC_BOT_REPLY_ID_PREFIX);
}

/** Computes preserved and updated inbox watermarks for `PersistentBotTeamStore.writeBot`. */
export function buildWrittenBotInboxState(
	existing: PersistentBotRecord | undefined,
	input: {
		lastSummary?: string;
		lastReplyId?: string;
		lastReadReplyId?: string;
		lastMessageAt?: number;
		lastReadAt?: number;
	},
	generateId: () => string,
): Pick<
	PersistentBotRecord,
	| "lastSummary"
	| "lastReplyId"
	| "lastMessageAt"
	| "lastOutcomeAt"
	| "recentOutcomeKeys"
	| "lastReadAt"
	| "lastReadReplyId"
	| "lastReadNoticeId"
	| "lastNotice"
> {
	const lastSummary =
		input.lastSummary !== undefined ? input.lastSummary.trim().slice(0, 500) || undefined : existing?.lastSummary;
	const explicitReplyId = input.lastReplyId?.trim() || undefined;
	const summaryChanged = input.lastSummary !== undefined && lastSummary !== existing?.lastSummary;
	const lastReplyId = explicitReplyId
		? explicitReplyId
		: summaryChanged
			? lastSummary
				? generateId()
				: undefined
			: existing?.lastReplyId;
	const replyIdChanged = explicitReplyId !== undefined && explicitReplyId !== existing?.lastReplyId;
	const hasOutcomeUpdate = input.lastSummary !== undefined || explicitReplyId !== undefined;
	const lastOutcomeAt =
		lastSummary === undefined && lastReplyId === undefined
			? undefined
			: hasOutcomeUpdate && input.lastMessageAt !== undefined && Number.isFinite(input.lastMessageAt)
				? input.lastMessageAt
				: summaryChanged || replyIdChanged
					? Date.now()
					: existing?.lastOutcomeAt;
	return {
		lastSummary,
		lastReplyId,
		lastMessageAt:
			input.lastMessageAt !== undefined && Number.isFinite(input.lastMessageAt)
				? input.lastMessageAt
				: existing?.lastMessageAt,
		lastOutcomeAt,
		recentOutcomeKeys: existing?.recentOutcomeKeys,
		lastReadAt:
			input.lastReadAt !== undefined && Number.isFinite(input.lastReadAt) ? input.lastReadAt : existing?.lastReadAt,
		lastReadReplyId: input.lastReadReplyId?.trim() || existing?.lastReadReplyId,
		lastReadNoticeId: existing?.lastReadNoticeId,
		lastNotice: existing?.lastNotice,
	};
}

export function applyBotTurnOutcome(
	bot: PersistentBotRecord,
	input: {
		summary: string;
		replyId?: string;
		fallbackReplyId?: string;
		outcomeKey?: string;
		existingReportTimestamp?: number;
		transcriptRef?: string;
	},
	timestamp: number,
	iso: string,
	generateId: () => string,
): PersistentBotRecord | undefined {
	const outcomeKey = input.outcomeKey?.trim() || undefined;
	const replyId = input.replyId?.trim() || undefined;
	const fallbackReplyId = input.fallbackReplyId?.trim() || undefined;
	const normalizedSummary = input.summary.trim().slice(0, 400);
	const sameOutcome = Boolean(outcomeKey && bot.recentOutcomeKeys?.includes(outcomeKey));
	const sameReply = Boolean(
		(replyId && (bot.lastReplyId === replyId || bot.lastReadReplyId === replyId)) ||
			(fallbackReplyId && (bot.lastReplyId === fallbackReplyId || bot.lastReadReplyId === fallbackReplyId)),
	);
	// shortcut: pre-key records omit per-attempt receipts and separate outcome timestamps; when a root report
	// already exists and the roster holds a summary at/after that timestamp, preserve the roster rather than
	// risking overwriting a newer unread outcome (upgrade once pre-key store records are retired).
	const alreadyPublishedBeforeKey =
		input.existingReportTimestamp !== undefined &&
		bot.recentOutcomeKeys === undefined &&
		((bot.lastReplyId === undefined &&
			bot.lastOutcomeAt === undefined &&
			bot.lastSummary !== undefined &&
			(bot.lastMessageAt ?? 0) >= input.existingReportTimestamp) ||
			(bot.lastSummary === normalizedSummary && bot.lastOutcomeAt === timestamp));
	if (
		sameOutcome ||
		sameReply ||
		alreadyPublishedBeforeKey ||
		(bot.lastOutcomeAt !== undefined && timestamp < bot.lastOutcomeAt)
	) {
		return undefined;
	}
	const recentOutcomeKeys = outcomeKey
		? [...(bot.recentOutcomeKeys ?? []), outcomeKey].slice(-MAX_RECENT_OUTCOME_KEYS)
		: bot.recentOutcomeKeys;
	return {
		...bot,
		lastSummary: normalizedSummary,
		lastReplyId: replyId ?? generateId(),
		lastTranscriptRef: input.transcriptRef ?? bot.lastTranscriptRef,
		lastMessageAt: Math.max(timestamp, bot.lastMessageAt ?? 0),
		lastOutcomeAt: timestamp,
		...(recentOutcomeKeys && recentOutcomeKeys.length > 0 ? { recentOutcomeKeys } : {}),
		updatedAt: iso,
	};
}

/**
 * Whether a team turn outcome is already present in the team log:
 * matches exact current-format `teamMessageId`, retained pre-key `team-msg-*` rows from the same bot/incarnation,
 * or an existing root report strictly older than a full retained window.
 */
export function hasRecordedTeamOutcome(
	team: PersistentTeamRecord,
	messages: readonly PersistentTeamMessage[],
	input: {
		agentId: string;
		summary: string;
		teamMessageId?: string;
		existingReportTimestamp?: number;
		maxRetainedMessages: number;
	},
): boolean {
	if (input.teamMessageId && messages.some((m) => m.messageId === input.teamMessageId)) {
		return true;
	}
	if (input.existingReportTimestamp === undefined) return false;
	const incarnation = teamIncarnation(team);
	const expectedText = input.summary.slice(0, 600);
	const matchedPreKeyRow = messages.some(
		(m) =>
			m.messageId.startsWith("team-msg-") &&
			m.inboxSeq === undefined &&
			m.sender.kind === "bot" &&
			m.sender.agentId === input.agentId &&
			(m.teamIncarnationId === undefined || m.teamIncarnationId === incarnation) &&
			m.timestamp === input.existingReportTimestamp &&
			m.text === expectedText,
	);
	if (matchedPreKeyRow) return true;
	// shortcut: once a full retention window has moved strictly past a pre-key root report timestamp,
	// skip re-appending rather than duplicating an evicted pre-key row (upgrade if team message receipts are added).
	return (
		messages.length >= input.maxRetainedMessages &&
		messages.every((m) => m.timestamp > input.existingReportTimestamp!)
	);
}

/** Updates team timestamps monotonically when recording a message so late recoveries never move watermarks backward. */
export function applyTeamMessageMetadata(
	team: PersistentTeamRecord,
	timestamp: number,
	nextSeq: number | undefined,
): PersistentTeamRecord {
	const lastMessageAt = Math.max(timestamp, team.lastMessageAt ?? 0);
	const existingUpdatedMs = Date.parse(team.updatedAt);
	const updatedAt =
		Number.isFinite(existingUpdatedMs) && existingUpdatedMs > timestamp
			? team.updatedAt
			: new Date(timestamp).toISOString();
	return {
		...team,
		lastMessageAt,
		...(nextSeq === undefined ? {} : { inboxSeq: nextSeq }),
		updatedAt,
	};
}

/** One member owns one delivery result on a group message, including a later retry result. */
export function withTeamMessageDelivery(
	message: PersistentTeamMessage,
	delivery: PersistentTeamMemberDelivery,
): PersistentTeamMessage {
	const index = message.deliveries.findIndex((existing) => existing.agentId === delivery.agentId);
	const existing = message.deliveries[index];
	// A concurrent failure cannot revoke an acceptance that another host already recorded.
	const accepted =
		delivery.outcome === "failed"
			? message.deliveries.find((entry) => entry.agentId === delivery.agentId && entry.outcome !== "failed")
			: undefined;
	const next = accepted ?? delivery;
	const deliveries = message.deliveries.filter(
		(existing, position) => existing.agentId !== delivery.agentId || position === index,
	);
	if (
		existing?.outcome === next.outcome &&
		existing.messageId === next.messageId &&
		existing.detail === next.detail &&
		deliveries.length === message.deliveries.length
	)
		return message;
	if (index < 0) deliveries.push(next);
	else deliveries[index] = next;
	return { ...message, deliveries };
}

/** A notice already seen, or older than the current notice, cannot reopen the inbox. */
export function acceptsBotNotice(bot: PersistentBotRecord, notice: BotNoticeMark): boolean {
	if (notice.id !== undefined && (notice.id === bot.lastNotice?.id || notice.id === bot.lastReadNoticeId))
		return false;
	return bot.lastNotice === undefined || notice.at >= bot.lastNotice.at;
}

/** Existing group message identity also fixes its author, text and intended recipients. */
export function assertSameTeamMessage(existing: PersistentTeamMessage, incoming: PersistentTeamMessage): void {
	if (
		JSON.stringify([existing.sender, existing.text, existing.targetAgentIds]) !==
		JSON.stringify([incoming.sender, incoming.text, incoming.targetAgentIds])
	)
		throw new Error("Group message identity conflicts with its recorded content.");
}

/**
 * Resolves the store update for a remote reply preview, migrating pre-ID read acknowledgements
 * when an already-read summary gains a deterministic hash ID on startup.
 */
export function resolveRemotePreviewWriteInput(
	bot: PersistentBotRecord,
	message: { at: number; text: string; replyId?: string },
):
	| {
			agentId: string;
			lastMessageAt: number;
			lastSummary: string;
			lastReplyId?: string;
			lastReadReplyId?: string;
	  }
	| undefined {
	const summary = message.text.trim().slice(0, 500) || undefined;
	const unchanged =
		bot.lastMessageAt === message.at &&
		bot.lastSummary === summary &&
		(!message.replyId || bot.lastReplyId === message.replyId);
	if (unchanged) return undefined;
	const transferReadAck = Boolean(
		message.replyId &&
			!bot.lastReplyId &&
			bot.lastMessageAt === message.at &&
			bot.lastSummary === summary &&
			(bot.lastReadAt ?? 0) >= message.at,
	);
	return {
		agentId: bot.agentId,
		lastMessageAt: message.at,
		lastSummary: message.text,
		...(message.replyId ? { lastReplyId: message.replyId } : {}),
		...(transferReadAck ? { lastReadReplyId: message.replyId } : {}),
	};
}

/** Explicit mark-all-read transition for a team record, synchronizing monotonic sequence watermarks. */
export function markTeamInboxRead(
	team: PersistentTeamRecord,
	readAt = Date.now(),
	messages: readonly PersistentTeamMessage[] = [],
): PersistentTeamRecord {
	const maxSeq = maxTeamInboxSeq(team, messages);
	return {
		...team,
		lastReadAt: Math.max(readAt, team.lastMessageAt ?? 0),
		...(maxSeq > 0 ? { inboxSeq: maxSeq, lastReadSeq: maxSeq } : {}),
		acknowledgedMessageIds: undefined,
	};
}

/** Resolves a snapshot-bounded or mark-all-read inbox update for a bot record. */
export function resolveBotInboxAck(
	bot: PersistentBotRecord,
	snapshot?: BotChatAckSnapshot,
	readAt = Date.now(),
): PersistentBotRecord | undefined {
	if (snapshot) return applyBotInboxSnapshotAck(bot, snapshot);
	return botUnread(bot) ? markBotInboxRead(bot, readAt) : undefined;
}

/** Resolves a snapshot-bounded or mark-all-read inbox update for a team record. */
export function resolveTeamInboxAck(
	team: PersistentTeamRecord,
	messages: readonly PersistentTeamMessage[],
	snapshot?: TeamChatAckSnapshot,
	readAt = Date.now(),
): PersistentTeamRecord | undefined {
	if (snapshot) return applyTeamInboxSnapshotAck(team, messages, snapshot);
	const acked = new Set(team.acknowledgedMessageIds);
	return messages.some((m) => isTeamMessageUnread(team, m, acked))
		? markTeamInboxRead(team, readAt, messages)
		: undefined;
}

export interface PersistentBotInboxEntry {
	readonly id: string;
	readonly kind: "bot" | "team";
	readonly targetId: string;
	readonly sender: string;
	readonly text: string;
	readonly timestamp: number;
	readonly unread: boolean;
}

/**
 * A daemon of an earlier build still renewing the old `bot-daemon-lease.json`. `inline-script`: a `<runtime> -e
 * <script>` daemon (tokenless heartbeat with its own pid); `token-daemon`: a first-generation `pi --bot-daemon`.
 *
 * @deprecated A claim held by a daemon of an earlier build; remove with retireLegacyBotDaemons.
 */
export interface LegacyBotDaemonClaim {
	readonly kind: "inline-script" | "token-daemon";
	readonly pid?: number;
	readonly lastHeartbeatAt?: number;
}

/** The bots owed work no process hosts and whether the daemon takes them up (`awayOn`), or why they did not count. */
export type DaemonBotsOwed = { readonly awayOn: boolean } & ({ readonly count: number } | { readonly unread: string });

export interface PersistentBotDaemonStatus {
	/** The current lease is held: claimed or renewed within the stale window, its daemon not proven gone. */
	readonly running: boolean;
	/** The daemon's own pid once it renewed; before that, the advisory pid of the process the starter spawned. */
	readonly pid?: number;
	readonly startedAt?: string;
	/**
	 * The build the daemon renewed its lease with (its package version); before its first renewal, its starter's.
	 * Absent for a lease an earlier build wrote, which stamps none.
	 */
	readonly build?: string;
	/** Absent while the daemon has not renewed its lease yet (starting). */
	readonly lastHeartbeatAt?: number;
	readonly lastTickAt?: number;
	readonly activeRoutines: number;
	readonly dueRoutines: number;
	/**
	 * The bots owed work no process hosts, which the daemon takes up while away work is on (`awayOn`), or why they could
	 * not be counted (`unread`): read by the root session that keeps the daemon (`BotDaemonKeeper.status`), never from
	 * the lease.
	 */
	readonly botsOwed?: DaemonBotsOwed;
	/** Enabled routines whose due run could not run away, with why; each runs when its session opens. */
	readonly awayRefusals: readonly { readonly routineId: string; readonly reason: string; readonly at: number }[];
	/** The latest daemon's own reports (refusals, open failures, diagnostics), oldest first and bounded. */
	readonly reports: readonly BotDaemonReport[];
	/** How the last daemon ended, while no daemon has claimed the lease since. */
	readonly lastEnd?: BotDaemonEnd;
	readonly legacy?: LegacyBotDaemonClaim;
}

/** One report of the detached daemon, kept in its lease record: the handoff a session reads back. */
export interface BotDaemonReport {
	readonly at: number;
	readonly message: string;
}

/**
 * The terminal record a released lease keeps: `released` by a session (`/bot daemon stop`), `signal` when the
 * daemon process was asked to stop, `failed` when an error ended it (`detail` says which).
 */
export interface BotDaemonEnd {
	readonly reason: "released" | "signal" | "failed";
	readonly at: number;
	readonly detail?: string;
}

/** How long after its last renewal a daemon lease stops being held; a session re-ensures the daemon at that instant. */
export const DAEMON_STALE_MS = 60_000;
/** Slack after a lease's last renewal is due, so a daemon renewing right at the limit is not mistaken for a dead one. */
const DAEMON_RECHECK_MARGIN_MS = 2_000;
/** Backoff of the re-ensure after a daemon that could not be brought up. */
const DAEMON_RECHECK_BASE_BACKOFF_MS = 15_000;
const DAEMON_RECHECK_MAX_BACKOFF_MS = 600_000;

/**
 * The instant a session re-ensures the daemon: when its lease stops being held, or, after `failures` consecutive
 * failures to bring it up (or with no lease known), after a doubling backoff.
 */
export function daemonRecheckAt(
	nowMs: number,
	failed: boolean,
	failures: number,
	leaseHeldUntil: number | undefined,
): number {
	if (failed || leaseHeldUntil === undefined)
		return (
			nowMs + Math.min(DAEMON_RECHECK_MAX_BACKOFF_MS, DAEMON_RECHECK_BASE_BACKOFF_MS * 2 ** Math.min(failures, 16))
		);
	return leaseHeldUntil + DAEMON_RECHECK_MARGIN_MS;
}
/** Reports kept in the lease record; older ones are dropped first. */
const MAX_DAEMON_REPORTS = 20;
const MAX_DAEMON_REPORT_CHARS = 500;

export function parseDurationIntervalMs(raw: string): number {
	const trimmed = raw.trim().toLowerCase();
	const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/u.exec(trimmed);
	if (!match) {
		throw new Error(`Invalid schedule interval "${raw}". Expected e.g. 30s, 5m, 1h, 1d.`);
	}
	const amount = Number.parseFloat(match[1]!);
	const unit = match[2] ?? "s";
	const multiplier =
		unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
	const ms = Math.round(amount * multiplier);
	if (!Number.isSafeInteger(ms) || ms < MIN_ROUTINE_INTERVAL_MS) {
		throw new Error(`Schedule interval must be at least ${MIN_ROUTINE_INTERVAL_MS / 1000}s.`);
	}
	return ms;
}

export function formatDurationIntervalMs(intervalMs: number): string {
	if (intervalMs % 86_400_000 === 0) return `${intervalMs / 86_400_000}d`;
	if (intervalMs % 3_600_000 === 0) return `${intervalMs / 3_600_000}h`;
	if (intervalMs % 60_000 === 0) return `${intervalMs / 60_000}m`;
	if (intervalMs % 1000 === 0) return `${intervalMs / 1000}s`;
	return `${intervalMs}ms`;
}

export function collectTeamInboxEntries(
	team: PersistentTeamRecord,
	messages: readonly PersistentTeamMessage[],
): PersistentBotInboxEntry[] {
	const currentIncarnation = teamIncarnation(team);
	const ackedIds = new Set(team.acknowledgedMessageIds);
	const entries: PersistentBotInboxEntry[] = [];
	for (const msg of messages) {
		if (!visibleTeamMessage(msg, currentIncarnation)) continue;
		const sender = msg.sender.kind === "bot" ? msg.sender.agentId : msg.sender.kind;
		entries.push({
			id: msg.messageId,
			kind: "team",
			targetId: team.teamId,
			sender,
			text: msg.text,
			timestamp: msg.timestamp,
			unread: isTeamMessageUnread(team, msg, ackedIds),
		});
	}
	return entries;
}

export function collectBotInboxEntries(
	normId: string,
	bot: PersistentBotRecord | undefined,
	teams: Iterable<PersistentTeamRecord>,
	teamMessages: ReadonlyMap<string, readonly PersistentTeamMessage[]>,
	limit = 20,
): PersistentBotInboxEntry[] {
	const entries: PersistentBotInboxEntry[] = [];
	const replyAt = bot?.lastOutcomeAt ?? bot?.lastMessageAt;
	if (bot?.lastSummary && replyAt) {
		entries.push({
			id: `bot:${normId}:${replyAt}`,
			kind: "bot",
			targetId: normId,
			sender: normId,
			text: bot.lastSummary,
			timestamp: replyAt,
			unread: botReplyUnread(bot),
		});
	}
	if (bot?.lastNotice)
		entries.push({
			id: `bot-notice:${normId}:${bot.lastNotice.at}`,
			kind: "bot",
			targetId: normId,
			sender: normId,
			text: bot.lastNotice.text,
			timestamp: bot.lastNotice.at,
			unread: botNoticeUnread(bot),
		});
	for (const team of teams) {
		if (!team.memberAgentIds.includes(normId)) continue;
		entries.push(...collectTeamInboxEntries(team, teamMessages.get(team.teamId) ?? []));
	}
	entries.sort((a, b) => b.timestamp - a.timestamp);
	return entries.slice(0, Math.max(1, limit));
}

/**
 * The detached bot daemon's lease, in `bot-daemon-token-lease.json`. Its identity is the random token the starting
 * session wrote under the lease lock before spawning the daemon and handed to it in argv. Only the daemon renews it,
 * under the same lock, recording its own process identity; it exits once the token is no longer its own, so stopping
 * the daemon is releasing its lease and nothing is ever sent to a pid read from disk.
 *
 * Ownership and status derive from the token and the freshness of the last renewal. Pids are advisory:
 * `launcherPid` is whatever process the starter spawned (on Windows a managed install's `cmd.exe` wrapper) and is
 * display data only, never probed; the renewing daemon's own identity ({@link ProcessOwner}) is the one fast negative,
 * when {@link judgeOwner} proves it gone.
 *
 * Earlier builds used `bot-daemon-lease.json` (see `bot-daemon-legacy.ts`). The current lease never lives there, so a
 * legacy daemon's unlocked rewrites of that file cannot displace it: the old file is read to report a legacy claim and
 * written only to release a first-generation token lease.
 *
 * `build` is the package version: the claim writes its starter's, and every renewal the daemon process's own, since the
 * launch target can run newer code than the session that started it. A claim by a newer build takes over a held lease
 * of an older one ({@link isOlderDaemonBuild}); that daemon exits as any daemon whose lease another start took.
 */
interface DaemonLeaseRecord {
	readonly token: string;
	readonly startedAt: string;
	readonly build?: string;
	readonly launcherPid?: number;
	readonly owner?: ProcessOwner;
	readonly lastHeartbeatAt?: number;
	readonly lastTickAt?: number;
	readonly reports?: readonly BotDaemonReport[];
}

const DAEMON_LEASE_TOKEN_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A build stamp is a package version: short and printable; anything else in a lease reads as no stamp. */
const DAEMON_BUILD_REGEX = /^[0-9A-Za-z.+-]{1,64}$/;

function parseDaemonBuild(value: unknown): string | undefined {
	return typeof value === "string" && DAEMON_BUILD_REGEX.test(value) ? value : undefined;
}

/** This process's build, stamped into each lease it claims or renews; undefined when no package metadata named it. */
export const OWN_DAEMON_BUILD: string | undefined = VERSION_SOURCE_AVAILABLE ? parseDaemonBuild(VERSION) : undefined;

/**
 * Whether a lease stamped `leaseBuild` is of an older build than `own`, so a start of `own` replaces its daemon. No
 * stamp is older (an earlier build stamps none); an equal, newer or incomparable one is not, so only a strictly newer
 * build replaces and builds never alternate. An unknown own build replaces nothing.
 */
export function isOlderDaemonBuild(leaseBuild: string | undefined, own: string | undefined): boolean {
	if (own === undefined) return false;
	if (leaseBuild === undefined) return true;
	const order = comparePackageVersions(leaseBuild, own);
	return order !== undefined && order < 0;
}

/**
 * The daemon's build, and the session's when they differ. The caller passes the words: the English ones for the launch
 * report, which is also written to the starter's diagnostics, and the interface's for a status line drawn on screen.
 */
export function describeDaemonBuild(
	build: string | undefined,
	sessionBuild: string | undefined,
	words: Pick<InterfaceText["chat"], "daemonBuildRunning" | "daemonBuildSession">,
): string {
	const running = words.daemonBuildRunning(build);
	return build === sessionBuild ? running : words.daemonBuildSession(running, sessionBuild);
}

/** The line `/bot daemon status` and `/status` show for the bots owed work no session hosts, in the words passed. */
export function describeDaemonBotsOwed(
	owed: DaemonBotsOwed,
	words: Pick<InterfaceText["botTeam"], "daemonBotsOwed" | "daemonBotsOwedUnread">,
): string {
	return "count" in owed ? words.daemonBotsOwed(owed.count, owed.awayOn) : words.daemonBotsOwedUnread(owed.unread);
}

/** The daemon a newer build's claim took the lease from: it exits on observing the new lease. */
export interface ReplacedBotDaemon {
	readonly build?: string;
	readonly pid?: number;
}

/**
 * The daemon a newer build's claim took the lease from: it exits on observing the new lease. The caller passes the
 * words: the English ones for the launch report and the lease record, the interface's for a line drawn on screen.
 */
export function describeDaemonReplacement(
	replaced: ReplacedBotDaemon,
	own: string | undefined,
	words: Pick<InterfaceText["botTeam"], "daemonReplacement">,
): string {
	return words.daemonReplacement(replaced.build, replaced.pid, own);
}

/** Whether `value` is a daemon lease token (`crypto.randomUUID()` spelling). */
export function isDaemonLeaseToken(value: string): boolean {
	return DAEMON_LEASE_TOKEN_REGEX.test(value);
}

export function daemonLeasePath(storeFilePath: string): string {
	return join(dirname(storeFilePath), "bot-daemon-token-lease.json");
}

/** The lease file of earlier builds: an inline-script daemon's heartbeat, or a first-generation token lease. */
function legacyDaemonLeasePath(storeFilePath: string): string {
	return join(dirname(storeFilePath), "bot-daemon-lease.json");
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isFresh(renewedAt: number | undefined, nowMs: number): boolean {
	return renewedAt !== undefined && Number.isFinite(renewedAt) && nowMs - renewedAt <= DAEMON_STALE_MS;
}

/** The JSON record in a lease file; undefined for no file or unreadable content (a legacy writer is not atomic). */
function readLeaseJson(path: string): Record<string, unknown> | undefined {
	const raw = readTextIfPresent(path);
	if (raw === undefined) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	return isRecordObject(parsed) ? parsed : undefined;
}

function parseProcessOwner(value: unknown): ProcessOwner | undefined {
	if (!isRecordObject(value) || !isPositiveSafePid(value.pid)) return undefined;
	const { startTime, hostname, machineId } = value;
	return {
		pid: value.pid,
		...(typeof startTime === "string" ? { startTime } : {}),
		...(typeof hostname === "string" ? { hostname } : {}),
		...(typeof machineId === "string" ? { machineId } : {}),
	};
}

function parseDaemonReports(value: unknown): BotDaemonReport[] {
	if (!Array.isArray(value)) return [];
	const reports: BotDaemonReport[] = [];
	for (const item of value.slice(-MAX_DAEMON_REPORTS)) {
		if (!isRecordObject(item) || typeof item.message !== "string") continue;
		const at = finiteNumber(item.at);
		if (at !== undefined) reports.push({ at, message: item.message.slice(0, MAX_DAEMON_REPORT_CHARS) });
	}
	return reports;
}

function parseDaemonEnd(value: unknown): BotDaemonEnd | undefined {
	if (!isRecordObject(value)) return undefined;
	const at = finiteNumber(value.at);
	const { reason, detail } = value;
	if (at === undefined || (reason !== "released" && reason !== "signal" && reason !== "failed")) return undefined;
	return { reason, at, ...(typeof detail === "string" ? { detail: detail.slice(0, MAX_DAEMON_REPORT_CHARS) } : {}) };
}

/** The current lease, or undefined when there is none: no file, a released lease, or a record without a token. */
function readDaemonLease(leasePath: string): DaemonLeaseRecord | undefined {
	return daemonLeaseOf(readLeaseJson(leasePath));
}

function daemonLeaseOf(parsed: Record<string, unknown> | undefined): DaemonLeaseRecord | undefined {
	if (
		!parsed ||
		typeof parsed.token !== "string" ||
		!isDaemonLeaseToken(parsed.token) ||
		typeof parsed.startedAt !== "string"
	)
		return undefined;
	const build = parseDaemonBuild(parsed.build);
	const launcherPid = isPositiveSafePid(parsed.launcherPid) ? parsed.launcherPid : undefined;
	const owner = parseProcessOwner(parsed.owner);
	const lastHeartbeatAt = finiteNumber(parsed.lastHeartbeatAt);
	const lastTickAt = finiteNumber(parsed.lastTickAt);
	const reports = parseDaemonReports(parsed.reports);
	return {
		token: parsed.token,
		startedAt: parsed.startedAt,
		...(build !== undefined ? { build } : {}),
		...(launcherPid !== undefined ? { launcherPid } : {}),
		...(owner !== undefined ? { owner } : {}),
		...(lastHeartbeatAt !== undefined ? { lastHeartbeatAt } : {}),
		...(lastTickAt !== undefined ? { lastTickAt } : {}),
		...(reports.length > 0 ? { reports } : {}),
	};
}

/**
 * A lease is held while its daemon renewed it (or, before the first renewal, the starter claimed it) within the stale
 * window and that daemon is not proven gone. Only the token holder renews, so a reused pid cannot keep a lease held,
 * and a daemon on another host or one this host cannot judge is decided by freshness alone.
 */
function isDaemonLeaseHeld(lease: DaemonLeaseRecord, nowMs: number): boolean {
	if (!isFresh(lease.lastHeartbeatAt ?? Date.parse(lease.startedAt), nowMs)) return false;
	return lease.owner === undefined || judgeOwner(lease.owner) !== "dead";
}

function withLeaseLock<T>(leasePath: string, action: () => T): T {
	return withFileLockSync(leasePath, action, LOW_LATENCY_FILE_LOCK_OPTIONS);
}

function writeDaemonLease(leasePath: string, lease: DaemonLeaseRecord): void {
	writeFileAtomicSync(leasePath, JSON.stringify(lease, null, 2));
}

/** A released lease: when, how its daemon ended (when known) and the reports it left, so a later session reads them. */
function writeReleasedLease(
	leasePath: string,
	nowMs: number,
	end?: BotDaemonEnd,
	reports?: readonly BotDaemonReport[],
): void {
	writeFileAtomicSync(
		leasePath,
		JSON.stringify({
			releasedAt: nowMs,
			...(end ? { end } : {}),
			...(reports && reports.length > 0 ? { reports } : {}),
		}),
	);
}

/** An earlier build's daemon still renewing the old lease file: renewed in the stale window, pid not proven gone. */
function legacyDaemonClaimOf(
	parsed: Record<string, unknown> | undefined,
	nowMs: number,
): LegacyBotDaemonClaim | undefined {
	if (!parsed) return undefined;
	const lastHeartbeatAt = finiteNumber(parsed.lastHeartbeatAt);
	const startedAt = typeof parsed.startedAt === "string" ? Date.parse(parsed.startedAt) : undefined;
	if (!isFresh(lastHeartbeatAt ?? startedAt, nowMs)) return undefined;
	const pid = isPositiveSafePid(parsed.pid) ? parsed.pid : undefined;
	if (pid !== undefined && probeProcessLiveness(pid) === "dead") return undefined;
	const tokenDaemon = typeof parsed.token === "string" && isDaemonLeaseToken(parsed.token);
	return {
		kind: tokenDaemon ? "token-daemon" : "inline-script",
		...(pid !== undefined ? { pid } : {}),
		...(lastHeartbeatAt !== undefined ? { lastHeartbeatAt } : {}),
	};
}

/**
 * The daemon lease's state and the store's routine counts. A clock routine is due once its run may be claimed: at its
 * slot, or from its `readyBy` window's opening, which the unfinished `occurrences` of the routine hold shut as for the
 * claim ({@link routineOpensAt}).
 */
export function readDaemonLeaseStatus(
	storeFilePath: string,
	routines: Iterable<RoutineDefinitionView>,
	occurrences: readonly RoutineOccurrence[],
	nowMs = Date.now(),
): PersistentBotDaemonStatus {
	let activeRoutines = 0;
	let dueRoutines = 0;
	const awayRefusals: { routineId: string; reason: string; at: number }[] = [];
	for (const r of routines) {
		if (!r.enabled) continue;
		// An event routine has no slot: it stays active until it ends, and the daemon follows it for its closed session.
		const next = nextRoutineAt(r.schedule, r.cursor);
		// A watch is evaluated only while its session is open: the daemon has nothing to follow for it.
		if (r.schedule.kind === "event" && r.schedule.source === "watch") continue;
		if (r.schedule.kind === "event" ? routineEnded(r, nowMs) !== undefined : next === undefined) continue;
		activeRoutines++;
		if (next !== undefined && routineOpensAt(r, occurrences) <= nowMs) dueRoutines++;
		if (r.awayRefusal) awayRefusals.push({ routineId: r.routineId, ...r.awayRefusal });
	}
	const legacy = legacyDaemonClaimOf(readLeaseJson(legacyDaemonLeasePath(storeFilePath)), nowMs);
	const parsed = readLeaseJson(daemonLeasePath(storeFilePath));
	const lease = daemonLeaseOf(parsed);
	if (!lease) {
		const lastEnd = parseDaemonEnd(parsed?.end);
		return {
			running: false,
			activeRoutines,
			dueRoutines,
			awayRefusals,
			reports: parseDaemonReports(parsed?.reports),
			...(lastEnd ? { lastEnd } : {}),
			...(legacy ? { legacy } : {}),
		};
	}
	const running = isDaemonLeaseHeld(lease, nowMs);
	const pid = running ? (lease.owner?.pid ?? lease.launcherPid) : undefined;
	return {
		running,
		...(pid !== undefined ? { pid } : {}),
		startedAt: lease.startedAt,
		...(lease.build !== undefined ? { build: lease.build } : {}),
		...(lease.lastHeartbeatAt !== undefined ? { lastHeartbeatAt: lease.lastHeartbeatAt } : {}),
		...(lease.lastTickAt !== undefined ? { lastTickAt: lease.lastTickAt } : {}),
		activeRoutines,
		dueRoutines,
		awayRefusals,
		reports: lease.reports ?? [],
		...(legacy ? { legacy } : {}),
	};
}

/** Reads only the daemon lease for a single routine or a page of routines, independent of occurrence history. */
export function routineDaemonState(storeFilePath: string, nowMs: number): "running" | "starting" | "stopped" {
	const lease = readDaemonLease(daemonLeasePath(storeFilePath));
	if (!lease || !isDaemonLeaseHeld(lease, nowMs)) return "stopped";
	return lease.lastHeartbeatAt === undefined ? "starting" : "running";
}

/** How the last daemon ended, while its released lease is still the current record (no later claim). */
export function readDaemonEnd(storeFilePath: string): BotDaemonEnd | undefined {
	const parsed = readLeaseJson(daemonLeasePath(storeFilePath));
	return daemonLeaseOf(parsed) ? undefined : parseDaemonEnd(parsed?.end);
}

export type DaemonLeaseClaim =
	| { readonly claimed: false }
	| { readonly claimed: true; readonly replaced?: ReplacedBotDaemon };

/**
 * Takes the lease for a daemon of `build` about to be started with `token`; not claimed while another holder of the
 * same or a newer build keeps it. A held lease of an older build is taken over under the same lock (`replaced`), so no
 * other start can claim between; its daemon exits on observing the new token, and its reports are kept, after one
 * naming the replacement.
 */
export function claimDaemonLeaseFile(
	storeFilePath: string,
	token: string,
	build: string | undefined,
	nowMs = Date.now(),
): DaemonLeaseClaim {
	const leasePath = daemonLeasePath(storeFilePath);
	return withLeaseLock(leasePath, () => {
		const current = readDaemonLease(leasePath);
		const held = current !== undefined && isDaemonLeaseHeld(current, nowMs);
		if (held && !isOlderDaemonBuild(current.build, build)) return { claimed: false };
		const pid = held ? (current.owner?.pid ?? current.launcherPid) : undefined;
		const replaced: ReplacedBotDaemon | undefined = held
			? { ...(current.build !== undefined ? { build: current.build } : {}), ...(pid !== undefined ? { pid } : {}) }
			: undefined;
		const report = replaced
			? { at: nowMs, message: describeDaemonReplacement(replaced, build, englishText().botTeam) }
			: undefined;
		const reports = report ? [...(current?.reports ?? []), report].slice(-MAX_DAEMON_REPORTS) : [];
		writeDaemonLease(leasePath, {
			token,
			startedAt: new Date(nowMs).toISOString(),
			...(build !== undefined ? { build } : {}),
			...(reports.length > 0 ? { reports } : {}),
		});
		return { claimed: true, ...(replaced ? { replaced } : {}) };
	});
}

/** Records the pid of the process the starter spawned for `token` (display only) while the lease is still `token`'s. */
export function recordDaemonLaunchPidFile(storeFilePath: string, token: string, launcherPid: number): void {
	const leasePath = daemonLeasePath(storeFilePath);
	withLeaseLock(leasePath, () => {
		const current = readDaemonLease(leasePath);
		if (current?.token === token) writeDaemonLease(leasePath, { ...current, launcherPid });
	});
}

/**
 * The daemon's renewal, stamping its own process identity and `build`: true while the lease is still `token`'s, false
 * once released or claimed by another start.
 */
export function renewDaemonLeaseFile(
	storeFilePath: string,
	token: string,
	owner: ProcessOwner,
	build: string | undefined,
	nowMs = Date.now(),
): boolean {
	const leasePath = daemonLeasePath(storeFilePath);
	return withLeaseLock(leasePath, () => {
		const current = readDaemonLease(leasePath);
		if (current?.token !== token) return false;
		const { build: _starterBuild, ...rest } = current;
		writeDaemonLease(leasePath, {
			...rest,
			...(build !== undefined ? { build } : {}),
			owner,
			lastHeartbeatAt: nowMs,
			lastTickAt: nowMs,
		});
		return true;
	});
}

/** Appends reports to `token`'s lease record, the oldest dropped past the bound; nothing once the lease is not `token`'s. */
export function recordDaemonReportsFile(
	storeFilePath: string,
	token: string,
	reports: readonly BotDaemonReport[],
): void {
	const leasePath = daemonLeasePath(storeFilePath);
	withLeaseLock(leasePath, () => {
		const current = readDaemonLease(leasePath);
		if (current?.token !== token) return;
		const kept = [
			...(current.reports ?? []),
			...reports.map((report) => ({ at: report.at, message: report.message.slice(0, MAX_DAEMON_REPORT_CHARS) })),
		].slice(-MAX_DAEMON_REPORTS);
		writeDaemonLease(leasePath, { ...current, reports: kept });
	});
}

/** Whether the lease currently names `token`; read without the lock, which atomic replacement makes consistent. */
export function daemonLeaseBelongsTo(storeFilePath: string, token: string): boolean {
	return readDaemonLease(daemonLeasePath(storeFilePath))?.token === token;
}

export type DaemonLeaseRelease =
	| { readonly released: false }
	| { readonly released: true; readonly held: boolean; readonly pid?: number };

/**
 * Releases the lease (only when it is `token`'s, if one is given). `held` says whether a live holder had it, which
 * is the daemon that now exits on observing the release; a lease that was not held was stale and is simply cleared.
 * The released record keeps the daemon's reports and how it ended (`released` unless the daemon says otherwise).
 */
export function releaseDaemonLeaseFile(
	storeFilePath: string,
	token?: string,
	nowMs = Date.now(),
	end: Omit<BotDaemonEnd, "at"> = { reason: "released" },
): DaemonLeaseRelease {
	const leasePath = daemonLeasePath(storeFilePath);
	return withLeaseLock(leasePath, () => {
		const current = readDaemonLease(leasePath);
		if (!current || (token !== undefined && current.token !== token)) return { released: false };
		const detail = end.detail?.slice(0, MAX_DAEMON_REPORT_CHARS);
		writeReleasedLease(
			leasePath,
			nowMs,
			{ reason: end.reason, at: nowMs, ...(detail !== undefined ? { detail } : {}) },
			current.reports,
		);
		const pid = current.owner?.pid ?? current.launcherPid;
		return { released: true, held: isDaemonLeaseHeld(current, nowMs), ...(pid !== undefined ? { pid } : {}) };
	});
}

/**
 * Releases a first-generation `pi --bot-daemon` lease in the old lease file, under the lock that build renews it
 * with; that daemon exits once it observes the release. An inline-script heartbeat (no token) is left alone: the
 * process rewrites it regardless, and it stays the evidence of that daemon.
 *
 * @deprecated Releases a first-generation pi --bot-daemon lease; remove with retireLegacyBotDaemons once no such daemon can exist.
 */
export function releaseLegacyTokenDaemonLeaseFile(storeFilePath: string, nowMs = Date.now()): DaemonLeaseRelease {
	const leasePath = legacyDaemonLeasePath(storeFilePath);
	return withLeaseLock(leasePath, () => {
		const parsed = readLeaseJson(leasePath);
		if (!parsed || typeof parsed.token !== "string" || !isDaemonLeaseToken(parsed.token)) return { released: false };
		const claim = legacyDaemonClaimOf(parsed, nowMs);
		writeReleasedLease(leasePath, nowMs);
		return {
			released: true,
			held: claim !== undefined,
			...(claim?.pid !== undefined ? { pid: claim.pid } : {}),
		};
	});
}
