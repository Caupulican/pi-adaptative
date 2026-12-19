/** Keep a few recently used plain specialists ready. The runtime retains each retired transcript and receipt. */

import type { WorkerClaim } from "../../kernel/autonomy-contracts.ts";
import { isAbandonedWorkerRefusal } from "../../kernel/worker-outcome-contract.ts";
import { hostFindingBlockerLine } from "../autonomy/host-findings.ts";
import type { GoalState } from "../goals/goal-state.ts";
import { formatModelBinding } from "../models/model-identity.ts";
import { nativeAgentIdForAttempt } from "../orchestration/attempt-agent-identity.ts";
import { latestAgentAttemptsByDurableOrder, selectedTaskAttempt } from "../orchestration/attempt-ordering.ts";
import type { AgentBindingContract } from "../orchestration/contracts.ts";
import type { OrchestrationEventStore } from "../orchestration/event-store.ts";
import { agentsWithRetainedWork } from "../orchestration/retention-eligibility.ts";
import {
	type AttemptRuntimeState,
	type TaskRuntimeProjection,
	terminalTaskStatus,
} from "../orchestration/task-runtime-state.ts";
import { attemptAwaitsParent, attemptVerification } from "../orchestration/verification-identity.ts";
import { generatedWorkerLaneNumber } from "../orchestration/worker-lane-id.ts";
import { workerTerminalNotificationId } from "../orchestration/worker-terminal-notification.ts";
import { deriveWorkerDispositionFromProjections } from "./worker-disposition.ts";
import { sameOutcomeAttempt } from "./worker-outcome-words.ts";
import { recentSpecialistFirst } from "./worker-specialization-match.ts";

const WARM_SPECIALISTS = 3;
const MAX_TOTAL_WARM_SPECIALISTS = 12;

/** Warm specialist slot key derived from profile, role, and model ref for KV-cache-friendly Swarm handoffs. */
export interface WarmSpecialistKey {
	readonly profileId?: string;
	readonly roleId?: string;
	readonly modelRef?: string;
}

/** Build a stable `(profileId, roleId, modelRef)` key; omitted fields fall back to empty segments. */
export function formatWarmSpecialistKey(key: WarmSpecialistKey): string {
	return `${key.profileId ?? ""}\0${key.roleId ?? ""}\0${key.modelRef ?? ""}`;
}

/** Extract `(profileId, roleId, modelRef)` from an attempt's dispatch contract, falling back gracefully when omitted. */
export function warmSpecialistKeyForAttempt(attempt: Pick<AttemptRuntimeState, "dispatch">): string {
	const worker = attempt.dispatch.executionContract?.worker;
	const profileId = worker?.profile.profileId ?? attempt.dispatch.profileId;
	const roleId = worker?.profile.role;
	const binding = worker?.modelBinding;
	const modelRef = binding ? formatModelBinding(binding) : undefined;
	return formatWarmSpecialistKey({ profileId, roleId, modelRef });
}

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
	warmSpecialistLimit?: number;
}

function hasUnsettledFindings(claim: WorkerClaim, abandoned = false): boolean {
	// Review transfers responsibility for an abandoned mutation without changing its recorded evidence.
	const reviewedMutation = abandoned && claim.parentReviewedAt !== undefined;
	const findings = claim.hostFindings ?? [];
	const reviewedLines = new Set(
		reviewedMutation
			? findings.filter((finding) => finding.code === "mutation_uncertain").map(hostFindingBlockerLine)
			: [],
	);
	return Boolean(
		claim.pending?.length ||
			claim.blockers?.some((blocker) => !reviewedLines.has(blocker)) ||
			findings.some((finding) => !reviewedMutation || finding.code !== "mutation_uncertain") ||
			claim.inconclusive?.length ||
			claim.ownerFollowUp ||
			(claim.verification && claim.verification.verdict !== "accepted"),
	);
}

function hasFinalAbandonment(snapshot: TaskRuntimeProjection, attempt: AttemptRuntimeState): boolean {
	return sameOutcomeAttempt(snapshot.tasks[attempt.taskId]?.outcome, attempt.attemptId)?.nextAction.kind === "abandon";
}

/**
 * An earlier selected attempt still holds its unsettled findings or parent review. Superseded attempts do not pin it.
 * A failed, cancelled or blocked result's projection-only parent_review is not an obligation.
 */
