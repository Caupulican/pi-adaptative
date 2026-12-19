/**
 * Process-matrix on-disk store: one file per process (`state/process-matrix/<entryId>.json`),
 * durable across restarts and crashes (see `agent-paths.ts` -- this is machine state, not
 * transient `work/`).
 *
 * Each entry is owned by the process it describes: a master writes and heartbeats its OWN entry,
 * a worker self-registers and heartbeats its OWN entry (see `runtime.ts`'s module doc for the one
 * sanctioned, ask-gated exception during orphan adoption/cleanup). A missing or corrupt entry file
 * reads as absent -- never an error -- matching `worktree-sync/store.ts`'s store doctrine.
 */

import { promises as fsPromises, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isOwnerStartTimeField } from "../../kernel/reliability/owner-identity.ts";
import { isPositiveSafePid } from "../../kernel/reliability/process-tree.ts";
import { isAgentIdentity } from "../orchestration/agent-resume.ts";
import { stateFile } from "../storage/agent-paths.ts";
import { withFileLock, withFileLockSync, writeFileAtomic, writeFileAtomicSync } from "../util/atomic-file.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import type { ProcessMatrixEntry, ProcessRole, ProcessStatus } from "./codes.ts";

function isProcessStatus(value: unknown): value is ProcessStatus {
	return (
		value === "running" ||
		value === "winding_down" ||
		value === "resumable" ||
		value === "adopted" ||
		value === "closed"
	);
}

function isOptionalString(value: unknown, maxLength: number): boolean {
	return value === undefined || (typeof value === "string" && value.length <= maxLength);
}

