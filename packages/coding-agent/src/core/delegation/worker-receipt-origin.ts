import type { SessionManager } from "../../kernel/session/session-manager.ts";
import {
	retainWorkerReceiptAdmission,
	type WorkerReceiptAdmission,
	type WorkerReceiptAnchor,
	type WorkerReceiptOrigin,
	workerReceiptOriginFromValue,
} from "../orchestration/worker-receipt-origin.ts";
import { isSessionAppendAnchorCurrent } from "../storage/session-snapshot.ts";

/** The custom type a worker receipt's origin anchor is written under (a host entry; an extension may not record it). */
export const WORKER_RECEIPT_ORIGIN_CUSTOM_TYPE = "worker_receipt_origin";

/** Capture the command's original lineage without writing during a possible replay. */
export function captureWorkerReceiptAnchor(manager: SessionManager): WorkerReceiptAnchor {
	return { sessionId: manager.getSessionId(), sessionFile: manager.getSessionFile(), leafId: manager.getLeafId() };
}

/** An in-memory receipt has no file and cannot be adopted by a persisted session. */
export function isWorkerReceiptAnchorCurrent(
	manager: SessionManager,
	anchor: WorkerReceiptAnchor,
	fromEntryId?: string,
): boolean {
	return manager.getSessionFile() === anchor.sessionFile && isSessionAppendAnchorCurrent(manager, anchor, fromEntryId);
}

/** Capture before admission can await. An empty branch gets an explicit, non-null lineage anchor. */
export function captureWorkerReceiptOrigin(
	manager: SessionManager,
	assertOuterCurrent?: WorkerReceiptAdmission,
	anchor: WorkerReceiptAnchor = captureWorkerReceiptAnchor(manager),
): WorkerReceiptOrigin {
	assertOuterCurrent?.();
	if (manager.isPersistenceStateUncertain()) throw new Error("Worker receipt origin persistence is uncertain.");
	const assertCurrent = manager.captureBranchContext();
	const { sessionId, sessionFile } = anchor;
	if (!isWorkerReceiptAnchorCurrent(manager, anchor)) {
		throw new Error("Worker receipt origin changed before capture.");
	}
	const leafId = anchor.leafId ?? manager.appendCustomEntry(WORKER_RECEIPT_ORIGIN_CUSTOM_TYPE, { version: 1 });
	manager.flushBufferedEntries();
	assertCurrent();
	const origin = Object.freeze(workerReceiptOriginFromValue({ sessionId, sessionFile, leafId }));
	if (!isWorkerReceiptAnchorCurrent(manager, origin)) {
		throw new Error("Worker receipt origin changed during capture.");
	}
	if (manager.isPersisted() && !manager.isEntryPersisted(leafId)) {
		throw new Error("Worker receipt origin was not persisted before admission.");
	}
	retainWorkerReceiptAdmission(origin, (enqueue) => {
		assertCurrent();
		if (manager.isPersistenceStateUncertain()) throw new Error("Worker receipt origin persistence is uncertain.");
		assertOuterCurrent?.(enqueue);
	});
	return origin;
}
