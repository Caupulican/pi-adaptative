/** Keep a few recently used plain specialists ready. The runtime retains each retired transcript and receipt. */
import type { WorkerClaim } from "../autonomy/contracts.ts";
import type { GoalState } from "../goals/goal-state.ts";
import { nativeAgentIdForAttempt } from "../orchestration/attempt-agent-identity.ts";
import { latestAgentAttemptsByDurableOrder, selectedTaskAttempt } from "../orchestration/attempt-ordering.ts";
import type { AgentBindingContract } from "../orchestration/contracts.ts";
import type { OrchestrationEventStore } from "../orchestration/event-store.ts";
import { agentsWithRetainedWork } from "../orchestration/retention-eligibility.ts";
import type { AttemptRuntimeState, TaskRuntimeProjection } from "../orchestration/task-runtime-state.ts";
import { attemptAwaitsParent, attemptVerification } from "../orchestration/verification-identity.ts";
import { workerTerminalNotificationId } from "../orchestration/worker-terminal-notification.ts";
import { deriveWorkerDispositionFromProjections } from "./worker-disposition.ts";
import { generatedWorkerLaneNumber } from "./worker-lane-id.ts";
import { recentSpecialistFirst } from "./worker-specialization-match.ts";

const WARM_SPECIALISTS = 3;

/** The last hold can clear after physical release. Agent retirement itself never requests a sweep. */
export function onSpecialistSettlement(store: Pick<OrchestrationEventStore, "subscribe">, signal: () => void) {
	return store.subscribe(({ type }) => {
		switch (type) {
			case "notification.delivered":
			case "attempt.receipts_delivered":
			case "attempt.usage_delivered":
			case "attempt.parent_write_imported":
			case "plan.closed":
			case "task.verification_finished":
			case "task.subscriptions_replaced":
			case "host_event.pruned":
			case "model_transfer.settled":
			case "approval.resolved":
			case "task.outcome_recorded":
			case "task.cancelled":
			case "task.failed":
				signal();
		}
	});
}

/** Coalesce only the sweep, never delivery. Leave the store lock and wait for all in-flight reuse decisions. */
export class SpecialistSettlement {
	private admissions = 0;
	private pending = false;
	private deferred = false;
	private readonly sweep: () => void;

	constructor(sweep: () => void) {
		this.sweep = sweep;
	}

	signal(): void {
		if (this.pending) return;
		this.pending = true;
		queueMicrotask(() => {
			this.pending = false;
			if (this.admissions) {
				this.deferred = true;
				return;
			}
			this.sweep();
		});
	}

	async admit<T>(prepare: () => Promise<T>): Promise<T> {
		this.admissions++;
		try {
			return await prepare();
		} finally {
			if (--this.admissions === 0 && this.deferred) {
				this.deferred = false;
				this.signal();
			}
		}
	}
}

interface Pool {
	snapshot(): TaskRuntimeProjection;
	goal(): Pick<GoalState, "requirements"> | undefined;
	claim(attempt: AttemptRuntimeState): WorkerClaim | undefined;
	settled(id: string): boolean;
	retire(agent: AgentBindingContract, stillEligible: () => boolean): void;
	warn(message: string): void;
}

/**
 * An earlier selected attempt of this agent that still owes the parent a review. Superseded attempts and resolved
 * reviews do not pin it; a failed, cancelled or blocked result's projection-only parent_review is not an obligation.
 */
function hasOutstandingEarlierParentReview(
	pool: Pool,
	snapshot: TaskRuntimeProjection,
	agentId: string,
	latestAttemptId: string,
): boolean {
	for (const attempt of Object.values(snapshot.attempts)) {
		if (attempt.attemptId === latestAttemptId || nativeAgentIdForAttempt(attempt) !== agentId) continue;
		if (selectedTaskAttempt(snapshot, attempt.taskId)?.attemptId !== attempt.attemptId) continue;
		const claim = pool.claim(attempt);
		if (claim?.parentReviewedAt !== undefined) continue;
		if (claim?.parentReviewRequired === true) return true;
		if ((attempt.status === "completed" || attempt.status === "partial") && attemptAwaitsParent(snapshot, attempt))
			return true;
	}
	return false;
}

