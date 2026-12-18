import type { Api, CacheRetention, Context, ImageContent, Message, Model, StopReason, Usage } from "@caupulican/pi-ai";
import type {
	Agent,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentMessageOrigin,
	AgentRunawayStopInfo,
	AgentTool,
	ProviderRequestPrefixState,
	StreamIdleOptions,
	ThinkingLevel,
} from "../kernel/index.ts";
import type { CompactionResult, SessionManager } from "../kernel/node.ts";
import { sha256Hex } from "../kernel/utils/sha256.ts";
import type { AdaptiveRuntimeReadiness } from "./adaptive/adaptive-runtime-readiness.ts";
import type { AgentIdentity } from "./agent-identity.ts";
import type { CapabilityEnvelope } from "./autonomy/contracts.ts";
import type { LaneRecord, LaneTerminalStatus } from "./autonomy/lane-tracker.ts";
import type { SessionPrivatePathScope } from "./autonomy/worker-session-private-scope.ts";
import type { BackgroundToolTaskLiveView } from "./background-tool-task-views.ts";
import type { OwnerChannelOrigin } from "./channels/owner-channel-types.ts";
import type { AutoCompactionReason } from "./compaction-controller.ts";
import type { ParentExecutionPolicy } from "./delegation/parent-execution-context.ts";
import type { WorkerRunOutcome } from "./delegation/worker-runner.ts";
import type {
	ContextUsage,
	ExtensionCommandContextActions,
	ExtensionContext,
	ExtensionErrorListener,
	ExtensionRunner,
	ExtensionUIContext,
	InputSource,
	SendUserMessageOrigin,
	SessionStartEvent,
	ShutdownHandler,
	ToolDefinition,
} from "./extensions/index.ts";
import type { MachineReader } from "./fleet/capacity/machine-room.ts";
import type { WorkerTerminalDeliveryInterposer } from "./foreground-terminal-handoff-controller.ts";
import type { GoalContinuationPrompt } from "./goals/goal-continuation-prompt.ts";
import type { GoalRuntimeSnapshot } from "./goals/goal-runtime-snapshot.ts";
import type { GoalState } from "./goals/goal-state.ts";
import type { OwnerNoticeLine } from "./harness-notice.ts";
import type { OwnerTextRange } from "./learning/owner-evidence-ledger.ts";
import type { KnowledgeCollectionHandoff, KnowledgeCollectionOutcome } from "./memory/knowledge-collector.ts";
import type { MemoryActivationEvent } from "./memory-controller.ts";
import type { ModelRegistry } from "./model-registry.ts";
import type { AccountModelCatalog } from "./model-router/account-models.ts";
import type { LocalRuntimeDeps } from "./models/local-runtime.ts";
import type { InitialRouterPool } from "./models/session-model-scope.ts";
import type { ExecutionLoopMode, ObjectiveExecutionController } from "./objective-execution/index.ts";
import type { OrchestrationProfile } from "./orchestration/contracts.ts";
import type { SessionBundleLease } from "./orchestration/session-bundle-lifecycle.ts";
import type { OwnerInputEnd } from "./owner-input-ledger.ts";
import type { PendingInputHandle } from "./pending-input-queue-controller.ts";
import type { ProviderAdmissionWaitEvent } from "./provider-admission/gate.ts";
import type { ProviderAdmissionRefusal } from "./provider-admission/refusal.ts";
import type { SubscriptionAllowancePort } from "./provider-admission/subscription-allowance.ts";
import type { ResearchRunResult } from "./research/research-runner.ts";
import type { collectWorkspaceSources } from "./research/workspace-collector.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import type { SessionStanding } from "./session-standing.ts";
import type { ResourceProfileFilterSettings } from "./settings/settings-schema.ts";
import type { SettingsManager } from "./settings-manager.ts";
import type { SystemOneSteeringPlane } from "./steering/system-one-steering-plane.ts";
import type { FileLister } from "./system-one/code-duplicates.ts";
import type { SystemOneController } from "./system-one/controller.ts";
import type { SystemOneSessionSource } from "./system-one/session-source.ts";
import type { ToolArgumentValidationStats } from "./tool-recovery-stats.ts";
import type { BashOperations } from "./tools/schemas/bash.ts";
import type { TimerSource } from "./util/timer-port.ts";
import type { WaitEndReport, WaitStatusEvent } from "./util/wait.ts";
import type { WorktreeSyncEnginePorts } from "./worktree-sync/runtime.ts";

