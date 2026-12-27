/**
 * Phase 1 wiring base class for {@link AgentSession}.
 * Declares core and shared runtime fields once (zero abstract mirrors) and constructs the semantic
 * plane, cache, edge-intent, unsettled ladder, queued-input persistence, operator projection,
 * supervision, project rules, provider-stream chain, context engine, skill vault, tool protocol,
 * local runtime, prompt, soul, telemetry, usage-reset, cost-guard, human-input, goal, queue, and notices.
 */

import { randomUUID } from "node:crypto";
import type { Api, AssistantMessage, ImageContent, Model, TextContent } from "@caupulican/pi-ai";
import { modelsAreEqual } from "@caupulican/pi-ai/models";
import { streamSimple } from "@caupulican/pi-ai/stream";
import type { CapabilityEnvelope } from "../kernel/autonomy-contracts.ts";
import { isWorkerSession } from "../kernel/boundary-ports.ts";
import { capabilityTierPolicy, resolveCapabilityTier } from "../kernel/capability-tier.ts";
import type { SessionCoworkPort } from "../kernel/cowork-contracts.ts";
import type { Agent } from "../kernel/index.ts";
import type { IsolatedCompletionOptions, IsolatedCompletionResult } from "../kernel/isolated-completion.ts";
import type { CustomMessage } from "../kernel/messages.ts";
import { OwnerInputLedger } from "../kernel/owner-input-ledger.ts";
import { findRepositoryGitDirectory } from "../kernel/path-scope.ts";
import type { SessionManager } from "../kernel/session/session-manager.ts";
import { runOrQueueCustomEntry } from "../kernel/session-mutation-queue.ts";
import { writeTerminalWarnings } from "../kernel/terminal-warnings.ts";
import type { AgentEvent, AgentMessage, AgentTool, ThinkingLevel } from "../kernel/types.ts";
import { VerificationObligationTracker } from "../kernel/verification-obligations.ts";
import type { ExternalCapabilityAcquisitionGate } from "./acquisition/external-capability-acquisition-gate.ts";
import type { AdaptiveRuntimeReadiness } from "./adaptive/adaptive-runtime-readiness.ts";
import { type AgentSessionAgentHookPorts, installSessionRequestHooks } from "./agent-session-agent-hooks.ts";
import {
	type createGoalProofWrites,
	createSessionOperatorProjection,
	createSessionProjectRules,
	createSessionWorkerSupervision,
} from "./agent-session-composition.ts";
import {
	type AgentSessionConfig,
	type AgentSessionEvent,
	type AgentSessionEventListener,
	getStreamIdleOptionsOverride,
	initSessionCowork,
} from "./agent-session-contracts.ts";
import type { AgentSessionEvents } from "./agent-session-events.ts";
import { handleRunawayStop, type SessionGuardDeps } from "./agent-session-guards.ts";
import type { AgentSessionMessageDelivery } from "./agent-session-message-delivery.ts";
import type { AgentSessionModelAccess } from "./agent-session-model-access.ts";
import type { AgentSessionToolActivation } from "./agent-session-tool-activation.ts";
import type { AgentSessionWorkState } from "./agent-session-work-state.ts";
import type { ExecutionCharter } from "./autonomy/execution-charter.ts";
import { buildForegroundEnvelope } from "./autonomy/foreground-envelope.ts";
import { AutonomyTelemetry } from "./autonomy-telemetry.ts";
import type { BackgroundLaneController } from "./background-lane-controller.ts";
import type { SelfCompactionController } from "./compaction/self-compaction-controller.ts";
import type { CompactionController } from "./compaction-controller.ts";
import { historyLineage } from "./context/cache-observation-recorder.ts";
import type { ArtifactStore } from "./context/context-artifacts.ts";
import { latestAssistantMessage } from "./context/message-text.ts";
import { skillsForSessionRole } from "./context/skills.ts";
import { ContextEngine, laneFingerprintForModel } from "./context-engine/index.ts";
import type { ContextPipeline } from "./context-pipeline.ts";
import type { SessionSemanticUsageDelivery } from "./cost/semantic-usage-delivery.ts";
import { CostGuardController } from "./cost-guard-controller.ts";
import type { DurableCustomMessageTurnController } from "./durable-custom-message-turn-controller.ts";
import type { BackgroundToolTaskController } from "./execution/background-tool-task-controller.ts";
import type { BashExecutionPort } from "./execution/bash-execution-port.ts";
import { SessionSemanticPlaneController } from "./execution/session-semantic-plane-controller.ts";
import type { ExtensionBindingController } from "./extension-binding-controller.ts";
import type {
	ExtensionCommandContextActions,
	ExtensionContext,
	ExtensionErrorListener,
	ExtensionRunner,
	ExtensionUIContext,
	SendUserMessageOptions,
	SessionStartEvent,
	ShutdownHandler,
	ToolDefinition,
} from "./extensions/index.ts";
import type { FailureCorpusRecorder } from "./failure-corpus.ts";
import type { ForegroundLifecycleAdapter } from "./foreground-lifecycle-adapter.ts";
import type { ForegroundRecoveryController } from "./foreground-recovery-controller.ts";
import type { ForegroundTerminalHandoffController } from "./foreground-terminal-handoff-controller.ts";
import { reportGithubOriginPinForSession } from "./github-origin-pin.ts";
import { sessionClarificationWriter } from "./goals/goal-clarification-log.ts";
import { goalRuntimeFactsOf } from "./goals/goal-runtime-snapshot.ts";
import { GoalSessionController } from "./goals/goal-session-controller.ts";
import type { GoalEvidenceRef, GoalState } from "./goals/goal-state.ts";
import { goalSourcePosition, recordGoalOwnerCorrection } from "./goals/session-goal-correction.ts";
import { HarnessNoticeController, harnessNoticeDestination } from "./harness-notice.ts";
import { HostTurnReasoningController } from "./host-turn-reasoning.ts";
import { HumanInputController } from "./human-input-controller.ts";
import { SkillCurator } from "./learning/skill-curator.ts";
import { LocalPrefixWarmController } from "./local-prefix-warm-controller.ts";
import { LocalRuntimeController } from "./local-runtime-controller.ts";
import { ContinuousChatPrefixSource } from "./memory/continuous-chat-compaction-adapter.ts";
import type { MemoryController } from "./memory-controller.ts";
import { type AccountModelCatalog, accountModelCatalogOf } from "./model-router/account-models.ts";
import { type AdvisorPoolOptions, resolveRouterCandidatePool } from "./model-router/candidate-pool.ts";
import { isLocalOrManagedRouterModel } from "./model-router/tool-escalation.ts";
import type { ModelRouterController } from "./model-router-controller.ts";
import type { ModelSelectionController, ModelSelectionOptions } from "./model-selection-controller.ts";
import { ModelAdaptationStore } from "./models/adaptation-store.ts";
import type { CompactionSupport } from "./models/compaction-support.ts";
import { configuredModelCapabilityProfile } from "./models/model-capability.ts";
import { formatModelRef } from "./models/model-identity.ts";
import type { ModelRegistry } from "./models/model-registry.ts";
import { SessionModelScope } from "./models/session-model-scope.ts";
import type { ExecutionLoopMode, ObjectiveExecutionController } from "./objective-execution/index.ts";
import { ObjectiveMutationLedger } from "./objective-execution/objective-mutation-ledger.ts";
import { TrustedDeployAdapterRegistry } from "./objective-execution/release-delivery.ts";
import { RepositoryMutationObserver } from "./objective-execution/repository-mutation-observer.ts";
import type { DeliveryState, SessionOperatorProjection } from "./operator-projection/session-operator-projection.ts";
import type { AdaptationProjection } from "./operator-projection/types.ts";
import { getResumableHumanInputSnapshot } from "./orchestration/human-input.ts";
import { resolveConfiguredOrchestrationModel } from "./orchestration/model-binding.ts";
import { validateOrchestrationProfile } from "./orchestration/profile-registry.ts";
import { isMeteredSpend } from "./orchestration/risk-budget.ts";
import type { RuntimeUpdateController } from "./orchestration/runtime-update-controller.ts";
import { claimSessionBundleLease } from "./orchestration/session-bundle-lifecycle.ts";
import { type SessionCapabilities, sessionCapabilities } from "./orchestration/session-standing.ts";
import { OrdinaryInitiative } from "./ordinary-initiative.ts";
import { type OrdinaryWorkAbortOptions, OrdinaryWorkController } from "./ordinary-work-controller.ts";
import { hasPendingOrdinaryWorkResume, resumeRecoveredOrdinaryWork } from "./ordinary-work-resume.ts";
import { OwnerChannelSession } from "./owner-channel-session.ts";
import type { ReturnBriefController } from "./owner-decisions/return-brief-controller.ts";
import { PendingInputQueueController } from "./pending-input-queue-controller.ts";
import { DeterministicPolicyGate } from "./policy-engine/index.ts";
import { createProactiveAngleExecutionPolicyState } from "./proactivity/active-work-proactivity.ts";
import type { ProfileFilterController } from "./profile-filter-controller.ts";
import { DurableOwnerRuleStore } from "./project-rules/durable-owner-rules.ts";
import type { SessionProjectRules } from "./project-rules/session-project-rules.ts";
import type { PromptSubmissionController } from "./prompt-submission-controller.ts";
import { openProviderAdmission } from "./provider-admission/gate.ts";
import type { ProviderAdmissionLedger } from "./provider-admission/ledger.ts";
import type { ProviderLimitStore } from "./provider-admission/limit-state.ts";
import {
	heldExhaustion,
	openSubscriptionAllowance,
	type SubscriptionAllowancePort,
} from "./provider-admission/subscription-allowance.ts";
import { UsageResetResume } from "./provider-admission/usage-reset-resume.ts";
import type { ProviderRequestRuntimeController } from "./provider-request-runtime-controller.ts";
import { QueuedInputPersistenceController } from "./queued-input-persistence-controller.ts";
import type { ReflectionController } from "./reflection-controller.ts";
import type { ReflectionTurnLifecycle } from "./reflection-turn-lifecycle.ts";
import { collectWorkspaceSources } from "./research/workspace-collector.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import { RuleHookDelivery } from "./rule-hooks/rule-hook-delivery.ts";
import type { SessionAnalytics } from "./session-analytics.ts";
import { SessionCacheController } from "./session-cache-controller.ts";
import { SessionEdgeIntentController } from "./session-edge-intent-controller.ts";
import { SessionRuntimeAdmissionController } from "./session-runtime-admission-controller.ts";
import { buildSessionStreamFn, isRawStreamSimpleFn } from "./session-stream-chain.ts";
import { SessionSystemPromptController } from "./session-system-prompt-controller.ts";
import type { SessionTreeNavigator } from "./session-tree-navigator.ts";
import { SessionUnsettledLadderController } from "./session-unsettled-ladder-controller.ts";
import type { SettingsManager } from "./settings/settings-manager.ts";
import type { ResourceProfileFilterSettings } from "./settings/settings-schema.ts";
import { resolveActiveSkillBodyByteLimit, SkillVaultController } from "./skill-vault.ts";
import { SoulController } from "./soul/soul-controller.ts";
import { resourceDir } from "./storage/agent-paths.ts";
import { SessionImageStore } from "./storage/session-image-store.ts";
import type { WorkerSupervisionCoordinator } from "./supervision/worker-supervision-coordinator.ts";
import { formatClarificationQuestion } from "./system-one/clarification.ts";
import { sessionOwnerFollowUpWriter } from "./system-one/owner-question-routing.ts";
import { createSessionWorkerControl, type SystemOneWorkerControl } from "./system-one/worker-control.ts";
import { SystemPromptBuilder } from "./system-prompt-builder.ts";
import type { ToolGateController } from "./tool-gate-controller.ts";
import { ToolProtocolController } from "./tool-protocol-controller.ts";
import type { ToolRecoveryLogger } from "./tool-recovery-logger.ts";
import type { ToolPerformanceStore } from "./tool-selection/tool-performance-store.ts";
import type { ToolSelectionController } from "./tool-selection/tool-selection-controller.ts";
import { readAgentIdentity } from "./util/agent-identity.ts";
import { mutationScopeForWorktree } from "./util/file-mutation-queue.ts";
import { type RuntimeWorkLease, runtimeGenerationAdmission } from "./util/runtime-generation-admission.ts";
import type { TimerSource } from "./util/timer-port.ts";

