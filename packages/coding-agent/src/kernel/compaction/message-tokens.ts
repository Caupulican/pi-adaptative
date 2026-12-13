/** Per-message estimates, provider usage anchors and incremental totals for a live transcript. */
import type { Usage } from "@caupulican/pi-ai/types";
import { messageContentRevision } from "../message-revision.ts";
import { PrefixFold, PrefixFoldByFirstItem } from "../prefix-fold.ts";
import { ESTIMATED_IMAGE_CHARS } from "../provider-request-estimator.ts";
import type { SessionEntry } from "../session/session-entries.ts";
import type { AgentMessage } from "../types.ts";
import { estimateTokensFromChars } from "./token-budget.ts";

/**
 * Calculate total context tokens from usage.
 * Uses the native totalTokens field when available, falls back to computing from components.
 */
export function calculateContextTokens(usage: Usage): number {
	return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/**
 * Get usage from an assistant message if available.
 * Skips aborted and error messages as they don't have valid usage data.
 */
function getAssistantUsage(msg: AgentMessage): Usage | undefined {
	if (msg.role !== "assistant" || msg.stopReason === "aborted" || msg.stopReason === "error" || !msg.usage) return;
	const tokens = calculateContextTokens(msg.usage);
	return Number.isFinite(tokens) && tokens > 0 ? msg.usage : undefined;
}

/**
 * Find the last non-aborted assistant message usage from session entries.
 */
export function getLastAssistantUsage(entries: SessionEntry[]): Usage | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "message") {
			const usage = getAssistantUsage(entry.message);
			if (usage) return usage;
		}
	}
	return undefined;
}

export interface ContextUsageEstimate {
	tokens: number;
	usageTokens: number;
	trailingTokens: number;
	lastUsageIndex: number | null;
}

/**
 * Find the newest assistant usage that still describes the current message prefix.
 *
 * Compaction can insert a newer summary before retained older messages. Usage recorded by an
 * assistant before that inserted message describes the pre-compaction prefix and must not anchor
 * the rebuilt context estimate. Walking forward lets the newest timestamp in the prefix invalidate
 * those stale usage blocks while still accepting the first response produced after compaction.
 */
export function getApplicableAssistantUsageInfo(
	messages: readonly AgentMessage[],
): { usage: Usage; index: number } | undefined {
	const scan = createUsageScan();
	for (let index = 0; index < messages.length; index++) scanUsage(scan, messages[index], index);
	return scan.usageInfo;
}

interface UsageScan {
	latestPrefixTimestamp: number;
	usageInfo: { usage: Usage; index: number } | undefined;
}

function createUsageScan(): UsageScan {
	return { latestPrefixTimestamp: Number.NEGATIVE_INFINITY, usageInfo: undefined };
}

function scanUsage(scan: UsageScan, message: AgentMessage, index: number): void {
	const usage = getAssistantUsage(message);
	if (usage && message.timestamp >= scan.latestPrefixTimestamp) scan.usageInfo = { usage, index };
	scan.latestPrefixTimestamp = Math.max(scan.latestPrefixTimestamp, message.timestamp);
}

/**
 * The same answer as {@link getApplicableAssistantUsageInfo}, replayed only over the messages
 * appended since the previous call on this finder. The walk is a left fold whose state is one
 * timestamp and one candidate, so an append-only history never re-reads its prefix. One finder
 * per call site: each site hands it one lineage of arrays.
 */
export function createApplicableAssistantUsageFinder(): (
	messages: readonly AgentMessage[],
) => { usage: Usage; index: number } | undefined {
	const fold = new PrefixFold<AgentMessage, UsageScan>(createUsageScan, scanUsage);
	return (messages) => fold.fold(messages).usageInfo;
}

