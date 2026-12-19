/** Session adapters supplying the facts all goal completion paths must join. */

import type { GoalCompletionHostDeps } from "../execution/runtime-ports.ts";
import { resolveActiveProjectPipelineRun } from "../pipelines/run-state.ts";
import { COMPLETION_FINDING_SOURCE } from "../system-one/verification-coordinator.ts";
import { deriveOpenTaskStepRefs } from "../tasks/task-projection.ts";
import type { GoalCompletionSources } from "./goal-completion-admission.ts";

export function sessionGoalCompletionSources(host: GoalCompletionHostDeps, cwd: () => string): GoalCompletionSources {
	return {
		getLaneRecords: () => host.getWorkerLaneRecords(),
		getVerificationTracker: () => host.getVerificationTracker(),
		getSemanticFindingIds: () =>
			host
				.getSystemOneController?.()
				?.verification.status()
				.obligations.filter((item) => item.source !== COMPLETION_FINDING_SOURCE)
				.map((item) => item.id) ?? [],
		getOpenTaskSteps: () => deriveOpenTaskStepRefs(host.getTaskStepsStateSnapshot()),
		getBackgroundToolTasks: () => host.getBackgroundToolTasks(),
		getActivePipeline: () => {
			const run = resolveActiveProjectPipelineRun(cwd(), host.getPipelineRunSnapshot());
			if (!run) return undefined;
			const { runId, pipelineName, goalId, status } = run;
			return { runId, pipelineName, goalId, status };
		},
	};
}
