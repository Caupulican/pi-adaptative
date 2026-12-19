import type { JsonObject } from "../../kernel/autonomy-contracts.ts";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import type { StoredOutcome } from "../../kernel/worker-outcome-contract.ts";
import type { HostEventSubscriptionInput } from "../events/host-event-contract.ts";
import type { HostEventProjection } from "../events/host-event-state.ts";
import type { GoalObjectiveCursor } from "../goals/goal-correction-contract.ts";
import type { PlanRuntimeState } from "../plan/plan-graph.ts";
import type { AttemptUsageAccounting } from "./attempt-usage-generations.ts";
import type {
	AcceptanceCriterion,
	AgentBindingContract,
	AgentResumeContext,
	ApprovalOutcome,
	ApprovalRequestContract,
	ApprovalResolutionContract,
	AttemptCheckpoint,
	AttemptLease,
	AttemptRetryState,
	AttemptStatus,
	AttemptUsageSnapshot,
	EvidenceContract,
	ExecutionGrant,
	ManagedLaneLifetime,
	ObjectiveContract,
	ObjectiveStatus,
	OrchestrationDispatchRequest,
	OrchestrationModelBinding,
	RiskBudget,
	TaskContract,
	WorkerResultContract,
} from "./contracts.ts";
import type { ModelTransferRecord } from "./model-transfer.ts";
import type { WorkerReceiptAcknowledgement } from "./worker-receipt-publication.ts";

export interface ObjectiveRuntimeState {
	goalSource?: GoalObjectiveCursor;
	objective: ObjectiveContract;
	taskIds: readonly string[];
	evidence: readonly EvidenceContract[];
}

export interface TaskRuntimeState {
	task: TaskContract;
	attemptIds: readonly string[];
	/** Read-only historical evidence. New verdicts belong to the exact subject attempt. */
	verification?: VerificationRecord;
	/** The latest host-computed outcome of this task; a newer build's record keeps only its identity. */
	outcome?: StoredOutcome;
	/** Escalation rungs scheduled for this task's outcome chain, oldest first (a successor task inherits the list). */
	escalations?: readonly TaskEscalationRecord[];
}

/** One `task.escalation_scheduled` fact: which outcome placed which rung where. Ids and codes only. */
export interface TaskEscalationRecord {
	outcomeId: string;
	rung: 1 | 2;
	/** The no-repeat key: node, sorted remaining requirement ids, model and thinking. */
	signature: string;
	/** The task the rung runs as: the same task, or a successor that supersedes it. */
	taskId: string;
	attemptId: string;
	/** `local` or the placement's capacity key. */
	placement: string;
	modelRef: string;
	thinking: string;
	nodeId?: string;
	supersedesTaskId?: string;
	scheduledAt: string;
}

/** The most escalation records one task keeps. */
export const MAX_TASK_ESCALATIONS = 8;

export interface VerificationRecord {
	verifierTaskId: string;
	verifierAttemptId: string;
	verdict: "accepted" | "rejected" | "inconclusive";
	reasonCode: string;
	completedAt: string;
}

export interface AttemptVerification extends VerificationRecord {
	subjectAttemptId: string;
}

