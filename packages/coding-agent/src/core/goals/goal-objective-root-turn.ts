/** Submit direct and routed goal turns on one branch and read only the reply of the admitted turn. */
import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import {
	GOAL_CONTINUATION_EVENT,
	GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE,
} from "../../kernel/session/parent-input-custom-types.ts";
import type { GoalContinuationTurnOutcome } from "../../kernel/session-contracts.ts";
import {
	assertCurrentGoalObjective,
	type GoalExecutionCustody,
	type GoalForegroundTurn,
	ObjectiveExecutionInterruptedError,
	sameGoalExecution,
} from "../objective-execution/current-objective-execution.ts";
import type { ObjectiveExecutionControllerDeps } from "../objective-execution/objective-execution-controller.ts";
import { objectiveJoinAttempts } from "../objective-execution/objective-readiness.ts";
import { isWaitRecoveryRoute } from "../objective-execution/objective-route-policy.ts";
import { goalObjectiveId } from "../orchestration/work-state-projection.ts";
import type { GoalContinuationDecision } from "./goal-continuation-controller.ts";
import { EXPIRED_WORKER_RECHECK_MS } from "./goal-continuation-defaults.ts";
import {
	getContinuationTurnOutcome,
	ObjectiveRootTurnErroredError,
	ObjectiveRootTurnInterruptedError,
} from "./goal-execution-errors.ts";
import type { GoalRuntimeSnapshot } from "./goal-runtime-snapshot.ts";
import type { GoalSessionControllerDeps } from "./goal-session-controller.ts";
import type { GoalState } from "./goal-state.ts";

type TurnHost = Pick<
	GoalSessionControllerDeps,
	"getSessionManager" | "getModel" | "prompt" | "runtimeFacts" | "waitForObjectiveWorkers"
>;

function joinedGoalAttempts(host: TurnHost, goal: GoalState) {
	const runtime = host.runtimeFacts().taskRuntime;
	return runtime
		? objectiveJoinAttempts(runtime, goalObjectiveId(goal.goalId), host.getSessionManager().getCwd())
		: [];
}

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
	decision?: GoalContinuationDecision;
}

interface AdmittedRootTurn {
	result?: GoalContinuationTurnOutcome;
	completedGoal?: GoalState;
	recoveringWait: boolean;
}

/** A completed recovery with no new evidence yields to the existing goal alarm. Reads never move the deadline. */
export function waitAfterRecovery(
	host: TurnHost,
	goal: GoalState,
	identity: NonNullable<GoalContinuationDecision["timeoutIdentity"]>,
	now: number,
) {
	const assertBranch = captureGoalBranch(host);
	const deadline = now + EXPIRED_WORKER_RECHECK_MS;
	return (snapshot: GoalRuntimeSnapshot, current: number): GoalContinuationDecision | undefined => {
		const { continuation } = snapshot;
		if (
			current >= deadline ||
			!sameGoalExecution(goal, snapshot.goalState) ||
			continuation.reasonCode !== "worker_wait_timeout" ||
			!isDeepStrictEqual(identity, continuation.timeoutIdentity)
		)
			return undefined;
		try {
			assertBranch();
		} catch {
			return undefined;
		}
		return {
			...continuation,
			action: "waiting",
			reasonCode: "worker_recovery_backoff",
			resumeAt: new Date(deadline).toISOString(),
			message:
				"Recovery found no new result. Waiting briefly for the assigned work to change before checking again.",
		};
	};
}

const activePass = new AsyncLocalStorage<GoalPass>();

/** A goal edit or completion invalidates control effects, not the turn already spent on this branch. */
export async function runGoalPass<T>(
	host: TurnHost,
	decision: GoalContinuationDecision,
	run: () => Promise<T>,
	charge: (outcome?: GoalContinuationTurnOutcome["outcome"]) => void,
) {
	const pass: GoalPass = { host, decision };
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
	pass.decision = undefined;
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
	isCurrent: (decision: GoalContinuationDecision) => boolean,
	admit: (turn: GoalForegroundTurn | undefined, decision?: GoalContinuationDecision) => boolean,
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
		const decision = pass?.host === deps ? pass.decision : undefined;
		const recoveringWait = decision?.reasonCode === "worker_wait_timeout" && (!route || isWaitRecoveryRoute(route));
		const first = manager.getEntryCount();
		const foreground = goal && custody.openForeground(goal, signal, route);
		let turn: AdmittedRootTurn | undefined;
		try {
			if (recoveringWait && !route && goal) {
				const attempts = joinedGoalAttempts(deps, goal);
				if (attempts.length) {
					await deps.waitForObjectiveWorkers(
						{ inFlightAttempts: attempts, recovery: true },
						foreground?.signal ?? signal,
					);
					(foreground?.signal ?? signal)?.throwIfAborted();
					throw new ObjectiveExecutionInterruptedError("continuation_changed");
				}
			}
			await deps.prompt(text, {
				expandPromptTemplates: false,
				processSlashCommands: false,
				autoContinueGoal: false,
				internalContextType: GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE,
				goalExecutionId: goal?.goalId,
				signal: foreground?.signal ?? signal,
				assertGoalExecutionCurrent() {
					(foreground?.signal ?? signal)?.throwIfAborted();
					assertCurrent();
					if (recoveringWait && (!isCurrent(decision) || (goal && joinedGoalAttempts(deps, goal).length > 0)))
						throw new ObjectiveExecutionInterruptedError("continuation_changed");
				},
				onGoalExecutionStart() {
					if (turn || !admit(foreground, decision)) return;
					turn = { recoveringWait };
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
			const result = await submit(GOAL_CONTINUATION_EVENT, goal, route, signal, submitted);
			if (!result || result.outcome === "interrupted") throw new ObjectiveRootTurnInterruptedError();
			if (result.outcome === "errored")
				throw new ObjectiveRootTurnErroredError(result.errorMessage ?? "provider error");
		},
	};
	return { submit, executor };
}
