import { isActiveLaneStatus, type LaneRecord, type LaneTerminalStatus } from "../autonomy/lane-tracker.ts";
import { formatModelBinding } from "../models/model-identity.ts";
import { workerIdForAttempt } from "../orchestration/attempt-agent-identity.ts";
import { selectedTaskAttempt } from "../orchestration/attempt-ordering.ts";
import { recordedAttemptCostUsd } from "../orchestration/attempt-usage.ts";
import { sourceGoalId } from "../orchestration/goal-objective-id.ts";

export { attemptAwaitsParent, attemptVerification } from "../orchestration/verification-identity.ts";

import type { BlockerCode } from "../../kernel/worker-outcome-contract.ts";
import {
	type AttemptRuntimeState,
	isInFlightAttemptStatus,
	type TaskRuntimeProjection,
} from "../orchestration/task-runtime-state.ts";
import { attemptVerification, currentTaskTerminalOverride } from "../orchestration/verification-identity.ts";
import { BUDGET_EXHAUSTED_REASON_CODES, UNPRICED_BUDGET_REASON_CODES } from "./budget-reason-codes.ts";
import type { WorkerAgentLaneResolution } from "./worker-agent-control.ts";
import { describeNextAction, sameOutcomeAttempt } from "./worker-outcome-words.ts";
import { deriveWorkerTaskLabel } from "./worker-task-label.ts";

/** The inspected worker's latest task and any transfer command attached to that exact attempt. */
export function workerAgentLane(attempt: AttemptRuntimeState | undefined): WorkerAgentLaneResolution | undefined {
	if (!attempt) return undefined;
	const { taskId: laneId, status, modelTransfer } = attempt;
	return modelTransfer ? { laneId, status, modelTransfer } : { laneId, status };
}

export function isManagedWorkerAttempt(attempt: AttemptRuntimeState): boolean {
	return attempt.dispatch.executionKind === "managed-process";
}

export function managedLaneId(attempt: AttemptRuntimeState): string {
	return attempt.dispatch.logicalLaneId ?? attempt.taskId;
}

/**
 * The blocker each timeout reason code names: the only codes that end a worker attempt by its timeout, exact only. A claim
 * status has no timeout, so the timeout travels in the attempt's reason code, which the lane projection reads as a `timeout`
 * end. `wall_clock_exceeded` is the code a worker's wall-clock bound reports (`autonomy/bounded-completion.ts`): time the
 * worker ran out of. `timeout` is the bare word a managed lane reports when it names no exact code. `remote_deadline` is the
 * deadline a placed job ends with: the task's own deadline, which escalation keys on. A code that only mentions a timeout is
 * not a worker timeout: a goal's `worker_wait_timeout`, a tool's `timeout_invalid` and a model's `health_check_timeout`
 * never end an attempt.
 */
export const WORKER_TIMEOUT_BLOCKERS = {
	timeout: "time_exhausted",
	wall_clock_exceeded: "time_exhausted",
	remote_deadline: "deadline_reached",
	infra_degraded: "provider_transient",
} as const satisfies Readonly<Record<string, BlockerCode>>;

export type WorkerTimeoutReasonCode = keyof typeof WORKER_TIMEOUT_BLOCKERS;

export function isWorkerTimeoutReasonCode(code: string): code is WorkerTimeoutReasonCode {
	return Object.hasOwn(WORKER_TIMEOUT_BLOCKERS, code);
}

function terminalStatus(attempt: AttemptRuntimeState): LaneTerminalStatus {
	if (attempt.status === "completed") return "succeeded";
	if (attempt.status === "cancelled") return "canceled";
	// Budget/timeout reasonCodes take priority over the claim-level result.status: a worker can
	// finish its claim as "partial" (or "blocked") on the same attempt where it also blew the cost
	// or wall-clock budget, and that resource-exhaustion signal must not be shadowed. A budget is
	// named by its exact code, so an unpriced refusal (a model with no price, which never ran) is a failure.
	const reasonCode = attempt.result?.reasonCode ?? attempt.reasonCode ?? "";
	if (BUDGET_EXHAUSTED_REASON_CODES.has(reasonCode)) return "budget_exhausted";
	if (UNPRICED_BUDGET_REASON_CODES.has(reasonCode)) return "failed";
	if (isWorkerTimeoutReasonCode(reasonCode)) return "timeout";
	if (attempt.result?.status === "partial") return "partial";
	if (attempt.result?.status === "blocked") return "blocked";
	return "failed";
}