function hasOutstandingEarlierClaim(
	pool: Pool,
	snapshot: TaskRuntimeProjection,
	agentId: string,
	latestAttemptId: string,
): boolean {
	for (const attempt of Object.values(snapshot.attempts)) {
		if (attempt.attemptId === latestAttemptId || nativeAgentIdForAttempt(attempt) !== agentId) continue;
		if (selectedTaskAttempt(snapshot, attempt.taskId)?.attemptId !== attempt.attemptId) continue;
		const claim = pool.claim(attempt);
		if (
			claim &&
			(claim.status === "failed" || claim.status === "cancelled") &&
			hasUnsettledFindings(claim, hasFinalAbandonment(snapshot, attempt))
		)
			return true;
		if (claim?.parentReviewedAt !== undefined) continue;
		if (claim?.parentReviewRequired === true) return true;
		if ((attempt.status === "completed" || attempt.status === "partial") && attemptAwaitsParent(snapshot, attempt))
			return true;
	}
	return false;
}

/** A failed task can release its binding only after the host abandons it and all findings are settled. */
function abandonedSpecialist(
	snapshot: TaskRuntimeProjection,
	attempt: AttemptRuntimeState,
	claim: WorkerClaim | undefined,
): boolean {
	const outcome = sameOutcomeAttempt(snapshot.tasks[attempt.taskId]?.outcome, attempt.attemptId);
	if (outcome?.nextAction.kind !== "abandon") return false;
	if (!claim) {
		// A retained lease proves this attempt crossed admission even when legacy snapshots lack the start stamp.
		return (
			attempt.status === "cancelled" &&
			attempt.reasonCode !== "worker_delegation_error" &&
			attempt.reasonCode !== "worker_action_outcome_unknown" &&
			!attempt.lease &&
			!attempt.executionStartedAt &&
			!attempt.result &&
			!attempt.usageAccounting &&
			attempt.checkpointIds.length === 0 &&
			(isAbandonedWorkerRefusal(outcome.status, outcome.blocker, outcome.nextAction.kind) ||
				[
					"worker_start_aborted",
					"worker_start_unavailable",
					"worker_start_error",
					"worker_preflight_error",
					"user_cancelled",
					"parent_cancelled",
					"agent_cancelled",
					"superseded",
				].includes(attempt.reasonCode ?? ""))
		);
	}
	return (
		(attempt.status === "cancelled" || attempt.status === "failed") &&
		claim.status === attempt.status &&
		(!claim.parentReviewRequired || claim.parentReviewedAt !== undefined) &&
		!hasUnsettledFindings(claim, true) &&
		(!claim.changedFiles.length || claim.parentReviewedAt !== undefined)
	);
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
	const cold: { agent: AgentBindingContract; attemptId: string }[] = [];
	const held = agentsWithRetainedWork(snapshot);
	const latest = latestAgentAttemptsByDurableOrder(snapshot);
	const goal = pool.goal();
	const retainedByKey = new Map<string, number>();
	let totalRetained = 0;
	const perKeyLimit = Math.max(0, pool.warmSpecialistLimit ?? WARM_SPECIALISTS);
	const totalLimit = Math.max(MAX_TOTAL_WARM_SPECIALISTS, perKeyLimit);
	for (const agent of agents.sort(recentSpecialistFirst)) {
		const id = agent.agentId;
		const attempt = latest.get(id);
		if (!attempt || held.has(id) || !pool.settled(id)) continue;
		const { attemptId, taskId, dispatch } = attempt;
		if (
			!snapshot.tasks[taskId] ||
			!terminalTaskStatus(snapshot.tasks[taskId]!.task.status) ||
			selectedTaskAttempt(snapshot, taskId)?.attemptId !== attemptId ||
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
		if (hasOutstandingEarlierClaim(pool, snapshot, id, attemptId)) continue;
		if (abandonedSpecialist(snapshot, attempt, claim)) {
			cold.push({ agent, attemptId });
			continue;
		}
		if (claim && (claim.parentReviewRequired || attemptAwaitsParent(snapshot, attempt)) && !claim.parentReviewedAt)
			continue;
		// Independent verification completes a partial task. Parent review alone cannot complete blocked work.
		if (
			!claim ||
			snapshot.tasks[taskId]?.task.status !== "completed" ||
			attempt.result?.status !== attempt.status ||
			(attempt.status !== "completed" &&
				!(attempt.status === "partial" && attemptVerification(snapshot, attempt)?.verdict === "accepted")) ||
			claim.status !== "completed" ||
			claim.hostVerdict?.verdict !== "accepted"
		)
			continue;
		const advice = deriveWorkerDispositionFromProjections({
			snapshot,
			claim,
			goal: goal ?? { requirements: [] },
			laneId: taskId,
			attemptId,
		});
		if (advice.disposition !== "retire") continue;
		const key = warmSpecialistKeyForAttempt(attempt);
		const keyRetained = retainedByKey.get(key) ?? 0;
		if (keyRetained < perKeyLimit && totalRetained < totalLimit) {
			retainedByKey.set(key, keyRetained + 1);
			totalRetained += 1;
			continue;
		}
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
