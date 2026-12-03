/** Binds delegate status to the session's durable claims, results and review lifecycle. */
import { acknowledgeWorkerClaimReview } from "../delegation/session-worker-claim.ts";
import { deriveWorkerDispositionFacts } from "../delegation/worker-disposition.ts";
import type { RuntimeBuilderDeps } from "../runtime-builder.ts";
import type { DelegateStatusDependencies } from "./delegate-status.ts";

export function delegateStatusPort(
	deps: Pick<
		RuntimeBuilderDeps,
		| "getWorkerLaneRecords"
		| "getWorkerClaimSnapshot"
		| "getWorkerResult"
		| "getSessionManager"
		| "onWorkerReviewAcknowledged"
		| "getTaskRuntimeSnapshot"
		| "getGoalStateSnapshot"
	>,
): DelegateStatusDependencies {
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
