/**
 * Shared atomic-file helper: a single lock+tmp+rename implementation reused by every
 * on-disk store that does a read-modify-write against a JSON/text file. Modeled on the pattern
 * already proven in `memory/providers/file-store.ts` (proper-lockfile advisory lock + write-tmp-
 * then-rename); before this helper existed the pattern was copy-pasted per store, and most copies
 * were missing either the lock, the atomic write, or both.
 *
 * Two call shapes:
 *  - `withFileLock(Sync)` — hold an exclusive advisory lock across an arbitrary read-modify-write
 *    callback. The lock spans BOTH the read and the write, closing the classic RMW race where two
 *    writers each read the old content before either writes back.
 *  - `writeFileAtomic(Sync)` — write-tmp-then-rename. Used INSIDE a `withFileLock` callback (or
 *    standalone, for a pure overwrite that has no read step to race).
 *
 * Sync and async variants are both exported. Most existing stores expose a synchronous public API
 * called from hot, non-async paths (e.g. a per-token-stream perf sample), so the sync variant lets
 * them gain locking without forcing an async ripple through their callers; the async variant is for
 * call sites that are already async.
 */

import { randomUUID } from "node:crypto";
import {
	promises as fsPromises,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	statSync,
	unlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import lockfile from "proper-lockfile";
import { blockingSleepMs, type TimerPort } from "../timer-port.ts";
import { isNonNullObject } from "../utils/value-guards.ts";
import { type FaultableFs, nodeFs } from "./faultable-fs.ts";
import { retryTransientWin32, retryTransientWin32Sync } from "./win32-transient-fs.ts";

/**
 * Bounded rename retry budget for the win32-only transient-rename handling below (see
 * `isTransientWin32FsError` in `win32-transient-fs.ts`). Backoff doubles each attempt starting at
 * `WIN32_TRANSIENT_RETRY_MIN_MS` and capped at `WIN32_TRANSIENT_RETRY_MAX_MS`, mirroring
 * the doubling-backoff shape used for lock acquisition above. With `WIN32_TRANSIENT_RETRY_ATTEMPTS`
 * extra attempts (10, 20, 40, 80, ... capped at 200) the worst-case total wait is ~1.03s
 * (10+20+40+80+160+200+200+200+200 ~= 1110ms across 9 gaps), which comfortably covers the
 * millisecond-scale window Defender/the Windows Search indexer hold a freshly-written file open
 * without FILE_SHARE_DELETE before releasing it.
 */
/**
 * On win32, antivirus (e.g. Windows Defender's real-time scanner) and the Windows Search indexer
 * routinely open a freshly-written file for a brief scan without `FILE_SHARE_DELETE`, which makes a
 * rename over/of that file fail transiently with EPERM/EACCES/EBUSY for a few milliseconds. This is
 * a well-documented platform semantic, not a bug in our write path — it's exactly why the
 * `graceful-fs` package ships its own win32 rename-retry wrapper. POSIX platforms never exhibit this
 * transient (a POSIX rename either succeeds or fails for a real, non-transient reason), so retry is
 * gated strictly to win32 to keep POSIX behavior byte-identical to a bare rename.
 */
/** Sync counterpart of the rename-retry policy; see {@link isTransientWin32FsError}. */
function renameSyncWithRetry(tmpPath: string, filePath: string, fs: FaultableFs, beforeCommit?: () => void): void {
	retryTransientWin32Sync(() => {
		fs.renameSync(tmpPath, filePath);
	}, beforeCommit);
}

/** Async counterpart of the rename-retry policy; its backoff waits on `options.timers`. */
async function renameWithRetry(tmpPath: string, filePath: string, options?: AtomicFileWriteOptions): Promise<void> {
	await retryTransientWin32(() => fsPromises.rename(tmpPath, filePath), {
		...(options?.beforeCommit ? { beforeAttempt: options.beforeCommit } : {}),
		...(options?.timers ? { timers: options.timers } : {}),
		...(options?.isTransientError ? { isTransientError: options.isTransientError } : {}),
	});
}

export interface AtomicFileLockOptions {
	/** Borrow an exact active synchronous callback scope; never extends its owning lock's lifetime. */
	borrowedScope?: SynchronousFileLockScope;
	/** False locks only in an existing parent; missing directories fail without recreating storage. */
	createParentDirectories?: boolean;
	/**
	 * Bounded retry attempts while waiting for a lock already held elsewhere. Both variants use a
	 * SHORT, capped backoff (see {@link RETRY_MIN_TIMEOUT_MS}/{@link RETRY_MAX_TIMEOUT_MS}) — these
	 * stores' critical sections are sub-millisecond reads+writes of small JSON/text files, so
	 * contention should clear in milliseconds, not the multi-second-to-31-second worst case
	 * proper-lockfile's OWN default backoff produces for a bare numeric `retries` (its default
	 * `minTimeout` is 1000ms with factor 2 — see node_modules/retry/lib/retry.js). Passing a bare
	 * number straight through would turn brief contention into a multi-second stall on a hot path
	 * (e.g. a per-token-stream perf sample), so both variants instead build an explicit short-backoff
	 * `retry` options object.
	 * - Async (`withFileLock`): forwarded as `{retries, minTimeout, maxTimeout}` to proper-lockfile.
	 * - Sync (`withFileLockSync`): proper-lockfile's sync API REJECTS `retries > 0` outright (it
	 *   requires the whole acquire flow to be synchronous — see proper-lockfile/lib/adapter.js
	 *   `toSyncOptions`, which throws `ESYNC`). So the sync path implements its own bounded retry
	 *   around single `lockfile.lockSync` attempts, blocking briefly between them (Atomics.wait) —
	 *   callers are already fully synchronous fs code, so a short blocking wait on contention matches
	 *   the existing execution model rather than introducing a new one.
	 */
	retries?: number;
	/**
	 * The sync lock's wait between acquisition attempts (`withFileLockSync`/`acquireFileLockSync` only): called once per
	 * gap with that gap's delay, and must return only when the gap is over. Defaults to {@link blockingSleepMs}, which
	 * blocks the calling thread. Like that default, a replacement cannot take an abort (the caller is fully synchronous,
	 * so nothing can run to deliver one); the wait is bounded by the gap schedule over the retry count instead, and the
	 * total of the gaps it was asked for is reported on the final `ELOCKED`. A host that drives time itself passes one
	 * that records the gaps instead of blocking.
	 */
	sleepSync?: (delayMs: number) => void;
	/** Initial delay between sync/async acquisition attempts; defaults to 25ms. */
	minRetryDelayMs?: number;
	/** Maximum delay between sync/async acquisition attempts; defaults to 500ms. */
	maxRetryDelayMs?: number;
	/** Retry-delay multiplier; defaults to 2. Set max=min for a fixed delay. */
	retryFactor?: number;
	/** Resolve symlinks before locking (proper-lockfile `realpath`); false matches file-store.ts. */
	realpath?: boolean;
	/** Lock staleness window in ms (proper-lockfile `stale`); omitted = proper-lockfile's own default. */
	stale?: number;
	/** Explicit proper-lockfile directory path; defaults to `${filePath}.lock`. */
	lockfilePath?: string;
	/**
	 * Opt-in operation deadline for the async lock (epoch ms, `Date.now()` clock). Absent, nothing changes. Present,
	 * no new work starts after it: a caller already past it never joins this process's queue for the path; one still
	 * queued when it passes leaves; one admitted after it does not start; every acquisition attempt (the first and
	 * each one after a backoff) is preceded by the check; and a lock that is won after it is released again without
	 * running the critical section. Each of these ends in {@link FileLockDeadlineError}. A critical section already
	 * entered is never interrupted, and an acquisition attempt already submitted to the filesystem is not preemptible:
	 * it can complete after the deadline, which is why a late lock is released rather than prevented. The lock is
	 * always released by the operation that took it.
	 */
	deadlineAt?: number;
	/** Cancel async queue and backoff waits. A dispatched OS attempt settles and releases any late lock first. */
	signal?: AbortSignal;
}

export interface SynchronousFileLockScope {
	readonly lockfilePath: string;
}

const synchronousScopes = new Map<string, SynchronousFileLockScope>();
const scopeLifetimes = new WeakMap<SynchronousFileLockScope, { active: boolean; key: string }>();

function synchronousLockKey(filePath: string, options?: AtomicFileLockOptions): string {
	const lockPath = options?.lockfilePath ?? `${options?.realpath ? realpathSync(filePath) : resolve(filePath)}.lock`;
	return pathOperationKey(lockPath);
}

/** Available only inside the callback whose owner took this exact OS lock. */
export function currentSynchronousFileLockScope(
	filePath: string,
	options?: AtomicFileLockOptions,
): SynchronousFileLockScope | undefined {
	return synchronousScopes.get(synchronousLockKey(filePath, options));
}

/** A lock wait that reached its {@link AtomicFileLockOptions.deadlineAt}: the critical section did not run and no lock is held. */
export class FileLockDeadlineError extends Error {
	readonly code = "ELOCKDEADLINE";
	readonly filePath: string;

	constructor(filePath: string, waitingFor: string) {
		super(`timed out waiting for the lock on ${filePath} (${waitingFor})`);
		this.name = "FileLockDeadlineError";
		this.filePath = filePath;
	}
}

export interface AtomicFileWriteOptions {
	/** POSIX permission bits applied to the temporary file and inherited by the renamed destination. */
	mode?: number;
	/**
	 * Revalidate ownership immediately before every replacement attempt, including after
	 * asynchronous staging or Windows retry waits. Throw to discard this invocation's
	 * temporary file. This fences observed ownership loss; it cannot cancel a rename
	 * already submitted to the operating system.
	 */
	beforeCommit?: () => void;
	/**
	 * Injection seam for the mutating fs primitives this write issues (`mkdirSync`, `writeFileSync`,
	 * `renameSync`). Defaults to real `node:fs` — omitting this option is a zero-behavior-change no-op.
	 * Only the destructive-testing harness passes a fault-injecting implementation.
	 */
	fs?: FaultableFs;
	/**
	 * The clock the async variant's win32 rename-retry backoff waits on (`writeFileAtomic` only; the sync variant blocks
	 * the thread between attempts). Defaults to the system timer port; a host that drives time itself passes its own.
	 */
	timers?: TimerPort;
	/**
	 * Which rename failures the async variant retries (`writeFileAtomic` only). Defaults to the win32 share-mode
	 * classifier (`isTransientWin32FsError`); a host that raises those codes itself on another platform passes
	 * `isTransientFsShareError`.
	 */
	isTransientError?: (err: unknown) => boolean;
}

/** Narrow an unknown Node filesystem failure without unsafe casts at every storage owner. */
export function isMissingFileError(error: unknown): boolean {
	return isNonNullObject(error) && "code" in error && error.code === "ENOENT";
}

/** Only absence is optional. Permission, traversal and other I/O failures propagate. */
export function ignoreMissing(error: unknown): undefined {
	if (!isMissingFileError(error)) throw error;
}

/** Read UTF-8 directly, so a concurrent removal has the same result as an absent file. */
export function readTextIfPresent(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		return ignoreMissing(error);
	}
}

