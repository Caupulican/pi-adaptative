import type {
	CompactionEndEntry,
	CompactionStartEntry,
	ForegroundToolStartEntry,
	ForegroundToolTerminalEntry,
	ProviderRequestOutcome,
	ProviderRequestTerminalEntry,
	RequestSnapshotEntry,
	SessionEntry,
	SessionLifecycleEntry,
	SessionMessageEntry,
} from "./session-entries.ts";
import { stringifySessionJson } from "./session-json.ts";
import type { FileEntry } from "./session-manager-types.ts";
import { collectSessionBranch } from "./session-tree.ts";

/** Maximum serialized size for one lifecycle payload. Lifecycle records are a ledger, not a payload store. */
export const MAX_LIFECYCLE_PAYLOAD_CHARS = 32 * 1024;
const MAX_LIFECYCLE_STRING_CHARS = 4 * 1024;
const MAX_LIFECYCLE_ARRAY_ITEMS = 256;
const MAX_EXTERNAL_ID_CHARS = 512;

export type SessionRequestSnapshotInput = Omit<RequestSnapshotEntry, "type" | "id" | "parentId" | "timestamp">;

export type ForegroundToolStartInput = Omit<ForegroundToolStartEntry, "type" | "id" | "parentId" | "timestamp">;

export const TOOL_NOT_STARTED = "TOOL_NOT_STARTED";
export const TOOL_OUTCOME_UNKNOWN = "TOOL_OUTCOME_UNKNOWN";
export const UNKNOWN_RECOVERED_TOOL_RESULT_TEXT =
	"The harness recorded that the tool outcome is unknown after interruption. Inspect the workspace before retrying or claiming completion.";

/** A recovery notice records uncertainty, not evidence of when a tool physically finished. */
export function isUnknownRecoveredToolResult(message: AgentMessage): boolean {
	if (message.role !== "toolResult" || !message.isError) return false;
	const details = message.details;
	if (details && typeof details === "object" && "piLifecycleRecovery" in details) {
		const recovery = details.piLifecycleRecovery;
		return Boolean(
			recovery &&
				typeof recovery === "object" &&
				"version" in recovery &&
				recovery.version === 1 &&
				"code" in recovery &&
				recovery.code === TOOL_OUTCOME_UNKNOWN,
		);
	}
	// Older canonical recovery notices carried this exact one-block body without a marker.
	return (
		message.content.length === 1 &&
		message.content[0]?.type === "text" &&
		message.content[0].text === UNKNOWN_RECOVERED_TOOL_RESULT_TEXT
	);
}

function lifecycleValidationError(path: string, detail: string): TypeError {
	return new TypeError(`Invalid session lifecycle field ${path}: ${detail}`);
}

function assertBoundedString(value: unknown, path: string, max = MAX_LIFECYCLE_STRING_CHARS): asserts value is string {
	if (typeof value !== "string" || value.length === 0 || value.length > max) {
		throw lifecycleValidationError(path, `expected a non-empty string of at most ${max} characters`);
	}
	if (/[\u0000-\u001f\u007f]/u.test(value) || value.trim() !== value) {
		throw lifecycleValidationError(path, "control characters and surrounding whitespace are not allowed");
	}
}

function assertSessionEntryId(value: unknown, path: string): asserts value is string {
	assertBoundedString(value, path);
	if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/u.test(value)) {
		throw lifecycleValidationError(path, "expected a session-safe identifier");
	}
}

/** External provider/tool identifiers may contain ':' and '|'; only bounded text is assumed. */
function assertExternalId(value: unknown, path: string): asserts value is string {
	assertBoundedString(value, path, MAX_EXTERNAL_ID_CHARS);
}

function assertCanonicalIsoTimestamp(value: unknown, path: string): asserts value is string {
	assertBoundedString(value, path, 128);
	const timestamp = new Date(value);
	if (Number.isNaN(timestamp.getTime()) || timestamp.toISOString() !== value) {
		throw lifecycleValidationError(path, "expected a canonical ISO timestamp with milliseconds and Z");
	}
}

function assertNonNegativeSafeInteger(value: unknown, path: string): asserts value is number {
	if (typeof value !== "number" || Object.is(value, -0) || !Number.isSafeInteger(value) || value < 0) {
		throw lifecycleValidationError(path, "expected a non-negative safe integer other than -0");
	}
}

function assertRecordKeys(value: Record<string, unknown>, expected: readonly string[]): void {
	const allowed = new Set(expected);
	for (const key of Object.keys(value)) {
		if (!allowed.has(key)) throw lifecycleValidationError(key, "unknown field");
	}
}

function fieldsForType(type: string): readonly string[] {
	switch (type) {
		case "request_snapshot":
			return [
				"requestId",
				"retryOfAssistantEntryId",
				"reason",
				"api",
				"provider",
				"modelId",
				"effectiveConfigFingerprint",
				"systemFingerprint",
				"toolsFingerprint",
				"historyFingerprint",
				"messageEntryIds",
				"reasoning",
				"prefixIntact",
				"firstDivergentIndex",
				"firstDivergentKind",
				"requestOnlyProjectionReplacement",
				"toolSchemaDisclosureExpansion",
				"messageCount",
				"metered",
				"requestOwnerChannel",
				"requestGoverningOrigin",
			];
		case "provider_request_terminal":
			return ["requestId", "outcome", "assistantMessageEntryId"];
		case "foreground_tool_start":
			return ["requestId", "assistantMessageEntryId", "callId", "toolName"];
		case "foreground_tool_terminal":
			return [
				"requestId",
				"assistantMessageEntryId",
				"callId",
				"toolName",
				"outcome",
				"resultMessageEntryId",
				"errorKind",
			];
		case "compaction_start":
			return ["compactionId", "firstKeptEntryId", "tokensBefore", "summarizerInputTokens"];
		case "compaction_end":
			return ["compactionId", "outcome", "compactionEntryId", "error"];
		default:
			return [];
	}
}

