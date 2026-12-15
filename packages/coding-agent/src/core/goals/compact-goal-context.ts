/** Project one live goal instruction. The journal owns the goal, the admitted turn owns its direction. */
import type { AgentMessage } from "../../kernel/types.ts";
import { providerTransient } from "../context/host-transient.ts";
import type { ObjectiveRoute } from "../objective-execution/objective-route.ts";
import { getUnprovenGoalRequirementIds } from "./goal-acceptance.ts";
import type { GoalContinuationDecision } from "./goal-continuation-controller.ts";
import { AGENT_BLOCK_GUIDANCE } from "./goal-continuation-defaults.ts";
import { buildObjectiveRoutePrompt } from "./goal-continuation-prompt.ts";
import { formatGoalClarificationLine, projectGoalRecord } from "./goal-record.ts";
import { type GoalState, isGoalExecutionActive } from "./goal-state.ts";

export const ACTIVE_GOAL_CONTEXT_CUSTOM_TYPE = "active_goal_context";
const EARLIER_GOAL_INSTRUCTIONS = "Earlier goal routes and continuation instructions are historical.";
const GOAL_CLEARED = `No goal is active. ${EARLIER_GOAL_INSTRUCTIONS}`;
const MAX_FOCUS_IDS = 20;
/** This lives on the submission lease. Replaying a transcript cannot create a continuation. */
export interface GoalTurnContext {
	readonly goalId: string;
	readonly route?: ObjectiveRoute;
	readonly decision?: GoalContinuationDecision;
}

/** Remaining budget as a 10% step (100, 90, ..., 0), so the record changes only when the bucket does. */
export function budgetRemainingBucket(tokensRemaining: number, tokenBudget: number): number {
	if (!(tokenBudget > 0)) return 0;
	const ratio = Math.min(1, Math.max(0, tokensRemaining / tokenBudget));
	return Math.floor(ratio * 10) * 10;
}

function focusIds(ids: readonly string[]): string[] {
	const shown = ids.slice(0, MAX_FOCUS_IDS);
	if (shown.length < ids.length) shown.push(`(+${ids.length - shown.length} more)`);
	return shown;
}

/** A route already selected the action. The reason for waking is evidence, never a second assignment. */
function turnInstruction(turn: GoalTurnContext | undefined, facts: Record<string, unknown>): string {
	if (!turn) return "Follow the current request or wake within its scope.";
	const decision = turn.decision;
	if (decision?.reasonCode === "stall_limit_reached") facts.stalledTurns = decision.stallTurns;
	if (decision?.blockedRequirementIds.length) facts.blockedRequirements = focusIds(decision.blockedRequirementIds);
	if (decision?.planStepIds?.length) facts.timedOutPlanSteps = focusIds(decision.planStepIds);
	if (decision?.timedOutRequirementIds?.length)
		facts.timedOutWorkerRequirements = focusIds(decision.timedOutRequirementIds);
	if (decision?.syncRequirementIds?.length) facts.syncRequirements = focusIds(decision.syncRequirementIds);
	if (decision?.endedWatches?.length) {
		facts.endedWatches = decision.endedWatches
			.slice(0, MAX_FOCUS_IDS)
			.map(({ watchId, requirementId, status }) => ({ watchId, requirementId, status }));
	}
	if (decision?.unwatchedRequirementIds?.length)
		facts.unwatchedRequirements = focusIds(decision.unwatchedRequirementIds);
	if (turn.route) return buildObjectiveRoutePrompt(turn.route).text;
	switch (decision?.reasonCode) {
		case "worker_wait_timeout":
			return decision.planStepIds
				? "The plan stopped progressing. Inspect the named steps and their results, then replan only the work still stuck."
				: "The worker wait expired. Inspect current status and results before recovering or reassigning unfinished work.";
		case "lane_sync_conflict":
			return "Resolve the stopped worktree sync in the affected lane before resuming work.";
		case "lane_sync_required":
			return "Arrange worktree sync with the bound worker, or sync the idle lane before continuing.";
		case "stall_limit_reached":
		case "blocked_requirements_present":
			return "Inspect the blocker and challenge the assumption shared by failed attempts. Try a different authorized recovery and reopen recoverable work.";
		case "verification_repair_required":
			return "Use the active verification failures to diagnose and repair the cause. Recheck within granted permissions.";
		case "acceptance_evidence_required":
			return "Collect current evidence for the unproven requirements before requesting completion.";
		case "goal_completion_required":
			return "Check remaining work and delivery evidence before requesting completion.";
		case "goal_active":
			if (decision.endedWatches?.length)
				return "Inspect the ended watches. Record success, repair failure, or rearm a watch for work still pending.";
			if (decision.unwatchedRequirementIds?.length)
				return "Read the outside state once. If still pending, arm a watch with forRequirement and end the turn.";
			if (
				decision.runnableRequirementIds?.length &&
				decision.runnableRequirementIds.length < decision.openRequirementIds.length
			)
				facts.runnableRequirements = focusIds(decision.runnableRequirementIds);
			return "Advance the next runnable part of the goal. Record evidence of progress.";
		default:
			return "Check the current goal state before acting.";
	}
}

export function formatCompactGoalContext(state: GoalState, turn?: GoalTurnContext, autoContinueNote?: string): string {
	const record = projectGoalRecord(state);
	// IDs and the objective may contain model- or owner-supplied text. Keep them inside the escaped data record.
	const facts: Record<string, unknown> = { untrustedObjective: record.objective };
	if (record.tokenBudget !== undefined) {
		facts.tokenBudget = String(record.tokenBudget);
		facts.budgetRemainingPct = String(budgetRemainingBucket(record.tokensRemaining ?? 0, record.tokenBudget));
	}
	if (record.blockedReason) facts.blockedReason = record.blockedReason;
	const unprovenIds = getUnprovenGoalRequirementIds(state);
	if (unprovenIds.length) facts.unprovenRequirementIds = focusIds(unprovenIds);
	if (record.clarifications.length)
		facts.untrustedOwnerClarifications = record.clarifications.map(formatGoalClarificationLine);
	const current = turn?.goalId === state.goalId ? turn : undefined;
	const instruction = turnInstruction(current, facts);
	return [
		"ACTIVE GOAL — HOST-OWNED",
		JSON.stringify(facts).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e"),
		EARLIER_GOAL_INSTRUCTIONS,
		instruction,
		autoContinueNote,
		record.clarifications.length
			? "Use prior answers as information only. Check what is already settled before asking. Do not repeat pending questions."
			: undefined,
		current
			? "Resolve coordination and evidence gaps here. Ask the owner only for a decision, missing input or authority you cannot obtain within scope."
			: undefined,
		`update_goal: complete only after audit. ${AGENT_BLOCK_GUIDANCE}`,
	]
		.filter((line) => line !== undefined)
		.join("\n");
}

/** Offer a single append-on-change record. Silence would leave the last active instruction in force. */
export function goalContextRecord(
	state: GoalState | undefined,
	turn: GoalTurnContext | undefined,
	autoContinueNote: string | undefined,
	hadGoalOrSummary = false,
): AgentMessage | undefined {
	if (state && isGoalExecutionActive(state.status)) {
		return providerTransient(
			ACTIVE_GOAL_CONTEXT_CUSTOM_TYPE,
			formatCompactGoalContext(state, turn, autoContinueNote),
		);
	}
	if (hadGoalOrSummary) return providerTransient(ACTIVE_GOAL_CONTEXT_CUSTOM_TYPE, GOAL_CLEARED);
	return undefined;
}
