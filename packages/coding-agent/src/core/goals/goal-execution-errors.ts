/**
 * Typed execution-admission signals, kept in their own module so both the goal session controller
 * (which throws them) and the goal continuation loop (which must recognize them) can import without
 * creating a cycle between `goal-session-controller.ts` and `../goal-loop-controller.ts`.
 */

import type { AssistantMessage } from "@caupulican/pi-ai";
import { classifyFailure, isAssistantReplyEmpty } from "../../kernel/reliability/index.ts";
import { MAX_SESSION_ENTRY_VISIT_COUNT, type SessionManager } from "../../kernel/session/session-manager.ts";
import { type GoalContinuationTurnOutcome, isInterruptedAssistantStopReason } from "../agent-session-contracts.ts";

import type { GoalState } from "./goal-state.ts";

/** Telemetry for a root turn belongs to the generation that admitted it. */
export function submittedGoalTurn(goal: GoalState, outcome: GoalContinuationTurnOutcome["outcome"]) {
	return {
		turns: 1,
		wallClockMs: 0,
		goalId: goal.goalId,
		progressRevision: goal.progressRevision ?? 0,
		stallTurns: goal.stallTurns,
		outcome,
		...(outcome === "completed" ? { completionTurn: (goal.continuationTurnsUsed ?? 0) + 1 } : {}),
	};
}

/** Classified reasons that mean the provider, not the harness, ended the turn. */
const PROVIDER_FAILURE_REASONS: ReadonlySet<string> = new Set([
	"overloaded",
	"rate_limit",
	"server_error",
	"network",
	"stream_stall",
	"auth",
	"billing_or_quota",
]);

export function isGoalProviderFailure(reason: string): boolean {
	return PROVIDER_FAILURE_REASONS.has(reason);
}

export function getContinuationTurnOutcome(
	sessionManager: SessionManager,
	firstTurnEntryIndex: number,
	provider?: string,
): GoalContinuationTurnOutcome {
	const endIndex = sessionManager.getEntryCount();
	let nextIndex = firstTurnEntryIndex;
	let lastAssistant: (Pick<AssistantMessage, "stopReason" | "errorMessage"> & { endedEmpty: boolean }) | undefined;
	while (nextIndex < endIndex) {
		const visitCount = Math.min(MAX_SESSION_ENTRY_VISIT_COUNT, endIndex - nextIndex);
		nextIndex = sessionManager.visitEntries(nextIndex, visitCount, (entry) => {
			if (entry.type === "message" && entry.message.role === "assistant") {
				lastAssistant = {
					stopReason: entry.message.stopReason,
					errorMessage: entry.message.errorMessage,
					endedEmpty: isAssistantReplyEmpty(entry.message),
				};
			}
		});
	}
	if (!lastAssistant) return { outcome: "interrupted" };
	if (lastAssistant.stopReason === "error") {
		if (!lastAssistant.errorMessage) {
			return { outcome: "errored", errorMessage: lastAssistant.errorMessage };
		}
		// Only provider failures (and unrecognized error stops) block the goal. Harness-owned stops have their own recovery paths.
		const classified = classifyFailure({
			message: lastAssistant.errorMessage,
			provider,
		});
		if (isGoalProviderFailure(classified.reason) || classified.reason === "unknown") {
			return { outcome: "errored", errorMessage: lastAssistant.errorMessage };
		}
	}
	const outcome = isInterruptedAssistantStopReason(lastAssistant.stopReason) ? "interrupted" : "completed";
	return {
		outcome,
		...(outcome === "completed" && lastAssistant.endedEmpty ? { endedEmpty: true } : {}),
	};
}

/**
 * Thrown by `GoalSessionController#admitProviderRequest` when a goal's token budget is exhausted —
 * either already recorded (`status: "budget_limited"`) or just crossed by this very admission. The
 * durable stop (`markBudgetLimited`) is always applied synchronously BEFORE this is thrown, so by the
 * time a caller observes it the goal state already reflects the clean stop. Callers that own a
 * bounded "keep going until told to stop" contract (the goal continuation loop) must recognize this
 * distinctly from a genuine unexpected failure and report their own clean stop reason instead of
 * reclassifying an intentional, already-recorded stop as a continuation failure.
 */
/** A System One route ran as a root turn and the owner interrupted it; the goal stays as it was. */
export class ObjectiveRootTurnInterruptedError extends Error {
	constructor() {
		super("The root turn System One routed was interrupted.");
		this.name = "ObjectiveRootTurnInterruptedError";
	}
}

/** A System One route ran as a root turn and the provider failed it after the loop's own retries. */
export class ObjectiveRootTurnErroredError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ObjectiveRootTurnErroredError";
	}
}

/**
 * Smallest remaining goal budget worth handing to the provider as one more request's OUTPUT cap.
 * `admitProviderRequest` returns the goal's remaining TOTAL budget (input+output, cache-weighted) as
 * that cap — correct only because it also narrows further downstream against the model's real output
 * limit. When remaining drops below this floor (e.g. 200k budget, 199.4k used → 600 remaining), handing
 * 600 to the provider as maxTokens produces a request that pays the FULL input cost of the turn only to
 * get cut off mid-generation (`stopReason: "length"`) — a doomed, wasted turn. Below the floor, stop
 * the goal cleanly BEFORE sending instead of gambling on a truncated one. Above it, the remaining-total
 * value is a generous (imprecise but safe) protective ceiling — a modest final-turn overrun is
 * acceptable; a truncated turn is not.
 */
export const MIN_VIABLE_GOAL_TURN_OUTPUT_TOKENS = 1_000;

export class GoalBudgetExhaustedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GoalBudgetExhaustedError";
	}
}
