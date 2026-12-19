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

import {
	acquireConcurrencyPoolSlot,
	type ConcurrencyPoolBucket,
	createConcurrencyLimiter,
	poolAbortError,
} from "../../kernel/tool-contracts/search-contracts.ts";

export { acquireConcurrencyPoolSlot, type ConcurrencyPoolBucket, createConcurrencyLimiter, poolAbortError };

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
