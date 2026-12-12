import type { SessionManager } from "../../kernel/node.ts";
import { encodeSessionEntry } from "../../kernel/session/lifecycle-ledger.ts";
import {
	SessionAppendCommittedError,
	SessionAppendUncertainError,
} from "../../kernel/session/session-append-receipt.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { deepFreeze } from "../util/deep-freeze.ts";
import {
	decodeGoalJournalPayload,
	type GoalCheckpointPayload,
	type GoalClearedPayload,
	type GoalEventBatchPayload,
	type GoalJournalSource,
	type GoalReplayBatch,
	goalHistory,
	replayGoalEventBatches,
} from "./goal-journal.ts";
import { assertGoalIdentityAvailable, GOAL_STATE_CUSTOM_TYPE, goalIdentityConflict } from "./goal-journal-identity.ts";
import { recoverLegacyGoalCorrection } from "./goal-legacy-correction.ts";
import { getGoalStateRevision, matchesGoalStateRevision } from "./goal-lifecycle.ts";
import {
	applyGoalEvent,
	cloneGoalEventForStorage,
	cloneGoalStateForStorage,
	type GoalState,
	isGoalExecutionActive,
	MAX_GOAL_EVENT_HISTORY,
} from "./goal-state.ts";

export {
	assertGoalIdentityUnambiguous,
	GOAL_STATE_CUSTOM_TYPE,
	goalIdentityConflict,
} from "./goal-journal-identity.ts";

export interface GoalUsage {
	tokens: number;
	spendUsd: number;
	wallClockMs: number;
}

interface UnsettledUsage {
	goalId: string;
	usage: GoalUsage;
	onBranch(view: SessionManager): boolean;
	uncertain?: SessionAppendUncertainError;
}

// Managers share this set only across an explicit runtime handoff. Independent runtimes never share by filename.
const unsettled = new WeakMap<SessionManager, Set<UnsettledUsage>>();

export function retainGoalUsage(manager: SessionManager, debt: UnsettledUsage): void {
	const pending = unsettled.get(manager);
	if (pending) pending.add(debt);
	else unsettled.set(manager, new Set([debt]));
}

/** A pre-commit failure leaves the charge with its caller. A lost receipt must never prompt a blind retry. */
export function postGoalUsage(
	manager: SessionManager,
	state: GoalState,
	usage: GoalUsage,
	save: (next: GoalState, current: GoalState) => void,
): { ok: true; state: GoalState } | { ok: false; error: unknown } {
	const next = applyGoalEvent(state, {
		type: "record_continuation_budget",
		turns: 0,
		...usage,
		now: new Date(Date.now()).toISOString(),
	});
	try {
		save(next, state);
		return { ok: true, state: next };
	} catch (error) {
		if (
			!(error instanceof SessionAppendUncertainError || error instanceof SessionAppendCommittedError) &&
			!matchesGoalStateRevision(getLatestGoalStateSnapshot(manager), getGoalStateRevision(next))
		)
			throw error;
		return { ok: false, error };
	}
}

/** Replay only a known missing charge. During activation the new controller has not read the journal yet. */
export function recoverGoalUsage(
	previous: SessionManager,
	manager: SessionManager,
	save = (next: GoalState, current: GoalState) => appendGoalStateSnapshot(manager, next, current),
): void {
	const current = unsettled.get(manager);
	const pending = unsettled.get(previous) ?? current;
	if (!pending) return;
	if (pending !== current) {
		if (current) for (const debt of current) pending.add(debt);
		unsettled.set(manager, pending);
	}
	for (const debt of pending) {
		if (!debt.onBranch(manager)) continue;
		if (debt.uncertain && goalAppendPublished(manager, debt.uncertain)) {
			pending.delete(debt);
			continue;
		}
		const state = getLatestGoalStateSnapshot(manager);
		if (state?.goalId !== debt.goalId) continue;
		const result = postGoalUsage(manager, state, debt.usage, save);
		if (!result.ok && result.error instanceof SessionAppendUncertainError) debt.uncertain = result.error;
		else pending.delete(debt);
		if (!result.ok) throw result.error;
	}
}

