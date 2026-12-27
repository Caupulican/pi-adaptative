/** Owned lockfile custody, regular-file I/O, and safe worktree HEAD reflog append. */
import { createHash } from "node:crypto";
import {
	type BigIntStats,
	chmodSync,
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	ftruncateSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
	realpathSync,
	renameSync,
	type Stats,
	statSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { anchorPathWithoutCollapsingDotDot } from "../../kernel/path-scope.ts";
import { readBoundedFileSync } from "../../kernel/storage/bounded-file.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { getJavaScriptRuntime } from "../process-matrix/javascript-runtime.ts";

export const lockReflogReadSeam = { readSync, writeSync, fsyncSync };
export const hookVerifierRuntimeSeam = { getJavaScriptRuntime };

const HEAD_FILE_MAX_BYTES = 4096;
const COPY_CHUNK_BYTES = 64 * 1024;
const EMPTY_SHA256 = sha256Hex(Buffer.alloc(0));

export interface FileIdentity {
	readonly dev: bigint;
	readonly ino: bigint;
}

export interface OwnedLockIdentity extends FileIdentity {
	expectedSize: bigint;
	expectedDigest: string;
	expectedMtimeNs: bigint;
	expectedCtimeNs: bigint;
}

export interface OwnedLockHandle {
	readonly path: string;
	fd: number | undefined;
	readonly id: OwnedLockIdentity;
	owned: boolean;
}

export function hasReliableFileIdentity(st: FileIdentity): boolean {
	return st.dev !== 0n && st.ino !== 0n;
}

export function matchesDirIdentitySync(dirPath: string, expectedId: FileIdentity): boolean {
	try {
		const st = statSync(dirPath, { bigint: true });
		return (
			st.isDirectory() &&
			hasReliableFileIdentity(expectedId) &&
			hasReliableFileIdentity(st) &&
			st.dev === expectedId.dev &&
			st.ino === expectedId.ino
		);
	} catch {
		return false;
	}
}

export function assertRegularIndexFileSync(indexPath: string): void {
	const st = lstatSync(indexPath);
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new Error("index_not_regular_file");
	}
}

export function writeAllSync(
	fd: number,
	buffer: Buffer,
	length: number,
	position?: number,
	onWritten?: (chunk: Buffer) => void,
): void {
	let offset = 0;
	while (offset < length) {
		const pos = position !== undefined ? position + offset : undefined;
		const n = lockReflogReadSeam.writeSync(fd, buffer, offset, length - offset, pos);
		if (n <= 0) throw new Error("short_write");
		onWritten?.(buffer.subarray(offset, offset + n));
		offset += n;
	}
}

export function copyFdToFdSync(
	srcFd: number,
	dstFd: number,
	onWritten?: (chunk: Buffer) => void,
): { readonly size: bigint; readonly digest: string } {
	const hash = createHash("sha256");
	const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
	let dstOffset = 0;
	while (true) {
		const n = readSync(srcFd, buf, 0, buf.length, dstOffset);
		if (n === 0) break;
		writeAllSync(dstFd, buf, n, dstOffset, (chunk) => {
			hash.update(chunk);
			onWritten?.(chunk);
		});
		dstOffset += n;
	}
	return { size: BigInt(dstOffset), digest: hash.digest("hex") };
}

export function sha256FdSync(fd: number): string {
	const hash = createHash("sha256");
	const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
	let offset = 0;
	while (true) {
		const n = lockReflogReadSeam.readSync(fd, buf, 0, buf.length, offset);
		if (n === 0) break;
		hash.update(buf.subarray(0, n));
		offset += n;
	}
	return hash.digest("hex");
}

export function withRegularReadFdSync<T>(srcPath: string, fn: (srcFd: number) => T): T {
	assertRegularIndexFileSync(srcPath);
	const srcFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	const srcFd = openSync(srcPath, srcFlags);
	try {
		if (!fstatSync(srcFd).isFile()) throw new Error("index_not_regular_file");
		return fn(srcFd);
	} finally {
		closeSync(srcFd);
	}
}

