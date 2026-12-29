/**
 * Phase 2 session wiring base class for {@link AgentSession}.
 * Extends {@link SessionWiringCore} to construct background lanes, memory, compaction,
 * context pipeline, recovery, terminal handoffs, model router,
 * foreground lifecycle, reflection, `RuntimeBuilder`, extension bindings, and analytics.
 */

import type { Api, Model } from "@caupulican/pi-ai";
import { subscribeHumanInputActivity } from "../kernel/human-input-activity.ts";
import { runOrQueueCustomEntry } from "../kernel/session-mutation-queue.ts";
import { hasGoalContinuationControl } from "../kernel/tool-contracts/goal-tool-names.ts";
import { createSessionBackgroundToolTasks } from "./agent-session-background-tasks.ts";
import {
	createSessionContinuousChatCompactionAdapter,
	createSessionProviderRequestContext,
	sessionHostLaneDeps,
} from "./agent-session-composition.ts";
import { type AgentSessionConfig, isInterruptedAssistantStopReason } from "./agent-session-contracts.ts";
import { BackgroundLaneController } from "./background-lane-controller.ts";
import { RETENTION_AUDIT_CUSTOM_TYPE } from "./compaction/evidence-retention-projection.ts";
import { compactionOwnerContext } from "./compaction/owner-context.ts";
import {
	createSelfCompactToolDefinition,
	latestCachedReadTokens,
	SelfCompactionController,
} from "./compaction/self-compaction-controller.ts";
import { CompactionController } from "./compaction-controller.ts";
import { cacheLaneKey } from "./context/cache-observation-recorder.ts";
import { estimatePromptHeadroom } from "./context/prompt-headroom.ts";
import { ContextPipeline } from "./context-pipeline.ts";
import { getWorkerClaimSnapshotForAttempt, getWorkerClaimSnapshots } from "./delegation/session-worker-claim.ts";
import { createWorkerEdgePolicy } from "./delegation/worker-edge-policy.ts";
import { createWorkerMemoryAccess } from "./delegation/worker-memory-access.ts";
import { withWorkerSupervision } from "./delegation/worker-queue-view.ts";
import { createWorkerRequestPlanner } from "./delegation/worker-request-planner.ts";
import { createWorkerSettlementPolicy } from "./delegation/worker-settlement-policy.ts";
import { createWorkerSkillAccess } from "./delegation/worker-skill-access.ts";
import { DurableCustomMessageTurnController } from "./durable-custom-message-turn-controller.ts";
import type { ContinuousChatAudit } from "./extensions/builtin.ts";
import type { CompactOptions, ToolDefinition } from "./extensions/index.ts";
import { FailureCorpusRecorder } from "./failure-corpus.ts";
import { createForegroundAppendPort, ForegroundLifecycleAdapter } from "./foreground-lifecycle-adapter.ts";
import { ForegroundRecoveryController } from "./foreground-recovery-controller.ts";
import { ForegroundTerminalHandoffController } from "./foreground-terminal-handoff-controller.ts";
import { isOwnIdleContinuationAdmission } from "./goals/goal-auto-continue-controller.ts";
import { currentGoalWorkSource } from "./goals/goal-work-admission.ts";
import { continuousChatPrefixOf } from "./memory/continuous-chat-compaction-adapter.ts";
import { releaseIcmSessionPayloads } from "./memory/continuous-chat-session-retention.ts";
import { knowledgeSessionHooks } from "./memory/knowledge-announcement.ts";
import { MemoryController } from "./memory-controller.ts";
import { workerModelAllocator } from "./model-router/candidate-pool.ts";
import { ModelRouterController } from "./model-router-controller.ts";
import { CompactionSupport } from "./models/compaction-support.ts";
import { formatModelRef } from "./models/model-identity.ts";
import { enforceSessionEdgeOperation, visibleEdgeGrants } from "./orchestration/agent-session-edge.ts";
import { getResumableHumanInputSnapshot } from "./orchestration/human-input.ts";
import { RuntimeUpdateController } from "./orchestration/runtime-update-controller.ts";
import { createOwnerInputPublicationObserver } from "./owner-input-publication-observer.ts";
import { ownerSteerWake } from "./pending-input-queue-controller.ts";
import { appendPipelineRunSnapshot, getLatestPipelineRunSnapshot } from "./pipelines/index.ts";
import { createProactivityToolDefinition } from "./proactivity/proactivity-tool.ts";
import { providerExhaustionsDir } from "./provider-admission/ledger.ts";
import { ProviderRequestRuntimeController } from "./provider-request-runtime-controller.ts";
import { ReflectionController } from "./reflection-controller.ts";
import { ReflectionTurnLifecycle } from "./reflection-turn-lifecycle.ts";
import { LaneModelResolver } from "./research/lane-model-resolver.ts";
import { appendEvidenceBundleSnapshot, getLatestEvidenceBundleSnapshot } from "./research/session-evidence-bundle.ts";
import { createRuntimeBuilderViaPort, type RuntimeReloadOptions } from "./session-runtime-ports.ts";
import { isRawStreamSimpleFn } from "./session-stream-chain.ts";
import { SessionWiringCore } from "./session-wiring-core.ts";
import { hostMetacognitionSettings } from "./settings/metacognition-settings.ts";
import { explicitAdvisorRef } from "./settings/model-routing-settings.ts";
import { stateFile } from "./storage/agent-paths.ts";
import { getActiveSessionBranchEntries } from "./storage/session-snapshot.ts";
import { sessionOwnerFollowUpWriter } from "./system-one/owner-question-routing.ts";
import { getLatestTaskStepsStateSnapshot } from "./tasks/session-task-state.ts";
import { hasOpenWork } from "./tasks/task-state.ts";
import { TOOL_RECOVERY_EVENT_LOG_FILE } from "./tool-recovery-log-records.ts";
import { ToolRecoveryLogger } from "./tool-recovery-logger.ts";
import { createWorkerToolSelection } from "./tool-selection/tool-selection-controller.ts";
import { latestBranchOrigin } from "./turn-origin.ts";
import { runtimeGenerationAdmission } from "./util/runtime-generation-admission.ts";
import type { WaitStatusEvent } from "./util/wait.ts";
import { buildWorktreeSyncEngineDeps } from "./worktree-sync/runtime.ts";

/** Phase 2 session wiring base class owning runtime controllers and `RuntimeBuilder`. */
export abstract class SessionWiringRuntime extends SessionWiringCore {
	protected readonly _shellOperations: AgentSessionConfig["shellOperations"];