function assertStringArray(value: unknown, path: string): asserts value is string[] {
	if (!Array.isArray(value) || value.length > MAX_LIFECYCLE_ARRAY_ITEMS) {
		throw lifecycleValidationError(path, `expected at most ${MAX_LIFECYCLE_ARRAY_ITEMS} identifiers`);
	}
	const seen = new Set<string>();
	for (let index = 0; index < value.length; index += 1) {
		assertSessionEntryId(value[index], `${path}[${index}]`);
		if (seen.has(value[index])) throw lifecycleValidationError(`${path}[${index}]`, "duplicate identifier");
		seen.add(value[index]);
	}
}

/** Runtime validation for all persisted lifecycle records. */
export function validateSessionLifecycleEntry(value: unknown): asserts value is SessionLifecycleEntry {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw lifecycleValidationError("entry", "expected an object");
	}
	const record = value as Record<string, unknown>;
	if (typeof record.type !== "string" || fieldsForType(record.type).length === 0) {
		throw lifecycleValidationError("type", "unknown lifecycle entry type");
	}
	assertRecordKeys(record, ["type", "id", "parentId", "timestamp", ...fieldsForType(record.type)]);
	assertSessionEntryId(record.id, "id");
	if (record.parentId !== null) assertSessionEntryId(record.parentId, "parentId");
	assertCanonicalIsoTimestamp(record.timestamp, "timestamp");

	switch (record.type) {
		case "request_snapshot":
			assertExternalId(record.requestId, "requestId");
			if (record.retryOfAssistantEntryId !== undefined)
				assertSessionEntryId(record.retryOfAssistantEntryId, "retryOfAssistantEntryId");
			if (record.reason !== "initial" && record.reason !== "resume" && record.reason !== "change") {
				throw lifecycleValidationError("reason", "expected initial, resume, or change");
			}
			assertBoundedString(record.api, "api", 256);
			assertBoundedString(record.provider, "provider", 256);
			assertBoundedString(record.modelId, "modelId", 256);
			assertBoundedString(record.effectiveConfigFingerprint, "effectiveConfigFingerprint");
			assertBoundedString(record.systemFingerprint, "systemFingerprint");
			assertBoundedString(record.toolsFingerprint, "toolsFingerprint");
			assertBoundedString(record.historyFingerprint, "historyFingerprint");
			assertStringArray(record.messageEntryIds, "messageEntryIds");
			if (record.reasoning !== undefined) assertBoundedString(record.reasoning, "reasoning", 64);
			if (
				record.prefixIntact !== undefined &&
				typeof record.prefixIntact !== "boolean" &&
				record.prefixIntact !== "unknown"
			) {
				throw lifecycleValidationError("prefixIntact", "expected true, false, or unknown");
			}
			for (const key of ["firstDivergentIndex", "messageCount"] as const) {
				const value = record[key];
				if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < -1)) {
					throw lifecycleValidationError(key, "expected an integer of at least -1");
				}
			}
			if (record.firstDivergentKind !== undefined)
				assertBoundedString(record.firstDivergentKind, "firstDivergentKind", 256);
			if (
				record.requestOnlyProjectionReplacement !== undefined &&
				record.requestOnlyProjectionReplacement !== true
			) {
				throw lifecycleValidationError("requestOnlyProjectionReplacement", "expected true when present");
			}
			if (record.toolSchemaDisclosureExpansion !== undefined && record.toolSchemaDisclosureExpansion !== true) {
				throw lifecycleValidationError("toolSchemaDisclosureExpansion", "expected true when present");
			}
			if (record.metered !== undefined && typeof record.metered !== "boolean") {
				throw lifecycleValidationError("metered", "expected boolean when present");
			}
			if (record.requestOwnerChannel !== undefined && record.requestOwnerChannel !== "none") {
				if (
					!record.requestOwnerChannel ||
					typeof record.requestOwnerChannel !== "object" ||
					Array.isArray(record.requestOwnerChannel)
				) {
					throw lifecycleValidationError("requestOwnerChannel", 'expected { channel, ref } or "none"');
				}
				const ownerChannel = record.requestOwnerChannel as Record<string, unknown>;
				assertRecordKeys(ownerChannel, ["channel", "ref"]);
				assertBoundedString(ownerChannel.channel, "requestOwnerChannel.channel", 256);
				assertExternalId(ownerChannel.ref, "requestOwnerChannel.ref");
			}
			if (
				record.requestGoverningOrigin !== undefined &&
				record.requestGoverningOrigin !== "owner-typed" &&
				record.requestGoverningOrigin !== "none"
			) {
				throw lifecycleValidationError("requestGoverningOrigin", 'expected "owner-typed" or "none"');
			}
			break;
		case "provider_request_terminal":
			assertExternalId(record.requestId, "requestId");
			if (
				record.outcome !== "completed" &&
				record.outcome !== "aborted" &&
				record.outcome !== "error" &&
				record.outcome !== "interrupted"
			) {
				throw lifecycleValidationError("outcome", "expected completed, aborted, error, or interrupted");
			}
			if (record.outcome === "interrupted") {
				if (record.assistantMessageEntryId !== undefined) {
					throw lifecycleValidationError(
						"assistantMessageEntryId",
						"interrupted requests cannot reference an assistant response",
					);
				}
			} else {
				assertSessionEntryId(record.assistantMessageEntryId, "assistantMessageEntryId");
			}
			break;
		case "foreground_tool_start":
			assertExternalId(record.requestId, "requestId");
			assertSessionEntryId(record.assistantMessageEntryId, "assistantMessageEntryId");
			assertExternalId(record.callId, "callId");
			assertBoundedString(record.toolName, "toolName", 256);
			break;
		case "foreground_tool_terminal":
			assertExternalId(record.requestId, "requestId");
			assertSessionEntryId(record.assistantMessageEntryId, "assistantMessageEntryId");
			assertExternalId(record.callId, "callId");
			assertBoundedString(record.toolName, "toolName", 256);
			if (record.outcome !== "success" && record.outcome !== "error" && record.outcome !== "cancelled") {
				throw lifecycleValidationError("outcome", "expected success, error, or cancelled");
			}
			assertSessionEntryId(record.resultMessageEntryId, "resultMessageEntryId");
			if (
				record.errorKind !== undefined &&
				record.errorKind !== "tool_failure" &&
				record.errorKind !== "operation_outcome"
			) {
				throw lifecycleValidationError("errorKind", "expected tool_failure or operation_outcome");
			}
			if (record.outcome === "error" && record.errorKind === undefined) {
				throw lifecycleValidationError("errorKind", "error outcomes require an error kind");
			}
			if (record.outcome !== "error" && record.errorKind !== undefined) {
				throw lifecycleValidationError("errorKind", "only error outcomes may carry an error kind");
			}
			break;
		case "compaction_start":
			assertExternalId(record.compactionId, "compactionId");
			assertSessionEntryId(record.firstKeptEntryId, "firstKeptEntryId");
			assertNonNegativeSafeInteger(record.tokensBefore, "tokensBefore");
			if (record.summarizerInputTokens !== undefined) {
				assertNonNegativeSafeInteger(record.summarizerInputTokens, "summarizerInputTokens");
			}
			break;
		case "compaction_end":
			assertExternalId(record.compactionId, "compactionId");
			if (
				record.outcome !== "success" &&
				record.outcome !== "failure" &&
				record.outcome !== "cancelled" &&
				record.outcome !== "interrupted" &&
				record.outcome !== "fallback"
			) {
				throw lifecycleValidationError("outcome", "expected success, failure, cancelled, interrupted, or fallback");
			}
			if (record.outcome === "success") {
				assertSessionEntryId(record.compactionEntryId, "compactionEntryId");
				if ("error" in record)
					throw lifecycleValidationError("error", "successful compactions cannot carry an error");
			} else if (record.outcome === "fallback") {
				assertSessionEntryId(record.compactionEntryId, "compactionEntryId");
			} else {
				if ("compactionEntryId" in record) {
					throw lifecycleValidationError("compactionEntryId", "only successful compactions may carry an entry id");
				}
				if (record.outcome === "failure" && !record.error) {
					throw lifecycleValidationError("error", "failure outcomes require a bounded error");
				}
				if ("error" in record) assertBoundedString(record.error, "error", MAX_LIFECYCLE_PAYLOAD_CHARS);
			}
			break;
	}
}

