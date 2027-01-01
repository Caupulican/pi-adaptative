/** Thin query, snapshot, and delegation facade base class for {@link AgentSession}. Houses pass-through getters and delegators (semantic plane, routing preview, curation, verification, edge policy, context diagnostics, analytics, snapshots, lanes, and persistent bots/teams) with zero L4→L5/L6 imports so `agent-session.ts` stays focused on lifecycle wiring. */

import type { Api, Model, Usage } from "@caupulican/pi-ai";
import type { EvidenceBundle, LearningDecision, WorkerClaim, WorkerRequest } from "../kernel/autonomy-contracts.ts";
import { type CapabilityTierPolicy, capabilityTierPolicy, resolveCapabilityTier } from "../kernel/capability-tier.ts";
import type { CostGuardDecision, CostGuardSettings } from "../kernel/cost-guard.ts";
import type { AgentMessage } from "../kernel/index.ts";
import { messageRevision } from "../kernel/message-revision.ts";
import {
	VERIFICATION_DISMISSAL_CUSTOM_TYPE,
	type VerificationObligationView,
} from "../kernel/verification-obligations.ts";
import type { ExternalCapabilityAcquisitionGate } from "./acquisition/external-capability-acquisition-gate.ts";
import type { AdaptiveRuntimeReadiness } from "./adaptive/adaptive-runtime-readiness.ts";
import { createGoalProofWrites } from "./agent-session-composition.ts";
import type {
	GoalContinuationLoopOptions,
	GoalContinuationLoopResult,
	GoalContinuationOnceOptions,
	GoalContinuationOnceResult,
	SessionStats,
	WorkerDelegationRunOutcome,
} from "./agent-session-contracts.ts";
import { AgentSessionEvents } from "./agent-session-events.ts";
import { AgentSessionMessageDelivery } from "./agent-session-message-delivery.ts";
import type { MeteredMoveGate } from "./agent-session-model-access.ts";
import { AgentSessionModelAccess } from "./agent-session-model-access.ts";
import { AgentSessionToolActivation } from "./agent-session-tool-activation.ts";
import { AgentSessionWorkState } from "./agent-session-work-state.ts";
import type { EdgeClass, EdgeGrantView } from "./autonomy/edge-policy.ts";
import type { ExecutionCharter } from "./autonomy/execution-charter.ts";
import type { LaneRecord } from "./autonomy/lane-tracker.ts";
import type { AutonomyDiagnosticSnapshot, AutonomyStatusSnapshot, GateOutcomeHistoryEntry } from "./autonomy/status.ts";
import type { BackgroundLaneController, SessionChannelsView } from "./background-lane-controller.ts";
import { recordedCompactionUsd } from "./compaction/compaction-spend.ts";
import type {
	SelfCompactionHandoff,
	SelfCompactionInfo,
	SelfCompactionNowOutcome,
	SelfCompactionView,
} from "./compaction/self-compaction-controller.ts";
import type { CurationTelemetrySnapshot } from "./context/brain-curator.ts";
import type { ContextAuditReport } from "./context/context-audit.ts";
import type { ContextGcReport } from "./context/context-gc.ts";
import type { ContextProjection } from "./context/context-projection.ts";
import type { PromptEnforcementReport } from "./context/context-prompt-enforcement.ts";
import type { PromptPolicyGcCorrelationReport, PromptPolicyShadowReport } from "./context/context-prompt-policy.ts";
import type { MemoryPromptInclusionReport, TranscriptHistoryStatus } from "./context/memory-diagnostics.ts";
import type { MemoryRetrievalReport } from "./context/memory-retrieval.ts";
import type { PathAliasTable } from "./context/path-alias-table.ts";
import type { ContextPipeline } from "./context-pipeline.ts";
import type { SessionCostSummary, SessionTaskAndModelSummary } from "./cost/cost-summary.ts";
import type { DailyUsageTotals } from "./cost/daily-usage.ts";
import type { SpawnedUsageTotals } from "./cost/usage-records.ts";
import type { ManagedLaneView } from "./delegation/managed-lane-views.ts";
import type {
	PersistentBotRecord,
	PersistentBotView,
	PersistentTeamRecord,
	UpsertPersistentBotInput,
	UpsertPersistentTeamInput,
} from "./delegation/persistent-bot-team-store.ts";
import { appendWorkerClaimSnapshot, getWorkerClaimSnapshots } from "./delegation/session-worker-claim.ts";
import type { WorkerDelegationRequest } from "./delegation/worker-delegation-request.ts";
import {
	controlOperatorWorker,
	inspectOperatorWorker,
	type WorkerOperatorCommand,
	type WorkerOperatorTarget,
} from "./delegation/worker-operator.ts";
import type { ContextUsage } from "./extensions/index.ts";
import type { ChannelProvider, JobSchedulerProvider } from "./gateways/channel-provider.ts";
import type { GoalStateRevision } from "./goals/goal-lifecycle.ts";
import type { GoalRuntimeSnapshot, GoalRuntimeSnapshotSettings } from "./goals/goal-runtime-snapshot.ts";
import type { GoalState } from "./goals/goal-state.ts";
import { ownerSpecifiedRequirementCheck } from "./goals/session-goal-evidence.ts";
import type { LearningAuditRecord } from "./learning/learning-audit.ts";
import { appendLearningDecisionSnapshot, getLearningDecisionSnapshots } from "./learning/session-learning-decision.ts";
import type { CurationProposals } from "./learning/skill-curator.ts";
import type { MemoryOperatorPort } from "./memory-controller.ts";
import type { AdvisorPoolOptions, RouterCandidatePool } from "./model-router/candidate-pool.ts";
import type { ModelPoolPolicy } from "./model-router/owner-model-policy.ts";
import type { LiveRoutePreview, RoutePreview } from "./model-router/route-preview.ts";
import type { ForegroundRouteSnapshot } from "./model-router-controller.ts";
import type { ModelToolProbe } from "./models/adaptation-store.ts";
import type { StoredFitnessReport } from "./models/fitness-store.ts";
import {
	configuredModelCapabilityProfile,
	evaluateLaneWorkerModelRefusal,
	type LaneWorkerRefusal,
	type ModelCapabilityProfile,
} from "./models/model-capability.ts";
import { formatModelRef } from "./models/model-identity.ts";
import type { ModelRegistry } from "./models/model-registry.ts";
import { resolveLaunchedChildModel } from "./models/model-resolver.ts";
import type { ExecutionLoopMode, ObjectiveExecutionController } from "./objective-execution/index.ts";
import type { TrustedDeployAdapter } from "./objective-execution/release-delivery.ts";
import type { DecisionLedgerStore } from "./operator-projection/decision-ledger-store.ts";
import type { SessionOperatorProjection } from "./operator-projection/session-operator-projection.ts";
import type { EdgeGrantDetails } from "./orchestration/agent-session-edge.ts";
import { appendPipelineRunSnapshot, getLatestPipelineRunSnapshot, type PipelineRun } from "./pipelines/index.ts";
import type { OwnerRulePolicy } from "./project-rules/durable-owner-rules.ts";
import type { SessionProjectRules } from "./project-rules/session-project-rules.ts";
import type { RuleRepairWork } from "./project-rules/types.ts";
import type { ReflectionController } from "./reflection-controller.ts";
import type { ModelFitnessReport } from "./research/model-fitness.ts";
import {
	appendEvidenceBundleSnapshot,
	getEvidenceBundleSnapshots,
	getLatestEvidenceBundleSnapshot,
} from "./research/session-evidence-bundle.ts";
import type { DurableUsageReading, SessionAnalytics, SpawnedUsageOptions } from "./session-analytics.ts";
import { SessionLifecycleOps } from "./session-lifecycle-ops.ts";
import type { SettingsScope } from "./settings/settings-schema.ts";
import type { SkillVaultController } from "./skill-vault.ts";
import type { SystemOneSteeringPlane } from "./steering/system-one-steering-plane.ts";
import { getActiveSessionBranchEntries } from "./storage/session-snapshot.ts";
import type { WorkerSupervisionCoordinator } from "./supervision/worker-supervision-coordinator.ts";
import type { SystemOneController } from "./system-one/controller.ts";
import type { SemanticUncertaintyPort } from "./system-one/semantic-doubts.ts";
import type { SemanticEvaluationRecord } from "./system-one/semantic-evaluation-ledger.ts";
import type { SemanticPlaneHealth } from "./system-one/semantic-plane-health.ts";
import type { SemanticVerificationObligationView } from "./system-one/verification-obligations.ts";
import { getLatestTaskStepsStateSnapshot } from "./tasks/session-task-state.ts";
import type { TaskStepsState } from "./tasks/task-state.ts";
import type { ToolProbeReport } from "./tool-protocol-controller.ts";
import { formatToolSelectionReport } from "./tool-selection/tool-selection-controller.ts";

