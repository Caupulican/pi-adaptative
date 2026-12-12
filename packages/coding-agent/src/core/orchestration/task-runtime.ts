import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import { MAX_DATE_EPOCH_MS } from "../../kernel/utils/bounded-value.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import type { JsonObject } from "../autonomy/contracts.ts";
import { taskOutcomeId } from "../delegation/worker-outcome-codec.ts";
import type { Outcome, StoredOutcome } from "../delegation/worker-outcome-contract.ts";
import { HostEventRuntime, type HostEventRuntimeTransaction } from "../events/host-event-runtime.ts";
import { HOST_EVENT_RECORD_FIELDS } from "../events/host-event-state.ts";
import { carriedPlansFold } from "../plan/plan-carry.ts";
import type {
	PlanClosedPayload,
	PlanJoinSettledPayload,
	PlanNodeHeldPayload,
	PlanNodeReleasedPayload,
	PlanNodeSettledPayload,
} from "../plan/plan-codec.ts";
import { nextPlanJoinNumber, type PlanRecord, planReleaseKey } from "../plan/plan-graph.ts";
import type { PlanEventType } from "../plan/plan-reducer.ts";
import { boundedRedactedDiagnosticText } from "../security/secret-text.ts";
import type { AtomicFileLockOptions } from "../util/atomic-file.ts";
import { deepFreeze } from "../util/deep-freeze.ts";
import { createAgentIdentity } from "./agent-resume.ts";
import { approvalTargetId, pendingApprovalForTask } from "./approval-transitions.ts";
import { nextRetryStateFromValue } from "./attempt-retry-state.ts";
import { attemptUsageRecordedEvent, beginAttemptUsageGeneration } from "./attempt-usage-generations.ts";
import {
	type AgentBindingContract,
	type AgentIdentityContract,
	type AppendOrchestrationEventInput,
	type ApprovalOutcome,
	type ApprovalRequestContract,
	type ApprovalResolutionContract,
	type AttemptCheckpoint,
	type AttemptLease,
	type AttemptRetryState,
	type AttemptUsageSnapshot,
	type EvidenceContract,
	type ExecutionGrant,
	MAX_ORCHESTRATION_AGENT_BINDINGS,
	MAX_ORCHESTRATION_OBJECTIVE_EVIDENCE,
	MAX_ORCHESTRATION_OBJECTIVES,
	type ManagedLaneLifetime,
	type ObjectiveContract,
	type ObjectiveStatus,
	ORCHESTRATION_SCHEMA_VERSION,
	type OrchestrationActorKind,
	type OrchestrationDispatchRequest,
	type OrchestrationModelBinding,
	type TaskContract,
	toJsonObject,
	type WorkerResultContract,
} from "./contracts.ts";
import { assertObjectiveRouteOwner } from "./dispatch-request-fields.ts";
import type { OrchestrationEventStore } from "./event-store.ts";
import { OrchestrationConcurrencyError } from "./event-store-errors.ts";
import { type GoalObjectiveSource, goalObjectiveReconciliationEvent } from "./goal-objective-reconciliation.ts";
import { ModelTransferRuntime } from "./model-transfer-runtime.ts";
import { approvalNotificationId } from "./notification-eviction.ts";
import { assertEvidenceCriteriaRetained } from "./objective-criteria.ts";
import { objectiveEvidenceRecordEvent } from "./objective-evidence.ts";
import { objectiveEvidenceCounts } from "./objective-evidence-capacity.ts";
import { assertLifetimeHeadroom, describeObjectiveLimit } from "./retention.ts";
import { assertRetentionPruneAllowed } from "./retention-eligibility.ts";
import { RetentionPlanStaleError, type RetentionPrunedPayload, retentionPruneEventInput } from "./retention-event.ts";
import { parseInputRiskBudget } from "./risk-budget.ts";
import {
	approvalFromPayload,
	assertAcceptanceCriteria,
	assertApprovalOutcome,
	assertNotificationTarget,
	assertReferencedAcceptanceCriteriaRetained,
	checkpointSummary,
	dispatchIdentifier,
	dispatchIdentifierArray,
	executionGrantFromValue,
	prepareDispatch,
	taskFromValue,
	usageFromPayload,
	usageGenerationIdentityFromValue,
	validateTaskContractForState,
} from "./task-runtime-codecs.ts";
import {
	assertBoundedIdentifierList,
	assertRecordHasCapacity,
	projectionCapacity,
	requestedProjectionSlots,
} from "./task-runtime-projection.ts";
import { readTaskRuntimeProjection } from "./task-runtime-reader.ts";
import {
	agentForResumeRequest,
	applyOrchestrationEvent,
	assertAgentRetirementEligible,
	assertAttemptFinishTransition,
	assertAttemptGrantTransition,
	assertAttemptHeadroom,
	assertAttemptLeaseMatches,
	assertAttemptLeaseRenewalTransition,
	assertAttemptLeaseTransition,
	assertAttemptStartTransition,
	assertDispatchableTaskStatus,
	assertManagedLifetimeTransition,
	assertObjectiveStatusTransition,
	assertResumeEligibility,
	assertRetryBackoffElapsedAt,
	assertRunningAttemptLease,
	assertTaskFailureTransition,
	assertVerificationTransition,
	attemptDispatchReadiness,
	type ObjectiveCompletionPolicy,
	reduceOrchestrationEvent,
	requireAttemptFence,
	resumingAttempt,
	type VerificationTransitionInput,
} from "./task-runtime-reducer.ts";
import {
	type ApprovalRuntimeState,
	type AttemptCancellationGuard,
	type AttemptDispatchReadiness,
	type AttemptParentWriteBody,
	type AttemptRuntimeState,
	assertCancellationGuard,
	type CreateObjectiveInput,
	type CreateTaskInput,
	DurableTaskRuntimeError,
	isLeasedOrRunningAttemptStatus,
	type NotificationRuntimeState,
	type OrchestrationProjectionCapacity,
	type OrchestrationProjectionHeadroomRequest,
	type PreparedTaskAttempt,
	type RegisterAgentInput,
	requireAttempt,
	requireObjective,
	requireTask,
	type TaskEscalationRecord,
	type TaskRuntimeProjection,
	type TaskRuntimeState,
	terminalAttemptStatus,
	terminalTaskStatus,
} from "./task-runtime-state.ts";
import { assertVerificationDependenciesReady, taskAwaitsVerification } from "./verification-identity.ts";
import { assertWorkerReceiptAdmission } from "./worker-receipt-origin.ts";
import { type WorkerReceiptAcknowledgement, workerReceiptAcknowledgementFor } from "./worker-receipt-publication.ts";

export { validateTaskDependencyIds } from "./task-runtime-codecs.ts";
export {
	projectOrchestrationEvents,
	reduceOrchestrationEvent,
	resumingAttempt,
} from "./task-runtime-reducer.ts";
export {
	type ApprovalRuntimeState,
	type AttemptDispatchReadiness,
	type AttemptParentWrite,
	type AttemptParentWriteBody,
	type AttemptRuntimeState,
	type CreateObjectiveInput,
	type CreateTaskInput,
	DurableTaskRuntimeError,
	type NotificationRuntimeState,
	type ObjectiveRuntimeState,
	type OrchestrationProjectionCapacity,
	type OrchestrationProjectionHeadroomRequest,
	type OrchestrationProjectionSlotCounts,
	type PreparedTaskAttempt,
	type RegisterAgentInput,
	type TaskRuntimeProjection,
	type TaskRuntimeState,
} from "./task-runtime-state.ts";