export interface AttemptRuntimeState {
	/** A model transfer is filed against the exact source generation. */
	modelTransfer?: ModelTransferRecord;
	/** Earlier definitively refused commands for this source, retained for exact replay. */
	modelTransferRefusals?: readonly ModelTransferRecord[];
	/** Present only on the exact reserved successor attempt. */
	modelTransferSourceAttemptId?: string;
	attemptId: string;
	taskId: string;
	dispatch: OrchestrationDispatchRequest;
	status: AttemptStatus;
	reasonCode?: string;
	/** Bounded, redacted diagnostic for a canceled attempt, separate from its stable reason code. */
	reasonDetail?: string;
	grantId?: string;
	/** Full compiled authority for new attempts; grantId alone is retained only when replaying legacy events. */
	grant?: ExecutionGrant;
	agentId?: string;
	lease?: AttemptLease;
	/** Omitted for legacy attempts and attempts that have never entered the host retry ladder. */
	retry?: AttemptRetryState;
	/**
	 * The model the attempt runs on when it is not its contract's first binding: a routed worker's
	 * ordered-fallback contract moved it after a quota failure. Omitted means the contract's binding.
	 */
	runningModel?: OrchestrationModelBinding;
	/**
	 * Third-party words a running attempt admitted after its dispatch: a steer or follow-up whose sender carried them.
	 * Recorded once, under the live lease, before the words reach the model. Absent when the dispatch already carries
	 * them or no such message arrived. Read through {@link attemptTurnOrigin}.
	 */
	admittedTurnOrigin?: TurnOriginRecord;
	checkpointIds: readonly string[];
	/** Received charges retain their execution-generation identity after suspension or completion. */
	usageAccounting?: AttemptUsageAccounting;
	/** Parent-report outbox; removal requires acknowledgement after the parent receipt persists. */
	usageReceipts?: Readonly<Record<string, AttemptUsageReceipt>>;
	result?: WorkerResultContract;
	/** Physical parent receipt, independent of notification and usage delivery. */
	receiptAcknowledgement?: WorkerReceiptAcknowledgement;
	/**
	 * Parent-transcript outbox of a host that does not own the parent transcript; the parent imports each write and
	 * acknowledges it, which removes it. Absent on every attempt a foreground parent ran.
	 */
	parentWrites?: Readonly<Record<string, AttemptParentWrite>>;
	/** Settled independent review of this immutable result, retained across task retries. */
	verification?: AttemptVerification;
	/**
	 * Managed-process attempts only: lifetime of the external process this turn was dispatched to,
	 * as last observed by its owner. Absent means retained, which is every attempt's initial state.
	 */
	managedLifetime?: ManagedLaneLifetime;
	/** Earliest committed attempt.started, preserved through resume and terminal transitions. */
	readonly firstStartedAt?: string;
	executionStartedAt?: string;
	createdAt: string;
	updatedAt: string;
}

export interface AttemptUsageReceipt {
	readonly receiptId: string;
	readonly leaseId: string;
	readonly fencingToken: number;
	readonly kind: "baseline" | "increase";
	readonly usage: AttemptUsageSnapshot;
	readonly recordedAt: string;
}

/** One recorded parent write per port call, carried verbatim so the parent's import replays the same call. */
export type AttemptParentWriteBody =
	| {
			readonly kind: "worker_claim";
			readonly claim: JsonObject;
			readonly request?: JsonObject;
			readonly cwd?: string;
	  }
	| { readonly kind: "notice"; readonly customType: string; readonly text: string }
	| { readonly kind: "terminal_report"; readonly handoff: JsonObject };

export interface AttemptParentWrite {
	readonly writeId: string;
	/** Ledger ordinal of the record; the parent imports an attempt's writes in this order. */
	readonly sequence: number;
	readonly body: AttemptParentWriteBody;
	readonly recordedAt: string;
}

export interface NotificationRuntimeState {
	notificationId: string;
	objectiveId: string;
	attemptId?: string;
	status: "pending" | "delivered";
	message: string;
	createdAt: string;
	deliveredAt?: string;
}

export interface ApprovalRuntimeState {
	request: ApprovalRequestContract;
	status: "pending" | ApprovalOutcome;
	resolution?: ApprovalResolutionContract;
}

export interface TaskRuntimeProjection extends HostEventProjection {
	lastOrdinal: number;
	agents: Readonly<Record<string, AgentBindingContract>>;
	objectives: Readonly<Record<string, ObjectiveRuntimeState>>;
	tasks: Readonly<Record<string, TaskRuntimeState>>;
	attempts: Readonly<Record<string, AttemptRuntimeState>>;
	checkpoints: Readonly<Record<string, AttemptCheckpoint>>;
	approvals: Readonly<Record<string, ApprovalRuntimeState>>;
	notifications: Readonly<Record<string, NotificationRuntimeState>>;
	/** Plan graphs the plan executor runs, at most `PLAN_LIMITS.retainedPlans`; see `plan/plan-reducer.ts`. */
	plans: Readonly<Record<string, PlanRuntimeState>>;
	/**
	 * The archive id of every prune that reached this projection, in commit order. It is the durable record of a committed
	 * prune: the `retention.pruned` event that carried it is compacted away right after its commit. Omitted until the first
	 * prune, so a session that never pruned keeps the snapshot it always had. See retention.ts.
	 */
	retentionArchiveIds?: readonly string[];
}

