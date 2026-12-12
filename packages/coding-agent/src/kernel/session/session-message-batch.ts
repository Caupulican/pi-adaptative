/** Constructs single and batched message entries without changing the session tree. */
import { ownerInputIdOf } from "../owner-input-stamp.ts";
import { isCommittedPlannerRecord } from "../transient-records.ts";
import { turnOriginStampOf } from "../turn-origin-stamp.ts";
import { workerControlOf } from "../worker-control-stamp.ts";
import type { SessionAppendReceipt } from "./session-append-receipt.ts";
import {
	type CustomMessageEntry,
	type SessionEntry,
	type SessionMessageEntry,
	sessionEntryHeader,
} from "./session-entries.ts";
import type { SessionMessageBatchEntry } from "./session-manager-types.ts";

export const MAX_SESSION_MESSAGE_BATCH_ENTRIES = 256;

export type SessionMessageBatchCommitArgs = [
	batch: readonly SessionMessageBatchEntry[],
	onCommitted?: (receipt: SessionAppendReceipt) => void,
	attempt?: symbol,
];

/** Preserve the worker identity before the message and persist each delivered user stamp beside it. */
export function sessionMessageEntry(
	header: ReturnType<typeof sessionEntryHeader>,
	message: SessionMessageEntry["message"],
	origin?: SessionMessageEntry["origin"],
): SessionMessageEntry {
	const user = message.role === "user";
	const workerControl = user ? workerControlOf(message) : undefined;
	const ownerInputId = user ? ownerInputIdOf(message) : undefined;
	const turnOrigin = user ? turnOriginStampOf(message) : undefined;
	return {
		type: "message",
		...header,
		...(workerControl === undefined ? {} : { workerControl }),
		message,
		...(origin === undefined ? {} : { origin }),
		...(ownerInputId === undefined ? {} : { ownerInputId }),
		...(turnOrigin === undefined ? {} : { turnOrigin }),
	};
}

export function sessionCustomMessageEntry<T>(
	header: ReturnType<typeof sessionEntryHeader>,
	{
		customType,
		content,
		display,
		details,
	}: Pick<CustomMessageEntry<T>, "customType" | "content" | "display" | "details">,
	origin?: CustomMessageEntry["origin"],
): CustomMessageEntry<T> {
	return {
		type: "custom_message",
		...(origin === undefined ? {} : { origin }),
		customType,
		content,
		display,
		details,
		...header,
	};
}

export function prepareSessionMessageBatch(
	batch: readonly SessionMessageBatchEntry[],
	parentId: string | null,
	nextId: () => string,
) {
	if (batch.length > MAX_SESSION_MESSAGE_BATCH_ENTRIES) {
		throw new RangeError(
			`Session message batch cannot contain more than ${MAX_SESSION_MESSAGE_BATCH_ENTRIES} entries.`,
		);
	}
	const entries: SessionEntry[] = [];
	const sourceMessages: object[] = [];
	const customBindings: Array<{ message: object; entry: CustomMessageEntry }> = [];
	for (const item of batch) {
		if (!item || typeof item !== "object") {
			throw new TypeError("Session message batch items must be objects.");
		}
		const id = nextId();
		const { kind, message } = item;
		if (kind !== "message" && kind !== "custom") {
			throw new TypeError("Session message batch items must use kind message or custom.");
		}
		if (!message || typeof message !== "object") {
			throw new TypeError(`Session message batch ${kind} items require a message object.`);
		}
		const header = sessionEntryHeader(id, parentId);
		let entry: SessionEntry;
		if (kind === "message") {
			entry = sessionMessageEntry(header, message, item.origin);
		} else {
			entry = sessionCustomMessageEntry(header, message, isCommittedPlannerRecord(message) ? "local" : undefined);
			customBindings.push({ message, entry });
		}
		sourceMessages.push(message);
		entries.push(entry);
		parentId = id;
	}
	return { entries, sourceMessages, customBindings };
}