export interface DurableTaskRuntimeOptions {
	store: OrchestrationEventStore;
	now?: () => number;
	createId?: () => string;
}

type AttemptUsageHandle = Pick<AttemptLease, "attemptId" | "leaseId" | "fencingToken">;

function usageGenerationIdentity({ leaseId, fencingToken }: AttemptUsageHandle) {
	return usageGenerationIdentityFromValue({ leaseId, fencingToken }, "usage generation");
}

function leaseDeadline(now: number, ttlMs: number): number {
	if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new DurableTaskRuntimeError("Lease TTL must be positive.");
	return now + Math.min(ttlMs, MAX_DATE_EPOCH_MS - now);
}

export class DurableTaskRuntime {
	readonly hostEvents: HostEventRuntime;
	readonly modelTransfers: ModelTransferRuntime;
	private readonly store: OrchestrationEventStore;
	private readonly now: () => number;
	private readonly createId: () => string;
	/** Immutable once adopted: every assignment deep-freezes it, so getSnapshot() shares it. */
	private state: TaskRuntimeProjection;
	private hostTransactionActive = false;

	constructor(options: DurableTaskRuntimeOptions) {
		this.store = options.store;
		this.now = options.now ?? (() => Date.now());
		this.createId = options.createId ?? randomUUID;
		this.state = deepFreeze(readTaskRuntimeProjection(this.store));
		this.compactCurrentProjection();
		this.modelTransfers = new ModelTransferRuntime({
			effectLockDirectory: this.store.rootDir,
			findIdempotentEvent: (key) => this.store.findIdempotentEvent(key),
			read: () => this.getSnapshot(),
			commit: (event, assertAdmission) => this.commit(event, undefined, assertAdmission),
			subscribe: (listener) => this.store.subscribe((event) => listener(event.aggregateId)),
		});
		this.hostEvents = new HostEventRuntime({
			parentSessionId: this.store.sessionId,
			read: () => this.getSnapshot(),
			transact: (operation) => this.transactHostEvents(operation),
			now: this.now,
			subscribe: (listener) => this.store.subscribe(() => listener()),
		});
	}

	/** The shared immutable projection. Its object identity is a valid memo key across appends. */
	getSnapshot(lockOptions?: Readonly<AtomicFileLockOptions>): TaskRuntimeProjection {
		this.refresh(lockOptions);
		return this.state;
	}

	/** Read-only retained-record counts and remaining lifetime slots for orchestration admission. */
	getProjectionCapacity(): OrchestrationProjectionCapacity {
		this.refresh();
		return projectionCapacity(this.state);
	}

	/**
	 * Preflight every record needed by a multi-event operation before its first append. Callers use
	 * this to reserve implementation and mandatory-verifier task/attempt pairs atomically.
	 */
	assertProjectionHeadroom(required: OrchestrationProjectionHeadroomRequest): OrchestrationProjectionCapacity {
		this.refresh();
		const capacity = projectionCapacity(this.state);
		for (const field of HOST_EVENT_RECORD_FIELDS) {
			const slots = requestedProjectionSlots(required[field], field);
			if (slots > capacity.headroom[field])
				throw new DurableTaskRuntimeError(`Orchestration ${field} lacks ${slots} required slots.`);
		}
		assertLifetimeHeadroom(this.state, capacity, required);
		return capacity;
	}

	/**
	 * Preflight the idempotent evidence batch for one objective before synchronizing any member.
	 * The objective may be absent when its creation is part of the same compound operation.
	 */
	assertObjectiveEvidenceHeadroom(objectiveId: string, evidenceIds: readonly string[]): number {
		this.refresh();
		assertBoundedIdentifierList(evidenceIds, MAX_ORCHESTRATION_OBJECTIVE_EVIDENCE, "Objective evidence ids");
		const objective = this.state.objectives[objectiveId];
		const existingIds = new Set(objective?.evidence.map((evidence) => evidence.evidenceId) ?? []);
		let required = 0;
		for (const evidenceId of evidenceIds) {
			if (!existingIds.has(evidenceId)) required += 1;
		}
		if (
			(objective ? objectiveEvidenceCounts(objectiveId, objective.evidence).independent : 0) + required >
			MAX_ORCHESTRATION_OBJECTIVE_EVIDENCE
		) {
			throw new DurableTaskRuntimeError(
				`Orchestration objective evidence limit (${MAX_ORCHESTRATION_OBJECTIVE_EVIDENCE}) lacks ${required} required slots.`,
			);
		}
		const capacity = projectionCapacity(this.state);
		if (required > capacity.headroom.evidence) {
			throw new DurableTaskRuntimeError(
				`Orchestration evidence limit (${capacity.limits.evidence}) lacks ${required} required slots.`,
			);
		}
		return required;
	}

	registerAgent(input: RegisterAgentInput): AgentBindingContract {
		this.refresh();
		const now = this.nowIso();
		let identity: AgentIdentityContract;
		try {
			identity = createAgentIdentity(input.agentId ?? `agent-${this.createId()}`, input.resumeContext);
		} catch (error) {
			throw new DurableTaskRuntimeError(error instanceof Error ? error.message : String(error));
		}
		const parentAgentId = input.parentAgentId?.trim();
		const parent = parentAgentId ? this.state.agents[parentAgentId] : undefined;
		if (parentAgentId && !parent) {
			throw new DurableTaskRuntimeError(`Unknown parent agent '${parentAgentId}'.`);
		}
		if (parent?.status === "retired") {
			throw new DurableTaskRuntimeError(`Parent agent '${parentAgentId}' is retired.`);
		}
		const depth = parent ? parent.depth + 1 : 0;
		if (!Number.isSafeInteger(depth)) {
			throw new DurableTaskRuntimeError("Agent lineage depth exceeds the durable numeric range.");
		}
		const agent: AgentBindingContract = {
			schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
			...identity,
			...(input.contextOrigin ? { contextOrigin: structuredClone(input.contextOrigin) } : {}),
			...(parent ? { parentAgentId: parent.agentId } : {}),
			rootAgentId: parent?.rootAgentId ?? identity.agentId,
			depth,
			role: input.role,
			status: "registered",
			createdAt: now,
			updatedAt: now,
		};
		if (this.state.agents[agent.agentId])
			throw new DurableTaskRuntimeError(`Agent '${agent.agentId}' already exists.`);
		assertRecordHasCapacity(this.state.agents, MAX_ORCHESTRATION_AGENT_BINDINGS, "agent binding");
		this.commit({
			type: "agent.registered",
			aggregateId: agent.agentId,
			actor: "runtime",
			idempotencyKey: `agent-registered:${agent.agentId}`,
			payload: toJsonObject({ agent }),
		});
		return structuredClone(agent);
	}

	/**
	 * Retire one idle persistent identity without deleting its binding, lineage, transcript pointers,
	 * or attempt history. A repeated call is inert and returns the durable retired binding.
	 */
	retireAgent(agentId: string): AgentBindingContract {
		this.refresh();
		const normalizedAgentId = dispatchIdentifier(agentId.trim(), "agentId");
		const agent = assertAgentRetirementEligible(this.state, normalizedAgentId);
		if (agent.status === "retired") return structuredClone(agent);
		this.commit({
			type: "agent.retired",
			aggregateId: normalizedAgentId,
			actor: "runtime",
			idempotencyKey: `agent-retired:${normalizedAgentId}`,
			payload: toJsonObject({ agentId: normalizedAgentId }),
		});
		return structuredClone(this.state.agents[normalizedAgentId]!);
	}

