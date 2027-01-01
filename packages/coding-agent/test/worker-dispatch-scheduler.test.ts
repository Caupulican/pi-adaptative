import { expect, it, vi } from "vitest";
import type { LaneRecord } from "../src/core/autonomy/lane-tracker.ts";
import { WorkerAgentWaiter } from "../src/core/delegation/worker-agent-wait.ts";
import { WorkerDispatchScheduler } from "../src/core/delegation/worker-dispatch-scheduler.ts";
import type { WorkerLifecycle } from "../src/core/delegation/worker-lifecycle.ts";
import { withWorkerQueueState, workerIsolation, workerQueueRanks } from "../src/core/delegation/worker-queue-view.ts";
import { FleetQueue } from "../src/core/fleet/fleet-queue.ts";
import { emptyProjection } from "../src/core/orchestration/task-runtime-projection.ts";
import type { TaskRuntimeProjection } from "../src/core/orchestration/task-runtime-state.ts";

const record: LaneRecord = { laneId: "lane", type: "worker", status: "queued" };
const refusal = { action: "cancel", reasonCode: "route_unavailable", detail: "No route" } as const;

const args = [record.laneId, refusal.reasonCode, "attempt", refusal.detail];
const cancelled = { state: "cancelled", reasonCode: refusal.reasonCode, detail: refusal.detail };

it.each([
	["admission", cancelled, [args, args]],
	["preflight", cancelled, [args, args]],
	["reentrant", cancelled, [args]],
	["control", { state: "cancelled", reasonCode: "owner_cancelled" }, [[record.laneId, "owner_cancelled", "attempt"]]],
	["replaced", { state: "unowned" }, []],
	["missing", { state: "cancelled", reasonCode: "orchestration_projection_missing" }, []],
] as const)("settles queued ownership once after %s", async (source, expected, calls) => {
	let current: LaneRecord | undefined = record;
	let token = "attempt";
	const cancel = vi.fn((): boolean => {
		// Terminal publication withdraws dispatch ownership and wakes the scheduler synchronously.
		token = "successor";
		scheduler.drain();
		return true;
	});
	if (source === "admission" || source === "preflight") {
		cancel.mockImplementationOnce(() => {
			throw new Error("durable write failed");
		});
	}
	const scheduler: WorkerDispatchScheduler = new WorkerDispatchScheduler({
		agentDir: `scheduler-${source}`,
		isDisposed: () => false,
		queue: new FleetQueue({ now: () => 0 }),
		queueHasCapacity: () => true,
		flowOf: () => ({ objectiveId: "objective", subtreeId: "tree", weight: "read" }),
		getRecord: () => current,
		getDispatchToken: () => token,
		admit: () => (source === "admission" ? refusal : { action: "start" }),
		preflight: () => Promise.resolve(refusal),
		cancel,
		run: () => {
			throw new Error("unexpected dispatch");
		},
		warn: () => {},
	});
	try {
		scheduler.enqueue(record, { instructions: "queued task" });
		const outcome = scheduler.observeLane(record.laneId);
		scheduler.drain();
		if (source === "control") scheduler.retainQueuedCancellation(record.laneId, "owner_cancelled");
		if (source === "replaced") token = "successor";
		if (source === "missing") current = undefined;
		await Promise.resolve(); // Let the pending preflight consume the new ownership state.
		if (source === "admission" || source === "preflight" || source === "control") {
			expect(scheduler.getResourceSnapshot()).toMatchObject({
				queuedCount: 1,
				pendingCancellationCount: 1,
				laneObserverCount: 1,
			});
			expect(cancel).toHaveBeenCalledTimes(source === "control" ? 0 : 1);
			scheduler.drain();
		}
		expect(cancel.mock.calls).toEqual(calls);
		expect(await outcome).toEqual(expected);
		expect(scheduler.getResourceSnapshot()).toMatchObject({
			queuedCount: 0,
			pendingCancellationCount: 0,
			laneObserverCount: 0,
		});
	} finally {
		scheduler.closeAdmission();
		scheduler.releaseQueued();
		await scheduler.waitForShutdown();
	}
});