/** Exact `RuntimeBuilder` type derived via `AgentSessionToolActivation` to avoid an extra L4->L6 edge. */
export type SessionRuntimeBuilder = ReturnType<
	ConstructorParameters<typeof AgentSessionToolActivation>[0]["runtimeBuilder"]
>;

/** Phase 1 session wiring base class owning core fields and foundational controllers. */
export abstract class SessionWiringCore {
	protected readonly setBaseSystemPrompt = (prompt: string): void => {
		this._baseSystemPrompt = prompt;
	};
	readonly agent: Agent;
	protected readonly sessionManager: SessionManager;
	protected readonly settingsManager: SettingsManager;
	public capabilityEnvelope?: CapabilityEnvelope;
	protected readonly _cache: SessionCacheController;
	protected readonly _semanticPlane: SessionSemanticPlaneController;
	protected readonly _unsettledLadder: SessionUnsettledLadderController;
	protected readonly _queuedInputPersistence: QueuedInputPersistenceController;
	protected readonly _edgeIntent: SessionEdgeIntentController;
	protected _promptSubmission!: PromptSubmissionController;
	protected readonly _contextEngine: ContextEngine;
	protected readonly _completionPolicyGate: DeterministicPolicyGate;
	protected readonly _modelScope: SessionModelScope;
	protected _unsubscribeAgent?: () => void;
	protected _unsubscribeSettingsChanges?: () => void;
	protected _stopCatalogRefresh?: () => Promise<void>;
	protected _eventListeners: readonly AgentSessionEventListener[] = [];
	protected readonly _onClosingWarnings: (warnings: readonly string[]) => void;
	protected _extensionsChangedListeners: Array<() => void> = [];
	protected readonly _pendingQueue: PendingInputQueueController;
	protected _ownerReturnBrief!: ReturnBriefController;
	protected readonly _ownerInputs = new OwnerInputLedger((message) => this._foregroundLifecycle.warn(message));
	readonly ordinaryWork: OrdinaryWorkController;
	readonly hasPendingUsageResetFor = (refusal: AssistantMessage): boolean =>
		this._usageReset.hasPendingResetFor(refusal);
	readonly ownerChannel = new OwnerChannelSession(
		this as never,
		() => this._foregroundRecovery,
		(reason) => this._promptSubmission.abortSubmission(reason),
		() => this.sessionManager,
		() => this._disposed,
		(maxUsedPercent) => this._subscriptionAllowance.read(maxUsedPercent),
		() => this._ownerReturnBrief.queue(),
	);
	protected _subscriptionAllowance!: SubscriptionAllowancePort;
	protected _pendingNextTurnMessages: CustomMessage[] = [];
	protected _requestedActiveToolNames: string[] | undefined;
	protected _unboundToolGrantWarnings: string[] = [];
	protected _modelSelection!: ModelSelectionController;
	protected _bash!: BashExecutionPort;
	protected _profileFilter!: ProfileFilterController;
	protected _toolGate!: ToolGateController;
	protected readonly _ruleHooks = new RuleHookDelivery({
		getMessages: () => this._memory.requestHistory(this.agent.state.messages),
		standing: () => this._caps,
		isToolActive: (name) => this.agent.state.tools.some((t) => t.name === name),
	});
	protected readonly _mutationLedger = new ObjectiveMutationLedger();
	protected readonly _repositoryObserver = new RepositoryMutationObserver(this._mutationLedger);
	protected readonly _deployAdapters = new TrustedDeployAdapterRegistry();
	protected _toolSelection!: ToolSelectionController;
	protected _toolPerformanceStore!: ToolPerformanceStore;
	protected readonly _modelAdaptationStore: ModelAdaptationStore;
	protected _extensionRunner!: ExtensionRunner;
	protected _currentForegroundEnvelope?: CapabilityEnvelope;
	protected _resourceLoader: ResourceLoader;
	protected _customTools: ToolDefinition[];
	protected _cwd: string;
	protected readonly _shellSessionKey = `agent:${randomUUID()}`;
	protected _mutationScopeKey: string | undefined;
	protected get mutationScope(): string {
		this._mutationScopeKey ??= mutationScopeForWorktree(this._cwd);
		return this._mutationScopeKey;
	}
	protected _agentDir: string;
	protected readonly _orchestrationHome: ReturnType<SessionManager["getStorageRoots"]>["orchestrationHome"];
	protected readonly _providerAdmissionLedger: ProviderAdmissionLedger;
	protected readonly _providerLimitStore: ProviderLimitStore;
	protected _collectWorkspaceSources: typeof collectWorkspaceSources;
	protected readonly _localRuntimeController: LocalRuntimeController;
	protected readonly _localPrefixWarm: LocalPrefixWarmController;
	protected readonly _toolProtocol: ToolProtocolController;
	protected readonly _systemPromptBuilder: SystemPromptBuilder;
	readonly ownerSystemPrompt: SessionSystemPromptController;
	readonly soul: SoulController;
	protected readonly _autonomyTelemetry: AutonomyTelemetry;
	protected _backgroundLanes!: BackgroundLaneController;
	protected _backgroundToolTasks!: BackgroundToolTaskController;
	protected _terminalHandoffs!: ForegroundTerminalHandoffController;
	protected _durableCustomMessageTurns!: DurableCustomMessageTurnController;
	protected readonly _harnessNotices: HarnessNoticeController;
	protected readonly _humanInput: HumanInputController;
	protected _memory!: MemoryController;
	protected readonly _continuousChatPrefix = new ContinuousChatPrefixSource();
	protected _compactionSupport!: CompactionSupport;
	protected _compaction!: CompactionController;
	protected _selfCompaction!: SelfCompactionController;
	protected _providerRequestRuntime!: ProviderRequestRuntimeController;
	protected _pipeline!: ContextPipeline;
	protected _extensionRunnerRef?: { current?: ExtensionRunner };
	protected _initialActiveToolNames?: string[];
	protected _allowedToolNames?: Set<string>;
	protected _excludedToolNames?: Set<string>;
	protected _toolProfileFilter?: Required<ResourceProfileFilterSettings>;
	protected _explicitToolProfileFilter?: Required<ResourceProfileFilterSettings>;
	protected readonly _isExplicitModel: boolean;
	protected readonly _isExplicitThinking: boolean;
	protected _analytics!: SessionAnalytics;
	spawnedUsageReceipts!: ReturnType<SessionAnalytics["createSpawnedUsageReceiptPort"]>;
	protected _semanticUsage!: SessionSemanticUsageDelivery;
	protected _treeNavigator!: SessionTreeNavigator;
	protected readonly _costGuard: CostGuardController;
	readonly hostTurnReasoning: HostTurnReasoningController;
	protected _modelRouter!: ModelRouterController;
	protected readonly _proactiveAngleWakePolicy = createProactiveAngleExecutionPolicyState();
	protected _foregroundLifecycle!: ForegroundLifecycleAdapter;
	protected _foregroundRecovery!: ForegroundRecoveryController;
	protected _failureCorpus!: FailureCorpusRecorder;
	protected _toolRecoveryLogger!: ToolRecoveryLogger;
	protected readonly _skillVault: SkillVaultController;
	protected _skillCuratorInstance?: SkillCurator;
	protected _disposed = false;
	protected readonly _runtimeAdmission: SessionRuntimeAdmissionController;
	protected readonly _timers: TimerSource;
	protected _closingRuntimeWaitOnly = false;
	protected _closingConsumerReleased = false;
	protected _disposeCompletion: Promise<void> | undefined;
	protected readonly _reflectionAbort = new AbortController();
	protected _branchGeneration = 0;
	protected _reflectionTurnLifecycle!: ReflectionTurnLifecycle;
	protected _reflection!: ReflectionController;
	protected readonly _goals: GoalSessionController;
	protected _goalProof!: ReturnType<typeof createGoalProofWrites>;
	protected _agentHookPorts!: AgentSessionAgentHookPorts;
	protected _agentEvents!: AgentSessionEvents;
	protected _modelAccess!: AgentSessionModelAccess;
	protected _toolActivation!: AgentSessionToolActivation;
	readonly queueMutation = <T>(commit: () => T) => this.sessionManager.queueMutation(commit);
	protected _messageDelivery!: AgentSessionMessageDelivery;
	protected _workState!: AgentSessionWorkState;
	protected readonly _caps: SessionCapabilities;
	protected _baseToolsOverride?: Record<string, AgentTool>;
	protected _sessionStartEvent!: SessionStartEvent;
	protected _extensionUIContext?: ExtensionUIContext;
	protected _extensionMode: ExtensionContext["mode"] = "print";
	protected _extensionCommandContextActions?: ExtensionCommandContextActions;
	protected _extensionShutdownHandler?: ShutdownHandler;
	protected _extensionErrorListener?: ExtensionErrorListener;
	protected _modelRegistry: ModelRegistry;
	protected _runtimeBuilder!: SessionRuntimeBuilder;
	runtimeUpdates!: RuntimeUpdateController;
	protected _extensionBinding!: ExtensionBindingController;
	protected _baseSystemPrompt = "";
	protected readonly _pathAliasWrappedTools = new WeakSet<AgentTool>();
	protected readonly _accountModels: AccountModelCatalog;
	protected readonly _usageReset: UsageResetResume;
	protected _executionLoopMode?: ExecutionLoopMode;
	protected _objectiveExecutionController?: ObjectiveExecutionController;
	protected _adaptiveReadiness?: AdaptiveRuntimeReadiness;
	protected readonly _ownerRules: DurableOwnerRuleStore;
	protected readonly _projectRules: SessionProjectRules;
	protected readonly _workerSupervision: WorkerSupervisionCoordinator;
	protected readonly _operatorProjection: SessionOperatorProjection;
	protected _acquisitionGate?: ExternalCapabilityAcquisitionGate;
	protected _executionCharter?: ExecutionCharter;
	protected _adaptationProjection?: AdaptationProjection;
	protected _deliveryState: DeliveryState = "none";
	protected _workerControl?: SystemOneWorkerControl;
	protected readonly _deliveryToolCalls = new Set<string>();
	protected _operatorBlocker?: string;
	readonly cowork: SessionCoworkPort | undefined;
	protected _unsubscribeIdleOccupancy?: () => void;
	protected _earlyDisplayedUserMessages = new Set<AgentMessage>();
	protected _hasMutableEventListeners = false;
	protected _imageStoreCache: { key: string; store: SessionImageStore } | undefined;
	protected readonly _handleAgentEvent = (event: AgentEvent): Promise<void> =>
		this._agentEvents.handleAgentEvent(event);
	readonly getRunningBackgroundToolCount = () => this._backgroundToolTasks.getRunningTaskCount();
	readonly goalSourcePosition = (goal: GoalState) => goalSourcePosition(this.sessionManager, goal);
	readonly recordGoalOwnerCorrection = (goal: GoalState, objective: string, now: string, entryId?: string) =>
		recordGoalOwnerCorrection(this.sessionManager, goal, objective, now, entryId);
	readonly observeGoalEvidence = (evidence: GoalEvidenceRef) => this._runtimeBuilder.observeGoalEvidence(evidence);