export function validateRequestSnapshotReferences(
	entry: RequestSnapshotEntry,
	cache: { requestIds: ReadonlySet<string>; positions: ReadonlyMap<string, number> },
	entries: ReadonlyMap<string, SessionEntry>,
): void {
	if (cache.requestIds.has(entry.requestId)) {
		throw new Error(`Duplicate request snapshot identity: ${entry.requestId}.`);
	}
	if (entry.retryOfAssistantEntryId !== undefined) {
		const failed = entries.get(entry.retryOfAssistantEntryId);
		if (
			failed?.type !== "message" ||
			failed.message.role !== "assistant" ||
			failed.message.stopReason !== "error" ||
			!cache.positions.has(failed.id)
		)
			throw new Error("A retry must reference a failed assistant response on its branch.");
	}
	for (const messageEntryId of entry.messageEntryIds) {
		const messageEntry = entries.get(messageEntryId);
		if (messageEntry?.type !== "message") {
			throw new Error(`Request snapshot references a non-message entry: ${messageEntryId}.`);
		}
		if (!cache.positions.has(messageEntryId)) {
			throw new Error(`Request snapshot message is outside the active branch: ${messageEntryId}.`);
		}
	}
}

function assertLifecycleEntries(entries: readonly (SessionEntry | { type: "session" })[]): void {
	for (const entry of entries) {
		if (entry.type !== "session" && isSessionLifecycleEntry(entry)) encodeSessionLifecycleEntry(entry);
	}
}

export function isSessionLifecycleEntry(entry: SessionEntry): entry is SessionLifecycleEntry {
	return fieldsForType(entry.type).length > 0;
}

export function validateLoadedLifecycleEntries(entries: readonly (SessionEntry | { type: "session" })[]): void {
	assertLifecycleEntries(entries);
}

export function encodeSessionLifecycleEntry(entry: SessionLifecycleEntry): string {
	validateSessionLifecycleEntry(entry);
	const encoded = encodeSessionJsonRecord(entry);
	if (encoded.length > MAX_LIFECYCLE_PAYLOAD_CHARS) {
		throw lifecycleValidationError("entry", `serialized record exceeds ${MAX_LIFECYCLE_PAYLOAD_CHARS} characters`);
	}
	return encoded;
}

export function decodeSessionLifecycleEntry(value: unknown): SessionLifecycleEntry {
	validateSessionLifecycleEntry(value);
	encodeSessionLifecycleEntry(value);
	return value;
}

function encodeSessionJsonRecord(entry: FileEntry): string {
	const encoded = stringifySessionJson(entry);
	if (encoded === undefined) throw new TypeError("Session record has no JSON representation");
	return encoded;
}

export function encodeSessionEntry(entry: FileEntry): string {
	return entry.type !== "session" && isSessionLifecycleEntry(entry)
		? encodeSessionLifecycleEntry(entry)
		: encodeSessionJsonRecord(entry);
}

export interface SessionLifecycleAssistantToolCall {
	requestId?: string;
	assistantMessageEntryId: string;
	callId: string;
	modelOrder: number;
	position: number;
	toolName: string;
}

export interface SessionLifecycleToolResult {
	requestId?: string;
	assistantMessageEntryId?: string;
	callId: string;
	resultMessageEntryId: string;
	position: number;
	toolName: string;
	isError: boolean;
	errorKind?: "tool_failure" | "operation_outcome";
}

export interface SessionLifecycleProviderResponse {
	requestId: string;
	assistantMessageEntryId: string;
	position: number;
	outcome: Exclude<ProviderRequestOutcome, "interrupted">;
}

export interface SessionLifecycleToolRecord {
	starts: readonly ForegroundToolStartEntry[];
	terminals: readonly ForegroundToolTerminalEntry[];
	assistantCalls: readonly SessionLifecycleAssistantToolCall[];
	results: readonly SessionLifecycleToolResult[];
	start?: ForegroundToolStartEntry;
	terminal?: ForegroundToolTerminalEntry;
	result?: SessionLifecycleToolResult;
}

