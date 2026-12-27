import { createHash } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	constants,
	createReadStream,
	fstatSync,
	lstatSync,
	opendirSync,
	openSync,
	readSync,
	realpathSync,
	type Stats,
	statSync,
} from "node:fs";
import { type FileHandle, lstat as lstatAsync, open as openAsync } from "node:fs/promises";
import { pathContains } from "../utils/paths.ts";
import { ignoreMissing } from "./atomic-file.ts";

const READ_CHUNK_BYTES = 64 * 1024;
const READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;

/** Cooperative cancellation at each bounded I/O step; an in-flight OS read settles before returning. */
export interface BoundedReadOptions {
	readonly signal?: AbortSignal;
	readonly deadlineAt?: number;
}

/** Expected inability to complete a bounded read; never evidence that stored content is corrupt. */
export class BoundedReadError extends Error {
	readonly reason: "deadline" | "limit" | "not_regular";
	constructor(message: string, reason: "deadline" | "limit" | "not_regular") {
		super(message);
		this.name = "BoundedReadError";
		this.reason = reason;
	}
}

export function assertBoundedReadActive(options?: BoundedReadOptions): void {
	options?.signal?.throwIfAborted();
	if (options?.deadlineAt !== undefined && (!Number.isFinite(options.deadlineAt) || Date.now() >= options.deadlineAt))
		throw new BoundedReadError("Bounded read deadline expired.", "deadline");
}

/** The source changed during an optimistic read; retry against a later settled revision. */
export class FileSnapshotChangedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FileSnapshotChangedError";
	}
}

function validateByteLimit(maxBytes: number): void {
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
		throw new TypeError("Bounded file reads require a non-negative safe-integer byte limit.");
	}
}

/** Hash a path through a cancellable stream. An expected size also bounds growth to one overflow byte. */
export async function sha256File(path: string, signal?: AbortSignal, expectedSize?: number): Promise<string> {
	if (expectedSize !== undefined) validateByteLimit(expectedSize);
	const hash = createHash("sha256");
	let size = 0;
	for await (const chunk of createReadStream(path, { signal, end: expectedSize })) {
		signal?.throwIfAborted();
		size += chunk.length;
		hash.update(chunk);
	}
	signal?.throwIfAborted();
	if (expectedSize !== undefined && size !== expectedSize)
		throw new FileSnapshotChangedError("File size changed during hashing.");
	return hash.digest("hex");
}

/** Hash from offset zero through EOF without moving or closing the caller's descriptor. */
export async function sha256FileHandle(
	file: FileHandle,
	beforeRead?: () => void,
	prefix = "",
	chunkBytes = READ_CHUNK_BYTES,
): Promise<{ sha256: string; size: number }> {
	if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0) throw new RangeError("Invalid hash chunk size.");
	const hash = createHash("sha256").update(prefix);
	const buffer = Buffer.allocUnsafe(chunkBytes);
	let size = 0;
	while (true) {
		beforeRead?.();
		const { bytesRead } = await file.read(buffer, 0, buffer.length, size);
		if (!bytesRead) return { sha256: hash.digest("hex"), size };
		hash.update(buffer.subarray(0, bytesRead));
		size += bytesRead;
	}
}

/** Hash exactly the admitted range without advancing the descriptor. The caller owns version and size admission. */
export function sha256FileRangeSync(fd: number, start: number, length: number, incompleteMessage: string): string {
	validateByteLimit(start);
	validateByteLimit(length);
	validateByteLimit(start + length);
	const hash = createHash("sha256");
	const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, length));
	for (let offset = 0; offset < length; ) {
		const count = readSync(fd, chunk, 0, Math.min(chunk.length, length - offset), start + offset);
		if (!count) throw new Error(incompleteMessage);
		hash.update(chunk.subarray(0, count));
		offset += count;
	}
	return hash.digest("hex");
}

/** Process-local cache key for ordinary Stats. Descriptor validation still uses sameFileVersion. */
export const fileVersionKey = (s: Stats) => `${s.dev}\0${s.ino}\0${s.size}\0${s.mtimeMs}\0${s.ctimeMs}`;

/** Compare the filesystem identity and mutation-sensitive metadata captured around a bounded read. */
export function sameFileVersion(left: Stats | BigIntStats, right: Stats | BigIntStats): boolean {
	const sameMutationTimes =
		"mtimeNs" in left && "mtimeNs" in right
			? left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs
			: left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
	return left.dev === right.dev && left.ino === right.ino && left.size === right.size && sameMutationTimes;
}

function assertRegularFile(version: Stats | BigIntStats, label: string): void {
	if (!version.isFile() || version.isSymbolicLink()) {
		throw new BoundedReadError(`${label} is not a regular file.`, "not_regular");
	}
}

