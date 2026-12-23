import { expect, it } from "vitest";
import { requirementKey } from "../src/core/goals/goal-acceptance.ts";
import { evaluateGoalContinuation } from "../src/core/goals/goal-continuation-controller.ts";
import { hardStallStopTurns } from "../src/core/goals/goal-continuation-defaults.ts";
import { GoalOutsideWait } from "../src/core/goals/goal-outside-wait.ts";
import { applyGoalEvent, createGoalState } from "../src/core/goals/goal-state.ts";
import { applyGoalAction } from "../src/core/goals/goal-tool-core.ts";
import { projectSessionWorkState } from "../src/core/orchestration/work-state-projection.ts";
import type { TaskStepsState } from "../src/core/tasks/task-state.ts";

const now = "2026-01-01T00:00:00.000Z";
const settings = { maxStallTurns: 3 };

function mixedGoal() {
	let state = createGoalState({ goalId: "goal", userGoal: "Finish", now });
	state = applyGoalEvent(state, { type: "add_requirement", id: "blocked", text: "Blocked", now });
	state = applyGoalEvent(state, { type: "add_requirement", id: "open", text: "Open", now });
	for (let i = 0; i < 3; i++) {
		state = applyGoalEvent(state, { type: "block_requirement", id: "blocked", blockedReason: "retry", now });
	}
	return applyGoalEvent(state, { type: "dispatch_worker", id: "open", laneId: "lane", instructions: "Work", now });
}

it("waits for plan, bound worker, or tool before recovering repeated blockers, then re-decides", () => {
	const state = mixedGoal();
	const base = { state, settings, now, maxWorkerWaitMs: 1000 };
	expect(evaluateGoalContinuation({ ...base, planStepsInFlight: 1, planRemainingMs: 500 })).toMatchObject({
		action: "waiting",
		reasonCode: "plan_in_flight",
		resumeAt: "2026-01-01T00:00:00.500Z",
	});
	expect(evaluateGoalContinuation({ ...base, inFlightGoalLaneIds: new Set(["lane"]) })).toMatchObject({
		action: "waiting",
		reasonCode: "worker_in_flight",
		resumeAt: "2026-01-01T00:00:01.000Z",
	});
	expect(
		evaluateGoalContinuation({ ...base, planStepsInFlight: 1, inFlightGoalLaneIds: new Set(["lane"]) }),
	).toMatchObject({ reasonCode: "worker_in_flight", resumeAt: "2026-01-01T00:00:01.000Z" });
	expect(evaluateGoalContinuation({ ...base, inFlightToolTaskIds: new Set(["task"]) }).reasonCode).toBe(
		"tool_task_in_flight",
	);
	expect(evaluateGoalContinuation(base).reasonCode).toBe("stall_limit_reached");
});

it("waits for a live plan even when all requirements are blocked", () => {
	const mixed = mixedGoal();
	const state = applyGoalEvent(mixed, { type: "block_requirement", id: "open", blockedReason: "wait", now });
	expect(evaluateGoalContinuation({ state, settings, planStepsInFlight: 1 }).reasonCode).toBe("plan_in_flight");
	expect(evaluateGoalContinuation({ state, settings }).reasonCode).toBe("stall_limit_reached");
});

it("waits for a live plan before recovering an all-blocked goal without repeated blockers", () => {
	let state = createGoalState({ goalId: "goal", userGoal: "Finish", now });
	state = applyGoalEvent(state, { type: "add_requirement", id: "blocked", text: "Blocked", now });
	state = applyGoalEvent(state, { type: "block_requirement", id: "blocked", blockedReason: "wait", now });
	expect(evaluateGoalContinuation({ state, settings, planStepsInFlight: 1 }).reasonCode).toBe("plan_in_flight");
	expect(evaluateGoalContinuation({ state, settings }).reasonCode).toBe("blocked_requirements_present");
});

it("lets live work settle before a timed-out peer, then returns the typed timeout", () => {
	const state = mixedGoal();
	const base = { state, settings, now: "2026-01-01T00:00:02.000Z", maxWorkerWaitMs: 1000 };
	const worker = { ...base, inFlightGoalLaneIds: new Set(["lane"]) };
	expect(evaluateGoalContinuation({ ...worker, planStepsInFlight: 1, planRemainingMs: 500 }).reasonCode).toBe(
		"plan_in_flight",
	);
	expect(evaluateGoalContinuation(worker)).toMatchObject({
		reasonCode: "worker_wait_timeout",
		timedOutRequirementIds: ["open"],
	});
	const plan = { ...base, planStepsInFlight: 1, planRemainingMs: 0, planInFlightStepIds: ["step"] };
	expect(evaluateGoalContinuation({ ...plan, inFlightToolTaskIds: new Set(["task"]) }).reasonCode).toBe(
		"tool_task_in_flight",
	);
	expect(evaluateGoalContinuation(plan)).toMatchObject({ reasonCode: "worker_wait_timeout", planStepIds: ["step"] });
});