	createObjective(input: CreateObjectiveInput): ObjectiveContract {
		this.refresh();
		const riskBudget = parseInputRiskBudget(input.riskBudget, "objective.riskBudget");
		const now = this.nowIso();
		const objective: ObjectiveContract = {
			schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
			objectiveId: input.objectiveId ?? `objective-${this.createId()}`,
			title: input.title.trim(),
			description: input.description.trim(),
			status: "active",
			constraints: [...(input.constraints ?? [])],
			acceptanceCriteria: structuredClone(input.acceptanceCriteria ?? []),
			riskBudget,
			createdAt: now,
			updatedAt: now,
		};
		if (!objective.title || !objective.description)
			throw new DurableTaskRuntimeError("Objective title and description are required.");
		assertAcceptanceCriteria(objective.acceptanceCriteria);
		if (this.state.objectives[objective.objectiveId]) {
			throw new DurableTaskRuntimeError(`Objective '${objective.objectiveId}' already exists.`);
		}
		assertRecordHasCapacity(this.state.objectives, MAX_ORCHESTRATION_OBJECTIVES, "objective", () =>
			describeObjectiveLimit(this.state),
		);
		this.commit({
			type: "objective.created",
			aggregateId: objective.objectiveId,
			actor: "kernel",
			idempotencyKey: `objective-created:${objective.objectiveId}`,
			payload: toJsonObject({ objective }),
		});
		return structuredClone(objective);
	}

	/** Create or synchronize owner-authored objective metadata without disturbing lifecycle or task state. */
	ensureObjective(input: CreateObjectiveInput & { objectiveId: string }): ObjectiveContract {
		this.refresh();
		const current = this.state.objectives[input.objectiveId];
		if (!current) return this.createObjective(input);
		const riskBudget = parseInputRiskBudget(input.riskBudget, "objective.riskBudget");
		const acceptanceCriteria = structuredClone(input.acceptanceCriteria ?? []);
		assertAcceptanceCriteria(acceptanceCriteria);
		const nextFields = {
			title: input.title.trim(),
			description: input.description.trim(),
			constraints: [...(input.constraints ?? [])],
			acceptanceCriteria,
			riskBudget,
		};
		if (!nextFields.title || !nextFields.description) {
			throw new DurableTaskRuntimeError("Objective title and description are required.");
		}
		const currentFields = {
			title: current.objective.title,
			description: current.objective.description,
			constraints: current.objective.constraints,
			acceptanceCriteria: current.objective.acceptanceCriteria,
			riskBudget: current.objective.riskBudget,
		};
		if (isDeepStrictEqual(currentFields, nextFields)) return structuredClone(current.objective);

		assertReferencedAcceptanceCriteriaRetained(this.state.tasks, current, acceptanceCriteria);
		assertEvidenceCriteriaRetained(acceptanceCriteria, current.evidence);
		const objective: ObjectiveContract = {
			...current.objective,
			...nextFields,
			updatedAt: this.nowIso(),
		};
		this.commit({
			type: "objective.updated",
			aggregateId: objective.objectiveId,
			actor: "kernel",
			payload: toJsonObject({ objective }),
		});
		return structuredClone(objective);
	}

	recordObjectiveEvidence(objectiveId: string, evidence: EvidenceContract): EvidenceContract {
		const event = objectiveEvidenceRecordEvent(this.getSnapshot(), objectiveId, evidence);
		if (event) this.commit(event);
		return structuredClone(evidence);
	}

	/** Goal metadata and current coverage share one compare-and-append boundary. */
	synchronizeGoalObjective(
		input: CreateObjectiveInput & { objectiveId: string },
		evidence: readonly EvidenceContract[],
		source: GoalObjectiveSource,
	): void {
		this.refresh();
		const event = goalObjectiveReconciliationEvent(this.state, input, evidence, source, this.nowIso());
		if (event) this.commit(event);
	}

	createTask(input: CreateTaskInput): TaskContract {
		this.refresh();
		const task = this.buildTask(input);
		this.commit({
			type: "task.created",
			aggregateId: task.objectiveId,
			actor: "runtime",
			idempotencyKey: `task-created:${task.taskId}`,
			payload: toJsonObject({ task, ...(input.subscriptions ? { subscriptions: input.subscriptions } : {}) }),
		});
		return structuredClone(this.state.tasks[task.taskId]!.task);
	}

	/** Atomically create a new task and its first queued attempt in one durable transition. */
	prepareTaskAttempt(
		input: CreateTaskInput,
		dispatch: OrchestrationDispatchRequest,
		grantId?: string,
		expectedLastOrdinal?: number,
	): PreparedTaskAttempt {
		const attempt = this.enqueueAttempt(input, dispatch, grantId, expectedLastOrdinal);
		return { task: structuredClone(this.state.tasks[attempt.taskId]!.task), attempt };
	}

	queueAttempt(
		taskId: string,
		dispatch: OrchestrationDispatchRequest,
		grantId?: string,
		expectedLastOrdinal?: number,
	): AttemptRuntimeState {
		const attempt = this.enqueueAttempt(taskId, dispatch, grantId, expectedLastOrdinal);
		harnessLog.info("workers", "a worker attempt was queued", { taskId, attemptId: attempt.attemptId });
		return attempt;
	}

	private enqueueAttempt(
		target: string | CreateTaskInput,
		dispatch: OrchestrationDispatchRequest,
		grantId?: string,
		expectedLastOrdinal?: number,
	): AttemptRuntimeState {
		this.refresh(undefined, expectedLastOrdinal);
		const current =
			typeof target === "string"
				? requireTask(this.state, target)
				: { task: this.buildTask(target), attemptIds: [] };
		const { task } = current;
		const { taskId } = task;
		assertDispatchableTaskStatus(task);
		const pending = pendingApprovalForTask(this.state, task);
		if (pending)
			throw new DurableTaskRuntimeError(`Task '${taskId}' is awaiting approval '${pending.request.approvalId}'.`);
		const { normalized, payload } = prepareDispatch(dispatch, "dispatch");
		assertObjectiveRouteOwner(normalized.objectiveRouteOrigin, this.store.sessionId, task.objectiveId);
		assertAttemptHeadroom(this.state, current);
		const attemptId = `attempt-${this.createId()}`;
		const create = typeof target !== "string";
		this.commit(
			{
				type: create ? "task.attempt_prepared" : "attempt.queued",
				aggregateId: taskId,
				actor: "runtime",
				idempotencyKey: create ? `task-attempt-prepared:${taskId}:${attemptId}` : `attempt-queued:${attemptId}`,
				payload: toJsonObject({
					...(create ? { task } : {}),
					attemptId,
					taskId,
					dispatch: payload,
					...(create && target.subscriptions ? { subscriptions: target.subscriptions } : {}),
					...(grantId ? { grantId } : {}),
				}),
			},
			undefined,
			() => assertWorkerReceiptAdmission(dispatch.receiptOrigin),
		);
		return structuredClone(this.state.attempts[attemptId]!);
	}

	/** Read-only controller seam for deciding whether one durable queued or suspended attempt may run. */
	getAttemptDispatchReadiness(attemptId: string): AttemptDispatchReadiness {
		const attempt = this.refreshAttempt(attemptId);
		return structuredClone(attemptDispatchReadiness(this.state, attempt));
	}

