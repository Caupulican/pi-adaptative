/** Binds delegate status to the session's durable claims, results and review lifecycle. */
import type { SessionManager } from "../../kernel/node.ts";
import type { LaneRecord } from "../autonomy/lane-tracker.ts";
import { acknowledgeWorkerClaimReview, type WorkerClaimSnapshotPayload } from "../delegation/session-worker-claim.ts";
import { deriveWorkerDispositionFacts } from "../delegation/worker-disposition.ts";
import type { GoalState } from "../goals/goal-state.ts";
import type { WorkerResultContract } from "../orchestration/contracts.ts";
import type { TaskRuntimeProjection } from "../orchestration/task-runtime.ts";
import type { DelegateStatusDependencies } from "./delegate-status.ts";

export interface DelegateStatusWiringDeps {
	getWorkerLaneRecords(): LaneRecord[];
	getWorkerClaimSnapshot(taskId: string, attemptId: string): WorkerClaimSnapshotPayload | undefined;
	getWorkerResult?(attemptId: string): WorkerResultContract | undefined;
	getSessionManager(): SessionManager;
	onWorkerReviewAcknowledged?(): void;
	getTaskRuntimeSnapshot?(): TaskRuntimeProjection | undefined;
	getGoalStateSnapshot(): GoalState | undefined;
}

export function delegateStatusPort(deps: DelegateStatusWiringDeps): DelegateStatusDependencies {
	return {
		getLaneRecords: () => deps.getWorkerLaneRecords(),
		getWorkerClaimSnapshot: (taskId: string, attemptId: string) => deps.getWorkerClaimSnapshot(taskId, attemptId),
		...(deps.getWorkerResult ? { getWorkerResult: (attemptId: string) => deps.getWorkerResult?.(attemptId) } : {}),
		acknowledgeWorkerReview: (requestId) => {
			const result = acknowledgeWorkerClaimReview(deps.getSessionManager(), requestId, undefined, (attemptId) =>
				deps.getWorkerResult?.(attemptId),
			);
			if (result.ok) deps.onWorkerReviewAcknowledged?.();
			return result;
		},
		getWorkerDispositionFacts: (taskId: string, attemptId: string) =>
			deriveWorkerDispositionFacts({
				snapshot: deps.getTaskRuntimeSnapshot?.(),
				goal: deps.getGoalStateSnapshot(),
				laneId: taskId,
				attemptId,
			}),
	};
}
