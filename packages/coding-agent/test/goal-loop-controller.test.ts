import { expect, it, vi } from "vitest";
import { GoalLoopController, type GoalLoopControllerDeps } from "../src/core/goal-loop-controller.ts";
import { createGoalState } from "../src/core/goals/goal-state.ts";

function fixture(onEmptyContinuationRunaway?: GoalLoopControllerDeps["onEmptyContinuationRunaway"]) {
	const goal = createGoalState({ goalId: "fixture-goal", userGoal: "Finish the task", now: "2026-01-01T00:00:00Z" });
	let blocked = false;
	const recordGoalContinuationFailure = vi.fn<GoalLoopControllerDeps["recordGoalContinuationFailure"]>();
	const markGoalBudgetLimited = vi.fn();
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
		recordGoalContinuationFailure,
		markGoalBudgetLimited,
		onEmptyContinuationRunaway,
	});
	return {
		goal,
		markGoalBudgetLimited,
		loop,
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
		expect.objectContaining({ goalId: "fixture-goal" }),
	);
});

it("records and rethrows the empty guard's original failure", async () => {
	const failure = new Error("Fixture guard failed");
	const loop = fixture(() => {
		throw failure;
	});
	await expect(loop.run()).rejects.toBe(failure);
	expect(loop.recordGoalContinuationFailure).toHaveBeenCalledExactlyOnceWith(
		failure,
		expect.objectContaining({ goalId: "fixture-goal" }),
	);
});

it.each(["budget", "empty"] as const)("ignores stale %s effects after same-id owner edits", async (effect) => {
	const empty = vi.fn();
	const { loop, goal, markGoalBudgetLimited, recordGoalContinuationFailure } = fixture(empty);
	let turns = 0;
	const result = await loop.continueGoalLoop({ maxTurns: 2, maxStallTurns: 10 }, async (snapshot) => {
		if (++turns === 2) {
			// The owner edited the same goal after the route assembled its result.
			goal.executionEpoch = 2;
			if (effect === "budget") {
				snapshot.goalState = { ...goal, executionEpoch: 0, tokenBudget: 1, tokensUsed: 1 };
			}
		}
		return { snapshot, submitted: true, endedEmpty: true };
	});
	expect(result).toMatchObject({
		turnsSubmitted: 2,
		stopReason: "continuation_not_allowed",
		finalSnapshot: { goalState: { executionEpoch: 2 } },
	});
	expect(empty).not.toHaveBeenCalled();
	expect(markGoalBudgetLimited).not.toHaveBeenCalled();
	expect(recordGoalContinuationFailure).not.toHaveBeenCalled();
});
