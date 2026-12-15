import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Api, Model } from "@caupulican/pi-ai";
import { getSupportedThinkingLevels } from "@caupulican/pi-ai/models";
import { harnessLog } from "../../kernel/harness-log.ts";
import { type AgentMessage, decodeExecutionContext, type ExecutionContext } from "../../kernel/index.ts";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import { causeHeadline } from "../../kernel/utils/error-text.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import type { WorkerDelegationRunOutcome } from "../agent-session-contracts.ts";
import { BoundedCompletionFailureError } from "../autonomy/bounded-completion.ts";
import type { WorkerClaim, WorkerHostFinding, WorkerRequest } from "../autonomy/contracts.ts";
import {
	buildToolkitScriptOperation,
	classifyAllEdgeOperations,
	classifyOutwardEdgeOperations,
	edgeBlockReason,
	isEdgeOperationGranted,
	thirdPartyEdgeRefusal,
} from "../autonomy/edge-policy.ts";
import { laneCapabilityEnvelope } from "../autonomy/lane-envelope.ts";
import { getHarnessWriteProtectedPaths, thirdPartyProtectedWritePaths } from "../autonomy/lane-private-paths.ts";
import { createLaneToolSurface } from "../autonomy/lane-tool-surface.ts";
import { isActiveLaneStatus, isLaneTerminalStatus, type LaneRecord } from "../autonomy/lane-tracker.ts";
import { ProtectedPathWatch } from "../autonomy/protected-path-watch.ts";
import {
	AUTONOMY_TELEMETRY_EVENT_TYPES,
	emitWorkerInfraDegradedTelemetry,
	emitWorkerTerminalTelemetry,
} from "../autonomy/telemetry-events.ts";
import { listReapedProcesses } from "../autonomy/worker-run-environment.ts";
import {
	createWorkerToolAdapterRegistry,
	WORKER_TOOL_ADAPTER_NAMES,
	type WorkerToolAdapterSources,
} from "../autonomy/worker-tool-adapter-registry.ts";
import type { ToolDecision } from "../autonomy-status/tool-manifest.ts";
import { sameTaskBrief } from "../comms/comms-records.ts";
import { mapToolNamesForPlatform, STABLE_SHELL_TOOL_NAME } from "../default-tool-surface.ts";
import { type HostEventSubscriptionInput, parseHostEventSubscriptions } from "../events/host-event-contract.ts";
import { chooseHostRouteProfile, MAX_ROUTE_CHOICE_REQUEST_CHARACTERS } from "../expert-routing/system-one-choice.ts";
import { exhaustedTaskFitReason, type WorkerTaskFitVerdict } from "../expert-routing/worker-task-fit-exits.ts";
import { formatWorkerTaskFitnessFailure } from "../expert-routing/worker-task-fitness.ts";
import {
	decideWorkerDispatch,
	FOREGROUND_HOLD_WAIT,
	readinessWait,
	reservationWait,
	type WorkerDispatchAdmissionPort,
	type WorkerDispatchWait,
} from "../fleet/admission-bridge.ts";
import type { FleetAllowancePort } from "../fleet/capacity/allowance-room.ts";
import { SessionFleetScheduler } from "../fleet/fleet-scheduler.ts";
import { type GoalState, isGoalExecutionActive } from "../goals/goal-state.ts";
import type { HarnessNoticeKind, HarnessNoticeObservation } from "../harness-notice.ts";
import {
	type KnowledgeGrant,
	type KnowledgeGrantReference,
	parseKnowledgeGrantReferences,
} from "../memory/knowledge-grant.ts";
import { WORKER_MEMORY_BROKER_TOOL_NAME_SET, WORKER_MEMORY_READ_TOOL_NAME } from "../memory/worker-memory-tools.ts";
import { configuredModelCapabilityProfile, resolveWorkerOutputTokenCeiling } from "../model-capability.ts";
import { isLocalExecutionModel } from "../models/model-endpoint.ts";
import { formatModelBinding } from "../models/model-identity.ts";
import {
	assertCurrentGoalObjective,
	ObjectiveExecutionInterruptedError,
} from "../objective-execution/current-objective-execution.ts";
import { refuseLocalPush } from "../objective-execution/local-commit-delivery.ts";
import { sharesRepository } from "../objective-execution/repo-delivery-fingerprint.ts";
import {
	conversationTurnOrigin,
	nativeAgentIdForAttempt,
	workerIdForAttempt,
} from "../orchestration/attempt-agent-identity.ts";
import { providerUsageFromAttemptUsage } from "../orchestration/attempt-usage.ts";
import type {
	AgentBindingContract,
	AttemptUsageSnapshot,
	ExecutionGrant,
	OrchestrationDispatchRequest,
	OrchestrationModelBinding,
	OrchestrationProfile,
	ResourcePointer,
	WorkerExecutionContract,
	WorkerRole,
} from "../orchestration/contracts.ts";
import { ledgerSkip, RungRefusedError, type StartedDelegationAttempt } from "../orchestration/delegation-ledger.ts";
import { assertObjectiveRouteOwner } from "../orchestration/dispatch-request-fields.ts";
import type { ModelTransferRecord } from "../orchestration/model-transfer.ts";
import { costCeilingUsd, envelopeCostBudget, isMeteredSpend } from "../orchestration/risk-budget.ts";
import { SessionTaskProfileStore } from "../orchestration/session-task-profile-store.ts";
import {
	assertSpecialistContextClaim,
	type SpecialistContextClaim,
} from "../orchestration/specialist-context-ownership.ts";
import { TaskProfileWriter } from "../orchestration/task-profile-writer.ts";
import type { AttemptRuntimeState, TaskRuntimeProjection } from "../orchestration/task-runtime.ts";
import {
	attemptAwaitingLease,
	attemptAwaitsDispatch,
	isLeasedOrRunningAttemptStatus,
	NONTERMINAL_WORKER_ATTEMPT_STATUSES,
} from "../orchestration/task-runtime-state.ts";
import { type VerifierVerdict, verdictOfReasonCode, verdictReasonCode } from "../orchestration/verification-verdict.ts";
import { goalObjectiveId } from "../orchestration/work-state-projection.ts";
import type { WorkerContextForkReference } from "../orchestration/worker-context-fork-reference.ts";
import { verifierWorkerExecutionContract, workerPromptSoul } from "../orchestration/worker-execution-contract.ts";
import {
	isPinBypass,
	pinnedModelSkipReason,
	resolveWorkerModelPin,
	type WorkerModelPinPolicy,
} from "../orchestration/worker-model-pins.ts";
import {
	assertWorkerReceiptAdmission,
	inheritWorkerReceiptAdmission,
	retainWorkerReceiptAdmission,
} from "../orchestration/worker-receipt-origin.ts";
import { captureWorkerReceiptFacts } from "../orchestration/worker-result-receipts.ts";
import { PROACTIVITY_TOOL_NAME } from "../proactivity/proactivity-tool.ts";
import { resolveProviderAccountKey } from "../provider-admission/account-key.ts";
import { isEmergencyStopEngaged } from "../provider-admission/emergency-stop.ts";
import { ProviderLimitStore } from "../provider-admission/limit-state.ts";
import { BUILT_IN_PROVIDER_DISPLAY_NAMES } from "../provider-display-names.ts";
import { registerInFlightWork } from "../reload-blockers.ts";
import { placedJobRef } from "../remote/job-protocol.ts";
import { linkedTurnLiabilities } from "../remote/leader-liabilities.ts";
import { TypeSafeEvidenceStore } from "../review/typesafe-evidence-store.ts";
import { RuntimeGenerationAdmissionError, runtimeGenerationAdmission } from "../runtime-generation-admission.ts";
import { boundedRedactedDiagnosticText } from "../security/secret-text.ts";
import { getActiveSessionBranchEntries } from "../session-snapshot.ts";
import type { ResolvedWorkerDelegationSettings } from "../settings/settings-schema.ts";
import { isSystemOneEnabled } from "../system-one/access.ts";
import { collectWorkerReportClaimReceipts } from "../system-one/claim-delivery.ts";
import { sessionSystemOneReviewerDeps } from "../system-one/session-source.ts";
import { SYSTEM_ONE_TOOL_NAME } from "../system-one/tool-names.ts";
import { executeToolkitScript } from "../toolkit/script-runner.ts";
import { disposeShellExecutionSessionAndWait } from "../tools/shell-execution-session.ts";
import { boundedLine } from "../util/bounded-line.ts";
import { AsyncRetainedReleases, type ReleaseAttemptResult, RetainedReleases } from "../util/resource-release.ts";
import { BotGroupWorkerIsolation } from "./bot-group-worker-isolation.ts";
import { BOT_MESSAGE_TOOL_NAME, type BotMessageDirectory } from "./bot-message-contract.ts";
import { createBotMessageBroker } from "./bot-message-directory.ts";
import type { PreparePlanBot } from "./bot-plan-target.ts";
import { isIsolatedGroupBotRuntimeId } from "./bot-runtime-id.ts";
import { type BotSessionCompilation, compileBotSessionContract } from "./bot-session-compile.ts";
import { importRecordedParentWrites } from "./foreground-parent-writes.ts";
import { unmetGoalDependencyReason } from "./goal-dependency-gate.ts";
import { LaneMemoryCapacityTracker } from "./lane-memory-capacity.ts";
import type { ParentExecutionContext } from "./parent-execution-context.ts";
import { RequestCostBounds, withAttemptCostCeiling } from "./request-cost-bounds.ts";
import {
	type SanitizedContextForkMessage,
	type SanitizedContextForkMode,
	selectSanitizedContextFork,
} from "./sanitized-context-fork.ts";
import {
	getWorkerClaimSnapshots,
	readWorkerClaimSnapshotForAttempt,
	type WorkerClaimSnapshotPayload,
} from "./session-worker-claim.ts";
import { applyWorkerActions } from "./worker-actions.ts";
import { type WorkerAgentControlPort, type WorkerGrantSummary, workerAgentMessageId } from "./worker-agent-control.ts";
import { WorkerAgentControlCoordinator } from "./worker-agent-control-coordinator.ts";
import { createWorkerAttemptExecutor } from "./worker-attempt-executor.ts";
import {
	bindCompiledToolSurface,
	bindCompiledWorker,
	defaultWorkerRole,
	previewWorkerModel,
	resolveWorkerAuthority,
	type WorkerAuthorityRequest,
	type WorkerAuthorityResolution,
	type WorkerAuthorityResolutionInput,
} from "./worker-authority-resolver.ts";
import { workerBatchHeadroom, workerFleetRoomInput } from "./worker-batch-preflight.ts";
import { allocateWorkerBirth } from "./worker-birth-allocation.ts";
import {
	applySettledInconclusiveToClaim,
	isReadOnlySurveyClaim,
	isVerificationPending,
	MAX_WORKER_CLAIM_BLOCKER_CHARS,
	rejudgedOutcome,
	withoutVerificationPending,
	withVerificationPending,
} from "./worker-claim.ts";
import { handoffUnfinishedContexts } from "./worker-close-handoff.ts";
import {
	openWorkerBirthContext,
	type WorkerContextForkSnapshot,
	WorkerContextForkStore,
	workerContextModelIdentity,
} from "./worker-context-fork-store.ts";
import { resolveWorkerContextInheritanceMode } from "./worker-context-inheritance-policy.ts";
import {
	laneCompactionReserveTokens,
	workerConversationRetentionPolicy,
} from "./worker-conversation-compaction-policy.ts";
import {
	agentConversation,
	type WorkerConversation,
	type WorkerConversationRoots,
	WorkerConversationStore,
} from "./worker-conversation-store.ts";
import { WorkerCredentialHealth, type WorkerModelMove, WorkerStartSettlement } from "./worker-credential-health.ts";
import {
	admitWorkerAuthority,
	carriesOwnOrigin,
	parseWorkerParallelWorkIntent,
	startsOwnWorker,
	type WorkerDelegationRequest,
	type WorkerFanoutAdmissionMember,
} from "./worker-delegation-request.ts";
import type { WorkerDelegationResourceSnapshot } from "./worker-delegation-resource-snapshot.ts";
import { WorkerDirectoryAdmission, workerPreflightSignal } from "./worker-directory-admission.ts";
import { WorkerDispatchScheduler } from "./worker-dispatch-scheduler.ts";
import { admittedRerunPlacement, lanePlacementAt, taskAndSuccessors } from "./worker-escalation.ts";
import {
	buildWorkerExecutionPlan,
	compileWorkerExecutionGrant,
	contextFilesWithinReadScope,
	narrowWorkerExecutionPlan,
	type WorkerExecutionPlan,
	withoutOwnerMemory,
	workerExecutionContractFromPlans,
	workerMemoryScopeRefusal,
	workerPlanReadsKnowledge,
} from "./worker-execution-policy.ts";
import {
	deriveFanoutGroups,
	type FanoutGroupReport,
	fanoutGroupOfLane,
	raceLosersToCancel,
	raceLostReasonCode,
} from "./worker-fanout.ts";
import {
	type FreshWorkerAdmission,
	preserveWorkerAdmissionRoute,
	type WorkerAdmission,
	WorkerFitRoute,
	type WorkerFitRoutePort,
} from "./worker-fit-route.ts";
import {
	evaluateNewWorkerAdmission,
	evaluateReusableWorkerTaskAdmission,
	pendingVerifierSlots,
	resolveWorkerFleetLimits,
} from "./worker-fleet-limits.ts";
import type { WorkerLaneIsolation } from "./worker-lane-isolation.ts";
import { attemptVerification, latestTaskAttempt, projectWorkerAttemptLaneRecord } from "./worker-lane-projection.ts";
import { WorkerLeaseHeartbeat } from "./worker-lease-heartbeat.ts";
import { type PendingVerificationRecovery, WorkerLifecycle } from "./worker-lifecycle.ts";
import { WorkerModelFailover } from "./worker-model-failover.ts";
import { WorkerModelHandoffCoordinator } from "./worker-model-handoff.ts";
import {
	admitWorkerTransfer,
	type ModelTransferPreflight,
	preflightWorkerTransfer,
	transferTaskInstructions,
} from "./worker-model-transfer-admission.ts";
import {
	applyWorkerHostFindings,
	interruptedWorkerMutationFields,
	retainCancelledWorkerMutationClaim,
} from "./worker-mutation-evidence.ts";
import {
	contractGrantsChildren,
	type NestedWorkerStart,
	type NestedWorkerStartOutcome,
	narrowWorkerShipmentContext,
} from "./worker-nested-start.ts";
import type { WorkerNotificationCoordinator } from "./worker-notification-coordinator.ts";
import { WorkerOutcomeFollowUp } from "./worker-outcome-follow-up.ts";
import { workerHostScope } from "./worker-parent-ceiling.ts";
import { sharedRootWorkerFork } from "./worker-prefix-warmer.ts";
import { createLocalWorkerProcessOwnerId } from "./worker-process-owner.ts";
import {
	buildVerifierRequestForSnapshot,
	type ResolvedWorkerProfile,
	type ResolvedWorkerProfilePreset,
	resolvedReviewOf,
	resolveModelRouteSource,
	reviewScopeFromRequest,
	verifierExcludeLeadModels,
	verifierSameModelWarning,
	WorkerProfileResolver,
	workerProfileRoleRefusal,
} from "./worker-profile-resolver.ts";
import { type WorkerProjectAdmission, WorkerProjectDirectory } from "./worker-project-directory.ts";
import { withWorkerQueueState } from "./worker-queue-view.ts";
import { startWorkerQueueWakes } from "./worker-queue-wakes.ts";
import { assertQueuedWorkerContextRecoverable } from "./worker-queued-context-recovery.ts";
import { recordWorkerReceiptAcceptance } from "./worker-receipt-acceptance.ts";
import { WorkerRecoveryCoordinator, type WorkerRecoveryDispatchResult } from "./worker-recovery-coordinator.ts";
import { hostVerifiedChecks, reportCapabilitiesOf, workerReportClaimText } from "./worker-report.ts";
import { stripContinuousChatZoomDirectives } from "./worker-request-planner.ts";
import { selectWorkerResourcePointers } from "./worker-resource-catalog.ts";
import { materializeWorkerResourceBundle } from "./worker-resource-materializer.ts";
import { type WorkerRunOutcome, workerRunTerminalFields } from "./worker-runner.ts";
import { captureWorkerSavedIntent, parseWorkerSavedIntent, type WorkerSavedIntent } from "./worker-saved-intent.ts";
import {
	describeWorkerSpecialization,
	sameWorkerSpecialization,
	selectReusableWorkerSpecialist,
	type WorkerSpecialistReuseDecision,
	type WorkerSpecializationFingerprint,
	workerContractWorkspaceRoot,
	workerSpecializationWorkspaceRoots,
} from "./worker-specialization-match.ts";
import {
	type InFlightWorkerStart,
	type QueuedWorkerAttemptOutcome,
	type WorkerStartAdmission,
	type WorkerStartMaterialized,
	WorkerStartPhases,
} from "./worker-start-phases.ts";
import { findSimilarActiveWorkerLanes } from "./worker-task-similarity.ts";
import { finalizeWorkerClaim } from "./worker-terminal-finalizer.ts";
import {
	type WorkerTerminalHandoff,
	WorkerTerminalHandoffCoordinator,
	type WorkerTerminalHandoffDelivery,
} from "./worker-terminal-handoff-coordinator.ts";
import { WORKER_TRANSCRIPT_REFERENCE_PREFIX } from "./worker-transcript-reference.ts";
import { assertTransferClaimRecoverable, canControlTransferSource } from "./worker-transfer-source.ts";
import { collectWorkerTreeBudgetSeeds, workerTreeCanAdmitAttempt } from "./worker-tree-budget-coordinator.ts";
import { WorkerWriteOverlapTracker } from "./worker-write-overlap.ts";
import {
	WorkerWriteReservationCoordinator,
	type WorkerWriteReservationWaitYield,
} from "./worker-write-reservation-coordinator.ts";

/** The owner's own authority a worker whose words came from a third party is not given at a tool call (see the resolver's `thirdParty`). */
const THIRD_PARTY_WITHHELD_TOOL_NAMES: ReadonlySet<string> = new Set([PROACTIVITY_TOOL_NAME, BOT_MESSAGE_TOOL_NAME]);

/** Bounded, worker-attributed description of processes stopped when a worker ended. */
function describeReapedWorkerProcesses(laneId: string, processes: readonly string[]): string {
	return `Worker ${laneId} ended with ${processes.length} process(es) still running; they were stopped (${listReapedProcesses(processes)}). A worker leaves nothing behind: start a durable long-running process from the root (bash with background: true; tool_task inspects it), or have the worker report that it needs one.`;
}

export interface WorkerDelegationControllerDeps extends ParentExecutionContext {
	readonly prepareBot?: PreparePlanBot;
	onBackgroundActivity?(): void;
	createBotMessageDirectory?(senderAgentId: string, attemptId: string): BotMessageDirectory;
	/** The session's durable bot binding identifies group runtimes, including follow-ups and recovered attempts. */
	isGroupBotRuntime?(agentId: string): boolean;
	isRecoveryReady?(): boolean;
	/** The subscription allowance the fleet's room reads per worker account; absent leaves that term unbounded. */
	fleetAllowance?: FleetAllowancePort;
	/** The fleet queue metadata's file key; the session id when absent. A second host on the same session names its own. */
	fleetQueueKey?: string;
	/** The session's owner notices (once per episode); absent where no notice can be kept. */
	observeHarnessNotice?(kind: HarnessNoticeKind, read: () => HarnessNoticeObservation | undefined): boolean;
}

interface PreparedWorkerAttempt {
	record: LaneRecord;
	attempt?: AttemptRuntimeState;
}

type WorkerRunSource = { record: LaneRecord; admission?: never } | { record?: never; admission: FreshWorkerAdmission };

interface PreparedWorkerAgent {
	conversation: WorkerConversation;
	resources: readonly ResourcePointer[];
	resourceSystemPrompt: string;
}

interface ProjectSelection {
	admission: Exclude<WorkerProjectAdmission, { kind: "unavailable" }>;
	consumed: boolean;
}

type PreparedWorkerRun = QueuedWorkerAttemptOutcome & {
	replayed?: true;
	completion?: Promise<WorkerDelegationRunOutcome>;
	/** Settles once the running worker's start credentials resolved or failed, with the moves made on the way. */
	startSettled?: Promise<readonly WorkerModelMove[]>;
};

/** What the host knows about a running worker without asking the worker. */
type InFlightWorkerLedger = {
	changedFiles: Set<string>;
	sealChangedFiles: () => readonly string[];
	getUsage: () => AttemptUsageSnapshot;
	/** What the host observed about this worker so far (concurrent-write overlap, protected-path changes). */
	getHostFindings: () => readonly WorkerHostFinding[];
	request: WorkerRequest;
	handle: StartedDelegationAttempt;
	cwd: string;
};

export type { WorkerDelegationResourceSnapshot } from "./worker-delegation-resource-snapshot.ts";

/**
 * A worker resource release this controller retains for retry.
 * - `execution`: a physically settled run whose bookkeeping or project release failed. It still holds its specialist
 *   execution hold and project claim; the retry resumes from the failed steps, then releases the claim and the hold.
 * - `project`: a project claim released outside an execution (a cancelled child, a settled admission) whose release
 *   failed. Retained so the claim is not left to the next owner while this process still owns it.
 */
type RetainedWorkerRelease =
	| {
			readonly kind: "execution";
			readonly agentId: string;
			readonly conversation: WorkerConversation;
			/** Bookkeeping steps that failed, by label, retried in order before the project release. */
			readonly failedSteps: Map<string, () => void>;
			readonly releaseExecutionResources: () => void;
	  }
	| { readonly kind: "project"; readonly agentId: string };

const WORKER_ADMISSION = { kind: "lane", label: "worker admission" } as const;

/** The longest release cause a refused start quotes. */
const MAX_RETAINED_RELEASE_CAUSE_CHARS = 240;

/** A release cause as a refusal quotes it: one line, bounded (head and tail kept, never cut inside a path). */
function boundedReleaseCause(cause: string): string {
	return boundedLine(cause, MAX_RETAINED_RELEASE_CAUSE_CHARS);
}

export class WorkerDelegationController {
	private readonly groupIsolation = new BotGroupWorkerIsolation(
		(id) => this.deps.isGroupBotRuntime?.(id) === true,
		(id) => this.lifecycle.getAgent(id)?.rootAgentId,
	);
	private readonly fitRoute = new WorkerFitRoute(this.fitRoutePort());
	private readonly knowledgeGrants = new WeakMap<readonly KnowledgeGrantReference[], KnowledgeGrant>();
	private readonly schedulerPreflight = Symbol("worker scheduler preflight");
	private readonly deps: WorkerDelegationControllerDeps;
	private readonly workerAbort = new AbortController();
	/** Actual admitted continuations and execution promises, independent of durable lane status. */
	private readonly workerCompletions = new Map<Promise<unknown>, "ingress" | "execution">();
	private readonly pendingRetiredLaneReleases = new Set<string>();
	/** Timed-out physical calls retain ownership without making shutdown wait indefinitely. */
	private readonly pendingPhysicalCleanups = new Set<
		Readonly<Pick<StartedDelegationAttempt, "attemptId" | "leaseId" | "fencingToken">>
	>();
	private physicalCleanupClosed = false;
	private readonly shutdownErrors = new Set<unknown>();
	private shutdownCompletion: Promise<void> | undefined;
	private readonly directories = new WorkerDirectoryAdmission();
	private readonly lifecycle: WorkerLifecycle;
	private profileResolver: WorkerProfileResolver | undefined;
	private taskProfileStore: SessionTaskProfileStore | undefined;
	private taskProfileWriter: TaskProfileWriter | undefined;
	private readonly recovery: WorkerRecoveryCoordinator;
	/** Lazily created; publishes the worker retry ladder's rate-limit waits machine-wide. */
	private providerLimitStore: ProviderLimitStore | undefined;
	/** Stored-credential facts per worker model provider, and the owner's one notice per expired login. */
	private readonly credentialHealth = new WorkerCredentialHealth({
		getAuthStorage: () => this.deps.getModelRegistry().authStorage,
		getProviderDisplayName: (provider) =>
			BUILT_IN_PROVIDER_DISPLAY_NAMES[provider] ?? this.deps.getModelRegistry().getProviderDisplayName(provider),
		observeNotice: (kind, read) => this.deps.observeHarnessNotice?.(kind, read) ?? false,
	});
	/** Where a worker moves when its model cannot take work, past unfit candidates and those its run is held off. */
	private readonly modelFailover = new WorkerModelFailover({
		resolver: () => this.getWorkerProfileResolver(),
		activeAttempt: (laneId) => this.lifecycle.getActiveAttempt(laneId),
		snapshot: () => this.lifecycle.getTaskRuntimeSnapshot(),
		unfitFor: (attemptId) => this.fitRoute.unfitFor(attemptId),
		credentialHealth: this.credentialHealth,
		isSubscription: (model) => this.deps.getModelRegistry().isUsingSubscription(model),
		scheduleRetry: (request) => this.recovery.scheduleAttemptRetry(request),
		runModelHold: (attempt, snapshot, model) => this.deps.runModelHold?.(attempt, snapshot, model),
		markModelExhausted: (model, retryAfterMs) => this.deps.markModelExhausted?.(model, retryAfterMs),
		warn: (message) => this.safeWarn(message),
	});
	private readonly notifications: WorkerNotificationCoordinator;
	private readonly scheduler: WorkerDispatchScheduler;
	private readonly laneAbortControllers = new Map<string, AbortController>();
	/**
	 * Attempts admission already cleared past the local-foreground hold. Preflight finishes after the
	 * clearance, so a foreground turn that began in between must not park an attempt that was admitted
	 * while the foreground was idle. Dropped when the attempt starts running.
	 */
	private readonly foregroundHoldCleared = new Set<string>();
	private readonly shellSessionKeys = new Set<string>();
	/** Sole logical-agent control/mailbox owner; execution only calls its narrow delivery hooks. */
	private readonly agentControl: WorkerAgentControlCoordinator;
	readonly modelHandoffs: WorkerModelHandoffCoordinator;
	private readonly publishedTerminalAttemptIds = new Set<string>();
	/**
	 * Specialists whose execution has not fully released its resources yet. An entry is added before
	 * the attempt runs and removed only after the execution `finally` has awaited
	 * `toolSurface.dispose()`, so it outlives the durable terminal, the in-flight ledger entry and the
	 * lane abort controller -- all of which are cleared earlier. Every entrance (start, runOnce,
	 * explicit control, mailbox reconciliation) consults this one set; it schedules nothing.
	 */
	private readonly executingSpecialistIds = new Map<string, number>();
	/**
	 * Releases that failed while this owner is live, keyed `execution:<attemptId>` or `project:<agentId>`. Their retry
	 * backs off on the write-reservation release timers; a success wakes the mailbox turns, waits and queued starts
	 * that were waiting for the specialist. Shutdown gives them one last pass.
	 */
	private readonly retainedReleases: RetainedReleases<RetainedWorkerRelease>;
	/**
	 * Specialists whose physically settled run kept its hold because a release no retry can repeat failed (the tool
	 * surface's disposal, a fenced reservation release). Their hold stays until shutdown; a refused start names this cause.
	 */
	private readonly abandonedReleaseCauses = new Map<string, string>();
	/** Retired workers' worktree lane releases in flight; shutdown joins them before their retained retries' last pass. */
	private readonly laneReleaseTasks = new Set<Promise<void>>();
	/** Retired workers' worktree lane releases that failed and may pass on a retry, keyed by agent id. */
	private readonly laneReleases: AsyncRetainedReleases<{
		readonly isolation: WorkerLaneIsolation;
		readonly cwd: string;
		readonly agentId: string;
		/** The retired worker's latest attempt: a kept-lane notice is that attempt's parent write. */
		readonly attemptId: string;
	}>;
	/** The session's fleet: room, the queue's order and capacity yields; this controller materializes and runs its lanes. */
	private readonly fleet: SessionFleetScheduler;
	/** The worker start in its asynchronous preparation and synchronous materialization, shared with the fleet's admit. */
	private readonly startPhases: WorkerStartPhases<FreshWorkerAdmission>;
	private readonly inFlightStartByReplayKey = new Map<string, InFlightWorkerStart>();
	/** What follows each recorded outcome: host checks, escalation rungs, and the learning that ranks routed models. */
	private readonly outcomeFollowUp: WorkerOutcomeFollowUp;
	private readonly yieldedWriteReservations = new Map<string, WorkerWriteReservationWaitYield>();
	private readonly conversations = new WorkerConversationStore();
	private readonly projectDirectory: WorkerProjectDirectory;
	private readonly projectSelections = new WeakMap<WorkerDelegationRequest, ProjectSelection>();
	private readonly projectAgents = new Map<string, ProjectSelection>();
	private readonly projectClaims = new Map<string, SpecialistContextClaim>();
	private readonly contextForks: WorkerContextForkStore;
	private readonly terminalHandoffs: WorkerTerminalHandoffCoordinator;
	/** The cost bounds each attempt's provider requests are priced against: its run's and its budgeted delegations'. */
	private readonly costBounds: RequestCostBounds;
	private readonly writeReservations: WorkerWriteReservationCoordinator;
	private readonly inFlightLedgers = new Map<string, InFlightWorkerLedger>();
	/** Attributes files two concurrently running workers both changed (never blocks either). */
	private readonly writeOverlaps = new WorkerWriteOverlapTracker();
	/** Lane-repository lookups of one start (it decides reuse more than once), keyed by the request. */
	private readonly laneRepositoryMemos = new WeakMap<
		WorkerDelegationRequest,
		Map<string, Promise<string | undefined>>
	>();
	/** Gives a fresh writing worker its own worktree lane when worktree-sync is enabled; absent otherwise. */
	private readonly laneIsolation: WorkerLaneIsolation | undefined;

