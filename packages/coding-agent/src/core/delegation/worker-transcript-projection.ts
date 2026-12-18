import { isDeepStrictEqual } from "node:util";
import type { ImageContent, Message, TextContent, UserMessage } from "@caupulican/pi-ai";
import { measureJsonStringUtf8Bytes } from "../../kernel/provider-request-estimator.ts";
import { indexSessionLifecycle, type SessionLifecycleToolResult } from "../../kernel/session/lifecycle-ledger.ts";
import type { SessionEntry } from "../../kernel/session/session-entries.ts";
import { stringifySessionJson } from "../../kernel/session/session-json.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { utf8PrefixByBytes } from "../../kernel/utils/bounded-value.ts";
import {
	parseWorkerControlRecord,
	stampWorkerControl,
	type WorkerControlBody,
	type WorkerControlRecord,
	workerControlOf,
} from "../../kernel/worker-control-stamp.ts";
import type { OrchestrationDispatchRequest } from "../orchestration/contracts.ts";
import { INLINE_WORKER_MESSAGE_CHARS } from "./worker-agent-message-options.ts";

export type WorkerTaskControl = Pick<
	WorkerControlRecord,
	"externalEvidence" | "mailboxId" | "from" | "to" | "th" | "reply" | "nativeTask"
>;

/** Bind a dispatch to a task body only when the runner preserved its complete words. */
export function nativeTaskControl(
	{
		parentSessionId,
		dispatch,
	}: {
		parentSessionId: string;
		dispatch: Pick<
			OrchestrationDispatchRequest,
			"instructions" | "controlMessageId" | "senderAgentId" | "turnOrigin"
		>;
	},
	{ userPrompt, userPromptBody }: { userPrompt: string; userPromptBody?: WorkerControlBody },
): WorkerTaskControl | undefined {
	if (
		dispatch.senderAgentId ||
		dispatch.turnOrigin?.thirdParty ||
		!userPromptBody ||
		userPromptBody.to > userPrompt.length
	)
		return undefined;
	const sameBody = userPrompt.slice(userPromptBody.from, userPromptBody.to) === dispatch.instructions;
	return {
		nativeTask: {
			parentSessionId,
			contextFrom: userPrompt.length,
			...(sameBody && dispatch.controlMessageId ? { dispatchId: dispatch.controlMessageId } : {}),
		},
	};
}

export interface WorkerControlTranscriptExpectation {
	messageId: string;
	content: string;
	externalEvidence?: true;
	body?: string;
	from?: string;
	th?: string;
	to?: string;
	reply?: true;
	attemptId?: string;
}

export function workerControlTranscriptExpectations(expectations: readonly WorkerControlTranscriptExpectation[]) {
	const byId = new Map<string, WorkerControlTranscriptExpectation>();
	for (const expectation of expectations) {
		const messageId = expectation.messageId.trim();
		if (!messageId || !expectation.content) throw new TypeError("Worker control transcript expectation is invalid.");
		const existing = byId.get(messageId);
		if (existing && !isDeepStrictEqual(existing, { ...expectation, messageId }))
			throw new Error("Worker control transcript identity has conflicting expected content.");
		byId.set(messageId, { ...expectation, messageId });
	}
	return byId;
}

export function matchesWorkerControlTranscriptExpectation(
	expectation: WorkerControlTranscriptExpectation,
	content: string | undefined,
	control: WorkerControlRecord | undefined,
): void {
	const linkedTask =
		control?.k === "task" &&
		control.mailboxId === expectation.messageId &&
		control.externalEvidence === true &&
		control.id === expectation.attemptId &&
		control.from === expectation.from &&
		control.th === expectation.th &&
		control.to === expectation.to &&
		control.reply === expectation.reply &&
		control.body !== undefined &&
		expectation.body !== undefined &&
		content?.slice(control.body.from, control.body.to) === expectation.body &&
		content.slice(0, control.body.to).endsWith(expectation.content);
	if (control?.k === "task" ? !linkedTask : expectation.content !== content)
		throw new Error("Worker control transcript identity conflicts with existing content.");
	if (expectation.externalEvidence === true && control?.externalEvidence !== true)
		throw new Error("Worker control transcript identity conflicts with its evidence provenance.");
}

