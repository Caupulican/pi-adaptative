/**
 * Evidence retention projection.
 *
 * Turns a live session branch into the tool call/result pairs the EvidenceRetentionPlanner reasons
 * about, and applies its decisions to branch and summary-message projections. The projected branch
 * is a planner/audit view; the durable compaction cut always comes from the raw branch. Conforms to
 * COMPACTION_LIVE_PATH.md and RCG-030..RCG-035.
 *
 * Only tool call/result pairs are ever eligible. Every other entry — user turns, durable owner rule
 * records, charter provenance, checkpoints — passes through untouched, which is what pins them.
 */

import type { AssistantMessage, ToolCall, ToolResultMessage } from "@caupulican/pi-ai";
import { estimateStringTokens } from "../../kernel/compaction/token-budget.ts";
import { isWholePathCompaction } from "../../kernel/session/session-context-builder.ts";
import type { SessionEntry } from "../../kernel/session/session-entries.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import type {
	EvidenceRetentionDecision,
	RetentionDisposition,
	ToolCallResultPair,
} from "./evidence-retention-planner.ts";

/** Deterministic pin inputs owned by the host, independent of any semantic judgment. */
export interface RetentionPinContext {
	/** Unresolved proof obligations; any pair naming one is pinned. */
	readonly unresolvedProofObligations?: readonly string[];
	/** Tool names whose evidence the host always retains exactly. */
	readonly pinnedToolNames?: readonly string[];
	/** Trailing pairs never offered to the planner. */
	readonly preserveRecentPairs?: number;
}

const DEFAULT_PRESERVE_RECENT_PAIRS = 12;

/** Session custom-entry type carrying the applied retention audit. */
export const RETENTION_AUDIT_CUSTOM_TYPE = "evidence-retention-audit";

/** Host surfaces whose results carry live execution state the next transition owner still needs. */
const ALWAYS_PINNED_TOOL_NAMES: readonly string[] = [
	"delegate",
	"delegate_status",
	"goal",
	"task_steps",
	"task_directory",
	"memory",
];

interface BranchToolCallSite {
	readonly entryIndex: number;
	readonly call: ToolCall;
}

function entryMessage(entry: SessionEntry): AssistantMessage | ToolResultMessage | undefined {
	if (entry.type !== "message") return undefined;
	const message = entry.message as { role?: string };
	if (message.role === "assistant" || message.role === "toolResult") {
		return entry.message as AssistantMessage | ToolResultMessage;
	}
	return undefined;
}

function resultText(result: ToolResultMessage): string {
	return result.content
		.map((block) => (block.type === "text" ? block.text : ""))
		.join("")
		.trim();
}

/**
 * Index of the first entry not yet covered by the latest whole-path compaction on `branch`, or 0.
 * Matches `compaction.ts` boundary computation so already-compacted pairs are never re-evaluated.
 */
export function findLastCompactionBoundary(branch: readonly SessionEntry[]): number {
	let prevCompactionIndex = -1;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry?.type === "compaction" && isWholePathCompaction(branch, entry)) {
			prevCompactionIndex = i;
			break;
		}
	}
	if (prevCompactionIndex < 0) return 0;
	const prevCompaction = branch[prevCompactionIndex]!;
	if (prevCompaction.type !== "compaction") return 0;
	const firstKeptEntryIndex = branch.findIndex((entry) => entry.id === prevCompaction.firstKeptEntryId);
	return firstKeptEntryIndex >= 0 ? firstKeptEntryIndex : prevCompactionIndex + 1;
}

/**
 * Pairs every tool call on the branch with its result, in branch order.
 * A call with no result is not a pair: it is an open operation and is never eligible.
 */
export function collectToolCallResultPairs(
	branch: readonly SessionEntry[],
	pins: RetentionPinContext = {},
	range?: { readonly startIndex?: number; readonly endIndex?: number },
): readonly ToolCallResultPair[] {
	const callSites = new Map<string, BranchToolCallSite>();
	const pairs: ToolCallResultPair[] = [];
	const pinnedToolNames = new Set([...ALWAYS_PINNED_TOOL_NAMES, ...(pins.pinnedToolNames ?? [])]);
	const obligations = pins.unresolvedProofObligations ?? [];
	const startIndex = Math.max(0, range?.startIndex ?? 0);
	const endIndex = Math.min(branch.length, range?.endIndex ?? branch.length);

	for (let index = startIndex; index < endIndex; index++) {
		const message = entryMessage(branch[index]!);
		if (!message) continue;
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "toolCall") callSites.set(block.id, { entryIndex: index, call: block });
			}
			continue;
		}

		const site = callSites.get(message.toolCallId);
		if (!site) continue;
		const text = resultText(message);
		const mentionsObligation = obligations.some(
			(obligation) => obligation.length > 0 && (text.includes(obligation) || message.toolName === obligation),
		);
		pairs.push({
			callId: message.toolCallId,
			toolName: message.toolName,
			callPayload: site.call.arguments,
			resultPayload: text,
			tokens: estimateStringTokens(text),
			occurredAt: new Date(message.timestamp).toISOString(),
			hasError: message.isError === true,
			isProofObligation: mentionsObligation || pinnedToolNames.has(message.toolName),
		});
	}

	return pairs;
}

/** The recency window the planner must treat as pinned for this branch. */
export function resolvePreserveRecentPairs(pins: RetentionPinContext = {}): number {
	return pins.preserveRecentPairs ?? DEFAULT_PRESERVE_RECENT_PAIRS;
}

function truncatedResultText(original: string, decision: EvidenceRetentionDecision | undefined): string {
	const reference = decision?.artifactRef ? ` Full evidence retained at ${decision.artifactRef}.` : "";
	return `[compaction] Result elided by evidence-preserving compaction (${original.length} bytes).${reference}`;
}