export function copyRegularFileToPathSync(srcPath: string, dstPath: string): void {
	withRegularReadFdSync(srcPath, (srcFd) => {
		const dstFd = openSync(dstPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
		try {
			copyFdToFdSync(srcFd, dstFd);
		} finally {
			closeSync(dstFd);
		}
	});
}

export function readHeadLineSync(headPath: string): string {
	return readBoundedFileSync(headPath, HEAD_FILE_MAX_BYTES, "HEAD")
		.toString("utf8")
		.replace(/\r?\n$/u, "");
}

function matchesLockInode(
	st: { isFile(): boolean; isSymbolicLink?(): boolean; dev: bigint; ino: bigint; nlink: bigint },
	id: OwnedLockIdentity,
	checkSymlink: boolean,
): boolean {
	if (checkSymlink && st.isSymbolicLink?.()) return false;
	return (
		st.isFile() &&
		st.nlink === 1n &&
		hasReliableFileIdentity(id) &&
		hasReliableFileIdentity(st) &&
		st.dev === id.dev &&
		st.ino === id.ino
	);
}

function matchesLockMeta(st: { size: bigint; mtimeNs: bigint; ctimeNs: bigint }, id: OwnedLockIdentity): boolean {
	return st.size === id.expectedSize && st.mtimeNs === id.expectedMtimeNs && st.ctimeNs === id.expectedCtimeNs;
}

function closeHandleFdSync(handle: OwnedLockHandle): void {
	if (handle.fd === undefined) return;
	const fd = handle.fd;
	handle.fd = undefined;
	closeSync(fd);
}

export function acquireOwnedLockSync(lockPath: string): OwnedLockHandle {
	let fd: number | undefined = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o666);
	let acquiredId: FileIdentity | undefined;
	try {
		const fst = fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n || !hasReliableFileIdentity(fst))
			throw new Error("lock_identity_unreliable");
		acquiredId = { dev: fst.dev, ino: fst.ino };
		const id: OwnedLockIdentity = {
			dev: fst.dev,
			ino: fst.ino,
			expectedSize: fst.size,
			expectedDigest: EMPTY_SHA256,
			expectedMtimeNs: fst.mtimeNs,
			expectedCtimeNs: fst.ctimeNs,
		};
		return { path: lockPath, fd, id, owned: true };
	} catch (error) {
		if (fd !== undefined) {
			const toClose = fd;
			fd = undefined;
			try {
				closeSync(toClose);
			} catch {
				// Ignore close failure on unwind.
			}
		}
		if (acquiredId && hasReliableFileIdentity(acquiredId)) {
			try {
				const lst = lstatSync(lockPath, { bigint: true });
				if (
					!lst.isSymbolicLink() &&
					lst.isFile() &&
					lst.nlink === 1n &&
					lst.dev === acquiredId.dev &&
					lst.ino === acquiredId.ino
				) {
					unlinkSync(lockPath);
				}
			} catch {
				// Ignore unlink failure on unwind.
			}
		}
		throw error;
	}
}

export function isOwnedLockPathSync(handle: OwnedLockHandle): boolean {
	if (!hasReliableFileIdentity(handle.id)) return false;
	if (handle.fd !== undefined) {
		try {
			const fst = fstatSync(handle.fd, { bigint: true });
			if (fst.nlink !== 1n || !matchesLockInode(fst, handle.id, false)) return false;
		} catch {
			return false;
		}
	}
	try {
		const lst = lstatSync(handle.path, { bigint: true });
		return matchesLockInode(lst, handle.id, true);
	} catch {
		return false;
	}
}

function verifyFdBytesSync(fd: number, id: OwnedLockIdentity): boolean {
	try {
		const before = fstatSync(fd, { bigint: true });
		if (!matchesLockInode(before, id, false) || !matchesLockMeta(before, id)) return false;
		if (sha256FdSync(fd) !== id.expectedDigest) return false;
		const after = fstatSync(fd, { bigint: true });
		return matchesLockInode(after, id, false) && matchesLockMeta(after, id);
	} catch {
		return false;
	}
}

export function hasExpectedLockBytesSync(handle: OwnedLockHandle): boolean {
	if (!isOwnedLockPathSync(handle)) return false;
	if (handle.fd !== undefined && !verifyFdBytesSync(handle.fd, handle.id)) return false;
	try {
		const ok = withRegularReadFdSync(handle.path, (readFd) => verifyFdBytesSync(readFd, handle.id));
		if (!ok || !isOwnedLockPathSync(handle)) return false;
		const postLst = lstatSync(handle.path, { bigint: true });
		if (!matchesLockInode(postLst, handle.id, true) || !matchesLockMeta(postLst, handle.id)) return false;
		if (handle.fd !== undefined) {
			const postFst = fstatSync(handle.fd, { bigint: true });
			if (!matchesLockInode(postFst, handle.id, false) || !matchesLockMeta(postFst, handle.id)) return false;
		}
		return true;
	} catch {
		return false;
	}
}