	constructor(
		deps: WorkerDelegationControllerDeps,
		notifications: WorkerNotificationCoordinator,
		lifecycle: WorkerLifecycle,
		laneIsolation?: WorkerLaneIsolation,
	) {
		this.deps = deps;
		this.costBounds = new RequestCostBounds({
			snapshot: () => lifecycle.getTaskRuntimeSnapshot(),
			linkedLiabilities: linkedTurnLiabilities,
			runCostBound: deps.runCostBound,
			goalMailSpentUsd: (objectiveId) => deps.workerMail.goalSpentUsd(objectiveId),
			goalMailSpendRevision: () => deps.workerMail.goalSpendRevision?.(),
			isSubscription: (model) => this.deps.getModelRegistry().isUsingSubscription(model),
			findModel: (binding) => this.deps.getModelRegistry().find(binding.provider, binding.modelId),
		});
		this.notifications = notifications;
		this.lifecycle = lifecycle;
		this.laneIsolation = laneIsolation;
		this.projectDirectory = new WorkerProjectDirectory(this.conversationRoots(), this.conversations);
		this.contextForks = new WorkerContextForkStore({
			orchestrationHome: this.deps.getOrchestrationHome(),
			parentSessionId: this.deps.getSessionId(),
		});
		this.fleet = new SessionFleetScheduler({
			...this.conversationRoots(),
			sessionId: this.deps.fleetQueueKey ?? this.deps.getSessionId(),
			timers: this.deps.getTimers().port("fleet"),
			settings: () => this.deps.getSettingsManager().getFleetSettings(),
			...(this.deps.fleetAllowance ? { allowance: this.deps.fleetAllowance } : {}),
			...(this.deps.readMachine ? { readMachine: this.deps.readMachine } : {}),
			accountKey: (provider) => resolveProviderAccountKey(this.deps.getModelRegistry().authStorage, provider),
			providerLimit: (provider) => this.deps.getSettingsManager().getProviderAdmissionSettings().limits[provider],
			isMetered: (model) => this.costBounds.isMeteredModel(model),
			onSpendBrake: (state) =>
				this.deps.observeHarnessNotice?.("fleet-spend-brake", () =>
					state.engaged ? { reason: "spend-rate", text: state.text } : "clear",
				),
		});
		const dispatchAdmission = this.dispatchAdmissionPort();
		this.scheduler = new WorkerDispatchScheduler({
			agentDir: this.deps.getAgentDir?.() ?? "",
			isDisposed: () => this.deps.isDisposed() || this.workerAbort.signal.aborted,
			timers: this.deps.getTimers().port("orchestration"),
			queue: this.fleet.createQueue<WorkerDelegationRequest>(),
			queueHasCapacity: (queued, priority) => this.fleet.readyWindowFree(queued, priority) > 0,
			flowOf: (record) => {
				const flow = this.lifecycle.getLaneFlow(record.laneId);
				return {
					objectiveId: flow?.objectiveId ?? "",
					subtreeId: flow?.subtreeId ?? "",
					weight: flow?.writes ? "write" : "read",
				};
			},
			admit: (request, record) => decideWorkerDispatch(dispatchAdmission, this.fleet, request, record),
			preflight: async (request, record) => {
				const reasonCode = await this.validateWorkerDirectory(record);
				if (reasonCode) return { action: "cancel", reasonCode };
				const failure = await this.fitRoute.checkQueued(request, record);
				return failure ? { action: "cancel", ...failure } : { action: "start" };
			},
			isPreflightCurrent: (request, record) => this.fitRoute.hasCurrent(request, record),
			getRecord: (laneId) => this.lifecycle.getRecord(laneId),
			getDispatchToken: (laneId) => {
				const attempt = this.lifecycle.getActiveAttempt(laneId);
				return attemptAwaitsDispatch(attempt) ? attempt.attemptId : undefined;
			},
			run: (request, record) => this.runOnce(request, undefined, record, this.schedulerPreflight),
			cancel: (laneId, reasonCode, attemptId, detail) =>
				this.cancelScheduledWorker(laneId, reasonCode, attemptId, detail),
			warn: (message) => this.safeWarn(message),
		});
		this.fleet.bindLocal({
			runningCount: () => this.runningSlotCount(),
			drain: () => this.scheduler.drain(),
			runningLanes: () => this.lifecycle.getRunningLaneFlows(),
			laneIdsOfPlan: (planId) => {
				const snapshot = this.lifecycle.getTaskRuntimeSnapshot();
				const plan = snapshot.plans[planId];
				if (!plan) return [];
				const released = [
					...Object.values(plan.nodes).flatMap((node) => (node.release ? [node.release.taskId] : [])),
					...plan.retired.map((entry) => entry.taskId),
				];
				return [...new Set(released.flatMap((taskId) => taskAndSuccessors(snapshot, taskId)))];
			},
			cancelLanes: (laneIds, reasonCode) => {
				for (const laneId of laneIds) {
					try {
						const attempt = this.lifecycle.getActiveAttempt(laneId);
						if (!attempt) continue;
						const agent = attempt.agentId ? this.lifecycle.getAgent(attempt.agentId) : undefined;
						if (attemptAwaitingLease(attempt)) this.cancelScheduledWorker(laneId, reasonCode, attempt.attemptId);
						else if (agent?.activeAttemptId === attempt.attemptId)
							this.agentControl.cancelAgentAttempt(agent, attempt, reasonCode);
						else this.cancelAndPublish(laneId, reasonCode);
					} catch (error) {
						harnessLog.warn("fleet", "a lane could not be cancelled; the other lanes are cancelled", {
							laneId,
							reasonCode,
							error: boundedRedactedDiagnosticText(causeHeadline(error)),
						});
					}
				}
			},
			isLaneLive: (laneId) =>
				NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(this.lifecycle.getActiveAttempt(laneId)?.status ?? ""),
			isAttemptLive: (attemptId) =>
				NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(
					this.lifecycle.getTaskRuntimeSnapshot().attempts[attemptId]?.status ?? "",
				),
			attemptCostUsd: (attemptId) => this.lifecycle.ledger.getAttemptUsage(attemptId)?.costUsd,
			attemptModel: (attemptId) => {
				const attempt = this.lifecycle.getTaskRuntimeSnapshot().attempts[attemptId];
				const binding = attempt?.runningModel ?? attempt?.dispatch.executionContract?.worker.modelBinding;
				return binding ? this.deps.getModelRegistry().find(binding.provider, binding.modelId) : undefined;
			},
		});
		this.startPhases = new WorkerStartPhases<FreshWorkerAdmission>({
			prepareBot: this.deps.prepareBot,
			closed: this.workerAbort.signal,
			capture: (request) => this.captureWorkerRequest(request),
			admitted: (run, aborted, signal) => this.runAdmittedWorker(run, aborted, signal),
			admittedNow: (run) =>
				runtimeGenerationAdmission(this.deps.getAgentDir()).runNow(WORKER_ADMISSION, run, () => undefined),
			prepare: (request, signal) => this.admitWorkerStart(request, signal),
			planVerifierPreset: (subject) => {
				const attempts = this.lifecycle.getTaskRuntimeSnapshot().attempts;
				return this.getWorkerProfileResolver().resolvePlanVerifierPresetForAttempt(
					attempts[subject.subjectAttemptId],
					this.deps.getSettingsManager().getWorkerDelegationSettings().orchestrationProfile,
					subject.reviewedSubjectTasks?.map((item) => attempts[item.attemptId]),
				);
			},
			materialize: (request, admission) => this.startInternal(request, undefined, admission),
			admissionModel: (admission) => admission.shipment.model,
			admittedAuthority: (admission) => admission.executionContract.worker.authority,
			admittedPlacement: (admission) => admittedRerunPlacement(admission, this.deps.getCwd(), this.laneIsolation),
			sessionCwd: () => this.deps.getCwd(),
			parentCeilingHolds: (admission) => admission.executionPlan.parentCeilingHolds,
			similarLaneIds: (request) =>
				request.verificationOfTaskId || this.independentParallelIntent(request)
					? []
					: findSimilarActiveWorkerLanes(this.lifecycle.getTaskRuntimeSnapshot(), request.instructions).map(
							(lane) => lane.laneId,
						),
			currentRecord: (laneId) => this.lifecycle.getRecord(laneId),
			withWaitReason: (record) => this.withWaitReasons([record])[0] ?? record,
			activeAttempt: (laneId) => this.lifecycle.getActiveAttempt(laneId),
			waitState: (laneId) => this.scheduler.getWaitState(laneId),
		});
		this.fleet.bindStartPhases(this.startPhases);
		this.outcomeFollowUp = new WorkerOutcomeFollowUp({
			agentDir: this.deps.getAgentDir(),
			sessionId: this.deps.getSessionId(),
			runtime: this.lifecycle.ledger.runtime,
			recorder: this.lifecycle.outcomeRecorder(),
			fleet: this.fleet,
			settings: () => this.deps.getSettingsManager().getWorkerOutcomeSettings(),
			models: this.deps.getModelRegistry(),
			goalState: () => this.deps.getGoalStateSnapshot(),
			cwd: () => this.deps.getCwd(),
			signal: this.workerAbort.signal,
			retainCompletion: (work) => this.retainWorkerCompletion(work),
			onActivityChanged: deps.onBackgroundActivity,
			laneAt: (directory) => lanePlacementAt(this.laneIsolation, directory),
			requirementChecks: this.deps.requirementChecks,
		});
		const importWrite = this.deps.importParentWrite;
		this.recovery = new WorkerRecoveryCoordinator({
			timers: this.deps.getTimers().port("orchestration"),
			isReady: this.deps.isRecoveryReady,
			lifecycle: this.lifecycle,
			scheduler: this.scheduler,
			recoverWriteReservations: () => this.writeReservations.recoverProvenStale(),
			recoverModelTransfers: () => this.modelHandoffs.recover(),
			endUnresumable: (attempt) => {
				if (placedJobRef(attempt.dispatch.turnOrigin) === undefined) return false;
				this.cancelAndPublish(attempt.taskId, "placed_job_not_resumed");
				return true;
			},
			publishTerminalRecord: (record) => this.publishTerminalRecord(record),
			publishTerminalRecords: (records) => this.publishRecoveredTerminalRecords(records),
			...(importWrite
				? {
						importParentWrites: () =>
							importRecordedParentWrites(this.lifecycle.ledger.runtime, importWrite, (m) => this.safeWarn(m)),
					}
				: {}),
			dispatchVerification: (recovery) => this.dispatchRecoveredVerification(recovery),
			recoverTaskBearingMailboxTurns: () => this.agentControl.reconcileTaskBearingMailboxTurns(),
			recoverSessionRootReplies: () => this.agentControl.reconcileSessionRootReplies(),
			...(this.deps.runsAttempt ? { runsAttempt: (attempt) => this.runsParentAttempt(attempt) } : {}),
			publishProviderLimit: (input) => {
				this.providerLimitStore ??= new ProviderLimitStore(this.deps.getAgentDir());
				const store = this.providerLimitStore;
				const key = resolveProviderAccountKey(this.deps.getModelRegistry().authStorage, input.provider);
				store.record(key, {
					// The admission gate reads this record on the provider-admission clock: record on the same one.
					limitedUntil: this.deps.getTimers().port("provider-admission").now() + input.delayMs,
					reason: input.reason,
					...(input.detail ? { detail: input.detail } : {}),
				});
			},
			retryReady: () => {
				if (this.deps.isDisposed()) return;
				this.scheduler.drain();
				this.terminalHandoffs.signal();
				this.notifications.statusChanged();
			},
			warn: (message) => this.safeWarn(message),
		});
		this.agentControl = new WorkerAgentControlCoordinator({
			...this.conversationRoots(),
			parentSessionId: this.deps.getSessionId(),
			processOwnerId: createLocalWorkerProcessOwnerId(process.pid, randomUUID()),
			conversationStore: this.conversations,
			getConversationClaim: (agent) => this.claimAgentProjectContext(agent),
			peekConversationClaim: (agent) => this.projectClaims.get(agent.resumeContext.sessionId),
			withConversationAdmission: (agent, operation) => this.withProjectContextAdmission(agent, operation),
			isControlAvailable: () =>
				!this.workerAbort.signal.aborted && !this.deps.isDisposed() && this.deps.isDelegateToolActive(),
			...(this.deps.runsAttempt
				? {
						runsAgent: (agentId: string) => {
							const snapshot = this.lifecycle.getTaskRuntimeSnapshot();
							return Object.values(snapshot.attempts).some(
								(attempt) => attempt.agentId === agentId && this.runsParentAttempt(attempt),
							);
						},
						// A host that names no mailbox turn of its own takes none.
						runsControlMessage: (messageId: string) => this.deps.runsControlMessage?.(messageId) === true,
					}
				: {}),
			getLifecycle: () => this.lifecycle,
			recoveredRequest: (attempt) => this.recovery.recoveredRequest(attempt),
			run: (request, record) => this.runOnce(request, undefined, record),
			scheduler: this.scheduler,
			statusChanged: () => {
				this.terminalHandoffs.signal();
				this.notifications.statusChanged();
			},
			getWorkerClaimSnapshot: (taskId, attemptId) => this.workerClaimSnapshot(taskId, attemptId),
			getWorkerResult: (attemptId) => this.lifecycle.getTaskRuntimeSnapshot().attempts[attemptId]?.result,
			getGoalState: () => this.deps.getGoalStateSnapshot(),
			abortLane: (laneId, reasonCode) => this.laneAbortControllers.get(laneId)?.abort(reasonCode),
			haltReportDeadlineMs: () => this.deps.getSettingsManager().getWorkerDelegationSettings().haltReportDeadlineMs,
			messagesRead: (agentId, attemptId, ids) => this.deps.workerMail.messagesRead?.(agentId, attemptId, ids),
			onAgentRetired: (agentId, replayed) => this.handleAgentRetired(agentId, replayed),
			cancelLane: (laneId, reasonCode, transfer) => {
				// A worker that was running reports what it changed even though it never got to speak.
				const inFlight = this.inFlightLedgers.get(laneId);
				const attemptStatus = inFlight ? this.lifecycle.getActiveAttempt(laneId)?.status : undefined;
				let terminal: LaneRecord | undefined;
				// The durable cancellation commits before the scheduler gives up the lane's queue entry: a
				// failed write must not leave a lane durably queued that no scheduler entry owns any more.
				try {
					if (inFlight && isLeasedOrRunningAttemptStatus(attemptStatus)) {
						this.runTeardownStep(
							`seal worker mutation state ${laneId} on cancel`,
							inFlight.sealChangedFiles,
							"warn",
						);
						terminal = this.persistCancelledClaim(
							laneId,
							inFlight,
							`canceled by the parent (${reasonCode}); the worker did not report`,
							reasonCode,
						);
						// Only a persisted claim retires the ledger; a failed persist keeps it for a retry or shutdown.
						this.inFlightLedgers.delete(laneId);
					} else {
						terminal = this.lifecycle.cancel(laneId, reasonCode, undefined, transfer);
					}
				} catch (error) {
					// The lane is still owned and still durably live. A queued entry stays queued but can no
					// longer dispatch; the scheduler retries this cancellation on its next signal.
					if (this.scheduler.retainQueuedCancellation(laneId, reasonCode)) {
						this.safeWarn(
							`Worker ${laneId} cancellation failed; it stays queued and the cancellation is retried: ${causeHeadline(error)}`,
						);
					}
					throw error;
				}
				this.scheduler.dropQueued(laneId);
				// A running lane keeps its write reservation until its run has actually stopped: the
				// abort is asynchronous, and an in-flight edit or shell command can still write. The
				// run's own `finally` releases it (fenced to that attempt), and a queued worker waiting on
				// the same paths is woken by that release.
				if (!this.workerAbort.signal.aborted && !this.hasExecutingWorkerResources(laneId))
					this.writeReservations.release(laneId);
				if (terminal) this.publishTerminalRecord(terminal);
				if (terminal && !this.deps.isDisposed()) this.scheduler.drain();
				return terminal;
			},
			isSpecialistSettled: (agentId) => this.isSpecialistSettled(agentId),
			specialistReleaseHold: (agentId) => this.specialistReleaseHold(agentId),
			taskStartHeadroomSkipReason: (agent) => {
				const contract = this.lifecycle.getAgentTurnDispatch(agent.agentId)?.executionContract;
				return contract
					? this.workerProjectionHeadroomSkipReason(contract)
					: "orchestration_execution_contract_missing";
			},
			yieldCallerForWait: (callerAgentId) => this.yieldWorkerForWait(callerAgentId),
			subscribeReservationAvailability: (listener) => this.writeReservations.subscribeAvailability(listener),
			timers: this.deps.getTimers().port("worker-wait"),
			warn: (message) => this.safeWarn(message),
			getCurrentSubmissionEpoch: () => this.deps.getCurrentSubmissionEpoch?.(),
			captureReceiptOrigin: () => this.deps.captureReceiptOrigin(),
			getRunTurnOrigin: () => this.deps.getRunTurnOrigin?.(),
			noteAttemptOwnerEpoch: (attemptId, ownerEpoch) =>
				this.notifications.noteAttemptOwnerEpoch(attemptId, ownerEpoch),
		});
		this.modelHandoffs = new WorkerModelHandoffCoordinator({
			lifecycle,
			control: this.agentControl,
			isolation: laneIsolation,
			preflight: (source, target) => this.preflightModelTransfer(source, target),
			start: (source, transfer, prepared) => this.startModelTransfer(source, transfer, prepared),
			isSettled: (agentId) => this.isSpecialistSettled(agentId),
			ownsSource: (source) =>
				this.runsParentAttempt(source) &&
				canControlTransferSource(source, this.agentControl.getProcessOwnerId(), this.deps.getSessionId(), () => {
					const id = nativeAgentIdForAttempt(source);
					const agent = id && this.lifecycle.getAgent(id);
					if (!agent || agent.status === "retired") return { retired: !!agent };
					return {
						ownership: this.conversations.getProjectContextBinding(
							agentConversation(this.conversationRoots(), agent),
						)?.ownership,
						held: this.projectClaims.get(agent.resumeContext.sessionId),
					};
				}),
			claimSource: (source) => {
				const transfer = source.modelTransfer;
				const agent = transfer && this.lifecycle.getAgent(transfer.sourceAgentId);
				const current = agent && this.lifecycle.getLatestAgentAttempt(agent.agentId);
				if (
					!agent ||
					!current ||
					current.attemptId !== source.attemptId ||
					current.status !== source.status ||
					current.modelTransfer?.commandId !== transfer?.commandId
				)
					throw new Error("The handoff source attempt or command has changed.");
				const alreadyOwned = this.projectClaims.has(agent.resumeContext.sessionId);
				if (agent.status !== "retired") this.claimAgentProjectContext(agent, source);
				return () => {
					if (!alreadyOwned) this.releaseSettledProjectContext(agent.agentId);
				};
			},
			warn: (message) => this.safeWarn(message),
		});
		this.terminalHandoffs = new WorkerTerminalHandoffCoordinator({
			deliver: (handoff) => this.deliverTerminalHandoff(handoff),
			onDeliveryError: (handoff, error) => {
				this.safeWarn(`Worker terminal handoff for ${handoff.record.laneId} failed: ${causeHeadline(error)}`);
			},
		});
		this.agentControl.reconcileSessionRootReplies();
		this.writeReservations = new WorkerWriteReservationCoordinator({
			agentDir: this.deps.getAgentDir(),
			getCwd: () => this.deps.getCwd(),
			getParentSessionId: () => this.deps.getSessionId(),
			ownerId: this.agentControl.getProcessOwnerId(),
			drainQueuedWorkers: () => {
				if (this.deps.isDisposed()) return;
				this.scheduler.drain(true);
				this.agentControl.signalStateChanged();
			},
			warn: (message) => this.safeWarn(message),
			timers: this.deps.getTimers().port("write-reservation"),
		});
		this.retainedReleases = new RetainedReleases<RetainedWorkerRelease>({
			retryOwner: "worker delegation controller",
			timers: this.writeReservations.releaseTimers,
			release: (release) => this.retryRetainedRelease(release),
			reportFailure: (entry, error) =>
				this.safeWarn(
					`Retained worker ${entry.value.agentId} resource release failed again: ${causeHeadline(error)}`,
				),
			reportListenerFailure: (error) =>
				this.safeWarn(`Worker resource release wake failed: ${causeHeadline(error)}`),
		});
		this.laneReleases = new AsyncRetainedReleases({
			retryOwner: "worker delegation controller lane release",
			timers: this.writeReservations.releaseTimers,
			release: async ({ isolation, cwd, agentId, attemptId }) => {
				const outcome = await isolation.release(cwd, agentId, attemptId);
				if (outcome.kind === "superseded") return { superseded: outcome.detail };
				if (outcome.kind === "abandoned") return { abandoned: outcome.cause, reaper: outcome.reaper };
				return "released";
			},
			reportFailure: (entry, error) =>
				this.safeWarn(
					`Retired worker ${entry.value.agentId}'s worktree lane release failed again: ${causeHeadline(error)}`,
				),
		});
		// A released hold or claim is what a refused start, a queued mailbox turn and a worker wait were waiting for.
		this.retainedReleases.subscribe(() => {
			this.agentControl.signalStateChanged();
			if (!this.deps.isDisposed() && !this.workerAbort.signal.aborted) this.scheduler.drain(true);
		});
		// Admission holds every queued worker while the machine-wide emergency stop exists, and a raised setting is what a
		// queued start waited for; nothing else drains an idle queue. Both wakes re-decide the whole queue.
		this.stopQueueWakes = startWorkerQueueWakes(
			{
				agentDir: () => this.deps.getAgentDir(),
				isClosed: () => this.deps.isDisposed() || this.workerAbort.signal.aborted,
				resumeFleet: () => this.fleet.resume(),
				drainQueue: (reservationAvailable) => this.scheduler.drain(reservationAvailable),
				warn: (message) => this.safeWarn(message),
			},
			this.deps.getSettingsManager(),
		);
	}

	/**
	 * One retry of a retained release. An execution resumes from its failed bookkeeping steps, then releases its
	 * project claim and finally its hold; a step that throws keeps the rest for the next retry. A project release
	 * that an execution or a newer attempt owns now is superseded.
	 */
	private retryRetainedRelease(release: RetainedWorkerRelease): ReleaseAttemptResult {
		if (release.kind === "project")
			return this.releaseSettledProjectContextOrThrow(release.agentId, undefined, false);
		for (const [label, step] of [...release.failedSteps]) {
			step();
			release.failedSteps.delete(label);
		}
		this.releaseSettledProjectContext(release.agentId, release.conversation, true);
		release.releaseExecutionResources();
		return "released";
	}

	/**
	 * Why a settled specialist still holds its execution resources, when a release failure is the reason; the cause is
	 * one bounded line, as every refusal and receipt that names it reports it.
	 */
	private specialistReleaseHold(agentId: string): { kind: "retained" | "abandoned"; cause: string } | undefined {
		const retained = this.retainedReleases
			.entriesSnapshot()
			.find((entry) => entry.value.kind === "execution" && entry.value.agentId === agentId);
		if (retained) return { kind: "retained", cause: boundedReleaseCause(retained.cause) };
		const abandoned = this.abandonedReleaseCauses.get(agentId);
		return abandoned === undefined ? undefined : { kind: "abandoned", cause: boundedReleaseCause(abandoned) };
	}

	/** Has every resource of this specialist's last execution been released? */
	private isSpecialistSettled(agentId: string): boolean {
		return !this.executingSpecialistIds.has(agentId);
	}

	private hasExecutingWorkerResources(laneId: string): boolean {
		return !this.isSpecialistSettled(workerIdForAttempt(this.lifecycle.getActiveAttempt(laneId)) ?? laneId);
	}

