/**
 * The clock and timers of a recovery, retry or watchdog alarm. A host (the test harness) may inject its own port so the
 * alarm fires on an event instead of the wall clock. An owner that compares a deadline it persisted against the time an
 * alarm fired reads both from the same port: `now()` is the clock its alarms are due on. Every owner of a recovery
 * timer takes a `TimerPort` and defaults to `SYSTEM_TIMER_PORT`. The kernel owns the port so its own retry backoff can
 * run on it; the host's owner registry lives in `core/util/timer-port.ts`.
 */
export interface TimerPort {
	/** Epoch milliseconds on this port's clock. */
	now(): number;
	setTimeout(callback: () => void, delayMs: number, options?: TimerOptions): unknown;
	clearTimeout(handle: unknown): void;
}

export interface TimerOptions {
	/**
	 * The pending alarm holds the process open. Only a wait the process's own result is behind asks for it (a retry
	 * backoff, a provider admission pause, the detached bot daemon's lease renewal, which is that process's whole
	 * life): a one-shot run must not exit in the middle of it. Every other alarm (a watchdog, a heartbeat, a recovery
	 * wake) never keeps the process alive.
	 */
	readonly keepAlive?: boolean;
}

/** The default port: the system clock and the global timer pair, each timer unreferenced unless it asks to keep the process alive. */
export const SYSTEM_TIMER_PORT: TimerPort = {
	now: () => Date.now(),
	setTimeout: (callback, delayMs, options) => {
		const timer = setTimeout(callback, delayMs);
		if (options?.keepAlive !== true) timer.unref?.();
		return timer;
	},
	clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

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