export function workerControlTranscriptMessageId(record: unknown, content: string): string | undefined {
	const control = parseWorkerControlRecord(record);
	if (control) return control.k === "host_event" ? undefined : control.k === "task" ? control.mailboxId : control.id;
	return /^\[Worker control (worker-message-[^\]\s]+)(?: [^\]]+)?\]\n/.exec(content)?.[1];
}

export function exactWorkerUserText(message: Extract<AgentMessage, { role: "user" }>): string | undefined {
	if (typeof message.content === "string") return message.content;
	let text = "";
	for (const block of message.content) {
		if (block.type !== "text") return undefined;
		text += block.text;
	}
	return text;
}

const MAX_INSPECTION_MESSAGE_BYTES = 48 * 1024 - 2;
const MAX_INSPECTION_TEXT_BYTES = 4096;
const MAX_INSPECTION_THINKING_BYTES = 256;
const MAX_INSPECTION_TOOL_ARG_STRING_BYTES = 384;
const MAX_INSPECTION_TOOL_ARGS_BYTES = 24 * 1024;
const MAX_INSPECTION_TOOL_CALL_KEY_BYTES = 128;
const MAX_INSPECTION_TOOL_RESULT_TEXT_BYTES = 640;
const MAX_INSPECTION_TOOL_RESULT_DETAILS_BYTES = 512;
const MAX_INSPECTION_IMAGE_DATA_BYTES = 256;
const CONTENT_OMISSION_RESERVE_BYTES = 64;

function truncateUtf8WithByteMarker(text: string, maxBytes: number): string {
	const totalBytes = Buffer.byteLength(text, "utf8");
	if (totalBytes <= maxBytes) return text;
	const zeroBudgetMarker = `[truncated ${totalBytes} bytes]`;
	if (maxBytes <= 0) return zeroBudgetMarker;
	const maxSuffixBytes = Buffer.byteLength(`... [truncated ${totalBytes} bytes]`, "utf8");
	const prefixBudget = maxBytes - maxSuffixBytes;
	if (prefixBudget <= 0) return zeroBudgetMarker;
	const prefix = utf8PrefixByBytes(text, prefixBudget, "display");
	const omittedBytes = totalBytes - Buffer.byteLength(prefix, "utf8");
	return `${prefix}... [truncated ${omittedBytes} bytes]`;
}

function compactInspectionTextOrImageBlock(
	block: TextContent | ImageContent,
	maxTextBytes: number,
): TextContent | ImageContent {
	if (block.type === "text") {
		const { textSignature: _signature, ...content } = block;
		return { ...content, text: truncateUtf8WithByteMarker(block.text, maxTextBytes) };
	}
	const dataBytes = Buffer.byteLength(block.data, "utf8");
	return dataBytes > MAX_INSPECTION_IMAGE_DATA_BYTES ? { ...block, data: `[truncated ${dataBytes} bytes]` } : block;
}

function defineOwnObjectProperty(target: Record<string, unknown>, key: string, value: unknown): void {
	Object.defineProperty(target, key, {
		value,
		writable: true,
		enumerable: true,
		configurable: true,
	});
}

function setContainerEntry(container: Record<string, unknown> | unknown[], key: string | number, value: unknown): void {
	if (Array.isArray(container)) {
		container[key as number] = value;
	} else {
		defineOwnObjectProperty(container, key as string, value);
	}
}

function compactNonPlainInspectionValue(value: object): unknown {
	try {
		const serialized = stringifySessionJson(value);
		if (serialized === undefined) return "[non-json object]";
		if (Buffer.byteLength(serialized, "utf8") <= MAX_INSPECTION_TOOL_ARG_STRING_BYTES) {
			return JSON.parse(serialized) as unknown;
		}
		return truncateUtf8WithByteMarker(serialized, MAX_INSPECTION_TOOL_ARG_STRING_BYTES);
	} catch {
		return "[unserializable object]";
	}
}

