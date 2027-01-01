/** Materializes bounded, private Node dependencies for explicitly isolated worker lanes. */
import { createHash } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	opendirSync,
	openSync,
	readlinkSync,
	readSync,
	realpathSync,
	rmdirSync,
	symlinkSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { copyFile, readFile, statfs, unlink } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import { pathContains } from "../../kernel/utils/paths.ts";
import { ignoreMissing, writeFileAtomic } from "../util/atomic-file.ts";
import type { WorktreeSyncEngineDeps } from "./git-engine.ts";

const MAX_ENTRIES = 100_000;
const MAX_BYTES = 1024 * 1024 * 1024;
const DISK_RESERVE = 512 * 1024 * 1024;
const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

interface SnapshotEntry {
	path: string;
	kind: "directory" | "file" | "link";
	identity: string;
	version?: string;
	target?: string;
}

export interface WorkerDependencySnapshot {
	mode: "snapshot";
	complete: boolean;
	worktreeIdentity: string;
	entries: SnapshotEntry[];
}

/** Reserves an unbound lane before provisioning runs outside the repository lifecycle lock. */
export async function reserveWorkerDependencySnapshot(destination: string, receiptFile: string): Promise<void> {
	const worktree = lstatSync(destination, { bigint: true });
	if (!worktree.isDirectory()) throw new Error("Worker worktree is missing or replaced");
	await writeFileAtomic(
		receiptFile,
		JSON.stringify({
			mode: "snapshot",
			complete: false,
			worktreeIdentity: dependencyEntryIdentity(worktree),
			entries: [],
		} satisfies WorkerDependencySnapshot),
	);
}

export function dependencyEntryIdentity(entry: BigIntStats): string {
	return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
}

/** Releases only an untouched reservation belonging to this exact empty worktree. */
export async function clearEmptyWorkerDependencyReservation(destination: string, receiptFile: string): Promise<void> {
	const raw = await readFile(receiptFile, "utf8").catch(ignoreMissing);
	if (raw === undefined) return;
	const receipt = JSON.parse(raw) as WorkerDependencySnapshot;
	if (
		receipt.mode !== "snapshot" ||
		receipt.complete !== false ||
		!Array.isArray(receipt.entries) ||
		receipt.entries.length
	)
		return;
	const worktree = lstatSync(destination, { bigint: true, throwIfNoEntry: false });
	if (
		worktree?.isDirectory() &&
		dependencyEntryIdentity(worktree) === receipt.worktreeIdentity &&
		!lstatSync(join(destination, "node_modules"), { throwIfNoEntry: false })
	)
		await unlink(receiptFile);
}

function version(entry: BigIntStats): string {
	return `${dependencyEntryIdentity(entry)}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}:${entry.mode}`;
}

interface SourceEntry {
	path: string;
	stat: BigIntStats;
	target?: string;
	children?: SourceEntry[];
}

async function snapshotSources(source: string, signal?: AbortSignal): Promise<{ tree: SourceEntry; bytes: number }> {
	const root = realpathSync(source);
	let entries = 0;
	let bytes = 0;
	const visit = async (parent: number, name: string, path: string, depth: number): Promise<SourceEntry> => {
		signal?.throwIfAborted();
		if (++entries > MAX_ENTRIES || depth > 64) throw new Error("Worker dependencies exceed the entry or depth limit");
		if (entries % 256 === 0) {
			await setImmediate();
			signal?.throwIfAborted();
		}
		const anchored = join(`/proc/self/fd/${parent}`, name);
		const stat = lstatSync(anchored, { bigint: true });
		const entry: SourceEntry = { path, stat };
		if (depth === 0 && !stat.isDirectory()) throw new Error("node_modules must be a real directory");
		if (stat.isDirectory()) {
			const directory = openSync(anchored, DIRECTORY_FLAGS);
			try {
				if (dependencyEntryIdentity(fstatSync(directory, { bigint: true })) !== dependencyEntryIdentity(stat))
					throw new Error(`Worker dependency directory was replaced: ${path}`);
				entry.children = [];
				const listing = opendirSync(`/proc/self/fd/${directory}`);
				try {
					for (let child = listing.readSync(); child; child = listing.readSync())
						entry.children.push(await visit(directory, child.name, join(path, child.name), depth + 1));
				} finally {
					listing.closeSync();
				}
			} finally {
				closeSync(directory);
			}
		} else if (stat.isFile()) {
			bytes += Number(stat.size);
			if (bytes > MAX_BYTES) throw new Error("Worker dependencies exceed 1 GiB");
		} else if (stat.isSymbolicLink()) {
			const target = realpathSync(anchored);
			const offset = relative(root, target);
			if (!pathContains(root, target) || !offset || offset.split(sep).includes(".git"))
				throw new Error(`Worker dependency points outside permitted repository files: ${path}`);
			entry.target = offset;
		} else throw new Error(`Unsupported worker dependency entry: ${path}`);
		return entry;
	};
	const directory = openSync(root, DIRECTORY_FLAGS);
	try {
		return { tree: await visit(directory, "node_modules", "node_modules", 0), bytes };
	} finally {
		closeSync(directory);
	}
}

