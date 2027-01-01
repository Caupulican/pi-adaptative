import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WorkerDelegationController } from "../src/core/delegation/worker-delegation-controller.ts";
import type { WorkerDelegationRequest } from "../src/core/delegation/worker-delegation-request.ts";
import { WorkerLaneIsolation } from "../src/core/delegation/worker-lane-isolation.ts";
import type { WorkerLifecycle } from "../src/core/delegation/worker-lifecycle.ts";
import type { WorkerStartAdmission } from "../src/core/delegation/worker-start-phases.ts";
import {
	executionContract,
	lifecycleFor,
	now,
	openWorkerLifecycle,
	ROOT_AGENT,
	sessionId,
	startTask,
} from "./fixtures/worker-lifecycle.ts";

function failCurrentTask(lifecycle: WorkerLifecycle, taskId: string): void {
	const attempt = lifecycle.getActiveAttempt(taskId)!;
	const task = lifecycle.getTaskRuntimeSnapshot().tasks[taskId]!.task;
	lifecycle.finish(
		{
			schemaVersion: 1,
			resultId: `failed-${attempt.attemptId}`,
			objectiveId: task.objectiveId,
			taskId,
			attemptId: attempt.attemptId,
			leaseId: attempt.lease!.leaseId,
			fencingToken: attempt.lease!.fencingToken,
			status: "failed",
			reasonCode: "fixture_failure",
			summary: "The fixture task failed.",
			artifacts: [],
			evidence: [],
			errors: [],
			usage: { wallClockMs: 1, toolCalls: 0 },
			createdAt: now,
		},
		{ notify: false },
	);
}

function addFailedRerun(lifecycle: WorkerLifecycle, taskId: string): void {
	lifecycle.prepare(
		{
			instructions: "Retry the same failed task.",
			executionContract: executionContract(2),
			requiredCapabilities: [],
			attemptOfTaskId: taskId,
		},
		taskId,
	);
	startTask(lifecycle, taskId, ROOT_AGENT, 2);
	failCurrentTask(lifecycle, taskId);
}

function controllerAtMaterializationBoundary(
	lifecycle: WorkerLifecycle,
	nextStep: () => never,
): WorkerDelegationController {
	const controller = Object.create(WorkerDelegationController.prototype) as WorkerDelegationController;
	Object.assign(controller, {
		workerAbort: new AbortController(),
		deps: { isDisposed: () => false },
		lifecycle,
		newWorkerFleetSkipReason: () => undefined,
		requiredAgentSlotsForAdmission: () => 1,
		contendsWithLocalForeground: nextStep,
	});
	return controller;
}

const startInternal = Reflect.get(WorkerDelegationController.prototype, "startInternal") as (
	this: WorkerDelegationController,
	request: { parentAgentId?: string; attemptOf?: { taskId: string }; instructions: string },
	pinnedContract: undefined,
	preparedAdmission: unknown,
) => unknown;

