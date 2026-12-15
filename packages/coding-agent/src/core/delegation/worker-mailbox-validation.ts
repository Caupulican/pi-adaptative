/** Decode and validate bounded worker mailbox identities and delegation scope. */
import { isLeaderDelegationObjectiveId } from "../orchestration/delegation-ledger.ts";
import { MAX_MAILBOX_IDENTITY_CHARS } from "./worker-mailbox-byte-bounds.ts";

/** A mailbox delegation is absent or a bounded leader-delegation objective. */
export function parseDelegationObjectiveId(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > MAX_MAILBOX_IDENTITY_CHARS ||
		!isLeaderDelegationObjectiveId(value)
	)
		throw new Error("Worker agent mailbox message carries an invalid delegation.");
	return value;
}

export function taskFailureReason(reason: string): string {
	const failureReason = reason.trim();
	if (!failureReason || failureReason.length > MAX_MAILBOX_IDENTITY_CHARS)
		throw new TypeError("A worker task failure reason is invalid.");
	return failureReason;
}