async function validateSources(tree: SourceEntry, parent: number, signal?: AbortSignal): Promise<void> {
	let checked = 0;
	const visit = async (entry: SourceEntry, directory: number): Promise<void> => {
		signal?.throwIfAborted();
		if (++checked % 256 === 0) {
			await setImmediate();
			signal?.throwIfAborted();
		}
		const path = join(`/proc/self/fd/${directory}`, entry.path.split(sep).at(-1)!);
		if (version(lstatSync(path, { bigint: true })) !== version(entry.stat))
			throw new Error(`Worker dependency changed during capture: ${entry.path}`);
		if (entry.children) {
			const opened = openSync(path, DIRECTORY_FLAGS);
			try {
				if (version(fstatSync(opened, { bigint: true })) !== version(entry.stat))
					throw new Error(`Worker dependency directory was replaced: ${entry.path}`);
				for (const child of entry.children) await visit(child, opened);
			} finally {
				closeSync(opened);
			}
		}
	};
	await visit(tree, parent);
}

async function settleCopies(pending: Promise<void>[]): Promise<void> {
	const results = await Promise.allSettled(pending.splice(0));
	for (const result of results) if (result.status === "rejected") throw result.reason;
}

// Keep a single chunk as its own exact fingerprint so small copies can use the bytes already read.
async function fingerprintFile(file: number, expected: BigIntStats, signal?: AbortSignal): Promise<string | Buffer> {
	if (version(fstatSync(file, { bigint: true })) !== version(expected))
		throw new Error("Worker dependency changed before fingerprinting");
	const size = Number(expected.size);
	const bytes = Buffer.allocUnsafe(Math.min(size, 64 * 1024));
	const digest = size > bytes.length ? createHash("sha256") : undefined;
	for (let offset = 0; offset < size; ) {
		signal?.throwIfAborted();
		const length = Math.min(bytes.length, size - offset);
		for (let filled = 0; filled < length; ) {
			signal?.throwIfAborted();
			const remaining = length - filled;
			const read = readSync(file, bytes, filled, remaining, offset + filled);
			if (!Number.isSafeInteger(read) || read <= 0 || read > remaining)
				throw new Error("Worker dependency size changed while fingerprinting");
			filled += read;
		}
		digest?.update(bytes.subarray(0, length));
		offset += length;
		if (offset % (8 * 1024 * 1024) === 0) {
			await setImmediate();
			signal?.throwIfAborted();
		}
	}
	if (version(fstatSync(file, { bigint: true })) !== version(expected))
		throw new Error("Worker dependency changed while fingerprinting");
	return digest?.digest("hex") ?? bytes;
}

function writeAllSync(file: number, bytes: Buffer): void {
	for (let offset = 0; offset < bytes.length; ) {
		const remaining = bytes.length - offset;
		const written = writeSync(file, bytes, offset, remaining, offset);
		if (!Number.isSafeInteger(written) || written <= 0 || written > remaining)
			throw new Error("Incomplete worker dependency write");
		offset += written;
	}
}

async function verifyCopy(copied: number, expected: BigIntStats, fingerprint: string | Buffer): Promise<BigIntStats> {
	const completed = fstatSync(copied, { bigint: true });
	if (completed.size !== expected.size || completed.nlink !== 1n)
		throw new Error("Worker dependency copy size or ownership changed");
	// Finish this proof after cancellation so rollback can distinguish our completed write from an external edit.
	const actual = await fingerprintFile(copied, completed);
	if (
		typeof actual === "string"
			? actual !== fingerprint
			: typeof fingerprint === "string" || !actual.equals(fingerprint)
	)
		throw new Error("Worker dependency copy bytes changed");
	return completed;
}

function relocatedTargetMissing(destination: string, target: string): boolean {
	let ancestor = join(destination, target);
	let missing = false;
	while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
		missing = true;
		const parent = dirname(ancestor);
		if (parent === ancestor) throw new Error("Worker dependency target is missing its checkout");
		ancestor = parent;
	}
	if (!pathContains(realpathSync(destination), realpathSync(ancestor)))
		throw new Error(`Worker dependency target is outside the lane: ${target}`);
	return missing;
}