describe("worker tree attempt admission at materialization", () => {
	it.each(["outside", "refused", "replayed", "accepted"])(
		"posts a lane build notice only for the materialized worker attempt (%s)",
		async (result) => {
			const notifyParent = vi.fn();
			const discard = vi.fn();
			const worktreePath = resolve("fixture-lane");
			const isolation = new WorkerLaneIsolation({
				engineDeps: () => undefined,
				isolateByDefault: () => false,
				notifyParent,
				warn: () => {},
			});
			vi.spyOn(isolation, "create").mockResolvedValue({
				kind: "isolated",
				laneKey: "example",
				worktreePath,
				buildRequired: ["dist/cli.js"],
			});
			vi.spyOn(isolation, "placeRequest").mockResolvedValue({});
			vi.spyOn(isolation, "carriesSameWorker").mockReturnValue(true);
			vi.spyOn(isolation, "discard").mockImplementation(discard);
			const admission = {
				ok: true,
				executionPlan: { cwd: worktreePath, writePaths: result === "outside" ? [resolve("other")] : [] },
				shipment: {},
			};
			const controller = Object.create(WorkerDelegationController.prototype) as WorkerDelegationController;
			Object.assign(controller, {
				deps: { getCwd: () => process.cwd() },
				workerAbort: new AbortController(),
				projectSelections: new WeakMap(),
				lifecycle: { getTaskRuntimeSnapshot: () => ({ attempts: {} }) },
				laneIsolation: isolation,
				admitWorkerDirectory: () => admission,
				resolveSpecialistReuse: () => ({ outcome: "fresh" }),
				selectFreshWorkerRoute: () => admission,
				fitRoute: { check: () => undefined, revalidateFreshStart: () => admission },
			});
			const prepare = Reflect.get(WorkerDelegationController.prototype, "prepareWorkerStart") as (
				this: WorkerDelegationController,
				request: WorkerDelegationRequest,
			) => Promise<WorkerStartAdmission<unknown>>;
			const selected = await prepare.call(controller, { instructions: "Build", isolation: "worktree" });
			expect(notifyParent).not.toHaveBeenCalled();
			if (result === "outside") {
				expect(selected).toMatchObject({ kind: "refused", skipReason: expect.stringContaining("outside") });
			} else {
				if (selected.kind !== "fresh") throw new Error("Expected a fresh preparation");
				const record = { laneId: "task", attemptId: "attempt", type: "worker", status: "queued" } as const;
				await selected.release(
					result === "refused"
						? { started: false, skipReason: "full" }
						: { started: true, record, ...(result === "replayed" ? { replayed: true } : {}) },
				);
			}
			if (result === "accepted") {
				expect(notifyParent).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("dist/cli.js"), {
					attemptId: "attempt",
				});
				expect(discard).not.toHaveBeenCalled();
			} else {
				expect(notifyParent).not.toHaveBeenCalled();
				expect(discard).toHaveBeenCalledExactlyOnceWith(worktreePath);
			}
		},
	);

	it("does not relabel a closed delegation's queued work as session work", () => {
		const { lifecycle, directory } = lifecycleFor(2);
		try {
			failCurrentTask(lifecycle, ROOT_AGENT);
			const runtime = lifecycle.ledger.runtime;
			runtime.createObjective({ objectiveId: "delegation-closed", title: "Closed", description: "Finished goal" });
			runtime.cancelObjective("delegation-closed");
			expect(() =>
				lifecycle.prepareAgentTurn({
					agentId: ROOT_AGENT,
					instructions: "Late goal work",
					controlMessageId: "late-goal",
					delegationObjectiveId: "delegation-closed",
				}),
			).toThrow(/existing active delegation/);
			const ordinary = lifecycle.prepareAgentTurn({
				agentId: ROOT_AGENT,
				instructions: "Owner follow-up",
				controlMessageId: "owner-follow-up",
			});
			expect(lifecycle.getTask(ordinary.attempt.taskId)?.task.objectiveId).toBe(`session:${sessionId}`);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("recovers the originating route of a reused specialist and keeps its next assignment independent", () => {
		const { lifecycle, directory } = lifecycleFor(2);
		try {
			failCurrentTask(lifecycle, ROOT_AGENT);
			const { objectiveId } = lifecycle.ledger.runtime.createObjective({
				objectiveId: "inventory",
				title: "Inventory",
				description: "Find the release manifest.",
			});
			const origin = { sessionId, objectiveId, cycleId: "cycle_1_12ab34cd", executor: "worker" as const };
			const assignment = {
				agentId: ROOT_AGENT,
				instructions: "Locate the manifest.",
				controlMessageId: "locate-manifest",
				objectiveRouteOrigin: origin,
				taskContext: {},
			};
			const { attempt } = lifecycle.prepareAgentTurn(assignment);
			expect(lifecycle.getTask(attempt.taskId)?.task.objectiveId).toBe(objectiveId);
			expect(attempt.dispatch.objectiveRouteOrigin).toEqual(origin);
			expect(attempt.firstStartedAt).toBeUndefined();

			const reopened = openWorkerLifecycle(directory);
			expect(reopened.prepareAgentTurn(assignment).created).toBe(false);
			expect(() =>
				reopened.prepareAgentTurn({
					...assignment,
					objectiveRouteOrigin: { ...origin, cycleId: "cycle_2_12ab34cd" },
				}),
			).toThrow();
			startTask(reopened, attempt.taskId, ROOT_AGENT, 2);
			failCurrentTask(reopened, attempt.taskId);
			const finished = reopened.getTaskRuntimeSnapshot().attempts[attempt.attemptId]!;
			expect(finished.dispatch.objectiveRouteOrigin).toEqual(origin);
			expect(finished.firstStartedAt).toBe(now);

			const next = reopened.prepareAgentTurn({
				agentId: ROOT_AGENT,
				instructions: "Read the release notes.",
				controlMessageId: "read-release-notes",
				taskContext: {},
			}).attempt;
			expect(next.dispatch.objectiveRouteOrigin).toBeUndefined();
			expect(reopened.getTask(next.taskId)?.task.objectiveId).toBe(`session:${sessionId}`);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it.each([
		{ sourceAttempts: 2, otherAttempts: 1, denied: true },
		{ sourceAttempts: 1, otherAttempts: 2, denied: false },
	])(
		"binds an older root rerun to its source tree: $sourceAttempts source / $otherAttempts newer",
		({ sourceAttempts, otherAttempts, denied }) => {
			const { lifecycle, directory } = lifecycleFor(2);
			try {
				failCurrentTask(lifecycle, ROOT_AGENT);
				if (sourceAttempts === 2) addFailedRerun(lifecycle, ROOT_AGENT);
				const other = lifecycle.prepareAgentTurn({
					agentId: ROOT_AGENT,
					instructions: "A later unrelated task for the same specialist.",
					controlMessageId: "other-task",
				});
				startTask(lifecycle, other.attempt.taskId, ROOT_AGENT, 2);
				failCurrentTask(lifecycle, other.attempt.taskId);
				if (otherAttempts === 2) addFailedRerun(lifecycle, other.attempt.taskId);
				expect(lifecycle.getAgentTurnDispatch(ROOT_AGENT)!.taskId).toBe(other.attempt.taskId);
				expect(other.attempt.taskId).not.toBe(ROOT_AGENT);
				const before = lifecycle.getTaskRuntimeSnapshot();
				const sentinel = new Error("source tree has room");
				const run = () =>
					startInternal.call(
						controllerAtMaterializationBoundary(lifecycle, () => {
							throw sentinel;
						}),
						{ attemptOf: { taskId: ROOT_AGENT }, instructions: "Rerun the older source task." },
						undefined,
						{ ok: true, shipment: { model: {} } },
					);
				if (denied) expect(run()).toEqual({ started: false, skipReason: "worker_tree_attempt_budget_exhausted" });
				else expect(run).toThrow(sentinel);
				expect(lifecycle.getTaskRuntimeSnapshot()).toEqual(before);
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		},
	);

	it("rechecks a stale prepared admission against durable state before persisting another attempt", () => {
		const capped = lifecycleFor(1);
		const permitted = lifecycleFor(2);
		const request = { parentAgentId: ROOT_AGENT, instructions: "Child task" };
		const rootRerun = { attemptOf: { taskId: ROOT_AGENT }, instructions: "Rerun root task" };
		const preparedAdmission = { ok: true, shipment: { model: {} } };
		const sentinel = new Error("materialization passed tree headroom");
		try {
			const cappedBefore = capped.lifecycle.getTaskRuntimeSnapshot();
			const denied = startInternal.call(
				controllerAtMaterializationBoundary(capped.lifecycle, () => {
					throw sentinel;
				}),
				request,
				undefined,
				preparedAdmission,
			);
			expect(denied).toEqual({ started: false, skipReason: "worker_tree_attempt_budget_exhausted" });
			expect(
				startInternal.call(
					controllerAtMaterializationBoundary(capped.lifecycle, () => {
						throw sentinel;
					}),
					rootRerun,
					undefined,
					preparedAdmission,
				),
			).toEqual({ started: false, skipReason: "worker_tree_attempt_budget_exhausted" });
			expect(capped.lifecycle.getTaskRuntimeSnapshot()).toEqual(cappedBefore);

			const permittedBefore = permitted.lifecycle.getTaskRuntimeSnapshot();
			expect(() =>
				startInternal.call(
					controllerAtMaterializationBoundary(permitted.lifecycle, () => {
						throw sentinel;
					}),
					request,
					undefined,
					preparedAdmission,
				),
			).toThrow(sentinel);
			expect(() =>
				startInternal.call(
					controllerAtMaterializationBoundary(permitted.lifecycle, () => {
						throw sentinel;
					}),
					rootRerun,
					undefined,
					preparedAdmission,
				),
			).toThrow(sentinel);
			expect(permitted.lifecycle.getTaskRuntimeSnapshot()).toEqual(permittedBefore);
		} finally {
			rmSync(capped.directory, { recursive: true, force: true });
			rmSync(permitted.directory, { recursive: true, force: true });
		}
	});
});
