import { expect, it, vi } from "vitest";
import { AgentSessionWorkState } from "../src/core/agent-session-work-state.ts";
import { DEFAULT_GOAL_WORKER_WAIT_MS } from "../src/core/goals/goal-continuation-defaults.ts";
import { ObjectiveExecutionInterruptedError } from "../src/core/objective-execution/current-objective-execution.ts";
import { ObjectiveWorkerWait } from "../src/core/objective-execution/objective-route-execution.ts";
import { composeObjectiveRoute } from "../src/core/objective-execution/objective-route-policy.ts";
import type { RunningAttemptWaitOutcome } from "../src/core/orchestration/background-lane-deps.ts";
import type { AttemptRuntimeState } from "../src/core/orchestration/task-runtime-state.ts";
import { harnessLog } from "../src/kernel/harness-log.ts";

function fixture() {
	let disposed = false;
	const signalWorkerReceiptDelivery = vi.fn();
	const drainQueuedWorkerDelegations = vi.fn();
	const waitForRunningAttempts = vi.fn<(context: unknown, signal?: AbortSignal) => Promise<RunningAttemptWaitOutcome>>(
		async () => ({ kind: "timed_out" }),
	);
	const work = new AgentSessionWorkState({
		isDisposed: () => disposed,
		backgroundLanes: () => ({ signalWorkerReceiptDelivery, drainQueuedWorkerDelegations, waitForRunningAttempts }),
	} as never);
	return {
		work,
		signalWorkerReceiptDelivery,
		drainQueuedWorkerDelegations,
		waitForRunningAttempts,
		dispose: () => {
			disposed = true;
		},
	};
}

it("returns the exact attempt wait outcome with the ordinary bound", async () => {
	const f = fixture();
	const outcome = { kind: "changed" as const, attemptIds: ["a"] };
	f.waitForRunningAttempts.mockResolvedValueOnce(outcome);
	expect(await f.work.waitForObjectiveWorkers({ inFlightAttempts: [{ attemptId: "a" }] })).toBe(outcome);
	expect(f.waitForRunningAttempts).toHaveBeenCalledWith(["a"], { timeoutMs: DEFAULT_GOAL_WORKER_WAIT_MS });
	expect(f.signalWorkerReceiptDelivery).not.toHaveBeenCalled();
});

it("signals receipt recovery and bounds an expired wait without draining queued dispatches", async () => {
	const f = fixture();
	const signal = new AbortController().signal;
	expect(
		await f.work.waitForObjectiveWorkers({ inFlightAttempts: [{ attemptId: "a" }], recovery: true }, signal),
	).toEqual({ kind: "timed_out" });
	expect(f.signalWorkerReceiptDelivery).toHaveBeenCalledOnce();
	expect(f.waitForRunningAttempts).toHaveBeenCalledWith(["a"], { timeoutMs: 60_000, signal });
	expect(f.drainQueuedWorkerDelegations).not.toHaveBeenCalled();
});

it("does nothing for an empty attempt list", async () => {
	const f = fixture();
	expect(await f.work.waitForObjectiveWorkers({ inFlightAttempts: [], recovery: true })).toBeUndefined();
	expect(f.signalWorkerReceiptDelivery).not.toHaveBeenCalled();
	expect(f.waitForRunningAttempts).not.toHaveBeenCalled();
});

it("honors cancellation before and immediately after receipt recovery", async () => {
	const f = fixture();
	const abort = new AbortController();
	const reason = new Error("cancelled");
	abort.abort(reason);
	await expect(
		f.work.waitForObjectiveWorkers({ inFlightAttempts: [{ attemptId: "a" }], recovery: true }, abort.signal),
	).rejects.toBe(reason);
	expect(f.signalWorkerReceiptDelivery).not.toHaveBeenCalled();
	const second = new AbortController();
	f.signalWorkerReceiptDelivery.mockImplementationOnce(() => second.abort(reason));
	await expect(
		f.work.waitForObjectiveWorkers({ inFlightAttempts: [{ attemptId: "a" }], recovery: true }, second.signal),
	).rejects.toBe(reason);
	expect(f.waitForRunningAttempts).not.toHaveBeenCalled();
});