function truncationMarker(value: unknown, limitBytes: number): string {
	const serialized = stringifySessionJson(value);
	return `[truncated ${serialized ? Buffer.byteLength(serialized, "utf8") : limitBytes + 1} bytes]`;
}

function truncatedToolCallArgs(args: Record<string, unknown>, limitBytes: number): Record<string, unknown> {
	return {
		_truncated: truncationMarker(args, limitBytes),
		keys: Object.keys(args)
			.slice(0, 16)
			.map((key) => truncateUtf8WithByteMarker(key, MAX_INSPECTION_TOOL_CALL_KEY_BYTES)),
	};
}

/** Iterative compaction preserves deep structural test arguments while bounding oversized strings and blobs. */
function compactInspectionToolCallArguments(args: Record<string, unknown>): Record<string, unknown> {
	const rootProto = Object.getPrototypeOf(args);
	if (rootProto !== Object.prototype && rootProto !== null) {
		return { _truncated: compactNonPlainInspectionValue(args) };
	}
	const clone: Record<string, unknown> = {};
	const pending: Array<{ container: Record<string, unknown> | unknown[]; key: string | number; value: unknown }> = [];
	for (const key of Object.keys(args)) {
		pending.push({ container: clone, key, value: args[key] });
	}
	const seen = new WeakSet<object>([args]);
	while (pending.length > 0) {
		const { container, key, value } = pending.pop()!;
		if (typeof value === "string") {
			setContainerEntry(container, key, truncateUtf8WithByteMarker(value, MAX_INSPECTION_TOOL_ARG_STRING_BYTES));
		} else if (value === null || typeof value !== "object") {
			setContainerEntry(container, key, value);
		} else if (seen.has(value)) {
			setContainerEntry(container, key, "[circular]");
		} else if (Array.isArray(value)) {
			seen.add(value);
			const arr = new Array<unknown>(value.length);
			setContainerEntry(container, key, arr);
			for (let index = value.length - 1; index >= 0; index -= 1) {
				pending.push({ container: arr, key: index, value: value[index] });
			}
		} else {
			const prototype = Object.getPrototypeOf(value);
			if (prototype !== Object.prototype && prototype !== null) {
				setContainerEntry(container, key, compactNonPlainInspectionValue(value));
				continue;
			}
			seen.add(value);
			const obj: Record<string, unknown> = {};
			setContainerEntry(container, key, obj);
			const record = value as Record<string, unknown>;
			for (const childKey of Object.keys(record)) {
				pending.push({ container: obj, key: childKey, value: record[childKey] });
			}
		}
	}
	if (boundedTranscriptJsonBytes(clone, MAX_INSPECTION_TOOL_ARGS_BYTES) <= MAX_INSPECTION_TOOL_ARGS_BYTES) {
		return clone;
	}
	return truncatedToolCallArgs(args, MAX_INSPECTION_TOOL_ARGS_BYTES);
}

