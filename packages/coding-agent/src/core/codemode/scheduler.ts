/**
 * Three-stage CodeMode call admission, pool isolation, and canonical per-path mutation scheduler.
 */

import type { NestedCallOutcome, StartedNestedCall } from "../../kernel/tool-contracts/nested-tool-call-contracts.ts";
import {
	acquireConcurrencyPoolSlot,
	type ConcurrencyPoolBucket,
	createConcurrencyLimiter,
	poolAbortError,
} from "../../kernel/tool-contracts/search-contracts.ts";
import {
	MAX_CODEMODE_CONCURRENT_ADMISSIONS,
	MAX_CODEMODE_CONCURRENT_CALLS,
	MAX_CODEMODE_CONCURRENT_DISPATCH_CALLS,
	MAX_CODEMODE_CONCURRENT_PROCESS_CALLS,
	MAX_CODEMODE_CONCURRENT_SEARCH_CALLS,
} from "./limits.ts";
import { type CanonicalMutationKey, resolveMutationKey } from "./mutation-key.ts";
import {
	isCodeModeHeavyTool,
	isCodeModeMutatingTool,
	isCodeModeParallelAdmitTool,
	isCodeModeParallelDispatch,
	isCodeModeReadOnlyTool,
	isCodeModeSearchTool,
} from "./receipt.ts";

export type PoolKind = "io" | "search" | "process" | "dispatch";

export type CallPolicy =
	| Readonly<{ kind: "parallel_read"; admission: "parallel"; pool: PoolKind; locksPath: false }>
	| Readonly<{
			kind: "parallel_dispatch";
			admission: "parallel";
			pool: "dispatch";
			locksPath: false;
	  }>
	| Readonly<{ kind: "serial_read"; admission: "fifo"; pool: PoolKind; locksPath: false }>
	| Readonly<{ kind: "mutation"; admission: "fifo"; pool: PoolKind; locksPath: true }>;

export type StartedRunCall<TProducer = unknown> = Extract<
	StartedNestedCall<TProducer>,
	{ run: () => Promise<NestedCallOutcome<TProducer>> }
>;

export interface ScheduleCallRequest<T, TProducer = unknown> {
	readonly policy: CallPolicy;
	readonly signal: AbortSignal;
	readonly defaultCwd?: string;
	readonly isParallelPolicyStillValid: () => boolean;
	readonly admitCall: () => Promise<StartedNestedCall<TProducer>>;
	readonly onNonReadOnly: () => void;
	readonly onBodySettled: (started: StartedRunCall<TProducer>, outcome: NestedCallOutcome<TProducer>) => T;
	readonly onImmediateSettled: (settled: NestedCallOutcome<TProducer>) => T;
}

type PoolLimiter = <T>(task: () => Promise<T>, signal?: AbortSignal) => Promise<T>;

export function assertNever(value: never): never {
	throw new Error(`Unexpected value: ${String(value)}`);
}

/**
 * Classify a tool call's initial admission strategy, concurrency pool, and static mutation status.
 */
export function classifyCallPolicy(
	toolName: string,
	tool?: { readonly readOnly?: boolean; readonly mutationTarget?: unknown },
	args: Readonly<Record<string, unknown>> = {},
): CallPolicy {
	const pool: PoolKind = isCodeModeHeavyTool(toolName) ? "process" : isCodeModeSearchTool(toolName) ? "search" : "io";
	if (isCodeModeParallelAdmitTool(toolName) && isCodeModeReadOnlyTool(toolName, tool)) {
		return { kind: "parallel_read", admission: "parallel", pool, locksPath: false };
	}
	if (isCodeModeMutatingTool(toolName, tool)) {
		return { kind: "mutation", admission: "fifo", pool, locksPath: true };
	}
	if (isCodeModeParallelDispatch(toolName, args, tool)) {
		return { kind: "parallel_dispatch", admission: "parallel", pool: "dispatch", locksPath: false };
	}
	return { kind: "serial_read", admission: "fifo", pool, locksPath: false };
}

// Cancellation ends callers' waits. An executor that still owns a path quarantines it until it exits.
const mutationPaths = new Map<CanonicalMutationKey, ConcurrencyPoolBucket & { quarantine: AbortController }>();

function sharedMutationByPath<T>(key: CanonicalMutationKey, task: () => Promise<T>, signal: AbortSignal): Promise<T> {
	signal.throwIfAborted();
	let entry = mutationPaths.get(key);
	if (!entry) {
		entry = { active: 0, waiters: new Set(), quarantine: new AbortController() };
		mutationPaths.set(key, entry);
	}
	const bucket = entry;
	const waitSignal = AbortSignal.any([signal, bucket.quarantine.signal]);
	const physical = acquireConcurrencyPoolSlot(
		bucket,
		1,
		async () => {
			const quarantine = () =>
				bucket.quarantine.abort(new Error("A cancelled Code Mode mutation is still settling at this path."));
			if (signal.aborted) quarantine();
			else signal.addEventListener("abort", quarantine, { once: true });
			try {
				return await task();
			} finally {
				signal.removeEventListener("abort", quarantine);
			}
		},
		waitSignal,
		() => {
			if (mutationPaths.get(key) === bucket) mutationPaths.delete(key);
		},
	);
	return waitForSignalOrPromise(physical, waitSignal);
}