export { type ParsedSkillBlock, parseSkillBlock } from "./skill-block.mjs";

/** Session-specific events that extend the core AgentEvent. */
export type AgentSessionEvent =
	| Exclude<AgentEvent, { type: "agent_end" }>
	| { type: "agent_end"; messages: AgentMessage[]; willRetry: boolean }
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
			commands: readonly string[];
	  }
	/**
	 * The echo of a queued owner input painted for its own turn is withdrawn: that turn never reached its run, so the
	 * message is not in the transcript and its input is held in the pending queue instead.
	 */
	| { type: "user_message_withdrawn"; message: AgentMessage }
	| { type: "compaction_start"; reason: "manual" | AutoCompactionReason }
	| { type: "session_info_changed"; name: string | undefined }
	/** The session's usage changed: it recorded spawned usage, or a refresh of its daily usage settled. */
	| { type: "usage_updated" }
	/** One proactive review ended: `raised` delivered notes, `quiet` found nothing to raise, `failed` did not complete. */
	| { type: "proactive_review"; outcome: "raised" | "quiet" | "failed"; noteCount: number }
	/** Original-owner collection ended; retained state distinguishes a durable handoff from a pending one. */
	| ({ type: "knowledge_collection"; handoff?: KnowledgeCollectionHandoff } & KnowledgeCollectionOutcome)
	| { type: "model_select" }
	| { type: "thinking_level_changed"; level: ThinkingLevel }
	/** `severity: "info"` marks routine work flow that is announced but is not a problem (a request to the root). */
	| { type: "warning"; message: string; severity?: "info"; scope?: "root" | "all" }
	| { type: "background_tools"; tasks: readonly BackgroundToolTaskLiveView[] }
	/** The goal's persisted state was saved (created, updated, paused, resumed, finished); `undefined` once none exists. */
	| { type: "goal_state_changed"; state: GoalState | undefined }
	| {
			type: "compaction_end";
			reason: "manual" | AutoCompactionReason;
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
			/** Benign no-op explanation when compaction did not produce a result. */
			skipReason?: string;
	  }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	/** A provider request is waiting (or stopped waiting) at machine-wide admission: a recorded limit, the in-flight cap, or the emergency stop. */
	| ({ type: "provider_admission_wait" } & ProviderAdmissionWaitEvent)
	/** Historical prefix-wait event shape. Current root turns snapshot pending references without emitting this wait. */
	| {
			type: "continuous_chat_prefix_wait";
			phase: "start" | "progress" | "end";
			built: number;
			needed: number;
			failed: number;
			/** `end` only: how the wait ended (reserved, aborted, unavailable). */
			end?: WaitEndReport;
	  }
	/** One wait's status (see util/wait.ts): every `start` is followed by exactly one `end`, carrying its typed reason. */
	| WaitStatusEvent
	/** One memory activation (see memory-controller.ts): every `start` is followed by exactly one `end`, with its outcome. */
	| ({ type: "memory_activation" } & MemoryActivationEvent)
	/** UI-only bracket around foreground routing/preparation. Always paired with `routing_end`. */
	| { type: "routing_start" }
	| { type: "routing_end" }
	| {
			type: "session_compact_failed";
			reason: "manual" | AutoCompactionReason;
			errorMessage?: string;
			aborted: boolean;
			willRetry: boolean;
			fromExtension: boolean;
	  }
	| {
			type: "delegate_workers";
			active: number;
			queued: number;
			running: number;
			completedSinceFlush: number;
			failedSinceFlush: number;
			/** partial, blocked, and canceled terminals — needs parent review, not a harness failure. */
			attentionSinceFlush: number;
			terminalSinceFlush: Array<{ laneId: string; status: LaneTerminalStatus; reasonCode?: string }>;
	  };