function assertOpenedPathVersion(
	pathVersion: Stats | BigIntStats,
	openedVersion: Stats | BigIntStats,
	label: string,
): void {
	assertRegularFile(openedVersion, label);
	if (!sameFileVersion(pathVersion, openedVersion)) {
		throw new FileSnapshotChangedError(`${label} changed while it was being opened.`);
	}
}

/** Require the original revision on both the open handle and its current directory entry. */
export function assertStableReadVersion(
	before: Stats | BigIntStats,
	openedAfter: Stats | BigIntStats,
	pathAfter: Stats | BigIntStats | undefined,
	label: string,
): void {
	if (!pathAfter || !sameFileVersion(before, openedAfter) || !sameFileVersion(before, pathAfter)) {
		throw new FileSnapshotChangedError(`${label} changed while it was being read.`);
	}
}

/** Return undefined only for a verified file over budget. A stale observation cannot identify current bytes. */
export function sha256ObservedFileSync(path: string, version: BigIntStats, maxBytes: number): string | undefined {
	validateByteLimit(maxBytes);
	assertRegularFile(version, "Observed file");
	const fd = openSync(path, READ_FLAGS);
	try {
		assertOpenedPathVersion(version, fstatSync(fd, { bigint: true }), "Observed file");
		if (version.size > BigInt(maxBytes)) return undefined;
		const digest = sha256FileRangeSync(fd, 0, Number(version.size), "Observed file ended during hashing.");
		// A vanished path after opening is a stale observation, never evidence of initial absence.
		const after = fstatSync(fd, { bigint: true });
		assertStableReadVersion(
			version,
			after,
			lstatSync(path, { bigint: true, throwIfNoEntry: false }),
			"Observed file",
		);
		return digest;
	} finally {
		try {
			closeSync(fd);
		} catch {
			// Closing a read-only descriptor cannot invalidate an already verified observation.
		}
	}
}

/** Safe regular-file acquisition, including a replacement between lstat and open; callers own read consistency. */
export function withRegularFileDescriptorSync<T>(
	filePath: string,
	label: string,
	read: (fileDescriptor: number, openedVersion: Stats) => T,
	options?: BoundedReadOptions,
): T {
	assertBoundedReadActive(options);
	const pathBefore = lstatSync(filePath);
	// Opening a FIFO can wait forever before fstat is reached. Reject non-files before acquisition.
	assertRegularFile(pathBefore, label);
	const fileDescriptor = openSync(filePath, READ_FLAGS);
	try {
		const openedBefore = fstatSync(fileDescriptor);
		assertOpenedPathVersion(pathBefore, openedBefore, label);
		assertBoundedReadActive(options);
		return read(fileDescriptor, openedBefore);
	} finally {
		closeSync(fileDescriptor);
	}
}

export function withStableFileDescriptorSync<T>(
	filePath: string,
	label: string,
	read: (fileDescriptor: number, openedVersion: Stats) => T,
	options?: BoundedReadOptions,
): T {
	return withRegularFileDescriptorSync(
		filePath,
		label,
		(fileDescriptor, openedBefore) => {
			const result = read(fileDescriptor, openedBefore);
			assertBoundedReadActive(options);
			assertStableReadVersion(openedBefore, fstatSync(fileDescriptor), lstatSync(filePath), label);
			return result;
		},
		options,
	);
}

/** Open a regular non-symlink file stably, optionally requiring pre- and post-open realpaths inside `rootReal`. */
export function openContainedFileSync<T>(
	rootReal: string | undefined,
	filePath: string,
	label: string,
	read: (fd: number, opened: Stats) => T,
): T | undefined {
	const stat = lstatSync(filePath);
	if (
		stat.isSymbolicLink() ||
		!stat.isFile() ||
		(rootReal !== undefined && !pathContains(rootReal, realpathSync(filePath)))
	)
		return undefined;
	return withStableFileDescriptorSync(filePath, label, (fd, openedBefore) => {
		const curReal = realpathSync(filePath);
		const curStat = lstatSync(curReal);
		if (
			openedBefore.dev !== stat.dev ||
			openedBefore.ino !== stat.ino ||
			(rootReal !== undefined && !pathContains(rootReal, curReal)) ||
			curStat.isSymbolicLink() ||
			!curStat.isFile() ||
			curStat.dev !== openedBefore.dev ||
			curStat.ino !== openedBefore.ino
		) {
			throw new FileSnapshotChangedError(`${label} changed while it was being opened.`);
		}
		return read(fd, openedBefore);
	});
}

