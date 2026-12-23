import { expect, it, vi } from "vitest";
import type { GoalContinuationLoopResult } from "../src/core/agent-session-contracts.ts";
import { GoalAutoContinueController } from "../src/core/goals/goal-auto-continue-controller.ts";
import { classifyGoalAutoContinue } from "../src/core/goals/goal-auto-continue-state.ts";
import type { GoalRuntimeSnapshot } from "../src/core/goals/goal-runtime-snapshot.ts";
import { createGoalState } from "../src/core/goals/goal-state.ts";
import type { AutonomySettings } from "../src/core/settings/settings-schema.ts";

function fixture() {
	const goalState = createGoalState({ goalId: "goal", userGoal: "Finish", now: "2026-01-01T00:00:00.000Z" });
	let reason: GoalRuntimeSnapshot["continuation"]["reasonCode"] = "goal_active";
	let backoffUntil: number | undefined;
	let laneActive = false;
	let foregroundBusy = false;
	let releaseForeground = () => {};
	const snapshot = (): GoalRuntimeSnapshot => ({
		goalState,
		workerClaims: [],
		learningDecisions: [],
		continuation: {
			action: backoffUntil !== undefined && Date.now() < backoffUntil ? "waiting" : "continue",
			reasonCode: backoffUntil !== undefined && Date.now() < backoffUntil ? "worker_recovery_backoff" : reason,
			...(backoffUntil !== undefined && Date.now() < backoffUntil
				? { resumeAt: new Date(backoffUntil).toISOString() }
				: {}),
			message: "Continue",
			openRequirementIds: [],
			blockedRequirementIds: [],
			satisfiedRequirementIds: [],
		},
	});
	const continueGoalLoop = vi.fn(
		async (): Promise<GoalContinuationLoopResult> => ({
			turnsSubmitted: 0,
			stopReason: "continuation_not_allowed" as const,
			finalSnapshot: snapshot(),
		}),
	);
	const settings = {
		goalAutoContinue: true,
		goalAutoContinueDelayMs: 100,
		goalContinueTurns: 1,
		goalContinueMaxWallClockMinutes: 0,
		maxStallTurns: 3,
	} as Required<AutonomySettings>;
	const controller = new GoalAutoContinueController({
		isDisposed: () => false,
		isGoalToolActive: () => true,
		getSettingsManager: () => ({ getAutonomySettings: () => settings, subscribeChanges: () => () => {} }),
		getGoalRuntimeSnapshot: snapshot,
		hasInFlightLaneForGoal: () => laneActive,
		continueGoalLoop,
		isForegroundBusy: () => foregroundBusy,
		waitForForegroundIdle: () =>
			new Promise<void>((resolve) => {
				releaseForeground = resolve;
			}),
		markGoalToolUnavailable: () => {},
		emit: () => {},
	});
	return {
		controller,
		continueGoalLoop,
		snapshot,
		setEnabled: (value: boolean) => {
			settings.goalAutoContinue = value;
		},
		setBackoff: (deadline: number | undefined) => {
			backoffUntil = deadline;
		},
		setLane: (value: boolean) => {
			laneActive = value;
		},
		setReason: (value: typeof reason) => {
			reason = value;
		},
		setForeground: (value: boolean) => {
			foregroundBusy = value;
		},
		releaseForeground: () => {
			foregroundBusy = false;
			releaseForeground();
		},
	};
}

it.each([
	{ stopReason: "max_turns_reached" as const, enabled: true, rearmed: true },
	{ stopReason: "turn_interrupted" as const, enabled: true, rearmed: false },
	{ stopReason: "max_turns_reached" as const, enabled: false, rearmed: false },
])("reconciles an armed wake that fires during an explicit pass: $stopReason, enabled=$enabled", async (scenario) => {
	vi.useFakeTimers();
	try {
		const f = fixture();
		let finish!: (result: GoalContinuationLoopResult) => void;
		f.continueGoalLoop.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
		f.controller.scheduleFromIdle();
		const pass = f.controller.continueExclusive({ maxTurns: 1, maxStallTurns: 3, maxWallClockMinutes: 0 });
		await vi.advanceTimersByTimeAsync(100);
		expect(f.continueGoalLoop).toHaveBeenCalledTimes(1);
		f.setEnabled(scenario.enabled);
		finish({ turnsSubmitted: 1, stopReason: scenario.stopReason, finalSnapshot: f.snapshot() });
		await pass;
		expect(f.controller.hasPendingContinuation()).toBe(scenario.rearmed);
		if (scenario.rearmed) {
			await vi.advanceTimersByTimeAsync(100);
			expect(f.continueGoalLoop).toHaveBeenCalledTimes(2);
		}
		f.controller.dispose();
	} finally {
		vi.useRealTimers();
	}
});