export type AgentSessionEventListener = (event: AgentSessionEvent) => void;

export interface AgentSessionConfig {
	/** The daemon serves this phone session and owns unattended work for its project. */
	hostedChannels?: "daemon";
	agent: Agent;
	/**
	 * Receives the warnings this session still holds when `disposeAndWait()` closes it. Defaults to stderr, one line per
	 * warning (see terminal-warnings); a session created under an AgentSessionRuntime is drained by its runtime instead.
	 */
	onClosingWarnings?: (warnings: readonly string[]) => void;
	/**
	 * The host's admission of every run the session starts, whatever opened it (a prompt, a wake, a continuation): it
	 * throws the owner-facing reason a run may not start now, marked as its refusal (`runAdmissionRefusal`), so a goal's
	 * continuation the host refused neither counts a turn nor stops the goal, and the host takes it up again. Absent, every
	 * run is admitted.
	 */
	admitRun?: () => void;
	/** The owner line a bot's host keeps for its notices (`harness-notice.ts`); read only where the standing sends them there. */
	ownerNoticeLine?: OwnerNoticeLine;
	/**
	 * The host's bound on each run of the session's workers (`ParentExecutionPolicy.runCostBound`): a bot's host holds the
	 * workers serving one request to that request's spend bound. Absent, a worker is held to its own budgets only.
	 */
	workerRunCostBound?: ParentExecutionPolicy["runCostBound"];
	/**
	 * Why the host holds a model off for the run a worker of the session serves (`ParentExecutionPolicy.runModelHold`): the
	 * bot daemon holds a bot's workers off metered models while its away day bound holds their run, so a failover does not
	 * move one there and it waits on its own model for its usage reset. Absent, no run is held off a model by its host.
	 */
	workerRunModelHold?: ParentExecutionPolicy["runModelHold"];
	/**
	 * The environment the session's watched commands start from (`watch-command-base.ts`): a bot's session the daemon hosts
	 * reads the one a root session recorded for its directory. Absent, the process's own.
	 */
	watchCommandBase?: () => NodeJS.ProcessEnv;
	/**
	 * The session's transcript; its storage roots (`getStorageRoots()`) name where the session's orchestration state lives:
	 * its bundle, its lease, its workers' transcripts and specialists.
	 */
	sessionManager: SessionManager;
	/** Required for persisted sessions, taken in the manager's home; acquire before construction and transfer once. */
	bundleLease?: SessionBundleLease;
	settingsManager: SettingsManager;
	cwd: string;
	/** Models available to the interactive model-cycle action. */
	scopedModels?: Array<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }>;
	/**
	 * The router's candidate pool and where the operator configured it. Separate from
	 * `scopedModels`: an orchestration profile pins cycling to its root model without narrowing the
	 * pool. Omitted with a `scopedModels` scope present, that scope becomes the pool (`sdk_models`).
	 */
	routerPool?: InitialRouterPool;
	resourceLoader: ResourceLoader;
	/** SDK tools registered outside extensions. */
	customTools?: ToolDefinition[];
	modelRegistry: ModelRegistry;
	/** Initial active tool names before profile and UAC filtering. */
	initialActiveToolNames?: string[];
	/** Optional tool allowlist. */
	allowedToolNames?: string[];
	/** Optional tool denylist. */
	excludedToolNames?: string[];
	toolProfileFilter?: ResourceProfileFilterSettings;
	/** Preserve an explicit launch-time model across profile reloads. */
	isExplicitModel?: boolean;
	/** Preserve an explicit launch-time thinking level across profile reloads. */
	isExplicitThinking?: boolean;
	/**
	 * What the session is, resolved once by `createAgentSession`: what it may do is `sessionCapabilities(standing)`, and a
	 * bot's names its home. The worker tool ceiling stays the process's.
	 */
	standing: SessionStanding;
	/** Alternate base tool instances for embedded/custom runtimes. */
	baseToolsOverride?: Record<string, AgentTool>;
	/** Mutable bridge used by the agent loop to reach the current extension generation. */
	extensionRunnerRef?: { current?: ExtensionRunner };
	sessionStartEvent?: SessionStartEvent;
	/** Injectable pointer-first workspace collector; tests use this to avoid process execution. */
	collectWorkspaceSources?: typeof collectWorkspaceSources;
	/** Immutable owner-authored orchestration policy. */
	orchestrationProfile?: OrchestrationProfile;
	/** Private path scope of a session that is not a worker process; see `SessionPrivatePathScope`. */
	privatePathScope?: SessionPrivatePathScope;
	/** The capability ceiling the session's tool gate holds every call to from its first turn; see `capabilityEnvelope` on the sdk. */
	capabilityEnvelope?: CapabilityEnvelope;
	/** The session never leaves its model; see `pinnedModel` on the sdk. */
	pinnedModel?: boolean;
	/** The identity the system prompt opens with; absent, the main agent's (`soul.md`). */
	agentIdentity?: AgentIdentity;
	/** Injectable local-runtime I/O dependencies. */
	localRuntimeDeps?: LocalRuntimeDeps;
	/** System One semantic control plane controller for Jev semantic validation. */
	systemOneController?: SystemOneController;
	/** Optional session-owned source enumerator for semantic duplicate review. */
	codeDuplicateFileLister?: FileLister;
	/** The session's System One choices as it resolved them (`createAgentSession`); a session it hosts runs on the same. */
	systemOne?: SystemOneSessionSource;
	/** The one timer source of the session's recovery, retry and watchdog alarms and of the clocks they are due on. */
	timers: TimerSource;
	/** The machine facts the fleet's room reads; absent reads the real machine (a harness world supplies fixed facts). */
	machineFacts?: MachineReader;
	/** The subscription usage source of the owner channel's dollar bounds and the cost guard; absent reads the provider's usage endpoint. */
	subscriptionAllowance?: SubscriptionAllowancePort;
	/** Bound of the background tool-task terminal cache; absent keeps the controller default. */
	maxRetainedTerminalTasks?: number;
	/** What the owner's provider accounts offer, checked with the providers; absent skips the check. */
	accountModels?: AccountModelCatalog;
	/** Execution loop mode for objective execution ('legacy_goal', 'objective_shadow', 'objective_primary'). */
	executionLoopMode?: ExecutionLoopMode;
	/** Objective execution controller for deterministic loop authority and route evaluation. */
	objectiveExecutionController?: ObjectiveExecutionController;
	/** System One steering plane driving semantic validation and certification. */
	steeringPlane?: SystemOneSteeringPlane;
	/** Diagnostic readiness gate for adaptive runtime components. */
	adaptiveReadiness?: AdaptiveRuntimeReadiness;
	/** Process and file-probe ports for the worktree-sync engine; see {@link WorktreeSyncEnginePorts}. */
	worktreeSyncEnginePorts?: WorktreeSyncEnginePorts;
	/** Shell backend for bash, shared by root and every worker lane (see CreateAgentSessionOptions). */
	shellOperations?: BashOperations;
	/** Interposition on each worker terminal delivery to this session (see CreateAgentSessionOptions). */
	workerTerminalDelivery?: WorkerTerminalDeliveryInterposer;
}

