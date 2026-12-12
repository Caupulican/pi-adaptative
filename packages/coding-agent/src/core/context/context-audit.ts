/**
 * Snapshot tool output once for the context report and the live prompt policy. A transcript entry
 * establishes provenance. Dropping output requires every referenced artifact to remain retrievable.
 */

import type { ToolResultMessage } from "@caupulican/pi-ai";
import { countHistoryWork, inheritHistoryWork } from "@caupulican/pi-ai/history-work";
import { estimateTokensFromChars } from "../../kernel/compaction/token-budget.ts";
import type { AgentMessage } from "../../kernel/index.ts";
import {
	type MessageHistoryVersion,
	messageHistoryVersion,
	unchangedMessagePrefix,
} from "../../kernel/message-revision.ts";
import { type ArtifactStore, readArtifactRefs } from "./context-artifacts.ts";
import type { ContextArtifactRef, ContextEvidenceRef, ContextItem } from "./context-item.ts";
import { evaluateRetentionEligibility, type RetentionEligibility } from "./context-retention.ts";
import { getToolResultArtifactIds, isPromptPolicyEnforced, measureToolResultText } from "./context-tool-result.ts";
import type { SessionToolResultEntrySnapshot } from "./session-tool-result-entries.ts";

export interface ContextAuditOptions {
	/** Current turn index (AgentSession's own per-run counter); used as `createdAtTurn`. */
	turnIndex: number;
	/** Session-scoped artifact store, if one has been constructed. Read-only here. */
	artifactStore?: ArtifactStore;
	/** Resolve the persisted session-entry id for a toolResult message's toolCallId, if known. */
	sessionEntryIdForToolCallId?: (toolCallId: string) => string | undefined;
}

export type PolicyHardConstraintCode = "missing_retrieval_path";

export interface ContextAuditItemReport {
	item: ContextItem;
	/** The source toolResult message's own id and position, always available (unlike refs). */
	toolCallId: string;
	messageIndex: number;
	artifactIds?: readonly string[];
	/** Coarse, store-free eligibility from context-retention.ts (treats any ref as retrievable). */
	retention: RetentionEligibility;
	/** Store-aware hard-constraint codes for keep_raw; always empty (no evaluated action restricts it), included for reportability. */
	keepRawHardConstraints: PolicyHardConstraintCode[];
	/** Store-aware hard-constraint codes for pack_to_artifact; empty means no hard rejection. */
	packToArtifactHardConstraints: PolicyHardConstraintCode[];
	/** Store-aware hard-constraint codes for drop_from_prompt; empty means no hard rejection. */
	dropFromPromptHardConstraints: PolicyHardConstraintCode[];
	/** Store-aware hard-constraint codes for summarize; empty means no hard rejection. */
	summarizeHardConstraints: PolicyHardConstraintCode[];
}

export interface ContextAuditReport {
	turnIndex: number;
	items: ContextAuditItemReport[];
}

interface AuditToolIdentity {
	itemId: string;
	toolCallId: string;
	messageIndex: number;
	isError: boolean;
	alreadyEnforced: boolean;
}

interface ToolRow extends AuditToolIdentity {
	toolName: string;
	artifactIds: readonly string[];
	tokenEstimate: number;
	byteEstimate: number;
}

function measureToolResult(message: ToolResultMessage, messageIndex: number): ToolRow {
	const { parts, originalChars, separators } = measureToolResultText(message);
	// Every separator is a one-byte newline, so a surrogate pair cannot span blocks.
	let byteEstimate = separators;
	for (const part of parts) byteEstimate += Buffer.byteLength(part);
	return {
		itemId: `tool-output:${message.toolCallId}`,
		isError: message.isError,
		alreadyEnforced: isPromptPolicyEnforced(message.details),
		toolCallId: message.toolCallId,
		toolName: message.toolName,
		messageIndex,
		artifactIds: getToolResultArtifactIds(message.details),
		tokenEstimate: estimateTokensFromChars(originalChars),
		byteEstimate,
	};
}

