/** Reclaims old image blobs after a complete reference census under the continuous-chat writer lock. */

import { lstat, opendir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { isSha256Hex } from "../util/value-guards.ts";
import { parseContinuousChatRecord } from "./continuous-chat-contracts.ts";
import { listContinuousChatSegments, recoverContinuousChatJournal } from "./continuous-chat-journal.ts";

const IMAGE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_JOURNAL_BYTES = 64 * 1024 * 1024;

/** The caller owns the reconciled project writer lease for the entire sweep. */
export async function pruneOrphanedChatImagesLocked(
	imagesDir: string,
	mainDir: string,
	nextId: number,
	signal?: AbortSignal,
): Promise<void> {
	try {
		if (!(await lstat(imagesDir)).isDirectory()) return;
		const now = Date.now();
		const candidates = new Map<string, number>();
		let scanned = 0;
		for await (const entry of await opendir(imagesDir)) {
			signal?.throwIfAborted();
			// shortcut: examine the first 4,096 entries, add a persistent scan cursor for larger directories.
			if (++scanned > 4_096) break;
			if (!entry.isFile() || !isSha256Hex(entry.name)) continue;
			const value = await lstat(join(imagesDir, entry.name));
			if (value.isFile() && now - value.mtimeMs > IMAGE_MAX_AGE_MS) candidates.set(entry.name, value.mtimeMs);
		}
		if (candidates.size === 0) return;

		// shortcut: skip large or ambiguous reference sets, add a durable image reference index before raising the scan bound.
		let id = 0;
		let bytes = 0;
		const entries = await listContinuousChatSegments(mainDir);
		if (entries.length > 512) return;
		for (const entry of entries) {
			const path = join(mainDir, entry);
			const stat = await lstat(path);
			bytes += stat.size;
			if (!stat.isFile() || bytes > MAX_JOURNAL_BYTES) return;
			const scanned = await recoverContinuousChatJournal(
				path,
				0,
				(line) => {
					const record = parseContinuousChatRecord(JSON.parse(line.text) as unknown);
					if (record?.id !== id++) throw new Error("Incomplete continuous-chat image references");
					for (const image of record.images ?? []) candidates.delete(image.digest);
				},
				signal,
				{ readOnly: true },
			);
			if (scanned.bytes !== stat.size) return;
			if (candidates.size === 0) return;
		}
		if (id !== nextId) return;
		let removed = 0;
		for (const [digest, mtimeMs] of candidates) {
			signal?.throwIfAborted();
			const path = join(imagesDir, digest);
			const current = await lstat(path);
			if (!current.isFile() || current.mtimeMs !== mtimeMs) continue;
			await unlink(path);
			if (++removed >= 24) break;
		}
	} catch {
		signal?.throwIfAborted();
		// Retain candidates on unreadable, noncanonical or incomplete evidence.
	}
}