/**
 * What a session's host decides for it (`createAgentSession` takes them and passes them on as they are): `admitRun`
 * refuses a run before it starts; `ownerNoticeLine` keeps a bot's notices; `workerRunCostBound` bounds each run of the
 * session's workers and `workerRunModelHold` holds models off for one; `watchCommandBase` is the environment its watched
 * commands start from; `onClosingWarnings` receives the warnings it holds as it closes.
 */
export type SessionHostOptions = Pick<
	AgentSessionConfig,
	| "hostedChannels"
	| "admitRun"
	| "ownerNoticeLine"
	| "workerRunCostBound"
	| "workerRunModelHold"
	| "watchCommandBase"
	| "onClosingWarnings"
>;

/** The host's options of `options`, and only those, for the session's config. */
export function sessionHostOptions(options: SessionHostOptions): SessionHostOptions {
	const {
		hostedChannels,
		admitRun,
		ownerNoticeLine,
		workerRunCostBound,
		workerRunModelHold,
		watchCommandBase,
		onClosingWarnings,
	} = options;
	return {
		hostedChannels,
		admitRun,
		ownerNoticeLine,
		workerRunCostBound,
		workerRunModelHold,
		watchCommandBase,
		onClosingWarnings,
	};
}

export interface ExtensionBindings {
	uiContext?: ExtensionUIContext;
	mode?: ExtensionContext["mode"];
	commandContextActions?: ExtensionCommandContextActions;
	abortHandler?: () => void;
	shutdownHandler?: ShutdownHandler;
	onError?: ExtensionErrorListener;
}

