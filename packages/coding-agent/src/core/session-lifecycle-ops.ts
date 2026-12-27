/**
 * Lifecycle, late runtime initialization, model switching, prompt/queue/abort, compaction, memory,
 * bash, branch, and reload operations for {@link AgentSession}. Extends {@link SessionWiringRuntime}
 * and owns `dispose()`, `_disposeSettledRuntime()`, `_switchSessionModel()`, `cycleModel()`,
 * `reapplyActiveProfileModelSettings()`, and extension-binding ops.
 */

import type { Api, ImageContent, Model, TextContent } from "@caupulican/pi-ai";
import { modelsAreEqual } from "@caupulican/pi-ai/models";
import { cleanupSessionResources } from "@caupulican/pi-ai/session-resources";
import type { CapabilityEnvelope, LearningDecision, WorkerClaim, WorkerRequest } from "../kernel/autonomy-contracts.ts";
import type { CompactionResult, CompactionSettings } from "../kernel/compaction/compaction.ts";
import type { CustomMessage } from "../kernel/messages.ts";
import type { OwnerInputOutcome } from "../kernel/owner-input-ledger.ts";
import type { BashOperations, BashResult } from "../kernel/tool-contracts/bash-schema.ts";
import type { ThinkingLevel } from "../kernel/types.ts";
import { screenAcquisition } from "./acquisition/acquisition-boundary.ts";
import { installSessionToolArgumentHook } from "./agent-session-agent-hooks.ts";
import { taskHandoffHost } from "./agent-session-background-tasks.ts";
import {
	type AgentSessionConfig,
	type ExtensionBindings,
	isInterruptedAssistantStopReason,
	type ModelCycleResult,
	type PromptOptions,
} from "./agent-session-contracts.ts";
import { handleRunawayStop, handleToolValidationEscalation } from "./agent-session-guards.ts";
import { evaluateToolGate } from "./autonomy/gates.ts";
import { knowledgeCollectionNotice } from "./context/memory-diagnostics.ts";
import type { MemoryProvider as ContextMemoryProvider } from "./context/memory-provider-contract.ts";
import { sessionSemanticUsageOf } from "./cost/semantic-usage-delivery.ts";
import { appendWorkerClaimSnapshot } from "./delegation/session-worker-claim.ts";
import { createBashExecutionController, disposeShellExecutionSessionAndWait } from "./execution/bash-execution-port.ts";
import { ExtensionBindingController } from "./extension-binding-controller.ts";
import type { ContinuousChatAudit } from "./extensions/builtin.ts";
import type { CompactOptions, SendUserMessageOptions } from "./extensions/index.ts";
import type { MemoryProvider } from "./extensions/types.ts";
import { isGoalExecutionActive } from "./goals/goal-state.ts";
import { currentGoalOwner, greetingWorkRefusal } from "./goals/goal-work-admission.ts";
import { appendLearningDecisionSnapshot } from "./learning/session-learning-decision.ts";
import { continuousChatTurnAudit, resolveContinuousChatTurnStart } from "./memory/continuous-chat-projection.ts";
import { ModelSelectionController, type ModelSelectionOptions } from "./model-selection-controller.ts";
import { evaluateLaneWorkerModelRefusal } from "./models/model-capability.ts";
import { formatModelRef } from "./models/model-identity.ts";
import { resolveLaunchedChildModel } from "./models/model-resolver.ts";
import { enforceSessionEdge } from "./orchestration/agent-session-edge.ts";
import { noteMutatingWorkUnit } from "./orchestration/work-units.ts";
import type { OrdinaryWorkAbortOptions } from "./ordinary-work-controller.ts";
import { resumeRecoveredOrdinaryWork } from "./ordinary-work-resume.ts";
import type { PendingInputHandle, QueuedInput } from "./pending-input-queue-controller.ts";
import { getLatestPipelineRunSnapshot } from "./pipelines/index.ts";
import { ProfileFilterController } from "./profile-filter-controller.ts";
import { PromptSubmissionController } from "./prompt-submission-controller.ts";
import { SessionAnalytics } from "./session-analytics.ts";
import { createSessionShutdownTracker, settleClosingSessionMemory } from "./session-shutdown.ts";
import { SessionTreeNavigator, type TreeNavigationResult } from "./session-tree-navigator.ts";
import { SessionWiringRuntime } from "./session-wiring-runtime.ts";
import type { MemorySystem } from "./settings/settings-schema.ts";
import { changesPlan, reviewPlan } from "./system-one/plan-review.ts";
import { appendTaskStepsStateSnapshot, getLatestTaskStepsStateSnapshot } from "./tasks/session-task-state.ts";
import { sessionToolApplicability } from "./tool-applicability-gate.ts";
import { ToolGateController } from "./tool-gate-controller.ts";
import { ToolPerformanceStore } from "./tool-selection/tool-performance-store.ts";
import { ToolSelectionController } from "./tool-selection/tool-selection-controller.ts";
import type { RuntimeMutationHandoff } from "./util/runtime-generation-admission.ts";

