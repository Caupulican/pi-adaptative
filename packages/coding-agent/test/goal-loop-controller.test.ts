import { expect, it, vi } from "vitest";
import { GoalLoopController, type GoalLoopControllerDeps } from "../src/core/goal-loop-controller.ts";
import { createGoalState } from "../src/core/goals/goal-state.ts";

function fixture(onEmptyContinuationRunaway?: GoalLoopControllerDeps["onEmptyContinuationRunaway"]) {
	const goal = createGoalState({ goalId: "fixture-goal", userGoal: "Finish the task", now: "2026-01-01T00:00:00Z" });
	let blocked = false;
	const recordGoalContinuationFailure = vi.fn<GoalLoopControllerDeps["recordGoalContinuationFailure"]>();
	const loop = new GoalLoopController({
		getGoalRuntimeSnapshot: () => ({
			goalState: { ...goal, status: blocked ? "blocked" : "active" },
			continuation: {
				action: blocked ? "stop" : "continue",
				reasonCode: blocked ? "goal_blocked" : "goal_active",
				message: "Fixture continuation",
				openRequirementIds: [],
				blockedRequirementIds: [],
				satisfiedRequirementIds: [],
			},
			stallDetected: false,
			remainingMs: 0,
			inFlightWorkers: 0,
			workerClaims: [],
			learningDecisions: [],
		}),
		prompt: async () => ({ outcome: "completed", endedEmpty: true }),
		recordGoalContinuationPass: () => undefined,
		recordGoalContinuationFailure,
		markGoalBudgetLimited: () => undefined,
		onEmptyContinuationRunaway,
	});
	return {
		run: () => loop.continueGoalLoop({ maxTurns: 6, maxStallTurns: 10 }),
		block: () => {
			blocked = true;
		},
		recordGoalContinuationFailure,
	};
}

it("lets the first empty strike recover and stops on the second handled strike", async () => {
	const guard = vi.fn();
	const loop = fixture(guard);
	guard.mockImplementationOnce(() => undefined).mockImplementationOnce(loop.block);
	await expect(loop.run()).resolves.toMatchObject({
		turnsSubmitted: 4,
		stopReason: "continuation_not_allowed",
		finalSnapshot: { goalState: { status: "blocked" } },
	});
	expect(guard).toHaveBeenCalledTimes(2);
	expect(loop.recordGoalContinuationFailure).not.toHaveBeenCalled();
});

it.each([
	{ label: "absent", handler: undefined, turns: 2 },
	{ label: "no-op", handler: () => undefined, turns: 4 },
])("bounds empty continuation with a $label handler", async ({ handler, turns }) => {
	const loop = fixture(handler);
	await expect(loop.run()).resolves.toMatchObject({ turnsSubmitted: turns, stopReason: "turn_errored" });
	expect(loop.recordGoalContinuationFailure).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ message: "consecutive empty continuation replies" }),
		"fixture-goal",
	);
});

it("records and rethrows the empty guard's original failure", async () => {
	const failure = new Error("Fixture guard failed");
	const loop = fixture(() => {
		throw failure;
	});
	await expect(loop.run()).rejects.toBe(failure);
	expect(loop.recordGoalContinuationFailure).toHaveBeenCalledExactlyOnceWith(failure, "fixture-goal");
});
