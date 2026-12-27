/**
 * Public coordinator facade for {@link AgentSession}.
 * Inherits Phase 1 wiring ({@link SessionWiringCore}), Phase 2 runtime wiring
 * ({@link SessionWiringRuntime}), lifecycle operations ({@link SessionLifecycleOps}), and
 * read/query/delegation surfaces ({@link AgentSessionDelegationFacade}).
 */

import type { Api, Model } from "@caupulican/pi-ai";
import type { AgentMessage, AgentState } from "../kernel/types.ts";
import {
	attachSessionAdaptiveRuntime,
	buildSessionContextCompositionReport,
	createSessionAutoLearnPorts,
	type SessionAdaptiveRuntimeStack,
} from "./agent-session-composition.ts";
import type {
	AgentSessionEvent,
	AgentSessionEventListener,
	ExtensionBindings,
	PromptOptions,
} from "./agent-session-contracts.ts";
import { AgentSessionDelegationFacade } from "./agent-session-delegation-facade.ts";
import { type ContextCompositionReport, formatContextCompositionDashboard } from "./context/context-composition.ts";
import { type DaybreakAction, sessionDaybreak } from "./daybreak.ts";
import type { SessionSemanticPlaneController } from "./execution/session-semantic-plane-controller.ts";
import type { ExtensionBindingController } from "./extension-binding-controller.ts";
import type { ExtensionUIContext, ReplacedSessionContext } from "./extensions/index.ts";
import type { GoalSessionController } from "./goals/goal-session-controller.ts";
import type { HarnessNoticeController } from "./harness-notice.ts";
import type { HumanInputController } from "./human-input-controller.ts";
import {
	type AutoLearnProposalSet,
	applyAutoLearnProposals as decideAutoLearnProposals,
} from "./learning/auto-learn-proposals.ts";
import type { RouterPoolState } from "./model-router/candidate-pool.ts";
import type { SessionModelScope } from "./models/session-model-scope.ts";
import type {
	RepositoryWorkEvidenceJournal,
	RepositoryWorkEvidenceScope,
} from "./objective-execution/repository-mutation-observer.ts";
import type { DeliveryState, SessionOperatorProjection } from "./operator-projection/session-operator-projection.ts";
import type { AdaptationProjection } from "./operator-projection/types.ts";
import type { PromptSubmissionController } from "./prompt-submission-controller.ts";
import type { PromptTemplate } from "./prompt-templates.ts";
import { effectiveAccountKey } from "./provider-admission/account-key.ts";
import { engageEmergencyStop, liftEmergencyStop } from "./provider-admission/emergency-stop.ts";
import { buildProviderLoadView, type ProviderLoadView } from "./provider-admission/load-view.ts";
import type { RestoredUsageWait } from "./provider-admission/usage-reset-resume.ts";
import type { QueuedInputPersistenceController } from "./queued-input-persistence-controller.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import type { SessionCacheController } from "./session-cache-controller.ts";
import type { SessionEdgeIntentController } from "./session-edge-intent-controller.ts";
import type { SessionUnsettledLadderController } from "./session-unsettled-ladder-controller.ts";
import type { SessionRuntimeBuilder } from "./session-wiring-core.ts";
import type { TaskStepsState } from "./tasks/task-state.ts";
import { checkedExtensionMessage } from "./turn-origin.ts";

export type { ExternalCapabilityAcquisitionGate } from "./acquisition/external-capability-acquisition-gate.ts";
export * from "./agent-session-contracts.ts";
export type { DurableOwnerRuleStore } from "./project-rules/durable-owner-rules.ts";
export type { SessionProjectRules } from "./project-rules/session-project-rules.ts";
export type { WorkerSupervisionCoordinator } from "./supervision/worker-supervision-coordinator.ts";
export type { ToolProbeReport, ToolProbeResult, ToolProbeVerdict } from "./tool-protocol-controller.ts";
export type {
	ExtensionBindingController,
	GoalSessionController,
	HumanInputController,
	PromptSubmissionController,
	QueuedInputPersistenceController,
	SessionCacheController,
	SessionEdgeIntentController,
	SessionOperatorProjection,
	SessionSemanticPlaneController,
	SessionUnsettledLadderController,
};

/** Thin public coordinator facade over the concrete session wiring and lifecycle chain. */
export class AgentSession extends AgentSessionDelegationFacade {
	get credentialExposureBoundary(): SessionRuntimeBuilder["credentialExposureBoundary"] {
		return this._runtimeBuilder.credentialExposureBoundary;
	}

	/** Owner control-plane access for the native /secrets TUI. Never exposed as an agent tool. */
	get credentialManager(): SessionRuntimeBuilder["credentialManager"] {
		return this._runtimeBuilder.credentialManager;
	}

	canReuseAccountIdentity(): boolean {
		return this._modelAccess.canReuseAccountIdentity();
	}

