/**
 * Request-local reasoning policy for turns the HOST starts by itself.
 *
 * A background tool or a delegated worker finishing does not wait for the operator: the session
 * delivers a `role: "custom"` completion message and starts a turn on it. The expected work in that
 * turn's FIRST request is bookkeeping - read the delivered result, cite it, continue - yet it ran at
 * the full session thinking level, the same effort the operator chose for their own hard questions.
 *
 * This module decides one request's effort and nothing else. It never mutates session state, never
 * raises effort above the session level, and never touches a turn the operator or the model drives.
 * The resolution is a pure function so the ladder arithmetic is testable without a provider.
 */

import type { Api, Model, ModelThinkingLevel, ThinkingLevelMap } from "@caupulican/pi-ai";
import { getThinkingCapabilities, stepThinkingLevel } from "@caupulican/pi-ai/models";
import { BACKGROUND_TOOL_COMPLETION_TYPE } from "../kernel/background-tool-handoff-text.ts";
import type { AgentMessage } from "../kernel/index.ts";
import { RANKED_THINKING_LEVELS } from "../kernel/thinking-level.ts";
import { CONTEXT_VISIBILITY_PROJECTION_CUSTOM_TYPE } from "./context/context-prompt-enforcement.ts";
import { PATH_ALIAS_LEGEND_CUSTOM_TYPE } from "./context/path-alias-table.ts";
import type { ThinkingLevel } from "./settings/settings-schema.ts";
import { DISCOVERED_SKILL_RECORD_KIND_PREFIX } from "./util/skill-header-record.ts";

/** Host turns that report delegated work: a leader's question and its goal's end are worker results too. */
export const HOST_TURN_CUSTOM_TYPES = [
	BACKGROUND_TOOL_COMPLETION_TYPE,
	"background-worker-completion",
	"leader-question",
	"leader-outcome",
] as const;

export type HostTurnCustomType = (typeof HOST_TURN_CUSTOM_TYPES)[number];

export type HostTurnThinkingSetting = ThinkingLevel | "inherit" | undefined;

/**
 * Tools whose calls are bookkeeping: they record or read the harness's own state (goal lifecycle,
 * task steps) and never touch the workspace. A request that only answers their results is a
 * continuation of bookkeeping, not the operator's question: it reads a receipt and moves on.
 */
export const BOOKKEEPING_TOOL_NAMES: ReadonlySet<string> = new Set([
	"goal",
	"create_goal",
	"get_goal",
	"update_goal",
	"task_steps",
]);

/** Which cheap-turn rule matched a request. */
export type CheapTurnKind = "host-turn" | "bookkeeping";

/** One resolved decision, retained for the usage report exactly like the cost guard's. */
export interface HostTurnReasoningDecision {
	kind: CheapTurnKind;
	/** The host completion the request answers (host-turn rule). */
	customType?: HostTurnCustomType;
	/** The bookkeeping tools whose results the request answers (bookkeeping rule). */
	tools?: readonly string[];
	sessionLevel: ModelThinkingLevel;
	resolvedLevel: ModelThinkingLevel;
	/** False when the policy resolved to the session level itself (`"inherit"`, or a floor/clamp no-op). */
	lowered: boolean;
	/** The level actually sent differed: cache custody kept the lane's last sent level (set by `noteSent`). */
	held?: boolean;
}

/** Both rules' settings; the controller reads them live so an edit applies to the next request. */
export interface CheapTurnSettings {
	hostTurn: HostTurnThinkingSetting;
	bookkeeping: HostTurnThinkingSetting;
}

/** The floor the default policy never goes below: a bookkeeping turn still has to read and cite. */
const DEFAULT_FLOOR = "low";

function rank(level: ModelThinkingLevel): number {
	return RANKED_THINKING_LEVELS.indexOf(level);
}

/**
 * Which host completion, if any, this request is answering. Deliberately reads the DURABLE agent
 * messages, not the wire context: `convertToLlm` turns every custom message into a plain `user`
 * message before transport, so the wire has no `customType` left to recognize.
 */
const TRAILING_HOST_CUSTOM_TYPES = new Set<string>([
	PATH_ALIAS_LEGEND_CUSTOM_TYPE,
	CONTEXT_VISIBILITY_PROJECTION_CUSTOM_TYPE,
	"pipeline_context",
]);
export function hostTurnCustomType(sourceMessages: readonly AgentMessage[]): HostTurnCustomType | undefined {
	for (let i = sourceMessages.length - 1; i >= 0; i--) {
		const msg = sourceMessages[i];
		if (msg?.role !== "custom") return undefined;
		if (
			TRAILING_HOST_CUSTOM_TYPES.has(msg.customType) ||
			msg.customType.startsWith(DISCOVERED_SKILL_RECORD_KIND_PREFIX)
		)
			continue;
		return HOST_TURN_CUSTOM_TYPES.find((candidate) => candidate === msg.customType);
	}
	return undefined;
}

