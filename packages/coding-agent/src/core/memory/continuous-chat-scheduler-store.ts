import { constants, existsSync } from "node:fs";
import { copyFile, open, rename, rm, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { harnessLog } from "../../kernel/harness-log.ts";
import { sha256File } from "../../kernel/storage/bounded-file.ts";
import { ignoreMissing, isMissingFileError } from "../util/atomic-file.ts";
import { hasOnlyKeys, isPlainRecord } from "../util/value-guards.ts";
import { retryTransientWin32 } from "../util/win32-transient-fs.ts";
import {
	ContinuousChatCorruptError,
	copyDurableAtomic,
	ensureDurableDirectory,
	fsyncDirectory,
	readJsonFile,
	writeDurableAtomic,
} from "./continuous-chat-index.ts";
import { importLegacyQueue, type LegacyQueueEntry } from "./continuous-chat-queue-import.ts";
import { checkpointContinuousChatRecovery } from "./continuous-chat-recovery.ts";
import { ContinuousChatScheduler } from "./continuous-chat-scheduler.ts";
import {
	CONTINUOUS_CHAT_MAX_CONCURRENT_COMPACTIONS,
	CONTINUOUS_CHAT_TOP_LEVEL,
	type ContinuousChatWorkItem,
} from "./continuous-chat-work-queue.ts";

const SQLITE_MARKER = `${JSON.stringify({ schemaVersion: 3, storage: "sqlite" })}\n`;

/** Queue marker is small. A large file can only be a legacy queue, and is parsed as a bounded stream. */
async function authority(path: string, signal?: AbortSignal): Promise<"absent" | "legacy" | "sqlite"> {
	signal?.throwIfAborted();
	const metadata = await stat(path).catch(ignoreMissing);
	signal?.throwIfAborted();
	if (!metadata) return "absent";
	if (metadata.size > 4096) return "legacy";
	const value = await readJsonFile(path, "queue authority", { signal });
	if (value === undefined) throw new ContinuousChatCorruptError(path, "Queue authority disappeared while reading");
	if (isPlainRecord(value) && value.schemaVersion === 3) {
		if (!hasOnlyKeys(value, ["schemaVersion", "storage"]) || value.storage !== "sqlite")
			throw new ContinuousChatCorruptError(path, "Invalid queue authority marker");
		return "sqlite";
	}
	return "legacy";
}

function closePreservingError(store: ContinuousChatScheduler, error: unknown, label: string): never {
	try {
		store.close();
	} catch (cleanup) {
		throw new AggregateError([error, cleanup], `${label} and cleanup failed`);
	}
	throw error;
}

/** A published queue never needs its provisional copy. A Windows sharing lock may outlive this activation. */
async function discardPublishedSource(provisional: string): Promise<void> {
	if (process.platform !== "win32" || !existsSync(provisional)) return;
	try {
		await unlink(provisional);
	} catch (error) {
		if (!isMissingFileError(error))
			harnessLog.warn("memory", "chat scheduler source cleanup deferred to next open", {
				reason: error instanceof Error ? error.message : String(error),
			});
	}
}

/** Called only under the chat writer lease and lock. Provisional state is never a read fallback. */
export async function openContinuousChatScheduler(
	queuePath: string,
	published: number,
	nodeExists: (item: ContinuousChatWorkItem) => Promise<boolean>,
	signal?: AbortSignal,
): Promise<ContinuousChatScheduler> {
	const root = dirname(queuePath),
		databasePath = join(root, "queue.sqlite"),
		provisional = join(root, "queue.migrating.sqlite");
	const mode = await authority(queuePath, signal);
	signal?.throwIfAborted();
	if (mode === "sqlite" || existsSync(databasePath)) {
		const store = ContinuousChatScheduler.open(databasePath, false);
		try {
			const snapshot = store.snapshot();
			if (snapshot.totalMessages > published)
				throw new ContinuousChatCorruptError(databasePath, "Scheduler is ahead of the log");
			if (mode === "legacy" && (await sha256File(queuePath, signal)) !== snapshot.sourceDigest)
				throw new ContinuousChatCorruptError(queuePath, "Legacy authority disagrees with migrated scheduler");
			signal?.throwIfAborted();
			if (mode !== "sqlite") await writeDurableAtomic(queuePath, SQLITE_MARKER);
			await discardPublishedSource(provisional);
			signal?.throwIfAborted();
			return store;
		} catch (error) {
			closePreservingError(store, error, "Opening existing chat scheduler");
		}
	}
	await ensureDurableDirectory(root);
	signal?.throwIfAborted();
	for (const suffix of ["", "-wal", "-shm"]) {
		await retryTransientWin32(() => rm(`${provisional}${suffix}`, { force: true }), { signal });
	}
	signal?.throwIfAborted();
	const store = ContinuousChatScheduler.open(provisional, true);
	try {
		store.beginImport();
		if (mode === "legacy") {
			const digest = await sha256File(queuePath, signal);
			let batch: LegacyQueueEntry[] = [];
			let sequence = 0;
			let running = 0;
			let firstPendingLeaf = Number.POSITIVE_INFINITY;
			const flush = (): void => {
				store.importBatch(batch, sequence);
				sequence += batch.length;
				batch = [];
			};
			const header = await importLegacyQueue(
				queuePath,
				(entry) => {
					if (entry.list !== "halfBuilt" && entry.item.level === 0)
						firstPendingLeaf = Math.min(firstPendingLeaf, entry.item.ordinal);
					if (entry.list === "running" && ++running > CONTINUOUS_CHAT_MAX_CONCURRENT_COMPACTIONS)
						throw new ContinuousChatCorruptError(queuePath, "Too many legacy claims");
					batch.push(entry);
					if (batch.length === 256) flush();
				},
				signal,
			);
			flush();
			if (header.totalMessages > published)
				throw new ContinuousChatCorruptError(queuePath, "Legacy queue exceeds log");
			let visited = 0;
			for (const item of store.importCoordinates(true)) {
				await checkpointContinuousChatRecovery(signal, visited++);
				if (!(await nodeExists(item)))
					throw new ContinuousChatCorruptError(queuePath, "Legacy half-built node is absent");
			}
			signal?.throwIfAborted();
			store.finishImport(header, sequence, digest);
			if (store.snapshot().builtLeafPrefix !== Math.min(header.nextLeaf, firstPendingLeaf))
				throw new ContinuousChatCorruptError(queuePath, "Migration changed the causal prefix");
			if ((await sha256File(queuePath, signal)) !== digest)
				throw new ContinuousChatCorruptError(queuePath, "Legacy queue changed during migration");
			const backup = join(root, `queue.legacy.${digest}.json`);
			try {
				await copyFile(queuePath, backup, constants.COPYFILE_EXCL);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			if ((await sha256File(backup, signal)) !== digest)
				throw new ContinuousChatCorruptError(backup, "Legacy queue backup conflicts");
			const handle = await open(backup, "r+");
			try {
				await handle.sync();
			} finally {
				await handle.close();
			}
		} else {
			store.initialize(published);
			let batch: ContinuousChatWorkItem[] = [];
			for (let ordinal = 0; ordinal < published; ordinal++) {
				await checkpointContinuousChatRecovery(signal, ordinal);
				const item = { level: 0, ordinal };
				if (!(await nodeExists(item))) batch.push(item);
				else {
					let node = item;
					while (node.level < CONTINUOUS_CHAT_TOP_LEVEL) {
						const sibling = {
							level: node.level,
							ordinal: node.ordinal % 2 === 0 ? node.ordinal + 1 : node.ordinal - 1,
						};
						if (!(await nodeExists(sibling))) break;
						const parent = { level: node.level + 1, ordinal: Math.floor(node.ordinal / 2) };
						if (!(await nodeExists(parent))) {
							batch.push(parent);
							break;
						}
						node = parent;
					}
				}
				if (batch.length === 256) {
					store.enqueue(batch);
					batch = [];
				}
			}
			store.enqueue(batch);
		}
		signal?.throwIfAborted();
		store.prepareMigrationMove();
		store.close();
		// Windows can keep refusing DELETE access to the SQLite file even after strict close.
		// Only promote bytes from the checkpointed, closed database, through a file SQLite has never held.
		if (process.platform === "win32") await copyDurableAtomic(provisional, databasePath, signal);
		else {
			signal?.throwIfAborted();
			await rename(provisional, databasePath);
			await fsyncDirectory(root);
		}
		// After publication, finish the authority marker before observing cancellation.
		await writeDurableAtomic(queuePath, SQLITE_MARKER);
		await discardPublishedSource(provisional);
		signal?.throwIfAborted();
		harnessLog.info("memory", "chat scheduler database published", { from: mode, messages: published });
		return ContinuousChatScheduler.open(databasePath, false);
	} catch (error) {
		closePreservingError(store, error, "Migrating chat scheduler");
	}
}
