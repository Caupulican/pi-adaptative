/** Pure Layer 0 bounded FIFO concurrency pool helpers shared across L2B, L3, and L5 search/codemode modules. Lifted verbatim from `core/tools/search-tool-runtime.ts` (which re-exports them). */

type PoolWaiter = {
	readonly grant: () => void;
};

export type ConcurrencyPoolBucket = {
	active: number;
	readonly waiters: Set<PoolWaiter>;
};

export function poolAbortError(signal: AbortSignal | undefined): Error {
	return signal?.reason instanceof Error ? signal.reason : new Error("Operation aborted");
}

/** Acquire a bounded FIFO concurrency slot with O(1) waiter cancellation on abort. */
export async function acquireConcurrencyPoolSlot<T>(
	bucket: ConcurrencyPoolBucket,
	limit: number,
	task: () => Promise<T>,
	signal?: AbortSignal,
	onIdle?: () => void,
): Promise<T> {
	if (signal?.aborted) throw poolAbortError(signal);
	if (bucket.active >= limit) {
		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const entry: PoolWaiter = {
				grant: () => {
					if (settled) return;
					settled = true;
					signal?.removeEventListener("abort", onAbort);
					resolve();
				},
			};
			const onAbort = () => {
				if (settled) return;
				settled = true;
				bucket.waiters.delete(entry);
				if (bucket.active === 0 && bucket.waiters.size === 0) onIdle?.();
				reject(poolAbortError(signal));
			};
			bucket.waiters.add(entry);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	} else {
		bucket.active++;
	}
	try {
		if (signal?.aborted) throw poolAbortError(signal);
		return await task();
	} finally {
		const next = bucket.waiters.values().next().value;
		if (next) {
			bucket.waiters.delete(next);
			next.grant();
		} else {
			bucket.active--;
			if (bucket.active === 0 && bucket.waiters.size === 0) onIdle?.();
		}
	}
}

export function createConcurrencyLimiter(
	limit: number,
): <T>(task: () => Promise<T>, signal?: AbortSignal) => Promise<T> {
	const bucket: ConcurrencyPoolBucket = { active: 0, waiters: new Set() };
	return (task, signal) => acquireConcurrencyPoolSlot(bucket, limit, task, signal);
}