function evaluateRow(
	row: ToolRow,
	turnIndex: number,
	artifacts: readonly ContextArtifactRef[],
	sessionEntryId: string | undefined,
	storeAvailable: boolean,
): ContextAuditItemReport {
	const { messageIndex } = row;
	const [artifact, ...additionalArtifacts] = artifacts;
	let primaryRef: ContextEvidenceRef | undefined = artifact && { type: "artifact", ref: { ...artifact } };
	const evidenceRefs: ContextEvidenceRef[] = additionalArtifacts.map((ref) => ({ type: "artifact", ref: { ...ref } }));
	if (sessionEntryId) {
		const transcriptRef: ContextEvidenceRef = {
			type: "transcript",
			ref: { sessionEntryId, messageIndex },
		};
		if (!primaryRef) primaryRef = transcriptRef;
		else evidenceRefs.push(transcriptRef);
	}

	const item: ContextItem = {
		id: row.itemId,
		kind: "tool_output",
		retentionClass: "ephemeral",
		source: "tool",
		// Only stored artifacts carry the original creation turn.
		createdAtTurn: artifact?.createdAtTurn ?? turnIndex,
		summary: `${row.toolName} tool result`,
		primaryRef,
		evidenceRefs: evidenceRefs.length > 0 ? evidenceRefs : undefined,
		tokenEstimate: row.tokenEstimate,
		byteEstimate: row.byteEstimate,
	};

	// Packing can create the first artifact. Dropping raw output requires an existing, complete set.
	return {
		item,
		toolCallId: row.toolCallId,
		messageIndex: row.messageIndex,
		...(row.artifactIds.length > 1 ? { artifactIds: row.artifactIds } : {}),
		retention: evaluateRetentionEligibility(item),
		keepRawHardConstraints: [],
		packToArtifactHardConstraints: storeAvailable ? [] : ["missing_retrieval_path"],
		dropFromPromptHardConstraints:
			artifacts.length && artifacts.length === row.artifactIds.length ? [] : ["missing_retrieval_path"],
		summarizeHardConstraints: [],
	};
}

interface AuditIndex {
	rows: ToolRow[];
	artifactRows: ToolRow[];
	artifactIds: Set<string>;
}

function emptyIndex(): AuditIndex {
	return { rows: [], artifactRows: [], artifactIds: new Set() };
}

function appendRow(index: AuditIndex, row: ToolRow): void {
	index.rows.push(row);
	if (row.artifactIds.length) {
		index.artifactRows.push(row);
		for (const id of row.artifactIds) index.artifactIds.add(id);
	}
}

/** A rewrite gets its own index so earlier reports keep their ordering and extent. */
function forkIndex(index: AuditIndex, unchanged: number): AuditIndex {
	const fork = emptyIndex();
	for (const row of index.rows) {
		if (row.messageIndex >= unchanged) break;
		appendRow(fork, row);
	}
	return fork;
}

function indexSuffix(
	index: AuditIndex,
	messages: readonly AgentMessage[],
	start: number,
	offset = 0,
	workOwner = messages,
): void {
	countHistoryWork(workOwner, "auditSourceRowsVisited", messages.length - start);
	// Measure before publishing. A malformed tool result must not leave a partially appended index on retry.
	const appended: ToolRow[] = [];
	for (let i = start; i < messages.length; i++) {
		const message = messages[i];
		if (message.role === "toolResult") appended.push(measureToolResult(message, offset + i));
	}
	for (const row of appended) appendRow(index, row);
}

export interface AuditPolicyView {
	readonly count: number;
	all(): ContextAuditItemReport[];
	candidates(): readonly ContextAuditItemReport[];
	identities(): Iterable<AuditToolIdentity>;
	matchesSource(messages: readonly AgentMessage[]): boolean;
}

const policyRows = new WeakMap<ContextAuditReport, AuditPolicyView>();
export function auditPolicyView(report: ContextAuditReport): AuditPolicyView | undefined {
	return policyRows.get(report);
}

/** Internal policy projections must be independent of edits to published debug rows. */
export function auditItemsForPolicy(report: ContextAuditReport): readonly ContextAuditItemReport[] {
	return auditPolicyView(report)?.all() ?? report.items;
}

