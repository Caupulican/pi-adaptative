/**
 * Per-control durable fencing and holder-tuple matching for cross-process and same-process channel handoffs.
 * Coordinates `replyPendingBy` fences, live-batch checks, and bounded `.unref()` retry cleanup on journal faults.
 */

import { harnessLog } from "../../kernel/harness-log.ts";
import { type ChannelBatchRecord, type ChannelJournal, type ChannelJournalState, DAY_MS } from "./channel-journal.ts";
import type { PendingControlRollback, PendingDecisionReply } from "./control-recovery-store.ts";
import type {
	OwnerChannelDelivery,
	OwnerChannelOrigin,
	OwnerChannelStop,
	OwnerDraftView,
} from "./owner-channel-types.ts";

/** Expected `{ sessionId, pid, gen, acceptanceId }` custody token verified under lock before acting as channel holder. */
export interface ExpectedChannelHolder {
	readonly sessionId: string;
	readonly pid?: number;
	readonly gen?: string;
	readonly acceptanceId?: string;
}

/** Return true when `holder` matches `expected` (`sessionId`, optional `pid`, and optional `gen`). */
export function matchesHolder(
	holder: ChannelJournalState["holder"] | undefined,
	expected: string | ExpectedChannelHolder,
): boolean {
	if (!holder) return false;
	if (typeof expected === "string") return holder.sessionId === expected;
	return (
		holder.sessionId === expected.sessionId &&
		(expected.pid === undefined || holder.pid === expected.pid) &&
		(expected.gen === undefined || holder.gen === expected.gen)
	);
}

function sameActor(
	target: {
		readonly sessionId: string;
		readonly pid?: number;
		readonly holderGen?: string;
		readonly acceptanceId?: string;
	},
	expected: string | ExpectedChannelHolder,
): boolean {
	if (typeof expected === "string") return target.sessionId === expected;
	return (
		target.sessionId === expected.sessionId &&
		(expected.pid === undefined || target.pid === undefined || target.pid === expected.pid) &&
		(expected.gen === undefined || target.holderGen === undefined || target.holderGen === expected.gen) &&
		(expected.acceptanceId === undefined ||
			target.acceptanceId === undefined ||
			target.acceptanceId === expected.acceptanceId)
	);
}

function sameReplyActor(
	fence: NonNullable<NonNullable<ChannelJournalState["pendingControls"]>[number]["replyPendingBy"]>,
	expected: string | ExpectedChannelHolder,
): boolean {
	if (typeof expected === "string") return fence.sessionId === expected;
	return (
		fence.sessionId === expected.sessionId &&
		(expected.pid === undefined || fence.pid === expected.pid) &&
		(expected.gen === undefined || fence.gen === undefined || fence.gen === expected.gen) &&
		(expected.acceptanceId === undefined ||
			fence.acceptanceId === undefined ||
			fence.acceptanceId === expected.acceptanceId)
	);
}

const INITIAL_FENCE_RETRY_MS = 1_000;
const MAX_FENCE_RETRY_MS = 30_000;
const pendingFenceClears = new Map<
	string,
	{
		readonly timer: ReturnType<typeof setTimeout>;
		attempt: () => boolean;
		readonly delayMs: number;
	}
>();
const activeApprovalCallbacks = new Map<
	string,
	{
		readonly journalPath: string;
		readonly eventDigest: string;
		readonly actor: ExpectedChannelHolder;
		count: number;
	}
>();

function fenceClearKey(journalPath: string, actor: string | ExpectedChannelHolder, suffix: string): string {
	if (typeof actor === "string") return `${journalPath}\0${actor}\0\0\0\0${suffix}`;
	return `${journalPath}\0${actor.sessionId}\0${actor.pid ?? ""}\0${actor.gen ?? ""}\0${actor.acceptanceId ?? ""}\0${suffix}`;
}

function clearPendingFenceClear(key: string): void {
	const entry = pendingFenceClears.get(key);
	if (!entry) return;
	clearTimeout(entry.timer);
	pendingFenceClears.delete(key);
}

/** Cancel pending `replyPendingBy` fence-clear retry timers for `(journalPath, eventDigest)`, preserving `drop:` retries. */
export function cancelControlFenceRetries(
	journalPath: string,
	eventDigest: string,
	actor?: string | ExpectedChannelHolder,
): void {
	if (actor !== undefined) {
		clearPendingFenceClear(fenceClearKey(journalPath, actor, eventDigest));
		return;
	}
	const prefix = `${journalPath}\0`;
	for (const key of [...pendingFenceClears.keys()]) {
		if (key.startsWith(prefix) && key.endsWith(`\0${eventDigest}`)) clearPendingFenceClear(key);
	}
}

/** Explicitly cancel `drop:${eventDigest}` settlement retry timers on proven settlement or supersession. */
export function cancelDropSettlementRetry(
	journalPath: string,
	eventDigest: string,
	actor?: string | ExpectedChannelHolder,
): void {
	if (actor !== undefined) {
		clearPendingFenceClear(fenceClearKey(journalPath, actor, `drop:${eventDigest}`));
		return;
	}
	const prefix = `${journalPath}\0`;
	for (const key of [...pendingFenceClears.keys()]) {
		if (key.startsWith(prefix) && key.endsWith(`\0drop:${eventDigest}`)) clearPendingFenceClear(key);
	}
}

function hasActiveApprovalCallback(
	journalPath: string,
	eventDigest: string,
	fence: NonNullable<NonNullable<ChannelJournalState["pendingControls"]>[number]["replyPendingBy"]>,
): boolean {
	const exact = activeApprovalCallbacks.get(fenceClearKey(journalPath, fence, eventDigest));
	if (exact && exact.count > 0) return true;
	for (const entry of activeApprovalCallbacks.values()) {
		if (
			entry.count > 0 &&
			entry.journalPath === journalPath &&
			entry.eventDigest === eventDigest &&
			sameReplyActor(fence, entry.actor)
		)
			return true;
	}
	return false;
}

