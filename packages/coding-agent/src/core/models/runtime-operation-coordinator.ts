export { KeyedSingleFlight } from "../../kernel/boundary-ports.ts";

interface SerializedOperationRecord<TResult> {
	readonly key: string;
	readonly signal: AbortSignal;
	readonly promise: Promise<TResult>;
}

/**
 * One resource owns one mutation transaction. Equivalent intent shares the active result;
 * conflicting intent waits and re-evaluates after it. Retirement fences every continuation
 * without allowing a later generation to join stale work.
 */
export class SerializedOperationCoordinator<TResult> {
	private lifetime = new AbortController();

	get signal(): AbortSignal {
		return this.lifetime.signal;
	}
	private inFlight: SerializedOperationRecord<TResult> | undefined;

	run(key: string, operation: (isCurrent: () => boolean) => Promise<TResult>): Promise<TResult> {
		const active = this.inFlight;
		if (active && active.key === key && !active.signal.aborted) return active.promise;
		if (active) {
			return active.promise.then(
				() => this.run(key, operation),
				() => this.run(key, operation),
			);
		}

		const signal = this.signal;
		const promise = Promise.resolve().then(() => operation(() => !signal.aborted));
		const record = { key, signal, promise };
		this.inFlight = record;
		const clear = (): void => {
			if (this.inFlight === record) this.inFlight = undefined;
		};
		void promise.then(clear, clear);
		return promise;
	}

	retire(): void {
		const previous = this.lifetime;
		this.lifetime = new AbortController();
		previous.abort();
	}
}