export interface OrchestrationProjectionSlotCounts {
	eventSources: number;
	hostEvents: number;
	threadSubscriptions: number;
	eventDeliveries: number;
	agents: number;
	objectives: number;
	tasks: number;
	attempts: number;
	checkpoints: number;
	approvals: number;
	notifications: number;
	/** Independent observations. Derived goal coverage has a separate per-objective quota. */
	evidence: number;
}

export interface OrchestrationProjectionCapacity {
	counts: OrchestrationProjectionSlotCounts;
	limits: OrchestrationProjectionSlotCounts;
	headroom: OrchestrationProjectionSlotCounts;
}

export type OrchestrationProjectionHeadroomRequest = Partial<OrchestrationProjectionSlotCounts>;

export type AttemptDispatchReadiness =
	| {
			state: "ready";
			attemptId: string;
			taskId: string;
	  }
	| {
			state: "waiting";
			reasonCode: "dependencies_incomplete";
			attemptId: string;
			taskId: string;
			dependencyTaskIds: readonly string[];
	  }
	| {
			state: "waiting";
			reasonCode: "objective_paused";
			attemptId: string;
			taskId: string;
			objectiveStatus: "paused";
	  }
	| {
			state: "waiting";
			reasonCode: "model_transfer";
			attemptId: string;
			taskId: string;
	  }
	| {
			state: "blocked";
			reasonCode: "dependency_failed_or_cancelled";
			attemptId: string;
			taskId: string;
			dependencyTaskIds: readonly string[];
			failedDependencyTaskIds: readonly string[];
			cancelledDependencyTaskIds: readonly string[];
	  }
	| {
			state: "blocked";
			reasonCode: "objective_inactive";
			attemptId: string;
			taskId: string;
			objectiveStatus: ObjectiveStatus;
	  };

export interface CreateObjectiveInput {
	objectiveId?: string;
	title: string;
	description: string;
	constraints?: readonly string[];
	acceptanceCriteria?: readonly AcceptanceCriterion[];
	riskBudget?: RiskBudget;
}

export interface CreateTaskInput {
	subscriptions?: readonly HostEventSubscriptionInput[];
	taskId?: string;
	objectiveId: string;
	title: string;
	description: string;
	role: TaskContract["role"];
	dependsOn?: readonly string[];
	requiredCapabilities?: TaskContract["requiredCapabilities"];
	acceptanceCriterionIds?: readonly string[];
	verificationOfTaskId?: string;
	verificationOfAttemptId?: string;
	riskBudget?: RiskBudget;
}

export interface PreparedTaskAttempt {
	task: TaskContract;
	attempt: AttemptRuntimeState;
}

export interface RegisterAgentInput {
	agentId?: string;
	contextOrigin?: AgentBindingContract["contextOrigin"];
	parentAgentId?: string;
	role: AgentBindingContract["role"];
	resumeContext: AgentResumeContext;
}

export class DurableTaskRuntimeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DurableTaskRuntimeError";
	}
}

export function requireAttempt(state: TaskRuntimeProjection, attemptId: string): AttemptRuntimeState {
	const attempt = state.attempts[attemptId];
	if (!attempt) throw new DurableTaskRuntimeError(`Unknown attempt '${attemptId}'.`);
	return attempt;
}

export function requireTask(state: TaskRuntimeProjection, taskId: string): TaskRuntimeState {
	const task = state.tasks[taskId];
	if (!task) throw new DurableTaskRuntimeError(`Unknown task '${taskId}'.`);
	return task;
}

export function requireObjective(state: TaskRuntimeProjection, objectiveId: string): ObjectiveRuntimeState {
	const objective = state.objectives[objectiveId];
	if (!objective) throw new DurableTaskRuntimeError(`Unknown objective '${objectiveId}'.`);
	return objective;
}

export function terminalTaskStatus(status: TaskContract["status"]): boolean {
	return status === "completed" || status === "failed" || status === "cancelled";
}

const LEASED_OR_RUNNING = ["leased", "running"] as const;

export function isLeasedOrRunningAttemptStatus(value: unknown): value is (typeof LEASED_OR_RUNNING)[number] {
	return (LEASED_OR_RUNNING as readonly unknown[]).includes(value);
}