/** Schedule a `.unref()` bounded backoff retry for failed `replyPendingBy` fence cleanup. */
export function schedulePendingFenceClear(key: string, attempt: () => boolean, delayMs = INITIAL_FENCE_RETRY_MS): void {
	const existing = pendingFenceClears.get(key);
	if (existing) {
		existing.attempt = attempt;
		return;
	}
	const timer = setTimeout(() => {
		const current = pendingFenceClears.get(key);
		if (!current || current.timer !== timer) return;
		pendingFenceClears.delete(key);
		if (!current.attempt())
			schedulePendingFenceClear(key, current.attempt, Math.min(MAX_FENCE_RETRY_MS, delayMs * 2));
	}, delayMs);
	timer.unref?.();
	pendingFenceClears.set(key, { timer, attempt, delayMs });
}

/** Return undecided owner-control digests fenced by a live foreign `replyPendingBy` or live foreign approval batch. */
export function fencedControlDigests(options: {
	readonly agentDir: string;
	readonly channel: string;
	readonly state: ChannelJournalState;
	readonly journalPath: string;
	readonly holder: string | ExpectedChannelHolder;
	readonly now: number;
	readonly isLiveBatch: (batch: ChannelBatchRecord, pid: number | undefined, now: number) => boolean;
	readonly isLiveHolder: (
		journalPath: string,
		holder: { readonly sessionId: string; readonly pid: number },
	) => boolean;
	readonly hasOrphanedReply?: (agentDir: string, sessionId: string, channel: string) => boolean;
}): Set<string> {
	const fenced = new Set<string>();
	const foreignApprovalBatches = options.state.batches.filter(
		(b) =>
			b.state === "accepted" &&
			b.released !== true &&
			b.approval !== undefined &&
			!sameActor(b, options.holder) &&
			options.isLiveBatch(b, b.pid, options.now),
	);
	for (const entry of options.state.pendingControls ?? []) {
		if (entry.decisionReply !== undefined) continue;
		if (
			entry.replyPendingBy &&
			!sameReplyActor(entry.replyPendingBy, options.holder) &&
			(options.isLiveHolder(options.journalPath, entry.replyPendingBy) ||
				hasActiveApprovalCallback(options.journalPath, entry.eventDigest, entry.replyPendingBy) ||
				options.hasOrphanedReply?.(options.agentDir, entry.replyPendingBy.sessionId, options.channel) === true)
		) {
			fenced.add(entry.eventDigest);
			continue;
		}
		for (const batch of foreignApprovalBatches) {
			if (
				batch.eventDigests.includes(entry.eventDigest) ||
				((entry.control.kind === "approve" || entry.control.kind === "deny") &&
					entry.control.draftId === batch.approval)
			) {
				fenced.add(entry.eventDigest);
				break;
			}
		}
	}
	return fenced;
}

/** Return bounded liveness wake (`now + 15_000`) when a foreign `replyPendingBy` fence exists without an active batch. */
export function fencedControlWakeAt(
	state: ChannelJournalState,
	holder: string | ExpectedChannelHolder,
	now: number,
): number | undefined {
	for (const entry of state.pendingControls ?? []) {
		if (
			now - entry.admittedAt < DAY_MS &&
			entry.decisionReply === undefined &&
			entry.replyPendingBy !== undefined &&
			!sameReplyActor(entry.replyPendingBy, holder)
		)
			return now + 15_000;
	}
	return undefined;
}

/** Return a live foreign session ID if any `accepted` un-released batch belongs to another live session/process. */
export function hasForeignLiveAcceptedBatch(
	state: ChannelJournalState,
	holder: string | ExpectedChannelHolder,
	now: number,
	isLiveBatch: (batch: ChannelBatchRecord, pid: number | undefined, now: number) => boolean,
): string | undefined {
	for (const batch of state.batches) {
		if (
			batch.state === "accepted" &&
			batch.released !== true &&
			!sameActor(batch, holder) &&
			isLiveBatch(batch, batch.pid, now)
		)
			return batch.sessionId;
	}
	return undefined;
}

/** Best-effort durable fence stamped on an undecided control when sidecar persistence fails during `parkRecovery`. */
export function stampReplyPendingFence(
	journal: ChannelJournal,
	now: number,
	reply: {
		readonly sessionId: string;
		readonly eventDigest: string;
		readonly gen?: string;
		readonly acceptanceId?: string;
	},
): void {
	cancelControlFenceRetries(journal.path, reply.eventDigest, {
		sessionId: reply.sessionId,
		pid: process.pid,
		...(reply.gen ? { gen: reply.gen } : {}),
		...(reply.acceptanceId ? { acceptanceId: reply.acceptanceId } : {}),
	});
	cancelControlFenceRetries(journal.path, reply.eventDigest, { sessionId: reply.sessionId, pid: process.pid });
	cancelControlFenceRetries(journal.path, reply.eventDigest, reply.sessionId);
	try {
		journal.update(now, (state) => {
			const entry = state.pendingControls?.find(
				(item) => item.eventDigest === reply.eventDigest && item.decisionReply === undefined,
			);
			if (!entry) return;
			const sameLocal =
				entry.replyPendingBy?.sessionId === reply.sessionId && entry.replyPendingBy?.pid === process.pid;
			const gen = reply.gen ?? (sameLocal ? entry.replyPendingBy?.gen : undefined);
			const acceptanceId = reply.acceptanceId ?? (sameLocal ? entry.replyPendingBy?.acceptanceId : undefined);
			entry.replyPendingBy = {
				sessionId: reply.sessionId,
				pid: process.pid,
				at: now,
				...(gen ? { gen } : {}),
				...(acceptanceId ? { acceptanceId } : {}),
			};
		});
	} catch {
		// Best-effort durable fence when sidecar persistence failed while journal remained writable.
	}
}

