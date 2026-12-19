/** Live admission shared by the goal tools, objective delivery and final goal settlement. */
import { sha256Json } from "../../kernel/utils/sha256.ts";
import type { VerificationObligationTracker } from "../../kernel/verification-obligations.ts";
import { isActiveLaneStatus, type LaneRecord } from "../autonomy/lane-tracker.ts";
import type { BackgroundToolTaskRef } from "../execution/background-tool-task-controller.ts";
import { ObjectiveExecutionInterruptedError } from "../objective-execution/current-objective-execution.ts";
import { goalObjectiveId } from "../orchestration/work-state-projection.ts";
import type { GoalState } from "./goal-state.ts";
import {
	type ApplyGoalActionOptions,
	applyGoalAction,
	type GoalActionResult,
	type OpenTaskStepRef,
} from "./goal-tool-core.ts";

export interface GoalCompletionSources {
	getOpenTaskSteps?(): readonly OpenTaskStepRef[];
	getLaneRecords?(): readonly LaneRecord[];
	getBackgroundToolTasks?(): readonly BackgroundToolTaskRef[];
	getActivePipeline?(): ApplyGoalActionOptions["activePipeline"];
	/** Kernel checks and semantic findings can share an ID but have distinct recovery paths. */
	getVerificationTracker?(): Pick<VerificationObligationTracker, "getActiveIds" | "isBackgroundResultSuperseded">;
	getSemanticFindingIds?(): readonly string[];
	requireVerifiedEvidenceForCompletion?(): boolean;
}

/** Accounting and clarification bookkeeping can advance the snapshot without replacing a reviewed claim. */
export function goalCompletionKey(goal: GoalState): string {
	return sha256Json([
		goal.goalId,
		goal.createdAt,
		goal.executionEpoch ?? 0,
		goal.userGoal,
		goal.ownerCorrection?.ownerEntryId,
		goal.ownerCorrectionProof,
		goal.requirements.map((r) => [r.id, r.status, r.proofKey, r.evidenceIds]),
		goal.evidence.map((e) => [e.id, e.kind, e.uri, e.summary, e.verified, e.outcome, e.requirementKey, e.createdAt]),
	]);
}

export function decideGoalCompletion(
	goal: GoalState | undefined,
	sources: GoalCompletionSources,
	now: string,
): GoalActionResult {
	try {
		const bound = new Set(goal?.requirements.map((r) => r.boundLaneId).filter(Boolean));
		const activeGoalLaneIds = sources
			.getLaneRecords?.()
			.filter(
				(record) =>
					isActiveLaneStatus(record.status) && (record.goalId === goal?.goalId || bound.has(record.laneId)),
			)
			.map((record) => record.laneId);
		const tracker = sources.getVerificationTracker?.();
		const result = applyGoalAction(goal, { action: "complete" }, now, {
			activeGoalLaneIds,
			verificationTracker: tracker,
			openTaskSteps: sources.getOpenTaskSteps?.(),
			backgroundToolTasks: sources.getBackgroundToolTasks?.(),
			activePipeline: sources.getActivePipeline?.(),
			requireVerifiedEvidenceForCompletion: sources.requireVerifiedEvidenceForCompletion?.() ?? true,
		});
		const checks = tracker?.getActiveIds() ?? [];
		const findings = sources.getSemanticFindingIds?.() ?? [];
		if (!checks.length && !findings.length) return result;
		const reasons = ["Cannot transition goal to completed: active verification obligation(s) remain."];
		if (checks.length) reasons.push(`The operator can inspect checks with /verify (${checks.join(", ")}).`);
		if (findings.length)
			reasons.push(`The operator can inspect semantic findings with /verification (${findings.join(", ")}).`);
		const verification = reasons.join("\n");
		return { ok: false, error: result.ok ? verification : `${result.error}\n${verification}` };
	} catch (error) {
		return {
			ok: false,
			error: `Cannot verify goal completion: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

/** Capture the proof a delivery will use, then re-admit each effect against the live session. */
export function prepareGoalCompletion(
	objectiveId: string,
	read: () => GoalState | undefined,
	sources: GoalCompletionSources,
) {
	const goal = read();
	if (!goal || goalObjectiveId(goal.goalId) !== objectiveId) return undefined;
	const key = goalCompletionKey(goal);
	const admitted = decideGoalCompletion(goal, sources, goal.updatedAt);
	return {
		key,
		refusal: admitted.ok ? undefined : admitted.error,
		assertCurrent() {
			const live = read();
			if (!live || goalCompletionKey(live) !== key || !decideGoalCompletion(live, sources, live.updatedAt).ok)
				throw new ObjectiveExecutionInterruptedError("goal_changed");
		},
	};
}