function fitMessageContentBudget<TMessage extends { content: readonly Record<string, unknown>[] }>(
	message: TMessage,
	maxMessageBytes: number,
): TMessage {
	if (boundedTranscriptJsonBytes(message, maxMessageBytes) <= maxMessageBytes) {
		return message;
	}
	const shellBytes = boundedTranscriptJsonBytes({ ...message, content: [] }, maxMessageBytes);
	let remainingBytes = Math.max(0, maxMessageBytes - shellBytes);
	const kept: Record<string, unknown>[] = [];
	const blocks = message.content;
	for (let index = 0; index < blocks.length; index += 1) {
		const block = blocks[index]!;
		const sepBytes = kept.length > 0 ? 1 : 0;
		const reserve = index < blocks.length - 1 ? CONTENT_OMISSION_RESERVE_BYTES : 0;
		const blockBudget = remainingBytes - sepBytes - reserve;
		if (blockBudget <= 0) break;
		let candidate = block;
		let candidateBytes = boundedTranscriptJsonBytes(candidate, blockBudget);
		if (candidateBytes > blockBudget && candidate.type === "toolCall") {
			candidate = {
				...candidate,
				arguments: truncatedToolCallArgs(candidate.arguments as Record<string, unknown>, blockBudget),
			};
			candidateBytes = boundedTranscriptJsonBytes(candidate, blockBudget);
		}
		if (candidateBytes > blockBudget) break;
		kept.push(candidate);
		remainingBytes -= sepBytes + candidateBytes;
	}
	if (kept.length < blocks.length) {
		const marker = { type: "text", text: `[truncated ${blocks.length - kept.length} content blocks]` };
		const sepBytes = kept.length > 0 ? 1 : 0;
		if (boundedTranscriptJsonBytes(marker, remainingBytes - sepBytes) <= remainingBytes - sepBytes) {
			kept.push(marker);
		}
	}
	return { ...message, content: kept };
}

/** Inspection strips provider signatures and usage, and bounds large payloads so full transcript pages fit cleanly. */
export function projectWorkerTranscriptForInspection(message: Message): Message {
	if (message.role === "user") {
		if (typeof message.content === "string") {
			const content = truncateUtf8WithByteMarker(message.content, MAX_INSPECTION_TEXT_BYTES);
			return content === message.content ? message : { ...message, content };
		}
		return fitMessageContentBudget(
			{
				...message,
				content: message.content.map((block) =>
					compactInspectionTextOrImageBlock(block, MAX_INSPECTION_TEXT_BYTES),
				),
			} as unknown as { content: readonly Record<string, unknown>[] },
			MAX_INSPECTION_MESSAGE_BYTES,
		) as unknown as Message;
	}
	if (message.role === "toolResult") {
		const { usage: _usage, details, ...rest } = message;
		let remainingTextBytes = MAX_INSPECTION_TOOL_RESULT_TEXT_BYTES;
		const content = message.content.map((block) => {
			if (block.type !== "text") return compactInspectionTextOrImageBlock(block, 0);
			const compacted = compactInspectionTextOrImageBlock(block, remainingTextBytes) as TextContent;
			remainingTextBytes = Math.max(0, remainingTextBytes - Buffer.byteLength(block.text, "utf8"));
			return compacted;
		});
		let boundedDetails = details;
		if (
			details !== undefined &&
			boundedTranscriptJsonBytes(details, MAX_INSPECTION_TOOL_RESULT_DETAILS_BYTES) >
				MAX_INSPECTION_TOOL_RESULT_DETAILS_BYTES
		) {
			boundedDetails = { _truncated: truncationMarker(details, MAX_INSPECTION_TOOL_RESULT_DETAILS_BYTES) };
		}
		return fitMessageContentBudget(
			{
				...rest,
				...(boundedDetails !== undefined ? { details: boundedDetails } : {}),
				content,
			} as unknown as { content: readonly Record<string, unknown>[] },
			MAX_INSPECTION_MESSAGE_BYTES,
		) as unknown as Message;
	}
	if (message.role !== "assistant") return message;
	const { usage: _usage, errorMessage, ...rest } = message;
	return fitMessageContentBudget(
		{
			...rest,
			...(errorMessage !== undefined
				? { errorMessage: truncateUtf8WithByteMarker(errorMessage, MAX_INSPECTION_TEXT_BYTES) }
				: {}),
			content: message.content.map((block) => {
				switch (block.type) {
					case "text": {
						const { textSignature: _signature, ...content } = block;
						return { ...content, text: truncateUtf8WithByteMarker(block.text, MAX_INSPECTION_TEXT_BYTES) };
					}
					case "thinking": {
						const { thinkingSignature: _signature, ...content } = block;
						return {
							...content,
							thinking: truncateUtf8WithByteMarker(block.thinking, MAX_INSPECTION_THINKING_BYTES),
						};
					}
					case "toolCall": {
						const { thoughtSignature: _signature, ...content } = block;
						return { ...content, arguments: compactInspectionToolCallArguments(block.arguments) };
					}
					default:
						throw new TypeError("Unsupported worker transcript content.");
				}
			}),
		} as unknown as { content: readonly Record<string, unknown>[] },
		MAX_INSPECTION_MESSAGE_BYTES,
	) as unknown as Message;
}