/** Holds are checked against durable state, not the roster or a worker's prose. */
function coldSpecialists(pool: Pool) {
	const snapshot = pool.snapshot();
	const agents = Object.values(snapshot.agents).filter(
		(a) =>
			a.status === "registered" &&
			!a.activeAttemptId &&
			!a.contextOrigin &&
			!a.parentAgentId &&
			generatedWorkerLaneNumber(a.agentId) !== undefined,
	);
	if (agents.length <= WARM_SPECIALISTS) return [];
	const cold: { agent: AgentBindingContract; attemptId: string }[] = [];
	const held = agentsWithRetainedWork(snapshot);
	const latest = latestAgentAttemptsByDurableOrder(snapshot);
	const goal = pool.goal();
	let retained = 0;
	for (const agent of agents.sort(recentSpecialistFirst)) {
		const id = agent.agentId;
		const attempt = latest.get(id);
		if (!attempt || held.has(id) || !pool.settled(id)) continue;
		const { attemptId, taskId, dispatch } = attempt;
		// Verification completes the task, not its immutable partial attempt. A review alone never completes a blocked task.
		if (
			snapshot.tasks[taskId]?.task.status !== "completed" ||
			selectedTaskAttempt(snapshot, taskId)?.attemptId !== attemptId ||
			attempt.result?.status !== attempt.status ||
			(attempt.status !== "completed" &&
				!(attempt.status === "partial" && attemptVerification(snapshot, attempt)?.verdict === "accepted")) ||
			dispatch.botControl ||
			dispatch.ownerDirect ||
			dispatch.senderAgentId ||
			dispatch.parentAgentId ||
			dispatch.executionKind === "managed-process" ||
			!dispatch.executionContract ||
			dispatch.executionContract.worker.botSoul ||
			dispatch.executionContract.worker.profile.reportsLeaderActions ||
			dispatch.executionContract.worker.profile.reportsProgress ||
			attempt.modelTransfer ||
			attempt.modelTransferSourceAttemptId ||
			snapshot.notifications[workerTerminalNotificationId(attemptId)]?.status !== "delivered"
		)
			continue;
		if (!goal && dispatch.requirementIds?.length) continue;
		const claim = pool.claim(attempt);
		if (
			claim?.status !== "completed" ||
			claim.hostVerdict?.verdict !== "accepted" ||
			((claim.parentReviewRequired || attemptAwaitsParent(snapshot, attempt)) && !claim.parentReviewedAt)
		)
			continue;
		if (hasOutstandingEarlierParentReview(pool, snapshot, id, attemptId)) continue;
		const advice = deriveWorkerDispositionFromProjections({
			snapshot,
			claim,
			goal: goal ?? { requirements: [] },
			laneId: taskId,
			attemptId,
		});
		if (advice.disposition !== "retire" || ++retained <= WARM_SPECIALISTS) continue;
		cold.push({ agent, attemptId });
	}
	return cold;
}

/** Recheck the entire decision inside project admission. The normal retirement path still owns the mailbox lock. */
export function trimSpecialists(pool: Pool): void {
	try {
		for (const { agent, attemptId } of coldSpecialists(pool)) {
			const id = agent.agentId;
			try {
				pool.retire(agent, () =>
					coldSpecialists(pool).some(
						(candidate) =>
							candidate.agent.agentId === id &&
							candidate.agent.resumeContext.sessionId === agent.resumeContext.sessionId &&
							candidate.attemptId === attemptId,
					),
				);
			} catch (error) {
				pool.warn(`Kept idle ${id}: ${String(error)}`);
			}
		}
	} catch (error) {
		pool.warn(`Worker retirement deferred: ${String(error)}`);
	}
}
