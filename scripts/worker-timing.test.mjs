// Offline runtime projection and monotonic clock fixtures. No model calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { captureWorkerReceiptFacts } from "../packages/coding-agent/src/core/orchestration/worker-result-receipts.ts";
import { observeWorkerTiming } from "./coding-eval/worker-timing.mjs";
import { settledTurn, settlementBlockers } from "./coding-eval/turn-settlement.mjs";

function fixture() {
	let elapsed = 0;
	let state = { lastOrdinal: 0, attempts: {} };
	let listener;
	const observer = observeWorkerTiming({
		taskRuntime: { getSnapshot: () => state },
		subscribeOrchestrationStore(fn) {
			listener = fn;
			return () => { listener = undefined; };
		},
	}, () => 1000 + elapsed);
	return {
		phase: observer.phase,
		trace: observer.trace,
		update(ms, ordinal, statuses, commits = [{ ordinal, type: "attempt.started" }]) {
			elapsed = ms;
			state = statuses && {
				lastOrdinal: ordinal,
				attempts: Object.fromEntries(statuses.map((status, i) => [String(i), { attemptId: String(i), status }])),
			};
			for (const event of commits) listener(event);
		},
		finish(ms) {
			elapsed = ms;
			const result = observer.finish();
			observer.dispose();
			assert.equal(listener, undefined);
			return result;
		},
	};
}

test("worker timing measures disjoint intervals of wall time with two or more running attempts", () => {
	const trial = fixture();
	trial.update(4, 1, ["queued", "leased"]);
	trial.update(10, 2, ["running", "leased"]);
	trial.update(12, 3, ["running", "running"]);

	trial.update(16, 4, ["running", "running", "running"]);
	trial.update(18, 5, ["completed", "running", "running"]);
	trial.update(19, 6, ["completed", "suspended", "running"]);
	trial.update(26, 7, ["completed", "running", "running"]);
	trial.update(31, 8, ["completed", "running", "failed"]);
	trial.update(35, 9, ["completed", "completed", "failed"]);
	assert.deepEqual(trial.finish(50), {
		peakRunningWorkers: 3,
		workerConcurrencyComplete: true,
		timingWindowMs: 50,
		firstWorkerRunningMs: 10,
		lastWorkerSettledMs: 35,
		afterWorkersMs: 15,
		workerOverlapMs: 12,
	});
});

test("a checkpoint captures status and wait changes once and retains evidence across retries", () => {
	const trial = fixture();
	trial.phase("foreground");
	trial.update(2, 1, ["queued"]);
	trial.update(3, 2, ["queued"]);
	trial.update(5, 3, ["running"]);
	const blockers = ["attempts", "execution"];
	trial.phase("settling", blockers);
	blockers.push("mutated");
	trial.phase("settling", ["attempts", "execution"]);
	const active = trial.trace();
	trial.update(9, 4, ["suspended"]);
	trial.update(12, 5, ["running"]);
	trial.update(20, 6, ["completed"]);
	trial.phase("settling", ["parentDeliveries"]);
	trial.phase("grading");
	assert.equal(trial.finish(24).workerConcurrencyComplete, true);
	assert.deepEqual(active.waitingFor, ["attempts", "execution"]);
	assert.deepEqual(active.transitions, [
		{ atMs: 0, phase: "foreground", waitingFor: [] },
		{ atMs: 2, attemptId: "0", status: "queued" },
		{ atMs: 5, attemptId: "0", status: "running" },
		{ atMs: 5, phase: "settling", waitingFor: ["attempts", "execution"] },
	]);
	assert.deepEqual(trial.trace().transitions.slice(4).map((event) => event.status ?? event.phase),
		["suspended", "running", "completed", "settling", "grading"]);
	assert.equal(trial.trace().truncated, false);
});

