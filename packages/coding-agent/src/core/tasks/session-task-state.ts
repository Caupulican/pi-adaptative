/** Capture branch-local task progress and guard request projections against a changed session or checklist. */
import type { SessionManager } from "../../kernel/node.ts";
import {
	appendSessionSnapshot,
	getLatestSessionSnapshotOnBranch,
	type SessionSnapshotCodec,
} from "../storage/session-snapshot.ts";
import { cloneTaskStepsState, formatTaskStepsContext, isTaskStepsState, type TaskStepsState } from "./task-state.ts";

export const TASK_STEPS_STATE_CUSTOM_TYPE = "task_steps_state";

const TASK_STEPS_STATE_SNAPSHOT_CODEC: SessionSnapshotCodec<TaskStepsState, "state"> = {
	customType: TASK_STEPS_STATE_CUSTOM_TYPE,
	valueKey: "state",
	isValue: isTaskStepsState,
	clone: cloneTaskStepsState,
};

export function appendTaskStepsStateSnapshot(
	sessionManager: Pick<SessionManager, "appendCustomEntry">,
	state: TaskStepsState,
): string {
	return appendSessionSnapshot(sessionManager, TASK_STEPS_STATE_SNAPSHOT_CODEC, state);
}

/**
 * Most recent VALID task-steps snapshot on the active branch. Walks leaf→root ancestry via
 * `getLatestCustomEntryOnBranch`, skipping entries whose payload fails to decode and resuming
 * the search from that entry's parent, so an older valid snapshot still wins over a newer
 * malformed one (matches the pre-branch-scoping flat-list resolution semantics).
 */
export function getLatestTaskStepsStateSnapshot(
	sessionManager: Pick<SessionManager, "getLatestCustomEntryOnBranch">,
): TaskStepsState | undefined {
	return getLatestSessionSnapshotOnBranch(sessionManager, TASK_STEPS_STATE_SNAPSHOT_CODEC);
}

export interface TaskStepsContextPlan {
	readonly content: string | undefined;
	isCurrent(): boolean;
}

/** Project once; the branch-local snapshot head identifies the state used by the projection. */
export function captureSessionTaskStepsContext(session: SessionManager): TaskStepsContextPlan {
	const assertBranch = session.captureBranchContext();
	const entry = session.getLatestCustomEntryOnBranch(TASK_STEPS_STATE_CUSTOM_TYPE);
	const entryData = entry?.data;
	const state = getLatestTaskStepsStateSnapshot(session);
	return {
		content: state ? formatTaskStepsContext(state, 12) : undefined,
		isCurrent: () => {
			try {
				assertBranch();
			} catch {
				return false;
			}
			const current = session.getLatestCustomEntryOnBranch(TASK_STEPS_STATE_CUSTOM_TYPE);
			return current === entry && current?.data === entryData;
		},
	};
}