/** Clear one `replyPendingBy` fence owned by `holder` on drop/abort, scheduling bounded retry on journal fault. */
export function clearReplyPendingFence(
	journal: ChannelJournal,
	holder: string | ExpectedChannelHolder,
	eventDigest: string,
	now: number | (() => number),
): void {
	const key = fenceClearKey(journal.path, holder, eventDigest);
	const attempt = (): boolean => {
		try {
			const ts = typeof now === "function" ? now() : now;
			journal.update(ts, (state) => {
				const entry = state.pendingControls?.find(
					(item) =>
						item.eventDigest === eventDigest &&
						item.decisionReply === undefined &&
						item.replyPendingBy !== undefined &&
						sameReplyActor(item.replyPendingBy, holder),
				);
				if (entry) delete entry.replyPendingBy;
			});
			return true;
		} catch {
			return false;
		}
	};
	if (attempt()) clearPendingFenceClear(key);
	else schedulePendingFenceClear(key, attempt);
}

/** Atomically settle a dropped approval batch and (on shutdown) clear its matching fence, retrying on EIO. */
export function settleDroppedApprovalWithRetry(options: {
	readonly journal: ChannelJournal;
	readonly ref: string;
	readonly eventDigest: string;
	readonly attemptHolder: string | ExpectedChannelHolder;
	readonly clearFence: boolean;
	readonly now: number | (() => number);
	readonly isHeldInSession: () => boolean;
	readonly settleBatch: (
		journal: ChannelJournalState,
		batchId: string,
		now: number,
		expectedHolderGen?: string,
		expectedAcceptanceId?: string,
	) => boolean;
	readonly onError?: (error: unknown) => void;
}): void {
	const { journal, ref, eventDigest, attemptHolder, clearFence, now, isHeldInSession, settleBatch, onError } = options;
	clearPendingFenceClear(fenceClearKey(journal.path, attemptHolder, eventDigest));
	const key = fenceClearKey(journal.path, attemptHolder, `drop:${eventDigest}`);
	const attempt = (retrying: boolean): boolean => {
		try {
			const ts = typeof now === "function" ? now() : now;
			journal.update(ts, (state, lockedNow) => {
				if (!isHeldInSession()) {
					const batch = state.batches.find((b) => b.id === ref);
					if (batch && batch.state === "accepted" && sameActor(batch, attemptHolder))
						settleBatch(state, ref, lockedNow, batch.holderGen, batch.acceptanceId);
				}
				if (!clearFence) return;
				const entry = state.pendingControls?.find(
					(item) =>
						item.eventDigest === eventDigest &&
						item.decisionReply === undefined &&
						item.replyPendingBy !== undefined &&
						sameReplyActor(item.replyPendingBy, attemptHolder),
				);
				if (entry) delete entry.replyPendingBy;
			});
			return true;
		} catch (error) {
			if (!retrying) onError?.(error);
			return false;
		}
	};
	if (attempt(false)) clearPendingFenceClear(key);
	else schedulePendingFenceClear(key, () => attempt(true));
}

/** Clear undecided `replyPendingBy` fences owned by `holder` with no buffered reply, unresolved approval, or live batch. */
export function clearUnbufferedReplyFences(options: {
	readonly journal: ChannelJournal;
	readonly agentDir: string;
	readonly channel: string;
	readonly holder: string | ExpectedChannelHolder;
	readonly ownedGens?: ReadonlySet<string>;
	readonly now: number | (() => number);
	readonly replies: ReadonlyMap<string, { readonly channel: string; readonly eventDigest: string }>;
	readonly isLiveBatch: (batch: ChannelBatchRecord, pid: number | undefined, now: number) => boolean;
	readonly orphanedReplyDigests?: (agentDir: string, channel: string) => ReadonlySet<string>;
	readonly pendingDigests?: (channel: string) => ReadonlySet<string> | undefined;
}): void {
	const genTag = options.ownedGens ? [...options.ownedGens].sort().join(",") : "";
	const key = fenceClearKey(options.journal.path, options.holder, `*:${genTag}`);
	const matchesFence = (
		fence: NonNullable<NonNullable<ChannelJournalState["pendingControls"]>[number]["replyPendingBy"]>,
	): boolean =>
		sameReplyActor(fence, options.holder) &&
		(!options.ownedGens || fence.gen === undefined || options.ownedGens.has(fence.gen));
	const attempt = (): boolean => {
		try {
			const current = options.journal.read().result;
			const pending = options.pendingDigests?.(options.channel);
			const hasFence = (current.pendingControls ?? []).some(
				(entry) =>
					entry.decisionReply === undefined &&
					!pending?.has(entry.eventDigest) &&
					entry.replyPendingBy !== undefined &&
					matchesFence(entry.replyPendingBy),
			);
			if (!hasFence) return true;
			const ts = typeof options.now === "function" ? options.now() : options.now;
			options.journal.update(ts, (state, lockedNow) => {
				const buffered = new Set<string>(options.orphanedReplyDigests?.(options.agentDir, options.channel));
				for (const r of options.replies.values()) if (r.channel === options.channel) buffered.add(r.eventDigest);
				const pendingNow = options.pendingDigests?.(options.channel);
				const liveBatches = state.batches.filter(
					(b) =>
						b.state === "accepted" &&
						b.released !== true &&
						b.approval !== undefined &&
						sameActor(b, options.holder) &&
						(!options.ownedGens || b.holderGen === undefined || options.ownedGens.has(b.holderGen)) &&
						options.isLiveBatch(b, b.pid, lockedNow),
				);
				for (const entry of state.pendingControls ?? []) {
					if (entry.decisionReply !== undefined || !entry.replyPendingBy || !matchesFence(entry.replyPendingBy))
						continue;
					if (buffered.has(entry.eventDigest) || pendingNow?.has(entry.eventDigest)) continue;
					const active = liveBatches.some(
						(b) =>
							b.eventDigests.includes(entry.eventDigest) ||
							((entry.control.kind === "approve" || entry.control.kind === "deny") &&
								entry.control.draftId === b.approval),
					);
					if (!active) delete entry.replyPendingBy;
				}
			});
			return true;
		} catch {
			return false;
		}
	};
	if (attempt()) clearPendingFenceClear(key);
	else schedulePendingFenceClear(key, attempt);
}

