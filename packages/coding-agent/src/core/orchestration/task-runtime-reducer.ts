import { isDeepStrictEqual } from "node:util";
import { isPositiveSafeInteger } from "../../kernel/utils/value-guards.ts";
import type { JsonObject } from "../autonomy/contracts.ts";
import {
	storedOutcomeFromValue,
	taskEscalationRecordFromValue,
	taskOutcomeId,
} from "../delegation/worker-outcome-codec.ts";
import { isOutcomeFromNewerBuild } from "../delegation/worker-outcome-contract.ts";
import { parseHostEventSubscriptions } from "../events/host-event-contract.ts";
import { applyHostEvent, replaceHostEventSubscriptions } from "../events/host-event-reducer.ts";
import { reducePlanEvent } from "../plan/plan-reducer.ts";
import { assertAgentHasNoLiveDescendant } from "./agent-retirement-lineage.ts";
import {
	assertApprovalRequestTransition,
	assertApprovalResolutionTransition,
	assertAttemptApprovals,
} from "./approval-transitions.ts";
import { assertAttemptAgentBinding, nativeAgentIdForAttempt } from "./attempt-agent-identity.ts";
import { latestAgentAttemptByDurableOrder, selectedTaskAttempt } from "./attempt-ordering.ts";
import { nextRetryStateFromValue } from "./attempt-retry-state.ts";
import { projectAttemptUsageEvent } from "./attempt-usage-generations.ts";
import {
	type AgentBindingContract,
	type AttemptCheckpoint,
	type AttemptLease,
	type ExecutionGrant,
	MAX_ORCHESTRATION_AGENT_BINDINGS,
	MAX_ORCHESTRATION_APPROVALS,
	MAX_ORCHESTRATION_ATTEMPT_PARENT_WRITES,
	MAX_ORCHESTRATION_ATTEMPTS,
	MAX_ORCHESTRATION_CHECKPOINTS,
	MAX_ORCHESTRATION_OBJECTIVES,
	type ManagedLaneLifetime,
	type ObjectiveContract,
	type ObjectiveStatus,
	ORCHESTRATION_SCHEMA_VERSION,
	type OrchestrationEvent,
	type OrchestrationTaskStatus,
	type TaskContract,
	WORKER_RESULT_STATUSES,
	type WorkerResultContract,
} from "./contracts.ts";
import { assertGoalReconciliationTime, reduceGoalObjectiveReconciliation } from "./goal-objective-reconciliation.ts";
import {
	assertModelTransferAllowsNewAgentTurn,
	assertModelTransferDispatch,
	isModelTransferInterrupted,
	isRefusedModelTransferSuccessor,
	type ModelTransferRecord,
	modelTransferIsPending,
	pendingModelTransferForTask,
} from "./model-transfer.ts";
import { applyModelTransferEvent } from "./model-transfer-events.ts";
import { carryPendingModelTransferSources } from "./model-transfer-pending-index.ts";
import { approvalNotificationId, enqueuePendingNotification } from "./notification-eviction.ts";
import { objectiveNeedsCorrectedOutcome, provenObjectiveCriterionIds } from "./objective-criteria.ts";
import { reduceObjectiveEvidence } from "./objective-evidence.ts";
import { applyRetentionEvent, describeAttemptLimit, describeObjectiveLimit } from "./retention.ts";
import { assertTaskAttemptBudgetForState } from "./risk-budget.ts";
import {
	admittedTurnOriginFromValue,
	agentFromPayload,
	approvalFromPayload,
	approvalResolutionFromPayload,
	assertDispatchMatchesTask,
	assertNotificationTarget,
	assertReferencedAcceptanceCriteriaRetained,
	attemptParentWriteBodyFromValue,
	cancellationDetail,
	checkpointFromPayload,
	dispatchFromValue,
	dispatchIdentifier,
	executionGrantFromValue,
	grantTargetsAttempt,
	leaseFromPayload,
	managedLaneLifetimeFromValue,
	number,
	objectiveFromPayload,
	resultFromPayload,
	runningModelFromValue,
	string,
	taskFromPayload,
	usageFromPayload,
	usageGenerationIdentityFromValue,
	validateTaskContractForState,
	verificationFromValue,
} from "./task-runtime-codecs.ts";
import {
	assertIdentifierListHasCapacity,
	assertProjectionWithinLimits,
	assertRecordHasCapacity,
	emptyProjection,
	exactRecord,
	ProjectionByteTracker,
} from "./task-runtime-projection.ts";
import {
	ACTIVE_WORKER_ATTEMPT_STATUSES,
	type AttemptDispatchReadiness,
	type AttemptParentWrite,
	type AttemptRuntimeState,
	attemptAwaitsDispatch,
	DurableTaskRuntimeError,
	isLeasedOrRunningAttemptStatus,
	MAX_TASK_ESCALATIONS,
	missingTrustedCriteria,
	NONTERMINAL_WORKER_ATTEMPT_STATUSES,
	type ObjectiveRuntimeState,
	requireAttempt,
	requireObjective,
	requireTask,
	type TaskRuntimeProjection,
	type TaskRuntimeState,
	terminalAttemptStatus,
	terminalTaskStatus,
	type VerificationRecord,
} from "./task-runtime-state.ts";
import {
	assertVerificationRecord,
	attemptVerification,
	taskAwaitsVerification,
	taskStatusWithVerification,
	verificationSubjectAttempt,
} from "./verification-identity.ts";
import { workerReceiptAcknowledgementFor } from "./worker-receipt-publication.ts";

function updateObjectiveStatus(
	state: TaskRuntimeProjection,
	objectiveId: string,
	status: ObjectiveStatus,
	at: string,
): void {
	const current = requireObjective(state, objectiveId);
	(state.objectives as Record<string, ObjectiveRuntimeState>)[objectiveId] = {
		...current,
		objective: { ...current.objective, status, updatedAt: at },
	};
}

function assertObjectiveUpdateTransition(
	state: TaskRuntimeProjection,
	aggregateId: string,
	objective: ObjectiveContract,
): ObjectiveRuntimeState {
	const current = requireObjective(state, aggregateId);
	if (objective.objectiveId !== aggregateId) {
		throw new DurableTaskRuntimeError(`Updated objective id '${objective.objectiveId}' does not match aggregate.`);
	}
	if (
		objective.schemaVersion !== current.objective.schemaVersion ||
		objective.status !== current.objective.status ||
		objective.createdAt !== current.objective.createdAt
	) {
		throw new DurableTaskRuntimeError(`Updated objective '${aggregateId}' changed immutable lifecycle fields.`);
	}
	assertReferencedAcceptanceCriteriaRetained(state.tasks, current, objective.acceptanceCriteria);
	return current;
}

export type ObjectiveCompletionPolicy = "task_evidence" | "owner_evidence" | "owner_override";

/** Every persisted objective status transition uses the same admission and dependent-work effects. */
function applyObjectiveLifecycle(
	state: TaskRuntimeProjection,
	objectiveId: string,
	status: ObjectiveStatus,
	at: string,
	policy: ObjectiveCompletionPolicy = "task_evidence",
): void {
	assertObjectiveStatusTransition(state, objectiveId, status, policy);
	updateObjectiveStatus(state, objectiveId, status, at);
	if (status === "active") refreshReadyTasks(state, objectiveId, at);
	if (status === "completed" || status === "cancelled")
		cancelOpenObjectiveWork(
			state,
			objectiveId,
			at,
			status === "completed" ? "objective_completed" : "objective_cancelled",
		);
}

function assertObjectiveCompletion(
	state: TaskRuntimeProjection,
	objectiveId: string,
	policy: ObjectiveCompletionPolicy,
): void {
	const objective = requireObjective(state, objectiveId);
	if (policy === "owner_override") return;
	if (objectiveNeedsCorrectedOutcome(objective))
		throw new DurableTaskRuntimeError("Corrected goal requires fresh aggregate outcome proof before completion.");
	if (policy === "task_evidence") {
		const incomplete = objective.taskIds.filter((taskId) => state.tasks[taskId]?.task.status !== "completed");
		if (incomplete.length > 0) {
			throw new DurableTaskRuntimeError(
				`Objective '${objectiveId}' has incomplete tasks: ${incomplete.join(", ")}.`,
			);
		}
	}
	const evidence =
		policy === "owner_evidence"
			? objective.evidence
			: [
					...objective.evidence,
					...objective.taskIds.flatMap((taskId) =>
						(state.tasks[taskId]?.attemptIds ?? []).flatMap(
							(attemptId) => state.attempts[attemptId]?.result?.evidence ?? [],
						),
					),
				];
	const provenCriterionIds = provenObjectiveCriterionIds(objective, evidence);
	const unproven = objective.objective.acceptanceCriteria
		.filter((criterion) => criterion.required && !provenCriterionIds.has(criterion.id))
		.map((criterion) => criterion.id);
	if (unproven.length > 0) {
		throw new DurableTaskRuntimeError(
			`Objective '${objectiveId}' lacks trusted ${policy === "owner_evidence" ? "owner " : ""}evidence for required criteria: ${unproven.join(", ")}.`,
		);
	}
}

export function assertObjectiveStatusTransition(
	state: TaskRuntimeProjection,
	objectiveId: string,
	target: ObjectiveStatus,
	completionPolicy?: ObjectiveCompletionPolicy,
): void {
	const objective = requireObjective(state, objectiveId).objective;
	const validSource =
		(target === "paused" && objective.status === "active") ||
		(target === "active" && objective.status === "paused") ||
		((target === "completed" || target === "cancelled") &&
			(objective.status === "active" || objective.status === "paused"));
	if (!validSource) {
		throw new DurableTaskRuntimeError(
			`Objective '${objectiveId}' cannot transition from '${objective.status}' to '${target}'.`,
		);
	}
	if (target === "completed") {
		if (!completionPolicy) throw new DurableTaskRuntimeError("Objective completion policy is required.");
		assertObjectiveCompletion(state, objectiveId, completionPolicy);
	}
}