/** Only the reopened journal can settle a lost receipt. A different row under the same ID proves nothing. */
function goalAppendPublished(manager: SessionManager, error: SessionAppendUncertainError): boolean {
	const { sessionId, sessionFile, entries } = error.identity;
	const [expected] = entries;
	if (
		manager.isPersistenceStateUncertain() ||
		manager.getSessionId() !== sessionId ||
		manager.getSessionFile() !== sessionFile ||
		entries.length !== 1 ||
		expected?.type !== "custom"
	)
		throw error;
	const entry = manager.getEntry(expected.id);
	if (!entry) return false;
	if (
		entry.type !== "custom" ||
		entry.customType !== GOAL_STATE_CUSTOM_TYPE ||
		sha256Hex(encodeSessionEntry(entry)) !== expected.encodedDigest
	)
		throw error;
	return true;
}

/**
 * Persist one state transition. Canonical reducer transitions are journaled as a bounded event
 * batch; starts, replacements, and non-canonical imports use one checkpoint. This removes the old
 * recursive full-state-on-every-mutation growth while keeping compound owner transitions atomic.
 */
export function appendGoalStateSnapshot(
	sessionManager: Pick<SessionManager, "appendCustomEntry" | "getEntries" | "getLatestCustomEntryOnBranch">,
	state: GoalState,
	previous?: GoalState,
	admission?: {
		hasDurableObjective(goalId: string): boolean;
	},
): string {
	const current = getLatestGoalStateSnapshot(sessionManager);
	assertGoalIdentityAvailable(sessionManager, state, current, admission?.hasDurableObjective);
	previous ??= current;
	const revision = state.revision ?? 0;
	const previousRevision = previous?.revision ?? 0;
	const eventCount =
		previous && previous.goalId === state.goalId && previous.createdAt === state.createdAt
			? revision - previousRevision
			: 0;
	let payload: GoalEventBatchPayload | GoalCheckpointPayload;
	if (previous && eventCount > 0 && eventCount <= state.events.length && eventCount <= MAX_GOAL_EVENT_HISTORY) {
		payload = {
			version: 2,
			kind: "events",
			proofLifecycle: "current",
			goalId: state.goalId,
			baseRevision: previousRevision,
			events: state.events.slice(-eventCount).map(cloneGoalEventForStorage),
		};
	} else {
		payload = {
			version: 2,
			kind: "checkpoint",
			...(admission && current?.goalId !== state.goalId && isGoalExecutionActive(state.status)
				? { opensWorkUnit: true as const }
				: {}),
			state: cloneGoalStateForStorage(state),
		};
	}
	const entryId = sessionManager.appendCustomEntry(GOAL_STATE_CUSTOM_TYPE, payload);
	cacheGoalState(sessionManager, entryId, state, sessionManager);
	return entryId;
}

/** Clearing an ambiguous allocation retires its goal record without cancelling another lifetime's objective. */
export function clearGoalStateJournal(
	source: Pick<SessionManager, "appendCustomEntry" | "getLatestCustomEntryOnBranch" | "getEntries">,
	state: GoalState,
	now: string,
	synchronize: (state: GoalState) => void,
): string {
	if (!matchesGoalStateRevision(getLatestGoalStateSnapshot(source), getGoalStateRevision(state)))
		throw new Error("Goal state changed concurrently; retry clear against the latest state.");
	let settled = state;
	if (!goalIdentityConflict(source, state)) {
		let settledEntry = source.getLatestCustomEntryOnBranch(GOAL_STATE_CUSTOM_TYPE)?.id;
		if (state.status !== "cancelled" && state.status !== "completed") {
			settled = applyGoalEvent(state, { type: "cancel_goal", now });
			settledEntry = appendGoalStateSnapshot(source, settled, state);
		}
		const assertCurrent = () => {
			if (source.getLatestCustomEntryOnBranch(GOAL_STATE_CUSTOM_TYPE)?.id !== settledEntry)
				throw new Error("Goal state changed during synchronization; retry clear against the latest state.");
		};
		assertCurrent();
		// Keep the terminal record until its objective has reconciled, including a completion retried after a storage failure.
		synchronize(settled);
		assertCurrent();
	}
	return appendGoalClearedSnapshot(source, settled, now);
}