/** Clear unbuffered `replyPendingBy` fences owned by `holder` across all stopped `channels`. */
export function clearSessionUnbufferedReplyFences(options: {
	readonly channels: readonly string[];
	readonly journal: (channel: string) => ChannelJournal;
	readonly agentDir: string;
	readonly holder: string | ExpectedChannelHolder;
	readonly ownedGens?: ReadonlySet<string>;
	readonly now: number | (() => number);
	readonly replies: ReadonlyMap<string, { readonly channel: string; readonly eventDigest: string }>;
	readonly isLiveBatch: (batch: ChannelBatchRecord, pid: number | undefined, now: number) => boolean;
	readonly orphanedReplyDigests?: (agentDir: string, channel: string) => ReadonlySet<string>;
	readonly pendingDigests?: (channel: string) => ReadonlySet<string> | undefined;
}): void {
	for (const channel of options.channels)
		clearUnbufferedReplyFences({
			journal: options.journal(channel),
			agentDir: options.agentDir,
			channel,
			holder: options.holder,
			ownedGens: options.ownedGens,
			now: options.now,
			replies: options.replies,
			isLiveBatch: options.isLiveBatch,
			orphanedReplyDigests: options.orphanedReplyDigests,
			pendingDigests: options.pendingDigests,
		});
}

/** Seed attempted owner-control digests for one channel from buffered recovery and live fences. */
export function seedAttemptedControlDigests(options: {
	readonly rollbacks: ReadonlyMap<string, { readonly channel: string; readonly eventDigest: string }>;
	readonly replies: ReadonlyMap<string, { readonly channel: string; readonly eventDigest: string }>;
	readonly fenced: ReadonlySet<string>;
	readonly channel: string;
}): Set<string> {
	const attempted = new Set<string>(options.fenced);
	for (const rb of options.rollbacks.values()) if (rb.channel === options.channel) attempted.add(rb.eventDigest);
	for (const reply of options.replies.values())
		if (reply.channel === options.channel) attempted.add(reply.eventDigest);
	return attempted;
}

/** Track an in-flight async approval attempt and decrement only after `onFinish` completes. */
export function trackPendingApprovalCallback<Outcome>(
	pendingMap: Map<string, Set<string>>,
	channel: string,
	eventDigest: string,
	onFinish: (outcome: Outcome) => void,
	journalPath?: string,
	attemptHolder?: ExpectedChannelHolder,
): (outcome: Outcome) => void {
	let set = pendingMap.get(channel);
	if (!set) {
		set = new Set();
		pendingMap.set(channel, set);
	}
	set.add(eventDigest);
	const cbKey = journalPath && attemptHolder ? fenceClearKey(journalPath, attemptHolder, eventDigest) : undefined;
	if (cbKey && journalPath && attemptHolder) {
		const existing = activeApprovalCallbacks.get(cbKey);
		if (existing) existing.count += 1;
		else activeApprovalCallbacks.set(cbKey, { journalPath, eventDigest, actor: attemptHolder, count: 1 });
	}
	let released = false;
	return (outcome: Outcome) => {
		try {
			onFinish(outcome);
		} finally {
			if (!released) {
				released = true;
				pendingMap.get(channel)?.delete(eventDigest);
				if (cbKey) {
					const current = activeApprovalCallbacks.get(cbKey);
					if (current) {
						if (current.count <= 1) activeApprovalCallbacks.delete(cbKey);
						else current.count -= 1;
					}
				}
			}
		}
	};
}

/** Insert `batch` if absent or refresh an un-opened `accepted` / zero-spend `unanswered` approval row. */
export function upsertAcceptedApprovalBatch(
	journal: ChannelJournal,
	holder: string | ExpectedChannelHolder,
	batch: ChannelBatchRecord,
	now: number,
): boolean {
	const sessionId = typeof holder === "string" ? holder : holder.sessionId;
	const gen = typeof holder === "string" ? batch.holderGen : (holder.gen ?? batch.holderGen);
	const acceptanceId = typeof holder === "string" ? batch.acceptanceId : (holder.acceptanceId ?? batch.acceptanceId);
	const updated = journal.update(now, (state) => {
		if (!matchesHolder(state.holder, holder)) return false;
		const idx = state.batches.findIndex((existing) => existing.id === batch.id);
		const stampPending = () => {
			const pending = batch.eventDigests[0]
				? state.pendingControls?.find((item) => item.eventDigest === batch.eventDigests[0])
				: undefined;
			if (pending && pending.decisionReply === undefined)
				pending.replyPendingBy = {
					sessionId,
					pid: batch.pid ?? process.pid,
					at: now,
					...(gen ? { gen } : {}),
					...(acceptanceId ? { acceptanceId } : {}),
				};
		};
		if (idx === -1) {
			state.batches.push(batch);
			stampPending();
			return true;
		}
		const existing = state.batches[idx];
		if (
			existing &&
			(existing.state === "accepted" ||
				(existing.state === "unanswered" && !existing.usd && existing.approval !== undefined))
		) {
			state.batches[idx] = batch;
			stampPending();
			return true;
		}
		return false;
	}).result;
	if (updated && batch.eventDigests[0]) cancelControlFenceRetries(journal.path, batch.eventDigests[0], holder);
	return updated;
}

/** Remove a stale un-opened `accepted` row for `ref` when held by `holder` with no active backing. */
export function dropStaleAcceptedApprovalBatch(
	journal: ChannelJournal,
	holder: string | ExpectedChannelHolder,
	ref: string,
	isLive: boolean,
	now: number,
): void {
	if (isLive) return;
	journal.update(now, (state) => {
		if (!matchesHolder(state.holder, holder)) return false;
		const next = state.batches.filter((b) => !(b.id === ref && b.state === "accepted"));
		if (next.length === state.batches.length) return false;
		state.batches = next;
		return true;
	});
}

/** Build an approval `ChannelBatchRecord` stamped with `senderDigest`, `draftId`, `acceptanceId`, and `quota`. */
export function buildApprovalBatchRecord(
	accepted: ChannelBatchRecord,
	senderDigest: string,
	draftId: string,
	quotaFree: boolean,
	acceptanceId?: string,
): ChannelBatchRecord {
	return {
		...accepted,
		senderDigest,
		approval: draftId,
		...(acceptanceId ? { acceptanceId } : {}),
		...(quotaFree ? { quota: true as const } : {}),
	};
}

