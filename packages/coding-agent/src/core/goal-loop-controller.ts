/** Drives the session's bounded continuation. A routed cycle can move work without submitting a root turn. */
import type { AgentRunawayStopInfo } from "../kernel/loop-config.ts";
import { createEmptyPassRunawayTracker } from "../kernel/reliability/empty-turn-guard.ts";
import { isContinuationNotAdmitted } from "../kernel/run-admission.ts";
import type {
	GoalContinuationLoopOptions,
	GoalContinuationLoopResult,
	GoalContinuationLoopStopReason,
	GoalContinuationOnceOptions,
	GoalContinuationOnceResult,
	GoalContinuationTurnOutcome,
} from "./agent-session-contracts.ts";
import { buildGoalContinuationPrompt } from "./goals/goal-continuation-prompt.ts";
import { GoalBudgetExhaustedError } from "./goals/goal-execution-errors.ts";
import type { GoalRuntimeSnapshot, GoalRuntimeSnapshotSettings } from "./goals/goal-runtime-snapshot.ts";
import { type GoalState, isGoalExecutionActive } from "./goals/goal-state.ts";
import {
	ObjectiveExecutionInterruptedError,
	sameGoalExecution,
	sameGoalInstance,
} from "./objective-execution/current-objective-execution.ts";

export function goalBudgetExhaustion(state: GoalState): string | undefined {
	if (
		isGoalExecutionActive(state.status) &&
		state.tokenBudget !== undefined &&
		(state.tokensUsed ?? 0) >= state.tokenBudget
	) {
		return `token budget exhausted (${state.tokensUsed ?? 0}/${state.tokenBudget})`;
	}
	return undefined;
}

export interface GoalLoopControllerDeps {
	getGoalRuntimeSnapshot(settings: GoalRuntimeSnapshotSettings): GoalRuntimeSnapshot;
	prompt(
		text: string,
		goal: GoalState,
		decision: GoalRuntimeSnapshot["continuation"],
	): Promise<GoalContinuationTurnOutcome | undefined>;
	reopenUnsupportedCompletion?(): boolean;
	recordGoalContinuationFailure(error: unknown, goal: GoalState): void;
	markGoalBudgetLimited(reason: string): void;
	notifyContinuationEvaluated?(snapshot: GoalRuntimeSnapshot): Promise<void> | void;
	onEmptyContinuationRunaway?(info: AgentRunawayStopInfo): void;
	hasActiveSelfCompaction?(): boolean;
}

type LoopPass = GoalContinuationOnceResult & { stopReason?: GoalContinuationLoopStopReason };

function pauseReason(snapshot: GoalRuntimeSnapshot): GoalContinuationLoopStopReason {
	return snapshot.continuation.action === "waiting" ? "worker_in_flight" : "continuation_not_allowed";
}

export class GoalLoopController {
	private readonly deps: GoalLoopControllerDeps;

	constructor(deps: GoalLoopControllerDeps) {
		this.deps = deps;
	}

	continueGoalOnce(options: GoalContinuationOnceOptions): Promise<GoalContinuationOnceResult> {
		return this.submit(this.deps.getGoalRuntimeSnapshot(options), options);
	}

	private async submit(
		snapshot: GoalRuntimeSnapshot,
		options: GoalContinuationOnceOptions,
	): Promise<GoalContinuationOnceResult> {
		const evaluation = this.deps.notifyContinuationEvaluated?.(snapshot);
		if (evaluation) {
			await evaluation;
			// A shadow route is advisory. It can outlive the branch or the owner's permission to continue.
			const current = this.deps.getGoalRuntimeSnapshot({ maxStallTurns: options.maxStallTurns });
			if (!snapshot.goalState || !sameGoalExecution(snapshot.goalState, current.goalState))
				return { submitted: false, snapshot: current };
			snapshot = current;
		}
		const goal = snapshot.goalState;
		if (!goal || snapshot.continuation.action !== "continue" || this.deps.hasActiveSelfCompaction?.()) {
			return { submitted: false, snapshot };
		}
		const prompt = buildGoalContinuationPrompt();
		let turn: GoalContinuationTurnOutcome | undefined;
		try {
			turn = await this.deps.prompt(prompt.text, goal, snapshot.continuation);
		} catch (error) {
			if (error instanceof ObjectiveExecutionInterruptedError && error.reason === "continuation_changed")
				return { submitted: false, snapshot: this.deps.getGoalRuntimeSnapshot(options) };
			if (
				!(
					isContinuationNotAdmitted(error) ||
					error instanceof GoalBudgetExhaustedError ||
					error instanceof ObjectiveExecutionInterruptedError
				)
			)
				this.deps.recordGoalContinuationFailure(error, goal);
			throw error;
		}
		if (!turn) return { submitted: false, snapshot, turnOutcome: "interrupted" };
		if (turn.outcome === "errored")
			this.deps.recordGoalContinuationFailure(new Error(turn.errorMessage ?? "provider turn ended in error"), goal);
		return {
			submitted: true,
			snapshot,
			prompt,
			turnOutcome: turn.outcome,
			...(turn.errorMessage ? { turnError: turn.errorMessage } : {}),
			...(turn.endedEmpty ? { endedEmpty: true } : {}),
		};
	}