it("uses the same wait reason on a receipt and the live queue without decorating terminal history", () => {
	const waiting = { ...record, status: "running" as const };
	const scheduler = { getWaitState: vi.fn(() => ({ reason: "capacity" as const, since: "now" })) };
	const view = {
		ranks: workerQueueRanks([{ id: record.laneId }]),
		snapshot: emptyProjection(),
		sessionCwd: "/project",
		isLaneDirectory: () => false,
		usageOf: vi.fn(() => undefined),
	};
	const receipt = withWorkerQueueState(waiting, scheduler);
	expect(receipt).toEqual({ ...waiting, waitReason: "capacity (since now)" });
	expect(withWorkerQueueState(waiting, scheduler, view)).toEqual({ ...receipt, queueRank: { rank: 1, total: 1 } });
	const ended = { ...record, status: "failed" as const };
	expect(withWorkerQueueState(ended, scheduler, view)).toBe(ended);
	expect(scheduler.getWaitState).toHaveBeenCalledTimes(2);
	expect(view.usageOf).toHaveBeenCalledOnce();
});

it("uses only the lane's exact attempt for checkout evidence before dispatch and during suspension", () => {
	const attempt = (taskId: string, cwd: string) => ({
		taskId,
		dispatch: { executionContract: { worker: { authority: { cwd } } } },
	});
	const view = {
		ranks: workerQueueRanks([]),
		snapshot: {
			tasks: {},
			attempts: {
				first: attempt(record.laneId, "/lanes/one"),
				later: attempt(record.laneId, "/project"),
				subdir: attempt(record.laneId, "/project/packages/app"),
				sibling: attempt(record.laneId, "/project-other"),
				other: attempt("other-task", "/project"),
				foreign: attempt(record.laneId, "/elsewhere"),
			} as unknown as TaskRuntimeProjection["attempts"],
		},
		sessionCwd: "/project",
		isLaneDirectory: (cwd: string): boolean => cwd === "/lanes/one",
		usageOf: () => undefined,
	};
	const checkout = (row: LaneRecord, nextView = view) => workerIsolation(withWorkerQueueState(row, {}, nextView));
	expect(checkout({ ...record, attemptId: "first" })).toBe("worktree");
	for (const workerWait of ["leased", "suspended", "resuming", "verification"] as const) {
		expect(checkout({ ...record, attemptId: "first", status: "running", workerWait })).toBe("worktree");
		expect(checkout({ ...record, attemptId: "subdir", status: "running", workerWait })).toBe("shared");
	}
	expect(checkout({ ...record, attemptId: "later" })).toBe("shared");
	expect(checkout({ ...record, attemptId: "subdir" })).toBe("shared");
	expect(checkout({ ...record, attemptId: "later" }, { ...view, isLaneDirectory: (cwd) => cwd === "/project" })).toBe(
		"worktree",
	);
	expect(checkout({ ...record, worktreeLaneKey: "managed" })).toBe("worktree");
	for (const attemptId of ["sibling", "other", "foreign", "missing", undefined]) {
		expect(checkout({ ...record, attemptId })).toBe("unknown");
	}
});

it("waits for reservation availability after a synchronous yield wakes the target", async () => {
	const snapshot = emptyProjection();
	snapshot.agents = {
		caller: { agentId: "caller" },
		target: { agentId: "target" },
	} as unknown as TaskRuntimeProjection["agents"];
	const lifecycle = { getTaskRuntimeSnapshot: () => snapshot } as WorkerLifecycle;
	let active = true;
	let changed!: () => void;
	let released!: () => void;
	const restore = vi.fn(() => true).mockReturnValueOnce(false);
	const unsubscribe = vi.fn();
	const waiter = new WorkerAgentWaiter({
		options: {
			getLifecycle: () => lifecycle,
			scheduler: {},
			yieldCallerForWait: (id) => {
				expect(id).toBe("caller");
				active = false;
				changed();
				return restore;
			},
			subscribeReservationAvailability: (listener) => {
				released = listener;
				return unsubscribe;
			},
		},
		subscribeStateChanges: (listener) => {
			changed = listener;
			return () => {};
		},
		latestAttemptsByAgent: () => new Map(),
		projectAgentActivity: () => (active ? "active" : "idle"),
	});
	const completion = waiter.waitForAgents(["target"], "all", 10_000, { callerAgentId: "caller" });
	expect(restore).toHaveBeenCalledOnce();
	expect(unsubscribe).not.toHaveBeenCalled();
	released();
	await expect(completion).resolves.toMatchObject({ updatedAgentIds: ["target"], timedOut: false });
	expect(restore).toHaveBeenCalledTimes(2);
	expect(unsubscribe).toHaveBeenCalledOnce();
});
