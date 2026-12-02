/**
 * Three-stage CodeMode call admission, pool isolation, and canonical per-path mutation scheduler.
 */

import type { NestedCallOutcome, StartedNestedCall } from "../tools/nested-tool-call.ts";
import {
	acquireConcurrencyPoolSlot,
	type ConcurrencyPoolBucket,
	createConcurrencyLimiter,
	poolAbortError,
} from "../tools/search-tool-runtime.ts";
import {
	MAX_CODEMODE_CONCURRENT_ADMISSIONS,
	MAX_CODEMODE_CONCURRENT_CALLS,
	MAX_CODEMODE_CONCURRENT_PROCESS_CALLS,
	MAX_CODEMODE_CONCURRENT_SEARCH_CALLS,
} from "./limits.ts";
import { type CanonicalMutationKey, resolveMutationKey } from "./mutation-key.ts";
import {
	isCodeModeHeavyTool,
	isCodeModeMutatingTool,
	isCodeModeParallelAdmitTool,
	isCodeModeReadOnlyTool,
	isCodeModeSearchTool,
} from "./receipt.ts";

export type PoolKind = "io" | "search" | "process";

export type CallPolicy =
	| Readonly<{ kind: "parallel_read"; admission: "parallel"; pool: PoolKind; locksPath: false }>
	| Readonly<{ kind: "serial_read"; admission: "fifo"; pool: PoolKind; locksPath: false }>
	| Readonly<{ kind: "mutation"; admission: "fifo"; pool: PoolKind; locksPath: true }>;

export type StartedRunCall = Extract<StartedNestedCall, { run: () => Promise<NestedCallOutcome> }>;

export interface ScheduleCallRequest<T> {
	readonly policy: CallPolicy;
	readonly signal: AbortSignal;
	readonly defaultCwd?: string;
	readonly isParallelReadStillValid: () => boolean;
	readonly admitCall: () => Promise<StartedNestedCall>;
	readonly onNonReadOnly: () => void;
	readonly onBodySettled: (started: StartedRunCall, outcome: NestedCallOutcome) => T;
	readonly onImmediateSettled: (settled: NestedCallOutcome) => T;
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
): CallPolicy {
	const pool: PoolKind = isCodeModeHeavyTool(toolName) ? "process" : isCodeModeSearchTool(toolName) ? "search" : "io";
	if (isCodeModeParallelAdmitTool(toolName) && isCodeModeReadOnlyTool(toolName, tool)) {
		return { kind: "parallel_read", admission: "parallel", pool, locksPath: false };
	}
	if (isCodeModeMutatingTool(toolName, tool)) {
		return { kind: "mutation", admission: "fifo", pool, locksPath: true };
	}
	return { kind: "serial_read", admission: "fifo", pool, locksPath: false };
}

function createKeyedConcurrencyLimiter<K extends string>(
	limitPerKey = 1,
): <T>(key: K, task: () => Promise<T>, signal?: AbortSignal) => Promise<T> {
	const buckets = new Map<K, ConcurrencyPoolBucket>();
	return (key, task, signal) => {
		if (signal?.aborted) return Promise.reject(poolAbortError(signal));
		let bucket = buckets.get(key);
		if (!bucket) {
			bucket = { active: 0, waiters: new Set() };
			buckets.set(key, bucket);
		}
		return acquireConcurrencyPoolSlot(bucket, limitPerKey, task, signal, () => {
			if (buckets.get(key) === bucket) buckets.delete(key);
		});
	};
}

const sharedMutationByPath = createKeyedConcurrencyLimiter<CanonicalMutationKey>(1);

function waitForSignalOrPromise(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.reject(poolAbortError(signal));
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => reject(poolAbortError(signal));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			},
			() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			},
		);
	});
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
		if (pool === "io") {
			return this.pools.io(task, signal);
		}
		return assertNever(pool);
	}

	async schedule<T>(request: ScheduleCallRequest<T>): Promise<T> {
		const {
			policy,
			signal,
			defaultCwd,
			isParallelReadStillValid,
			admitCall,
			onNonReadOnly,
			onBodySettled,
			onImmediateSettled,
		} = request;
		let abandonStarted: (() => void) | undefined;

		const runBody = async (started: StartedRunCall): Promise<T> => {
			abandonStarted = started.abandon;
			const guardedRun = async (): Promise<NestedCallOutcome> => {
				signal.throwIfAborted();
				return started.run();
			};
			const outcome = await this.runInPool(policy.pool, guardedRun, signal);
			return onBodySettled(started, outcome);
		};

		const startLockedBody = (started: StartedRunCall): Promise<T> => {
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

		// Reserve this call's FIFO slot synchronously at dispatch so a parallel_read call
		// that reroutes to FIFO admission keeps its original order ahead of later calls.
		const prevAdmission = this.admissionTail;
		const step = Promise.withResolvers<void>();
		this.admissionTail = Promise.allSettled([prevAdmission, step.promise]).then(() => undefined);
		let stepResolved = false;
		const finishStep = (): void => {
			if (!stepResolved) {
				stepResolved = true;
				step.resolve();
			}
		};

		const runAtReservedPosition = async (): Promise<T> => {
			let bodyPromise: Promise<T>;
			try {
				await waitForSignalOrPromise(prevAdmission, signal);
				const started = await admitCall();
				if (!("run" in started)) {
					return onImmediateSettled(started.settled);
				}
				// Synchronously initiate sharedMutationByPath before finishStep() wakes the next waiter
				// so per-path lock acquisition/queueing stays in strict FIFO admission order.
				bodyPromise = startLockedBody(started);
			} finally {
				finishStep();
			}
			return await bodyPromise;
		};

		try {
			switch (policy.admission) {
				case "parallel": {
					let rerouting = false;
					try {
						const started = await this.admitParallel(async () => {
							if (!isParallelReadStillValid()) {
								onNonReadOnly();
								return undefined;
							}
							return await admitCall();
						}, signal);
						if (started === undefined) {
							rerouting = true;
							return await runAtReservedPosition();
						}
						if (!("run" in started)) {
							finishStep();
							return onImmediateSettled(started.settled);
						}
						if (started.isMutation || !started.isReadOnly) {
							onNonReadOnly();
							started.abandon();
							rerouting = true;
							return await runAtReservedPosition();
						}
						finishStep();
						return await startLockedBody(started);
					} finally {
						if (!rerouting) finishStep();
					}
				}
				case "fifo":
					return await runAtReservedPosition();
				default:
					return assertNever(policy);
			}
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