	bindAttemptGrant(attemptId: string, grant: ExecutionGrant): AttemptRuntimeState {
		this.refresh();
		const normalizedGrant = executionGrantFromValue(grant, "grant");
		const attempt = assertAttemptGrantTransition(this.state, attemptId, attemptId, normalizedGrant);
		if (attempt.grantId === normalizedGrant.grantId) return structuredClone(attempt);
		this.commit({
			type: "attempt.grant_bound",
			aggregateId: attemptId,
			actor: "policy",
			idempotencyKey: `attempt-grant-bound:${attemptId}:${normalizedGrant.grantId}`,
			payload: toJsonObject({ attemptId, grant: normalizedGrant }),
		});
		return structuredClone(this.state.attempts[attemptId]!);
	}

	leaseAttempt(attemptId: string, ownerId: string, ttlMs: number, agentId?: string): AttemptLease {
		const attempt = this.refreshAttempt(attemptId);
		assertVerificationDependenciesReady(this.state, attempt);
		const lease = this.issueLease(attempt, ownerId, ttlMs);
		assertAttemptLeaseTransition(this.state, attemptId, lease, agentId, this.nowIso());
		this.commit({
			type: "attempt.leased",
			aggregateId: attemptId,
			actor: "runtime",
			idempotencyKey: `attempt-leased:${lease.leaseId}`,
			payload: toJsonObject({ lease, ...(agentId ? { agentId } : {}) }),
		});
		return structuredClone(lease);
	}

	startAttempt(attemptId: string, leaseId: string, fencingToken: number): AttemptRuntimeState {
		const attempt = this.refreshAttempt(attemptId);
		assertVerificationDependenciesReady(this.state, attempt);
		assertAttemptStartTransition(this.state, attemptId, attemptId, leaseId, fencingToken, this.nowIso());
		this.commit({
			type: "attempt.started",
			aggregateId: attemptId,
			actor: "worker",
			idempotencyKey: `attempt-started:${attemptId}:${fencingToken}`,
			payload: toJsonObject({ attemptId, leaseId, fencingToken }),
		});
		return structuredClone(this.state.attempts[attemptId]!);
	}

	renewAttemptLease(attemptId: string, leaseId: string, fencingToken: number, ttlMs: number): AttemptLease {
		const attempt = this.refreshLiveLease(attemptId, leaseId, fencingToken);
		const expiresAtMs = leaseDeadline(this.now(), ttlMs);
		if (expiresAtMs <= Date.parse(attempt.lease!.expiresAt)) return structuredClone(attempt.lease!);
		const expiresAt = new Date(expiresAtMs).toISOString();
		assertAttemptLeaseRenewalTransition(
			this.state,
			attemptId,
			attemptId,
			leaseId,
			fencingToken,
			expiresAt,
			this.nowIso(),
		);
		this.commit({
			type: "attempt.lease_renewed",
			aggregateId: attemptId,
			actor: "runtime",
			idempotencyKey: `attempt-lease-renewed:${leaseId}:${expiresAt}`,
			payload: toJsonObject({ attemptId, leaseId, fencingToken, expiresAt }),
		});
		return structuredClone(this.state.attempts[attemptId]!.lease!);
	}

	/**
	 * Record, under the attempt's live lease, that it runs on a model other than its contract's first
	 * binding (an ordered-fallback contract moved it after a quota failure).
	 */
	recordAttemptRunningModel(
		attemptId: string,
		leaseId: string,
		fencingToken: number,
		model: OrchestrationModelBinding,
	): void {
		this.recordLeaseUpdate(attemptId, leaseId, fencingToken, { model });
	}

	/**
	 * Record, under the attempt's live lease, that it admitted third-party words while running: a steer or follow-up
	 * whose sender carried them. The first such origin stays, and none is kept when the dispatch already carries one.
	 */
	recordAttemptThirdPartyWords(
		attemptId: string,
		leaseId: string,
		fencingToken: number,
		turnOrigin: TurnOriginRecord,
	): void {
		if (!turnOrigin.thirdParty) throw new DurableTaskRuntimeError("Only third-party words taint an attempt.");
		this.recordLeaseUpdate(attemptId, leaseId, fencingToken, { turnOrigin });
	}

	private recordLeaseUpdate(
		attemptId: string,
		leaseId: string,
		fencingToken: number,
		update: { model: OrchestrationModelBinding } | { turnOrigin: TurnOriginRecord },
	): void {
		const attempt = this.refreshLiveLease(attemptId, leaseId, fencingToken);
		if ("turnOrigin" in update && (attempt.admittedTurnOrigin || attempt.dispatch.turnOrigin?.thirdParty)) return;
		// The original replay format only recorded the fence. Recheck the live deadline at append under the lock.
		this.commit(
			{
				type: "model" in update ? "attempt.model_moved" : "attempt.third_party_admitted",
				aggregateId: attemptId,
				actor: "runtime",
				idempotencyKey:
					"model" in update
						? `attempt-model-moved:${leaseId}:${update.model.provider}/${update.model.modelId}`
						: `attempt-third-party-admitted:${leaseId}`,
				payload: toJsonObject({ attemptId, leaseId, fencingToken, ...update }),
			},
			undefined,
			(at) => assertAttemptLeaseMatches(attempt, leaseId, fencingToken, at),
		);
	}

	checkpointAttempt(args: {
		attemptId: string;
		leaseId: string;
		fencingToken: number;
		summary: string;
		artifactIds?: readonly string[];
		evidenceIds?: readonly string[];
		usage?: AttemptCheckpoint["usage"];
	}): AttemptCheckpoint {
		this.refresh();
		assertRunningAttemptLease(this.state, args.attemptId, args.leaseId, args.fencingToken, this.nowIso());
		const summary = checkpointSummary(args.summary, "checkpoint.summary");
		const artifactIds = dispatchIdentifierArray(args.artifactIds ?? [], "checkpoint.artifactIds");
		const evidenceIds = dispatchIdentifierArray(args.evidenceIds ?? [], "checkpoint.evidenceIds");
		const checkpoint: AttemptCheckpoint = {
			checkpointId: `checkpoint-${this.createId()}`,
			attemptId: args.attemptId,
			fencingToken: args.fencingToken,
			summary,
			artifactIds,
			evidenceIds,
			...(args.usage ? { usage: usageFromPayload(args.usage, "checkpoint.usage") } : {}),
			createdAt: this.nowIso(),
		};
		this.commit({
			type: "attempt.checkpointed",
			aggregateId: args.attemptId,
			actor: "worker",
			idempotencyKey: `attempt-checkpointed:${checkpoint.checkpointId}`,
			payload: toJsonObject({ checkpoint, leaseId: args.leaseId }),
		});
		return structuredClone(checkpoint);
	}

	/** Admit a usage generation before starting I/O; returns its immutable local-counter baseline. */
	beginAttemptUsage(handle: AttemptUsageHandle, recoveryBaseline?: AttemptUsageSnapshot): AttemptUsageSnapshot {
		this.refresh();
		const identity = usageGenerationIdentity(handle);
		const attempt = assertRunningAttemptLease(
			this.state,
			handle.attemptId,
			identity.leaseId,
			identity.fencingToken,
			this.nowIso(),
		);
		const baseline =
			recoveryBaseline === undefined ? undefined : usageFromPayload(recoveryBaseline, "usage baseline");
		const accounting = beginAttemptUsageGeneration(attempt.usageAccounting, identity, baseline);
		if (accounting !== attempt.usageAccounting) {
			this.commit({
				type: "attempt.usage_registered",
				aggregateId: handle.attemptId,
				actor: "runtime",
				idempotencyKey: `attempt-usage-registered:${handle.attemptId}:${identity.fencingToken}`,
				payload: toJsonObject({ attemptId: handle.attemptId, ...identity, ...(baseline ? { baseline } : {}) }),
			});
		}
		return structuredClone(
			this.state.attempts[handle.attemptId]!.usageAccounting!.generations[identity.leaseId].baseline,
		);
	}

