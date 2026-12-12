import type { Message } from "@caupulican/pi-ai";
import type { AgentMessage, AgentMessageOrigin } from "../../kernel/index.ts";
import {
	receiptMatchesMessageBatch,
	SessionAppendCommittedError,
	SessionAppendUncertainError,
} from "../../kernel/session/session-append-receipt.ts";
import type { SessionMessageBatchEntry } from "../../kernel/session/session-manager-types.ts";

export type ModelRouterSessionBuffer = {
	messages: SessionMessageBatchEntry[];
	/** True after the complete routed turn has been accepted by the canonical session append owner. */
	committed: boolean;
	/** True after the prompt prefix was accepted; the storage receipt separately identifies physical durability. */
	prefixCommitted: boolean;
	/** An attempted write has no confirmed result; its messages must never return to the replay queue. */
	uncertain?: SessionAppendUncertainError;
};

export function createModelRouterSessionBuffer(): ModelRouterSessionBuffer {
	return { messages: [], committed: false, prefixCommitted: false };
}

export function bufferModelRouterSessionMessage(
	buffer: ModelRouterSessionBuffer,
	message: Message,
	origin?: AgentMessageOrigin,
): void {
	buffer.messages.push({ kind: "message", message, ...(origin === undefined ? {} : { origin }) });
}

export function bufferModelRouterSessionCustomMessage(
	buffer: ModelRouterSessionBuffer,
	message: Extract<AgentMessage, { role: "custom" }>,
): void {
	buffer.messages.push({ kind: "custom", message });
}

export type RoutedCommitScope = "prefix" | "all";

/** A publication can grow a suffix, with one commit owning the submitted prefix. */
const publishingBuffers = new WeakSet<ModelRouterSessionBuffer>();

type PendingBatch = Promise<readonly string[]> | readonly string[];
type Published = Map<AgentMessage, string>;

export interface RoutedSessionAppendPort {
	appendSessionMessageBatch(entries: readonly SessionMessageBatchEntry[], attempt?: symbol): readonly string[];
	appendSessionMessageBatchAwaitable?(
		entries: readonly SessionMessageBatchEntry[],
		attempt?: symbol,
	): Promise<readonly string[]>;
}

export async function flushModelRouterSessionBufferAwaitable(
	buffer: ModelRouterSessionBuffer,
	port: RoutedSessionAppendPort,
): Promise<Published> {
	const operation = bufferedPublication(buffer, port, "awaitable");
	const prepared = operation.next();
	if (prepared.done) return prepared.value;
	let ids: readonly string[];
	try {
		ids = await prepared.value;
	} catch (error) {
		return finishBufferPublication(operation.throw(error));
	}
	return finishBufferPublication(operation.next(ids));
}

export function flushModelRouterSessionBuffer(
	buffer: ModelRouterSessionBuffer,
	port: RoutedSessionAppendPort,
	scope: RoutedCommitScope,
): Published {
	return finishBufferPublication(bufferedPublication(buffer, port, scope).next());
}

function finishBufferPublication(result: IteratorResult<PendingBatch, Published>): Published {
	if (!result.done) throw new Error("A routed session publication requested a second commit.");
	return result.value;
}

function* bufferedPublication(
	buffer: ModelRouterSessionBuffer,
	port: RoutedSessionAppendPort,
	scope: RoutedCommitScope | "awaitable",
): Generator<PendingBatch, Published, readonly string[]> {
	const prefixOnly = scope === "prefix";
	if (buffer.uncertain) throw buffer.uncertain;
	if (buffer.committed || (prefixOnly && buffer.prefixCommitted)) return new Map();
	if (publishingBuffers.has(buffer)) throw new Error("A routed session buffer is already being published.");
	publishingBuffers.add(buffer);
	try {
		const attempt = Symbol("routed session append");
		const original = buffer.messages.slice();
		const entries = original.map((entry) => Object.freeze({ ...entry }));
		let ids: readonly string[] = [];
		let failure: SessionAppendCommittedError | undefined;
		if (entries.length > 0) {
			try {
				if (scope === "awaitable") {
					ids = yield port.appendSessionMessageBatchAwaitable?.(entries, attempt) ??
						port.appendSessionMessageBatch(entries, attempt);
				} else {
					ids = port.appendSessionMessageBatch(entries, attempt);
				}
			} catch (error) {
				if (
					error instanceof SessionAppendUncertainError &&
					receiptMatchesMessageBatch(error.identity, entries, attempt)
				) {
					buffer.uncertain = error;
					// Retain these messages in live history and the owner's durable recovery record. Only
					// never-attempted suffixes remain eligible for the router's ordinary drop/requeue path.
					if (!removeSubmittedMessages(buffer, original))
						throw new AggregateError(
							[error, new Error("The routed session buffer changed its publishing prefix.")],
							"Unresolved routed publication also changed its source buffer.",
						);
					throw error;
				}
				if (
					!(error instanceof SessionAppendCommittedError) ||
					!receiptMatchesMessageBatch(error.receipt, entries, attempt)
				)
					throw error;
				ids = error.receipt.entries.map((entry) => entry.id);
				failure = error;
			}
		}
		if (ids.length !== entries.length) throw new Error("Session message batch returned an unexpected entry count.");
		const entryIds = new Map<AgentMessage, string>();
		for (let index = 0; index < entries.length; index += 1) {
			const id = ids[index];
			if (typeof id !== "string") throw new Error("Session message batch returned an invalid entry id.");
			entryIds.set(entries[index]!.message, id);
		}
		// Remove exactly the submitted descriptor occurrences. A callback may append a suffix, but cannot
		// replace the prefix silently or make unrelated entries disappear through a count-only splice.
		const prefixCurrent = removeSubmittedMessages(buffer, original);
		buffer.prefixCommitted = true;
		buffer.committed = !prefixOnly && buffer.messages.length === 0;
		const failures: unknown[] = failure ? [failure] : [];
		if (!prefixCurrent) failures.push(new Error("The routed session buffer changed its publishing prefix."));
		if (!prefixOnly && buffer.messages.length > 0)
			failures.push(
				new Error("Input arrived while closing the routed session buffer; its unpersisted suffix remains."),
			);
		if (failures.length === 1) throw failures[0];
		if (failures.length > 1) throw new AggregateError(failures, "Routed session publication did not finish cleanly.");
		return entryIds;
	} finally {
		publishingBuffers.delete(buffer);
	}
}

/** Retire exact descriptor occurrences after a confirmed or unresolved write, preserving later arrivals. */
function removeSubmittedMessages(
	buffer: ModelRouterSessionBuffer,
	original: readonly SessionMessageBatchEntry[],
): boolean {
	const prefixCurrent = original.every((entry, index) => buffer.messages[index] === entry);
	const submitted = new Map<SessionMessageBatchEntry, number>();
	for (const entry of original) submitted.set(entry, (submitted.get(entry) ?? 0) + 1);
	buffer.messages = buffer.messages.filter((entry) => {
		const remaining = submitted.get(entry) ?? 0;
		if (remaining === 0) return true;
		submitted.set(entry, remaining - 1);
		return false;
	});
	return prefixCurrent;
}