/** One authoritative guard shared by command admission and durable event replay. */
export function assertAgentRetirementEligible(state: TaskRuntimeProjection, agentId: string): AgentBindingContract {
	const agent = state.agents[agentId];
	if (!agent) throw new DurableTaskRuntimeError(`Unknown agent '${agentId}'.`);
	if (agent.status === "retired") return agent;
	if (agent.status !== "registered") {
		throw new DurableTaskRuntimeError(`Agent '${agentId}' cannot retire from '${agent.status}'.`);
	}
	if (agent.activeAttemptId) {
		throw new DurableTaskRuntimeError(`Agent '${agentId}' still owns active attempt '${agent.activeAttemptId}'.`);
	}
	const blockingAttempt = Object.values(state.attempts).find(
		(attempt) =>
			nativeAgentIdForAttempt(attempt) === agentId && NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(attempt.status),
	);
	if (blockingAttempt) {
		throw new DurableTaskRuntimeError(
			`Agent '${agentId}' owns active '${blockingAttempt.status}' attempt '${blockingAttempt.attemptId}'.`,
		);
	}
	const transferBeforeSuccessorStart = Object.values(state.attempts).some(
		({ modelTransfer }) =>
			modelTransfer?.sourceAgentId === agentId &&
			modelTransferIsPending(modelTransfer) &&
			!modelTransfer.successorStarted,
	);
	if (transferBeforeSuccessorStart)
		throw new DurableTaskRuntimeError(`Agent '${agentId}' has a model transfer whose successor has not started.`);
	assertAgentHasNoLiveDescendant(state, agentId);
	return agent;
}

export function assertAgentNotRetired(agent: AgentBindingContract, transition: string): void {
	if (agent.status === "retired") {
		throw new DurableTaskRuntimeError(`Agent '${agent.agentId}' is retired and cannot ${transition}.`);
	}
}

function withoutAttemptRetry(attempt: AttemptRuntimeState): AttemptRuntimeState {
	const next = { ...attempt };
	delete next.retry;
	return next;
}

function cancelOpenObjectiveWork(
	state: TaskRuntimeProjection,
	objectiveId: string,
	at: string,
	reasonCode: string,
): void {
	const objective = state.objectives[objectiveId];
	const tasks = state.tasks as Record<string, TaskRuntimeState>;
	const attempts = state.attempts as Record<string, AttemptRuntimeState>;
	const agents = state.agents as Record<string, AgentBindingContract>;
	for (const taskId of objective?.taskIds ?? []) {
		const taskState = tasks[taskId];
		if (taskState && !terminalTaskStatus(taskState.task.status)) {
			tasks[taskId] = {
				...taskState,
				task: { ...taskState.task, status: "cancelled", updatedAt: at },
			};
		}
		for (const attemptId of taskState?.attemptIds ?? []) {
			const attempt = attempts[attemptId];
			if (attempt && !terminalAttemptStatus(attempt.status)) {
				attempts[attemptId] = withoutAttemptRetry({
					...attempt,
					status: "cancelled",
					reasonCode,
					updatedAt: at,
				});
				releaseAttemptAgent(agents, attempt, at);
			}
		}
	}
}

function taskStatusForResult(status: WorkerResultContract["status"]): OrchestrationTaskStatus {
	if (status === "completed") return "completed";
	if (status === "failed") return "failed";
	if (status === "cancelled") return "cancelled";
	return "blocked";
}

function releaseAttemptAgent(
	agents: Record<string, AgentBindingContract>,
	attempt: AttemptRuntimeState,
	at: string,
): void {
	if (!attempt.agentId) return;
	const agent = agents[attempt.agentId];
	if (!agent) return;
	assertAgentNotRetired(agent, "release an attempt");
	const next = { ...agent, status: "registered" as const, updatedAt: at };
	delete next.activeAttemptId;
	agents[attempt.agentId] = next;
}

function taskDependencyReadiness(
	state: TaskRuntimeProjection,
	task: TaskRuntimeState,
	checkVerification = false,
):
	| { state: "ready" }
	| { state: "waiting"; dependencyTaskIds: string[] }
	| {
			state: "blocked";
			dependencyTaskIds: string[];
			failedDependencyTaskIds: string[];
			cancelledDependencyTaskIds: string[];
	  } {
	const dependencyTaskIds: string[] = [];
	const failedDependencyTaskIds: string[] = [];
	const cancelledDependencyTaskIds: string[] = [];
	for (const dependencyId of task.task.dependsOn) {
		const dependency = state.tasks[dependencyId];
		if (!dependency || dependency.task.objectiveId !== task.task.objectiveId) {
			throw new DurableTaskRuntimeError(
				`Task dependency '${dependencyId}' is not in objective '${task.task.objectiveId}'.`,
			);
		}
		if (
			!(checkVerification && taskAwaitsVerification(state, dependencyId)) &&
			(dependency.task.status === "completed" || dependency.task.status === "blocked")
		)
			continue;
		dependencyTaskIds.push(dependencyId);
		if (dependency.task.status === "failed") failedDependencyTaskIds.push(dependencyId);
		if (dependency.task.status === "cancelled") cancelledDependencyTaskIds.push(dependencyId);
	}
	if (failedDependencyTaskIds.length > 0 || cancelledDependencyTaskIds.length > 0) {
		return {
			state: "blocked",
			dependencyTaskIds,
			failedDependencyTaskIds,
			cancelledDependencyTaskIds,
		};
	}
	return dependencyTaskIds.length > 0 ? { state: "waiting", dependencyTaskIds } : { state: "ready" };
}

export function attemptDispatchReadiness(
	state: TaskRuntimeProjection,
	attempt: AttemptRuntimeState,
	checkVerification = true,
): AttemptDispatchReadiness {
	if (!attemptAwaitsDispatch(attempt)) {
		throw new DurableTaskRuntimeError(`Attempt '${attempt.attemptId}' is neither queued nor suspended.`);
	}
	const task = requireTask(state, attempt.taskId);
	const objective = requireObjective(state, task.task.objectiveId).objective;
	if (objective.status === "paused") {
		return {
			state: "waiting",
			reasonCode: "objective_paused",
			attemptId: attempt.attemptId,
			taskId: attempt.taskId,
			objectiveStatus: "paused",
		};
	}
	if (objective.status !== "active") {
		return {
			state: "blocked",
			reasonCode: "objective_inactive",
			attemptId: attempt.attemptId,
			taskId: attempt.taskId,
			objectiveStatus: objective.status,
		};
	}
	if (modelTransferIsPending(attempt.modelTransfer)) {
		return { state: "waiting", reasonCode: "model_transfer", attemptId: attempt.attemptId, taskId: attempt.taskId };
	}
	const dependencyReadiness = taskDependencyReadiness(state, task, checkVerification);
	if (dependencyReadiness.state === "blocked") {
		return {
			state: "blocked",
			reasonCode: "dependency_failed_or_cancelled",
			attemptId: attempt.attemptId,
			taskId: attempt.taskId,
			dependencyTaskIds: dependencyReadiness.dependencyTaskIds,
			failedDependencyTaskIds: dependencyReadiness.failedDependencyTaskIds,
			cancelledDependencyTaskIds: dependencyReadiness.cancelledDependencyTaskIds,
		};
	}
	if (dependencyReadiness.state === "waiting") {
		return {
			state: "waiting",
			reasonCode: "dependencies_incomplete",
			attemptId: attempt.attemptId,
			taskId: attempt.taskId,
			dependencyTaskIds: dependencyReadiness.dependencyTaskIds,
		};
	}
	return { state: "ready", attemptId: attempt.attemptId, taskId: attempt.taskId };
}

function assertAttemptDispatchReady(state: TaskRuntimeProjection, attempt: AttemptRuntimeState): void {
	const readiness = attemptDispatchReadiness(state, attempt, false);
	if (readiness.state === "ready") {
		const task = state.tasks[attempt.taskId];
		if (task?.task.status !== "ready") {
			throw new DurableTaskRuntimeError(`Task '${attempt.taskId}' is not ready after its dependencies completed.`);
		}
		return;
	}
	if (readiness.reasonCode === "dependencies_incomplete") {
		throw new DurableTaskRuntimeError(
			`Attempt '${attempt.attemptId}' dependencies are incomplete: ${readiness.dependencyTaskIds.join(", ")}.`,
		);
	}
	if (readiness.reasonCode === "dependency_failed_or_cancelled") {
		throw new DurableTaskRuntimeError(
			`Attempt '${attempt.attemptId}' has failed or cancelled dependencies: ${readiness.dependencyTaskIds.join(", ")}.`,
		);
	}
	if (readiness.reasonCode === "model_transfer")
		throw new DurableTaskRuntimeError(`Attempt '${attempt.attemptId}' is waiting for its model transfer.`);
	throw new DurableTaskRuntimeError(
		`Attempt '${attempt.attemptId}' objective is not active (${readiness.objectiveStatus}).`,
	);
}

export function activeTaskAttempt(
	state: TaskRuntimeProjection,
	task: TaskRuntimeState,
): AttemptRuntimeState | undefined {
	return task.attemptIds
		.map((attemptId) => state.attempts[attemptId])
		.find(
			(attempt): attempt is AttemptRuntimeState => attempt !== undefined && !terminalAttemptStatus(attempt.status),
		);
}