/**
 * An owner-channel submission. Its words (`approval` false) are the owner's, though not typed at the terminal: owner
 * evidence, the request and a goal's start, never owner policy or an owner rule, unless `full` answers true. An approval
 * turn carries the stamp only: it is accepted on the untrusted path and states nothing of the owner's; it answers the
 * request its approved draft was held in (`answers`).
 */
export interface OwnerChannelSubmission {
	readonly origin: OwnerChannelOrigin;
	/** The owner's own words within the submitted text (the channel's header line precedes them). */
	readonly ownerText: string;
	readonly approval: boolean;
	/**
	 * An approval turn only: the entry of the owner's message whose run held the approved call. Once the turn's message
	 * persists, that message's owner source, when it is recorded owner evidence, is one the current run answers.
	 */
	readonly answers?: string;
	/** The input was delivered: its user entry is persisted. */
	readonly onDelivered?: () => void;
	/** The input ended without being delivered (withdrawn, held, cancelled or refused). */
	readonly onUndelivered?: () => void;
	/**
	 * The submission took the session's foreground as its own turn: what its preparation does from here (an opening talker
	 * adopted, a model moved) is this turn's, before it is accepted. Never called for an input queued behind another run.
	 */
	readonly onOwnTurn?: () => void;
	/**
	 * Present on a delivery offered under `ownerAuthority: "full"`: the channel's liveness answer, asked at submission and
	 * again at delivery. While it answers true the words are also owner policy and owner rules, as typed words are.
	 */
	readonly full?: () => boolean;
	/** Channel liveness for the delivery owning this submission (checked across postflight and retry turns). */
	readonly isLive?: () => boolean;
}