/** Capture external metadata now. Lazy readers must see the store and transcript as of this request. */
function captureReport(
	index: AuditIndex,
	messages: readonly AgentMessage[],
	{ turnIndex, artifactStore, sessionEntryIdForToolCallId }: ContextAuditOptions,
	defer: boolean,
	transients?: readonly AgentMessage[],
): ContextAuditReport {
	const segments = [{ index, end: index.rows.length, artifactEnd: index.artifactRows.length }];
	let artifactIds = index.artifactIds;
	if (transients?.length) {
		const tail = emptyIndex();
		indexSuffix(tail, transients, 0, messages.length, messages);
		segments.push({ index: tail, end: tail.rows.length, artifactEnd: tail.artifactRows.length });
		if (artifactStore && tail.artifactIds.size) {
			artifactIds = new Set(index.artifactIds);
			for (const id of tail.artifactIds) artifactIds.add(id);
		}
	}
	const storeAvailable = artifactStore !== undefined;
	const artifacts = artifactStore && artifactIds.size ? readArtifactRefs(artifactStore, artifactIds) : undefined;
	if (artifacts) countHistoryWork(messages, "auditArtifactRefsChecked", artifactIds.size);
	function evaluate(row: ToolRow): ContextAuditItemReport {
		const resolved = artifacts ? row.artifactIds.flatMap((id) => artifacts.get(id) ?? []) : [];
		return evaluateRow(row, turnIndex, resolved, sessionEntryIdForToolCallId?.(row.toolCallId), storeAvailable);
	}
	let canonical: ContextAuditItemReport[] | undefined;
	function materialize(): ContextAuditItemReport[] {
		if (canonical) return canonical;
		const result: ContextAuditItemReport[] = [];
		for (const { index, end } of segments) {
			countHistoryWork(report, "auditRowsMaterialized", end);
			for (let i = 0; i < end; i++) {
				result.push(evaluate(index.rows[i]));
			}
		}
		canonical = result;
		return canonical;
	}
	let published: ContextAuditItemReport[] | undefined;
	const report: ContextAuditReport = {
		turnIndex,
		get items() {
			published ??= structuredClone(materialize());
			return published;
		},
	};
	inheritHistoryWork(messages, report);
	const sourceVersion = !segments[1]?.end ? messageHistoryVersion(messages) : undefined;
	let candidates: ContextAuditItemReport[] | undefined;
	policyRows.set(report, {
		count: segments.reduce((n, segment) => n + segment.end, 0),
		all: materialize,
		matchesSource: (source) => sourceVersion !== undefined && messageHistoryVersion(source) === sourceVersion,
		*identities() {
			for (const { index, end } of segments) {
				for (let i = 0; i < end; i++) yield index.rows[i];
			}
		},
		candidates() {
			if (candidates) return candidates;
			const result: ContextAuditItemReport[] = [];
			if (artifacts?.size) {
				for (const { index, artifactEnd } of segments) {
					for (let i = 0; i < artifactEnd; i++) {
						const row = index.artifactRows[i];
						if (row.artifactIds.every((id) => artifacts.has(id))) result.push(evaluate(row));
					}
				}
			}
			countHistoryWork(report, "auditRowsMaterialized", result.length);
			candidates = result;
			return result;
		},
	});
	if (!defer) materialize();
	return report;
}

/** Full, independent recomputation for explicit diagnostics and caller-owned inputs. */
export function runContextAudit(messages: readonly AgentMessage[], options: ContextAuditOptions): ContextAuditReport {
	const index = emptyIndex();
	indexSuffix(index, messages, 0);
	return captureReport(index, messages, options, false);
}

/** Request-local reports share measured immutable tool facts up to the captured row count. */
export class ContextAuditHistory {
	private index = emptyIndex();
	private version: MessageHistoryVersion | undefined;
	private length = 0;

	capture(
		messages: readonly AgentMessage[],
		options: Omit<ContextAuditOptions, "sessionEntryIdForToolCallId">,
		sessionEntries?: SessionToolResultEntrySnapshot,
		transients?: readonly AgentMessage[],
	): ContextAuditReport {
		const version = messageHistoryVersion(messages);
		const snapshotOptions = { ...options, sessionEntryIdForToolCallId: sessionEntries?.resolve };
		if (!version) {
			this.clear();
			const index = emptyIndex();
			countHistoryWork(messages, "oldRowsRead", messages.length);
			indexSuffix(index, messages, 0);
			return captureReport(index, messages, snapshotOptions, true, transients);
		}
		const unchanged = this.version ? unchangedMessagePrefix(this.version, version) : 0;
		const start = Math.min(unchanged, this.length);
		const index = start < this.length ? forkIndex(this.index, start) : this.index;
		if (start < this.length)
			countHistoryWork(messages, "oldRowsRead", index.rows.length + Math.min(this.length, messages.length) - start);
		indexSuffix(index, messages, start);
		this.version = version;
		this.length = messages.length;
		this.index = index;
		return captureReport(index, messages, snapshotOptions, true, transients);
	}

	clear(): void {
		this.index = emptyIndex();
		this.version = undefined;
		this.length = 0;
	}
}