function refreshReadyTasks(state: TaskRuntimeProjection, objectiveId: string, at: string): void {
	const objective = state.objectives[objectiveId];
	if (objective?.objective.status !== "active") return;
	const mutableTasks = state.tasks as Record<string, TaskRuntimeState>;
	for (const taskId of objective.taskIds) {
		const current = mutableTasks[taskId];
		if (current?.task.status !== "pending") continue;
		if (taskDependencyReadiness(state, current).state === "ready") {
			mutableTasks[taskId] = { ...current, task: { ...current.task, status: "ready", updatedAt: at } };
		}
	}
}

function applyTaskCreated(state: TaskRuntimeProjection, task: TaskContract, event: OrchestrationEvent): void {
	const objectives = state.objectives as Record<string, ObjectiveRuntimeState>;
	const tasks = state.tasks as Record<string, TaskRuntimeState>;
	const objective = validateTaskContractForState(state, task);
	tasks[task.taskId] = { task, attemptIds: [] };
	objectives[task.objectiveId] = { ...objective, taskIds: [...objective.taskIds, task.taskId] };
	refreshReadyTasks(state, task.objectiveId, event.occurredAt);
	if (event.payload.subscriptions !== undefined)
		replaceHostEventSubscriptions(
			state,
			task.taskId,
			parseHostEventSubscriptions(event.payload.subscriptions, "subscriptions"),
			0,
			event.ordinal,
		);
}

export function assertDispatchableTaskStatus(task: TaskContract): void {
	if (!["pending", "ready", "blocked", "failed"].includes(task.status))
		throw new DurableTaskRuntimeError(`Task '${task.taskId}' is not dispatchable from '${task.status}'.`);
}

export function assertAttemptHeadroom(state: TaskRuntimeProjection, task: TaskRuntimeState): void {
	const { taskId } = task.task;
	assertRecordHasCapacity(state.attempts, MAX_ORCHESTRATION_ATTEMPTS, "attempt", () => describeAttemptLimit(state));
	assertIdentifierListHasCapacity(task.attemptIds, MAX_ORCHESTRATION_ATTEMPTS, "task attempt list");
	const active = activeTaskAttempt(state, task);
	if (active) {
		throw new DurableTaskRuntimeError(`Task '${taskId}' already owns active attempt '${active.attemptId}'.`);
	}
	const objective = state.objectives[task.task.objectiveId]?.objective;
	if (objective?.status !== "active") {
		throw new DurableTaskRuntimeError(`Objective '${task.task.objectiveId}' is not active.`);
	}
	assertTaskAttemptBudgetForState(task, objective);
}

function applyAttemptQueued(
	state: TaskRuntimeProjection,
	payload: JsonObject,
	occurredAt: string,
	transfer?: ModelTransferRecord,
): void {
	const tasks = state.tasks as Record<string, TaskRuntimeState>;
	const attempts = state.attempts as Record<string, AttemptRuntimeState>;
	const attemptId = string(payload.attemptId, "attempt.queued.attemptId");
	const taskId = string(payload.taskId, "attempt.queued.taskId");
	const task = tasks[taskId];
	if (!task) throw new DurableTaskRuntimeError(`Attempt '${attemptId}' references an unknown task.`);
	if (attempts[attemptId]) throw new DurableTaskRuntimeError(`Attempt '${attemptId}' was queued more than once.`);
	assertAttemptHeadroom(state, task);
	const preceding = selectedTaskAttempt(state, taskId);
	if (!transfer && pendingModelTransferForTask(state, taskId)) {
		throw new DurableTaskRuntimeError(`Task '${taskId}' already has a pending model transfer.`);
	}
	const source = transfer && state.attempts[transfer.sourceAttemptId];
	const interruptedForTransfer =
		source &&
		preceding &&
		task.task.status === "cancelled" &&
		(isModelTransferInterrupted(source) || isRefusedModelTransferSuccessor(source, preceding));
	if (!interruptedForTransfer) assertDispatchableTaskStatus(task.task);
	const dispatch = dispatchFromValue(payload.dispatch, "attempt.queued.dispatch");
	assertDispatchMatchesTask(dispatch, task.task, attemptId);
	if (transfer && source) assertModelTransferDispatch(state, source, transfer, dispatch);
	if (
		dispatch.executionKind !== "managed-process" &&
		dispatch.logicalLaneId &&
		dispatch.dispatchSequence !== undefined
	)
		assertModelTransferAllowsNewAgentTurn(
			latestAgentAttemptByDurableOrder(state, dispatch.logicalLaneId),
			dispatch.logicalLaneId,
		);
	if (dispatch.parentAgentId)
		assertModelTransferAllowsNewAgentTurn(
			latestAgentAttemptByDurableOrder(state, dispatch.parentAgentId),
			dispatch.parentAgentId,
		);
	const precedingVerification = preceding ? attemptVerification(state, preceding) : undefined;
	if (preceding && precedingVerification && !preceding.verification) {
		attempts[preceding.attemptId] = { ...preceding, verification: precedingVerification };
	}
	attempts[attemptId] = {
		attemptId,
		taskId,
		dispatch,
		...(transfer ? { modelTransferSourceAttemptId: transfer.sourceAttemptId } : {}),
		status: "queued",
		...(typeof payload.grantId === "string" ? { grantId: payload.grantId } : {}),
		checkpointIds: [],
		createdAt: occurredAt,
		updatedAt: occurredAt,
	};
	const nextTask: TaskRuntimeState = {
		...task,
		task: {
			...task.task,
			status: taskDependencyReadiness(state, task).state === "ready" ? "ready" : "pending",
			updatedAt: occurredAt,
		},
		attemptIds: [...task.attemptIds, attemptId],
	};
	tasks[taskId] = nextTask;
}

function objectiveForAttemptInProjection(
	state: TaskRuntimeProjection,
	attempt: AttemptRuntimeState,
): ObjectiveContract {
	const task = requireTask(state, attempt.taskId);
	return requireObjective(state, task.task.objectiveId).objective;
}

/** Admission authority: a lease, start, resume or resume request needs an active objective. */
export function requireActiveObjectiveForAttemptInProjection(
	state: TaskRuntimeProjection,
	attempt: AttemptRuntimeState,
): ObjectiveContract {
	const objective = objectiveForAttemptInProjection(state, attempt);
	if (objective.status !== "active") {
		throw new DurableTaskRuntimeError(`Objective '${objective.objectiveId}' is not active.`);
	}
	return objective;
}

/**
 * Renewal keeps admitted work alive; it admits nothing. A running attempt was started under an active objective, so a pause of
 * that objective (its goal stopped: paused, blocked, usage_limited or budget_limited) leaves its lease renewable: the attempt
 * finishes, checkpoints and reports as before, or its parent cancels it explicitly, instead of being killed at its next
 * heartbeat by a lease failure. A leased attempt that has not started still needs an active objective, as every new lease,
 * start and resume does; a completed or cancelled objective has already cancelled its open attempts.
 */
function requireRenewableObjectiveForAttemptInProjection(
	state: TaskRuntimeProjection,
	attempt: AttemptRuntimeState,
): ObjectiveContract {
	const objective = objectiveForAttemptInProjection(state, attempt);
	if (objective.status === "paused" && attempt.status === "running") return objective;
	return requireActiveObjectiveForAttemptInProjection(state, attempt);
}

export function assertRetryBackoffElapsedAt(attempt: AttemptRuntimeState, atMs: number): void {
	if (!attempt.retry) return;
	const remainingMs = Date.parse(attempt.retry.notBefore) - atMs;
	if (remainingMs > 0) {
		throw new DurableTaskRuntimeError(`Attempt '${attempt.attemptId}' retry backoff has ${remainingMs}ms remaining.`);
	}
}

/** Suspension and expiration identify the exact lease even when its time has passed. */
export function requireAttemptFence(attempt: AttemptRuntimeState, leaseId: string, fencingToken: number): AttemptLease {
	const lease = attempt.lease;
	if (!lease || lease.leaseId !== leaseId || lease.fencingToken !== fencingToken)
		throw new DurableTaskRuntimeError(`Attempt '${attempt.attemptId}' lease or fencing token is stale.`);
	return lease;
}

function eventAttempt(state: TaskRuntimeProjection, event: OrchestrationEvent, label: string): AttemptRuntimeState {
	const attemptId = dispatchIdentifier(event.payload.attemptId, `${event.type}.attemptId`);
	assertEventAggregateId(event, attemptId, label);
	const attempt = state.attempts[attemptId];
	if (attempt?.attemptId !== attemptId || !Object.hasOwn(state.attempts, attemptId))
		throw new DurableTaskRuntimeError(`Unknown attempt '${attemptId}'.`);
	return attempt;
}

function fencedEventAttempt(
	state: TaskRuntimeProjection,
	event: OrchestrationEvent,
	label: string,
): AttemptRuntimeState {
	const attempt = eventAttempt(state, event, label);
	requireAttemptFence(
		attempt,
		string(event.payload.leaseId, `${event.type}.leaseId`),
		number(event.payload.fencingToken, `${event.type}.fencingToken`),
	);
	return attempt;
}

function assertEventAggregateId(event: OrchestrationEvent, expectedId: string, label: string): void {
	if (event.aggregateId !== expectedId) {
		throw new DurableTaskRuntimeError(`${label} '${expectedId}' does not match aggregate '${event.aggregateId}'.`);
	}
}

/**
 * Managed lifetime statements are fenced on the exact external generation they were observed
 * against: the attempt must be managed-process work, its logical lane and dispatch sequence must
 * match the report, and a retirement is final for that generation. Reviving a retired process is
 * only possible through a positively newer real dispatch, which mints its own attempt.
 */
