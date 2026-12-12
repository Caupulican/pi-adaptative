/**
 * Central fence-and-queue helpers for session mutations in `core/` when an asynchronous
 * background append (e.g. Linux Workbench off-thread commits) is still committing.
 */

import { harnessLog } from "../kernel/harness-log.ts";
import { SessionMutationBusyError } from "../kernel/session/session-append-order.ts";

export interface SessionMutationQueueTarget {
	queueMutation?<T>(commit: () => T): Promise<T>;
}

// Only a synchronous busy fence can defer a mutation. Every other failure belongs to the caller.
function commit<T, Q>(target: object, operation: () => T, queued: (pending: Promise<T>) => Q): T | Q {
	try {
		return operation();
	} catch (error) {
		if (!(error instanceof SessionMutationBusyError)) throw error;
		const manager = target as SessionMutationQueueTarget;
		if (typeof manager.queueMutation !== "function") throw error;
		return queued(manager.queueMutation(operation));
	}
}

export async function awaitSessionMutation<T>(sessionManager: object, operation: () => T): Promise<T> {
	return commit(sessionManager, operation, (pending) => pending);
}

/** Return the immediate entry ID. Deferred writes report failures through the session log. */
export function runOrQueueCustomEntry<T>(
	sessionManager: { appendCustomEntry(customType: string, data?: unknown): T },
	customType: string,
	data?: unknown,
): T | undefined {
	return commit(
		sessionManager,
		() => sessionManager.appendCustomEntry(customType, data),
		(pending) => {
			void pending.catch((error) =>
				harnessLog.warn("session", "queued session mutation failed after busy fence", () => ({
					reason: error instanceof Error ? error.message : String(error),
				})),
			);
			return undefined;
		},
	);
}
