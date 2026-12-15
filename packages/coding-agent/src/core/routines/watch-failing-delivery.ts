/** Retry one watch failure notice until acceptance or cancellation of its failure streak. */
import type { TimerPort } from "../util/timer-port.ts";

/** One immutable notice and its in-memory delivery attempts; the sender owns durable acceptance and replay identity. */
export class WatchFailingDelivery<T> {
	private readonly abort = new AbortController();
	private timer: unknown;
	private delay = 1_000;
	private warned = false;
	private started = false;
	private running = false;
	private readonly value: T;
	private readonly timers: TimerPort;
	private readonly send: (value: T, signal: AbortSignal) => void | Promise<void>;
	private readonly accepted: () => void;
	private readonly warn: (error: unknown) => void;

	constructor(
		value: T,
		timers: TimerPort,
		send: (value: T, signal: AbortSignal) => void | Promise<void>,
		accepted: () => void,
		warn: (error: unknown) => void,
	) {
		this.value = value;
		this.timers = timers;
		this.send = send;
		this.accepted = accepted;
		this.warn = warn;
	}

	start(): void {
		if (this.started || this.abort.signal.aborted) return;
		this.started = true;
		this.attempt();
	}

	private attempt(): void {
		if (this.abort.signal.aborted || this.running || this.timer !== undefined) return;
		this.running = true;
		void Promise.resolve()
			.then(() => {
				this.abort.signal.throwIfAborted();
				return this.send(this.value, this.abort.signal);
			})
			.then(
				() => {
					this.running = false;
					if (!this.abort.signal.aborted) this.accepted();
				},
				(error: unknown) => {
					this.running = false;
					if (this.abort.signal.aborted) return;
					if (!this.warned) {
						this.warned = true;
						this.warn(error);
					}
					const delay = this.delay;
					this.delay = Math.min(this.delay * 2, 60_000);
					try {
						this.timer = this.timers.setTimeout(() => {
							this.timer = undefined;
							this.attempt();
						}, delay);
					} catch (timerError) {
						this.warn(timerError);
					}
				},
			);
	}

	/** A later failed check can recover an alarm that could not be armed. */
	retryIfUnscheduled(): void {
		if (this.started) this.attempt();
	}

	cancel(): void {
		this.abort.abort();
		if (this.timer !== undefined) this.timers.clearTimeout(this.timer);
		this.timer = undefined;
	}
}