export interface ChannelRetryBackoff {
	at: number;
	ms: number;
	scope: "notice" | "work";
}

/** Record an exponential per-channel fault backoff deadline (`1s -> 2s -> ... -> 60s`). */
export function recordChannelRetry(
	map: Map<string, ChannelRetryBackoff>,
	channel: string,
	now: number,
	scope: "notice" | "work" = "work",
): void {
	const prev = map.get(channel);
	const nextScope = prev?.scope === "work" || scope === "work" ? "work" : "notice";
	if (prev && prev.at > now) {
		prev.scope = nextScope;
		return;
	}
	const ms = prev ? prev.ms : 1_000;
	map.set(channel, { at: now + ms, ms: Math.min(60_000, ms * 2), scope: nextScope });
}

/** Clear `channel` retry backoff only when every recorded fault on it came from notice delivery (`"notice"`). */
export function clearNoticeOnlyChannelRetry(map: Map<string, ChannelRetryBackoff>, channel: string): void {
	if (map.get(channel)?.scope === "notice") map.delete(channel);
}

/** Whether any queued recovery item belongs to a channel that is not currently backed off. */
export function hasUnbackedRecovery(
	map: ReadonlyMap<string, ChannelRetryBackoff>,
	rollbacks: Iterable<{ readonly channel: string }>,
	replies: Iterable<{ readonly channel: string }>,
	now: number,
): boolean {
	for (const rb of rollbacks) if (!isChannelBackedOff(map, rb.channel, now)) return true;
	for (const reply of replies) if (!isChannelBackedOff(map, reply.channel, now)) return true;
	return false;
}

/** Collect every channel with queued in-memory or persisted control recovery. */
export function collectRetainedRecoveryChannels(
	rollbacks: Iterable<{ readonly channel: string }>,
	replies: Iterable<{ readonly channel: string }>,
	persisted: Iterable<string>,
): Set<string> {
	const channels = new Set<string>();
	for (const rb of rollbacks) channels.add(rb.channel);
	for (const reply of replies) channels.add(reply.channel);
	for (const ch of persisted) channels.add(ch);
	return channels;
}

/** Prune settled retry entries once a channel no longer fails, holds/drains, or retains recovery work. */
export function pruneSettledUnheldRetries(
	channelRetries: Map<string, ChannelRetryBackoff>,
	runtimes: ReadonlyMap<string, { readonly holding: boolean; readonly draining?: boolean }>,
	failedChannels: ReadonlySet<string>,
	retained: ReadonlySet<string>,
): void {
	for (const ch of [...channelRetries.keys()]) {
		const runtime = runtimes.get(ch);
		if (!failedChannels.has(ch) && !retained.has(ch) && !(runtime?.holding || runtime?.draining))
			channelRetries.delete(ch);
	}
}

/** Whether `channel` currently has an unexpired fault backoff deadline. */
export function isChannelBackedOff(
	map: ReadonlyMap<string, ChannelRetryBackoff>,
	channel: string,
	now: number,
): boolean {
	const entry = map.get(channel);
	return entry !== undefined && entry.at > now;
}

/** Compute earliest future wake timestamp across held channels and log read faults cleanly. */
export function computeNextChannelWakeAt<
	Runtime extends { readonly holding: boolean; readonly draining?: boolean },
>(options: {
	readonly runtimes: Iterable<readonly [string, Runtime]>;
	readonly now: number;
	readonly channelRetries?: ReadonlyMap<string, ChannelRetryBackoff>;
	readonly retainedRecoveryChannels?: ReadonlySet<string>;
	readonly readWakeAt: (name: string, runtime: Runtime) => number | undefined;
	readonly readFencedWakeAt: (name: string) => number | undefined;
	readonly onFault: (channel: string, error: unknown) => void;
}): { readonly at: number | undefined; readonly failed: boolean } {
	let earliest: number | undefined;
	let failed = false;
	const consider = (at: number | undefined) => {
		if (at !== undefined && at > options.now && (earliest === undefined || at < earliest)) earliest = at;
	};
	const visited = new Set<string>();
	for (const [name, runtime] of options.runtimes) {
		visited.add(name);
		const retry = options.channelRetries?.get(name);
		const hasRetained = options.retainedRecoveryChannels?.has(name) === true;
		if (retry) {
			if (runtime.holding || runtime.draining || hasRetained)
				consider(retry.at > options.now ? retry.at : options.now + 1);
			if (retry.at > options.now) continue;
		}
		if (!runtime.holding) continue;
		try {
			consider(options.readWakeAt(name, runtime));
			consider(options.readFencedWakeAt(name));
		} catch (error) {
			failed = true;
			options.onFault(name, error);
		}
	}
	for (const name of options.retainedRecoveryChannels ?? []) {
		if (visited.has(name)) continue;
		const retry = options.channelRetries?.get(name);
		if (retry) consider(retry.at > options.now ? retry.at : options.now + 1);
	}
	return { at: earliest, failed };
}

/** Record a durable reply on a held pending owner control so replays deliver it without repeating the decision. */
export function recordControlDecisionReply(
	journal: ChannelJournal,
	holder: string | ExpectedChannelHolder,
	eventDigest: string,
	replyText: string,
	now: number,
): "recorded" | "not_holder" | "settled" {
	const result = journal.update(now, (state, lockedNow) => {
		const entry = state.pendingControls?.find(
			(item) => item.eventDigest === eventDigest && lockedNow - item.admittedAt < DAY_MS,
		);
		if (
			!entry ||
			entry.decisionReply !== undefined ||
			entry.replyState === "sending" ||
			entry.replyState === "failed"
		)
			return "settled" as const;
		if (!matchesHolder(state.holder, holder)) return "not_holder" as const;
		entry.decisionReply = replyText;
		entry.replyState = "pending";
		delete entry.replyPendingBy;
		return "recorded" as const;
	}).result;
	if (result !== "not_holder") cancelControlFenceRetries(journal.path, eventDigest);
	return result;
}