/** A missing directory has no entries. An unreadable directory must still fail. */
export function readDirectoryNamesIfPresentSync(directory: string): string[] {
	try {
		return readdirSync(directory);
	} catch (error) {
		if (isMissingFileError(error)) return [];
		throw error;
	}
}

export async function readDirectoryNamesIfPresent(directory: string): Promise<string[]> {
	return (await fsPromises.readdir(directory).catch(ignoreMissing)) ?? [];
}

export async function readDirectoryEntriesIfPresent(directory: string) {
	return (await fsPromises.readdir(directory, { withFileTypes: true }).catch(ignoreMissing)) ?? [];
}

/** Follow symlinks. Only ENOENT means absent here. A non-directory ancestor must still fail. */
export function statIfPresentSync(path: string) {
	try {
		return statSync(path);
	} catch (error) {
		return ignoreMissing(error);
	}
}

const DEFAULT_RETRIES = 10;
const DEFAULT_REALPATH = false;
/**
 * Capped doubling backoff shared by both variants — see {@link AtomicFileLockOptions.retries}.
 * With the current defaults (10 retries, 25ms floor, 500ms cap) the total worst-case contention
 * budget is ~3.3s (25+50+100+200+400+500+500+500+500+500), comfortably over the >= 2s floor this
 * needs to survive a loaded CI runner (e.g. the Windows CI mkdir/rmdir lock-directory churn under
 * two-real-OS-thread contention).
 */
