/**
 * Pure Layer 0 accounting and usage-ledger identity contracts shared between `core/memory/*` (L2A)
 * and `core/cost/*` (L3). Zero imports from outer layers.
 */

/** A captured origin identifies existing work; it never supplies execution authority. */
export interface AccountingOrigin {
	readonly sessionId: string;
	readonly entryId?: string;
	readonly goalId?: string;
	readonly taskId?: string;
	readonly toolCallId?: string;
	readonly operationId?: string;
}

/** Binds a usage reservation to a session id, optional backing file, header timestamp, and persistence mode. */
export interface SemanticUsageLedgerIdentity {
	readonly sessionId: string;
	readonly sessionFile?: string;
	/** Always present: the header's timestamp when it is a usable string, otherwise `UNKNOWN_HEADER_TIMESTAMP`. */
	readonly headerTimestamp: string;
	/** Whether the session writes a file. An in-memory session has no sidecar and no physical row. */
	readonly persisted: boolean;
}

/** The session file, header and persistence mode together bind a usage reservation. */
export function sameIdentity(
	left: SemanticUsageLedgerIdentity | undefined,
	right: SemanticUsageLedgerIdentity | undefined,
): boolean {
	return (
		left !== undefined &&
		right !== undefined &&
		left.sessionId === right.sessionId &&
		left.sessionFile === right.sessionFile &&
		left.headerTimestamp === right.headerTimestamp &&
		left.persisted === right.persisted
	);
}