/**
 * The bookkeeping tools whose results this request answers, or undefined. The request's last
 * messages must be tool results, and the assistant message they answer must have called ONLY
 * bookkeeping tools: a message that mixed a `task_steps` update with a real edit is real work.
 */
export function bookkeepingContinuationTools(sourceMessages: readonly AgentMessage[]): string[] | undefined {
	let index = sourceMessages.length - 1;
	const answered: string[] = [];
	while (index >= 0 && sourceMessages[index]?.role === "toolResult") {
		const result = sourceMessages[index] as { toolName?: string };
		if (typeof result.toolName === "string") answered.push(result.toolName);
		index -= 1;
	}
	if (answered.length === 0) return undefined;
	const assistant = sourceMessages[index];
	if (assistant?.role !== "assistant" || !Array.isArray(assistant.content)) return undefined;
	const called = assistant.content.flatMap((block) =>
		block.type === "toolCall" && typeof block.name === "string" ? [block.name] : [],
	);
	if (called.length === 0) return undefined;
	if (!called.every((name) => BOOKKEEPING_TOOL_NAMES.has(name))) return undefined;
	if (!answered.every((name) => BOOKKEEPING_TOOL_NAMES.has(name))) return undefined;
	return [...new Set(called)];
}

/** The highest supported level at or below `desiredRank`; the cheapest supported one when none qualifies. */
function supportedAtOrBelow(desiredRank: number, supportedLevels: readonly ModelThinkingLevel[]): ModelThinkingLevel {
	let best: ModelThinkingLevel | undefined;
	let cheapest: ModelThinkingLevel | undefined;
	for (const level of supportedLevels) {
		const levelRank = rank(level);
		if (levelRank < 0) continue;
		if (cheapest === undefined || levelRank < rank(cheapest)) cheapest = level;
		if (levelRank <= desiredRank && (best === undefined || levelRank > rank(best))) best = level;
	}
	return best ?? cheapest ?? "off";
}

/**
 * Resolve the effort for one host turn.
 *
 * - unset: one rung below the session level, floored at `"low"`, never above the session level - so a
 *   session at `"low"`, `"minimal"` or `"off"` keeps exactly what it had.
 * - `"inherit"`: the session level unchanged.
 * - an explicit level: that level, clamped to at most the session level.
 *
 * `supportedLevels` narrows the result to what the model actually offers (an unsupported level would
 * be silently re-mapped by the provider, possibly upward); `effortMap` lets two rungs that resolve to
 * the same provider effort count as one, so "one level below" is a real reduction.
 */
export function resolveHostTurnThinkingLevel(
	sessionLevel: ModelThinkingLevel,
	setting: HostTurnThinkingSetting,
	supportedLevels?: readonly ModelThinkingLevel[],
	effortMap?: ThinkingLevelMap,
): ModelThinkingLevel {
	const sessionRank = rank(sessionLevel);
	if (setting === "inherit") return sessionLevel;
	const levels = supportedLevels && supportedLevels.length > 0 ? supportedLevels : RANKED_THINKING_LEVELS;
	// Persistent has no effort rank, so only an explicit ranked request can replace it.
	if (sessionLevel === "persistent" && setting !== undefined && rank(setting) >= 0)
		return supportedAtOrBelow(rank(setting), levels);
	if (sessionRank < 0) return sessionLevel;
	if (setting === undefined) {
		const next = stepThinkingLevel(sessionLevel, "down", { supportedLevels: levels, effortMap });
		return next && rank(next) >= rank(DEFAULT_FLOOR) ? next : sessionLevel;
	}
	const desiredRank = Math.min(sessionRank, rank(setting));
	if (desiredRank < 0) return sessionLevel;
	const target = supportedAtOrBelow(desiredRank, levels);
	return (
		stepThinkingLevel(sessionLevel, "down", { supportedLevels: [sessionLevel, target], effortMap }) ?? sessionLevel
	);
}

/**
 * Resolve one request, or return undefined when the policy does not apply (not a host turn, or no
 * session reasoning to lower). Pure: the caller owns both the decision record and the applied value.
 */