test("lost identities, resurrection and truncated traces cannot certify overlap", () => {
	for (const status of [[], ["completed"]]) {
		const trial = fixture();
		trial.update(1, 1, ["running"]);
		trial.update(2, 2, status);
		trial.update(3, 3, ["running"]);
		trial.update(4, 4, ["completed"]);
		assert.equal(trial.finish(5).workerConcurrencyComplete, false);
	}
	const trial = fixture();
	for (let i = 1; i <= 300; i++) trial.update(i, i, [i % 2 ? "running" : "suspended"]);
	trial.update(301, 301, ["completed"]);
	assert.equal(trial.finish(302).workerOverlapMs, null);
	assert.equal(trial.trace().truncated, true);
	assert.equal(trial.trace().transitions.length, 256);
});

test("settlement exposes every active blocker and requires a repeated quiet cursor", async () => {
	let active = true;
	let poll = 0;
	const session = {
		prompt: async () => {},
		waitForForegroundIdle: async () => { active = ++poll === 1; },
		backgroundLanes: { getTaskRuntimeSnapshot: () => ({ lastOrdinal: Math.min(poll, 3) }) },
		getDurableCumulativeUsage: () => ({ settled: false, history: active ? "loading" : "unavailable" }),
		nativeActivity: { isSettled: () => !active },
		getResourceSnapshot: () => ({
			workers: active ? {
				ingressPromiseCount: 1, executionPromiseCount: 2, inFlightLedgerCount: 1,
				pendingPhysicalCleanups: ["private"], pendingTerminalHandoffCount: 1,
			} : undefined,
			backgroundToolTasks: { physicalExecutions: Number(active) },
			terminalHandoffs: { pendingDeliveries: Number(active) },
		}),
	};
	const state = { attempts: { a: { status: "suspended" } }, notifications: { n: { status: "pending" } } };
	assert.deepEqual(settlementBlockers(session, state), [
		"usage", "nativeActivity", "attempts", "notifications", "ingress", "execution", "ledger",
		"physicalCleanup", "terminalHandoffs", "parentDeliveries", "backgroundTools",
	]);
	const trial = fixture();
	const manager = {
		getLeafId: () => poll ? "answer" : undefined,
		getBranch: () => [{ type: "message", message: {
			role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ready" }],
		} }],
	};
	assert.equal(await settledTurn(session, manager, "request", trial), "ready");
	assert.equal(poll, 4);
	assert.equal(trial.trace().phase, "grading");
	assert.equal(trial.trace().transitions.at(-2).waitingFor[0], "stableCursor");
	assert.ok(!JSON.stringify(trial.trace()).includes("private"));
	trial.finish(2);
});

test("direct observations and instantaneous peaks earn no running overlap", () => {
	assert.deepEqual(fixture().finish(23), {
		peakRunningWorkers: 0,
		workerConcurrencyComplete: true,
		timingWindowMs: 23,
		firstWorkerRunningMs: null,
		lastWorkerSettledMs: null,
		afterWorkersMs: null,
		workerOverlapMs: 0,
	});
	const trial = fixture();
	trial.update(3, 1, ["running", "running"]);
	trial.update(3, 2, ["running", "completed"]);
	trial.update(4, 3, ["completed", "completed"]);
	const row = trial.finish(8);
	assert.equal(row.workerConcurrencyComplete, true);
	assert.equal(row.peakRunningWorkers, 2);
	assert.equal(row.workerOverlapMs, 0);
});

test("observation gaps, stale or malformed status, backwards time and unsettled workers withhold overlap", () => {
	for (const event of [
		[4, 2, null],
		[4, 3, ["running", "running"]],
		[4, 0, ["running", "running"]],
		[4, 1, ["completed", "running"]],
		[4, 2, ["running", "unknown"]],
		[2, 2, ["running", "running"]],
	]) {
		const trial = fixture();
		trial.update(3, 1, ["running", "running"]);
		trial.update(...event);
		trial.update(8, event[1] + 1, ["completed", "completed"]);
		const row = trial.finish(15);
		assert.equal(row.workerConcurrencyComplete, false);
		assert.equal(row.peakRunningWorkers, null);
		assert.equal(row.workerOverlapMs, null);
	}
	const trial = fixture();
	trial.update(3, 1, ["running", "running"]);
	const unsettled = trial.finish(20);
	assert.equal(unsettled.workerConcurrencyComplete, false);
	assert.equal(unsettled.peakRunningWorkers, null);
});