function missingWorkspaceOutputs(tree: SourceEntry, destination: string): string[] {
	const missing = new Set<string>();
	const visit = (entry: SourceEntry): void => {
		if (entry.target !== undefined && relocatedTargetMissing(destination, entry.target)) {
			if (!missing.has(entry.target) && missing.size === 16)
				throw new Error("Worker dependencies require more than 16 workspace build outputs");
			missing.add(entry.target);
		}
		for (const child of entry.children ?? []) visit(child);
	};
	visit(tree);
	return [...missing];
}

/** Copies only ignored node_modules and never executes package lifecycle scripts. */
export async function snapshotWorkerDependencies(
	deps: WorktreeSyncEngineDeps,
	source: string,
	destination: string,
	receiptFile: string,
	options: { publish?: (commit: () => Promise<void>) => Promise<void> } = {},
): Promise<{ buildRequired: readonly string[] }> {
	// shortcut: use the existing Linux descriptor-anchored cleanup until equivalent platform ownership checks exist.
	if (process.platform !== "linux") throw new Error("Worker dependency snapshots require Linux ownership checks");
	const root = realpathSync(source);
	const worktree = lstatSync(destination, { bigint: true });
	if (!worktree.isDirectory()) throw new Error("Worker worktree is missing or replaced");
	const gitOptions = { cwd: destination, signal: deps.signal, timeout: 15_000, maxBuffer: 16 * 1024 };
	const reserved = await readFile(receiptFile, "utf8").catch(ignoreMissing);
	if (reserved !== undefined) {
		const reservation = JSON.parse(reserved) as WorkerDependencySnapshot;
		if (
			reservation.mode !== "snapshot" ||
			reservation.complete !== false ||
			reservation.worktreeIdentity !== dependencyEntryIdentity(worktree) ||
			!Array.isArray(reservation.entries) ||
			reservation.entries.length
		)
			throw new Error("Worker dependency reservation is no longer an empty owned capture");
	}
	const ignored = await deps.exec("git", ["check-ignore", "--quiet", "--", "node_modules/"], gitOptions);
	if (ignored.code !== 0) throw new Error("node_modules is not ignored in the lane checkout");
	const sources = await snapshotSources(root, deps.signal);
	const disk = await statfs(destination);
	if (disk.bavail * disk.bsize < sources.bytes + DISK_RESERVE)
		throw new Error("Insufficient disk space for private worker dependencies");
	const receipt: WorkerDependencySnapshot = {
		mode: "snapshot",
		complete: false,
		worktreeIdentity: dependencyEntryIdentity(worktree),
		entries: [],
	};
	// An interrupted process leaves an incomplete receipt, so recovery preserves its unclassified files.
	await writeFileAtomic(receiptFile, JSON.stringify(receipt));
	const sourceRoot = openSync(root, DIRECTORY_FLAGS);
	let destinationRoot: number | undefined;
	try {
		destinationRoot = openSync(destination, DIRECTORY_FLAGS);
		if (dependencyEntryIdentity(fstatSync(destinationRoot, { bigint: true })) !== dependencyEntryIdentity(worktree))
			throw new Error("Worker worktree was replaced");
		const record = (entry: SourceEntry, to: string): string => {
			const copied = lstatSync(to, { bigint: true });
			receipt.entries.push({
				path: entry.path,
				kind: copied.isDirectory() ? "directory" : copied.isSymbolicLink() ? "link" : "file",
				identity: dependencyEntryIdentity(copied),
				...(copied.isFile() ? { version: version(copied) } : {}),
				...(copied.isSymbolicLink() ? { target: readlinkSync(to) } : {}),
			});
			return dependencyEntryIdentity(copied);
		};
		let materialized = 0;
		const materialize = async (
			entry: SourceEntry,
			sourceParent: number,
			destinationParent: number,
		): Promise<void> => {
			deps.signal?.throwIfAborted();
			// Tiny files do not yield to the filesystem pool. Bound each run of synchronous writes.
			if (++materialized % 16 === 0) {
				await setImmediate();
				deps.signal?.throwIfAborted();
			}
			const name = entry.path.split(sep).at(-1)!;
			const from = join(`/proc/self/fd/${sourceParent}`, name);
			const to = join(`/proc/self/fd/${destinationParent}`, name);
			if (version(lstatSync(from, { bigint: true })) !== version(entry.stat))
				throw new Error(`Worker dependency changed during capture: ${entry.path}`);
			if (entry.children) {
				const sourceDirectory = openSync(from, DIRECTORY_FLAGS);
				let destinationDirectory: number | undefined;
				try {
					if (version(fstatSync(sourceDirectory, { bigint: true })) !== version(entry.stat))
						throw new Error(`Worker dependency directory was replaced: ${entry.path}`);
					mkdirSync(to, { mode: Number(entry.stat.mode) | 0o700 });
					const created = record(entry, to);
					destinationDirectory = openSync(to, DIRECTORY_FLAGS);
					if (dependencyEntryIdentity(fstatSync(destinationDirectory, { bigint: true })) !== created)
						throw new Error(`Worker dependency directory was replaced: ${entry.path}`);
					const pending: Promise<void>[] = [];
					try {
						for (const child of entry.children) {
							if (child.children) {
								await settleCopies(pending);
								await materialize(child, sourceDirectory, destinationDirectory);
							} else {
								pending.push(materialize(child, sourceDirectory, destinationDirectory));
								if (pending.length === 8) await settleCopies(pending);
							}
						}
					} finally {
						await settleCopies(pending);
					}
					if (version(fstatSync(sourceDirectory, { bigint: true })) !== version(entry.stat))
						throw new Error(`Worker dependency changed during capture: ${entry.path}`);
				} finally {
					if (destinationDirectory !== undefined) closeSync(destinationDirectory);
					closeSync(sourceDirectory);
				}
			} else if (entry.target !== undefined) {
				symlinkSync(relative(dirname(entry.path), entry.target), to);
				record(entry, to);
			} else {
				const original = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW);
				let copied: number | undefined;
				try {
					if (version(fstatSync(original, { bigint: true })) !== version(entry.stat))
						throw new Error(`Worker dependency changed during capture: ${entry.path}`);
					const fingerprint = await fingerprintFile(original, entry.stat, deps.signal);
					deps.signal?.throwIfAborted();
					copied = openSync(
						to,
						constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW,
						0o600,
					);
					const created = fstatSync(copied, { bigint: true });
					const owned: SnapshotEntry = {
						path: entry.path,
						kind: "file",
						identity: dependencyEntryIdentity(created),
						version: version(created),
					};
					receipt.entries.push(owned);
					let copyFailed = false;
					let copyFailure: unknown;
					try {
						if (typeof fingerprint === "string") {
							await copyFile(`/proc/self/fd/${original}`, `/proc/self/fd/${copied}`, constants.COPYFILE_FICLONE);
						} else writeAllSync(copied, fingerprint);
					} catch (error) {
						copyFailed = true;
						copyFailure = error;
					}
					let verified: BigIntStats;
					try {
						if (dependencyEntryIdentity(lstatSync(to, { bigint: true })) !== owned.identity)
							throw new Error(`Worker dependency copy was replaced: ${entry.path}`);
						verified = await verifyCopy(copied, entry.stat, fingerprint);
						if (version(lstatSync(to, { bigint: true })) !== version(verified))
							throw new Error(`Worker dependency copy was changed: ${entry.path}`);
						owned.version = version(verified);
					} catch (verificationError) {
						if (copyFailed)
							throw new AggregateError(
								[copyFailure, verificationError],
								"Worker dependency copy failed before a verified result",
							);
						throw verificationError;
					}
					fchmodSync(copied, Number(entry.stat.mode) & 0o777);
					const completed = fstatSync(copied, { bigint: true });
					if (
						dependencyEntryIdentity(completed) !== owned.identity ||
						completed.size !== verified.size ||
						completed.mtimeNs !== verified.mtimeNs ||
						completed.nlink !== 1n ||
						version(lstatSync(to, { bigint: true })) !== version(completed)
					)
						throw new Error(`Worker dependency copy was changed: ${entry.path}`);
					owned.version = version(completed);
					if (copyFailed) throw copyFailure;
					if (version(fstatSync(original, { bigint: true })) !== version(entry.stat))
						throw new Error(`Worker dependency changed during capture: ${entry.path}`);
					deps.signal?.throwIfAborted();
				} finally {
					if (copied !== undefined) closeSync(copied);
					closeSync(original);
				}
			}
		};
		await materialize(sources.tree, sourceRoot, destinationRoot);
		await validateSources(sources.tree, sourceRoot, deps.signal);
		const buildRequired = missingWorkspaceOutputs(sources.tree, destination);
		const status = await deps.exec("git", ["status", "--porcelain", "--", "node_modules"], gitOptions);
		if (status.code !== 0 || status.stdoutTruncated || status.stdout.trim())
			throw new Error("node_modules is visible in lane Git status");
		await removeSnapshot(destination, receipt, false);
		const commit = async () => {
			deps.signal?.throwIfAborted();
			receipt.complete = true;
			await writeFileAtomic(receiptFile, JSON.stringify(receipt));
		};
		if (options.publish) await options.publish(commit);
		else {
			await commit();
			deps.signal?.throwIfAborted();
		}
		return { buildRequired };
	} catch (error) {
		try {
			await removeSnapshot(destination, receipt);
			await unlink(receiptFile);
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], "Worker dependency snapshot and rollback failed");
		}
		throw error;
	} finally {
		if (destinationRoot !== undefined) closeSync(destinationRoot);
		closeSync(sourceRoot);
	}
}