	async continueGoalLoop(
		options: GoalContinuationLoopOptions,
		route?: (before: GoalRuntimeSnapshot) => Promise<LoopPass>,
	): Promise<GoalContinuationLoopResult> {
		const { maxTurns, maxWallClockMinutes, maxStallTurns, now = Date.now } = options;
		if (!Number.isSafeInteger(maxTurns) || maxTurns < 0)
			throw new Error("Goal continuation maxTurns must be a non-negative safe integer; 0 means unbounded.");

		const start = now();
		const limit =
			typeof maxWallClockMinutes === "number" && maxWallClockMinutes > 0 ? maxWallClockMinutes * 60_000 : undefined;
		let turnsSubmitted = 0;
		let strikes = 0;
		const empty = createEmptyPassRunawayTracker(this.deps.onEmptyContinuationRunaway);
		const snapshot = () => this.deps.getGoalRuntimeSnapshot({ maxStallTurns });
		const stop = (
			stopReason: GoalContinuationLoopStopReason,
			finalSnapshot = snapshot(),
		): GoalContinuationLoopResult => ({ turnsSubmitted, stopReason, finalSnapshot });
		const exhausted = (goal: GoalState) => {
			const reason = goalBudgetExhaustion(goal);
			if (reason) this.deps.markGoalBudgetLimited(reason);
			return reason !== undefined;
		};

		for (;;) {
			if (this.deps.hasActiveSelfCompaction?.()) return stop("continuation_not_allowed");
			if (maxTurns && turnsSubmitted >= maxTurns) return stop("max_turns_reached");
			if (limit !== undefined && now() - start >= limit) return stop("wall_clock_budget_reached");
			const before = snapshot();
			const goal = before.goalState;
			if (!route && goal?.status === "completed" && this.deps.reopenUnsupportedCompletion?.()) continue;
			if (!goal || (!route && before.continuation.action !== "continue")) return stop(pauseReason(before), before);
			if (exhausted(goal)) return stop("goal_budget_exhausted");

			let pass: LoopPass;
			try {
				pass = route ? await route(before) : await this.submit(before, options);
			} catch (error) {
				if (error instanceof GoalBudgetExhaustedError) return stop("goal_budget_exhausted");
				if (error instanceof ObjectiveExecutionInterruptedError)
					return stop(error.reason === "session_disposed" ? "session_disposed" : "continuation_not_allowed");
				throw error;
			}
			if (pass.submitted) turnsSubmitted++;
			if (pass.stopReason === "session_disposed") return stop(pass.stopReason, pass.snapshot);
			// Only the live generation may be stopped, charged for a failure or sent through recovery.
			let after = snapshot();
			const current = after.goalState;
			if (!current || !sameGoalInstance(goal, current)) return stop("continuation_not_allowed", after);
			if (current.status === "budget_limited") return stop("goal_budget_exhausted", after);
			const unchanged = sameGoalExecution(goal, current);
			if (unchanged && exhausted(current)) return stop("goal_budget_exhausted");
			if (pass.turnOutcome === "errored") return stop("turn_errored", after);
			if (!route && after.continuation.action !== "continue") return stop(pauseReason(after), after);
			if (pass.turnOutcome === "interrupted") return stop("turn_interrupted", after);
			if (pass.stopReason) return stop(pass.stopReason, after);
			if (pass.continuationRestartScheduled) return stop("continuation_not_allowed", after);
			if (!unchanged) {
				// A primary cycle can deliberately reopen a completed goal without submitting a turn.
				if (
					route &&
					!pass.submitted &&
					goal.status === "completed" &&
					pass.snapshot.goalState &&
					sameGoalExecution(pass.snapshot.goalState, current) &&
					isGoalExecutionActive(current.status)
				)
					continue;
				return stop(pauseReason(after), after);
			}
			if (!pass.submitted) {
				if (!route) return stop(pauseReason(after), after);
				continue;
			}
			try {
				if (!empty.record(pass.endedEmpty === true)) continue;
			} catch (error) {
				this.deps.recordGoalContinuationFailure(error, goal);
				throw error;
			}
			// One handled strike can recover. A missing or ineffective handler must not spin forever.
			strikes++;
			after = snapshot();
			if (after.continuation.action !== "continue") return stop(pauseReason(after), after);
			if (!after.goalState || !sameGoalInstance(goal, after.goalState))
				return stop("continuation_not_allowed", after);
			if (!this.deps.onEmptyContinuationRunaway || strikes >= 2) {
				this.deps.recordGoalContinuationFailure(new Error("consecutive empty continuation replies"), goal);
				after = snapshot();
				return stop(after.continuation.action === "continue" ? "turn_errored" : pauseReason(after), after);
			}
		}
	}
}