const RETRY_MIN_TIMEOUT_MS = 25;
const RETRY_MAX_TIMEOUT_MS = 500;

/**
 * Existing auth/settings/trust paths historically used 10 total attempts separated by 20ms. Keep
 * that low-latency user-facing policy explicit while routing the mechanism through this module.
 */
export const LOW_LATENCY_FILE_LOCK_OPTIONS: Readonly<AtomicFileLockOptions> = Object.freeze({
	retries: 9,
	minRetryDelayMs: 20,
	maxRetryDelayMs: 20,
});

function lockDirectory(filePath: string, lockfilePath?: string): string {
	return dirname(lockfilePath ?? filePath);
}

function ensureLockDirSync(filePath: string, lockfilePath?: string): void {
	mkdirSync(lockDirectory(filePath, lockfilePath), { recursive: true });
}

async function ensureLockDir(filePath: string, lockfilePath?: string): Promise<void> {
	await fsPromises.mkdir(lockDirectory(filePath, lockfilePath), { recursive: true });
}

/** Exact errors classified at lock acquisition; a store-body EPERM is never classified by errno alone. */
const fileLockContentions = new WeakSet<object>();

/** Whether this storage owner identified `error` as acquisition contention, rather than a data-write failure. */
export function isFileLockContentionError(error: unknown): boolean {
	return isNonNullObject(error) && fileLockContentions.has(error);
}