/** Concrete delegation facade carrying read/query/delegation surfaces for `AgentSession`. */
export abstract class AgentSessionDelegationFacade extends SessionLifecycleOps {
	protected override _initCoordinatorSlices(): void {
		this._goalProof = createGoalProofWrites({
			requirementCheckSession: () => this._runtimeBuilder,
			coverageEngine: () => this._semanticPlane.semanticDecisionEngine(),
			isCheckCoverageEstablished: (req) =>
				ownerSpecifiedRequirementCheck(this.sessionManager, this._goals.getState(), req),
			getGoalState: () => this._goals.getState(),
			getSessionManager: () => this.sessionManager,
			saveGoalState: (state, expected) => this._goals.saveState(state, expected),
			getTaskRuntimeSnapshot: () => this._backgroundLanes.getTaskRuntimeSnapshot(),
			getWorkerClaimSnapshots: () => getWorkerClaimSnapshots(getActiveSessionBranchEntries(this.sessionManager)),
			warn: (message) => this._emit({ type: "warning", message }),
		});
		this._agentHookPorts = {
			cache: () => this._cache,
			costGuard: () => this._costGuard,
			hostTurnReasoning: () => this.hostTurnReasoning,
			sessionId: () => this.sessionManager.getSessionId(),
			toolProtocol: () => this._toolProtocol,
			toolSelection: () => this._toolSelection,
			toolRecoveryLogger: () => this._toolRecoveryLogger,
		};
		this._agentEvents = new AgentSessionEvents({
			agent: () => this.agent,
			cwd: () => this._cwd,
			sessionManager: () => this.sessionManager,
			runtimeUpdates: () => this.runtimeUpdates,
			model: () => this.agent.state.model,
			pendingQueue: () => this._pendingQueue,
			goals: () => this._goals,
			skillVault: () => this._skillVault,
			toolRecoveryLogger: () => this._toolRecoveryLogger,
			modelRouter: () => this._modelRouter,
			compaction: () => this._compaction,
			terminalHandoffs: () => this._terminalHandoffs,
			foregroundLifecycle: () => this._foregroundLifecycle,
			durableCustomMessageTurns: () => this._durableCustomMessageTurns,
			memory: () => this._memory,
			reflection: () => this._reflection,
			pipeline: () => this._pipeline,
			foregroundRecovery: () => this._foregroundRecovery,
			toolSelection: () => this._toolSelection,
			deliveryToolCalls: () => this._deliveryToolCalls,
			earlyDisplayedUserMessages: () => this._earlyDisplayedUserMessages,
			closingConsumerReleased: () => this._closingConsumerReleased,
			disposed: () => this._disposed,
			extensionRunner: () => this._extensionRunner,
			isClosingRuntimeWaitOnly: () => this._closingRuntimeWaitOnly,
			getListeners: () => this._eventListeners,
			holdUnlistenedWarning: (m) => this._foregroundLifecycle.hold(m),
			holdUnpersistedInput: (m) => this._pendingQueue.holdUnpersisted(m, () => this._emitQueueUpdate()),
			emitQueueUpdate: () => this._emitQueueUpdate(),
			setDeliveryState: (s) => this._setDeliveryState(s),
			refreshForegroundEnvelope: () => this._refreshForegroundEnvelope(),
			recordCacheObservation: (m) => this._cache.recordObservation(m),
			autoWatches: () => this._backgroundLanes.ownWatches().auto(),
		});
		this._modelAccess = new AgentSessionModelAccess({
			foregroundRecovery: () => this._foregroundRecovery,
			accountModels: () => this._accountModels,
			modelRegistry: () => this._modelRegistry,
			modelRouter: () => this._modelRouter,
			sessionManager: () => this.sessionManager,
			agent: () => this.agent,
			model: () => this.agent.state.model,
			emit: (e) => this._emit(e),
			switchSessionModel: (m, o) => this._switchSessionModel(m, o),
			extensionRunner: () => this._extensionRunner,
		});
		this._toolActivation = new AgentSessionToolActivation({
			runtimeAdmission: () => this._runtimeAdmission,
			ownsHistory: () => this._caps.ownsHistory,
			getModelCapabilityProfile: () => this._getModelCapabilityProfile(),
			model: () => this.agent.state.model,
			runtimeBuilder: () => this._runtimeBuilder,
			agent: () => this.agent,
			pipeline: () => this._pipeline,
			pathAliasWrappedTools: () => this._pathAliasWrappedTools,
			cwd: () => this._cwd,
			systemPromptBuilder: () => this._systemPromptBuilder,
			backgroundLanes: () => this._backgroundLanes,
			goals: () => this._goals,
			checkContextWindowUsageWarning: () => this._compaction.checkContextWindowUsageWarning(),
			setBaseSystemPrompt: this.setBaseSystemPrompt,
			setRequestedActiveToolNames: (n) => {
				this._requestedActiveToolNames = n;
			},
		});
		this._messageDelivery = new AgentSessionMessageDelivery({
			runtimeAdmission: () => this._runtimeAdmission,
			foregroundRecovery: () => this._foregroundRecovery,
			foregroundLifecycle: () => this._foregroundLifecycle,
			queueSessionMutation: this.queueMutation,
			agent: () => this.agent,
			pendingNextTurnMessages: () => this._pendingNextTurnMessages,
			getSessionWorkState: () => this._workState.getSessionWorkState(),
			sendCustomMessage: (m, o) => this._messageDelivery.deliverCustomMessageWithLease(m, o),
			emit: (e) => this._emit(e),
			promptWithRuntimeLease: (t, o, l) => this._promptWithRuntimeLease(t, o, l),
		});
		this._workState = new AgentSessionWorkState({
			getForegroundActivity: () => this._foregroundRecovery.getActivitySnapshot(this.sessionManager.getSessionId()),
			deliverablePendingMessageCount: () => this._pendingQueue.deliverableCount,
			emitSettled: () => this._extensionRunner.emit({ type: "agent_settled" }),
			warn: (m) => this._emit({ type: "warning", message: m }),
			backgroundLanes: () => this._backgroundLanes,
			backgroundToolTasks: () => this._backgroundToolTasks,
			hasPendingIdleContinuation: () => this._hasPendingIdleContinuation(),
			getGoalStateSnapshot: () => this._goals.getState(),
			isProactiveAngleActive: this._proactiveAngleWakePolicy.isActive,
			isStreaming: () => this.agent.state.isStreaming,
			isCompacting: () => this._compaction.isRunning() || this._treeNavigator.isRunning(),
			isRetrying: () => this._foregroundRecovery.isRetrying,
			foregroundRecovery: () => this._foregroundRecovery,
			semanticPlane: () => this._semanticPlane,
			sessionManager: () => this.sessionManager,
			findLastAssistantMessage: () => this._findLastAssistantMessage(),
			goals: () => this._goals,
			isDisposed: () => this._disposed,
		});
	}
	/** System One semantic control plane controller, if active for this session. */
	get systemOneEnabled(): boolean {
		return this._semanticPlane.enabled;
	}
	get systemOneController(): SystemOneController | undefined {
		return this._semanticPlane.controller;
	}
	/** Execution loop mode for this session. */
	get executionLoopMode(): ExecutionLoopMode | undefined {
		return this._executionLoopMode;
	}
	/** Objective execution controller, if active for this session. */
	get objectiveExecutionController(): ObjectiveExecutionController | undefined {
		return this._objectiveExecutionController;
	}
	/** Operator or trusted plugin registration. Repository scripts are not adapters. */
	registerTrustedDeployAdapter(adapter: TrustedDeployAdapter): void {
		this._deployAdapters.register(adapter);
	}
	/** System One steering plane driving semantic validation and certification. */
	get steeringPlane(): SystemOneSteeringPlane | undefined {
		return this._semanticPlane.steeringPlane;
	}
	/** Diagnostic readiness gate for adaptive runtime components. */
	get adaptiveReadiness(): AdaptiveRuntimeReadiness | undefined {
		return this._adaptiveReadiness;
	}
	/** Lazy ledger access and unavailable fallback are owned by the semantic plane. */
	getDecisionLedger(): DecisionLedgerStore | undefined {
		return this._semanticPlane.getDecisionLedger();
	}
	getDecisionLedgerFailure(): string | undefined {
		return this._semanticPlane.getDecisionLedgerFailure();
	}
	/** Recent Jev evaluations: what was judged, when, and what it decided. */
	getSemanticEvaluations(): readonly SemanticEvaluationRecord[] {
		return this._semanticPlane.getSemanticEvaluations();
	}
	/** Subscribes to settled Jev evaluations (the Execution pane's Jev previews). */
	onSemanticEvaluation(listener: (record: SemanticEvaluationRecord) => void): () => void {
		return this._semanticPlane.onSemanticEvaluation(listener);
	}
	/** Observed health of this session's semantic plane. */
	getSemanticPlaneHealth(): SemanticPlaneHealth {
		return this._semanticPlane.getSemanticPlaneHealth();
	}
	/** Live semantic uncertainty decisions, scoped to this root session by the health recorder. */
	getSemanticUncertainties(): SemanticUncertaintyPort {
		return this._semanticPlane.getSemanticUncertainties();
	}
	/** Live foreground routing truth (root vs active model, route source) for the operator POV. */
	getForegroundRouteSnapshot(): ForegroundRouteSnapshot {
		return this._modelRouter.getForegroundRouteSnapshot();
	}
	/** The configured scope intersected with live router eligibility. */
	getRouterCandidatePool(selectedAdvisorRef?: string, options?: AdvisorPoolOptions): RouterCandidatePool {
		return this._getRouterCandidatePool(selectedAdvisorRef, options);
	}
	/** The persisted `/toolprobe` record for a model, or undefined when never probed. */
	getToolProbeRecord(model: Model<Api>): ModelToolProbe | undefined {
		return this._toolProtocol.getToolProbe(model);
	}
	/** Deterministic route preview for an example task: no provider call, no session mutation. */
	previewRoute(prompt: string): RoutePreview {
		return this._modelRouter.previewRoute(prompt);
	}
	/** Live route preview (judge/H-MoE may run) on explicit operator request; no session mutation. */
	previewRouteLive(prompt: string): Promise<LiveRoutePreview> {
		return this._modelRouter.previewRouteLive(prompt);
	}
	/** The live operator projection owned by this session. */
	get operatorProjection(): SessionOperatorProjection {
		return this._operatorProjection;
	}
	/** The session's compiled ExecutionCharter, once the adaptive runtime bound one. */
	get executionCharter(): ExecutionCharter | undefined {
		return this._executionCharter;
	}
	/** External-acquisition gate bound to the real execution boundary. */
	get acquisitionGate(): ExternalCapabilityAcquisitionGate | undefined {
		return this._acquisitionGate;
	}
	/** Live worker supervision bound to the real worker lifecycle. */
	get workerSupervision(): WorkerSupervisionCoordinator {
		return this._workerSupervision;
	}
	/** Root semantic project rules: mutation acceptance, task postflight and completion. */
	get projectRules(): SessionProjectRules {
		return this._projectRules;
	}
	/** Durable RepairWork queued by a blocking project-rule violation. */
	getQueuedRuleRepairWork(): readonly RuleRepairWork[] {
		return this._projectRules.getQueuedRepairWork();
	}
	/** Durable owner development rules in force for this project. */
	getOwnerRulePolicies(): readonly OwnerRulePolicy[] {
		return this._ownerRules.list();
	}
	/** The owner rules block every worker, specialist and capability-builder mission carries. */
	renderOwnerRulesForMission(): string {
		return this._edgeIntent.renderOwnerRulesForMission();
	}
	/** Branch bound by a local-commit classification, or undefined when that rule is off. */
	localCommitBranch(): string | undefined {
		return this._edgeIntent.localCommitBranch();
	}
	/** Skill vault controller managing active and cached skills. */
	get skillVault(): SkillVaultController {
		return this._skillVault;
	}
	/** Background lane controller managing worker and research lanes. */
	get backgroundLanes(): BackgroundLaneController {
		return this._backgroundLanes;
	}
	/** Latest cost-guard decision (for the host footer/UI to surface a warning). Undefined if disabled. */
	getLastCostGuardDecision(): CostGuardDecision | undefined {
		return this._costGuard.getLastDecision();
	}
	/** Apply an explicit guard choice and invalidate all prior decision/envelope projections immediately. */
	setCostGuardSettings(settings: CostGuardSettings, scope: SettingsScope = "global"): void {
		this._runtimeAdmission.mutateResources("cost guard settings", () => {
			this.settingsManager.setCostGuardSettings(settings, scope);
			this._costGuard.invalidateDecision();
			if (this._currentForegroundEnvelope) this._refreshForegroundEnvelope();
		});
	}
	/** Skill curator (#32): PROPOSE (never auto-apply) archival of stale reflection-promoted skills and consolidation of overlapping ones. The host surfaces these (e.g. a `/curate` command) for approval. */
	proposeSkillCuration(options?: { staleDays?: number; overlapThreshold?: number }): CurationProposals {
		return this._skillCurator.proposeCuration(Date.now(), options);
	}
	/** Session-start auto-curation (#32, default ON): archive stale reflection-promoted skills in one locked batch and return the names archived so the host can ANNOUNCE it (never silent). Only where the session curates the owner's skills and `curator.autoArchive` is on; restorable via `/curate restore`. */
	async runStartupSkillCuration(): Promise<string[]> {
		if (!this._caps.curatesOwnerSkills) return [];
		const settings = this.settingsManager.getCuratorSettings();
		if (!settings.autoArchive) return [];
		return this._skillCurator.autoArchiveStale(Date.now(), { staleDays: settings.staleDays });
	}
	/** Restore a previously-archived promoted skill. Returns true if moved back. */
	restorePromotedSkill(name: string): boolean {
		const restored = this._skillCurator.restoreSkill(name);
		if (restored) this._resourceLoader.refreshSkills?.();
		return restored;
	}
	getTranscriptHistoryStatus(): TranscriptHistoryStatus {
		return this._memory.getTranscriptHistoryStatus();
	}
	/** The operator's `/memory` authority: managed-file drift, history forgetting and knowledge-collection status. */
	get memoryOperator(): MemoryOperatorPort {
		return this._memory;
	}
	private obligationProjection?: {
		messages: readonly AgentMessage[];
		revision: number;
		values: VerificationObligationView[];
	};
	getVerificationObligations(): VerificationObligationView[] {
		const messages = this.agent.state.messages;
		const revision = messageRevision(messages);
		const cached = this.obligationProjection;
		if (revision !== undefined && cached?.messages === messages && cached.revision === revision)
			return cached.values.map((value) => ({ ...value }));
		const values = this._verificationTracker().getActiveObligations();
		this.obligationProjection = revision === undefined ? undefined : { messages, revision, values };
		return values.map((value) => ({ ...value }));
	}
	/** Mandatory System One findings for projections that display them separately from advisory doubts. */
	getSemanticVerificationObligations(): readonly SemanticVerificationObligationView[] {
		return this._semanticPlane.controller?.verification.status().obligations ?? [];
	}
	/** The operator resolves obligations by their own authority (`/verify dismiss`). The record is a user-plane custom message the tracker honours; it is never a passing test, so goal evidence that needs a real receipt still needs one. Returns the ids submitted for dismissal. */
	async dismissVerificationObligations(ids: readonly string[], note?: string): Promise<string[]> {
		const details = this._verificationTracker().createDismissalDetails(ids, note);
		if (!details) return [];
		const { ids: dismissed, note: reason, overflowGeneration } = details.piVerificationDismissal;
		const label =
			overflowGeneration === undefined
				? dismissed.join(", ")
				: "overflow (lost check identities, no passing evidence)";
		await this.sendCustomMessage(
			{
				customType: VERIFICATION_DISMISSAL_CUSTOM_TYPE,
				content: `Operator requested dismissal of verification obligation${dismissed.length > 1 ? "s" : ""}: ${label}${reason ? ` — ${reason}` : ""}`,
				display: true,
				details,
			},
			{},
		);
		return [...dismissed];
	}
	getEdgeGrants(): EdgeGrantView[] {
		return this._edgeIntent.getEdgeGrants();
	}
	getTerminalEdgeGrants(): EdgeGrantView[] {
		return this._edgeIntent.getRunEdgeGrants("terminal");
	}
	/** The open semantic verification findings, for the owner's `/verification` command. */
	listVerificationFindings(): readonly SemanticVerificationObligationView[] {
		return this._semanticPlane.listVerificationFindings();
	}
	/** The owner's decision to close findings (ids, or every one) without proof; no tool reaches it. */
	waiveVerificationFindings(
		ids: readonly string[] | "all",
		note: string,
	): readonly SemanticVerificationObligationView[] {
		return this._semanticPlane.waiveVerificationFindings(ids, note);
	}
	/** The owner's current model pool policy. */
	getModelPolicy(): ModelPoolPolicy {
		return this._edgeIntent.getModelPolicy();
	}
	/** Whether the owner's model policy allows allocating this model. */
	isModelAllowed(model: Model<Api>): boolean {
		return this._edgeIntent.isModelAllowed(model);
	}
	/** Holds this session's moves to metered models to a host's gate (`MeteredMoveGate`) until the returned release. */
	holdMeteredMoves(gate: MeteredMoveGate): () => void {
		return this._modelAccess.holdMeteredMoves(gate);
	}
	grantEdge(edgeClass: EdgeClass, source: "operator" | "instructions", details: EdgeGrantDetails = {}): void {
		this._edgeIntent.grantEdge(edgeClass, source, details);
	}
	revokeEdge(edgeClass: EdgeClass): boolean {
		return this._edgeIntent.revokeEdge(edgeClass);
	}
	get automaticReflectionEnabled(): boolean {
		return this._reflection.isAutomaticReflectionEnabled();
	}
	async probeToolCalling(target?: string): Promise<ToolProbeReport> {
		return this._toolProtocol.probeToolCalling(target);
	}
	/** Read-only inspection of the context audit (delegates to {@link ContextPipeline.getContextAuditReport}). */
	getContextAuditReport(messages?: AgentMessage[]): ContextAuditReport {
		return this._pipeline.getContextAuditReport(messages);
	}
	/** Read-only latest accepted provider-context projection, or a pure preview for explicit messages. */
	getContextProjection(messages?: readonly AgentMessage[]): ContextProjection {
		return this._pipeline.getContextProjection(messages);
	}
	/** Read-only inspection of the shadow policy plan (delegates to {@link ContextPipeline.getPromptPolicyReport}). */
	getPromptPolicyReport(messages?: AgentMessage[]): PromptPolicyShadowReport {
		return this._pipeline.getPromptPolicyReport(messages);
	}
	/** Read-only inspection of the latest shadow-plan/legacy-gc correlation, for tests/debugging. */
	getPromptPolicyGcCorrelation(): PromptPolicyGcCorrelationReport {
		return this._pipeline.getPromptPolicyGcCorrelation();
	}
	/** Takes the warnings this session raised while no subscriber was attached, once. A discarded candidate has no subscriber, so its host takes them to deliver on the session that survives. */
	takeUndeliveredWarnings(): string[] {
		return this._foregroundLifecycle.drainWarnings();
	}
	/** Surface one bounded host warning to the session's subscribers (a UI shows it; it never changes the run). One raised before anyone subscribes is kept for the first subscriber. */
	emitHostWarning(message: string): void {
		this._foregroundLifecycle.warn(message);
	}
	/** The live path-alias table, for expanding aliases back to real paths on any surface a person reads (see context/path-alias-display.ts). Aliases are a wire-format token optimization; the operator always sees their own paths. */
	peekPathAliasTable(): PathAliasTable {
		return this._pipeline.peekDisplayPathAliasTable();
	}
	formatToolRepairHealthReport(): string {
		return [
			this._toolProtocol.formatRepairHealth(this._toolRecoveryLogger.getStats()),
			formatToolSelectionReport(this._toolSelection.getReport()),
			this._toolSelection.formatTimingReport(),
		].join("\n\n");
	}
	async flushToolRecoveryLogsForTests(): Promise<void> {
		await this._toolRecoveryLogger.drain();
	}
	removeToolRepairRule(model: string, mode: string): boolean {
		return this._toolProtocol.removeRepairRule(model, mode);
	}
	resetToolProtocolCalibration(model: string): boolean {
		return this._toolProtocol.resetProtocolCalibration(model);
	}
	/** Curation status for diagnostics/dashboard (delegates to {@link ContextPipeline.getContextCurationStatus}). */
	getContextCurationStatus(): {
		enabled: boolean;
		model?: string;
		telemetry: CurationTelemetrySnapshot;
		lastSkipReason?: string;
		lastPreDigestSkipReason?: string;
	} {
		return this._pipeline.getContextCurationStatus();
	}
	/** Read-only inspection of the latest prompt-enforcement report, for tests/debugging. */
	getPromptEnforcementReport(): PromptEnforcementReport {
		return this._pipeline.getPromptEnforcementReport();
	}
	/** Read-only inspection of the latest memory-retrieval report, for tests/debugging. */
	getMemoryRetrievalReport(): MemoryRetrievalReport {
		return this._memory.getMemoryRetrievalReport();
	}
	/** Read-only inspection of the latest memory-prompt-inclusion decision, for tests/debugging and context_audit. */
	getMemoryPromptInclusionReport(): MemoryPromptInclusionReport {
		return this._memory.getMemoryPromptInclusionReport();
	}
	/** Read-only inspection of the latest context-gc report (delegates to {@link ContextPipeline.getContextGcReport}). */
	getContextGcReport(messages?: AgentMessage[]): ContextGcReport {
		return this._pipeline.getContextGcReport(messages);
	}
	getSessionStats(): SessionStats {
		return this._analytics.getSessionStats();
	}
	getCumulativeUsage(): Usage {
		return this._analytics.getCumulativeUsage();
	}
	getDurableCumulativeUsage(...read: Parameters<SessionAnalytics["getDurableCumulativeUsage"]>): DurableUsageReading {
		return this._analytics.getDurableCumulativeUsage(...read);
	}
	addSpawnedUsage(usage: Usage, opts?: SpawnedUsageOptions): string | undefined {
		return this._analytics.addSpawnedUsage(usage, opts);
	}
	getSpawnedUsage(): SpawnedUsageTotals {
		return this._analytics.getSpawnedUsage();
	}
	getDailyUsageTotals(now = new Date()): DailyUsageTotals {
		return this._analytics.getDailyUsageTotals(now);
	}
	getCostSummary(now = new Date()): SessionCostSummary {
		return this._analytics.getCostSummary(now);
	}
	getTaskAndModelMetrics(nowMs = Date.now()): SessionTaskAndModelSummary {
		return this._analytics.getTaskAndModelMetrics({ nowMs });
	}
	getDailyUsageBreakdown(formatLabel?: (label: string) => string, now = new Date()): string {
		return this._analytics.getDailyUsageBreakdown(formatLabel, now);
	}
	saveGoalStateSnapshot(state: GoalState, expected?: GoalStateRevision): string {
		return this._goals.saveState(state, expected);
	}
	/** Persist a branch-scoped tombstone and stop goal-owned execution without resurrecting old state. */
	clearGoalStateSnapshot(state: GoalState, now: string): string {
		return this._goals.clearState(state, now);
	}
	getGoalStateSnapshot(): GoalState | undefined {
		return this._goals.getState();
	}
	/** Persist one submitted continuation pass's turn and active-wall-clock telemetry. */
	recordGoalContinuationPass(pass: { turns: number; wallClockMs: number }): void {
		this._goals.recordContinuationTelemetry(pass);
	}
	/** Retrieve the latest valid native task-step state from the active session log. */
	getTaskStepsStateSnapshot(): TaskStepsState | undefined {
		return getLatestTaskStepsStateSnapshot(this.sessionManager);
	}
	/** Save the active ICM pipeline run pointer to the session log. */
	savePipelineRunSnapshot(run: PipelineRun): string {
		return appendPipelineRunSnapshot(this.sessionManager, run);
	}
	/** Latest valid pipeline run snapshot on the active branch. */
	getPipelineRunSnapshot(): PipelineRun | undefined {
		return getLatestPipelineRunSnapshot(this.sessionManager);
	}
	/** Save a snapshot of the evidence bundle to the session log. */
	saveEvidenceBundleSnapshot(bundle: EvidenceBundle): string {
		return appendEvidenceBundleSnapshot(this.sessionManager, bundle);
	}
	/** Retrieve the latest valid evidence bundle snapshot from the active branch. */
	getEvidenceBundleSnapshot(): EvidenceBundle | undefined {
		return getLatestEvidenceBundleSnapshot(getActiveSessionBranchEntries(this.sessionManager));
	}
	/** Retrieve all valid evidence bundle snapshots from the active branch. */
	getEvidenceBundleSnapshots(): EvidenceBundle[] {
		return getEvidenceBundleSnapshots(getActiveSessionBranchEntries(this.sessionManager));
	}
	/** Live lane records tracked by this process (running and terminal). */
	getLaneRecords(): LaneRecord[] {
		return this._backgroundLanes.getLaneRecords();
	}
	onLaneRecordsChanged(listener: (records: readonly LaneRecord[]) => void): () => void {
		return this._backgroundLanes.subscribeLaneRecords(listener);
	}
	/** Inspect one selected native worker through its bounded transcript projection. */
	inspectWorker(target: WorkerOperatorTarget, cursor?: number) {
		return inspectOperatorWorker(this.workerOperatorPort(), target, cursor);
	}
	/** Owner commands retain the normal worker admission and exact generation checks. */
	controlWorker(target: WorkerOperatorTarget, command: WorkerOperatorCommand) {
		return controlOperatorWorker(this.workerOperatorPort(), target, command);
	}
	private workerOperatorPort() {
		return {
			getSessionId: () => this.sessionManager.getSessionId(),
			isDisposed: () => this._disposed,
			workers: this._backgroundLanes,
		};
	}
	/** Copies of the bounded gate-outcome history, oldest first, latest last. */
	getGateOutcomeHistory(): GateOutcomeHistoryEntry[] {
		return this._autonomyTelemetry.getGateOutcomeHistory();
	}
	saveWorkerClaimSnapshot(
		claim: WorkerClaim,
		request?: WorkerRequest,
		options?: { cwd?: string; parentWriteId?: string },
	): string {
		const entryId = appendWorkerClaimSnapshot(this.sessionManager, claim, request, options);
		this._recordAcceptedWorkerEvidence();
		return entryId;
	}
	getWorkerClaimSnapshots(): WorkerClaim[] {
		return getWorkerClaimSnapshots(getActiveSessionBranchEntries(this.sessionManager));
	}
	saveLearningDecisionSnapshot(decision: LearningDecision): string {
		return appendLearningDecisionSnapshot(this.sessionManager, decision);
	}
	getLearningDecisionSnapshots(): LearningDecision[] {
		return getLearningDecisionSnapshots(getActiveSessionBranchEntries(this.sessionManager));
	}
	/** The single lane-aware goal-continuation snapshot: the goal loop and the idle scheduler both read live lane state here. */
	getGoalRuntimeSnapshot(settings: GoalRuntimeSnapshotSettings): GoalRuntimeSnapshot {
		return this._goals.getRuntimeSnapshot(settings);
	}
	/** Capability profile derived from the CURRENT session model's own metadata (context window), honoring the modelCapability.mode setting ("off" disables, a class name forces). */
	getModelCapabilityProfile(): ModelCapabilityProfile {
		return configuredModelCapabilityProfile(this.model, this.settingsManager);
	}
	/** The evidence-driven tier inside the capability class (see capability-tier.ts): the class says what a model can carry, the tier says which defaults it has earned. Read from the adaptation store so a demotion recorded by an earlier session still applies. */
	getCapabilityTierPolicy(): CapabilityTierPolicy {
		const demotion = this.model
			? this._modelAdaptationStore.get(formatModelRef(this.model)).capabilityTier
			: undefined;
		return capabilityTierPolicy(
			resolveCapabilityTier({ capabilityClass: this.getModelCapabilityProfile().class, demotion }),
		);
	}
	/** Whether the CURRENT session model may drive a lane worker. This is the authoritative check a launched worker runs on the model it actually resolved; see {@link laneWorkerRefusalFor}. */
	getLaneWorkerRefusal(): LaneWorkerRefusal | undefined {
		return this.laneWorkerRefusalFor(this.model);
	}
	/** Parent-side pre-launch check for child pi process. */
	async getLaunchedWorkerLaneRefusal(
		selection: { provider?: string; model?: string } = {},
	): Promise<LaneWorkerRefusal | undefined> {
		const child = await resolveLaunchedChildModel({
			cliProvider: selection.provider,
			cliModel: selection.model,
			settings: this.settingsManager,
			modelRegistry: this._modelRegistry,
		});
		return child ? this.laneWorkerRefusalFor(child) : { reason: "model_unresolved", capabilityClass: "chat" };
	}
	/** Lane-worker eligibility of model. */
	private laneWorkerRefusalFor(model: Model<Api> | undefined): LaneWorkerRefusal | undefined {
		if (!model) return { reason: "model_unresolved", capabilityClass: "chat" };
		return evaluateLaneWorkerModelRefusal({
			model,
			capabilityMode: this.settingsManager.getModelCapabilitySettings().mode,
			toolProtocol: this._toolProtocol.resolveModelToolProtocol(model),
		});
	}
	/** Run one durable worker-agent turn. */
	async runWorkerDelegationOnce(
		request: WorkerDelegationRequest,
		onStarted?: (record: LaneRecord) => void,
	): Promise<WorkerDelegationRunOutcome> {
		return this._backgroundLanes.runWorkerDelegationOnce(request, onStarted);
	}
	/** Probe a candidate model against the subagent contracts. */
	async runModelFitness(args: {
		model: string;
		trials?: number;
	}): Promise<{ started: true; model: string; report: ModelFitnessReport } | { started: false; skipReason: string }> {
		return this._backgroundLanes.runModelFitness(args);
	}
	/** Fitness reports persisted for THIS host (measured evidence for architect/profile decisions). */
	getStoredFitnessReports(): StoredFitnessReport[] {
		return this._backgroundLanes.getStoredFitnessReports();
	}
	async continueGoalOnce(options: GoalContinuationOnceOptions): Promise<GoalContinuationOnceResult> {
		return this._goals.continueOnce(options);
	}
	/** Public entry point for both autosteer and manual continuation. */
	async continueGoalLoop(options: GoalContinuationLoopOptions): Promise<GoalContinuationLoopResult> {
		return this._backgroundLanes.continueGoalLoopExclusive(options);
	}
	/** Explicit compatibility/application reflection pass. */
	async runReflectionPass(input: Parameters<ReflectionController["runReflectionPass"]>[0]) {
		return this._reflection.runReflectionPass(input);
	}
	getLearningAuditRecords(): LearningAuditRecord[] {
		return this._reflection.getLearningAuditRecords();
	}
	/** Roll back one applied durable learning change. Delegates to {@link ReflectionController}. */
	async rollbackLearningWrite(auditId: string): Promise<{ ok: boolean; reason: string }> {
		return this._reflection.rollbackLearningWrite(auditId);
	}
	getSelfCompactionView(): SelfCompactionView {
		return this._selfCompaction.view();
	}
	/** What this session's compactions recorded so far, every summary call of each (`recordedCompactionUsd`). */
	getRecordedCompactionUsd(): number {
		return recordedCompactionUsd(this._semanticUsage);
	}
	/** The saved note's handoff as a headless session's turn boundary and bounds read and stop it. */
	get selfCompactionHandoff(): SelfCompactionHandoff {
		return this._selfCompaction.handoff;
	}
	resumeSelfCompaction(): boolean {
		return this._selfCompaction.schedule();
	}
	waitForSelfCompactionHandoff(): Promise<void> {
		return this._selfCompaction.whenSettled();
	}
	getSelfCompactionInfo(): SelfCompactionInfo {
		return this._selfCompaction.info();
	}
	selfCompactNow(): Promise<SelfCompactionNowOutcome> {
		return this._selfCompaction.compactNow();
	}
	getContextUsage(): ContextUsage | undefined {
		return this._analytics.getContextUsage();
	}
	async exportToHtml(outputPath?: string): Promise<string> {
		return this._analytics.exportToHtml(outputPath);
	}
	exportToJsonl(outputPath?: string): string {
		return this._analytics.exportToJsonl(outputPath);
	}
	getLastAssistantText(): string | undefined {
		return this._analytics.getLastAssistantText();
	}
	public getAutonomyStatusSnapshot(): AutonomyStatusSnapshot {
		return this._autonomyTelemetry.getStatusSnapshot();
	}
	/** Read-only effectiveness/autonomy diagnostic snapshot. */
	public getAutonomyDiagnosticSnapshot(options?: { maxEntriesPerFamily?: number }): AutonomyDiagnosticSnapshot {
		return this._autonomyTelemetry.getDiagnosticSnapshot(options);
	}
	/** Registered channels: registration for a deployment wrapper and their read-only states; the session starts them. */
	get channels(): SessionChannelsView {
		return this._backgroundLanes.channels;
	}
	/** Register a deployment-supplied transport channel; it starts only under its `channels.<name>` policy. */
	registerChannelProvider(provider: ChannelProvider): void {
		this._backgroundLanes.channels.registerChannel(provider);
	}
	/** Register a deployment-supplied job scheduler (cron). */
	registerJobScheduler(provider: JobSchedulerProvider): void {
		this._backgroundLanes.channels.registerScheduler(provider);
	}
	get modelRegistry(): ModelRegistry {
		return this._modelRegistry;
	}
	listPersistentBots(defaultModelRef?: string, teamId?: string): PersistentBotView[] {
		return this._backgroundLanes.listPersistentBots(defaultModelRef, teamId);
	}
	listManagedLanes(): ManagedLaneView[] {
		return this._backgroundLanes.listManagedLanes();
	}
	listPersistentTeams(): PersistentTeamRecord[] {
		return this._backgroundLanes.listPersistentTeams();
	}
	getPersistentTeam(teamId: string): PersistentTeamRecord | undefined {
		return this._backgroundLanes.getPersistentTeam(teamId);
	}
	createPersistentBot(input: UpsertPersistentBotInput): PersistentBotRecord {
		return this._backgroundLanes.createPersistentBot(input);
	}
	upsertPersistentBot(input: UpsertPersistentBotInput): PersistentBotRecord {
		return this._backgroundLanes.upsertPersistentBot(input);
	}
	retirePersistentBot(agentId: string): { retired: boolean; detail: string } {
		return this._backgroundLanes.retirePersistentBot(agentId);
	}
	stopPersistentBot(agentId: string): { stopped: boolean; detail: string } {
		return this._backgroundLanes.stopPersistentBot(agentId);
	}
	upsertPersistentTeam(input: UpsertPersistentTeamInput): PersistentTeamRecord {
		return this._backgroundLanes.upsertPersistentTeam(input);
	}
	setPersistentTeamMembers(teamId: string, memberAgentIds: readonly string[]): PersistentTeamRecord {
		return this._backgroundLanes.setPersistentTeamMembers(teamId, memberAgentIds);
	}
	deletePersistentTeam(teamId: string): boolean {
		return this._backgroundLanes.deletePersistentTeam(teamId);
	}
	readBotChatMessages(agentId: string, teamId?: string): AgentMessage[] {
		return this._backgroundLanes.readBotChatMessages(agentId, teamId);
	}
	readTeamChatMessages(teamId: string): AgentMessage[] {
		return this._backgroundLanes.readTeamChatMessages(teamId);
	}
	subscribeOrchestrationStore(listener: () => void): () => void {
		return this._backgroundLanes.subscribeOrchestrationStore(listener);
	}
	subscribeBotTeamUpdates(listener: Parameters<BackgroundLaneController["subscribeBotTeamUpdates"]>[0]): () => void {
		return this._backgroundLanes.subscribeBotTeamUpdates(listener);
	}
	resolveModelSpec(rawModel?: string) {
		return this._backgroundLanes.resolveModelSpec(rawModel);
	}
	getRootModelLabel(): string {
		return this._backgroundLanes.getRootModelLabel();
	}
	getRootStatusLabel(): string {
		return this.isStreaming ? "streaming" : "idle";
	}
	sendSessionRootWorkerAgentMessage(agentId: string, message: string) {
		return this._backgroundLanes.sendSessionRootWorkerAgentMessage(agentId, message);
	}
	followUpSessionRootWorkerAgent(agentId: string, message: string) {
		return this._backgroundLanes.followUpSessionRootWorkerAgent(agentId, message);
	}
	sendOperatorMessageToBot(
		agentId: string,
		message: string,
		options?: Parameters<BackgroundLaneController["sendOperatorMessageToBot"]>[2],
	) {
		return this._backgroundLanes.sendOperatorMessageToBot(agentId, message, options);
	}
	sendOperatorMessageToTeam(teamId: string, message: string) {
		return this._backgroundLanes.sendOperatorMessageToTeam(teamId, message);
	}
	getBotTeamStore() {
		return this._backgroundLanes.getBotTeamStore();
	}
	tickPersistentRoutines(routineId?: string) {
		return this._backgroundLanes.tickPersistentRoutines(routineId);
	}
	getPersistentBotDaemonStatus() {
		return this._backgroundLanes.getPersistentBotDaemonStatus();
	}
	/** Read-only snapshot of the session's automatic work (`core/autonomy-status`): builds no owner, writes nothing. */
	autonomyStatus() {
		return this._backgroundLanes
			.readAutonomyStatus(this._foregroundRecovery, this._harnessNotices, this._memory, this.ordinaryWork)
			.then((status) => this._ownerReturnBrief.withOwnerDecisions(status));
	}
	startPersistentBotDaemon() {
		return this._backgroundLanes.startPersistentBotDaemon();
	}
	stopPersistentBotDaemon() {
		return this._backgroundLanes.stopPersistentBotDaemon();
	}
	getIdlePreparationView() {
		return this._compaction.getIdlePreparationView();
	}
	getAvailableThinkingLevels() {
		return this._modelSelection.getAvailableThinkingLevels();
	}
	supportsThinking(): boolean {
		return this._modelSelection.supportsThinking();
	}
	get pendingMessageCount(): number {
		return this._pendingQueue.count;
	}
	get deliverablePendingMessageCount(): number {
		return this._pendingQueue.deliverableCount;
	}
	getSteeringMessages(): readonly string[] {
		return this._pendingQueue.getSteering();
	}
	getFollowUpMessages(): readonly string[] {
		return this._pendingQueue.getFollowUp();
	}
	getQueuedExtensionCommands(): readonly string[] {
		return this._pendingQueue.getCommands();
	}
	getResourceSnapshot() {
		return {
			foregroundRecovery: this._foregroundRecovery.getResourceSnapshot(),
			terminalHandoffs: this._terminalHandoffs.getResourceSnapshot(),
			backgroundToolTasks: this._backgroundToolTasks.getResourceSnapshot(),
			eventListeners: this._eventListeners.length,
			workers: this._backgroundLanes.getWorkerResourceSnapshot(),
		};
	}
	get autoCompactionEnabled(): boolean {
		return this.settingsManager.getCompactionEnabled();
	}
	getMemorySystem() {
		return this.settingsManager.getMemorySystem();
	}
	get isRetrying(): boolean {
		return this._foregroundRecovery.isRetrying;
	}
	get autoRetryEnabled(): boolean {
		return this.settingsManager.getRetryEnabled();
	}
	get isBashRunning(): boolean {
		return this._bash.isBashRunning;
	}
	get hasPendingBashMessages(): boolean {
		return this._bash.hasPendingBashMessages;
	}
	getUserMessagesForForking(): Array<{ entryId: string; text: string }> {
		return this._treeNavigator.getUserMessagesForForking();
	}
}
