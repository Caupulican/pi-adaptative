/** Decodes both generations of goal history and replays canonical event batches against their checkpoint. */
import type { SessionManager } from "../../kernel/node.ts";
import { GOAL_STATE_CUSTOM_TYPE } from "../../kernel/session/session-entries.ts";
import { isNonNegativeSafeInteger, isPlainRecord } from "../util/value-guards.ts";
import {
	applyGoalEvent,
	type GoalEvent,
	type GoalState,
	isGoalEvent,
	isGoalState,
	MAX_GOAL_EVENT_HISTORY,
} from "./goal-state.ts";

export type GoalJournalSource = Pick<SessionManager, "getLatestCustomEntryOnBranch">;

export interface GoalEventBatchPayload {
	proofLifecycle?: "current";
	version: 2;
	kind: "events";
	goalId: string;
	baseRevision: number;
	events: readonly GoalEvent[];
}

export interface GoalCheckpointPayload {
	version: 2;
	kind: "checkpoint";
	opensWorkUnit?: true;
	state: GoalState;
}

export interface GoalClearedPayload {
	version: 2;
	kind: "cleared";
	goalId: string;
	baseRevision: number;
	clearedAt: string;
}

type GoalJournalPayload = GoalEventBatchPayload | GoalCheckpointPayload | GoalClearedPayload;

/** Borrow validated journal data for synchronous reads. The writer and published cache each own a detached copy. */
export function decodeGoalJournalPayload(data: unknown): GoalJournalPayload | undefined {
	if (!isPlainRecord(data)) return undefined;
	if (data.version === 1 || (data.version === 2 && data.kind === "checkpoint")) {
		if (!isGoalState(data.state)) return undefined;
		return {
			version: 2,
			kind: "checkpoint",
			...(data.version === 2 && data.opensWorkUnit === true ? { opensWorkUnit: true as const } : {}),
			state: data.state,
		};
	}
	if (data.version !== 2) return undefined;
	if (data.kind === "cleared") {
		if (
			typeof data.goalId !== "string" ||
			!isNonNegativeSafeInteger(data.baseRevision) ||
			typeof data.clearedAt !== "string"
		) {
			return undefined;
		}
		return {
			version: 2,
			kind: "cleared",
			goalId: data.goalId,
			baseRevision: data.baseRevision,
			clearedAt: data.clearedAt,
		};
	}
	if (data.kind !== "events" || (data.proofLifecycle !== undefined && data.proofLifecycle !== "current"))
		return undefined;
	if (
		typeof data.goalId !== "string" ||
		!isNonNegativeSafeInteger(data.baseRevision) ||
		!Array.isArray(data.events) ||
		data.events.length === 0 ||
		data.events.length > MAX_GOAL_EVENT_HISTORY ||
		!data.events.every(isGoalEvent)
	) {
		return undefined;
	}
	return {
		version: 2,
		kind: "events",
		proofLifecycle: data.proofLifecycle,
		goalId: data.goalId,
		baseRevision: data.baseRevision,
		events: data.events,
	};
}

/** Read one lifetime backwards. Malformed history is distinct from a clear or a different allocation. */
export function* goalHistory(source: GoalJournalSource, goal: Pick<GoalState, "goalId" | "createdAt">, from?: string) {
	let entry = source.getLatestCustomEntryOnBranch(GOAL_STATE_CUSTOM_TYPE, from);
	while (entry) {
		const payload = decodeGoalJournalPayload(entry.data);
		if (!payload) {
			yield undefined;
			return;
		}
		if (payload.kind === "cleared") return;
		if (
			payload.kind === "checkpoint"
				? payload.state.goalId !== goal.goalId || payload.state.createdAt !== goal.createdAt
				: payload.goalId !== goal.goalId
		)
			return;
		yield { id: entry.id, payload };
		if (!entry.parentId) return;
		entry = source.getLatestCustomEntryOnBranch(GOAL_STATE_CUSTOM_TYPE, entry.parentId);
	}
}

export interface GoalReplayBatch {
	payload: GoalEventBatchPayload;
	entryId: string;
	targetEntryId: string;
}

export function replayGoalEventBatches(base: GoalState, batches: readonly GoalReplayBatch[]): GoalState | undefined {
	let state = base;
	for (const { payload: batch, entryId, targetEntryId } of batches) {
		if (batch.goalId !== state.goalId || batch.baseRevision !== (state.revision ?? 0)) return undefined;
		for (const [index, event] of batch.events.entries()) {
			// Only a retained canonical owner edit immediately after a durable completion proves legacy authority.
			const admitted =
				state.status === "completed" && event.type === "edit_goal" && index === 0
					? {
							type: "correct_completed_goal" as const,
							correction: {
								ownerEntryId: entryId,
								revision: (state.revision ?? 0) + 1,
								targetCompletionRevision: state.revision ?? 0,
								targetCompletionEntryId: targetEntryId,
								objective: event.userGoal,
							},
							tokenBudget: event.tokenBudget,
							now: event.now,
						}
					: event;
			try {
				state = applyGoalEvent(state, admitted, batch.proofLifecycle ?? "legacy");
			} catch {
				return undefined;
			}
		}
	}
	return state;
}