function isLockedError(err: unknown): boolean {
	if (!isNonNullObject(err)) return false;
	const code = err.code;
	// On win32, mkdir-ing the lock directory can transiently surface EPERM (rather than the
	// expected EEXIST) when a previous incarnation of that directory is concurrently being
	// rmdir'd by the racing releaser — the mkdir lands mid-teardown and the OS reports "operation
	// not permitted" instead of "already exists". This is contention, not a real permissions
	// failure, so treat it identically to ELOCKED: retry with the existing backoff rather than
	// letting it escape as fatal. POSIX platforms don't exhibit this transient and keep surfacing
	// real EPERM (e.g. an actually unwritable directory) as fatal.
	if (code !== "ELOCKED" && !(code === "EPERM" && process.platform === "win32")) return false;
	fileLockContentions.add(err);
	return true;
}

/** Keep the original error and errno, but put the lock target and host caller ahead of vendor-only stack frames. */
function addFileLockContext(error: unknown, filePath: string, lockfilePath?: string): void {
	try {
		if (!(error instanceof Error)) return;
		const target = JSON.stringify(filePath);
		const explicit = lockfilePath === undefined ? "" : `; explicit lock ${JSON.stringify(lockfilePath)}`;
		const boundary = new Error(`File lock acquisition: ${target}${explicit}`).stack;
		if (boundary)
			error.stack = `${error.name}: ${error.message}\n${boundary}\nOriginal contention: ${error.stack ?? error.message}`;
	} catch {
		// Diagnostics must never replace the acquisition failure, including a nonwritable stack.
	}
}

type PendingPathOperations = Map<string, Promise<void>>;

const pendingAsyncFileLockTails: PendingPathOperations = new Map();
const pendingAtomicWriteTails: PendingPathOperations = new Map();

function pathOperationKey(filePath: string): string {
	const absolutePath = resolve(filePath);
	return process.platform === "win32" ? absolutePath.toLowerCase() : absolutePath;
}

/**
 * Queue only operations that target the same platform path. This prevents same-process callers
 * from entering synchronized OS retry storms without imposing a process-wide or cross-tenant
 * bottleneck. The tail always resolves and self-removes, including after a failed operation.
 */
async function withSerializedPathOperation<T>(
	tails: PendingPathOperations,
	filePath: string,
	fn: () => Promise<T>,
	deadlineAt?: number,
	signal?: AbortSignal,
): Promise<T> {
	const key = pathOperationKey(filePath);
	signal?.throwIfAborted();
	// A caller already past its deadline never joins the queue, so nothing is ever chained behind it.
	if (deadlineAt !== undefined) throwIfPastDeadline(filePath, deadlineAt, "the deadline passed before it was queued");
	const preceding = tails.get(key) ?? Promise.resolve();
	let releaseTail: (() => void) | undefined;
	const tail = new Promise<void>((resolveTail) => {
		releaseTail = resolveTail;
	});
	tails.set(key, tail);

	try {
		if (!(await settlesBy(preceding, deadlineAt, signal)))
			throw new FileLockDeadlineError(filePath, "an earlier operation in this process still holds the path");
	} catch (error) {
		// Leaving at the deadline, this caller's tail still resolves only once its predecessor settles, so the
		// operation queued after it never overtakes the one ahead of it.
		void preceding.then(() => {
			releaseTail?.();
			if (tails.get(key) === tail) tails.delete(key);
		});
		throw error;
	}
	try {
		signal?.throwIfAborted();
		// Admission is checked again here: an already settled predecessor can win the wait above at any time. The
		// first thing `fn` does is the work being admitted (for a file lock, preparing its directory).
		if (deadlineAt !== undefined) {
			throwIfPastDeadline(filePath, deadlineAt, "the deadline passed before the operation was admitted");
		}
		return await fn();
	} finally {
		releaseTail?.();
		if (tails.get(key) === tail) tails.delete(key);
	}
}

