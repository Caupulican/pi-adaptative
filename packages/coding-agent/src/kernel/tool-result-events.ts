/** Ordered execution events and protocol results for admitted and declined tool calls. */
import type { ToolResultMessage } from "@caupulican/pi-ai/types";
import type { AgentEventSink } from "./agent-loop.ts";
import { retainCommittedToolReceipt } from "./committed-tool-receipt.ts";
import { stampToolInvocation } from "./tool-invocation-receipt.ts";
import type {
	AgentRequestId,
	AgentToolCall,
	AgentToolResult,
	CommittedToolReport,
	ToolCallRepairInfo,
} from "./types.ts";
import { isPlainRecord } from "./utils/value-guards.ts";

export const READ_ONLY_EXECUTE_MARKER = {
	kind: "codemode_execute",
	readOnlyExecute: true,
	settledMutations: 0,
} as const;

export interface PreservedExecuteDetails {
	readonly kind: "codemode_execute";
	readonly readOnlyExecute: boolean;
	readonly settledMutations: number;
}

export function readPreservedReadOnlyExecuteDetails(details: unknown): typeof READ_ONLY_EXECUTE_MARKER | undefined {
	if (!isPlainRecord(details)) return undefined;
	const cm = isPlainRecord(details.codeMode) ? details.codeMode : undefined;
	const ok =
		(details.kind === "codemode_execute" && details.readOnlyExecute === true && details.settledMutations === 0) ||
		(cm?.readOnly === true && (cm.settledMutations === undefined || cm.settledMutations === 0));
	return ok ? READ_ONLY_EXECUTE_MARKER : undefined;
}

function positiveSafeInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function readPreservedExecuteOutcomeDetails(
	toolName: string,
	details: unknown,
): PreservedExecuteDetails | undefined {
	const readOnly = readPreservedReadOnlyExecuteDetails(details);
	if (toolName !== "execute") return readOnly;
	if (readOnly) return readOnly;
	const cm = isPlainRecord(details) && isPlainRecord(details.codeMode) ? details.codeMode : undefined;
	const settledMutations =
		positiveSafeInt(cm?.settledMutations) ??
		(isPlainRecord(details) ? positiveSafeInt(details.settledMutations) : undefined) ??
		0;
	return { kind: "codemode_execute", readOnlyExecute: false, settledMutations };
}

const MAX_EVENT_SANITIZE_DEPTH = 32;

function sanitizeEventValue(value: unknown, seen = new Set<object>(), depth = 0): unknown {
	if (value === null || value === undefined) return value;
	const kind = typeof value;
	if (kind === "string" || kind === "number" || kind === "boolean") return value;
	if (kind !== "object" || depth >= MAX_EVENT_SANITIZE_DEPTH || seen.has(value)) return undefined;
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			const copy: unknown[] = [];
			for (let i = 0; i < value.length; i++) {
				const desc = Object.getOwnPropertyDescriptor(value, i);
				const item = desc && "value" in desc ? sanitizeEventValue(desc.value, seen, depth + 1) : undefined;
				Object.defineProperty(copy, i, { value: item, enumerable: true, writable: true, configurable: true });
			}
			return copy;
		}
		const copy: Record<string, unknown> = {};
		for (const key of Object.keys(value)) {
			const desc = Object.getOwnPropertyDescriptor(value, key);
			if (!desc || !("value" in desc)) continue;
			const sanitized = sanitizeEventValue(desc.value, seen, depth + 1);
			if (sanitized === undefined && desc.value !== undefined) continue;
			Object.defineProperty(copy, key, { value: sanitized, enumerable: true, writable: true, configurable: true });
		}
		return copy;
	} finally {
		seen.delete(value);
	}
}

export function cloneToolEventArgs(args: unknown): unknown {
	try {
		return structuredClone(args);
	} catch {
		try {
			return sanitizeEventValue(args);
		} catch {
			return {};
		}
	}
}

interface ToolCallEventOutcome {
	committedReport?: CommittedToolReport;
	toolCall: AgentToolCall;
	result: AgentToolResult<unknown>;
	isError: boolean;
}

export async function declineCallsAfterCompletion(
	calls: readonly AgentToolCall[],
	requestId: AgentRequestId,
	emit: AgentEventSink,
	messages: ToolResultMessage[],
): Promise<void> {
	for (const toolCall of calls) {
		const outcome: ToolCallEventOutcome = {
			toolCall,
			isError: true,
			result: {
				content: [
					{
						type: "text",
						text: "This call did not start because an earlier call completed the work in this batch.",
					},
				],
				details: stampToolInvocation(toolCall.name === "execute" ? READ_ONLY_EXECUTE_MARKER : {}, {
					version: 1,
					requestId,
					execution: "not_started",
					postprocessingFailures: [],
				}),
			},
		};
		await emitToolExecutionStart(toolCall, emit);
		await emitToolExecutionEnd(outcome, emit);
		const message = createToolResultMessage(outcome);
		await emitToolResultMessage(message, emit);
		messages.push(message);
	}
}

export async function emitToolExecutionStart(toolCall: AgentToolCall, emit: AgentEventSink): Promise<void> {
	await emit({
		type: "tool_execution_start",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		args: cloneToolEventArgs(toolCall.arguments),
		repair: getToolCallRepairInfo(toolCall),
	});
}

