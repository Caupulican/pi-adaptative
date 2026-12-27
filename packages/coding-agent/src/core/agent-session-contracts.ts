import type { Api, Model } from "@caupulican/pi-ai";
import type { CapabilityEnvelope } from "../kernel/autonomy-contracts.ts";
import type { CoworkSettings, SessionCoworkFactory, SessionCoworkPort } from "../kernel/cowork-contracts.ts";
import { harnessLog } from "../kernel/harness-log.ts";
import type { Agent, AgentRunawayStopInfo, AgentTool, StreamIdleOptions, ThinkingLevel } from "../kernel/index.ts";
import type { SessionManager } from "../kernel/node.ts";
import type { BashOperations } from "../kernel/tool-contracts/bash-schema.ts";
import type { AdaptiveRuntimeReadiness } from "./adaptive/adaptive-runtime-readiness.ts";
import type { SessionPrivatePathScope } from "./autonomy/worker-session-private-scope.ts";
import type { ParentExecutionPolicy } from "./delegation/parent-execution-context.ts";
import type {
	ContextUsage,
	ExtensionCommandContextActions,
	ExtensionContext,
	ExtensionErrorListener,
	ExtensionRunner,
	ExtensionUIContext,
	SessionStartEvent,
	ShutdownHandler,
	ToolDefinition,
} from "./extensions/index.ts";
import type { MachineReader } from "./fleet/capacity/machine-room.ts";
import type { WorkerTerminalDeliveryInterposer } from "./foreground-terminal-handoff-controller.ts";
import type { OwnerNoticeLine } from "./harness-notice.ts";
import type { AccountModelCatalog } from "./model-router/account-models.ts";
import type { LocalRuntimeDeps } from "./models/local-runtime.ts";
import type { ModelRegistry } from "./models/model-registry.ts";
import type { InitialRouterPool } from "./models/session-model-scope.ts";
import type { ExecutionLoopMode, ObjectiveExecutionController } from "./objective-execution/index.ts";
import type { OrchestrationProfile } from "./orchestration/contracts.ts";
import type { RuntimeUpdateController } from "./orchestration/runtime-update-controller.ts";
import type { SessionBundleLease } from "./orchestration/session-bundle-lifecycle.ts";
import type { SessionStanding } from "./orchestration/session-standing.ts";
import type { SubscriptionAllowancePort } from "./provider-admission/subscription-allowance.ts";
import type { collectWorkspaceSources } from "./research/workspace-collector.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import type { SettingsManager } from "./settings/settings-manager.ts";
import type { ResourceProfileFilterSettings } from "./settings/settings-schema.ts";
import type { SystemOneSteeringPlane } from "./steering/system-one-steering-plane.ts";
import type { FileLister } from "./system-one/code-duplicates.ts";
import type { SystemOneController } from "./system-one/controller.ts";
import type { SystemOneSessionSource } from "./system-one/session-source.ts";
import type { ToolArgumentValidationStats } from "./tool-recovery-stats.ts";
import type { AgentIdentity } from "./util/agent-identity.ts";
import type { TimerSource } from "./util/timer-port.ts";
import type { WorktreeSyncEnginePorts } from "./worktree-sync/runtime.ts";

export {
	type AgentSessionEvent,
	type AgentSessionEventListener,
	type GoalContinuationLoopOptions,
	type GoalContinuationLoopResult,
	type GoalContinuationLoopStopReason,
	type GoalContinuationOnceOptions,
	type GoalContinuationOnceResult,
	type GoalContinuationTurnOutcome,
	type IsolatedCompletionOptions,
	type IsolatedCompletionResult,
	isInterruptedAssistantStopReason,
	type OwnerChannelSubmission,
	type PromptOptions,
	type ResearchLaneRunOutcome,
	type WorkerDelegationRunOutcome,
} from "./orchestration/session-contracts.ts";
export { type ParsedSkillBlock, parseSkillBlock } from "./skill-block.mjs";

export interface AgentSessionConfig {
	/** The daemon serves this phone session and owns unattended work for its project. */
	hostedChannels?: "daemon";
	/** Optional live cowork binding factory supplied by Layer 6 composition root (`sdk.ts`). */
	createCowork?: SessionCoworkFactory;
	/** Optional extra tool definitions (e.g. `visualize`) injected by Layer 6 composition root (`sdk.ts`). */
	extraTools?: readonly ToolDefinition[];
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
	/** Optional pre-built runtime update controller for adaptive runtime coordination. */
	runtimeUpdateController?: RuntimeUpdateController;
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

let streamIdleOptionsOverride: Partial<StreamIdleOptions> | undefined;

/** Test hook: override stream-idle bounds. Pass undefined to restore user-locked defaults. */
export function setStreamIdleOptionsForTests(opts: Partial<StreamIdleOptions> | undefined): void {
	streamIdleOptionsOverride = opts;
}

/** Instantiate an L6-injected root cowork port without cluttering `AgentSession`'s constructor. */
export function initSessionCowork(
	factory: SessionCoworkFactory | undefined,
	ownsProcessSingletons: boolean,
	args: {
		sessionManager: Pick<SessionManager, "getSessionId" | "getCwd" | "getStorageRoots" | "isPersisted">;
		agentDir: string;
		settingsManager: { getCoworkSettings?(): CoworkSettings | undefined; getGlobalSettings?(): unknown };
		onOwnerSteer: (text: string) => void;
		onOwnerFollowUp: (text: string) => void;
	},
): SessionCoworkPort | undefined {
	if (!ownsProcessSingletons || !factory) return undefined;
	return factory({
		sessionId: args.sessionManager.getSessionId(),
		getSessionId: () => args.sessionManager.getSessionId(),
		getReviewHome: () =>
			args.sessionManager.isPersisted() ? args.sessionManager.getStorageRoots().orchestrationHome : undefined,
		agentDir: args.agentDir,
		getCwd: () => args.sessionManager.getCwd(),
		getSettings: () =>
			args.settingsManager.getCoworkSettings?.() ??
			(args.settingsManager.getGlobalSettings?.() as { cowork?: CoworkSettings } | undefined)?.cowork ?? {
				autoMode: "auto",
			},
		onOwnerSteer: (text) => args.onOwnerSteer(text),
		onOwnerFollowUp: (text) => args.onOwnerFollowUp(text),
		onWarning: (msg) => harnessLog.warn("cowork", msg),
	});
}

export function getStreamIdleOptionsOverride(): Partial<StreamIdleOptions> | undefined {
	return streamIdleOptionsOverride;
}