/**
 * Acquire a proper-lockfile sync lock with bounded retry on `ELOCKED` (proper-lockfile's sync API
 * itself forbids `retries > 0`; see {@link AtomicFileLockOptions.retries}).
 *
 * Backoff doubles each attempt (mirroring the `retry` module's own `factor: 2` default that the
 * async path gets for free from proper-lockfile), starting at {@link RETRY_MIN_TIMEOUT_MS} and
 * capped at {@link RETRY_MAX_TIMEOUT_MS}.
 *
 * This is budget PARITY between two implementations of the same lock-acquisition contract, not
 * flake-masking: `options.retries` (a count of RETRIES, i.e. attempts after the first) means the
 * same thing on both paths, so both must make `retries + 1` total acquisition attempts with the
 * same per-gap backoff schedule. The async path gets `retries + 1` attempts for free from the
 * `retry` module (it retries `options.retries` times after its initial attempt); the sync path
 * used to loop exactly `attempts` times total (one fewer gap, and one fewer attempt than the
 * async path for the same `retries` value), which under-budgeted it relative to its async sibling
 * and surfaced as spurious ELOCKED failures under real contention (e.g. two OS threads hammering
 * the same file, or mkdir/rmdir lock-directory churn on a loaded Windows CI runner).
 */
function retryCount(options: AtomicFileLockOptions): number {
	const configured = options.retries ?? DEFAULT_RETRIES;
	return Number.isFinite(configured) ? Math.max(0, Math.floor(configured)) : DEFAULT_RETRIES;
}

function retryDelayMs(options: AtomicFileLockOptions, attempt: number): number {
	const configuredMin = options.minRetryDelayMs ?? RETRY_MIN_TIMEOUT_MS;
	const minDelay = Number.isFinite(configuredMin) ? Math.max(0, configuredMin) : RETRY_MIN_TIMEOUT_MS;
	const configuredMax = options.maxRetryDelayMs ?? RETRY_MAX_TIMEOUT_MS;
	const maxDelay = Number.isFinite(configuredMax) ? Math.max(minDelay, configuredMax) : RETRY_MAX_TIMEOUT_MS;
	const configuredFactor = options.retryFactor ?? 2;
	const factor = Number.isFinite(configuredFactor) ? Math.max(1, configuredFactor) : 2;
	return Math.min(minDelay * factor ** (attempt - 1), maxDelay);
}

/**
 * The default async lock's worst-case wait for a lock held elsewhere: the sum of its backoff gaps over the default
 * retry count, by the same capped doubling ({@link retryDelayMs}). Derived, so it follows the constants.
 */
export const DEFAULT_FILE_LOCK_RETRY_WINDOW_MS = Array.from({ length: DEFAULT_RETRIES }, (_, index) =>
	retryDelayMs({}, index + 1),
).reduce((total, gap) => total + gap, 0);

/**
 * Acquire a synchronous advisory file lock and return its release function. This is the shared
 * mechanism for coordinators that must hold several locks in a deterministic order before entering
 * one critical section; callers retain ownership of release ordering and release-error semantics.
 */
