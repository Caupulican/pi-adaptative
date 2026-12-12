import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { AgentSessionMessageDelivery } from "../src/core/agent-session-message-delivery.ts";
import { AgentSessionWorkState } from "../src/core/agent-session-work-state.ts";
import { runningBackgroundToolTaskCount } from "../src/core/background-tool-task-views.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { SessionAppendCommittedError } from "../src/kernel/session/session-append-receipt.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

it("checks foreground custody and any turn armed by the watchdog before settlement", async () => {
	let busy = true;
	let pending = false;
	let deliverable = 0;
	let delivery = false;
	let wake!: () => void;
	const off = vi.fn();
	const emitSettled = vi.fn(async () => {});
	const work = new AgentSessionWorkState({
		isDisposed: () => false,
		foregroundRecovery: () => ({
			isForegroundOccupied: busy,
			subscribeActivity: (listener: () => void) => {
				wake = listener;
				return off;
			},
		}),
		backgroundLanes: () => ({ hasActivity: false }),
		backgroundToolTasks: () => ({ hasActivity: delivery }),
		emitSettled,
		isCompacting: () => false,
		deliverablePendingMessageCount: () => deliverable,
		hasPendingIdleContinuation: () => pending,
	} as never);
	const watchdog = vi
		.spyOn(work, "checkOrphanedObjectiveWatchdog")
		.mockImplementationOnce(() => {
			pending = true;
			return false;
		})
		.mockReturnValue(false);
	const prompt = new AbortController();
	await work.settlePrompt(prompt.signal, () => {});
	expect(work.isSettled()).toBe(false);
	busy = false;
	deliverable = 1;
	wake();
	await Promise.resolve();
	expect(work.isSettled()).toBe(false);
	expect(watchdog).not.toHaveBeenCalled();
	deliverable = 0;
	wake();
	await Promise.resolve();
	expect(work.isSettled()).toBe(false);
	expect(watchdog).toHaveBeenCalledTimes(1);
	pending = false;
	delivery = true;
	wake();
	await Promise.resolve();
	expect(emitSettled).not.toHaveBeenCalled();
	delivery = false;
	work.backgroundChanged();
	work.backgroundChanged();
	await Promise.resolve();
	await Promise.resolve();
	expect(work.isSettled()).toBe(true);
	expect(emitSettled).toHaveBeenCalledOnce();
	expect(off).toHaveBeenCalledOnce();

	busy = true;
	let stale = false;
	await work.settlePrompt(prompt.signal, () => {
		if (stale) throw new Error("branch changed");
	});
	stale = true;
	busy = false;
	wake();
	await Promise.resolve();
	expect(off).toHaveBeenCalledTimes(2);
	busy = true;
	await work.settlePrompt(prompt.signal, () => {});
	wake();
	prompt.abort();
	busy = false;
	await Promise.resolve();
	expect(off).toHaveBeenCalledTimes(3);
	expect(emitSettled).toHaveBeenCalledOnce();
	stale = false;
	watchdog.mockImplementationOnce(() => {
		stale = true;
		return false;
	});
	await work.settlePrompt(new AbortController().signal, () => {
		if (stale) throw new Error("navigated during recovery");
	});
	expect(off).toHaveBeenCalledTimes(4);
	expect(emitSettled).toHaveBeenCalledOnce();

	// A manually driven goal must stay manual when a detached delivery finishes later.
	watchdog.mockClear();
	delivery = true;
	await work.settlePrompt(new AbortController().signal, () => {}, false);
	expect(emitSettled).toHaveBeenCalledOnce();
	delivery = false;
	work.backgroundChanged();
	await Promise.resolve();
	await Promise.resolve();
	expect(watchdog).not.toHaveBeenCalled();
	expect(emitSettled).toHaveBeenCalledTimes(2);
	expect(off).toHaveBeenCalledTimes(5);
});

it("keeps a detached tool busy and queues notices until its result, even under an owned lease", async () => {
	const session = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
	const record = { taskId: "tool-1", status: "running" };
	const getRunningTaskCount = vi.fn(() => runningBackgroundToolTaskCount([{ record }]));
	const getHealth = vi.fn(() => ({ state: "idle" }));
	const lanes = { getLaneRecords: () => [], hasPendingWorkerHandoff: false, goalAutoContinueHold: vi.fn() };
	let goalStatus = "blocked";
	const work = new AgentSessionWorkState({
		getForegroundActivity: () => ({ sessionId: session.getSessionId(), busy: false }),
		backgroundLanes: () => lanes,
		backgroundToolTasks: () => ({ getRunningTaskCount }),
		hasPendingIdleContinuation: () => false,
		getGoalStateSnapshot: () => ({ status: goalStatus }),
		isStreaming: () => false,
		isCompacting: () => false,
		isRetrying: () => false,
		foregroundRecovery: () => ({ isRunActive: false }),
		semanticPlane: () => ({ health: { getHealth } }),
		sessionManager: () => session,
	} as never);
	const steer = vi.fn();
	const appendMessage = vi.fn();
	const emit = vi.fn();
	const lease = {};
	const releaseSubmission = vi.fn();
	const delivery = new AgentSessionMessageDelivery({
		foregroundRecovery: () => ({
			tryAcquireSubmission: () => lease,
			ownsSubmission: (value: unknown) => value === lease,
			releaseSubmission,
		}),
		queueSessionMutation: async (commit: () => void) => commit(),
		getSessionWorkState: () => work.getSessionWorkState(),
		agent: () => ({ steer, appendMessage }),
		foregroundLifecycle: () => ({
			appendCustomMessage: () => {
				throw new SessionAppendCommittedError(
					{
						attempt: Symbol(),
						sessionId: session.getSessionId(),
						sessionFile: undefined,
						entries: [],
						durability: "memory",
					},
					new Error("published"),
				);
			},
		}),
		emit,
	} as never);
	const notice = { customType: "notice", content: "status", display: true };
	const deliver = () =>
		delivery.deliverCustomMessage(notice, { triggerTurn: false }, undefined, { assertCurrent: vi.fn() } as never);
	await deliver();
	expect(releaseSubmission).toHaveBeenCalledExactlyOnceWith(lease);
	expect(getRunningTaskCount).toHaveBeenCalledTimes(1);
	expect(getHealth).toHaveBeenCalledTimes(1);
	expect(steer).toHaveBeenCalledTimes(1);
	expect(appendMessage).not.toHaveBeenCalled();
	expect(work.getSessionWorkState()).toMatchObject({
		phase: "blocked",
		foregroundBusy: false,
		busyBesideWorkers: true,
	});
	record.status = "completed";
	expect(work.getSessionWorkState().busyBesideWorkers).toBe(false);
	await expect(deliver()).rejects.toThrow("published");
	expect(releaseSubmission).toHaveBeenCalledTimes(2);
	expect(appendMessage).toHaveBeenCalledTimes(1);
	expect(emit.mock.calls.map(([event]) => event.type)).toEqual(["message_start", "message_end"]);

	goalStatus = "active";
	for (const hold of ["off", "interrupted"]) {
		lanes.goalAutoContinueHold.mockReturnValue(hold);
		expect(work.checkOrphanedObjectiveWatchdog()).toBe(false);
		expect(work.getSessionWorkState().phase).toBe("idle");
	}
	lanes.goalAutoContinueHold.mockReturnValue(undefined);
	lanes.hasPendingWorkerHandoff = true;
	expect(work.getSessionWorkState().phase).toBe("waiting_worker");
	lanes.hasPendingWorkerHandoff = false;
	expect(work.getSessionWorkState().livenessFault).toBe(true);
});
