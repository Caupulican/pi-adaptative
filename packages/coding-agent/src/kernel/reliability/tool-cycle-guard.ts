/** Applies the loop's failure and repetition guards once per eligible batch and exposes the same progress reading. */

import type { ToolResultMessage } from "@caupulican/pi-ai/types";
import type { AgentRunawayStopInfo } from "../loop-config.ts";
import { normalizeToolSignature } from "../tool-failure-memory.ts";
import {
	mostRepeatedToolFailure,
	repeatsToolCallPattern,
	STAGNANT_RESULT_REPEAT_LIMIT,
	STALL_WINDOW_PERIODS,
	ToolResultProgressTracker,
	toolResultBatchSignature,
} from "../tool-result-progress.ts";
import { type AgentToolCall, DEFAULT_MAX_REPEATED_FAILURES, DEFAULT_MAX_STALL_TURNS } from "../types.ts";

export interface ToolCycleHistory {
	stallWindow: string[];
	/** Optional for compatibility with continuation snapshots created before result-aware cycle detection. */
	stagnantResultWindow?: string[];
	toolResultProgress?: ToolResultProgressTracker;
}

interface CycleObservation {
	unchangedBatches?: number;
	runaway?: AgentRunawayStopInfo;
}

/** A host continuation resumes both the signature windows and the order-independent progress tracker. */
export function createToolCycleGuard(history: ToolCycleHistory, maxStallTurns?: number) {
	const stallLimit = maxStallTurns ?? DEFAULT_MAX_STALL_TURNS;
	history.stagnantResultWindow ??= [];
	history.toolResultProgress ??= new ToolResultProgressTracker();
	const { stallWindow, stagnantResultWindow, toolResultProgress } = history;
	return (
		toolCalls: readonly AgentToolCall[],
		toolResults: readonly ToolResultMessage[],
		maxRepeatedFailures?: number,
	): CycleObservation | undefined => {
		// One call failing identically N times ends the run, whatever else rode in its batches.
		const repeatLimit = maxRepeatedFailures ?? DEFAULT_MAX_REPEATED_FAILURES;
		const repeated = repeatLimit > 0 ? mostRepeatedToolFailure(toolResults) : undefined;
		if (repeated && repeated.occurrence >= repeatLimit) {
			return {
				runaway: {
					reason: "repeated_tool_call",
					signature: repeated.failureKey,
					repeats: repeated.occurrence,
					...(repeated.diagnostic ? { detail: repeated.diagnostic } : {}),
				},
			};
		}
		if (!(stallLimit > 0)) return undefined;
		const signature = normalizeToolSignature(toolCalls.map((c) => [c.name, c.arguments ?? null]));
		const stagnantSignature = `${signature}:${toolResultBatchSignature(toolResults)}`;
		stagnantResultWindow.push(stagnantSignature);
		if (stagnantResultWindow.length > STAGNANT_RESULT_REPEAT_LIMIT * STALL_WINDOW_PERIODS) {
			stagnantResultWindow.shift();
		}
		const unchangedBatches = toolResultProgress.observe(toolCalls, toolResults);
		if (
			repeatsToolCallPattern(stagnantResultWindow, STAGNANT_RESULT_REPEAT_LIMIT) ||
			unchangedBatches >= STAGNANT_RESULT_REPEAT_LIMIT
		) {
			return {
				unchangedBatches,
				runaway: { reason: "stagnant_tool_cycle", signature, repeats: STAGNANT_RESULT_REPEAT_LIMIT },
			};
		}
		// Count only suffix cycles. A recurring check among distinct edits can still make progress.
		stallWindow.push(signature);
		if (stallWindow.length > stallLimit * STALL_WINDOW_PERIODS) stallWindow.shift();
		return repeatsToolCallPattern(stallWindow, stallLimit)
			? { unchangedBatches, runaway: { reason: "repeated_tool_call", signature, repeats: stallLimit } }
			: { unchangedBatches };
	};
}