test("retention pruning withholds worker timing and uncertified peak counts", () => {
	let state = { lastOrdinal: 0, attempts: {}, retentionArchiveIds: [] };
	let listener;
	const observer = observeWorkerTiming({
		taskRuntime: { getSnapshot: () => state },
		subscribeOrchestrationStore(fn) {
			listener = fn;
			return () => { listener = undefined; };
		},
	}, () => 1000);
	state = {
		lastOrdinal: 1,
		retentionArchiveIds: ["archive-1"],
		attempts: { a: { attemptId: "a", status: "completed" } },
	};
	listener({ ordinal: 1, type: "attempt.finished" });
	const result = observer.finish();
	assert.equal(result.workerConcurrencyComplete, false);
	assert.equal(result.peakRunningWorkers, null);
	assert.equal(result.workerOverlapMs, null);
});

test("settlement blocks on undelivered receipts, holds, scheduler, reconciliation, notifications and foreground recovery", () => {
	const delivery = { succeeded: 0, failed: 0 };
	const receiptAttempt = (attemptId, taskId, disposition, status = "completed") => ({
		attemptId,
		taskId,
		status,
		dispatch: { receiptOrigin: { sessionId: "session", leafId: "leaf" } },
		result: {
			attemptId,
			taskId,
			resultId: `${taskId}-result`,
			status,
			nextAction: disposition === "parent_review" ? "parent_review" : "none",
			receipts: {
				version: 1,
				...captureWorkerReceiptFacts({
					tests: { passed: 0, failed: 0 }, commits: delivery, pushes: delivery, publishes: delivery,
					filesChanged: ["a.ts"], toolCalls: 1, succeededToolCalls: 1,
				}),
				acceptance: { disposition, verificationRequired: false, reasonCode: "ok" },
			},
		},
	});
	const session = {
		getDurableCumulativeUsage: () => ({ settled: true }),
		nativeActivity: { isSettled: () => true },
		getResourceSnapshot: () => ({
			workers: {
				ingressPromiseCount: 0,
				executionPromiseCount: 0,
				inFlightLedgerCount: 0,
				pendingPhysicalCleanups: [],
				pendingTerminalHandoffCount: 0,
				executingHolds: [{ agentId: "a", count: 1 }],
				scheduler: { queuedCount: 1, deferredCount: 0, preflightPromiseCount: 0, runningPromiseCount: 0, pendingCancellationCount: 0 },
				control: { reconcilingTaskBearingCount: 1, scheduledReconciliationCount: 0 },
			},
			terminalHandoffs: { pendingDeliveries: 0, activeDeliveryIdentities: 1 },
			backgroundToolTasks: { physicalExecutions: 0, queuedNotifications: 1, activeNotificationRecords: 0, notificationDrainActive: false, notificationRetryActive: false },
			foregroundRecovery: { activeRuns: 1, retrying: false },
		}),
	};
	const state = {
		tasks: {
			auto: { task: { taskId: "auto", status: "completed" }, attemptIds: ["auto-a"] },
			review: { task: { taskId: "review", status: "blocked" }, attemptIds: ["review-a"] },
		},
		attempts: {
			"auto-a": {
				...receiptAttempt("auto-a", "auto", "accepted"),
				usageReceipts: { u1: { receiptId: "u1" } },
				parentWrites: { p1: { writeId: "p1" } },
			},
			"review-a": receiptAttempt("review-a", "review", "parent_review", "partial"),
		},
		notifications: {},
	};
	assert.deepEqual(settlementBlockers(session, state), [
		"usageReceipts", "parentWrites", "workerReceipts", "executingHolds",
		"scheduler", "reconciliation", "parentDeliveries", "backgroundTools", "foreground",
	]);
	// parentReviewRequired receipts alone must not block settlement.
	const reviewOnlyState = {
		tasks: { review: state.tasks.review },
		attempts: { "review-a": state.attempts["review-a"] },
		notifications: {},
	};
	const quietSession = {
		getDurableCumulativeUsage: () => ({ settled: true }),
		nativeActivity: { isSettled: () => true },
		getResourceSnapshot: () => ({
			terminalHandoffs: { pendingDeliveries: 0, activeDeliveryIdentities: 0 },
			backgroundToolTasks: { physicalExecutions: 0, queuedNotifications: 0, activeNotificationRecords: 0, notificationDrainActive: false, notificationRetryActive: false },
			foregroundRecovery: { activeRuns: 0, retrying: false },
		}),
	};
	assert.deepEqual(settlementBlockers(quietSession, reviewOnlyState), []);
});