	/**
	 * A registered generation may report received charges after its execution authority ends.
	 * `lockOptions` bounds every store-lock wait this report takes; a caller that owns its own later
	 * retry passes a single attempt, so contention fails fast instead of blocking the calling thread.
	 */
	recordAttemptUsage(
		handle: AttemptUsageHandle,
		usage: AttemptUsageSnapshot,
		lockOptions?: Readonly<AtomicFileLockOptions>,
		options?: { final?: boolean },
	): AttemptUsageSnapshot {
		const attempt = this.refreshAttempt(handle.attemptId, lockOptions);
		if (!attempt.usageAccounting) throw new DurableTaskRuntimeError("Usage generation is not registered.");
		const identity = usageGenerationIdentity(handle);
		const reported = usageFromPayload(usage, "usage report");
		const event = attemptUsageRecordedEvent(attempt.usageAccounting, handle.attemptId, identity, reported, options);
		if (event) this.commit(event, lockOptions);
		return structuredClone(this.state.attempts[handle.attemptId]!.usageAccounting!.total);
	}

	/** Parent delivery only; this never changes execution authority or completion notifications. */
	acknowledgeUsageReceipt(attemptId: string, receiptId: string): void {
		const attempt = this.refreshAttempt(attemptId);
		const receipt = dispatchIdentifier(receiptId, "usage receipt identity");
		if (!attempt.usageReceipts || !Object.hasOwn(attempt.usageReceipts, receipt)) return;
		this.commit({
			type: "attempt.usage_delivered",
			aggregateId: attemptId,
			actor: "runtime",
			idempotencyKey: `attempt-usage-delivered:${attemptId}:${receipt}`,
			payload: toJsonObject({ attemptId, receiptId: receipt }),
		});
	}

	acknowledgeWorkerReceipts(attemptId: string, input: WorkerReceiptAcknowledgement): void {
		const attempt = this.refreshAttempt(attemptId);
		const acknowledgement = workerReceiptAcknowledgementFor(this.state, attempt, input);
		if (attempt.receiptAcknowledgement) return;
		this.commit({
			type: "attempt.receipts_delivered",
			aggregateId: attemptId,
			actor: "runtime",
			idempotencyKey: `attempt-receipts-delivered:${attemptId}:${acknowledgement.receiptId}`,
			payload: toJsonObject({ attemptId, acknowledgement }),
		});
	}

	/** A host that does not own the parent transcript records the write; the parent imports it on open. */
	recordParentWrite(attemptId: string, writeId: string, body: AttemptParentWriteBody): void {
		this.refreshAttempt(attemptId);
		this.commit({
			type: "attempt.parent_write_recorded",
			aggregateId: attemptId,
			actor: "runtime",
			idempotencyKey: `attempt-parent-write-recorded:${attemptId}:${writeId}`,
			payload: toJsonObject({ attemptId, writeId, body }),
		});
	}

	/** Parent import only, after the imported entry is physically persisted in the parent transcript. */
	acknowledgeParentWrite(attemptId: string, writeId: string): void {
		const attempt = this.refreshAttempt(attemptId);
		if (!attempt.parentWrites || !Object.hasOwn(attempt.parentWrites, writeId)) return;
		this.commit({
			type: "attempt.parent_write_imported",
			aggregateId: attemptId,
			actor: "runtime",
			idempotencyKey: `attempt-parent-write-imported:${attemptId}:${writeId}`,
			payload: toJsonObject({ attemptId, writeId }),
		});
	}

	finishAttempt(result: WorkerResultContract): AttemptRuntimeState {
		this.refresh();
		assertAttemptFinishTransition(this.state, result.attemptId, result, this.nowIso());
		this.commit({
			type: "attempt.finished",
			aggregateId: result.attemptId,
			actor: "worker",
			idempotencyKey: `attempt-finished:${result.resultId}`,
			payload: toJsonObject({ result }),
		});
		return structuredClone(this.state.attempts[result.attemptId]!);
	}

	finishVerification(args: VerificationTransitionInput): TaskRuntimeState {
		this.refresh();
		const { subject, settled, reasonCode } = assertVerificationTransition(this.state, args.taskId, args);
		if (settled) return structuredClone(subject);
		this.commit({
			type: "task.verification_finished",
			aggregateId: args.taskId,
			actor: "runtime",
			idempotencyKey: `task-verification-finished:${args.taskId}:${args.verifierAttemptId}`,
			payload: toJsonObject({ ...args, reasonCode }),
		});
		return structuredClone(this.state.tasks[args.taskId]!);
	}

	/**
	 * Record a task's next outcome. `build` runs against the freshest projection with the generation and outcome id the
	 * reducer requires; it returns undefined when nothing changed, and then nothing is written.
	 */
	recordTaskOutcome(
		taskId: string,
		build: (next: {
			snapshot: TaskRuntimeProjection;
			generation: number;
			outcomeId: string;
			previous?: StoredOutcome;
		}) => Outcome | undefined,
	): Outcome | undefined {
		this.refresh();
		const task = requireTask(this.state, taskId);
		const generation = (task.outcome?.generation ?? 0) + 1;
		const outcome = build({
			snapshot: this.state,
			generation,
			outcomeId: taskOutcomeId(taskId, generation),
			...(task.outcome ? { previous: task.outcome } : {}),
		});
		if (!outcome) return undefined;
		this.commit({
			type: "task.outcome_recorded",
			aggregateId: taskId,
			actor: "runtime",
			idempotencyKey: `task-outcome-recorded:${generation}:${sha256Hex(taskId)}`,
			payload: toJsonObject({ outcome }),
		});
		return outcome;
	}

	/**
	 * Record that an escalation rung of `sourceTaskId`'s outcome was placed. Keyed `escalation:<outcomeId>:r<rung>`, so a
	 * replay or a second call for the same rung writes nothing and the work is never placed twice from one record.
	 */
	recordEscalationScheduled(sourceTaskId: string, record: TaskEscalationRecord): TaskRuntimeState {
		this.refresh();
		requireTask(this.state, sourceTaskId);
		this.commit({
			type: "task.escalation_scheduled",
			aggregateId: sourceTaskId,
			actor: "runtime",
			idempotencyKey: `escalation:${record.outcomeId}:r${record.rung}`,
			payload: toJsonObject({ record }),
		});
		return structuredClone(this.state.tasks[sourceTaskId]!);
	}

	/** Records one plan version; replaying the same version is inert. */
	recordPlan(record: PlanRecord): void {
		this.commitPlanEvent("plan.recorded", record.planId, `plan:${record.planId}:v${record.version}`, { record });
	}

	/** Binds a step's spec version to the task that runs it; one release per spec version. */
	releasePlanNode(payload: PlanNodeReleasedPayload): void {
		const key = planReleaseKey(payload.planId, payload.nodeId, payload.version);
		this.commitPlanEvent("plan.node_released", payload.planId, key, payload);
	}

	settlePlanNode(payload: PlanNodeSettledPayload): void {
		this.commitStepEvent("plan.node_settled", payload, `settled:${payload.generation}`);
	}

	holdPlanNode(payload: PlanNodeHeldPayload): void {
		this.commitStepEvent("plan.node_held", payload, `held:${payload.reason}:${payload.generation}`);
	}

