/**
 * Appends JSON records to a JSONL file under byte and record limits, rotating to the newest tail under an exclusive lock.
 */
import { appendFileSync, chmodSync, promises as fsPromises, type Stats, statSync } from "node:fs";
import {
	ignoreMissing,
	statIfPresentSync,
	withFileLock,
	withFileLockSync,
	writeFileAtomic,
	writeFileAtomicSync,
} from "./atomic-file.ts";
import { readBoundedTextFile, readBoundedTextFileSync, sameFileVersion } from "./bounded-file.ts";

export interface BoundedJsonlLimits {
	maxBytes: number;
	targetBytes: number;
	maxRecords: number;
	fileMode?: number;
	lockRetries?: number;
}

const MAX_CACHED_FILES = 128;

interface JsonlFileState {
	stats: Stats;
	recordCount: number;
}

const fileStates = new Map<string, JsonlFileState>();

function rememberFileState(filePath: string, stats: Stats, recordCount: number): void {
	fileStates.delete(filePath);
	fileStates.set(filePath, { stats, recordCount });
	while (fileStates.size > MAX_CACHED_FILES) {
		const oldest = fileStates.keys().next().value;
		if (oldest === undefined) break;
		fileStates.delete(oldest);
	}
}

function recordCount(content: string): number {
	let count = 0;
	for (const line of content.split("\n")) {
		if (line.trim().length > 0) count++;
	}
	return count;
}

function prepareRecord(value: unknown, limits: BoundedJsonlLimits) {
	if (
		!Number.isSafeInteger(limits.maxBytes) ||
		!Number.isSafeInteger(limits.targetBytes) ||
		!Number.isSafeInteger(limits.maxRecords) ||
		limits.maxBytes <= 0 ||
		limits.targetBytes <= 0 ||
		limits.targetBytes > limits.maxBytes ||
		limits.maxRecords <= 0
	) {
		throw new TypeError("Bounded JSONL limits require positive integers and targetBytes <= maxBytes.");
	}
	const encoded = JSON.stringify(value);
	if (encoded === undefined) throw new TypeError("Bounded JSONL records must be JSON-serializable values.");
	const line = `${encoded}\n`;
	const bytes = Buffer.byteLength(line);
	if (bytes > limits.maxBytes) throw new Error("Bounded JSONL record exceeds maxBytes.");
	return { line, bytes };
}

function retainedContent(content: string, limits: BoundedJsonlLimits) {
	const lines = content.split("\n").filter((line) => line.trim().length > 0);
	const retained: string[] = [];
	let retainedBytes = 0;
	for (let index = lines.length - 1; index >= 0 && retained.length < limits.maxRecords; index--) {
		const line = lines[index]!;
		const lineBytes = Buffer.byteLength(line, "utf-8") + 1;
		if (lineBytes > limits.maxBytes) continue;
		if (retained.length > 0 && retainedBytes + lineBytes > limits.targetBytes) break;
		retained.push(line);
		retainedBytes += lineBytes;
		if (retainedBytes >= limits.targetBytes) break;
	}
	retained.reverse();
	return { data: `${retained.join("\n")}\n`, count: retained.length, append: false };
}

/** Called under the file lock. Only a version-matched, appendable tail can skip the read. */
function planAppend(
	filePath: string,
	before: Stats | undefined,
	limits: BoundedJsonlLimits,
	{ line, bytes }: ReturnType<typeof prepareRecord>,
) {
	const cached = fileStates.get(filePath);
	// Invalidate until the post-write stat commits the new count, including on I/O failure.
	fileStates.delete(filePath);
	const replace = !before || before.size > limits.maxBytes;
	const mode =
		!replace &&
		limits.fileMode !== undefined &&
		process.platform !== "win32" &&
		(before.mode & 0o777) !== limits.fileMode
			? limits.fileMode
			: undefined;
	const known = before && cached && sameFileVersion(cached.stats, before) ? cached.recordCount : undefined;
	const fits = (count: number, separator: number) =>
		(before?.size ?? 0) + bytes + separator <= limits.maxBytes && count < limits.maxRecords;
	return {
		mode,
		read: !replace && (known === undefined || !fits(known, 0)),
		write(content: string) {
			if (replace) return { data: line, append: false, count: 1 };
			const count = known ?? recordCount(content);
			const separator = content && !content.endsWith("\n") ? "\n" : "";
			const data = separator + line;
			return fits(count, separator.length)
				? { data, append: true, count: count + 1 }
				: retainedContent(content + data, limits);
		},
	};
}

/** Append one JSON record and rotate to the newest low-water tail under one exclusive lock. */
export function appendBoundedJsonLineSync(filePath: string, value: unknown, limits: BoundedJsonlLimits): void {
	const record = prepareRecord(value, limits);
	withFileLockSync(
		filePath,
		() => {
			const plan = planAppend(filePath, statIfPresentSync(filePath), limits, record);
			if (plan.mode !== undefined) chmodSync(filePath, plan.mode);
			const write = plan.write(
				plan.read ? readBoundedTextFileSync(filePath, limits.maxBytes, "Bounded JSONL file") : "",
			);
			if (write.append) appendFileSync(filePath, write.data, "utf-8");
			else writeFileAtomicSync(filePath, write.data, { mode: limits.fileMode });
			rememberFileState(filePath, statSync(filePath), write.count);
		},
		{ retries: limits.lockRetries },
	);
}

/** Async counterpart of {@link appendBoundedJsonLineSync}. */
export async function appendBoundedJsonLine(
	filePath: string,
	value: unknown,
	limits: BoundedJsonlLimits,
): Promise<void> {
	const record = prepareRecord(value, limits);
	// The file lock already queues same-path writers in invocation order.
	await withFileLock(
		filePath,
		async () => {
			const plan = planAppend(filePath, await fsPromises.stat(filePath).catch(ignoreMissing), limits, record);
			if (plan.mode !== undefined) await fsPromises.chmod(filePath, plan.mode);
			const write = plan.write(
				plan.read ? await readBoundedTextFile(filePath, limits.maxBytes, "Bounded JSONL file") : "",
			);
			if (write.append) await fsPromises.appendFile(filePath, write.data, "utf-8");
			else await writeFileAtomic(filePath, write.data, { mode: limits.fileMode });
			rememberFileState(filePath, await fsPromises.stat(filePath), write.count);
		},
		{ retries: limits.lockRetries },
	);
}
