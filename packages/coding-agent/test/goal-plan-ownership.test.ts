import { expect, it, vi } from "vitest";
import type { LaneRecord } from "../src/core/autonomy/lane-tracker.ts";
import { EXPIRED_WORKER_RECHECK_MS } from "../src/core/goals/goal-continuation-defaults.ts";
import { buildGoalRuntimeSnapshot } from "../src/core/goals/goal-runtime-snapshot.ts";
import { applyGoalEvent, createGoalState } from "../src/core/goals/goal-state.ts";
import { appendGoalStateSnapshot } from "../src/core/goals/session-goal-state.ts";
import { emptyProjection } from "../src/core/orchestration/task-runtime-projection.ts";
import type { TaskRuntimeProjection } from "../src/core/orchestration/task-runtime-state.ts";
import { PLAN_RECORD_VERSION, type PlanNodeKind, type PlanNodeSpec } from "../src/core/plan/plan-graph.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

const started = "2026-01-01T00:00:00.000Z";
const now = "2026-01-01T00:00:05.000Z";
const resumeAt = new Date(Date.parse(now) + EXPIRED_WORKER_RECHECK_MS).toISOString();
const goalId = "goal";
const planId = "pl-abcdef01";

function session(bound = false) {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	let goal = createGoalState({ goalId, userGoal: "Finish the work", now: started });
	if (bound) {
		goal = applyGoalEvent(goal, { type: "add_requirement", id: "req", text: "Finish", now: started });
		goal = applyGoalEvent(goal, {
			type: "dispatch_worker",
			id: "req",
			laneId: "task",
			instructions: "Work",
			now: started,
		});
	}
	appendGoalStateSnapshot(manager, goal);
	return manager;
}

function plan(kind: PlanNodeKind = "work", planGoalId = goalId): TaskRuntimeProjection {
	const joins = kind === "reduce" || kind === "vote";
	const node: PlanNodeSpec = {
		id: "step",
		kind,
		intent: "Work",
		inputs: joins ? ["prior"] : [],
		after: [],
		writeScope: [],
		requirementIds: [],
		effort: "normal",
		since: 1,
		...(joins
			? { join: { members: ["prior"], ...(kind === "vote" ? { criteria: ["The result is complete"] } : {}) } }
			: {}),
	};
	const previous: PlanNodeSpec = { ...node, id: "prior", kind: "work", inputs: [], join: undefined };
	const predecessor = joins
		? {
				nodes: {
					prior: {
						since: 1,
						release: {
							taskId: "prior-task",
							version: 1,
							placement: { kind: "local_worker" },
							exit: "here",
							releasedAt: started,
						},
						settled: { outcomeId: "prior-result", generation: 1, settledAt: started },
					},
					step: { since: 1 },
				},
				tasks: {
					"prior-task": {
						task: { taskId: "prior-task", objectiveId: "goal:goal", status: "completed" },
						attemptIds: [],
						outcome: {
							outcomeId: "prior-result",
							generation: 1,
							status: "succeeded",
							nextAction: { kind: "accept" },
						},
					},
				},
			}
		: undefined;
	return {
		...emptyProjection(),
		...(predecessor ? { tasks: predecessor.tasks } : {}),
		plans: {
			[planId]: {
				record: {
					v: PLAN_RECORD_VERSION,
					planId,
					objectiveId: "goal:goal",
					goalId: planGoalId,
					version: 1,
					title: "Plan",
					nodes: joins ? [previous, node] : [node],
					rootOwned: [],
					final: "step",
					status: "active",
					unjudged: true,
					judgments: [],
					createdAt: started,
					revisedAt: started,
				},
				nodes: predecessor?.nodes ?? { step: { since: 1 } },
				retired: [],
			},
		},
	} as unknown as TaskRuntimeProjection;
}

function withAttempt(projection: TaskRuntimeProjection, status: string): TaskRuntimeProjection {
	const original = projection.plans[planId]!;
	return {
		...projection,
		plans: {
			[planId]: {
				...original,
				nodes: {
					step: {
						since: 1,
						release: {
							taskId: "task",
							version: 1,
							placement: { kind: "local_worker" },
							exit: "here",
							releasedAt: started,
						},
					},
				},
			},
		},
		tasks: {
			task: { task: { taskId: "task", objectiveId: "goal:goal", status: "running" }, attemptIds: ["attempt"] },
		},
		attempts: { attempt: { taskId: "task", status } },
	} as unknown as TaskRuntimeProjection;
}

