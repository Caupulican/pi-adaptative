// Integrate concurrent running attempts over the grading window. No provider activity is inferred.
import { ATTEMPT_STATUSES } from "../../packages/coding-agent/src/core/orchestration/contracts.ts";
import { terminalAttemptStatus } from "../../packages/coding-agent/src/core/orchestration/task-runtime-state.ts";
import { isPlainRecord } from "../../packages/coding-agent/src/core/util/value-guards.ts";

// Keep incident evidence in the checkpoint even when the trial never returns from a turn.
const MAX_TRANSITIONS = 256;

export function observeWorkerTiming(lanes, now = () => performance.now()) {
	const runtime = lanes.taskRuntime;
	const start = now();
	const statuses = new Map();
	const transitions = [];
	let phase = "starting";
	let waitingFor = [];
	let truncated = false;
	let ordinal;
	let projected;
	let running = 0;
	let peakRunningWorkers = 0;
	let first = null;
	let last = null;
	let previous = 0;
	let overlap = 0;
	let complete = true;
	let finished = false;
	let disposed = false;
	const record = (elapsed, change) => {
		if (transitions.length >= MAX_TRANSITIONS) {
			truncated = true;
			return;
		}
		transitions.push({ atMs: Math.floor(elapsed), ...change });
	};
	const trace = () => ({ phase, waitingFor, truncated, transitions: [...transitions] });
	const sample = (event, final = false) => {
		if (finished) return;
		try {
			const state = runtime.getSnapshot();
			const elapsed = now() - start;
			if (!isPlainRecord(state.attempts) || state.retentionArchiveIds?.length || !Number.isFinite(elapsed) || elapsed < previous || !Number.isSafeInteger(state.lastOrdinal) ||
				state.lastOrdinal < 0) complete = false;
			// The store publishes every commit in order, after a host transaction has updated the
			// projection. Only coalesce host notifications that cannot change attempt lifetimes.
			const batched = event && (event.ordinal < state.lastOrdinal || ordinal < projected);
			if (event) {
				if (event.ordinal !== ordinal + 1 || event.ordinal > state.lastOrdinal ||
					(ordinal < projected && projected !== state.lastOrdinal) ||
					(batched && !/^host_(event|source)\./.test(event.type))) complete = false;
			} else if (final && state.lastOrdinal !== ordinal) complete = false;
			let count = 0;
			let seen = 0;
			for (const [id, attempt] of Object.entries(state.attempts)) {
				if (ordinal === undefined || !id || attempt.attemptId !== id || !ATTEMPT_STATUSES.includes(attempt.status) ||
					(final && !terminalAttemptStatus(attempt.status))) complete = false;
				if (statuses.get(id) !== attempt.status) {
					if (final || batched || (statuses.has(id) && terminalAttemptStatus(statuses.get(id)))) complete = false;
					record(elapsed, { attemptId: id, status: attempt.status });
					if (!truncated) statuses.set(id, attempt.status);
				}
				seen++;
				if (attempt.status === "running") count++;
			}
			if (seen !== statuses.size) complete = false;
			if ((final || batched) && count !== running) complete = false;
			if (running >= 2) overlap += elapsed - previous;
			if (count > 0) first ??= elapsed;
			if (running > 0 && count === 0) last = elapsed;
			peakRunningWorkers = Math.max(peakRunningWorkers, count);
			running = count;
			previous = elapsed;
			ordinal = event ? event.ordinal : state.lastOrdinal;
			projected = state.lastOrdinal;
		} catch {
			// A missing transition cannot be reconstructed from the next sample.
			complete = false;
		}
	};
	const unsubscribe = lanes.subscribeOrchestrationStore((event) => sample(event));
	const dispose = () => {
		if (disposed) return;
		disposed = true;
		unsubscribe();
	};
	sample();
	return {
		dispose,
		phase(next, blockers = []) {
			if (phase === next && waitingFor.length === blockers.length && blockers.every((b, i) => b === waitingFor[i])) return;
			phase = next;
			waitingFor = [...blockers];
			record(now() - start, { phase, waitingFor });
		},
		trace,
		finish() {
			sample(undefined, true);
			finished = true;
			dispose();
			if (truncated) complete = false;
			const end = Math.floor(previous);
			const settled = last === null ? null : Math.floor(last);
			return {
				peakRunningWorkers: complete ? peakRunningWorkers : null,
				workerConcurrencyComplete: complete,
				timingWindowMs: complete ? end : null,
				firstWorkerRunningMs: complete && first !== null ? Math.floor(first) : null,
				lastWorkerSettledMs: complete ? settled : null,
				afterWorkersMs: complete && settled !== null ? end - settled : null,
				workerOverlapMs: complete ? Math.floor(overlap) : null,
			};
		},
	};
}