export interface AppliedRetentionProjection {
	readonly branch: SessionEntry[];
	readonly droppedCallIds: readonly string[];
	readonly truncatedCallIds: readonly string[];
}

export interface AppliedRetentionMessages {
	readonly messages: AgentMessage[];
	readonly droppedCallIds: readonly string[];
	readonly truncatedCallIds: readonly string[];
}

function createRetentionMessageProjector(decisions: readonly EvidenceRetentionDecision[]) {
	const byCallId = new Map<string, RetentionDisposition>();
	const artifactRefs = new Map<string, EvidenceRetentionDecision>();
	const dropped = new Set<string>();
	const truncated = new Set<string>();
	for (const decision of decisions) {
		if (decision.disposition === "keep_exact") continue;
		byCallId.set(decision.callId, decision.disposition);
		artifactRefs.set(decision.callId, decision);
	}

	const projectMessage = (message: AgentMessage): AgentMessage | undefined => {
		if (message.role === "assistant") {
			const keptContent = message.content.filter(
				(block) => !(block.type === "toolCall" && byCallId.get(block.id) === "drop_pair"),
			);
			if (keptContent.length === message.content.length) return message;
			for (const block of message.content) {
				if (block.type === "toolCall" && byCallId.get(block.id) === "drop_pair") dropped.add(block.id);
			}
			return keptContent.length > 0 ? { ...message, content: keptContent } : undefined;
		}
		if (message.role !== "toolResult") return message;

		const disposition = byCallId.get(message.toolCallId);
		if (disposition === "drop_pair") {
			dropped.add(message.toolCallId);
			return undefined;
		}
		if (disposition !== "keep_call_truncate_result") return message;
		truncated.add(message.toolCallId);
		const decision = artifactRefs.get(message.toolCallId);
		return {
			...message,
			content: [{ type: "text", text: truncatedResultText(resultText(message), decision) }],
		};
	};
	const projectMessages = (messages: readonly AgentMessage[]): AppliedRetentionMessages => {
		const projected: AgentMessage[] = [];
		for (const message of messages) {
			const nextMessage = projectMessage(message);
			if (nextMessage) projected.push(nextMessage);
		}
		return { messages: projected, droppedCallIds: [...dropped], truncatedCallIds: [...truncated] };
	};
	return {
		projectMessage,
		projectMessages,
		getDroppedCallIds: () => [...dropped],
		getTruncatedCallIds: () => [...truncated],
	};
}

/** Applies the branch's evidence decisions to exactly the message span selected for summarization. */
export function applyRetentionDecisionsToMessages(
	messages: readonly AgentMessage[],
	decisions: readonly EvidenceRetentionDecision[],
): AppliedRetentionMessages {
	return createRetentionMessageProjector(decisions).projectMessages(messages);
}

/**
 * Applies retention decisions to a branch projection.
 *
 * `drop_pair` removes the tool call and its result together, so no orphaned call or result can
 * reach the provider. `keep_call_truncate_result` keeps the call verbatim and replaces the result
 * body with a bounded reference. `keep_exact` and every unlisted entry are untouched.
 *
 * A removed entry can be the scope start (`scopeStartEntryId`) of a later compaction on the branch, such as an ICM
 * turn that began at a tool result. The projected scope then starts where that entry stood: at the next retained
 * entry, which the compaction is re-anchored to, so the projection never names an entry it does not contain.
 */
export function applyRetentionDecisionsToBranch(
	branch: readonly SessionEntry[],
	decisions: readonly EvidenceRetentionDecision[],
): AppliedRetentionProjection {
	if (decisions.every((decision) => decision.disposition === "keep_exact")) {
		return { branch: [...branch], droppedCallIds: [], truncatedCallIds: [] };
	}
	const projectMessages = createRetentionMessageProjector(decisions);
	const projected: SessionEntry[] = [];
	let retainedParentId: string | null = null;
	const scopeStarts = new Set<string>();
	for (const entry of branch) {
		if (entry.type === "compaction" && entry.scopeStartEntryId !== undefined)
			scopeStarts.add(entry.scopeStartEntryId);
	}
	const removedScopeStarts: string[] = [];
	const scopeStartReplacements = new Map<string, string>();

	for (const entry of branch) {
		const message = entryMessage(entry);
		let nextEntry: SessionEntry = entry;

		if (message) {
			const projectedMessage = projectMessages.projectMessage(message);
			if (!projectedMessage) {
				if (scopeStarts.has(entry.id)) removedScopeStarts.push(entry.id);
				continue;
			}
			if (projectedMessage !== message) {
				nextEntry = { ...entry, message: projectedMessage } as SessionEntry;
			}
		}
		for (const removed of removedScopeStarts.splice(0)) scopeStartReplacements.set(removed, nextEntry.id);
		if (nextEntry.type === "compaction" && nextEntry.scopeStartEntryId !== undefined) {
			const replacement = scopeStartReplacements.get(nextEntry.scopeStartEntryId);
			if (replacement !== undefined) nextEntry = { ...nextEntry, scopeStartEntryId: replacement };
		}

		// Removing entries breaks ancestry for everything downstream; relink the linear branch while
		// preserving every retained entry id.
		const parentId = (nextEntry as { parentId?: string | null }).parentId ?? null;
		projected.push(
			parentId === retainedParentId ? nextEntry : ({ ...nextEntry, parentId: retainedParentId } as SessionEntry),
		);
		retainedParentId = (nextEntry as { id?: string }).id ?? retainedParentId;
	}

	return {
		branch: projected,
		droppedCallIds: projectMessages.getDroppedCallIds(),
		truncatedCallIds: projectMessages.getTruncatedCallIds(),
	};
}
