/** Parse durable parent input skips and protect selected or already-bound inputs from retirement. */
import { isPlainRecord, isSha256Hex } from "../utils/value-guards.ts";
import { PROACTIVE_ANGLE_CUSTOM_TYPE, ROUTINE_SESSION_PROMPT_TYPE } from "./parent-input-custom-types.ts";
import type { ParentInputWake, ParentNoteSelection, PersistedParentInput } from "./parent-input-ledger.ts";
import type { SessionEntry } from "./session-entries.ts";

export const PARENT_INPUT_SKIPPED_CUSTOM_TYPE = "parent_input_skipped";
export interface ParentInputSkip {
	readonly version: 1;
	readonly deliveryId: string;
	readonly entryId: string;
	readonly payloadDigest: string;
	readonly reason: string;
}

export function parentInputSkipOf(entry: SessionEntry): ParentInputSkip | undefined {
	if (entry.type !== "custom" || entry.customType !== PARENT_INPUT_SKIPPED_CUSTOM_TYPE) return undefined;
	const data = entry.data;
	if (
		!isPlainRecord(data) ||
		data.version !== 1 ||
		typeof data.deliveryId !== "string" ||
		!data.deliveryId ||
		data.deliveryId.length > 256 ||
		typeof data.entryId !== "string" ||
		!data.entryId ||
		!isSha256Hex(data.payloadDigest) ||
		typeof data.reason !== "string" ||
		!/^[a-z][a-z_-]{0,63}$/.test(data.reason)
	)
		throw new Error("Parent input skip is invalid.");
	return {
		version: 1,
		deliveryId: data.deliveryId,
		entryId: data.entryId,
		payloadDigest: data.payloadDigest,
		reason: data.reason,
	};
}

/** Only these two producers can withdraw a selected turn before its first request. */
export function obsoleteTurnReason(customType: string): string | undefined {
	if (customType === ROUTINE_SESSION_PROMPT_TYPE) return "obsolete_session_prompt";
	if (customType === PROACTIVE_ANGLE_CUSTOM_TYPE) return "obsolete_angle";
}

export function canRetireUnboundWake(
	wake: ParentInputWake | undefined,
	input: PersistedParentInput,
	entry: SessionEntry | undefined,
	reason: string,
	bound: boolean,
): boolean {
	if (entry?.type !== "custom_message" || entry.id !== input.entryId) return false;
	const expected = obsoleteTurnReason(entry.customType);
	const item = wake?.inputs[0];
	return (
		expected !== undefined &&
		expected === reason &&
		!bound &&
		!wake?.completed &&
		wake?.inputs.length === 1 &&
		input.metadata.mode === "turn" &&
		item?.entryId === input.entryId &&
		item.deliveryId === input.metadata.deliveryId &&
		item.payloadDigest === input.metadata.payloadDigest &&
		(!wake.scope || entry.customType === wake.scope)
	);
}

/** Never retire a selected manifest while active or after its first binding. */
export function parentInputSelected(
	input: PersistedParentInput,
	planned: ParentNoteSelection | undefined,
	owners: Iterable<{ selection?: ParentNoteSelection }>,
	wake: ParentInputWake | undefined,
	entry: SessionEntry | undefined,
	reason: string,
	bound: boolean,
	mayRetireWake: boolean,
): boolean {
	const selected = (selection: ParentNoteSelection | undefined) =>
		selection?.inputs.some((item) => item.deliveryId === input.metadata.deliveryId) ?? false;
	return (
		selected(planned) ||
		Array.from(owners).some((owner) => selected(owner.selection)) ||
		bound ||
		((wake?.inputs.some((item) => item.deliveryId === input.metadata.deliveryId) ?? false) &&
			!(mayRetireWake && canRetireUnboundWake(wake, input, entry, reason, bound)))
	);
}