export function acquireFileLockSync(filePath: string, options: AtomicFileLockOptions = {}): () => void {
	if (options.createParentDirectories !== false) ensureLockDirSync(filePath, options.lockfilePath);
	const attempts = retryCount(options) + 1;
	const lockOptions = {
		lockfilePath: options.lockfilePath,
		realpath: options.realpath ?? DEFAULT_REALPATH,
		stale: options.stale,
	};
	const sleepSync = options.sleepSync ?? blockingSleepMs;
	let blockedMs = 0;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			return lockfile.lockSync(filePath, lockOptions);
		} catch (err) {
			if (!isLockedError(err)) throw err;
			if (attempt === attempts) {
				// The lock stayed held through every attempt: say how long this thread was blocked waiting for it.
				if (err instanceof Error && blockedMs > 0) {
					err.message = `${err.message} (blocked this thread ${blockedMs} ms over ${attempts} attempts)`;
				}
				addFileLockContext(err, filePath, options.lockfilePath);
				throw err;
			}
			const gapMs = retryDelayMs(options, attempt);
			sleepSync(gapMs);
			blockedMs += gapMs;
		}
	}
	// Unreachable (the loop always returns or throws), but keeps the function's return type honest.
	throw new Error(`Failed to acquire lock for ${filePath}`);
}

/**
 * Hold an exclusive advisory lock on `filePath` for the duration of `fn` (sync). Always releases,
 * including when `fn` throws.
 */
export function withFileLockSync<T>(filePath: string, fn: () => T, options?: AtomicFileLockOptions): T {
	if (options?.borrowedScope) {
		const lifetime = scopeLifetimes.get(options.borrowedScope);
		if (!lifetime?.active || lifetime.key !== synchronousLockKey(filePath, options))
			throw new Error("File lock scope is foreign or no longer active.");
		return fn();
	}
	const release = acquireFileLockSync(filePath, options);
	let scope: SynchronousFileLockScope | undefined;
	try {
		const key = synchronousLockKey(filePath, options);
		scope = Object.freeze({ lockfilePath: key });
		scopeLifetimes.set(scope, { active: true, key });
		synchronousScopes.set(key, scope);
		return fn();
	} finally {
		if (scope) {
			const lifetime = scopeLifetimes.get(scope)!;
			lifetime.active = false;
			if (synchronousScopes.get(lifetime.key) === scope) synchronousScopes.delete(lifetime.key);
		}
		// A lock-cleanup failure must never mask fn()'s result (or replace fn()'s own thrown error) —
		// by this point fn() has already durably committed or failed on its own terms.
		try {
			// A swallowed unlock leaves the lock directory open. On Windows that outlives the
			// rename retry and the suite cannot remove the tree. Retry the unlock, then still
			// do not mask fn()'s result.
			retryTransientWin32Sync(() => release());
		} catch {
			// best-effort cleanup; a stale lock self-expires via proper-lockfile's `stale` window
		}
	}
}

/** Async counterpart of {@link withFileLockSync}. Always releases, including when `fn` throws/rejects. */
export async function withFileLock<T>(
	filePath: string,
	fn: () => Promise<T> | T,
	options?: AtomicFileLockOptions,
): Promise<T> {
	const deadlineAt = options?.deadlineAt;
	return withSerializedPathOperation(
		pendingAsyncFileLockTails,
		options?.lockfilePath ?? filePath,
		async () => {
			if (options?.createParentDirectories !== false) await ensureLockDir(filePath, options?.lockfilePath);
			options?.signal?.throwIfAborted();
			const lockOptions = {
				lockfilePath: options?.lockfilePath,
				realpath: options?.realpath ?? DEFAULT_REALPATH,
				stale: options?.stale,
			};
			const acquisitionOptions =
				deadlineAt === undefined && options?.signal === undefined
					? {
							...lockOptions,
							retries: {
								retries: retryCount(options ?? {}),
								factor: options?.retryFactor ?? 2,
								minTimeout: options?.minRetryDelayMs ?? RETRY_MIN_TIMEOUT_MS,
								maxTimeout: options?.maxRetryDelayMs ?? RETRY_MAX_TIMEOUT_MS,
							},
						}
					: undefined;
			let release: () => Promise<void>;
			try {
				release = acquisitionOptions
					? await lockfile.lock(filePath, acquisitionOptions)
					: await lockWithinLifetime(filePath, lockOptions, options ?? {});
			} catch (error) {
				// Lifetime failures include abort reasons; only its inner vendor-acquisition catch may tag them.
				const contention = acquisitionOptions ? isLockedError(error) : isFileLockContentionError(error);
				if (contention) addFileLockContext(error, filePath, options?.lockfilePath);
				throw error;
			}
			try {
				options?.signal?.throwIfAborted();
				// A lock won after the deadline (an attempt already submitted can complete late) is released by the
				// cleanup below without running the critical section.
				if (deadlineAt !== undefined)
					throwIfPastDeadline(filePath, deadlineAt, "the lock was taken after the deadline");
				return await fn();
			} finally {
				// See {@link withFileLockSync} — cleanup failures must not mask fn()'s outcome.
				await retryTransientWin32(release).catch(() => {});
			}
		},
		deadlineAt,
		options?.signal,
	);
}

