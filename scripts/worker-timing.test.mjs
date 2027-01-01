// Offline runtime projection and monotonic clock fixtures. No model calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { observeWorkerTiming } from "./coding-eval/worker-timing.mjs";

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
		assert.equal(row.workerOverlapMs, null);
	}
	const trial = fixture();
	trial.update(3, 1, ["running", "running"]);
	assert.equal(trial.finish(20).workerConcurrencyComplete, false);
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