it("waits on compact goals' tool tasks and repairs their active verification after settlement", () => {
	const state = createGoalState({ goalId: "compact", userGoal: "Finish", now });
	const base = { state, settings, activeVerificationIds: ["check"] };
	expect(evaluateGoalContinuation({ ...base, inFlightToolTaskIds: new Set(["task"]) }).reasonCode).toBe(
		"tool_task_in_flight",
	);
	expect(evaluateGoalContinuation(base).reasonCode).toBe("verification_repair_required");
	expect(evaluateGoalContinuation({ state, settings }).reasonCode).toBe("goal_active");
});

it("recovers a stalled compact goal only after its live work settles", () => {
	const state = { ...createGoalState({ goalId: "compact", userGoal: "Finish", now }), stallTurns: 3 };
	const base = { state, settings };
	expect(evaluateGoalContinuation({ ...base, planStepsInFlight: 1 }).reasonCode).toBe("plan_in_flight");
	expect(evaluateGoalContinuation(base)).toMatchObject({ action: "continue", reasonCode: "stall_limit_reached" });
	expect(evaluateGoalContinuation({ state, settings: { maxStallTurns: 0 } }).reasonCode).toBe("goal_active");
});

it("carries only a current watch result or a request to cover an unwatched requirement", () => {
	const state = applyGoalEvent(createGoalState({ goalId: "goal", userGoal: "Finish", now }), {
		type: "add_requirement",
		id: "open",
		text: "Wait for result",
		now,
	});
	const base = { state, settings, now, outsideWaitRequirementIds: ["open", "foreign"] };
	const watch = {
		requirementId: "open",
		definitionKey: requirementKey(state.requirements[0]!),
		watchId: "progress",
		status: "fired" as const,
	};
	expect(
		evaluateGoalContinuation({ ...base, boundWatches: [{ ...watch, status: "live", remainingMs: 1000 }] }),
	).toMatchObject({ action: "waiting", reasonCode: "watch_in_flight", resumeAt: "2026-01-01T00:00:01.000Z" });
	const ended = evaluateGoalContinuation({ ...base, boundWatches: [watch] });
	expect(ended.endedWatches).toEqual([watch]);
	expect(ended.unwatchedRequirementIds).toBeUndefined();
	const replaced = evaluateGoalContinuation({ ...base, boundWatches: [{ ...watch, definitionKey: "old" }] });
	expect(replaced.endedWatches).toBeUndefined();
	expect(replaced.unwatchedRequirementIds).toEqual(["open"]);
});

it("waits for goal-owned or open-step-cited running tasks without holding unrelated work", () => {
	const state = createGoalState({ goalId: "compact", userGoal: "Finish", now });
	const tasks = [
		{ taskId: "owned", toolCallId: "call-owned", goalId: "compact", status: "running" as const },
		{ taskId: "cited", toolCallId: "call-cited", goalId: "other", status: "running" as const },
		{ taskId: "unrelated", toolCallId: "call-unrelated", goalId: "other", status: "running" as const },
		{ taskId: "settled", toolCallId: "call-settled", goalId: "compact", status: "completed" as const },
	];
	const steps: TaskStepsState = {
		version: 1,
		revision: 1,
		nextStepNumber: 2,
		createdAt: now,
		updatedAt: now,
		archive: { completed: 0, cancelled: 0 },
		steps: [
			{
				id: "step-1",
				content: "Inspect",
				status: "pending",
				notes: [],
				evidence: ["call-cited"],
				createdAt: now,
				updatedAt: now,
			},
		],
	};
	const project = (backgroundToolTasks: typeof tasks, taskStepsState: TaskStepsState | undefined = steps) =>
		projectSessionWorkState({ goalState: state, taskStepsState, backgroundToolTasks });
	const ids = project(tasks).runningToolTaskIds;
	expect(new Set(ids)).toEqual(new Set(["owned", "cited"]));
	expect(evaluateGoalContinuation({ state, settings, inFlightToolTaskIds: new Set(ids) }).reasonCode).toBe(
		"tool_task_in_flight",
	);
	const completion = applyGoalAction(state, { action: "complete" }, now, { backgroundToolTasks: tasks });
	expect(completion.ok).toBe(false);
	if (!completion.ok) {
		expect(completion.error).toContain("owned");
		expect(completion.error).toContain("(owned)");
		expect(completion.error).not.toContain("(owned, cited)");
	}
	expect(project(tasks.slice(2), undefined).runningToolTaskIds).toEqual([]);
	expect(
		projectSessionWorkState({
			goalState: undefined,
			taskStepsState: undefined,
			backgroundToolTasks: [{ taskId: "unowned", toolCallId: "call-unowned", status: "running" }],
		}).runningToolTaskIds,
	).toEqual([]);
	expect(evaluateGoalContinuation({ state, settings, inFlightToolTaskIds: new Set() }).reasonCode).toBe("goal_active");
});