/** Conservative JSON byte measurement that stops before an oversized message is cloned. */
export function boundedTranscriptJsonBytes(value: unknown, limit: number): number {
	const pending: unknown[] = [value];
	const seen = new WeakSet<object>();
	let bytes = 0;
	const add = (count: number): boolean => {
		bytes += count;
		return bytes <= limit;
	};
	while (pending.length > 0) {
		const item = pending.pop();
		if (item === null) {
			if (!add(4)) return limit + 1;
			continue;
		}
		switch (typeof item) {
			case "string":
				if (!add(measureJsonStringUtf8Bytes(item, limit - bytes))) return limit + 1;
				continue;
			case "number":
				if (!add(Number.isFinite(item) ? String(item).length : 4)) return limit + 1;
				continue;
			case "boolean":
				if (!add(item ? 4 : 5)) return limit + 1;
				continue;
			case "undefined":
			case "function":
			case "symbol":
			case "bigint":
				if (!add(4)) return limit + 1;
				continue;
			case "object":
				break;
		}
		if (seen.has(item)) return limit + 1;
		seen.add(item);
		if (Array.isArray(item)) {
			if (!add(2 + Math.max(0, item.length - 1))) return limit + 1;
			for (let index = item.length - 1; index >= 0; index -= 1) pending.push(item[index]);
			continue;
		}
		const prototype = Object.getPrototypeOf(item);
		if (prototype !== Object.prototype && prototype !== null) return limit + 1;
		if (!add(2)) return limit + 1;
		let propertyCount = 0;
		for (const key in item) {
			if (!Object.hasOwn(item, key)) continue;
			const descriptor = Object.getOwnPropertyDescriptor(item, key);
			if (!descriptor || !("value" in descriptor)) return limit + 1;
			const propertyValue = descriptor.value;
			if (propertyValue === undefined || typeof propertyValue === "function" || typeof propertyValue === "symbol") {
				continue;
			}
			if (propertyCount > 0 && !add(1)) return limit + 1;
			propertyCount += 1;
			if (!add(measureJsonStringUtf8Bytes(key, limit - bytes) + 1)) return limit + 1;
			pending.push(propertyValue);
		}
	}
	return bytes;
}

export type WorkerRecoveryToolResult = SessionLifecycleToolResult & { readonly requestPosition: number };

/** Compare a report with what its request could see, not when its assistant message was appended. */
export function workerRecoveryToolResults(entries: readonly SessionEntry[]): WorkerRecoveryToolResult[] | undefined {
	const index = indexSessionLifecycle(entries);
	if (index.ambiguousResultEntryIds.length || index.unmatchedResultEntryIds.length) return;
	const positions = new Map<string, number>();
	for (const snapshot of index.requestSnapshots) {
		const position = index.entryPositions.get(snapshot.id);
		if (position === undefined || positions.has(snapshot.requestId)) return;
		positions.set(snapshot.requestId, position);
	}
	const results: WorkerRecoveryToolResult[] = [];
	for (const result of index.toolResults) {
		const requestPosition = result.requestId && positions.get(result.requestId);
		if (typeof requestPosition !== "number" || requestPosition >= result.position) return;
		results.push({ ...result, requestPosition });
	}
	return results;
}

