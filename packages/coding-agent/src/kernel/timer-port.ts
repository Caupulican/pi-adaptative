/** Session alarms and bounded waits run on the same timer port as provider requests. */
import { SYSTEM_TIMER_PORT, type TimerOptions, type TimerPort } from "@caupulican/pi-ai/timer-port";

export { SYSTEM_TIMER_PORT, type TimerOptions, type TimerPort };

/** Synchronous file retries block the thread, so callers bound the total delay through their retry schedule. */
export function blockingSleepMs(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Longest single wait of an {@link alarmAt} alarm: a third of the shortest start window a routine slot can have. */
export const WALL_ALARM_RECHECK_MS = 20_000;

export interface WallAlarm {
	/** Clears the pending wait; the alarm never fires after it. Idempotent. */
	stop(): void;
}

/**
 * Fires `fire` once, when the port's clock reads `atMs` or later. A platform timer counts elapsed time on a clock that
 * can stop while the machine sleeps and does not follow steps of the wall clock, so one long timer toward a wall instant
 * fires late by every suspension and step. This alarm waits at most `recheckMs` at a time and reads `now()` after each
 * wait without other work: it fires within `recheckMs` of the instant (or of a resume after it), never before it, and
 * no wait approaches the platform's 2^31 ms timer limit. It never keeps the process alive.
 */
export function alarmAt(
	timers: TimerPort,
	atMs: number,
	fire: () => void,
	recheckMs = WALL_ALARM_RECHECK_MS,
): WallAlarm {
	let handle: unknown;
	let stopped = false;
	const wait = (): void => {
		handle = timers.setTimeout(
			() => {
				if (stopped) return;
				if (timers.now() < atMs) {
					wait();
					return;
				}
				stopped = true;
				fire();
			},
			Math.max(0, Math.min(atMs - timers.now(), recheckMs)),
		);
	};
	wait();
	return {
		stop: () => {
			if (stopped) return;
			stopped = true;
			timers.clearTimeout(handle);
		},
	};
}

export interface RepeatingAlarm {
	/** Clears the pending tick; a tick that is running finishes, and no tick runs after it. Idempotent. */
	stop(): void;
}

/**
 * `setInterval`/`clearInterval` on a port: each tick is one `setTimeout` of `intervalMs`, re-armed before the tick runs,
 * so a tick that throws or is slow never stops or skews the cadence and a tick that calls `stop` cancels the next one.
 * The alarm keeps the process alive only when `options.keepAlive` asks: a process whose whole work is the cadence.
 */
export function repeatEvery(
	timers: TimerPort,
	intervalMs: number,
	tick: () => void,
	options?: TimerOptions,
): RepeatingAlarm {
	let handle: unknown;
	let stopped = false;
	const arm = (): void => {
		handle = timers.setTimeout(
			() => {
				if (stopped) return;
				arm();
				tick();
			},
			intervalMs,
			options,
		);
	};
	arm();
	return {
		stop: () => {
			if (stopped) return;
			stopped = true;
			timers.clearTimeout(handle);
		},
	};
}

/**
 * Resolves true once `run` has ended, false when `ms` pass first. A run that ENDED IN FAILURE has still ended: its failure belongs to
 * the caller that started it, and the closing sequence only needs to know the run is over (rejecting here would skip the rest of the
 * ordered shutdown). The default wait keeps the process alive. A supplied watchdog uses its own clock and lifetime.
 */
export async function runSettlesWithin(run: Promise<unknown>, ms: number, watchdog?: TimerPort): Promise<boolean> {
	const timers = watchdog ?? SYSTEM_TIMER_PORT;
	let timer: unknown;
	try {
		return await Promise.race([
			run.then(
				() => true,
				() => true,
			),
			new Promise<boolean>((resolve) => {
				timer = timers.setTimeout(() => resolve(false), ms, watchdog ? undefined : { keepAlive: true });
			}),
		]);
	} finally {
		if (timer !== undefined) timers.clearTimeout(timer);
	}
}