it("honors cancellation after a wait resolves", async () => {
	const f = fixture();
	const abort = new AbortController();
	const reason = new Error("cancelled");
	f.waitForRunningAttempts.mockImplementationOnce(async () => {
		abort.abort(reason);
		return { kind: "timed_out" };
	});
	await expect(f.work.waitForObjectiveWorkers({ inFlightAttempts: [{ attemptId: "a" }] }, abort.signal)).rejects.toBe(
		reason,
	);
});

it("interrupts for disposal before, during, or after receipt recovery and wait", async () => {
	const before = fixture();
	before.dispose();
	await expect(
		before.work.waitForObjectiveWorkers({ inFlightAttempts: [{ attemptId: "a" }], recovery: true }),
	).rejects.toBeInstanceOf(ObjectiveExecutionInterruptedError);
	expect(before.signalWorkerReceiptDelivery).not.toHaveBeenCalled();
	const during = fixture();
	during.signalWorkerReceiptDelivery.mockImplementationOnce(during.dispose);
	await expect(
		during.work.waitForObjectiveWorkers({ inFlightAttempts: [{ attemptId: "a" }], recovery: true }),
	).rejects.toBeInstanceOf(ObjectiveExecutionInterruptedError);
	expect(during.waitForRunningAttempts).not.toHaveBeenCalled();
	const after = fixture();
	after.waitForRunningAttempts.mockImplementationOnce(async () => {
		after.dispose();
		return { kind: "timed_out" };
	});
	await expect(after.work.waitForObjectiveWorkers({ inFlightAttempts: [{ attemptId: "a" }] })).rejects.toBeInstanceOf(
		ObjectiveExecutionInterruptedError,
	);
	const outcome = fixture();
	outcome.waitForRunningAttempts.mockResolvedValueOnce({ kind: "disposed" });
	await expect(
		outcome.work.waitForObjectiveWorkers({ inFlightAttempts: [{ attemptId: "a" }] }),
	).rejects.toBeInstanceOf(ObjectiveExecutionInterruptedError);
	const failed = fixture();
	failed.waitForRunningAttempts.mockImplementationOnce(async () => {
		failed.dispose();
		throw new Error("wait failed during disposal");
	});
	await expect(failed.work.waitForObjectiveWorkers({ inFlightAttempts: [{ attemptId: "a" }] })).rejects.toBeInstanceOf(
		ObjectiveExecutionInterruptedError,
	);
});

function attempts(...ids: string[]): AttemptRuntimeState[] {
	return ids.map((attemptId) => ({ attemptId }) as AttemptRuntimeState);
}

function route(objectiveId = "goal") {
	return composeObjectiveRoute({ cycleId: "cycle", objectiveId, requiredWorkerInFlight: true });
}

it("records admission and retains only still-running timed-out identities", async () => {
	const waits = new ObjectiveWorkerWait();
	const note = vi.fn(async () => {});
	const waiter = {
		wait: vi.fn<(context: unknown, signal?: AbortSignal) => Promise<RunningAttemptWaitOutcome>>(async () => ({
			kind: "timed_out",
		})),
	};
	const a = attempts("a", "b");
	await waits.wait(waiter, route(), a, undefined, note);
	expect(waiter.wait).toHaveBeenLastCalledWith({ inFlightAttempts: a }, undefined);
	await waits.wait(waiter, route(), a, undefined, note);
	expect(waiter.wait).toHaveBeenLastCalledWith({ inFlightAttempts: a, recovery: true }, undefined);
	waiter.wait.mockResolvedValueOnce({ kind: "changed", attemptIds: ["a"] });
	await waits.wait(waiter, route(), a, undefined, note);
	waiter.wait.mockResolvedValueOnce({ kind: "changed", attemptIds: ["b"] });
	await waits.wait(waiter, route(), attempts("b"), undefined, note);
	expect(waiter.wait.mock.calls[3]?.[0]).toEqual({ inFlightAttempts: attempts("b"), recovery: true });
	await waits.wait(waiter, route(), attempts("a"), undefined, note);
	expect(waiter.wait.mock.calls[4]?.[0]).toEqual({ inFlightAttempts: attempts("a") });
	expect(note).toHaveBeenCalledTimes(5);
});