function rewriteOwnedLockSync(
	handle: OwnedLockHandle,
	run: (dstFd: number, beginTruncate: () => void, onWritten: (chunk: Buffer) => void) => void,
): void {
	if (!handle.owned || handle.fd === undefined) throw new Error("lock_not_owned");
	const dstFd = handle.fd;
	const hash = createHash("sha256");
	let written = 0n;
	let truncated = false;
	let writtenDigest: string | undefined;
	const beginTruncate = () => {
		assertLockIntactSync(handle);
		ftruncateSync(dstFd, 0);
		truncated = true;
		const truncSt = fstatSync(dstFd, { bigint: true });
		handle.id.expectedSize = 0n;
		handle.id.expectedDigest = EMPTY_SHA256;
		handle.id.expectedMtimeNs = truncSt.mtimeNs;
		handle.id.expectedCtimeNs = truncSt.ctimeNs;
	};
	const onWritten = (chunk: Buffer) => {
		hash.update(chunk);
		written += BigInt(chunk.length);
	};
	try {
		run(dstFd, beginTruncate, onWritten);
		lockReflogReadSeam.fsyncSync(dstFd);
		const doneSt = fstatSync(dstFd, { bigint: true });
		writtenDigest = hash.digest("hex");
		handle.id.expectedSize = written;
		handle.id.expectedDigest = writtenDigest;
		handle.id.expectedMtimeNs = doneSt.mtimeNs;
		handle.id.expectedCtimeNs = doneSt.ctimeNs;
	} catch (error) {
		if (truncated) {
			const digest = writtenDigest ?? hash.digest("hex");
			writtenDigest = digest;
			handle.id.expectedSize = written;
			handle.id.expectedDigest = digest;
			try {
				const before = fstatSync(dstFd, { bigint: true });
				if (
					matchesLockInode(before, handle.id, false) &&
					before.size === written &&
					sha256FdSync(dstFd) === digest
				) {
					const after = fstatSync(dstFd, { bigint: true });
					const pathSt = lstatSync(handle.path, { bigint: true });
					if (
						matchesLockInode(after, handle.id, false) &&
						after.size === before.size &&
						after.mtimeNs === before.mtimeNs &&
						after.ctimeNs === before.ctimeNs &&
						matchesLockInode(pathSt, handle.id, true) &&
						pathSt.size === after.size &&
						pathSt.mtimeNs === after.mtimeNs &&
						pathSt.ctimeNs === after.ctimeNs
					) {
						handle.id.expectedMtimeNs = after.mtimeNs;
						handle.id.expectedCtimeNs = after.ctimeNs;
					}
				}
			} catch {
				// Leave pre-write timestamps intact so uncertain bytes are preserved on release.
			}
		}
		throw error;
	}
}

export function replaceLockFromFileSync(srcPath: string, handle: OwnedLockHandle): void {
	rewriteOwnedLockSync(handle, (dstFd, beginTruncate, onWritten) => {
		withRegularReadFdSync(srcPath, (srcFd) => {
			beginTruncate();
			copyFdToFdSync(srcFd, dstFd, onWritten);
		});
	});
}

export function writeOwnedLockBytesSync(handle: OwnedLockHandle, data: Buffer): void {
	rewriteOwnedLockSync(handle, (dstFd, beginTruncate, onWritten) => {
		beginTruncate();
		writeAllSync(dstFd, data, data.length, 0, onWritten);
	});
}

function assertLockIntactSync(handle: OwnedLockHandle): void {
	if (!isOwnedLockPathSync(handle)) {
		handle.owned = false;
		throw new Error("lock_lost");
	}
	if (!hasExpectedLockBytesSync(handle)) {
		if (!isOwnedLockPathSync(handle)) {
			handle.owned = false;
			throw new Error("lock_lost");
		}
		throw new Error("lock_tampered");
	}
}