/** One byte-bound/overflow policy for both synchronous and asynchronous descriptor adapters. */
function* boundedFileChunks(
	maxBytes: number,
): Generator<{ buffer: Buffer; position: number }, Buffer | undefined, number> {
	validateByteLimit(maxBytes);
	const chunks: Buffer[] = [];
	let totalBytes = 0;
	while (totalBytes < maxBytes) {
		const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes - totalBytes));
		const bytesRead = yield { buffer: chunk, position: totalBytes };
		if (bytesRead === 0) return Buffer.concat(chunks, totalBytes);
		chunks.push(chunk.subarray(0, bytesRead));
		totalBytes += bytesRead;
	}
	if ((yield { buffer: Buffer.allocUnsafe(1), position: totalBytes }) > 0) return undefined;
	return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
}

async function readFileHandleBounded(
	fileHandle: FileHandle,
	maxBytes: number,
	options?: BoundedReadOptions,
): Promise<Buffer | undefined> {
	const chunks = boundedFileChunks(maxBytes);
	let next = chunks.next();
	while (!next.done) {
		assertBoundedReadActive(options);
		const { buffer, position } = next.value;
		const { bytesRead } = await fileHandle.read(buffer, 0, buffer.length, position);
		assertBoundedReadActive(options);
		next = chunks.next(bytesRead);
	}
	return next.value;
}

/** Read at most `maxBytes`, then probe one byte so a growing file cannot escape the bound. */
export function readFileDescriptorBoundedSync(
	fileDescriptor: number,
	maxBytes: number,
	options?: BoundedReadOptions,
): Buffer | undefined {
	const chunks = boundedFileChunks(maxBytes);
	let next = chunks.next();
	while (!next.done) {
		assertBoundedReadActive(options);
		const buffer = next.value.buffer;
		next = chunks.next(readSync(fileDescriptor, buffer, 0, buffer.length, null));
	}
	assertBoundedReadActive(options);
	return next.value;
}

/** Bound a stable read by the opened size. Even one additional byte means the snapshot changed. */
export function readBoundedFileSync(
	filePath: string,
	maxBytes: number,
	label: string,
	options?: BoundedReadOptions,
): Buffer {
	validateByteLimit(maxBytes);
	return withStableFileDescriptorSync(
		filePath,
		label,
		(fileDescriptor, before) => {
			if (before.size > maxBytes) throw new BoundedReadError(`${label} exceeds its byte limit.`, "limit");
			const content = readFileDescriptorBoundedSync(fileDescriptor, before.size, options);
			if (!content || content.byteLength !== before.size) {
				throw new FileSnapshotChangedError(`${label} changed while it was being read.`);
			}
			return content;
		},
		options,
	);
}

export function readBoundedTextFileSync(
	filePath: string,
	maxBytes: number,
	label: string,
	options?: BoundedReadOptions,
): string {
	return readBoundedFileSync(filePath, maxBytes, label, options).toString("utf-8");
}

/** Follow symlinks and read a regular file bounded to `maxBytes`; returns undefined for non-files, oversized files, or I/O errors. */
export function readBoundedRegularTextSync(filePath: string, maxBytes = 8192): string | undefined {
	validateByteLimit(maxBytes);
	let fd: number | undefined;
	try {
		const pre = statSync(filePath);
		if (!pre.isFile() || pre.size > maxBytes) return undefined;
		fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		const st = fstatSync(fd);
		if (!st.isFile() || st.size > maxBytes) return undefined;
		const buf = Buffer.allocUnsafe(maxBytes + 1);
		let total = 0;
		while (total <= maxBytes) {
			const n = readSync(fd, buf, total, buf.length - total, null);
			if (n === 0) break;
			total += n;
		}
		if (total > maxBytes) return undefined;
		return buf.subarray(0, total).toString("utf8");
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close errors on a read-only descriptor.
			}
		}
	}
}

/** Only absence at initial lookup is empty; unavailable paths and interrupted reads remain errors. */
export function readOptionalBoundedTextFileSync(filePath: string, maxBytes: number, label: string): string | undefined {
	validateByteLimit(maxBytes);
	try {
		if (!lstatSync(filePath, { throwIfNoEntry: false })) return undefined;
	} catch (error) {
		return ignoreMissing(error);
	}
	return readBoundedTextFileSync(filePath, maxBytes, label);
}

export interface BoundedFilePrefix {
	content: Buffer;
	truncated: boolean;
}