/** An attempt that asked for independent verification and has none reconciled yet is still in flight. */
export function attemptAwaitsVerification(snapshot: TaskRuntimeProjection, attempt: AttemptRuntimeState): boolean {
	return (
		currentTaskTerminalOverride(snapshot, attempt) === undefined &&
		attempt.result?.nextAction === "independent_verification_required" &&
		attemptVerification(snapshot, attempt) === undefined
	);
}

/**
 * One-way compatibility projection from durable orchestration state. A LaneRecord is never read
 * back to decide lifecycle, retry, verification, or notification transitions.
 */
export function projectWorkerLaneRecord(snapshot: TaskRuntimeProjection, taskId: string): LaneRecord | undefined {
	const attempt = selectedTaskAttempt(snapshot, taskId);
	return attempt ? projectWorkerAttemptLaneRecord(snapshot, attempt.attemptId) : undefined;
}

/** The attempt a task's newest dispatch recorded: its last listed attempt, while that attempt is retained. */
export function latestTaskAttempt(snapshot: TaskRuntimeProjection, taskId: string): AttemptRuntimeState | undefined {
	return snapshot.attempts[snapshot.tasks[taskId]?.attemptIds.at(-1) ?? ""];
}

/** The lane record of one exact attempt (generation), whichever attempt its task now selects. */
export function projectWorkerAttemptLaneRecord(
	snapshot: TaskRuntimeProjection,
	attemptId: string,
): LaneRecord | undefined {
	const attempt = snapshot.attempts[attemptId];
	const task = attempt ? snapshot.tasks[attempt.taskId] : undefined;
	if (!task || !attempt) return undefined;
	const taskId = attempt.taskId;
	const managed = isManagedWorkerAttempt(attempt);
	// Queued turns already carry their logical agent identity before acquiring a lease.
	const agentId = workerIdForAttempt(attempt);
	// Retire keeps the binding, the transcript, and this record. The binding status lets the Team
	// blocks tell a retained session from a retired one without dropping the lane for status, review,
	// worker evidence, or recovery, which all resolve lanes through this projection.
	// An in-process worker's lifetime is its durable agent binding. A managed lane has no such
	// binding -- the host never launches or resumes that process -- so its lifetime is the one the
	// lane's owner observed and recorded on this exact dispatch generation.
	const agent = !managed && agentId ? snapshot.agents[agentId] : undefined;
	const agentStatus = attempt.managedLifetime === "retired" ? "retired" : agent?.status;
	const objective = snapshot.objectives[task.task.objectiveId];
	const verification = attemptVerification(snapshot, attempt);
	const awaitingVerification = attemptAwaitsVerification(snapshot, attempt);
	const terminalOverride = currentTaskTerminalOverride(snapshot, attempt);
	const status =
		terminalOverride === "cancelled"
			? "canceled"
			: terminalOverride === "failed"
				? "failed"
				: awaitingVerification
					? "running"
					: verification
						? verification.verdict === "accepted"
							? "succeeded"
							: "failed"
						: attempt.status === "queued"
							? "queued"
							: isInFlightAttemptStatus(attempt.status)
								? "running"
								: terminalStatus(attempt);
	const workerWait =
		status !== "running"
			? undefined
			: awaitingVerification
				? "verification"
				: attempt.status === "leased"
					? "leased"
					: attempt.status === "suspended"
						? agent?.activeAttemptId === attemptId && agent.status === "resuming"
							? "resuming"
							: "suspended"
						: undefined;
	const reasonCode = verification?.reasonCode ?? attempt.result?.reasonCode ?? attempt.reasonCode;
	const genericTitle = `Delegated ${task.task.role} work`;
	const label = deriveWorkerTaskLabel(
		task.task.title === genericTitle ? task.task.description : task.task.title,
		genericTitle,
	);
	const goalId = objective && sourceGoalId(objective.objective.objectiveId);
	// A quota failover can move the attempt off its original contract binding.
	const worker = attempt.dispatch.executionContract?.worker;
	const model = worker && (attempt.runningModel ?? worker.modelBinding);
	// A terminal result seals execution, not subsequent received billing. Legacy managed results
	// have no generation accounting and retain their reported cost.
	const costUsd = recordedAttemptCostUsd(attempt, snapshot.checkpoints);
	const outcome = sameOutcomeAttempt(task.outcome, attempt.attemptId);
	return {
		laneId: managed ? managedLaneId(attempt) : taskId,
		type: managed ? "managed-worker" : "worker",
		attemptId: attempt.attemptId,
		...(agentId ? { agentId } : {}),
		status,
		...(workerWait ? { workerWait } : {}),
		label,
		profileId: attempt.dispatch.profileId,
		...(model ? { modelRef: formatModelBinding(model), thinkingLevel: model.thinkingLevel } : {}),
		...(reasonCode ? { reasonCode } : {}),
		...(status === "canceled" && attempt.reasonDetail ? { reasonDetail: attempt.reasonDetail } : {}),
		queuedAt: attempt.createdAt,
		...(attempt.firstStartedAt ? { firstStartedAt: attempt.firstStartedAt } : {}),
		...(attempt.status !== "queued" && attempt.executionStartedAt ? { startedAt: attempt.executionStartedAt } : {}),
		...(isActiveLaneStatus(status) ? {} : { completedAt: verification?.completedAt ?? attempt.updatedAt }),
		...(costUsd !== undefined ? { costUsd } : {}),
		...(goalId ? { goalId } : {}),
		...(agentStatus ? { agentStatus } : {}),
		...(attempt.dispatch.ownerDirect === true ? { ownerDirect: true as const } : {}),
		...(attempt.dispatch.worktreeLaneKey ? { worktreeLaneKey: attempt.dispatch.worktreeLaneKey } : {}),
		...(attempt.dispatch.modelRouteSource ? { routeSource: attempt.dispatch.modelRouteSource } : {}),
		...(attempt.dispatch.modelPinSource ? { routePinSource: attempt.dispatch.modelPinSource } : {}),
		...(outcome ? { outcomeText: describeNextAction(outcome, task.escalations) } : {}),
	};
}