/** Preserve the bounded terminal recovery window when a host-stamped user entry carries a long task or follow-up. */
export function workerRecoveryEntryCharge(
	entry: Readonly<SessionEntry>,
	persistedBytes: number | undefined,
	remainingBytes: number,
	remainingBodyChars: number,
): { bytes: number; bodyChars: number } {
	const control =
		entry.type === "message" && entry.message.role === "user"
			? parseWorkerControlRecord(entry.workerControl)
			: undefined;
	const body = control?.k === "host_event" ? undefined : control?.body;
	const chars = body === undefined ? 0 : body.to - body.from;
	const eligible = chars > INLINE_WORKER_MESSAGE_CHARS && chars <= remainingBodyChars;
	const limit = remainingBytes + (eligible ? 6 * chars : 0);
	const size = persistedBytes ?? boundedTranscriptJsonBytes(entry, limit);
	if (size > limit || !eligible || !body || entry.type !== "message" || entry.message.role !== "user")
		return { bytes: size, bodyChars: 0 };
	const content = entry.message.content;
	if (typeof content !== "string" || body.to > content.length) return { bytes: size, bodyChars: 0 };
	// The range excludes both the prompt framing and file grants that follow the request.
	const encodedBodyBytes = measureJsonStringUtf8Bytes(content.slice(body.from, body.to)) - 2;
	return { bytes: size - encodedBodyBytes, bodyChars: chars };
}

export const WORKER_TASK_CONTEXT_PREFIX = "\n\nCONTEXT FOR THIS TASK\n";

function workerTaskContent(prompt: string, taskContext?: string): string {
	return taskContext ? prompt + WORKER_TASK_CONTEXT_PREFIX + taskContext : prompt;
}

/** Recognize an attempt's durable task and whether it already carries its admitted context. */
export function reconcileWorkerTaskContext(
	previous: boolean | undefined,
	message: UserMessage,
	attemptId: string,
	prompt: string,
	legacyText: () => string | undefined,
	control?: WorkerTaskControl,
	taskContext?: string,
): boolean | undefined {
	const stamp = workerControlOf(message);
	const match = stamp ? stamp.k === "task" && stamp.id === attemptId : legacyText() === prompt;
	if (!match) return previous;
	if (previous !== undefined) throw new Error("Worker attempt prompt appears more than once in its durable boundary.");
	if (control?.externalEvidence === true && stamp?.externalEvidence !== true)
		throw new Error("Worker attempt prompt conflicts with its peer evidence provenance.");
	if (control?.nativeTask) {
		// Old tasks retain their original context. A retry must never rebind an admitted dispatch.
		if (
			stamp?.externalEvidence ||
			(stamp?.nativeTask &&
				(stamp.nativeTask.parentSessionId !== control.nativeTask.parentSessionId ||
					stamp.nativeTask.dispatchId !== control.nativeTask.dispatchId))
		)
			throw new Error("Worker attempt prompt conflicts with its native dispatch.");
	} else if (control) {
		if (
			!stamp ||
			stamp.mailboxId !== control.mailboxId ||
			stamp.from !== control.from ||
			stamp.th !== control.th ||
			stamp.to !== control.to ||
			stamp.reply !== control.reply
		)
			throw new Error("Worker attempt prompt conflicts with its peer control identity.");
		if (message.content !== workerTaskContent(prompt, taskContext))
			throw new Error("Worker attempt prompt conflicts with its peer body.");
	}
	return stamp?.taskContext === true;
}

/** Materialize the authoritative worker task message once for its durable attempt boundary. */
export function projectWorkerAttemptTask(
	attemptId: string,
	prompt: string,
	body: WorkerControlBody | undefined,
	taskContext: string | undefined,
	control?: WorkerTaskControl,
): UserMessage {
	const content = workerTaskContent(prompt, taskContext);
	const task: UserMessage = { role: "user", content, timestamp: Date.now() };
	stampWorkerControl(task, {
		v: 1,
		k: "task",
		id: attemptId,
		taskContext: true,
		...(control ?? {}),
		...(body ? { body } : {}),
	});
	return task;
}