export interface SessionLifecycleCompactionRecord {
	starts: readonly CompactionStartEntry[];
	ends: readonly CompactionEndEntry[];
	start?: CompactionStartEntry;
	end?: CompactionEndEntry;
}

function createToolRecord(): SessionLifecycleToolRecord {
	return { starts: [], terminals: [], assistantCalls: [], results: [] };
}

function createCompactionRecord(): SessionLifecycleCompactionRecord {
	return { starts: [], ends: [] };
}

export interface SessionLifecycleIndex {
	branchEntryIds: readonly string[];
	entryPositions: ReadonlyMap<string, number>;
	entryTypes: ReadonlyMap<string, string>;
	entriesById: ReadonlyMap<string, SessionEntry>;
	requestSnapshots: readonly RequestSnapshotEntry[];
	providerRequestTerminals: readonly ProviderRequestTerminalEntry[];
	providerResponses: readonly SessionLifecycleProviderResponse[];
	assistantToolCalls: readonly SessionLifecycleAssistantToolCall[];
	toolResults: readonly SessionLifecycleToolResult[];
	toolsByIdentity: ReadonlyMap<string, SessionLifecycleToolRecord>;
	compactionsById: ReadonlyMap<string, SessionLifecycleCompactionRecord>;
	ambiguousResultEntryIds: readonly string[];
	unmatchedResultEntryIds: readonly string[];
}

export interface SessionLifecycleUnstartedTool {
	requestId?: string;
	assistantMessageEntryId: string;
	toolName: string;
	callId: string;
}

export interface SessionLifecycleUnknownToolOutcome {
	requestId: string;
	assistantMessageEntryId: string;
	toolName: string;
	callId: string;
	startEntryId: string;
}

export interface SessionLifecycleTerminalPromotion {
	requestId?: string;
	assistantMessageEntryId: string;
	toolName: string;
	callId: string;
	resultMessageEntryId: string;
	outcome: "success" | "error";
	errorKind?: "tool_failure" | "operation_outcome";
}

export interface SessionLifecycleInspection extends SessionLifecycleIndex {
	refusalReasons: readonly string[];
	duplicateRequestSnapshots: readonly RequestSnapshotEntry[];
	unansweredProviderRequests: readonly RequestSnapshotEntry[];
	unmatchedProviderRequestTerminals: readonly ProviderRequestTerminalEntry[];
	duplicateProviderRequestTerminals: readonly ProviderRequestTerminalEntry[];
	duplicateProviderResponses: readonly SessionLifecycleProviderResponse[];
	mismatchedProviderRequestTerminals: readonly string[];
	outOfOrderProviderRequestTerminals: readonly string[];
	unmatchedToolStarts: readonly ForegroundToolStartEntry[];
	unmatchedToolTerminals: readonly ForegroundToolTerminalEntry[];
	duplicateToolStarts: readonly ForegroundToolStartEntry[];
	duplicateToolTerminals: readonly ForegroundToolTerminalEntry[];
	duplicateAssistantToolCalls: readonly SessionLifecycleAssistantToolCall[];
	duplicateToolResults: readonly SessionLifecycleToolResult[];
	mismatchedToolEntries: readonly string[];
	outOfOrderToolEntries: readonly string[];
	unstartedTools: readonly SessionLifecycleUnstartedTool[];
	unknownToolOutcomes: readonly SessionLifecycleUnknownToolOutcome[];
	unmatchedCompactionEnds: readonly CompactionEndEntry[];
	duplicateCompactionStarts: readonly CompactionStartEntry[];
	duplicateCompactionEnds: readonly CompactionEndEntry[];
	outOfOrderCompactionEntries: readonly string[];
	invalidCompactionReferences: readonly string[];
	orphanedCompactions: readonly CompactionStartEntry[];
	terminalPromotions: readonly SessionLifecycleTerminalPromotion[];
	balanced: boolean;
}

export interface SessionLifecycleRepairPlan {
	refused: boolean;
	refusalReasons: readonly string[];
	providerRequestClosers: readonly {
		requestId: string;
		sourceEntryId: string;
		outcome: "interrupted";
	}[];
	toolClosers: readonly {
		requestId?: string;
		assistantMessageEntryId: string;
		toolName: string;
		callId: string;
		code: typeof TOOL_NOT_STARTED | typeof TOOL_OUTCOME_UNKNOWN;
		sourceEntryId?: string;
	}[];
	terminalPromotions: readonly SessionLifecycleTerminalPromotion[];
	compactionClosers: readonly {
		compactionId: string;
		sourceEntryId: string;
		outcome: "interrupted" | "success";
		compactionEntryId?: string;
	}[];
}

export function sessionLifecycleToolIdentityKey(
	requestId: string | undefined,
	assistantMessageEntryId: string,
	callId: string,
): string {
	return JSON.stringify([requestId ?? null, assistantMessageEntryId, callId]);
}

function assistantToolKey(assistantMessageEntryId: string, callId: string): string {
	return JSON.stringify([assistantMessageEntryId, callId]);
}

function requestCallKey(requestId: string | undefined, callId: string): string {
	return JSON.stringify([requestId ?? null, callId]);
}