export function installOwnedLockSync(handle: OwnedLockHandle, targetPath: string, onBeforeRename?: () => void): void {
	if (!handle.owned) throw new Error("lock_lost");
	assertLockIntactSync(handle);
	if (process.platform === "win32") {
		closeHandleFdSync(handle);
		assertLockIntactSync(handle);
	}
	if (onBeforeRename) {
		onBeforeRename();
		assertLockIntactSync(handle);
	}
	renameSync(handle.path, targetPath);
	handle.owned = false;
	if (process.platform !== "win32") {
		try {
			closeHandleFdSync(handle);
		} catch {
			// Rename already committed; failing to close the descriptor cannot undo the install.
		}
	}
}

export function releaseOwnedLockSync(handle: OwnedLockHandle): void {
	if (!handle.owned) {
		try {
			closeHandleFdSync(handle);
		} catch {
			// Ignore close failure while unwinding.
		}
		return;
	}
	try {
		if (process.platform === "win32") {
			try {
				closeHandleFdSync(handle);
			} catch {
				// Proceed to path verification so our own lockfile is not leaked unnecessarily.
			}
		}
		if (isOwnedLockPathSync(handle) && hasExpectedLockBytesSync(handle)) {
			unlinkSync(handle.path);
		}
	} catch {
		// Ignore cleanup failure; callers already receive the primary error (or CommitIndexSyncError).
	} finally {
		handle.owned = false;
		try {
			closeHandleFdSync(handle);
		} catch {
			// Ignore close failure while unwinding.
		}
	}
}

function checkGitDirSync(resolvedGitDir: string, gitDirId?: FileIdentity): FileIdentity | undefined {
	try {
		const st = lstatSync(resolvedGitDir, { bigint: true });
		if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
		if (
			gitDirId &&
			(!hasReliableFileIdentity(gitDirId) ||
				!hasReliableFileIdentity(st) ||
				st.dev !== gitDirId.dev ||
				st.ino !== gitDirId.ino)
		) {
			return undefined;
		}
		return { dev: st.dev, ino: st.ino };
	} catch {
		return undefined;
	}
}

export async function prepareWorktreeHeadReflogLine(input: {
	readonly deliveryRoot: string;
	readonly approvedParent: string;
	readonly sha: string;
	readonly message: string;
	readonly signal?: AbortSignal;
	readonly git: {
		readonly text: (
			repoRoot: string,
			args: readonly string[],
			options?: { readonly signal?: AbortSignal },
		) => Promise<string>;
	};
}): Promise<Buffer | undefined> {
	const ident = (
		await input.git.text(input.deliveryRoot, ["show", "-s", "--format=%cn <%ce> %cd", "--date=raw", input.sha], {
			signal: input.signal,
		})
	).replace(/[\t\r\n\0]/gu, " ");
	if (!ident) return undefined;
	const subject = input.message
		.split(/\r?\n/u, 1)[0]!
		.replace(/[\t\r\n\0]/gu, " ")
		.slice(0, 200);
	return Buffer.from(`${input.approvedParent} ${input.sha} ${ident}\tcommit: ${subject}\n`, "utf8");
}