	/** Settles a join; its sequence number is the join's next settlement under the step's spec version. */
	settlePlanJoin(payload: PlanJoinSettledPayload): void {
		this.commitStepEvent("plan.join_settled", payload, "join");
	}

	/** Bind the step version and join number to the same projection whose ordinal fences the append. */
	private commitStepEvent(type: PlanEventType, payload: { planId: string; nodeId: string }, event: string): void {
		const { planId, nodeId } = payload;
		this.commitPlanEvent(
			type,
			planId,
			() => {
				const node = this.state.plans[planId]?.nodes[nodeId];
				const suffix = event === "join" ? `join:${nextPlanJoinNumber(node)}` : event;
				return `${planReleaseKey(planId, nodeId, node?.since ?? 0)}:${suffix}`;
			},
			payload,
		);
	}

	closePlan(payload: PlanClosedPayload): void {
		this.commitPlanEvent("plan.closed", payload.planId, `plan:${payload.planId}:closed`, payload);
	}

	/**
	 * Cancels a task no attempt is running (a superseded or cancelled plan step that was created but never leased).
	 * Returns false when the task is already terminal; a task with an active attempt is cancelled through its attempt.
	 */
	cancelTask(taskId: string, reasonCode: string): boolean {
		this.refresh();
		const task = requireTask(this.state, taskId);
		if (terminalTaskStatus(task.task.status)) return false;
		this.commit({
			type: "task.cancelled",
			aggregateId: taskId,
			actor: "runtime",
			idempotencyKey: `task:${taskId}:cancelled`,
			payload: toJsonObject({ taskId, reasonCode: dispatchIdentifier(reasonCode.trim(), "reasonCode") }),
		});
		return true;
	}

	private commitPlanEvent(type: PlanEventType, planId: string, key: string | (() => string), payload: object): void {
		this.refresh();
		const idempotencyKey = typeof key === "string" ? key : key();
		this.commit({ type, aggregateId: planId, actor: "runtime", idempotencyKey, payload: toJsonObject(payload) });
	}

	/**
	 * Record the observed lifetime of the external process behind one managed-process attempt. This
	 * never touches the attempt's result, usage, notifications or task status: an already terminal
	 * turn keeps everything it reported, and only the process's retained/retired state changes.
	 */
	recordManagedLifetime(
		attemptId: string,
		input: { logicalLaneId: string; dispatchSequence: number; lifetime: ManagedLaneLifetime },
	): AttemptRuntimeState {
		this.refresh();
		const attempt = assertManagedLifetimeTransition(this.state, attemptId, input);
		if (attempt.managedLifetime !== input.lifetime) {
			this.commit({
				type: "managed.lifecycle",
				aggregateId: attemptId,
				actor: "runtime",
				idempotencyKey: `managed-lifetime:${attemptId}:${input.dispatchSequence}:${input.lifetime}`,
				payload: toJsonObject({
					attemptId,
					logicalLaneId: input.logicalLaneId,
					dispatchSequence: input.dispatchSequence,
					lifetime: input.lifetime,
				}),
			});
		}
		return structuredClone(this.state.attempts[attemptId]!);
	}

	cancelAttempt(
		attemptId: string,
		reasonCode: string,
		guard?: AttemptCancellationGuard,
		reasonDetail?: string,
	): AttemptRuntimeState {
		const attempt = this.refreshAttempt(attemptId);
		assertCancellationGuard(attempt, this.state.lastOrdinal, guard);
		if (terminalAttemptStatus(attempt.status)) return structuredClone(attempt);
		const reason = dispatchIdentifier(reasonCode.trim(), "Cancellation reason");
		const detail = reasonDetail ? boundedRedactedDiagnosticText(reasonDetail) : undefined;
		this.commit({
			type: "attempt.cancelled",
			aggregateId: attemptId,
			actor: "runtime",
			idempotencyKey: `attempt-cancelled:${attemptId}`,
			payload: toJsonObject({
				attemptId,
				reasonCode: reason,
				...(detail ? { reasonDetail: detail } : {}),
			}),
		});
		harnessLog.info("workers", "a worker attempt was cancelled", {
			taskId: attempt.taskId,
			attemptId,
			reasonCode: reason,
		});
		return structuredClone(this.state.attempts[attemptId]!);
	}

	/**
	 * The only runtime suspension transition. Callers must present the exact current owner and lease
	 * fence; liveness/restart policy stays outside this deterministic runtime.
	 */
	suspendBoundAttempt(args: {
		attemptId: string;
		ownerId: string;
		leaseId: string;
		fencingToken: number;
		reasonCode: string;
		retry?: AttemptRetryState;
	}): AttemptRuntimeState {
		const attempt = this.refreshAttempt(args.attemptId);
		if (!attempt.agentId || !attempt.lease || !isLeasedOrRunningAttemptStatus(attempt.status))
			throw new DurableTaskRuntimeError(`Attempt '${args.attemptId}' is not a live agent-bound attempt.`);
		if (attempt.lease.ownerId !== args.ownerId) {
			throw new DurableTaskRuntimeError(`Attempt '${args.attemptId}' is not owned by '${args.ownerId}'.`);
		}
		requireAttemptFence(attempt, args.leaseId, args.fencingToken);
		const reason = dispatchIdentifier(args.reasonCode.trim(), "Suspension reason");
		const retry = args.retry ? nextRetryStateFromValue(args.retry, attempt.retry, args.attemptId) : undefined;
		if (retry && Date.parse(retry.notBefore) <= this.now()) {
			throw new DurableTaskRuntimeError("Retry not-before deadline must be in the future.");
		}
		this.commit({
			type: "attempt.suspended",
			aggregateId: args.attemptId,
			actor: "runtime",
			idempotencyKey: `attempt-suspended:${args.attemptId}:${args.leaseId}:${args.fencingToken}`,
			payload: toJsonObject({
				attemptId: args.attemptId,
				leaseId: args.leaseId,
				fencingToken: args.fencingToken,
				reasonCode: reason,
				...(retry ? { retry } : {}),
			}),
		});
		return structuredClone(this.state.attempts[args.attemptId]!);
	}

	failTask(taskId: string, reason: string): TaskContract {
		this.refresh();
		const task = requireTask(this.state, taskId);
		if (terminalTaskStatus(task.task.status)) return structuredClone(task.task);
		const { reasonCode } = assertTaskFailureTransition(this.state, taskId, taskId, reason);
		this.commit({
			type: "task.failed",
			aggregateId: taskId,
			actor: "runtime",
			idempotencyKey: `task-failed:${taskId}:${reasonCode}`,
			payload: toJsonObject({ taskId, reasonCode }),
		});
		harnessLog.warn("workers", "an orchestration task failed", { taskId, reasonCode });
		return structuredClone(this.state.tasks[taskId]!.task);
	}