	private beginSpecialistExecution(agentId: string | undefined): () => void {
		if (!agentId) return () => {};
		this.executingSpecialistIds.set(agentId, (this.executingSpecialistIds.get(agentId) ?? 0) + 1);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const held = (this.executingSpecialistIds.get(agentId) ?? 1) - 1;
			if (held > 0) this.executingSpecialistIds.set(agentId, held);
			else {
				this.executingSpecialistIds.delete(agentId);
				this.modelHandoffs.signal(agentId);
			}
		};
	}

	private safeWarn(message: string): void {
		try {
			this.deps.emit({ type: "warning", message });
		} catch {
			// Disposal and recovery diagnostics must never throw.
		}
	}

	private cancelUnleasedAndPublish(
		laneId: string,
		reasonCode: string,
		expectedAttemptId?: string,
		detail?: string,
	): { cancelled: boolean; record: LaneRecord | undefined } {
		if (!this.ownsProjectLane(laneId)) return { cancelled: false, record: this.lifecycle.getRecord(laneId) };
		const outcome = this.lifecycle.cancelUnleased(laneId, reasonCode, expectedAttemptId, detail);
		if (outcome.cancelled && outcome.record) {
			try {
				this.publishTerminalRecord(outcome.record);
			} catch (error) {
				// The durable cancellation is authoritative. Publication remains recoverable from its
				// pending notification and must not make the scheduler requeue a terminal attempt.
				this.safeWarn(`Failed to publish canceled worker ${laneId}: ${causeHeadline(error)}`);
			}
			if (!this.deps.isDisposed()) this.scheduler.drain();
		}
		return outcome;
	}

	private cancelScheduledWorker(
		laneId: string,
		reasonCode: string,
		expectedAttemptId?: string,
		detail?: string,
	): boolean {
		if (!this.ownsProjectLane(laneId)) return false;
		try {
			// Direct runs may never be scheduler-tracked, and a failed disposal keeps its physical hold.
			// Neither cancellation nor a rejected scheduler result proves the reservation is releasable.
			// Shutdown releases queued/preflight reservations through the strict bulk owner after joining.
			if (!this.workerAbort.signal.aborted && !this.hasExecutingWorkerResources(laneId))
				this.writeReservations.release(laneId);
		} catch (error) {
			this.safeWarn(`Failed to release worker ${laneId} before cancellation: ${causeHeadline(error)}`);
			throw error;
		}
		try {
			return this.cancelUnleasedAndPublish(laneId, reasonCode, expectedAttemptId, detail).cancelled;
		} catch (error) {
			this.safeWarn(`Failed to cancel durable worker ${laneId}: ${causeHeadline(error)}`);
			throw error;
		}
	}

	/** Narrow model-facing control port. It owns control state; this controller only composes it. */
	getAgentControl(): WorkerAgentControlPort & Pick<WorkerAgentControlCoordinator, "hasAcceptedControlReplay"> {
		return this.agentControl;
	}

	/** The coordinator's process identity is also the durable execution lease owner. */
	getAgentControlProcessOwnerId(): string {
		return this.agentControl.getProcessOwnerId();
	}

	/** Read existing resource owners without recovery, new admissions or lazy composition. */
	getResourceSnapshot(): WorkerDelegationResourceSnapshot {
		const completions = [...this.workerCompletions.values()];
		const control = this.agentControl.getResourceSnapshot();
		const agents = this.projectClaims.size > 0 ? Object.values(this.lifecycle.getTaskRuntimeSnapshot().agents) : [];
		return {
			ingressPromiseCount: completions.filter((kind) => kind === "ingress").length,
			executionPromiseCount: completions.filter((kind) => kind === "execution").length,
			pendingPhysicalCleanups: [...this.pendingPhysicalCleanups],
			executingHolds: [...this.executingSpecialistIds].map(([agentId, count]) => ({ agentId, count })),
			inFlightLedgerCount: this.inFlightLedgers.size,
			laneAbortControllerCount: this.laneAbortControllers.size,
			shellSessionCount: this.shellSessionKeys.size,
			pendingTerminalHandoffCount: this.terminalHandoffs.retainedCount,
			scheduler: this.scheduler.getResourceSnapshot(),
			reservations: this.writeReservations.getResourceSnapshot(),
			retainedReleases: this.retainedReleases.snapshot(),
			control,
			ownedProjectClaims: [...this.projectClaims].map(([sessionId, claim]) => ({
				sessionId,
				claim: { ...claim },
				agents: agents
					.filter((agent) => agent.resumeContext.sessionId === sessionId)
					.map((agent) => {
						const attempt = this.lifecycle.getLatestAgentAttempt(agent.agentId);
						const mailbox = control.loadedMailboxes.find((mailbox) => mailbox.agentId === agent.agentId);
						return {
							agentId: agent.agentId,
							agentStatus: agent.status,
							attemptId: attempt?.attemptId,
							attemptStatus: attempt?.status,
							executingHoldCount: this.executingSpecialistIds.get(agent.agentId) ?? 0,
							mailboxLoaded: mailbox !== undefined,
							mailbox,
						};
					}),
			})),
		};
	}

	recordTerminal(record: LaneRecord): void {
		if (isActiveLaneStatus(record.status)) return;
		if (record.type === "worker") {
			const terminal = this.resolveTerminalRecord(record);
			const notification = this.lifecycle.getAttemptTerminalNotification(terminal.attempt.attemptId);
			if (notification?.status === "delivered") return;
			if (notification) {
				this.notifications.recordTerminal(terminal.record, notification.notificationId);
				return;
			}
			throw new Error(`Worker terminal notification is missing for attempt ${terminal.attempt.attemptId}.`);
		}
		this.notifications.recordTerminal(record);
	}

	getRecords(): LaneRecord[] {
		if (this.deps.isDelegateToolActive?.()) this.recovery.recover();
		return this.withWaitReasons(this.lifecycle.getRecords());
	}

	get hasPendingOutcomeFollowUp(): boolean {
		return this.outcomeFollowUp.hasActivity;
	}

	/**
	 * Ends a running lane the host stopped, with what the host itself knows: the files the worker
	 * changed before it stopped and what it spent. The worker never got to speak, so the summary says
	 * so and the parent is not left to guess what a cancelled worker touched.
	 */
	private persistCancelledClaim(
		laneId: string,
		ledger: InFlightWorkerLedger,
		summary: string,
		reasonCode: string,
	): LaneRecord {
		const usage = ledger.getUsage();
		const reportedUsage = providerUsageFromAttemptUsage(usage);
		const claim: WorkerClaim = {
			requestId: ledger.request.id,
			terminalAttemptId: ledger.handle.attemptId,
			status: "cancelled",
			summary,
			...interruptedWorkerMutationFields(ledger.changedFiles, ledger.getHostFindings()),
			usageReportId: `worker:${this.deps.getSessionId()}:${laneId}`,
			createdAt: new Date().toISOString(),
		};
		const canceled = finalizeWorkerClaim(this.lifecycle, {
			handle: ledger.handle,
			claim,
			accepted: false,
			costUsd: usage.costUsd,
			cwd: ledger.cwd,
			inputTokens: usage.inputTokens,
			outputTokens: usage.outputTokens,
			totalTokens: reportedUsage.totalTokens,
			wallClockMs: usage.activeWallClockMs,
			toolCalls: usage.toolCalls,
			reasonCode,
		}).record;
		// The claim describes execution; durable usage receipts own parent charge delivery.
		this.deps.saveWorkerClaimSnapshot(claim, ledger.request, { cwd: ledger.cwd, attemptId: ledger.handle.attemptId });
		return canceled;
	}

	abort(): Promise<void> {
		if (this.shutdownCompletion) return this.shutdownCompletion;
		const shutdown = Promise.withResolvers<void>();
		this.shutdownCompletion = shutdown.promise;
		void shutdown.promise.catch(() => undefined);
		const handoffsClosed = this.modelHandoffs.close();
		this.scheduler.closeAdmission();
		// The outcome follow-up stops placing rungs before the fleet that would place them is disposed.
		this.outcomeFollowUp.close();
		// The queue metadata is flushed as it stands at shutdown, before teardown empties the in-memory queue.
		this.fleet.dispose();
		this.unsubscribeRuntimeRecovery?.();
		this.unsubscribeRuntimeRecovery = undefined;
		this.stopQueueWakes?.();
		this.stopQueueWakes = undefined;
		// Retained releases get one last pass after every execution joined; no alarm fires for them from here on.
		this.retainedReleases.close();
		this.laneReleases.close();
		this.runTeardownStep("abort worker execution", () => this.workerAbort.abort());
		// Abort makes further tool admission impossible. Seal every already-admitted mutation before
		// restart suspension snapshots the conversation; the bounded executor may not resume in time.
		for (const [laneId, ledger] of this.inFlightLedgers)
			this.runTeardownStep(`seal worker mutation state ${laneId} during teardown`, ledger.sealChangedFiles);
		// Bound attempts have an authoritative transcript and agent identity. A normal owner-session
		// shutdown is an execution interruption, not an explicit worker cancellation: fence it into
		// suspended state before the abort continuation can observe the signal.
		this.runTeardownStep("persist worker restart suspension during teardown", () =>
			this.lifecycle.suspendBoundInProcessAttemptsForRestart(this.agentControl.getProcessOwnerId()),
		);
		let records: LaneRecord[] = [];
		this.runTeardownStep("inspect durable worker records during teardown", () => {
			records = this.lifecycle.getRecords();
		});
		for (const record of records) {
			if (!isActiveLaneStatus(record.status)) continue;
			let ownsLane = false;
			let stays = false;
			this.runTeardownStep(`inspect worker ${record.laneId} teardown ownership`, () => {
				ownsLane = this.ownsProjectLane(record.laneId);
				stays = attemptAwaitsDispatch(this.lifecycle.getActiveAttempt(record.laneId));
			});
			if (!ownsLane) continue;
			const ledger = this.inFlightLedgers.get(record.laneId);
			// The close interrupts work, it does not cancel it (`worker-close-handoff.ts`): a queued attempt and a suspended
			// one stay as they are. onStarted may dispose after the lease binds but before the execution ledger exists, so
			// the attempt's own state, rather than ledger presence, owns restart recovery.
			if (stays) {
				this.inFlightLedgers.delete(record.laneId);
				continue;
			}
			if (!ledger) {
				this.runTeardownStep(`cancel durable worker ${record.laneId}`, () => {
					const canceled = this.lifecycle.cancel(record.laneId, "session_disposed");
					if (canceled) this.publishTerminalRecord(canceled);
				});
				continue;
			}
			this.inFlightLedgers.delete(record.laneId);
			this.runTeardownStep(`persist canceled worker claim ${record.laneId}`, () => {
				this.publishTerminalRecord(
					this.persistCancelledClaim(record.laneId, ledger, "canceled on session dispose", "session_disposed"),
				);
			});
		}
		this.inFlightLedgers.clear();

		this.runTeardownStep("dispose worker controls", () => this.agentControl.dispose());
		this.runTeardownStep("release queued worker dispatches", () => this.scheduler.releaseQueued());
		this.runTeardownStep("dispose worker recovery", () => this.recovery.dispose());
		this.runTeardownStep("dispose worker terminal handoffs", () => this.terminalHandoffs.dispose());
		const shellShutdowns: Promise<void>[] = [];
		for (const shellSessionKey of this.shellSessionKeys) {
			try {
				// The shared execution owner synchronously kills every shell tier and lane, then resolves
				// only after physical child close (or its bounded watchdog). Session teardown awaits the
				// returned aggregate instead of letting worker processes escape as detached cleanup.
				shellShutdowns.push(disposeShellExecutionSessionAndWait(shellSessionKey));
			} catch (error) {
				this.shutdownErrors.add(error);
			}
		}
		this.shellSessionKeys.clear();
		const completion = Promise.allSettled([
			...shellShutdowns,
			handoffsClosed,
			this.joinWorkerCompletions(),
			this.scheduler.waitForShutdown(),
			this.settleLaneReleases(),
		]).then(async (results) => {
			for (const result of results) if (result.status === "rejected") this.shutdownErrors.add(result.reason);
			// Close late-cleanup admission in the same turn that observes the final empty set.
			// Any physical completion admitted earlier has registered its cleanup and is joined here.
			await this.joinWorkerCompletions(true);
			if (this.pendingPhysicalCleanups.size > 0) {
				const identities = [...this.pendingPhysicalCleanups]
					.slice(0, 8)
					.map((handle) => `${handle.attemptId}/${handle.leaseId}/fence-${handle.fencingToken}`)
					.join(", ");
				this.shutdownErrors.add(
					new Error(
						`Worker shutdown retained ${this.pendingPhysicalCleanups.size} physical cleanup(s): ${identities}. Resources remain held; process restart may be required.`,
					),
				);
			}
			// Every admitted cleanup has joined: a retained hold or claim is released now or reported with its cause, and a
			// hold that stays keeps its lane's reservation for the dead-owner reaper.
			this.runTeardownStep("release retained worker resources", () => {
				const failures = this.retainedReleases.retry({ report: false, lastChance: true });
				if (failures.length === 0) return;
				const retained = this.retainedReleases.entriesSnapshot();
				throw new AggregateError(
					failures,
					`Worker shutdown retained ${retained.length} worker resource release(s): ${retained
						.slice(0, 8)
						.map((entry) => `${entry.key} (${boundedReleaseCause(entry.cause)})`)
						.join(", ")}.`,
				);
			});
			// A reservation and transcript remain owned until every admitted continuation physically ends.
			this.runTeardownStep("dispose worker write reservations", () =>
				this.writeReservations.disposeRequired((laneId) => !this.hasExecutingWorkerResources(laneId)),
			);
			if (this.executingSpecialistIds.size > 0) {
				this.shutdownErrors.add(new Error("Worker shutdown retained unresolved specialist execution resources."));
			}
			// Admission is closed and every owned continuation has joined. Only a successful physical
			// shutdown may reserve unfinished contexts for this parent; failed cleanup keeps the busy claim.
			// Retired worktree releases are separate retained artifacts, not suspended execution resources.
			if (this.shutdownErrors.size === 0 && this.retainedReleases.size === 0) {
				this.runTeardownStep("handoff unfinished worker contexts", () =>
					handoffUnfinishedContexts({
						owner: {
							parentSessionId: this.deps.getSessionId(),
							incarnation: this.agentControl.getProcessOwnerId(),
						},
						snapshot: () => this.lifecycle.getTaskRuntimeSnapshot(),
						claims: () => this.projectClaims,
						isSettled: (agentId) => this.isSpecialistSettled(agentId),
						publish: (agent, claim, assertUnchanged) =>
							this.agentControl.handoffSettledContext(agent.agentId, claim, (assertMailboxSettled) =>
								this.conversations.handoffProjectContext({
									...agentConversation(this.conversationRoots(), agent),
									projectClaim: claim,
									parentSessionId: claim.parentSessionId,
									agentId: agent.agentId,
									assertSettled: () => {
										assertMailboxSettled();
										assertUnchanged();
									},
								}),
							),
						released: (sessionId) => this.projectClaims.delete(sessionId),
						step: (label, run) => this.runTeardownStep(label, run),
					}),
				);
			}
			this.runTeardownStep("clear worker conversation cache", () => this.conversations.clearCache());
			for (const error of this.shutdownErrors) this.safeWarn(`Worker shutdown failed: ${causeHeadline(error)}`);
			if (this.shutdownErrors.size > 0)
				throw new AggregateError([...this.shutdownErrors], "Worker shutdown failed.");
		});
		void completion.then(shutdown.resolve, shutdown.reject);
		return shutdown.promise;
	}

	private runTeardownStep(label: string, step: () => void, errors: Set<unknown> | "warn" = this.shutdownErrors): void {
		try {
			step();
		} catch (error) {
			if (errors !== "warn") errors.add(error);
			this.safeWarn(`Failed to ${label}: ${causeHeadline(error)}`);
		}
	}

	private retainWorkerCompletion<T>(completion: Promise<T>, required = false): Promise<T> {
		this.workerCompletions.set(completion, required ? "execution" : "ingress");
		void completion.then(
			() => this.workerCompletions.delete(completion),
			(error: unknown) => {
				this.workerCompletions.delete(completion);
				if (required || this.workerAbort.signal.aborted) this.shutdownErrors.add(error);
			},
		);
		return completion;
	}

	private retainPhysicalCleanup(
		handle: Pick<StartedDelegationAttempt, "attemptId" | "leaseId" | "fencingToken">,
		settled: Promise<void>,
		cleanup: () => Promise<void>,
	): void {
		const identity = Object.freeze({
			attemptId: handle.attemptId,
			leaseId: handle.leaseId,
			fencingToken: handle.fencingToken,
		});
		this.pendingPhysicalCleanups.add(identity);
		void settled.then(
			() => {
				// Finalized owners no longer support cleanup. Keep the exact hold and failed-shutdown evidence.
				if (this.physicalCleanupClosed) return;
				const completion = Promise.withResolvers<void>();
				this.retainWorkerCompletion(completion.promise, true);
				this.pendingPhysicalCleanups.delete(identity);
				// Registration precedes cleanup, which may synchronously trigger disposal through observers.
				void cleanup().then(completion.resolve, completion.reject);
			},
			(error: unknown) => {
				this.shutdownErrors.add(error);
				this.safeWarn(`Worker ${identity.attemptId} physical cleanup evidence failed: ${causeHeadline(error)}`);
			},
		);
	}

	private runAdmittedWorker<T>(run: () => Promise<T>, aborted: () => T, signal?: AbortSignal): Promise<T> {
		// Register before invoking admission: onStarted or another synchronous host callback may
		// initiate disposal before the async method returns its promise to this caller.
		const completion = Promise.withResolvers<T>();
		this.retainWorkerCompletion(completion.promise);
		void (async () => {
			const runtime = runtimeGenerationAdmission(this.deps.getAgentDir());
			const admissionSignal = signal ? AbortSignal.any([this.workerAbort.signal, signal]) : this.workerAbort.signal;
			// The scheduler observes durable start/refusal as soon as runOnce returns. Preserve
			// that prefix when admitted; only an actual replacement may defer preparation.
			const immediate = admissionSignal.aborted ? undefined : runtime.tryAdmitWork(WORKER_ADMISSION);
			const runtimeLease =
				immediate ??
				(await runtime.admitWork({ ...WORKER_ADMISSION, signal: admissionSignal }).catch((error: unknown) => {
					if (admissionSignal.aborted) return undefined;
					throw error;
				}));
			if (!runtimeLease) return aborted();
			try {
				runtimeLease.assertCurrent();
				return await run();
			} finally {
				runtimeLease.release();
			}
		})().then(completion.resolve, completion.reject);
		return completion.promise;
	}

	private unsubscribeRuntimeRecovery: (() => void) | undefined;
	private stopQueueWakes: (() => void) | undefined;

	private async joinWorkerCompletions(finalizePhysicalCleanup = false): Promise<void> {
		// Settlements may finish an already-admitted start's cleanup. Await that work's actual promise;
		// neither durable terminals nor absence from the scheduler prove the resource owner has ended.
		while (this.workerCompletions.size > 0) {
			const results = await Promise.allSettled([...this.workerCompletions.keys()]);
			for (const result of results) if (result.status === "rejected") this.shutdownErrors.add(result.reason);
		}
		if (finalizePhysicalCleanup) this.physicalCleanupClosed = true;
	}

	private getWorkerProfileResolver(): WorkerProfileResolver {
		if (this.profileResolver) return this.profileResolver;
		this.profileResolver = new WorkerProfileResolver({
			agentDir: this.deps.getAgentDir(),
			cwd: this.deps.getCwd(),
			getSettingsManager: () => this.deps.getSettingsManager(),
			getResourceLoader: () => this.deps.getResourceLoader(),
			getModelRegistry: () => this.deps.getModelRegistry(),
			modelUnusableCause: (model) => this.deps.modelUnusableCause(model),
			getTaskProfileStore: () => this.getTaskProfileStore(),
			onDiagnostic: (message) => this.safeWarn(message),
		});
		return this.profileResolver;
	}

	private getTaskProfileStore(): SessionTaskProfileStore {
		this.taskProfileStore ??= new SessionTaskProfileStore(
			{
				getLeafId: () => this.deps.getSessionManager().getLeafId(),
				getEntry: (id) => this.deps.getSessionManager().getEntry(id),
			},
			(record) => this.deps.appendSessionTaskProfile(record),
		);
		return this.taskProfileStore;
	}

	getTaskProfileWriter(): TaskProfileWriter {
		this.taskProfileWriter ??= new TaskProfileWriter({
			agentDir: this.deps.getAgentDir(),
			cwd: this.deps.getCwd(),
			store: this.getTaskProfileStore(),
			getSettingsManager: () => this.deps.getSettingsManager(),
			getModelRegistry: () => this.deps.getModelRegistry(),
			modelUnusableCause: (model) => this.deps.modelUnusableCause(model),
			getActiveOrchestrationProfile: () => this.deps.getActiveOrchestrationProfile?.(),
			getInheritedBaseProfile: () => {
				const foregroundModel = this.deps.getModel();
				if (!foregroundModel) return undefined;
				const inherited = this.resolveWorkerAuthority({ foregroundModel });
				if (!inherited.ok) return undefined;
				const plan = this.buildWorkerExecutionPlan(
					inherited.shipment.profile,
					this.deps.getSettingsManager().getWorkerDelegationSettings(),
				);
				return bindCompiledToolSurface(inherited.shipment, plan).profile;
			},
		});
		return this.taskProfileWriter;
	}

	private resolveWorkerAuthority(input: WorkerAuthorityRequest): WorkerAuthorityResolution {
		return resolveWorkerAuthority({
			...input,
			foregroundModel: input.foregroundModel ?? this.deps.getModel(),
			foregroundThinkingLevel: this.deps.getForegroundThinkingLevel?.(),
			foregroundThinkingPolicy: this.deps.getSettingsManager().getWorkerThinkingPolicy(),
			accountRouting: this.deps.getSettingsManager().getWorkerAccountRouting(),
			isModelLimited: (model) => this.isAccountLimited(model),
			rankRoutedModels: (models, query) => this.outcomeFollowUp.rankRoutedModels(models, query),
			...(this.deps.getForegroundToolNames ? { foregroundToolNames: this.deps.getForegroundToolNames() } : {}),
			...(this.deps.getCapabilityEnvelope() ? { foregroundEnvelope: this.deps.getCapabilityEnvelope() } : {}),
			...this.authorityBase(),
		});
	}

	/** A live machine-wide limit on the model's account (a 429 a sibling saw, an exhausted window). */
	private isAccountLimited(model: Model<Api>): boolean {
		this.providerLimitStore ??= new ProviderLimitStore(this.deps.getAgentDir());
		const key = resolveProviderAccountKey(this.deps.getModelRegistry().authStorage, model.provider);
		return this.providerLimitStore.read(key) !== undefined;
	}

	/**
	 * The model a fresh worker for `role` would run on now, by the same choice admission makes: the
	 * owner's pin for the role, else account routing, else the foreground model. A route's executor
	 * choice prices the worker on it.
	 */
	previewWorkerModel(role: WorkerRole = "implementer"): Model<Api> | undefined {
		const foregroundModel = this.deps.getModel();
		if (!foregroundModel) return undefined;
		const modelPinPolicy = this.deps.getSettingsManager().getWorkerModelPinPolicy();
		return previewWorkerModel({
			foregroundModel,
			pin: resolveWorkerModelPin(modelPinPolicy, role)?.binding,
			routing: this.deps.getSettingsManager().getWorkerAccountRouting(),
			role,
			modelRegistry: this.deps.getModelRegistry(),
			isModelExhausted: (model) => this.deps.modelUnusableCause(model) !== undefined,
			isModelLimited: (model) => this.isAccountLimited(model),
		});
	}

	/**
	 * Whether a fresh root `delegate` call granting knowledge would be admitted under the owner's current policy: the
	 * shipment admission resolves now (the configured default profile, else the session-derived surface; YOLO
	 * included) for a request naming the memory read tool, as a knowledge grant must, then the same plan predicate
	 * admission applies. A lane with no profile of its own (an externally managed member) inherits this rule. A
	 * policy that cannot be resolved grants nothing.
	 */
	previewWorkerReadsKnowledge(): boolean {
		const settings = this.deps.getSettingsManager().getWorkerDelegationSettings();
		let base: ResolvedWorkerProfile | undefined;
		if (settings.orchestrationProfile) {
			const bound = this.getWorkerProfileResolver().resolve({ instructions: "" }, settings.orchestrationProfile);
			if (!bound.ok) return false;
			base = bound.resolved;
		}
		const adaptive = this.resolveWorkerAuthority({
			...(base ? { base } : {}),
			authority: { toolNames: [WORKER_MEMORY_READ_TOOL_NAME] },
		});
		return (
			adaptive.ok && workerPlanReadsKnowledge(this.buildWorkerExecutionPlan(adaptive.shipment.profile, settings))
		);
	}

	/** What every worker authority resolution reads from the host: cwd, models, and the owner's model policy. */
	private authorityBase(): Pick<
		WorkerAuthorityResolutionInput,
		| "cwd"
		| "yolo"
		| "modelRegistry"
		| "modelUnusableCause"
		| "isModelAllowed"
		| "allocateAllowedModel"
		| "artifactRetrieveAvailable"
		| "workerToolAdapterNames"
	> {
		return {
			cwd: this.deps.getCwd(),
			yolo: this.deps.getSettingsManager().getEdgeSettings().mode === "yolo",
			artifactRetrieveAvailable: this.workerToolAdapterNames().includes("artifact_retrieve"),
			workerToolAdapterNames: this.workerToolAdapterNames(),
			modelRegistry: this.deps.getModelRegistry(),
			modelUnusableCause: (model) => this.deps.modelUnusableCause(model),
			...(this.deps.isModelAllowed
				? { isModelAllowed: (model: Model<Api>) => this.deps.isModelAllowed!(model) }
				: {}),
			...(this.deps.allocateAllowedModel ? { allocateAllowedModel: () => this.deps.allocateAllowedModel!() } : {}),
		};
	}

	/** Read-only durable worker projection. Undefined means the delegate capability never loaded. */
	getTaskRuntimeSnapshot(): TaskRuntimeProjection | undefined {
		return this.lifecycle.getTaskRuntimeSnapshot();
	}

	/** Reconcile the session goal into an already-loaded worker runtime without defeating lazy UAC. */
	synchronizeGoalState(goal: GoalState): void {
		this.publishGoalTerminalRecords(this.lifecycle.synchronizeGoalState(goal));
		if (isGoalExecutionActive(goal.status) && !this.deps.isDisposed()) this.scheduler.drain();
	}

	private publishGoalTerminalRecords(records: readonly LaneRecord[]): void {
		for (const record of records) {
			this.scheduler.dropQueued(record.laneId);
			this.laneAbortControllers.get(record.laneId)?.abort("goal_terminal");
			this.publishTerminalRecord(record);
		}
		if (records.length > 0 && !this.deps.isDisposed()) this.scheduler.drain();
	}

	private dispatchRecoveredVerification(
		recovery: Extract<PendingVerificationRecovery, { action: "dispatch" }>,
	): WorkerRecoveryDispatchResult {
		const runtime = runtimeGenerationAdmission(this.deps.getAgentDir());
		return runtime.runNow<WorkerRecoveryDispatchResult>(
			{ kind: "lane", label: "recovered verifier admission" },
			() => {
				const legacyImplementation = recovery.verifierExecutionContract
					? undefined
					: this.resolveWorkerAdmission({
							instructions: recovery.summary,
							profileId: recovery.implementationProfileId,
						});
				const verifierProfileId =
					recovery.verifierExecutionContract?.worker.profile.profileId ??
					(legacyImplementation?.ok ? legacyImplementation.verifierShipment?.profile.profileId : undefined);
				return verifierProfileId
					? this.startInternal(
							this.buildVerifierRequest({
								subjectTaskId: recovery.subjectTaskId,
								subjectAttemptId: recovery.subjectAttemptId,
								verifierProfileId,
								summary: recovery.summary,
								artifactUris: recovery.artifactUris,
							}),
							recovery.verifierExecutionContract,
						)
					: { started: false, skipReason: "independent_verifier_unavailable" };
			},
			() => {
				this.unsubscribeRuntimeRecovery ??= runtime.subscribeAvailability(() => {
					if (runtime.isReplacing) return;
					this.unsubscribeRuntimeRecovery?.();
					this.unsubscribeRuntimeRecovery = undefined;
					try {
						this.drain();
					} catch (error) {
						this.safeWarn(`Worker runtime recovery failed: ${causeHeadline(error)}`);
					}
				});
				return { started: false, skipReason: "runtime_generation_replacing" };
			},
		);
	}

	getProfileCatalog(): Array<{ profileId: string; role: string; description: string }> {
		return this.getWorkerProfileResolver().catalog();
	}

	previewWorkerContract(request: WorkerDelegationRequest): WorkerExecutionContract {
		const admission = this.resolveWorkerAdmission(this.captureWorkerRequest(request));
		if (!admission.ok) throw new Error(admission.skipReason);
		return admission.executionContract;
	}

	private resolveRequiredVerifier(
		profile: OrchestrationProfile,
		modelPinPolicy: WorkerModelPinPolicy,
	): { ok: true; shipment?: ResolvedWorkerProfile } | { ok: false; skipReason: string } {
		if (!profile.requireIndependentVerification) return { ok: true };
		const preset = this.getWorkerProfileResolver().resolveVerifierPreset(profile);
		if (!preset.ok) return { ok: false, skipReason: `independent_verifier_unavailable:${preset.reason}` };
		const modelPin = resolveWorkerModelPin(modelPinPolicy, "verifier");
		const resolved = this.getWorkerProfileResolver().bindPreset(preset.resolved, modelPin?.binding);
		if (!resolved.ok) {
			const reason = pinnedModelSkipReason(modelPin, "verifier", resolved.reason);
			return { ok: false, skipReason: `independent_verifier_unavailable:${reason}` };
		}
		// Fresh verifier profiles pass through the same shipment admission owner as fresh workers.
		// Recovery-pinned verifier contracts bypass this path and preserve their immutable grant.
		const admitted = resolveWorkerAuthority({
			base: resolved.resolved,
			...(modelPin ? { modelPin: modelPin.binding } : {}),
			...this.authorityBase(),
		});
		return admitted.ok
			? { ok: true, shipment: admitted.shipment }
			: { ok: false, skipReason: `independent_verifier_unavailable:${admitted.reason}` };
	}

	private hasExactRecoveredLineageCycle(parentAgentId: string, instructions: string, profileId: string): boolean {
		const normalizedInstructions = instructions.trim();
		const visited = new Set<string>();
		let current = this.lifecycle.getAgent(parentAgentId);
		while (current) {
			if (visited.has(current.agentId)) return true;
			visited.add(current.agentId);
			const dispatch = this.lifecycle.getAgentTurnDispatch(current.agentId);
			if (dispatch?.instructions.trim() === normalizedInstructions && dispatch.profileId === profileId) {
				return true;
			}
			current = current.parentAgentId ? this.lifecycle.getAgent(current.parentAgentId) : undefined;
		}
		return false;
	}

	/** Reject a new logical identity before creating its task, transcript, agent, or queue entry. */
	private newWorkerFleetSkipReason(request: WorkerDelegationRequest, requiredAgentSlots = 1): string | undefined {
		if (requiredAgentSlots < 1) return undefined; // a rung reuses its agent: no identity to judge
		const parentDispatch = request.parentAgentId
			? this.lifecycle.getAgentTurnDispatch(request.parentAgentId)
			: undefined;
		const limits = resolveWorkerFleetLimits(parentDispatch?.executionContract?.worker.profile.delegationLimits);
		const decision = evaluateNewWorkerAdmission(
			this.lifecycle.getTaskRuntimeSnapshot().agents,
			request.parentAgentId,
			limits,
			requiredAgentSlots,
		);
		return decision.ok ? undefined : decision.reasonCode;
	}

	private requiredAgentSlotsForAdmission(request: WorkerDelegationRequest, admission: FreshWorkerAdmission): number {
		const pending = pendingVerifierSlots(this.lifecycle.getTaskRuntimeSnapshot(), [request]);
		return (request.attemptOf ? 0 : 1) + pending + (admission.verifierShipment ? 1 : 0);
	}

	/** Single admission contract shared by enqueue, scheduler revalidation, and execution. */
	/** Whether a plain worker could start now, and the host's reason when not: the readiness check at session start. */
	probeWorkerReadiness(): { readonly ready: true } | { readonly ready: false; readonly reason: string } {
		const admission = this.resolveWorkerAdmission({ instructions: "readiness check" });
		harnessLog.info("readiness", "worker readiness probed", () => ({
			ready: admission.ok,
			reason: admission.ok ? undefined : admission.skipReason,
		}));
		return admission.ok ? { ready: true } : { ready: false, reason: admission.skipReason };
	}

	/** A bot made from a profile, compiled for a session of its own by the resolution a fresh worker of it takes (`bot-session-compile.ts`). */
	compileBotSession(request: WorkerDelegationRequest & { readonly profileId: string }): BotSessionCompilation {
		return compileBotSessionContract(
			{
				resolver: () => this.getWorkerProfileResolver(),
				settings: () => this.deps.getSettingsManager().getWorkerDelegationSettings(),
				modelPinPolicy: () => this.deps.getSettingsManager().getWorkerModelPinPolicy(),
				resolveAuthority: (input) => this.resolveWorkerAuthority(input),
				isModelAllowed: (model) => this.deps.isModelAllowed?.(model) !== false,
				isMetered: (model) => isMeteredSpend(model, this.deps.getModelRegistry()),
				requiredVerifier: (profile, policy) => this.resolveRequiredVerifier(profile, policy),
				plan: (profile, settings) => this.buildWorkerExecutionPlan(profile, settings),
				systemPromptMaxChars: (model) =>
					configuredModelCapabilityProfile(model, this.deps.getSettingsManager()).systemPromptMaxChars,
			},
			request,
		);
	}

	private resolveWorkerAdmission(
		request: WorkerDelegationRequest,
		pinnedContract?: WorkerExecutionContract,
		selectedBinding?: OrchestrationModelBinding,
		admittedAttempt?: AttemptRuntimeState,
	): WorkerAdmission {
		const admission = this.admitWorker(request, pinnedContract, selectedBinding, admittedAttempt);
		if (!admission.ok)
			harnessLog.info("delegation", "a worker was not admitted", () => ({
				reason: admission.skipReason,
				instructionChars: request.instructions.length,
			}));
		return admission;
	}

	private admitWorker(
		request: WorkerDelegationRequest,
		pinnedContract?: WorkerExecutionContract,
		selectedBinding?: OrchestrationModelBinding,
		admittedAttempt?: AttemptRuntimeState,
	): WorkerAdmission {
		pinnedContract ??= request.savedIntent?.executionContract;
		if (
			request.savedIntent &&
			(request.savedIntent.receiptOrigin.sessionId !== this.deps.getSessionId() ||
				!isDeepStrictEqual(request.savedIntent.knowledgeReferences, request.knowledge ?? []) ||
				!isDeepStrictEqual(request.savedIntent.subscriptions, request.subscriptions ?? []))
		)
			return { ok: false, skipReason: "worker_saved_intent_mismatch" };
		if (this.deps.isDisposed() || this.workerAbort.signal.aborted)
			return { ok: false, skipReason: "session_disposed" };
		// Same rule as the durable ledger: emptiness is judged on the trimmed view, but the brief the
		// worker receives is exactly the caller's text.
		const instructions = request.instructions;
		if (!instructions.trim()) return { ok: false, skipReason: "missing_instructions" };
		let subscriptions: readonly HostEventSubscriptionInput[];
		try {
			subscriptions = parseHostEventSubscriptions(request.subscriptions ?? [], "worker subscriptions");
		} catch {
			return { ok: false, skipReason: "worker_subscriptions_invalid" };
		}
		if (!this.deps.isDelegateToolActive()) return { ok: false, skipReason: "delegate_tool_inactive" };
		const settings = this.deps.getSettingsManager().getWorkerDelegationSettings();
		if (!settings.enabled) return { ok: false, skipReason: "worker_delegation_disabled" };
		const modelPinPolicy = pinnedContract
			? ({ status: "absent" } as const)
			: this.deps.getSettingsManager().getWorkerModelPinPolicy();
		if (modelPinPolicy.status === "invalid") {
			return { ok: false, skipReason: "worker_model_pins_invalid" };
		}
		const parentAgent = request.parentAgentId ? this.lifecycle.getAgent(request.parentAgentId) : undefined;
		if (request.parentAgentId && !parentAgent) {
			return { ok: false, skipReason: "orchestration_parent_agent_unknown" };
		}
		const parentContract = parentAgent
			? this.lifecycle.getAgentTurnDispatch(parentAgent.agentId)?.executionContract
			: undefined;
		// A named specialist supplies omitted defaults from its durable contract. Fresh root
		// defaults cannot describe its existing tool surface, resources or model selection.
		// Live policy can still refuse it; the specialization comparison never grants a changed contract.
		const reuseContract =
			!pinnedContract && !request.profileId && request.reuseAgentId
				? this.lifecycle.getAgentTurnDispatch(request.reuseAgentId)?.executionContract
				: undefined;
		const executionContext =
			request.executionContext === undefined ? undefined : decodeExecutionContext(request.executionContext);
		if (
			request.executionContext !== undefined &&
			(!executionContext || executionContext.sessionId !== this.deps.getSessionId())
		) {
			return { ok: false, skipReason: "worker_execution_context_invalid" };
		}
		const executionCwd =
			pinnedContract?.worker.authority.cwd ??
			reuseContract?.worker.authority.cwd ??
			parentContract?.worker.authority.cwd ??
			executionContext?.cwd;
		if (parentAgent && !parentContract) {
			return { ok: false, skipReason: "orchestration_parent_authority_missing" };
		}
		if (pinnedContract && request.profileId && request.profileId !== pinnedContract.worker.profile.profileId) {
			return { ok: false, skipReason: "orchestration_execution_contract_mismatch" };
		}
		let authority = request.authority;
		if (!pinnedContract) {
			const parsed = admitWorkerAuthority(authority);
			if (!parsed.ok) return parsed;
			authority = parsed.authority;
		}
		let baseShipment: ResolvedWorkerProfile | undefined;
		let basePreset: ResolvedWorkerProfilePreset | undefined;
		if (pinnedContract) {
			const pinned = this.modelFailover.resolveContract(pinnedContract.worker, admittedAttempt);
			if (!pinned.ok) return { ok: false, skipReason: pinned.reason };
			baseShipment = pinned.resolved;
		} else {
			const inherited = reuseContract ?? (!request.profileId ? parentContract : undefined);
			if (inherited) {
				const resolved = this.getWorkerProfileResolver().resolveContract(inherited.worker);
				if (!resolved.ok) return { ok: false, skipReason: resolved.reason };
				baseShipment = resolved.resolved;
			} else if (request.profileId || settings.orchestrationProfile) {
				const configured = this.getWorkerProfileResolver().resolvePreset(request, settings.orchestrationProfile);
				if (!configured.ok) return { ok: false, skipReason: configured.reason };
				basePreset = configured.resolved;
			}
		}
		const effectiveRole: WorkerRole =
			authority?.role ?? baseShipment?.profile.role ?? basePreset?.profile.role ?? defaultWorkerRole(authority);
		const modelPin = resolveWorkerModelPin(modelPinPolicy, effectiveRole, request);
		// Not blocked: a roles-only policy can leave an unlisted role unpinned; its explicit model is recorded.
		const modelPinBypass: WorkerRole | undefined = isPinBypass(modelPinPolicy, effectiveRole, request)
			? effectiveRole
			: undefined;
		if (basePreset) {
			const bound = this.getWorkerProfileResolver().bindPreset(basePreset, modelPin?.binding);
			if (!bound.ok) {
				return {
					ok: false,
					skipReason: pinnedModelSkipReason(modelPin, effectiveRole, bound.reason),
				};
			}
			baseShipment = bound.resolved;
		}
		const excludeLeadModels = verifierExcludeLeadModels(
			this.lifecycle.getTaskRuntimeSnapshot().attempts,
			request,
			admittedAttempt,
		);
		const adaptive = pinnedContract
			? { ok: true as const, shipment: baseShipment! }
			: this.resolveWorkerAuthority({
					authority,
					planStep: request.planStep,
					executionCwd,
					...(request.turnOrigin?.thirdParty === true ? { thirdParty: true } : {}),
					...(baseShipment ? { base: baseShipment } : {}),
					...(modelPin ? { modelPin: modelPin.binding } : selectedBinding ? { routeChoice: selectedBinding } : {}),
					...(excludeLeadModels.length > 0 ? { excludeLeadModels } : {}),
					...(request.delegationLimits ? { delegationLimits: request.delegationLimits } : {}),
					...(request.reportsProgress ? { reportsProgress: true } : {}),
					...(request.reportsLeaderActions ? { reportsLeaderActions: true } : {}),
				});
		if (!adaptive.ok)
			return { ok: false, skipReason: pinnedModelSkipReason(modelPin, effectiveRole, adaptive.reason) };
		let shipment = adaptive.shipment;
		if (
			request.requireExactModel &&
			(shipment.model.provider !== authority?.model?.provider || shipment.model.id !== authority?.model?.modelId)
		)
			return { ok: false, skipReason: "objective_expert_model_conflicts_with_admission" };
		if (this.deps.isModelAllowed?.(shipment.model) === false) {
			return { ok: false, skipReason: "worker_model_disallowed" };
		}
		if (parentContract) {
			const narrowed = narrowWorkerShipmentContext(shipment, parentContract.worker);
			if (!narrowed.ok) return narrowed;
			shipment = narrowed.shipment;
		}
		if (
			parentAgent &&
			this.hasExactRecoveredLineageCycle(parentAgent.agentId, instructions, shipment.profile.profileId)
		) {
			return { ok: false, skipReason: "recursive_delegation_cycle" };
		}
		const verifierSubject = request.verificationOfTaskId !== undefined || request.reviewOf !== undefined;
		const roleRefusal = workerProfileRoleRefusal(shipment.profile, verifierSubject);
		if (roleRefusal) return { ok: false, skipReason: roleRefusal };
		let verifierShipment: ResolvedWorkerProfile | undefined;
		const verifierContract = pinnedContract?.verifier ?? reuseContract?.verifier;
		if (verifierContract) {
			const verifier = this.getWorkerProfileResolver().resolveContract(verifierContract);
			if (!verifier.ok) {
				return { ok: false, skipReason: `independent_verifier_unavailable:${verifier.reason}` };
			}
			verifierShipment = verifier.resolved;
		} else {
			const verifier = this.resolveRequiredVerifier(shipment.profile, modelPinPolicy);
			if (!verifier.ok) return verifier;
			verifierShipment = verifier.shipment;
		}
		if (verifierShipment && request.turnScopedWorkspace)
			return { ok: false, skipReason: "independent_verifier_requires_durable_workspace" };
		if (verifierShipment && parentContract) {
			const verifierBoundary = parentContract.verifier ?? parentContract.worker;
			const narrowed = narrowWorkerShipmentContext(verifierShipment, verifierBoundary);
			if (!narrowed.ok) return narrowed;
			verifierShipment = narrowed.shipment;
		}
		if (verifierShipment && this.deps.isModelAllowed?.(verifierShipment.model) === false) {
			return { ok: false, skipReason: "independent_verifier_unavailable:worker_model_disallowed" };
		}
		const capability = configuredModelCapabilityProfile(shipment.model, this.deps.getSettingsManager());
		if (!capability.backgroundLanesEnabled) {
			return { ok: false, skipReason: "model_delegation_unsupported" };
		}
		// The model-facing delegate surface cannot name profile resources. An absent or empty
		// runtime selection therefore means "use the owner-admitted profile set", not "drop it".
		// Non-empty task metadata is an exact narrowing and remains fail-closed for unknown or
		// duplicate ids before any durable task or provider request is created.
		const requestedResourcePointerIds = request.taskContext?.resourcePointerIds ?? [];
		const selectedResources = selectWorkerResourcePointers(
			shipment.resourcePointers,
			requestedResourcePointerIds.length ? requestedResourcePointerIds : undefined,
		);
		if (!selectedResources.ok) return { ok: false, skipReason: selectedResources.reason };
		const currentExecutionPlan = this.buildWorkerExecutionPlan(shipment.profile, settings, executionCwd);
		const explicitlySelectedProfile =
			!pinnedContract &&
			(request.profileId !== undefined || (!parentContract && settings.orchestrationProfile !== undefined));
		if (explicitlySelectedProfile) {
			const activeAdapterNames = new Set(this.workerToolAdapterNames());
			const unavailableAdapters = mapToolNamesForPlatform(shipment.profile.toolNames).filter(
				(toolName) => WORKER_TOOL_ADAPTER_NAMES.has(toolName) && !activeAdapterNames.has(toolName),
			);
			if (unavailableAdapters.length > 0) {
				return {
					ok: false,
					skipReason: `orchestration_tool_unavailable:${[...new Set(unavailableAdapters)].join(",")}`,
				};
			}
		}
		if (!pinnedContract && authority?.toolNames) {
			const materializedTools = currentExecutionPlan.toolManifests.map((manifest) => manifest.toolName);
			const materializedSet = new Set(materializedTools);
			const missingTools = mapToolNamesForPlatform(authority.toolNames).filter(
				(toolName) => !materializedSet.has(toolName),
			);
			if (missingTools.length > 0) {
				return { ok: false, skipReason: `orchestration_tool_unavailable:${[...new Set(missingTools)].join(",")}` };
			}
		}
		if (!pinnedContract) {
			shipment = bindCompiledToolSurface(shipment, currentExecutionPlan);
		}
		const inheritedAuthority = pinnedContract?.worker.authority ?? parentContract?.worker.authority;
		const executionPlan =
			inheritedAuthority && (pinnedContract || this.deps.getSettingsManager().getEdgeSettings().mode !== "yolo")
				? narrowWorkerExecutionPlan(inheritedAuthority, currentExecutionPlan)
				: currentExecutionPlan;
		const retainedAttempt = admittedAttempt ?? this.replayedWorkerAttempt(request.messageReplayKey);
		if (retainedAttempt && !isDeepStrictEqual(retainedAttempt.dispatch.subscriptions ?? [], subscriptions))
			return { ok: false, skipReason: "worker_subscription_task_mismatch" };
		if (
			retainedAttempt &&
			(this.lifecycle.getTaskRuntimeSnapshot().attempts[retainedAttempt.attemptId]?.taskId !==
				retainedAttempt.taskId ||
				(admittedAttempt !== undefined &&
					this.lifecycle.getActiveAttempt(retainedAttempt.taskId)?.attemptId !== retainedAttempt.attemptId) ||
				retainedAttempt.dispatch.instructions !== request.instructions ||
				retainedAttempt.dispatch.ownerDirect !== request.ownerDirect ||
				!isDeepStrictEqual(retainedAttempt.dispatch.turnOrigin, request.turnOrigin) ||
				!isDeepStrictEqual(retainedAttempt.dispatch.knowledgeReferences ?? [], request.knowledge ?? []))
		)
			return { ok: false, skipReason: "worker_knowledge_task_mismatch" };
		let knowledgeGrant: KnowledgeGrant | undefined;
		try {
			const references = parseKnowledgeGrantReferences(request.knowledge ?? []);
			if (references.length > 0) {
				if (!workerPlanReadsKnowledge(executionPlan))
					return { ok: false, skipReason: "worker_knowledge_capability_required" };
				// Retained tasks keep exact references; the broker projects unavailable records as cleared.
				// Only fresh tasks re-admit current record content.
				if (!retainedAttempt && !request.savedIntent) {
					knowledgeGrant = request.knowledge ? this.knowledgeGrants.get(request.knowledge) : undefined;
					if (!knowledgeGrant) {
						knowledgeGrant = this.deps.captureKnowledgeGrant?.(references);
						if (!knowledgeGrant) return { ok: false, skipReason: "worker_knowledge_unavailable" };
						this.knowledgeGrants.set(request.knowledge!, knowledgeGrant);
					}
					if (!knowledgeGrant.isCurrent()) return { ok: false, skipReason: "worker_knowledge_stale" };
				}
			}
		} catch {
			return { ok: false, skipReason: "worker_knowledge_invalid" };
		}
		const verifierExecutionPlan = verifierShipment
			? this.buildWorkerExecutionPlan(verifierShipment.profile, settings, executionCwd)
			: undefined;
		if (!pinnedContract && verifierShipment && verifierExecutionPlan) {
			verifierShipment = bindCompiledToolSurface(verifierShipment, verifierExecutionPlan);
		}
		// A pinned worker retains its admitted soul.
		const compiled = bindCompiledWorker(
			shipment,
			verifierShipment,
			pinnedContract ? undefined : request.botSoul,
			capability.systemPromptMaxChars,
		);
		if (!compiled.ok) return compiled;
		shipment = compiled.shipment;
		const inheritedVerifierAuthority =
			pinnedContract?.verifier?.authority ?? parentContract?.verifier?.authority ?? parentContract?.worker.authority;
		const boundedVerifierExecutionPlan =
			verifierExecutionPlan &&
			inheritedVerifierAuthority &&
			(pinnedContract || this.deps.getSettingsManager().getEdgeSettings().mode !== "yolo")
				? narrowWorkerExecutionPlan(inheritedVerifierAuthority, verifierExecutionPlan)
				: verifierExecutionPlan;
		for (const plan of [executionPlan, boundedVerifierExecutionPlan]) {
			if (!plan) continue;
			const refusal = workerMemoryScopeRefusal(this.deps.getAgentDir(), plan);
			if (refusal) return { ok: false, skipReason: refusal };
		}
		const executionContract =
			pinnedContract ??
			workerExecutionContractFromPlans(
				shipment,
				executionPlan,
				verifierShipment ? { shipment: verifierShipment, plan: boundedVerifierExecutionPlan! } : undefined,
			);
		return this.writeReservations.validateAdmission({
			ok: true,
			instructions,
			settings,
			shipment,
			...(verifierShipment ? { verifierShipment } : {}),
			resourcePointerIds: selectedResources.pointers.map((pointer) => pointer.id),
			knowledgeReferences: request.knowledge ?? [],
			subscriptions,
			...(knowledgeGrant ? { knowledgeGrant } : {}),
			...(retainedAttempt ? { admittedAttemptId: retainedAttempt.attemptId } : {}),
			executionContract,
			executionPlan,
			// Match the bound model (allocateAllowedModel can move shipment.model off authority or pin).
			modelRouteSource: resolveModelRouteSource({
				pinnedContract: Boolean(pinnedContract),
				modelPinBinding: modelPin?.binding,
				authorityModel: authority?.model,
				shipmentModel: shipment.model,
				hasBasePreset: Boolean(basePreset),
			}),
			...(modelPin && !pinnedContract ? { modelPinSource: modelPin.source } : {}),
			...(modelPinBypass ? { modelPinBypass } : {}),
		});
	}

	private buildVerifierRequest(args: {
		subjectTaskId: string;
		subjectAttemptId: string;
		verifierProfileId: string;
		summary: string;
		artifactUris: readonly string[];
	}): WorkerDelegationRequest {
		return buildVerifierRequestForSnapshot(this.lifecycle.getTaskRuntimeSnapshot(), args);
	}

	private publishTerminalObserversBestEffort(record: LaneRecord): void {
		// DurableTaskRuntime plus the notification outbox/mailbox own terminal acceptance. The lane
		// snapshot is a compatibility projection and telemetry is an observer; neither may reopen an
		// accepted handoff or suppress its in-process publication fence.
		try {
			this.deps.appendLaneRecordSnapshot(record);
		} catch (error) {
			this.safeWarn(`Worker terminal snapshot projection failed for ${record.laneId}: ${causeHeadline(error)}`);
		}
		emitWorkerTerminalTelemetry(this.deps.emitAutonomyTelemetry, (m) => this.safeWarn(m), record);
	}

	private deliverTerminalHandoff(handoff: Readonly<WorkerTerminalHandoff>): WorkerTerminalHandoffDelivery {
		const delivery = this.agentControl.deliverWorkerTerminalHandoff(handoff);
		if (!delivery.accepted) {
			this.safeWarn(
				`Worker terminal handoff for ${handoff.record.laneId} was not accepted${delivery.skipReason ? `: ${delivery.skipReason}` : "."}`,
			);
			return "retained";
		}
		const reported = this.deps.reportWorkerTerminal?.(handoff);
		if (reported && !reported.ok) {
			this.safeWarn(`Worker terminal handoff for ${handoff.record.laneId} failed: ${reported.reason}`);
			return "retained";
		}
		const notification = this.lifecycle.getAttemptTerminalNotification(handoff.terminalAttemptId);
		if (notification?.status === "pending") {
			this.lifecycle.markNotificationsDelivered([notification.notificationId]);
		}
		this.publishedTerminalAttemptIds.add(handoff.terminalAttemptId);
		this.publishTerminalObserversBestEffort(handoff.record);
		try {
			this.notifications.statusChanged();
		} catch (error) {
			this.safeWarn(`Worker terminal status observer failed for ${handoff.record.laneId}: ${causeHeadline(error)}`);
		}
		try {
			this.agentControl.signalStateChanged();
		} catch (error) {
			this.safeWarn(`Worker terminal state observer failed for ${handoff.record.laneId}: ${causeHeadline(error)}`);
		}
		return "delivered";
	}

	/** Resolve an already-captured terminal by attempt, never by the lane's mutable latest selection. */
	private resolveTerminalRecord(record: LaneRecord): {
		record: LaneRecord;
		attempt: AttemptRuntimeState;
		childAgentId: string;
		parentAgentId: string | undefined;
	} {
		const snapshot = this.lifecycle.getTaskRuntimeSnapshot();
		const attempt = record.attemptId ? snapshot.attempts[record.attemptId] : undefined;
		if (!attempt || attempt.taskId !== record.laneId)
			throw new Error(
				`Worker terminal ${record.laneId} has no matching attempt ${record.attemptId ?? "(missing)"}.`,
			);
		const current = projectWorkerAttemptLaneRecord(snapshot, attempt.attemptId);
		if (!current || !isLaneTerminalStatus(current.status))
			throw new Error(`Worker attempt ${attempt.attemptId} has no terminal projection.`);
		const childAgentId = workerIdForAttempt(attempt) ?? record.laneId;
		return {
			record: current,
			attempt,
			childAgentId,
			parentAgentId: snapshot.agents[childAgentId]?.parentAgentId ?? attempt.dispatch.parentAgentId,
		};
	}

	/** Whether this host runs the attempt: every one, unless it runs only part of its parent's work. */
	private runsParentAttempt(attempt: AttemptRuntimeState): boolean {
		return this.deps.runsAttempt?.(attempt, this.lifecycle.getTaskRuntimeSnapshot()) ?? true;
	}

	get linkedTurnBudgets(): Pick<RequestCostBounds, "reserveLinkedTurn" | "refreshLinkedTurnBudgets"> {
		return this.costBounds;
	}

	/** Whether the attempt's spend is metered, the spend the delegation budgets bound (a subscription turn is not money). */
	attemptIsMetered(attempt: AttemptRuntimeState): boolean {
		return this.costBounds.isMeteredAttempt(attempt);
	}

	/** Whether this parent still has to import writes another host recorded for the attempt. */
	private holdsParentWrites(attempt: AttemptRuntimeState): boolean {
		return this.deps.importParentWrite !== undefined && attempt.parentWrites !== undefined;
	}

	private retainCancelledMutationClaim(attempt: AttemptRuntimeState, childAgentId: string): boolean {
		return retainCancelledWorkerMutationClaim({
			attempt,
			hasClaim: () => this.workerClaimSnapshot(attempt.taskId, attempt.attemptId) !== undefined,
			openConversation: () => this.openWorkerTranscript(childAgentId),
			journal: { orchestrationHome: this.deps.getOrchestrationHome(), parentSessionId: this.deps.getSessionId() },
			saveClaim: (claim, request, options) => this.deps.saveWorkerClaimSnapshot(claim, request, options),
			warn: (message) => this.safeWarn(message),
		});
	}

	private publishRecoveredTerminalRecords(records: readonly LaneRecord[]): void {
		const handoffs: WorkerTerminalHandoff[] = [];
		const directRecords: LaneRecord[] = [];
		for (const input of records) {
			let terminal: ReturnType<WorkerDelegationController["resolveTerminalRecord"]>;
			try {
				terminal = this.resolveTerminalRecord(input);
			} catch (error) {
				this.safeWarn(`Worker terminal recovery retained invalid identity: ${causeHeadline(error)}`);
				continue;
			}
			const { record, attempt, childAgentId, parentAgentId } = terminal;
			if (this.holdsParentWrites(attempt)) continue;
			this.agentControl.settleCancelledWorkerSteers(record);
			this.recovery.clearScheduledRetry(attempt.attemptId);
			if (this.publishedTerminalAttemptIds.has(attempt.attemptId)) continue;
			if (!this.retainCancelledMutationClaim(attempt, childAgentId)) continue;
			if (parentAgentId) {
				handoffs.push({
					terminalAttemptId: attempt.attemptId,
					parentAgentId,
					childAgentId,
					record,
				});
			} else {
				directRecords.push(record);
			}
		}
		if (handoffs.length > 0) {
			try {
				for (const rejection of this.terminalHandoffs.rehydrate(handoffs).rejected) {
					this.safeWarn(
						`Worker terminal handoff for ${rejection.laneId} (attempt ${rejection.terminalAttemptId}) was retained durably but not adopted: ${rejection.error instanceof Error ? rejection.error.message : String(rejection.error)}`,
					);
				}
			} catch (error) {
				this.safeWarn(
					`Worker terminal handoff recovery was retained durably but not adopted: ${causeHeadline(error)}`,
				);
			}
		}
		for (const record of directRecords) this.publishTerminalRecord(record);
	}

	/**
	 * A subject's claim was stored while its independent verification was pending. Once a verifier has
	 * settled it, that pending blocker no longer holds: restate it from the verdict, re-judged by the
	 * same gate, so the parent's handoff, status and goal evidence read the review state that is true.
	 */
	/** One generation's claim as the parent holds it, its pending outbox claim included (a non-parent host records there). */
	private workerClaimSnapshot(taskId: string, attemptId: string): WorkerClaimSnapshotPayload | undefined {
		return readWorkerClaimSnapshotForAttempt(
			getActiveSessionBranchEntries(this.deps.getSessionManager()),
			this.lifecycle.getTaskRuntimeSnapshot().attempts[attemptId]?.parentWrites,
			taskId,
			attemptId,
		);
	}

	private settleVerifiedSubjectClaim(record: LaneRecord): void {
		if (!record.attemptId) return;
		const snapshot = this.lifecycle.getTaskRuntimeSnapshot();
		const attempt = snapshot.attempts[record.attemptId];
		const verification = attempt ? attemptVerification(snapshot, attempt) : undefined;
		if (!verification) return;
		const stored = this.workerClaimSnapshot(record.laneId, record.attemptId);
		if (!stored || !isVerificationPending(stored.claim)) return;
		const settled = withoutVerificationPending(stored.claim);
		// The reason the recorded verdict names; a code that is not a verdict code is quoted as recorded.
		const parsedVerdict = verdictOfReasonCode(verification.reasonCode);
		const reason =
			parsedVerdict === undefined
				? verification.reasonCode
				: parsedVerdict.kind === "rejected"
					? parsedVerdict.reasonCodes.join(",")
					: parsedVerdict.kind === "inconclusive"
						? parsedVerdict.cause
						: "";
		const blockers = [
			...(settled.blockers ?? []),
			...(verification.verdict === "accepted"
				? []
				: [
						`independent verification ${verification.verdict}: ${reason || "no reason recorded"}`.slice(
							0,
							MAX_WORKER_CLAIM_BLOCKER_CHARS,
						),
					]),
		];
		const { blockers: _settledBlockers, ...claim } = settled;
		try {
			this.deps.saveWorkerClaimSnapshot({ ...claim, ...(blockers.length > 0 ? { blockers } : {}) }, stored.request, {
				cwd: attempt?.dispatch.executionContract?.worker.authority.cwd,
				attemptId: record.attemptId,
			});
		} catch (error) {
			this.safeWarn(`Failed to settle verified worker claim ${record.laneId}: ${causeHeadline(error)}`);
		}
	}

	/** Every fan-out group in the durable ledger, derived on demand; there is no second record of a group. */
	getFanoutGroups(): FanoutGroupReport[] {
		return deriveFanoutGroups(this.lifecycle.getTaskRuntimeSnapshot()).map((group) => {
			const failures = [...this.raceCancelFailures.values()].filter((failure) => failure.groupId === group.groupId);
			return failures.length === 0
				? group
				: {
						...group,
						cancelFailures: failures.map(({ memberId, laneId, attempts, reason }) => ({
							memberId,
							laneId,
							attempts,
							reason,
						})),
					};
		});
	}

	/** Race losers whose cancel threw; keyed by lane. Event-driven retry once, then a standing finding. */
	private readonly raceCancelFailures = new Map<
		string,
		{ groupId: string; memberId: string; laneId: string; agentId: string; attempts: number; reason: string }
	>();

	private cancelRaceLoser(
		loser: { groupId: string; memberId: string; laneId: string; agentId: string },
		reasonCode: string,
		attempts: number,
	): void {
		try {
			this.agentControl.cancelWorkerAgent(loser.agentId, reasonCode);
			this.raceCancelFailures.delete(loser.laneId);
		} catch (error) {
			const reason = causeHeadline(error);
			this.raceCancelFailures.set(loser.laneId, { ...loser, attempts, reason });
			this.safeWarn(
				`Fan-out ${loser.groupId} candidate ${loser.memberId} could not be cancelled after the race was won (attempt ${attempts}); it keeps running: ${reason}`,
			);
		}
	}

	/**
	 * The one retry of a failed race-loser cancel, taken on the next terminal or drain event (never a timer).
	 * A loser that has since ended is forgotten; one that survives the retry stays a finding on the group
	 * (`delegate status` and every member's handoff) until it ends.
	 */
	private retryRaceCancels(): void {
		if (this.raceCancelFailures.size === 0) return;
		const groups = deriveFanoutGroups(this.lifecycle.getTaskRuntimeSnapshot());
		for (const failure of [...this.raceCancelFailures.values()]) {
			const group = groups.find((candidate) => candidate.groupId === failure.groupId);
			const member = group?.members.find((candidate) => candidate.laneId === failure.laneId);
			const winner = group?.winner;
			if (!group || !winner || member?.state !== "pending") {
				this.raceCancelFailures.delete(failure.laneId);
				continue;
			}
			if (failure.attempts >= 2) continue;
			this.cancelRaceLoser(failure, raceLostReasonCode(winner.laneId as string), failure.attempts + 1);
		}
	}

	/**
	 * A race member's accepted result wins: the candidates still queued or running are cancelled through
	 * the ordinary cancel path, with the winner's lane in the reason so each one's own terminal handoff
	 * attributes it. Only an accepted terminal triggers this (a result awaiting independent verification
	 * projects as running), a later accepted candidate that finished anyway is attributed, never
	 * cancelled, and the sweep is idempotent because it acts only on candidates that are still pending.
	 */
	private settleFanoutRace(record: LaneRecord): void {
		if (record.status !== "succeeded") return;
		const group = fanoutGroupOfLane(this.getFanoutGroups(), record.laneId);
		if (group?.kind !== "race" || group.winner?.laneId !== record.laneId) return;
		const reasonCode = raceLostReasonCode(record.laneId);
		for (const loser of raceLosersToCancel(group)) {
			this.cancelRaceLoser(
				{
					groupId: group.groupId,
					memberId: loser.memberId,
					laneId: loser.laneId as string,
					agentId: loser.agentId as string,
				},
				reasonCode,
				1,
			);
		}
	}

	private publishTerminalRecord(record: LaneRecord): void {
		if (!isLaneTerminalStatus(record.status)) return;
		const { record: current, attempt, childAgentId, parentAgentId } = this.resolveTerminalRecord(record);
		// Writes another host recorded for this attempt (its claim first) land before its terminal is published; the
		// next recovery pass imports them and publishes. A foreground attempt never records any.
		if (this.holdsParentWrites(attempt)) return;
		record = current;
		this.agentControl.settleCancelledWorkerSteers(record);
		this.settleVerifiedSubjectClaim(record);
		this.retryRaceCancels();
		this.settleFanoutRace(record);
		this.recovery.clearScheduledRetry(attempt.attemptId);
		const attemptId = attempt.attemptId;
		if (this.publishedTerminalAttemptIds.has(attemptId)) return;
		if (!this.retainCancelledMutationClaim(attempt, childAgentId)) return;
		if (attempt.status === "cancelled") this.releaseSettledProjectContext(childAgentId);
		if (parentAgentId) {
			try {
				this.terminalHandoffs.retain({
					parentAgentId,
					childAgentId,
					terminalAttemptId: attemptId,
					record,
				});
				this.terminalHandoffs.signal();
			} catch (error) {
				this.safeWarn(`Worker terminal handoff retention for ${record.laneId} failed: ${causeHeadline(error)}`);
			}
			return;
		}
		this.recordTerminal(record);
		this.publishedTerminalAttemptIds.add(attemptId);
		this.publishTerminalObserversBestEffort(record);
		this.agentControl.signalStateChanged();
	}

	/**
	 * A pre-execution denial still owns a prepared durable lane. Publish its terminal projection at
	 * this boundary: immediate callers have no scheduler promise to observe and must not wait for a
	 * future recovery read to receive the handoff. Repeated late cancellation paths are inert via
	 * the attempt-id publication fence above.
	 */
	private cancelAndPublish(laneId: string, reasonCode: string, detail?: string): LaneRecord | undefined {
		if (!this.ownsProjectLane(laneId)) return undefined;
		const record = this.lifecycle.cancel(laneId, reasonCode, detail);
		if (record) this.publishTerminalRecord(record);
		if (record && !this.deps.isDisposed()) this.scheduler.drain();
		return record;
	}

	/** Running workers holding a slot: a worker yielded while it waits on another gives its slot back meanwhile. */
	private runningSlotCount(): number {
		const snapshot = this.lifecycle.getTaskRuntimeSnapshot();
		const { held, pruned } = this.fleet.heldYields((attemptId) =>
			isLeasedOrRunningAttemptStatus(snapshot.attempts[attemptId]?.status),
		);
		for (const attemptId of pruned) this.yieldedWriteReservations.delete(attemptId);
		return Math.max(0, this.lifecycle.getRunningCount() - held);
	}

	/** How many more workers on this admission's model the fleet has room for, now. */
	private fleetRoom(admission: FreshWorkerAdmission, objectiveId: string | undefined): number {
		const decision = this.fleet.localRoom(workerFleetRoomInput(admission, objectiveId));
		return decision.ok ? decision.room : 0;
	}

	/** That room for a start that skips the queue: none while the machine-wide emergency stop holds every new lane. */
	private directStartRoom(admission: FreshWorkerAdmission, request: WorkerDelegationRequest): number {
		return isEmergencyStopEngaged(this.deps.getAgentDir())
			? 0
			: this.fleetRoom(admission, this.workerGoalBudgetOf(request));
	}

	/** The session's fleet scheduler, for owners that stop, resume or read its room. */
	getFleet(): SessionFleetScheduler {
		return this.fleet;
	}

	private yieldWorkerForWait(callerAgentId: string): () => boolean {
		const caller = this.lifecycle.getAgent(callerAgentId);
		if (!caller) return () => true;
		const attempt = this.lifecycle.getLatestAgentAttempt(caller.agentId);
		if (!attempt || !isLeasedOrRunningAttemptStatus(attempt.status)) return () => true;
		const existingYields = this.fleet.yieldedCount(attempt.attemptId) ?? 0;
		if (existingYields === 0 && attempt.lease) {
			const yieldedReservation = this.writeReservations.yieldForWait(
				attempt.taskId,
				attempt.attemptId,
				attempt.lease.fencingToken,
			);
			if (yieldedReservation) this.yieldedWriteReservations.set(attempt.attemptId, yieldedReservation);
		}
		this.fleet.setYielded(attempt.attemptId, existingYields + 1);
		let restored = false;
		const restore = (): boolean => {
			if (restored) return true;
			const leases = this.fleet.yieldedCount(attempt.attemptId);
			if (leases === undefined) {
				restored = true;
				return true;
			}
			if (leases > 1) {
				this.fleet.setYielded(attempt.attemptId, leases - 1);
				restored = true;
				return true;
			}
			// "blocked" is the only nonterminal outcome here: the caller is still legitimately
			// yielded and must retry restore() later, so its bookkeeping must survive. Every other
			// exit — granted, no reservation to restore, or "denied" below — is terminal and must
			// always release the yield bookkeeping, even when "denied" throws. An entry left behind
			// on that throw path permanently over-counts the fleet's running room for the rest of
			// this attempt's life, silently admitting one worker more than the room allows.
			let stillBlocked = false;
			const releaseYield = () => {
				this.fleet.forgetYield(attempt.attemptId);
				this.yieldedWriteReservations.delete(attempt.attemptId);
				restored = true;
			};
			try {
				const current = this.lifecycle.getLatestAgentAttempt(caller.agentId);
				if (
					!this.deps.isDisposed() &&
					current?.attemptId === attempt.attemptId &&
					isLeasedOrRunningAttemptStatus(current.status)
				) {
					const yieldedReservation = this.yieldedWriteReservations.get(attempt.attemptId);
					if (yieldedReservation) {
						const reservation = this.writeReservations.restoreAfterWait(yieldedReservation);
						if (reservation.kind === "blocked") {
							stillBlocked = true;
							return false;
						}
						if (reservation.kind === "denied") {
							this.laneAbortControllers.get(attempt.taskId)?.abort(reservation.reasonCode);
							throw new Error(`Worker wait could not restore its write reservation: ${reservation.reasonCode}.`);
						}
					}
				}
				releaseYield();
				// An availability generation restores every current waiter before its owner drains the
				// ordinary queue. Re-entering the scheduler here would let an earlier waiter consume a
				// later waiter's released scope. Other restore paths still need this immediate drain,
				// but the restored caller must count against capacity before admission runs.
				if (!this.deps.isDisposed() && !this.writeReservations.isDeliveringAvailability()) {
					this.scheduler.drain(true);
				}
				return true;
			} finally {
				if (!stillBlocked && !restored) releaseYield();
			}
		};
		try {
			this.scheduler.drain(true);
		} catch (error) {
			if (!restore()) {
				throw new AggregateError(
					[error],
					"Worker wait dispatch failed before its write reservation could be restored.",
				);
			}
			throw error;
		}
		return restore;
	}

	/** The facts the fleet's admission bridge decides a queued lane's dispatch on (`fleet/admission-bridge.ts`). */
	private dispatchAdmissionPort(): WorkerDispatchAdmissionPort<FreshWorkerAdmission> {
		return {
			getAgentDir: () => this.deps.getAgentDir(),
			deferRetryIfNeeded: (record, request) => this.recovery.deferRetryIfNeeded(record, request),
			getActiveAttempt: (laneId) => this.lifecycle.getActiveAttempt(laneId),
			getAttemptDispatchReadiness: (attemptId) => this.lifecycle.getAttemptDispatchReadiness(attemptId),
			resolveAdmission: (request, attempt) =>
				this.resolveWorkerAdmission(request, attempt.dispatch.executionContract, undefined, attempt),
			modelOf: (admission) => admission.shipment.model,
			// An attempt on the foreground's local model waits for the foreground turn to end, whichever entrance
			// admitted it and whichever signal drains the queue; the turn's release drains the scheduler.
			holdsForForeground: (attempt, admission) => {
				if (this.foregroundHoldCleared.has(attempt.attemptId)) return false;
				if (this.holdsForLocalForeground(admission.shipment.model)) return true;
				this.foregroundHoldCleared.add(attempt.attemptId);
				return false;
			},
			acquireWriteReservation: (laneId, attempt, admission) =>
				this.writeReservations.acquire(laneId, attempt, admission.executionPlan),
		};
	}

	private withWaitReasons(records: LaneRecord[]): LaneRecord[] {
		const view = {
			tasks: this.lifecycle.getTaskRuntimeSnapshot().tasks,
			ranks: this.scheduler.queueRanks(),
			usageOf: (laneId: string) => {
				const running = this.inFlightLedgers.get(laneId);
				if (!running) return undefined;
				return {
					...running.getUsage(),
					isolation: this.laneIsolation?.isLaneDirectory(running.cwd)
						? ("worktree" as const)
						: ("shared" as const),
				};
			},
		};
		return records.map((record) => withWorkerQueueState(record, this.scheduler, view));
	}

	/** Effective tool and capability grant of a lane's selected attempt, for the parent's start/status views. */
	getWorkerGrant(laneId: string): WorkerGrantSummary | undefined {
		const attempt = this.lifecycle.getActiveAttempt(laneId);
		const authority = attempt?.dispatch.executionContract?.worker.authority;
		if (!attempt || !authority) return undefined;
		const maxCostUsd = costCeilingUsd(authority.budget, this.costBounds.isMeteredAttempt(attempt));
		return {
			toolNames: [...authority.toolNames],
			capabilities: [...authority.capabilities],
			budget: {
				...(authority.budget.maxWallClockMs ? { maxWallClockMs: authority.budget.maxWallClockMs } : {}),
				...(maxCostUsd ? { maxCostUsd } : {}),
			},
		};
	}

	private workerProjectionHeadroomSkipReason(
		contract: WorkerExecutionContract,
		request?: WorkerDelegationRequest,
	): string | undefined {
		const pending = pendingVerifierSlots(this.lifecycle.getTaskRuntimeSnapshot(), request ? [request] : undefined);
		const slots = 1 + pending + (contract.verifier ? 1 : 0);
		try {
			this.lifecycle.ledger.runtime.assertProjectionHeadroom({ tasks: slots, attempts: slots });
			return undefined;
		} catch {
			return "orchestration_projection_capacity_exhausted";
		}
	}

	private workerQueueReservationSkipReason(
		request: WorkerDelegationRequest,
		requestQueueSlots: 0 | 1,
		unpersistedVerifierSlots: 0 | 1,
	): string | undefined {
		if (requestQueueSlots) {
			if (request.turnScopedWorkspace) return "worker_requires_immediate_start";
			if (!this.scheduler.hasQueueCapacity(request.verificationOfTaskId !== undefined))
				return "worker_dispatch_queue_full";
		}
		const pending = pendingVerifierSlots(this.lifecycle.getTaskRuntimeSnapshot(), [request]);
		const remainingQueueSlots = this.fleet.readyWindow() - this.scheduler.queuedCount;
		return requestQueueSlots + pending + unpersistedVerifierSlots > remainingQueueSlots
			? "worker_dispatch_queue_full"
			: undefined;
	}

	private workerContextParentModel(request: WorkerDelegationRequest): { provider: string; model: string } {
		if (request.parentAgentId) {
			const parent = this.lifecycle.getAgent(request.parentAgentId);
			if (!parent) throw new Error("Worker parent logical agent is missing.");
			return workerContextModelIdentity(parent.resumeContext.modelRef);
		}
		const parent = this.deps.getModel();
		if (!parent) throw new Error("Foreground parent model is missing.");
		return { provider: parent.provider, model: parent.id };
	}

	/** Where this session's worker conversations live: the agent directory and the session's orchestration home. */
	private conversationRoots(): WorkerConversationRoots {
		return { agentDir: this.deps.getAgentDir(), orchestrationHome: this.deps.getOrchestrationHome() };
	}

	/** Exact historical reference or current-session alias. A historical name alone never selects a transcript. */
	openWorkerTranscript(agentId: string): WorkerConversation | undefined {
		if (agentId.startsWith(WORKER_TRANSCRIPT_REFERENCE_PREFIX)) {
			return this.conversations.openTranscriptReference(this.conversationRoots(), agentId);
		}
		const agent = this.lifecycle.getAgent(agentId);
		if (!agent) return undefined;
		return this.conversations.open(agentConversation(this.conversationRoots(), agent));
	}

	/**
	 * The messages a worker is born with, before its task: the project chat's view while ICM runs, then the turns the
	 * fork mode selects. The view is the root's own prompt text, not forked history, so `forkTurns` keeps its mode,
	 * boundary and selection unchanged. A verifier is born with no chat view: it judges its subject independently.
	 * `view` reports whether the leading message is that view, so the snapshot can declare it.
	 */
	private workerBirth(
		request: WorkerDelegationRequest,
		mode: SanitizedContextForkMode,
		canZoom = true,
	): { view: boolean; messages: SanitizedContextForkMessage[] } {
		const groupRoot =
			this.groupIsolation.root(request.reuseAgentId) ??
			this.groupIsolation.root(request.preferredAgentId) ??
			this.groupIsolation.root(request.parentAgentId);
		if (groupRoot && !request.parentAgentId) return { view: false, messages: [] };
		const forked =
			mode.kind === "none"
				? []
				: request.parentAgentId
					? selectSanitizedContextFork(this.workerParentForkMessages(request.parentAgentId), mode)
					: sharedRootWorkerFork(this.deps.getSessionManager(), mode);
		if (groupRoot) return { view: false, messages: forked };
		const chat =
			request.verificationOfTaskId || request.reviewOf ? undefined : this.deps.getContinuousChatBirthView?.();
		if (!chat) return { view: false, messages: forked };
		const view = canZoom ? chat.view : stripContinuousChatZoomDirectives(chat.view);
		return { view: true, messages: [{ role: "user", content: view, timestamp: chat.timestamp }, ...forked] };
	}

	private matchesWorkerBirth(
		birth: WorkerContextForkSnapshot,
		forkRequest: string,
		request: WorkerDelegationRequest,
		forkMode: SanitizedContextForkMode,
		executionPlan: WorkerExecutionPlan,
	): boolean {
		if (birth.declaration) return birth.declaration.forkMode === forkRequest;
		const canZoom = executionPlan.readMemory && executionPlan.toolManifests.some((m) => m.toolName === "zoom");
		return isDeepStrictEqual(birth.messages, this.workerBirth(request, forkMode, canZoom).messages);
	}

	private workerParentForkMessages(agentId: string): AgentMessage[] {
		const parent = this.lifecycle.getAgent(agentId);
		if (!parent) throw new Error("Worker parent logical agent is missing.");
		return this.conversations.open(agentConversation(this.conversationRoots(), parent)).getProviderContext().messages;
	}

	private workerContextForkMode(
		request: WorkerDelegationRequest,
		contract: WorkerExecutionContract,
	): ReturnType<typeof resolveWorkerContextInheritanceMode> {
		if (request.verificationOfTaskId || request.reviewOf) return { kind: "none" };
		const mode = request.forkTurns ?? "none";
		return resolveWorkerContextInheritanceMode({
			parent: this.workerContextParentModel(request),
			worker: {
				provider: contract.worker.modelBinding.provider,
				model: contract.worker.modelBinding.modelId,
			},
			...(mode !== undefined ? { mode } : {}),
		});
	}

	private workerTreeAttemptAdmissionSkipReason(
		request: WorkerDelegationRequest,
		taskId = request.attemptOf?.taskId ?? request.modelTransfer?.taskId,
	): string | undefined {
		if (!request.parentAgentId && !taskId) return undefined;
		const snapshot = this.lifecycle.getTaskRuntimeSnapshot();
		const attemptOf = taskId ? latestTaskAttempt(snapshot, taskId) : undefined;
		const rootAgentId = request.parentAgentId
			? this.lifecycle.getAgent(request.parentAgentId)?.rootAgentId
			: attemptOf
				? nativeAgentIdForAttempt(attemptOf)
				: undefined;
		if (!rootAgentId) return undefined;
		const rootTurn = request.parentAgentId ? this.lifecycle.getAgentTurnDispatch(rootAgentId) : attemptOf?.dispatch;
		if (!rootTurn) return undefined;
		const maxAttempts = rootTurn.executionContract?.worker.authority.budget.maxAttempts;
		const seeds = collectWorkerTreeBudgetSeeds(snapshot, rootAgentId, rootTurn.taskId);
		if (workerTreeCanAdmitAttempt(seeds.length, maxAttempts)) return undefined;
		return "worker_tree_attempt_budget_exhausted";
	}

	private workerContextForkAdmissionSkipReason(
		request: WorkerDelegationRequest,
		contract: WorkerExecutionContract,
	): string | undefined {
		try {
			this.workerContextForkMode(request, contract);
			return undefined;
		} catch {
			return "worker_context_inheritance_denied";
		}
	}

	private workerGoalDependencySkipReason(request: WorkerDelegationRequest): string | undefined {
		if (request.verificationOfTaskId) return undefined;
		const goal = this.goalForWorkerRequest(request);
		if (!goal?.requirements || goal.requirements.length === 0) return undefined;
		return unmetGoalDependencyReason({
			goal,
			requirementIds: request.taskContext?.requirementIds ?? [],
			snapshot: () => this.lifecycle.getTaskRuntimeSnapshot(),
			claims: () => getWorkerClaimSnapshots(getActiveSessionBranchEntries(this.deps.getSessionManager())),
		});
	}

	/**
	 * One admission owner for every ordinary worker request. `freshIdentity` separates the checks that
	 * every request must pass -- permission, model policy, goal dependencies, authority, directory,
	 * projection and queue headroom -- from the slots a NEW logical identity consumes. A reused turn
	 * consumes no implementation identity, so a full fleet must not hide an idle compatible
	 * specialist behind a capacity refusal.
	 */
	private admitNewWorkerRequest(
		request: WorkerDelegationRequest,
		pinnedContract?: WorkerExecutionContract,
		options: { freshIdentity?: boolean; selectedBinding?: OrchestrationModelBinding } = {},
	): WorkerAdmission {
		const freshIdentity = options.freshIdentity !== false;
		// A child starts only under a parent whose contract grants children; a leaf parent never has any.
		if (
			request.parentAgentId &&
			!pinnedContract &&
			!contractGrantsChildren(this.lifecycle.getAgentTurnDispatch(request.parentAgentId)?.executionContract)
		) {
			return { ok: false, skipReason: "worker_leaf_delegation_forbidden" };
		}
		const goalDependencySkipReason = this.workerGoalDependencySkipReason(request);
		if (goalDependencySkipReason) return { ok: false, skipReason: goalDependencySkipReason };
		const fleetSkipReason = freshIdentity ? this.newWorkerFleetSkipReason(request) : undefined;
		if (fleetSkipReason) return { ok: false, skipReason: fleetSkipReason };
		const treeAttemptSkipReason = this.workerTreeAttemptAdmissionSkipReason(request);
		if (treeAttemptSkipReason) return { ok: false, skipReason: treeAttemptSkipReason };
		const admission = this.resolveWorkerAdmission(request, pinnedContract, options.selectedBinding);
		if (!admission.ok) return admission;
		const contextForkSkipReason = this.workerContextForkAdmissionSkipReason(request, admission.executionContract);
		if (contextForkSkipReason) return { ok: false, skipReason: contextForkSkipReason };
		if (!request.verificationOfTaskId) this.recovery.recover();
		const headroomSkipReason = freshIdentity
			? this.newWorkerFleetSkipReason(request, this.requiredAgentSlotsForAdmission(request, admission))
			: undefined;
		if (headroomSkipReason) return { ok: false, skipReason: headroomSkipReason };
		const projectionHeadroomSkipReason = this.workerProjectionHeadroomSkipReason(
			admission.executionContract,
			request,
		);
		if (projectionHeadroomSkipReason) return { ok: false, skipReason: projectionHeadroomSkipReason };
		const queueReservationSkipReason = this.workerQueueReservationSkipReason(
			request,
			0,
			admission.verifierShipment ? 1 : 0,
		);
		return queueReservationSkipReason ? { ok: false, skipReason: queueReservationSkipReason } : admission;
	}

	private durableWorkerContextForkReferences(): WorkerContextForkReference[] {
		const references: WorkerContextForkReference[] = [];
		for (const attempt of Object.values(this.lifecycle.getTaskRuntimeSnapshot().attempts)) {
			if (attempt.dispatch.birthContextForkReference) {
				references.push(attempt.dispatch.birthContextForkReference);
			}
		}
		return references;
	}

	private buildWorkerExecutionPlan(
		profile: OrchestrationProfile,
		settings: ResolvedWorkerDelegationSettings,
		executionCwd?: string,
	): WorkerExecutionPlan {
		return buildWorkerExecutionPlan({
			yolo: this.deps.getSettingsManager().getEdgeSettings().mode === "yolo",
			profile,
			settings,
			cwd: this.deps.getCwd(),
			executionCwd,
			foregroundBudget: envelopeCostBudget(this.deps.getCapabilityEnvelope()),
			workerToolAdapterNames: this.workerToolAdapterNames(),
			...workerHostScope(this.deps, executionCwd ?? profile.workspacePath, this.laneIsolation),
		});
	}

	private workerToolAdapterNames(): readonly string[] {
		const active = new Set(
			this.deps.getForegroundToolNames?.() ?? this.deps.getCapabilityEnvelope()?.allowedTools ?? [],
		);
		const names: string[] = [];
		if (this.deps.createBotMessageDirectory) names.push(BOT_MESSAGE_TOOL_NAME);
		if (active.has("artifact_retrieve") && this.deps.getArtifactStore) names.push("artifact_retrieve");
		if (active.has("skill") && this.deps.getSkillReadBroker) names.push("skill");
		if (active.has("skill_audit") && this.deps.getSkillAuditSource) names.push("skill_audit");
		if (active.has("run_toolkit_script")) names.push("run_toolkit_script");
		if (active.has(SYSTEM_ONE_TOOL_NAME)) names.push(SYSTEM_ONE_TOOL_NAME);
		return names;
	}

	/** Fresh and reused dispatches use the same session-scoped control message ID for replay. */
	private controlMessageIdFor(messageReplayKey: string | undefined): string | undefined {
		if (!messageReplayKey) return undefined;
		return workerAgentMessageId(this.deps.getSessionId(), messageReplayKey);
	}

	/** Resolve a replayed caller turn to its already admitted attempt. */
	private replayedWorkerAttempt(messageReplayKey: string | undefined): AttemptRuntimeState | undefined {
		const controlMessageId = this.controlMessageIdFor(messageReplayKey);
		if (!controlMessageId) return undefined;
		return Object.values(this.lifecycle.getTaskRuntimeSnapshot().attempts).find(
			(attempt) => attempt.dispatch.controlMessageId === controlMessageId,
		);
	}

	/** Validate the full command identity before adopting the attempt named by a caller replay key. */
	private replayMatchesAdmittedCommand(
		request: WorkerDelegationRequest,
		admitted: AttemptRuntimeState,
		candidate: WorkerSpecializationFingerprint,
		namespaceKeyOf: (root: string | undefined) => string,
	): boolean {
		if (admitted.dispatch.instructions !== request.instructions) return false;
		if (
			admitted.dispatch.ownerDirect !== request.ownerDirect ||
			!isDeepStrictEqual(admitted.dispatch.turnOrigin, request.turnOrigin) ||
			!isDeepStrictEqual(admitted.dispatch.objectiveRouteOrigin, request.objectiveRouteOrigin)
		)
			return false;
		// The rendered text can read the same for different fields, so a structured task is compared field for field.
		if (!sameTaskBrief(admitted.dispatch.brief, request.brief)) return false;
		if (!isDeepStrictEqual(admitted.dispatch.knowledgeReferences ?? [], request.knowledge ?? [])) return false;
		if (!isDeepStrictEqual(admitted.dispatch.subscriptions ?? [], request.subscriptions ?? [])) return false;
		const admittedContract = admitted.dispatch.executionContract;
		if (!admittedContract) return false;
		const admittedSpecialization = describeWorkerSpecialization(
			admittedContract,
			admitted.dispatch.resourcePointerIds,
			namespaceKeyOf,
			admitted.dispatch.worktreeLaneKey,
		);
		if (
			!sameWorkerSpecialization(admittedSpecialization, candidate) &&
			!sameWorkerSpecialization(
				admittedSpecialization,
				this.withAdmittedLaneDirectory(admittedSpecialization, candidate),
			)
		) {
			return false;
		}
		// A named target must be the specialist that actually owns the admitted task.
		if (request.reuseAgentId && request.reuseAgentId !== workerIdForAttempt(admitted)) return false;
		// Replay compares the admitted command's declaration, not a newly captured parent snapshot.
		// Missing historical evidence cannot prove equality to a current command.
		if (admitted.dispatch.controlForkMode !== JSON.stringify(this.workerContextForkMode(request, admittedContract))) {
			return false;
		}
		const requested = request.taskContext;
		const admittedTask = this.lifecycle.getTask(admitted.taskId)?.task;
		return (
			isDeepStrictEqual([...(admittedTask?.dependsOn ?? [])], [...(requested?.dependsOnTaskIds ?? [])]) &&
			isDeepStrictEqual([...(admitted.dispatch.requirementIds ?? [])], [...(requested?.requirementIds ?? [])]) &&
			isDeepStrictEqual(
				[...(admittedTask?.acceptanceCriterionIds ?? [])],
				[...(requested?.acceptanceCriterionIds ?? [])],
			)
		);
	}

	/**
	 * A worker moved into its own worktree lane runs in the lane's directory, never the caller's, so the replay of
	 * the command that created it differs from the fresh admission in exactly the directory-derived fields (cwd,
	 * write scope, workspace identity). Those take the admitted values; every other field must still match.
	 */
	private withAdmittedLaneDirectory(
		admitted: WorkerSpecializationFingerprint,
		candidate: WorkerSpecializationFingerprint,
	): WorkerSpecializationFingerprint {
		if (!this.laneIsolation?.isLaneDirectory(admitted.cwd)) return candidate;
		// The caller's own directory becomes the lane in the candidate's write scope; any other granted write root
		// stays, so a request with a different grant is never taken for the same specialization.
		const inLane = <T extends Omit<WorkerSpecializationFingerprint, "verifier">>(side: T, lane: T): T => ({
			...side,
			cwd: lane.cwd,
			namespaceKey: lane.namespaceKey,
			writePaths: [...new Set(side.writePaths.map((entry) => (entry === side.cwd ? lane.cwd : entry)))].sort(),
		});
		return {
			...inLane(candidate, admitted),
			...(candidate.verifier && admitted.verifier
				? { verifier: inLane(candidate.verifier, admitted.verifier) }
				: {}),
		};
	}

	/**
	 * Which specialists live in their own worktree lane, and the repository each lane (and the candidate's own
	 * directory) belongs to. A specialist counts only when its lane's registration is bound to that same
	 * specialist, so a lane is never matched through another worker. Resolved before the decision because it reads git.
	 */
	private async laneSpecialistRepositories(
		admission: FreshWorkerAdmission,
		memo: Map<string, Promise<string | undefined>>,
	): Promise<{ candidate: string | undefined; specialists: Map<string, string> }> {
		// Each lane path (and the candidate's directory) is resolved through git at most once per start.
		const once = (key: string, resolve: () => Promise<string | undefined>): Promise<string | undefined> => {
			let pending = memo.get(key);
			if (!pending) {
				pending = resolve();
				memo.set(key, pending);
			}
			return pending;
		};
		const isolation = this.laneIsolation;
		const specialists = new Map<string, string>();
		if (!isolation) return { candidate: undefined, specialists };
		for (const agentId of Object.keys(this.lifecycle.getTaskRuntimeSnapshot().agents)) {
			const cwd = this.lifecycle.getAgentTurnDispatch(agentId)?.executionContract?.worker.authority.cwd;
			if (!cwd || !isolation.isLaneDirectory(cwd)) continue;
			const repository = await once(`lane\0${agentId}\0${cwd}`, () =>
				isolation.boundLaneRepositoryKey(cwd, agentId),
			);
			if (repository) specialists.set(agentId, repository);
		}
		if (specialists.size === 0) return { candidate: undefined, specialists };
		const candidateCwd = admission.executionContract.worker.authority.cwd;
		return {
			candidate: candidateCwd
				? await once(`repo\0${candidateCwd}`, () => isolation.repositoryKey(candidateCwd))
				: undefined,
			specialists,
		};
	}

	private prepareWorkerAttempt(
		request: WorkerDelegationRequest,
		admission: FreshWorkerAdmission,
		existingRecord?: LaneRecord,
	): PreparedWorkerAttempt {
		const lifecycle = this.lifecycle;
		if (existingRecord) {
			return {
				record: existingRecord,
				attempt: lifecycle.getActiveAttempt(existingRecord.laneId),
			};
		}
		const goal = this.goalForWorkerRequest(request);
		const mode = this.workerContextForkMode(request, admission.executionContract);
		const canZoom =
			admission.executionPlan.readMemory &&
			admission.executionPlan.toolManifests.some((manifest) => manifest.toolName === "zoom");
		const birth = request.modelTransfer ? { view: false, messages: [] } : this.workerBirth(request, mode, canZoom);
		const project = this.projectSelections.get(request);
		const allocation = project?.admission.kind === "allocated" ? project.admission.allocation : undefined;
		const prepare = (birthContextForkReference: WorkerContextForkReference, laneId: string) => {
			assertWorkerReceiptAdmission(request.receiptOrigin);
			if (admission.knowledgeGrant && !admission.knowledgeGrant.isCurrent())
				throw new Error("worker_knowledge_stale");
			const controlMessageId =
				this.controlMessageIdFor(request.messageReplayKey) ??
				(allocation ? `project-setup:${allocation.allocationId}` : undefined);
			if (allocation && controlMessageId)
				this.projectDirectory.notePreparation(allocation, { logicalAgentId: laneId, controlMessageId });
			const value = lifecycle.prepare(
				{
					instructions: admission.instructions,
					...(request.modelTransfer ? { modelTransfer: request.modelTransfer } : {}),
					objectiveRouteOrigin: request.objectiveRouteOrigin,
					knowledgeReferences: admission.knowledgeReferences,
					subscriptions: admission.subscriptions,
					...(request.delegationObjectiveId ? { delegationObjectiveId: request.delegationObjectiveId } : {}),
					...(request.brief ? { brief: request.brief } : {}),
					...(request.receiptOrigin ? { receiptOrigin: request.receiptOrigin } : {}),
					...(request.turnOrigin ? { turnOrigin: request.turnOrigin } : {}),
					...(request.ownerDirect === true ? { ownerDirect: true as const } : {}),
					...(controlMessageId ? { controlMessageId } : {}),
					...(request.parentAgentId ? { parentAgentId: request.parentAgentId } : {}),
					birthContextForkReference,
					controlForkMode: JSON.stringify(mode),
					executionContract: admission.executionContract,
					modelRouteSource: admission.modelRouteSource,
					...(admission.modelPinSource ? { modelPinSource: admission.modelPinSource } : {}),
					...(request.reviewOf ? { reviewScope: reviewScopeFromRequest(request.reviewOf) } : {}),
					...(request.planStep ? { planPlacement: request.planStep } : {}),
					requiredCapabilities: admission.executionPlan.requiredCapabilities,
					...(request.verificationOfTaskId
						? {
								verificationOfTaskId: request.verificationOfTaskId,
								verificationOfAttemptId: request.verificationOfAttemptId,
							}
						: {}),
					...(request.attemptOf ? { attemptOfTaskId: request.attemptOf.taskId } : {}),
					taskContext: {
						requirementIds: request.taskContext?.requirementIds ?? [],
						dependsOnTaskIds: request.taskContext?.dependsOnTaskIds ?? [],
						acceptanceCriterionIds: request.taskContext?.acceptanceCriterionIds ?? [],
						resourcePointerIds: admission.resourcePointerIds,
					},
					...(goal ? { goal } : {}),
				},
				laneId,
			);
			if (project) project.consumed = true;
			if (project && allocation) this.projectAgents.set(laneId, project);
			const ownerEpoch = this.deps.getCurrentSubmissionEpoch?.();
			if (ownerEpoch !== undefined) this.notifications.noteAttemptOwnerEpoch(value.attempt.attemptId, ownerEpoch);
			return value;
		};
		if (request.attemptOf) {
			// A rung is a new attempt of its source task: it reopens the source's worker conversation from the birth fork
			// reference the source's last attempt recorded, under the same task id.
			const snapshot = lifecycle.getTaskRuntimeSnapshot();
			const source = snapshot.tasks[request.attemptOf.taskId];
			const birthOfSource = snapshot.attempts[source?.attemptIds.at(-1) ?? ""]?.dispatch.birthContextForkReference;
			if (!birthOfSource) throw new RungRefusedError("source_state_changed", "worker_rung_source_unavailable");
			return prepare(birthOfSource, request.attemptOf.taskId);
		}
		if (project?.admission.kind === "claimed") {
			const imported = project.admission;
			const laneId = lifecycle.getNextAvailableLaneIdCandidate();
			const birth = imported.conversation.getBirthContextForkReference();
			if (!birth) throw new Error("Project worker birth context is missing.");
			const value = prepare(birth, laneId);
			this.conversations.bindProjectMailbox(
				this.conversationRoots(),
				this.deps.getSessionId(),
				laneId,
				imported.conversation,
			);
			lifecycle.ensureAgent({
				agentId: laneId,
				role: admission.executionContract.worker.profile.role,
				resumeContext: imported.reference.resumeContext,
				contextOrigin: {
					parentSessionId: imported.reference.parentSessionId,
					logicalAgentId: imported.reference.logicalAgentId,
				},
			});
			return value;
		}
		return allocateWorkerBirth(
			lifecycle,
			this.contextForks,
			request,
			admission,
			{ ...birth, forkMode: mode },
			() => this.durableWorkerContextForkReferences(),
			prepare,
			(capture) => (allocation ? this.projectDirectory.withPreparationScope(allocation, capture) : capture()),
		);
	}

	private rejectPrepared(prepared: PreparedWorkerAttempt, skipReason: string, warning?: string) {
		this.cancelAndPublish(prepared.record.laneId, skipReason);
		if (warning) this.safeWarn(warning);
		return { started: false, skipReason } as const;
	}

	private queuePreparedWorkerAttempt(
		prepared: PreparedWorkerAttempt,
		request: WorkerDelegationRequest,
		admission: FreshWorkerAdmission,
		options: {
			ensureAgent?: boolean;
			drain?: boolean;
			/** Why the lane waits, for an entrance that queues it without draining: no drain, no other explanation. */
			wait?: WorkerDispatchWait;
			onStarted?: (record: LaneRecord) => void;
		} = {},
	): QueuedWorkerAttemptOutcome {
		const skipReason = this.workerQueueReservationSkipReason(request, 1, 0);
		if (skipReason) return this.rejectPrepared(prepared, skipReason);
		if (options.ensureAgent !== false) {
			const agent = this.ensurePreparedAgent(prepared, admission);
			if ("skipReason" in agent) return agent;
		}
		const priority = request.verificationOfTaskId !== undefined;
		try {
			this.scheduler.enqueue(
				prepared.record,
				{ ...request, profileId: admission.shipment.profile.profileId },
				false,
				priority,
			);
		} catch (error) {
			const reasonCode =
				error instanceof Error && error.message === "worker_dispatch_queue_full"
					? "worker_dispatch_queue_full"
					: "worker_dispatch_enqueue_error";
			return this.rejectPrepared(prepared, reasonCode, `Worker dispatch enqueue failed: ${causeHeadline(error)}`);
		}
		if (options.wait) this.scheduler.noteWait(prepared.record.laneId, options.wait);
		this.notifications.statusChanged();
		options.onStarted?.(prepared.record);
		if (options.drain) this.scheduler.drain();
		return {
			started: true,
			record: prepared.record,
			...(admission.modelPinBypass ? { modelPinBypass: admission.modelPinBypass } : {}),
		};
	}

	private ensurePreparedAgent(
		prepared: PreparedWorkerAttempt,
		admission: FreshWorkerAdmission,
	): PreparedWorkerAgent | Extract<QueuedWorkerAttemptOutcome, { started: false }> {
		try {
			if (!prepared.attempt) throw new Error("Prepared worker attempt is missing.");
			const immutableWorker = prepared.attempt.dispatch.executionContract?.worker;
			if (!immutableWorker) throw new Error("Prepared worker execution contract is missing.");
			const agentId = workerIdForAttempt(prepared.attempt) ?? prepared.record.laneId;
			const birthContextForkReference = prepared.attempt.dispatch.birthContextForkReference;
			const existing = this.lifecycle.getAgent(agentId);
			if (existing) {
				const conversation = this.conversations.open({
					...agentConversation(this.conversationRoots(), existing),
					projectClaim: this.claimAgentProjectContext(existing),
				});
				if (!isDeepStrictEqual(conversation.getBirthContextForkReference(), birthContextForkReference)) {
					throw new Error("Worker conversation birth context conflicts with its durable attempt.");
				}
				const materialized = materializeWorkerResourceBundle(existing.resumeContext.contextPointers);
				if (!materialized.ok) throw new Error(`worker_resource_materialization_${materialized.code}`);
				this.projectAgents.delete(agentId);
				return {
					conversation,
					resources: materialized.pointers,
					resourceSystemPrompt: materialized.systemPrompt,
				};
			}
			const selected = selectWorkerResourcePointers(immutableWorker.resourcePointers, admission.resourcePointerIds);
			if (!selected.ok) throw new Error(selected.reason);
			const materialized = materializeWorkerResourceBundle(selected.pointers);
			if (!materialized.ok) throw new Error(`worker_resource_materialization_${materialized.code}`);
			const conversationOptions = {
				...this.conversationRoots(),
				parentSessionId: this.deps.getSessionId(),
				logicalAgentId: agentId,
				cwd: admission.executionPlan.cwd,
				orchestrationProfileId: immutableWorker.profile.profileId,
				modelRef: formatModelBinding(immutableWorker.modelBinding),
				resourceProfileNames: immutableWorker.profile.resourceProfileNames,
				contextPointers: materialized.pointers,
				...(birthContextForkReference ? { birthContextForkReference } : {}),
			};
			const selection = this.projectAgents.get(agentId)?.admission;
			if (selection?.kind === "allocated")
				this.projectDirectory.bindAllocation(selection.allocation, {
					parentSessionId: this.deps.getSessionId(),
					logicalAgentId: agentId,
					resumeContext: WorkerConversationStore.describe(conversationOptions),
				});
			let conversation = this.conversations.ensure(conversationOptions);
			if (selection?.kind === "allocated") {
				conversation = this.conversations.claimProjectContext({
					...this.conversationRoots(),
					resumeContext: conversation.getResumeContext(),
					expectedLogicalAgentId: agentId,
					owner: selection.allocation.owner,
					specializationKey: selection.allocation.specializationKey,
				});
				this.projectClaims.set(conversation.getResumeContext().sessionId, conversation.getProjectClaim()!);
				this.projectDirectory.publish(selection.allocation);
			}
			this.lifecycle.ensureAgent({
				agentId,
				...(prepared.attempt.dispatch.parentAgentId
					? { parentAgentId: prepared.attempt.dispatch.parentAgentId }
					: {}),
				role: immutableWorker.profile.role,
				resumeContext: conversation.getResumeContext(),
			});
			this.projectAgents.delete(agentId);
			return {
				conversation,
				resources: materialized.pointers,
				resourceSystemPrompt: materialized.systemPrompt,
			};
		} catch (error) {
			return this.rejectPrepared(
				prepared,
				"worker_conversation_unavailable",
				`Worker conversation setup failed: ${causeHeadline(error)}`,
			);
		}
	}

	/** A command only retains a newly acquired claim if it leaves executable work or resources. */
	private withProjectContextAdmission<T>(agent: AgentBindingContract, operation: () => T): T {
		const alreadyOwned = this.projectClaims.has(agent.resumeContext.sessionId);
		this.claimAgentProjectContext(agent);
		try {
			return operation();
		} finally {
			if (!alreadyOwned) this.releaseSettledProjectContext(agent.agentId);
		}
	}

	/**
	 * Release a settled specialist's project claim (and a cancelled allocation). A completed execution's release
	 * throws, since its caller keeps the hold and claim until it succeeds. Any other release that fails is retained
	 * and retried on the release backoff: the claim stays owned by this live process, never dropped.
	 */
	private releaseSettledProjectContext(
		agentId: string,
		conversation?: WorkerConversation,
		completedExecution = false,
	): void {
		try {
			this.releaseSettledProjectContextOrThrow(agentId, conversation, completedExecution);
		} catch (error) {
			if (completedExecution) throw error;
			// Nothing retries after shutdown: the claim stays durable under this process's identity, as before.
			if (this.retainedReleases.closed) {
				this.safeWarn(`Worker project release failed: ${causeHeadline(error)}`);
				return;
			}
			this.retainedReleases.retain(`project:${agentId}`, { kind: "project", agentId }, error);
			this.safeWarn(`Worker ${agentId} project release failed; retrying: ${causeHeadline(error)}`);
		}
	}

	/**
	 * Release a settled specialist's cancelled allocation or registered project claim, unless another
	 * execution holds the specialist or a newer attempt owns the claim.
	 */
	private releaseSettledProjectContextOrThrow(
		agentId: string,
		conversation: WorkerConversation | undefined,
		completedExecution: boolean,
	): ReleaseAttemptResult {
		const agent = this.lifecycle.getAgent(agentId);
		// Required execution cleanup calls only after physical disposal and still owns its one hold.
		// Do not drop that hold before an attempted project release succeeds, or steal another run's hold.
		if (!this.isSpecialistSettled(agentId) && (!completedExecution || this.executingSpecialistIds.get(agentId) !== 1))
			return { superseded: `worker ${agentId} is executing` };
		const latest = agent ? this.lifecycle.getLatestAgentAttempt(agentId) : this.lifecycle.getActiveAttempt(agentId);
		if (latest && NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(latest.status))
			return { superseded: `worker ${agentId} attempt ${latest.attemptId} is ${latest.status}` };
		if (!agent && latest?.status === "cancelled" && !latest.lease) {
			const selection = this.projectAgents.get(agentId)?.admission;
			if (selection?.kind === "allocated") {
				const sessionId = this.projectDirectory.settleCancelledAllocation(selection.allocation, (release) =>
					this.agentControl.releaseQuiescentContext(agentId, release),
				);
				if (sessionId) this.projectClaims.delete(sessionId);
				this.projectAgents.delete(agentId);
			}
		}
		const claim =
			agent?.status === "registered" || agent?.status === "retired"
				? this.projectClaims.get(agent.resumeContext.sessionId)
				: undefined;
		if (agent && claim) {
			const current =
				conversation ??
				this.conversations.open({
					...agentConversation(this.conversationRoots(), agent),
					projectClaim: claim,
				});
			const released = this.agentControl.releaseQuiescentContext(agentId, () => {
				this.conversations.releaseProjectContext(current);
				if (completedExecution && this.projectClaims.get(agent.resumeContext.sessionId) !== claim)
					throw new Error(`Worker ${agentId} project release lost its exact owned claim.`);
				this.projectClaims.delete(agent.resumeContext.sessionId);
			});
			if (completedExecution && released && this.projectClaims.has(agent.resumeContext.sessionId))
				throw new Error(`Worker ${agentId} project release retained its completed claim.`);
		}
		return "released";
	}

	private claimAgentProjectContext(
		agent: AgentBindingContract,
		transferSource?: AttemptRuntimeState,
	): SpecialistContextClaim | undefined {
		const retained = this.projectClaims.get(agent.resumeContext.sessionId);
		if (retained) {
			// Re-adopted: a retained release of this claim must not release it under its new admission.
			this.retainedReleases.delete(`project:${agent.agentId}`);
			return retained;
		}
		const options = agentConversation(this.conversationRoots(), agent);
		const binding = this.conversations.getProjectContextBinding(options);
		if (!binding) return undefined;
		const claimed = this.conversations.claimProjectContext({
			...options,
			specializationKey: binding.specializationKey,
			owner: { parentSessionId: this.deps.getSessionId(), incarnation: this.agentControl.getProcessOwnerId() },
			assertBusyRecovery: (ownership) =>
				transferSource?.lease
					? assertTransferClaimRecoverable(
							ownership,
							this.deps.getSessionId(),
							agent,
							transferSource,
							this.lifecycle.getTaskRuntimeSnapshot(),
						)
					: assertQueuedWorkerContextRecoverable(
							ownership,
							this.deps.getSessionId(),
							agent,
							this.lifecycle.getTaskRuntimeSnapshot(),
						),
		});
		const claim = claimed.getProjectClaim()!;
		this.projectClaims.set(agent.resumeContext.sessionId, claim);
		return claim;
	}

	/** Observing another controller's durable queue never grants cancellation authority over it. */
	private ownsProjectLane(laneId: string): boolean {
		const attempt = this.lifecycle.getActiveAttempt(laneId);
		const agent = this.lifecycle.getAgent(workerIdForAttempt(attempt) ?? laneId);
		if (!agent) return true;
		try {
			const binding = this.conversations.getProjectContextBinding(
				agentConversation(this.conversationRoots(), agent),
			);
			if (binding)
				assertSpecialistContextClaim(binding.ownership, this.projectClaims.get(agent.resumeContext.sessionId));
			return true;
		} catch {
			return false;
		}
	}

	/** Did the caller explicitly, justifiably ask for an independent copy? */
	private independentParallelIntent(request: WorkerDelegationRequest): boolean {
		if (!request.parallelWork) return false;
		parseWorkerParallelWorkIntent(request.parallelWork);
		return true;
	}

	/**
	 * Is this specialist's durable context readable right now? A compatible specialist whose transcript
	 * cannot be opened is a bounded failure about that specialist -- never a reason to quietly create a
	 * second one and abandon its history.
	 */
	private isSpecialistContextReadable(
		agent: Pick<AgentBindingContract, "agentId" | "resumeContext" | "contextOrigin">,
	): boolean {
		try {
			this.conversations.open(agentConversation(this.conversationRoots(), agent));
			return true;
		} catch (error) {
			this.safeWarn(`Worker specialist ${agent.agentId} context is unreadable: ${causeHeadline(error)}`);
			return false;
		}
	}

	/**
	 * Resolve a replayed caller turn against the command it actually admitted. Compilation has already
	 * happened, so the comparison sees this request's effective grant, not the words it was written
	 * with. An exact replay returns the original task -- inert, even after it settled; anything else is
	 * a different request and is refused before any durable write.
	 */
	private resolveReplayedCommand(
		request: WorkerDelegationRequest,
		admission: FreshWorkerAdmission,
	): { kind: "none" } | { kind: "replay"; record: LaneRecord } | { kind: "conflict"; skipReason: string } {
		const admitted = this.replayedWorkerAttempt(request.messageReplayKey);
		if (!admitted) return { kind: "none" };
		// Replay returns an existing receipt without executing work. Compare the recorded path intent;
		// fresh execution separately requires physical directory identity through resolveSpecialistReuse.
		const namespaceKeyOf = (root: string | undefined) => (root === undefined ? "" : `root:${root}`);
		const candidate = describeWorkerSpecialization(
			admission.executionContract,
			admission.resourcePointerIds,
			namespaceKeyOf,
		);
		if (!this.replayMatchesAdmittedCommand(request, admitted, candidate, namespaceKeyOf)) {
			return { kind: "conflict", skipReason: "worker_start_replay_conflict" };
		}
		const record = this.lifecycle.getRecord(admitted.taskId);
		return record ? { kind: "replay", record } : { kind: "conflict", skipReason: "orchestration_projection_missing" };
	}

	/** Whether the attempt's conversation carries a third party's words: dispatched with them, or admitted while running. */
	private carriesThirdPartyWords(attemptId: string): boolean {
		const snapshot = this.lifecycle.getTaskRuntimeSnapshot();
		const attempt = snapshot.attempts[attemptId];
		return attempt !== undefined && conversationTurnOrigin(snapshot, attempt)?.thirdParty === true;
	}

	/**
	 * The one specialization decision every ordinary native entrance shares. It runs on the CURRENT
	 * compiled contract -- after authority resolution and directory capture -- so what is compared is
	 * the effective admission this request would receive, not the words it was written with.
	 */
	private async resolveSpecialistReuse(
		request: WorkerDelegationRequest,
		admission: FreshWorkerAdmission,
		signal?: AbortSignal,
	): Promise<WorkerSpecialistReuseDecision> {
		// A verifier, a review run, a child, a third party's turn, a rung and a plan step never join a specialist's conversation.
		if (startsOwnWorker(request)) return { outcome: "fresh" };
		let independentParallelIntent: boolean;
		try {
			independentParallelIntent = this.independentParallelIntent(request);
		} catch {
			return { outcome: "unavailable", skipReason: "worker_parallel_intent_invalid" };
		}
		const forkMode = this.workerContextForkMode(request, admission.executionContract);
		// An explicit fork is identified by the request it was admitted with. The live chat view and the selected history
		// grow with the chat, so comparing them would retire every explicit-fork specialist as the chat grows.
		const forkRequest = JSON.stringify(forkMode);
		const roots = new Set<string>(workerSpecializationWorkspaceRoots(this.lifecycle.getTaskRuntimeSnapshot()));
		for (const profile of [admission.executionContract.worker, admission.executionContract.verifier]) {
			const root = profile ? workerContractWorkspaceRoot(profile) : undefined;
			if (root) roots.add(root);
		}
		const sessionId = this.deps.getSessionId();
		const namespaceKeys = new Map<string, string>();
		for (const root of roots) {
			try {
				namespaceKeys.set(
					root,
					await this.directories.namespaceKey(
						root,
						signal ? AbortSignal.any([this.workerAbort.signal, signal]) : this.workerAbort.signal,
					),
				);
			} catch (error) {
				// An identity that cannot be resolved is not evidence of difference. Refuse in bounded
				// terms rather than treat an unproven workspace as a new one and duplicate its context.
				this.safeWarn(`Worker workspace identity is unavailable for ${root}: ${causeHeadline(error)}`);
				return { outcome: "unavailable", skipReason: "worker_specialist_namespace_unavailable" };
			}
		}
		let laneMemo = this.laneRepositoryMemos.get(request);
		if (!laneMemo) {
			laneMemo = new Map();
			this.laneRepositoryMemos.set(request, laneMemo);
		}
		const laneRepositories = await this.laneSpecialistRepositories(admission, laneMemo);
		// Every await above could have outlived this request: recheck the owner's live state before the
		// decision is allowed to bind anything.
		if (this.workerSessionChanged(sessionId)) {
			return { outcome: "unavailable", skipReason: "worker_directory_session_changed" };
		}
		if (signal?.aborted || this.workerAbort.signal.aborted) {
			return { outcome: "unavailable", skipReason: "worker_start_aborted" };
		}
		const namespaceKeyOf = (root: string | undefined): string => {
			if (root === undefined) return "";
			const resolved = namespaceKeys.get(root);
			// A root nobody resolved cannot prove identity with anything, including itself.
			return resolved ?? `unresolved:${root}:${randomUUID()}`;
		};
		// Read durable state AFTER the asynchronous identity resolution: another start in this process
		// may have admitted its own specialist while those reads were outstanding.
		const snapshot = this.lifecycle.getTaskRuntimeSnapshot();
		// The worktree lane is read from the durable dispatch on BOTH sides of the comparison: an
		// in-process native dispatch records none today, and ambient process state is not a dispatch.
		const candidate = describeWorkerSpecialization(
			admission.executionContract,
			admission.resourcePointerIds,
			namespaceKeyOf,
		);
		const selected = selectWorkerResourcePointers(
			admission.executionContract.worker.resourcePointers,
			admission.resourcePointerIds,
		);
		if (!selected.ok) return { outcome: "unavailable", skipReason: selected.reason };
		const materialized = materializeWorkerResourceBundle(selected.pointers);
		if (!materialized.ok)
			return { outcome: "unavailable", skipReason: `worker_resource_materialization_${materialized.code}` };
		const decision =
			request.preferredAgentId && !request.reuseAgentId
				? ({ outcome: "fresh" } as const)
				: selectReusableWorkerSpecialist({
						snapshot,
						candidate,
						...(request.reuseAgentId ? { agentId: request.reuseAgentId } : {}),
						isInitializationCompatible: (agent, dispatch) => {
							if (agent && !isDeepStrictEqual(agent.resumeContext.contextPointers, materialized.pointers))
								return false;
							if (forkMode.kind === "none") return true;
							const reference = dispatch.birthContextForkReference;
							if (!reference) return false;
							let birth: WorkerContextForkSnapshot;
							try {
								const origin = agent?.contextOrigin;
								birth = origin
									? openWorkerBirthContext(
											this.deps.getOrchestrationHome(),
											origin.parentSessionId,
											origin.logicalAgentId,
											reference,
										)
									: this.contextForks.open({
											logicalAgentId: agent?.agentId ?? dispatch.logicalLaneId!,
											reference,
										});
							} catch {
								// Preserve the unreadable-context refusal instead of allocating a duplicate.
								return true;
							}
							return this.matchesWorkerBirth(birth, forkRequest, request, forkMode, admission.executionPlan);
						},
						namespaceKeyOf,
						// A specialist that was started in its own worktree lane is matched by everything but its directory,
						// and only when its bound lane was made from the candidate's repository. Reusing it continues the
						// worker in its own lane; no other worker's lane can be reached this way.
						matches: (specialization, specialist, specialistId) =>
							sameWorkerSpecialization(specialization, specialist) ||
							(laneRepositories.specialists.get(specialistId) !== undefined &&
								laneRepositories.specialists.get(specialistId) === laneRepositories.candidate &&
								sameWorkerSpecialization(
									specialization,
									this.withAdmittedLaneDirectory(specialization, specialist),
								)),
						isSettled: (agentId) => this.isSpecialistSettled(agentId),
						releaseHold: (agentId) => this.specialistReleaseHold(agentId),
						isContextReadable: (agent) => this.isSpecialistContextReadable(agent),
						...(independentParallelIntent ? { independentParallelIntent: true } : {}),
					});
		if (request.reuseAgentId) {
			// The caller named a specialist and described its work explicitly. Equal effective options
			// are honoured only after compilation proves they match that specialist; they are never
			// ignored, and they never start different work somewhere else.
			return decision.outcome === "reuse" && decision.agentId === request.reuseAgentId
				? decision
				: {
						outcome: "unavailable",
						skipReason:
							decision.outcome === "unavailable" ? decision.skipReason : "worker_reuse_overrides_incompatible",
					};
		}
		if (decision.outcome === "fresh") {
			const specializationKey = sha256Json([candidate, materialized.pointers]);
			let project: WorkerProjectAdmission;
			try {
				project = this.projectDirectory.admit({
					specializationKey,
					owner: { parentSessionId: sessionId, incarnation: this.agentControl.getProcessOwnerId() },
					independent: independentParallelIntent || Boolean(request.preferredAgentId),
					isCompatible: ({ reference, ownership, birthContextForkReference: birthReference }) => {
						const ownerLifecycle =
							ownership.claim.parentSessionId === sessionId
								? this.lifecycle
								: new WorkerLifecycle({
										orchestrationHome: this.deps.getOrchestrationHome(),
										sessionId: ownership.claim.parentSessionId,
									});
						const bindingStatuses = ownerLifecycle.getProjectOwnerBindingStatuses(reference.resumeContext);
						if (
							bindingStatuses.some(
								(status) => status === "retired" || status === "suspended" || status === "resuming",
							)
						)
							return false;
						if (bindingStatuses.length !== 1 && ownership.state === "idle") {
							// Setup can enroll a transcript before its first agent binding is registered.
							// A cancelled, never-leased birth task proves this is that window, not lost live state.
							const birthAttempt = ownerLifecycle.getActiveAttempt(reference.logicalAgentId);
							if (
								bindingStatuses.length !== 0 ||
								ownership.claim.generation !== 1 ||
								ownership.claim.parentSessionId !== reference.parentSessionId ||
								birthAttempt?.status !== "cancelled" ||
								birthAttempt.lease ||
								!isDeepStrictEqual(birthAttempt.dispatch.birthContextForkReference, birthReference)
							)
								throw new Error("Worker project owner binding is unavailable.");
						}
						if (forkMode.kind === "none") return true;
						if (!birthReference) return false;
						const birth = openWorkerBirthContext(
							this.deps.getOrchestrationHome(),
							reference.parentSessionId,
							reference.logicalAgentId,
							birthReference,
						);
						return this.matchesWorkerBirth(birth, forkRequest, request, forkMode, admission.executionPlan);
					},
				});
			} catch (error) {
				this.safeWarn(`Worker project admission failed: ${causeHeadline(error)}`);
				return { outcome: "unavailable", skipReason: "worker_project_directory_unavailable" };
			}
			if (project.kind === "unavailable") return { outcome: "unavailable", skipReason: project.reason };
			const selection: ProjectSelection = { admission: project, consumed: false };
			this.projectSelections.set(request, selection);
			if (project.kind === "claimed")
				this.projectClaims.set(project.reference.resumeContext.sessionId, project.conversation.getProjectClaim()!);
			return {
				outcome: "fresh",
				releaseAllocation: () => {
					if (selection.consumed) return;
					if (project.kind === "allocated") this.projectDirectory.cancelUnboundAllocation(project.allocation);
					else {
						this.conversations.releaseProjectContext(project.conversation);
						this.projectClaims.delete(project.reference.resumeContext.sessionId);
					}
				},
			};
		}
		if (decision.outcome !== "reuse") return decision;
		// A reused turn consumes no implementation identity, but its retained contract can still
		// require a fresh verifier; that reservation is still owned by the fleet limits.
		const reusable = evaluateReusableWorkerTaskAdmission(this.lifecycle.getTaskRuntimeSnapshot(), decision.agentId);
		return reusable.ok ? decision : { outcome: "unavailable", skipReason: reusable.reasonCode };
	}

	/** Submit a new task to an existing specialist through its durable control mailbox. */
	private startReusedSpecialistTask(
		agentId: string,
		request: WorkerDelegationRequest,
		contract: WorkerExecutionContract,
		knowledgeReferences: readonly KnowledgeGrantReference[],
		knowledgeGrant?: KnowledgeGrant,
	): { started: false; skipReason: string } | { started: true; record: LaneRecord } {
		const agent = this.lifecycle.getAgent(agentId);
		if (!agent) return { started: false, skipReason: "unknown_agent" };
		let admittedClaim = false;
		try {
			return this.withProjectContextAdmission(agent, () => {
				assertWorkerReceiptAdmission(request.receiptOrigin);
				if (knowledgeGrant && !knowledgeGrant.isCurrent()) throw new Error("worker_knowledge_stale");
				admittedClaim = true;
				const goal = this.goalForWorkerRequest(request);
				const taskContext = request.taskContext;
				const accepted = this.agentControl.startWorkerAgentTask(agentId, request.instructions, {
					...(request.receiptOrigin ? { receiptOrigin: request.receiptOrigin } : {}),
					...(taskContext?.dependsOnTaskIds?.length ? { dependsOnTaskIds: taskContext.dependsOnTaskIds } : {}),
					...(request.messageReplayKey ? { idempotencyKey: request.messageReplayKey } : {}),
					newTask: {
						objectiveRouteOrigin: request.objectiveRouteOrigin,
						knowledgeReferences,
						subscriptions: request.subscriptions ?? [],
						controlForkMode: JSON.stringify(this.workerContextForkMode(request, contract)),
						...(goal ? { goal } : {}),
						...(taskContext?.requirementIds?.length ? { requirementIds: taskContext.requirementIds } : {}),
						...(taskContext?.acceptanceCriterionIds?.length
							? { acceptanceCriterionIds: taskContext.acceptanceCriterionIds }
							: {}),
						...(taskContext?.resourcePointerIds?.length
							? { resourcePointerIds: taskContext.resourcePointerIds }
							: {}),
					},
				});
				if (accepted.record) return { started: true as const, record: accepted.record };
				return {
					started: false as const,
					skipReason: accepted.skipReason ?? "worker_specialist_task_not_accepted",
				};
			});
		} catch (error) {
			if (admittedClaim) throw error;
			return { started: false, skipReason: "worker_specialist_context_unavailable" };
		}
	}

	/** Fresh route work keeps its original goal across awaited directory and specialist admission. */
	private goalForWorkerRequest(request: WorkerDelegationRequest): GoalState | undefined {
		assertObjectiveRouteOwner(
			request.objectiveRouteOrigin,
			this.deps.getSessionId(),
			request.delegationObjectiveId ?? request.objectiveId,
		);
		// A delegation objective owns the start: the foreground goal neither names it nor gates it.
		if (request.delegationObjectiveId !== undefined) return undefined;
		const goal = this.deps.getGoalStateSnapshot();
		if (request.objectiveId === null) return undefined;
		if (request.savedIntent)
			return request.savedIntent.objectiveId === null
				? undefined
				: assertCurrentGoalObjective(request.savedIntent.objectiveId, goal);
		return request.objectiveId === undefined ? goal : assertCurrentGoalObjective(request.objectiveId, goal);
	}

	private workerGoalBudgetOf(request: WorkerDelegationRequest): string | undefined {
		const goal = this.goalForWorkerRequest(request);
		return goal ? goalObjectiveId(goal.goalId) : (request.objectiveId ?? undefined);
	}

	/** Fresh unbound workers choose among profiles compiled by the mandatory host authority owner. */
	private isWorkerRouteModelAvailable(model: Model<Api> | undefined): model is Model<Api> {
		return (
			model !== undefined &&
			this.deps.modelUnusableCause(model) === undefined &&
			!this.isAccountLimited(model) &&
			this.deps.isModelAllowed?.(model) !== false
		);
	}

	/** The fit route's reads and calls into this controller, each made when the route asks for it. */
	private fitRoutePort(): WorkerFitRoutePort {
		return {
			settings: () => this.deps.getSettingsManager(),
			isSystemOneEnabled: () =>
				this.deps.isSystemOneEnabled?.() ?? isSystemOneEnabled(this.deps.getSettingsManager()),
			routeJudge: () => this.deps.getRouteChoiceJudge?.(),
			sessionId: () => this.deps.getSessionId(),
			cwd: () => this.deps.getCwd(),
			isDisposed: () => this.deps.isDisposed(),
			abortSignal: () => this.workerAbort.signal,
			modelRegistry: () => this.deps.getModelRegistry(),
			snapshot: () => this.lifecycle.getTaskRuntimeSnapshot(),
			activeAttempt: (laneId) => this.lifecycle.getActiveAttempt(laneId),
			goalFor: (request) => this.goalForWorkerRequest(request),
			isRouteModelAvailable: (model) => this.isWorkerRouteModelAvailable(model),
			admitNewWorker: (request, pinned) => this.admitNewWorkerRequest(request, pinned),
			resolveAdmission: (request, pinned, binding, attempt) =>
				this.resolveWorkerAdmission(request, pinned, binding, attempt),
		};
	}

	private async selectFreshWorkerRoute(
		request: WorkerDelegationRequest,
		admission: FreshWorkerAdmission,
		signal?: AbortSignal,
	): Promise<WorkerAdmission> {
		const judge = this.deps.getRouteChoiceJudge?.();
		const settingsManager = this.deps.getSettingsManager();
		const modelPinPolicy = settingsManager.getWorkerModelPinPolicy();
		if (
			!judge ||
			!(this.deps.isSystemOneEnabled?.() ?? isSystemOneEnabled(settingsManager)) ||
			!settingsManager.getModelRouterSettings().enabled ||
			request.authority?.model !== undefined ||
			request.authority?.thinkingLevel !== undefined ||
			request.planStep?.deep ||
			request.profileId !== undefined ||
			request.reuseAgentId ||
			request.parentAgentId ||
			request.verificationOfTaskId ||
			settingsManager.getWorkerDelegationSettings().orchestrationProfile ||
			resolveWorkerModelPin(modelPinPolicy, admission.shipment.profile.role, request)
		)
			return admission;
		if (!this.isWorkerRouteModelAvailable(admission.shipment.model))
			return { ok: false, skipReason: "worker_model_disallowed" };
		const liveState = () => ({
			sessionId: this.deps.getSessionId(),
			cwd: this.deps.getCwd(),
			model: this.deps.getModel(),
			thinking: this.deps.getForegroundThinkingLevel?.(),
			pin: settingsManager.getWorkerModelPinPolicy(),
			routing: settingsManager.getWorkerAccountRouting(),
			thinkingPolicy: settingsManager.getWorkerThinkingPolicy(),
			settings: settingsManager.getWorkerDelegationSettings(),
			favorites: settingsManager.getModelFavorites(),
			edge: settingsManager.getEdgeSettings(),
			tools: this.deps.getForegroundToolNames?.(),
			envelope: this.deps.getCapabilityEnvelope(),
		});
		const snapshot = structuredClone(liveState());
		const profiles = [{ id: "host-default", admission, model: structuredClone(admission.shipment.model) }];
		for (const binding of admission.shipment.profile.modelPolicy.candidates) {
			const model = this.deps.getModelRegistry().find(binding.provider, binding.modelId);
			if (!this.isWorkerRouteModelAvailable(model)) continue;
			for (const thinkingLevel of new Set([binding.thinkingLevel, "medium", "high"] as const)) {
				if (profiles.length >= 8) break;
				if (!thinkingLevel || !getSupportedThinkingLevels(model).includes(thinkingLevel)) continue;
				const selectedBinding = { provider: binding.provider, modelId: binding.modelId, thinkingLevel };
				if (profiles.some((profile) => isDeepStrictEqual(profile.admission.shipment.modelBinding, selectedBinding)))
					continue;
				const compiled = this.fitRoute.admitCandidate(request, admission, selectedBinding);
				if (!compiled) continue;
				profiles.push({
					id: `host-profile-${profiles.length}`,
					admission: compiled,
					model: structuredClone(model),
				});
			}
		}
		const boundedSignal = signal ? AbortSignal.any([this.workerAbort.signal, signal]) : this.workerAbort.signal;
		const criteria =
			"Select the lightest adequate host profile. Prefer the lightest offered effort for a bounded edit or inspection. Use higher effort for unresolved design or reasoning. Each profile starts one worker session with fixed model and effort. Task:\n";
		if (criteria.length + request.instructions.length > MAX_ROUTE_CHOICE_REQUEST_CHARACTERS) return admission;
		let decision: Awaited<ReturnType<typeof chooseHostRouteProfile>>;
		try {
			decision = await chooseHostRouteProfile(judge, {
				request: criteria + request.instructions,
				options: profiles.map(({ id, admission: profile }) => ({
					id,
					description: `One session: ${formatModelBinding(profile.shipment.modelBinding)}; effort=${profile.shipment.modelBinding.thinkingLevel}`,
				})),
				signal: boundedSignal,
			});
		} catch (error) {
			if (boundedSignal.aborted) return { ok: false, skipReason: "worker_start_aborted" };
			throw error;
		}
		if (this.workerSessionChanged(snapshot.sessionId))
			return { ok: false, skipReason: "worker_directory_session_changed" };
		if (boundedSignal.aborted) return { ok: false, skipReason: "worker_start_aborted" };
		// Model, permission or account changes invalidate the judgment, never authorize its stale profile.
		const currentDefault = this.resolveWorkerAdmission(request);
		if (!currentDefault.ok) return currentDefault;
		if (
			this.deps.getRouteChoiceJudge?.() !== judge ||
			this.deps.getSettingsManager() !== settingsManager ||
			!isDeepStrictEqual(snapshot, liveState()) ||
			currentDefault.shipment.profile.profileId !== admission.shipment.profile.profileId ||
			!isDeepStrictEqual(
				currentDefault.executionContract.worker.authority,
				admission.executionContract.worker.authority,
			)
		)
			return this.admitWorkerDirectory(request, signal, { freshIdentity: false });
		if ("fallback" in decision || decision.choice === "host-default") return admission;
		const selected = profiles.find((profile) => profile.id === decision.choice);
		if (!selected) return admission;
		const binding = selected.admission.shipment.modelBinding;
		const model = this.deps.getModelRegistry().find(binding.provider, binding.modelId);
		if (
			!this.isWorkerRouteModelAvailable(model) ||
			!isDeepStrictEqual(model, selected.model) ||
			!getSupportedThinkingLevels(model).includes(binding.thinkingLevel)
		)
			return this.admitWorkerDirectory(request, signal, { freshIdentity: false });
		const current = this.resolveWorkerAdmission(request, undefined, binding);
		if (
			!current.ok ||
			current.shipment.profile.profileId !== selected.admission.shipment.profile.profileId ||
			!isDeepStrictEqual(
				current.executionContract.worker.authority,
				selected.admission.executionContract.worker.authority,
			)
		)
			return admission;
		// Directory identity was captured on the default grant and remains identical for this route.
		const executionContract: WorkerExecutionContract = {
			...current.executionContract,
			worker: {
				...current.executionContract.worker,
				executionContext: admission.executionContract.worker.executionContext,
			},
		};
		const checked = this.admitNewWorkerRequest(
			{ ...request, profileId: current.shipment.profile.profileId },
			executionContract,
			{ freshIdentity: false },
		);
		return checked.ok ? { ...checked, modelRouteSource: "inherited" } : checked;
	}

	/**
	 * Admit a reuse, `attemptOf` rerun, or replay in its prior worker's worktree lane when that lane still exists, so
	 * contract comparison and reuse see one directory; when the lane is gone, the caller's directory stays.
	 */
	private async adoptPriorLaneDirectory(
		request: WorkerDelegationRequest,
		priorDispatch: OrchestrationDispatchRequest | undefined,
		signal?: AbortSignal,
	): Promise<void> {
		const cwd = priorDispatch?.executionContract?.worker.authority.cwd;
		if (!cwd || !this.laneIsolation) return;
		try {
			const into = (directory: string) => this.contextForDirectory(directory, signal);
			Object.assign(request, await this.laneIsolation.placeRequest(request, this.deps.getCwd(), cwd, into, true));
		} catch {
			// The lane directory no longer exists or cannot be validated; the caller's directory is kept.
		}
	}

	/**
	 * Move a fresh writing worker into its own worktree lane. The lane becomes the worker's execution directory
	 * (the caller's `request.executionContext` is replaced) and the directory admission is redone for it, so the
	 * immutable execution contract pins the lane and a restarted worker resumes there. Returns `shared` unchanged
	 * (the worker keeps the shared checkout) when isolation is off or not applicable, and when the lane cannot be
	 * completed; an unusable lane is removed first, so a failed isolation leaves no lane behind. A request for
	 * `worktree` is never run shared: when no lane can carry it, the admission is refused with `worktree_unavailable`.
	 */
	private async isolateFreshWriter(
		request: WorkerDelegationRequest,
		shared: FreshWorkerAdmission,
		signal?: AbortSignal,
	): Promise<WorkerAdmission & { createdWorktree?: string }> {
		const requested = request.isolation === "worktree";
		const isolation = this.laneIsolation;
		const plan = shared.executionPlan;
		const refused = (failure: string): WorkerAdmission => ({
			ok: false,
			skipReason: `worktree_unavailable:${failure}`,
		});
		if (requested && (request.verificationOfTaskId || request.reuseAgentId))
			return refused("a reused or verifying worker keeps its checkout");
		if (
			!requested &&
			(!isolation ||
				!plan.writeEnabled ||
				request.verificationOfTaskId ||
				request.reuseAgentId ||
				request.isolation === "shared")
		)
			return shared;
		if (!isolation) return refused("no lane could be created here");
		const lane = await isolation.create(plan.cwd, requested ? "worktree" : undefined);
		if (lane.kind !== "isolated") return requested ? refused(lane.message) : shared;
		let failure: string;
		try {
			const into = (directory: string) => this.contextForDirectory(directory, signal);
			const moved = await isolation.placeRequest(request, this.deps.getCwd(), lane.worktreePath, into);
			const admitted = await this.admitWorkerDirectory({ ...request, ...moved }, signal, {
				freshIdentity: false,
				selectedBinding: shared.shipment.modelBinding,
			});
			if (!admitted.ok) {
				failure = admitted.skipReason;
			} else if (
				!isolation.carriesSameWorker(shared.shipment.profile, admitted.shipment.profile) ||
				!isDeepStrictEqual(admitted.shipment.modelBinding, shared.shipment.modelBinding)
			) {
				failure = "the lane admission chose a different worker profile or model";
			} else if (
				![admitted.executionPlan.cwd, ...admitted.executionPlan.writePaths].every((entry) =>
					isolation.isInsideLane(lane.worktreePath, entry),
				)
			) {
				// The root granted write roots outside the lane: it means this worker to write the shared checkout.
				failure = "the worker's workspace or granted write roots are outside the lane";
			} else {
				Object.assign(request, moved);
				return { ...preserveWorkerAdmissionRoute(admitted, shared), createdWorktree: lane.worktreePath };
			}
		} catch (error) {
			failure = causeHeadline(error);
		}
		if (!requested)
			this.safeWarn(
				`Worker lane '${lane.laneKey}' could not carry this worker (${failure}); it runs in the shared checkout.`,
			);
		await isolation.discard(lane.worktreePath);
		return requested ? refused(failure) : shared;
	}

	/** A queued attempt holds its worktree before bind. A failed setup can still have persisted that attempt. */
	private async discardUnclaimedWorktree(root: string): Promise<void> {
		const isolation = this.laneIsolation;
		if (!isolation) return;
		try {
			for (const attempt of Object.values(this.lifecycle.getTaskRuntimeSnapshot().attempts)) {
				const cwd = attempt.dispatch.executionContract?.worker.authority.cwd;
				if (cwd && NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(attempt.status) && isolation.isInsideLane(root, cwd))
					return;
			}
			await isolation.discard(root);
		} catch (error) {
			this.safeWarn(`An unused worker lane could not be removed: ${causeHeadline(error)}`);
		}
	}

	/** One fresh/replay/reuse transition shared by both native public entrances. */
	private async admitWorkerStart(
		request: WorkerDelegationRequest,
		signal?: AbortSignal,
	): Promise<WorkerStartAdmission<FreshWorkerAdmission>> {
		const priorAgentId = request.reuseAgentId ?? request.attemptOf?.taskId;
		const prior =
			(priorAgentId ? this.lifecycle.getAgentTurnDispatch(priorAgentId) : undefined) ??
			this.replayedWorkerAttempt(request.messageReplayKey)?.dispatch;
		await this.adoptPriorLaneDirectory(request, prior, signal);
		let selectedBinding: OrchestrationModelBinding | undefined;
		if (prior && !request.profileId && !request.authority?.model && request.authority?.thinkingLevel === undefined) {
			const current = this.resolveWorkerAdmission(request);
			const binding = prior.executionContract?.worker.modelBinding;
			const model = binding ? this.deps.getModelRegistry().find(binding.provider, binding.modelId) : undefined;
			const modelPinPolicy = this.deps.getSettingsManager().getWorkerModelPinPolicy();
			if (
				current.ok &&
				binding &&
				!this.deps.getSettingsManager().getWorkerDelegationSettings().orchestrationProfile &&
				!resolveWorkerModelPin(modelPinPolicy, current.shipment.profile.role, request) &&
				this.isWorkerRouteModelAvailable(model) &&
				getSupportedThinkingLevels(model).includes(binding.thinkingLevel) &&
				current.shipment.profile.modelPolicy.candidates.some(
					(candidate) => candidate.provider === binding.provider && candidate.modelId === binding.modelId,
				)
			)
				selectedBinding = binding;
		}
		let shared = await this.admitWorkerDirectory(request, signal, { freshIdentity: false, selectedBinding });
		if (!shared.ok) return { kind: "refused", skipReason: shared.skipReason };
		const replay = this.resolveReplayedCommand(request, shared);
		if (replay.kind === "conflict") return { kind: "refused", skipReason: replay.skipReason };
		if (replay.kind === "replay") return { kind: "existing", record: replay.record, replayed: true };
		let reuse: WorkerSpecialistReuseDecision | undefined = await this.resolveSpecialistReuse(request, shared, signal);
		let createdWorktree: string | undefined;
		let handedOff = false;
		// Until a fresh start takes ownership, every refusal, exception and candidate change gives back its selection.
		const release = (outcome?: WorkerStartMaterialized, mode?: "sync"): Promise<void> | undefined => {
			const allocation = reuse?.outcome === "fresh" ? reuse.releaseAllocation : undefined;
			const unused = !outcome?.started || outcome.replayed ? createdWorktree : undefined;
			reuse = undefined;
			createdWorktree = undefined;
			this.projectSelections.delete(request);
			let failure: { error: unknown } | undefined;
			try {
				allocation?.();
			} catch (error) {
				failure = { error };
			}
			// Cancellation may settle a partly persisted attempt. Check for live owners only afterwards.
			const removal = unused ? this.discardUnclaimedWorktree(unused) : undefined;
			if (!failure) return removal;
			const { error } = failure;
			if (!removal || mode === "sync") throw error;
			return removal.then(() => {
				throw error;
			});
		};
		try {
			const routeJudge = this.deps.getRouteChoiceJudge?.();
			let routeSelected = false;
			let selectedModelSnapshot: Model<Api> | undefined;
			if (reuse.outcome === "fresh" && !request.savedIntent) {
				const selected = await this.selectFreshWorkerRoute(request, shared, signal);
				if (selected !== shared) {
					routeSelected =
						selected.ok && !isDeepStrictEqual(selected.shipment.modelBinding, shared.shipment.modelBinding);
					release();
					if (!selected.ok) return { kind: "refused", skipReason: selected.skipReason };
					shared = selected;
					selectedModelSnapshot = structuredClone(shared.shipment.model);
					reuse = await this.resolveSpecialistReuse(request, shared, signal);
				}
			}
			if (reuse.outcome === "unavailable") return { kind: "refused", skipReason: reuse.skipReason };
			// An unbound route moves to its next ranked candidate on an inadequate or open judgment; a pinned route is judged once
			// and refused with its own reason. Candidates run out into the blocker the judgments name, never an unconfirmed model.
			const fitVerdicts: WorkerTaskFitVerdict[] = [];
			const judgedModelRefs = new Set<string>();
			let fitnessFailure = await this.fitRoute.check(request, shared, signal);
			while (fitnessFailure) {
				if (shared.modelRouteSource !== "inherited" || fitnessFailure.fit === undefined) {
					return { kind: "refused", skipReason: formatWorkerTaskFitnessFailure(fitnessFailure) };
				}
				fitVerdicts.push(fitnessFailure.fit);
				judgedModelRefs.add(formatModelBinding(shared.shipment.modelBinding));
				const next = this.fitRoute.nextCandidate(request, shared, judgedModelRefs);
				if (!next) return { kind: "refused", skipReason: exhaustedTaskFitReason(fitVerdicts) };
				// The loop moved to a new candidate: its specialist reuse is judged again and the route-selected flags, which
				// described the previous candidate, no longer apply.
				release();
				shared = next;
				reuse = await this.resolveSpecialistReuse(request, shared, signal);
				if (reuse.outcome === "unavailable") return { kind: "refused", skipReason: reuse.skipReason };
				routeSelected = false;
				selectedModelSnapshot = undefined;
				fitnessFailure = await this.fitRoute.check(request, shared, signal);
			}
			if (reuse.outcome === "reuse") {
				const current = this.resolveWorkerAdmission(
					{ ...request, profileId: shared.executionContract.worker.profile.profileId },
					shared.executionContract,
				);
				if (!current.ok) return { kind: "refused", skipReason: current.skipReason };
				const accepted = this.startReusedSpecialistTask(
					reuse.agentId,
					request,
					shared.executionContract,
					shared.knowledgeReferences,
					shared.knowledgeGrant,
				);
				return accepted.started
					? { kind: "existing", record: accepted.record, replayed: false }
					: { kind: "refused", skipReason: accepted.skipReason };
			}
			if (signal?.aborted || this.workerAbort.signal.aborted) {
				return { kind: "refused", skipReason: "worker_start_aborted" };
			}
			if (routeSelected) {
				const binding = shared.shipment.modelBinding;
				const current = this.resolveWorkerAdmission(request, undefined, binding);
				const model = this.deps.getModelRegistry().find(binding.provider, binding.modelId);
				if (
					this.deps.getRouteChoiceJudge?.() !== routeJudge ||
					!this.isWorkerRouteModelAvailable(model) ||
					!isDeepStrictEqual(model, selectedModelSnapshot) ||
					!current.ok ||
					current.shipment.profile.profileId !== shared.shipment.profile.profileId ||
					!isDeepStrictEqual(current.executionContract.worker.authority, shared.executionContract.worker.authority)
				) {
					return { kind: "refused", skipReason: "worker_route_selection_stale" };
				}
			}
			// A fresh writing worker works in its own worktree lane when worktree-sync is enabled and the checkout
			// allows it, so its repository writes cannot land on the shared checkout's branch or race another worker.
			const isolated = await this.isolateFreshWriter(request, shared, signal);
			if (!isolated.ok) return { kind: "refused", skipReason: isolated.skipReason };
			createdWorktree = isolated.createdWorktree;
			const prepared = this.fitRoute.revalidateFreshStart(request, isolated);
			if (!prepared.ok) return { kind: "refused", skipReason: prepared.skipReason };
			handedOff = true;
			return { kind: "fresh", admission: prepared, release };
		} finally {
			if (!handedOff) {
				const removal = release();
				if (removal) await removal;
			}
		}
	}

	/** Fleet identity and queue headroom for the whole fan-out before any member starts. */
	fanoutHeadroomSkipReason(members: readonly WorkerFanoutAdmissionMember[]): string | undefined {
		return workerBatchHeadroom(members, {
			snapshot: this.lifecycle.getTaskRuntimeSnapshot(),
			treeHeadroom: () => this.lifecycle.ledger.runtime.workTreeHeadroom(),
			willReplay: ({ messageReplayKey }) => this.replayedWorkerAttempt(messageReplayKey) !== undefined,
			resolve: (request) => this.resolveWorkerAdmission(request),
			identitySkipReason: (request, slots) => this.newWorkerFleetSkipReason(request, slots),
			canStartNow: ({ shipment }) => !this.contendsWithLocalForeground(shipment.model),
			objectiveOf: (request) => this.workerGoalBudgetOf(request),
			directStarts: (inputs) =>
				isEmergencyStopEngaged(this.deps.getAgentDir()) ? 0 : this.fleet.localBatchStarts(inputs),
			freeQueueSlots: this.fleet.readyWindow() - this.scheduler.queuedCount,
		});
	}

	private captureWorkerRequest(request: WorkerDelegationRequest, existing = false): WorkerDelegationRequest {
		const { assertReceiptAdmission, ...cloneable } = request;
		const capturedRequest = structuredClone(cloneable);
		if (capturedRequest.subscriptions !== undefined)
			capturedRequest.subscriptions = parseHostEventSubscriptions(
				capturedRequest.subscriptions,
				"worker subscriptions",
			);
		if (capturedRequest.knowledge !== undefined) {
			capturedRequest.knowledge = parseKnowledgeGrantReferences(capturedRequest.knowledge);
			if (
				capturedRequest.knowledge.length > 0 &&
				!existing &&
				!request.savedIntent &&
				!this.replayedWorkerAttempt(request.messageReplayKey)
			) {
				const grant = this.deps.captureKnowledgeGrant?.(capturedRequest.knowledge);
				if (grant) this.knowledgeGrants.set(capturedRequest.knowledge, grant);
			}
		}
		inheritWorkerReceiptAdmission(request.receiptOrigin, capturedRequest.receiptOrigin);
		if (existing) return capturedRequest;
		const replay = this.replayedWorkerAttempt(request.messageReplayKey);
		// A third party's words travel to every worker a worker that read them starts: a child, or its replay, carries the
		// origin of the attempt that asked for it; the taint is only ever added here, never removed.
		if (replay) {
			capturedRequest.receiptOrigin = replay.dispatch.receiptOrigin;
			capturedRequest.turnOrigin ??= replay.dispatch.turnOrigin;
		} else if (request.parentAgentId) {
			const snapshot = this.lifecycle.getTaskRuntimeSnapshot();
			const parentAttemptId = snapshot.agents[request.parentAgentId]?.activeAttemptId;
			const parentAttempt = parentAttemptId ? snapshot.attempts[parentAttemptId] : undefined;
			capturedRequest.receiptOrigin = parentAttempt?.dispatch.receiptOrigin;
			capturedRequest.turnOrigin ??= parentAttempt ? conversationTurnOrigin(snapshot, parentAttempt) : undefined;
		} else {
			assertReceiptAdmission?.();
			capturedRequest.receiptOrigin ??= this.deps.captureReceiptOrigin(
				assertReceiptAdmission,
				request.receiptOriginAnchor,
			);
			// Retain channel provenance so a delegated Tier 1 action uses the dispatching run's authority.
			const runOrigin = carriesOwnOrigin(request) ? undefined : this.deps.getRunTurnOrigin?.();
			if (runOrigin?.thirdParty || runOrigin?.k === "owner-channel") capturedRequest.turnOrigin ??= runOrigin;
		}
		return capturedRequest;
	}

	private workerSessionChanged(sessionId: string): boolean {
		return this.deps.isDisposed() || sessionId !== this.deps.getSessionId();
	}

	/** Save authority now; the eventual occurrence still passes normal live execution admission. */
	async captureSavedIntent(request: WorkerDelegationRequest, signal?: AbortSignal): Promise<WorkerSavedIntent> {
		const captured = this.captureWorkerRequest(request);
		if (!captured.receiptOrigin) throw new Error("Saved intent requires an owning session.");
		const sessionId = this.deps.getSessionId();
		const bounded = workerPreflightSignal(this.workerAbort.signal, signal);
		return captureWorkerSavedIntent({
			resolve: () => {
				const admission = this.resolveWorkerAdmission(captured);
				if (!admission.ok) throw new Error(admission.skipReason);
				return admission;
			},
			captureDirectory: (contract) => this.directories.capture(contract, sessionId, bounded),
			objectiveId: () => {
				const goal = this.goalForWorkerRequest(captured);
				return goal ? goalObjectiveId(goal.goalId) : null;
			},
			receiptOrigin: captured.receiptOrigin,
			assertCurrent: () => {
				bounded.throwIfAborted();
				if (this.workerSessionChanged(sessionId)) throw new Error("Saved intent session changed.");
			},
		});
	}

	startSavedIntent(
		input: {
			intent: WorkerSavedIntent;
			instructions: string;
			dispatchKey: string;
			turnOrigin?: TurnOriginRecord;
			assertAdmission?: () => void;
		},
		signal?: AbortSignal,
	): Promise<QueuedWorkerAttemptOutcome> {
		const intent = parseWorkerSavedIntent(input.intent);
		if (input.assertAdmission) retainWorkerReceiptAdmission(intent.receiptOrigin, input.assertAdmission);
		return this.start(
			{
				instructions: input.instructions,
				savedIntent: intent,
				knowledge: intent.knowledgeReferences,
				subscriptions: intent.subscriptions,
				receiptOrigin: intent.receiptOrigin,
				profileId: intent.executionContract.worker.profile.profileId,
				messageReplayKey: input.dispatchKey,
				...(input.turnOrigin ? { turnOrigin: input.turnOrigin } : {}),
				forkTurns: "none",
			},
			signal,
		);
	}

	/** A validated execution context for a host-chosen worker directory (a lane the host created for the task). */
	contextForDirectory(cwd: string, signal?: AbortSignal): Promise<ExecutionContext> {
		return this.directories.contextForDirectory(
			cwd,
			this.deps.getSessionId(),
			workerPreflightSignal(this.workerAbort.signal, signal),
		);
	}

	start(request: WorkerDelegationRequest, signal?: AbortSignal): Promise<QueuedWorkerAttemptOutcome> {
		return this.startPhases.start(
			request,
			signal,
			this.inFlightStartByReplayKey,
			this.controlMessageIdFor(request.messageReplayKey),
		);
	}

	/**
	 * A delegation runtime's child start (a leader's brokered bot): admitted through the same start every worker takes, under
	 * the leader's contract. Refused when the leader is unknown or grants no children; the child's limits are intersected
	 * with the leader's and its write paths must lie inside the leader's write roots.
	 */
	admitNested(start: NestedWorkerStart, signal?: AbortSignal): Promise<NestedWorkerStartOutcome> {
		const parent = this.lifecycle.getAgent(start.parentAgentId);
		if (!parent) return Promise.resolve({ started: false, skipReason: "orchestration_parent_agent_unknown" });
		const bot = start.bot;
		const authority = { ...bot?.authority, ...(start.writePaths ? { writePaths: [...start.writePaths] } : {}) };
		return this.start(
			{
				instructions: start.instructions,
				parentAgentId: parent.agentId,
				delegationObjectiveId: start.delegationObjectiveId,
				...(bot?.botSoul !== undefined ? { botSoul: bot.botSoul } : {}),
				...(bot?.profileId !== undefined ? { profileId: bot.profileId } : {}),
				...(bot?.preferredAgentId !== undefined ? { preferredAgentId: bot.preferredAgentId } : {}),
				...(bot?.forkTurns !== undefined ? { forkTurns: bot.forkTurns } : {}),
				...(bot?.leaderRuntime === true ? { leaderRuntime: true } : {}),
				...(bot?.modelFromBotRecord === true ? { modelFromBotRecord: true } : {}),
				...(Object.keys(authority).length > 0 ? { authority } : {}),
				...(start.messageReplayKey ? { messageReplayKey: start.messageReplayKey } : {}),
			},
			signal,
		).then(
			(outcome): NestedWorkerStartOutcome =>
				outcome.started
					? { started: true, laneId: outcome.record.laneId, queued: outcome.record.status === "queued" }
					: { started: false, skipReason: outcome.skipReason },
		);
	}

	private async admitWorkerDirectory(
		request: WorkerDelegationRequest,
		signal?: AbortSignal,
		options: { freshIdentity?: boolean; selectedBinding?: OrchestrationModelBinding } = {},
	): Promise<WorkerAdmission> {
		const sessionId = this.deps.getSessionId();
		const admission = this.admitNewWorkerRequest(request, undefined, options);
		if (!admission.ok) return admission;
		const boundedSignal = workerPreflightSignal(this.workerAbort.signal, signal);
		try {
			if (request.executionContext) await this.directories.validateContext(request.executionContext, boundedSignal);
			const executionContract = await this.directories.capture(
				admission.executionContract,
				sessionId,
				boundedSignal,
			);
			boundedSignal.throwIfAborted();
			if (this.workerSessionChanged(sessionId)) return { ok: false, skipReason: "worker_directory_session_changed" };
			// Recheck live capacity and authority after asynchronous filesystem admission. The
			// captured contract pins execution identity; current policy may only narrow its grant.
			const current = this.admitNewWorkerRequest(
				{ ...request, profileId: executionContract.worker.profile.profileId },
				executionContract,
				options,
			);
			return current.ok ? preserveWorkerAdmissionRoute(current, admission) : current;
		} catch (error) {
			harnessLog.warn("workers", "a worker's directory could not be prepared; the worker is not started", () => ({
				error: error instanceof Error ? error.name : typeof error,
				code: error instanceof Error && "code" in error ? String(error.code) : undefined,
			}));
			return {
				ok: false,
				skipReason: `worker_directory_unavailable:${causeHeadline(error)}`,
			};
		}
	}

	/**
	 * One local model serves one request at a time: a worker on the same local runtime as the
	 * foreground waits for the foreground turn to end instead of starting mid-turn. Every dispatch
	 * entrance (fresh start, reused start, follow_up, resume) asks this one question.
	 */
	private contendsWithLocalForeground(workerModel: Model<Api>): boolean {
		const foreground = this.deps.getModel();
		return foreground !== undefined && isLocalExecutionModel(foreground) && isLocalExecutionModel(workerModel);
	}

	/**
	 * The one local-model hold predicate: the worker's model contends with the local foreground and a
	 * foreground turn is held right now. Admission parks a queued or suspended attempt on it; the turn's
	 * release is the wake.
	 */
	private holdsForLocalForeground(workerModel: Model<Api>): boolean {
		return this.contendsWithLocalForeground(workerModel) && this.deps.getCurrentSubmissionEpoch?.() !== undefined;
	}

	/** Would admission park this lane's current attempt on the foreground hold? Resolves the model as admission does. */
	private laneHeldForLocalForeground(laneId: string): boolean {
		const attempt = this.lifecycle.getActiveAttempt(laneId);
		if (!attemptAwaitsDispatch(attempt)) return false;
		const admission = this.resolveWorkerAdmission(
			this.recovery.recoveredRequest(attempt),
			attempt.dispatch.executionContract,
			undefined,
			attempt,
		);
		return admission.ok && this.holdsForLocalForeground(admission.shipment.model);
	}

	private transferPorts() {
		return {
			port: this.fitRoutePort(),
			fit: this.fitRoute,
			directories: this.directories,
			isolation: this.laneIsolation,
			resolveTarget: (input: Pick<WorkerAuthorityResolutionInput, "authority" | "modelPin" | "thirdParty">) =>
				this.resolveWorkerAuthority(input),
			recover: (source: AttemptRuntimeState) => this.recovery.recoveredRequest(source),
			treeRefusal: (request: WorkerDelegationRequest, taskId: string) =>
				this.workerTreeAttemptAdmissionSkipReason(request, taskId),
		};
	}

	preflightModelTransfer(source: AttemptRuntimeState, targetModelRef: string): Promise<ModelTransferPreflight> {
		return preflightWorkerTransfer(this.transferPorts(), source, targetModelRef);
	}

	startModelTransfer(source: AttemptRuntimeState, transfer: ModelTransferRecord, prepared: ModelTransferPreflight) {
		const { request, admission } = admitWorkerTransfer(this.transferPorts(), source, transfer, prepared);
		return admission.ok
			? this.startInternal(request, admission.executionContract, admission)
			: { started: false as const, skipReason: admission.skipReason };
	}

	private startInternal(
		request: WorkerDelegationRequest,
		pinnedContract?: WorkerExecutionContract,
		preparedAdmission?: FreshWorkerAdmission,
	): WorkerStartMaterialized {
		if (this.workerAbort.signal.aborted || this.deps.isDisposed())
			return { started: false, skipReason: "session_disposed" };
		const admission = preparedAdmission ?? this.admitNewWorkerRequest(request, pinnedContract);
		if (!admission.ok) return { started: false, skipReason: admission.skipReason };
		const { shipment } = admission;
		// Prepared fleet/tree headroom is rechecked synchronously before persistence.
		if (preparedAdmission) {
			const headroomSkipReason =
				this.newWorkerFleetSkipReason(request, this.requiredAgentSlotsForAdmission(request, admission)) ??
				this.workerTreeAttemptAdmissionSkipReason(request);
			if (headroomSkipReason) return { started: false, skipReason: headroomSkipReason };
		}

		const contendsWithLocalForeground = this.contendsWithLocalForeground(shipment.model);
		const dependencyGated = (request.taskContext?.dependsOnTaskIds.length ?? 0) > 0;
		if (
			!preparedAdmission ||
			dependencyGated ||
			contendsWithLocalForeground ||
			this.directStartRoom(admission, request) < 1
		) {
			// Reserve verifier admission so an ordinary-work burst cannot strand its admitted subject.
			const skipReason = this.workerQueueReservationSkipReason(request, 1, admission.verifierShipment ? 1 : 0);
			if (skipReason) return { started: false, skipReason };
			let prepared: PreparedWorkerAttempt;
			try {
				const replay = this.resolveReplayedCommand(request, admission);
				if (replay.kind === "conflict") return { started: false, skipReason: replay.skipReason };
				if (replay.kind === "replay") return { started: true, record: replay.record, replayed: true };
				prepared = this.prepareWorkerAttempt(request, admission);
			} catch (error) {
				if (error instanceof ObjectiveExecutionInterruptedError) throw error;
				this.safeWarn(`Worker dispatch was not persisted: ${causeHeadline(error)}`);
				return { started: false, skipReason: ledgerSkip(error) };
			}
			// Foreground completion drains contention holds; without a foreground turn, the next turn releases them.
			const drain = dependencyGated || !contendsWithLocalForeground;
			return this.queuePreparedWorkerAttempt(prepared, request, admission, {
				drain,
				...(drain ? {} : { wait: FOREGROUND_HOLD_WAIT }),
			});
		}
		const { completion, ...outcome } = this.runOnceWithAdmission(request, { admission });
		if (outcome.started && completion) this.scheduler.track(outcome.record.laneId, completion);
		return outcome;
	}

	/** Await the scheduler's reused turn; it owns admission, dependencies, directory checks and cancellation. */
	private async completeReusedSpecialistTask(
		record: LaneRecord,
		onStarted?: (record: LaneRecord) => void,
	): Promise<WorkerDelegationRunOutcome> {
		// Awaiting a local-model hold inside its foreground turn deadlocks. Use the hold predicate: a lane
		// waiting on another dependency may acquire that hold next. Accept it queued until the turn releases.
		if (this.laneHeldForLocalForeground(record.laneId)) {
			return { started: true, record: this.lifecycle.getRecord(record.laneId) ?? record };
		}
		const observed = this.scheduler.observeLane(record.laneId, {
			...(onStarted ? { onStarted } : {}),
		});
		if (!this.deps.isDisposed()) this.scheduler.drain();
		const settled = await observed;
		switch (settled.state) {
			case "ran":
				return settled.outcome;
			case "cancelled":
				return { started: false, skipReason: formatWorkerTaskFitnessFailure(settled) };
			case "failed":
				throw settled.error;
			default: {
				// The scheduler never owned this lane (already settled, or dispatched elsewhere). Report
				// its current durable projection; that is an acceptance, never a completion claim.
				const current = this.lifecycle.getRecord(record.laneId) ?? record;
				return { started: true, record: current };
			}
		}
	}

	async runOnce(
		request: WorkerDelegationRequest,
		onStarted?: (record: LaneRecord) => void,
		existingRecord?: LaneRecord,
		preflight?: symbol,
	): Promise<WorkerDelegationRunOutcome> {
		if (this.workerAbort.signal.aborted) return Promise.resolve({ started: false, skipReason: "session_disposed" });
		const capturedRequest = this.captureWorkerRequest(request, existingRecord !== undefined);
		const result = await this.runAdmittedWorker<WorkerDelegationRunOutcome>(
			() => this.runWorkerOnce(capturedRequest, onStarted, existingRecord, preflight),
			() => ({ started: false, skipReason: "session_disposed" }),
		);
		if (!existingRecord && onStarted && result.record && isActiveLaneStatus(result.record.status)) {
			const settled = this.scheduler.observeLane(
				result.record.laneId,
				result.record.status === "queued" ? { onStarted } : {},
			);
			return { ...result, settled };
		}
		return result;
	}

	private async runWorkerOnce(
		request: WorkerDelegationRequest,
		onStarted?: (record: LaneRecord) => void,
		existingRecord?: LaneRecord,
		preflight?: symbol,
	): Promise<WorkerDelegationRunOutcome> {
		let source:
			| { record: LaneRecord; release?: never }
			| Extract<WorkerStartAdmission<FreshWorkerAdmission>, { kind: "fresh" }>;
		if (existingRecord) {
			source = { record: existingRecord };
			const startingAttempt = this.lifecycle.getActiveAttempt(existingRecord.laneId);
			if (startingAttempt) this.foregroundHoldCleared.delete(startingAttempt.attemptId);
			if (preflight !== this.schedulerPreflight) {
				const deregister = registerInFlightWork(
					this.deps.getAgentDir(),
					"lane",
					`worker-preflight:${existingRecord.laneId}`,
				);
				let reasonCode: string | undefined;
				try {
					reasonCode = await this.validateWorkerDirectory(existingRecord);
				} finally {
					deregister();
				}
				if (reasonCode) {
					if (!this.deps.isDisposed()) this.cancelAndPublish(existingRecord.laneId, reasonCode);
					return { started: false, skipReason: reasonCode };
				}
				const attempt = this.lifecycle.getActiveAttempt(existingRecord.laneId);
				const failure = await this.fitRoute.checkExisting(request, existingRecord);
				if (failure) {
					if (attempt && this.lifecycle.getActiveAttempt(existingRecord.laneId)?.attemptId === attempt.attemptId)
						this.cancelAndPublish(existingRecord.laneId, failure.reasonCode, failure.detail);
					return { started: false, skipReason: formatWorkerTaskFitnessFailure(failure) };
				}
			}
		} else {
			const selected = await this.admitWorkerStart(request);
			if (selected.kind === "refused") return { started: false, skipReason: selected.skipReason };
			if (selected.kind === "existing")
				return selected.replayed
					? { started: true, record: selected.record }
					: this.completeReusedSpecialistTask(selected.record, onStarted);
			source = selected;
		}
		let outcome: PreparedWorkerRun | undefined;
		try {
			outcome = this.runOnceWithAdmission(request, source, onStarted);
		} finally {
			const removal = source.release?.(outcome);
			if (removal) await removal;
		}
		const { completion, replayed: _replayed, ...settled } = outcome;
		return completion ?? settled;
	}

	private async validateWorkerDirectory(record: LaneRecord): Promise<string | undefined> {
		const sessionId = this.deps.getSessionId();
		try {
			// Reconcile while the scheduler still owns the queued entry. Reconciling after its
			// removal can rediscover this mailbox turn and enqueue a second start of the same attempt.
			this.recovery.recover();
			const attempt = this.lifecycle.getActiveAttempt(record.laneId);
			const contract = attempt?.dispatch.executionContract;
			let legacyCwd: string | undefined;
			if (attempt && contract && !contract.worker.executionContext) {
				const admission = this.resolveWorkerAdmission(
					this.recovery.recoveredRequest(attempt),
					contract,
					undefined,
					attempt,
				);
				if (!admission.ok) return admission.skipReason;
				legacyCwd = admission.executionPlan.cwd;
				this.safeWarn(
					"Recovering a legacy worker with path-only directory validation: its original physical identity was not recorded. Fresh dispatches capture directory identity.",
				);
			}
			await this.directories.validateWorker(contract, workerPreflightSignal(this.workerAbort.signal), legacyCwd);
			return this.workerSessionChanged(sessionId) ? "worker_directory_session_changed" : undefined;
		} catch (error) {
			if (this.workerSessionChanged(sessionId)) return "worker_directory_session_changed";
			if (this.workerAbort.signal.aborted) return "worker_start_aborted";
			this.safeWarn(`Worker directory unavailable: ${causeHeadline(error)}`);
			return "worker_directory_unavailable";
		}
	}

	private runOnceWithAdmission(
		request: WorkerDelegationRequest,
		source: WorkerRunSource,
		onStarted?: (record: LaneRecord) => void,
	): PreparedWorkerRun {
		// Transfer execution to its own reader before setup persists a task, invokes callbacks or returns acceptance.
		const runtimeLease = runtimeGenerationAdmission(this.deps.getAgentDir()).tryAdmitWork({
			kind: "lane",
			label: "worker execution",
		});
		if (!runtimeLease) throw new RuntimeGenerationAdmissionError("Worker setup requires runtime admission.");
		let executionOwnsLease = false;
		let preparedRecord = source.record;
		try {
			const outcome = this.prepareAndRunWorker(
				request,
				source,
				(record) => {
					preparedRecord = record;
				},
				() => runtimeLease.release(),
				onStarted,
			);
			executionOwnsLease = outcome.started && Boolean(outcome.completion);
			return outcome;
		} catch (error) {
			if (error instanceof ObjectiveExecutionInterruptedError) throw error;
			const message = causeHeadline(error);
			this.safeWarn(`Worker setup failed: ${message}`);
			if (preparedRecord) {
				this.writeReservations.release(preparedRecord.laneId);
				this.cancelAndPublish(preparedRecord.laneId, "worker_start_error");
			}
			return { started: false, skipReason: `worker_start_error:${message}` };
		} finally {
			if (!executionOwnsLease) runtimeLease.release();
		}
	}

	/** Admission and setup return their actual outcome before execution creates an async continuation. */
	private prepareAndRunWorker(
		request: WorkerDelegationRequest,
		{ record: existingRecord, admission: preparedAdmission }: WorkerRunSource,
		onPrepared: (record: LaneRecord) => void,
		releaseExecution: () => void,
		onStarted?: (record: LaneRecord) => void,
	): PreparedWorkerRun {
		if (this.workerAbort.signal.aborted || this.deps.isDisposed())
			return { started: false, skipReason: "session_disposed" };
		const existingAttempt = existingRecord ? this.lifecycle.getActiveAttempt(existingRecord.laneId) : undefined;
		if (existingRecord && !existingAttempt) return { started: false, skipReason: "orchestration_attempt_missing" };
		const admission =
			preparedAdmission ??
			this.resolveWorkerAdmission(request, existingAttempt?.dispatch.executionContract, undefined, existingAttempt);
		if (!admission.ok) return { started: false, skipReason: admission.skipReason };
		const { instructions, verifierShipment } = admission;
		const { model, modelBinding } = admission.shipment;
		const { profile: orchestrationProfile } = admission.shipment;
		const budgetObjectiveId = existingRecord
			? this.lifecycle.getTask(existingRecord.laneId)?.task.objectiveId
			: this.workerGoalBudgetOf(request);
		if (this.fleetRoom(admission, budgetObjectiveId) < 1)
			return { started: false, skipReason: "worker_delegation_already_running" };
		const laneCapability = configuredModelCapabilityProfile(model, this.deps.getSettingsManager());
		const retentionPolicy = workerConversationRetentionPolicy(
			model,
			this.deps.getSettingsManager(),
			this.deps.admitWorkerEarlyCompaction
				? (contextTokens, messages) =>
						// Called at compaction time, once the attempt's agent is bound below.
						this.deps.admitWorkerEarlyCompaction!({ agentId, model, contextTokens, messages })
				: undefined,
		);
		if (!existingRecord) {
			const replay = this.resolveReplayedCommand(request, admission);
			if (replay.kind === "conflict") return { started: false, skipReason: replay.skipReason };
			if (replay.kind === "replay") return { started: true, record: replay.record, replayed: true };
		}
		const prepared = this.prepareWorkerAttempt(request, admission, existingRecord);
		onPrepared(prepared.record);
		const { lifecycle } = this;
		if (!prepared.attempt) return { started: false, skipReason: "orchestration_attempt_missing" };
		// A worker serving a third party's words reads none of the owner's memory, as a third-party run of the parent
		// reads none: an attempt that starts tainted is planned, granted and offered no memory tool. One granted the
		// broker before a steer tainted it keeps that grant's plan when it is recovered (a durable grant is never
		// rebound): its broker reads no facts and `checkEdge` refuses the broker tools, as before it was suspended.
		const grantedMemory =
			prepared.attempt.grant?.allowedTools.some((toolName) => WORKER_MEMORY_BROKER_TOOL_NAME_SET.has(toolName)) ===
			true;
		const runtimeId = workerIdForAttempt(prepared.attempt) ?? prepared.record.laneId;
		const groupRoot =
			this.groupIsolation.root(runtimeId) ?? this.groupIsolation.root(prepared.attempt.dispatch.parentAgentId);
		const groupRuntime = groupRoot !== undefined;
		if (groupRoot && !isIsolatedGroupBotRuntimeId(groupRoot))
			return this.rejectPrepared(prepared, "group_worker_requires_isolated_generation");
		const executionPlan = groupRoot
			? this.groupIsolation.plan(admission.executionPlan, groupRoot !== runtimeId)
			: this.carriesThirdPartyWords(prepared.attempt.attemptId) && !grantedMemory
				? withoutOwnerMemory(admission.executionPlan)
				: admission.executionPlan;
		if (prepared.attempt.status === "queued") {
			const readiness = lifecycle.getAttemptDispatchReadiness(prepared.attempt.attemptId);
			if (readiness.state === "blocked") {
				return this.rejectPrepared(prepared, readiness.reasonCode);
			}
			if (readiness.state === "waiting") {
				return this.queuePreparedWorkerAttempt(prepared, request, admission, {
					onStarted,
					wait: readinessWait(readiness.reasonCode),
				});
			}
		}
		const preparedAgent = this.ensurePreparedAgent(prepared, admission);
		if ("skipReason" in preparedAgent) return preparedAgent;
		const durableTask = lifecycle.getTask(prepared.record.laneId);
		if (!durableTask) return { started: false, skipReason: "orchestration_task_missing" };
		const immutableWorker = prepared.attempt.dispatch.executionContract?.worker;
		if (!immutableWorker) return { started: false, skipReason: "orchestration_execution_contract_missing" };
		let grant: ExecutionGrant;
		const workerResourceSystemPrompt = preparedAgent.resourceSystemPrompt;
		// The owner's project files reach a confined worker only where its read scope lets it read them (see the policy).
		const workerContextFiles = contextFilesWithinReadScope(
			this.deps.getResourceLoader().getAgentsFiles().agentsFiles,
			executionPlan,
		).map((file) => ({ ...file }));
		if (prepared.attempt.grant) {
			if (
				!this.recovery.durableGrantIsStillPermitted(prepared.attempt.grant, executionPlan, preparedAgent.resources)
			) {
				return this.rejectPrepared(prepared, "recovered_grant_revoked");
			}
			grant = prepared.attempt.grant;
		} else {
			const compiled = compileWorkerExecutionGrant({
				agentDir: this.deps.getAgentDir(),
				yolo: this.deps.getSettingsManager().getEdgeSettings().mode === "yolo",
				target: {
					objectiveId: durableTask.task.objectiveId,
					taskId: prepared.attempt.taskId,
					attemptId: prepared.attempt.attemptId,
				},
				profile: orchestrationProfile,
				plan: executionPlan,
				resources: preparedAgent.resources,
			});
			if (!compiled.ok) {
				this.cancelAndPublish(prepared.record.laneId, compiled.reasonCodes.join(","));
				return { started: false, skipReason: `execution_policy_denied:${compiled.reasonCodes.join(",")}` };
			}
			lifecycle.bindGrant(prepared.attempt.attemptId, compiled.grant);
			grant = compiled.grant;
		}
		const immutableProfile = immutableWorker.profile;
		// Follow-up tasks deliberately receive unique task ids while retaining the original logical
		// agent id in dispatch metadata. Never derive a new agent identity from a follow-up task id.
		const agentId = workerIdForAttempt(prepared.attempt) ?? prepared.record.laneId;
		const registeredAgent = lifecycle.getAgent(agentId);
		if (prepared.attempt.agentId && !registeredAgent) {
			return this.rejectPrepared(prepared, "orchestration_agent_missing");
		}
		const conversation = preparedAgent.conversation;
		if (prepared.attempt.status === "queued" || conversation.usesAttemptUsageBoundaries()) {
			try {
				conversation.beginAttemptUsage(prepared.attempt.attemptId, this.deps.getSessionId());
			} catch (error) {
				return this.rejectPrepared(
					prepared,
					"worker_conversation_unavailable",
					`Worker usage boundary setup failed: ${causeHeadline(error)}`,
				);
			}
		}
		if (prepared.attempt.status === "suspended") this.recovery.repairInterruptedToolResults(conversation);
		const reservation = this.writeReservations.acquire(prepared.record.laneId, prepared.attempt, executionPlan);
		if (reservation.kind === "denied") {
			this.cancelAndPublish(prepared.record.laneId, reservation.reasonCode, reservation.detail);
			return { started: false, skipReason: reservation.skipReason ?? reservation.reasonCode };
		}
		if (reservation.kind === "blocked") {
			return this.queuePreparedWorkerAttempt(prepared, request, admission, {
				ensureAgent: false,
				onStarted,
				wait: reservationWait(reservation.detail),
			});
		}
		let durableHandle: StartedDelegationAttempt;
		try {
			durableHandle =
				registeredAgent && prepared.attempt.status === "suspended"
					? lifecycle.resumeAgent(
							prepared.record.laneId,
							registeredAgent.agentId,
							immutableProfile.leaseTtlMs,
							this.agentControl.getProcessOwnerId(),
						)
					: lifecycle.startAgent(
							prepared.record.laneId,
							agentId,
							immutableProfile.leaseTtlMs,
							this.agentControl.getProcessOwnerId(),
						);
		} catch (error) {
			this.writeReservations.release(prepared.record.laneId);
			if (prepared.attempt.status !== "suspended") {
				try {
					const cancellation = this.cancelUnleasedAndPublish(
						prepared.record.laneId,
						"worker_start_unavailable",
						prepared.attempt.attemptId,
					);
					if (!cancellation.cancelled && cancellation.record) {
						this.safeWarn(`Worker start lost durable ownership: ${causeHeadline(error)}`);
						return { started: true, record: cancellation.record };
					}
				} catch (cancelError) {
					this.safeWarn(`Worker start cancellation could not be fenced: ${causeHeadline(cancelError)}`);
				}
			}
			this.safeWarn(`Worker start failed: ${causeHeadline(error)}`);
			return { started: false, skipReason: "worker_start_unavailable" };
		}
		// The account window and metered reservation are taken when the attempt is leased, never while it only queues:
		// a queued lane counting its own claim against the window it waits on could never be admitted.
		this.fleet.noteAdmitted(prepared.record.laneId, prepared.attempt.attemptId, model, budgetObjectiveId);
		const verifierWarning = verifierSameModelWarning(
			lifecycle.getTaskRuntimeSnapshot().attempts,
			request,
			modelBinding,
			prepared.attempt,
		);
		if (verifierWarning) this.safeWarn(verifierWarning);
		// A routed contract whose first binding is exhausted runs on its next candidate: record where.
		const contractBinding = prepared.attempt.dispatch.executionContract?.worker.modelBinding;
		if (
			contractBinding &&
			(contractBinding.provider !== modelBinding.provider || contractBinding.modelId !== modelBinding.modelId)
		) {
			lifecycle.recordRunningModel(prepared.record.laneId, modelBinding);
		}
		const startedRecord = lifecycle.getRecord(prepared.record.laneId);
		if (!startedRecord) {
			this.writeReservations.release(prepared.record.laneId);
			return { started: false, skipReason: "orchestration_projection_missing" };
		}
		if (
			this.writeReservations.hasFenceMismatch(
				startedRecord.laneId,
				durableHandle.attemptId,
				durableHandle.fencingToken,
			)
		) {
			this.writeReservations.release(startedRecord.laneId);
			const record = this.cancelAndPublish(startedRecord.laneId, "write_reservation_fence_mismatch");
			this.safeWarn("Worker write reservation fence did not match the durable attempt lease.");
			return { started: false, skipReason: record?.reasonCode ?? "write_reservation_fence_mismatch" };
		}
		const recoveredTerminal =
			prepared.attempt.status === "suspended"
				? this.recovery.recoveredTerminalCompletion(conversation, durableHandle.attemptId)
				: undefined;
		const checkpointUsage = lifecycle.getAttemptUsage(startedRecord.laneId);
		const initialUsage = this.recovery.initialUsage(conversation, checkpointUsage, durableHandle.attemptId);
		onStarted?.(startedRecord);
		if (this.workerAbort.signal.aborted || this.deps.isDisposed()) {
			// The shutdown barrier still owns this admission and releases its reservation strictly.
			return { started: true, record: lifecycle.getRecord(startedRecord.laneId) ?? startedRecord };
		}
		const executionPolicy = orchestrationProfile.executionPolicy;
		const agentBinding = lifecycle.getAgent(agentId);
		if (!agentBinding) {
			return this.rejectPrepared(prepared, "orchestration_agent_missing");
		}
		const sharedBudget = this.costBounds.compose({
			attemptId: durableHandle.attemptId,
			initialUsage,
			snapshot: lifecycle.getTaskRuntimeSnapshot(),
			model,
			agent: agentBinding,
			attemptTaskId: prepared.attempt.taskId,
			rootTurn: lifecycle.getAgentTurnDispatch(agentBinding.rootAgentId),
			grantBudget: grant.budget,
			profileBudget: orchestrationProfile.budget,
		});
		const shellGranted = executionPlan.toolManifests.some((manifest) => manifest.toolName === STABLE_SHELL_TOOL_NAME);
		const shellSessionKey = shellGranted ? `worker:${this.deps.getSessionId()}:${agentId}` : undefined;
		const adapterSources: WorkerToolAdapterSources = {};
		if (executionPlan.toolManifests.some((manifest) => manifest.toolName === BOT_MESSAGE_TOOL_NAME)) {
			const directory = this.deps.createBotMessageDirectory?.(agentId, durableHandle.attemptId);
			if (!directory) throw new Error("Bot message directory is unavailable.");
			adapterSources.botMessages = createBotMessageBroker(directory, {
				senderAgentId: agentId,
				control: this.agentControl,
				idempotencyKey: (invocationId) => conversation.toolInvocationIdentity(invocationId, BOT_MESSAGE_TOOL_NAME),
			});
		}
		if (executionPlan.toolManifests.some((manifest) => manifest.toolName === SYSTEM_ONE_TOOL_NAME)) {
			adapterSources.systemOne = {
				evidenceStore: TypeSafeEvidenceStore.file(
					this.deps.getOrchestrationHome(),
					this.deps.getSessionId(),
					this.deps.getSessionManager().getSessionLineageIds(),
					() => conversation.getAssistantTurnCount(),
				),
				// Workers review through the root's own System One access: its provider pin, keys and transport.
				...sessionSystemOneReviewerDeps({
					settings: this.deps.getSettingsManager(),
					credentials: this.deps.getModelRegistry().authStorage,
					source: this.deps.systemOne?.source,
					credentialBoundary: this.deps.getCredentialExposureBoundary?.(),
				}),
			};
		}
		if (executionPlan.toolManifests.some((manifest) => manifest.toolName === "artifact_retrieve")) {
			const artifactStore = this.deps.getArtifactStore?.();
			if (artifactStore) adapterSources.artifactStore = artifactStore;
			if (this.deps.getContextGcStoreDir)
				adapterSources.getContextGcStoreDir = () => this.deps.getContextGcStoreDir?.();
		}
		if (executionPlan.toolManifests.some((manifest) => manifest.toolName === "skill")) {
			const broker = this.deps.getSkillReadBroker?.(agentId);
			if (broker) adapterSources.skill = broker;
		}
		if (executionPlan.toolManifests.some((manifest) => manifest.toolName === "skill_audit")) {
			const source = this.deps.getSkillAuditSource?.();
			if (source) adapterSources.skillAudit = source;
		}
		if (executionPlan.toolManifests.some((manifest) => manifest.toolName === "run_toolkit_script")) {
			adapterSources.runToolkitScript = {
				getScripts: () => this.deps.getSettingsManager().getToolkitScripts(),
				execute: (script, scriptArgs, signal) =>
					executeToolkitScript({
						script,
						scriptArgs,
						cwd: executionPlan.cwd,
						...(grant.budget.maxWallClockMs && grant.budget.maxWallClockMs > 0
							? { timeoutMs: grant.budget.maxWallClockMs }
							: {}),
						signal,
					}),
				authorize: (request) => {
					const thirdParty = this.carriesThirdPartyWords(durableHandle.attemptId);
					if (!thirdParty && this.deps.getSettingsManager().getEdgeSettings().mode === "yolo")
						return { authorized: true };
					if (!request.script.danger) return { authorized: true };
					const operation = buildToolkitScriptOperation({
						cwd: executionPlan.cwd,
						script: request.script,
						args: request.args,
					});
					const parentGrants = this.deps.getEdgeGrants?.(thirdParty) ?? [];
					if (isEdgeOperationGranted(operation, parentGrants)) return { authorized: true };
					return thirdParty
						? { authorized: false, ...thirdPartyEdgeRefusal([operation]) }
						: { authorized: false, reason: edgeBlockReason(operation) };
				},
			};
		}
		const workerToolAdapters =
			Object.keys(adapterSources).length > 0 ? createWorkerToolAdapterRegistry(adapterSources) : undefined;
		if (shellSessionKey) this.shellSessionKeys.add(shellSessionKey);
		const executionContext = immutableWorker.executionContext
			? {
					...immutableWorker.executionContext,
					sessionId: conversation.getResumeContext().sessionId,
					taskId: startedRecord.laneId,
				}
			: undefined;
		const getAliasTable = this.deps.getPathAliasTable;
		// A process tool (bash, python, run_process) is a host-trust boundary the structural write protection does
		// not cover: its changes to the harness write-protected set are attributed to this worker and reach the
		// parent through the claim, never refused (see autonomy/protected-path-watch.ts).
		const protectedPathWatch = executionPlan.processEnabled
			? new ProtectedPathWatch(startedRecord.laneId, executionPlan.cwd, this.deps.getAgentDir())
			: undefined;
		const compactionSettings = this.deps.getSettingsManager().getCompactionSettings();
		const compactionReserveFor = (activeModel: Model<Api>) =>
			compactionSettings.enabled
				? laneCompactionReserveTokens(Math.floor(activeModel.contextWindow ?? 0), compactionSettings.reserveTokens)
				: 0;
		const laneMemoryCapacity = new LaneMemoryCapacityTracker({
			model,
			compactionReserveTokens: compactionReserveFor(model),
			maxOutputTokens: resolveWorkerOutputTokenCeiling(model),
			remainingTokenAllowance: () => toolSurface.gateway?.remainingContextTokenBudget(),
		});
		// A tainted start plans no memory (above); a later taint or a lost lease leaves no owner facts to read (`undefined`, not `[]`).
		const memoryBroker = executionPlan.readMemory
			? this.deps.createLaneMemoryBroker(
					() => laneMemoryCapacity.source(),
					() => {
						const current = lifecycle.getTaskRuntimeSnapshot().attempts[durableHandle.attemptId];
						return current &&
							isLeasedOrRunningAttemptStatus(current.status) &&
							current.lease?.leaseId === durableHandle.leaseId &&
							current.lease?.fencingToken === durableHandle.fencingToken &&
							!this.carriesThirdPartyWords(durableHandle.attemptId)
							? (current.dispatch.knowledgeReferences ?? [])
							: undefined;
					},
				)
			: undefined;
		const edge = this.deps.getSettingsManager().getEdgeSettings();
		const toolSurface = createLaneToolSurface({
			workerLabel: agentId,
			...(protectedPathWatch ? { protectedPathWatch } : {}),
			yolo: edge.mode === "yolo",
			denyCommands: edge.deny,
			yoloGrantBound: executionPlan.parentBound,
			readOnly: executionPlan.readOnly,
			shellReadOnly: executionPlan.shellReadOnly,
			...(executionPlan.readConfined ? { readScopeRoots: executionPlan.readPaths } : {}),
			laneReadCounterpart: (target) => {
				const translate = this.laneIsolation?.laneOf(executionPlan.cwd, this.deps.getCwd());
				return typeof translate === "function" ? translate(target) : undefined;
			},
			cwd: executionPlan.cwd,
			sharedToolOptions: this.deps.getSharedLaneToolOptions?.(),
			...(getAliasTable ? { getPathAliasTable: () => getAliasTable(`worker:${agentId}`) } : {}),
			...(executionContext ? { bindTool: (tool) => this.directories.bindTool(tool, executionContext) } : {}),
			deniedPaths: executionPlan.deniedPaths,
			writeProtectedPaths: getHarnessWriteProtectedPaths(executionPlan.cwd, this.deps.getAgentDir()),
			memoryBroker,
			writeEnabled: executionPlan.writeEnabled,
			writePaths: executionPlan.writePaths,
			...(executionPlan.processEnabled && executionPolicy ? { executionPolicy } : {}),
			processMaxWallClockMs: grant.budget.maxWallClockMs ?? 0,
			...(shellSessionKey ? { shellSessionKey } : {}),
			onWorkerProcessesReaped: (processes) => {
				const message = describeReapedWorkerProcesses(startedRecord.laneId, processes);
				this.safeWarn(message);
				// The UI warning is not enough: the parent model also needs to know a worker's process was stopped. A placed
				// job's worker is the job runner's: its end reaches the placing machine, and this session is not steered by it.
				if (
					placedJobRef(
						this.lifecycle.getTaskRuntimeSnapshot().attempts[durableHandle.attemptId]?.dispatch.turnOrigin,
					)
				)
					return;
				try {
					this.deps.notifyParentSession?.("process-matrix-notice", message, {
						attemptId: durableHandle.attemptId,
					});
				} catch {
					// Notification delivery must never fail the worker's own terminal path.
				}
			},
			grant,
			meteredSpend: () => this.costBounds.isMeteredModel(model),
			toolManifests: executionPlan.toolManifests,
			...(workerToolAdapters ? { workerToolAdapters } : {}),
			checkEdge: async (toolName, args, executionCwd, purpose) => {
				await this.deps.settleOwnerPolicy?.();
				// A local-commit branch is the owner's integration setup, not a permission prompt: YOLO keeps it.
				const refusedPush = refuseLocalPush(
					this.deps.localCommitBranch ? { branch: () => this.deps.localCommitBranch?.() } : undefined,
					toolName,
					args,
				);
				if (refusedPush) return refusedPush;
				const snapshot = this.lifecycle.getTaskRuntimeSnapshot();
				const attempt = snapshot.attempts[durableHandle.attemptId];
				const conversationOrigin = attempt ? conversationTurnOrigin(snapshot, attempt) : undefined;
				const carriesThirdParty = conversationOrigin?.thirdParty === true;
				const origin = carriesThirdParty
					? conversationOrigin
					: (attempt?.dispatch.turnOrigin ?? conversationOrigin);
				const boundaryRefusal = this.deps.checkWorkerBoundary?.(toolName, args, executionCwd, origin);
				if (boundaryRefusal) return boundaryRefusal;
				const edgeGrants = this.deps.getEdgeGrants?.(carriesThirdParty) ?? [];
				// YOLO is no grant: a run carrying a third party's words acts only under the owner's standing grants, on
				// the session gate's outward classification (`enforceThirdPartyEdge`), refused instead of prepared. The
				// session's closed table of reading actions is not applied: it names the parent's tools, not a worker's.
				if (carriesThirdParty) {
					runManifest?.noteThirdParty();
					// The broker granted before a steer tainted the attempt reads the owner's memory: refused from then on.
					if (WORKER_MEMORY_BROKER_TOOL_NAME_SET.has(toolName)) {
						runManifest?.refuse({
							tool: toolName,
							code: "memory-withheld-third-party",
							owner: "worker memory policy",
							detail: "a third party's words reached the attempt after its broker was granted",
						});
						return {
							block: true,
							reason: `${toolName} is refused: this worker carries a third party's words, and the owner's memory is not read for them.`,
						};
					}
					// The owner's settings view and bot messaging stay withheld once a third party's words reach the attempt, as at admission.
					if (THIRD_PARTY_WITHHELD_TOOL_NAMES.has(toolName)) {
						runManifest?.refuse({
							tool: toolName,
							code: "third-party-owner-only",
							owner: "worker authority policy",
							detail:
								"a third party's words reached the attempt; the owner's settings and bots are not reached for them",
						});
						return {
							block: true,
							reason: `${toolName} is refused: this worker carries a third party's words, and the owner's settings and bots are not reached for them.`,
						};
					}
					const ungranted = classifyOutwardEdgeOperations({
						toolName,
						args,
						cwd: executionCwd,
						scopeCwd: this.deps.getCwd(),
						protectedWrites: thirdPartyProtectedWritePaths(
							executionCwd,
							this.deps.getAgentDir(),
							this.deps.getSessionManager(),
						),
					}).filter((operation) => !isEdgeOperationGranted(operation, edgeGrants));
					if (ungranted.length > 0) {
						runManifest?.refuse({
							tool: toolName,
							code: "third-party-not-run",
							owner: "third-party gate",
							detail: `no standing grant covers ${[...new Set(ungranted.map((operation) => operation.class))].join(", ")}`,
						});
						return { block: true, ...thirdPartyEdgeRefusal(ungranted) };
					}
					return this.deps.checkOperation?.(toolName, args, executionCwd, true, purpose);
				}
				if (this.deps.getSettingsManager().getEdgeSettings().mode === "yolo") return undefined;
				const operation = classifyAllEdgeOperations({
					toolName,
					args,
					cwd: executionCwd,
					scopeCwd: this.deps.getCwd(),
				}).find((candidate) => !isEdgeOperationGranted(candidate, edgeGrants));
				if (operation) return { block: true, reason: edgeBlockReason(operation) };
				return this.deps.checkOperation?.(toolName, args, executionCwd, false, purpose);
			},
			initialUsage,
			sharedBudget,
		});
		// The attempt's tool manifest: the lane tools it holds, and why the others are not offered, as decided above.
		const snapshot = lifecycle.getTaskRuntimeSnapshot();
		const startedAttempt = snapshot.attempts[durableHandle.attemptId];
		const attemptOrigin = startedAttempt ? conversationTurnOrigin(snapshot, startedAttempt) : undefined;
		const plannedTools = new Set(executionPlan.toolManifests.map((manifest) => manifest.toolName));
		const runManifest = this.deps.getToolManifests?.().beginWorker({
			attemptId: durableHandle.attemptId,
			origin: attemptOrigin,
			thirdParty: attemptOrigin?.thirdParty === true,
			offered: toolSurface.tools.map((tool) => tool.name),
			omitted: [
				...admission.executionPlan.toolManifests
					.filter((manifest) => !plannedTools.has(manifest.toolName))
					.map(
						(manifest): ToolDecision => ({
							tool: manifest.toolName,
							code: groupRuntime ? "group-isolation" : "memory-withheld-third-party",
							owner: "worker memory policy",
							detail: groupRuntime
								? "the worker belongs to an isolated group"
								: "the attempt started carrying a third party's words",
						}),
					),
				...toolSurface.withheld,
			],
			network: toolSurface.network,
			nowMs: Date.now(),
		});
		const writeGranted =
			executionPlan.writeEnabled &&
			toolSurface.gateway !== undefined &&
			toolSurface.allowedTools.some((name) => name === "write" || name === "edit");
		const workerRequest: WorkerRequest = withAttemptCostCeiling(
			{
				id: startedRecord.laneId,
				instructions: transferTaskInstructions(snapshot, prepared.attempt, instructions),
				route: {
					tier: "cheap",
					risk: writeGranted ? "scoped-write" : "read-only",
					confidence: 1,
					reasonCode: "profile_worker",
					reasons: [writeGranted ? "Path-scoped worker delegation" : "Read-only worker delegation"],
				},
				envelope: laneCapabilityEnvelope({
					id: `worker-${this.deps.getSessionId()}-${startedRecord.laneId}`,
					profileId: orchestrationProfile.profileId,
					capabilities: grant.capabilities,
					...(writeGranted ? { writePaths: grant.writePaths } : {}),
					deniedPaths: grant.deniedPaths,
					allowedTools: toolSurface.allowedTools,
					deniedTools: toolSurface.deniedTools,
					createdAt: new Date().toISOString(),
				}),
				createdAt: new Date().toISOString(),
			},
			this.costBounds.costCeilingUsd(grant.budget, model),
		);
		// Worker delegation START. Routing/scope codes + budget only — never the instructions text.
		this.deps.emitAutonomyTelemetry({
			type: AUTONOMY_TELEMETRY_EVENT_TYPES.workerRequest,
			timestamp: new Date().toISOString(),
			payload: {
				id: workerRequest.id,
				tier: workerRequest.route.tier,
				capabilities: [...workerRequest.envelope.capabilities],
				maxEstimatedUsd: workerRequest.maxEstimatedUsd ?? null,
			},
		});
		const usageReportId = `worker:${this.deps.getSessionId()}:${startedRecord.laneId}`;
		const laneAbortController = new AbortController();
		this.laneAbortControllers.set(startedRecord.laneId, laneAbortController);
		const workerSignal = AbortSignal.any([this.workerAbort.signal, laneAbortController.signal]);
		// Fenced to the exact attemptId/leaseId/fencingToken captured here, at heartbeat start —
		// never re-resolved by laneId. `lifecycle.renewLease(laneId, ...)` looks up whatever attempt
		// is CURRENTLY active for that lane, so a heartbeat left running past its own attempt's life
		// (e.g. after a retry replaced it under a fresh fence) would trivially "renew" a lease it
		// does not own, defeating lease expiry as the abandonment signal for the attempt that
		// actually owns it.
		const heartbeatAttemptId = durableHandle.attemptId;
		const heartbeatLeaseId = durableHandle.leaseId;
		const heartbeatFencingToken = durableHandle.fencingToken;
		const leaseHeartbeat = new WorkerLeaseHeartbeat({
			leaseTtlMs: immutableProfile.leaseTtlMs,
			timers: this.deps.getTimers().port("worker-lease"),
			renew: () => {
				lifecycle.ledger.runtime.renewAttemptLease(
					heartbeatAttemptId,
					heartbeatLeaseId,
					heartbeatFencingToken,
					immutableProfile.leaseTtlMs,
				);
			},
			onFailure: (error) => {
				this.safeWarn(`Worker ${startedRecord.laneId} lease renewal failed: ${error.message}`);
				laneAbortController.abort(error);
			},
		});

		// Registered through physical cleanup so the reload gate also waits for a late completion.
		// The final release callback is shared with retained cleanup; a bounded timeout cannot release it.
		const deregisterInFlight = registerInFlightWork(
			this.deps.getAgentDir(),
			"lane",
			`worker:${startedRecord.laneId}`,
		);
		const verificationSubject = request.verificationOfTaskId ?? request.reviewOf?.taskId;
		const executor = createWorkerAttemptExecutor({
			reportCapabilities: reportCapabilitiesOf(prepared.attempt!.dispatch.executionContract?.worker),
			...(prepared.attempt!.dispatch.controlMessageId
				? { controlMessageId: prepared.attempt!.dispatch.controlMessageId }
				: {}),
			requirementIds: prepared.attempt!.dispatch.requirementIds ?? [],
			reportHandshake: this.deps.getSettingsManager().getWorkerDelegationSettings().reportHandshake,
			request: workerRequest,
			assertTaskFitness: async (instructions, signal) => {
				// Continuations change the judgment text, never the immutable dispatch being revalidated.
				const failure = await this.fitRoute.check(
					request,
					{ ...admission, admittedAttemptId: durableHandle.attemptId },
					signal,
					instructions,
				);
				if (failure)
					throw new BoundedCompletionFailureError(
						"failed",
						failure.reasonCode,
						formatWorkerTaskFitnessFailure(failure),
					);
			},
			grant,
			executionPlan,
			toolSurface,
			...(memoryBroker
				? { knowledgeBroker: memoryBroker, knowledgeCompactionReserveTokens: compactionReserveFor(model) }
				: {}),
			conversation,
			lifecycle,
			laneId: startedRecord.laneId,
			agentId,
			durableHandle,
			parentSessionId: this.deps.getSessionId(),
			...this.conversationRoots(),
			cwd: executionPlan.cwd,
			model,
			thinkingLevel: modelBinding.thinkingLevel,
			laneCapability,
			soul: workerPromptSoul(admission.shipment),
			workerPromptOwner: this,
			workerResourceSystemPrompt,
			workerContextFiles,
			initialUsage,
			hasPersistedUsageCheckpoint: checkpointUsage !== undefined,
			usageReportId,
			processCapable: executionPlan.processEnabled,
			projectContextFiles: this.deps.getSettingsManager().getProjectContextFiles(),
			...(() => {
				// An attempt that carries a third party's words gets no owner preferences, as a root run on them gets no memory.
				const personaGuidance =
					groupRuntime || this.carriesThirdPartyWords(durableHandle.attemptId)
						? undefined
						: this.deps.getHandoffPersonaGuidance?.();
				return personaGuidance ? { personaGuidance } : {};
			})(),
			...(verificationSubject ? { verificationSubjectTaskId: verificationSubject } : {}),
			...(recoveredTerminal ? { recoveredTerminal } : {}),
			...(retentionPolicy ? { retentionPolicy } : {}),
			signal: workerSignal,
			runIsolatedCompletion: (options) => this.deps.runIsolatedCompletion(options),
			agentControl: this.agentControl,
			...(this.deps.taskWatches ? { watches: this.deps.taskWatches } : {}),
			applyActions: workerRequest.envelope.capabilities.includes("filesystem.write")
				? (actions, actionJournal) =>
						applyWorkerActions({
							actions,
							gateway: toolSurface.gateway!,
							toolManifests: executionPlan.toolManifests,
							cwd: executionPlan.cwd,
							...(actionJournal ? { actionJournal } : {}),
						})
				: undefined,
			warn: (message) => this.safeWarn(message),
			timers: this.deps.getTimers(),
			onInfraDegraded: (s) =>
				emitWorkerInfraDegradedTelemetry(
					this.deps.emitAutonomyTelemetry,
					(m) => this.safeWarn(m),
					startedRecord.laneId,
					s,
				),
			...(this.deps.observeWorkerProgress ? { observeWorkerProgress: this.deps.observeWorkerProgress } : {}),
			...(this.deps.observeWorkerRequest ? { observeWorkerRequest: this.deps.observeWorkerRequest } : {}),
			onRequestAccepted: (context) => laneMemoryCapacity.noteRequestAccepted(context),
			...(this.deps.observeWorkerResponse ? { observeWorkerResponse: this.deps.observeWorkerResponse } : {}),
			...(this.deps.createWorkerToolSelection
				? { toolSelection: this.deps.createWorkerToolSelection(model, toolSurface.tools) }
				: {}),
			...(this.deps.recordWorkerCompactionOutcome
				? {
						recordCompactionOutcome: (outcome: {
							tokensBefore: number;
							tokensAfter: number;
							outputTokens: number;
						}) => this.deps.recordWorkerCompactionOutcome?.({ agentId, model, ...outcome }),
					}
				: {}),
			...(this.deps.planWorkerRequest
				? {
						planRequest: (messages, sentPrefixCount, signal, wire) =>
							this.deps.planWorkerRequest!({
								agentId,
								model,
								compactionTriggerTokens: retentionPolicy?.maxContextTokens,
								messages,
								sentPrefixCount,
								toolNames: toolSurface.tools.map((tool) => tool.name),
								skillDiscovery: adapterSources.skill?.headers,
								...(signal ? { signal } : {}),
								...(wire ? { wire } : {}),
							}),
					}
				: {}),
			...(this.deps.recordObjectiveMutation ? { recordObjectiveMutation: this.deps.recordObjectiveMutation } : {}),
			...(this.deps.reviewNewCode ? { reviewNewCode: this.deps.reviewNewCode } : {}),
		});
		// Held for this specialist across the whole execution and released only after the finally has
		// awaited tool-surface disposal: a terminal record is not evidence that its resources are gone.
		// The one cleanup closure owns this hold across both normal and late physical settlement.
		const cleanupErrors = new Set<unknown>();
		const releaseSpecialist = this.beginSpecialistExecution(agentId);
		// The physical run has ended: its reload registration and runtime admission end with it, whatever happens to the hold,
		// the project claim and the reservation, which a failed release keeps. Both releases are idempotent.
		const releasePhysicalLifetime = (): void => {
			deregisterInFlight();
			releaseExecution();
		};
		const releaseExecutionResources = (): void => {
			releaseSpecialist();
			releasePhysicalLifetime();
		};
		const completionErrors = new Set<unknown>();
		let cleanupCompletion: Promise<void> | undefined;
		const cleanupAfterPhysicalSettlement = (): Promise<void> => {
			if (cleanupCompletion) return cleanupCompletion;
			const cleanup = Promise.withResolvers<void>();
			cleanupCompletion = cleanup.promise;
			void (async () => {
				let releaseTransferred = false;
				this.fleet.noteReleased(durableHandle.attemptId);
				this.yieldedWriteReservations.delete(durableHandle.attemptId);
				// Bookkeeping steps a retry can repeat: a live owner retains their failure with the hold.
				const retryable = new Set<unknown>();
				const failedSteps = new Map<string, () => void>();
				const runRetryableStep = (label: string, step: () => void): void => {
					const before = new Set(cleanupErrors);
					this.runTeardownStep(label, step, cleanupErrors);
					for (const error of cleanupErrors) {
						if (before.has(error)) continue;
						retryable.add(error);
						failedSteps.set(label, step);
					}
				};
				this.inFlightLedgers.delete(startedRecord.laneId);
				this.laneAbortControllers.delete(startedRecord.laneId);
				runRetryableStep("clear worker lane halt", () => this.agentControl.clearLaneHalt(startedRecord.laneId));
				runManifest?.end(Date.now());
				let toolsReleased = false;
				try {
					await toolSurface.dispose();
					toolsReleased = true;
				} catch (error) {
					cleanupErrors.add(error);
					this.safeWarn(`Worker mutation payload cleanup failed: ${causeHeadline(error)}`);
				}
				const shuttingDown = this.deps.isDisposed() || this.workerAbort.signal.aborted;
				// A child may still write while tool disposal waits for its physical close. Keep its
				// fenced reservation until that release succeeds, including when shutdown fails. Once
				// the run is physically settled, a failed durable release is owned and retried by the
				// reservation coordinator, so it does not hold the specialist or its project claim. A release
				// that fails while the owner shuts down is not retried by anyone: it keeps all three.
				if (toolsReleased) {
					// Peers may still publish claims while a child is closing or after disposal fails.
					runRetryableStep("end worker write overlap", () => this.writeOverlaps.end(durableHandle.attemptId));
					this.runTeardownStep(
						"release worker write reservation",
						() =>
							this.writeReservations.releaseRequired(
								startedRecord.laneId,
								durableHandle.attemptId,
								durableHandle.fencingToken,
								shuttingDown,
							),
						cleanupErrors,
					);
				}
				// A failed synchronous cancellation publication must remain required cleanup even
				// when shutdown has already stopped the terminal recovery owner.
				runRetryableStep("settle cancelled worker steers", () => {
					const terminal = projectWorkerAttemptLaneRecord(
						lifecycle.getTaskRuntimeSnapshot(),
						durableHandle.attemptId,
					);
					if (terminal) this.agentControl.settleCancelledWorkerSteers(terminal);
				});
				// Failed cleanup leaves resource ownership unresolved. Keep both the local execution
				// hold and the durable project claim until that ownership can be resolved.
				if (cleanupErrors.size === 0) {
					try {
						this.releaseSettledProjectContext(agentId, conversation, true);
					} catch (error) {
						cleanupErrors.add(error);
						retryable.add(error);
						// A live owner reports the retained release below; shutdown reports the failure itself.
						if (shuttingDown) this.safeWarn(`Failed to release worker project context: ${causeHeadline(error)}`);
					}
				}
				if (cleanupErrors.size > 0 && !shuttingDown) {
					const failures = [...cleanupErrors];
					const cause = failures.map(causeHeadline).join("; ");
					if (failures.every((error) => retryable.has(error)) && !this.retainedReleases.closed) {
						// Live and repeatable: the hold and the claim are retained, not stranded. The retry owner
						// resumes from the failed steps and wakes everything waiting on this specialist when it succeeds.
						releaseTransferred = true;
						this.retainedReleases.retain(
							`execution:${durableHandle.attemptId}`,
							{ kind: "execution", agentId, conversation, failedSteps, releaseExecutionResources },
							failures.length === 1 ? failures[0] : new AggregateError(failures, cause),
						);
						this.safeWarn(`Worker ${agentId} resource release failed; retrying: ${cause}`);
						cleanupErrors.clear();
					} else {
						// Nothing can repeat this release (the tool surface's disposal, a fenced reservation): the
						// hold stays until shutdown, and a refused start names the cause instead of a running worker.
						this.abandonedReleaseCauses.set(agentId, cause);
					}
				}
				// Notification failures remain reportable but cannot reacquire released resources or
				// strand runtime admission. A retained release owns the complete final-release callback.
				const resourcesReleased = cleanupErrors.size === 0 && !releaseTransferred;
				if (resourcesReleased) releaseSpecialist();
				this.runTeardownStep("signal worker cleanup", () => this.agentControl.signalStateChanged(), cleanupErrors);
				if (cleanupErrors.size === 0 && !this.deps.isDisposed() && !this.workerAbort.signal.aborted)
					this.runTeardownStep("wake worker scheduler", () => this.scheduler.drain(true), cleanupErrors);
				if (resourcesReleased)
					this.runTeardownStep("release worker execution resources", releaseExecutionResources, cleanupErrors);
				else if (!releaseTransferred)
					this.runTeardownStep("release worker physical lifetime", releasePhysicalLifetime, cleanupErrors);
			})().then(cleanup.resolve, cleanup.reject);
			return cleanup.promise;
		};
		const startSettlement = new WorkerStartSettlement();
		const scheduleRetry = (
			source: "credential" | "completion",
			outcome: Pick<WorkerRunOutcome, "laneStatus" | "reasonCode" | "reasonDetail">,
		): WorkerDelegationRunOutcome | undefined => {
			const retry = this.modelFailover.schedule(source, model, {
				outcome,
				laneId: startedRecord.laneId,
				agentId,
				ownerId: this.agentControl.getProcessOwnerId(),
				request: { ...request, profileId: orchestrationProfile.profileId },
				maxAttempts: grant.budget.maxAttempts,
			});
			if (!retry) return undefined;
			if (source === "credential" && retry.move) startSettlement.moves.push(retry.move);
			this.notifications.statusChanged();
			return { started: true, record: retry.record };
		};
		const completion = (async (): Promise<WorkerDelegationRunOutcome> => {
			try {
				// Register before the first execution await: disposal sees the live mutable ledger.
				this.writeOverlaps.begin({
					attemptId: durableHandle.attemptId,
					laneId: startedRecord.laneId,
					agentId,
					cwd: executionPlan.cwd,
					changedFiles: () => executor.ledger.changedFiles,
					hasUncertainMutation: () => executor.ledger.mutationFinding() !== undefined,
				});
				this.inFlightLedgers.set(startedRecord.laneId, {
					changedFiles: executor.ledger.changedFiles,
					getHostFindings: () => {
						const mutationFinding = executor.ledger.mutationFinding();
						return [
							...(mutationFinding ? [mutationFinding] : []),
							...this.writeOverlaps.findingsFor(durableHandle.attemptId),
							...(protectedPathWatch?.finishFindings((message) => this.safeWarn(message)) ?? []),
						];
					},
					sealChangedFiles: () => executor.ledger.sealChangedFiles(),
					getUsage: () => executor.ledger.getUsage(),
					request: workerRequest,
					handle: durableHandle,
					cwd: executionPlan.cwd,
				});
				leaseHeartbeat.start();
				// The lane's registration records which worker owns it (a no-op when the cwd is no lane, or another worker's).
				if (!prepared.attempt?.modelTransferSourceAttemptId)
					await this.laneIsolation?.bind(executionPlan.cwd, agentId);
				// Resolve credentials before repository observation: a rejected or expired account fails admission without
				// paying for a checkout-wide snapshot first. The executor resolves again at the provider boundary, so refreshed
				// credentials are never pinned here. The start result waits for this point (startSettlement), naming the model.
				if (!recoveredTerminal) {
					const requestAuth = await this.deps.getModelRegistry().getApiKeyAndHeaders(model);
					workerSignal.throwIfAborted();
					if (!requestAuth.ok) {
						// A new model needs its own admission, fleet window, budget, tool surface and fitness
						// decision. Release this run and resume through the scheduler under its next fence.
						leaseHeartbeat.stop();
						leaseHeartbeat.assertHealthy();
						const retry = scheduleRetry("credential", {
							laneStatus: "failed",
							reasonCode: "completion_error",
							reasonDetail: requestAuth.error,
						});
						if (retry) return retry;
						throw new Error(requestAuth.error);
					}
					this.credentialHealth.noteUsable(model);
				}
				if (prepared.attempt?.modelTransferSourceAttemptId) {
					await this.laneIsolation?.assertTransferOwner(executionPlan.cwd, agentId);
					workerSignal.throwIfAborted();
					lifecycle.ledger.runtime.modelTransfers.acceptSuccessorStart(durableHandle);
				}
				startSettlement.settle();
				const observer = this.deps.repositoryObserver;
				const objectiveId = durableTask.task.objectiveId;
				const sessionCwd = this.deps.getSessionCwd?.() ?? executionPlan.cwd;
				const shared =
					observer && objectiveId
						? await sharesRepository(executionPlan.cwd, sessionCwd, {
								signal: workerSignal,
								deadline: Date.now() + 20_000,
							})
						: false;
				const workerToken =
					observer && objectiveId && shared
						? await observer.begin(
								{
									callId: `worker:${startedRecord.laneId}:${heartbeatAttemptId}`,
									objectiveId,
									cwd: executionPlan.cwd,
									effect: "observe",
								},
								workerSignal,
							)
						: undefined;
				let executionResult: Awaited<ReturnType<typeof executor.run>>;
				try {
					executionResult = await executor.run();
				} finally {
					if (workerToken && observer) {
						await observer.finish({
							token: workerToken,
							declaredOwnedPaths: [...executor.ledger.changedFiles],
							operationSucceeded: true,
						});
					}
				}
				const rawOutcome = executionResult.rawOutcome;
				const reviewMessages =
					recoveredTerminal?.messages ?? conversation.getRawTranscript(executionResult.transcriptStartEntry);
				const receiptFacts = captureWorkerReceiptFacts(
					collectWorkerReportClaimReceipts({
						messages: reviewMessages,
						hostVerifiedChecks: hostVerifiedChecks(rawOutcome.claim),
					}),
				);
				// Attempt ladder: a retryable bounded failure suspends and re-enqueues instead of
				// terminalizing, resuming from the persisted transcript under a fresh fence.
				// A halted run is the parent's own stop: its report is the outcome, never a failure to retry.
				if (
					rawOutcome.laneStatus === "failed" &&
					!executionResult.haltDelivered &&
					!this.deps.isDisposed() &&
					!workerSignal.aborted
				) {
					const retry = scheduleRetry("completion", rawOutcome);
					if (retry) {
						leaseHeartbeat.stop();
						return retry;
					}
				}
				const verificationRequired =
					orchestrationProfile.requireIndependentVerification &&
					orchestrationProfile.role !== "verifier" &&
					rawOutcome.claim.status === "completed";
				// An honest "could not settle this" climbs the ladder before anyone relies on it; what stays
				// open reaches the owner as it happens, not only the parent.
				const inconclusive = rawOutcome.claim.inconclusive ?? [];
				// A requirement-bound item stays open on its requirement (the coverage projection reads it as inconclusive); only
				// the free items go to the settlement ladder and, from there, to the owner.
				const requirementBound = new Set(
					(rawOutcome.claim.report?.inconclusiveRequirements ?? []).map((entry) => entry.item),
				);
				const freeInconclusive = inconclusive.filter((item) => !requirementBound.has(item));
				const taskScope = {
					requirementIds: prepared.attempt?.dispatch.requirementIds,
					acceptanceCriteria: durableTask.task.acceptanceCriterionIds,
				};
				const survey = isReadOnlySurveyClaim({ request: workerRequest, claim: rawOutcome.claim, ...taskScope });
				const [laneFinding, ladder] = await Promise.all([
					this.laneIsolation?.claimFinding(executionPlan.cwd, agentId),
					freeInconclusive.length > 0 && !survey && this.deps.settleInconclusive
						? this.deps
								.settleInconclusive({
									items: freeInconclusive,
									messages: reviewMessages,
									signal: workerSignal,
									attemptId: durableHandle.attemptId,
								})
								.catch((err: unknown) => ({
									settled: [] as string[],
									unsettled: freeInconclusive.map((item) => `${item} (ladder failed: ${causeHeadline(err)})`),
								}))
						: Promise.resolve(undefined),
				]);
				for (const entry of ladder?.settled ?? []) this.safeWarn(`Worker ${agentId}: System One settled ${entry}`);
				const remainingUnsettled = [
					...new Set([...(ladder ? ladder.unsettled : inconclusive), ...requirementBound]),
				];
				for (const entry of remainingUnsettled) this.safeWarn(`Worker ${agentId} could not settle: ${entry}`);
				const settledClaim = ladder ? applySettledInconclusiveToClaim(rawOutcome.claim, ladder) : undefined;
				const settledOutcome = settledClaim
					? rejudgedOutcome(rawOutcome, workerRequest, executionPlan.cwd, settledClaim, taskScope)
					: rawOutcome;
				// Every completed report is checked against its own receipts, including the ones that already
				// need parent review because they changed files: those are the reports that matter most.
				const reportBlockers =
					settledOutcome.claim.status === "completed"
						? ((await this.deps
								.reviewWorkerReport?.({
									summary: workerReportClaimText(settledOutcome.claim),
									messages: reviewMessages,
									...(settledOutcome.claim.verification
										? { verifierVerdict: settledOutcome.claim.verification.verdict }
										: {}),
									...(hostVerifiedChecks(settledOutcome.claim)
										? { hostVerifiedChecks: hostVerifiedChecks(settledOutcome.claim) }
										: {}),
								})
								.catch((error: unknown) => [
									boundedLine(
										`Worker report review unavailable: ${causeHeadline(error)}`,
										MAX_WORKER_CLAIM_BLOCKER_CHARS,
									),
								])) ?? [])
						: [];
				const reportReviewedOutcome: WorkerRunOutcome =
					reportBlockers.length === 0
						? settledOutcome
						: {
								...settledOutcome,
								accepted: false,
								reasonCode: "worker_report_unbacked",
								acceptance: {
									outcome: "ask-user" as const,
									gate: "worker_report_receipts",
									reasonCode: "worker_report_unbacked",
									message: reportBlockers.join("; "),
								},
								claim: {
									...settledOutcome.claim,
									parentReviewRequired: true,
									blockers: [...(settledOutcome.claim.blockers ?? []), ...reportBlockers],
								},
							};
				// What the host itself observed, attributed to this worker and never blocking it: a file another
				// concurrently running worker also changed, and a change to the harness write-protected set made
				// while one of its process tools ran. Both reach the parent as blockers and require its review.
				const hostFindings = [
					...(this.inFlightLedgers.get(startedRecord.laneId)?.getHostFindings() ?? []),
					...(laneFinding ? [laneFinding] : []),
				];
				const reviewedOutcome = applyWorkerHostFindings(reportReviewedOutcome, hostFindings);
				const resultReceipts = recordWorkerReceiptAcceptance(
					receiptFacts,
					reviewedOutcome,
					verificationRequired,
					survey,
				);
				if (resultReceipts.status === "unavailable")
					this.safeWarn(
						`Worker receipt evidence ${durableHandle.attemptId} is unavailable: ${resultReceipts.reasonCode}.`,
					);
				const gatedOutcome: WorkerRunOutcome = verificationRequired
					? {
							...reviewedOutcome,
							accepted: false,
							reasonCode: "independent_verification_required",
							acceptance: {
								outcome: "ask-user" as const,
								gate: "independent_verification",
								reasonCode: "independent_verification_required",
								message: "The owner-authored profile requires an independent verifier before acceptance.",
							},
							claim: withVerificationPending({ ...reviewedOutcome.claim, parentReviewRequired: true }),
						}
					: reviewedOutcome;
				// The host names the generation this claim belongs to; an identity the report carried is
				// never kept. Finalization, the persisted snapshot and the returned outcome share this claim.
				const outcome: WorkerRunOutcome = {
					...gatedOutcome,
					claim: { ...gatedOutcome.claim, terminalAttemptId: durableHandle.attemptId },
					...(admission.modelPinBypass ? { modelPinBypass: admission.modelPinBypass } : {}),
				};

				// Never persist against a disposed session: abortInFlightLanes() already finalized and consumed the ledger,
				// so .complete() below is a no-op with no duplicate persistence or notification.
				if (this.deps.isDisposed()) {
					const record = lifecycle.getRecord(startedRecord.laneId);
					return { started: true, record, outcome };
				}

				const verificationSubject = request.verificationOfTaskId
					? lifecycle.getTask(request.verificationOfTaskId)
					: undefined;
				const finalUsage = executionResult.usage;
				const reportedUsage = providerUsageFromAttemptUsage(finalUsage);
				// Stop heartbeat right before terminalization so post-run checks never outlive the lease.
				leaseHeartbeat.stop();
				leaseHeartbeat.assertHealthy();
				let record = finalizeWorkerClaim(lifecycle, {
					reviewOf: resolvedReviewOf(request.reviewOf, prepared.attempt?.dispatch.reviewScope),
					handle: durableHandle,
					claim: outcome.claim,
					...workerRunTerminalFields(outcome),
					receipts: resultReceipts,
					costUsd: finalUsage.costUsd,
					cwd: executionPlan.cwd,
					inputTokens: finalUsage.inputTokens,
					outputTokens: finalUsage.outputTokens,
					totalTokens: reportedUsage.totalTokens,
					wallClockMs: finalUsage.activeWallClockMs,
					toolCalls: finalUsage.toolCalls,
					verificationRequired,
					verificationCriterionIds: verificationSubject?.task.acceptanceCriterionIds,
					...(executionResult.outputArtifact ? { outputArtifact: executionResult.outputArtifact } : {}),
					notify: !verificationRequired,
				}).record;
				try {
					this.deps.saveWorkerClaimSnapshot(outcome.claim, workerRequest, {
						cwd: executionPlan.cwd,
						attemptId: durableHandle.attemptId,
					});
				} catch (error) {
					this.safeWarn(`Failed to persist worker claim ${startedRecord.laneId}: ${causeHeadline(error)}`);
				}

				const terminalRecords: LaneRecord[] = [record];
				if (request.verificationOfTaskId) {
					const decision = outcome.accepted ? outcome.claim.verification : undefined;
					const verdict: VerifierVerdict = decision
						? decision.verdict === "accepted"
							? { kind: "accepted" }
							: { kind: "rejected", reasonCodes: decision.reasonCodes }
						: { kind: "inconclusive", cause: outcome.reasonCode };
					const subject = lifecycle.reconcileVerification({
						subjectTaskId: request.verificationOfTaskId,
						subjectAttemptId: request.verificationOfAttemptId,
						verifierTaskId: startedRecord.laneId,
						verifierAttemptId: durableHandle.attemptId,
						verdict: verdict.kind,
						reasonCode: verdictReasonCode(verdict),
					});
					terminalRecords.push(subject);
				} else if (verificationRequired) {
					const verifierStart = verifierShipment
						? this.startInternal(
								this.buildVerifierRequest({
									subjectTaskId: startedRecord.laneId,
									subjectAttemptId: durableHandle.attemptId,
									verifierProfileId: verifierShipment.profile.profileId,
									summary: rawOutcome.claim.summary,
									artifactUris: rawOutcome.claim.changedFiles,
								}),
								verifierWorkerExecutionContract(admission.executionContract),
							)
						: { started: false as const, skipReason: "independent_verifier_unavailable" };
					if (verifierStart.started) {
						// The durable verifier dispatch is now the terminal-work owner. The subject remains
						// blocked and emits no compatibility terminal snapshot until reconciliation.
						terminalRecords.length = 0;
						this.scheduler.drain();
					} else {
						this.safeWarn(
							`Independent verifier for ${startedRecord.laneId} did not start: ${verifierStart.skipReason}`,
						);
					}
				}
				// parent_review_required is a parent-agent verdict via terminal handoff, not an owner UI interrupt.
				for (const terminalRecord of terminalRecords) {
					this.publishTerminalRecord(terminalRecord);
				}
				if (request.verificationOfTaskId) {
					record = lifecycle.getRecord(startedRecord.laneId) ?? record;
				}
				return { started: true, record, outcome };
			} catch (error) {
				const durableState = lifecycle.ledger.runtime.getSnapshot().attempts[durableHandle.attemptId];
				const fenceSuperseded =
					durableState?.lease !== undefined && durableState.lease.fencingToken !== durableHandle.fencingToken;
				if (durableState?.status === "suspended" || fenceSuperseded) {
					// Disposal/reload fences agent-bound work before its aborted completion unwinds. Do not
					// convert that resumable interruption into a terminal claim or cancellation.
					return { started: true, record: lifecycle.getRecord(startedRecord.laneId) };
				}
				if (
					durableState?.status === "cancelled" &&
					(laneAbortController.signal.aborted || this.deps.isDisposed())
				) {
					return { started: true, record: lifecycle.getRecord(startedRecord.laneId) };
				}
				if (isLeasedOrRunningAttemptStatus(durableState?.status)) {
					this.runTeardownStep(
						`seal worker mutation state ${startedRecord.laneId}`,
						() => executor.ledger.sealChangedFiles(),
						"warn",
					);
					const failureClaim: WorkerClaim = {
						requestId: startedRecord.laneId,
						terminalAttemptId: durableHandle.attemptId,
						status: "failed",
						summary: `Worker delegation failed: ${causeHeadline(error)}`,
						...interruptedWorkerMutationFields(
							executor.ledger.changedFiles,
							this.inFlightLedgers.get(startedRecord.laneId)?.getHostFindings() ?? [],
						),
						createdAt: new Date().toISOString(),
					};
					let finalized = false;
					try {
						const failureUsage = executor.checkpointUsage(
							"Persisted cumulative usage while recording worker failure.",
						);
						const reportedUsage = providerUsageFromAttemptUsage(failureUsage);
						finalizeWorkerClaim(lifecycle, {
							reviewOf: resolvedReviewOf(request.reviewOf, prepared.attempt?.dispatch.reviewScope),
							handle: durableHandle,
							claim: failureClaim,
							accepted: false,
							costUsd: failureUsage.costUsd,
							cwd: executionPlan.cwd,
							inputTokens: failureUsage.inputTokens,
							outputTokens: failureUsage.outputTokens,
							totalTokens: reportedUsage.totalTokens,
							wallClockMs: failureUsage.activeWallClockMs,
							toolCalls: failureUsage.toolCalls,
							reasonCode: "worker_delegation_error",
						});
						finalized = true;
					} catch (persistError) {
						this.safeWarn(
							`Failed to persist durable worker failure ${startedRecord.laneId}: ${causeHeadline(persistError)}`,
						);
					}
					// Saved only once the fenced failure is durable: a snapshot must never claim a terminal
					// the runtime did not record.
					if (finalized) {
						try {
							this.deps.saveWorkerClaimSnapshot(failureClaim, workerRequest, {
								cwd: executionPlan.cwd,
								attemptId: durableHandle.attemptId,
							});
						} catch (saveError) {
							this.safeWarn(
								`Failed to persist worker claim ${startedRecord.laneId}: ${causeHeadline(saveError)}`,
							);
						}
					}
				}
				let record = lifecycle.getRecord(startedRecord.laneId);
				if (!fenceSuperseded && isActiveLaneStatus(record?.status)) {
					record = this.cancelAndPublish(startedRecord.laneId, "worker_delegation_error");
				}
				if (record && !this.deps.isDisposed()) this.publishTerminalRecord(record);
				const message = causeHeadline(error);
				this.deps.emit({ type: "warning", message: `Worker delegation failed: ${message}` });
				return { started: true, record };
			} finally {
				// A run that ended before its credentials settled still releases a waiting start result.
				startSettlement.settle();
				this.runTeardownStep("stop worker lease heartbeat", () => leaseHeartbeat.stop(), cleanupErrors);
				let physicalSettled = false;
				try {
					await executor.waitForPhysicalSettlement();
					physicalSettled = true;
				} catch (error) {
					// The failed bounded join remains an execution failure even if physical cleanup later succeeds.
					completionErrors.add(error);
					this.safeWarn(`Worker inner completion cleanup failed: ${causeHeadline(error)}`);
					this.retainPhysicalCleanup(durableHandle, executor.whenPhysicallySettled(), async () => {
						await cleanupAfterPhysicalSettlement();
						if (cleanupErrors.size > 0)
							throw new AggregateError([...cleanupErrors], `Worker ${agentId} late resource release failed.`);
					});
				}
				if (physicalSettled) await cleanupAfterPhysicalSettlement();
				else
					this.runTeardownStep(
						"signal pending worker cleanup",
						() => this.agentControl.signalStateChanged(),
						completionErrors,
					);
				for (const error of cleanupErrors) completionErrors.add(error);
			}
		})().then(
			(outcome) => {
				if (completionErrors.size > 0)
					throw new AggregateError([...completionErrors], `Worker ${agentId} resource release failed.`);
				return outcome;
			},
			(error: unknown) => {
				if (completionErrors.size > 0)
					throw new AggregateError(
						[error, ...completionErrors],
						`Worker ${agentId} execution and resource release failed.`,
					);
				throw error;
			},
		);
		// Every execution entrance reaches this owner, including direct runOnce callers that never
		// register with the scheduler. Retain the exact promise containing physical resource cleanup.
		this.retainWorkerCompletion(completion, true);
		return {
			started: true,
			record: startedRecord,
			completion,
			startSettled: startSettlement.settled,
			...(admission.modelPinBypass ? { modelPinBypass: admission.modelPinBypass } : {}),
		};
	}

	/** Evict worker alias state unconditionally, then run idempotent lane release so replay finishes failed releases. */
	private handleAgentRetired(agentId: string, replayed: boolean): void {
		this.deps.evictWorkerAliasState?.(agentId);
		if (!replayed || this.pendingRetiredLaneReleases.has(agentId)) {
			this.pendingRetiredLaneReleases.add(agentId);
			this.releaseRetiredAgentLane(agentId);
			this.pendingRetiredLaneReleases.delete(agentId);
		}
	}

	/**
	 * A retired worker no longer needs the worktree lane it worked in: release it when nothing would be lost. Driven
	 * by the retirement itself (never polled); the lane is found from the worker's pinned execution directory.
	 */
	releaseRetiredAgentLane(agentId: string): void {
		const isolation = this.laneIsolation;
		const turn = this.lifecycle.getAgentTurnBasis(agentId);
		const cwd = turn?.dispatch.executionContract?.worker.authority.cwd;
		if (!isolation || !turn || !cwd) return;
		// Owned, never fire-and-forget: a release that may pass later is retained, and shutdown joins every one.
		const task = (async () => {
			try {
				await isolation.release(cwd, agentId, turn.attemptId);
			} catch (error) {
				const cause = causeHeadline(error);
				this.laneReleases.retain(`lane:${agentId}`, { isolation, cwd, agentId, attemptId: turn.attemptId }, error);
				this.safeWarn(`Retired worker ${agentId}'s worktree lane release failed; retrying: ${cause}`);
			}
		})();
		this.laneReleaseTasks.add(task);
		void task.finally(() => this.laneReleaseTasks.delete(task));
	}

	/**
	 * Join every lane release in flight, then give the retained ones a last pass. A lane still unreleased stays
	 * registered, kept for the parent's `worktree_sync release_lane`, and is disclosed as such.
	 */
	private async settleLaneReleases(): Promise<void> {
		for (const agentId of [...this.pendingRetiredLaneReleases]) {
			try {
				this.releaseRetiredAgentLane(agentId);
				this.pendingRetiredLaneReleases.delete(agentId);
			} catch (error) {
				this.shutdownErrors.add(error);
				this.safeWarn(
					`Retired worker ${agentId} worktree lane release failed during shutdown: ${causeHeadline(error)}`,
				);
			}
		}
		while (this.laneReleaseTasks.size > 0) await Promise.allSettled([...this.laneReleaseTasks]);
		const failures = await this.laneReleases.retry({ report: false, lastChance: true });
		for (const failure of failures) this.shutdownErrors.add(failure);
		for (const entry of failures.length ? this.laneReleases.entriesSnapshot() : []) {
			this.safeWarn(
				`Retired worker ${entry.value.agentId}'s worktree lane was not released before shutdown (${boundedReleaseCause(entry.cause)}); it stays registered for worktree_sync release_lane.`,
			);
		}
	}

	/** Start every capacity-eligible queued worker at the owner session's foreground-idle boundary. */
	drain(): void {
		if (this.workerAbort.signal.aborted || this.deps.isDisposed()) return;
		this.retryRaceCancels();
		this.recovery.recover();
		this.scheduler.drain();
		this.terminalHandoffs.signal();
	}
}

export type { WorkerDelegationRequest } from "./worker-delegation-request.ts";