/** A suspended turn remains open, but cannot accept live work or bind a grant. */
export const ACTIVE_WORKER_ATTEMPT_STATUSES: ReadonlySet<AttemptStatus> = new Set(["queued", ...LEASED_OR_RUNNING]);
export const NONTERMINAL_WORKER_ATTEMPT_STATUSES: ReadonlySet<string> = new Set([
	...ACTIVE_WORKER_ATTEMPT_STATUSES,
	"suspended",
]);

/** Open past the queue, including suspension. A separate lease check determines execution ownership. */
export function isInFlightAttemptStatus(status: string): boolean {
	return status !== "queued" && NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(status);
}

const TERMINAL_ATTEMPT_STATUSES = new Set<AttemptStatus>([
	"completed",
	"partial",
	"blocked",
	"failed",
	"cancelled",
	"expired",
]);

export function terminalAttemptStatus(status: AttemptStatus): boolean {
	return TERMINAL_ATTEMPT_STATUSES.has(status);
}

/**
 * An attempt a dispatch starts or resumes: a queued one, or a suspended one waiting to go on. Its id is its lane's
 * dispatch token, its readiness is read only then, and a lane whose attempt is one still owns the work it queued.
 */
export function attemptAwaitsDispatch<T extends Pick<AttemptRuntimeState, "status">>(
	attempt: T | undefined,
): attempt is T & { readonly status: "queued" | "suspended" } {
	return attempt?.status === "queued" || attempt?.status === "suspended";
}

/** A queued attempt, or a suspended one with no lease: nothing runs for it, so cancelling it only settles its record. */
export function attemptAwaitingLease(attempt: Pick<AttemptRuntimeState, "status" | "lease">): boolean {
	return attempt.status === "queued" || (attempt.status === "suspended" && attempt.lease === undefined);
}

export function missingTrustedCriteria(result: WorkerResultContract, criterionIds: readonly string[]): string[] {
	const proven = new Set(
		result.evidence.flatMap((evidence) => (evidence.trusted && evidence.criterionId ? [evidence.criterionId] : [])),
	);
	return criterionIds.filter((criterionId) => !proven.has(criterionId));
}

/**
 * The origin the attempt's work carries: the third-party origin it admitted while running, else its dispatch's
 * origin. An admitted origin is recorded only on an attempt whose dispatch carries no third-party words.
 */
export function attemptTurnOrigin(
	attempt: Pick<AttemptRuntimeState, "dispatch" | "admittedTurnOrigin">,
): TurnOriginRecord | undefined {
	return attempt.admittedTurnOrigin ?? attempt.dispatch.turnOrigin;
}

/** The model the attempt runs on (`runningModel`, set when it moved off its contract's first binding), else that binding. */
export function attemptModelBinding(
	attempt: Pick<AttemptRuntimeState, "runningModel" | "dispatch">,
): OrchestrationModelBinding | undefined {
	return attempt.runningModel ?? attempt.dispatch.executionContract?.worker.modelBinding;
}

export type AttemptCancellationGuard =
	| { expectedLastOrdinal: number; unleasedOnly: true }
	| { expectedLastOrdinal: number; leaseId: string; fencingToken: number }
	| { transferCommandId: string };

/** The commit ordinal extends the exact observed cancellation precondition across the append lock. */
export function assertCancellationGuard(
	attempt: AttemptRuntimeState,
	ordinal: number,
	guard?: AttemptCancellationGuard,
): void {
	if (!guard) return;
	if ("leaseId" in guard) {
		if (
			!isLeasedOrRunningAttemptStatus(attempt.status) ||
			ordinal !== guard.expectedLastOrdinal ||
			attempt.lease?.leaseId !== guard.leaseId ||
			attempt.lease.fencingToken !== guard.fencingToken
		)
			throw new DurableTaskRuntimeError("Worker failure cancellation lease changed.");
	} else if ("unleasedOnly" in guard) {
		if (ordinal !== guard.expectedLastOrdinal || attempt.lease)
			throw new DurableTaskRuntimeError("Unleased cancellation evidence changed.");
	} else if (
		attempt.modelTransfer?.commandId !== guard.transferCommandId ||
		attempt.modelTransfer.status !== "requested" ||
		!attemptAwaitsDispatch(attempt)
	)
		throw new DurableTaskRuntimeError("The parked model transfer source changed.");
}