export function indexSessionLifecycle(entries: readonly SessionEntry[], leafId?: string | null): SessionLifecycleIndex {
	const branch = collectSessionBranch(entries, leafId);
	const entryPositions = new Map<string, number>();
	const entryTypes = new Map<string, string>();
	const entriesById = new Map<string, SessionEntry>();
	for (let position = 0; position < branch.length; position += 1) {
		entryPositions.set(branch[position]!.id, position);
		entryTypes.set(branch[position]!.id, branch[position]!.type);
		entriesById.set(branch[position]!.id, branch[position]!);
	}
	const requestSnapshots = branch.filter((entry): entry is RequestSnapshotEntry => entry.type === "request_snapshot");
	const providerRequestTerminals = branch.filter(
		(entry): entry is ProviderRequestTerminalEntry => entry.type === "provider_request_terminal",
	);
	const requestAtPosition: Array<RequestSnapshotEntry | undefined> = [];
	let currentRequest: RequestSnapshotEntry | undefined;
	for (let position = 0; position < branch.length; position += 1) {
		const entry = branch[position]!;
		if (entry.type === "request_snapshot") currentRequest = entry;
		requestAtPosition[position] = currentRequest;
	}
	const assistantToolCalls: SessionLifecycleAssistantToolCall[] = [];
	const providerResponses: SessionLifecycleProviderResponse[] = [];
	const assistantCallsByMessageCall = new Map<string, SessionLifecycleAssistantToolCall[]>();
	const pendingCallsByRequestAndCall = new Map<string, SessionLifecycleAssistantToolCall[]>();
	const completedCallsByRequestAndCall = new Map<string, SessionLifecycleAssistantToolCall>();
	const ambiguousResultEntryIds: string[] = [];
	const unmatchedResultEntryIds: string[] = [];
	const toolResults: SessionLifecycleToolResult[] = [];
	const createToolResult = (
		call: SessionLifecycleAssistantToolCall,
		entry: SessionMessageEntry,
		position: number,
	): SessionLifecycleToolResult => {
		if (entry.message.role !== "toolResult") throw new TypeError("Expected a tool result message entry.");
		return {
			requestId: call.requestId,
			assistantMessageEntryId: call.assistantMessageEntryId,
			callId: entry.message.toolCallId,
			resultMessageEntryId: entry.id,
			position,
			toolName: entry.message.toolName,
			isError: entry.message.isError,
			...(entry.message.isError
				? { errorKind: entry.message.errorKind ?? "tool_failure" }
				: entry.message.errorKind === undefined
					? {}
					: { errorKind: entry.message.errorKind }),
		};
	};
	for (let position = 0; position < branch.length; position += 1) {
		const entry = branch[position]!;
		if (entry.type !== "message") continue;
		if (entry.message.role === "assistant") {
			const request = requestAtPosition[position];
			if (request && entry.origin !== "local") {
				providerResponses.push({
					requestId: request.requestId,
					assistantMessageEntryId: entry.id,
					position,
					outcome:
						entry.message.stopReason === "aborted"
							? "aborted"
							: entry.message.stopReason === "error"
								? "error"
								: "completed",
				});
			}
			for (const block of entry.message.content) {
				if (block.type !== "toolCall") continue;
				const call: SessionLifecycleAssistantToolCall = {
					requestId: request?.requestId,
					assistantMessageEntryId: entry.id,
					callId: block.id,
					modelOrder: assistantToolCalls.length,
					position,
					toolName: block.name,
				};
				assistantToolCalls.push(call);
				const messageCallKey = assistantToolKey(call.assistantMessageEntryId, call.callId);
				const messageCalls = assistantCallsByMessageCall.get(messageCallKey) ?? [];
				messageCalls.push(call);
				assistantCallsByMessageCall.set(messageCallKey, messageCalls);
				const requestKey = requestCallKey(call.requestId, call.callId);
				const pendingCalls = pendingCallsByRequestAndCall.get(requestKey) ?? [];
				pendingCalls.push(call);
				pendingCallsByRequestAndCall.set(requestKey, pendingCalls);
			}
		} else if (entry.message.role === "toolResult") {
			const request = requestAtPosition[position];
			const requestKey = requestCallKey(request?.requestId, entry.message.toolCallId);
			const pendingCalls = pendingCallsByRequestAndCall.get(requestKey);
			if (pendingCalls?.length !== 1) {
				if (pendingCalls && pendingCalls.length > 1) ambiguousResultEntryIds.push(entry.id);
				else {
					const completedCall = completedCallsByRequestAndCall.get(requestKey);
					if (completedCall) toolResults.push(createToolResult(completedCall, entry, position));
					else unmatchedResultEntryIds.push(entry.id);
				}
				continue;
			}
			const call = pendingCalls.pop()!;
			completedCallsByRequestAndCall.set(requestKey, call);
			toolResults.push(createToolResult(call, entry, position));
		}
	}

	const toolsByIdentity = new Map<string, SessionLifecycleToolRecord>();
	const resultByIdentity = new Map<string, SessionLifecycleToolResult[]>();
	for (const result of toolResults) {
		const key = sessionLifecycleToolIdentityKey(result.requestId, result.assistantMessageEntryId!, result.callId);
		const results = resultByIdentity.get(key) ?? [];
		results.push(result);
		resultByIdentity.set(key, results);
	}
	for (const call of assistantToolCalls) {
		const key = sessionLifecycleToolIdentityKey(call.requestId, call.assistantMessageEntryId, call.callId);
		const record = toolsByIdentity.get(key) ?? createToolRecord();
		(record.assistantCalls as SessionLifecycleAssistantToolCall[]).push(call);
		const results = resultByIdentity.get(key);
		if (results) {
			(record.results as SessionLifecycleToolResult[]).push(...results);
			if (!record.result) record.result = results[0];
		}
		toolsByIdentity.set(key, record);
	}

	const legacyAliases = new Map<string, string>();
	const lifecycleRecord = (
		requestId: string,
		assistantMessageEntryId: string,
		callId: string,
	): SessionLifecycleToolRecord => {
		const key = sessionLifecycleToolIdentityKey(requestId, assistantMessageEntryId, callId);
		const direct = toolsByIdentity.get(key);
		if (direct) return direct;
		const messageCallKey = assistantToolKey(assistantMessageEntryId, callId);
		const candidates = assistantCallsByMessageCall.get(messageCallKey) ?? [];
		if (candidates.length === 1 && candidates[0]!.requestId === undefined) {
			const previousKey = legacyAliases.get(messageCallKey);
			if (previousKey !== undefined && previousKey !== key) {
				const unmatched = createToolRecord();
				toolsByIdentity.set(key, unmatched);
				return unmatched;
			}
			const legacyKey = sessionLifecycleToolIdentityKey(undefined, assistantMessageEntryId, callId);
			const legacyRecord = toolsByIdentity.get(legacyKey);
			if (legacyRecord) {
				toolsByIdentity.delete(legacyKey);
				toolsByIdentity.set(key, legacyRecord);
				legacyAliases.set(messageCallKey, key);
				return legacyRecord;
			}
		}
		const record = createToolRecord();
		toolsByIdentity.set(key, record);
		return record;
	};

	const compactionsById = new Map<string, SessionLifecycleCompactionRecord>();
	for (const entry of branch) {
		if (entry.type === "foreground_tool_start") {
			const record = lifecycleRecord(entry.requestId, entry.assistantMessageEntryId, entry.callId);
			(record.starts as ForegroundToolStartEntry[]).push(entry);
			if (!record.start) record.start = entry;
		} else if (entry.type === "foreground_tool_terminal") {
			const record = lifecycleRecord(entry.requestId, entry.assistantMessageEntryId, entry.callId);
			(record.terminals as ForegroundToolTerminalEntry[]).push(entry);
			if (!record.terminal) record.terminal = entry;
		} else if (entry.type === "compaction_start") {
			const record = compactionsById.get(entry.compactionId) ?? createCompactionRecord();
			(record.starts as CompactionStartEntry[]).push(entry);
			if (!record.start) record.start = entry;
			compactionsById.set(entry.compactionId, record);
		} else if (entry.type === "compaction_end") {
			const record = compactionsById.get(entry.compactionId) ?? createCompactionRecord();
			(record.ends as CompactionEndEntry[]).push(entry);
			if (!record.end) record.end = entry;
			compactionsById.set(entry.compactionId, record);
		}
	}
	return {
		branchEntryIds: branch.map((entry) => entry.id),
		entryPositions,
		entryTypes,
		entriesById,
		requestSnapshots,
		providerRequestTerminals,
		providerResponses,
		assistantToolCalls,
		toolResults,
		toolsByIdentity,
		compactionsById,
		ambiguousResultEntryIds,
		unmatchedResultEntryIds,
	};
}

