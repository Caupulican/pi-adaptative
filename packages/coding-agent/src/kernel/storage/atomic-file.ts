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

/** Sync win32 rename retry (handles transient AV/indexer locks without FILE_SHARE_DELETE); POSIX is a bare rename. */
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
	/** Bounded retries with short capped backoff (sync uses blocking wait since proper-lockfile forbids sync retries). */
	retries?: number;
	/** Sync wait between retries (defaults to {@link blockingSleepMs}); receives each gap in ms. */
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
	/** Opt-in async deadline (epoch ms); rejects with {@link FileLockDeadlineError} and releases any late lock. */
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
	/** Request an fsync on the staged file before rename when supported by the runtime. */
	flush?: boolean;
	/** Revalidate ownership before every rename attempt; throw to discard the temporary file. */
	beforeCommit?: () => void;
	/** Injection seam for mutating fs primitives (defaults to real `node:fs`); used by fault-injection tests. */
	fs?: FaultableFs;
	/** Timer port for async win32 rename-retry backoff (`writeFileAtomic` only). */
	timers?: TimerPort;
	/** Rename-error retry classifier for `writeFileAtomic` (defaults to `isTransientWin32FsError`). */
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
/** Capped doubling backoff (10 retries, 25ms..500ms -> ~3.3s worst case) shared by sync and async variants. */
const RETRY_MIN_TIMEOUT_MS = 25;
const RETRY_MAX_TIMEOUT_MS = 500;

/** Low-latency policy (10 attempts, 20ms fixed) for auth/settings/trust paths. */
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
	// Win32 mkdir can transiently report EPERM while a racing releaser removes the lock directory; POSIX EPERM is real.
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

/** FIFO-serialize same-path async operations so callers never enter lockstep retry storms. */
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
		// Keep the tail chained to `preceding` even after deadline exit so later callers never overtake it.
		void preceding.then(() => {
			releaseTail?.();
			if (tails.get(key) === tail) tails.delete(key);
		});
		throw error;
	}
	try {
		signal?.throwIfAborted();
		// Recheck admission after awaiting `preceding` (an already-settled predecessor can resolve at any time).
		if (deadlineAt !== undefined) {
			throwIfPastDeadline(filePath, deadlineAt, "the deadline passed before the operation was admitted");
		}
		return await fn();
	} finally {
		releaseTail?.();
		if (tails.get(key) === tail) tails.delete(key);
	}
}

/** Normalized retry count (`retries + 1` total attempts, matching async proper-lockfile budget). */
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

/** Derived worst-case wait window across the default retry count and capped doubling backoff. */
export const DEFAULT_FILE_LOCK_RETRY_WINDOW_MS = Array.from({ length: DEFAULT_RETRIES }, (_, index) =>
	retryDelayMs({}, index + 1),
).reduce((total, gap) => total + gap, 0);

/** Acquire a sync advisory file lock and return its release callback. */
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

/** Hold an exclusive sync advisory lock on `filePath` for `fn`; always releases on exit. */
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
		// Cleanup must never mask `fn()`'s outcome; retry win32 unlock so the lock dir does not stay held.
		try {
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
				// Release any lock won after the deadline without entering the critical section.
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

/** Single-attempt lock loop honoring `deadlineAt` and `signal` on the real-time clock. */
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

/** Unique sibling temporary path for write-tmp-then-rename. */
function temporaryPath(filePath: string): string {
	return `${filePath}.${process.pid}.${randomUUID()}.tmp`;
}

const TEMPORARY_NAME_PATTERN = /^(.+)\.(\d+)\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

/** Target file name encoded in an atomic-write temporary file name, or undefined for other names. */
export function atomicTemporaryTarget(name: string): string | undefined {
	return TEMPORARY_NAME_PATTERN.exec(name)?.[1];
}

/** The PID encoded in a temporary file name from {@link writeFileAtomicSync} or {@link writeFileAtomic}, if any. */
export function atomicTemporaryOwnerPid(name: string): number | undefined {
	const raw = TEMPORARY_NAME_PATTERN.exec(name)?.[2];
	if (raw === undefined) return undefined;
	const pid = Number(raw);
	return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** Flush a directory entry update to storage (best-effort no-op on Windows where directory fsync is unsupported). */
export async function fsyncDirectory(directory: string): Promise<void> {
	let handle: fsPromises.FileHandle | undefined;
	try {
		handle = await fsPromises.open(directory, "r");
		await handle.sync();
	} catch (error) {
		if (process.platform !== "win32") throw error;
	} finally {
		await handle?.close().catch(() => {});
	}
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

/** `filePath` plus its unreadable backups and crashed-write temporaries; empty if the directory is missing. */
export function atomicFileFamily(filePath: string): string[] {
	const [directory, name] = [dirname(filePath), basename(filePath)];
	return readDirectoryNamesIfPresentSync(directory)
		.filter(
			(entry) =>
				entry === name || entry.startsWith(unreadableFilePrefix(name)) || atomicTemporaryTarget(entry) === name,
		)
		.map((entry) => join(directory, entry));
}

/** Serialize same-path async overwrites (separate queue from advisory locks) to avoid win32 rename storms. */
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
			await fsPromises.writeFile(tmpPath, content, {
				encoding: "utf-8",
				flag: "wx",
				mode: options?.mode,
				flush: options?.flush,
			});
			await renameWithRetry(tmpPath, filePath, options);
			renamed = true;
		} finally {
			if (!renamed) await removeTemporaryPath(tmpPath);
		}
	});
}
