/** Clock and one-shot alarms shared by provider requests and the session that owns them. */
export interface TimerPort {
	/** Milliseconds on this port's clock. */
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