export interface PromptOptions {
	/** Expand file prompt templates and skills. Defaults to true. */
	expandPromptTemplates?: boolean;
	/** Process slash commands before model submission. Defaults to `expandPromptTemplates`. */
	processSlashCommands?: boolean;
	images?: ImageContent[];
	/** Required queue behavior when a foreground turn is already streaming. */
	streamingBehavior?: "steer" | "followUp";
	source?: InputSource;
	/** Owner-visible form of an extension's framed third-party message (a peer message); see {@link SendUserMessageOrigin}. */
	origin?: SendUserMessageOrigin;
	/**
	 * The owner's words from a verified owner channel, or the turn carrying an approval recorded there; set only by the
	 * session's `OwnerChannelSession`, never with `origin`, `source`, `internalContextType` or `heldInput`.
	 */
	ownerChannel?: OwnerChannelSubmission;
	/**
	 * Ranges of `text` (offsets into the text passed to `prompt`, `end` exclusive) the owner pasted rather than typed, as
	 * the interactive editor recorded them. Stored on the owner evidence and read as shown, never stated, text wherever the
	 * owner's statement is decided. Omitted by programmatic submitters: their whole text is the owner's.
	 */
	pasted?: readonly OwnerTextRange[];
	/**
	 * Observe, exactly once, whether the submission was accepted: queued for delivery, or its own turn about to run. A
	 * submission not accepted reports how its input ended without delivery (`ended`: withdrawn, held, cancelled or refused,
	 * with the reason); a hidden internal turn carries no input and reports none.
	 */
	preflightResult?: (success: boolean, ended?: OwnerInputEnd) => void;
	/** @internal Last synchronous admission of an own-turn prompt, after asynchronous preparation and before first launch. */
	beforePromptStart?: () => boolean;
	/** Called once the submission is handed off for delivery (agent.prompt(), an admitted live-consumer queue, or a handling extension). */
	onDispatched?: () => void;
	/** Called if this submission ends with an uncertain commit outcome (must not be re-drafted as unsent). */
	onUncertain?: () => void;
	/** Called once if this submission ends without delivery (withdrawn, held, cancelled, or refused). */
	onEnded?: (ended: OwnerInputEnd) => void;
	/** Withdraw an early-painted unpersisted user echo when submission unwinds before dispatch (Send Now). */
	withdrawUndispatchedEcho?: boolean;
	/** Permit idle goal continuation after this prompt settles. Defaults to true. */
	autoContinueGoal?: boolean;
	/** Hidden internal turn persisted as a typed context marker. */
	internalContextType?: string;
	/**
	 * Cancel this submission wherever it currently is.
	 *
	 * `AgentSession.abort()`/`Agent.abort()` can only reach a run that has already started, so a
	 * submission still working through its preflight — extension `input` handlers, cross-session
	 * recall, the route judge, compaction — is unreachable by them and runs to completion regardless.
	 * A signal is level-triggered instead: it is honored both by an edge (aborting a live run) and by a
	 * later read (a submission that has not reached the run yet returns without ever calling the
	 * provider). Any caller owning a submission's lifetime can pass one; the reflection turn does.
	 */
	signal?: AbortSignal;
	/** Active goal whose autonomous foreground execution owns this internal turn's provider usage. */
	goalExecutionId?: string;
	/** @internal Check a recovery after asynchronous preparation, before taking a turn or consuming staged input. */
	assertGoalExecutionCurrent?: () => void;
	/** @internal Only an admitted foreground run takes a goal turn. Handled or queued input does not. */
	onGoalExecutionStart?: () => void;
	/**
	 * The kept input (`AgentSession.keepQueuedInput`) this submission sends: it leaves the pending queue as this submission
	 * takes it, and a submission whose kept input was taken back or cleared meanwhile sends nothing (ended `withdrawn`).
	 */
	heldInput?: PendingInputHandle;
}

export interface ModelCycleResult {
	model: Model<Api>;
	thinkingLevel: ThinkingLevel;
	/** Whether cycling was constrained to launch-scoped models. */
	isScoped: boolean;
}

export interface CompactionGateCheckStats {
	failures: number;
	minScore?: number;
	maxScore?: number;
	threshold?: number;
	comparator?: "minimum" | "maximum";
}

export interface CompactionGateStats {
	gateFailures: number;
	deterministicGapFills: number;
	compactionsWithGateFailures: number;
	checks: Record<string, CompactionGateCheckStats>;
}

export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
	/** Retained prefix-change decisions for this session and its workers. A change need not cause a cache miss. */
	cacheBreaks?: { expected: number; unexpected: number };
	cost: number;
	contextUsage?: ContextUsage;
	toolArgumentValidation: ToolArgumentValidationStats;
	compactionGates: CompactionGateStats;
}

export const RUNAWAY_STOP_CUSTOM_TYPE = "runaway_stop";
export const TOOL_VALIDATION_ESCALATION_CUSTOM_TYPE = "tool_validation_escalation";

export interface RunawayStopRecord {
	reason: AgentRunawayStopInfo["reason"];
	signature: string;
	repeats: number;
	model?: string;
	provider?: string;
	at: string;
}

