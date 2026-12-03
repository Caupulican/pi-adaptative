/** Owns the bounded process-local web cache and shared request lifetimes. */
interface Loaded<T> {
	value: T;
	bytes: number;
	cacheable?: boolean;
	ttl?: number;
	revalidated?: boolean;
}
interface Entry {
	value: unknown;
	bytes: number;
	expiresAt: number;
}
interface Flight {
	controller: AbortController;
	result: Promise<{ value: unknown; cached: boolean }>;
	waiters: number;
}

export class WebCache {
	private readonly entries = new Map<string, Entry>();
	private readonly flights = new Map<string, Flight>();
	private bytes = 0;
	private active = 0;

	private readonly maxEntries: number;
	private readonly maxBytes: number;
	private readonly now: () => number;

	constructor(maxEntries = 64, maxBytes = 16 * 1024 * 1024, now = Date.now) {
		this.maxEntries = maxEntries;
		this.maxBytes = maxBytes;
		this.now = now;
	}

	async read<T>(
		key: string,
		ttl: number,
		load: (stale: T | undefined, signal: AbortSignal) => Promise<Loaded<T>>,
		signal?: AbortSignal,
	): Promise<{ value: T; cached: boolean }> {
		signal?.throwIfAborted();
		const entry = this.entries.get(key);
		if (entry && entry.expiresAt > this.now()) {
			this.entries.delete(key);
			this.entries.set(key, entry);
			return { value: structuredClone(entry.value) as T, cached: true };
		}
		let flight = this.flights.get(key);
		if (!flight) {
			if (this.active >= this.maxEntries) throw new Error("Too many concurrent web requests");
			const controller = new AbortController();
			const result = Promise.resolve().then(async () => {
				controller.signal.throwIfAborted();
				const loaded = await load(structuredClone(entry?.value) as T | undefined, controller.signal);
				controller.signal.throwIfAborted();
				this.remove(key);
				const bytes = loaded.bytes + Buffer.byteLength(key);
				if (loaded.cacheable !== false && bytes <= this.maxBytes && this.maxEntries > 0) {
					this.entries.set(key, {
						value: structuredClone(loaded.value),
						bytes,
						expiresAt: this.now() + (loaded.ttl ?? ttl),
					});
					this.bytes += bytes;
					while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes)
						this.remove(this.entries.keys().next().value!);
				}
				return { value: loaded.value, cached: loaded.revalidated === true };
			});
			flight = { controller, result, waiters: 0 };
			const started = flight;
			this.flights.set(key, started);
			this.active++;
			const forget = () => {
				this.active--;
				if (this.flights.get(key) === started) this.flights.delete(key);
			};
			void result.then(forget, forget);
		}
		const joined = flight;
		joined.waiters++;
		try {
			const result = await waitForWebOperation(joined.result, signal);
			return { value: structuredClone(result.value) as T, cached: result.cached };
		} finally {
			if (--joined.waiters === 0 && this.flights.get(key) === joined) {
				this.flights.delete(key);
				joined.controller.abort();
			}
		}
	}

	private remove(key: string): void {
		const entry = this.entries.get(key);
		if (entry) {
			this.bytes -= entry.bytes;
			this.entries.delete(key);
		}
	}
}

/** DNS cannot be canceled on every platform. Detach promptly, consuming late settlement safely. */
export function waitForWebOperation<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	return new Promise((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
		if (signal.aborted) abort();
	});
}

export const sharedWebCache = new WebCache();