test("settlement rejects parked unresolved delivery after other producers settle", async () => {
	const tools = { physicalExecutions: 0, queuedNotifications: 1, activeNotificationRecords: 1,
		notificationsParked: true, notificationDrainActive: false, notificationRetryActive: false };
	const session = {
		prompt: async () => {}, waitForForegroundIdle: async () => {},
		getDurableCumulativeUsage: () => ({ settled: true }),
		nativeActivity: { isSettled: () => true },
		backgroundLanes: { getTaskRuntimeSnapshot: () => ({ attempts: {}, notifications: {}, lastOrdinal: 0 }) },
		getResourceSnapshot: () => ({ backgroundToolTasks: tools }),
	};
	const phases = [];
	await assert.rejects(settledTurn(session, { getLeafId: () => "answer" }, "finish", {
		phase: (phase, blockers) => phases.push({ phase, blockers }),
	}), /delivery is parked with unresolved output/);
	assert.deepEqual(phases.at(-1), { phase: "blocked", blockers: ["parkedBackgroundDelivery"] });
	for (const override of [
		{ notificationsParked: false }, { queuedNotifications: 0, activeNotificationRecords: 0 },
		{ physicalExecutions: 1 }, { notificationDrainActive: true }, { notificationRetryActive: true },
	]) {
		const resources = { ...tools, ...override };
		const blockers = settlementBlockers({ ...session, getResourceSnapshot: () => ({ backgroundToolTasks: resources }) }, {});
		assert.equal(blockers.includes("parkedBackgroundDelivery"), false);
	}
	// Another worker can still produce task activity that resumes parked notifications.
	assert.deepEqual(settlementBlockers(session, { attempts: { a: { status: "running" } } }),
		["attempts", "backgroundTools", "parkedBackgroundDelivery"]);
});

test("unnotified ordinal advances invalidate timing and finish disposes the listener", () => {
	let elapsed = 0;
	let state = { lastOrdinal: 0, attempts: {} };
	let listener;
	let unsubscribes = 0;
	const observer = observeWorkerTiming({
		taskRuntime: { getSnapshot: () => state },
		subscribeOrchestrationStore(fn) {
			listener = fn;
			return () => {
				unsubscribes++;
				listener = undefined;
			};
		},
	}, () => 1000 + elapsed);
	elapsed = 5;
	state = { lastOrdinal: 1, attempts: { a: { attemptId: "a", status: "completed" } } };
	const result = observer.finish();
	assert.equal(result.workerConcurrencyComplete, false);
	assert.equal(result.workerOverlapMs, null);
	assert.equal(listener, undefined);
	assert.equal(unsubscribes, 1);
	observer.dispose();
	assert.equal(unsubscribes, 1);
});

test("post-transaction host events preserve overlap only when every commit is observed", () => {
	const first = { ordinal: 2, type: "host_source.ended" };
	const last = { ordinal: 3, type: "host_source.registered" };
	for (const [commits, complete] of [
		[[first, last], true],
		[[first], false],
		[[last], false],
		[[first, { ...last, type: "attempt.started" }], false],
		[[{ ...first, type: "attempt.completed" }, last], false],
	]) {
		const trial = fixture();
		trial.update(2, 1, ["running", "running"]);
		trial.update(3, 3, ["running", "running"], commits);
		trial.update(7, 4, ["completed", "completed"]);
		const result = trial.finish(9);
		assert.equal(result.workerConcurrencyComplete, complete);
		assert.equal(result.workerOverlapMs, complete ? 5 : null);
	}
});