export function assertManagedLifetimeTransition(
	state: TaskRuntimeProjection,
	attemptId: string,
	input: { logicalLaneId: string; dispatchSequence: number; lifetime: ManagedLaneLifetime },
): AttemptRuntimeState {
	const attempt = requireAttempt(state, attemptId);
	if (attempt.dispatch.executionKind !== "managed-process") {
		throw new DurableTaskRuntimeError(`Attempt '${attemptId}' is not managed-process work.`);
	}
	if (attempt.dispatch.logicalLaneId !== input.logicalLaneId) {
		throw new DurableTaskRuntimeError(
			`Attempt '${attemptId}' does not belong to managed lane '${input.logicalLaneId}'.`,
		);
	}
	if ((attempt.dispatch.dispatchSequence ?? 1) !== input.dispatchSequence) {
		throw new DurableTaskRuntimeError(
			`Managed lane '${input.logicalLaneId}' lifetime sequence ${input.dispatchSequence} does not match its dispatch.`,
		);
	}
	if (attempt.managedLifetime === "retired" && input.lifetime !== "retired") {
		throw new DurableTaskRuntimeError(
			`Managed lane '${input.logicalLaneId}' turn ${input.dispatchSequence} is retired; only a newer dispatch can host a live process.`,
		);
	}
	return attempt;
}

export function assertAttemptFinishTransition(
	state: TaskRuntimeProjection,
	aggregateId: string,
	result: WorkerResultContract,
	occurredAt: string,
): { attempt: AttemptRuntimeState; task: TaskRuntimeState } {
	if (
		result.schemaVersion !== ORCHESTRATION_SCHEMA_VERSION ||
		!result.resultId?.trim() ||
		!result.attemptId?.trim() ||
		!result.taskId?.trim() ||
		!result.objectiveId?.trim() ||
		!result.leaseId?.trim() ||
		!WORKER_RESULT_STATUSES.some((status) => status === result.status) ||
		!Array.isArray(result.evidence)
	) {
		throw new DurableTaskRuntimeError("Worker result contract is invalid.");
	}
	if (aggregateId !== result.attemptId) {
		throw new DurableTaskRuntimeError("Worker result attemptId does not match its aggregate.");
	}
	const attempt = requireAttempt(state, result.attemptId);
	if (!isLeasedOrRunningAttemptStatus(attempt.status)) {
		throw new DurableTaskRuntimeError(`Attempt '${result.attemptId}' cannot finish from '${attempt.status}'.`);
	}
	assertAttemptLeaseMatches(attempt, result.leaseId, result.fencingToken, occurredAt);
	if (attempt.taskId !== result.taskId) {
		throw new DurableTaskRuntimeError("Worker result taskId does not match attempt.");
	}
	const task = state.tasks[attempt.taskId];
	if (!task || task.task.objectiveId !== result.objectiveId) {
		throw new DurableTaskRuntimeError("Worker result objectiveId does not match attempt.");
	}
	if (result.status === "completed") {
		const missingCriteria = missingTrustedCriteria(result, task.task.acceptanceCriterionIds);
		if (missingCriteria.length > 0) {
			throw new DurableTaskRuntimeError(
				`Completed result lacks trusted evidence for acceptance criteria: ${missingCriteria.join(", ")}.`,
			);
		}
	}
	return { attempt, task };
}

export function assertAttemptGrantTransition(
	state: TaskRuntimeProjection,
	aggregateId: string,
	attemptId: string,
	grant: ExecutionGrant,
	mode: "admission" | "replay" = "admission",
): AttemptRuntimeState {
	if (aggregateId !== attemptId) {
		throw new DurableTaskRuntimeError(`Grant-bound attempt '${attemptId}' does not match its aggregate.`);
	}
	const attempt = requireAttempt(state, attemptId);
	if (!ACTIVE_WORKER_ATTEMPT_STATUSES.has(attempt.status)) {
		throw new DurableTaskRuntimeError(`Attempt '${attemptId}' cannot bind a grant from '${attempt.status}'.`);
	}
	const task = state.tasks[attempt.taskId];
	if (
		!task ||
		grant.schemaVersion !== ORCHESTRATION_SCHEMA_VERSION ||
		!grant.grantId?.trim() ||
		!grantTargetsAttempt(grant, task.task, attemptId)
	) {
		throw new DurableTaskRuntimeError("Execution grant target does not match the attempt.");
	}
	assertAttemptApprovals(state, attemptId, mode);
	if (attempt.grantId === grant.grantId && attempt.grant && !isDeepStrictEqual(attempt.grant, grant)) {
		throw new DurableTaskRuntimeError(`Attempt '${attemptId}' grant has conflicting content.`);
	}
	if (attempt.grantId && attempt.grantId !== grant.grantId) {
		throw new DurableTaskRuntimeError(`Attempt '${attemptId}' already has a different grant.`);
	}
	return attempt;
}

function assertNewLease(attempt: AttemptRuntimeState, lease: AttemptLease, occurredAt: string): number {
	if (lease.fencingToken !== (attempt.lease?.fencingToken ?? 0) + 1)
		throw new DurableTaskRuntimeError(`Attempt '${lease.attemptId}' lease fence is not monotonic.`);
	const now = Date.parse(occurredAt);
	if (!(Date.parse(lease.issuedAt) <= now && now < Date.parse(lease.expiresAt)))
		throw new DurableTaskRuntimeError(`Attempt '${lease.attemptId}' lease dates are invalid.`);
	return now;
}

export function assertAttemptLeaseTransition(
	state: TaskRuntimeProjection,
	aggregateId: string,
	lease: AttemptLease,
	agentId: string | undefined,
	occurredAt: string,
	mode: "admission" | "replay" = "admission",
): AttemptRuntimeState {
	if (aggregateId !== lease.attemptId) {
		throw new DurableTaskRuntimeError(`Leased attempt '${lease.attemptId}' does not match its aggregate.`);
	}
	const attempt = state.attempts[lease.attemptId];
	if (!attempt) throw new DurableTaskRuntimeError(`Unknown attempt '${lease.attemptId}'.`);
	if (attempt.status !== "queued") throw new DurableTaskRuntimeError(`Attempt '${lease.attemptId}' is not queued.`);
	assertAttemptDispatchReady(state, attempt);
	assertAttemptApprovals(state, lease.attemptId, mode);
	if (!attempt.grantId) {
		throw new DurableTaskRuntimeError(`Attempt '${lease.attemptId}' requires an execution grant before leasing.`);
	}
	assertNewLease(attempt, lease, occurredAt);
	if (attempt.modelTransferSourceAttemptId !== undefined && agentId !== attempt.dispatch.logicalLaneId)
		throw new DurableTaskRuntimeError("A model transfer successor must lease its reserved logical agent.");
	assertAttemptAgentBinding({ agentId, dispatch: attempt.dispatch });
	if (agentId) {
		const agent = state.agents[agentId];
		const task = state.tasks[attempt.taskId];
		if (!agent) throw new DurableTaskRuntimeError(`Unknown agent '${agentId}'.`);
		assertAgentNotRetired(agent, "lease an attempt");
		if (agent.status !== "registered") throw new DurableTaskRuntimeError(`Agent '${agentId}' is not idle.`);
		if (!task || task.task.role !== agent.role) {
			throw new DurableTaskRuntimeError(`Agent '${agentId}' role does not match task.`);
		}
	}
	return attempt;
}

export function assertAttemptStartTransition(
	state: TaskRuntimeProjection,
	aggregateId: string,
	attemptId: string,
	leaseId: string,
	fencingToken: number,
	occurredAt: string,
): AttemptRuntimeState {
	if (aggregateId !== attemptId) {
		throw new DurableTaskRuntimeError(`Started attempt '${attemptId}' does not match its aggregate.`);
	}
	const attempt = requireAttempt(state, attemptId);
	if (attempt.status !== "leased") throw new DurableTaskRuntimeError(`Attempt '${attemptId}' is not leased.`);
	assertAttemptLeaseMatches(attempt, leaseId, fencingToken, occurredAt);
	requireActiveObjectiveForAttemptInProjection(state, attempt);
	return attempt;
}

export function assertAttemptLeaseMatches(
	attempt: AttemptRuntimeState,
	leaseId: string,
	fencingToken: number,
	at: string | number,
): void {
	const lease = requireAttemptFence(attempt, leaseId, fencingToken);
	const now = typeof at === "number" ? at : Date.parse(at);
	if (!Number.isFinite(now) || !(Date.parse(lease.expiresAt) > now))
		throw new DurableTaskRuntimeError(`Attempt '${attempt.attemptId}' lease expired.`);
}

export function assertAttemptLeaseRenewalTransition(
	state: TaskRuntimeProjection,
	aggregateId: string,
	attemptId: string,
	leaseId: string,
	fencingToken: number,
	expiresAt: string,
	occurredAt: string,
): AttemptRuntimeState {
	if (aggregateId !== attemptId) {
		throw new DurableTaskRuntimeError(`Renewed attempt '${attemptId}' does not match its aggregate.`);
	}
	const attempt = requireAttempt(state, attemptId);
	if (!isLeasedOrRunningAttemptStatus(attempt.status)) {
		throw new DurableTaskRuntimeError(`Attempt '${attemptId}' cannot renew from '${attempt.status}'.`);
	}
	assertAttemptLeaseMatches(attempt, leaseId, fencingToken, occurredAt);
	const expiresAtMs = Date.parse(expiresAt);
	if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.parse(attempt.lease!.expiresAt)) {
		throw new DurableTaskRuntimeError(`Attempt '${attemptId}' renewed lease must extend its expiration.`);
	}
	requireRenewableObjectiveForAttemptInProjection(state, attempt);
	return attempt;
}

