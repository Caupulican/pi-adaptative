import { expect, it } from "vitest";
import { formatCompactGoalContext } from "../src/core/goals/compact-goal-context.ts";
import { AGENT_BLOCK_GUIDANCE, MIN_AGENT_BLOCK_STALL_TURNS } from "../src/core/goals/goal-continuation-defaults.ts";
import { createGoalState } from "../src/core/goals/goal-state.ts";
import { applyGoalAction } from "../src/core/goals/goal-tool-core.ts";
import { createGoalLifecycleToolDefinitions } from "../src/core/tools/goal.ts";

it("states the same threshold and conditions in context, tool help, and block refusal", () => {
	const now = "2026-01-01T00:00:00.000Z";
	const goal = createGoalState({ goalId: "g", userGoal: "Finish", now });
	const refusal = applyGoalAction(goal, { action: "block_goal", reason: "Needs approval" }, now);
	expect(refusal.ok).toBe(false);
	if (refusal.ok) throw new Error("Expected the block to be refused.");
	const [, , updateGoal] = createGoalLifecycleToolDefinitions({} as never, { admitRequirementCheck: () => undefined });
	for (const text of [formatCompactGoalContext(goal), updateGoal.description, refusal.error]) {
		expect(text).toContain(AGENT_BLOCK_GUIDANCE);
		expect(text).toContain(`at least ${MIN_AGENT_BLOCK_STALL_TURNS} consecutive no-progress goal turns`);
	}
	expect(
		applyGoalAction(
			{ ...goal, stallTurns: MIN_AGENT_BLOCK_STALL_TURNS },
			{ action: "block_goal", reason: "Needs approval" },
			now,
		).ok,
	).toBe(true);
});
