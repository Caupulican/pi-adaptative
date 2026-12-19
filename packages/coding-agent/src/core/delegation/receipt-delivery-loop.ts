/** Coalesce receipt signals and schedule bounded retries for failed delivery effects. */
import { DeliveryRetry } from "../util/retry-backoff.ts";
import type { TimerPort } from "../util/timer-port.ts";

interface ReceiptDeliveryLoopDeps {
	subscribe(signal: () => void): readonly (() => void)[];
	isDisposed(): boolean;
	flush(): void;
	warn(message: string): void;
	failureMessage: string;
	timers?(): TimerPort;
}

/** Shared lifecycle for durable receipt owners; delivery policy stays with each owner. */
export class ReceiptDeliveryLoop {
	private readonly deps: ReceiptDeliveryLoopDeps;
	private readonly unsubscribe: readonly (() => void)[];
	private disposed = false;
	private scheduled = false;
	private flushing = false;
	private readonly retry: DeliveryRetry;

	constructor(deps: ReceiptDeliveryLoopDeps) {
		this.deps = deps;
		this.retry = new DeliveryRetry({
			timers: deps.timers,
			wake: () => this.schedule(),
			onError: (error) =>
				this.warn(`Receipt retry timer failed: ${error instanceof Error ? error.message : String(error)}`),
		});
		this.unsubscribe = deps.subscribe(() => this.signal());
		this.signal();
	}

	get active(): boolean {
		return !this.disposed && !this.deps.isDisposed();
	}

	signal(): void {
		this.retry.reset();
		this.schedule();
	}

	private schedule(): void {
		if (!this.active || this.scheduled) return;
		this.scheduled = true;
		queueMicrotask(() => {
			this.scheduled = false;
			if (!this.active || this.flushing) return;
			this.flushing = true;
			try {
				this.deps.flush();
			} catch (error) {
				this.warn(`${this.deps.failureMessage}: ${error instanceof Error ? error.message : String(error)}`);
			} finally {
				this.flushing = false;
			}
		});
	}

	/** Retry only a failed effect, never a receipt merely waiting on its parent or branch. */
	retryFailure(): void {
		if (this.active && !this.scheduled) this.retry.schedule();
	}

	warn(message: string): void {
		try {
			this.deps.warn(message);
		} catch {
			/* Diagnostics cannot consume a receipt obligation. */
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.retry.reset();
		for (const unsubscribe of this.unsubscribe) {
			try {
				unsubscribe();
			} catch (error) {
				this.warn(`Receipt subscription cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}
}