function resultForRecord(record: SessionLifecycleToolRecord): SessionLifecycleToolResult | undefined {
	return record.result ?? record.results[0];
}

/**
 * Inspect the lifecycle receipts of `entries`. When they are a slice that starts mid-branch (one request's turns),
 * `precedes(id)` tells whether an entry lies on the branch before the slice: a compaction in the slice may keep a tail
 * that starts there, and that reference is sound, not dangling.
 */
export function inspectSessionLifecycle(
	entries: readonly SessionEntry[],
	leafId?: string | null,
	precedes?: (entryId: string) => boolean,
): SessionLifecycleInspection {
	const index = indexSessionLifecycle(entries, leafId);
	// An entry before the slice sits before every entry of it.
	const keptPosition = (entryId: string): number | undefined =>
		index.entryPositions.get(entryId) ?? (precedes?.(entryId) ? -1 : undefined);
	const duplicateRequestSnapshots: RequestSnapshotEntry[] = [];
	const requestIds = new Set<string>();
	const snapshotsByRequest = new Map<string, RequestSnapshotEntry>();
	for (const request of index.requestSnapshots) {
		if (requestIds.has(request.requestId)) duplicateRequestSnapshots.push(request);
		requestIds.add(request.requestId);
		if (!snapshotsByRequest.has(request.requestId)) snapshotsByRequest.set(request.requestId, request);
	}
	const responsesByRequest = new Map<string, SessionLifecycleProviderResponse[]>();
	for (const response of index.providerResponses) {
		const responses = responsesByRequest.get(response.requestId) ?? [];
		responses.push(response);
		responsesByRequest.set(response.requestId, responses);
	}
	const terminalsByRequest = new Map<string, ProviderRequestTerminalEntry[]>();
	for (const terminal of index.providerRequestTerminals) {
		const terminals = terminalsByRequest.get(terminal.requestId) ?? [];
		terminals.push(terminal);
		terminalsByRequest.set(terminal.requestId, terminals);
	}
	const unansweredProviderRequests: RequestSnapshotEntry[] = [];
	const unmatchedProviderRequestTerminals: ProviderRequestTerminalEntry[] = [];
	const duplicateProviderRequestTerminals: ProviderRequestTerminalEntry[] = [];
	const duplicateProviderResponses: SessionLifecycleProviderResponse[] = [];
	const mismatchedProviderRequestTerminals: string[] = [];
	const outOfOrderProviderRequestTerminals: string[] = [];
	for (const [requestId, terminals] of terminalsByRequest) {
		if (!snapshotsByRequest.has(requestId)) unmatchedProviderRequestTerminals.push(...terminals);
		if (terminals.length > 1) duplicateProviderRequestTerminals.push(...terminals.slice(1));
	}
	for (const request of index.requestSnapshots) {
		const responses = responsesByRequest.get(request.requestId) ?? [];
		const terminals = terminalsByRequest.get(request.requestId) ?? [];
		if (responses.length > 1) duplicateProviderResponses.push(...responses.slice(1));
		if (responses.length === 0 && terminals.length === 0) unansweredProviderRequests.push(request);
		const terminal = terminals[0];
		if (!terminal) continue;
		const requestPosition = index.entryPositions.get(request.id) ?? -1;
		const terminalPosition = index.entryPositions.get(terminal.id) ?? -1;
		if (terminalPosition <= requestPosition) outOfOrderProviderRequestTerminals.push(terminal.id);
		const response = responses[0];
		if (terminal.outcome === "interrupted") {
			if (response) mismatchedProviderRequestTerminals.push(terminal.id);
			continue;
		}
		if (
			!response ||
			terminal.assistantMessageEntryId !== response.assistantMessageEntryId ||
			terminal.outcome !== response.outcome
		) {
			mismatchedProviderRequestTerminals.push(terminal.id);
			continue;
		}
		if (terminalPosition <= response.position) outOfOrderProviderRequestTerminals.push(terminal.id);
	}
	const unmatchedToolStarts: ForegroundToolStartEntry[] = [];
	const unmatchedToolTerminals: ForegroundToolTerminalEntry[] = [];
	const duplicateToolStarts: ForegroundToolStartEntry[] = [];
	const duplicateToolTerminals: ForegroundToolTerminalEntry[] = [];
	const duplicateAssistantToolCalls: SessionLifecycleAssistantToolCall[] = [];
	const duplicateToolResults: SessionLifecycleToolResult[] = [];
	const mismatchedToolEntries: string[] = [];
	const outOfOrderToolEntries: string[] = [];
	const unstartedTools: SessionLifecycleUnstartedTool[] = [];
	const unknownToolOutcomes: SessionLifecycleUnknownToolOutcome[] = [];
	const terminalPromotions: SessionLifecycleTerminalPromotion[] = [];
	for (const record of index.toolsByIdentity.values()) {
		if (record.starts.length > 1) duplicateToolStarts.push(...record.starts.slice(1));
		if (record.terminals.length > 1) duplicateToolTerminals.push(...record.terminals.slice(1));
		if (record.assistantCalls.length > 1) duplicateAssistantToolCalls.push(...record.assistantCalls.slice(1));
		if (record.results.length > 1) duplicateToolResults.push(...record.results.slice(1));
		if (record.assistantCalls.length === 0) {
			unmatchedToolStarts.push(...record.starts);
			unmatchedToolTerminals.push(...record.terminals);
			continue;
		}
		const call = record.assistantCalls[0]!;
		const start = record.start;
		const terminal = record.terminal;
		const result = resultForRecord(record);
		if (start && start.toolName !== call.toolName) mismatchedToolEntries.push(start.id);
		if (terminal && terminal.toolName !== call.toolName) mismatchedToolEntries.push(terminal.id);
		if (result && result.toolName !== call.toolName) mismatchedToolEntries.push(result.resultMessageEntryId);
		if (start && index.entryPositions.get(start.id)! < call.position) outOfOrderToolEntries.push(start.id);
		if (terminal && start && index.entryPositions.get(terminal.id)! < index.entryPositions.get(start.id)!)
			outOfOrderToolEntries.push(terminal.id);
		if (result && result.position < call.position) outOfOrderToolEntries.push(result.resultMessageEntryId);
		if (terminal && result && (index.entryPositions.get(terminal.id) ?? -1) < result.position) {
			outOfOrderToolEntries.push(terminal.id);
		}
		if (terminal?.resultMessageEntryId !== undefined && !result)
			outOfOrderToolEntries.push(terminal.resultMessageEntryId);
		if (terminal && !start) mismatchedToolEntries.push(terminal.id);
		if (result) {
			if (!result.isError && result.errorKind !== undefined) {
				mismatchedToolEntries.push(result.resultMessageEntryId);
			}
			const terminalMatches =
				terminal?.resultMessageEntryId === result.resultMessageEntryId &&
				terminal.outcome === (result.isError ? "error" : "success") &&
				terminal.errorKind === result.errorKind;
			if (terminal && !terminalMatches) {
				mismatchedToolEntries.push(terminal.id);
			}
			if (start && !terminal) {
				terminalPromotions.push({
					...(start?.requestId === undefined && call.requestId === undefined
						? {}
						: { requestId: start?.requestId ?? call.requestId }),
					assistantMessageEntryId: call.assistantMessageEntryId,
					toolName: call.toolName,
					callId: call.callId,
					resultMessageEntryId: result.resultMessageEntryId,
					outcome: result.isError ? "error" : "success",
					...(result.errorKind === undefined ? {} : { errorKind: result.errorKind }),
				});
			}
		} else if (!start) {
			unstartedTools.push({
				requestId: call.requestId,
				assistantMessageEntryId: call.assistantMessageEntryId,
				toolName: call.toolName,
				callId: call.callId,
			});
		} else {
			if (terminal) mismatchedToolEntries.push(terminal.id);
			unknownToolOutcomes.push({
				requestId: call.requestId ?? start.requestId,
				assistantMessageEntryId: call.assistantMessageEntryId,
				toolName: call.toolName,
				callId: call.callId,
				startEntryId: start.id,
			});
		}
	}

	const unmatchedCompactionEnds: CompactionEndEntry[] = [];
	const duplicateCompactionStarts: CompactionStartEntry[] = [];
	const duplicateCompactionEnds: CompactionEndEntry[] = [];
	const outOfOrderCompactionEntries: string[] = [];
	const invalidCompactionReferences: string[] = [];
	const orphanedCompactions: CompactionStartEntry[] = [];
	for (const [compactionId, record] of index.compactionsById) {
		if (record.starts.length > 1) duplicateCompactionStarts.push(...record.starts.slice(1));
		if (record.ends.length > 1) duplicateCompactionEnds.push(...record.ends.slice(1));
		if (!record.start && record.end) unmatchedCompactionEnds.push(record.end);
		if (record.start) {
			const startPosition = index.entryPositions.get(record.start.id);
			const firstKeptPosition = keptPosition(record.start.firstKeptEntryId);
			if (firstKeptPosition === undefined || startPosition === undefined || firstKeptPosition >= startPosition) {
				invalidCompactionReferences.push(compactionId);
			}
			if (!record.end) orphanedCompactions.push(record.start);
			if (record.end?.outcome === "success") {
				const compactionPosition = record.end.compactionEntryId
					? index.entryPositions.get(record.end.compactionEntryId)
					: undefined;
				const compactionEntry = record.end.compactionEntryId
					? index.entriesById.get(record.end.compactionEntryId)
					: undefined;
				const finalFirstKeptPosition =
					compactionEntry?.type === "compaction" ? keptPosition(compactionEntry.firstKeptEntryId) : undefined;
				if (
					!record.end.compactionEntryId ||
					index.entryTypes.get(record.end.compactionEntryId) !== "compaction" ||
					compactionPosition === undefined ||
					startPosition === undefined ||
					compactionPosition <= startPosition ||
					(index.entryPositions.get(record.end.id) ?? -1) <= compactionPosition ||
					compactionEntry?.type !== "compaction" ||
					finalFirstKeptPosition === undefined ||
					finalFirstKeptPosition >= compactionPosition
				) {
					invalidCompactionReferences.push(compactionId);
				}
			}
			if (
				record.end &&
				startPosition !== undefined &&
				(index.entryPositions.get(record.end.id) ?? -1) < startPosition
			) {
				outOfOrderCompactionEntries.push(record.end.id);
			}
		}
	}
	const refusalReasons = [
		...(index.ambiguousResultEntryIds.length > 0 ? ["ambiguous tool-result association"] : []),
		...(index.unmatchedResultEntryIds.length > 0 ? ["unmatched tool-result association"] : []),
		...(duplicateRequestSnapshots.length > 0 ? ["duplicate request snapshots"] : []),
		...(unmatchedProviderRequestTerminals.length > 0 ? ["unmatched provider request terminals"] : []),
		...(duplicateProviderRequestTerminals.length > 0 ? ["duplicate provider request terminals"] : []),
		...(duplicateProviderResponses.length > 0 ? ["duplicate provider responses"] : []),
		...(mismatchedProviderRequestTerminals.length > 0 ? ["mismatched provider request terminals"] : []),
		...(outOfOrderProviderRequestTerminals.length > 0 ? ["out-of-order provider request lifecycle"] : []),
		...(unmatchedToolStarts.length > 0 ? ["unmatched lifecycle tool starts"] : []),
		...(unmatchedToolTerminals.length > 0 ? ["unmatched lifecycle tool terminals"] : []),
		...(duplicateToolStarts.length > 0 ? ["duplicate lifecycle tool starts"] : []),
		...(duplicateToolTerminals.length > 0 ? ["duplicate lifecycle tool terminals"] : []),
		...(duplicateAssistantToolCalls.length > 0 ? ["duplicate assistant tool calls"] : []),
		...(duplicateToolResults.length > 0 ? ["duplicate tool results"] : []),
		...(mismatchedToolEntries.length > 0 ? ["mismatched tool metadata"] : []),
		...(outOfOrderToolEntries.length > 0 ? ["out-of-order tool lifecycle"] : []),
		...(duplicateCompactionStarts.length > 0 ? ["duplicate compaction starts"] : []),
		...(duplicateCompactionEnds.length > 0 ? ["duplicate compaction ends"] : []),
		...(unmatchedCompactionEnds.length > 0 ? ["unmatched compaction ends"] : []),
		...(outOfOrderCompactionEntries.length > 0 ? ["out-of-order compaction lifecycle"] : []),
		...(invalidCompactionReferences.length > 0 ? ["invalid compaction references"] : []),
	];
	return {
		...index,
		refusalReasons,
		duplicateRequestSnapshots,
		unansweredProviderRequests,
		unmatchedProviderRequestTerminals,
		duplicateProviderRequestTerminals,
		duplicateProviderResponses,
		mismatchedProviderRequestTerminals,
		outOfOrderProviderRequestTerminals,
		unmatchedToolStarts,
		unmatchedToolTerminals,
		duplicateToolStarts,
		duplicateToolTerminals,
		duplicateAssistantToolCalls,
		duplicateToolResults,
		mismatchedToolEntries,
		outOfOrderToolEntries,
		unstartedTools,
		unknownToolOutcomes,
		unmatchedCompactionEnds,
		duplicateCompactionStarts,
		duplicateCompactionEnds,
		outOfOrderCompactionEntries,
		invalidCompactionReferences,
		orphanedCompactions,
		terminalPromotions,
		balanced:
			refusalReasons.length === 0 &&
			unansweredProviderRequests.length === 0 &&
			unstartedTools.length === 0 &&
			unknownToolOutcomes.length === 0 &&
			terminalPromotions.length === 0 &&
			orphanedCompactions.length === 0,
	};
}

