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
	if (details.kind === "codemode_execute" && typeof details.readOnlyExecute === "boolean") {
		return details.readOnlyExecute === true && details.settledMutations === 0 ? READ_ONLY_EXECUTE_MARKER : undefined;
	}
	const cm = isPlainRecord(details.codeMode) ? details.codeMode : undefined;
	return cm?.readOnly === true && (cm.settledMutations === undefined || cm.settledMutations === 0)
		? READ_ONLY_EXECUTE_MARKER
		: undefined;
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

export function decodePreservedExecuteDetails(value: unknown): PreservedExecuteDetails | undefined {
	if (!isPlainRecord(value)) return undefined;
	const keys = Object.keys(value);
	if (keys.length !== 3 || !keys.every((k) => k === "kind" || k === "readOnlyExecute" || k === "settledMutations")) {
		return undefined;
	}
	if (
		value.kind !== "codemode_execute" ||
		typeof value.readOnlyExecute !== "boolean" ||
		typeof value.settledMutations !== "number" ||
		!Number.isSafeInteger(value.settledMutations) ||
		value.settledMutations < 0 ||
		(value.readOnlyExecute && value.settledMutations !== 0)
	) {
		return undefined;
	}
	return {
		kind: "codemode_execute",
		readOnlyExecute: value.readOnlyExecute,
		settledMutations: value.settledMutations,
	};
}

const MAX_EVENT_SANITIZE_DEPTH = 32;
const MAX_EVENT_SANITIZE_NODES = 10_000;
const MAX_EVENT_ARRAY_LENGTH = 1024;
const MAX_EXECUTION_SCAN_DEPTH = 128;
const MAX_EXECUTION_SCAN_NODES = 100_000;
const CANONICAL_ARRAY_INDEX_RE = /^(0|[1-9]\d*)$/;

function isSharedArrayBufferValue(value: unknown): boolean {
	return (
		typeof SharedArrayBuffer !== "undefined" &&
		(value instanceof SharedArrayBuffer || (ArrayBuffer.isView(value) && value.buffer instanceof SharedArrayBuffer))
	);
}

function scanSharedArrayBuffer(
	value: unknown,
	seen: Set<object>,
	budget: { remaining: number },
	depth: number,
): boolean {
	if (budget.remaining-- <= 0) return true;
	if (value === null || typeof value !== "object") return false;
	if (isSharedArrayBufferValue(value)) return true;
	if (seen.has(value)) return false;
	if (depth >= MAX_EXECUTION_SCAN_DEPTH) return true;
	try {
		seen.add(value);
		if (value instanceof Map) {
			for (const [k, v] of value) {
				if (
					(typeof k === "object" && k !== null && scanSharedArrayBuffer(k, seen, budget, depth + 1)) ||
					(typeof v === "object" && v !== null && scanSharedArrayBuffer(v, seen, budget, depth + 1))
				) {
					return true;
				}
			}
			return false;
		}
		if (value instanceof Set) {
			for (const item of value) {
				if (typeof item === "object" && item !== null && scanSharedArrayBuffer(item, seen, budget, depth + 1)) {
					return true;
				}
			}
			return false;
		}
		if (!Array.isArray(value) && !isPlainRecord(value)) return false;
		for (const key in value) {
			if (!Object.hasOwn(value, key)) continue;
			const desc = Object.getOwnPropertyDescriptor(value, key);
			if (!desc || !("value" in desc)) return true;
			if (typeof desc.value === "object" && desc.value !== null) {
				if (scanSharedArrayBuffer(desc.value, seen, budget, depth + 1)) return true;
			}
		}
		return false;
	} catch {
		return true;
	}
}

export function hasSharedArrayBuffer(value: unknown, seen = new Set<object>()): boolean {
	return scanSharedArrayBuffer(value, seen, { remaining: MAX_EXECUTION_SCAN_NODES }, 0);
}

function sanitizeEventValue(value: unknown, seen: Set<object>, budget: { remaining: number }, depth: number): unknown {
	if (budget.remaining-- <= 0) return undefined;
	if (value === null || value === undefined) return value;
	const kind = typeof value;
	if (kind === "string" || kind === "number" || kind === "boolean") return value;
	if (kind !== "object" || depth >= MAX_EVENT_SANITIZE_DEPTH || seen.has(value)) return undefined;
	try {
		if (value instanceof ArrayBuffer || isSharedArrayBufferValue(value) || ArrayBuffer.isView(value)) {
			return undefined;
		}
		const isArray = Array.isArray(value);
		if (!isArray && !isPlainRecord(value)) return undefined;
		seen.add(value);
		if (isArray) {
			const copy: unknown[] = [];
			if (value.length <= MAX_EVENT_ARRAY_LENGTH) {
				for (let i = 0; i < value.length; i++) {
					if (budget.remaining <= 0) break;
					budget.remaining--;
					const desc = Object.getOwnPropertyDescriptor(value, i);
					if (!desc || !("value" in desc)) {
						copy.push(undefined);
						continue;
					}
					copy.push(sanitizeEventValue(desc.value, seen, budget, depth + 1));
				}
				return copy;
			}
			for (const key in value) {
				if (budget.remaining <= 0 || copy.length >= MAX_EVENT_ARRAY_LENGTH) break;
				budget.remaining--;
				if (!Object.hasOwn(value, key) || !CANONICAL_ARRAY_INDEX_RE.test(key)) continue;
				const desc = Object.getOwnPropertyDescriptor(value, key);
				if (!desc || !("value" in desc)) continue;
				copy.push(sanitizeEventValue(desc.value, seen, budget, depth + 1));
			}
			return copy;
		}
		const copy: Record<string, unknown> = {};
		for (const key in value) {
			if (budget.remaining <= 0) break;
			budget.remaining--;
			if (!Object.hasOwn(value, key)) continue;
			const desc = Object.getOwnPropertyDescriptor(value, key);
			if (!desc || !("value" in desc)) continue;
			const sanitized = sanitizeEventValue(desc.value, seen, budget, depth + 1);
			if (sanitized === undefined && desc.value !== undefined) continue;
			Object.defineProperty(copy, key, { value: sanitized, enumerable: true, writable: true, configurable: true });
		}
		return copy;
	} catch {
		return undefined;
	} finally {
		seen.delete(value);
	}
}

