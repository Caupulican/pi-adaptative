/** Factory builders for session projection, supervision, project rules, adaptive runtime, context report, and toolkit. */
import { existsSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { type Api, type Model, planToolSchemaDisclosure } from "@caupulican/pi-ai";
import type { Agent } from "../kernel/agent.ts";
import type { CapabilityEnvelope, WorkerClaim } from "../kernel/autonomy-contracts.ts";
import { estimateTokensFromChars } from "../kernel/compaction/token-budget.ts";
import type { SemanticDecisionEngine } from "../kernel/decision/engine.ts";
import { noulProbability } from "../kernel/decision/noul.ts";
import { createDecisionProgram } from "../kernel/decision/program.ts";
import type { OwnerInputLedger } from "../kernel/owner-input-ledger.ts";
import { projectToolsForProvider } from "../kernel/provider-tool-projection.ts";
import { classifyFailure } from "../kernel/reliability/classifier.ts";
import type { SessionManager } from "../kernel/session/session-manager.ts";
import { runOrQueueCustomEntry } from "../kernel/session-mutation-queue.ts";
import type { SessionWorkState } from "../kernel/session-work-state.ts";
import type { AgentMessage } from "../kernel/types.ts";
import { normalizeSlashes, pathContains } from "../kernel/utils/paths.ts";
import { ExternalCapabilityAcquisitionGate } from "./acquisition/external-capability-acquisition-gate.ts";
import type { AdaptiveCapabilityController } from "./adaptive/adaptive-capability-controller.ts";
import type { AdaptiveRuntimeReadiness } from "./adaptive/adaptive-runtime-readiness.ts";
import type { AgentSession } from "./agent-session.ts";
import type { AgentSessionConfig, AgentSessionEvent, PromptOptions } from "./agent-session-contracts.ts";
import type { EdgeGrantView } from "./autonomy/edge-policy.ts";
import type { ExecutionCharter } from "./autonomy/execution-charter.ts";
import { formatForegroundEnvelopeObservation } from "./autonomy/foreground-envelope.ts";
import type { LaneRecord } from "./autonomy/lane-tracker.ts";
import type { BackgroundLaneController } from "./background-lane-controller.ts";
import type { createRetentionDecisionEngine } from "./compaction/retention-decision-engine.ts";
import type { SelfCompactionController } from "./compaction/self-compaction-controller.ts";
import type { CurationTelemetrySnapshot } from "./context/brain-curator.ts";
import { buildContextCompositionReport, type ContextCompositionReport } from "./context/context-composition.ts";
import type { ContextGcResult } from "./context/context-gc.ts";
import type { PromptEnforcementReport } from "./context/context-prompt-enforcement.ts";
import { CONTEXT_VISIBILITY_LONG_CHARS, CONTEXT_VISIBILITY_SHORT_CHARS } from "./context/context-query-visibility.ts";
import type { MemoryPromptInclusionReport } from "./context/memory-diagnostics.ts";
import type { ContextPipeline } from "./context-pipeline.ts";
import type { SessionSemanticUsageDelivery } from "./cost/semantic-usage-delivery.ts";
import type { SpawnedUsageTotals } from "./cost/usage-records.ts";
import { type MetacognitiveHost, MetacognitiveSteering } from "./execution/metacognitive-delivery.ts";
import type { SessionSemanticPlaneController } from "./execution/session-semantic-plane-controller.ts";
import type { ExpertSelectionService } from "./expert-routing/service.ts";
import type { ContextUsage } from "./extensions/index.ts";
import type { ForegroundRecoveryController } from "./foreground-recovery-controller.ts";
import { prepareGoalCompletion } from "./goals/goal-completion-admission.ts";
import { reviewCorrectedGoalOutcome } from "./goals/goal-correction-proof.ts";
import type { GoalStateRevision } from "./goals/goal-lifecycle.ts";
import { getGoalStateRevision } from "./goals/goal-lifecycle.ts";
import type { GoalRuntimeSnapshot, GoalRuntimeSnapshotSettings } from "./goals/goal-runtime-snapshot.ts";
import type { GoalSessionController } from "./goals/goal-session-controller.ts";
import type { GoalState } from "./goals/goal-state.ts";
import {
	type GoalProofWriter,
	proveRequirementChecks,
	recordHostRequirementCheckProof,
} from "./goals/prove-requirement-checks.ts";
import { ownerSpecifiedRequirementCheck } from "./goals/session-goal-evidence.ts";
import { hasRecordedGoalEvidence } from "./goals/session-goal-state.ts";
import {
	type HostRequirementChecks,
	type RequirementCheckSession,
	runSessionRequirementCheck,
} from "./goals/session-requirement-check.ts";
import {
	currentWorkerEvidenceIds,
	recordAcceptedWorkerRequirementEvidence,
} from "./goals/worker-requirement-evidence.ts";
import type { HarnessNoticeKind, HarnessNoticeObservation } from "./harness-notice.ts";
import type { AutoLearnApplyPorts } from "./learning/auto-learn-proposals.ts";
import { activeAutoLearnSkillContext } from "./learning/auto-learn-skill-evidence.ts";
import { ObservationStore, observationKey } from "./learning/observation-store.ts";
import { type LessonCandidate, type LessonJudge, routeLesson } from "./learning/structural-backlog.ts";
import { continuousChatAccountingNotice } from "./memory/continuous-chat-accounting-health.ts";
import {
	type ContinuousChatCompactionAdapterPort,
	type ContinuousChatPrefixSnapshot,
	createContinuousChatCompactionAdapter,
} from "./memory/continuous-chat-compaction-adapter.ts";
import { type ContinuousChatRequestSource, splitContinuousChatRequest } from "./memory/continuous-chat-projection.ts";
import { readContinuousChatSettings, validateContinuousChatSummaryModel } from "./memory/continuous-chat-settings.ts";
import { sessionContinuousChatSpendMeter } from "./memory/continuous-chat-spend.ts";
import type { MemoryController } from "./memory-controller.ts";
import type { AccountModelCatalog } from "./model-router/account-models.ts";
import type { ModelRouterController } from "./model-router-controller.ts";
import type { ModelRegistry } from "./models/model-registry.ts";
import { assertCurrentGoalObjective } from "./objective-execution/current-objective-execution.ts";
import { createRepoGitDelivery, resolvePhysicalDeliveryRoot } from "./objective-execution/delivery-proof.ts";
import type {
	ExecutionLoopMode,
	ObjectiveExecutionController,
	ObjectiveExecutionControllerDeps,
} from "./objective-execution/index.ts";
import { LedgerRouteCheckpoints } from "./objective-execution/ledger-route-checkpoints.ts";
import { canonicalizeExistingParent } from "./objective-execution/objective-mutation-ledger.ts";
import type { ObjectiveRoute, RetrievalDisposition } from "./objective-execution/objective-route.ts";
import {
	createFilePendingResponsibilityStore,
	type ObjectiveWaitContext,
} from "./objective-execution/objective-route-execution.ts";
import {
	createRepoReleaseDelivery,
	type TrustedDeployAdapterRegistry,
} from "./objective-execution/release-delivery.ts";
import type { RepositoryMutationObserver } from "./objective-execution/repository-mutation-observer.ts";
import type { DecisionLedgerStore } from "./operator-projection/decision-ledger-store.ts";
import type { DecisionStageSink } from "./operator-projection/decision-stage-log.ts";
import {
	type DeliveryState,
	type PendingOwnerQuestion,
	SessionOperatorProjection,
} from "./operator-projection/session-operator-projection.ts";
import type { AdaptationProjection } from "./operator-projection/types.ts";
import type { BackgroundLaneControllerDeps, RunningAttemptWaitOutcome } from "./orchestration/background-lane-deps.ts";
import { getResumableHumanInputSnapshot } from "./orchestration/human-input.ts";
import type { SupervisionWiringDeps } from "./orchestration/session-contracts.ts";
import { NONTERMINAL_WORKER_ATTEMPT_STATUSES, type TaskRuntimeProjection } from "./orchestration/task-runtime-state.ts";
import { goalObjectiveId } from "./orchestration/work-state-projection.ts";
import { ReturnBriefController } from "./owner-decisions/return-brief-controller.ts";
import type { ProfileFilterController } from "./profile-filter-controller.ts";
import type { DurableOwnerRuleStore } from "./project-rules/durable-owner-rules.ts";
import {
	PROJECT_RULE_REPAIR_CUSTOM_TYPE,
	SessionProjectRules,
	type TrustedRuleSource,
} from "./project-rules/session-project-rules.ts";
import { ProviderRequestContextController } from "./provider-request-context-controller.ts";
import type { ReflectionController } from "./reflection-controller.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import type { SessionEdgeIntentController } from "./session-edge-intent-controller.ts";
import type { RuntimeBuilderPort } from "./session-runtime-ports.ts";
import type { SettingsManager } from "./settings/settings-manager.ts";
import type { ResolvedEdgeSettings, ResolvedLearningPolicySettings } from "./settings/settings-schema.ts";
import type { SkillVaultController } from "./skill-vault.ts";
import type { SystemOneSteeringPlane } from "./steering/system-one-steering-plane.ts";
import { continuousChatSpendFile, orchestrationEventStoreDir } from "./storage/agent-paths.ts";
import { WorkerSemanticSupervisor } from "./supervision/worker-semantic-supervisor.ts";
import { WorkerSupervisionCoordinator } from "./supervision/worker-supervision-coordinator.ts";
import { SystemOneDisabledError } from "./system-one/access.ts";
import { sameLaneVerificationDirective } from "./system-one/control-directive.ts";
import type { SystemOneController } from "./system-one/controller.ts";
import { readGoalWorkDiff } from "./system-one/session-work-diff.ts";
import type { SystemOneWorkerControl } from "./system-one/worker-control.ts";
import { captureSessionTaskStepsContext } from "./tasks/session-task-state.ts";
import { captureSessionTaskDirectoryContext } from "./tasks/task-directory-context.ts";
import type { TimerPort } from "./util/timer-port.ts";
export interface SessionOperatorProjectionWiringDeps {
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;
	readonly ownerRules: Pick<DurableOwnerRuleStore, "list">;
	getGoalStateSnapshot(): GoalState | undefined;
	getLaneRecords(): readonly LaneRecord[];
	getActiveVerificationIds(): readonly string[];
	getAdaptationProjection(): AdaptationProjection | undefined;
	getDeliveryState(): DeliveryState;
	getContextUsage(): ContextUsage | undefined;
	getOperatorBlocker(): string | undefined;
	getGoalRuntimeSnapshot(settings: GoalRuntimeSnapshotSettings): GoalRuntimeSnapshot;
	getExecutionLoopMode(): ExecutionLoopMode | undefined;
	getLastObjectiveRoute(): ObjectiveRoute | undefined;
	getPendingHumanInput?(): PendingOwnerQuestion | undefined;
	getSessionWorkState(): SessionWorkState;
	getStageSink(): { readonly key: string; readonly sink: DecisionStageSink } | undefined;
}
export function createSessionOperatorProjection(deps: SessionOperatorProjectionWiringDeps): SessionOperatorProjection {
	return new SessionOperatorProjection({
		getObjectiveId: () => deps.getGoalStateSnapshot()?.goalId ?? deps.sessionManager.getSessionId(),
		getTitle: () => deps.sessionManager.getSessionName() || basename(deps.sessionManager.getCwd()),
		getGoalState: () => deps.getGoalStateSnapshot(),
		getLanes: () => deps.getLaneRecords(),
		getUnresolvedProofIds: () => deps.getActiveVerificationIds(),
		getAdaptation: () => deps.getAdaptationProjection(),
		getDeliveryState: () => deps.getDeliveryState(),
		getContext: () => {
			const usage = deps.getContextUsage();
			if (!usage) return undefined;
			// `tokens: null` means post-compaction: window is unknown until the next provider response.
			return {
				...(usage.percent !== null ? { percent: usage.percent } : {}),
				compacted: usage.tokens === null,
			};
		},
		// The owner's durable fast-iteration rule is what makes the compact indicator true.
		isFastIteration: () =>
			deps.ownerRules
				.list()
				.some((policy) => policy.forbid.includes("full_suite_per_edit") || policy.forbid.includes("tdd_workflow")),
		getBlocker: () => deps.getOperatorBlocker(),
		// Control derives from the field loop's continuation verdict, never a second copy of goal state.
		getContinuation: () =>
			deps.getGoalRuntimeSnapshot({
				maxStallTurns: deps.settingsManager.getAutonomySettings().maxStallTurns,
			}).continuation,
		// While System One drives the loop, control speaks the route's vocabulary.
		getRoute: () => {
			if (deps.getExecutionLoopMode() !== "objective_primary") return undefined;
			const route = deps.getLastObjectiveRoute();
			return route
				? { objectiveId: route.objective_id, route: route.route, reasonCodes: route.reason_codes }
				: undefined;
		},
		// Durable, not the process-local activity feed: an unanswered question survives a restart.
		getPendingHumanInput: () => {
			if (deps.getPendingHumanInput) return deps.getPendingHumanInput();
			const snapshot = getResumableHumanInputSnapshot(deps.sessionManager);
			if (snapshot?.status !== "pending") return undefined;
			const question = snapshot.request.questions[0];
			if (!question) return undefined;
			return {
				requestId: snapshot.request.requestId,
				question: question.header || question.question,
			};
		},
		isForegroundBusy: () => deps.getSessionWorkState().foregroundBusy,
		// Invalidation signal for branch-walking reads above (all inputs are persisted session entries).
		getSessionEntryCount: () => deps.sessionManager.getEntryCount(),
		// Durable decision ledger keyed by session id so timers survive restarts and cwds never share rows.
		getStageSink: () => deps.getStageSink(),
	});
}
export type { SupervisionWiringDeps };
export interface SessionWorkerSupervisionWiringDeps extends Omit<SupervisionWiringDeps, "control" | "isAttemptLive"> {
	readonly systemOneWorkerControl: Pick<SystemOneWorkerControl, "steerWorker" | "cancelWorker">;
	getTaskRuntimeSnapshot(): TaskRuntimeProjection | undefined;
}
/** The session's supervision of its own workers, through System One's worker levers. */
export function createSessionWorkerSupervision(deps: SessionWorkerSupervisionWiringDeps): WorkerSupervisionCoordinator {
	return createSupervision({
		...deps,
		control: {
			// The supervisor reaches System One's worker levers and nothing else.
			steerWorker: (agentId, directive, delivery) =>
				deps.systemOneWorkerControl.steerWorker(agentId, directive, delivery ?? "queue"),
			cancelWorker: (agentId, reason) => deps.systemOneWorkerControl.cancelWorker(agentId, reason),
		},
		// Stale only when the attempt is known to have ended; an unknown status is not evidence of that.
		isAttemptLive: (attemptId) => {
			const status = deps.getTaskRuntimeSnapshot()?.attempts[attemptId]?.status;
			return status === undefined || NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(status);
		},
	});
}
/** Live supervision of one kind of observed loop: the same supervisor and coordinator, over the levers `deps` gives. */
export function createSupervision(deps: SupervisionWiringDeps): WorkerSupervisionCoordinator {
	return new WorkerSupervisionCoordinator({
		supervisor: new WorkerSemanticSupervisor({
			// First-class SteeringPlane checkpoint. The compaction retention adapter is not this bridge.
			steering: {
				requireCertificate: async (checkpoint, payload, context) => {
					const plane = deps.systemOne.steeringPlane;
					if (!plane) {
						throw new Error("System One steering plane is not bound for worker supervision");
					}
					const certificate = await plane.requireCertificate(checkpoint, payload, {
						...context,
						requirePass: false,
						consequence: "medium",
					});
					return {
						certificate_id: certificate.certificate_id,
						answers: certificate.answers,
					};
				},
			},
		}),
		control: deps.control,
		isSemanticEnabled: () => deps.systemOne.enabled,
		onIntervention: (signal) => {
			if (!signal.summaryEvent) return;
			// Root requests (verifier/specialist/capability/block) are info; only steering and stopping warn.
			const requestsRoot =
				signal.action === "request_verifier" ||
				signal.action === "request_specialist" ||
				signal.action === "request_capability" ||
				signal.action === "mark_external_block";
			deps.emit({
				type: "warning",
				message: signal.summaryEvent,
				...(requestsRoot ? { severity: "info" as const } : {}),
			});
			deps
				.getOperatorProjection()
				.eventBridge.recordSupervisorIntervention(signal.attempt_id, signal.explanation ?? signal.summaryEvent);
		},
		onSupervisionError: (error) => {
			const message = error instanceof Error ? error.message : String(error);
			deps.emit({ type: "warning", message: `Worker supervision degraded: ${message}` });
		},
		recordAction: (record) =>
			deps.getDecisionLedger()?.recordSupervisionAction({
				sessionId: deps.sessionManager.getSessionId(),
				cwd: deps.cwd,
				decidedAt: Date.now(),
				...record,
			}),
		isAttemptLive: (attemptId) => deps.isAttemptLive(attemptId),
	});
}
export interface SessionProjectRulesWiringDeps {
	readonly cwd: string;
	readonly resourceLoader: Pick<ResourceLoader, "getAgentsFiles" | "getProjectRuleAdmission"> & {
		getAdmittedAgentsRuleSources?(): readonly TrustedRuleSource[] | undefined;
	};
	readonly ownerRules: Pick<DurableOwnerRuleStore, "list">;
	/** The session's semantic plane: its batched engine, and whether System One is configured without one. */
	readonly systemOne: Pick<SessionSemanticPlaneController, "semanticDecisionEngine" | "configured">;
	readonly sessionManager: Pick<SessionManager, "appendCustomEntry">;
	emit(event: AgentSessionEvent): void;
	getSystemOneController(): Pick<SystemOneController, "noteControlDirective"> | undefined;
	getOperatorProjection(): Pick<SessionOperatorProjection, "eventBridge">;
}
export function createSessionProjectRules(deps: SessionProjectRulesWiringDeps): SessionProjectRules {
	return new SessionProjectRules({
		cwd: deps.cwd,
		// Only instruction files admitted by the active profile can author blocking rules.
		getTrustedRuleSources: () => {
			const admitted = deps.resourceLoader.getAdmittedAgentsRuleSources?.();
			if (admitted !== undefined) return admitted;
			const admission = deps.resourceLoader.getProjectRuleAdmission?.();
			return deps.resourceLoader
				.getAgentsFiles()
				.agentsFiles.flatMap((file) =>
					file.content && !file.content.startsWith("[BLOCKED:") && admission?.isPathAllowed?.(file.path) !== false
						? [{ path: file.path, content: file.content }]
						: [],
				);
		},
		getProjectRuleAdmission: () => deps.resourceLoader.getProjectRuleAdmission?.(),
		getOwnerRulePolicies: () => deps.ownerRules.list(),
		getDecisionEngine: () => deps.systemOne.semanticDecisionEngine(),
		isSystemOneConfigured: () => deps.systemOne.configured,
		recordRepairWork: (repair) => {
			runOrQueueCustomEntry(deps.sessionManager, PROJECT_RULE_REPAIR_CUSTOM_TYPE, repair);
		},
		emitViolation: (result) => {
			const violation = result.violations[0];
			deps.emit({
				type: "warning",
				message:
					result.advisory || result.verificationRequired
						? (result.summaryEvent ?? "Project rule advice unavailable")
						: `Project rule violation blocks this transition: ${result.summaryEvent ?? violation?.explanation ?? "unspecified"}`,
			});
			// The objective loop issues postflight and completion directives after checking currentness.
			if (result.verificationRequired && violation?.phase === "mutation") {
				deps
					.getSystemOneController()
					?.noteControlDirective(
						sameLaneVerificationDirective(result.violations.map((finding) => finding.explanation)),
					);
			}
			if (violation && !result.advisory && !result.verificationRequired) {
				deps
					.getOperatorProjection()
					.eventBridge.recordRuleRepair(violation.ruleId, violation.suggestedFix ?? violation.explanation);
			}
		},
	});
}
export interface SessionAdaptiveRuntimeStack {
	readiness?: AdaptiveRuntimeReadiness;
	steeringPlane?: SystemOneSteeringPlane;
	objectiveController?: ObjectiveExecutionController;
	adaptiveCapabilities?: AdaptiveCapabilityController;
	charter?: ExecutionCharter;
	expertService?: ExpertSelectionService;
}
export interface SessionAdaptiveRuntimeAttachDeps {
	readonly cwd: string;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;
	readonly modelRouter: Pick<ModelRouterController, "setExpertSelector">;
	getSteeringPlane(): SystemOneSteeringPlane | undefined;
	setSteeringPlane(plane: SystemOneSteeringPlane): void;
	bindSemanticObserver(plane: SystemOneSteeringPlane): void;
	getExecutionCharter(): ExecutionCharter | undefined;
	setExecutionCharter(charter: ExecutionCharter): void;
	readonly mutationLedger: {
		bindObjective(objectiveId: string): void;
		reconcile(objectiveId: string, repoRoot: string): void;
		hasIncompleteDigest?(objectiveId: string): boolean;
		provenOwnedPaths(objectiveId: string, targetRoot?: string): readonly string[];
		writtenPaths(objectiveId: string, targetRoot?: string): readonly string[];
		ownedDigests(
			objectiveId: string,
			targetRoot?: string,
		): readonly { readonly path: string; readonly digest: string }[];
	};
	getSemanticDecisionEngine(): ReturnType<typeof createRetentionDecisionEngine> | undefined;
	getEdgeGrants(): readonly EdgeGrantView[];
	emit(event: AgentSessionEvent): void;
	setAcquisitionGate(gate: ExternalCapabilityAcquisitionGate): void;
	setAdaptiveReadiness(readiness: AdaptiveRuntimeReadiness): void;
	setObjectiveExecutionController(controller: ObjectiveExecutionController): void;
	setOperatorBlocker(blocker: string | undefined): void;
	getOperatorBlocker(): string | undefined;
	getDecisionLedger(): DecisionLedgerStore | undefined;
	readonly backgroundLanes: Pick<BackgroundLaneController, "getTaskRuntimeSnapshot">;
	readonly goals: Pick<GoalSessionController, "objectiveRootExecutor" | "getRuntimeSnapshot" | "executionCustody">;
	chooseObjectiveExecutor(
		route: ObjectiveRoute,
		candidate?: { provider: string; modelId: string } | "any",
	): "root" | "worker";
	retrieveForObjective(
		route: ObjectiveRoute,
		signal?: AbortSignal,
		submitted?: (executor: "root" | "worker") => void,
	): Promise<RetrievalDisposition | undefined>;
	waitForObjectiveWorkers(
		context: ObjectiveWaitContext,
		signal?: AbortSignal,
	): Promise<RunningAttemptWaitOutcome | undefined>;
	readonly workerSupervision: Pick<
		WorkerSupervisionCoordinator,
		"getPendingRootRequests" | "consumePendingRootRequest"
	>;
	objectiveMutationId(): string;
	readonly repositoryObserver: Pick<RepositoryMutationObserver, "deliveryBlockReason" | "waitForQuiescence"> &
		Partial<Pick<RepositoryMutationObserver, "getWorkEvidence" | "hasCoverageGap" | "recoverWorkEvidence">>;
	readonly runtimeBuilder: Pick<
		RuntimeBuilderPort,
		| "observeGoalEvidence"
		| "goalCompletionSources"
		| "withTaskDirectoryContext"
		| "taskCwd"
		| "sessionConfinement"
		| "credentialExposureBoundary"
	>;
	getGoalStateSnapshot(): GoalState | undefined;
	saveGoalStateSnapshot(state: GoalState, expected?: GoalStateRevision): string | Promise<boolean> | boolean;
	getLocalCommitBranch(): string | undefined;
	getRuleAuthority(): "unset" | "ask" | "user" | "written";
	readonly deployAdapters: TrustedDeployAdapterRegistry;
	getSystemOneController(): SystemOneController | undefined;
	getExecutionLoopMode(): ExecutionLoopMode | undefined;
	setAdaptationProjection(adaptation: AdaptationProjection | undefined): void;
}
function translateObservedPath(absCwd: string, rawRoot: string | undefined, filePath: string): string {
	const canon = (p: string) => {
		try {
			return realpathSync.native(p);
		} catch {
			return resolve(p);
		}
	};
	const fmt = (p: string) => (process.platform === "win32" ? normalizeSlashes(p) : p);
	const cwdReal = canon(absCwd);
	const abs = isAbsolute(filePath)
		? canonicalizeExistingParent(filePath)
		: resolve(rawRoot && rawRoot !== "unknown" ? canon(rawRoot) : cwdReal, filePath);
	return pathContains(cwdReal, abs) ? fmt(relative(cwdReal, abs)) || "." : fmt(abs);
}
function collectObservedPaths(
	deps: Pick<SessionAdaptiveRuntimeAttachDeps, "cwd" | "mutationLedger">,
	objectiveId: string,
	observed: readonly { readonly repositoryRoot?: string; readonly changedPaths: readonly string[] }[],
): string[] {
	return [
		...deps.mutationLedger.writtenPaths(objectiveId, deps.cwd),
		...observed.flatMap((s) => s.changedPaths.map((p) => translateObservedPath(deps.cwd, s.repositoryRoot, p))),
	];
}
export function attachSessionAdaptiveRuntime(
	deps: SessionAdaptiveRuntimeAttachDeps,
	stack: SessionAdaptiveRuntimeStack,
): void {
	if (stack.expertService) {
		// Foreground AUTO tiers refine through the same H-MoE plane bounded to the operator pool.
		deps.modelRouter.setExpertSelector(stack.expertService);
	}
	if (stack.steeringPlane) {
		// Bind before constructing the gate so all consumers share the recording plane accessor.
		deps.setSteeringPlane(stack.steeringPlane);
		deps.bindSemanticObserver(stack.steeringPlane);
	}
	if (stack.charter) {
		// Acquisition authority comes only from this charter; construct the gate once it exists.
		deps.setExecutionCharter(stack.charter);
		deps.mutationLedger.bindObjective(stack.charter.objective_id);
		const decisionEngine = deps.getSemanticDecisionEngine();
		deps.setAcquisitionGate(
			new ExternalCapabilityAcquisitionGate({
				charter: stack.charter,
				// Operator edge grants keep the gate from re-denying already allowed authority.
				getGrantedAuthority: () => {
					const classes = new Set(deps.getEdgeGrants().map((grant) => grant.class));
					return {
						allowPackageInstalls: classes.has("package.install"),
						allowNetworkDownloads: classes.has("package.install"),
					};
				},
				systemOneRequired: deps.getSteeringPlane()?.policy.mode === "system_one_required",
				...(decisionEngine ? { decisionEngine } : {}),
				onSemanticFailure: (error) =>
					deps.emit({
						type: "warning",
						message: `Acquisition gate: semantic evaluation failed (${error instanceof Error ? error.message : String(error)}); conservative route kept`,
					}),
			}),
		);
	}
	if (stack.readiness) {
		deps.setAdaptiveReadiness(stack.readiness);
	}
	if (stack.objectiveController) {
		deps.setObjectiveExecutionController(stack.objectiveController);
		stack.objectiveController.setOwnerBlockerSink((blocker) => deps.setOperatorBlocker(blocker));
		// Session executors System One routes to: root turn, worker wait, and completion transaction.
		const eventStoreRoot = orchestrationEventStoreDir(
			deps.sessionManager.getStorageRoots().orchestrationHome,
			deps.sessionManager.getSessionId(),
		);
		const ledgerRoutes = new LedgerRouteCheckpoints({
			getLedger: () => deps.getDecisionLedger(),
			sessionId: deps.sessionManager.getSessionId(),
			cwd: deps.cwd,
			getSnapshot: () => deps.backgroundLanes.getTaskRuntimeSnapshot(),
			eventStoreRoot,
		});
		const recoverObserver = async (objectiveId: string, signal?: AbortSignal): Promise<void> => {
			await deps.repositoryObserver.recoverWorkEvidence?.(objectiveId, {
				...(signal ? { signal } : {}),
				deadline: Date.now() + 60_000,
			});
		};
		// A directory lease may be admitted after System One was switched off.
		const controller = () => {
			const current = deps.getSystemOneController();
			if (!current) throw new SystemOneDisabledError();
			return current;
		};
		const systemOne: NonNullable<ObjectiveExecutionControllerDeps["systemOne"]> = {
			get adapter() {
				return controller().adapter;
			},
			snapshot: () => controller().store.snapshot(),
			completionView: (signal) => controller().completionView(signal),
			executeCompletionTransaction: (isBugFix, options) =>
				deps.runtimeBuilder.withTaskDirectoryContext(
					() => controller().executeCompletionTransaction(isBugFix, options),
					options?.signal,
				),
			commitTerminalCompletion: (input, options) =>
				deps.runtimeBuilder.withTaskDirectoryContext(
					() =>
						controller().commitTerminalCompletion(input, {
							...options,
							assertCurrent: () => {
								controller();
								options?.assertCurrent?.();
							},
						}),
					options?.signal,
				),
			validateObjectivePostflight: (objectiveId, route) =>
				deps.runtimeBuilder.withTaskDirectoryContext(() => {
					assertCurrentGoalObjective(objectiveId, deps.getGoalStateSnapshot());
					return controller().validatePostflight(route.route, "objective", route);
				}),
			syncOwnerCorrection: (entryId) => controller().syncCanonicalTruth(entryId),
			peekControlDirective: () => controller().peekControlDirective(),
			consumeControlDirective: (directive) => controller().consumeControlDirective(directive),
			noteControlDirective: (directive) => controller().noteControlDirective(directive),
		};
		const deliveryRoot = resolvePhysicalDeliveryRoot(deps.cwd).root;
		stack.objectiveController.bindSessionExecutors({
			rootExecutor: deps.goals.objectiveRootExecutor(),
			reviewCorrectedOutcome: async (id, signal) => {
				const goal = deps.getGoalStateSnapshot();
				if (!goal || goalObjectiveId(goal.goalId) !== id) return;
				const reviewed = await reviewCorrectedGoalOutcome(
					goal,
					new Date().toISOString(),
					{
						engine: deps.getSemanticDecisionEngine,
						observe: deps.runtimeBuilder.observeGoalEvidence,
					},
					signal,
				);
				signal?.throwIfAborted();
				if (reviewed !== goal) deps.saveGoalStateSnapshot(reviewed, getGoalStateRevision(goal));
			},
			prepareGoalCompletion: (id) =>
				prepareGoalCompletion(id, deps.getGoalStateSnapshot, deps.runtimeBuilder.goalCompletionSources()),
			executionSignal: (id, activeOnly) =>
				deps.goals.executionCustody.signalFor(id, deps.getGoalStateSnapshot(), activeOnly),
			chooseExecutor: (route, candidate) => deps.chooseObjectiveExecutor(route, candidate),
			runnableRequirements: (objectiveId) => {
				const goal = deps.getGoalStateSnapshot();
				if (
					goal &&
					objectiveId === goalObjectiveId(goal.goalId) &&
					goal.requirements.some((item) => item.status === "open")
				)
					return deps.goals.getRuntimeSnapshot({ maxStallTurns: 0 }).continuation.runnableRequirementIds;
			},
			retrieval: {
				reportsAdmission: true,
				execute: (route, signal, submitted) => deps.retrieveForObjective(route, signal, submitted),
			},
			waiter: { wait: (context, signal) => deps.waitForObjectiveWorkers(context, signal) },
			checkpoints: ledgerRoutes,
			stalls: ledgerRoutes,
			// The owner's authority is required while a question is open or a blocker stands.
			ownerRequired: () =>
				deps.getOperatorBlocker() !== undefined ||
				getResumableHumanInputSnapshot(deps.sessionManager)?.status === "pending",
			pendingSupervisionRequests: () => deps.workerSupervision.getPendingRootRequests(),
			consumePendingSupervisionRequest: (signalId) => deps.workerSupervision.consumePendingRootRequest(signalId),
			repoRoot: deps.cwd,
			gitExecutor: createRepoGitDelivery(deps.cwd),
			responsibilityObligations: createFilePendingResponsibilityStore(
				join(eventStoreRoot, "pending-responsibility-obligations.json"),
			),
			attributedMutationPaths: () => {
				const objectiveId = deps.objectiveMutationId();
				deps.mutationLedger.reconcile(objectiveId, deliveryRoot);
				return deps.mutationLedger.provenOwnedPaths(objectiveId, deliveryRoot);
			},
			observedMutationPaths: () => {
				const objectiveId = deps.objectiveMutationId();
				return [
					...new Set(
						collectObservedPaths(deps, objectiveId, deps.repositoryObserver.getWorkEvidence?.(objectiveId) ?? []),
					),
				];
			},
			resolveObservedRuleScope: async (signal?: AbortSignal) => {
				const objectiveId = deps.objectiveMutationId();
				try {
					await recoverObserver(objectiveId, signal);
				} catch {
					// Preserve unrecovered diagnostics and coverage gaps so scope stays incomplete.
				}
				const observed = deps.repositoryObserver.getWorkEvidence?.(objectiveId) ?? [];
				const paths = collectObservedPaths(deps, objectiveId, observed);
				const deletedPaths: string[] = [];
				const expandable = observed.filter(
					(s) => s.observedMutation && s.pathScope === "repository" && s.baseline && !s.diagnostic,
				);
				const exactDeletionScopes = observed.filter(
					(s) =>
						s.observedMutation &&
						s.pathScope !== "repository" &&
						s.baseline &&
						!s.diagnostic &&
						s.repositoryRoot !== "unknown" &&
						s.changedPaths.some((p) => !existsSync(resolve(s.repositoryRoot, p))),
				);
				const scopesToExpand = [...new Set([...expandable, ...exactDeletionScopes])];
				let diff: Awaited<ReturnType<typeof readGoalWorkDiff>> | undefined;
				if (scopesToExpand.length > 0) {
					diff = await readGoalWorkDiff(scopesToExpand, { signal });
					if (diff) {
						for (const f of diff.statusFiles ?? [...diff.files, ...diff.untracked])
							paths.push(translateObservedPath(deps.cwd, deps.cwd, f));
						for (const f of diff.deletedFiles ?? [])
							deletedPaths.push(translateObservedPath(deps.cwd, deps.cwd, f));
					}
				}
				const blockReason = deps.repositoryObserver.deliveryBlockReason(objectiveId);
				const hasKnownObservedPaths = observed.some((s) => s.observedMutation && s.changedPaths.length > 0);
				const expandedComplete = Boolean(scopesToExpand.length > 0 && diff && !diff.diagnostic);
				const hasObserverGap = deps.repositoryObserver.hasCoverageGap
					? deps.repositoryObserver.hasCoverageGap(objectiveId)
					: blockReason !== undefined && blockReason !== "shell_mutation_unattributed";
				const hasLedgerIncomplete = deps.mutationLedger.hasIncompleteDigest?.(objectiveId) === true;
				const hasDriftWithoutExpansion = blockReason === "ownership_drift" && !expandedComplete;
				const unexpandedShellBlock =
					blockReason === "shell_mutation_unattributed" && !hasKnownObservedPaths && !expandedComplete;
				const scopeIncomplete = observed.some(
					(s) =>
						Boolean(s.diagnostic) ||
						Boolean(s.pendingObservationIds?.length) ||
						(s.pathScope === "repository" && !s.baseline) ||
						(s.observedMutation === true && s.changedPaths.length === 0 && !expandable.includes(s)),
				);
				const incomplete =
					scopeIncomplete ||
					Boolean(diff?.diagnostic) ||
					hasObserverGap ||
					hasLedgerIncomplete ||
					hasDriftWithoutExpansion ||
					unexpandedShellBlock;
				return {
					changedPaths: [...new Set(paths)],
					incomplete,
					...(deletedPaths.length ? { deletedPaths: [...new Set(deletedPaths)] } : {}),
				};
			},
			deliveryBlockReason: () => {
				const objectiveId = deps.objectiveMutationId();
				deps.mutationLedger.reconcile(objectiveId, deliveryRoot);
				return deps.repositoryObserver.deliveryBlockReason(objectiveId);
			},
			waitForRepositoryQuiescence: async (objectiveId, signal) => {
				await deps.repositoryObserver.waitForQuiescence(objectiveId, signal);
				await recoverObserver(objectiveId, signal);
			},
			proveRequirementChecks: (signal, objectiveId) =>
				deps.runtimeBuilder.withTaskDirectoryContext(async () => {
					const goal = deps.getGoalStateSnapshot();
					if (!goal || goalObjectiveId(goal.goalId) !== objectiveId) return undefined;
					return proveRequirementChecks({
						state: goal,
						observeEvidence: deps.runtimeBuilder.observeGoalEvidence,
						coverageEngine: deps.getSemanticDecisionEngine,
						isCheckCoverageEstablished: (requirement) =>
							ownerSpecifiedRequirementCheck(deps.sessionManager, goal, requirement),
						runCheck: (check, checkSignal) =>
							runSessionRequirementCheck(check, deps.runtimeBuilder, deps.runtimeBuilder.taskCwd, checkSignal),
						now: () => new Date().toISOString(),
						save: (state, expected) => deps.saveGoalStateSnapshot(state, expected),
						requireVerifiedEvidenceForCompletion: true,
						...(signal ? { signal } : {}),
					});
				}, signal),
			ownedPathDigests: () => deps.mutationLedger.ownedDigests(deps.objectiveMutationId(), deliveryRoot),
			localCommitBranch: () => deps.getLocalCommitBranch(),
			ruleAuthority: () => deps.getRuleAuthority(),
			...(() => {
				const packageIntent = deps.getExecutionCharter()?.delivery.packagePublish ?? false;
				const releaseExecutor = createRepoReleaseDelivery(deps.cwd, {
					npmCommand: deps.settingsManager.getNpmCommand(),
					packageIntent,
					adapters: deps.deployAdapters,
				});
				return releaseExecutor ? { releaseExecutor } : {};
			})(),
			get systemOne() {
				return deps.getSystemOneController() && systemOne;
			},
			...(deps.getExecutionLoopMode() ? { mode: deps.getExecutionLoopMode() } : {}),
		});
	}
	if (stack.adaptiveCapabilities) {
		stack.adaptiveCapabilities.setAdaptationSink((adaptation) => deps.setAdaptationProjection(adaptation));
	}
}
export interface SessionContextCompositionDeps {
	readonly agent: Agent;
	readonly model?: Model<Api>;
	readonly systemPrompt: string;
	readonly unboundToolGrantWarnings: readonly string[];
	readonly skillVault: Pick<SkillVaultController, "previewRequestSystemPrompt">;
	readonly resourceLoader: {
		getExtensions(): {
			extensions: readonly {
				path: string;
				tools: Map<string, unknown>;
				commands: Map<string, unknown>;
			}[];
		};
		getAgentsDiagnostics(): readonly { message: string }[];
	};
	readonly profileFilter: Pick<
		ProfileFilterController,
		"profileDeniedResourceObservations" | "getInertExtensionWarnings"
	>;
	readonly settingsManager: Pick<SettingsManager, "getProfileGrantsOverriddenByUserDisable">;
	applyContextGc(rawMessages: AgentMessage[], writePayloads: boolean, sentPrefixCount: number): ContextGcResult;
	getContextUsage(): ContextUsage | undefined;
	getPromptEnforcementReport(): PromptEnforcementReport;
	getContextCurationStatus(): {
		enabled: boolean;
		telemetry: CurationTelemetrySnapshot;
		lastSkipReason?: string;
	};
	getSpawnedUsage(): SpawnedUsageTotals;
	continuousChat(): ContinuousChatRequestSource;
	getMemoryPromptInclusionReport(): MemoryPromptInclusionReport;
	getCurrentForegroundEnvelope(): CapabilityEnvelope | undefined;
	buildForegroundEnvelopeFromState(): CapabilityEnvelope;
}
export function buildSessionContextCompositionReport(deps: SessionContextCompositionDeps): ContextCompositionReport {
	const rawMessages = deps.agent.state.messages.slice();
	// Diagnostic view (not live send): sentPrefixCount lives inside plan(), so 0 shows full packing potential.
	// Under ICM a request carries the chat frame and the running turn's own messages, never durable history.
	const chatRequest = splitContinuousChatRequest(deps.continuousChat(), rawMessages);
	const gcResult = deps.applyContextGc(chatRequest ? chatRequest.own : rawMessages, false, 0);
	const requestMessages = chatRequest ? [...chatRequest.frame, ...gcResult.messages] : gcResult.messages;
	const requestSystemPrompt = deps.skillVault.previewRequestSystemPrompt(deps.systemPrompt);
	const extensions = deps.resourceLoader.getExtensions().extensions;
	const extensionToolNames = new Set(extensions.flatMap((extension) => [...extension.tools.keys()]));
	const usage = deps.getContextUsage();
	const enforcementItems = deps.getPromptEnforcementReport().items;
	const curationStatus = deps.getContextCurationStatus();
	const spawned = deps.getSpawnedUsage();
	const promptInclusion = deps.getMemoryPromptInclusionReport();
	const memoryEvidenceTokens =
		promptInclusion.status === "included" ? estimateTokensFromChars(promptInclusion.blockChars) : 0;
	// In-place short/hidden projections save vs raw messages; tail overlays add tokens after GC.
	const projectionTokens = (item: (typeof enforcementItems)[number], visibility = item.deliveredVisibility) => {
		const originalChars = item.originalChars ?? 0;
		if (visibility === "hidden") return 50;
		const limit =
			visibility === "short"
				? CONTEXT_VISIBILITY_SHORT_CHARS
				: visibility === "long"
					? CONTEXT_VISIBILITY_LONG_CHARS
					: originalChars;
		return estimateTokensFromChars(Math.min(originalChars, limit) + 256);
	};
	const enforcementSavedTokens = enforcementItems
		.filter(
			(item) =>
				item.enforced &&
				(item.projectionPlacement === "in_place" || item.retainedVisibility !== undefined) &&
				typeof item.originalChars === "number",
		)
		.reduce(
			(sum, item) =>
				sum +
				Math.max(
					0,
					estimateTokensFromChars(item.originalChars ?? 0) -
						projectionTokens(item, item.retainedVisibility ?? item.deliveredVisibility),
				),
			0,
		);
	const enforcementAddedTokens = enforcementItems
		.filter(
			(item) =>
				item.enforced && item.projectionPlacement === "tail_overlay" && typeof item.originalChars === "number",
		)
		.reduce((sum, item) => sum + projectionTokens(item), 0);
	const tools = projectToolsForProvider(deps.agent.state.tools);
	const deferredToolNames = deps.model ? planToolSchemaDisclosure(deps.model, tools).deferredToolNames : undefined;
	return buildContextCompositionReport({
		systemPrompt: requestSystemPrompt ?? "",
		deferredToolNames,
		tools,
		extensionToolNames,
		extensions: extensions.map((extension) => ({
			name: basename(extension.path),
			path: extension.path,
			toolNames: [...extension.tools.keys()],
			commandCount: extension.commands.size,
		})),
		messages: requestMessages,
		providerReportedTokens: usage?.tokens ?? null,
		contextWindow: usage?.contextWindow ?? deps.model?.contextWindow ?? null,
		gc: { packedCount: gcResult.report.packedCount, savedTokens: gcResult.report.savedTokens },
		enforcement: {
			enforcedCount: enforcementItems.filter((item) => item.enforced).length,
			advisoryEvictions: enforcementItems.filter(
				(item) => item.advisory === "brain_irrelevant" && item.deliveredVisibility === "hidden",
			).length,
		},
		curation: {
			enabled: curationStatus.enabled,
			telemetry: curationStatus.telemetry,
			lastSkipReason: curationStatus.lastSkipReason,
		},
		spawned: { cost: spawned.cost, reports: spawned.reports },
		adjustments: { memoryEvidenceTokens, enforcementSavedTokens, enforcementAddedTokens },
		extraObservations: [
			...deps.resourceLoader.getAgentsDiagnostics().map((diagnostic) => diagnostic.message),
			...deps.profileFilter.profileDeniedResourceObservations(),
			...deps.profileFilter.getInertExtensionWarnings(),
			...deps.unboundToolGrantWarnings,
			// Auto-built foreground envelope (observe-only); falls back to live preview before first turn.
			formatForegroundEnvelopeObservation(
				deps.getCurrentForegroundEnvelope() ?? deps.buildForegroundEnvelopeFromState(),
			),
			// A user disable always beats a profile grant — surface the conflict.
			...(["tools", "skills", "prompts", "extensions"] as const).flatMap((kind) =>
				deps.settingsManager
					.getProfileGrantsOverriddenByUserDisable(kind)
					.map(
						(entry) =>
							`profile grants ${kind} "${entry}" but your disable list overrides it (user disable wins; re-enable to use)`,
					),
			),
		],
	});
}
/** Wrap a zero-arg notification callback so repeated invocation across dual commit/dispatch paths fires once. */
function onceCallback(callback: (() => void) | undefined): (() => void) | undefined {
	if (!callback) return undefined;
	let fired = false;
	return () => {
		if (fired) return;
		fired = true;
		callback();
	};
}
/** Register single-shot dispatch/delivery and channel callbacks on an accepted owner input. */
export function bindSubmissionInputOptions<TEnded>(
	options: PromptOptions | undefined,
	ownerInputs: {
		whenDelivered(inputId: string, listener: () => void): void;
		whenUndelivered(inputId: string, listener: (ended: TEnded) => void): void;
	},
	inputId: string | undefined,
	answerInCurrentTurn: (answers: never) => void,
): (() => void) | undefined {
	const onDispatched = onceCallback(options?.onDispatched);
	if (!inputId) return onDispatched;
	const ch = options?.ownerChannel;
	if (ch?.onDelivered) ownerInputs.whenDelivered(inputId, ch.onDelivered);
	if (ch?.onUndelivered) ownerInputs.whenUndelivered(inputId, ch.onUndelivered as (ended: TEnded) => void);
	if (ch?.approval === true) ownerInputs.whenDelivered(inputId, () => answerInCurrentTurn(ch.answers as never));
	if (onDispatched) ownerInputs.whenDelivered(inputId, onDispatched);
	if (options?.onEnded) ownerInputs.whenUndelivered(inputId, options.onEnded as (ended: TEnded) => void);
	return onDispatched;
}
/** Owners for request context planning; late-assigned members are passed as getters. */
export interface SessionProviderRequestContextOwners {
	readonly metacognition?: MetacognitiveHost;
	readonly sessionManager: SessionManager;
	readonly memory: MemoryController;
	readonly pipeline: ContextPipeline;
	readonly selfCompaction: Pick<SelfCompactionController, "guidance">;
	readonly skillVault: SkillVaultController;
	readonly goals: Pick<GoalSessionController, "getGoalTurnContext" | "autoContinueNote">;
	readonly edgeIntent: Pick<SessionEdgeIntentController, "getRunEdgeGrants">;
	readonly ownerInputs: Pick<OwnerInputLedger, "onDelivered">;
	readonly modelRouter: () => Pick<ModelRouterController, "projectTurnContext">;
	readonly reflection: () => Pick<ReflectionController, "previewCurrentTurnCue">;
	readonly runtimeBuilder: () => Pick<RuntimeBuilderPort, "previewTaskAutomationContext">;
	readonly extensionRunner: Parameters<MemoryController["createContextProjection"]>[0];
	readonly getGoalState: () => GoalState | undefined;
	readonly agentDir: () => string;
	readonly cwd: () => string;
	readonly taskProjection: () => TaskRuntimeProjection | undefined;
	/** The foreground run in progress: the submission it belongs to and the origin that decided it. */
	readonly foreground: () => Pick<ForegroundRecoveryController, "getCurrentSubmissionEpoch" | "turnOrigin">;
	readonly onSkillHeadersUpdated?: (reason: string, modelScope?: string) => void;
	readonly warn: (message: string) => void;
}
export interface SessionProviderRequestContext {
	readonly controller: ProviderRequestContextController;
	/** The owner's return brief: built and carried by the controller, merged into the `/status` view. */
	readonly returnBrief: ReturnBriefController;
}
/** Builds the provider request context controller and its return brief controller in plan order. */
export function createSessionProviderRequestContext(
	owners: SessionProviderRequestContextOwners,
): SessionProviderRequestContext {
	const { pipeline, memory, selfCompaction, goals, edgeIntent, skillVault } = owners;
	const returnBrief = new ReturnBriefController({
		getSessionId: () => owners.sessionManager.getSessionId(),
		getAgentDir: owners.agentDir,
		getCwd: owners.cwd,
		now: () => Date.now(),
		ownerInputs: owners.ownerInputs,
		sessionManager: owners.sessionManager,
		taskProjection: owners.taskProjection,
		currentSubmissionEpoch: () => owners.foreground().getCurrentSubmissionEpoch(),
		liveRun: () => owners.foreground().turnOrigin.live(),
		warn: owners.warn,
	});
	const controller = new ProviderRequestContextController({
		steering:
			owners.metacognition &&
			new MetacognitiveSteering(
				owners.metacognition,
				"root",
				() => {
					const epoch = owners.foreground().getCurrentSubmissionEpoch();
					if (epoch === undefined) return undefined;
					return {
						sessionId: owners.sessionManager.getSessionId(),
						cwd: owners.cwd(),
						attemptId: `submission:${epoch}`,
					};
				},
				undefined,
				pipeline.steeringBudget,
			),
		// A side trip reads its small brief, never the transcript (see ModelRouterController.projectTurnContext).
		transformBase: async (messages) => owners.modelRouter().projectTurnContext(messages),
		transformExtensions: memory.createContextProjection(owners.extensionRunner),
		runContextAudit: (messages, transients) => pipeline.runContextAudit(messages, transients),
		runPromptPolicyPlanning: (report) => pipeline.runPromptPolicyPlanning(report),
		previewContextProjection: (messages) => pipeline.previewContextProjection(messages),
		commitContextProjection: (projection) => pipeline.commitContextProjection(projection),
		runMemoryRetrieval: (messages) => memory.runMemoryRetrieval(messages),
		applyContextGc: (messages, writePayloads, frozenBelow, frame) =>
			pipeline.applyContextGc(messages, writePayloads, frozenBelow, undefined, frame),
		correlatePromptPolicyWithContextGc: (report, shadow) =>
			pipeline.correlatePromptPolicyWithContextGc(report, shadow),
		runPromptEnforcement: (messages, report, context) =>
			pipeline.runPromptEnforcement(messages, report, undefined, context),
		enqueueRelevanceCuration: (messages, report) => pipeline.enqueueRelevanceCuration(messages, report),
		maybeDrainBrainCuration: () =>
			pipeline.maybeDrainBrainCuration((type, data) => runOrQueueCustomEntry(owners.sessionManager, type, data)),
		appendMemoryEvidence: (messages, report, wire) => memory.appendPromptMemory(messages, report, wire),
		previewReflectionCue: () => owners.reflection().previewCurrentTurnCue(),
		previewTaskDirectoryContext: () => captureSessionTaskDirectoryContext(owners.sessionManager),
		previewTaskAutomationContext: () => owners.runtimeBuilder().previewTaskAutomationContext(),
		previewReturnBrief: () => returnBrief.previewReturnBrief(),
		previewSelfCompactionGuidance: () => selfCompaction.guidance(),
		getGoalState: owners.getGoalState,
		previewTaskStepsContext: () => captureSessionTaskStepsContext(owners.sessionManager),
		skillVault,
		skillDiscovery: skillVault,
		discoverTurnSkillHeaders: (prompt, signal) => skillVault.discoverForTurnPrompt(prompt, { signal }),
		onSkillHeadersUpdated: owners.onSkillHeadersUpdated,
		getGoalTurnContext: () => goals.getGoalTurnContext(),
		getGoalAutoContinueNote: () => goals.autoContinueNote(),
		getEdgeGrants: () => edgeIntent.getRunEdgeGrants(),
		applyPathAliases: (messages) => pipeline.applyPathAliases(messages),
	});
	return { controller, returnBrief };
}
/** The observation count a lesson carries. Skill updates are never observation-counted, so they count 0. */
function observedCountOf(agentDir: string, lesson: LessonCandidate): number {
	if (lesson.layer === "skill") return 0;
	return ObservationStore.forAgentDir(agentDir, { readOnly: true }).get(observationKey(lesson.layer, lesson.summary));
}
/** Routes one batch's lessons via System One boolean judgments; undefined when no engine is bound. */
function createLessonRoutePort(owners: {
	readonly agentDir: () => string;
	readonly engine: () => SemanticDecisionEngine | undefined;
}): AutoLearnApplyPorts["routeLesson"] {
	const engine = owners.engine();
	if (engine === undefined) return undefined;
	const judge: LessonJudge = {
		async noul(question, context, signal) {
			try {
				const program = createDecisionProgram({
					id: "auto-learn-lesson-route",
					decisions: [{ kind: "boolean", id: "judgment", instruction: question }],
				});
				const evaluation = await engine.evaluate(
					program,
					{ lesson: context },
					{ signal, consequence: "low", occupancy: "background" },
				);
				const probability = noulProbability((evaluation.results as Readonly<Record<string, unknown>>).judgment);
				return probability === undefined
					? { error: "System One returned no probability for the lesson judgment" }
					: { probability };
			} catch (error) {
				signal?.throwIfAborted();
				return { error: error instanceof Error ? error.message : String(error) };
			}
		},
	};
	return (lesson, facts) => {
		const agentDir = owners.agentDir();
		return routeLesson({
			agentDir,
			candidate: lesson,
			facts: {
				observedCount: observedCountOf(agentDir, lesson),
				skillLoadedThisSession: facts.skillLoadedThisSession,
			},
			judge,
			now: Date.now(),
		});
	};
}
/** Bind learner writes to this session, reading the active model and effort again at the write boundary. */
export function createSessionAutoLearnPorts(
	session: Pick<AgentSession, "model" | "thinkingLevel" | "skillVault">,
	settingsManager: AutoLearnApplyPorts["settingsManager"] & {
		getLearningPolicySettings?(): ResolvedLearningPolicySettings;
		getEdgeSettings?(): ResolvedEdgeSettings;
	},
	agentDir: string,
	cwd: string,
	reflection: Pick<
		ReflectionController,
		"captureLearningContext" | "applyLearnerWrites" | "applySkillEvolution" | "assessEvolution"
	>,
	engine: () => SemanticDecisionEngine | undefined,
	reviewedSkillComparison: boolean,
): AutoLearnApplyPorts {
	return {
		reviewedSkillComparison,
		skillContext: () => activeAutoLearnSkillContext(agentDir, cwd, session.model, session.thinkingLevel),
		context: reflection.captureLearningContext(),
		settingsManager,
		skillVault: session.skillVault,
		applySkillEvolution: reflection.applySkillEvolution,
		assessEvolution: reflection.assessEvolution,
		applyWrites: (rawWrites, id, guard) => reflection.applyLearnerWrites(rawWrites, { runId: id, guard }),
		routeLesson: createLessonRoutePort({ agentDir: () => agentDir, engine }),
		agentsMdStewardship: {
			agentDir,
			cwd,
			getLearningPolicy: () => settingsManager.getLearningPolicySettings?.() ?? {},
			getExplicitRepoTier: () => settingsManager.getEdgeSettings?.().repoTier,
		},
	};
}
/** Goal state writes from worker proof and host checks; failures warn without failing saved claims or attempts. */
export function createGoalProofWrites(deps: {
	/** The session the checks run for: its confinement and credential boundary admit them, its commands' environment runs them. */
	requirementCheckSession(): RequirementCheckSession;
	getGoalState(): GoalState | undefined;
	getSessionManager(): SessionManager;
	saveGoalState(state: GoalState, expected: GoalStateRevision): string;
	getTaskRuntimeSnapshot(): TaskRuntimeProjection | undefined;
	getWorkerClaimSnapshots(): readonly WorkerClaim[];
	warn(message: string): void;
	coverageEngine: GoalProofWriter["coverageEngine"];
	isCheckCoverageEstablished: GoalProofWriter["isCheckCoverageEstablished"];
}): {
	/** Makes accepted worker proof citable by the goal's completion account, after every claim save and review acknowledgement. */
	currentWorkerEvidenceIds(goal: GoalState): ReadonlySet<string>;
	recordAcceptedWorkerEvidence(): void;
	/** Runs the host's own checks for a worker attempt and records a passing one as the goal's proof of its requirement. */
	readonly hostRequirementChecks: HostRequirementChecks;
} {
	const guarded = (failure: string, write: () => void): void => {
		try {
			write();
		} catch (error) {
			deps.warn(`${failure}: ${error instanceof Error ? error.message : String(error)}`);
		}
	};
	return {
		currentWorkerEvidenceIds: (goal) =>
			currentWorkerEvidenceIds(goal, deps.getTaskRuntimeSnapshot(), deps.getWorkerClaimSnapshots()),
		recordAcceptedWorkerEvidence: () =>
			guarded("Worker evidence for the goal was not recorded", () =>
				recordAcceptedWorkerRequirementEvidence({
					getGoalState: deps.getGoalState,
					saveGoalState: deps.saveGoalState,
					getTaskRuntimeSnapshot: deps.getTaskRuntimeSnapshot,
					getWorkerClaimSnapshots: deps.getWorkerClaimSnapshots,
					warn: deps.warn,
				}),
			),
		hostRequirementChecks: {
			run: (check, cwd, signal) => runSessionRequirementCheck(check, deps.requirementCheckSession(), cwd, signal),
			recordProof: (input) =>
				recordHostRequirementCheckProof(
					{
						...deps,
						hasRecordedEvidence: (goal, evidenceId) =>
							hasRecordedGoalEvidence(deps.getSessionManager(), goal, evidenceId),
					},
					input,
				),
		},
	};
}
/** Host-config subset passed to the lane controller (bot id, run bounds, model holds, watch env). */
export function sessionHostLaneDeps(
	config: AgentSessionConfig,
): Pick<
	BackgroundLaneControllerDeps,
	"hostedChannels" | "botAgentId" | "runCostBound" | "runModelHold" | "watchCommandBase"
> {
	return {
		hostedChannels: config.hostedChannels,
		botAgentId: config.standing.kind === "bot" ? config.standing.agentId : undefined,
		runCostBound: config.workerRunCostBound,
		runModelHold: config.workerRunModelHold,
		watchCommandBase: config.watchCommandBase,
	};
}
/** Builds the ICM summary compaction adapter with shared spend tracking, self-monitoring notices, and failure feedback. */
export function createSessionContinuousChatCompactionAdapter(deps: {
	readonly agentDir: string;
	readonly settingsManager: SettingsManager;
	readonly modelRegistry: ModelRegistry;
	readonly timer: TimerPort;
	getForegroundRecovery(): ForegroundRecoveryController;
	readonly accountModels: AccountModelCatalog;
	readonly historyModels: Parameters<typeof validateContinuousChatSummaryModel>[1];
	getUsage(): SessionSemanticUsageDelivery;
	complete: Parameters<typeof createContinuousChatCompactionAdapter>[0]["complete"];
	prefixHead(): ContinuousChatPrefixSnapshot;
	observeNotice(kind: HarnessNoticeKind, read: () => HarnessNoticeObservation | undefined): void;
}): ContinuousChatCompactionAdapterPort {
	return createContinuousChatCompactionAdapter({
		usage: deps.getUsage,
		complete: deps.complete,
		prefixHead: deps.prefixHead,
		spend: sessionContinuousChatSpendMeter(
			continuousChatSpendFile(deps.agentDir),
			() => readContinuousChatSettings(deps.settingsManager).maxUsdPerDay,
			deps.timer,
			deps.modelRegistry,
		),
		summary: () =>
			validateContinuousChatSummaryModel(readContinuousChatSettings(deps.settingsManager), deps.historyModels),
		billing: deps.modelRegistry,
		onModelFailure: async (model, errorMessage, receipt) => {
			const message = errorMessage ?? "";
			const classified = classifyFailure({ message, provider: model.provider });
			if (classified.reason === "billing_or_quota") {
				deps.getForegroundRecovery().markModelExhausted(`${model.provider}/${model.id}`, classified.retryAfterMs);
			} else if (classified.reason === "model_unsupported" && receipt) {
				await deps.accountModels.markRefused(receipt, message);
			}
		},
		onAccountingHoldObserved: (hold) =>
			deps.observeNotice("continuous-chat-accounting", () => continuousChatAccountingNotice(hold)),
	});
}