	/** Reconcile both session-owned model views after an interactive credential change. */
	async refreshModelsAfterAuthChange(provider: string): Promise<void> {
		this._modelRegistry.refresh();
		await this._accountModels.refreshAfterAuthChange(provider);
	}

	/** Account-advertised speed tiers and default tier with bundled capabilities before discovery. */
	getFastModeCatalog(model: Model<Api>) {
		return this._accountModels.speedCatalog(model);
	}

	daybreak(action: DaybreakAction) {
		if (!this._caps.liveOwnerTurns) return Promise.resolve(undefined);
		return sessionDaybreak(
			this.sessionManager,
			this._accountModels,
			() => (this._disposed ? undefined : this.model),
			action,
		);
	}

	/** Records adaptive work in flight so the projection can report the ADAPT phase truthfully. */
	setAdaptationProjection(adaptation: AdaptationProjection | undefined): void {
		const previous = this._adaptationProjection;
		this._adaptationProjection = adaptation;
		if (adaptation) {
			const firstSight = adaptation.label !== previous?.label;
			const activated = adaptation.state === "active" && previous?.state !== "active";
			if (adaptation.kind === "capability" && (firstSight || activated)) {
				this._operatorProjection.eventBridge.recordCapabilityMilestone(
					adaptation.label,
					adaptation.state === "active" ? "activated" : "synthesized",
				);
			} else if (adaptation.kind === "specialist" && firstSight) {
				this._operatorProjection.eventBridge.recordSpecialistMilestone(adaptation.label, "created");
			}
		}
		this._operatorProjection.refresh();
	}

	setDeliveryState(state: DeliveryState): void {
		this._setDeliveryState(state);
	}

	setOperatorBlocker(blocker: string | undefined): void {
		this._operatorBlocker = blocker;
		this._operatorProjection.refresh();
	}

	get systemOneWorkerControl() {
		return this._getSystemOneWorkerControl();
	}

	async reloadExtension(extensionPath: string): Promise<void> {
		await this._cache.liveReload.requestExactRuntime(extensionPath, () =>
			this._runtimeBuilder.reloadExtension(extensionPath),
		);
		this._notifyExtensionsChanged();
	}

	attachAdaptiveRuntime(stack: SessionAdaptiveRuntimeStack): void {
		attachSessionAdaptiveRuntime(
			{
				cwd: this._cwd,
				sessionManager: this.sessionManager,
				settingsManager: this.settingsManager,
				modelRouter: this._modelRouter,
				getSteeringPlane: () => this._semanticPlane.steeringPlane,
				setSteeringPlane: (plane) => {
					this._semanticPlane.steeringPlane = plane;
				},
				bindSemanticObserver: (plane) => this._semanticPlane.bindSemanticObserver(plane),
				getExecutionCharter: () => this._executionCharter,
				setExecutionCharter: (charter) => {
					this._executionCharter = charter;
				},
				mutationLedger: this._mutationLedger,
				getSemanticDecisionEngine: () => this._semanticDecisionEngine(),
				getEdgeGrants: () => this.getEdgeGrants(),
				emit: (event: AgentSessionEvent) => this._emit(event),
				setAcquisitionGate: (gate) => {
					this._acquisitionGate = gate;
				},
				setAdaptiveReadiness: (readiness) => {
					this._adaptiveReadiness = readiness;
				},
				setObjectiveExecutionController: (controller) => {
					this._objectiveExecutionController = controller;
				},
				setOperatorBlocker: (blocker) => this.setOperatorBlocker(blocker),
				getOperatorBlocker: () => this._operatorBlocker,
				getDecisionLedger: () => this.getDecisionLedger(),
				backgroundLanes: this._backgroundLanes,
				goals: this._goals,
				chooseObjectiveExecutor: (route, candidate) => this._cache.chooseObjectiveExecutor(route, candidate),
				retrieveForObjective: (route, signal, submitted) =>
					this._cache.retrieveForObjective(route, signal, submitted),
				waitForObjectiveWorkers: (context, signal) => this._workState.waitForObjectiveWorkers(context, signal),
				workerSupervision: this._workerSupervision,
				objectiveMutationId: () => this.objectiveMutationId(),
				repositoryObserver: this._repositoryObserver,
				runtimeBuilder: this._runtimeBuilder,
				getGoalStateSnapshot: () => this.getGoalStateSnapshot(),
				saveGoalStateSnapshot: (state, expected) => this.saveGoalStateSnapshot(state, expected),
				getLocalCommitBranch: () => this.localCommitBranch(),
				getRuleAuthority: () => this._edgeIntent.ruleAuthority,
				deployAdapters: this._deployAdapters,
				getSystemOneController: () => this._semanticPlane.controller,
				getExecutionLoopMode: () => this._executionLoopMode,
				setAdaptationProjection: (adaptation) => this.setAdaptationProjection(adaptation),
			},
			stack,
		);
	}