export function resolveHostTurnRequestReasoning(input: {
	sourceMessages: readonly AgentMessage[];
	sessionLevel: ModelThinkingLevel | undefined;
	setting: HostTurnThinkingSetting;
	supportedLevels?: readonly ModelThinkingLevel[];
	effortMap?: ThinkingLevelMap;
}): HostTurnReasoningDecision | undefined {
	const customType = hostTurnCustomType(input.sourceMessages);
	if (!customType || input.sessionLevel === undefined) return undefined;
	const resolvedLevel = resolveHostTurnThinkingLevel(
		input.sessionLevel,
		input.setting,
		input.supportedLevels,
		input.effortMap,
	);
	return {
		kind: "host-turn",
		customType,
		sessionLevel: input.sessionLevel,
		resolvedLevel,
		lowered: resolvedLevel !== input.sessionLevel,
	};
}

/**
 * Resolve a bookkeeping continuation: the request that answers only `goal` / `task_steps` results.
 *
 * - unset: `"low"`, clamped to at most the session level (a session already at or below `low` is
 *   left alone). A receipt needs reading and citing, not deliberation; the request after the next
 *   real tool result is back at the session level.
 * - `"inherit"`: the session level unchanged (the policy is off).
 * - an explicit level: that level, clamped to at most the session level.
 */
export function resolveBookkeepingRequestReasoning(input: {
	sourceMessages: readonly AgentMessage[];
	sessionLevel: ModelThinkingLevel | undefined;
	setting: HostTurnThinkingSetting;
	supportedLevels?: readonly ModelThinkingLevel[];
	effortMap?: ThinkingLevelMap;
}): HostTurnReasoningDecision | undefined {
	const tools = bookkeepingContinuationTools(input.sourceMessages);
	if (!tools || input.sessionLevel === undefined) return undefined;
	const resolvedLevel = resolveHostTurnThinkingLevel(
		input.sessionLevel,
		input.setting === undefined ? DEFAULT_FLOOR : input.setting,
		input.supportedLevels,
		input.effortMap,
	);
	return {
		kind: "bookkeeping",
		tools,
		sessionLevel: input.sessionLevel,
		resolvedLevel,
		lowered: resolvedLevel !== input.sessionLevel,
	};
}

/**
 * Stateful owner of the policy, shaped like `CostGuardController`: it decides one request and
 * retains only the latest decision plus a cumulative count, so a session census can answer "how many
 * turns ran cheap" without re-reading the transcript. Best-effort - it never fails a provider call.
 */
export class HostTurnReasoningController {
	private readonly getSettings: () => CheapTurnSettings;
	private lastDecision: HostTurnReasoningDecision | undefined;
	/** The decision `resolveRequestReasoning` proposed, until `noteSent` says what the request sent. */
	private proposed: HostTurnReasoningDecision | undefined;
	private loweredRequests = 0;

	constructor(getSettings: () => CheapTurnSettings) {
		this.getSettings = getSettings;
	}

	/** Latest host-turn decision for the host UI/report. Undefined until one host turn has run. */
	getLastDecision(): HostTurnReasoningDecision | undefined {
		return this.lastDecision;
	}

	/**
	 * What the request sent after the cache custody gate: the proposal becomes the last decision, and a
	 * lowering counts only when the lowered level was the one sent.
	 */
	noteSent(level: ModelThinkingLevel | undefined): void {
		const decision = this.proposed;
		this.proposed = undefined;
		if (!decision) return;
		const held = level !== decision.resolvedLevel;
		this.lastDecision = held ? { ...decision, held } : decision;
		if (decision.lowered && !held) this.loweredRequests++;
	}

	/** How many provider requests this session has lowered. The census counter. */
	getLoweredRequestCount(): number {
		return this.loweredRequests;
	}

	resolveRequestReasoning(
		model: Model<Api>,
		sourceMessages: readonly AgentMessage[],
		reasoning: ModelThinkingLevel | undefined,
	): ModelThinkingLevel | undefined {
		try {
			const settings = this.getSettings();
			const shared = {
				sourceMessages,
				sessionLevel: reasoning,
				...getThinkingCapabilities(model),
			};
			const decision =
				resolveHostTurnRequestReasoning({ ...shared, setting: settings.hostTurn }) ??
				resolveBookkeepingRequestReasoning({ ...shared, setting: settings.bookkeeping });
			this.proposed = decision;
			return decision ? decision.resolvedLevel : reasoning;
		} catch {
			// Reasoning policy is request-local and advisory; it must never disrupt the provider call.
			return reasoning;
		}
	}
}