type LaneScope = "worker" | "managed-worker" | "all";

/** Keep task order for local workers, then the newest selected turn per managed lane in lane order. */
export function* selectedWorkerLaneAttempts(snapshot: TaskRuntimeProjection, scope: LaneScope) {
	const latest = new Map<string, AttemptRuntimeState>();
	for (const taskId of Object.keys(snapshot.tasks)) {
		const attempt = selectedTaskAttempt(snapshot, taskId);
		if (!attempt || !snapshot.tasks[attempt.taskId]) continue;
		if (!isManagedWorkerAttempt(attempt)) {
			if (scope !== "managed-worker") yield attempt;
		} else if (scope !== "worker") {
			const laneId = managedLaneId(attempt);
			const current = latest.get(laneId);
			// Unlike the all-attempt index below, selected task records keep the first exact tie.
			if (!current || compareManagedAttemptOrder(attempt, current) > 0) latest.set(laneId, attempt);
		}
	}
	yield* latest.values();
}

export function projectWorkerLaneRecords(snapshot: TaskRuntimeProjection, scope: LaneScope): LaneRecord[] {
	const records: LaneRecord[] = [];
	for (const attempt of selectedWorkerLaneAttempts(snapshot, scope)) {
		const record = projectWorkerAttemptLaneRecord(snapshot, attempt.attemptId);
		if (record) records.push(record);
	}
	return records;
}

/**
 * Latest managed attempt per logical lane, derived once per immutable snapshot. The runtime shares
 * frozen projections whose identity changes only with a new event, so the index is memoized on that
 * identity; an unfrozen snapshot (a hand-built literal) is scanned on every call.
 */
const managedAttemptsByLane = new WeakMap<TaskRuntimeProjection, ReadonlyMap<string, AttemptRuntimeState>>();

function latestManagedAttemptsByLane(snapshot: TaskRuntimeProjection): ReadonlyMap<string, AttemptRuntimeState> {
	const immutable = Object.isFrozen(snapshot);
	const cached = immutable ? managedAttemptsByLane.get(snapshot) : undefined;
	if (cached) return cached;
	const latest = new Map<string, AttemptRuntimeState>();
	for (const attempt of Object.values(snapshot.attempts)) {
		const laneId = attempt.dispatch.logicalLaneId;
		if (!isManagedWorkerAttempt(attempt) || laneId === undefined) continue;
		const current = latest.get(laneId);
		// A tie keeps the later attempt in durable order, as a stable ascending sort's last entry would.
		if (!current || compareManagedAttemptOrder(attempt, current) >= 0) latest.set(laneId, attempt);
	}
	if (immutable) managedAttemptsByLane.set(snapshot, latest);
	return latest;
}

function compareManagedAttemptOrder(left: AttemptRuntimeState, right: AttemptRuntimeState): number {
	const sequence = (left.dispatch.dispatchSequence ?? 1) - (right.dispatch.dispatchSequence ?? 1);
	return sequence !== 0 ? sequence : left.createdAt.localeCompare(right.createdAt);
}

export function selectedManagedWorkerAttempt(
	snapshot: TaskRuntimeProjection,
	logicalLaneId: string,
): AttemptRuntimeState | undefined {
	return latestManagedAttemptsByLane(snapshot).get(logicalLaneId);
}
