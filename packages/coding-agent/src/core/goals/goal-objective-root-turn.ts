/** Submit direct and routed goal turns on one branch and read only the reply of the admitted turn. */
import { AsyncLocalStorage } from "node:async_hooks";
import type { GoalContinuationTurnOutcome } from "../agent-session-contracts.ts";
import {
	assertCurrentGoalObjective,
	type GoalExecutionCustody,
	type GoalForegroundTurn,
	ObjectiveExecutionInterruptedError,
} from "../objective-execution/current-objective-execution.ts";
import type { ObjectiveExecutionControllerDeps } from "../objective-execution/objective-execution-controller.ts";
import { buildObjectiveRoutePrompt, GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE } from "./goal-continuation-prompt.ts";
import {
	getContinuationTurnOutcome,
	ObjectiveRootTurnErroredError,
	ObjectiveRootTurnInterruptedError,
} from "./goal-execution-errors.ts";
import type { GoalSessionControllerDeps } from "./goal-session-controller.ts";
import type { GoalState } from "./goal-state.ts";

type TurnHost = Pick<GoalSessionControllerDeps, "getSessionManager" | "getModel" | "prompt">;

export function captureGoalBranch(deps: Pick<TurnHost, "getSessionManager">) {
	const manager = deps.getSessionManager();
	const assertBranch = manager.captureBranchContext();
	return () => {
		if (deps.getSessionManager() !== manager) throw new ObjectiveExecutionInterruptedError("session_replaced");
		try {
			assertBranch();
		} catch {
			throw new ObjectiveExecutionInterruptedError("session_replaced");
		}
	};
}

/** Root admission belongs to this async route, even if another continuation is awaiting a worker. */
interface GoalPass {
	host?: TurnHost;
	turn?: AdmittedRootTurn;
}

interface AdmittedRootTurn {
	result?: GoalContinuationTurnOutcome;
	completedGoal?: GoalState;
}

const activePass = new AsyncLocalStorage<GoalPass>();

/** A goal edit or completion invalidates control effects, not the turn already spent on this branch. */
export async function runGoalPass<T>(
	host: TurnHost,
	run: () => Promise<T>,
	charge: (outcome?: GoalContinuationTurnOutcome["outcome"]) => void,
) {
	const pass: GoalPass = { host };
	const assertCurrent = captureGoalBranch(host);
	const result = await activePass
		.run(pass, async () => run())
		.then(
			(value) => ({ value }),
			(error: unknown) => ({ error }),
		);
	const { turn } = pass;
	// Descendant background jobs may outlive this cycle. Release the session and its result now.
	pass.host = undefined;
	pass.turn = undefined;
	try {
		assertCurrent();
		if (
			"error" in result &&
			result.error instanceof ObjectiveExecutionInterruptedError &&
			(result.error.reason === "session_disposed" || result.error.reason === "session_replaced")
		)
			throw result.error;
		if (turn) charge(turn.result?.outcome);
		return { ...result, turn };
	} catch (error) {
		return { error, turn };
	}
}

/** Both strategies hold the same foreground lifetime, from preparation through the final report. */
export function createGoalTurns(
	deps: TurnHost,
	custody: GoalExecutionCustody,
	readGoal: () => GoalState | undefined,
	admit: (turn: GoalForegroundTurn | undefined) => boolean,
) {
	async function submit(
		text: string,
		goal?: GoalState,
		route?: GoalForegroundTurn["route"],
		signal?: AbortSignal,
		submitted?: () => void,
	) {
		signal?.throwIfAborted();
		const manager = deps.getSessionManager();
		const assertCurrent = captureGoalBranch(deps);
		const pass = activePass.getStore();
		const first = manager.getEntryCount();
		const foreground = goal && custody.openForeground(goal, signal, route);
		let turn: AdmittedRootTurn | undefined;
		try {
			await deps.prompt(text, {
				expandPromptTemplates: false,
				processSlashCommands: false,
				autoContinueGoal: false,
				internalContextType: GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE,
				goalExecutionId: goal?.goalId,
				signal: foreground?.signal ?? signal,
				onGoalExecutionStart() {
					if (turn || !admit(foreground)) return;
					turn = {};
					if (pass?.host === deps) pass.turn = turn;
					submitted?.();
				},
			});
			assertCurrent();
			if (!turn) return;
			turn.completedGoal = foreground?.completedGoal;
			turn.result = getContinuationTurnOutcome(manager, first, deps.getModel()?.provider);
			return turn.result;
		} finally {
			foreground?.release();
		}
	}

	const executor: NonNullable<ObjectiveExecutionControllerDeps["rootExecutor"]> = {
		reportsAdmission: true,
		execute: async (route, signal, submitted) => {
			const goal = assertCurrentGoalObjective(route.objective_id, readGoal());
			const result = await submit(buildObjectiveRoutePrompt(route).text, goal, route, signal, submitted);
			if (!result || result.outcome === "interrupted") throw new ObjectiveRootTurnInterruptedError();
			if (result.outcome === "errored")
				throw new ObjectiveRootTurnErroredError(result.errorMessage ?? "provider error");
		},
	};
	return { submit, executor };
}