/** Whether `promise` settles before `deadlineAt` (an already settled one always does). */
async function settlesBy(promise: Promise<void>, deadlineAt?: number, signal?: AbortSignal): Promise<boolean> {
	if (deadlineAt === undefined && signal === undefined) {
		await promise;
		return true;
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	let cancel: (() => void) | undefined;
	try {
		return await Promise.race([
			promise.then(() => true),
			new Promise<boolean>((resolveRace, rejectRace) => {
				if (deadlineAt !== undefined)
					timer = setTimeout(() => resolveRace(false), Math.max(0, deadlineAt - Date.now()));
				cancel = () => rejectRace(signal?.reason);
				signal?.addEventListener("abort", cancel, { once: true });
				if (signal?.aborted) cancel();
			}),
		]);
	} finally {
		clearTimeout(timer);
		if (cancel) signal?.removeEventListener("abort", cancel);
	}
}

/** The one expiry rule of the deadline path: past `deadlineAt`, no new work starts. */
function throwIfPastDeadline(filePath: string, deadlineAt: number, waitingFor: string): void {
	if (Date.now() >= deadlineAt) throw new FileLockDeadlineError(filePath, waitingFor);
}

/**
 * Take a lock held elsewhere one attempt at a time (proper-lockfile `retries: 0`), backing off as configured. Every
 * attempt, the first and each one after a backoff, starts only while `deadlineAt` allows; past it,
 * {@link FileLockDeadlineError}. Any failure other than "held" (`ELOCKED`) propagates. Its waits stay on the system
 * clock, as {@link settlesBy} does: the lock is shared across processes, so its holder, its staleness and the caller's
 * `deadlineAt` are all real time, and a session timer port could not move them.
 */
async function lockWithinLifetime(
	filePath: string,
	lockOptions: { lockfilePath: string | undefined; realpath: boolean; stale: number | undefined },
	options: AtomicFileLockOptions,
): Promise<() => Promise<void>> {
	const { deadlineAt, signal } = options;
	for (let attempt = 1; ; attempt++) {
		signal?.throwIfAborted();
		if (deadlineAt !== undefined)
			throwIfPastDeadline(
				filePath,
				deadlineAt,
				attempt === 1 ? "the deadline passed before the lock was attempted" : "another holder has the lock",
			);
		try {
			return await lockfile.lock(filePath, { ...lockOptions, retries: 0 });
		} catch (error) {
			if (!isLockedError(error) || (deadlineAt === undefined && attempt > retryCount(options))) throw error;
			const gap = Math.min(
				retryDelayMs(options, attempt),
				deadlineAt === undefined ? Infinity : Math.max(0, deadlineAt - Date.now()),
			);
			await delay(gap, undefined, { signal });
		}
	}
}

/**
 * Write `content` to `filePath` via write-tmp-then-rename (sync); the rename is atomic on the same
 * filesystem, so a concurrent reader never observes a partially-written file. Does NOT itself lock —
 * call from inside {@link withFileLockSync} when the write follows a read that must not race another
 * writer's read+write; call standalone for an unconditional overwrite with no read step.
 */
function temporaryPath(filePath: string): string {
	return `${filePath}.${process.pid}.${randomUUID()}.tmp`;
}

const TEMPORARY_NAME_PATTERN = /^(.+)\.\d+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

/**
 * The name of the file a temporary of {@link writeFileAtomicSync} or {@link writeFileAtomic} was staged for, undefined for
 * any other name: a writer that crashed before its rename leaves the temporary behind, and the directory's owner removes it.
 */
export function atomicTemporaryTarget(name: string): string | undefined {
	return TEMPORARY_NAME_PATTERN.exec(name)?.[1];
}

export function unreadableFilePrefix(filePath: string): string {
	return `${filePath}.unreadable-`;
}

/** Move a damaged file aside while its caller holds the write lease or lock. */
export function setAsideUnreadableSync(filePath: string, now: number): string {
	const aside = unreadableFilePrefix(filePath) + now;
	if (lstatSync(aside, { throwIfNoEntry: false })) throw new Error(`Unreadable backup already exists at ${aside}`);
	renameSync(filePath, aside);
	return aside;
}

/**
 * The paths of a file kept by atomic writes and every file it left beside it: the file, the copies set aside under its
 * name as unreadable (`<name>.unreadable-<suffix>`) and the temporaries of its crashed writes. Empty when its directory
 * is missing; throws when the directory cannot be listed.
 */
export function atomicFileFamily(filePath: string): string[] {
	const [directory, name] = [dirname(filePath), basename(filePath)];
	return readDirectoryNamesIfPresentSync(directory)
		.filter(
			(entry) =>
				entry === name || entry.startsWith(unreadableFilePrefix(name)) || atomicTemporaryTarget(entry) === name,
		)
		.map((entry) => join(directory, entry));
}

/**
 * Async standalone overwrites can legitimately target the same file at once. Unique temporary
 * names prevent writers from corrupting each other's staging files, but Windows still serializes
 * replacement renames internally. Letting every writer retry in lockstep creates a thundering herd
 * that can exhaust the bounded Defender/indexer retry budget even though no external process owns
 * the destination. Keep one FIFO tail per destination inside this process so each destination has
 * one writer at a time; writes to different destinations remain fully parallel. The tail is always
 * resolved and removed, including after a failed write, so one failure cannot poison later writes
 * or retain tenant paths indefinitely. File-lock queues are separate from atomic-write queues so a
 * write inside a held advisory lock never waits on itself.
 */
async function withSerializedAtomicWrite<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
	return withSerializedPathOperation(pendingAtomicWriteTails, filePath, fn);
}

