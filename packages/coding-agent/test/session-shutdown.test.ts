import { expect, it, vi } from "vitest";
import {
	CLOSING_RUN_SETTLE_MS,
	NON_CRITICAL_SHUTDOWN_STEP_MS,
	runBoundedShutdownStep,
	settleClosingSessionMemory,
} from "../src/core/session-shutdown.ts";
import { SIGNAL_SHUTDOWN_DEADLINE_MS } from "../src/modes/interactive/signal-lifecycle.ts";

it("shares the quit grace across stalled producers and still closes the consumers", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	try {
		const stalled = new Promise<void>(() => {});
		const holdLateWork = vi.fn();
		const holdWarning = vi.fn();
		const shutdownMemory = vi.fn(async () => {});
		const disposeSemanticUsage = vi.fn();
		const closing = settleClosingSessionMemory({
			waitForAgentIdle: () => stalled,
			settleReflectionTurn: () => stalled,
			settleCompaction: async () => {},
			settleOwnerGoalIntent: () => stalled,
			settleRoutineIntake: async () => {},
			releaseAgentConsumer: () => {},
			holdLateWork,
			holdWarning,
			shutdownMemory,
			disposeSemanticUsage,
		});
		// Allow the immediate timers reached once the shared grace expires.
		await vi.advanceTimersByTimeAsync(CLOSING_RUN_SETTLE_MS + 5);
		expect(shutdownMemory).toHaveBeenCalledOnce();
		await closing;
		expect(holdLateWork).toHaveBeenCalledTimes(3);
		expect(holdWarning).toHaveBeenCalledTimes(3);
		expect(disposeSemanticUsage).toHaveBeenCalledOnce();
	} finally {
		vi.useRealTimers();
	}
});

it("gives session shutdown cleanup a 30s deadline and bounds stalling non-critical teardown steps", async () => {
	expect(SIGNAL_SHUTDOWN_DEADLINE_MS).toBeGreaterThanOrEqual(30_000);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		const stalled = new Promise<void>(() => {});
		const step = runBoundedShutdownStep("stalled hook", () => stalled, NON_CRITICAL_SHUTDOWN_STEP_MS);
		const expectation = expect(step).rejects.toThrow("stalled hook exceeded");
		await vi.advanceTimersByTimeAsync(NON_CRITICAL_SHUTDOWN_STEP_MS + 5);
		await expectation;
	} finally {
		vi.useRealTimers();
	}
});
