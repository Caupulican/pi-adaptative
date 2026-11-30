/**
 * Tracks per-run provider retry waits and stream stalls to distinguish infrastructure
 * degradation from task/budget exhaustion when a wall-clock cap trips.
 */

export const INFRA_DEGRADATION_MIN_LOST_MS = 10_000;
export const INFRA_DEGRADATION_MIN_RATIO = 0.1;

export interface InfraDegradationSnapshot {
	readonly degraded: boolean;
	readonly lostMs: number;
	readonly totalElapsedMs: number;
	readonly lostRatio: number;
	readonly retryWaitMs: number;
	readonly stallWaitMs: number;
	readonly retryCount: number;
	readonly stallCount: number;
}

/** Accumulates provider retry sleeps and stream stall durations for one bounded run. */
export class RunInfraDegradationTracker {
	private retryWaitMs = 0;
	private stallWaitMs = 0;
	private retryCount = 0;
	private stallCount = 0;
	private readonly startedAtMs: number;
	private readonly now: () => number;

	constructor(startedAtMs: number = Date.now(), now: () => number = () => Date.now()) {
		this.startedAtMs = startedAtMs;
		this.now = now;
	}

	recordRetryWait(elapsedMs: number): void {
		if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return;
		this.retryWaitMs += elapsedMs;
		this.retryCount += 1;
	}

	recordStall(elapsedMs: number): void {
		if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return;
		this.stallWaitMs += elapsedMs;
		this.stallCount += 1;
	}

	snapshot(nowMs = this.now()): InfraDegradationSnapshot {
		const totalElapsedMs = Math.max(0, nowMs - this.startedAtMs);
		const lostMs = this.retryWaitMs + this.stallWaitMs;
		const lostRatio = totalElapsedMs > 0 ? Math.min(1, lostMs / totalElapsedMs) : lostMs > 0 ? 1 : 0;
		const degraded = lostMs >= INFRA_DEGRADATION_MIN_LOST_MS && lostRatio >= INFRA_DEGRADATION_MIN_RATIO;
		return {
			degraded,
			lostMs,
			totalElapsedMs,
			lostRatio,
			retryWaitMs: this.retryWaitMs,
			stallWaitMs: this.stallWaitMs,
			retryCount: this.retryCount,
			stallCount: this.stallCount,
		};
	}
}

let activeTrackerReader: () => RunInfraDegradationTracker | undefined = () => undefined;

/** Register the host runtime's async-local tracker reader without pulling Node APIs into browser bundles. */
export function registerActiveInfraTrackerReader(reader: () => RunInfraDegradationTracker | undefined): void {
	activeTrackerReader = reader;
}

/** Return the active run's infra-degradation tracker if one is registered and bound. */
export function getActiveRunInfraDegradationTracker(): RunInfraDegradationTracker | undefined {
	return activeTrackerReader();
}

/** Record retry backoff sleep duration on the active run's tracker, if any. */
export function recordActiveRunInfraRetryWait(elapsedMs: number): void {
	activeTrackerReader()?.recordRetryWait(elapsedMs);
}

/** Record stream stall duration on the active run's tracker, if any. */
export function recordActiveRunInfraStall(elapsedMs: number): void {
	activeTrackerReader()?.recordStall(elapsedMs);
}