export function appendGoalClearedSnapshot(
	sessionManager: Pick<SessionManager, "appendCustomEntry">,
	state: GoalState,
	clearedAt: string,
): string {
	const payload: GoalClearedPayload = {
		version: 2,
		kind: "cleared",
		goalId: state.goalId,
		baseRevision: state.revision ?? 0,
		clearedAt,
	};
	const entryId = sessionManager.appendCustomEntry(GOAL_STATE_CUSTOM_TYPE, payload);
	goalStateCache.delete(sessionManager);
	return entryId;
}

/** A pruned host receipt stays consumed on the active branch's durable goal journal. */
export function hasRecordedGoalEvidence(
	sessionManager: GoalJournalSource,
	goal: Pick<GoalState, "goalId" | "createdAt">,
	evidenceId: string,
): boolean {
	let batchFound = false;
	for (const record of goalHistory(sessionManager, goal)) {
		if (!record) throw new Error("Cannot verify a host receipt against malformed goal history.");
		const { payload } = record;
		if (payload.kind === "checkpoint") {
			if (batchFound || payload.state.evidence.some((evidence) => evidence.id === evidenceId)) return true;
		} else batchFound ||= payload.events.some((event) => event.type === "add_evidence" && event.id === evidenceId);
	}
	return false;
}

interface GoalStateCacheEntry {
	latestEntryId: string | null;
	state: GoalState | undefined;
}

/**
 * Keyed by the session manager object itself, so the writer (`appendGoalStateSnapshot`, which only
 * sees the append surface) and the reader (`getLatestGoalStateSnapshot`) share one entry.
 */
const goalStateCache = new WeakMap<object, GoalStateCacheEntry>();

function cacheGoalState(
	sessionManager: object,
	latestEntryId: string | null,
	state: GoalState | undefined,
	source?: GoalJournalSource,
): GoalState | undefined {
	// One frozen value per journal position, shared by every reader: its identity changes exactly
	// when the journal does, so a reader compares snapshots by identity instead of deep-comparing
	// two fresh clones, and no reader pays a clone of every event per read.
	const authoritative =
		source && state && state.ownerActivatedAt === undefined
			? recoverLegacyGoalCorrection(source, state, latestEntryId ?? undefined)
			: state;
	const stored = authoritative ? deepFreeze(cloneGoalStateForStorage(authoritative)) : undefined;
	goalStateCache.set(sessionManager, { latestEntryId, state: stored });
	return stored;
}

/**
 * Reconstruct the latest goal from one checkpoint plus linear event batches. Any malformed newest
 * goal journal fails closed instead of skipping backward to an older active state and resurrecting
 * work after corruption.
 *
 * Cost is bounded by what changed since the last read, not by the session. The journal appends an
 * event batch on nearly every request of an active goal (thousands per long session), so a cache
 * keyed only on the newest entry id missed on every read and each miss walked the whole ancestry
 * back to the checkpoint, replaying every batch since -- measured at 9ms growing to 94ms per
 * `get_goal` across one 4,500-request session. The walk now stops at the entry the cache already
 * reflects and replays only the batches after it, and every write primes the cache with the state
 * it just journaled, so the common read after a write is a clone and nothing else.
 */
export function getLatestGoalStateSnapshot(sessionManager: GoalJournalSource): GoalState | undefined {
	const latestEntry = sessionManager.getLatestCustomEntryOnBranch(GOAL_STATE_CUSTOM_TYPE);
	const latestEntryId = latestEntry?.id ?? null;
	const cached = goalStateCache.get(sessionManager);
	if (cached?.latestEntryId === latestEntryId) return cached.state;

	const batches: GoalReplayBatch[] = [];
	let base: GoalState | undefined;
	let entry = latestEntry;
	while (entry) {
		if (cached?.state && entry.id === cached.latestEntryId) {
			base = cached.state;
			break;
		}
		const journal = decodeGoalJournalPayload(entry.data);
		if (journal?.kind === "checkpoint") {
			base = recoverLegacyGoalCorrection(sessionManager, journal.state, entry.id);
			break;
		}
		if (journal?.kind !== "events" || entry.parentId === null) break;
		const previousEntry = sessionManager.getLatestCustomEntryOnBranch(GOAL_STATE_CUSTOM_TYPE, entry.parentId);
		if (!previousEntry) break;
		batches.push({ payload: journal, entryId: entry.id, targetEntryId: previousEntry.id });
		entry = previousEntry;
	}
	return cacheGoalState(sessionManager, latestEntryId, base && replayGoalEventBatches(base, batches.reverse()));
}