export function appendWorktreeHeadReflogSync(input: {
	readonly resolvedGitDir: string;
	readonly gitDirId?: FileIdentity;
	readonly reflogEnabled: boolean;
	readonly line: Buffer;
}): void {
	const { resolvedGitDir, gitDirId, reflogEnabled, line } = input;
	if (!checkGitDirSync(resolvedGitDir, gitDirId)) return;
	const logsDir = join(resolvedGitDir, "logs");
	const headLogPath = join(logsDir, "HEAD");
	const logsSt = lstatSync(logsDir, { throwIfNoEntry: false, bigint: true });
	if (logsSt && (logsSt.isSymbolicLink() || !logsSt.isDirectory())) return;
	const headLogSt = lstatSync(headLogPath, { throwIfNoEntry: false, bigint: true });
	if (headLogSt && (headLogSt.isSymbolicLink() || !headLogSt.isFile() || headLogSt.nlink !== 1n)) return;
	if (!reflogEnabled && !headLogSt) return;
	try {
		mkdirSync(logsDir, { mode: 0o777 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") return;
	}
	const logsBefore = lstatSync(logsDir, { bigint: true });
	if (logsBefore.isSymbolicLink() || !logsBefore.isDirectory() || !hasReliableFileIdentity(logsBefore)) return;
	const existingLog = lstatSync(headLogPath, { throwIfNoEntry: false, bigint: true });
	if (!reflogEnabled && !existingLog) return;
	if (existingLog && (existingLog.isSymbolicLink() || !existingLog.isFile() || existingLog.nlink !== 1n)) return;
	const flags =
		constants.O_WRONLY |
		constants.O_APPEND |
		(reflogEnabled ? constants.O_CREAT : 0) |
		(constants.O_NOFOLLOW ?? 0) |
		(constants.O_NONBLOCK ?? 0);
	const fd = openSync(headLogPath, flags, 0o666);
	try {
		const fst = fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n || !hasReliableFileIdentity(fst)) return;
		const logsAfter = lstatSync(logsDir, { bigint: true });
		if (
			logsAfter.isSymbolicLink() ||
			!logsAfter.isDirectory() ||
			logsAfter.dev !== logsBefore.dev ||
			logsAfter.ino !== logsBefore.ino
		) {
			return;
		}
		const pathAfter = lstatSync(headLogPath, { bigint: true });
		if (pathAfter.isSymbolicLink() || !pathAfter.isFile() || pathAfter.dev !== fst.dev || pathAfter.ino !== fst.ino) {
			return;
		}
		writeAllSync(fd, line, line.length);
	} finally {
		closeSync(fd);
	}
}

function isAbsentFsError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}

function statResolvedSync(path: string): BigIntStats | undefined {
	let lst: BigIntStats;
	try {
		lst = lstatSync(path, { bigint: true });
	} catch (error) {
		if (isAbsentFsError(error)) return undefined;
		throw new Error("hook_resolution_unsafe", { cause: error });
	}
	if (!lst.isSymbolicLink()) return lst;
	try {
		return statSync(path, { bigint: true });
	} catch (error) {
		throw new Error("hook_resolution_unsafe", { cause: error });
	}
}

export interface PinnedHooksDirIdentity {
	readonly resolvedPath: string;
	readonly dev: bigint;
	readonly ino: bigint;
}

export function anchorConfiguredHooksPath(deliveryRoot: string, configured: string): string {
	const anchored = anchorPathWithoutCollapsingDotDot(deliveryRoot, configured);
	if (!anchored) throw new Error("hook_resolution_unsafe");
	return anchored;
}

export function captureHooksDirIdentitySync(
	configuredHooksPath: string | undefined,
): PinnedHooksDirIdentity | undefined {
	if (!configuredHooksPath) return undefined;
	let lst: Stats;
	try {
		lst = lstatSync(configuredHooksPath);
	} catch (error) {
		if (isAbsentFsError(error)) return undefined;
		throw new Error("hook_resolution_unsafe", { cause: error });
	}
	try {
		if (lst.isSymbolicLink()) statSync(configuredHooksPath);
		const resolvedPath = realpathSync.native(configuredHooksPath);
		const st = statSync(resolvedPath, { bigint: true });
		const liveSt = statSync(configuredHooksPath, { bigint: true });
		if (liveSt.dev !== st.dev || liveSt.ino !== st.ino) {
			throw new Error("hook_resolution_unsafe");
		}
		if (!st.isDirectory()) return undefined;
		if (!hasReliableFileIdentity(st)) throw new Error("hook_resolution_unsafe");
		return { resolvedPath, dev: st.dev, ino: st.ino };
	} catch (error) {
		if (error instanceof Error && error.message === "hook_resolution_unsafe") throw error;
		throw new Error("hook_resolution_unsafe", { cause: error });
	}
}

export function inspectExecutableHookSync(
	dirId: PinnedHooksDirIdentity | undefined,
	hookName: string,
): { readonly hookPath: string; readonly mode: number; readonly dev: bigint; readonly ino: bigint } | undefined {
	if (!dirId) return undefined;
	const hookPath = join(dirId.resolvedPath, hookName);
	const st = statResolvedSync(hookPath);
	if (!st) return undefined;
	if (!st.isFile() || !hasReliableFileIdentity(st)) throw new Error("hook_resolution_unsafe");
	const mode = Number(st.mode);
	return process.platform === "win32" || (mode & 0o111) !== 0
		? { hookPath, mode, dev: st.dev, ino: st.ino }
		: undefined;
}