async function removeSnapshot(
	worktreePath: string,
	receipt: WorkerDependencySnapshot,
	removeEntries = true,
): Promise<void> {
	if (!Array.isArray(receipt.entries) || receipt.entries.length > MAX_ENTRIES)
		throw new Error("Invalid worker dependency snapshot receipt");
	const root = openSync(worktreePath, DIRECTORY_FLAGS);
	try {
		if (dependencyEntryIdentity(fstatSync(root, { bigint: true })) !== receipt.worktreeIdentity)
			throw new Error("Worker worktree was replaced");
		const recorded = new Map<string, SnapshotEntry>();
		for (const entry of receipt.entries) {
			if (
				(entry.path !== "node_modules" && !entry.path.startsWith(`node_modules${sep}`)) ||
				entry.path.split(sep).some((part) => !part || part === "." || part === "..")
			)
				throw new Error("Invalid worker dependency snapshot path");
			if (recorded.has(entry.path)) throw new Error("Duplicate worker dependency snapshot path");
			recorded.set(entry.path, entry);
		}
		let visited = 0;
		const seen = new Set<string>();
		const visit = async (parent: number, name: string, path: string, remove: boolean): Promise<void> => {
			if (++visited % 256 === 0) await setImmediate();
			const entry = recorded.get(path);
			const child = join(`/proc/self/fd/${parent}`, name);
			const stat = lstatSync(child, { bigint: true, throwIfNoEntry: false });
			if (!stat) return;
			if (!entry || dependencyEntryIdentity(stat) !== entry.identity) {
				if (path === "node_modules") throw new Error("Worker dependency root was replaced");
				throw new WorkerDependencyChanges(`Worker dependencies contain an unowned entry: ${path}`);
			}
			seen.add(path);
			if (entry.kind === "directory" && stat.isDirectory()) {
				const directory = openSync(child, DIRECTORY_FLAGS);
				try {
					if (dependencyEntryIdentity(fstatSync(directory, { bigint: true })) !== entry.identity)
						throw new Error(`Worker dependency directory was replaced: ${path}`);
					const listing = opendirSync(`/proc/self/fd/${directory}`);
					try {
						for (let item = listing.readSync(); item; item = listing.readSync())
							await visit(directory, item.name, join(path, item.name), remove);
					} finally {
						listing.closeSync();
					}
					if (remove) {
						if (dependencyEntryIdentity(lstatSync(child, { bigint: true })) !== entry.identity)
							throw new Error(`Worker dependency directory was replaced: ${path}`);
						rmdirSync(child);
					}
				} finally {
					closeSync(directory);
				}
			} else if (
				(entry.kind === "file" && stat.isFile() && version(stat) === entry.version) ||
				(entry.kind === "link" && stat.isSymbolicLink() && readlinkSync(child) === entry.target)
			) {
				if (remove) unlinkSync(child);
			} else throw new WorkerDependencyChanges(`Worker dependency was changed: ${path}`);
		};
		// Validate the complete tree before deleting any copied file.
		await visit(root, "node_modules", "node_modules", false);
		if (removeEntries) await visit(root, "node_modules", "node_modules", true);
		else if (seen.size !== recorded.size) throw new Error("Worker dependency copy is missing recorded entries");
	} finally {
		closeSync(root);
	}
}

/** Changes inside an intact private tree require the same discard decision as dirty Git files. */
export class WorkerDependencyChanges extends Error {}

/** Refuses interrupted captures and preserves additions or modified dependencies. */
export async function unlinkWorkerDependencySnapshot(
	worktreePath: string,
	receipt: WorkerDependencySnapshot,
): Promise<void> {
	if (receipt.complete !== true)
		throw new Error("Worker dependency snapshot was interrupted; preserve the lane for inspection");
	await removeSnapshot(worktreePath, receipt);
}
