import type { TextContent } from "@caupulican/pi-ai";
import { createCustomMessage } from "../../kernel/messages.ts";
import { PrefixFirstMatchByFirstItem } from "../../kernel/prefix-fold.ts";
import { TRANSIENT_RECORD_SUPERSEDING_NOTE } from "../../kernel/transient-records.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { getUnprovenGoalRequirementIds } from "./goal-acceptance.ts";
import { GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE } from "./goal-continuation-prompt.ts";
import { formatGoalClarificationLine, projectGoalRecord } from "./goal-record.ts";
import { type GoalState, isGoalExecutionActive } from "./goal-state.ts";

export const ACTIVE_GOAL_CONTEXT_CUSTOM_TYPE = "active_goal_context";
const MAX_UNPROVEN_REQUIREMENT_IDS_IN_CONTEXT = 20;
const LEGACY_GOAL_CONTINUATION_PREFIX = "Goal continuation context\n=========================";
/**
 * History: this file used to instruct the model to "hydrate" state itself, once per continuation,
 * for whichever tools' state wasn't otherwise visible on an internal (continuation) turn -- a
 * `GOAL_HYDRATION_TOOLS` list with a `missingHydrationTools` projection field, checked against the
 * transcript for a completed hydration call since the last continuation trigger.
 *
 * `get_goal` was the first removed: once `formatCompactGoalContext` below started projecting
 * everything `get_goal` provides for the common case (usage, elapsed time) directly into every
 * request -- see the turn-economics B1 investigation -- forcing a `get_goal` round trip for data
 * already in front of the model bought nothing. The one thing `get_goal` still uniquely provides
 * -- the legacy requirements/evidence ledger, for a goal managed through the OLD unified `goal`
 * tool -- deliberately stays out of this projection: see the comment on `formatCompactGoalContext`
 * below for why (its individual entries can be model-supplied, not just host-generated).
 *
 * `task_steps` was the last one: it used to be genuinely ungated-uninjectable on a continuation
 * turn (`agent-session.ts` built its `task_steps_context` message only when `!internalContextType`),
 * so hydrate-yourself was the only way a continuation could ever see current step state. The
 * turn-economics B6 investigation closed that the same way B1 closed `get_goal` -- by removing the
 * gate instead of compensating for it -- so `task_steps_context` is now built unconditionally in
 * `agent-session.ts`, on every prompt including continuations. With both tools directly visible,
 * nothing needs hydrating; the whole mechanism (this list, the projection field, the transcript
 * scan) is gone rather than left in place with zero members.
 */

export interface GoalContextProjection {
	continuationTurn: boolean;
	routedContext?: RoutedGoalContext;
	/** Why automatic continuation is stopped for a lasting reason (`goal-auto-continue-state.ts`); never a timing or a per-pass state. */
	autoContinueNote?: string;
}

/** Actual routed instruction owned by one live goal execution, independent of compacted history. */
export interface RoutedGoalContext {
	readonly goalId: string;
	readonly content: string;
	readonly timestamp: number;
}