	/** Immediate notifications apply to the current account. Async redemptions must supply the captured key. */
	noteSubscriptionUsageReset(provider: string, expectedAccountKey?: string): void {
		const accountKey = effectiveAccountKey(this._modelRegistry.authStorage, provider, this._modelRegistry);
		if (expectedAccountKey !== undefined && expectedAccountKey !== accountKey) return;
		this._foregroundRecovery.clearProviderExhaustion(provider);
		this._providerLimitStore.clear(accountKey, ["usage_window", "rate_limit"]);
		this._usageReset.noteUsageReset(provider, accountKey);
	}

	/** Owner-screen confirmation; absent when no host UI is bound. */
	get ownerConfirm(): ExtensionUIContext["confirm"] | undefined {
		const runner = this._extensionRunner;
		if (!runner.hasUI()) return undefined;
		const ui = runner.getUIContext();
		return (title, message, options) => ui.confirm(title, message, options);
	}

	getContextCompositionReport(): ContextCompositionReport {
		return buildSessionContextCompositionReport({
			agent: this.agent,
			model: this.model,
			systemPrompt: this.systemPrompt,
			unboundToolGrantWarnings: this._unboundToolGrantWarnings,
			skillVault: this._skillVault,
			resourceLoader: this._resourceLoader,
			profileFilter: this._profileFilter,
			settingsManager: this.settingsManager,
			applyContextGc: (rawMessages, writePayloads, sentPrefixCount) =>
				this._pipeline.applyContextGc(rawMessages, writePayloads, sentPrefixCount),
			getContextUsage: () => this.getContextUsage(),
			getPromptEnforcementReport: () => this.getPromptEnforcementReport(),
			getContextCurationStatus: () => this.getContextCurationStatus(),
			getSpawnedUsage: () => this.getSpawnedUsage(),
			continuousChat: () => ({
				wire: this._caps.ownsHistory ? this._memory.continuousChatWire() : undefined,
				host: this._memory.continuousChatHost(),
			}),
			getMemoryPromptInclusionReport: () => this.getMemoryPromptInclusionReport(),
			getCurrentForegroundEnvelope: () => this._currentForegroundEnvelope,
			buildForegroundEnvelopeFromState: () => this._buildForegroundEnvelopeFromState(),
		});
	}

	formatContextCompositionDashboard(): string {
		return formatContextCompositionDashboard(this.getContextCompositionReport());
	}

	observeHarnessNoticeOrWarn(...args: Parameters<HarnessNoticeController["observeOrWarn"]>): boolean {
		return this._harnessNotices.observeOrWarn(...args);
	}

	subscribe(listener: AgentSessionEventListener, options?: { publishesMessageEdits: true }): () => void {
		if (!options?.publishesMessageEdits) this._hasMutableEventListeners = true;
		this._eventListeners = [...this._eventListeners, listener];
		this._foregroundLifecycle.emitPendingWarnings((message) => this._emit({ type: "warning", message }));
		return () => {
			const index = this._eventListeners.indexOf(listener);
			if (index !== -1) this._eventListeners = this._eventListeners.toSpliced(index, 1);
		};
	}

	onExtensionsChanged(cb: () => void): () => void {
		this._extensionsChangedListeners.push(cb);
		return () => {
			const index = this._extensionsChangedListeners.indexOf(cb);
			if (index !== -1) this._extensionsChangedListeners.splice(index, 1);
		};
	}

	get state(): AgentState {
		return this.agent.state;
	}

	get isPreparingSubmission(): boolean {
		return (
			this._promptSubmission.isPreparingSubmission ||
			(!this.isStreaming && this._foregroundRecovery.getCurrentSubmissionEpoch() !== undefined)
		);
	}

	get retryAttempt(): number {
		return this._foregroundRecovery.attempt;
	}

	get taskCwd(): string {
		return this._runtimeBuilder.taskCwd;
	}

	getAllTools() {
		return this._runtimeBuilder.getAllTools();
	}

	getToolDefinition(name: string) {
		return this._runtimeBuilder.getToolDefinition(name);
	}

	getPeerReviewController() {
		return this._runtimeBuilder.getPeerReviewController();
	}

	get nativeActivity() {
		return {
			foreground: this._foregroundRecovery,
			isSettled: () => this._workState.isSettled(),
			subscribeActivity: (listener: () => void) => this._workState.subscribeActivity(listener),
		};
	}

	get isCompacting(): boolean {
		return this._compaction.isRunning() || this._treeNavigator.isRunning();
	}

	get messages(): AgentMessage[] {
		return this.agent.state.messages;
	}

	get steeringMode(): "all" | "one-at-a-time" {
		return this.agent.steeringMode;
	}