/** Remove one invocation's temporary path without masking the original write/rename failure. */
function removeTemporaryPathSync(tmpPath: string): void {
	try {
		unlinkSync(tmpPath);
	} catch {
		// The rename may have consumed the path, or another failure may have prevented its creation.
	}
}

async function removeTemporaryPath(tmpPath: string): Promise<void> {
	try {
		await fsPromises.unlink(tmpPath);
	} catch {
		// The rename may have consumed the path, or another failure may have prevented its creation.
	}
}

export function writeFileAtomicSync(
	filePath: string,
	content: string,
	options?: AtomicFileWriteOptions & {
		flush?: boolean;
		/** Existing private child of the destination directory. Its temporary inherits that directory's ACL. */
		stagingDirectory?: string;
	},
): void {
	const fs = options?.fs ?? nodeFs;
	fs.mkdirSync(dirname(filePath), { recursive: true });
	let stagingTarget = filePath;
	if (options?.stagingDirectory !== undefined) {
		const directory = resolve(options.stagingDirectory);
		const info = lstatSync(directory);
		if (dirname(directory) !== resolve(dirname(filePath)) || !info.isDirectory() || info.isSymbolicLink())
			throw new Error("Atomic staging must be a directory directly inside the destination directory.");
		if (statSync(dirname(filePath)).dev !== info.dev)
			throw new Error("Atomic staging must share the destination filesystem.");
		stagingTarget = join(directory, basename(filePath));
	}
	const tmpPath = temporaryPath(stagingTarget);
	let renamed = false;
	try {
		// `wx` makes a nonce collision harmless: never truncate another writer's temporary file.
		fs.writeFileSync(tmpPath, content, { encoding: "utf-8", flag: "wx", mode: options?.mode, flush: options?.flush });
		renameSyncWithRetry(tmpPath, filePath, fs, options?.beforeCommit);
		renamed = true;
	} finally {
		if (!renamed) removeTemporaryPathSync(tmpPath);
	}
}

/** Async counterpart of {@link writeFileAtomicSync}. */
export async function writeFileAtomic(
	filePath: string,
	content: string,
	options?: AtomicFileWriteOptions,
): Promise<void> {
	await withSerializedAtomicWrite(filePath, async () => {
		await fsPromises.mkdir(dirname(filePath), { recursive: true });
		const tmpPath = temporaryPath(filePath);
		let renamed = false;
		try {
			// `wx` makes a nonce collision harmless: never truncate another writer's temporary file.
			await fsPromises.writeFile(tmpPath, content, { encoding: "utf-8", flag: "wx", mode: options?.mode });
			await renameWithRetry(tmpPath, filePath, options);
			renamed = true;
		} finally {
			if (!renamed) await removeTemporaryPath(tmpPath);
		}
	});
}
