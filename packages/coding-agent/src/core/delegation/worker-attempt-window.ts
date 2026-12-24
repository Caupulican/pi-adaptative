/** Index the worker transcript's attempt boundaries and its host-owned command receipts. */
import {
	MAX_SESSION_ENTRY_VISIT_COUNT,
	type ReadonlySessionManager,
	type SessionManager,
} from "../../kernel/session/session-manager.ts";
import { isRecordObject } from "../util/value-guards.ts";
import { MAX_WORKER_CLAIM_TERMINAL_ATTEMPT_ID_CHARS } from "./worker-claim.ts";

export const WORKER_ATTEMPT_USAGE_BOUNDARY_CUSTOM_TYPE = "worker-attempt-usage-boundary";
export const WORKER_COMMAND_RECEIPT_CUSTOM_TYPE = "worker-command-receipt";
type WorkerSessionEntry = ReturnType<SessionManager["getEntries"]>[number];

export function visitWorkerSessionEntries(
	sessionManager: Pick<ReadonlySessionManager, "visitEntries">,
	startIndex: number,
	endIndex: number,
	visitor: (entry: Readonly<WorkerSessionEntry>, index: number, persistedBytes?: number) => void,
): void {
	let cursor = startIndex;
	while (cursor < endIndex) {
		cursor = sessionManager.visitEntries(cursor, Math.min(MAX_SESSION_ENTRY_VISIT_COUNT, endIndex - cursor), visitor);
	}
}

export function assertAttemptUsageId(attemptId: string): string {
	const normalized = attemptId.trim();
	if (!normalized || normalized.length > MAX_WORKER_CLAIM_TERMINAL_ATTEMPT_ID_CHARS) {
		throw new TypeError("Worker usage-boundary attempt id is invalid or exceeds its durable bound.");
	}
	return normalized;
}

interface AttemptUsageWindow {
	first: number;
	end: number;
	repeated?: boolean;
	commandEntries?: string[];
}

interface AttemptUsageBoundaryIndex {
	header: ReturnType<SessionManager["getHeader"]>;
	scannedEntryCount: number;
	latest?: AttemptUsageWindow;
	parent?: { id: string; session: string };
	previousParent?: string;
	windows: Map<string, AttemptUsageWindow>;
}

const attemptUsageBoundaryIndices = new WeakMap<SessionManager, AttemptUsageBoundaryIndex>();

/** Every marker closes the previous attempt. Keep the first window for each id and flag repeats for strict recovery. */
function attemptIndex(sessionManager: SessionManager): AttemptUsageBoundaryIndex {
	const entryCount = sessionManager.getEntryCount();
	// The header is replaced on a reload, even when the session id, file and entry count match.
	const header = sessionManager.getHeader();
	let index = attemptUsageBoundaryIndices.get(sessionManager);
	if (!index || index.header !== header || index.scannedEntryCount > entryCount) {
		index = { header, scannedEntryCount: 0, windows: new Map() };
		attemptUsageBoundaryIndices.set(sessionManager, index);
	}
	if (index.scannedEntryCount < entryCount) {
		visitWorkerSessionEntries(sessionManager, index.scannedEntryCount, entryCount, (entry, entryIndex) => {
			if (entry.type !== "custom") return;
			if (index.latest && entry.customType === WORKER_COMMAND_RECEIPT_CUSTOM_TYPE) {
				index.latest.commandEntries ??= [];
				index.latest.commandEntries.push(entry.id);
				return;
			}
			if (entry.customType !== WORKER_ATTEMPT_USAGE_BOUNDARY_CUSTOM_TYPE || !isRecordObject(entry.data)) return;
			const boundaryAttemptId: unknown = Object.getOwnPropertyDescriptor(entry.data, "attemptId")?.value;
			if (typeof boundaryAttemptId !== "string" || !boundaryAttemptId) return;
			const parent: unknown = Object.getOwnPropertyDescriptor(entry.data, "parentSessionId")?.value;
			if (typeof parent === "string") {
				if (index.parent?.id !== boundaryAttemptId) index.previousParent = index.parent?.session;
				index.parent = { id: boundaryAttemptId, session: parent };
			}
			if (index.latest) index.latest.end = entryIndex;
			index.latest = { first: entryIndex + 1, end: entryCount };
			const previous = index.windows.get(boundaryAttemptId);
			if (previous) previous.repeated = true;
			else index.windows.set(boundaryAttemptId, index.latest);
		});
		if (index.latest) index.latest.end = entryCount;
		index.scannedEntryCount = entryCount;
	}
	return index;
}

export function attemptUsageWindow(sessionManager: SessionManager, attemptId?: string): AttemptUsageWindow | undefined {
	const index = attemptIndex(sessionManager);
	return attemptId === undefined ? index.latest : index.windows.get(attemptId);
}

export function previousAttemptParent(manager: SessionManager, current: string): string | undefined {
	const { parent, previousParent } = attemptIndex(manager);
	return parent?.id === current ? previousParent : parent?.session;
}