	/**
	 * Recover unbound in-process work whose owner is gone. A completion has no resumable model transcript, so its old
	 * lease is fenced and the task becomes dispatchable for a fresh attempt. The attempt's owner is its lease holder:
	 * the lease is fenced only when `isOwnerGone` proves that holder gone or the lease expired unrenewed, so another
	 * live process sharing this ledger never loses a running completion. Agent-bound attempts are intentionally
	 * excluded: those must wake the same logical agent.
	 */
	recoverInterruptedUnboundAttempts(
		shouldRecover: (attempt: AttemptRuntimeState) => boolean,
		isOwnerGone: (ownerId: string) => boolean,
	): string[] {
		this.refresh();
		const now = this.now();
		const recovered: string[] = [];
		for (const attempt of Object.values(this.state.attempts)) {
			if (
				!isLeasedOrRunningAttemptStatus(attempt.status) ||
				attempt.agentId ||
				!shouldRecover(attempt) ||
				(attempt.lease && Date.parse(attempt.lease.expiresAt) > now && !isOwnerGone(attempt.lease.ownerId))
			) {
				continue;
			}
			this.commit({
				type: "attempt.lease_expired",
				aggregateId: attempt.attemptId,
				actor: "runtime",
				idempotencyKey: `attempt-process-interrupted:${attempt.attemptId}:${attempt.lease?.leaseId ?? "none"}`,
				payload: toJsonObject({
					attemptId: attempt.attemptId,
					...(attempt.lease ? { leaseId: attempt.lease.leaseId, fencingToken: attempt.lease.fencingToken } : {}),
					reasonCode: "worker_process_interrupted",
				}),
			});
			recovered.push(attempt.attemptId);
		}
		if (recovered.length > 0)
			harnessLog.warn("workers", "worker attempts interrupted by a dead owner were expired for recovery", {
				count: recovered.length,
			});
		return recovered;
	}

	requestAgentResume(agentId: string, attemptId: string): AgentBindingContract {
		this.refresh();
		const agent = agentForResumeRequest(this.state, agentId, attemptId, this.now);
		if (agent.status === "resuming") return structuredClone(agent);
		this.commit({
			type: "agent.resume_requested",
			aggregateId: agentId,
			actor: "runtime",
			idempotencyKey: `agent-resume-requested:${agentId}:${this.state.lastOrdinal}`,
			payload: toJsonObject({ agentId, attemptId }),
		});
		return structuredClone(this.state.agents[agentId]!);
	}

	/** Read-only guard used before changing agent state; resumeAttempt repeats it authoritatively. */
	assertAttemptReadyForResume(attemptId: string): void {
		const attempt = this.refreshAttempt(attemptId);
		assertVerificationDependenciesReady(this.state, attempt);
		assertRetryBackoffElapsedAt(attempt, this.now());
	}

	resumeAttempt(attemptId: string, agentId: string, ttlMs: number, ownerId = agentId): AttemptLease {
		this.refresh();
		const { attempt } = resumingAttempt(this.state, attemptId, agentId);
		assertResumeEligibility(this.state, attempt, this.now());
		assertVerificationDependenciesReady(this.state, attempt);
		const lease = this.issueLease(attempt, ownerId, ttlMs);
		this.commit({
			type: "attempt.resumed",
			aggregateId: attemptId,
			actor: "runtime",
			idempotencyKey: `attempt-resumed:${lease.leaseId}`,
			payload: toJsonObject({ agentId, lease }),
		});
		return structuredClone(lease);
	}

	pauseObjective(objectiveId: string, actor: OrchestrationActorKind = "human"): void {
		this.transitionObjective(objectiveId, "objective.paused", "paused", {}, actor);
	}

	resumeObjective(objectiveId: string): void {
		this.transitionObjective(objectiveId, "objective.resumed", "active");
	}

	cancelObjective(objectiveId: string): void {
		this.transitionObjective(objectiveId, "objective.cancelled", "cancelled");
	}

	completeObjective(objectiveId: string): void {
		this.transitionObjective(objectiveId, "objective.completed", "completed", {
			completionPolicy: "task_evidence",
		});
	}

	completeObjectiveFromOwner(objectiveId: string, acceptanceOverride: boolean): void {
		this.transitionObjective(objectiveId, "objective.completed", "completed", {
			completionPolicy: acceptanceOverride ? "owner_override" : "owner_evidence",
		});
	}

	requestApproval(approval: ApprovalRequestContract): ApprovalRuntimeState {
		this.refresh();
		const normalized = approvalFromPayload(toJsonObject({ approval }));
		const existing = this.state.approvals[normalized.approvalId];
		if (existing) {
			if (!isDeepStrictEqual(existing.request, normalized)) {
				throw new DurableTaskRuntimeError(`Approval id '${normalized.approvalId}' has conflicting content.`);
			}
			return structuredClone(existing);
		}
		this.commit({
			type: "approval.requested",
			aggregateId: approvalTargetId(normalized),
			actor: "policy",
			idempotencyKey: approvalNotificationId(normalized.approvalId),
			payload: toJsonObject({ approval: normalized }),
		});
		return structuredClone(this.state.approvals[normalized.approvalId]!);
	}

	resolveApproval(approvalId: string, outcome: ApprovalOutcome, reasonCode: string): ApprovalRuntimeState {
		this.refresh();
		const approval = this.state.approvals[approvalId];
		if (!approval) throw new DurableTaskRuntimeError(`Unknown approval '${approvalId}'.`);
		if (approval.status !== "pending") {
			if (approval.status === outcome) return structuredClone(approval);
			throw new DurableTaskRuntimeError(`Approval '${approvalId}' was already ${approval.status}.`);
		}
		assertApprovalOutcome(outcome);
		const reason = reasonCode.trim();
		if (!reason) throw new DurableTaskRuntimeError("Approval resolution reason is required.");
		const resolution: ApprovalResolutionContract = {
			schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
			approvalId,
			outcome,
			reasonCode: reason,
			resolvedAt: this.nowIso(),
		};
		this.commit({
			type: "approval.resolved",
			aggregateId: approvalTargetId(approval.request),
			actor: "human",
			idempotencyKey: `approval-resolved:${approvalId}`,
			payload: toJsonObject({ resolution }),
		});
		return structuredClone(this.state.approvals[approvalId]!);
	}

	enqueueNotification(args: {
		notificationId?: string;
		objectiveId: string;
		attemptId?: string;
		message: string;
	}): NotificationRuntimeState {
		this.refresh();
		assertNotificationTarget(this.state, args.objectiveId, args.attemptId);
		const notificationId = args.notificationId ?? `notification-${this.createId()}`;
		const existing = this.state.notifications[notificationId];
		if (existing) {
			if (
				existing.objectiveId !== args.objectiveId ||
				existing.attemptId !== args.attemptId ||
				existing.message !== args.message
			) {
				throw new DurableTaskRuntimeError(`Notification id '${notificationId}' has conflicting content.`);
			}
			return structuredClone(existing);
		}
		this.commit({
			type: "notification.enqueued",
			aggregateId: args.objectiveId,
			actor: "runtime",
			idempotencyKey: `notification-enqueued:${notificationId}`,
			payload: toJsonObject({ ...args, notificationId }),
		});
		return structuredClone(this.state.notifications[notificationId]!);
	}

	markNotificationDelivered(notificationId: string): NotificationRuntimeState {
		this.refresh();
		const notification = this.state.notifications[notificationId];
		if (!notification) throw new DurableTaskRuntimeError(`Unknown notification '${notificationId}'.`);
		if (notification.status === "delivered") return structuredClone(notification);
		this.commit({
			type: "notification.delivered",
			aggregateId: notification.objectiveId,
			actor: "runtime",
			idempotencyKey: `notification-delivered:${notificationId}`,
			payload: toJsonObject({ notificationId }),
		});
		return structuredClone(this.state.notifications[notificationId]!);
	}