export function assertAttemptCheckpointTransition(
	state: TaskRuntimeProjection,
	aggregateId: string,
	checkpoint: AttemptCheckpoint,
	leaseId: string,
	occurredAt: string,
): AttemptRuntimeState {
	if (aggregateId !== checkpoint.attemptId) {
		throw new DurableTaskRuntimeError(`Checkpointed attempt '${checkpoint.attemptId}' does not match its aggregate.`);
	}
	return assertRunningAttemptLease(state, checkpoint.attemptId, leaseId, checkpoint.fencingToken, occurredAt);
}

/** Progress and accounting registration require the same exact live execution authority. */
export function assertRunningAttemptLease(
	state: TaskRuntimeProjection,
	attemptId: string,
	leaseId: string,
	fencingToken: number,
	occurredAt: string,
): AttemptRuntimeState {
	const attempt = requireAttempt(state, attemptId);
	if (attempt.status !== "running") {
		throw new DurableTaskRuntimeError(`Attempt '${attemptId}' is not running.`);
	}
	assertAttemptLeaseMatches(attempt, leaseId, fencingToken, occurredAt);
	return attempt;
}

export type VerificationTransitionInput = Omit<VerificationRecord, "completedAt"> & {
	taskId: string;
	subjectAttemptId: string;
};

export function assertTaskFailureTransition(
	state: TaskRuntimeProjection,
	aggregateId: string,
	taskId: string,
	reasonCode: string,
): { task: TaskRuntimeState; reasonCode: string } {
	if (aggregateId !== taskId)
		throw new DurableTaskRuntimeError(`Failed task '${taskId}' does not match its aggregate.`);
	const task = requireTask(state, taskId);
	if (task.task.status !== "pending" && task.task.status !== "ready" && task.task.status !== "blocked") {
		throw new DurableTaskRuntimeError(`Task '${taskId}' cannot fail from '${task.task.status}'.`);
	}
	const active = activeTaskAttempt(state, task);
	if (active) {
		throw new DurableTaskRuntimeError(`Task '${taskId}' still owns active attempt '${active.attemptId}'.`);
	}
	return { task, reasonCode: dispatchIdentifier(reasonCode.trim(), "task.failed.reasonCode") };
}

export function assertVerificationTransition(
	state: TaskRuntimeProjection,
	aggregateId: string,
	args: VerificationTransitionInput,
): { subject: TaskRuntimeState; subjectAttempt: AttemptRuntimeState; reasonCode: string; settled: boolean } {
	if (aggregateId !== args.taskId)
		throw new DurableTaskRuntimeError("Verification subject does not match its aggregate.");
	const subject = state.tasks[args.taskId];
	const subjectAttempt = state.attempts[args.subjectAttemptId];
	if (
		!subject ||
		subjectAttempt?.taskId !== args.taskId ||
		subjectAttempt.result?.nextAction !== "independent_verification_required"
	) {
		throw new DurableTaskRuntimeError(`Unknown verification subject attempt '${args.subjectAttemptId}'.`);
	}
	const reasonCode = dispatchIdentifier(args.reasonCode.trim(), "verification reasonCode");
	assertVerificationRecord(
		state,
		args.taskId,
		{ ...args, reasonCode, completedAt: subjectAttempt.updatedAt },
		args.subjectAttemptId,
	);
	const existing = attemptVerification(state, subjectAttempt);
	if (
		existing &&
		(existing.verifierTaskId !== args.verifierTaskId ||
			existing.verifierAttemptId !== args.verifierAttemptId ||
			existing.verdict !== args.verdict ||
			existing.reasonCode.trim() !== reasonCode)
	) {
		throw new DurableTaskRuntimeError(
			`Verification subject attempt '${args.subjectAttemptId}' was already reconciled differently.`,
		);
	}
	return { subject, subjectAttempt, reasonCode, settled: existing !== undefined };
}

/** Replaying a recorded request is inert once resuming. A live retry still checks backoff and the objective. */
export function agentForResumeRequest(
	state: TaskRuntimeProjection,
	agentId: string,
	attemptId: string,
	time: string | (() => number),
): AgentBindingContract {
	const agent = state.agents[agentId];
	if (!agent) throw new DurableTaskRuntimeError(`Unknown agent '${agentId}'.`);
	assertAgentNotRetired(agent, "request resume");
	const attempt = state.attempts[attemptId];
	if (!attempt && typeof time === "function") throw new DurableTaskRuntimeError(`Unknown attempt '${attemptId}'.`);
	if (attempt?.status !== "suspended" || attempt.agentId !== agentId || agent.activeAttemptId !== attemptId) {
		throw new DurableTaskRuntimeError(`Agent '${agentId}' cannot resume suspended attempt '${attemptId}'.`);
	}
	if (typeof time === "function") assertResumeEligibility(state, attempt, time());
	if (agent.status === "resuming") return agent;
	if (agent.status !== "suspended") throw new DurableTaskRuntimeError(`Agent '${agentId}' is not suspended.`);
	if (typeof time === "string") {
		const at = Date.parse(time);
		if (!Number.isFinite(at)) throw new DurableTaskRuntimeError("Agent resume request event time is invalid.");
		assertResumeEligibility(state, attempt, at);
	}
	return agent;
}

export function assertResumeEligibility(state: TaskRuntimeProjection, attempt: AttemptRuntimeState, at: number): void {
	assertRetryBackoffElapsedAt(attempt, at);
	requireActiveObjectiveForAttemptInProjection(state, attempt);
}

export function resumingAttempt(state: TaskRuntimeProjection, attemptId: string, agentId: string) {
	const agent = state.agents[agentId];
	const attempt = requireAttempt(state, attemptId);
	if (attempt.status !== "suspended" || attempt.agentId !== agentId) {
		throw new DurableTaskRuntimeError(`Attempt '${attemptId}' is not suspended for agent '${agentId}'.`);
	}
	if (agent?.status !== "resuming" || agent.activeAttemptId !== attemptId) {
		throw new DurableTaskRuntimeError(`Agent '${agentId}' is not resuming attempt '${attemptId}'.`);
	}
	return { attempt, agent };
}

function applyAttemptResumed(
	state: TaskRuntimeProjection,
	aggregateId: string,
	payload: JsonObject,
	occurredAt: string,
): void {
	const attempts = state.attempts as Record<string, AttemptRuntimeState>;
	const agents = state.agents as Record<string, AgentBindingContract>;
	const lease = leaseFromPayload(payload);
	const agentId = string(payload.agentId, "attempt.resumed.agentId");
	if (aggregateId !== lease.attemptId) {
		throw new DurableTaskRuntimeError(`Attempt '${lease.attemptId}' resume does not match its aggregate.`);
	}
	const { attempt, agent } = resumingAttempt(state, lease.attemptId, agentId);
	const admissionTime = assertNewLease(attempt, lease, occurredAt);
	assertResumeEligibility(state, attempt, admissionTime);
	attempts[lease.attemptId] = {
		...attempt,
		status: "leased",
		agentId,
		lease,
		updatedAt: occurredAt,
	};
	agents[agentId] = {
		...agent,
		status: "active",
		activeAttemptId: lease.attemptId,
		updatedAt: occurredAt,
	};
}

export function reduceOrchestrationEvent(
	projection: TaskRuntimeProjection,
	event: OrchestrationEvent,
): TaskRuntimeProjection {
	return applyOrchestrationEvent(projection, event, "replay");
}

