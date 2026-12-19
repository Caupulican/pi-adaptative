import { awaitPreflight } from "../../kernel/preflight.ts";
import type { ArtifactStore } from "../context/context-artifacts.ts";
import type { BroadQueryTracker } from "../context/tool-output-packer.ts";
import type { ReadOperationFactory } from "../util/read-operation-context.ts";
import { defaultFffSearchBackend, type FffSearchBackend } from "./fff-search-backend.ts";
import { defaultSearchRouter, type SearchRouter } from "./search-router.ts";

/** Detach the caller from a pending read. The backend still owns any required cleanup. */
export async function awaitSearchRead<T>(signal: AbortSignal | undefined, read: () => T | Promise<T>): Promise<T> {
	try {
		const value = await awaitPreflight(() => Promise.resolve(read()), signal);
		signal?.throwIfAborted();
		return value;
	} catch (error) {
		if (signal?.aborted) throw new Error("Operation aborted");
		throw error;
	}
}

export const MAX_SEARCH_CONCURRENT_SUBPROCESSES = 8;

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

export const withSearchSubprocessSlot = createConcurrencyLimiter(MAX_SEARCH_CONCURRENT_SUBPROCESSES);

export interface SearchToolRuntimeOptions<Operations> {
	readOperation?: ReadOperationFactory;
	operations?: Operations;
	/** Set false to force the managed executable instead of the resident index. */
	fff?: FffSearchBackend | false;
	searchRouter?: SearchRouter;
	/** Optional artifact storage for results exceeding the preview budget. */
	artifactStore?: ArtifactStore;
	broadQueryTracker?: BroadQueryTracker;
}

export function resolveSearchToolRuntime<Operations>(options?: SearchToolRuntimeOptions<Operations>) {
	return {
		operations: options?.operations,
		fffBackend:
			options?.readOperation || options?.operations || options?.fff === false
				? undefined
				: (options?.fff ?? defaultFffSearchBackend),
		searchRouter: options?.searchRouter ?? defaultSearchRouter,
		artifactStore: options?.artifactStore,
		broadQueryTracker: options?.broadQueryTracker,
	};
}