it("keeps lifecycle, identity and lane sync decisions ahead of live waits", () => {
	const state = mixedGoal();
	const base = { state, settings, planStepsInFlight: 1, inFlightGoalLaneIds: new Set(["lane"]) };
	expect(evaluateGoalContinuation({ ...base, identityConflict: "conflict" }).reasonCode).toBe(
		"goal_identity_conflict",
	);
	expect(evaluateGoalContinuation({ ...base, state: { ...state, status: "paused" } }).reasonCode).toBe("goal_paused");
	expect(evaluateGoalContinuation({ ...base, state: { ...state, status: "completed" } }).reasonCode).toBe(
		"goal_completed",
	);
	expect(
		evaluateGoalContinuation({ ...base, state: { ...state, status: "blocked", blockedBy: "agent" } }).reasonCode,
	).toBe("goal_blocked");
	expect(evaluateGoalContinuation({ ...base, laneSyncConflictLaneKeys: new Set(["lane"]) })).toMatchObject({
		reasonCode: "lane_sync_conflict",
		syncRequirementIds: ["open"],
	});
	expect(evaluateGoalContinuation({ ...base, syncRequiredLaneKeys: new Set(["lane"]) })).toMatchObject({
		reasonCode: "lane_sync_required",
		syncRequirementIds: ["open"],
	});
});

it("waits on a live unbound watch covering outside requirements and propagates dependencies", () => {
	let state = createGoalState({ goalId: "goal", userGoal: "Ship release", now });
	state = applyGoalEvent(state, { type: "add_requirement", id: "ci", text: "Wait for CI", now });
	state = applyGoalEvent(state, {
		type: "add_requirement",
		id: "deploy",
		text: "Deploy after CI",
		dependencies: ["ci"],
		now,
	});
	expect(
		evaluateGoalContinuation({
			state,
			settings,
			now,
			sessionWatchLive: true,
			sessionWatchRemainingMs: 2500,
			outsideWaitRequirementIds: ["ci"],
		}),
	).toMatchObject({
		action: "waiting",
		reasonCode: "watch_in_flight",
		resumeAt: "2026-01-01T00:00:02.500Z",
	});
	const withLocal = applyGoalEvent(state, { type: "add_requirement", id: "docs", text: "Update docs", now });
	expect(
		evaluateGoalContinuation({
			state: withLocal,
			settings,
			now,
			sessionWatchLive: true,
			sessionWatchRemainingMs: 2500,
			outsideWaitRequirementIds: ["ci"],
		}),
	).toMatchObject({
		action: "continue",
		reasonCode: "goal_active",
	});
});

it("escalates to stall_recovery_exhausted after grace turns while live waits still win", () => {
	expect(hardStallStopTurns(0)).toBe(0);
	expect(hardStallStopTurns(3)).toBe(6);
	expect(hardStallStopTurns(20)).toBe(23);
	const base = createGoalState({ goalId: "goal", userGoal: "Finish", now });
	const withReq = applyGoalEvent(base, { type: "add_requirement", id: "r1", text: "Work", now });
	expect(evaluateGoalContinuation({ state: { ...withReq, stallTurns: 3 }, settings })).toMatchObject({
		action: "continue",
		reasonCode: "stall_limit_reached",
	});
	expect(evaluateGoalContinuation({ state: { ...withReq, stallTurns: 6 }, settings })).toMatchObject({
		action: "ask-user",
		reasonCode: "stall_recovery_exhausted",
	});
	expect(
		evaluateGoalContinuation({
			state: { ...withReq, stallTurns: 6 },
			settings,
			now,
			boundWatches: [
				{
					requirementId: "r1",
					definitionKey: requirementKey(withReq.requirements[0]!),
					watchId: "w1",
					status: "live",
					remainingMs: 1000,
				},
			],
		}),
	).toMatchObject({
		action: "waiting",
		reasonCode: "watch_in_flight",
	});
});

it("includes goal_objective in GoalOutsideWait.scheduleCheck when distinct from requirement text", async () => {
	const state = applyGoalEvent(createGoalState({ goalId: "g", userGoal: "Release v2", now }), {
		type: "add_requirement",
		id: "r1",
		text: "Wait for publish workflow",
		now,
	});
	const captured: Array<Record<string, unknown>> = [];
	const saved: unknown[] = [];
	const waiter = new GoalOutsideWait({
		engine: () =>
			({
				evaluate: async (_program: unknown, inputs: Record<string, unknown>) => {
					captured.push(inputs);
					return {
						answers: {
							waits_on_outside_state: { value: "yes", probabilities: { yes: 0.95, no: 0.05 } },
							requirement_evidence_sufficient: { value: "yes", probabilities: { yes: 0.8, no: 0.2 } },
						},
					};
				},
			}) as never,
		goal: () => state,
		linked: () => new Set(),
		saved: () => saved as never,
		save: (j) => saved.push(j),
		now: () => 1,
		warn: () => {},
		isDisposed: () => false,
	});
	waiter.scheduleCheck();
	await waiter.stop();
	expect(captured).toHaveLength(1);
	expect(String(captured[0]?.goal_objective)).toContain("Release v2");
});
