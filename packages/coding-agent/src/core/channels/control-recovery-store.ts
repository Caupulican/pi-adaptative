/**
 * Durable control-reply recovery store: sidecar persistence under `channels/recovery/<channel>.json`,
 * CAS consumption, per-channel sibling handoff, and orphaned in-memory fallback.
 */

import { mkdirSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { harnessLog } from "../../kernel/harness-log.ts";
import { channelsDir } from "../agent-paths.ts";
import { isMissingFileError, withFileLockSync, writeFileAtomicSync } from "../util/atomic-file.ts";
import { readOptionalBoundedTextFileSync } from "../util/bounded-file.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import { ChannelJournal, type ChannelJournalState, DAY_MS } from "./channel-journal.ts";
import { isValidChannelName } from "./channel-policy.ts";
import {
	claimOtherSessionRecovery,
	clearOrphanedRetirements,
	controlReplyKey,
	controlRollbackKey,
	deleteSessionRetirement,
	type ExpectedChannelHolder,
	getSessionRetirement,
	listOtherSessionRecoveryChannels,
	listSessionRetirementChannels,
	matchesHolder,
	recordSessionRetirement,
	registerSessionRecoveryMaps,
	type SidecarRetirementBucket,
	stampReplyPendingFence,
	storeOrphanedRetirement,
	takeOrphanedRetirement,
	takeSessionRetirements,
} from "./control-fence-store.ts";

export { controlRollbackKey, type ExpectedChannelHolder, matchesHolder, type SidecarRetirementBucket };

/** Injectable filesystem seam for control recovery sidecar persistence and tests. */
export const controlRecoveryFs = {
	mkdirSync,
	readText: readOptionalBoundedTextFileSync,
	statSync,
	writeFileAtomicSync,
	unlinkSync,
};

const MAX_CONTROL_REPLY_ATTEMPTS = 5;
const MAX_RECOVERY_SIDECAR_BYTES = 1024 * 1024;

export interface PendingControlRollback {
	readonly channel: string;
	readonly eventDigest: string;
	readonly claimSendingAt: number;
	readonly mode: "unauthorized" | "unsent" | "permanent_unsent";
	readonly settledNow: number;
}

export interface PendingDecisionReply {
	readonly channel: string;
	readonly eventDigest: string;
	readonly sessionId: string;
	readonly replyText: string;
	readonly gen?: string;
	readonly acceptanceId?: string;
}

export interface PendingControlRecovery {
	readonly rollbacks: ReadonlyMap<string, PendingControlRollback>;
	readonly replies: ReadonlyMap<string, PendingDecisionReply>;
	readonly retirements?: ReadonlyMap<string, SidecarRetirementBucket>;
}

const orphanedControlRecovery = new Map<
	string,
	{ readonly rollbacks: Map<string, PendingControlRollback>; readonly replies: Map<string, PendingDecisionReply> }
>();

/** Whether `channel` + `eventDigest` has any queued rollback or deferred reply awaiting recovery. */
export function hasControlRecoveryFor(
	rollbacks: ReadonlyMap<string, PendingControlRollback>,
	replies: ReadonlyMap<string, PendingDecisionReply>,
	channel: string,
	eventDigest: string,
): boolean {
	if (replies.has(`${channel}:${eventDigest}`)) return true;
	for (const rb of rollbacks.values()) if (rb.channel === channel && rb.eventDigest === eventDigest) return true;
	return false;
}

/** Directory storing per-channel durable control recovery sidecars (`channels/recovery/`). */
export function controlRecoveryDir(agentDir: string): string {
	return join(channelsDir(agentDir), "recovery");
}

/** Apply a pending control rollback mutation to an in-memory journal state. */
export function applyPendingControlRollbackInState(
	state: ChannelJournalState,
	rollback: PendingControlRollback,
	currentHolder?: ExpectedChannelHolder | string,
): "applied" | "stale" | "retry_scheduled" | "wait" {
	if (
		currentHolder &&
		!matchesHolder(
			state.holder,
			typeof currentHolder === "string" ? { sessionId: currentHolder, pid: process.pid } : currentHolder,
		)
	)
		return "wait";
	const entry = state.pendingControls?.find(
		(item) =>
			item.eventDigest === rollback.eventDigest &&
			item.replyState === "sending" &&
			item.replySendingAt === rollback.claimSendingAt,
	);
	if (!entry) return "stale";
	if (rollback.mode === "unauthorized") {
		entry.replyState = "pending";
		delete entry.replySendingAt;
		delete entry.replyRetryAt;
		return "applied";
	}
	const nextAttempts = (entry.replyAttempts ?? 0) + 1;
	entry.replyAttempts = nextAttempts;
	if (rollback.mode === "permanent_unsent" || nextAttempts >= MAX_CONTROL_REPLY_ATTEMPTS) {
		entry.replyState = "failed";
		delete entry.replySendingAt;
		delete entry.replyRetryAt;
		return "applied";
	}
	entry.replyState = "pending";
	delete entry.replySendingAt;
	entry.replyRetryAt = rollback.settledNow + Math.min(300_000, 15_000 * 2 ** (nextAttempts - 1));
	return "retry_scheduled";
}

/** Roll back or permanently fail a claimed deferred control reply matching `claimSendingAt`. */
export function applyPendingControlRollback(
	journal: ChannelJournal,
	now: number | (() => number),
	rollback: PendingControlRollback,
	currentHolder?: ExpectedChannelHolder | string,
): "applied" | "stale" | "retry_scheduled" | "wait" {
	return journal.update(now, (state) => applyPendingControlRollbackInState(state, rollback, currentHolder)).result;
}

function applyPendingDecisionReplyInState(
	state: ChannelJournalState,
	lockedNow: number,
	pending: PendingDecisionReply,
	currentHolder?: string | ExpectedChannelHolder,
): "done" | "wait" | "recorded" {
	const entry = state.pendingControls?.find(
		(item) => item.eventDigest === pending.eventDigest && lockedNow - item.admittedAt < DAY_MS,
	);
	if (!entry || entry.decisionReply !== undefined || entry.replyState === "sending" || entry.replyState === "failed")
		return "done";
	const holderId = state.holder?.sessionId;
	const heldHere =
		typeof currentHolder === "object"
			? matchesHolder(state.holder, currentHolder)
			: holderId === pending.sessionId || (currentHolder !== undefined && holderId === currentHolder);
	if (!heldHere && holderId !== undefined) return "wait";
	entry.decisionReply = pending.replyText;
	entry.replyState = "pending";
	delete entry.replyPendingBy;
	return "recorded";
}

/** Return true if any buffered rollback or reply belongs to `channel`. */
export function hasChannelControlRecovery(
	rollbacks: ReadonlyMap<string, PendingControlRollback>,
	replies: ReadonlyMap<string, PendingDecisionReply>,
	channel: string,
): boolean {
	for (const rb of rollbacks.values()) if (rb.channel === channel) return true;
	for (const reply of replies.values()) if (reply.channel === channel) return true;
	return false;
}

/** Quietly write-through one newly parked rollback/reply to `channels/recovery/<channel>.json`. */
export function persistSingleControlRecovery(
	agentDir: string,
	persistedChannels: Set<string>,
	rollback?: PendingControlRollback,
	reply?: PendingDecisionReply,
): boolean {
	const ch = rollback?.channel ?? reply?.channel;
	if (!ch) return true;
	const failed = persistControlRecovery(
		agentDir,
		rollback ? new Map([[controlRollbackKey(rollback), rollback]]) : new Map(),
		reply ? new Map([[`${reply.channel}:${reply.eventDigest}`, reply]]) : new Map(),
		() => {},
	);
	if (!failed.has(ch)) {
		persistedChannels.add(ch);
		return true;
	}
	return false;
}

/** Recovery keys staged for post-commit removal from in-memory maps. */
export interface AppliedChannelRecovery {
	readonly appliedRollbackKeys: readonly string[];
	readonly appliedReplyKeys: readonly string[];
	readonly allApplied: boolean;
}

/** Mutate held journal state with buffered recovery for `channel` without mutating caller maps before commit. */
export function applyChannelRecoveryInJournal(options: {
	readonly state: ChannelJournalState;
	readonly lockedNow: number;
	readonly channel: string;
	readonly expectedHolder: ExpectedChannelHolder;
	readonly rollbacks: ReadonlyMap<string, PendingControlRollback>;
	readonly replies: ReadonlyMap<string, PendingDecisionReply>;
}): AppliedChannelRecovery {
	if (!matchesHolder(options.state.holder, options.expectedHolder))
		return { appliedRollbackKeys: [], appliedReplyKeys: [], allApplied: false };
	const appliedReplyKeys: string[] = [];
	const appliedRollbackKeys: string[] = [];
	for (const [key, reply] of options.replies) {
		if (reply.channel !== options.channel) continue;
		applyPendingDecisionReplyInState(options.state, options.lockedNow, reply, options.expectedHolder);
		appliedReplyKeys.push(key);
	}
	for (const [key, rb] of options.rollbacks) {
		if (rb.channel !== options.channel) continue;
		applyPendingControlRollbackInState(options.state, rb);
		appliedRollbackKeys.push(key);
	}
	const appliedReplySet = new Set(appliedReplyKeys);
	const appliedRollbackSet = new Set(appliedRollbackKeys);
	const allApplied =
		![...options.rollbacks].some(([k, rb]) => rb.channel === options.channel && !appliedRollbackSet.has(k)) &&
		![...options.replies].some(([k, r]) => r.channel === options.channel && !appliedReplySet.has(k));
	return { appliedRollbackKeys, appliedReplyKeys, allApplied };
}

/** Channel custody state probed for recovery ownership decisions. */
export type ChannelCustodyState = "held" | "unheld" | "fault";

/** Drain deferred control reply rollbacks parked after journal write failures, keeping still-failing entries queued. */
export function flushPendingControlRollbacks(options: {
	readonly rollbacks: Map<string, PendingControlRollback>;
	readonly journal: (channel: string) => ChannelJournal;
	readonly now: () => number;
	readonly warn: (message: string) => void;
	readonly onFailedChannel: (channel: string) => void;
	readonly onRetryScheduled: () => void;
	readonly onUnauthorizedApplied: () => void;
	readonly onConsumed?: (rollback: PendingControlRollback) => void;
	readonly shouldSkip?: (channel: string) => boolean;
	readonly currentHolder?: (channel: string) => ExpectedChannelHolder;
}): void {
	for (const [key, rb] of [...options.rollbacks]) {
		if (options.shouldSkip?.(rb.channel)) continue;
		try {
			const outcome = applyPendingControlRollback(
				options.journal(rb.channel),
				options.now,
				rb,
				options.currentHolder?.(rb.channel),
			);
			if (outcome === "wait") continue;
			options.rollbacks.delete(key);
			options.onConsumed?.(rb);
			if (outcome === "retry_scheduled") options.onRetryScheduled();
			else if (outcome === "applied" && rb.mode === "unauthorized") options.onUnauthorizedApplied();
		} catch (error) {
			options.onFailedChannel(rb.channel);
			options.warn(
				`Channel ${rb.channel}: deferred control rollback could not be saved (${error instanceof Error ? error.message : String(error)}).`,
			);
		}
	}
}

/** Flush deferred `decisionReply` writes that previously failed asynchronously after an approval turn settled. */
export function flushPendingDecisionReplies(options: {
	readonly replies: Map<string, PendingDecisionReply>;
	readonly journal: (channel: string) => ChannelJournal;
	readonly now: () => number;
	readonly warn: (message: string) => void;
	readonly currentSessionId?: string;
	readonly currentHolder?: (channel: string) => ExpectedChannelHolder;
	readonly canHold?: (channel: string) => boolean;
	readonly onFailedChannel: (channel: string) => void;
	readonly onRecorded?: () => void;
	readonly onConsumed?: (reply: PendingDecisionReply) => void;
	readonly shouldSkip?: (channel: string) => boolean;
}): void {
	for (const [key, pending] of [...options.replies]) {
		if (options.shouldSkip?.(pending.channel)) continue;
		try {
			const holder = options.currentHolder?.(pending.channel) ?? options.currentSessionId;
			const outcome = options
				.journal(pending.channel)
				.update(options.now, (state, lockedNow) =>
					applyPendingDecisionReplyInState(state, lockedNow, pending, holder),
				).result;
			if (outcome !== "wait") {
				options.replies.delete(key);
				options.onConsumed?.(pending);
			}
			if (outcome === "recorded") options.onRecorded?.();
		} catch (error) {
			options.onFailedChannel(pending.channel);
			options.warn(
				`Channel ${pending.channel}: deferred control reply could not be saved (${error instanceof Error ? error.message : String(error)}).`,
			);
		}
	}
}

/** Merge `source` rollbacks and deferred replies into `target`, returning whether anything was added. */
export function mergeControlRecovery(
	targetRollbacks: Map<string, PendingControlRollback>,
	targetReplies: Map<string, PendingDecisionReply>,
	source: PendingControlRecovery,
	persistedChannels?: Set<string>,
	agentDir?: string,
): boolean {
	let adopted = false;
	if (persistedChannels && source.retirements) {
		for (const [channel, bucket] of source.retirements) {
			if (bucket.rollbacks.size === 0 && bucket.replies.size === 0) continue;
			for (const rb of bucket.rollbacks.values()) {
				recordSessionRetirement(persistedChannels, channel, rb, undefined, bucket.agentDir);
				targetRollbacks.delete(controlRollbackKey(rb));
			}
			for (const reply of bucket.replies.values())
				recordSessionRetirement(persistedChannels, channel, undefined, reply, bucket.agentDir);
			for (const [replyKey, existing] of targetReplies)
				if (existing.channel === channel && bucket.replies.has(controlReplyKey(existing)))
					targetReplies.delete(replyKey);
			adopted = true;
		}
	}
	const retired = (ch: string) => (persistedChannels ? getSessionRetirement(persistedChannels, ch) : undefined);
	for (const rb of source.rollbacks.values()) {
		const rbKey = controlRollbackKey(rb);
		if (retired(rb.channel)?.rollbacks.has(rbKey)) continue;
		targetRollbacks.set(rbKey, rb);
		adopted = true;
	}
	for (const [key, reply] of source.replies) {
		if (retired(reply.channel)?.replies.has(controlReplyKey(reply))) continue;
		targetReplies.set(key, reply);
		adopted = true;
	}
	if (persistedChannels && agentDir)
		registerSessionRecoveryMaps(agentDir, persistedChannels, targetRollbacks, targetReplies);
	return adopted;
}

interface RecoveryMaps {
	readonly rollbacks: Map<string, PendingControlRollback>;
	readonly replies: Map<string, PendingDecisionReply>;
}

const INITIAL_ORPHAN_RETRY_MS = 1_000;
const MAX_ORPHAN_RETRY_MS = 30_000;
const orphanedRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingHolderReleases = new Map<
	string,
	{
		readonly timer: ReturnType<typeof setTimeout>;
		readonly agentDir: string;
		readonly channel: string;
		readonly expectedHolder: ExpectedChannelHolder;
		readonly now: () => number;
		readonly recoverySource?: RecoveryMaps;
		readonly delayMs: number;
	}
>();

function holderReleaseKey(agentDir: string, channel: string, expected: ExpectedChannelHolder): string {
	return `${agentDir}\0${channel}\0${expected.sessionId}\0${expected.pid}\0${expected.gen ?? ""}`;
}

function clearOrphanedRetry(agentDir: string): void {
	const timer = orphanedRetryTimers.get(agentDir);
	if (!timer) return;
	clearTimeout(timer);
	orphanedRetryTimers.delete(agentDir);
}

function runPendingHolderRelease(
	agentDir: string,
	channel: string,
	expectedHolder: ExpectedChannelHolder,
	now: () => number,
	recoverySource?: RecoveryMaps,
	delayMs = INITIAL_ORPHAN_RETRY_MS,
): void {
	const orphan = orphanedControlRecovery.get(agentDir);
	const chRollbacks = new Map<string, PendingControlRollback>();
	const chReplies = new Map<string, PendingDecisionReply>();
	const gather = (src?: RecoveryMaps) => {
		if (!src) return;
		for (const [k, rb] of src.rollbacks) if (rb.channel === channel) chRollbacks.set(k, rb);
		for (const [k, r] of src.replies) if (r.channel === channel) chReplies.set(k, r);
	};
	gather(orphan);
	gather(recoverySource);
	const deleteCommitted = (rbKeys: Iterable<string>, replyKeys: Iterable<string>) => {
		for (const src of [orphan, recoverySource]) {
			if (!src) continue;
			for (const k of rbKeys) src.rollbacks.delete(k);
			for (const k of replyKeys) src.replies.delete(k);
		}
		if (orphan && orphan.rollbacks.size === 0 && orphan.replies.size === 0) {
			orphanedControlRecovery.delete(agentDir);
			clearOrphanedRetry(agentDir);
		}
	};
	if (chRollbacks.size > 0 || chReplies.size > 0) {
		const failed = persistControlRecovery(agentDir, chRollbacks, chReplies, () => {});
		if (!failed.has(channel)) {
			deleteCommitted([...chRollbacks.keys()], [...chReplies.keys()]);
			chRollbacks.clear();
			chReplies.clear();
		}
	}
	let done = false;
	try {
		const outcome = new ChannelJournal(agentDir, channel).update(now(), (state, lockedNow) => {
			if (!matchesHolder(state.holder, expectedHolder))
				return {
					done: true,
					appliedRollbackKeys: [] as readonly string[],
					appliedReplyKeys: [] as readonly string[],
				};
			const applied = applyChannelRecoveryInJournal({
				state,
				lockedNow,
				channel,
				expectedHolder,
				rollbacks: chRollbacks,
				replies: chReplies,
			});
			if (applied.allApplied) state.holder = undefined;
			return {
				done: applied.allApplied,
				appliedRollbackKeys: applied.appliedRollbackKeys,
				appliedReplyKeys: applied.appliedReplyKeys,
			};
		}).result;
		deleteCommitted(outcome.appliedRollbackKeys, outcome.appliedReplyKeys);
		done = outcome.done;
	} catch {
		done = false;
	}
	if (!done)
		schedulePendingHolderRelease(
			agentDir,
			channel,
			expectedHolder,
			now,
			recoverySource,
			Math.min(MAX_ORPHAN_RETRY_MS, delayMs * 2),
		);
}

/** Schedule bounded CAS release of `holder` when custody release fails or awaits orphaned recovery. */
export function schedulePendingHolderRelease(
	agentDir: string,
	channel: string,
	expectedHolder: ExpectedChannelHolder,
	now: () => number,
	recoverySource?: RecoveryMaps,
	delayMs = INITIAL_ORPHAN_RETRY_MS,
): void {
	const key = holderReleaseKey(agentDir, channel, expectedHolder);
	if (pendingHolderReleases.has(key)) return;
	const timer = setTimeout(() => {
		const current = pendingHolderReleases.get(key);
		if (!current || current.timer !== timer) return;
		pendingHolderReleases.delete(key);
		runPendingHolderRelease(agentDir, channel, expectedHolder, now, recoverySource, delayMs);
	}, delayMs);
	timer.unref?.();
	pendingHolderReleases.set(key, { timer, agentDir, channel, expectedHolder, now, recoverySource, delayMs });
}

/** Cancel all pending CAS holder-release timers matching `(agentDir, channel, sessionId)` in this process. */
export function cancelPendingHolderRelease(agentDir: string, channel: string, sessionId: string): void {
	for (const [key, entry] of [...pendingHolderReleases]) {
		if (entry.agentDir !== agentDir || entry.channel !== channel || entry.expectedHolder.sessionId !== sessionId)
			continue;
		clearTimeout(entry.timer);
		pendingHolderReleases.delete(key);
	}
}

function triggerPendingHolderReleases(agentDir: string, channel: string): void {
	for (const [key, entry] of [...pendingHolderReleases]) {
		if (entry.agentDir !== agentDir || entry.channel !== channel) continue;
		clearTimeout(entry.timer);
		pendingHolderReleases.delete(key);
		runPendingHolderRelease(
			entry.agentDir,
			entry.channel,
			entry.expectedHolder,
			entry.now,
			entry.recoverySource,
			entry.delayMs,
		);
	}
}

function scheduleOrphanedRetry(agentDir: string, delayMs = INITIAL_ORPHAN_RETRY_MS): void {
	if (orphanedRetryTimers.has(agentDir)) return;
	const timer = setTimeout(() => {
		orphanedRetryTimers.delete(agentDir);
		const entry = orphanedControlRecovery.get(agentDir);
		if (!entry) return;
		if (entry.rollbacks.size === 0 && entry.replies.size === 0) {
			orphanedControlRecovery.delete(agentDir);
			return;
		}
		const channels = new Set<string>();
		for (const rb of entry.rollbacks.values()) channels.add(rb.channel);
		for (const r of entry.replies.values()) channels.add(r.channel);
		const failed = persistControlRecovery(agentDir, entry.rollbacks, entry.replies, () => {});
		for (const [key, rb] of [...entry.rollbacks]) if (!failed.has(rb.channel)) entry.rollbacks.delete(key);
		for (const [key, reply] of [...entry.replies]) if (!failed.has(reply.channel)) entry.replies.delete(key);
		if (entry.rollbacks.size === 0 && entry.replies.size === 0) orphanedControlRecovery.delete(agentDir);
		else scheduleOrphanedRetry(agentDir, Math.min(MAX_ORPHAN_RETRY_MS, delayMs * 2));
		for (const ch of channels) if (!failed.has(ch)) triggerPendingHolderReleases(agentDir, ch);
	}, delayMs);
	timer.unref?.();
	orphanedRetryTimers.set(agentDir, timer);
}

/** Park unflushed rollbacks/replies keyed by `agentDir` when durable persistence fails at `stop()`. */
export function storeOrphanedControlRecovery(agentDir: string, source: PendingControlRecovery): void {
	if (source.rollbacks.size === 0 && source.replies.size === 0) return;
	let entry = orphanedControlRecovery.get(agentDir);
	if (!entry) {
		entry = { rollbacks: new Map(), replies: new Map() };
		orphanedControlRecovery.set(agentDir, entry);
	}
	mergeControlRecovery(entry.rollbacks, entry.replies, source);
	scheduleOrphanedRetry(agentDir);
}

/** Take and clear orphaned control recovery state waiting for `agentDir` (optionally scoped by `canHold`). */
export function takeOrphanedControlRecovery(
	agentDir: string,
	canHold?: (channel: string) => boolean,
): PendingControlRecovery | undefined {
	if (!canHold) {
		for (const [key, pending] of [...pendingHolderReleases]) {
			if (pending.agentDir !== agentDir) continue;
			clearTimeout(pending.timer);
			pendingHolderReleases.delete(key);
		}
		clearOrphanedRetirements(agentDir);
	}
	const entry = orphanedControlRecovery.get(agentDir);
	if (!entry) return undefined;
	if (!canHold) {
		orphanedControlRecovery.delete(agentDir);
		clearOrphanedRetry(agentDir);
		return entry;
	}
	const rollbacks = new Map<string, PendingControlRollback>();
	const replies = new Map<string, PendingDecisionReply>();
	for (const [key, rb] of entry.rollbacks) {
		if (!canHold(rb.channel)) continue;
		rollbacks.set(key, rb);
		entry.rollbacks.delete(key);
	}
	for (const [key, reply] of entry.replies) {
		if (!canHold(reply.channel)) continue;
		replies.set(key, reply);
		entry.replies.delete(key);
	}
	if (entry.rollbacks.size === 0 && entry.replies.size === 0) {
		orphanedControlRecovery.delete(agentDir);
		clearOrphanedRetry(agentDir);
	}
	return rollbacks.size > 0 || replies.size > 0 ? { rollbacks, replies } : undefined;
}

function controlRecoveryPath(agentDir: string, channel: string): string {
	return join(controlRecoveryDir(agentDir), `${channel}.json`);
}

function sidecarExistsStrict(file: string): boolean {
	try {
		controlRecoveryFs.statSync(file);
		return true;
	} catch (error) {
		if (isMissingFileError(error)) return false;
		throw error;
	}
}

/** True when a valid channel currently has a persisted recovery sidecar file on disk. */
export function hasPersistedControlRecovery(agentDir: string, channel: string): boolean {
	return isValidChannelName(channel) && sidecarExistsStrict(controlRecoveryPath(agentDir, channel));
}

/** Cheap change signature for `channels/recovery/<channel>.json` (`""` when absent, `err:...` on stat fault). */
export function controlRecoverySignature(agentDir: string, channel: string): string {
	if (!isValidChannelName(channel)) return "";
	try {
		const stat = controlRecoveryFs.statSync(controlRecoveryPath(agentDir, channel));
		return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
	} catch (error) {
		if (isMissingFileError(error)) return "";
		return `err:${error instanceof Error ? error.message : String(error)}`;
	}
}

function parseControlRecoveryStrict(
	text: string | undefined,
	channel: string,
): { readonly rollbacks: Map<string, PendingControlRollback>; readonly replies: Map<string, PendingDecisionReply> } {
	const rollbacks = new Map<string, PendingControlRollback>();
	const replies = new Map<string, PendingDecisionReply>();
	if (text === undefined) return { rollbacks, replies };
	const raw: unknown = JSON.parse(text);
	if (!isPlainRecord(raw) || raw.version !== 1 || !Array.isArray(raw.rollbacks) || !Array.isArray(raw.replies))
		throw new Error(`Channel ${channel}: invalid control recovery sidecar schema.`);
	for (const item of raw.rollbacks) {
		if (
			!isPlainRecord(item) ||
			item.channel !== channel ||
			typeof item.eventDigest !== "string" ||
			item.eventDigest.length === 0 ||
			typeof item.claimSendingAt !== "number" ||
			!Number.isFinite(item.claimSendingAt) ||
			typeof item.settledNow !== "number" ||
			!Number.isFinite(item.settledNow) ||
			(item.mode !== "unauthorized" && item.mode !== "unsent" && item.mode !== "permanent_unsent")
		)
			throw new Error(`Channel ${channel}: malformed control recovery rollback entry.`);
		const rb: PendingControlRollback = {
			channel,
			eventDigest: item.eventDigest,
			claimSendingAt: item.claimSendingAt,
			mode: item.mode,
			settledNow: item.settledNow,
		};
		rollbacks.set(controlRollbackKey(rb), rb);
	}
	for (const item of raw.replies) {
		if (
			!isPlainRecord(item) ||
			item.channel !== channel ||
			typeof item.eventDigest !== "string" ||
			item.eventDigest.length === 0 ||
			typeof item.sessionId !== "string" ||
			item.sessionId.length === 0 ||
			typeof item.replyText !== "string"
		)
			throw new Error(`Channel ${channel}: malformed control recovery reply entry.`);
		replies.set(`${channel}:${item.eventDigest}`, {
			channel,
			eventDigest: item.eventDigest,
			sessionId: item.sessionId,
			replyText: item.replyText,
			...(typeof item.gen === "string" ? { gen: item.gen } : {}),
			...(typeof item.acceptanceId === "string" ? { acceptanceId: item.acceptanceId } : {}),
		});
	}
	return { rollbacks, replies };
}

function readControlRecoveryStrict(
	file: string,
	channel: string,
	readText: (file: string, maxBytes: number, label: string) => string | undefined = controlRecoveryFs.readText,
) {
	return parseControlRecoveryStrict(
		readText(file, MAX_RECOVERY_SIDECAR_BYTES, `${channel} control recovery`),
		channel,
	);
}

/** Persist unflushed proved-unsent rollbacks and replies per channel to `channels/recovery/<channel>.json`. */
export function persistControlRecovery(
	agentDir: string,
	rollbacks: ReadonlyMap<string, PendingControlRollback>,
	replies: ReadonlyMap<string, PendingDecisionReply>,
	warn: (message: string) => void,
	readText: (file: string, maxBytes: number, label: string) => string | undefined = controlRecoveryFs.readText,
): ReadonlySet<string> {
	const failedChannels = new Set<string>();
	const channels = new Set<string>();
	for (const rb of rollbacks.values()) channels.add(rb.channel);
	for (const reply of replies.values()) channels.add(reply.channel);
	for (const channel of channels) {
		const channelRollbacks = [...rollbacks.values()].filter((rb) => rb.channel === channel);
		const channelReplies = [...replies.values()].filter((reply) => reply.channel === channel);
		if (channelRollbacks.length === 0 && channelReplies.length === 0) continue;
		if (!isValidChannelName(channel)) continue;
		const file = controlRecoveryPath(agentDir, channel);
		try {
			controlRecoveryFs.mkdirSync(dirname(file), { recursive: true });
			withFileLockSync(file, () => {
				const existing = readControlRecoveryStrict(file, channel, readText);
				for (const rb of channelRollbacks) existing.rollbacks.set(controlRollbackKey(rb), rb);
				for (const reply of channelReplies) existing.replies.set(`${channel}:${reply.eventDigest}`, reply);
				const encoded = `${JSON.stringify({ version: 1, rollbacks: [...existing.rollbacks.values()], replies: [...existing.replies.values()] })}\n`;
				if (Buffer.byteLength(encoded, "utf8") > MAX_RECOVERY_SIDECAR_BYTES)
					throw new Error(
						`Channel ${channel}: control recovery sidecar exceeds ${MAX_RECOVERY_SIDECAR_BYTES} bytes.`,
					);
				controlRecoveryFs.writeFileAtomicSync(file, encoded);
			});
		} catch (error) {
			failedChannels.add(channel);
			const reason = error instanceof Error ? error.message : String(error);
			warn(
				`Channel ${channel}: unresolved control recovery (${channelRollbacks.length} rollback(s), ${channelReplies.length} reply/replies) could not be saved before shutdown (${reason}); proved-unsent replies remain fenced.`,
			);
			harnessLog.warn(
				"channels",
				"channel control recovery could not be persisted before shutdown; proved-unsent replies remain fenced",
				{ channel, rollbacks: channelRollbacks.length, replies: channelReplies.length, reason },
			);
		}
	}
	return failedChannels;
}

/** Read persisted `channels/recovery/<channel>.json` strictly; throws on I/O, size, JSON, or schema errors. */
export function loadPersistedControlRecovery(agentDir: string, channel: string): PendingControlRecovery | undefined {
	if (!isValidChannelName(channel)) return undefined;
	const parsed = readControlRecoveryStrict(controlRecoveryPath(agentDir, channel), channel);
	return parsed.rollbacks.size > 0 || parsed.replies.size > 0 ? parsed : undefined;
}

/** Atomically remove only exact consumed items from `channels/recovery/<channel>.json`, unlinking when empty. */
export function consumePersistedControlRecovery(
	agentDir: string,
	channel: string,
	consumedRollbacks: readonly PendingControlRollback[],
	consumedReplies: readonly PendingDecisionReply[],
): void {
	if (!isValidChannelName(channel) || (consumedRollbacks.length === 0 && consumedReplies.length === 0)) return;
	const file = controlRecoveryPath(agentDir, channel);
	if (!sidecarExistsStrict(file)) return;
	withFileLockSync(file, () => {
		const current = readControlRecoveryStrict(file, channel);
		for (const rb of consumedRollbacks) current.rollbacks.delete(controlRollbackKey(rb));
		for (const reply of consumedReplies) {
			const key = `${channel}:${reply.eventDigest}`;
			const existing = current.replies.get(key);
			if (existing && existing.eventDigest === reply.eventDigest && existing.sessionId === reply.sessionId)
				current.replies.delete(key);
		}
		if (current.rollbacks.size === 0 && current.replies.size === 0) {
			try {
				controlRecoveryFs.unlinkSync(file);
			} catch (error) {
				if (!isMissingFileError(error)) throw error;
			}
			return;
		}
		const encoded = `${JSON.stringify({ version: 1, rollbacks: [...current.rollbacks.values()], replies: [...current.replies.values()] })}\n`;
		controlRecoveryFs.writeFileAtomicSync(file, encoded);
	});
}

/** Release channel journal custody, staging recovery into journal on sidecar failure and retrying CAS release if needed. */
export function releaseChannelHold(options: {
	readonly agentDir: string;
	readonly channel: string;
	readonly expectedHolder: ExpectedChannelHolder;
	readonly journal: ChannelJournal;
	readonly now: () => number;
	readonly started: boolean;
	readonly rollbacks: Map<string, PendingControlRollback>;
	readonly replies: Map<string, PendingDecisionReply>;
	readonly handoff: (keepFailedInMaps: boolean) => ReadonlySet<string>;
	readonly warn: (message: string) => void;
	readonly onPendingActive: () => void;
}): void {
	const failed = options.handoff(true);
	let releaseFailed = false;
	try {
		const applied = options.journal.update(options.now(), (state, lockedNow) => {
			const stage = failed.has(options.channel)
				? applyChannelRecoveryInJournal({
						state,
						lockedNow,
						channel: options.channel,
						expectedHolder: options.expectedHolder,
						rollbacks: options.rollbacks,
						replies: options.replies,
					})
				: {
						appliedRollbackKeys: [] as readonly string[],
						appliedReplyKeys: [] as readonly string[],
						allApplied: !hasChannelControlRecovery(options.rollbacks, options.replies, options.channel),
					};
			if (matchesHolder(state.holder, options.expectedHolder) && stage.allApplied) state.holder = undefined;
			return stage;
		}).result;
		for (const key of applied.appliedRollbackKeys) options.rollbacks.delete(key);
		for (const key of applied.appliedReplyKeys) options.replies.delete(key);
	} catch (error) {
		releaseFailed = true;
		options.warn(
			`Channel ${options.channel} could not release its journal: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const stillPending = hasChannelControlRecovery(options.rollbacks, options.replies, options.channel);
	if (stillPending) {
		if (!options.started) options.handoff(false);
		else options.onPendingActive();
	}
	if (releaseFailed || stillPending)
		schedulePendingHolderRelease(options.agentDir, options.channel, options.expectedHolder, options.now, {
			rollbacks: options.rollbacks,
			replies: options.replies,
		});
}

/** Return true when `orphanedControlRecovery` holds a buffered reply for `(agentDir, sessionId, channel)`. */
export function hasOrphanedRecoveryForSession(agentDir: string, sessionId: string, channel: string): boolean {
	const entry = orphanedControlRecovery.get(agentDir);
	if (!entry) return false;
	for (const reply of entry.replies.values())
		if (reply.channel === channel && reply.sessionId === sessionId) return true;
	return false;
}

/** Return buffered reply digests in `orphanedControlRecovery` for `(agentDir, channel)`. */
export function orphanedReplyDigestsForChannel(agentDir: string, channel: string): ReadonlySet<string> {
	const entry = orphanedControlRecovery.get(agentDir);
	if (!entry) return new Set();
	const digests = new Set<string>();
	for (const reply of entry.replies.values()) if (reply.channel === channel) digests.add(reply.eventDigest);
	return digests;
}

/** Flush deferred decision replies, failed control rollbacks, and CAS-consumed sidecar entries. */
export function flushControlRecovery<
	T extends { adoptPendingControlRecovery(recovery: PendingControlRecovery): void } = {
		adoptPendingControlRecovery(recovery: PendingControlRecovery): void;
	},
>(options: {
	readonly replies: Map<string, PendingDecisionReply>;
	readonly rollbacks: Map<string, PendingControlRollback>;
	readonly agentDir: string;
	readonly persistedChannels: Set<string>;
	readonly journal: (channel: string) => ChannelJournal;
	readonly now: () => number;
	readonly warn: (message: string) => void;
	readonly currentSessionId: string;
	readonly currentHolder?: (channel: string) => ExpectedChannelHolder;
	readonly canHold: (channel: string) => boolean;
	readonly onFailedChannel: (channel: string) => void;
	readonly onRetryScheduled: () => void;
	readonly onUnauthorizedApplied: () => void;
	readonly onReplyRecorded?: () => void;
	readonly shouldSkipChannel?: (channel: string) => boolean;
	readonly reclaim?: {
		readonly custodyState: (channel: string) => ChannelCustodyState;
		readonly findSibling: (channel: string) => T | undefined;
		readonly keepFailedInMaps: boolean;
	};
}): void {
	registerSessionRecoveryMaps(options.agentDir, options.persistedChannels, options.rollbacks, options.replies);
	const runReclaim = (): ReadonlySet<string> =>
		options.reclaim ? reclaimUnheldControlRecovery({ ...options, ...options.reclaim }) : new Set<string>();
	const skipChannels = new Set(runReclaim());
	const isSkipped = (channel: string) => skipChannels.has(channel) || options.shouldSkipChannel?.(channel) === true;
	const activeChannels = new Set<string>();
	for (const reply of options.replies.values()) if (!isSkipped(reply.channel)) activeChannels.add(reply.channel);
	for (const rb of options.rollbacks.values()) if (!isSkipped(rb.channel)) activeChannels.add(rb.channel);
	for (const ch of options.persistedChannels) if (!isSkipped(ch)) activeChannels.add(ch);
	const otherChannels = options.reclaim
		? listOtherSessionRecoveryChannels(options.agentDir, options.persistedChannels)
		: [];
	for (const ch of new Set([...activeChannels, ...otherChannels])) {
		if (isSkipped(ch)) continue;
		const isOwn = activeChannels.has(ch);
		let holds = isOwn && !options.reclaim;
		if (options.reclaim) {
			const state = options.reclaim.custodyState(ch);
			if (state === "held") holds = true;
			else if (isOwn && state === "unheld") {
				skipChannels.add(ch);
				const failed = handoffControlRecovery(
					options.agentDir,
					options.rollbacks,
					options.replies,
					options.reclaim.findSibling,
					options.warn,
					{
						channel: ch,
						keepFailedInMaps: options.reclaim.keepFailedInMaps,
						persistedChannels: options.persistedChannels,
					},
				);
				for (const failedCh of failed) options.onFailedChannel(failedCh);
			} else if (isOwn && state === "fault") {
				skipChannels.add(ch);
				options.onFailedChannel(ch);
			}
		}
		if (!holds) continue;
		const claimed = claimOtherSessionRecovery(options.agentDir, ch, options.persistedChannels, true);
		if (claimed)
			mergeControlRecovery(options.rollbacks, options.replies, claimed, options.persistedChannels, options.agentDir);
	}
	flushPendingDecisionReplies({
		replies: options.replies,
		journal: options.journal,
		now: options.now,
		warn: options.warn,
		currentSessionId: options.currentSessionId,
		currentHolder: options.currentHolder,
		canHold: options.canHold,
		onFailedChannel: options.onFailedChannel,
		onRecorded: options.onReplyRecorded,
		onConsumed: (reply) =>
			recordSessionRetirement(options.persistedChannels, reply.channel, undefined, reply, options.agentDir),
		shouldSkip: isSkipped,
	});
	flushPendingControlRollbacks({
		rollbacks: options.rollbacks,
		journal: options.journal,
		now: options.now,
		warn: options.warn,
		onFailedChannel: options.onFailedChannel,
		onRetryScheduled: options.onRetryScheduled,
		onUnauthorizedApplied: options.onUnauthorizedApplied,
		onConsumed: (rb) =>
			recordSessionRetirement(options.persistedChannels, rb.channel, rb, undefined, options.agentDir),
		shouldSkip: isSkipped,
		currentHolder: options.currentHolder,
	});
	const channels = new Set([
		...options.persistedChannels,
		...listSessionRetirementChannels(options.persistedChannels),
	]);
	for (const ch of channels) {
		if (isSkipped(ch)) continue;
		const pending = getSessionRetirement(options.persistedChannels, ch);
		try {
			if (pending) {
				consumePersistedControlRecovery(
					options.agentDir,
					ch,
					[...pending.rollbacks.values()],
					[...pending.replies.values()],
				);
				deleteSessionRetirement(options.persistedChannels, ch);
			}
			const remaining =
				[...options.rollbacks.values()].some((rb) => rb.channel === ch) ||
				[...options.replies.values()].some((reply) => reply.channel === ch);
			if (!remaining && !getSessionRetirement(options.persistedChannels, ch)) options.persistedChannels.delete(ch);
		} catch (error) {
			options.onFailedChannel(ch);
			options.warn(
				`Channel ${ch}: persisted control recovery could not be cleared (${error instanceof Error ? error.message : String(error)}).`,
			);
		}
	}
	runReclaim();
	registerSessionRecoveryMaps(options.agentDir, options.persistedChannels, options.rollbacks, options.replies);
}

/** Adopt orphaned in-memory and persisted sidecar recovery for one eligible channel; returns false on sidecar read fault. */
export function adoptChannelControlRecovery(options: {
	readonly agentDir: string;
	readonly channel: string;
	readonly persistedChannels: Set<string>;
	readonly canHold: boolean;
	readonly adopt: (recovery: PendingControlRecovery) => void;
	readonly warn: (message: string) => void;
	readonly onFault?: () => void;
}): boolean {
	if (!options.canHold) return true;
	const orphan = takeOrphanedRetirement(options.agentDir, options.channel);
	if (orphan)
		options.adopt({
			rollbacks: new Map(),
			replies: new Map(),
			retirements: new Map([[options.channel, { ...orphan, agentDir: options.agentDir }]]),
		});
	const orphaned = takeOrphanedControlRecovery(options.agentDir, (ch) => ch === options.channel);
	if (orphaned) options.adopt(orphaned);
	try {
		const persisted = loadPersistedControlRecovery(options.agentDir, options.channel);
		if (persisted) {
			options.persistedChannels.add(options.channel);
			const pending = getSessionRetirement(options.persistedChannels, options.channel);
			if (!pending) {
				options.adopt(persisted);
			} else {
				const rollbacks = new Map<string, PendingControlRollback>();
				const replies = new Map<string, PendingDecisionReply>();
				for (const [key, rb] of persisted.rollbacks)
					if (!pending.rollbacks.has(controlRollbackKey(rb))) rollbacks.set(key, rb);
				for (const [key, reply] of persisted.replies)
					if (!pending.replies.has(controlReplyKey(reply))) replies.set(key, reply);
				if (rollbacks.size > 0 || replies.size > 0) options.adopt({ rollbacks, replies });
			}
		}
		return true;
	} catch (error) {
		options.warn(
			`Channel ${options.channel}: persisted control recovery could not be read (${error instanceof Error ? error.message : String(error)}).`,
		);
		options.onFault?.();
		return false;
	}
}

/** Hand off remaining recovery items per channel to a custody-verified sibling, or persist/orphan them. */
export function handoffControlRecovery<
	T extends { adoptPendingControlRecovery(recovery: PendingControlRecovery): void },
>(
	agentDir: string,
	rollbacks: Map<string, PendingControlRollback>,
	replies: Map<string, PendingDecisionReply>,
	findSibling: (channel: string) => T | undefined,
	warn: (message: string) => void,
	options?: {
		readonly channel?: string;
		readonly keepFailedInMaps?: boolean;
		readonly persistedChannels?: Set<string>;
	},
): ReadonlySet<string> {
	const targetChannel = options?.channel;
	const byChannel = new Map<
		string,
		{ readonly rollbacks: Map<string, PendingControlRollback>; readonly replies: Map<string, PendingDecisionReply> }
	>();
	const bucket = (channel: string) => {
		let entry = byChannel.get(channel);
		if (!entry) {
			entry = { rollbacks: new Map(), replies: new Map() };
			byChannel.set(channel, entry);
		}
		return entry;
	};
	for (const [key, rb] of [...rollbacks]) {
		if (targetChannel !== undefined && rb.channel !== targetChannel) continue;
		bucket(rb.channel).rollbacks.set(key, rb);
		rollbacks.delete(key);
	}
	for (const [key, reply] of [...replies]) {
		if (targetChannel !== undefined && reply.channel !== targetChannel) continue;
		bucket(reply.channel).replies.set(key, reply);
		replies.delete(key);
	}
	const retiredByChannel = options?.persistedChannels
		? takeSessionRetirements(options.persistedChannels, targetChannel)
		: new Map<string, SidecarRetirementBucket>();
	if (byChannel.size === 0 && retiredByChannel.size === 0) return new Set();
	const unheldRollbacks = new Map<string, PendingControlRollback>();
	const unheldReplies = new Map<string, PendingDecisionReply>();
	const channels = new Set([...byChannel.keys(), ...retiredByChannel.keys()]);
	for (const channel of channels) {
		const entry = byChannel.get(channel);
		const ret = retiredByChannel.get(channel);
		const sibling = findSibling(channel);
		if (sibling) {
			sibling.adoptPendingControlRecovery({
				rollbacks: entry?.rollbacks ?? new Map(),
				replies: entry?.replies ?? new Map(),
				...(ret ? { retirements: new Map([[channel, { ...ret, agentDir }]]) } : {}),
			});
			continue;
		}
		if (entry) {
			for (const [key, rb] of entry.rollbacks) unheldRollbacks.set(key, rb);
			for (const [key, reply] of entry.replies) unheldReplies.set(key, reply);
		}
		if (ret) storeOrphanedRetirement(agentDir, channel, ret);
	}
	if (unheldRollbacks.size === 0 && unheldReplies.size === 0) return new Set();
	const failed = persistControlRecovery(agentDir, unheldRollbacks, unheldReplies, warn);
	if (failed.size === 0) return failed;
	if (options?.keepFailedInMaps) {
		for (const [key, rb] of unheldRollbacks) if (failed.has(rb.channel)) rollbacks.set(key, rb);
		for (const [key, reply] of unheldReplies) if (failed.has(reply.channel)) replies.set(key, reply);
		if (options.persistedChannels)
			registerSessionRecoveryMaps(agentDir, options.persistedChannels, rollbacks, replies);
		return failed;
	}
	const fallbackRollbacks = new Map<string, PendingControlRollback>();
	const fallbackReplies = new Map<string, PendingDecisionReply>();
	for (const [key, rb] of unheldRollbacks) if (failed.has(rb.channel)) fallbackRollbacks.set(key, rb);
	for (const [key, reply] of unheldReplies) if (failed.has(reply.channel)) fallbackReplies.set(key, reply);
	storeOrphanedControlRecovery(agentDir, { rollbacks: fallbackRollbacks, replies: fallbackReplies });
	return failed;
}

/**
 * Reclaim recovery items whose channel custody was lost, handing off or durably republishing them.
 * Returns channels whose custody is not verified as `"held"` so direct journal flushes skip them.
 */
export function reclaimUnheldControlRecovery<
	T extends { adoptPendingControlRecovery(recovery: PendingControlRecovery): void },
>(options: {
	readonly agentDir: string;
	readonly rollbacks: Map<string, PendingControlRollback>;
	readonly replies: Map<string, PendingDecisionReply>;
	readonly custodyState: (channel: string) => ChannelCustodyState;
	readonly findSibling: (channel: string) => T | undefined;
	readonly warn: (message: string) => void;
	readonly keepFailedInMaps: boolean;
	readonly onFailedChannel: (channel: string) => void;
	readonly shouldSkipChannel?: (channel: string) => boolean;
	readonly persistedChannels?: Set<string>;
}): ReadonlySet<string> {
	const channels = new Set<string>();
	for (const rb of options.rollbacks.values()) channels.add(rb.channel);
	for (const reply of options.replies.values()) channels.add(reply.channel);
	if (options.persistedChannels)
		for (const ch of listSessionRetirementChannels(options.persistedChannels)) channels.add(ch);
	const unheld = new Set<string>();
	const skipFlush = new Set<string>();
	for (const channel of channels) {
		if (options.shouldSkipChannel?.(channel)) {
			skipFlush.add(channel);
			continue;
		}
		const state = options.custodyState(channel);
		if (state === "unheld") {
			unheld.add(channel);
			skipFlush.add(channel);
		} else if (state === "fault") {
			skipFlush.add(channel);
			options.onFailedChannel(channel);
		}
	}
	for (const channel of unheld) {
		const failed = handoffControlRecovery(
			options.agentDir,
			options.rollbacks,
			options.replies,
			options.findSibling,
			options.warn,
			{ channel, keepFailedInMaps: options.keepFailedInMaps, persistedChannels: options.persistedChannels },
		);
		for (const ch of failed) options.onFailedChannel(ch);
	}
	return skipFlush;
}

/** Buffer a failed rollback or decision reply and persist/handoff or stamp a durable fallback fence. */
export function parkChannelControlRecovery<
	T extends { adoptPendingControlRecovery(recovery: PendingControlRecovery): void },
>(options: {
	readonly agentDir: string;
	readonly started: boolean;
	readonly persistedChannels: Set<string>;
	readonly rollbacks: Map<string, PendingControlRollback>;
	readonly replies: Map<string, PendingDecisionReply>;
	readonly findSibling: (channel: string) => T | undefined;
	readonly journal: (channel: string) => ChannelJournal;
	readonly now: number;
	readonly warn: (message: string) => void;
	readonly onFaultWake: () => void;
	readonly rollback?: PendingControlRollback;
	readonly reply?: PendingDecisionReply;
}): void {
	if (options.rollback) options.rollbacks.set(controlRollbackKey(options.rollback), options.rollback);
	if (options.reply) options.replies.set(`${options.reply.channel}:${options.reply.eventDigest}`, options.reply);
	if (!options.started) {
		const failed = handoffControlRecovery(
			options.agentDir,
			options.rollbacks,
			options.replies,
			options.findSibling,
			options.warn,
		);
		if (options.reply && failed.has(options.reply.channel))
			stampReplyPendingFence(options.journal(options.reply.channel), options.now, options.reply);
		return;
	}
	const ok = persistSingleControlRecovery(
		options.agentDir,
		options.persistedChannels,
		options.rollback,
		options.reply,
	);
	if (!ok && options.reply) stampReplyPendingFence(options.journal(options.reply.channel), options.now, options.reply);
	registerSessionRecoveryMaps(options.agentDir, options.persistedChannels, options.rollbacks, options.replies);
	options.onFaultWake();
}