	constructor(config: AgentSessionConfig) {
		super(config);
		this._shellOperations = config.shellOperations;
		const {
			getSessionManager,
			getSettingsManager,
			getModelRegistry,
			getCwd,
			getAgentDir,
			getModel,
			getAgent,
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
		const sm = { getSessionManager, getSettingsManager };
		const metacognition = {
			getSessionId: () => this.sessionManager.getSessionId(),
			getSettings: () => hostMetacognitionSettings(this.settingsManager),
			getLedger: getDecisionLedger,
			isDisposed,
		};
		const recordOwnerFollowUp = sessionOwnerFollowUpWriter(this._agentDir, () => this.sessionManager.getSessionId());
		const ports = {
			...config.worktreeSyncEnginePorts,
			atomicWrite: { timers: config.timers.port("worktree-sync"), ...config.worktreeSyncEnginePorts?.atomicWrite },
		};
		const integrationBranch = () => this._edgeIntent.localCommitBranch() || undefined;
		const sessionToolDeps = {
			standing: this._caps,
			systemOne: this._semanticPlane,
			getCwd,
			getAgentDir,
			...sm,
			getModelRegistry,
			isModelExhausted: (model: Model<Api>) => this._modelAccess.isUnusable(model),
			getGoalStateSnapshot,
			getOrchestrationHome: () => this._orchestrationHome,
			getResourceLoader: () => this._resourceLoader,
			getCapabilityEnvelope: () => this.capabilityEnvelope,
			getContextGcStoreDir: () => this._pipeline.contextGcStorageDir(),
			getWorktreeSyncEngineDeps: (cwd: string) =>
				buildWorktreeSyncEngineDeps({
					cwd,
					agentDir: this._agentDir,
					settingsManager: this.settingsManager,
					sessionId: this.sessionManager.getSessionId(),
					integrationBranch,
					ports,
				}),
		};
		const claimCorrection: SessionWiringCore["_unsettledLadder"]["claimCorrection"] = (opening, signal) =>
			this._unsettledLadder.claimCorrection(opening, signal);
		const flushOwnerItems: SessionWiringCore["_unsettledLadder"]["flushOwnerItems"] = (lease) =>
			this._unsettledLadder.flushOwnerItems(lease);
		this._backgroundLanes = new BackgroundLaneController({
			...sessionToolDeps,
			metacognition,
			onBackgroundActivity: this._workState.backgroundChanged,
			refreshToolRegistry: () => this._runtimeBuilder.refreshToolRegistry(),
			isDisposed,
			hasActiveSelfCompaction: () => this._selfCompaction.hasActiveSelfCompaction(),
			observeHarnessNotice: (kind, read, onLost) => this._harnessNotices.observe(kind, read, onLost),
			getSessionId: () => this.sessionManager.getSessionId(),
			getTimers: () => config.timers,
			readMachine: config.machineFacts,
			getActiveOrchestrationProfile: () => config.orchestrationProfile,
			getWarmSpecialistLimit: () => this.settingsManager.getCompiledOrchestratorProfile()?.warmSpecialistLimit,
			getCompiledOrchestratorProfile: () => this.settingsManager.getCompiledOrchestratorProfile(),
			subscriptionAllowance: this._subscriptionAllowance,
			getCredentialExposureBoundary: () => this._runtimeBuilder.credentialExposureBoundary,
			getSessionConfinement: () => this._runtimeBuilder.sessionConfinement,
			modelUnusableCause: (model) => this._modelAccess.unusableCause(model),
			getModel,
			getForegroundThinkingLevel: () => this.agent.state.thinkingLevel,
			getRouteChoiceJudge: () => this._semanticPlane.controller,
			isSystemOneEnabled: () => this._semanticPlane.enabled,
			getForegroundToolNames: getActiveToolNames,
			isDelegateToolActive: () => this.agent.state.tools.some((t) => t.name === "delegate"),
			observeWorkerProgress: (observation, signal) => this._workerSupervision.observe(observation, signal),
			...createWorkerRequestPlanner({
				getPipeline: () => this._pipeline,
				guard: this._cache.guard,
				getTaskRuntimeSnapshot: () => this._backgroundLanes.getTaskRuntimeSnapshot(),
				clock: config.timers.port("orchestration"),
				getEdgeGrants: (origin) =>
					visibleEdgeGrants({ ...this._edgeIntent.edgeDeps(), getRunOrigin: () => origin }, "run"),
			}),
			getSharedLaneToolOptions: () => this._runtimeBuilder.getSharedLaneToolOptions(),
			createWorkerToolSelection: (model, tools) =>
				createWorkerToolSelection(this._toolPerformanceStore, formatModelRef(model), tools),
			markModelExhausted: (model, retryAfterMs) =>
				this._foregroundRecovery.markModelExhausted(formatModelRef(model), retryAfterMs),
			isGoalToolActive: () => hasGoalContinuationControl(getActiveToolNames()),
			getRunTurnOrigin: () => this._foregroundRecovery.turnOrigin.origin(),
			getToolManifests: () => this._foregroundRecovery.toolManifests,
			...createWorkerEdgePolicy({
				...this._edgeIntent.workerEdgeSource(),
				isAllocatable: workerModelAllocator({
					getSessionModel: getModel,
					isRouterEnabled: () => this.settingsManager.getModelRouterSettings().enabled,
					getPool: () => this._getRouterCandidatePool(),
				}),
			}),
			...sessionHostLaneDeps(config),
			getModelCapabilityProfile: () => this._getModelCapabilityProfile(),
			emit,
			notifyWorkerTerminalHandoff: (records) => this._terminalHandoffs.notifyWorkers(records),
			routineScope: () => this._caps.routineScope,
			sendUserMessage: (text, options) => this._deliverUserMessage(text, options),
			ownerChannel: this.ownerChannel,
			getToolInvocationKey: (callId, toolName) => this._foregroundLifecycle.getStartedToolKey(callId, toolName),
			admitNestedToolCall: (parentId, call, signal) => this._toolGate.admitNested(parentId, call, signal),
			getOwnerEvidence: () => this._reflection.ownerEvidence,
			emitAutonomyTelemetry: (event) => this._autonomyTelemetry.emitTelemetry(event),
			getCurrentSubmissionEpoch: () => this._foregroundRecovery.getCurrentSubmissionEpoch(),
			getContinuousChatBirthView: () => this._memory.continuousChatHost()?.birthView(),
			getGoalRuntimeSnapshot: (settings) => this._goals.getRuntimeSnapshot(settings),
			markGoalToolUnavailable: () => this._goals.markToolUnavailable(),
			getEvidenceBundleSnapshot: () =>
				getLatestEvidenceBundleSnapshot(getActiveSessionBranchEntries(this.sessionManager)),
			saveEvidenceBundleSnapshot: (bundle) => appendEvidenceBundleSnapshot(this.sessionManager, bundle),
			saveWorkerClaimSnapshot: (claim, request, options) => this._saveWorkerClaimSnapshot(claim, request, options),
			requirementChecks: this._goalProof.hostRequirementChecks,
			reportWorkerTerminal: (handoff) =>
				this._backgroundLanes.persistWorkerTerminalReport(handoff.childAgentId, {
					laneId: handoff.record.laneId,
					attemptId: handoff.terminalAttemptId,
					status: handoff.record.status,
					...(handoff.record.completedAt ? { completedAt: handoff.record.completedAt } : {}),
					...(handoff.record.reasonCode ? { reasonCode: handoff.record.reasonCode } : {}),
					...(handoff.record.reasonDetail ? { reasonDetail: handoff.record.reasonDetail } : {}),
				}),
			recordUnsettledForOwner: (items) => this._unsettledLadder.queueWorkerUnsettled(items),
			deliverParentInput: (input, options) => this._durableCustomMessageTurns.deliverParentInput(input, options),
			listBackgroundToolTasks: () => this._backgroundToolTasks?.list() ?? [],
			hasPendingOwnerInput: () => this._pendingQueue.count > 0,
			getForegroundToolSurface: () => this.agent.state,
			isToolBuiltin: (toolName) => this._runtimeBuilder.getToolSourceInfo(toolName)?.source === "builtin",
			captureReviewContext: (maxChars) => this._memory.captureReviewContext(maxChars),
			aggregateUsageWindow: (window) => this._analytics.aggregateUsageWindow(window),
			subscribeForegroundActivity: (listener) => this._foregroundRecovery.subscribeActivity(listener),
			notifyParentSession: (customType, text, origin) =>
				customType === "worktree-sync-notice"
					? this._messageDelivery.postSessionNotice(customType, text, origin?.parentWriteId)
					: this._messageDelivery.steerSessionNotice(customType, text, origin?.parentWriteId),
			...createWorkerMemoryAccess(() => this._memory),
			getArtifactStore: () => this._getToolArtifactStore(),
			...createWorkerSkillAccess(this._skillVault),
			addSpawnedUsage: (usage, opts) => this._analytics.addSpawnedUsage(usage, opts),
			runIsolatedCompletion: (opts) => this.runIsolatedCompletion(opts),
			continueGoalLoop: (options) => this._goals.continueLoop(options),
			isForegroundBusy: () => this._foregroundRecovery.isForegroundOccupied,
			waitForForegroundIdle: () => this._foregroundRecovery.waitForForegroundOccupancy(),
			collectWorkspaceSources: (args) => this._collectWorkspaceSources(args),
			getPathAliasTable: (conversationKey?: string) => this._pipeline.peekPathAliasTable(conversationKey),
			evictWorkerAliasState: (agentId) => this._pipeline.evictPathAliasConversation(`worker:${agentId}`),
			...createWorkerSettlementPolicy(this._unsettledLadder.judges, (items) =>
				this._unsettledLadder.queueWorkerUnsettled(items),
			),
			allocateAllowedModel: () =>
				this._modelRouter.selectAutoTierModel("medium").chosen?.model ??
				this._modelRouter.selectAutoTierModel("expensive").chosen?.model ??
				this._modelRouter.selectAutoTierModel("cheap").chosen?.model,
			recordObjectiveMutation: (event) => {
				const objectiveId = this.objectiveMutationId();
				if (event.kind === "shell") this._mutationLedger.markShellUnsafe(objectiveId);
				else if (event.path) this._mutationLedger.recordOwnedWrite(objectiveId, event.cwd, event.path);
			},
			repositoryObserver: this._repositoryObserver,
			getSessionCwd: getCwd,
			getObjectiveId: () => this.objectiveMutationId(),
		});
		const historyModels = new LaneModelResolver({
			getCwd,
			getModel,
			getModelRegistry,
			getSettingsManager,
			isModelExhausted: (model) => this._modelAccess.isUnusable(model),
		});
		this._memory = new MemoryController({
			acquireSystemSwitchLease: (scope) => {
				if (
					this._disposed ||
					!(scope === "switch" ? this._caps.writesOwnerSettings : this._caps.ownsMemoryWrites) ||
					this._reflectionTurnLifecycle.inFlight ||
					!this._workState.isForegroundSettled() ||
					this._backgroundLanes.getActiveLaneCount() > 0 ||
					this.getRunningBackgroundToolCount() > 0 ||
					(scope === "switch" && this._pendingNextTurnMessages.length > 0)
				)
					return undefined;
				const lease = this._foregroundRecovery.tryAcquireSubmission();
				return lease ? () => this._foregroundRecovery.releaseSubmission(lease) : undefined;
			},
			subscribeSystemSwitchLeaseAvailability: (listener) => this._workState.subscribeActivity(listener),
			getSettingsManager,
			isThirdPartyRun: () => this._foregroundRecovery.turnOrigin.authority() === "third-party",
			getTurnIndex: () => this._agentEvents.turnIndex,
			getAgentDir,
			getCwd,
			getSessionId: () => this.sessionManager.getSessionId(),
			getSessionFile: () => this.sessionManager.getSessionFile(),
			standing: this._caps,
			refreshToolRegistry: () => this._runtimeBuilder.refreshToolRegistry(),
			getContextWindow: () => this.agent.state.model?.contextWindow,
			allowsHistoryTokens: (model, tokens) => this._compactionSupport.allowsOptionalHistory(model, tokens),
			onTurnFrameRebuilt: (reason, target) => this._cache.custody.sanction("icm_turn_frame", reason, target),
			getPromptHeadroom: (messages) =>
				estimatePromptHeadroom({
					model: this.agent.state.model,
					systemPrompt: this.agent.state.systemPrompt,
					tools: this.agent.state.tools,
					textToolCallProtocol: this.agent.textToolCallProtocol,
					messages,
					compactionReserveTokens: this._compactionSupport.getAdaptedSettings().reserveTokens,
					maxOutputTokens: Math.min(
						this.settingsManager.getMaxOutputTokens(),
						this._getCapabilityTierPolicy().maxOutputTokens,
					),
				}),
			getGoalState: getGoalStateSnapshot,
			emitWarning: (message) => this._foregroundLifecycle.warn(message),
			onActivation: (event) => this._emit({ type: "memory_activation", ...event }),
			getUserPreferenceLearning: () => this._reflection.userPreferenceLearning,
			getOwnerPreferenceAttestations: () => this._semanticPlane.getDecisionLedger()?.ownerPreferences,
			migrateOwnerPreferenceProofs: (preferences) =>
				this._reflection.migrateOwnerPreferenceProofs(
					preferences,
					this._semanticPlane.getDecisionLedger()?.ownerPreferences,
				),
			getReportingRequirementClassifier: () =>
				this._semanticPlane.controller ? this._unsettledLadder.judges.classifyReportingRequirement : undefined,
			knowledge: () =>
				this._reflection.createKnowledgeHost({
					engine: () => this._semanticPlane.recordingSemanticEngine(),
					models: historyModels,
					time: config.timers.port("knowledge-collection"),
					isForegroundBusy: () => this._foregroundRecovery.isBusy,
					subscribeForegroundActivity: (listener) => this._foregroundRecovery.subscribeActivity(listener),
					maxEstimatedUsd: (model) => historyModels.envelopeCeilingUsd(this.capabilityEnvelope, model),
					...knowledgeSessionHooks(this.settingsManager, this._emit.bind(this), this._cwd, () =>
						this._observeKnowledgeCollection(),
					),
				}),
			subscribeEntriesPersisted: (listener) => this.sessionManager.onEntriesPersisted(listener),
			providerRequest: {
				setPlanProjection: (projection) => this._providerRequestRuntime.setPlanProjection(projection),
			},
			continuousChat: {
				compaction: createSessionContinuousChatCompactionAdapter({
					agentDir: this._agentDir,
					settingsManager: this.settingsManager,
					modelRegistry: this._modelRegistry,
					timer: config.timers.port("continuous-chat"),
					getForegroundRecovery: () => this._foregroundRecovery,
					accountModels: this._accountModels,
					historyModels,
					getUsage: () => this._semanticUsage,
					complete: (options) => this.runIsolatedCompletion(options),
					prefixHead: () => this._continuousChatPrefixHead(),
					observeNotice: (kind, read) => this._harnessNotices.observe(kind, read),
				}),
				prefixHead: () => this._continuousChatPrefixHead(),
				resetCompactionPrefix: () => this._continuousChatPrefix.reset(),
				resolveWorker: (name) => this._backgroundLanes.openWorkerTranscript(name),
				readEntry: (entryId) => this.sessionManager.getEntry(entryId),
				readLiveBranchMessageEntry: (message) => {
					const id = this.sessionManager.getMessageEntryId(message);
					return id !== undefined && this.sessionManager.isEntryOnDurableBranch(id)
						? this.sessionManager.getEntry(id)
						: undefined;
				},
				isLiveBranchEntry: (id) => this.sessionManager.isEntryOnDurableBranch(id),
				getParentInputConsumptionSource: () => this.sessionManager.getParentInputConsumptionSource(),
				entryIds: () => this.sessionManager.getEntries().map((entry) => entry.id),
				isEntryPersisted: (entryId) => this.sessionManager.isEntryPersisted(entryId),
				timers: config.timers.port("continuous-chat"),
				closing: this._reflectionAbort.signal,
			},
		});
		this._compactionSupport = new CompactionSupport({
			getModel,
			getSettingsManager,
			getModelRegistry,
			isRawStream: () => isRawStreamSimpleFn(this.agent.streamFn),
			getRequiredRequestAuth: (model) => this._modelAccess.getRequiredRequestAuth(model),
			getRequestAuthResolver: () => this.agent.resolveProviderRequestAuth,
			isModelExhausted: (ref) => {
				const [provider, ...id] = ref.split("/");
				const model = provider ? this._modelRegistry.find(provider, id.join("/")) : undefined;
				return model ? this._modelAccess.isUnusable(model) : this._foregroundRecovery.isModelExhausted(ref);
			},
			getStoredFitnessReport: (ref) =>
				this._backgroundLanes.getStoredFitnessReports().find((entry) => entry.model === ref)?.report,
			estimateSummarizationInputTokens: () => this._compaction.estimateSummarizationInputTokens(),
			emitWarning: warn,
			ensureModelReady: (model) => this._localRuntimeController.ensureIsolatedModelReady(model),
		});
		this._pipeline = new ContextPipeline({
			getTurnIndex: () => this._agentEvents.turnIndex,
			isPathAliasingEnabled: () => this._getCapabilityTierPolicy().pathAliasing,
			...sm,
			getModelRegistry,
			getModel,
			getCompactionTriggerTokens: () => this._compactionSupport.getTriggerTokens()?.hard,
			estimateLineageRemainingRequests: () =>
				this._cache.knowledge.lineage(this.sessionManager.getSessionId(), this._foregroundLineage(), Date.now()),
			recordCacheDecision: (decision) => this._cache.recordDecision(decision),
			sanctionCacheBreak: (kind, reason, target) => {
				const model = this.agent.state.model;
				this._cache.custody.sanction(
					kind,
					reason,
					target ?? (model ? { lane: cacheLaneKey(model.api, model.provider, model.id) } : {}),
				);
			},
			evictCustodyConversation: (conversation) => this._cache.custody.evictConversation(conversation),
			getAgentDir,
			getCwd,
			getActiveToolNames,
			isDisposed,
			getMemoryManager: () => this._memory.getMemoryManager(),
			addSpawnedUsage: (usage, opts) => this._analytics.addSpawnedUsage(usage, opts),
			runIsolatedCompletion: (opts) => this.runIsolatedCompletion(opts),
		});
		this._backgroundToolTasks = createSessionBackgroundToolTasks({
			timers: config.timers.port("background-tool-task"),
			maxRetainedTerminalTasks: config.maxRetainedTerminalTasks,
			getSessionManager,
			getGoalId: () => this._goals.getBackgroundToolTaskGoalId(),
			getCurrentSubmissionEpoch: () => this._foregroundRecovery.getCurrentSubmissionEpoch(),
			isForegroundWait: (tool, args) =>
				this._runtimeBuilder.getToolDefinition(tool)?.foregroundWait?.(args as never) === true,
			getArtifactStore: () => this._getToolArtifactStore(),
			canRetrieveTextArtifacts: () => this._runtimeBuilder.getRegisteredTool("artifact_retrieve") !== undefined,
			getMutationScope: () => this.mutationScope,
			getMutationAnnouncer: () => this._shellSessionKey,
			notifyTerminal: (records, wakeParent) => {
				this._agentEvents.noteToolTerminals(records);
				return this._terminalHandoffs.notifyTools(records, wakeParent);
			},
			emit,
			onActivityChanged: this._workState.backgroundChanged,
			addSpawnedUsage: (usage, opts) => this._analytics.addSpawnedUsage(usage, opts),
		});
		const failureCorpusPath = stateFile(this._agentDir, "failure-corpus.jsonl");
		const toolRepairSettings = this._toolProtocol.getRepairSettings();
		this._failureCorpus = new FailureCorpusRecorder({ filePath: failureCorpusPath });
		this._compaction = new CompactionController({
			captureUsageOrigin: () => this._semanticUsage.captureOrigin(),
			recordMaintenanceUsage: (component, route, origin) =>
				this._semanticUsage.recordMaintenanceUsage(component, route, origin),
			runtimeAdmission: runtimeGenerationAdmission(this._agentDir),
			agent: this.agent,
			sessionManager: this.sessionManager,
			settingsManager: this.settingsManager,
			getModel,
			getAdaptedSettings: (model) => this._compactionSupport.getAdaptedSettings(model),
			getContinuousChatWire: () => (this._caps.ownsHistory ? this._memory.continuousChatWire() : undefined),
			getContinuousChatTurn: () => this._memory.continuousChatHost()?.turns.current(),
			commitPendingTurnMessages: () => this._foregroundLifecycle.commitRoutedMessages("prefix"),
			getCompactionModelSetting: () => this.settingsManager.getCompactionModel(),
			resolveModelAndAuth: (c, s) => this._compactionSupport.resolveModelAndAuth(c, s),
			resolveModel: (s) => this._compactionSupport.resolveModel(s),
			getSelectionReason: () => this._compactionSupport.getLastSelectionReason(),
			resolveThinkingLevel: (c, s) =>
				this._compactionSupport.resolveThinkingLevel(this.agent.state.thinkingLevel, c, s),
			describeSummarizer: () =>
				`summarizer: ${this._compactionSupport.getLastSelectionReason() ?? "unresolved"}, ~${Math.ceil(this._compaction.estimateSummarizationInputTokens() / 1000)}k est input`,
			getExtensionRunner,
			isRawStream: () => isRawStreamSimpleFn(this.agent.streamFn),
			disconnectAgent: () => {
				this._unsubscribeAgent?.();
				this._unsubscribeAgent = undefined;
			},
			reconnectAgent: () => {
				if (!this._disposed && !this._unsubscribeAgent)
					this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent, { publishesMessageEdits: true });
			},
			abortForeground: () => this._abortSession("compaction", { ordinaryWork: "preserve" }),
			assertCanStartManualCompaction: () => this._foregroundRecovery.assertCanStartManualCompaction(),
			emit,
			estimateCurrentContextTokens: (messages) => this._pipeline.estimateCurrentContextTokens(messages),
			buildPreDigest: () =>
				this._pipeline.buildCompactionPreDigest((type, data) => this.sessionManager.appendCustomEntry(type, data)),
			getMemoryPreCompressInsight: () => this._memory.onPreCompress(),
			...compactionOwnerContext(config.standing, {
				goal: getGoalStateSnapshot,
				authority: () => this._foregroundRecovery.turnOrigin.authority(),
				messages: () => this.agent.state.messages,
				handoff: () => this._selfCompaction,
			}),
			refreshAfterCompaction: () => this._refreshAfterCompaction(),
			getFailureCorpus: () => this._failureCorpus,
			retryTimers: config.timers.port("compaction-retry"),
			onCompactionSettled: () => {
				this._foregroundRecovery?.wakeIdleWaiters();
				if (this._selfCompaction?.state().status === "compacted") this._selfCompaction.schedule();
			},
			getRetentionDecisionEngine: () => this._semanticDecisionEngine(),
			getRetentionPins: () => ({ unresolvedProofObligations: this._verificationTracker().getActiveIds() }),
			getRetentionArtifactStore: () => {
				const store = this._getToolArtifactStore();
				if (!store) return undefined;
				return {
					saveArtifact: (name: string, content: string) =>
						store.write({
							kind: "tool_output",
							content,
							toolName: name,
							createdAtTurn: this.sessionManager.getEntryCount(),
							reproducible: false,
						}).ref.id,
				};
			},
			persistRetentionAudit: (audit) => {
				runOrQueueCustomEntry(this.sessionManager, RETENTION_AUDIT_CUSTOM_TYPE, audit);
				this._operatorProjection.eventBridge.recordCompactionResult(audit.summaryEvent);
			},
			getLastSentRequest: () => this._cache.lastSentRequest,
			getCacheEconomics: (model, now) => this._cache.compactionEconomics(model, now),
			recordCacheDecision: (decision) => this._cache.recordDecision(decision),
			getPrefixEpoch: (model) => this._contextEngine.epochFor(model),
			recordCompactionOutcome: (outcome) => this._cache.recordCompactionOutcome(outcome),
		});
		this._selfCompaction = new SelfCompactionController({
			getSessionManager,
			getSettings: () => this.settingsManager.getSelfCompactionSettings(),
			isToolActive: (name) => this.agent.state.tools.some((t) => t.name === name),
			getContextUsage,
			getCachedTokens: () => latestCachedReadTokens(this.agent.state.messages),
			getTriggerTokens: () => this._compactionSupport.getTriggerTokens(),
			hasCompactableHistory: () => this._compaction.hasCompactableHistory(),
			releasesAtTurnEnd: () => this._caps.ownsHistory && this._memory.continuousChatWire() !== undefined,
			turnReleaseContext: () => this._compaction.turnRequestReleaseContext(),
			compact: (customInstructions) => this._compactWithAdmission(customInstructions),
			deliverNote: (message) => this._messageDelivery.deliverCustomMessageWithLease(message, { triggerTurn: true }),
			askForHandoff: (message) =>
				this._messageDelivery.deliverCustomMessageWithLease(message, { triggerTurn: true }),
			continueFromHandoff: () =>
				this._durableCustomMessageTurns
					.continueAfterErrors(undefined, this._goals.getOwnershipGoalId())
					.then(() => {}),
			isForegroundBusy: () => this._foregroundRecovery.isForegroundOccupied,
			waitForForegroundIdle: () => this._foregroundRecovery.waitForForegroundOccupancy(),
			isDisposed,
			isAwaitingOwner: () => getResumableHumanInputSnapshot(this.sessionManager)?.status === "pending",
			onTurnContextReleased: (outcome) => this._cache.onSelfCompactionTurnReleased(outcome),
			onHandoffSettled: () => this._scheduleIdleWork(undefined, false),
			warn,
		});
		const { controller: providerRequestContext, returnBrief } = createSessionProviderRequestContext({
			metacognition,
			sessionManager: this.sessionManager,
			memory: this._memory,
			pipeline: this._pipeline,
			selfCompaction: this._selfCompaction,
			skillVault: this._skillVault,
			goals: this._goals,
			edgeIntent: this._edgeIntent,
			ownerInputs: this._ownerInputs,
			modelRouter: () => this._modelRouter,
			reflection: () => this._reflection,
			runtimeBuilder: () => this._runtimeBuilder,
			extensionRunner: getExtensionRunner,
			getGoalState: getGoalStateSnapshot,
			agentDir: getAgentDir,
			cwd: getCwd,
			taskProjection: () => this._backgroundLanes.getTaskRuntimeSnapshot(),
			foreground: () => this._foregroundRecovery,
			warn: (message) => this._foregroundLifecycle.warn(message),
		});
		this._ownerReturnBrief = returnBrief;
		this._providerRequestRuntime = new ProviderRequestRuntimeController({
			contextEngine: this._contextEngine,
			agent: this.agent,
			compaction: this._compaction,
			context: providerRequestContext,
			parentInputs: this.sessionManager,
			getSubmissionEpoch: () => this._foregroundRecovery.getCurrentSubmissionEpoch(),
			admitGoalRequest: (...args) => this._goals.admitProviderRequest(...args),
			ordinaryWork: this.ordinaryWork,
			maxOutputTokens: () =>
				Math.min(this.settingsManager.getMaxOutputTokens(), this._getCapabilityTierPolicy().maxOutputTokens),
			shouldStopGoalExecutionAfterTurn: () => this._goals.hasExecutionLeaseCrossedBudgetLimit(),
			shouldStopForRuntimeUpdate: () => this.runtimeUpdates.shouldStopAfterTurn(),
		});
		this.runtimeUpdates =
			config.runtimeUpdateController ??
			new RuntimeUpdateController({
				sessionManager: this.sessionManager,
				acquireUpdateQuiescence: async (signal) => this._memory.continuousChatHost()?.runtime.pauseAndDrain(signal),
				getMessages: () => this.agent.state.messages,
				ownsProcessSingletons: () => this._caps.ownsProcessSingletons,
				onStopped: () => this._goals.markTerminalToolFailureBlocked("runtime_update"),
				resume: (prepare) => this._durableCustomMessageTurns.continue(prepare, this._goals.getOwnershipGoalId()),
				reload: (path, ownerHandoff) =>
					this._cache.liveReload.requestExactRuntime(
						path ?? "runtime-update",
						async () => {
							await (path
								? this._runtimeBuilder.reloadExtension(path, {
										ownerHandoff,
										beforeReload: () => this._resetBeforeReload(),
									})
								: this._reloadWithAuthority({ ownerHandoff }));
							this._notifyExtensionsChanged();
						},
						{ ignoreBusy: ownerHandoff !== undefined },
					),
				appendNotice: (content) =>
					this._messageDelivery.deliverCustomMessage(
						{ customType: "runtime-update-notice", content, display: true },
						undefined,
						this._promptSubmission.foregroundPromptLease,
					),
			});
		this._toolRecoveryLogger = new ToolRecoveryLogger({
			enabled: toolRepairSettings.logging,
			session: this.sessionManager,
			eventLogPath: stateFile(this._agentDir, TOOL_RECOVERY_EVENT_LOG_FILE),
			failureCorpusPath,
			timers: config.timers.port("tool-recovery-log"),
		});
		this._foregroundRecovery = new ForegroundRecoveryController({
			runtimeAdmission: runtimeGenerationAdmission(this._agentDir),
			agent: this.agent,
			timers: config.timers,
			chatTurns: () => this._memory.continuousChatHost()?.turns,
			applyFailoverModel: (failed, hop) => this._modelAccess.applyFailoverModel(failed, hop),
			isModelPinned: () => this._modelAccess.pinned,
			resolveFallbackModel: (failed) => this._modelAccess.quotaFallback(failed, getContextUsage()?.tokens ?? 0),
			modelRegistry: this._modelRegistry,
			settingsManager: this.settingsManager,
			failureCorpus: this._failureCorpus,
			getContextWindow: () => this.agent.state.model?.contextWindow ?? 0,
			exhaustedStoreDir: providerExhaustionsDir(this._agentDir),
			getInheritedOrigin: () => latestBranchOrigin(this.sessionManager),
			isLiveOriginAuthorized: (origin) => this.ownerChannel.isOwnerChannelLive(origin),
			ordinaryWork: {
				work: this.ordinaryWork,
				judges: this._unsettledLadder.judges,
				mayReview: () => this.ordinaryWork.mayReview(),
			},
			emit: (event) => {
				if (event.type === "auto_retry_start" || event.type === "auto_retry_end")
					this._foregroundLifecycle.recordRetryEvent(event);
				this._emit(event);
			},
			checkCompaction: (message) => this._compaction.check(message),
			replaceUnsupportedModel: (message, signal) => this._modelAccess.replaceUnsupportedModel(message, signal),
			onRunStopped: (message, classified) => this._usageReset.runStopped(message, classified),
			onSuccessfulAssistant: () => this._compaction.resetOverflowRecovery(),
			hasPendingCompactionHandoff: () => this._selfCompaction.isStatusActive(),
			settleRuntimeUpdate: (signal, beginRuntimeHandoff) => this.runtimeUpdates.settle(signal, beginRuntimeHandoff),
			holdUndeliveredQueue: () => {
				this._pendingQueue.holdUndelivered();
				this._emitQueueUpdate();
			},
			onSubmissionReleased: (lease) => this._goals.endSubmissionExecution(lease.epoch),
			isCompacting: () => this._compaction.isRunning(),
			isExtendedBusy: () =>
				(this._semanticPlane.controller?.isEvaluating ?? false) ||
				this._semanticPlane.health.hasForegroundEvaluations(),
			hasPendingIdleContinuation: () => this._hasPendingIdleContinuation(isOwnIdleContinuationAdmission()),
			checkCompletionPolicy: (submission) =>
				this._completionPolicyGate.checkCompletion(
					{
						subject: this.sessionManager.getSessionId(),
						cwd: this._cwd,
						repoRoot: "",
					},
					submission,
				),
			prepareRun: async () => {
				config.admitRun?.();
				this.agent.state.systemPrompt = this._systemPromptBuilder.enforceSystemPromptBudget(
					this.agent.state.systemPrompt,
				);
				await this._toolProtocol.ensureActiveModelProtocol();
			},
			afterRun: async (beginRuntimeHandoff, signal) => {
				this._reflection.ownerEvidence.endOwnerTurn();
				if (!signal.aborted && !isInterruptedAssistantStopReason(this._findLastAssistantMessage()?.stopReason))
					this._selfCompaction.schedule();
				this._toolProtocol.restoreWithheldTools();
				this._bash.flushPendingBashMessages();
				await this._queuedInputPersistence.drainQueuedExtensionCommands(beginRuntimeHandoff);
				const warning = releaseIcmSessionPayloads(this._memory.continuousChatHost(), this.sessionManager);
				if (warning) warn(warning);
			},
		});
		this._pendingQueue.bindForeground(this._foregroundRecovery);
		const wakeIdleOccupancy = (): void => this._foregroundRecovery.wakeIdleWaiters();
		const unsubscribeSemantic = this._semanticPlane.health.subscribe((record) => {
			if (record.outcome === "ok") this._edgeIntent.ownerPolicy.wake();
			wakeIdleOccupancy();
		});
		const offLanes = this._backgroundLanes.subscribeIdleContinuationActivity(wakeIdleOccupancy);
		const offHandoff = this._selfCompaction.subscribeActivity(wakeIdleOccupancy);
		const unsubscribeOwnerAnswers = subscribeHumanInputActivity(this.sessionManager, (activity) => {
			if (activity.phase === "settled") this._selfCompaction.schedule();
		});
		const unsubscribeQueuedWorkers = this._foregroundRecovery.subscribeActivity(() => {
			if (this._foregroundRecovery.isForegroundOccupied) return;
			if (!this._disposed) this._cache.finishForegroundTurn();
			this._backgroundLanes.drainQueuedWorkerDelegations();
			this._observeKnowledgeCollection();
		});
		this._semanticPlane.setEvaluationIdleListener(wakeIdleOccupancy);
		this._unsubscribeIdleOccupancy = () => {
			unsubscribeSemantic();
			offLanes();
			offHandoff();
			unsubscribeOwnerAnswers();
			unsubscribeQueuedWorkers();
			this._semanticPlane.setEvaluationIdleListener(undefined);
		};
		this._durableCustomMessageTurns = new DurableCustomMessageTurnController({
			foreground: this._foregroundRecovery,
			goals: this._goals,
			parentInput: {
				getSessionManager,
				hasActiveSelfCompaction: () => this._selfCompaction.hasActiveSelfCompaction(),
				getAgent,
				prepareHistory: () => this._foregroundLifecycle.repair(),
				commitRoutedMessages: () => this._foregroundLifecycle.commitRoutedMessages("all"),
				holdLateWork: (work) => this._runtimeAdmission.holdBundleUntil(work),
				onAccepted: (message) => {
					this._emit({ type: "message_start", message });
					this._emit({ type: "message_end", message });
				},
				warn,
				...this._backgroundLanes.parentInputPolicy,
				withWakeExecutionPolicy: (inputs, run) =>
					this._proactiveAngleWakePolicy.wrap(
						inputs.map((input) => {
							const entry = this.sessionManager.getEntry(input.entryId);
							return entry?.type === "custom_message" ? entry : undefined;
						}),
						run,
					),
			},
			steering: () => this.agent,
			appendMessage: (message, lease) =>
				this._foregroundLifecycle.commitCustomPrompt(message, this._handleAgentEvent, () => {
					if (this._disposed || !this._foregroundRecovery.ownsSubmission(lease))
						throw new Error("Custom-message persistence requires its live foreground submission.");
				}),
			claimCorrection,
			flushOwnerItems,
			ownerChannel: this.ownerChannel,
			ownerInputs: this._ownerInputs,
			noteRetryOfError: (message) => this._foregroundLifecycle.noteRetryOfAssistantMessage(message),
		});
		this._terminalHandoffs = new ForegroundTerminalHandoffController({
			foreground: this._foregroundRecovery,
			isDisposed,
			getGoalStateSnapshot,
			getTaskRuntimeSnapshot: () => this._backgroundLanes.getTaskRuntimeSnapshot(),
			getWorkerClaimSnapshot: (laneId, attemptId) =>
				attemptId === undefined
					? undefined
					: getWorkerClaimSnapshotForAttempt(
							getActiveSessionBranchEntries(this.sessionManager),
							laneId,
							attemptId,
						),
			getWorkerFanoutGroups: () => this._backgroundLanes.getWorkerFanoutGroups(),
			getWorkerBot: (laneId) => this._backgroundLanes.botOfRuntime(laneId),
			getWorkerResult: (_laneId, attemptId) =>
				attemptId === undefined ? undefined : this._backgroundLanes.getWorkerAttemptResult(attemptId),
			startCustomMessageTurn: (message, lease, goalId) =>
				this._durableCustomMessageTurns.start(message, lease, goalId),
			enqueueCustomMessageTurn: (message) => this._durableCustomMessageTurns.enqueue(message),
			flushOwnerItems,
			sendCustomMessage: (message, options, lease) =>
				this._messageDelivery.deliverCustomMessage(message, options, lease),
			onBeforeCommitWorkerHandoff: (records) => {
				for (const record of records) {
					this._backgroundLanes.persistWorkerTerminalReport(
						this._backgroundLanes.workerAgentIdForRecord(record),
						record,
					);
				}
			},
			warn,
			interposeWorkerDelivery: config.workerTerminalDelivery,
		});
		this._modelRouter = new ModelRouterController({
			getAgent,
			getModel,
			...sm,
			...createForegroundAppendPort(() => this._foregroundLifecycle),
			returnUnpersistedInput: (messages) => {
				if (this._pendingQueue.returnUnpersisted(messages)) this._emitQueueUpdate();
			},
			getModelRegistry,
			isModelExhausted: (model) => this._foregroundRecovery.isModelExhausted(formatModelRef(model)),
			getFailoverStatus: () => this._foregroundRecovery.getFailoverStatus(),
			getAgentDir,
			getReflectionSignal: () => this._reflectionAbort.signal,
			getBaseSystemPrompt: () => this._baseSystemPrompt,
			captureRunAuthorization: () => this.ownerChannel.captureRunAuthorization(),
			runAgentPrompt: (messages, signal, onDispatched, isAuthorized) =>
				this._foregroundRecovery.runAgentPrompt(
					messages,
					this._promptSubmission.foregroundPromptLease,
					signal,
					onDispatched,
					isAuthorized,
				),
			runAgentContinuation: (signal, isAuthorized) =>
				this._foregroundRecovery.runAgentContinuation(
					this._promptSubmission.foregroundPromptLease,
					signal,
					undefined,
					isAuthorized,
				),
			buildSystemPromptForToolNames: (tools) => this._systemPromptBuilder.buildSystemPromptForToolNames(tools),
			noteRoutedToolOmissions: (withheld) => this._runtimeBuilder.noteRoutedCapabilityOmissions(withheld),
			refreshCurrentModelFromRegistry: () => this._refreshCurrentModelFromRegistry(),
			runIsolatedCompletion: (opts) => this.runIsolatedCompletion(opts),
			addSpawnedUsage: (usage, opts) => this._analytics.addSpawnedUsage(usage, opts),
			emit,
			emitAutonomyTelemetry: (event) => this._autonomyTelemetry.emitTelemetry(event),
			resolveLaneModel: (pattern) => this._backgroundLanes.resolveLaneModel(pattern),
			getToolProbeVerdict: (model) => this._toolProtocol.getToolProbe(model)?.status,
			getCandidatePool: () => {
				const pool = this._getRouterCandidatePool();
				return { ...pool, models: this._edgeIntent.modelPolicy.allowed(pool.models) };
			},
			isModelAllowed: (model) => this._edgeIntent.modelPolicy.allows(model),
			getAccountModels: () => this._accountModels,
			getRouteJudge: () => this._semanticPlane.controller,
			isUsingSubscription: (model) => this._modelRegistry.isUsingSubscription(model),
		});
		const ownerInputPublications = createOwnerInputPublicationObserver({
			inputs: this._ownerInputs,
			noteEvidence: (message, entryId) => this._reflection.noteOwnerInputPersisted(message, entryId),
			protectRecovery: (sessionFile) => this._queuedInputPersistence.noteUncertainHistory(sessionFile),
			queueChanged: () => this._emitQueueUpdate(),
		});
		this._foregroundLifecycle = new ForegroundLifecycleAdapter(
			this.agent,
			this.sessionManager,
			this._modelRouter,
			() => this.mutationScope,
			() => this._shellSessionKey,
			this._providerLimitStore,
			ownerInputPublications.persisted,
			() => (this._eventListeners.length > 0 ? warn : undefined),
			(request, deliveredNoteIds, snapshot) => {
				const { requestId, model, context, sourceContext } = request;
				this._durableCustomMessageTurns.displayParentNotes(deliveredNoteIds);
				this._cache.recordLastSentRequest(request);
				this._continuousChatPrefix.record(context, model);
				this._foregroundRecovery.toolManifests.offerRoot(sourceContext.tools, this._runtimeBuilder);
				this._cache.guard.guardSurface(snapshot, {
					prompt: this.ownerSystemPrompt.surface(context.systemPrompt ?? ""),
				});
				this._toolSelection.observeProviderRequest(requestId, formatModelRef(model), context.systemPrompt ?? "");
			},
			(calls, signal) => {
				if (this._proactiveAngleWakePolicy.isActive() || this.settingsManager.getEdgeSettings().mode === "yolo")
					return undefined;
				if (this._edgeIntent.ownerPolicy.size === 0) return this._edgeIntent.prewarmOperations(calls, signal);
				void this._edgeIntent.ownerPolicy
					.settle("latest", signal)
					.then(() => this._edgeIntent.prewarmOperations(calls, signal))
					.catch(() => undefined);
				return undefined;
			},
			ownerInputPublications.uncertain,
			(model) => !this._modelRegistry.isUsingSubscription(model),
			() => this.ownerChannel.activeRequestSnapshotScope(),
		);
		this._foregroundLifecycle.start(true);
		this._reflection = new ReflectionController({
			getModel,
			getAgent,
			isRawStreamSimple: () => isRawStreamSimpleFn(this.agent.streamFn),
			getModelRegistry,
			getMemoryManager: () => this._memory.getMemoryManager(),
			...sm,
			getContextGeneration: () => this._branchGeneration,
			observeLearningReceipt: (receipt) =>
				this._semanticPlane.getDecisionLedger()?.ownerPreferences.observe(receipt),
			getOwnerPreferenceAttestations: () => this._semanticPlane.getDecisionLedger()?.ownerPreferences,
			getReportingRequirementClassifier: () =>
				this._semanticPlane.controller ? this._unsettledLadder.judges.classifyReportingRequirement : undefined,
			getAgentDir,
			warn,
			getCwd,
			getSkillsForAudit: () => this._resourceLoader.getActiveSkills(),
			standing: this._caps,
			isDisposed,
			getReflectionSignal: () => this._reflectionAbort.signal,
			resolveTextToolCallProtocol: (model) => this._toolProtocol.resolveModelToolProtocol(model).protocol,
			archivePromotedSkill: (name, expectedDigest) => this.archivePromotedSkill(name, expectedDigest),
			refreshLiveSkills: () => this._cache.refreshLiveSkills(() => this._resourceLoader.refreshSkills?.()),
			getEvolutionEngine: () => this._semanticPlane.recordingSemanticEngine(),
			getEvolutionUserKeys: () => this._runtimeBuilder.credentialExposureBoundary.getSensitiveValues?.(),
			changeLearningExtension: (...args) =>
				this._cache.liveReload.requestExactRuntime(args[0], () =>
					this._runtimeBuilder.rollbackExtensionLive(...args),
				),
			emitAutonomyTelemetry: (event) => this._autonomyTelemetry.emitTelemetry(event),
			ensureModelReady: (model) => this._localRuntimeController.ensureIsolatedModelReady(model),
			addSpawnedUsage: (usage, opts) => this._analytics.addSpawnedUsage(usage, opts),
			saveLearningDecisionSnapshot: (decision) => this._saveLearningDecisionSnapshot(decision),
			getToolRecoveryLogger: () => this._toolRecoveryLogger,
		});
		this._reflectionTurnLifecycle = new ReflectionTurnLifecycle({
			prompt: (text, options) => this._promptWithRuntimeLease(text, options),
			beginDueReflectionTurn: () => this._reflection.beginDueReflectionTurn(),
			endReflectionTurn: () => this._reflection.endReflectionTurn(),
			onTurnSettled: this._workState.backgroundChanged,
			abortAgent: () => this.agent.abort("reflection"),
			getLastAssistantStopReason: () => this._findLastAssistantMessage()?.stopReason,
			hasOpenWork: () => hasOpenWork(this as never),
			isDisposed,
			warn,
		});
		this._runtimeBuilder = createRuntimeBuilderViaPort({
			...sessionToolDeps,
			getOrdinaryOpeningEntryId: () => this.ordinaryWork.activeOpeningEntryId(),
			initiativeEdits: () => this.ordinaryWork.initiative?.editsFor(this.ordinaryWork.current()),
			getAgent,
			mutationIdentity: { mutationScope: this.mutationScope, mutationAnnouncer: this._shellSessionKey },
			getCapabilityTierPolicy: () => this._getCapabilityTierPolicy(),
			getTurnIndex: () => this._agentEvents.turnIndex,
			getSemanticUsage: () => this._semanticUsage,
			integrationBranch,
			getScopedModelCandidates: (
				selectedRef: Parameters<SessionWiringRuntime["_getRouterCandidatePool"]>[0],
				options: Parameters<SessionWiringRuntime["_getRouterCandidatePool"]>[1],
			) =>
				this._edgeIntent.modelPolicy.allowed(
					this._getRouterCandidatePool(explicitAdvisorRef(this.settingsManager.settings, selectedRef), options)
						.models,
				),
			skillVault: this._skillVault,
			getExtensionRunner,
			setExtensionRunner: (runner: typeof this._extensionRunner) => {
				this._extensionRunner = runner;
				if (this._extensionRunnerRef) this._extensionRunnerRef.current = runner;
			},
			capturePromptRestore: () => {
				const revision = this._systemPromptBuilder.promptRevocations;
				const base = this._baseSystemPrompt,
					live = this.agent.state.systemPrompt;
				return () => {
					if (revision !== this._systemPromptBuilder.promptRevocations) return false;
					this.setBaseSystemPrompt(base);
					this.agent.state.systemPrompt = live;
					return true;
				};
			},
			setBaseSystemPrompt: this.setBaseSystemPrompt,
			getCustomTools: () => this._customTools,
			getRuntimeUpdateTool: () => (this._caps.ownsProcessSingletons ? this.runtimeUpdates.createTool() : undefined),
			getSelfCompactTool: () =>
				this._caps.compactsOwnContext ? createSelfCompactToolDefinition(() => this._selfCompaction) : undefined,
			getProactivityTool: () =>
				this._caps.writesOwnerSettings
					? createProactivityToolDefinition(
							() => this.settingsManager,
							() => this._edgeIntent.canWriteSettings(),
						)
					: undefined,
			getBackgroundLaneTools: () => [
				...this._backgroundLanes.createBackgroundLaneTools(),
				...(config.extraTools ?? []),
				...(this.cowork ? [this.cowork.createToolDefinition() as ToolDefinition] : []),
			],
			getBaseToolsOverride: () => this._baseToolsOverride,
			getShellOperations: () => this._shellOperations,
			getRequestedActiveToolNames: () => this._requestedActiveToolNames,
			setRequestedActiveToolNames: (names: typeof this._requestedActiveToolNames) => {
				this._requestedActiveToolNames = names;
			},
			getToolProfileFilter: () => this._toolProfileFilter,
			setToolProfileFilter: (filter: typeof this._toolProfileFilter) => {
				this._toolProfileFilter = filter;
			},
			getAllowedToolNames: () => this._allowedToolNames,
			getOrchestrationProfile: () => config.orchestrationProfile,
			getPrivatePathScope: () => config.privatePathScope,
			getExcludedToolNames: () => this._excludedToolNames,
			profileFilter: () => this._profileFilter,
			setUnboundToolGrantWarnings: (warnings: string[]) => {
				this._unboundToolGrantWarnings = warnings;
			},
			getUnboundToolGrantWarnings: () => this._unboundToolGrantWarnings,
			getActiveToolNames,
			setActiveToolsByName: (toolNames: string[], assertCurrent?: () => void) =>
				this._toolActivation.applyActiveTools(toolNames, assertCurrent),
			normalizePromptSnippet: (text: string | undefined) => this._systemPromptBuilder.normalizePromptSnippet(text),
			normalizePromptGuidelines: (guidelines: string[] | undefined) =>
				this._systemPromptBuilder.normalizePromptGuidelines(guidelines),
			extensionBinding: () => this._extensionBinding,
			notifyExtensionsChanged: () => this._notifyExtensionsChanged(),
			onSafetyRemoval: (reason: string) => this._cache.custody.sanction("safety_removal", reason),
			getToolArtifactStore: () => this._getToolArtifactStore(),
			getDecisionLedger,
			admitNestedToolCall: (
				parentId: Parameters<typeof this._toolGate.admitNested>[0],
				call: Parameters<typeof this._toolGate.admitNested>[1],
				signal?: AbortSignal,
			) => this._toolGate.admitNested(parentId, call, signal),
			getToolTaskDependencies: () => ({
				list: () => this._backgroundToolTasks.list(),
				readImage: (taskId: string, imageIndex: number) => this._backgroundToolTasks.readImage(taskId, imageIndex),
				cancel: (taskId: string) => this._backgroundToolTasks.cancel(taskId),
				wait: (taskId: string, signal?: AbortSignal, timeoutMs?: number) => {
					const report = (event: WaitStatusEvent) => this._emit(event);
					const steer = { mode: "end", wake: ownerSteerWake(this.sessionManager.getSessionId(), report) } as const;
					return this._backgroundToolTasks.wait(taskId, { signal, timeoutMs, steer, report });
				},
			}),
			getSessionImageStore: () => this._getSessionImageStore(),
			memory: this._memory,
			getSelfCompactionView: () => this._selfCompaction.view(),
			getContinuousChatAudit: () => this._continuousChatAudit(),
			saveGoalStateSnapshot: (...args: Parameters<typeof this._goals.saveToolState>) =>
				this._goals.saveToolState(...args),
			prepareCompletionPresentation: (...args: Parameters<typeof this._goals.prepareCompletionPresentation>) =>
				this._goals.prepareCompletionPresentation(...args),
			getGoalAutoContinueNote: () => this._goals.autoContinueNote(),
			goalClock: config.timers.port("goal-continuation"),
			getVerificationTracker: () => this._verificationTracker(),
			getBackgroundToolTasks: () => this._backgroundToolTasks.listForGoalCompletion(),
			getCompletionRuleRefusal: (toolCallId: string) => this._ruleHooks.refusalFor("noticed-items", toolCallId),
			deliverToOwner: (items: Parameters<typeof this._unsettledLadder.deliverToOwner>[0]) =>
				this._unsettledLadder.deliverToOwner(items),
			getSystemOneController,
			getSemanticUncertainties: () =>
				this._caps.holdsOwnDoubts ? this._semanticPlane.getSemanticUncertainties() : undefined,
			getSteeringPlane: () => this._semanticPlane.steeringPlane,
			getSemanticDecisionEngine: () => this._semanticDecisionEngine(),
			askQuestionRouting: () => ({
				isHandoff: () => this._edgeIntent.handoff,
				getRequestText: () => this._promptSubmission?.lastUserRequest ?? "",
				consultStrongerModel: (input: Parameters<typeof this._unsettledLadder.consultStrongerModel>[0]) =>
					this._unsettledLadder.consultStrongerModel(input),
				recordOwnerFollowUp,
			}),
			getAdaptiveReadiness: () => this._adaptiveReadiness,
			grantEdgeFromInstructions: (grant: {
				class: Parameters<SessionWiringRuntime["_edgeIntent"]["grantEdge"]>[0];
				scope?: string;
				note?: string;
				toolCallId?: string;
			}) => this._edgeIntent.grantEdge(grant.class, "instructions", grant),
			enforceEdgeOperation: (op: Parameters<typeof enforceSessionEdgeOperation>[1], signal?: AbortSignal) =>
				enforceSessionEdgeOperation(this._edgeIntent.edgeDeps(), op, undefined, signal),
			goalExecutionSignal: (id: string, activeOnly?: boolean) =>
				this._goals.executionCustody.signalFor(id, this._goals.getState(), activeOnly),
			getGoalWorkSource: () =>
				currentGoalWorkSource(this._reflection.ownerEvidence, this.sessionManager.getBranch()),
			authorizeGoalStartFromTool: (input: Parameters<typeof this._goals.authorizeStartFromTool>[0]) =>
				this._goals.authorizeStartFromTool(input),
			getTaskStepsStateSnapshot: () => getLatestTaskStepsStateSnapshot(this.sessionManager),
			saveTaskStepsStateSnapshot: (state: Parameters<SessionWiringRuntime["_saveTaskStepsStateSnapshot"]>[0]) =>
				this._saveTaskStepsStateSnapshot(state),
			getPipelineRunSnapshot: () => getLatestPipelineRunSnapshot(this.sessionManager),
			savePipelineRunSnapshot: (run: Parameters<typeof appendPipelineRunSnapshot>[1]) =>
				appendPipelineRunSnapshot(this.sessionManager, run),
			getContextGcReport: (messages: Parameters<typeof this._pipeline.getContextGcReport>[0]) =>
				this._pipeline.getContextGcReport(messages),
			startWorkerDelegation: (
				request: Parameters<typeof this._backgroundLanes.startWorkerDelegation>[0],
				signal?: AbortSignal,
			) => this._backgroundLanes.startWorkerDelegation(request, signal),
			checkFanoutRoom: (members: Parameters<typeof this._backgroundLanes.checkFanoutRoom>[0]) =>
				this._backgroundLanes.checkFanoutRoom(members),
			describeWorkerGrant: (laneId: string) => this._backgroundLanes.describeWorkerGrant(laneId),
			workerAgentControl: this._backgroundLanes,
			getOrchestrationProfileCatalog: () => this._backgroundLanes.getOrchestrationProfileCatalog(),
			getWorkerLaneRecords: () =>
				withWorkerSupervision(this._backgroundLanes.getLaneRecords(true), this._workerSupervision.getSignals()),
			getTaskRuntimeSnapshot: () => this._backgroundLanes.getTaskRuntimeSnapshot(),
			onWorkerReviewAcknowledged: () => {
				this._recordAcceptedWorkerEvidence();
				this._backgroundLanes.signalWorkerReceiptDelivery("parent_review");
			},
			getWorkerClaimSnapshots: () => getWorkerClaimSnapshots(getActiveSessionBranchEntries(this.sessionManager)),
			getWorkerClaimSnapshot: (taskId: string, attemptId: string) =>
				getWorkerClaimSnapshotForAttempt(getActiveSessionBranchEntries(this.sessionManager), taskId, attemptId),
			getWorkerResult: (attemptId: string) => this._backgroundLanes.getWorkerAttemptResult(attemptId),
			resolveManagedLaneId: (id: string) => this._backgroundLanes.resolveManagedLaneId(id),
			runModelFitness: (args: Parameters<typeof this._backgroundLanes.runModelFitness>[0]) =>
				this._backgroundLanes.runModelFitness(args),
			resolveCurationModelIfFit: () => this._pipeline.resolveCurationModelIfFit(),
			runIsolatedCompletion: (opts: Parameters<typeof this._reflection.runIsolatedCompletion>[0]) =>
				this.runIsolatedCompletion(opts),
			addSpawnedUsage: (
				usage: Parameters<typeof this._analytics.addSpawnedUsage>[0],
				opts?: Parameters<typeof this._analytics.addSpawnedUsage>[1],
			) => this._analytics.addSpawnedUsage(usage, opts),
			getLaneWorkerRefusal: (selection: Parameters<SessionWiringRuntime["_getLaunchedWorkerLaneRefusal"]>[0]) =>
				this._getLaunchedWorkerLaneRefusal(selection),
			createAgentContextSnapshot: () => this.agent.createContextSnapshot(),
			getContextUsage,
			isStreaming,
			isCompacting: () => this._compaction.isRunning() || this._treeNavigator.isRunning(),
			getExtensionUIContext: () => this._extensionUIContext,
			getExtensionCommandContextActions: () => this._extensionCommandContextActions,
			getExtensionShutdownHandler: () => this._extensionShutdownHandler,
			getExtensionErrorListener: () => this._extensionErrorListener,
			reconcileLocalRuntimes: () =>
				this._localRuntimeController.reconcile(this._modelAccess.modelsForRuntimeReconcile()),
		});
		this._initLateRuntime(config, claimCorrection, flushOwnerItems);
	}