export function applyOrchestrationEvent(
	projection: TaskRuntimeProjection,
	event: OrchestrationEvent,
	mode: "admission" | "replay",
): TaskRuntimeProjection {
	assertProjectionWithinLimits(projection);
	if (event.ordinal <= projection.lastOrdinal) return projection;
	if (event.ordinal !== projection.lastOrdinal + 1) {
		throw new DurableTaskRuntimeError(
			`Orchestration event ordinal ${event.ordinal} is not contiguous after ${projection.lastOrdinal}.`,
		);
	}
	const byteTracker = new ProjectionByteTracker(projection);
	const { state } = byteTracker;
	const { agents, objectives, tasks, attempts, checkpoints, approvals, notifications, plans } = state;

	switch (event.type) {
		case "objective.created": {
			const objective = objectiveFromPayload(event.payload);
			assertEventAggregateId(event, objective.objectiveId, "Created objective");
			if (objective.status !== "active") {
				throw new DurableTaskRuntimeError(`Created objective '${objective.objectiveId}' must be active.`);
			}
			if (objectives[objective.objectiveId]) {
				throw new DurableTaskRuntimeError(`Objective '${objective.objectiveId}' was created more than once.`);
			}
			assertRecordHasCapacity(objectives, MAX_ORCHESTRATION_OBJECTIVES, "objective", () =>
				describeObjectiveLimit(state),
			);
			objectives[objective.objectiveId] = { objective, taskIds: [], evidence: [] };
			break;
		}
		case "objective.updated": {
			const objective = objectiveFromPayload(event.payload);
			const current = assertObjectiveUpdateTransition(state, event.aggregateId, objective);
			objectives[event.aggregateId] = { ...current, objective };
			break;
		}
		case "objective.goal_reconciled": {
			const outcome = reduceGoalObjectiveReconciliation(state, event);
			objectives[event.aggregateId] = outcome.state;
			if (outcome.targetStatus !== outcome.state.objective.status)
				applyObjectiveLifecycle(
					state,
					event.aggregateId,
					outcome.targetStatus,
					event.occurredAt,
					outcome.completionPolicy,
				);
			assertGoalReconciliationTime(projection, state, event.aggregateId);
			break;
		}
		case "objective.evidence_recorded":
		case "objective.evidence_withdrawn":
			objectives[event.aggregateId] = reduceObjectiveEvidence(state, event);
			break;
		case "objective.paused":
			applyObjectiveLifecycle(state, event.aggregateId, "paused", event.occurredAt);
			break;
		case "objective.resumed":
			applyObjectiveLifecycle(state, event.aggregateId, "active", event.occurredAt);
			break;
		case "objective.completed": {
			const policy = string(event.payload.completionPolicy, "objective.completed.completionPolicy");
			if (policy !== "task_evidence" && policy !== "owner_evidence" && policy !== "owner_override") {
				throw new DurableTaskRuntimeError(`Unknown objective completion policy '${policy}'.`);
			}
			applyObjectiveLifecycle(state, event.aggregateId, "completed", event.occurredAt, policy);
			break;
		}
		case "objective.cancelled": {
			applyObjectiveLifecycle(state, event.aggregateId, "cancelled", event.occurredAt);
			break;
		}
		case "task.created": {
			const task = taskFromPayload(event.payload);
			assertEventAggregateId(event, task.objectiveId, "Created task objective");
			applyTaskCreated(state, task, event);
			break;
		}
		case "task.attempt_prepared": {
			const task = taskFromPayload(event.payload);
			assertEventAggregateId(event, task.taskId, "Prepared task");
			applyTaskCreated(state, task, event);
			applyAttemptQueued(state, event.payload, event.occurredAt);
			break;
		}
		case "task.cancelled": {
			// Closes a task no attempt is running, so a superseded or cancelled plan step is not recorded as a failure.
			exactRecord(event.payload, "task.cancelled", ["taskId", "reasonCode"]);
			const taskId = string(event.payload.taskId, "task.cancelled.taskId");
			assertEventAggregateId(event, taskId, "Cancelled task");
			const current = requireTask(state, taskId);
			if (terminalTaskStatus(current.task.status)) {
				throw new DurableTaskRuntimeError(`Task '${taskId}' is already '${current.task.status}'.`);
			}
			if (
				current.attemptIds.some((attemptId) => !terminalAttemptStatus(attempts[attemptId]?.status ?? "cancelled"))
			) {
				throw new DurableTaskRuntimeError(`Task '${taskId}' has an active attempt; cancel the attempt instead.`);
			}
			dispatchIdentifier(event.payload.reasonCode, "task.cancelled.reasonCode");
			tasks[taskId] = { ...current, task: { ...current.task, status: "cancelled", updatedAt: event.occurredAt } };
			break;
		}
		case "plan.recorded":
		case "plan.node_released":
		case "plan.node_settled":
		case "plan.node_held":
		case "plan.join_settled":
		case "plan.closed":
			reducePlanEvent(plans, tasks, event);
			break;
		case "task.failed": {
			const taskId = string(event.payload.taskId, "task.failed.taskId");
			const reasonCode = string(event.payload.reasonCode, "task.failed.reasonCode");
			const { task: current } = assertTaskFailureTransition(state, event.aggregateId, taskId, reasonCode);
			tasks[taskId] = { ...current, task: { ...current.task, status: "failed", updatedAt: event.occurredAt } };
			break;
		}
		case "task.outcome_recorded": {
			const taskId = event.aggregateId;
			const current = tasks[taskId];
			const outcome = storedOutcomeFromValue(event.payload.outcome, "task.outcome_recorded.outcome");
			// A newer build's outcome is kept by identity and never refused: this build recomputes from durable facts.
			if (isOutcomeFromNewerBuild(outcome)) {
				if (current) tasks[taskId] = { ...current, outcome };
				break;
			}
			if (!current) throw new DurableTaskRuntimeError(`Outcome recorded for unknown task '${taskId}'.`);
			exactRecord(event.payload, "task.outcome_recorded", ["outcome"]);
			const generation = (current.outcome?.generation ?? 0) + 1;
			if (
				outcome.taskId !== taskId ||
				outcome.objectiveId !== current.task.objectiveId ||
				outcome.generation !== generation ||
				outcome.outcomeId !== taskOutcomeId(taskId, generation)
			) {
				throw new DurableTaskRuntimeError(`Outcome '${outcome.outcomeId}' does not follow task '${taskId}'.`);
			}
			tasks[taskId] = { ...current, outcome };
			break;
		}
		case "task.escalation_scheduled": {
			const source = tasks[event.aggregateId];
			if (!source)
				throw new DurableTaskRuntimeError(`Escalation scheduled for unknown task '${event.aggregateId}'.`);
			exactRecord(event.payload, "task.escalation_scheduled", ["record"]);
			const escalation = taskEscalationRecordFromValue(event.payload.record, "task.escalation_scheduled.record");
			const prior = source.escalations ?? [];
			if (prior.some((entry) => entry.outcomeId === escalation.outcomeId && entry.rung === escalation.rung)) break;
			if (prior.length >= MAX_TASK_ESCALATIONS) {
				throw new DurableTaskRuntimeError(`Task '${event.aggregateId}' retains no more escalations.`);
			}
			const escalations = [...prior, escalation];
			tasks[event.aggregateId] = { ...source, escalations };
			const placed = escalation.taskId !== event.aggregateId ? tasks[escalation.taskId] : undefined;
			// A successor task carries the chain's rungs, so its own outcomes count them toward the same budget.
			if (placed) tasks[escalation.taskId] = { ...placed, escalations };
			break;
		}
		case "task.verification_finished": {
			const taskId = string(event.payload.taskId, "task.verification_finished.taskId");
			const verification = verificationFromValue(
				{
					verifierTaskId: event.payload.verifierTaskId,
					verifierAttemptId: event.payload.verifierAttemptId,
					subjectAttemptId: event.payload.subjectAttemptId,
					verdict: event.payload.verdict,
					reasonCode: event.payload.reasonCode,
					completedAt: event.occurredAt,
				},
				"task.verification_finished",
			);
			const verifierTask = tasks[verification.verifierTaskId]?.task;
			const subjectAttemptId =
				verification.subjectAttemptId ??
				(verifierTask ? verificationSubjectAttempt(state, verifierTask)?.attemptId : undefined);
			if (!subjectAttemptId) {
				// Old events did not record the reviewed generation. Retain their historical facts;
				// current execution admission and projections never treat an ambiguous record as proof.
				if (event.aggregateId !== taskId || !tasks[taskId])
					throw new DurableTaskRuntimeError("Unknown verification subject.");
				assertVerificationRecord(state, taskId, verification);
				const current = tasks[taskId]!;
				tasks[taskId] = {
					...current,
					task: {
						...current.task,
						status: verification.verdict === "accepted" ? "completed" : "blocked",
						updatedAt: event.occurredAt,
					},
					verification,
				};
			} else {
				const { subject, subjectAttempt } = assertVerificationTransition(state, event.aggregateId, {
					...verification,
					taskId,
					subjectAttemptId,
				});
				attempts[subjectAttemptId] = { ...subjectAttempt, verification: { ...verification, subjectAttemptId } };
				const status = taskStatusWithVerification(subject.task.status, verification);
				if (selectedTaskAttempt(state, taskId)?.attemptId === subjectAttemptId && status !== subject.task.status) {
					tasks[taskId] = {
						...subject,
						task: {
							...subject.task,
							status,
							updatedAt: event.occurredAt,
						},
					};
				}
			}
			refreshReadyTasks(state, tasks[taskId]!.task.objectiveId, event.occurredAt);
			break;
		}
		case "agent.registered": {
			const agent = agentFromPayload(event.payload);
			assertEventAggregateId(event, agent.agentId, "Registered agent");
			if (agent.status !== "registered" || agent.activeAttemptId) {
				throw new DurableTaskRuntimeError(`Registered agent '${agent.agentId}' must start idle.`);
			}
			if (agents[agent.agentId])
				throw new DurableTaskRuntimeError(`Agent '${agent.agentId}' was registered more than once.`);
			assertRecordHasCapacity(agents, MAX_ORCHESTRATION_AGENT_BINDINGS, "agent binding");
			if (agent.parentAgentId) {
				const parent = agents[agent.parentAgentId];
				assertModelTransferAllowsNewAgentTurn(
					latestAgentAttemptByDurableOrder(state, agent.parentAgentId),
					agent.parentAgentId,
				);
				if (!parent) throw new DurableTaskRuntimeError(`Unknown parent agent '${agent.parentAgentId}'.`);
				if (parent.status === "retired") {
					throw new DurableTaskRuntimeError(`Parent agent '${agent.parentAgentId}' is retired.`);
				}
				if (agent.rootAgentId !== parent.rootAgentId || agent.depth !== parent.depth + 1) {
					throw new DurableTaskRuntimeError(`Agent '${agent.agentId}' lineage conflicts with its parent.`);
				}
			} else if (agent.rootAgentId !== agent.agentId || agent.depth !== 0) {
				throw new DurableTaskRuntimeError(`Root agent '${agent.agentId}' lineage is invalid.`);
			}
			agents[agent.agentId] = agent;
			break;
		}
		case "agent.retired": {
			const agentId = string(event.payload.agentId, "agent.retired.agentId");
			assertEventAggregateId(event, agentId, "Retired agent");
			const agent = assertAgentRetirementEligible(state, agentId);
			if (agent.status === "retired") break;
			agents[agentId] = { ...agent, status: "retired", updatedAt: event.occurredAt };
			break;
		}
		case "agent.suspended":
		case "agent.resumed": {
			const suspend = event.type === "agent.suspended";
			const agentId = string(event.payload.agentId, `${event.type}.agentId`);
			assertEventAggregateId(event, agentId, suspend ? "Suspended agent" : "Resumed agent");
			const agent = agents[agentId];
			if (!agent) throw new DurableTaskRuntimeError(`Unknown agent '${agentId}'.`);
			assertAgentNotRetired(agent, suspend ? "suspend" : "resume");
			throw new DurableTaskRuntimeError(
				suspend
					? "Standalone agent suspension is unsupported; suspend the bound attempt atomically."
					: "Standalone agent resume is unsupported; resume the suspended attempt atomically.",
			);
		}
		case "agent.resume_requested": {
			const agentId = string(event.payload.agentId, "agent.resume_requested.agentId");
			const attemptId = string(event.payload.attemptId, "agent.resume_requested.attemptId");
			assertEventAggregateId(event, agentId, "Resuming agent");
			const agent = agentForResumeRequest(state, agentId, attemptId, event.occurredAt);
			if (agent.status === "resuming") break;
			agents[agentId] = { ...agent, status: "resuming", updatedAt: event.occurredAt };
			break;
		}
		case "model_transfer.requested":
		case "model_transfer.successor_admitted":
		case "model_transfer.successor_accepted":
		case "model_transfer.settled": {
			applyModelTransferEvent(state, event, applyAttemptQueued);
			break;
		}
		case "attempt.queued": {
			assertEventAggregateId(event, string(event.payload.taskId, "attempt.queued.taskId"), "Queued attempt task");
			applyAttemptQueued(state, event.payload, event.occurredAt);
			break;
		}
		case "attempt.grant_bound": {
			const attemptId = string(event.payload.attemptId, "attempt.grant_bound.attemptId");
			const grant = executionGrantFromValue(event.payload.grant, "attempt.grant_bound.grant");
			const attempt = assertAttemptGrantTransition(state, event.aggregateId, attemptId, grant, mode);
			attempts[attemptId] = {
				...attempt,
				grantId: grant.grantId,
				grant,
				updatedAt: event.occurredAt,
			};
			break;
		}
		case "attempt.leased": {
			const lease = leaseFromPayload(event.payload);
			const agentId = typeof event.payload.agentId === "string" ? event.payload.agentId : undefined;
			const attempt = assertAttemptLeaseTransition(state, event.aggregateId, lease, agentId, event.occurredAt, mode);
			if (agentId) {
				const agent = agents[agentId];
				if (!agent) throw new DurableTaskRuntimeError(`Unknown agent '${agentId}'.`);
				agents[agentId] = {
					...agent,
					status: "active",
					activeAttemptId: lease.attemptId,
					updatedAt: event.occurredAt,
				};
			}
			attempts[lease.attemptId] = {
				...attempt,
				status: "leased",
				lease,
				...(agentId ? { agentId } : {}),
				executionStartedAt: attempt.executionStartedAt ?? event.occurredAt,
				updatedAt: event.occurredAt,
			};
			const task = requireTask(state, attempt.taskId);
			tasks[attempt.taskId] = {
				...task,
				task: { ...task.task, status: "running", updatedAt: event.occurredAt },
			};
			break;
		}
		case "attempt.started": {
			const attemptId = string(event.payload.attemptId, "attempt.started.attemptId");
			const leaseId = string(event.payload.leaseId, "attempt.started.leaseId");
			const fencingToken = number(event.payload.fencingToken, "attempt.started.fencingToken");
			const at = event.occurredAt;
			const attempt = assertAttemptStartTransition(state, event.aggregateId, attemptId, leaseId, fencingToken, at);
			attempts[attemptId] = {
				...attempt,
				firstStartedAt: attempt.firstStartedAt ?? at,
				status: "running",
				updatedAt: at,
			};
			break;
		}
		case "attempt.lease_renewed": {
			const attemptId = string(event.payload.attemptId, "attempt.lease_renewed.attemptId");
			const leaseId = string(event.payload.leaseId, "attempt.lease_renewed.leaseId");
			const fencingToken = number(event.payload.fencingToken, "attempt.lease_renewed.fencingToken");
			const expiresAt = string(event.payload.expiresAt, "attempt.lease_renewed.expiresAt");
			const attempt = assertAttemptLeaseRenewalTransition(
				state,
				event.aggregateId,
				attemptId,
				leaseId,
				fencingToken,
				expiresAt,
				event.occurredAt,
			);
			attempts[attemptId] = {
				...attempt,
				lease: { ...attempt.lease!, expiresAt },
				updatedAt: event.occurredAt,
			};
			break;
		}
		case "attempt.model_moved": {
			const attempt = fencedEventAttempt(state, event, "Moved attempt");
			const { attemptId } = attempt;
			const model = runningModelFromValue(event.payload.model, "attempt.model_moved.model");
			const pinned = attempt.dispatch.executionContract?.worker.modelBinding;
			if (attempt.modelTransferSourceAttemptId && (!pinned || !isDeepStrictEqual(model, pinned)))
				throw new DurableTaskRuntimeError("A model transfer successor must keep its exact model binding.");
			attempts[attemptId] = {
				...attempt,
				runningModel: model,
				updatedAt: event.occurredAt,
			};
			break;
		}
		case "attempt.third_party_admitted": {
			const attempt = fencedEventAttempt(state, event, "Tainted attempt");
			const { attemptId } = attempt;
			const turnOrigin = admittedTurnOriginFromValue(
				event.payload.turnOrigin,
				"attempt.third_party_admitted.turnOrigin",
			);
			// The first third-party origin stays; a dispatch that already carries one needs none.
			if (attempt.admittedTurnOrigin || attempt.dispatch.turnOrigin?.thirdParty) break;
			attempts[attemptId] = { ...attempt, admittedTurnOrigin: turnOrigin, updatedAt: event.occurredAt };
			break;
		}
		case "attempt.checkpointed": {
			const checkpoint = checkpointFromPayload(event.payload);
			const leaseId = string(event.payload.leaseId, "attempt.checkpointed.leaseId");
			const attempt = assertAttemptCheckpointTransition(
				state,
				event.aggregateId,
				checkpoint,
				leaseId,
				event.occurredAt,
			);
			if (checkpoints[checkpoint.checkpointId]) {
				throw new DurableTaskRuntimeError(`Checkpoint '${checkpoint.checkpointId}' was recorded more than once.`);
			}
			assertIdentifierListHasCapacity(
				attempt.checkpointIds,
				MAX_ORCHESTRATION_CHECKPOINTS,
				"attempt checkpoint list",
			);
			assertRecordHasCapacity(checkpoints, MAX_ORCHESTRATION_CHECKPOINTS, "checkpoint");
			checkpoints[checkpoint.checkpointId] = checkpoint;
			attempts[checkpoint.attemptId] = {
				...attempt,
				checkpointIds: [...attempt.checkpointIds, checkpoint.checkpointId],
				updatedAt: event.occurredAt,
			};
			if (attempt.agentId) {
				const agent = agents[attempt.agentId];
				if (agent) {
					assertAgentNotRetired(agent, "checkpoint an attempt");
					agents[attempt.agentId] = {
						...agent,
						resumeContext: { ...agent.resumeContext, latestCheckpointId: checkpoint.checkpointId },
						updatedAt: event.occurredAt,
					};
				}
			}
			break;
		}
		case "attempt.usage_registered":
		case "attempt.usage_recorded": {
			const attempt = eventAttempt(state, event, "Usage attempt");
			const { attemptId } = attempt;
			const identity = usageGenerationIdentityFromValue(
				{ leaseId: event.payload.leaseId, fencingToken: event.payload.fencingToken },
				event.type,
			);
			if (event.type === "attempt.usage_registered")
				assertRunningAttemptLease(state, attemptId, identity.leaseId, identity.fencingToken, event.occurredAt);
			// Received charges survive suspension and do not grant execution authority.
			const projected = projectAttemptUsageEvent(attempt.usageAccounting, identity, event, usageFromPayload);
			if (!projected) throw new DurableTaskRuntimeError("Usage generation is not registered.");
			const receiptId = dispatchIdentifier(event.eventId, "usage receipt identity");
			const { accounting, charge } = projected;
			if (charge && attempt.usageReceipts && Object.hasOwn(attempt.usageReceipts, receiptId))
				throw new DurableTaskRuntimeError("Usage receipt identity was reused for another increase.");
			attempts[attemptId] = {
				...attempt,
				usageAccounting: accounting,
				...(charge
					? { usageReceipts: { ...attempt.usageReceipts, [receiptId]: { receiptId, ...identity, ...charge } } }
					: {}),
			};
			break;
		}
		case "attempt.receipts_delivered": {
			const attempt = eventAttempt(state, event, "Worker receipt attempt");
			const acknowledgement = workerReceiptAcknowledgementFor(state, attempt, event.payload.acknowledgement);
			attempts[attempt.attemptId] = { ...attempt, receiptAcknowledgement: acknowledgement };
			break;
		}
		case "attempt.parent_write_imported":
		case "attempt.parent_write_recorded": {
			const attempt = eventAttempt(state, event, "Parent write attempt");
			const { attemptId } = attempt;
			const writeId = dispatchIdentifier(event.payload.writeId, `${event.type}.writeId`);
			if (event.type === "attempt.parent_write_imported") {
				if (!attempt.parentWrites || !Object.hasOwn(attempt.parentWrites, writeId))
					throw new DurableTaskRuntimeError("Unknown pending parent write.");
				const { [writeId]: _imported, ...remaining } = attempt.parentWrites;
				const { parentWrites: _parentWrites, ...withoutWrites } = attempt;
				attempts[attemptId] =
					Object.keys(remaining).length > 0 ? { ...attempt, parentWrites: remaining } : withoutWrites;
				break;
			}
			if (attempt.parentWrites && Object.hasOwn(attempt.parentWrites, writeId))
				throw new DurableTaskRuntimeError(`Parent write '${writeId}' was recorded more than once.`);
			if (Object.keys(attempt.parentWrites ?? {}).length >= MAX_ORCHESTRATION_ATTEMPT_PARENT_WRITES)
				throw new DurableTaskRuntimeError(`Attempt '${attemptId}' holds its maximum of pending parent writes.`);
			const write: AttemptParentWrite = {
				writeId,
				sequence: event.ordinal,
				body: attemptParentWriteBodyFromValue(event.payload.body, "attempt.parent_write_recorded.body"),
				recordedAt: event.occurredAt,
			};
			attempts[attemptId] = { ...attempt, parentWrites: { ...attempt.parentWrites, [writeId]: write } };
			break;
		}
		case "attempt.usage_delivered": {
			const attempt = eventAttempt(state, event, "Usage receipt attempt");
			const receiptId = dispatchIdentifier(event.payload.receiptId, "attempt.usage_delivered.receiptId");
			if (!attempt.usageReceipts || !Object.hasOwn(attempt.usageReceipts, receiptId)) {
				throw new DurableTaskRuntimeError("Unknown pending usage receipt.");
			}
			const usageReceipts = { ...attempt.usageReceipts };
			delete usageReceipts[receiptId];
			attempts[attempt.attemptId] = { ...attempt, usageReceipts };
			break;
		}
		case "attempt.suspended": {
			const attempt = fencedEventAttempt(state, event, "Suspended attempt");
			const { attemptId } = attempt;
			if (!isLeasedOrRunningAttemptStatus(attempt.status)) {
				throw new DurableTaskRuntimeError(`Attempt '${attemptId}' cannot suspend from '${attempt.status}'.`);
			}
			if (!attempt.agentId) {
				throw new DurableTaskRuntimeError(`Attempt '${attemptId}' is not bound to a resumable agent.`);
			}
			const retry =
				event.payload.retry === undefined
					? undefined
					: nextRetryStateFromValue(event.payload.retry, attempt.retry, attemptId);
			if (retry && Date.parse(retry.notBefore) <= Date.parse(event.occurredAt)) {
				throw new DurableTaskRuntimeError("Retry not-before deadline must be after the suspension event.");
			}
			attempts[attemptId] = {
				...attempt,
				status: "suspended",
				...(typeof event.payload.reasonCode === "string" ? { reasonCode: event.payload.reasonCode } : {}),
				...(retry ? { retry } : {}),
				updatedAt: event.occurredAt,
			};
			if (attempt.agentId) {
				const agent = agents[attempt.agentId];
				if (agent) {
					assertAgentNotRetired(agent, "suspend an attempt");
					agents[attempt.agentId] = { ...agent, status: "suspended", updatedAt: event.occurredAt };
				}
			}
			break;
		}
		case "attempt.resumed": {
			applyAttemptResumed(state, event.aggregateId, event.payload, event.occurredAt);
			break;
		}
		case "attempt.cancelled": {
			const attempt = eventAttempt(state, event, "Cancelled attempt");
			const { attemptId } = attempt;
			if (terminalAttemptStatus(attempt.status)) {
				throw new DurableTaskRuntimeError(`Attempt '${attemptId}' cannot cancel from '${attempt.status}'.`);
			}
			attempts[attemptId] = withoutAttemptRetry({
				...attempt,
				status: "cancelled",
				reasonCode: string(event.payload.reasonCode, "attempt.cancelled.reasonCode"),
				...(event.payload.reasonDetail === undefined
					? {}
					: { reasonDetail: cancellationDetail(event.payload.reasonDetail, "attempt.cancelled.reasonDetail") }),
				updatedAt: event.occurredAt,
			});
			const task = tasks[attempt.taskId];
			if (task) {
				tasks[attempt.taskId] = {
					...task,
					task: { ...task.task, status: "cancelled", updatedAt: event.occurredAt },
				};
			}
			releaseAttemptAgent(agents, attempt, event.occurredAt);
			break;
		}
		case "managed.lifecycle": {
			const attemptId = string(event.payload.attemptId, "managed.lifecycle.attemptId");
			assertEventAggregateId(event, attemptId, "Managed lifetime attempt");
			const lifetime = managedLaneLifetimeFromValue(event.payload.lifetime, "managed.lifecycle.lifetime");
			if (!lifetime) throw new DurableTaskRuntimeError("managed.lifecycle.lifetime is required.");
			const dispatchSequence = event.payload.dispatchSequence;
			if (!isPositiveSafeInteger(dispatchSequence)) {
				throw new DurableTaskRuntimeError("managed.lifecycle.dispatchSequence is invalid.");
			}
			const attempt = assertManagedLifetimeTransition(state, attemptId, {
				logicalLaneId: string(event.payload.logicalLaneId, "managed.lifecycle.logicalLaneId"),
				dispatchSequence,
				lifetime,
			});
			// A repeated statement about the same generation carries no new fact: the attempt keeps its
			// result, usage and outbox exactly as they were.
			if (attempt.managedLifetime === lifetime) break;
			attempts[attemptId] = { ...attempt, managedLifetime: lifetime, updatedAt: event.occurredAt };
			break;
		}
		case "attempt.finished": {
			const result = resultFromPayload(event.payload);
			const { attempt, task } = assertAttemptFinishTransition(state, event.aggregateId, result, event.occurredAt);
			attempts[result.attemptId] = withoutAttemptRetry({
				...attempt,
				status: result.status,
				result,
				updatedAt: event.occurredAt,
			});
			tasks[result.taskId] = {
				...task,
				task: { ...task.task, status: taskStatusForResult(result.status), updatedAt: event.occurredAt },
			};
			releaseAttemptAgent(agents, attempt, event.occurredAt);
			refreshReadyTasks(state, task.task.objectiveId, event.occurredAt);
			break;
		}
		case "attempt.lease_expired": {
			const attempt = fencedEventAttempt(state, event, "Expired attempt");
			const { attemptId } = attempt;
			if (!isLeasedOrRunningAttemptStatus(attempt.status) || attempt.agentId) {
				throw new DurableTaskRuntimeError(`Attempt '${attemptId}' cannot expire from '${attempt.status}'.`);
			}
			attempts[attemptId] = withoutAttemptRetry({
				...attempt,
				status: "expired",
				...(typeof event.payload.reasonCode === "string" ? { reasonCode: event.payload.reasonCode } : {}),
				updatedAt: event.occurredAt,
			});
			const task = tasks[attempt.taskId];
			if (task)
				tasks[attempt.taskId] = {
					...task,
					task: { ...task.task, status: "ready", updatedAt: event.occurredAt },
				};
			break;
		}
		case "approval.requested": {
			const approval = approvalFromPayload(event.payload);
			assertApprovalRequestTransition(state, event.aggregateId, approval);
			if (approvals[approval.approvalId]) {
				throw new DurableTaskRuntimeError(`Approval '${approval.approvalId}' was requested more than once.`);
			}
			assertRecordHasCapacity(approvals, MAX_ORCHESTRATION_APPROVALS, "approval");
			enqueuePendingNotification(
				state,
				approvalNotificationId(approval.approvalId),
				approval.objectiveId,
				approval.attemptId,
				approval.summary,
				event.occurredAt,
			);
			approvals[approval.approvalId] = { request: approval, status: "pending" };
			break;
		}
		case "approval.resolved": {
			const resolution = approvalResolutionFromPayload(event.payload);
			const approval = assertApprovalResolutionTransition(state, event.aggregateId, resolution);
			approvals[resolution.approvalId] = {
				...approval,
				status: resolution.outcome,
				resolution,
			};
			const approvalNotification = notifications[approvalNotificationId(resolution.approvalId)];
			if (approvalNotification?.status === "pending") {
				notifications[approvalNotification.notificationId] = {
					...approvalNotification,
					status: "delivered",
					deliveredAt: event.occurredAt,
				};
			}
			if (resolution.outcome === "rejected" && approval.request.attemptId) {
				const attempt = attempts[approval.request.attemptId];
				if (attempt && !terminalAttemptStatus(attempt.status)) {
					attempts[attempt.attemptId] = withoutAttemptRetry({
						...attempt,
						status: "blocked",
						reasonCode: "approval_rejected",
						updatedAt: event.occurredAt,
					});
					const task = tasks[attempt.taskId];
					if (task) {
						tasks[attempt.taskId] = {
							...task,
							task: { ...task.task, status: "blocked", updatedAt: event.occurredAt },
						};
					}
				}
			}
			break;
		}
		case "notification.enqueued": {
			const notificationId = string(event.payload.notificationId, "notification.enqueued.notificationId");
			const objectiveId = string(event.payload.objectiveId, "notification.enqueued.objectiveId");
			const attemptId = typeof event.payload.attemptId === "string" ? event.payload.attemptId : undefined;
			assertEventAggregateId(event, objectiveId, "Notification objective");
			assertNotificationTarget(state, objectiveId, attemptId);
			enqueuePendingNotification(
				state,
				notificationId,
				objectiveId,
				attemptId,
				string(event.payload.message, "notification.enqueued.message"),
				event.occurredAt,
			);
			break;
		}
		case "notification.delivered": {
			const notificationId = string(event.payload.notificationId, "notification.delivered.notificationId");
			const notification = notifications[notificationId];
			if (!notification) throw new DurableTaskRuntimeError(`Unknown notification '${notificationId}'.`);
			assertEventAggregateId(event, notification.objectiveId, "Delivered notification objective");
			notifications[notificationId] = { ...notification, status: "delivered", deliveredAt: event.occurredAt };
			break;
		}
		default:
			if (!applyRetentionEvent(state, event)) applyHostEvent(state, event);
	}

	const result = byteTracker.finish(event.ordinal);
	carryPendingModelTransferSources(projection, result, event);
	assertProjectionWithinLimits(result);
	return result;
}

export function projectOrchestrationEvents(events: readonly OrchestrationEvent[]): TaskRuntimeProjection {
	return events.reduce(reduceOrchestrationEvent, emptyProjection());
}