	private buildTask(input: CreateTaskInput): TaskContract {
		if (input.verificationOfTaskId && !input.verificationOfAttemptId) {
			throw new DurableTaskRuntimeError("A new verifier requires an exact subject attempt.");
		}
		const riskBudget = parseInputRiskBudget(input.riskBudget, "task.riskBudget");
		const objectiveState = requireObjective(this.state, input.objectiveId);
		if (objectiveState.objective.status !== "active") {
			throw new DurableTaskRuntimeError(`Objective '${input.objectiveId}' is not active.`);
		}
		const dependsOn = input.dependsOn ?? [];
		const acceptanceCriterionIds = [...new Set(input.acceptanceCriterionIds ?? [])];
		const now = this.nowIso();
		const task = taskFromValue(
			{
				schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
				taskId: input.taskId ?? `task-${this.createId()}`,
				objectiveId: input.objectiveId,
				title: input.title.trim(),
				description: input.description.trim(),
				role: input.role,
				status: dependsOn.length === 0 ? "ready" : "pending",
				dependsOn,
				requiredCapabilities: [...new Set(input.requiredCapabilities ?? [])],
				acceptanceCriterionIds,
				...(input.verificationOfTaskId ? { verificationOfTaskId: input.verificationOfTaskId } : {}),
				...(input.verificationOfAttemptId ? { verificationOfAttemptId: input.verificationOfAttemptId } : {}),
				riskBudget,
				createdAt: now,
				updatedAt: now,
			},
			"task",
		);
		validateTaskContractForState(this.state, task);
		return task;
	}

	private transitionObjective(
		objectiveId: string,
		type: "objective.paused" | "objective.resumed" | "objective.cancelled" | "objective.completed",
		target: ObjectiveStatus,
		payload: JsonObject = {},
		actor: OrchestrationActorKind = "human",
	): void {
		this.refresh();
		const objective = requireObjective(this.state, objectiveId);
		if (target === "completed" && payload.completionPolicy === "task_evidence") {
			const pending = objective.taskIds.filter((taskId) => taskAwaitsVerification(this.state, taskId));
			if (pending.length > 0) {
				throw new DurableTaskRuntimeError(
					`Objective '${objectiveId}' awaits task verification: ${pending.join(", ")}.`,
				);
			}
		}
		if (objective.objective.status === target) return;
		assertObjectiveStatusTransition(
			this.state,
			objectiveId,
			target,
			type === "objective.completed"
				? (payload.completionPolicy as ObjectiveCompletionPolicy | undefined)
				: undefined,
		);
		this.commit({
			type,
			aggregateId: objectiveId,
			actor,
			idempotencyKey: `${type}:${objectiveId}:${this.state.lastOrdinal}`,
			payload,
		});
	}

	private refreshAttempt(attemptId: string, lockOptions?: Readonly<AtomicFileLockOptions>): AttemptRuntimeState {
		this.refresh(lockOptions);
		return requireAttempt(this.state, attemptId);
	}

	private issueLease(attempt: AttemptRuntimeState, ownerId: string, ttlMs: number): AttemptLease {
		const issuedAtMs = this.now();
		const expiresAtMs = leaseDeadline(issuedAtMs, ttlMs);
		return {
			leaseId: `lease-${this.createId()}`,
			attemptId: attempt.attemptId,
			ownerId,
			fencingToken: (attempt.lease?.fencingToken ?? 0) + 1,
			issuedAt: new Date(issuedAtMs).toISOString(),
			expiresAt: new Date(expiresAtMs).toISOString(),
		};
	}

	private refreshLiveLease(attemptId: string, leaseId: string, fencingToken: number): AttemptRuntimeState {
		const attempt = this.refreshAttempt(attemptId);
		assertAttemptLeaseMatches(attempt, leaseId, fencingToken, this.now());
		if (!isLeasedOrRunningAttemptStatus(attempt.status))
			throw new DurableTaskRuntimeError(`Attempt '${attemptId}' has no live lease in '${attempt.status}'.`);
		return attempt;
	}

	/** Commits one retention prune planned at `plannedAtOrdinal`, then folds the tail into a snapshot (retention-pass.ts). */
	commitRetentionPrune(payload: RetentionPrunedPayload, plannedAtOrdinal: number): void {
		this.refresh();
		if (this.state.lastOrdinal !== plannedAtOrdinal) {
			throw new RetentionPlanStaleError(plannedAtOrdinal, this.state.lastOrdinal);
		}
		// The planner's rules are judged here, on the state the guard just proved current. Replay applies the logged prune
		// with the structural checks only, so a rule added later cannot refuse a prune that was already committed.
		assertRetentionPruneAllowed(this.state, payload, new Date(this.now()).toISOString());
		this.commit(retentionPruneEventInput(payload));
		this.compactCurrentProjection(undefined, true);
	}

	private refresh(lockOptions?: Readonly<AtomicFileLockOptions>, expectedLastOrdinal?: number): void {
		if (this.hostTransactionActive)
			throw new DurableTaskRuntimeError("Cannot refresh or re-enter a borrowed host event transaction.");
		this.state = deepFreeze(readTaskRuntimeProjection(this.store, this.state));
		if (expectedLastOrdinal !== undefined && expectedLastOrdinal !== this.state.lastOrdinal)
			throw new OrchestrationConcurrencyError(expectedLastOrdinal, this.state.lastOrdinal);
		this.compactCurrentProjection(lockOptions);
	}

	private commit(
		input: AppendOrchestrationEventInput,
		lockOptions?: Readonly<AtomicFileLockOptions>,
		assertAdmission?: (occurredAt: string) => void,
	): void {
		this.compactCurrentProjection(lockOptions);
		let admittedProjection: TaskRuntimeProjection | undefined;
		const event = this.store.append(input, {
			expectedLastOrdinal: this.state.lastOrdinal,
			validateBeforeCommit: (candidate) => {
				if (candidate.ordinal > this.state.lastOrdinal) {
					assertAdmission?.(candidate.occurredAt);
					admittedProjection = applyOrchestrationEvent(this.state, candidate, "admission");
				}
			},
			...(lockOptions ? { lockOptions } : {}),
		});
		if (admittedProjection) {
			this.state = deepFreeze(admittedProjection);
			return;
		}
		// Adopt the stored suffix before reducing a returned event, so a replay cannot skip ordinals.
		if (event.ordinal > this.state.lastOrdinal) this.refresh(lockOptions);
		if (event.ordinal > this.state.lastOrdinal) this.state = deepFreeze(reduceOrchestrationEvent(this.state, event));
	}

	private compactCurrentProjection(lockOptions?: Readonly<AtomicFileLockOptions>, force = false): void {
		if (this.state.lastOrdinal > 0)
			this.store.compactIfNeeded(this.state.lastOrdinal, carriedPlansFold(this.state), lockOptions, force);
	}

	private transactHostEvents<T>(operation: (transaction: HostEventRuntimeTransaction) => T): T {
		this.refresh();
		return this.store.transact(this.state.lastOrdinal, (transaction) => {
			this.hostTransactionActive = true;
			let active = true;
			const runtime = this;
			try {
				return operation({
					get snapshot() {
						if (!active) throw new DurableTaskRuntimeError("Host event transaction capability expired.");
						return runtime.state;
					},
					commit: (input) => {
						if (!active) throw new DurableTaskRuntimeError("Host event transaction capability expired.");
						let next: TaskRuntimeProjection | undefined;
						transaction.append(input, {
							expectedLastOrdinal: this.state.lastOrdinal,
							validateBeforeCommit: (candidate) => {
								next = applyOrchestrationEvent(this.state, candidate, "admission");
							},
						});
						if (next) this.state = deepFreeze(next);
					},
				});
			} finally {
				active = false;
				this.hostTransactionActive = false;
			}
		});
	}

	private nowIso(): string {
		return new Date(this.now()).toISOString();
	}
}