function isTimestamp(value: unknown): value is string {
	return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export function processMatrixDir(agentDir: string): string {
	return stateFile(agentDir, "process-matrix");
}

export function entryPath(agentDir: string, entryId: string): string {
	if (/[\\/]/u.test(entryId)) throw new TypeError("Process-matrix ids must name a single file.");
	return join(processMatrixDir(agentDir), `${entryId}.json`);
}

/** Stable entry identity: one entry per (role, sessionId) pair. */
export function buildEntryId(role: ProcessRole, sessionId: string): string {
	return `${role}-${sessionId}`;
}

/**
 * The one reader of a persisted entry: every read path (lists, reads and the compare-and-swap writers' own re-reads)
 * goes through it, so the value a caller holds and the value a fenced write compares against have the same shape.
 * An entry written before the shared owner shape stored its start time as `processStartTime`; it is read into
 * `startTime` (an entry carrying both keeps `startTime`) and the legacy key is dropped, so the next write of the entry
 * carries only the current shape.
 */
function parseProcessMatrixEntry(raw: string, entryId: string): ProcessMatrixEntry | undefined {
	const value: unknown = JSON.parse(raw);
	if (!isPlainRecord(value) || value.entryId !== entryId) return undefined;
	if (!("processStartTime" in value)) return isProcessMatrixEntry(value) ? value : undefined;
	const { processStartTime, ...current } = value;
	if (!isOwnerStartTimeField(processStartTime)) return undefined;
	const entry =
		current.startTime === undefined && processStartTime !== undefined
			? { ...current, startTime: processStartTime }
			: current;
	return isProcessMatrixEntry(entry) ? entry : undefined;
}

function isProcessMatrixEntry(value: unknown): value is ProcessMatrixEntry {
	if (!isPlainRecord(value) || !isAgentIdentity(value.agent) || (value.role !== "master" && value.role !== "worker"))
		return false;
	const sessionId = value.agent.resumeContext.sessionId;
	if (
		value.resumable !== undefined &&
		(!isPlainRecord(value.resumable) ||
			!isAgentIdentity(value.resumable.agent) ||
			!isDeepStrictEqual(value.resumable.agent, value.agent) ||
			!isProcessStatus(value.resumable.lastCode) ||
			!isOptionalString(value.resumable.taskRef, 512) ||
			!isOptionalString(value.resumable.taskSummary, 2_000))
	)
		return false;
	if (
		value.terminal !== undefined &&
		(!isPlainRecord(value.terminal) ||
			!(value.terminal.code === null || Number.isSafeInteger(value.terminal.code)) ||
			!(
				value.terminal.signal === null ||
				(typeof value.terminal.signal === "string" && value.terminal.signal.length <= 100)
			) ||
			!isTimestamp(value.terminal.observedAt) ||
			!(value.terminal.notificationDeliveredAt === undefined || isTimestamp(value.terminal.notificationDeliveredAt)))
	)
		return false;
	if (value.terminal !== undefined && value.status !== "closed") return false;
	if (value.status === "resumable" && value.resumable === undefined) return false;
	return (
		value.entryId === buildEntryId(value.role, sessionId) &&
		isPositiveSafePid(value.pid) &&
		typeof value.hostname === "string" &&
		value.hostname.length <= 255 &&
		isOptionalString(value.machineId, 255) &&
		isOwnerStartTimeField(value.startTime) &&
		isTimestamp(value.startedAt) &&
		isTimestamp(value.heartbeatAt) &&
		isProcessStatus(value.status) &&
		(value.parentPid === undefined || isPositiveSafePid(value.parentPid)) &&
		isOptionalString(value.parentSessionId, 512) &&
		isOptionalString(value.taskRef, 512) &&
		isOptionalString(value.taskSummary, 2_000)
	);
}

export async function readEntry(agentDir: string, entryId: string): Promise<ProcessMatrixEntry | undefined> {
	try {
		return parseProcessMatrixEntry(await fsPromises.readFile(entryPath(agentDir, entryId), "utf-8"), entryId);
	} catch {
		return undefined;
	}
}

export function readEntrySync(agentDir: string, entryId: string): ProcessMatrixEntry | undefined {
	try {
		return parseProcessMatrixEntry(readFileSync(entryPath(agentDir, entryId), "utf-8"), entryId);
	} catch {
		return undefined;
	}
}

export async function listEntries(agentDir: string): Promise<ProcessMatrixEntry[]> {
	let names: string[];
	try {
		names = await fsPromises.readdir(processMatrixDir(agentDir));
	} catch {
		return [];
	}
	const entries: ProcessMatrixEntry[] = [];
	for (const name of names.sort()) {
		if (!name.endsWith(".json")) continue;
		const entry = await readEntry(agentDir, name.slice(0, -5));
		if (entry) entries.push(entry);
	}
	return entries;
}

function serialize(entry: ProcessMatrixEntry): string {
	return `${JSON.stringify(entry, null, "\t")}\n`;
}

function assertReplacement(entryId: string, next: ProcessMatrixEntry): void {
	if (next.entryId !== entryId) throw new TypeError("Process-matrix replacement must keep its entry id.");
}

/** Only registration omits the expected field. An explicit undefined requires an absent entry. */
async function changeEntry(
	agentDir: string,
	entryId: string,
	change:
		| { next: ProcessMatrixEntry; expected?: ProcessMatrixEntry | undefined }
		| { remove: true; expected: ProcessMatrixEntry },
): Promise<boolean> {
	if ("next" in change) assertReplacement(entryId, change.next);
	const path = entryPath(agentDir, entryId);
	return withFileLock(path, async () => {
		if ("expected" in change && !isDeepStrictEqual(await readEntry(agentDir, entryId), change.expected)) return false;
		if ("remove" in change) await fsPromises.rm(path, { force: true });
		else await writeFileAtomic(path, serialize(change.next));
		return true;
	});
}

export async function writeEntry(agentDir: string, entry: ProcessMatrixEntry): Promise<void> {
	await changeEntry(agentDir, entry.entryId, { next: entry });
}

export function writeEntryIfUnchanged(
	agentDir: string,
	entryId: string,
	expected: ProcessMatrixEntry | undefined,
	next: ProcessMatrixEntry,
): Promise<boolean> {
	return changeEntry(agentDir, entryId, { expected, next });
}

export function removeEntryIfUnchanged(agentDir: string, expected: ProcessMatrixEntry): Promise<boolean> {
	return changeEntry(agentDir, expected.entryId, { expected, remove: true });
}

/** The process exit hook cannot await the normal lock and rename retries. */
export function writeEntryIfUnchangedSync(
	agentDir: string,
	expected: ProcessMatrixEntry,
	next: ProcessMatrixEntry,
): boolean {
	const { entryId } = expected;
	assertReplacement(entryId, next);
	const path = entryPath(agentDir, entryId);
	return withFileLockSync(
		path,
		() => {
			if (!isDeepStrictEqual(readEntrySync(agentDir, entryId), expected)) return false;
			writeFileAtomicSync(path, serialize(next));
			return true;
		},
		{ retries: 0 },
	);
}