	get followUpMode(): "all" | "one-at-a-time" {
		return this.agent.followUpMode;
	}

	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	getForegroundActivity(): { sessionId: string; epoch?: number; busy: boolean } {
		return this._foregroundRecovery.getActivitySnapshot(this.sessionManager.getSessionId());
	}

	checkOrphanedObjectiveWatchdog(): boolean {
		return this._workState.checkOrphanedObjectiveWatchdog();
	}

	subscribeForegroundActivity(listener: () => void): () => void {
		return this._foregroundRecovery.subscribeActivity(listener);
	}

	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	get scopedModels() {
		return this._modelScope.cycling ?? [];
	}

	setScopedModels(
		scopedModels: Array<{ model: Model<Api>; thinkingLevel?: import("../kernel/types.ts").ThinkingLevel }>,
	): void {
		this._modelScope.cycling = scopedModels;
	}

	setRouterPool(pool: RouterPoolState | undefined): void {
		this._modelScope.router = pool;
	}

	get modelScope(): Pick<SessionModelScope, "selection" | "apply"> {
		return this._modelScope;
	}

	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this._resourceLoader.getActivePrompts();
	}

	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	getLocalRuntime(baseUrl?: string) {
		return this._localRuntimeController.getLocalRuntime(baseUrl);
	}

	getTransformersRuntime(modelId: string, baseUrl?: string) {
		return this._localRuntimeController.getTransformersRuntime(modelId, baseUrl);
	}

	getPrismLlamaCppRuntime() {
		return this._localRuntimeController.getPrismLlamaCppRuntime();
	}

	getModelRouterStatus(formatLabel?: (label: string) => string): string {
		return this._modelRouter.getStatus(formatLabel);
	}

	override prompt(text: string, options?: PromptOptions): ReturnType<PromptSubmissionController["prompt"]> {
		return super.prompt(text, options);
	}

	override bindExtensions(bindings: ExtensionBindings): ReturnType<ExtensionBindingController["bindExtensions"]> {
		return super.bindExtensions(bindings);
	}

	restoreGoalRuntimeAfterResume(): { readonly resumed: boolean; readonly usageWait?: RestoredUsageWait } {
		const usageWait = this._usageReset.restoreWait(this.getGoalStateSnapshot());
		return {
			resumed: !usageWait?.goal && this._goals.restoreAfterResume(this.settingsManager.getAutonomySettings()),
			...(usageWait ? { usageWait } : {}),
		};
	}

	saveTaskStepsStateSnapshot(state: TaskStepsState): string {
		return this._saveTaskStepsStateSnapshot(state);
	}

	recordAcceptedWorkerEvidence(): void {
		this._recordAcceptedWorkerEvidence();
	}

	getProviderLoadView(): ProviderLoadView {
		return buildProviderLoadView({
			agentDir: this._agentDir,
			ledger: this._providerAdmissionLedger,
			limits: this._providerLimitStore,
			configuredLimits: this.settingsManager.getProviderAdmissionSettings().limits,
		});
	}

	setEmergencyStop(engaged: boolean, reason?: string): boolean {
		if (engaged) {
			engageEmergencyStop(this._agentDir, reason);
			return true;
		}
		return liftEmergencyStop(this._agentDir);
	}

	get cwd(): string {
		return this._cwd;
	}

	applyAutoLearnProposals(
		set: AutoLearnProposalSet,
		runId: string,
		options: { reviewedSkillComparison?: boolean } = {},
	) {
		return decideAutoLearnProposals(
			set,
			runId,
			createSessionAutoLearnPorts(
				this,
				this.settingsManager,
				this._agentDir,
				this._cwd,
				this._reflection,
				() => this._semanticPlane.recordingSemanticEngine(),
				options.reviewedSkillComparison === true,
			),
		);
	}

	createReplacedSessionContext(extensionPath?: string): ReplacedSessionContext {
		const context = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this._extensionRunner.createCommandContext(extensionPath)),
		) as ReplacedSessionContext;
		context.sendMessage = (message, options) => this.sendCustomMessage(checkedExtensionMessage(message), options);
		context.sendUserMessage = (content, options) => this.sendUserMessage(content, options);
		return context;
	}

	hasExtensionHandlers(eventType: string): boolean {
		return this._extensionRunner.hasHandlers(eventType);
	}

	setWorkEvidenceJournal(journal: RepositoryWorkEvidenceJournal): void {
		this._repositoryObserver.setWorkEvidenceJournal(journal);
	}

	recoverGoalWorkEvidence(): Promise<void> {
		return this._repositoryObserver.recoverWorkEvidence(this.objectiveMutationId());
	}

	getGoalWorkEvidence(): readonly RepositoryWorkEvidenceScope[] {
		return this._repositoryObserver.getWorkEvidence(this.objectiveMutationId());
	}
}