	constructor(config: AgentSessionConfig) {
		this._initCoordinatorSlices();
		this._caps = sessionCapabilities(config.standing);
		const { agentDir, orchestrationHome } = config.sessionManager.getStorageRoots();
		this._orchestrationHome = orchestrationHome;
		const bundleLease = claimSessionBundleLease(
			config.bundleLease,
			orchestrationHome,
			config.sessionManager.getSessionId(),
			config.sessionManager.isPersisted(),
		);
		this.agent = config.agent;
		this.settingsManager = config.settingsManager;
		this.cowork = initSessionCowork(config.createCowork, this._caps.ownsProcessSingletons, {
			sessionManager: config.sessionManager,
			agentDir,
			settingsManager: this.settingsManager,
			onOwnerSteer: (t) => void this._admitQueuedOwner("steer", t),
			onOwnerFollowUp: (t) => void this._admitQueuedOwner("followUp", t),
		});
		const cowork = this.cowork;
		this._completionPolicyGate = new DeterministicPolicyGate(
			cowork
				? {
						coworkGate: {
							coworkState: { isCompletionBlocked: (repoRoot) => [...cowork.activeBlocks(repoRoot)] },
							getCurrentDiffHash: () => undefined,
							isHeld: () => cowork.reviewState.isHeld(),
							getHoldReason: () => cowork.reviewState.getHoldReason(),
						},
					}
				: undefined,
		);
		this.capabilityEnvelope = config.capabilityEnvelope;
		this._modelAccess.pinned = config.pinnedModel === true;
		this._onClosingWarnings = config.onClosingWarnings ?? writeTerminalWarnings;
		const stockRequest = this.agent.streamFn === streamSimple && !this.agent.onPayload;
		this._accountModels =
			config.accountModels ??
			accountModelCatalogOf(config.modelRegistry, () => stockRequest && this._modelAccess.canReuseAccountIdentity());
		this._executionLoopMode = config.executionLoopMode;
		this._objectiveExecutionController = config.objectiveExecutionController;
		this._adaptiveReadiness = config.adaptiveReadiness;
		const {
			getSessionManager,
			getSettingsManager,
			getModelRegistry,
			getCwd,
			getAgentDir,
			getModel,
			getContextUsage,
			getGoalStateSnapshot,
			isStreaming,
			isDisposed,
			getActiveToolNames,
			getExtensionRunner,
			getSystemOneController,
			getDecisionLedger,
			emit,
			warn,
		} = this._corePorts();
		const sessionManagers = { getSessionManager, getSettingsManager };
		const recordOwnerFollowUp = sessionOwnerFollowUpWriter(agentDir, () => this.sessionManager.getSessionId());
		this._semanticPlane = new SessionSemanticPlaneController({
			agentDirForLedger: agentDir,
			isDisposed,
			getSessionManager,
			getSystemOneSettings: () => this.settingsManager.getSystemOneSettings(),
			source: config.systemOne,
			controller: config.systemOneController,
			steeringPlane: config.steeringPlane,
		});
		this.ordinaryWork = new OrdinaryWorkController({
			getSessionManager,
			initiative: new OrdinaryInitiative({
				getModel,
				getModelRegistry,
				getAgentDir,
				getSettingsManager,
				getCwd,
				getActiveToolNames,
				getEnvelope: () => this.capabilityEnvelope,
				manifests: () => this._foregroundRecovery.toolManifests,
				busy: () =>
					this._workState.getSessionWorkState().workerLanes.kind !== "none" ||
					this.getRunningBackgroundToolCount() > 0 ||
					!this.ordinaryWork.mayReview() ||
					this._proactiveAngleWakePolicy.isActive(),
			}),
			peerFollowUp: (opening) => this._runtimeBuilder.peerFollowUp(opening),
			getStore: () => this._semanticPlane.getDecisionLedger()?.ordinaryWork,
			peekStore: () => this._semanticPlane.peekDecisionLedger()?.ordinaryWork,
			reportingRequirements: () => this._memory.reportingRequirements(),
			getTaskRuntimeSnapshot: () => this._backgroundLanes.getTaskRuntimeSnapshot(),
			timers: config.timers,
			onWorkerWaitExpired: () => this._restoreOrdinaryWorkAfterResume(),
			isEnabled: () => !this._disposed && this._caps.ownsWorkLifecycle,
			ownershipGoalId: () => this._goals.getOwnershipGoalId(),
			mayReview: () =>
				!this.runtimeUpdates.shouldStopAfterTurn() &&
				!this._pendingQueue.deliverableCount &&
				!this._hasPendingIdleContinuation() &&
				getResumableHumanInputSnapshot(this.sessionManager)?.status !== "pending",
			warn,
		});
		this._ownerRules = new DurableOwnerRuleStore({ agentDir, projectKey: config.cwd });
		this._contextEngine = new ContextEngine({ laneFingerprint: laneFingerprintForModel(this.agent.state.model) });
		this._cache = new SessionCacheController({
			contextEngine: this._contextEngine,
			getSessionManager,
			getSessionId: () => this.sessionManager.getSessionId(),
			getCwd,
			getMessages: () => this.agent.state.messages,
			getForegroundLineage: () => this._foregroundLineage(),
			setMessages: (messages) => {
				this.agent.state.messages = messages;
			},
			getModel,
			getContextUsage,
			getDecisionLedger,
			advancePromptDate: () => this._systemPromptBuilder.advancePromptDate(),
			drainDeferredSkills: (reason) => this._skillVault.drainDeferredAtColdMoment(reason),
			isLiveReloadBusy: () => this._disposed || this._foregroundRecovery.isForegroundOccupied,
			isLiveReloadDisposed: () => this._disposed,
			isLiveReloadCompacting: () => this._compaction.isRunning() || this._treeNavigator.isRunning(),
			getLiveReloadGeneration: () => this._branchGeneration,
			isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
			areProjectInstructionsEnabled: () => this.settingsManager.areProjectInstructionsEnabled(),
			prepareLiveReload: () => this._compaction.cancelIdlePreparationAndWait(),
			liveExtensionChange: async (path, action) => {
				if (action === "reconcile") return this._runtimeBuilder.reconcileLoadedExtensions();
				if (path && action === "unload") return this._runtimeBuilder.unloadExtensionLive(path);
				if (path) return this._runtimeBuilder.loadExtensionLive(path);
			},
			refreshBaseSystemPrompt: (revoke) => this._refreshBaseSystemPrompt(revoke),
			resetSanitizerPrefixHorizon: () => this.agent.resetSanitizerPrefixHorizon(),
			previewWorkerModel: (role) => this._backgroundLanes.previewWorkerModel(role),
			findModel: (provider, modelId) => this._modelRegistry.find(provider, modelId),
			getGoalState: getGoalStateSnapshot,
			getObjective: (id) => this._backgroundLanes.getTaskRuntimeSnapshot()?.objectives[id]?.objective,
			executeObjectiveRootRoute: (route, signal, submitted) =>
				this._goals.objectiveRootExecutor().execute(route, signal, submitted),
			runWorkerDelegationOnce: (request, started) => this._backgroundLanes.runWorkerDelegationOnce(request, started),
			sendNextTurnCustomMessage: (message, assertCurrent) =>
				this._messageDelivery.deliverCustomMessageWithLease(
					message,
					{ deliverAs: "nextTurn" },
					undefined,
					assertCurrent,
				),
			warn: (message) => this._foregroundLifecycle.warn(message),
		});
		this._edgeIntent = new SessionEdgeIntentController({
			...sessionManagers,
			getModelRegistry,
			getCwd,
			getAgentDir,
			standing: this._caps,
			sessionStanding: config.standing,
			getForegroundToolNames: getActiveToolNames,
			getSessionConfinement: () => this._runtimeBuilder.sessionConfinement,
			isDisposed,
			getReflectionAbortSignal: () => this._reflectionAbort.signal,
			getSystemOneController,
			systemOne: this._semanticPlane,
			getDecisionLedger,
			getCurrentSubmissionEpoch: () => this._foregroundRecovery.getCurrentSubmissionEpoch(),
			getTestTask: () => this._goals.getOwnershipGoalId() ?? this.ordinaryWork.activeOpeningEntryId(),
			getLastUserRequest: () => this._promptSubmission?.lastUserRequest ?? "",
			getOwnerRulePolicies: () => this._ownerRules.list(),
			getProjectRules: () => this._projectRules,
			getWrittenMutationPaths: () => {
				const gitRoot = findRepositoryGitDirectory(this._cwd, "readable")?.root ?? this._cwd;
				return this._mutationLedger.writtenPaths(this.objectiveMutationId(), gitRoot);
			},
			getAllTools: () => this._runtimeBuilder.getAllTools(),
			getToolSourceInfo: (name) => this._runtimeBuilder.getToolSourceInfo(name),
			getRouterCandidatePool: () => this._getRouterCandidatePool(),
			withTaskDirectoryContext: (...args) => this._runtimeBuilder.withTaskDirectoryContext(...args),
			noteSystemOneTaskDirectoryUnavailable: (err) => this._agentEvents.noteSystemOneTaskDirectoryUnavailable(err),
			pushPendingNextTurnMessage: (msg) => this._pendingNextTurnMessages.push(msg),
			setOperatorBlocker: (blocker) => {
				this._operatorBlocker = blocker;
			},
			emitWarning: warn,
			getForegroundRun: () => this._foregroundRecovery,
			getHarnessNotices: () => this._harnessNotices,
			ownerChannel: this.ownerChannel,
			holdsAgainAtExecution: (call) => this._runtimeBuilder.holdsAgainAtExecution(call),
			isProactiveAngleActive: () => this._proactiveAngleWakePolicy.isActive(),
		});
		this._unsettledLadder = new SessionUnsettledLadderController({
			getSessionManager,
			getAgentDir,
			keepsOwnerFollowUps: () => this._caps.keepsOwnerFollowUps,
			isHandoff: () => this._edgeIntent.handoff,
			getLastUserRequest: () => this._promptSubmission?.lastUserRequest ?? "",
			getMessages: () => this.agent.state.messages,
			getSystemOneController,
			resolveExpensiveModel: () => this._modelRouter.resolveExpensiveModel(),
			runIsolatedCompletion: (opts) => this.runIsolatedCompletion(opts),
			settleLatestOwnerPolicy: (signal) => this._edgeIntent.settleOwnerPolicy("latest", signal),
			getGoalStateSnapshot,
			getLaneRecords: () => this._backgroundLanes.getLaneRecords(),
			getExtensionUIContext: () => this._extensionUIContext,
			getToolArtifactStore: () => this._pipeline.getToolArtifactStore(),
			codeDuplicateFileLister: config.codeDuplicateFileLister,
			getSessionImageStore: () => this._getSessionImageStore(),
			sendOwnerItemsMessage: (items, content, lease) =>
				this._messageDelivery.deliverCustomMessage(
					{ customType: "owner_items", content, display: true, details: { items } },
					undefined,
					lease,
				),
			emitWarning: warn,
		});
		this._queuedInputPersistence = new QueuedInputPersistenceController({
			getSessionManager,
			getPendingQueue: () => this._pendingQueue,
			getSessionImageStore: () => this._getSessionImageStore(),
			isDisposed,
			isStreaming,
			judgeOwnerRequest: (words, signal, acceptedOrder) =>
				this._edgeIntent.judgeOwnerRequest(words, signal, acceptedOrder),
			enqueueOwnerWords: (words, acceptedOrder, judgment) =>
				this._edgeIntent.enqueueOwnerWords(words, acceptedOrder, judgment),
			ownerInputs: this._ownerInputs,
			acceptQueuedOwnerWords: (kind, text) => this._promptSubmission.acceptQueuedOwnerWords(kind, text),
			emitQueueUpdate: () => this._emitQueueUpdate(),
			emitWarning: warn,
		});
		this._operatorProjection = createSessionOperatorProjection({
			sessionManager: config.sessionManager,
			settingsManager: config.settingsManager,
			ownerRules: this._ownerRules,
			getGoalStateSnapshot,
			getLaneRecords: () => this._backgroundLanes.getLaneRecords(),
			getActiveVerificationIds: () => this._verificationTracker().getActiveIds(),
			getAdaptationProjection: () => this._adaptationProjection,
			getDeliveryState: () => this._deliveryState,
			getContextUsage,
			getOperatorBlocker: () => this._operatorBlocker,
			getGoalRuntimeSnapshot: (settings) => this._goals.getRuntimeSnapshot(settings),
			getExecutionLoopMode: () => this._executionLoopMode,
			getLastObjectiveRoute: () => this._objectiveExecutionController?.getLastRoute(),
			getSessionWorkState: () => this._workState.getSessionWorkState(),
			getStageSink: () => this._stageSinkForSession(),
		});
		this._workerSupervision = createSessionWorkerSupervision({
			sessionManager: config.sessionManager,
			cwd: config.cwd,
			systemOne: this._semanticPlane,
			systemOneWorkerControl: this._getSystemOneWorkerControl(),
			emit,
			getOperatorProjection: () => this._operatorProjection,
			getDecisionLedger,
			getTaskRuntimeSnapshot: () => this._backgroundLanes.getTaskRuntimeSnapshot(),
		});
		this._projectRules = createSessionProjectRules({
			cwd: config.cwd,
			resourceLoader: config.resourceLoader,
			ownerRules: this._ownerRules,
			systemOne: this._semanticPlane,
			sessionManager: config.sessionManager,
			emit,
			getSystemOneController,
			getOperatorProjection: () => this._operatorProjection,
		});
		const modelAdaptationStore = ModelAdaptationStore.forAgentDir(agentDir, { deferPerfSamples: true });
		this._modelAdaptationStore = modelAdaptationStore;
		installSessionRequestHooks(this.agent, this._agentHookPorts);
		const providerAdmission = openProviderAdmission(agentDir, config.sessionManager.getSessionId(), config.timers);
		this._providerAdmissionLedger = providerAdmission.ledger;
		this._providerLimitStore = providerAdmission.limits;
		this.agent.streamFn = buildSessionStreamFn({
			baseStreamFn: this.agent.streamFn,
			settingsManager: config.settingsManager,
			sessionManager: config.sessionManager,
			modelAdaptationStore,
			providerAdmissionLedger: providerAdmission.ledger,
			providerLimitStore: providerAdmission.limits,
			modelExhaustion: (ref) =>
				heldExhaustion(ref, this._foregroundRecovery, this._subscriptionAllowance, this._modelRegistry),
			agentDir,
			authStorage: config.modelRegistry.authStorage,
			redactSensitiveText: (text, additionalValues) =>
				this._runtimeBuilder.credentialExposureBoundary.redactSensitiveText(text, additionalValues),
			createSensitiveTextRedactor: (additionalValues) => {
				const boundary = this._runtimeBuilder.credentialExposureBoundary;
				return (
					boundary.createSensitiveTextRedactor?.(additionalValues) ??
					((text: string) => boundary.redactSensitiveText(text, additionalValues))
				);
			},
			getSensitiveValues: () => this._runtimeBuilder.credentialExposureBoundary.getSensitiveValues?.() ?? [],
			onWait: (event) => this._emit({ type: "provider_admission_wait", ...event }),
			getRepetitionGuardRepeats: () => this._getCapabilityTierPolicy().repetitionGuardRepeats,
			getStreamIdleOptionsOverride,
		});
		this._modelAccess.bindRequestIdentity();
		this.sessionManager = config.sessionManager;
		this.agent.state.messages = this.sessionManager.buildSessionContext().messages;
		this.agent.resetSanitizerPrefixHorizon();
		if (config.orchestrationProfile) {
			validateOrchestrationProfile(config.orchestrationProfile);
			const resolved = resolveConfiguredOrchestrationModel(config.orchestrationProfile, config.modelRegistry);
			if (!resolved) {
				throw new TypeError(
					`Orchestration profile '${config.orchestrationProfile.profileId}' has no configured, authenticated model that supports its exact thinking level.`,
				);
			}
			if (!this.agent.state.model || !modelsAreEqual(this.agent.state.model, resolved.model))
				this.sessionManager.appendModelChange(resolved.model.provider, resolved.model.id);
			if (this.agent.state.thinkingLevel !== resolved.binding.thinkingLevel)
				this.sessionManager.appendThinkingLevelChange(resolved.binding.thinkingLevel as ThinkingLevel);
			this.agent.state.model = resolved.model;
			this._contextEngine.selectLane(resolved.model);
			this.agent.state.thinkingLevel = resolved.binding.thinkingLevel as ThinkingLevel;
			this.settingsManager.setRuntimeResourceProfiles([...config.orchestrationProfile.resourceProfileNames]);
		}
		this._modelScope = new SessionModelScope(
			config,
			config.orchestrationProfile
				? { model: this.agent.state.model, thinkingLevel: this.agent.state.thinkingLevel }
				: undefined,
		);
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		this._agentDir = agentDir;
		this._runtimeAdmission = new SessionRuntimeAdmissionController(
			runtimeGenerationAdmission(agentDir),
			emit,
			bundleLease,
			config.timers.port("session-release"),
		);
		this._timers = config.timers;
		this._modelRegistry = config.modelRegistry;
		this._subscriptionAllowance = openSubscriptionAllowance(config, getModel);
		this._collectWorkspaceSources = config.collectWorkspaceSources ?? collectWorkspaceSources;
		this._isExplicitModel = config.isExplicitModel ?? false;
		this._isExplicitThinking = config.isExplicitThinking ?? false;
		if (this._caps.answersForCheckout) {
			void reportGithubOriginPinForSession(this._cwd, this.sessionManager, {
				isDisposed,
				warn: (message: string) => this._foregroundLifecycle.warn(message),
			});
		}
		this._skillVault = new SkillVaultController({
			isWarmTurn: () =>
				!this._disposed && this._foregroundRecovery.isForegroundOccupied && !this._cache.isSystemPromptCold(),
			getSkills: () => skillsForSessionRole(this._resourceLoader.getActiveSkills()),
			getFullSkills: () => skillsForSessionRole(this._resourceLoader.getSkills().skills),
			refreshSkills: (onBlocked) => this._resourceLoader.refreshSkills?.(onBlocked),
			requestLiveRefresh: (apply) => this._cache.liveReload.deferWhileBusy("skills-vault", apply),
			getSemanticEngine: () => this._semanticPlane.recordingSemanticEngine(),
			getSemanticProvider: () => config.systemOne?.provider ?? this.settingsManager.getSystemOneSettings().provider,
			getSearchOrigin: () => this._semanticUsage.captureOrigin(),
			getMaxBodyBytes: () =>
				Math.min(
					resolveActiveSkillBodyByteLimit(this.agent.state.model?.contextWindow),
					this._getCapabilityTierPolicy().skillBodyMaxBytes,
				),
			onSkillUsed: (skill) => {
				if (skill.promoted) this._skillCurator.recordUse(skill.name, Date.now());
			},
			getSessionManager,
			appendPolicyEntry: (customType, data) => runOrQueueCustomEntry(this.sessionManager, customType, data) ?? "",
		});
		this._toolProtocol = new ToolProtocolController({
			agent: this.agent,
			agentDir: this._agentDir,
			settingsManager: this.settingsManager,
			getModelRegistry,
			adaptationStore: modelAdaptationStore,
			isRawStreamSimple: (fn) => isRawStreamSimpleFn(fn),
			getRequiredRequestAuth: (model) => this._modelAccess.getRequiredRequestAuth(model),
			addSpawnedUsage: (usage, opts) => this._analytics.addSpawnedUsage(usage, opts),
			emitWarning: warn,
			sendCorrectiveSteer: (message) =>
				this._messageDelivery.deliverCustomMessageWithLease(
					{ customType: "text-protocol-corrective-steer", content: message, display: false },
					{ deliverAs: "nextTurn" },
				),
			findLastAssistantMessage: () => this._findLastAssistantMessage(),
			buildToolFreeSystemPrompt: (suffix) =>
				this._systemPromptBuilder.enforceSystemPromptBudget(
					`${this._systemPromptBuilder.buildSystemPromptForToolNames([])}\n\n${suffix}`,
				),
			isDisposed,
		});
		this.agent.onTextToolProtocolParse = (event) => this._toolProtocol.handleTextProtocolParse(event);
		this.agent.requestGuard = () => this.ownerChannel.assertForegroundRequestAuthorized();
		this.agent.getPromptRevocations = () => this._systemPromptBuilder.promptRevocations;
		this._toolProtocol.applyRepairLayerSettings();
		this._localRuntimeController = new LocalRuntimeController({
			agentDir: this._agentDir,
			localRuntimeDeps: config.localRuntimeDeps,
			getLastAssistantMessage: () => this._findLastAssistantMessage(),
			emit,
			isRuntimeDisabled: (runtime) => !this.settingsManager.isLocalRuntimeEnabled(runtime),
		});
		this._localPrefixWarm = new LocalPrefixWarmController({
			getStreamFn: () => this.agent.streamFn,
			getTools: () => this.agent.state.tools,
			getSystemPrompt: () => this._baseSystemPrompt,
			getRequestHooks: () => ({ onPayload: this.agent.onPayload, onResponse: this.agent.onResponse }),
			isRawStreamSimple: (streamFn) => isRawStreamSimpleFn(streamFn),
			getRequiredRequestAuth: (model) => this._modelAccess.getRequiredRequestAuth(model),
			getRequestAuthResolver: () => this.agent.resolveProviderRequestAuth,
			ensureManagedModelReady: (model) => this._localRuntimeController.ensureIsolatedModelReady(model),
			resolveToolProtocol: (model) => this._toolProtocol.resolveModelToolProtocol(model),
		});
		this._systemPromptBuilder = new SystemPromptBuilder({
			getCwd,
			getSettingsManager,
			getResourceLoader: () => this._resourceLoader,
			getMemoryManager: () => this._memory.getMemoryManager(),
			hasTool: (name) => this._runtimeBuilder.hasTool(name),
			getTool: (name) => this._runtimeBuilder.getRegisteredTool(name),
			getToolPromptSnippet: (name) => this._runtimeBuilder.getToolPromptSnippet(name),
			getToolPromptGuidelines: (name) => this._runtimeBuilder.getToolPromptGuidelines(name),
			getModelAdaptationRules: () => this._toolProtocol.getAdaptationRulesForPrompt(),
			getActiveExtensions: () => this._extensionRunner.activeExtensions,
			getModelCapabilityProfile: () => this._getModelCapabilityProfile(),
			standing: this._caps,
			isPersistent: () => this.agent.state.thinkingLevel === "persistent",
			getToolSelectionHints: () => this._toolSelection.getPromptHints(),
			getSessionConfinement: () => this._runtimeBuilder.sessionConfinement,
			getSystemPromptOverride: () => this.ownerSystemPrompt.get(),
			getAgentIdentity: () => config.agentIdentity ?? readAgentIdentity(this._agentDir),
			promptClock: config.timers.port("system-prompt"),
		});
		this.ownerSystemPrompt = new SessionSystemPromptController({
			builder: this._systemPromptBuilder,
			getSessionManager,
			isStreaming,
			getActiveToolNames,
			getPrompts: () => ({ base: this._baseSystemPrompt, live: this.agent.state.systemPrompt }),
			installPrompt: (prompt) => {
				this._baseSystemPrompt = prompt;
				this.agent.state.systemPrompt = prompt;
			},
			getRunOrigin: () => this._foregroundRecovery.turnOrigin.origin(),
		});
		this.soul = new SoulController({
			agentDir: this._agentDir,
			systemOne: this._semanticPlane,
			emitWarning: warn,
			observeHarnessNoticeOrWarn: (kind, read) => this._harnessNotices.observeOrWarn(kind, read),
		});
		this._autonomyTelemetry = new AutonomyTelemetry({
			getSessionManager,
			getLastModelRouterDecision: () => this._modelRouter.getLastDecision(),
			getLastResearchLaneSkipReason: () => this._backgroundLanes.getLastResearchLaneSkipReason(),
			getCostSummary: () => this._analytics.getCostSummary(),
			getGoalStateSnapshot,
			getActiveLaneCount: () => this._backgroundLanes.getActiveLaneCount(),
			getLearningAuditRecords: () => this._reflection.getLearningAuditRecords(),
		});
		this._usageReset = new UsageResetResume({
			enabled: !isWorkerSession(),
			clock: config.timers.port("provider-admission"),
			modelRegistry: config.modelRegistry,
			inRunRetryMaxMs: () => this.settingsManager.getProviderRetrySettings().maxRetryDelayMs,
			modelExhaustion: (ref) => this._foregroundRecovery.modelExhaustion(ref),
			transcript: { agent: this.agent, sessionManager: this.sessionManager },
			waitForIdle: () => this._foregroundRecovery.waitForIdle(),
			isDisposed,
			goals: () => this._goals,
			continueTurn: (isCurrent, auth, origin) =>
				this._durableCustomMessageTurns.continueAfterErrors(
					isCurrent,
					this._goals.getOwnershipGoalId(),
					auth,
					origin,
				),
			captureRunScope: () => this.ownerChannel.captureRunScope(),
			restoredRefusalScope: (refusal) => this.ownerChannel.restoredRefusalScope(refusal),
			warn: (message) => this._foregroundLifecycle.warn(message),
		});
		this.hostTurnReasoning = new HostTurnReasoningController(() => this.settingsManager.getCheapTurnSettings());
		this._costGuard = new CostGuardController({
			getSettings: () => this.settingsManager.getCostGuardSettings(),
			getCompactionReserveTokens: () => this.settingsManager.getCompactionReserveTokens(),
			getSpawnedMeteredUsd: () => this._analytics.getSpawnedMeteredUsd(this._modelRegistry, this._backgroundLanes),
			isUnmeteredSubscription: (model) => !isMeteredSpend(model, this._modelRegistry),
		});
		this._humanInput = new HumanInputController({
			getSessionManager,
			getUIContext: () => this._extensionUIContext,
			isHandoff: () => this._edgeIntent.handoff,
			isDisposed,
			isStreaming,
			getModel,
			getArtifactStore: () => this._getToolArtifactStore(),
			getImageStore: () => this._getSessionImageStore(),
			runAgentPrompt: (messages, signal) => this._foregroundRecovery.runAgentPrompt(messages, undefined, signal),
			recordObjectiveClarification: sessionClarificationWriter(this as never),
			recordOwnerFollowUp: (request, reason) =>
				recordOwnerFollowUp({
					question: formatClarificationQuestion(request.questions),
					reason,
					request: this._promptSubmission?.lastUserRequest ?? "",
				}),
		});
		this._goals = new GoalSessionController({
			currentWorkerEvidenceIds: this._goalProof.currentWorkerEvidenceIds,
			getSessionManager,
			hasActiveSelfCompaction: () => this._selfCompaction.hasActiveSelfCompaction(),
			timers: config.timers,
			getModel,
			completionSources: () => this._runtimeBuilder.goalCompletionSources(),
			runtimeFacts: () => goalRuntimeFactsOf(this._backgroundLanes, this._backgroundToolTasks.list()),
			waitForObjectiveWorkers: (context, signal) => this._workState.waitForObjectiveWorkers(context, signal),
			getOwnerEvidence: () => this._reflection.ownerEvidence,
			hasDurableGoalObjective: (id) => this._backgroundLanes.hasDurableGoalObjective(id),
			synchronizeGoalState: (state) => {
				this._edgeIntent.localTests.noteGoal(state, this._reflection.ownerEvidence);
				this._unsettledLadder.noteGoalState(state);
				this._backgroundLanes.synchronizeGoalState(state);
				this.ordinaryWork.settleGoalHandoff(state);
				this._emit({ type: "goal_state_changed", state });
			},
			scheduleGoalAutoContinueFromIdle: () => this._backgroundLanes.scheduleGoalAutoContinueFromIdle(),
			describeAutoContinue: (snapshot) => this._backgroundLanes.describeGoalAutoContinue(snapshot),
			getAutoContinueHold: () => this._backgroundLanes.goalAutoContinueHold(),
			prompt: (text, options) => this._promptWithRuntimeLease(text, options),
			getForegroundSubmissionEpoch: () => this._foregroundRecovery.getCurrentSubmissionEpoch(),
			emitWarning: warn,
			resolveCompletionRejection: (input) => this._unsettledLadder.resolveGoalCompletionOwnerDecision(input),
			getExecutionLoopMode: () => this._executionLoopMode,
			getObjectiveExecutionController: () => this._objectiveExecutionController,
			onEmptyContinuationRunaway: (info) => handleRunawayStop(this._guardDeps(), info),
		});
		this._pendingQueue = new PendingInputQueueController({
			reloadRuntime: (authority) => this._reloadWithAuthority(authority),
			agent: this.agent,
			skillVault: this._skillVault,
			goals: this._goals,
			getExtensionRunner,
			getPromptTemplates: () => this._resourceLoader.getActivePrompts(),
			noteOwnerAuthoredMessage: (message, text, pasted) => this._reflection.markOwnerInput(message, text, pasted),
			authorizeParentNoteOwner: (inputId) => {
				const epoch = this._foregroundRecovery.getCurrentSubmissionEpoch();
				if (epoch === undefined) throw new Error("Parent note admission requires a foreground owner.");
				this.sessionManager.authorizeParentNoteOwner(inputId, epoch);
			},
			getInputContext: () => ({
				sessionId: this.sessionManager.getSessionId(),
				sessionFile: this.sessionManager.getSessionFile(),
				branchGeneration: this._branchGeneration,
			}),
			isInputContextCurrent: (context) =>
				context.sessionId === this.sessionManager.getSessionId() &&
				context.branchGeneration === this._branchGeneration,
			onInputHeld: (input, reason) => this._queuedInputPersistence.noteHeldQueuedInput(input.text, reason),
			onInputCancelled: (input) => this._queuedInputPersistence.noteCancelledQueuedInput(input.text),
			record: this._queuedInputPersistence,
			ownerInputs: this._ownerInputs,
			onUndeliveredEchoWithdrawn: (message) => this._emit({ type: "user_message_withdrawn", message }),
		});
		this._ownerInputs.onDelivered((d) => this._goals.activateQueuedOwnerChatGoal(d, this.agent.state.messages));
		this._ownerInputs.onDelivered((delivery) => this.ordinaryWork.noteOwnerInput(delivery));
		this._ownerInputs.onDelivered(this._edgeIntent.localTests.delivered);
		this._queuedInputPersistence.restoreRecordedQueuedInput();
		this._harnessNotices = new HarnessNoticeController({
			getSessionManager,
			destination: harnessNoticeDestination(this._caps.noticeDestination, config.ownerNoticeLine),
			deliver: (input) => this._durableCustomMessageTurns.deliverParentInput(input),
			warn,
		});
	}