export interface ToolValidationEscalationRecord {
	tool: string;
	signature: string;
	repeats: number;
	model: string;
	provider: string;
	at: string;
}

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
	/**
	 * Durable child transcript sink. Message-end ordering means an assistant tool request is recorded
	 * before execution starts and each tool result is recorded before the next provider request.
	 * Throwing aborts the child loop; continuing without durable history would make replay unsafe.
	 */
	onMessage?: (message: Message, origin?: AgentMessageOrigin) => Promise<void> | void;
	/** Durable mid-run steering inbox owned by the child conversation. */
	getSteeringMessages?: AgentLoopConfig["getSteeringMessages"];
	/** Durable post-turn follow-up inbox owned by the child conversation. */
	getFollowUpMessages?: AgentLoopConfig["getFollowUpMessages"];
	/** Host halt request for the child loop: one tool-free report turn, then the run ends. */
	getHaltRequest?: AgentLoopConfig["getHaltRequest"];
	/** Child-owned provider projection, invoked before every request without mutating raw history. */
	transformContext?: AgentLoopConfig["transformContext"];
	/**
	 * Child-owned replay-safe request plan (retention, then context GC), invoked before every request
	 * with the child's own sent-prefix mark. Takes precedence over `transformContext`, as in the loop.
	 */
	planContext?: AgentLoopConfig["planContext"];
	/** Request-local budget/authority check, invoked immediately before every child provider transport. */
	mapProviderMessages?: (messages: Message[]) => Message[];
	requestPreflight?: AgentLoopConfig["requestPreflight"];
	/** Final synchronous policy check after harness admission/auth waits, before provider handoff. */
	requestGuard?: AgentLoopConfig["requestGuard"];
	/** Physical provider completion observer; survives cancellation of the logical loop. */
	providerResponseObserver?: AgentLoopConfig["providerResponseObserver"];
	/** Provider-internal retry allowance; bounded callers account for each dispatch themselves. */
	maxRetries?: number;
	/**
	 * Durable per-request boundary, invoked once per accepted child provider request with the exact
	 * materialization sent. A child conversation that owns a transcript records its own
	 * `request_snapshot` here, the same way the foreground lifecycle boundary does for the owner.
	 */
	onProviderRequestSnapshot?: AgentLoopConfig["onProviderRequestSnapshot"];
	borrowProviderSnapshotSource?: AgentLoopConfig["borrowProviderSnapshotSource"];
	signal?: AbortSignal;
	/** Required cache policy; isolated calls never inherit a provider default implicitly. */
	cacheRetention: CacheRetention;
	/** Provider cache routing shared by matching prefixes, independent of the provider session. */
	promptCacheKey?: string;
	/** Stable namespace used to derive provider cache affinity. */
	laneKind?: string;
	/**
	 * An exact provider request to send once, as is: a summarizer extending the lane's sent context (its
	 * system prompt, tools and messages exactly as last sent, plus one instruction) so the provider serves
	 * the prefix from cache. It bypasses request planning, which could rewrite the sent messages; the
	 * lane's budget preflight still runs. Omit `tools` to use this request in place of `messages`. Providing
	 * `tools`, even an empty list, selects the child loop and its own request planning.
	 */
	requestContext?: Context;
	/**
	 * The caller's conversation-owned sent-prefix marks, carried across its runs the way root's agent
	 * carries its own: a run that starts at zero lets the sanitizer and context GC rewrite what the
	 * provider already has. The child loop writes through it in place.
	 */
	prefixState?: ProviderRequestPrefixState;
	/** Worker-owned history folds, refreshed against its canonical replay on each run. */
	historyState?: Pick<AgentLoopConfig, "workingHistory" | "toolFailureRecoveryHistory" | "verificationHistory">;
	/** Prefer exact new-message evidence for a transcript owner that already holds the input history. */
	returnMessageSuffix?: boolean;
	/**
	 * The caller's conversation identity for per-conversation host policy (the reasoning pin, the lane's
	 * observed cache lifetime). A worker passes the id its cache observations are recorded under.
	 */
	conversationId?: string;
}