it("resets timeout custody on objective or lifetime change and supports legacy route contexts", async () => {
	const waits = new ObjectiveWorkerWait();
	const waiter = {
		wait: vi.fn<(context: unknown, signal?: AbortSignal) => Promise<RunningAttemptWaitOutcome | undefined>>(
			async () => ({
				kind: "timed_out",
			}),
		),
	};
	const note = vi.fn(async () => {});
	const lifetime = new AbortController().signal;
	await waits.wait(waiter, route(), attempts("a"), undefined, note, false, lifetime);
	await waits.wait(waiter, route("other"), attempts("a"), undefined, note, false, lifetime);
	expect(waiter.wait.mock.calls[1]?.[0]).toEqual({ inFlightAttempts: attempts("a") });
	await waits.wait(waiter, route("other"), attempts("a"), undefined, note, false, new AbortController().signal);
	expect(waiter.wait.mock.calls[2]?.[0]).toEqual({ inFlightAttempts: attempts("a") });
	const legacy = route("other");
	await waits.wait(waiter, legacy, undefined, undefined, note);
	expect(waiter.wait.mock.calls[3]?.[0]).toBe(legacy);
});

it("honors explicit recovery, abort and disposal without attributing an unstarted wait", async () => {
	const waits = new ObjectiveWorkerWait();
	const waiter = {
		wait: vi.fn<(context: unknown, signal?: AbortSignal) => Promise<RunningAttemptWaitOutcome>>(async () => ({
			kind: "disposed",
		})),
	};
	const note = vi.fn(async () => {});
	const abort = new AbortController();
	abort.abort(new Error("cancelled"));
	await expect(waits.wait(waiter, route(), attempts("a"), abort.signal, note)).rejects.toBe(abort.signal.reason);
	expect(note).not.toHaveBeenCalled();
	await expect(waits.wait(waiter, route(), attempts("a"), undefined, note, true)).rejects.toBeInstanceOf(
		ObjectiveExecutionInterruptedError,
	);
	expect(waiter.wait).toHaveBeenCalledWith({ inFlightAttempts: attempts("a"), recovery: true }, undefined);
	expect(note).toHaveBeenCalledOnce();
});

it("logs each newly timed-out attempt once while it remains in the active set", async () => {
	const warn = vi.spyOn(harnessLog, "warn").mockImplementation(() => {});
	try {
		const waits = new ObjectiveWorkerWait();
		const waiter = { wait: vi.fn(async () => ({ kind: "timed_out" as const })) };
		const note = vi.fn(async () => {});
		await waits.wait(waiter, route(), attempts("a"), undefined, note);
		await waits.wait(waiter, route(), attempts("a"), undefined, note);
		await waits.wait(waiter, route(), attempts("a", "b"), undefined, note);
		expect(warn).toHaveBeenCalledTimes(2);
		expect(warn).toHaveBeenLastCalledWith("goals", "objective worker wait timed out", { attemptIds: ["b"] });
	} finally {
		warn.mockRestore();
	}
});

it("does not adopt a late timeout from a replaced objective", async () => {
	const waits = new ObjectiveWorkerWait();
	let finish!: (value: RunningAttemptWaitOutcome) => void;
	const old = new Promise<RunningAttemptWaitOutcome>((resolve) => {
		finish = resolve;
	});
	const waiter = {
		wait: vi
			.fn<(context: unknown, signal?: AbortSignal) => Promise<RunningAttemptWaitOutcome>>()
			.mockReturnValueOnce(old)
			.mockResolvedValue({ kind: "timed_out" }),
	};
	const note = vi.fn(async () => {});
	const pending = waits.wait(waiter, route("old"), attempts("a"), undefined, note);
	await waits.wait(waiter, route("new"), attempts("b"), undefined, note);
	finish({ kind: "timed_out" });
	await pending;
	await waits.wait(waiter, route("new"), attempts("b"), undefined, note);
	expect(waiter.wait).toHaveBeenLastCalledWith({ inFlightAttempts: attempts("b"), recovery: true }, undefined);
});