/** Remove a completed (and any expired) deferred owner control once its durable outcome is committed. */
export function completeDeferredOwnerControl(journal: ChannelJournal, eventDigest: string, now: number): void {
	cancelControlFenceRetries(journal.path, eventDigest);
	journal.update(now, (state, lockedNow) => {
		if (!state.pendingControls?.length) return false;
		const remaining = state.pendingControls.filter(
			(entry) => entry.eventDigest !== eventDigest && lockedNow - entry.admittedAt < DAY_MS,
		);
		if (remaining.length === state.pendingControls.length) return false;
		state.pendingControls = remaining.length > 0 ? remaining : undefined;
		return true;
	});
}

/** Drain due deferred owner controls for one channel, tracking attempted digests and recording failed runs. */
export async function drainChannelPendingControls<TControl>(options: {
	readonly isStopping: () => boolean;
	readonly isHolding: () => boolean;
	readonly peekNext: () => TControl | undefined;
	readonly eventDigest: (control: TControl) => string;
	readonly attempted: Set<string>;
	readonly runControl: (control: TControl) => Promise<boolean>;
	readonly onFailed: () => void;
}): Promise<void> {
	for (;;) {
		if (options.isStopping() || !options.isHolding()) break;
		const next = options.peekNext();
		if (!next) break;
		options.attempted.add(options.eventDigest(next));
		if (!(await options.runControl(next))) options.onFailed();
	}
}

/** Deliver one owner turn (message or approval) with `live`, captured custody `holdsJournal`, and spend observation. */
export function deliverChannelOwnerTurn<
	TRun extends {
		readonly name: string;
		readonly ownerSessionId?: string;
		readonly live: () => boolean;
		accepted: boolean;
		stopped: false | OwnerChannelStop;
		unobserve?: () => void;
	},
>(options: {
	readonly name: string;
	readonly origin: OwnerChannelOrigin;
	readonly text: string;
	readonly live: () => boolean;
	readonly approval: false | Pick<OwnerDraftView, "requestEntryId">;
	readonly delivery: OwnerChannelDelivery | undefined;
	readonly ownerSessionId: string | undefined;
	readonly ownerRuns: Map<string, TRun>;
	readonly createRun: (ownerSessionId: string | undefined) => TRun;
	readonly now: () => number;
	readonly started: () => boolean;
	readonly holdsJournal: () => boolean;
	readonly onAccepted: (accepted: boolean, run: TRun) => number | false;
	readonly onCommitted?: (committed: boolean) => void;
	readonly onUsage: (ref: string, usd: number) => void;
	readonly onStarted: () => void;
	readonly abortRun: (ref: string, stop: OwnerChannelStop) => void;
	readonly stopRun: (ref: string, run: TRun, why: "authority" | undefined) => void;
	readonly scheduleWork: () => void;
	readonly warn: (message: string) => void;
}): void {
	const { name, origin, delivery, ownerRuns, now } = options;
	const run = options.createRun(options.ownerSessionId);
	if (!delivery) {
		options.onAccepted(false, run);
		options.onCommitted?.(false);
		return;
	}
	ownerRuns.set(origin.ref, run);
	let expiresAt: number | undefined;
	const guarded = () =>
		ownerRuns.get(origin.ref) === run &&
		!run.stopped &&
		(expiresAt === undefined || now() < expiresAt) &&
		(run.accepted || options.holdsJournal()) &&
		options.live();
	let answered = false;
	const accept = (accepted: boolean) => {
		if (answered) return;
		answered = true;
		const fields = { channel: name, ref: origin.ref, approval: options.approval !== false };
		if (accepted) harnessLog.info("channels", "an owner turn started", fields);
		else harnessLog.warn("channels", "an owner turn was not accepted", fields);
		const acceptedAt = options.onAccepted(accepted, run);
		if (acceptedAt === false) {
			ownerRuns.delete(origin.ref);
			if (accepted)
				options.abortRun(origin.ref, { reason: "owner channel acceptance failed", ordinaryWork: "preserve" });
			return;
		}
		expiresAt = acceptedAt + DAY_MS;
		run.accepted = true;
		try {
			run.unobserve = delivery.observeRunUsage(
				origin.ref,
				(usd) => options.onUsage(origin.ref, usd),
				options.onStarted,
			);
		} catch (error) {
			options.warn(
				`Channel ${name}: an owner turn's spend cannot be observed (${error instanceof Error ? error.message : String(error)}); it is stopped.`,
			);
			options.stopRun(origin.ref, run, undefined);
			return;
		}
		if (run.stopped) {
			options.abortRun(origin.ref, run.stopped);
			if (!options.started()) run.unobserve?.();
		} else if (!run.live()) options.stopRun(origin.ref, run, "authority");
		options.scheduleWork();
	};
	try {
		if (options.approval)
			delivery.deliverApproval(
				options.text,
				origin,
				guarded,
				accept,
				options.approval.requestEntryId,
				options.onCommitted,
			);
		else delivery.deliver(options.text, origin, guarded, accept);
	} catch (error) {
		options.warn(
			`Channel ${name}: an owner turn was not delivered (${error instanceof Error ? error.message : String(error)}).`,
		);
		accept(false);
		options.onCommitted?.(false);
	}
}

/** Collect held non-failed channels and probe whether any unattempted deferred owner control is due. */
export function scanUnattemptedActiveControls<Runtime extends { readonly holding: boolean }>(options: {
	readonly runtimes: Iterable<readonly [string, Runtime]>;
	readonly failedChannels: ReadonlySet<string>;
	readonly isEligible: (channel: string) => boolean;
	readonly journal: (channel: string) => ChannelJournal;
	readonly attemptedControls: ReadonlyMap<string, Set<string>>;
	readonly expectedHolder: (channel: string) => ExpectedChannelHolder;
	readonly checkDue: (
		channels: ReadonlyArray<{
			readonly name: string;
			readonly journal: () => ChannelJournal;
			readonly attempted: ReadonlySet<string> | undefined;
			readonly expectedHolder: ExpectedChannelHolder;
		}>,
		onError: (channel: string, error: unknown) => void,
	) => boolean;
}): { readonly rerun: boolean; readonly scanFailed: boolean } {
	let scanFailed = false;
	const active: Array<{
		readonly name: string;
		readonly journal: () => ChannelJournal;
		readonly attempted: ReadonlySet<string> | undefined;
		readonly expectedHolder: ExpectedChannelHolder;
	}> = [];
	for (const [name, rt] of options.runtimes) {
		if (!options.failedChannels.has(name) && rt.holding && options.isEligible(name))
			active.push({
				name,
				journal: () => options.journal(name),
				attempted: options.attemptedControls.get(name),
				expectedHolder: options.expectedHolder(name),
			});
	}
	const rerun = options.checkDue(active, (channel, error) => {
		scanFailed = true;
		harnessLog.warn("channels", "a channel journal could not be read for pending controls", {
			channel,
			reason: error instanceof Error ? error.message : String(error),
		});
	});
	return { rerun, scanFailed };
}