function waitForSignalOrPromise<T>(promise: Promise<T>, signal: AbortSignal, onLate?: (value: T) => void): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		let cancelled = false;
		const onAbort = () => {
			cancelled = true;
			signal.removeEventListener("abort", onAbort);
			reject(poolAbortError(signal));
		};
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
		void promise
			.then(
				(value) => {
					signal.removeEventListener("abort", onAbort);
					if (!cancelled) resolve(value);
					else onLate?.(value);
				},
				(error) => {
					signal.removeEventListener("abort", onAbort);
					reject(error);
				},
			)
			.catch((error) => {
				process.emitWarning(error instanceof Error ? error : "Late Code Mode admission could not be released.");
			});
	});
}

function abandonLateAdmission(started: StartedNestedCall<unknown> | undefined): void {
	if (started && "run" in started) started.abandon();
}

/**
 * Coordinates 3-stage nested call scheduling: parallel-read fast path, FIFO admission queue, and pool/path execution.
 */
export class CodeModeScheduler {
	private admissionTail: Promise<unknown> = Promise.resolve();
	private readonly pools = {
		io: createConcurrencyLimiter(MAX_CODEMODE_CONCURRENT_CALLS),
		search: createConcurrencyLimiter(MAX_CODEMODE_CONCURRENT_SEARCH_CALLS),
		process: createConcurrencyLimiter(MAX_CODEMODE_CONCURRENT_PROCESS_CALLS),
		dispatch: createConcurrencyLimiter(MAX_CODEMODE_CONCURRENT_DISPATCH_CALLS),
	} satisfies Record<PoolKind, PoolLimiter>;
	private readonly admitParallel = createConcurrencyLimiter(MAX_CODEMODE_CONCURRENT_ADMISSIONS);

	private runInPool<T>(pool: PoolKind, task: () => Promise<T>, signal: AbortSignal): Promise<T> {
		// Acquire the process or search slot before the general I/O slot so queued work cannot starve I/O.
		if (pool === "process") {
			return this.pools.process(() => this.pools.io(task, signal), signal);
		}
		if (pool === "search") {
			return this.pools.search(() => this.pools.io(task, signal), signal);
		}
		if (pool === "dispatch") return this.pools.dispatch(task, signal);
		if (pool === "io") {
			return this.pools.io(task, signal);
		}
		return assertNever(pool);
	}

	async schedule<T, TProducer = unknown>(request: ScheduleCallRequest<T, TProducer>): Promise<T> {
		const {
			policy,
			signal,
			defaultCwd,
			isParallelPolicyStillValid,
			admitCall,
			onNonReadOnly,
			onBodySettled,
			onImmediateSettled,
		} = request;
		let abandonStarted: (() => void) | undefined;

		const runBody = async (started: StartedRunCall<TProducer>): Promise<T> => {
			abandonStarted = started.abandon;
			const guardedRun = async (): Promise<NestedCallOutcome<TProducer>> => {
				signal.throwIfAborted();
				return started.run();
			};
			const outcome = await this.runInPool(policy.pool, guardedRun, signal);
			return onBodySettled(started, outcome);
		};

		const startLockedBody = (started: StartedRunCall<TProducer>): Promise<T> => {
			abandonStarted = started.abandon;
			if (!started.isReadOnly || started.isMutation) {
				onNonReadOnly();
			}
			if (!started.isMutation) {
				return runBody(started);
			}
			const key = resolveMutationKey(started.mutationTarget, started.cwd ?? defaultCwd);
			return sharedMutationByPath(key, () => runBody(started), signal);
		};

		const runAtReservedPosition = async (): Promise<T> => {
			const prevAdmission = this.admissionTail;
			const step = Promise.withResolvers<void>();
			this.admissionTail = Promise.allSettled([prevAdmission, step.promise]).then(() => undefined);
			let bodyPromise: Promise<T>;
			try {
				await waitForSignalOrPromise(prevAdmission, signal);
				signal.throwIfAborted();
				const started = await waitForSignalOrPromise(admitCall(), signal, abandonLateAdmission);
				if (!("run" in started)) return onImmediateSettled(started.settled);
				// Queue the path lock before opening the next FIFO admission.
				bodyPromise = startLockedBody(started);
			} finally {
				step.resolve();
			}
			return await bodyPromise;
		};

		try {
			if (policy.admission === "fifo") return await runAtReservedPosition();
			const pending = this.admitParallel(async () => {
				if (!isParallelPolicyStillValid()) return undefined;
				return await waitForSignalOrPromise(admitCall(), signal, abandonLateAdmission);
			}, signal);
			const started = await waitForSignalOrPromise(pending, signal, abandonLateAdmission);
			if (started === undefined) {
				onNonReadOnly();
				return await runAtReservedPosition();
			}
			if (!("run" in started)) return onImmediateSettled(started.settled);
			const parallelStillAdmitted =
				policy.kind === "parallel_dispatch"
					? isParallelPolicyStillValid() && started.parallelDispatch
					: started.isReadOnly;
			if (started.isMutation || !parallelStillAdmitted) {
				onNonReadOnly();
				started.abandon();
				return await runAtReservedPosition();
			}
			return await startLockedBody(started);
		} catch (error) {
			try {
				abandonStarted?.();
			} catch {
				// Preserve the primary invocation error over secondary sub-call cleanup failures.
			}
			throw error;
		}
	}
}
