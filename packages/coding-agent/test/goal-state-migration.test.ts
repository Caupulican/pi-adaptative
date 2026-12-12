import { expect, it, vi } from "vitest";
import { applyGoalEvent, createGoalState } from "../src/core/goals/goal-state.ts";
import { computeGoalStateDigest, migrateGoalState } from "../src/core/objective-execution/goal-state-migration.ts";
import type { DurableTaskRuntime } from "../src/core/orchestration/task-runtime.ts";
import { emptyProjection } from "../src/core/orchestration/task-runtime-projection.ts";

it("keeps the same migration identity and independent backup without claiming mappings after failure", async () => {
	const now = "2026-11-26T12:00:00.000Z";
	const goal = applyGoalEvent(createGoalState({ goalId: "g", userGoal: "Recover", now }), {
		type: "add_requirement",
		id: "r",
		text: "Observe recovery",
		now,
	});
	goal.evidence = [{ id: "e", kind: "test", summary: "Observed", createdAt: now }];
	const runtime = { getSnapshot: vi.fn(emptyProjection), createObjective: vi.fn(), createTask: vi.fn() };
	const deps = { runtime: runtime as unknown as DurableTaskRuntime };
	const dry = await migrateGoalState(goal, deps, { dryRun: true });
	expect(runtime.getSnapshot).not.toHaveBeenCalled();
	expect(dry).toMatchObject({
		schema_version: "1.0",
		migration_version: "1.0.0",
		source_digest: computeGoalStateDigest(goal),
		objective_id: "g",
		legacy_goal_id: "g",
		status: "dry_run",
		mapped_requirement_ids: ["r"],
		mapped_evidence_ids: ["e"],
	});
	expect(dry.backupSnapshot).toEqual(goal);
	expect(dry.backupSnapshot?.requirements).not.toBe(goal.requirements);
	expect(await migrateGoalState(goal, deps)).toStrictEqual({ ...dry, status: "migrated" });
	expect(runtime.createTask).toHaveBeenCalledWith(expect.objectContaining({ taskId: "task_r", objectiveId: "g" }));
	runtime.createTask.mockRejectedValueOnce(new Error("interrupted"));
	const failed = await migrateGoalState(goal, deps);
	expect(failed).toMatchObject({
		status: "failed",
		source_digest: dry.source_digest,
		warnings: ["interrupted"],
		backupSnapshot: dry.backupSnapshot,
	});
	expect(failed).not.toHaveProperty("mapped_requirement_ids");
	expect(failed).not.toHaveProperty("mapped_evidence_ids");
});