export function sha256HookFileSync(hookPath: string): {
	readonly resolvedPath: string;
	readonly dev: bigint;
	readonly ino: bigint;
	readonly mode: number;
	readonly size: bigint;
	readonly sha256: string;
} {
	let fd: number | undefined;
	try {
		const preSt = statSync(hookPath, { bigint: true });
		if (!preSt.isFile() || !hasReliableFileIdentity(preSt)) throw new Error("hook_resolution_unsafe");
		const resolvedPath = realpathSync.native(hookPath);
		fd = openSync(resolvedPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		const fst = fstatSync(fd, { bigint: true });
		if (
			!fst.isFile() ||
			!hasReliableFileIdentity(fst) ||
			fst.dev !== preSt.dev ||
			fst.ino !== preSt.ino ||
			fst.mode !== preSt.mode
		) {
			throw new Error("hook_resolution_unsafe");
		}
		const sha256 = sha256FdSync(fd);
		const postFst = fstatSync(fd, { bigint: true });
		const postSt = statSync(hookPath, { bigint: true });
		const postResolvedPath = realpathSync.native(hookPath);
		if (
			postResolvedPath !== resolvedPath ||
			!postFst.isFile() ||
			postFst.dev !== fst.dev ||
			postFst.ino !== fst.ino ||
			postFst.mode !== fst.mode ||
			postFst.size !== fst.size ||
			postFst.mtimeNs !== fst.mtimeNs ||
			postFst.ctimeNs !== fst.ctimeNs ||
			!postSt.isFile() ||
			postSt.dev !== fst.dev ||
			postSt.ino !== fst.ino ||
			postSt.mode !== fst.mode
		) {
			throw new Error("hook_resolution_unsafe");
		}
		return { resolvedPath, dev: fst.dev, ino: fst.ino, mode: Number(fst.mode), size: fst.size, sha256 };
	} catch (error) {
		if (error instanceof Error && error.message === "hook_resolution_unsafe") throw error;
		throw new Error("hook_resolution_unsafe", { cause: error });
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

export interface VerifiedHookShimEntry {
	readonly hookName: string;
	readonly dirId: PinnedHooksDirIdentity;
	readonly hookPath: string;
	readonly resolvedPath: string;
	readonly dev: bigint;
	readonly ino: bigint;
	readonly mode: number;
	readonly size: bigint;
	readonly sha256: string;
}

const shQuote = (v: string) => `'${(process.platform === "win32" ? v.replace(/\\/g, "/") : v).replace(/'/g, "'\\''")}'`;

const VERIFY_HOOK_SCRIPT = `import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
const [manifestPath, hookName] = process.argv.slice(2);
let markerPath, fd;
const fail = () => {
	if (fd !== undefined) { try { closeSync(fd); } catch {} fd = undefined; }
	if (markerPath) { try { writeFileSync(markerPath, "commit_hooks_changed\\n", "utf8"); } catch {} }
	process.stderr.write("commit_hooks_changed\\n");
	process.exit(1);
};
try {
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	markerPath = manifest.markerPath;
	const e = manifest.hooks?.[hookName];
	if (!e) fail();
	const dirReal = realpathSync.native(e.dirPath), dirSt = statSync(dirReal, { bigint: true });
	if (dirReal !== e.dirPath || !dirSt.isDirectory() || String(dirSt.dev) !== e.dirDev || String(dirSt.ino) !== e.dirIno) fail();
	const preLst = lstatSync(e.hookPath, { bigint: true });
	if (!e.wasSymlink && preLst.isSymbolicLink()) fail();
	const preSt = statSync(e.hookPath, { bigint: true }), resolved = realpathSync.native(e.hookPath);
	if (!preSt.isFile() || resolved !== e.resolvedPath || String(preSt.dev) !== e.dev || String(preSt.ino) !== e.ino || Number(preSt.mode) !== e.mode || String(preSt.size) !== e.size) fail();
	fd = openSync(e.wasSymlink ? resolved : e.hookPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	const fst = fstatSync(fd, { bigint: true });
	if (!fst.isFile() || String(fst.dev) !== e.dev || String(fst.ino) !== e.ino || Number(fst.mode) !== e.mode || String(fst.size) !== e.size) fail();
	const hash = createHash("sha256"), buf = Buffer.allocUnsafe(65536);
	for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0; ) hash.update(n === buf.length ? buf : buf.subarray(0, n));
	const postFst = fstatSync(fd, { bigint: true }), postLst = lstatSync(e.hookPath, { bigint: true }), postSt = statSync(e.hookPath, { bigint: true }), postReal = realpathSync.native(e.hookPath);
	if ((!e.wasSymlink && postLst.isSymbolicLink()) || postReal !== resolved || !postFst.isFile() || postFst.dev !== fst.dev || postFst.ino !== fst.ino || postFst.mode !== fst.mode || postFst.size !== fst.size || postFst.mtimeNs !== fst.mtimeNs || postFst.ctimeNs !== fst.ctimeNs || !postSt.isFile() || postSt.dev !== fst.dev || postSt.ino !== fst.ino || postSt.mode !== fst.mode || postSt.size !== fst.size) fail();
	if (hash.digest("hex") !== e.sha256) fail();
} catch { fail(); } finally { if (fd !== undefined) { try { closeSync(fd); } catch {} } }
`;

export function writeVerifiedHookShimsSync(input: {
	readonly scratchHooksDir: string;
	readonly verifierDir: string;
	readonly markerPath: string;
	readonly hooks: readonly VerifiedHookShimEntry[];
}): void {
	const { scratchHooksDir, verifierDir, markerPath, hooks } = input;
	mkdirSync(verifierDir, { recursive: true });
	const manifestPath = join(verifierDir, "hooks-manifest.json");
	const verifyScript = join(verifierDir, "verify-hook.mjs");
	const manifestHooks = Object.fromEntries(
		hooks.map((h) => [
			h.hookName,
			{
				dirPath: h.dirId.resolvedPath,
				dirDev: String(h.dirId.dev),
				dirIno: String(h.dirId.ino),
				hookPath: h.hookPath,
				resolvedPath: h.resolvedPath,
				wasSymlink: lstatSync(h.hookPath).isSymbolicLink(),
				dev: String(h.dev),
				ino: String(h.ino),
				mode: h.mode,
				size: String(h.size),
				sha256: h.sha256,
			},
		]),
	);
	writeFileSync(manifestPath, JSON.stringify({ markerPath, hooks: manifestHooks }), "utf8");
	writeFileSync(verifyScript, VERIFY_HOOK_SCRIPT, "utf8");
	const runtime = hookVerifierRuntimeSeam.getJavaScriptRuntime();
	const runtimeEnv = Object.entries(runtime.environment)
		.map(([k, v]) => `${k}=${shQuote(v)} `)
		.join("");
	for (const h of hooks) {
		const shimPath = join(scratchHooksDir, h.hookName);
		const body = `#!/bin/sh\nNODE_OPTIONS= ${runtimeEnv}${shQuote(runtime.executable)} ${shQuote(verifyScript)} ${shQuote(manifestPath)} ${shQuote(h.hookName)} || exit 1\nexec ${shQuote(h.hookPath)} "$@"\n`;
		writeFileSync(shimPath, body, "utf8");
		if (process.platform !== "win32") chmodSync(shimPath, 0o755);
	}
}

export function inspectVerifiedHookSync(dirId: PinnedHooksDirIdentity | undefined, hookName: string) {
	const info = inspectExecutableHookSync(dirId, hookName);
	if (!info) return undefined;
	const live = sha256HookFileSync(info.hookPath);
	if (live.dev !== info.dev || live.ino !== info.ino || live.mode !== info.mode) {
		throw new Error("hook_resolution_unsafe");
	}
	return { info, live };
}

export function captureBoundHooksSnapSync(
	configuredHooksPath: string | undefined,
	hookNames: readonly string[],
): string {
	const dirId = captureHooksDirIdentitySync(configuredHooksPath);
	const dirSnap = dirId ? `dir:${dirId.resolvedPath}:${dirId.dev}:${dirId.ino}` : "dir:absent";
	const hooksSnap = hookNames
		.map((hookName) => {
			const verified = inspectVerifiedHookSync(dirId, hookName);
			if (!verified) return `${hookName}:absent`;
			const { live } = verified;
			return `${hookName}:${live.resolvedPath}:${live.dev}:${live.ino}:${live.mode}:${live.sha256}`;
		})
		.join("\0");
	return `${dirSnap}\0${hooksSnap}`;
}