export function getToolCallRepairInfo(toolCall: AgentToolCall): ToolCallRepairInfo | undefined {
	if (!toolCall.rawArguments && !toolCall.repairNotes?.length) return undefined;
	return {
		repaired: true,
		...(toolCall.rawArguments ? { rawArguments: toolCall.rawArguments } : {}),
		...(toolCall.repairNotes?.length ? { notes: toolCall.repairNotes } : {}),
	};
}

export async function emitToolExecutionEnd(finalized: ToolCallEventOutcome, emit: AgentEventSink): Promise<void> {
	await emit({
		type: "tool_execution_end",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		result: finalized.result,
		isError: finalized.isError,
		repair: getToolCallRepairInfo(finalized.toolCall),
	});
}

export function createToolResultMessage(finalized: ToolCallEventOutcome): ToolResultMessage {
	const message: ToolResultMessage = {
		role: "toolResult",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		...(finalized.toolCall.toolSearch
			? {
					toolSearch: {
						strict: finalized.toolCall.toolSearch.strict,
						tools: finalized.isError ? [] : structuredClone(finalized.toolCall.toolSearch.tools),
					},
				}
			: {}),
		content: finalized.result.content,
		details: finalized.result.details,
		usage: finalized.result.usage,
		isError: finalized.isError,
		// Persisted so a reloaded transcript still separates a completed operation's own status from a
		// tool that could not run at all.
		...(finalized.isError && finalized.result.errorKind ? { errorKind: finalized.result.errorKind } : {}),
		timestamp: Date.now(),
	};
	if (finalized.committedReport) retainCommittedToolReceipt(message);
	return message;
}

export async function emitToolResultMessage(toolResultMessage: ToolResultMessage, emit: AgentEventSink): Promise<void> {
	await emit({ type: "message_start", message: toolResultMessage });
	await emit({ type: "message_end", message: toolResultMessage });
}

export function detailsWithoutVerification(details: unknown, stripExecuteMarkers = false): unknown {
	if (!details || typeof details !== "object" || (!("piVerification" in details) && !stripExecuteMarkers)) {
		return details;
	}
	const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(details);
	delete descriptors.piVerification;
	if (stripExecuteMarkers) {
		for (const key of ["kind", "readOnlyExecute", "settledMutations"]) delete descriptors[key];
	}
	return Object.defineProperties({}, descriptors);
}

export function snapshotCodeModeDetail(details: unknown): string | undefined {
	if (!isPlainRecord(details) || !isPlainRecord(details.codeMode)) return undefined;
	try {
		return JSON.stringify(details.codeMode);
	} catch {
		return undefined;
	}
}

export type ToolRepairTeachTracker = Map<string, number>;

const TOOL_REPAIR_TEACH_EVERY = 5;

function repairTeachKey(toolName: string, note: string): string {
	const repairName = /^\[harness\] ([^:]+):/.exec(note)?.[1] ?? note;
	return `${toolName}\0${repairName}`;
}

function shouldEmitRepairTeachNote(toolName: string, note: string, tracker: ToolRepairTeachTracker): boolean {
	const key = repairTeachKey(toolName, note);
	const count = (tracker.get(key) ?? 0) + 1;
	tracker.set(key, count);
	return count === 1 || count % TOOL_REPAIR_TEACH_EVERY === 0;
}

export function appendRepairTeachNotes(
	result: AgentToolResult<any>,
	toolCall: AgentToolCall,
	tracker: ToolRepairTeachTracker,
	config: { readonly toolArgumentTeachEnabled?: boolean },
): { result: AgentToolResult<any>; taught: boolean } {
	if (config.toolArgumentTeachEnabled === false) return { result, taught: false };
	const notes = (toolCall.repairNotes ?? []).filter((note) => shouldEmitRepairTeachNote(toolCall.name, note, tracker));
	if (notes.length === 0) return { result, taught: false };
	return {
		result: {
			...result,
			content: [...result.content, { type: "text", text: notes.join("\n") }],
		},
		taught: true,
	};
}

export function stampPreservedInvocationDetails(
	invocationDetails: Record<string, unknown>,
	options: {
		piVerification?: unknown;
		recalledHistory?: boolean;
		recalledHistoryKey: string;
		preservedExecute?: PreservedExecuteDetails;
		preservedCodeMode?: unknown;
		originalCodeModeSnapshot?: string;
	},
): void {
	const stampFrozenDetail = (key: string, value: unknown): void => {
		Object.defineProperty(invocationDetails, key, { value, enumerable: true, writable: false, configurable: false });
	};
	if (options.piVerification !== undefined) stampFrozenDetail("piVerification", options.piVerification);
	if (options.recalledHistory) stampFrozenDetail(options.recalledHistoryKey, true);
	if (options.preservedExecute) {
		for (const [key, value] of Object.entries(options.preservedExecute)) stampFrozenDetail(key, value);
		if (
			options.preservedExecute.readOnlyExecute === false &&
			options.preservedCodeMode !== undefined &&
			(options.originalCodeModeSnapshot === undefined ||
				snapshotCodeModeDetail(invocationDetails) !== options.originalCodeModeSnapshot)
		) {
			stampFrozenDetail("codeMode", options.preservedCodeMode);
		}
	}
}
