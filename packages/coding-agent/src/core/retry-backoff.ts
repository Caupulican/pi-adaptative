/** Bounded retry deadlines shared by coordinators that retry failed effects. */
import { SYSTEM_TIMER_PORT, type TimerPort } from "./util/timer-port.ts";

/** The first retry waits this long; each further failure doubles the wait. */
const RETRY_BASE_MS = 1_000;
/** No retry waits longer than this. */
export const RETRY_MAX_MS = 60_000;

/** The wait after `failures` failures in a row: one second doubling to at most one minute. */
export function retryDelayMs(failures: number): number {
	return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (failures - 1));
}

/**
 * One bounded backoff: when the next retry is due (`at`, undefined while none is armed) and how many failures in a row
 * it answers (`failures`). The clock is the coordinator's.
 */
export class RetryBackoff {
	private dueAt: number | undefined;
	private count = 0;
	private readonly now: () => number;

	constructor(now: () => number) {
		this.now = now;
	}

	get at(): number | undefined {
		return this.dueAt;
	}

	get failures(): number {
		return this.count;
	}

	/** Every failure advances the backoff and arms the next retry. */
	fail(): void {
		this.count += 1;
		this.dueAt = this.now() + retryDelayMs(this.count);
	}

	/** One failed round advances the backoff once; a round that fails again while a retry is armed does not advance it. */
	failRound(): void {
		if (this.dueAt === undefined) this.fail();
	}

	/** The armed retry is taken (it is due or superseded); the failure count stays. */
	disarm(): void {
		this.dueAt = undefined;
	}

	/** A round that finished without a failure starts the backoff again from its base. */
	clearFailures(): void {
		this.count = 0;
	}

	reset(): void {
		this.count = 0;
		this.dueAt = undefined;
	}
}

interface DeliveryRetryDeps {
	wake(): void;
	onError(error: unknown): void;
	timers?(): TimerPort;
}

const MAX_DELIVERY_RETRIES = 5;

/**
 * One recovery wake for idempotent deliveries. Another event can supersede the alarm.
 * Keep no payload here. The owning coordinator re-reads its journal before trying again.
 */
export class DeliveryRetry {
	private failures = 0;
	private alarm?: { timers: TimerPort; handle?: unknown };

	private readonly deps: DeliveryRetryDeps;

	constructor(deps: DeliveryRetryDeps) {
		this.deps = deps;
	}

	get pending(): boolean {
		return this.alarm !== undefined;
	}

	get exhausted(): boolean {
		return this.failures > MAX_DELIVERY_RETRIES;
	}

	schedule(): void {
		if (this.pending || this.exhausted) return;
		this.failures++;
		if (this.exhausted) return;
		try {
			const timers = this.deps.timers?.() ?? SYSTEM_TIMER_PORT;
			const alarm: { timers: TimerPort; handle?: unknown } = { timers };
			this.alarm = alarm;
			const handle = timers.setTimeout(() => {
				if (this.alarm !== alarm) return;
				this.alarm = undefined;
				this.deps.wake();
			}, retryDelayMs(this.failures));
			if (this.alarm === alarm) alarm.handle = handle;
			else timers.clearTimeout(handle);
		} catch (error) {
			this.alarm = undefined;
			this.failures = MAX_DELIVERY_RETRIES + 1;
			this.deps.onError(error);
		}
	}

	reset(): void {
		const alarm = this.alarm;
		this.alarm = undefined;
		this.failures = 0;
		if (alarm?.handle === undefined) return;
		try {
			alarm.timers.clearTimeout(alarm.handle);
		} catch (error) {
			this.deps.onError(error);
		}
	}
}