export interface SidecarRetirementBucket {
	readonly rollbacks: Map<string, PendingControlRollback>;
	readonly replies: Map<string, PendingDecisionReply>;
	readonly agentDir?: string;
}

export interface SessionRecoveryMaps {
	readonly rollbacks: Map<string, PendingControlRollback>;
	readonly replies: Map<string, PendingDecisionReply>;
}

const sessionSidecarRetirements = new WeakMap<Set<string>, Map<string, SidecarRetirementBucket>>();
const sessionRecoveryMaps = new WeakMap<Set<string>, SessionRecoveryMaps>();
const orphanedSidecarRetirements = new Map<string, SidecarRetirementBucket>();
const agentDirRetirementSessions = new Map<string, Set<Set<string>>>();

/** Generation-safe key for a deferred control rollback, isolating concurrent/superseded `claimSendingAt` claims. */
export function controlRollbackKey(
	rb: Pick<PendingControlRollback, "channel" | "eventDigest" | "claimSendingAt">,
): string {
	return `${rb.channel}:${rb.eventDigest}:${rb.claimSendingAt}`;
}

/** Per-session/process key for a deferred control decision reply. */
export function controlReplyKey(reply: Pick<PendingDecisionReply, "channel" | "eventDigest" | "sessionId">): string {
	return `${reply.channel}:${reply.eventDigest}:${reply.sessionId}`;
}

/** Merge consumed rollback and reply identities from `source` into `target`. */
export function mergeRetirementBucket(target: SidecarRetirementBucket, source: SidecarRetirementBucket): void {
	for (const rb of source.rollbacks.values()) target.rollbacks.set(controlRollbackKey(rb), rb);
	for (const reply of source.replies.values()) target.replies.set(controlReplyKey(reply), reply);
}

function hasTrackedSessionState(persistedChannels: Set<string>): boolean {
	const map = sessionSidecarRetirements.get(persistedChannels);
	if (map && map.size > 0) return true;
	const maps = sessionRecoveryMaps.get(persistedChannels);
	return maps !== undefined && (maps.rollbacks.size > 0 || maps.replies.size > 0);
}

function pruneEmptyRetirementSession(persistedChannels: Set<string>): void {
	if (hasTrackedSessionState(persistedChannels)) return;
	for (const [dir, sessions] of [...agentDirRetirementSessions]) {
		sessions.delete(persistedChannels);
		if (sessions.size === 0) agentDirRetirementSessions.delete(dir);
	}
}

function ensureAgentDirSession(agentDir: string | undefined, persistedChannels: Set<string>): void {
	if (!agentDir) return;
	let sessions = agentDirRetirementSessions.get(agentDir);
	if (!sessions) {
		sessions = new Set();
		agentDirRetirementSessions.set(agentDir, sessions);
	}
	sessions.add(persistedChannels);
}

/** Register a session's mutable recovery maps so a verified takeover holder can drain live pending entries. */
export function registerSessionRecoveryMaps(
	agentDir: string,
	persistedChannels: Set<string>,
	rollbacks: Map<string, PendingControlRollback>,
	replies: Map<string, PendingDecisionReply>,
): void {
	sessionRecoveryMaps.set(persistedChannels, { rollbacks, replies });
	if (hasTrackedSessionState(persistedChannels)) ensureAgentDirSession(agentDir, persistedChannels);
	else pruneEmptyRetirementSession(persistedChannels);
}

/** Record an unretired consumed rollback or reply under a session's `persistedChannels` ownership token. */
export function recordSessionRetirement(
	persistedChannels: Set<string>,
	channel: string,
	rb?: PendingControlRollback,
	reply?: PendingDecisionReply,
	agentDir?: string,
): void {
	let sessionMap = sessionSidecarRetirements.get(persistedChannels);
	if (!sessionMap) {
		sessionMap = new Map();
		sessionSidecarRetirements.set(persistedChannels, sessionMap);
	}
	let bucket = sessionMap.get(channel);
	if (!bucket) {
		bucket = { rollbacks: new Map(), replies: new Map(), ...(agentDir ? { agentDir } : {}) };
		sessionMap.set(channel, bucket);
	}
	if (rb) bucket.rollbacks.set(controlRollbackKey(rb), rb);
	if (reply) bucket.replies.set(controlReplyKey(reply), reply);
	persistedChannels.add(channel);
	ensureAgentDirSession(agentDir, persistedChannels);
}

/** Return the unretired bucket for `channel` owned by `persistedChannels`, if non-empty. */
export function getSessionRetirement(
	persistedChannels: Set<string>,
	channel: string,
): SidecarRetirementBucket | undefined {
	const bucket = sessionSidecarRetirements.get(persistedChannels)?.get(channel);
	return bucket && (bucket.rollbacks.size > 0 || bucket.replies.size > 0) ? bucket : undefined;
}

/** List channels currently holding unretired sidecar buckets under `persistedChannels`. */
export function listSessionRetirementChannels(persistedChannels: Set<string>): readonly string[] {
	const map = sessionSidecarRetirements.get(persistedChannels);
	return map ? [...map.keys()] : [];
}