export const DEFAULT_ISOLATED_LANE_KIND = "isolated";

export function computeLaneAffinityKey(laneKind: string, model: Model<Api> | undefined, systemPrompt: string): string {
	const modelKey = model ? `${model.provider}/${model.id}` : "unknown-model";
	const digest = sha256Hex(["pi-lane-affinity-v1", laneKind, modelKey, systemPrompt].join("\u0000")).slice(0, 32);
	return `lane:${laneKind}:${digest}`;
}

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

export interface ResearchLaneRunOutcome {
	started: boolean;
	skipReason?: string;
	record?: LaneRecord;
	result?: ResearchRunResult;
}

export interface WorkerDelegationRunOutcome {
	/** Local scheduler settlement when a submitted lane outlives its caller. */
	readonly settled?: Promise<unknown>;
	started: boolean;
	skipReason?: string;
	record?: LaneRecord;
	outcome?: WorkerRunOutcome;
}

export interface GoalContinuationOnceOptions {
	/** Consecutive non-progress passes allowed before deterministic escalation; 0 disables the gate. */
	maxStallTurns: number;
}

export interface GoalContinuationOnceResult {
	submitted: boolean;
	snapshot: GoalRuntimeSnapshot;
	/** Completion stayed open and a fresh autonomous continuation was scheduled. */
	continuationRestartScheduled?: boolean;
	prompt?: GoalContinuationPrompt;
	/** The turn outcome, including interruption during preparation before a run was admitted. */
	turnOutcome?: GoalContinuationTurnOutcome["outcome"];
	/** Provider error text when `turnOutcome` is `errored`. */
	turnError?: string;
	/** Whether the submitted run ended on an empty or reasoning-only assistant reply. */
	endedEmpty?: boolean;
}

/**
 * How a submitted continuation turn ended. `interrupted` is an owner abort and leaves the goal
 * untouched; `errored` is the provider failing after the loop's own retries, which the goal must
 * record instead of staying silently `active` until someone reopens the session.
 */
export interface GoalContinuationTurnOutcome {
	outcome: "completed" | "interrupted" | "errored";
	errorMessage?: string;
	endedEmpty?: boolean;
}

/** Provider aborts and terminal errors must never drive another autonomous continuation request. */
export function isInterruptedAssistantStopReason(stopReason: StopReason | undefined): boolean {
	return stopReason === "aborted" || stopReason === "error";
}

export type GoalContinuationLoopStopReason =
	| "continuation_not_allowed"
	| "max_turns_reached"
	| "wall_clock_budget_reached"
	| "goal_budget_exhausted"
	| "already_continuing"
	| "session_disposed"
	| "goal_tool_unavailable"
	| "worker_in_flight"
	| "turn_interrupted"
	| "turn_errored";

export interface GoalContinuationLoopOptions extends GoalContinuationOnceOptions {
	/** Explicit per-invocation turn limit; 0 means unbounded. */
	maxTurns: number;
	/** Explicit per-invocation active-time limit; 0/undefined means unbounded. */
	maxWallClockMinutes?: number;
	/** Injectable monotonic-enough clock for deterministic tests. */
	now?: () => number;
}

export interface GoalContinuationLoopResult {
	turnsSubmitted: number;
	stopReason: GoalContinuationLoopStopReason;
	finalSnapshot: GoalRuntimeSnapshot;
}

let streamIdleOptionsOverride: Partial<StreamIdleOptions> | undefined;

/** Test hook: override stream-idle bounds. Pass undefined to restore user-locked defaults. */
export function setStreamIdleOptionsForTests(opts: Partial<StreamIdleOptions> | undefined): void {
	streamIdleOptionsOverride = opts;
}

export function getStreamIdleOptionsOverride(): Partial<StreamIdleOptions> | undefined {
	return streamIdleOptionsOverride;
}
