/**
 * Central fence-and-queue helpers for session mutations in `core/` when an asynchronous
 * background append (e.g. Linux Workbench off-thread commits) is still committing.
 */

import { harnessLog } from "../kernel/harness-log.ts";
import { SessionMutationBusyError } from "../kernel/session/session-append-order.ts";

export interface SessionMutationQueueTarget {
	queueMutation?<T>(commit: () => T): Promise<T>;
}

function getQueueMutation(
	sessionManager: SessionMutationQueueTarget | object,
): SessionMutationQueueTarget["queueMutation"] | undefined {
	return "queueMutation" in sessionManager && typeof sessionManager.queueMutation === "function"
		? (sessionManager.queueMutation as SessionMutationQueueTarget["queueMutation"])
		: undefined;
}

/**
 * Run a synchronous session mutation immediately when the session write fence is idle, or queue it
 * onto `sessionManager.queueMutation` when `SessionMutationBusyError` (`PI_SESSION_WRITE_BUSY`)
 * is raised so background appends finish in order without dropping or crashing the caller.
 */
export function runOrQueueSessionMutation<T>(
	sessionManager: SessionMutationQueueTarget | object,
	operation: () => T,
	onQueuedError?: (error: unknown) => void,
): T | undefined {
	try {
		return operation();
	} catch (error) {
		const queueMutation = getQueueMutation(sessionManager);
		if (!(error instanceof SessionMutationBusyError) || !queueMutation) {
			throw error;
		}
		void queueMutation.call(sessionManager, operation).catch((queuedError: unknown) => {
			if (onQueuedError) {
				onQueuedError(queuedError);
				return;
			}
			harnessLog.warn("session", "queued session mutation failed after busy fence", () => ({
				reason: queuedError instanceof Error ? queuedError.message : String(queuedError),
			}));
		});
		return undefined;
	}
}

/**
 * Await a session mutation, running it inline when the fence is idle and falling back to
 * `sessionManager.queueMutation` if a background worker commit is in progress.
 */
export async function awaitSessionMutation<T>(
	sessionManager: SessionMutationQueueTarget | object,
	operation: () => T,
): Promise<T> {
	try {
		return operation();
	} catch (error) {
		const queueMutation = getQueueMutation(sessionManager);
		if (!(error instanceof SessionMutationBusyError) || !queueMutation) {
			throw error;
		}
		return queueMutation.call(sessionManager, operation) as Promise<T>;
	}
}

/** Run `appendCustomEntry` or queue it on the session mutation fence when background writes are busy. */
export function runOrQueueCustomEntry(
	sessionManager: SessionMutationQueueTarget & { appendCustomEntry(customType: string, data?: unknown): string },
	customType: string,
	data?: unknown,
): string | undefined {
	return runOrQueueSessionMutation(sessionManager, () => sessionManager.appendCustomEntry(customType, data));
}
