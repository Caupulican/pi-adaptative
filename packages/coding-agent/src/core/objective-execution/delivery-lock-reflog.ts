/** Owned lockfile custody, regular-file I/O, and safe worktree HEAD reflog append. */
import { createHash } from "node:crypto";
import fs, {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	ftruncateSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
	renameSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { readBoundedFileSync } from "../../kernel/storage/bounded-file.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";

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
		const n = writeSync(fd, buffer, offset, length - offset, pos);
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
		const n = fs.readSync(fd, buf, 0, buf.length, offset);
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
		if (!matchesLockInode(before, id, false) || before.size !== id.expectedSize) return false;
		if (sha256FdSync(fd) !== id.expectedDigest) return false;
		const after = fstatSync(fd, { bigint: true });
		return matchesLockInode(after, id, false) && after.size === id.expectedSize;
	} catch {
		return false;
	}
}

export function hasExpectedLockBytesSync(handle: OwnedLockHandle): boolean {
	if (!isOwnedLockPathSync(handle)) return false;
	if (handle.fd !== undefined && !verifyFdBytesSync(handle.fd, handle.id)) return false;
	try {
		const ok = withRegularReadFdSync(handle.path, (readFd) => verifyFdBytesSync(readFd, handle.id));
		return ok && isOwnedLockPathSync(handle);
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
	const beginTruncate = () => {
		assertLockIntactSync(handle);
		ftruncateSync(dstFd, 0);
		truncated = true;
		handle.id.expectedSize = 0n;
		handle.id.expectedDigest = EMPTY_SHA256;
	};
	const onWritten = (chunk: Buffer) => {
		hash.update(chunk);
		written += BigInt(chunk.length);
	};
	try {
		run(dstFd, beginTruncate, onWritten);
		handle.id.expectedSize = written;
		handle.id.expectedDigest = hash.digest("hex");
	} catch (error) {
		if (truncated) {
			handle.id.expectedSize = written;
			handle.id.expectedDigest = hash.digest("hex");
		}
		throw error;
	}
}

export function replaceLockFromFileSync(srcPath: string, handle: OwnedLockHandle): void {
	rewriteOwnedLockSync(handle, (dstFd, beginTruncate, onWritten) => {
		withRegularReadFdSync(srcPath, (srcFd) => {
			beginTruncate();
			copyFdToFdSync(srcFd, dstFd, onWritten);
			fsyncSync(dstFd);
		});
	});
}

export function writeOwnedLockBytesSync(handle: OwnedLockHandle, data: Buffer): void {
	rewriteOwnedLockSync(handle, (dstFd, beginTruncate, onWritten) => {
		beginTruncate();
		writeAllSync(dstFd, data, data.length, 0, onWritten);
		fsyncSync(dstFd);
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