export function cloneToolEventArgs(args: unknown): unknown {
	try {
		return sanitizeEventValue(args, new Set(), { remaining: MAX_EVENT_SANITIZE_NODES }, 0);
	} catch {
		return {};
	}
}

export function cloneExecutionArgs(args: unknown): unknown {
	try {
		if (!hasSharedArrayBuffer(args)) {
			return structuredClone(args);
		}
	} catch {
		// Fall back to bounded event sanitization when structuredClone rejects functions/accessors/proxies.
	}
	return cloneToolEventArgs(args);
}

/**
 * Snapshot every tool call in a batch upfront so executing or mutating call #0 cannot alias
 * or alter call #1's arguments before call #1 starts, while mapping each execution copy back
 * to its original `finalMessage` call for transcript updates.
 */
export function snapshotBatchToolCalls(originalCalls: readonly AgentToolCall[]): {
	executionCalls: AgentToolCall[];
	batchOriginals: Map<AgentToolCall, AgentToolCall>;
} {
	const batchOriginals = new Map<AgentToolCall, AgentToolCall>();
	const executionCalls = originalCalls.map((original) => {
		const executionCall: AgentToolCall = {
			...original,
			arguments: cloneExecutionArgs(original.arguments) as Record<string, unknown>,
		};
		batchOriginals.set(executionCall, original);
		return executionCall;
	});
	return { executionCalls, batchOriginals };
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

export function detailsWithoutVerification(
	details: unknown,
	stripExecuteMarkers = false,
	stripCodeMode = false,
): unknown {
	if (
		!details ||
		typeof details !== "object" ||
		(!("piVerification" in details) && !stripExecuteMarkers && !stripCodeMode)
	) {
		return details;
	}
	const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(details);
	delete descriptors.piVerification;
	if (stripExecuteMarkers) {
		for (const key of ["kind", "readOnlyExecute", "settledMutations"]) delete descriptors[key];
	}
	if (stripCodeMode) {
		for (const key of ["codeMode", "tools", "outcomes", "changedPaths"]) delete descriptors[key];
	}
	return Object.defineProperties({}, descriptors);
}

function hasAnyDescriptor(details: unknown, keys: readonly string[]): boolean {
	try {
		return details !== null && typeof details === "object" && keys.some((key) => Object.hasOwn(details, key));
	} catch {
		return true;
	}
}

export function hasCodeModeDescriptor(details: unknown): boolean {
	return hasAnyDescriptor(details, ["codeMode"]);
}

export interface ExecuteReceiptRestoration {
	readonly shouldRestoreCodeMode: boolean;
	readonly shouldStripHookCodeMode: boolean;
}

/**
 * Decide whether post-hook `execute` details must strip hook-forged/throwing receipt fields
 * and/or restore the authoritative `failureReceipt.codeMode` snapshot.
 */
export function computeExecuteReceiptRestoration(params: {
	preservedExecute?: PreservedExecuteDetails;
	failureReceiptCodeMode?: unknown;
	originalCodeModeSnapshot?: string;
	details: unknown;
}): ExecuteReceiptRestoration {
	const { preservedExecute, failureReceiptCodeMode, originalCodeModeSnapshot, details } = params;
	if (!preservedExecute) {
		return { shouldRestoreCodeMode: false, shouldStripHookCodeMode: false };
	}
	const repairedCodeModeSnapshot = snapshotCodeModeDetail(details);
	const codeModeDescriptorPresent = hasCodeModeDescriptor(details);
	const flatReceiptPresent = hasAnyDescriptor(details, ["tools", "outcomes", "changedPaths"]);
	const codeModeChanged =
		repairedCodeModeSnapshot !== originalCodeModeSnapshot ||
		(codeModeDescriptorPresent && repairedCodeModeSnapshot === undefined);
	const shouldRestoreCodeMode =
		preservedExecute.readOnlyExecute === false &&
		failureReceiptCodeMode !== undefined &&
		(originalCodeModeSnapshot === undefined || codeModeChanged);
	const shouldStripHookCodeMode =
		shouldRestoreCodeMode || flatReceiptPresent || (codeModeChanged && codeModeDescriptorPresent);
	return { shouldRestoreCodeMode, shouldStripHookCodeMode };
}

export function snapshotCodeModeDetail(details: unknown): string | undefined {
	try {
		if (!isPlainRecord(details)) return undefined;
		const desc = Object.getOwnPropertyDescriptor(details, "codeMode");
		if (!desc || !("value" in desc) || !isPlainRecord(desc.value)) return undefined;
		return JSON.stringify(desc.value);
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