export function planSessionLifecycleRepair(
	entries: readonly SessionEntry[],
	leafId?: string | null,
): SessionLifecycleRepairPlan {
	const inspection = inspectSessionLifecycle(entries, leafId);
	const refused = inspection.refusalReasons.length > 0;
	if (refused) {
		return {
			refused: true,
			refusalReasons: inspection.refusalReasons,
			providerRequestClosers: [],
			toolClosers: [],
			terminalPromotions: [],
			compactionClosers: [],
		};
	}
	const toolClosers: SessionLifecycleRepairPlan["toolClosers"][number][] = [
		...inspection.unstartedTools.map((tool) => ({
			...tool,
			code: (tool.requestId === undefined ? TOOL_OUTCOME_UNKNOWN : TOOL_NOT_STARTED) as
				| typeof TOOL_NOT_STARTED
				| typeof TOOL_OUTCOME_UNKNOWN,
		})),
		...inspection.unknownToolOutcomes.map((tool) => ({
			requestId: tool.requestId,
			assistantMessageEntryId: tool.assistantMessageEntryId,
			toolName: tool.toolName,
			callId: tool.callId,
			code: TOOL_OUTCOME_UNKNOWN as typeof TOOL_OUTCOME_UNKNOWN,
			sourceEntryId: tool.startEntryId,
		})),
	];
	return {
		refused: false,
		refusalReasons: [],
		providerRequestClosers: inspection.unansweredProviderRequests.map((request) => ({
			requestId: request.requestId,
			sourceEntryId: request.id,
			outcome: "interrupted" as const,
		})),
		toolClosers,
		terminalPromotions: inspection.terminalPromotions,
		compactionClosers: inspection.orphanedCompactions.map((start) => {
			const startPos = inspection.entryPositions.get(start.id);
			let committedCompactionId: string | undefined;
			if (startPos !== undefined) {
				for (let index = startPos + 1; index < inspection.branchEntryIds.length; index++) {
					const entryId = inspection.branchEntryIds[index]!;
					const entry = inspection.entriesById.get(entryId);
					if (!entry) continue;
					if (entry.type === "compaction_start") break;
					if (entry.type !== "compaction") continue;
					const keptPos = inspection.entryPositions.get(entry.firstKeptEntryId);
					if (keptPos !== undefined && keptPos < index) {
						committedCompactionId = entry.id;
						break;
					}
				}
			}
			return committedCompactionId !== undefined
				? {
						compactionId: start.compactionId,
						sourceEntryId: start.id,
						outcome: "success" as const,
						compactionEntryId: committedCompactionId,
					}
				: {
						compactionId: start.compactionId,
						sourceEntryId: start.id,
						outcome: "interrupted" as const,
					};
		}),
	};
}

import type { AgentMessage } from "../types.ts";