	/** Shared lazy getters reused across Phase 1 and Phase 2 wiring. */
	protected _corePorts() {
		return {
			getSessionManager: () => this.sessionManager,
			getSettingsManager: () => this.settingsManager,
			getModelRegistry: () => this._modelRegistry,
			getCwd: () => this._cwd,
			getAgentDir: () => this._agentDir,
			getModel: () => this.agent.state.model,
			getAgent: () => this.agent,
			getContextUsage: () => this._analytics.getContextUsage(),
			getGoalStateSnapshot: () => this._goals.getState(),
			isStreaming: () => this.agent.state.isStreaming,
			isDisposed: () => this._disposed,
			getActiveToolNames: () => this.agent.state.tools.map((t) => t.name),
			getExtensionRunner: () => this._extensionRunner,
			getSystemOneController: () => this._semanticPlane.controller,
			getDecisionLedger: () => this._semanticPlane.getDecisionLedger(),
			emit: (event: AgentSessionEvent) => this._emit(event),
			warn: (message: string) => this._emit({ type: "warning", message }),
		};
	}

	protected _emit(event: AgentSessionEvent): void {
		this._agentEvents.emit(event);
	}
	protected _emitQueueUpdate(): void {
		this._emit({ type: "queue_update", ...this._pendingQueue.snapshot() });
	}
	protected _findLastAssistantMessage(): AssistantMessage | undefined {
		return latestAssistantMessage(this.agent.state.messages);
	}
	protected _buildForegroundEnvelopeFromState(): CapabilityEnvelope {
		return buildForegroundEnvelope({
			turnIndex: this._agentEvents.turnIndex,
			activeToolNames: this.agent.state.tools.map((t) => t.name),
			cwd: this._cwd,
			maxTurnUsd: this._costGuard.getEnabledMaxTurnUsd(),
		});
	}
	protected _refreshForegroundEnvelope(): void {
		try {
			this._currentForegroundEnvelope = this._buildForegroundEnvelopeFromState();
		} catch {}
	}
	protected _setDeliveryState(state: DeliveryState): void {
		this._deliveryState = state;
		this._operatorProjection.refresh();
	}
	protected _recordAcceptedWorkerEvidence(): void {
		this._goalProof.recordAcceptedWorkerEvidence();
	}
	protected objectiveMutationId(): string {
		return this._executionCharter?.objective_id ?? this.sessionManager.getSessionId();
	}
	protected _stageSinkForSession() {
		return this._semanticPlane.stageSinkForSession();
	}
	protected _semanticDecisionEngine() {
		return this._semanticPlane.semanticDecisionEngine();
	}
	protected _verificationTracker(): VerificationObligationTracker {
		return new VerificationObligationTracker(this.agent.state.messages);
	}
	getToolArtifactStore(): ArtifactStore {
		return this._getToolArtifactStore();
	}
	protected _getToolArtifactStore(): ArtifactStore {
		return this._pipeline.getToolArtifactStore();
	}
	protected _getSessionImageStore(): SessionImageStore | undefined {
		const directory = this.settingsManager.getClipboardImageDirectory();
		if (!this.sessionManager.isPersisted() && !directory) return undefined;
		const key = JSON.stringify([this.sessionManager.getSessionId(), this._cwd, this._agentDir, directory ?? null]);
		if (this._imageStoreCache?.key === key) return this._imageStoreCache.store;
		const store = new SessionImageStore({
			agentDir: this._agentDir,
			cwd: this._cwd,
			sessionId: this.sessionManager.getSessionId(),
			directory,
		});
		this._imageStoreCache = { key, store };
		return store;
	}
	protected get _skillCurator(): SkillCurator {
		this._skillCuratorInstance ??= new SkillCurator(resourceDir("skills", this._agentDir));
		return this._skillCuratorInstance;
	}
	/** Archive a promoted skill for manual curation or an exact rollback. Refresh the inventory only after a move. */
	archivePromotedSkill(name: string, expectedDigest?: string): boolean {
		const archived = this._skillCurator.archiveSkill(name, expectedDigest);
		if (archived) this._resourceLoader.refreshSkills?.();
		return archived;
	}
	protected _getModelCapabilityProfile() {
		return configuredModelCapabilityProfile(this.agent.state.model, this.settingsManager);
	}
	protected _getCapabilityTierPolicy() {
		const model = this.agent.state.model;
		const demotion = model ? this._modelAdaptationStore.get(formatModelRef(model)).capabilityTier : undefined;
		return capabilityTierPolicy(
			resolveCapabilityTier({ capabilityClass: this._getModelCapabilityProfile().class, demotion }),
		);
	}
	protected _getRouterCandidatePool(selectedAdvisorRef?: string, options?: AdvisorPoolOptions) {
		return resolveRouterCandidatePool(this._modelScope.router, this._modelRegistry, {
			favorites: this.settingsManager.getModelFavorites(),
			...options,
			selectedAdvisorRef,
			isRuntimeDisabled: (r) => !this.settingsManager.isLocalRuntimeEnabled(r),
		});
	}
	/** Run one explicit isolated completion for bounded host-owned consumers. */
	async runIsolatedCompletion(opts: IsolatedCompletionOptions): Promise<IsolatedCompletionResult> {
		return this._reflection.runIsolatedCompletion(opts);
	}
	protected _getSystemOneWorkerControl(): SystemOneWorkerControl {
		this._workerControl ??= createSessionWorkerControl({
			cancelWorkerAgent: (agentId, reason) => this._backgroundLanes.cancelWorkerAgent(agentId, reason),
			followUpWorkerAgent: (agentId, message) =>
				this._backgroundLanes.followUpSessionRootWorkerAgent(agentId, message),
			interruptWorkerAgent: (agentId) =>
				this._backgroundLanes.interruptWorkerAgent(agentId, undefined, { force: true }),
			queueWorkerAgentMessage: (agentId, message) =>
				this._backgroundLanes.sendSessionRootWorkerAgentMessage(agentId, message),
			resumeWorkerAgent: (agentId) => this._backgroundLanes.resumeWorkerAgent(agentId),
			recordDirective: (agentId, directive) =>
				this._operatorProjection.eventBridge.recordSupervisorIntervention(agentId, directive),
			emitWarning: (message) => this._emit({ type: "warning", message }),
		});
		return this._workerControl;
	}
	protected _guardDeps(): SessionGuardDeps {
		return {
			getModel: () => this.agent.state.model,
			appendCustomEntry: (customType, record) => runOrQueueCustomEntry(this.sessionManager, customType, record),
			recoverGoalFromHarnessGuard: (info) => this._goals.recoverFromHarnessGuard(info),
			setCapabilityTierDemotion: (modelKey, demotion) => {
				this._modelAdaptationStore.setCapabilityTier(modelKey, demotion);
			},
			refreshCapabilityTierPolicy: () => {
				this.agent.toolFailureProtocolProse = this._getCapabilityTierPolicy().protocolProse;
				this.agent.maxRepeatedFailures = this._getCapabilityTierPolicy().repetitionGuardRepeats;
			},
			sendNextTurnMessage: (customType, content, details) => {
				void this._messageDelivery.deliverCustomMessageWithLease(
					{ customType, content, display: false, details },
					{ deliverAs: "nextTurn" },
				);
			},
			emitWarning: (message) => this._emit({ type: "warning", message }),
			findModel: (provider, modelId) => this._modelRegistry.find(provider, modelId),
			isLocalOrManagedModel: (model) => isLocalOrManagedRouterModel(model),
			maybeAutoProbe: (model) => this._toolProtocol.maybeAutoProbe(model),
			requestValidationFailureEscalation: () => this._modelRouter.requestValidationFailureEscalation(),
		};
	}
	protected _admitQueuedOwner(kind: "steer" | "followUp", text: string, images?: ImageContent[]) {
		return this._runtimeAdmission.run("owner-input", kind, () =>
			this._queuedInputPersistence.admitQueuedOwnerInput(kind, text, images),
		);
	}
	protected _promptWithRuntimeLease(
		text: string,
		options?: Parameters<PromptSubmissionController["prompt"]>[1],
		lease?: RuntimeWorkLease,
	) {
		return this._runtimeAdmission.run(
			"foreground",
			"prompt submission",
			(r) => this._promptSubmission.prompt(text, options, r),
			options?.signal,
			lease,
		);
	}
	protected _restoreOrdinaryWorkAfterResume(): void {
		resumeRecoveredOrdinaryWork(
			this.ordinaryWork,
			this._foregroundRecovery,
			this._unsettledLadder.judges,
			this as never,
		);
	}
	protected _hasPendingIdleContinuation(ownAdmission = false): boolean {
		return (
			(!ownAdmission && this._backgroundLanes.hasPendingIdleContinuation()) ||
			this._selfCompaction.hasPendingContinuation() ||
			hasPendingOrdinaryWorkResume(this.ordinaryWork)
		);
	}
	protected _foregroundLineage(): string {
		const turn =
			this._caps.ownsHistory && this._memory.continuousChatWire() !== undefined
				? this._memory.continuousChatHost()?.turns.current()
				: undefined;
		return turn === undefined || turn.latestCompaction !== undefined
			? historyLineage(this.agent.state.messages)
			: `icm-turn@${turn.lineageStartedAt}`;
	}
	// Concrete hooks overridden by SessionLifecycleOps (zero `abstract` declarations).
	protected _initCoordinatorSlices(): void {}
	protected _switchSessionModel(_m: Model<Api>, _o: ModelSelectionOptions, _a?: () => void): Promise<void> {
		return Promise.resolve();
	}
	protected _setModelImpl(_m: Model<Api>, _o: ModelSelectionOptions, _a?: () => void): Promise<void> {
		return Promise.resolve();
	}
	protected _refreshBaseSystemPrompt(_revoke?: boolean): boolean {
		return false;
	}
	protected _reloadWithAuthority(_o?: unknown): Promise<void> {
		return Promise.resolve();
	}
	protected _abortSession(_r: string, _o?: OrdinaryWorkAbortOptions): Promise<void> {
		return Promise.resolve();
	}
	protected _deliverUserMessage(
		_c: string | (TextContent | ImageContent)[],
		_o?: SendUserMessageOptions,
	): Promise<void> {
		return Promise.resolve();
	}
}