/** Concrete lifecycle and runtime-operation base class for {@link AgentSession}. */
export abstract class SessionLifecycleOps extends SessionWiringRuntime {
	protected override _initLateRuntime(
		config: AgentSessionConfig,
		claimCorrection: Parameters<SessionWiringRuntime["_initLateRuntime"]>[1],
		flushOwnerItems: Parameters<SessionWiringRuntime["_initLateRuntime"]>[2],
	): void {
		const prof = config.orchestrationProfile;
		this._sessionStartEvent = config.sessionStartEvent ?? { type: "session_start", reason: "startup" };
		this._extensionRunnerRef = config.extensionRunnerRef;
		this._initialActiveToolNames = prof ? [...prof.toolNames] : config.initialActiveToolNames;
		this._allowedToolNames = prof
			? new Set(prof.toolNames)
			: config.allowedToolNames && new Set(config.allowedToolNames);
		this._excludedToolNames = prof ? undefined : config.excludedToolNames && new Set(config.excludedToolNames);
		this._explicitToolProfileFilter = config.toolProfileFilter
			? { allow: [...(config.toolProfileFilter.allow ?? [])], block: [...(config.toolProfileFilter.block ?? [])] }
			: undefined;
		this._baseToolsOverride = config.baseToolsOverride;
		const {
			getSessionManager,
			getSettingsManager,
			getModelRegistry,
			getCwd,
			getAgentDir,
			getModel,
			getAgent,
			isStreaming,
			isDisposed,
			getActiveToolNames,
			getExtensionRunner,
			getSystemOneController,
			emit,
			warn,
		} = this._corePorts();
		const sm = { getSessionManager, getSettingsManager };
		this._extensionBinding = new ExtensionBindingController({
			getAgentDir,
			getAgent,
			getExtensionRunner,
			getSessionStartEvent: () => this._sessionStartEvent,
			getCwd,
			getResourceLoader: () => this._resourceLoader,
			...sm,
			getModelRegistry,
			getModel,
			getActiveToolNames,
			getAllTools: () => this._runtimeBuilder.getAllTools(),
			setActiveToolsByName: (toolNames, assertCurrent) =>
				this._toolActivation.applyActiveTools(toolNames, assertCurrent),
			refreshToolRegistry: (options) => this._runtimeBuilder.refreshToolRegistry(options),
			rebuildSystemPrompt: (toolNames) => this._systemPromptBuilder.rebuildSystemPrompt(toolNames),
			setBaseSystemPrompt: this.setBaseSystemPrompt,
			commandResources: this as never,
			getThinkingLevel: () => this.agent.state.thinkingLevel,
			setThinkingLevel: (level, assertCurrent) => this._setThinkingLevel(level, {}, assertCurrent),
			setModel: (model, assertCurrent) => this._setModelImpl(model, {}, assertCurrent),
			sendCustomMessage: (message, options, lease) =>
				this._messageDelivery.deliverCustomMessageWithLease(message, options, lease),
			sendUserMessage: (content, options, lease) =>
				this._messageDelivery.deliverUserMessageWithLease(content, options, lease),
			setSessionName: (name, assertCurrent) => this._setSessionName(name, assertCurrent),
			registerMemoryProvider: (provider, assertCurrent) => this._registerMemoryProvider(provider, assertCurrent),
			unregisterMemoryProvider: (provider) => this._memory.unregisterMemoryProvider(provider),
			replaceMemoryProvider: (prev, next, assertCurrent) => this._replaceMemoryProvider(prev, next, assertCurrent),
			registerContextMemoryProvider: (provider, assertCurrent) =>
				this._registerContextMemoryProvider(provider, assertCurrent),
			unregisterContextMemoryProvider: (provider) => this._memory.unregisterContextMemoryProvider(provider),
			replaceContextMemoryProvider: (prev, next, assertCurrent) =>
				this._replaceContextMemoryProvider(prev, next, assertCurrent),
			addSpawnedUsage: (usage, opts) => this._analytics.addSpawnedUsage(usage, opts),
			recordManagedLane: (event, host) => this._backgroundLanes.recordManagedLane(event, host),
			handoffKnowledge: this._backgroundLanes.handoffKnowledge(this._memory),
			isForegroundBusy: () => this._workState.getSessionWorkState().foregroundBusy,
			getPendingMessageCount: () => this._pendingQueue.deliverableCount,
			isStreaming,
			isCompacting: () => this._compaction.isRunning() || this._treeNavigator.isRunning(),
			getContextUsage: () => this._analytics.getContextUsage(),
			compactForExtension: (options) => this._compactForExtension(options),
			reload: () => this._cache.liveReload.requestExactRuntime("resources", () => this._reloadWithAuthority()),
			abort: () => this._abortSession("extension"),
			getSystemPrompt: () => this.agent.state.systemPrompt,
			getExtensionCommandContextActions: () => this._extensionCommandContextActions,
			refreshCurrentModelFromRegistry: () => this._refreshCurrentModelFromRegistry(),
			initializeMemory: () => this._memory.initialize(),
			getExtensionUIContext: () => this._extensionUIContext,
			setExtensionUIContext: (ui) => {
				this._extensionUIContext = ui;
			},
			getExtensionMode: () => this._extensionMode,
			setExtensionMode: (m) => {
				this._extensionMode = m;
			},
			setExtensionCommandContextActions: (a) => {
				this._extensionCommandContextActions = a;
			},
			getExtensionShutdownHandler: () => this._extensionShutdownHandler,
			setExtensionShutdownHandler: (h) => {
				this._extensionShutdownHandler = h;
			},
			getExtensionErrorListener: () => this._extensionErrorListener,
			setExtensionErrorListener: (l) => {
				this._extensionErrorListener = l;
			},
		});
		this._semanticUsage = sessionSemanticUsageOf(this.sessionManager);
		this._semanticUsage.bindDiagnostics((message) => this._foregroundLifecycle.warn(message));
		this._analytics = new SessionAnalytics({
			getGoalState: () => this._goals.getState(),
			getTaskState: () => getLatestTaskStepsStateSnapshot(this.sessionManager),
			isStreaming,
			onDailyUsageUpdated: () => this._emit({ type: "usage_updated" }),
			isDisposed,
			onDailyUsageError: (error) => this._foregroundLifecycle.warn(`Daily usage refresh failed: ${String(error)}`),
			getState: () => this.agent.state,
			getMessages: () => this.agent.state.messages,
			getModel,
			...sm,
			getPendingSemanticUsage: () => this._semanticUsage.pendingProjection(),
			getCacheBreaks: (sessionId) => this._semanticPlane.peekDecisionLedger()?.cacheBreakCounts(sessionId),
			getToolDefinition: (name) => this._runtimeBuilder.getToolDefinition(name),
			getToolArgumentValidationStats: () => this._toolRecoveryLogger.validationStats(),
			getAgentDir,
			getContinuousChatTurnStartIndex: (messages) => {
				if (!this._caps.ownsHistory || this._memory.continuousChatWire() === undefined) return undefined;
				const turn = this._memory.continuousChatHost()?.turns.current();
				if (turn === undefined) return undefined;
				const start = resolveContinuousChatTurnStart(turn, messages);
				return "error" in start ? undefined : start.index;
			},
		});
		this.spawnedUsageReceipts = this._analytics.createSpawnedUsageReceiptPort(() => !this._disposed);
		installSessionToolArgumentHook(this.agent, this._agentHookPorts);
		this._treeNavigator = new SessionTreeNavigator({
			captureUsageOrigin: () => this._semanticUsage.captureOrigin(),
			recordMaintenanceUsage: (c, r, o) => this._semanticUsage.recordMaintenanceUsage(c, r, o),
			...sm,
			addSpawnedUsage: (u, o) => this._analytics.addSpawnedUsage(u, o),
			getModel,
			getExtensionRunner,
			getRequiredRequestAuth: (m) => this._modelAccess.getRequiredRequestAuth(m),
			getAgent,
			beginHistoryRewrite: () => this._foregroundRecovery.beginHistoryRewrite(),
			summaryRetryTimers: config.timers.port("branch-summary-retry"),
			onBranchChanged: () => {
				void this._humanInput.invalidate("session branch changed");
				this._branchGeneration++;
				this._cache.resetHistory();
				this._semanticPlane.health.settleAdvisoryDoubts();
				this._goals.executionCustody.changed();
				this._backgroundLanes.signalWorkerReceiptDelivery("branch");
				this._pendingQueue.reconcileContext();
				this._emitQueueUpdate();
				this._reflection.invalidateCurrentTurnCueStateCache({ releaseActiveClaim: true });
				this._selfCompaction.resetBranchState();
				this.ownerSystemPrompt.branchChanged();
				this._selfCompaction.schedule();
			},
		});
		this._modelSelection = new ModelSelectionController({
			modelAccess: () => this._modelAccess,
			getAgent,
			getModel,
			getThinkingLevel: () => this.agent.state.thinkingLevel,
			getModelRegistry,
			...sm,
			getExtensionRunner,
			getAgentDir,
			getScopedModels: () => this._modelScope.cycling,
			getRequestedActiveToolNames: () => this._requestedActiveToolNames,
			getActiveToolNames,
			setActiveToolsByName: (names, assertCurrent) => this._toolActivation.applyActiveTools(names, assertCurrent),
			getModelCapabilityProfile: () => this._getModelCapabilityProfile(),
			refreshBaseSystemPrompt: () => this._refreshBaseSystemPrompt(),
			emit,
			checkContextWindowUsageWarning: () => this._compaction.checkContextWindowUsageWarning(),
			getLocalRuntime: (serverUrl) => this._localRuntimeController.getLocalRuntime(serverUrl),
		});
		this._bash = createBashExecutionController({
			getAgent,
			...sm,
			isStreaming,
			getShellSessionKey: () => this._shellSessionKey,
			shellEnvironment: this._runtimeBuilder.commandEnvironment.shellEnvironment,
			redactSensitiveText: (text) => this._runtimeBuilder.credentialManager.redactSensitiveText(text),
			getShellOperations: () => this._shellOperations,
		});
		this._profileFilter = new ProfileFilterController({
			getSettingsManager,
			getResourceLoader: () => this._resourceLoader,
			getModelRegistry,
			getCwd,
			getAgentDir,
			getAgent,
			applyModel: (model) => this._modelSelection.applyModel(model),
			getAllowedToolNames: () => this._allowedToolNames,
			getExcludedToolNames: () => this._excludedToolNames,
			getToolProfileFilter: () => this._toolProfileFilter,
			getExplicitToolProfileFilter: () => this._explicitToolProfileFilter,
			isExplicitModel: () => this._isExplicitModel,
			isExplicitThinking: () => this._isExplicitThinking,
			setThinkingLevel: (level, assertCurrent) =>
				this._setThinkingLevel(level, { persistSettings: false }, assertCurrent),
		});
		this._toolProfileFilter = this._profileFilter.deriveToolProfileFilter();
		this._toolPerformanceStore = ToolPerformanceStore.forAgentDir(this._agentDir, { writeBehind: {} });
		this._toolSelection = new ToolSelectionController({
			store: this._toolPerformanceStore,
			getModelRef: () => (this.agent.state.model ? formatModelRef(this.agent.state.model) : "unknown"),
			getActiveTools: () => {
				const active = new Set(getActiveToolNames());
				return this._runtimeBuilder
					.getAllTools()
					.filter((t) => active.has(t.name))
					.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
			},
			isCandidateAllowed: (toolName) =>
				evaluateToolGate({ toolName, cwd: this._cwd, envelope: this.capabilityEnvelope }).outcome === "allow",
		});
		this._toolGate = new ToolGateController({
			currentRequestWorkRefusal: () => greetingWorkRefusal(currentGoalOwner(this._reflection.ownerEvidence)),
			settleOwnerPolicy: (signal) => this._edgeIntent.settleOwnerPolicy("latest", signal),
			getExecutionMode: () => this.settingsManager.getEdgeSettings().mode,
			gateSelfCompaction: (t, m, a) => this._selfCompaction.gateToolCall(t, m, a),
			getMutationScope: () => this.mutationScope,
			getMutationAnnouncer: () => this._shellSessionKey,
			getPathAliasTable: () => this._pipeline.peekPathAliasTable(),
			noteMutatingCall: (toolName, assistantMessage) => {
				const goal = this._goals.getState();
				const activeGoalId = goal && isGoalExecutionActive(goal.status) ? goal.goalId : undefined;
				noteMutatingWorkUnit(this.sessionManager, activeGoalId, toolName, () =>
					this._foregroundLifecycle.getPersistedMessageEntryId(assistantMessage),
				);
			},
			maybeEscalateToolCall: (t, a) => this._modelRouter.maybeEscalateToolCall(t, a),
			isToolReadOnly: (n) => this.agent.state.tools.find((t) => t.name === n)?.readOnly,
			getCwd,
			getCapabilityEnvelope: () => this.capabilityEnvelope,
			recordGateOutcome: (o) => this._autonomyTelemetry.recordGateOutcome(o),
			getExtensionRunner,
			ruleHooks: this._ruleHooks,
			checkToolApplicability: sessionToolApplicability({
				getCwd,
				getSessionManager,
				getSource: (n) => this._runtimeBuilder.getToolSourceInfo(n),
				readOnly: (n) => this.agent.state.tools.find((t) => t.name === n)?.readOnly,
				angleActive: () => this._proactiveAngleWakePolicy.isActive(),
				work: this.ordinaryWork,
				verification: () => this.runtimeUpdates.getExtensionVerificationTarget(),
			}),
			getToolSelectionController: () => this._toolSelection,
			checkEdge: (...call) => enforceSessionEdge(this._edgeIntent.edgeDeps(), ...call),
			...this._edgeIntent.rootCallChecks(),
			localCommitBranch: () => this._edgeIntent.localCommitBranch(),
			noteEdgeOperations: (toolCallId, classes) => {
				if (!classes.some((c) => c === "git.publish" || c === "package.publish")) return;
				const calls = this._deliveryToolCalls.add(toolCallId);
				this._setDeliveryState("in_progress");
				return () => {
					if (calls.delete(toolCallId) && calls.size === 0) this._setDeliveryState("none");
				};
			},
			checkDirectScriptExecution: (t, a, c) => this._runtimeBuilder.checkDirectScriptExecution(t, a, c),
			checkExternalAcquisition: (toolName, args, signal) =>
				screenAcquisition(
					{
						getGate: () => this._acquisitionGate,
						getObjectiveId: () => this.objectiveMutationId(),
						getRequest: () => this._promptSubmission?.lastUserRequest ?? "",
						onDecision: (d) => {
							if (!d.summaryEvent) return;
							warn(d.summaryEvent);
							this._operatorProjection.eventBridge.recordAcquisitionEvent(
								d.denied ? "deny" : "rewrite_safe_route",
								d.summaryEvent,
							);
						},
					},
					toolName,
					args,
					signal,
				),
			getSystemOneController,
			reviewNewCode: ({ toolName, args, cwd, signal }) =>
				this._unsettledLadder.codeDuplicates.review(toolName, args, cwd, signal),
			reviewPlan: async ({ toolName, args }) => {
				if (!changesPlan(toolName, args)) return undefined;
				const steps = (getLatestTaskStepsStateSnapshot(this.sessionManager)?.steps ?? [])
					.filter((s) => s.status !== "cancelled")
					.map((s) => s.content);
				const review = await reviewPlan(this._semanticDecisionEngine(), {
					request: this._promptSubmission.lastUserRequest,
					steps,
				});
				if (review.doubt) warn(`${review.doubt}.`);
				return review.steer;
			},
			validateMutationAcceptance: (input) =>
				this._projectRules.acceptMutation(input, this._edgeIntent.ruleAuthority),
			soulGate: this._caps.reviewsSoulWrites ? this.soul : undefined,
			noteOwnedWrites: (paths, cwd) => {
				const objectiveId = this.objectiveMutationId();
				for (const filePath of paths) this._mutationLedger.recordOwnedWrite(objectiveId, cwd, filePath);
				this.cowork?.notifyCodeModified(cwd);
			},
			noteShellMutation: () => this._mutationLedger.markShellUnsafe(this.objectiveMutationId()),
			repositoryObserver: this._repositoryObserver,
			getObjectiveId: () => this.objectiveMutationId(),
			deliveryActive: () => {
				const git = this._executionCharter?.git;
				return Boolean(git?.commit || git?.push || git?.create_tag);
			},
			hostRepositoryEffect: (n) => this._runtimeBuilder.getToolDefinition(n)?.repositoryEffect,
			toolCallFacts: (n, a) =>
				this._runtimeBuilder.getToolSourceInfo(n)?.source === "builtin"
					? this._backgroundLanes.toolCallFacts(n, a)
					: undefined,
			onNestedToolStart: (id, name, args) => this._agentEvents.noteNestedToolStart(id, name, args),
			onNestedToolEnd: (id, result) => this._agentEvents.noteNestedToolEnd(id, result),
		});
		this._promptSubmission = new PromptSubmissionController({
			holdsGoalTools: () => this._runtimeBuilder.holdsGoalTools(),
			settingsManager: this.settingsManager,
			agent: this.agent,
			sessionManager: this.sessionManager,
			pendingQueue: this._pendingQueue,
			ownerInputs: this._ownerInputs,
			compaction: this._compaction,
			ownerChannel: this.ownerChannel,
			ownerRules: this._ownerRules,
			localTests: this._edgeIntent.localTests,
			backgroundLanes: this._backgroundLanes,
			reflectionTurnLifecycle: this._reflectionTurnLifecycle,
			foregroundRecovery: this._foregroundRecovery,
			toolProtocol: this._toolProtocol,
			localPrefixWarm: this._localPrefixWarm,
			goals: this._goals,
			costGuard: this._costGuard,
			reflection: this._reflection,
			earlyDisplayedUserMessages: this._earlyDisplayedUserMessages,
			ownerPolicy: this._edgeIntent.ownerPolicy,
			enqueueOwnerWords: (w, o, j, s) => this._edgeIntent.enqueueOwnerWords(w, o, j, s),
			registerOwnerWords: (o, w) => this._edgeIntent.registerOwnerWords(o, w),
			releaseOwnerWords: (o) => this._edgeIntent.releaseOwnerWords(o),
			accountModels: this._accountModels,
			custody: this._cache.custody,
			localRuntimeController: this._localRuntimeController,
			modelRegistry: this._modelRegistry,
			memory: this._memory,
			pendingNextTurnMessages: this._pendingNextTurnMessages,
			systemPromptBuilder: this._systemPromptBuilder,
			runtimeBuilder: this._runtimeBuilder,
			getExtensionRunner,
			getBaseSystemPrompt: () => this._baseSystemPrompt,
			getSessionWorkState: () => this._workState.getSessionWorkState(),
			emitQueueUpdate: () => this._emitQueueUpdate(),
			judgeQueuedOwnerRequest: (w, s, o) => this._edgeIntent.judgeOwnerRequest(w, s, o),
			getSemanticDecisionEngine: () => this._semanticDecisionEngine(),
			sendCustomMessage: (m, o) => this._messageDelivery.deliverCustomMessageWithLease(m, o),
			getOperatorBlocker: () => this._operatorBlocker,
			setOperatorBlocker: (b) => {
				this._operatorBlocker = b;
			},
			holdUndeliveredQueue: () => {
				this._pendingQueue.holdUndelivered();
				this._emitQueueUpdate();
			},
			isStreaming,
			isDisposed,
			getAdaptiveReadiness: () => this._adaptiveReadiness,
			flushPendingBashMessages: () => this._bash.flushPendingBashMessages(),
			emit,
			leaveUnavailableSessionModel: () => this._modelAccess.leaveUnavailableSessionModel(),
			getModel,
			checkContextWindowUsageWarning: () => this._compaction.checkContextWindowUsageWarning(),
			findLastAssistantMessage: () => this._findLastAssistantMessage(),
			checkCompaction: (a, c) => this._compaction.check(a, c),
			getMemorySystem: () => this.settingsManager.getMemorySystem(),
			getAgentDir,
			getCwd,
			getPipelineRunSnapshot: () => getLatestPipelineRunSnapshot(this.sessionManager),
			isSystemPromptCold: () => this._cache.isSystemPromptCold(),
			atColdMoment: (reason) => this._cache.atColdMoment(reason),
			noteSystemOneTaskDirectoryUnavailable: (e) => this._agentEvents.noteSystemOneTaskDirectoryUnavailable(e),
			getSystemOneController,
			announceOwnerFollowUpsWhenPresent: () => this._unsettledLadder.announceOwnerFollowUpsWhenPresent(),
			claimCorrection,
			flushOwnerItems,
			scheduleIdleWork: (o, a) => this._scheduleIdleWork(o, a),
			workState: this._workState,
		});
		this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent, { publishesMessageEdits: true });
		this.agent.beforeToolCall = this._toolGate.beforeToolCall;
		this.agent.afterToolCall = this._toolGate.afterToolCall;
		this.agent.backgroundToolCallAfterMs = this.settingsManager.getBackgroundToolSettings().callAfterMs;
		this.agent.toolConcurrency = this.settingsManager.getToolExecutionSettings().concurrency;
		this.agent.backgroundHandoff = taskHandoffHost(this._backgroundToolTasks, getActiveToolNames);
		this.agent.subscribeToolCallHandoffRequest = (id, req) =>
			this._backgroundToolTasks.subscribeHandoffRequest(id, req);
		this.agent.onRunawayStop = (info) => handleRunawayStop(this._guardDeps(), info);
		this.agent.onToolValidationEscalation = (e) => handleToolValidationEscalation(this._guardDeps(), e);
		this.agent.toolFailureProtocolProse = this._getCapabilityTierPolicy().protocolProse;
		this.agent.maxRepeatedFailures = this._getCapabilityTierPolicy().repetitionGuardRepeats;
		this._providerRequestRuntime.install();
		this._providerRequestRuntime.installTurnRefresh(this._durableCustomMessageTurns, () =>
			this._terminalHandoffs.flushProviderBoundary(),
		);
		this._providerRequestRuntime.isolateHistoryWhen(
			() => !this._hasMutableEventListeners && this._extensionRunner.activeExtensions.length === 0,
		);
		this._runtimeBuilder.buildRuntime({
			activeToolNames: this._initialActiveToolNames,
			includeAllExtensionTools: true,
		});
		this._unsubscribeSettingsChanges = this.settingsManager.subscribeChanges(() => {
			this._compaction.reconcileIdlePreparationSettings();
			this._cache.refreshSettingsPrompt();
			this._observeKnowledgeCollection();
		});
		this._localPrefixWarm.schedule(this.agent.state.model);
		if (this._caps.liveOwnerTurns) this._stopCatalogRefresh = this._modelRegistry.watchModelCatalog?.();
	}
	protected override _saveTaskStepsStateSnapshot(state: Parameters<typeof appendTaskStepsStateSnapshot>[1]): string {
		const prev = getLatestTaskStepsStateSnapshot(this.sessionManager);
		this._runtimeBuilder.assertTaskStepsTransition(prev?.steps, state.steps);
		return appendTaskStepsStateSnapshot(this.sessionManager, state);
	}
	protected override async _getLaunchedWorkerLaneRefusal(selection: { provider?: string; model?: string } = {}) {
		const child = await resolveLaunchedChildModel({
			cliProvider: selection.provider,
			cliModel: selection.model,
			settings: this.settingsManager,
			modelRegistry: this._modelRegistry,
		});
		if (!child) return { reason: "model_unresolved" as const, capabilityClass: "chat" as const };
		return evaluateLaneWorkerModelRefusal({
			model: child,
			capabilityMode: this.settingsManager.getModelCapabilitySettings().mode,
			toolProtocol: this._toolProtocol.resolveModelToolProtocol(child),
		});
	}
	protected override _scheduleIdleWork(options: PromptOptions | undefined, allowHandoff: boolean): void {
		this._backgroundLanes.drainQueuedWorkerDelegations();
		const interrupted = isInterruptedAssistantStopReason(this._findLastAssistantMessage()?.stopReason);
		const handoff = allowHandoff && !interrupted && this._selfCompaction.schedule();
		if (!interrupted && !handoff) this._backgroundLanes.scheduleGoalAutoContinueFromIdle(options);
		if (!handoff && !this._selfCompaction.hasActiveSelfCompaction())
			this._durableCustomMessageTurns.recoverParentInputs();
		this._backgroundLanes.scheduleResearchLaneFromIdle();
	}
	protected override _observeKnowledgeCollection(): void {
		this._harnessNotices.observe("knowledge-collection", () =>
			knowledgeCollectionNotice(this._memory.getKnowledgeCollectionStatus(), this.settingsManager),
		);
	}
	protected override _refreshAfterCompaction(): void {
		const pending = this._modelRouter.pendingSessionMessages(this.agent.state.messages);
		this._cache.refreshAfterCompaction();
		if (pending.length > 0) this.agent.state.messages = [...this.agent.state.messages, ...pending];
	}
	protected override _notifyExtensionsChanged(): void {
		for (const listener of [...this._extensionsChangedListeners]) {
			try {
				listener();
			} catch {}
		}
	}
	protected override _saveWorkerClaimSnapshot(
		claim: WorkerClaim,
		request?: WorkerRequest,
		options?: { cwd?: string; parentWriteId?: string },
	): string {
		const entryId = appendWorkerClaimSnapshot(this.sessionManager, claim, request, options);
		this._recordAcceptedWorkerEvidence();
		return entryId;
	}
	protected override _saveLearningDecisionSnapshot(decision: LearningDecision): string {
		return appendLearningDecisionSnapshot(this.sessionManager, decision);
	}
	protected _preserveResourceLoaderOnDispose = false;
	setPreserveResourceLoaderOnDispose(preserve: boolean): void {
		this._preserveResourceLoaderOnDispose = preserve;
	}
	get isDisposed(): boolean {
		return this._disposed;
	}
	beginExtensionShutdown(): void {
		this._runtimeBuilder.closeMutationAdmission();
		this._extensionBinding.markSessionRetiring();
		this._extensionBinding.setRetiringProviderRunner(this._extensionRunner);
	}
	/** Remove all listeners, stop runtime owners, and release resources for this session. */
	dispose(): void {
		if (this._disposed) return;
		const { completion, safely, track, trackRequired, finish } = createSessionShutdownTracker();
		this._disposeCompletion = completion.finally(() => this._runtimeAdmission.releaseBundle());
		void this._disposeCompletion.catch(() => undefined);
		safely(() => this.ordinaryWork.dispose());
		this._disposed = true;
		this._goals.executionCustody.changed();
		this._ownerReturnBrief.dispose();
		const humanInputPreparation = this._humanInput.invalidate("session dispose");
		this.beginExtensionShutdown();
		this._runtimeAdmission.close();
		trackRequired(async () => this._compaction.cancelIdlePreparation());
		trackRequired(async () => this._pendingQueue.close());
		safely(() => this._backgroundLanes.clearGoalAutoContinueTimer());
		safely(() => this._usageReset.dispose());
		safely(() => this._backgroundLanes.clearResearchLaneTimer());
		safely(() => this._unsubscribeIdleOccupancy?.());
		if (this._stopCatalogRefresh) track(this._stopCatalogRefresh);
		this._unsubscribeIdleOccupancy = undefined;
		safely(() => this.soul.close());
		safely(() => this._harnessNotices.close());
		safely(() => this._foregroundRecovery.shutdown());
		safely(() => this._durableCustomMessageTurns.shutdown());
		safely(() => this.abortRetry());
		safely(() => this.abortCompaction());
		try {
			this._compaction.close();
		} catch (error: unknown) {
			this._foregroundLifecycle.hold(
				`Closing the running compaction failed at quit: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		safely(() => this.abortBranchSummary());
		safely(() => this.abortBash());
		safely(() => this.agent.abort("session dispose"));
		safely(() => this._promptSubmission.abortSubmission("session dispose"));
		safely(() => this._promptSubmission.ownerGoalIntent.abort());
		safely(() => this._reflectionTurnLifecycle.abort());
		safely(() => this._reflectionAbort.abort());
		safely(() => this._unsubscribeSettingsChanges?.());
		this._unsubscribeSettingsChanges = undefined;
		safely(() => this._localPrefixWarm.cancel());
		this._closingRuntimeWaitOnly = true;
		safely(() => this._skillVault.unload());
		const processesEnded = [
			Promise.resolve().then(() => disposeShellExecutionSessionAndWait(this._shellSessionKey)),
			this._backgroundToolTasks.shutdown(),
		];
		for (const ended of processesEnded) trackRequired(() => ended);
		track(() => this._backgroundLanes.channels.stop());
		const cowork = this.cowork;
		if (cowork) track(() => cowork.dispose());
		safely(() => this._localRuntimeController.dispose());
		safely(() => this._reflection.dispose());
		const lanesEnded = Promise.resolve().then(() => this._backgroundLanes.abortInFlightLanes());
		trackRequired(() => lanesEnded);
		safely(() => this._providerRequestRuntime.dispose());
		safely(() => {
			this.agent.afterToolCall = undefined;
			this.agent.backgroundHandoff = undefined;
			this.agent.subscribeToolCallHandoffRequest = undefined;
		});
		trackRequired(async () => this._toolPerformanceStore.close());
		trackRequired(async () => this._modelAdaptationStore.close());
		trackRequired(() => this._semanticPlane.closeSessionStores());
		track(() => this._toolRecoveryLogger.shutdown());
		safely(() => cleanupSessionResources(this.sessionManager.getSessionId()));
		trackRequired(async () => this._pipeline.cleanupToolArtifactStoreOnDispose());
		trackRequired(async () => this._pipeline.clearWorkerContextPolicyLanes());
		trackRequired(() =>
			this._runtimeAdmission.finishClose(
				{
					"agent run": this.agent.waitForIdle(),
					compaction: this._compaction.settled(),
					"background tools": this._backgroundToolTasks.settleExecutions(),
					"worker lanes": lanesEnded.catch(() => undefined),
				},
				() => this._pipeline.releaseContextStorageOnDispose(),
				"context storage consumers",
			),
		);
		trackRequired(() => {
			const inputs = humanInputPreparation.finally(() => this.sessionManager.settleBackgroundAppends());
			const mutations = this._runtimeBuilder.settleMutations((e) => this._emit(e), this._timers.port("foreground"));
			const release = () => this._disposeSettledRuntime(processesEnded, lanesEnded);
			return this._runtimeAdmission.finishClose({ inputs, mutations }, () =>
				this._durableCustomMessageTurns.closeParentInputsBefore(release),
			);
		});
		void finish();
	}
	protected _disposeSettledRuntime(
		processesEnded: readonly Promise<void>[],
		lanesEnded: Promise<void>,
	): Promise<void> {
		const { safely, track, trackRequired, finish } = createSessionShutdownTracker();
		this.beginExtensionShutdown();
		if (this._preserveResourceLoaderOnDispose) {
			safely(() => this._extensionRunner.retire());
		} else {
			safely(() => this._extensionRunner.invalidate());
			trackRequired(async () => this._resourceLoader.dispose?.());
		}
		track(() =>
			Promise.allSettled(processesEnded).then(() =>
				this._runtimeBuilder.dispose((message) => this._foregroundLifecycle.hold(message)),
			),
		);
		this._eventListeners = [];
		trackRequired(() =>
			settleClosingSessionMemory({
				timers: this._timers.port("session-closing"),
				waitForAgentIdle: () => this.agent.waitForIdle(),
				settleReflectionTurn: () => this.settleReflectionTurn(),
				settleCompaction: () => this._compaction.settled(),
				settleOwnerGoalIntent: () => this._promptSubmission.ownerGoalIntent.settle(),
				settleRoutineIntake: () => this._backgroundLanes.settleRoutineIntake(),
				settleBackgroundLanes: () => lanesEnded.catch(() => undefined),
				releaseAgentConsumer: () => {
					safely(() => {
						this._unsubscribeAgent?.();
						this._unsubscribeAgent = undefined;
					});
					this._closingConsumerReleased = true;
				},
				shutdownMemory: () => this._memory.shutdown(),
				disposeSemanticUsage: () => {
					safely(() => this._semanticUsage.dispose());
					this._providerAdmissionLedger.releaseAll();
				},
				disposeAnalytics: () =>
					this.sessionManager.settleBackgroundAppends().finally(() => this._analytics.dispose()),
				holdWarning: (message) => this._foregroundLifecycle.hold(message),
				holdLateWork: (work) => this._runtimeAdmission.holdBundleUntil(work),
			}),
		);
		return finish();
	}
	async disposeAndWait(options?: { readonly drainClosingWarnings?: boolean }): Promise<void> {
		this._runtimeBuilder.assertCanAwaitDisposal();
		this.dispose();
		try {
			await this._disposeCompletion;
		} finally {
			if (options?.drainClosingWarnings !== false) {
				const warnings = this._foregroundLifecycle.drainWarnings();
				if (warnings.length > 0) this._onClosingWarnings(warnings);
			}
		}
	}
	get model(): Model<Api> | undefined {
		return this.agent.state.model;
	}
	get systemPrompt(): string {
		return this.agent.state.systemPrompt;
	}
	get isStreaming(): boolean {
		return this.agent.state.isStreaming;
	}
	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}
	get thinkingLevel(): ThinkingLevel {
		return this.agent.state.thinkingLevel;
	}
	getActiveToolNames(): string[] {
		return this.agent.state.tools.map((t) => t.name);
	}
	getSessionWorkState() {
		return this._workState.getSessionWorkState();
	}
	getForegroundEnvelope(): CapabilityEnvelope | undefined {
		return this._currentForegroundEnvelope;
	}
	setActiveToolsByName(toolNames: string[]): void {
		this._toolActivation.applyActiveTools(toolNames);
	}
	backgroundRunningToolCalls(toolCallId?: string): number {
		return this.getActiveToolNames().includes("tool_task") ? this._backgroundToolTasks.requestHandoff(toolCallId) : 0;
	}
	protected override _refreshBaseSystemPrompt(revoke = false): boolean {
		const previous = this._baseSystemPrompt;
		const live = this.agent.state.systemPrompt;
		if (revoke) {
			this._baseSystemPrompt = "";
			this.agent.state.systemPrompt = "";
			this._systemPromptBuilder.revokePromptOptions();
		}
		try {
			this._baseSystemPrompt = this._systemPromptBuilder.rebuildSystemPrompt(this.getActiveToolNames());
		} catch (error) {
			if (!revoke) throw error;
			this._foregroundLifecycle.warn(String(error));
		}
		if (revoke || this.agent.state.systemPrompt === previous) this.agent.state.systemPrompt = this._baseSystemPrompt;
		return this._baseSystemPrompt !== previous || this.agent.state.systemPrompt !== live;
	}
	protected override _refreshCurrentModelFromRegistry(): void {
		const current = this.model;
		if (!current) return;
		const refreshed = this._modelRegistry.find(current.provider, current.id);
		if (refreshed && refreshed !== current) {
			this.agent.state.model = refreshed;
			this._contextEngine.selectLane(refreshed);
		}
	}
	async setModel(model: Model<Api>, options: ModelSelectionOptions = {}): Promise<void> {
		return this._setModelImpl(model, options);
	}
	protected override async _setModelImpl(
		model: Model<Api>,
		options: ModelSelectionOptions,
		assertCurrent?: () => void,
	): Promise<void> {
		const reader = assertCurrent ? undefined : await this._runtimeAdmission.admit("model", "model selection");
		const validate = assertCurrent ?? (() => reader!.assertCurrent());
		try {
			validate();
			await this._switchSessionModel(model, options, validate);
			validate();
			await this._modelAccess.recordSelectedTalker(model, validate);
		} finally {
			reader?.release();
		}
	}
	protected override async _switchSessionModel(
		model: Model<Api>,
		options: ModelSelectionOptions,
		assertCurrent?: () => void,
	): Promise<void> {
		this._compaction.cancelIdlePreparation();
		await this._modelSelection.setModel(model, options, assertCurrent);
		this._contextEngine.selectLane(this.agent.state.model);
		this._localPrefixWarm.schedule(this.agent.state.model);
	}
	async reapplyActiveProfileModelSettings(): Promise<void> {
		const reader = await this._runtimeAdmission.admit("model", "profile model selection");
		try {
			const previousModel = this.model;
			await this._profileFilter.reapplyActiveProfileModelSettings();
			const activeToolNames = this._requestedActiveToolNames ?? this.getActiveToolNames();
			this._runtimeBuilder.refreshToolRegistry({ activeToolNames, includeAllExtensionTools: true });
			if (!modelsAreEqual(previousModel, this.model)) {
				this._contextEngine.selectLane(this.model);
				this._localPrefixWarm.schedule(this.model);
			}
		} finally {
			reader.release();
		}
	}
	async cycleModel(direction: "forward" | "backward" = "forward"): Promise<ModelCycleResult | undefined> {
		const reader = await this._runtimeAdmission.admit("model", "model cycle");
		try {
			const result = await this._modelSelection.cycleModel(direction, () => reader.assertCurrent());
			if (result) {
				await this._modelAccess.recordSelectedTalker(result.model, () => reader.assertCurrent());
				this._contextEngine.selectLane(result.model);
			}
			this._localPrefixWarm.schedule(result?.model);
			return result;
		} finally {
			reader.release();
		}
	}
	protected override _setThinkingLevel(
		level: ThinkingLevel,
		options: { persistSettings?: boolean },
		assertCurrent?: () => void,
	): void {
		this._runtimeAdmission.mutateResources(
			"thinking level",
			() => this._modelSelection.setThinkingLevel(level, options),
			assertCurrent,
		);
	}
	setThinkingLevel(level: ThinkingLevel, options: { persistSettings?: boolean } = {}): void {
		this._setThinkingLevel(level, options);
	}
	setThinkingLevelAsync(level: ThinkingLevel): Promise<void> {
		return this.sessionManager.queueMutation(() => this.setThinkingLevel(level));
	}
	async cycleThinkingLevel(): Promise<ThinkingLevel | undefined> {
		const reader = await this._runtimeAdmission.admit("model", "thinking level cycle");
		const validate = () => reader.assertCurrent();
		try {
			validate();
			const next = this._modelSelection.nextThinkingSelection();
			if (!next) return undefined;
			if (typeof next === "string")
				await this.sessionManager.queueMutation(() => this._setThinkingLevel(next, {}, validate));
			else await this._setModelImpl(next, {}, validate);
			return this.thinkingLevel;
		} finally {
			reader.release();
		}
	}
	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this._runtimeAdmission.mutateResources("steering mode", () => {
			this.agent.steeringMode = mode;
			this.settingsManager.setSteeringMode(mode);
		});
	}
	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this._runtimeAdmission.mutateResources("follow-up mode", () => {
			this.agent.followUpMode = mode;
			this.settingsManager.setFollowUpMode(mode);
		});
	}
	async prompt(text: string, options?: PromptOptions): Promise<void> {
		return this._promptWithRuntimeLease(text, options);
	}
	async settleReflectionTurn(): Promise<void> {
		await this._reflectionTurnLifecycle.settle();
	}
	async steer(text: string, images?: ImageContent[]): Promise<OwnerInputOutcome> {
		return this._admitQueuedOwner("steer", text, images);
	}
	async followUp(text: string, images?: ImageContent[]): Promise<OwnerInputOutcome> {
		return this._admitQueuedOwner("followUp", text, images);
	}
	keepQueuedInput(
		kind: "steer" | "followUp",
		text: string,
		images?: ImageContent[],
		existing?: PendingInputHandle,
		pasted?: QueuedInput["pasted"],
		onKept?: () => void,
	) {
		return this._queuedInputPersistence.keepQueuedInput(kind, text, images, existing, pasted, onKept);
	}
	takeRestoredQueuedInputNotice(surface: "editor" | "headless" = "editor"): string | undefined {
		return this._queuedInputPersistence.takeRestoredQueuedInputNotice(surface);
	}
	announceRestoredQueuedInput(): void {
		this._queuedInputPersistence.announceRestoredQueuedInput();
	}
	protected _drainQueuedExtensionCommands(beginRuntimeHandoff?: () => RuntimeMutationHandoff): Promise<void> {
		return this._queuedInputPersistence.drainQueuedExtensionCommands(beginRuntimeHandoff);
	}
	async sendCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void> {
		return this._messageDelivery.deliverCustomMessageWithLease(message, options);
	}
	protected override _deliverUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: SendUserMessageOptions,
	): Promise<void> {
		return this._messageDelivery.deliverUserMessageWithLease(content, options);
	}
	async sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: SendUserMessageOptions,
	): Promise<void> {
		return this._messageDelivery.deliverUserMessageWithLease(content, options);
	}
	clearQueue(): { steering: string[]; followUp: string[]; commands: string[] } {
		const result = this._pendingQueue.clear();
		this._emitQueueUpdate();
		return result;
	}
	takeAllQueuedInput(): { steering: QueuedInput[]; followUp: QueuedInput[]; commands: string[] } {
		const result = this._pendingQueue.takeAll();
		this._emitQueueUpdate();
		return result;
	}
	takeQueuedMessages(): { steering: QueuedInput[]; followUp: QueuedInput[] } {
		const result = this._pendingQueue.takeMessages();
		this._emitQueueUpdate();
		return result;
	}
	protected override async _abortSession(reason: string, options?: OrdinaryWorkAbortOptions): Promise<void> {
		this._humanInput.interrupt(reason);
		this._edgeIntent.abortOptionalIntent();
		this._pendingQueue.cancelAwaiting();
		this._emitQueueUpdate();
		this._promptSubmission.abortSubmission(reason);
		this._foregroundRecovery.abortSubmission(reason);
		this.runtimeUpdates.cancel();
		this.abortRetry();
		this.agent.abort(reason);
		this.ordinaryWork.onAbort(reason, options?.ordinaryWork);
		await this.agent.waitForIdle();
	}
	async abort(reason: string, options?: OrdinaryWorkAbortOptions): Promise<void> {
		return this._abortSession(reason, options);
	}
	waitForForegroundIdle(): Promise<void> {
		return this._foregroundRecovery.waitForIdle();
	}
	protected override _compactWithAdmission(customInstructions?: string): Promise<CompactionResult> {
		return this._runtimeAdmission.run("compaction", "manual compaction", () =>
			this._compaction.compact(customInstructions),
		);
	}
	async compact(customInstructions?: string): Promise<CompactionResult> {
		return this._compactWithAdmission(customInstructions);
	}
	protected override _compactForExtension(options?: CompactOptions): void {
		void (async () => {
			try {
				const result = await this.compact(options?.customInstructions);
				options?.onComplete?.(result);
			} catch (error) {
				options?.onError?.(error instanceof Error ? error : new Error(String(error)));
			}
		})();
	}
	compactForExtension(options?: CompactOptions): void {
		this._compactForExtension(options);
	}
	abortCompaction(): void {
		this._compaction.abort();
	}
	abortBranchSummary(): void {
		this._treeNavigator.abort();
	}
	protected _getAdaptedCompactionSettings(model?: Model<Api>): CompactionSettings {
		return this._compactionSupport.getAdaptedSettings(model);
	}
	setAutoCompactionEnabled(enabled: boolean): void {
		this._runtimeAdmission.mutateResources("compaction settings", () => {
			this.settingsManager.setCompactionEnabled(enabled);
		});
	}
	protected override _continuousChatAudit(): ContinuousChatAudit | undefined {
		const wire = this._caps.ownsHistory ? this._memory.continuousChatWire() : undefined;
		if (wire === undefined) return undefined;
		if (wire.kind === "blocked") return { turn: undefined, blockedReason: wire.reason };
		const turn = this._memory.continuousChatHost()?.turns.current();
		if (turn === undefined) return { turn: undefined };
		return {
			turn: continuousChatTurnAudit(turn, this.agent.state.messages, (m) =>
				this.sessionManager.getMessageEntryId(m),
			),
		};
	}
	async initializeMemory(): Promise<void> {
		return this._runtimeAdmission.run("resource", "memory initialization", () => this._memory.initialize());
	}
	startBackgroundInputs(): void {
		this._semanticPlane.health.settleAdvisoryDoubts();
		this._backgroundLanes.startWorkerBackgroundWork();
		if (this._caps.routineScope === undefined) return;
		this._durableCustomMessageTurns.startParentInputs();
		this._backgroundLanes.startSessionInputs();
	}
	setMemorySystem(system: MemorySystem): Promise<{ ok: boolean; message: string }> {
		return this._memory.setMemorySystem(system);
	}
	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		return this._runtimeAdmission.run("resource", "extension binding", () =>
			this._extensionBinding.bindExtensions(bindings),
		);
	}
	registerMemoryProvider(provider: MemoryProvider): void {
		this._registerMemoryProvider(provider);
	}
	protected override _registerMemoryProvider(provider: MemoryProvider, assertCurrent?: () => void): boolean {
		return this._runtimeAdmission.mutateResources(
			"memory provider registration",
			() => this._memory.registerMemoryProvider(provider),
			assertCurrent,
		);
	}
	protected override _replaceMemoryProvider(
		prev: MemoryProvider,
		next: MemoryProvider,
		assertCurrent?: () => void,
	): boolean {
		return this._runtimeAdmission.mutateResources(
			"memory provider replacement",
			() => this._memory.replaceMemoryProvider(prev, next),
			assertCurrent,
		);
	}
	registerContextMemoryProvider(provider: ContextMemoryProvider): void {
		this._registerContextMemoryProvider(provider);
	}
	protected override _registerContextMemoryProvider(
		provider: ContextMemoryProvider,
		assertCurrent?: () => void,
	): boolean {
		return this._runtimeAdmission.mutateResources(
			"context memory provider registration",
			() => this._memory.registerContextMemoryProvider(provider),
			assertCurrent,
		);
	}
	protected override _replaceContextMemoryProvider(
		prev: ContextMemoryProvider,
		next: ContextMemoryProvider,
		assertCurrent?: () => void,
	): boolean {
		return this._runtimeAdmission.mutateResources(
			"context memory provider replacement",
			() => this._memory.replaceContextMemoryProvider(prev, next),
			assertCurrent,
		);
	}
	async reload(): Promise<void> {
		return this._cache.liveReload.requestExactRuntime("resources", () => this._reloadWithAuthority());
	}
	protected override async _reloadWithAuthority(
		options?: Parameters<SessionWiringRuntime["_reloadWithAuthority"]>[0],
	): Promise<void> {
		if (options) await this._compaction.cancelIdlePreparationAndWait();
		return this._runtimeBuilder.reload({
			...options,
			beforeReload: () => {
				options?.beforeReload?.();
				this._resetBeforeReload();
			},
		});
	}
	unloadExtensionLive(extensionPath: string): Promise<void> {
		return this._cache.liveReload.extensionChange(extensionPath, "unload");
	}
	loadExtensionLive(extensionPath: string): Promise<void> {
		return this._cache.liveReload.extensionChange(extensionPath, "load");
	}
	reconcileLoadedExtensions(): Promise<void> {
		return this._cache.liveReload.extensionChange(undefined, "reconcile");
	}
	abortRetry(): void {
		this._foregroundRecovery.abortRetry();
	}
	setAutoRetryEnabled(enabled: boolean): void {
		this._runtimeAdmission.mutateResources("retry settings", () => {
			this.settingsManager.setRetryEnabled(enabled);
		});
	}
	prewarmShell(): Promise<void> {
		return this._disposed ? Promise.resolve() : this._bash.prewarmShell();
	}
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; operations?: BashOperations },
	): Promise<BashResult> {
		return this._bash.executeBash(command, onChunk, options);
	}
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		this._bash.recordBashResult(command, result, options);
	}
	abortBash(): void {
		this._bash.abortBash();
	}
	protected override _setSessionName(name: string, assertCurrent?: () => void): void {
		this._runtimeAdmission.mutateResources(
			"session name",
			() => {
				this.sessionManager.appendSessionInfo(name);
				this._emit({ type: "session_info_changed", name: this.sessionManager.getSessionName() });
			},
			assertCurrent,
		);
	}
	setSessionName(name: string): void {
		this._setSessionName(name);
	}
	setSessionNameAsync(name: string): Promise<void> {
		return this.sessionManager.queueMutation(() => this.setSessionName(name));
	}
	async navigateTree(
		targetId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string } = {},
	): Promise<TreeNavigationResult> {
		return this._treeNavigator.navigateTree(targetId, options);
	}
	async resumePendingHumanInput(): Promise<boolean> {
		return this._humanInput.resumePending();
	}
	restoreOrdinaryWorkAfterResume(): void {
		resumeRecoveredOrdinaryWork(
			this.ordinaryWork,
			this._foregroundRecovery,
			this._unsettledLadder.judges,
			this as never,
		);
	}
}
