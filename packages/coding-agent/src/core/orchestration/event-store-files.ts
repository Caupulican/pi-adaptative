/**
 * The orchestration event store's file primitives (`event-store.ts`): signed re-reads of its small state files, the
 * cursor's lenient parse, bounded serialization, and the exact-field check its file records share with the carry file
 * beside a snapshot (`snapshot-carry-file.ts`).
 */

import { lstatSync, opendirSync, type Stats } from "node:fs";
import { ignoreMissing } from "../util/atomic-file.ts";
import { readBoundedTextFileSync } from "../util/bounded-file.ts";
import { isNonNegativeSafeInteger, isRecordObject } from "../util/value-guards.ts";
import { OrchestrationEventStoreError } from "./event-store-errors.ts";

export const MAX_CURSOR_BYTES = 64 * 1024;
/** The widest tail a store may be configured with; one event file is read within the configured tail bound, so within this. */
export const MAX_CONFIGURED_TAIL_BYTES = 16 * 1024 * 1024;

export interface EventCursor {
	version: 1;
	lastOrdinal: number;
	tailBytes?: number;
}

export type SnapshotFileSignature = Pick<Stats, "size" | "mtimeMs" | "ctimeMs">;

export interface SignedRead<T> {
	signature: SnapshotFileSignature & Pick<Stats, "ino">;
	value: T;
}

export function sameSnapshotSignature(left: SnapshotFileSignature, right: SnapshotFileSignature): boolean {
	return left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

/**
 * Re-read a small state file only when its signature changed. The bounded, version-stable read
 * behind `parse` costs five system calls; one lstat answers the common case that nothing changed,
 * which on Windows was the difference between a poll and a stall. The store invalidates the cached
 * read after its own writes, so a rewrite that lands inside one timestamp tick is only ever missed
 * for a foreign writer, and only until the next tick. A missing file yields undefined.
 */
export function readIfChanged<T>(
	filePath: string,
	cached: SignedRead<T> | undefined,
	parse: () => T,
): SignedRead<T> | undefined {
	let stats: Stats;
	try {
		stats = lstatSync(filePath);
	} catch (error) {
		return ignoreMissing(error);
	}
	// The mutable pointer and cursor must also match the inode. An immutable snapshot is bound by its digest.
	if (cached && sameSnapshotSignature(cached.signature, stats) && cached.signature.ino === stats.ino) return cached;
	const { size, mtimeMs, ctimeMs, ino } = stats;
	return { signature: { size, mtimeMs, ctimeMs, ino }, value: parse() };
}

/** Only a malformed derived cursor is disposable. Failure to read any file, including the cursor, is fatal. */
export function readStoreJson(
	filePath: string,
	maxBytes: number,
	kind: "cursor" | "snapshot baseline" | "projection snapshot" | `event ${string}`,
): unknown {
	let content: string | undefined;
	try {
		content = readBoundedTextFileSync(filePath, maxBytes, `Orchestration ${kind}`);
		return JSON.parse(content);
	} catch (error) {
		if (kind === "cursor" && content !== undefined) return undefined;
		const operation = kind === "cursor" ? "read" : "parse";
		throw new OrchestrationEventStoreError(
			`Failed to ${operation} orchestration ${kind}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function parseCursor(filePath: string): EventCursor | undefined {
	const parsed = readStoreJson(filePath, MAX_CURSOR_BYTES, "cursor");
	if (!isRecordObject(parsed) || parsed.version !== 1 || !isNonNegativeSafeInteger(parsed.lastOrdinal))
		return undefined;
	if (parsed.tailBytes !== undefined && !isNonNegativeSafeInteger(parsed.tailBytes)) return undefined;
	return {
		version: 1,
		lastOrdinal: parsed.lastOrdinal,
		...(parsed.tailBytes !== undefined ? { tailBytes: parsed.tailBytes } : {}),
	};
}

function serialize(value: unknown): string {
	return `${JSON.stringify(value, null, "\t")}\n`;
}

function serializeCompact(value: unknown): string {
	return `${JSON.stringify(value)}\n`;
}

export function serializeBounded(
	value: unknown,
	maxBytes: number,
	label: string,
	oversizedMessage = `${label} exceeds its byte limit.`,
): string {
	const serialized = serialize(value);
	if (Buffer.byteLength(serialized, "utf-8") > maxBytes) {
		throw new OrchestrationEventStoreError(oversizedMessage);
	}
	return serialized;
}

export function serializeCompactBounded(value: unknown, maxBytes: number, label: string): string {
	const serialized = serializeCompact(value);
	if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
		throw new OrchestrationEventStoreError(`${label} exceeds its byte limit.`);
	}
	return serialized;
}

export function hasExactFields(record: Record<string, unknown>, fields: readonly string[]): boolean {
	const actualFields = Object.keys(record);
	return actualFields.length === fields.length && fields.every((field) => Object.hasOwn(record, field));
}

/**
 * Visits each entry name of `dir`, read one entry at a time with no entry bound, so a cleanup reaches what is past a
 * reader's bound; `visit` may remove the entry it is given. A missing directory has no entries.
 */
export function forEachDirectoryEntrySync(dir: string, visit: (name: string) => void): void {
	let directory: ReturnType<typeof opendirSync>;
	try {
		directory = opendirSync(dir);
	} catch (error) {
		ignoreMissing(error);
		return;
	}
	try {
		for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) visit(entry.name);
	} finally {
		directory.closeSync();
	}
}