/** List channels that other live sessions under `agentDir` currently hold pending recovery or retirements for. */
export function listOtherSessionRecoveryChannels(agentDir: string, excludePersisted: Set<string>): Set<string> {
	const out = new Set<string>();
	const sessions = agentDirRetirementSessions.get(agentDir);
	if (!sessions) return out;
	for (const other of sessions) {
		if (other === excludePersisted) continue;
		const retMap = sessionSidecarRetirements.get(other);
		if (retMap) for (const ch of retMap.keys()) out.add(ch);
		const maps = sessionRecoveryMaps.get(other);
		if (maps) {
			for (const rb of maps.rollbacks.values()) out.add(rb.channel);
			for (const reply of maps.replies.values()) out.add(reply.channel);
		}
	}
	return out;
}

/** Remove and return all non-empty unretired buckets for `persistedChannels` matching optional `targetChannel`. */
export function takeSessionRetirements(
	persistedChannels: Set<string>,
	targetChannel?: string,
): Map<string, SidecarRetirementBucket> {
	const map = sessionSidecarRetirements.get(persistedChannels);
	const taken = new Map<string, SidecarRetirementBucket>();
	if (!map) {
		pruneEmptyRetirementSession(persistedChannels);
		return taken;
	}
	for (const [ch, ret] of [...map]) {
		if (targetChannel !== undefined && ch !== targetChannel) continue;
		map.delete(ch);
		persistedChannels.delete(ch);
		if (ret.rollbacks.size > 0 || ret.replies.size > 0) taken.set(ch, ret);
	}
	pruneEmptyRetirementSession(persistedChannels);
	return taken;
}

/** Remove a stopped session's recovery maps and retirement tracking across all agent directories. */
export function unregisterSessionRecovery(persistedChannels: Set<string>): void {
	sessionSidecarRetirements.delete(persistedChannels);
	sessionRecoveryMaps.delete(persistedChannels);
	for (const [dir, sessions] of [...agentDirRetirementSessions]) {
		sessions.delete(persistedChannels);
		if (sessions.size === 0) agentDirRetirementSessions.delete(dir);
	}
}

/** Count live recovery-tracked sessions currently indexed under `agentDir`. */
export function trackedRecoverySessionCount(agentDir: string): number {
	return agentDirRetirementSessions.get(agentDir)?.size ?? 0;
}

/** Delete `channel`'s unretired bucket under `persistedChannels` once sidecar retirement commits. */
export function deleteSessionRetirement(persistedChannels: Set<string>, channel: string): void {
	sessionSidecarRetirements.get(persistedChannels)?.delete(channel);
	pruneEmptyRetirementSession(persistedChannels);
}

/** Store an unretired bucket in the orphaned fallback pool for `(agentDir, channel)`. */
export function storeOrphanedRetirement(agentDir: string, channel: string, source: SidecarRetirementBucket): void {
	const orphanKey = `${agentDir}\0${channel}`;
	let orphan = orphanedSidecarRetirements.get(orphanKey);
	if (!orphan) {
		orphan = { rollbacks: new Map(), replies: new Map(), agentDir };
		orphanedSidecarRetirements.set(orphanKey, orphan);
	}
	mergeRetirementBucket(orphan, source);
}

/** Take and delete any orphaned unretired bucket for `(agentDir, channel)`. */
export function takeOrphanedRetirement(agentDir: string, channel: string): SidecarRetirementBucket | undefined {
	const orphanKey = `${agentDir}\0${channel}`;
	const bucket = orphanedSidecarRetirements.get(orphanKey);
	if (bucket) orphanedSidecarRetirements.delete(orphanKey);
	return bucket;
}

/** Clear all orphaned unretired buckets belonging to `agentDir`. */
export function clearOrphanedRetirements(agentDir: string): void {
	const prefix = `${agentDir}\0`;
	for (const key of [...orphanedSidecarRetirements.keys()])
		if (key.startsWith(prefix)) orphanedSidecarRetirements.delete(key);
}

/** Claim live pending recovery + unretired sidecar buckets for `(agentDir, channel)` from other sessions once held. */
export function claimOtherSessionRecovery(
	agentDir: string,
	channel: string,
	excludePersisted: Set<string>,
	includeOrphan = false,
):
	| {
			readonly rollbacks: ReadonlyMap<string, PendingControlRollback>;
			readonly replies: ReadonlyMap<string, PendingDecisionReply>;
			readonly retirements?: ReadonlyMap<string, SidecarRetirementBucket>;
	  }
	| undefined {
	const rollbacks = new Map<string, PendingControlRollback>();
	const replies = new Map<string, PendingDecisionReply>();
	let retirement: SidecarRetirementBucket | undefined;
	const sessions = agentDirRetirementSessions.get(agentDir);
	if (sessions) {
		for (const other of [...sessions]) {
			if (other === excludePersisted) continue;
			const otherMap = sessionSidecarRetirements.get(other);
			const bucket = otherMap?.get(channel);
			if (otherMap && bucket) {
				otherMap.delete(channel);
				other.delete(channel);
				if (bucket.rollbacks.size > 0 || bucket.replies.size > 0) {
					retirement ??= { rollbacks: new Map(), replies: new Map(), agentDir };
					mergeRetirementBucket(retirement, bucket);
				}
			}
			const otherMaps = sessionRecoveryMaps.get(other);
			if (otherMaps) {
				for (const [key, rb] of [...otherMaps.rollbacks]) {
					if (rb.channel !== channel) continue;
					rollbacks.set(key, rb);
					otherMaps.rollbacks.delete(key);
				}
				for (const [key, reply] of [...otherMaps.replies]) {
					if (reply.channel !== channel) continue;
					replies.set(key, reply);
					otherMaps.replies.delete(key);
				}
			}
			if (!hasTrackedSessionState(other)) sessions.delete(other);
		}
		if (sessions.size === 0) agentDirRetirementSessions.delete(agentDir);
	}
	if (includeOrphan) {
		const orphan = takeOrphanedRetirement(agentDir, channel);
		if (orphan && (orphan.rollbacks.size > 0 || orphan.replies.size > 0)) {
			retirement ??= { rollbacks: new Map(), replies: new Map(), agentDir };
			mergeRetirementBucket(retirement, orphan);
		}
	}
	if (rollbacks.size === 0 && replies.size === 0 && !retirement) return undefined;
	return { rollbacks, replies, ...(retirement ? { retirements: new Map([[channel, retirement]]) } : {}) };
}