/** Read one stable bounded slice from the beginning or end of a regular file. */
function readFileSliceSync(filePath: string, maxBytes: number, label: string, tail: boolean): BoundedFilePrefix {
	validateByteLimit(maxBytes);
	return withStableFileDescriptorSync(filePath, label, (fileDescriptor, before) => {
		if (!Number.isSafeInteger(before.size) || before.size < 0)
			throw new BoundedReadError(`${label} has an invalid size.`, "limit");
		const expectedBytes = Math.min(before.size, maxBytes);
		const position = tail ? before.size - expectedBytes : 0;
		const content = Buffer.allocUnsafe(expectedBytes);
		let totalBytes = 0;
		while (totalBytes < expectedBytes) {
			const bytesRead = readSync(
				fileDescriptor,
				content,
				totalBytes,
				expectedBytes - totalBytes,
				position + totalBytes,
			);
			if (bytesRead === 0) break;
			totalBytes += bytesRead;
		}
		if (totalBytes !== expectedBytes) {
			throw new FileSnapshotChangedError(`${label} changed while it was being read.`);
		}
		return { content, truncated: before.size > maxBytes };
	});
}

/** Read one stable file prefix without allocating or reading beyond `maxBytes`. */
export function readFilePrefixSync(filePath: string, maxBytes: number, label: string): BoundedFilePrefix {
	return readFileSliceSync(filePath, maxBytes, label, false);
}

/** Read one stable file tail without allocating or reading beyond `maxBytes`. */
export function readFileTailSync(filePath: string, maxBytes: number, label: string): BoundedFilePrefix {
	return readFileSliceSync(filePath, maxBytes, label, true);
}

/**
 * Enumerate a managed directory incrementally. Unlike `readdirSync`, this never allocates an
 * unbounded entry array before the caller can reject a corrupt or hostile directory.
 */
export function readBoundedDirectoryNamesSync(directoryPath: string, maxEntries: number, label: string): string[] {
	if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
		throw new TypeError("Bounded directory reads require a positive safe-integer entry limit.");
	}
	const directory = opendirSync(directoryPath);
	try {
		const names: string[] = [];
		for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
			if (names.length === maxEntries) throw new Error(`${label} exceeds its entry limit.`);
			names.push(entry.name);
		}
		return names;
	} finally {
		directory.closeSync();
	}
}

/** Async counterpart of {@link readBoundedTextFileSync}. */
export function readBoundedFile(
	filePath: string,
	maxBytes: number,
	label: string,
	options?: BoundedReadOptions,
): Promise<Buffer> {
	return readFileSnapshot(filePath, maxBytes, label, "current-path", options);
}

/**
 * Read one immutable publication through its descriptor. Its owner publishes by atomic rename;
 * another publication may replace the pathname while this coherent, bounded snapshot is read.
 */
export function readBoundedPublishedFile(
	filePath: string,
	maxBytes: number,
	label: string,
	options?: BoundedReadOptions,
): Promise<Buffer> {
	return readFileSnapshot(filePath, maxBytes, label, "published-descriptor", options);
}

async function readFileSnapshot(
	filePath: string,
	maxBytes: number,
	label: string,
	consistency: "current-path" | "published-descriptor",
	options?: BoundedReadOptions,
): Promise<Buffer> {
	validateByteLimit(maxBytes);
	assertBoundedReadActive(options);
	const pathBefore = await lstatAsync(filePath);
	assertBoundedReadActive(options);
	// Keep portable path admission: Windows does not implement O_NOFOLLOW.
	// Immutable publication permits replacement by another regular file, not a symlink.
	assertRegularFile(pathBefore, label);
	const fileHandle = await openAsync(filePath, READ_FLAGS);
	try {
		assertBoundedReadActive(options);
		const before = await fileHandle.stat();
		if (consistency === "current-path") assertOpenedPathVersion(pathBefore, before, label);
		else assertRegularFile(before, label);
		if (before.size > maxBytes) throw new BoundedReadError(`${label} exceeds its byte limit.`, "limit");
		const content = await readFileHandleBounded(fileHandle, before.size, options);
		const after = await fileHandle.stat();
		const pathAfter = await lstatAsync(filePath);
		if (consistency === "current-path") {
			assertStableReadVersion(before, after, pathAfter, label);
		} else {
			assertRegularFile(pathAfter, label);
			if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
				// Unlinking an old publication may change ctime; it cannot change the captured bytes.
				throw new FileSnapshotChangedError(`${label} changed while it was being read.`);
			}
		}
		assertBoundedReadActive(options);
		if (!content || content.byteLength !== before.size) {
			throw new FileSnapshotChangedError(`${label} changed while it was being read.`);
		}
		return content;
	} finally {
		await fileHandle.close();
	}
}

export async function readBoundedTextFile(
	filePath: string,
	maxBytes: number,
	label: string,
	options?: BoundedReadOptions,
): Promise<string> {
	return (await readBoundedFile(filePath, maxBytes, label, options)).toString("utf-8");
}
