/** Admission judgments over a single authoritative objective snapshot. */
import type { TaskRuntimeProjection } from "../orchestration/task-runtime-state.ts";
import {
	SteeringJudgmentUnavailableError,
	SteeringSemanticFailedError,
	type SystemOneSteeringPlane,
} from "../steering/index.ts";

/** Doubt may lead to gathering evidence. A decisive rejection still stops admission. */
export function isReversibleDoubtOrOutage(err: unknown): boolean {
	if (err instanceof SteeringJudgmentUnavailableError) return err.authority === "reversible_work";
	return err instanceof SteeringSemanticFailedError && err.outcome === "gather_more";
}

export async function requireObjectiveAdmission(
	plane: SystemOneSteeringPlane,
	runtime: TaskRuntimeProjection,
	objectiveId: string,
	signal?: AbortSignal,
): Promise<void> {
	const objective = runtime.objectives[objectiveId]?.objective;
	const settled = await plane.requireCertificates(
		["JEV-001", "JEV-002", "JEV-003"],
		{
			objectiveId,
			title: objective?.title ?? objectiveId,
			request: objective?.description ?? objectiveId,
			constraints: objective?.constraints ?? [],
			acceptanceCriteria: objective?.acceptanceCriteria ?? [],
		},
		{ objectiveId, signal },
	);
	for (const outcome of settled) {
		if (outcome.status === "rejected" && !isReversibleDoubtOrOutage(outcome.reason)) throw outcome.reason;
	}
}
