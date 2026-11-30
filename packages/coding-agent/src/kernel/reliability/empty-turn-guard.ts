/**
 * Detects consecutive empty or reasoning-only assistant turns so thinking loops cannot spin indefinitely.
 */

import type { AssistantMessage } from "@caupulican/pi-ai/types";
import { isAssistantCommentary } from "../assistant-answer.ts";
import type { AgentRunawayStopInfo } from "../loop-config.ts";
import type { AgentMessage } from "../types.ts";

export const MAX_CONSECUTIVE_EMPTY_TURNS = 2;

/** Whether an assistant message carries neither tool calls nor visible non-commentary text. */
export function isAssistantReplyEmpty(message: Pick<AssistantMessage, "role" | "content">): boolean {
	if (message.role !== "assistant") return false;
	return !message.content.some(
		(block) =>
			block.type === "toolCall" ||
			(block.type === "text" && !isAssistantCommentary(block) && block.text.trim().length > 0),
	);
}

/** Whether the run's last message is an assistant reply that carries no visible text and no tool call. */
export function endedOnEmptyReply(messages: readonly AgentMessage[]): boolean {
	const last = messages.at(-1);
	if (last?.role !== "assistant") return false;
	return isAssistantReplyEmpty(last);
}

export interface EmptyTurnCheckResult {
	readonly streak: number;
	readonly exceeded: boolean;
}

/** Build the runaway stop payload emitted when consecutive empty replies reach the limit. */
export function consecutiveEmptyRepliesStopInfo(streak: number): AgentRunawayStopInfo {
	return { reason: "consecutive_empty_replies", signature: "consecutive_empty_replies", repeats: streak };
}

/** Track consecutive empty continuation passes across separate runs and fire runaway handling when the limit hits. */
export function createEmptyPassRunawayTracker(
	onRunaway?: (info: AgentRunawayStopInfo) => void,
	limit = MAX_CONSECUTIVE_EMPTY_TURNS,
): { record(endedEmpty: boolean): boolean } {
	let consecutiveEmptyPasses = 0;
	return {
		record(endedEmpty: boolean): boolean {
			consecutiveEmptyPasses = endedEmpty ? consecutiveEmptyPasses + 1 : 0;
			if (limit > 0 && consecutiveEmptyPasses >= limit) {
				consecutiveEmptyPasses = 0;
				onRunaway?.(consecutiveEmptyRepliesStopInfo(limit));
				return true;
			}
			return false;
		},
	};
}

/** Canonical durable goal blocked reason string for a harness runaway stop guard. */
export function formatRunawayGoalReason(info: AgentRunawayStopInfo): string {
	if (info.reason === "provider_turn_limit") {
		return `provider_turn_limit: reached the explicit ${info.repeats}-request provider-turn limit`;
	}
	if (info.reason === "stagnant_tool_cycle") {
		return `stagnant_tool_cycle: repeated tool-call signature ${info.signature} with identical results`;
	}
	if (info.reason === "consecutive_empty_replies") {
		return "consecutive_empty_replies: model produced empty replies without visible text or tool calls";
	}
	return `runaway_tool_loop: repeated tool-call signature ${info.signature} without progress`;
}

/** Lazily initialize the tracker on a continuation snapshot and record one completed assistant turn. */
export function recordConsecutiveEmptyTurn(
	state: { emptyTurnTracker?: EmptyTurnTracker },
	message: AssistantMessage,
): EmptyTurnCheckResult {
	state.emptyTurnTracker ??= new EmptyTurnTracker();
	return state.emptyTurnTracker.recordTurn(message);
}

/** Lazily initialize the tracker on a continuation snapshot and return runaway stop info if exceeded. */
export function nextEmptyTurnStop(
	state: { emptyTurnTracker?: EmptyTurnTracker },
	message: AssistantMessage,
): AgentRunawayStopInfo | undefined {
	const result = recordConsecutiveEmptyTurn(state, message);
	return result.exceeded ? consecutiveEmptyRepliesStopInfo(result.streak) : undefined;
}

/** Tracks consecutive completed assistant turns that emitted neither visible text nor tool calls. */
export class EmptyTurnTracker {
	private consecutiveEmptyTurns = 0;
	private readonly maxConsecutiveEmptyTurns: number;

	constructor(maxConsecutiveEmptyTurns: number = MAX_CONSECUTIVE_EMPTY_TURNS) {
		this.maxConsecutiveEmptyTurns = maxConsecutiveEmptyTurns;
	}

	get count(): number {
		return this.consecutiveEmptyTurns;
	}

	reset(): void {
		this.consecutiveEmptyTurns = 0;
	}

	recordTurn(message: AssistantMessage): EmptyTurnCheckResult {
		if (message.stopReason === "error" || message.stopReason === "aborted") {
			this.consecutiveEmptyTurns = 0;
			return { streak: 0, exceeded: false };
		}
		if (isAssistantReplyEmpty(message)) {
			this.consecutiveEmptyTurns += 1;
		} else {
			this.consecutiveEmptyTurns = 0;
		}
		return {
			streak: this.consecutiveEmptyTurns,
			exceeded: this.maxConsecutiveEmptyTurns > 0 && this.consecutiveEmptyTurns >= this.maxConsecutiveEmptyTurns,
		};
	}
}