	protected _continuousChatPrefixHead(): ReturnType<typeof continuousChatPrefixOf> {
		return this._continuousChatPrefix.resolve(() => continuousChatPrefixOf(this.agent.state));
	}
	protected _saveTaskStepsStateSnapshot(
		_s: Parameters<typeof import("./tasks/session-task-state.ts").appendTaskStepsStateSnapshot>[1],
	): string {
		return "";
	}
	protected _getLaunchedWorkerLaneRefusal(_s?: {
		provider?: string;
		model?: string;
	}): Promise<ReturnType<typeof import("./models/model-capability.ts").evaluateLaneWorkerModelRefusal> | undefined> {
		return Promise.resolve(undefined);
	}
	// Concrete hooks overridden by SessionLifecycleOps (zero `abstract` declarations).
	protected _initLateRuntime(
		_config: AgentSessionConfig,
		_claimCorrection: SessionWiringCore["_unsettledLadder"]["claimCorrection"],
		_flushOwnerItems: SessionWiringCore["_unsettledLadder"]["flushOwnerItems"],
	): void {}
	protected _compactWithAdmission(_i?: string): ReturnType<CompactionController["compact"]> {
		throw new Error("Unreachable");
	}
	protected _compactForExtension(_o?: CompactOptions): void {}
	protected _scheduleIdleWork(
		_o: Parameters<AgentSessionConfig["timers"]["port"]> extends never
			? never
			: undefined | import("./agent-session-contracts.ts").PromptOptions,
		_a: boolean,
	): void {}
	protected _observeKnowledgeCollection(): void {}
	protected _refreshAfterCompaction(): void {}
	protected _notifyExtensionsChanged(): void {}
	protected _refreshCurrentModelFromRegistry(): void {}
	protected _registerMemoryProvider(_p: unknown, _a?: () => void): boolean {
		return false;
	}
	protected _replaceMemoryProvider(_prev: unknown, _next: unknown, _a?: () => void): boolean {
		return false;
	}
	protected _registerContextMemoryProvider(_p: unknown, _a?: () => void): boolean {
		return false;
	}
	protected _replaceContextMemoryProvider(_prev: unknown, _next: unknown, _a?: () => void): boolean {
		return false;
	}
	protected _continuousChatAudit(): ContinuousChatAudit | undefined {
		return undefined;
	}
	protected _setThinkingLevel(
		_l: import("../kernel/types.ts").ThinkingLevel,
		_o: { persistSettings?: boolean },
		_a?: () => void,
	): void {}
	protected _setSessionName(_n: string, _a?: () => void): void {}
	protected _saveWorkerClaimSnapshot(
		_c: Parameters<typeof import("./delegation/session-worker-claim.ts").appendWorkerClaimSnapshot>[1],
		_r?: Parameters<typeof import("./delegation/session-worker-claim.ts").appendWorkerClaimSnapshot>[2],
		_o?: Parameters<typeof import("./delegation/session-worker-claim.ts").appendWorkerClaimSnapshot>[3],
	): string {
		return "";
	}
	protected _saveLearningDecisionSnapshot(
		_d: Parameters<typeof import("./learning/session-learning-decision.ts").appendLearningDecisionSnapshot>[1],
	): string {
		return "";
	}
	protected _resetBeforeReload(): void {
		this._foregroundLifecycle.reload();
		this._reflection.invalidateCurrentTurnCueStateCache();
		this.agent.state.messages = this.sessionManager.buildSessionContext().messages;
		this.agent.resetSanitizerPrefixHorizon();
		this._cache.resetHistory();
		this._compaction.cancelIdlePreparation();
	}
	protected override _reloadWithAuthority(_o?: RuntimeReloadOptions): Promise<void> {
		return Promise.resolve();
	}
}
