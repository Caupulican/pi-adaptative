/**
 * Pure Layer 0 contracts for isolated child completions, provider admission refusals, and
 * interrupted stop-reason checks. Shared across `core/memory`, `core/compaction`,
 * `core/provider-admission`, and `AgentSession` without pulling session contracts downward.
 */

import type { Api, CacheRetention, Context, Message, Model, StopReason, Usage } from "@caupulican/pi-ai";
import type { AgentLoopConfig, ProviderRequestPrefixState } from "./loop-config.ts";
import type { AgentMessage, AgentMessageOrigin, AgentTool, ThinkingLevel } from "./types.ts";

/**
 * Which kind of work a provider request serves. The owner's own turn is `foreground`; a delegated
 * worker's requests (its provider turns and its compactions) are `worker`; every other isolated
 * completion (reflection, research, curation, judges) is `background`.
 */
export type ProviderRequestLane = "foreground" | "worker" | "background";

export type ProviderRefusalReason = "model_quota" | "provider_limit" | "emergency_stop";

/**
 * Why a request was refused at admission and when admission can next succeed, readable without parsing the message.
 */
export interface ProviderAdmissionRefusal {
	readonly provider: string;
	readonly lane: ProviderRequestLane;
	readonly reason: ProviderRefusalReason;
	readonly retryAt: number;
	readonly retryAtBasis: "recorded_reset" | "wait_budget";
}

/** Options for an isolated child completion that never inherits foreground session history. */
export interface IsolatedCompletionOptions {
	systemPrompt: string;
	/** New child-owned prompt messages for this call; foreground session history is never inherited. */
	messages: Message[];
	/** Previously persisted child history, including typed host records for request reconciliation. */
	history?: AgentMessage[];
	model?: Model<Api>;
	thinkingLevel?: ThinkingLevel;
	maxTokens?: number;
	/** Fresh child-owned tool instances. Omission preserves one-shot behavior. */
	tools?: AgentTool[];
	toolExecution?: AgentLoopConfig["toolExecution"];
	/** Explicit child-loop turn cap. */
	maxTurns?: number;
	/** Optional tool-free finalization prompt after the bounded tool loop. */
	finalTextPrompt?: string;
	/** Child-only capability/path gate. */
	beforeToolCall?: AgentLoopConfig["beforeToolCall"];
	/** Child-only result observer. */
	afterToolCall?: AgentLoopConfig["afterToolCall"];
	/** Durable child transcript sink. */
	onMessage?: (message: Message, origin?: AgentMessageOrigin) => Promise<void> | void;
	/** First nonempty generated delta in the child tool loop, before its assistant turn finishes. */
	onFirstAssistantToken?: () => void;
	/** Durable mid-run steering inbox owned by the child conversation. */
	getSteeringMessages?: AgentLoopConfig["getSteeringMessages"];
	/** Durable post-turn follow-up inbox owned by the child conversation. */
	getFollowUpMessages?: AgentLoopConfig["getFollowUpMessages"];
	/** Host halt request for the child loop: one tool-free report turn, then the run ends. */
	getHaltRequest?: AgentLoopConfig["getHaltRequest"];
	/** Child-owned provider projection, invoked before every request without mutating raw history. */
	transformContext?: AgentLoopConfig["transformContext"];
	/** Child-owned replay-safe request plan (retention, then context GC). */
	planContext?: AgentLoopConfig["planContext"];
	/** Adopt an isolated conversation's durable compaction through the kernel's normal replan path. */
	admitProviderRequest?: AgentLoopConfig["admitProviderRequest"];
	/** Request-local budget/authority check, invoked immediately before every child provider transport. */
	mapProviderMessages?: (messages: Message[]) => Message[];
	requestPreflight?: AgentLoopConfig["requestPreflight"];
	/** Final synchronous policy check after harness admission/auth waits, before provider handoff. */
	requestGuard?: AgentLoopConfig["requestGuard"];
	/** Physical provider completion observer; survives cancellation of the logical loop. */
	providerResponseObserver?: AgentLoopConfig["providerResponseObserver"];
	/** Provider-internal retry allowance; bounded callers account for each dispatch themselves. */
	maxRetries?: number;
	/** Durable per-request boundary, invoked once per accepted child provider request. */
	onProviderRequestSnapshot?: AgentLoopConfig["onProviderRequestSnapshot"];
	borrowProviderSnapshotSource?: AgentLoopConfig["borrowProviderSnapshotSource"];
	signal?: AbortSignal;
	/** Required cache policy; isolated calls never inherit a provider default implicitly. */
	cacheRetention: CacheRetention;
	/** Provider cache routing shared by matching prefixes, independent of the provider session. */
	promptCacheKey?: string;
	/** Stable namespace used to derive provider cache affinity. */
	laneKind?: string;
	/** An exact provider request to send once, as is. */
	requestContext?: Context;
	/** The caller's conversation-owned sent-prefix marks, carried across its runs. */
	prefixState?: ProviderRequestPrefixState;
	/** Worker-owned history folds, refreshed against its canonical replay on each run. */
	historyState?: Pick<AgentLoopConfig, "workingHistory" | "toolFailureRecoveryHistory" | "verificationHistory">;
	/** Prefer exact new-message evidence for a transcript owner that already holds the input history. */
	returnMessageSuffix?: boolean;
	/** The caller's conversation identity for per-conversation host policy. */
	conversationId?: string;
}

/** Outcome of an isolated child completion. */
export interface IsolatedCompletionResult {
	text: string;
	usage: Usage;
	stopReason: StopReason;
	/** Provider diagnostic for an error stop; lane owners classify it without parsing transcript history. */
	errorMessage?: string;
	/** Present when the error stop is a request refused at provider admission: when admission can next succeed. */
	providerRefusal?: ProviderAdmissionRefusal;
	/** Complete child-owned conversation; isolated calls never expose foreground history. */
	messages?: Message[];
	/** Exact messages emitted by this run when the caller already owns the input history. */
	messageSuffix?: Message[];
}

/** Provider aborts and terminal errors must never drive another autonomous continuation request. */
export function isInterruptedAssistantStopReason(stopReason: StopReason | undefined): boolean {
	return stopReason === "aborted" || stopReason === "error";
}