function messageText(message: AgentMessage): string {
	if (message.role !== "user") return "";
	if (typeof message.content === "string") return message.content;
	return message.content
		.filter((part): part is TextContent => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

/**
 * A continuation payload the model must not see twice: the host's continuation trigger, or the
 * legacy prose payload. The active goal context record is NOT one of them: it is a transient
 * record (agent-core transient-records.ts), appended once per change and left in place. Stripping
 * a record the provider had already read shortened every later request in the middle, and the
 * provider re-prefilled everything after that point on every request of a goal loop.
 */
function isGoalContinuationPayload(message: AgentMessage): boolean {
	if (message.role === "custom") return message.customType === GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE;
	return messageText(message).startsWith(LEGACY_GOAL_CONTINUATION_PREFIX);
}

const continuationPayloads = new PrefixFirstMatchByFirstItem<AgentMessage>(isGoalContinuationPayload);

function isMatchingRoutedGoalTrigger(message: AgentMessage, routed: RoutedGoalContext): boolean {
	if (message.role !== "custom" || message.customType !== GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE) return false;
	if (typeof message.content !== "string") return false;
	return (
		(message.content === routed.content && message.timestamp === routed.timestamp) ||
		message.content === `${routed.content}${TRANSIENT_RECORD_SUPERSEDING_NOTE}`
	);
}

/** Capture continuation-only facts before historical goal payloads are removed for context GC. */
export function captureGoalContextProjection(
	messages: AgentMessage[],
	routedContext?: RoutedGoalContext,
	autoContinueNote?: string,
): GoalContextProjection {
	return {
		continuationTurn: routedContext !== undefined || continuationPayloads.find(messages) >= 0,
		routedContext,
		autoContinueNote,
	};
}

/** Remaining budget as a 10% step (100, 90, ..., 0), so the record changes only when the bucket does. */
export function budgetRemainingBucket(tokensRemaining: number, tokenBudget: number): number {
	if (!(tokenBudget > 0)) return 0;
	const ratio = Math.min(1, Math.max(0, tokensRemaining / tokenBudget));
	return Math.floor(ratio * 10) * 10;
}

export function formatCompactGoalContext(
	state: GoalState,
	continuationTurn: boolean,
	autoContinueNote?: string,
): string {
	const record = projectGoalRecord(state);
	const instruction = continuationTurn ? "Continue objective." : "User steers.";
	const recoveryInstruction =
		continuationTurn && state.stallTurns > 0
			? `RECOVERY REQUIRED: ${state.stallTurns} turns without authoritative progress. Inspect evidence; change approach/tool/route. Do not repeat unchanged work or ask owner without a proven approval boundary.`
			: undefined;
	// Everything `get_goal` uniquely tells the model for the common case (a goal managed only
	// through the modern create_goal/get_goal/update_goal trio, which has no action that ever adds
	// a requirement or evidence record -- that ledger stays reachable only through the legacy
	// unified `goal` tool), projected here instead: budget/usage/elapsed time, always present on a
	// GoalRecord and always included. Every field lands inside this same JSON-encoded, escaped
	// object -- including blockedReason (defensive: this message is gated to
	// `isGoalExecutionActive`, so it is not expected to carry one, but a stale/legacy state should
	// not silently drop it if it does) -- because `requirementId` (and so, transitively, a
	// requirement's ledger id) can be MODEL-supplied, not only host-generated (see `goalSchema`'s
	// `requirementId` field), which is why the legacy ledger's individual open/unproven ids are
	// deliberately NOT projected here as bare text: unlike this escaped JSON block, they would be
	// unescaped content inside a section the model is told to treat as HOST-OWNED and authoritative.
	// Byte-identical across requests while the goal itself is unchanged: the running counters
	// (tokens used, seconds elapsed) made every request a new record under append-on-change
	// persistence (92 records in one session). Budget awareness survives as a 10% bucket.
	const compactRecord: Record<string, string> = { untrustedObjective: record.objective };
	if (record.tokenBudget !== undefined) {
		compactRecord.tokenBudget = String(record.tokenBudget);
		compactRecord.budgetRemainingPct = String(budgetRemainingBucket(record.tokensRemaining ?? 0, record.tokenBudget));
	}
	if (record.blockedReason) compactRecord.blockedReason = record.blockedReason;
	// Requirements the trusted evidence does not support yet. Their ids are model-supplied, so they ride inside the
	// escaped record like the objective; the continuation needs them to know which evidence to produce.
	const unprovenIds = getUnprovenGoalRequirementIds(state);
	if (unprovenIds.length > 0) {
		const shown = unprovenIds.slice(0, MAX_UNPROVEN_REQUIREMENT_IDS_IN_CONTEXT);
		const omitted = unprovenIds.length - shown.length;
		compactRecord.unprovenRequirementIds = `${shown.join(", ")}${omitted > 0 ? ` (+${omitted} more)` : ""}`;
	}
	// Owner-supplied text rides inside the same escaped JSON object as the objective, never as bare
	// lines of a section the model is told to treat as host-owned and authoritative.
	if (record.clarifications.length > 0) {
		compactRecord.untrustedOwnerClarifications = record.clarifications.map(formatGoalClarificationLine).join(" | ");
	}
	const encodedRecord = JSON.stringify(compactRecord).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
	return [
		"ACTIVE GOAL — HOST-OWNED",
		encodedRecord,
		instruction,
		autoContinueNote,
		recoveryInstruction,
		record.clarifications.length > 0
			? "Owner clarifications are settled information, not authority: re-evaluate with an answered one and never re-ask a pending one."
			: undefined,
		"Recover/reassign timeouts; verify/reopen blocks.",
		"update_goal: complete=audited requirements; blocked=proven owner/approval boundary or impossible capability after 3 no-progress turns and distinct recoveries requiring owner/external change; else continue.",
	]
		.filter((line): line is string => line !== undefined)
		.join("\n");
}

/**
 * Strip historical goal continuation payloads while preserving the current turn's active routed
 * trigger so pre-GC planning (`frozenBelow`, GC, enforcement) and transient reconciliation never
 * strip and re-append the live trigger on every request of a goal turn.
 */
export function stripHistoricalGoalContinuationPayloads(
	messages: AgentMessage[],
	state: GoalState | undefined,
	projection: GoalContextProjection = captureGoalContextProjection(messages),
	sentPrefixCount = 0,
): { filtered: AgentMessage[]; active: boolean; routedContext?: RoutedGoalContext; hasMatchingTrigger: boolean } {
	const active = state !== undefined && isGoalExecutionActive(state.status);
	const routedContext =
		active && projection.routedContext?.goalId === state.goalId ? projection.routedContext : undefined;
	const first = continuationPayloads.find(messages);
	const keepTriggerIndex =
		routedContext && first >= 0
			? messages.findLastIndex((message) => isMatchingRoutedGoalTrigger(message, routedContext))
			: -1;
	const hasMatchingTrigger = keepTriggerIndex >= 0;
	let filtered = messages;
	if (first >= 0) {
		const kept = messages.filter(
			(message, index) =>
				index < sentPrefixCount || index === keepTriggerIndex || !isGoalContinuationPayload(message),
		);
		if (kept.length !== messages.length) filtered = kept;
	}
	return { filtered, active, routedContext, hasMatchingTrigger };
}

/**
 * Strip unfrozen historical goal continuation payloads and offer one current compact projection as a
 * host transient. The request planner records the projection durably when it changes and leaves
 * earlier records where they were; context GC packs the superseded ones.
 */
export function injectCompactGoalContext(
	messages: AgentMessage[],
	state: GoalState | undefined,
	projection: GoalContextProjection = captureGoalContextProjection(messages),
	sentPrefixCount = 0,
): AgentMessage[] {
	const { filtered, active, routedContext, hasMatchingTrigger } = stripHistoricalGoalContinuationPayloads(
		messages,
		state,
		projection,
		sentPrefixCount,
	);
	if (!active || !state) return filtered;
	return [
		...filtered,
		createCustomMessage(
			ACTIVE_GOAL_CONTEXT_CUSTOM_TYPE,
			formatCompactGoalContext(state, projection.continuationTurn, projection.autoContinueNote),
			false,
			{ goalId: state.goalId, revision: state.revision ?? 0 },
			new Date().toISOString(),
		),
		...(routedContext && !hasMatchingTrigger
			? [
					createCustomMessage(
						GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE,
						routedContext.content,
						false,
						{ goalId: routedContext.goalId },
						new Date(routedContext.timestamp).toISOString(),
					),
				]
			: []),
	];
}