/** A provider reading covers the prefix only. Count later messages on the same basis as raw history. */
function contextUsage(
	messages: readonly AgentMessage[],
	anchor: UsageScan["usageInfo"],
	totals?: MessageTokenTotals,
): ContextUsageEstimate {
	if (!anchor) {
		const tokens = totals ? totals.measure(messages).tokens : estimateCharacterTokens(messages);
		return { tokens, usageTokens: 0, trailingTokens: tokens, lastUsageIndex: null };
	}
	const usageTokens = calculateContextTokens(anchor.usage);
	let trailingTokens = 0;
	for (let index = anchor.index + 1; index < messages.length; index++) {
		const message = messages[index]!;
		trailingTokens += totals ? totals.tokensFor(message) : estimateTokens(message);
	}
	return { tokens: usageTokens + trailingTokens, usageTokens, trailingTokens, lastUsageIndex: anchor.index };
}

export function estimateContextTokens(messages: readonly AgentMessage[]): ContextUsageEstimate {
	return contextUsage(messages, getApplicableAssistantUsageInfo(messages));
}

function estimateTextAndImageContentChars(content: string | Array<{ type: string; text?: string }>): number {
	if (typeof content === "string") return content.length;

	let chars = 0;
	for (const block of content) {
		if (block.type === "text" && block.text) {
			chars += block.text.length;
		} else if (block.type === "image") {
			chars += ESTIMATED_IMAGE_CHARS;
		}
	}
	return chars;
}

/**
 * Estimate token count for a message using chars/4 heuristic.
 * This is a rough planning heuristic; code and structured text can be denser than 4 chars/token,
 * so callers that must stay under a provider bound need additional headroom.
 */
export function estimateTokens(message: AgentMessage): number {
	let chars = 0;
	switch (message.role) {
		case "user":
		case "custom":
		case "toolResult":
			chars = estimateTextAndImageContentChars(message.content);
			break;
		case "assistant":
			for (const block of message.content) {
				if (block.type === "text") chars += block.text.length;
				else if (block.type === "thinking") chars += block.thinking.length;
				else if (block.type === "toolCall") chars += block.name.length + JSON.stringify(block.arguments).length;
			}
			break;
		case "bashExecution":
			chars = message.command.length + message.output.length;
			break;
		case "branchSummary":
		case "compactionSummary":
			chars = message.summary.length;
			break;
		default:
			message satisfies never;
	}
	return estimateTokensFromChars(chars);
}

/**
 * Estimate pure character-based token count across a message list without provider usage metadata.
 * Used when comparing pre- and post-compaction message volume on an identical basis or measuring
 * compactable message tokens separately from the non-compactable request envelope.
 */
export function estimateCharacterTokens(messages: readonly AgentMessage[]): number {
	let total = 0;
	for (const message of messages) {
		total += estimateTokens(message);
	}
	return total;
}

/** Keep usage and raw totals separate. A provider anchor must never inflate a history-size comparison. */
export class MessageTokenTotals {
	private readonly findUsage = createApplicableAssistantUsageFinder();
	private readonly memo = new WeakMap<AgentMessage, { revision: number; tokens: number }>();
	private readonly totals = new PrefixFoldByFirstItem<AgentMessage, { tokens: number; requests: number }>(
		() => ({ tokens: 0, requests: 0 }),
		(total, message) => {
			total.tokens += this.tokensFor(message);
			if (message.role === "assistant") total.requests++;
		},
	);

	estimateContext(messages: readonly AgentMessage[]): ContextUsageEstimate {
		return contextUsage(messages, this.findUsage(messages), this);
	}

	tokensFor(message: AgentMessage): number {
		const revision = messageContentRevision(message);
		const cached = this.memo.get(message);
		if (cached?.revision === revision) return cached.tokens;
		const tokens = estimateTokens(message);
		this.memo.set(message, { revision, tokens });
		return tokens;
	}

	/** The retained totals advance on later measures of the same lineage. */
	measure(messages: readonly AgentMessage[]): Readonly<{ tokens: number; requests: number }> {
		return this.totals.fold(messages);
	}
}