it("rechecks a lane that starts after a continuation timer is armed", async () => {
	vi.useFakeTimers();
	try {
		const f = fixture();
		f.controller.scheduleFromIdle();
		f.setLane(true);
		await vi.advanceTimersByTimeAsync(100);
		expect(f.continueGoalLoop).not.toHaveBeenCalled();
		expect(f.controller.hasPendingContinuation()).toBe(false);
		f.controller.dispose();
	} finally {
		vi.useRealTimers();
	}
});

it("rechecks a lane after waiting for the foreground turn", async () => {
	vi.useFakeTimers();
	try {
		const f = fixture();
		f.setForeground(true);
		f.controller.scheduleFromIdle();
		await vi.advanceTimersByTimeAsync(100);
		f.setLane(true);
		f.releaseForeground();
		await vi.advanceTimersByTimeAsync(0);
		expect(f.continueGoalLoop).not.toHaveBeenCalled();
		f.controller.dispose();
	} finally {
		vi.useRealTimers();
	}
});

it("still admits a timed-out worker recovery while its lane is active", async () => {
	vi.useFakeTimers();
	try {
		const f = fixture();
		f.controller.scheduleFromIdle();
		f.setLane(true);
		f.setReason("worker_wait_timeout");
		await vi.advanceTimersByTimeAsync(100);
		expect(f.continueGoalLoop).toHaveBeenCalledOnce();
		f.controller.dispose();
	} finally {
		vi.useRealTimers();
	}
});

it("arms the recovery backoff after a pass and re-decides at its fixed deadline", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
	try {
		const f = fixture();
		f.setLane(true);
		f.setReason("worker_wait_timeout");
		const deadline = Date.now() + 60_000;
		f.continueGoalLoop.mockImplementationOnce(async () => {
			f.setBackoff(deadline);
			return { turnsSubmitted: 1, stopReason: "max_turns_reached" as const, finalSnapshot: f.snapshot() };
		});
		await f.controller.continueExclusive({ maxTurns: 1, maxStallTurns: 3, maxWallClockMinutes: 0 });
		expect(f.continueGoalLoop).toHaveBeenCalledTimes(1);
		expect(f.controller.hasPendingContinuation()).toBe(true);
		await vi.advanceTimersByTimeAsync(59_999);
		expect(f.continueGoalLoop).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(f.continueGoalLoop).toHaveBeenCalledTimes(2);
		f.controller.dispose();
	} finally {
		vi.useRealTimers();
	}
});

it("replans an armed recovery wait when new evidence changes the decision", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
	try {
		const f = fixture();
		f.setLane(true);
		f.setReason("worker_wait_timeout");
		f.setBackoff(Date.now() + 60_000);
		f.controller.scheduleFromIdle();
		await vi.advanceTimersByTimeAsync(5_000);
		f.setBackoff(undefined);
		f.controller.scheduleFromIdle();
		await vi.advanceTimersByTimeAsync(99);
		expect(f.continueGoalLoop).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(f.continueGoalLoop).toHaveBeenCalledOnce();
		f.controller.dispose();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(f.continueGoalLoop).toHaveBeenCalledOnce();
	} finally {
		vi.useRealTimers();
	}
});

it("classifies stall_recovery_exhausted as owner_answer_needed", () => {
	expect(
		classifyGoalAutoContinue({
			continuation: { reasonCode: "stall_recovery_exhausted" },
			enabled: true,
			toolsAvailable: true,
			armed: false,
			running: false,
			waitingForTurn: false,
			retrying: false,
			interrupted: false,
		}),
	).toBe("owner_answer_needed");
});
