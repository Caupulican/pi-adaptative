import "./setup-tool-catalog.ts";
import { expect, it, vi } from "vitest";
import { applyGoalEvent, createGoalState } from "../src/core/goals/goal-state.ts";
import {
	attachCurrentWorkerEvidence,
	hasCurrentWorkerGeneration,
	requirementKey,
	requirementProofKey,
} from "../src/core/goals/requirement-proof.ts";
import { computeGoalStateDigest, migrateGoalState } from "../src/core/objective-execution/goal-state-migration.ts";
import type { DurableTaskRuntime } from "../src/core/orchestration/task-runtime.ts";
import { emptyProjection } from "../src/core/orchestration/task-runtime-projection.ts";
import { projectCanonicalTruth } from "../src/core/system-one/canonical-truth.ts";
import { SystemOneController } from "../src/core/system-one/controller.ts";
import { ExecutionStore } from "../src/core/system-one/execution-state.ts";

it("keeps the same migration identity and independent backup without claiming mappings after failure", async () => {
	const now = "2026-11-26T12:00:00.000Z";
	const goal = applyGoalEvent(createGoalState({ goalId: "g", userGoal: "Recover", tokenBudget: 850, now }), {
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
	expect(runtime.createObjective).toHaveBeenCalledWith(
		expect.objectContaining({ riskBudget: { maxCostUsd: 10, maxTokens: 850 } }),
	);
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

it("migrates all reports while trusting only current host proof and keeping live worker admission out of backups", async () => {
	const now = "2026-11-26T12:00:00.000Z";
	const goal = applyGoalEvent(createGoalState({ goalId: "g", userGoal: "Recover", now }), {
		type: "add_requirement",
		id: "r",
		text: "Observe recovery",
		check: { command: "read-status" },
		now,
	});
	const report = { summary: "Recovery", createdAt: now, outcome: "succeeded" } as const;
	const verified = { ...report, verified: true };
	const check = {
		...verified,
		kind: "check",
		requirementKey: requirementKey(goal.requirements[0]!),
		directHostCheck: true,
		uri: "check://recovery",
	} as const;
	const current = { ...verified, id: "current", kind: "worker", uri: "lane" } as const;
	goal.evidence = [
		{ ...report, id: "1", kind: "test" },
		{ ...verified, id: "rejected", kind: "tool", verified: false },
		{ ...verified, id: "failed", kind: "test", outcome: "failed" },
		{ ...verified, id: "passed", kind: "test" },
		{ ...check, id: "older" },
		{ ...check, id: "latest" },
		{ ...current, id: "expired", uri: "previous-lane" },
		current,
		{ ...verified, id: "file", kind: "file", uri: "test.txt" },
	];
	const requirement = goal.requirements[0]!;
	goal.requirements = [
		{
			...requirement,
			status: "satisfied",
			evidenceIds: [current.id],
			proofKey: requirementProofKey(requirement, [current]),
		},
	];
	attachCurrentWorkerEvidence(goal, new Set([current.id]));
	const store = new ExecutionStore({
		run_id: goal.goalId,
		repo: { root: "/fixture", baseline_revision: "base" },
		objective: { request: goal.userGoal, normalized_goal: goal.userGoal, acceptance_criteria: [] },
	});
	const systemOne = new SystemOneController({
		store,
		adapter: { evaluate: () => Promise.reject(new Error("Unexpected evaluation")) },
	});
	const dry = await migrateGoalState(goal, { systemOne }, { dryRun: true });
	expect(store.snapshot().observations).toEqual([]);
	const canonical = projectCanonicalTruth({ goal, currentRevision: store.getRepo().current_revision }).observations;
	store.importObservations(canonical.slice(0, 2));
	const applied = await migrateGoalState(goal, { systemOne });
	expect(applied).toStrictEqual({ ...dry, status: "migrated" });
	expect(hasCurrentWorkerGeneration(applied.backupSnapshot!, current)).toBe(false);
	const snapshot = store.snapshot();
	expect(snapshot.observations).toEqual(canonical);
	expect(snapshot.observations).toHaveLength(goal.evidence.length);
	expect(snapshot.observations.filter((row) => row.source.trust === "authoritative").map((row) => row.id)).toEqual([
		"OBS-latest",
		"OBS-current",
		"OBS-file",
	]);
	expect(snapshot.observations.find((row) => row.id === "OBS-passed")).toMatchObject({
		freshness: "stale",
		source: { trust: "repository_untrusted_text" },
	});
	expect(await migrateGoalState(goal, { systemOne })).toEqual(applied);
	expect(store.snapshot()).toEqual(snapshot);

	goal.evidence = [
		{ ...report, id: "new", kind: "test" },
		{ ...goal.evidence[0]!, summary: "Different report" },
		...goal.evidence.slice(1),
	];
	expect(await migrateGoalState(goal, { systemOne })).toMatchObject({
		status: "failed",
		warnings: [expect.stringContaining("OBS-1")],
	});
	expect(store.snapshot()).toEqual(snapshot);
	const next = store.recordObservation({
		text: "new",
		source: { kind: "test", locator: "new", trust: "authoritative" },
	});
	expect(next.id).not.toBe("OBS-1");
	goal.evidence = [...applied.backupSnapshot!.evidence, { ...report, id: "2", kind: "test" }];
	expect((await migrateGoalState(goal, { systemOne })).status).toBe("migrated");
	expect(
		store
			.snapshot()
			.observations.slice(-2)
			.map((row) => row.id),
	).toEqual([next.id, "OBS-2"]);
	expect(new Set(store.snapshot().observations.map((row) => row.id)).size).toBe(canonical.length + 2);

	expect(store.revalidateOnResume("advanced").invalidatedObservations).toBe(1);
	const resumed = store.snapshot();
	expect(resumed.observations.find((row) => row.id === "OBS-file")).toMatchObject({
		freshness: "invalidated",
		source: { revision: "base" },
	});
	expect((await migrateGoalState(goal, { systemOne })).status).toBe("migrated");
	expect(store.snapshot()).toEqual(resumed);
	expect(await migrateGoalState(applied.backupSnapshot!, { systemOne })).toMatchObject({
		status: "failed",
		warnings: [expect.stringContaining("OBS-current")],
	});
	expect(store.snapshot()).toEqual(resumed);
});