function read(
	manager: SessionManager,
	projection: TaskRuntimeProjection,
	extra: {
		hasActivePlanOperation?: (planId: string, nodeId: string) => boolean;
		laneRecords?: readonly LaneRecord[];
	} = {},
) {
	return buildGoalRuntimeSnapshot({
		sessionManager: manager,
		taskRuntime: projection,
		settings: { maxStallTurns: 3 },
		now: () => now,
		planNow: () => Date.parse(now),
		maxWorkerWaitMs: 1000,
		...extra,
	}).continuation;
}

it.each([
	["preparation", "work"],
	["review", "reduce"],
	["join", "vote"],
] as const)("waits after an expired plan deadline while %s owns the exact step", (_operation, kind) => {
	const manager = session();
	const active = vi.fn((id: string, step: string) => id === planId && step === "step");
	expect(read(manager, plan(kind), { hasActivePlanOperation: active })).toMatchObject({
		action: "waiting",
		reasonCode: "plan_in_flight",
		resumeAt,
	});
	expect(active).toHaveBeenCalledWith(planId, "step");
	expect(read(manager, plan(kind), { hasActivePlanOperation: (id) => id === "stale-plan" })).toMatchObject({
		action: "continue",
		reasonCode: "worker_wait_timeout",
		planStepIds: ["step"],
	});
});

it.each(["queued", "leased", "suspended"])("waits on an expired plan step's %s admission", (status) => {
	const manager = session();
	expect(read(manager, withAttempt(plan(), status))).toMatchObject({
		action: "waiting",
		reasonCode: "plan_in_flight",
		resumeAt,
	});
});

it.each(["queued", "leased", "suspended"])("waits on an expired bound worker's %s admission", (status) => {
	const manager = session(true);
	const laneRecords = [
		{ laneId: "task", goalId, status: status === "queued" ? "queued" : "running", attemptId: "attempt" },
	] as LaneRecord[];
	const projection = withAttempt(plan("work", "another-goal"), status);
	expect(read(manager, projection, { laneRecords })).toMatchObject({
		action: "waiting",
		reasonCode: "worker_in_flight",
		resumeAt,
	});
});

it("returns to autonomous recovery when an expired plan has no live owner, and stops waiting when it settles", () => {
	const manager = session();
	const projection = plan();
	expect(read(manager, projection)).toMatchObject({
		action: "continue",
		reasonCode: "worker_wait_timeout",
		planStepIds: ["step"],
	});
	const entry = projection.plans[planId]!;
	const closed = {
		...projection,
		plans: { [planId]: { ...entry, closed: { status: "settled", reason: "finished", closedAt: now } } },
	} as TaskRuntimeProjection;
	expect(read(manager, closed)).toMatchObject({ action: "continue", reasonCode: "goal_active" });
});

it("does not treat a running worker or another goal's lane as queued admission", () => {
	const manager = session(true);
	const projection = withAttempt(plan("work", "another-goal"), "running");
	const laneRecords = [{ laneId: "task", goalId, status: "running", attemptId: "attempt" }] as LaneRecord[];
	expect(read(manager, projection, { laneRecords })).toMatchObject({
		action: "continue",
		reasonCode: "worker_wait_timeout",
		timedOutRequirementIds: ["req"],
	});
	const other = [{ ...laneRecords[0]!, goalId: "other" }];
	expect(read(manager, projection, { laneRecords: other })).toMatchObject({
		action: "continue",
		reasonCode: "goal_active",
	});
});

it("rechecks a waiting plan and releases its timeout when the live owner ends", () => {
	const manager = session();
	let active = true;
	const projection = plan();
	const facts = { hasActivePlanOperation: (id: string, step: string) => active && id === planId && step === "step" };
	expect(read(manager, projection, facts)).toMatchObject({ reasonCode: "plan_in_flight", resumeAt });
	active = false;
	expect(read(manager, projection, facts)).toMatchObject({
		action: "continue",
		reasonCode: "worker_wait_timeout",
		planStepIds: ["step"],
	});
});
