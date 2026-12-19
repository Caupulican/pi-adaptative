/** Enforces live worker fleet concurrency and nesting limits excluding retired bindings. */

import { agentTurnDispatch } from "./agent-turn-basis.ts";
import { workerIdForAttempt } from "./attempt-agent-identity.ts";
import { selectedTaskAttempt } from "./attempt-ordering.ts";
import {
	type AgentBindingContract,
	MAX_ORCHESTRATION_AGENT_BINDINGS,
	MAX_ORCHESTRATION_AGENT_DEPTH,
	MAX_ORCHESTRATION_DIRECT_CHILDREN,
	type OrchestrationDelegationLimits,
} from "./contracts.ts";
import {
	type AttemptRuntimeState,
	NONTERMINAL_WORKER_ATTEMPT_STATUSES,
	type TaskRuntimeProjection,
} from "./task-runtime-state.ts";
import {
	attemptVerification,
	isCurrentVerificationSubject,
	verificationSubjectAttempt,
} from "./verification-identity.ts";

/**
 * Process-independent safety ceilings for one durable session fleet. These limits bound persisted
 * identity growth and scheduler fan-out; model/provider budgets remain separately authoritative.
 */
export interface WorkerFleetLimits {
	maxDepth: number;
	maxAgentsPerSession: number;
	maxChildrenPerAgent: number;
	maxNestedAgentsPerSession: number;
}

export const MAX_LIVE_WORKER_AGENTS_PER_SESSION = 256;

export const DEFAULT_WORKER_FLEET_LIMITS: Readonly<WorkerFleetLimits> = Object.freeze({
	maxDepth: MAX_ORCHESTRATION_AGENT_DEPTH,
	maxAgentsPerSession: MAX_LIVE_WORKER_AGENTS_PER_SESSION,
	maxChildrenPerAgent: MAX_ORCHESTRATION_DIRECT_CHILDREN,
	maxNestedAgentsPerSession: MAX_LIVE_WORKER_AGENTS_PER_SESSION,
});

/** Every newly compiled native worker is a leaf; legacy wider limits are narrowed to this contract. */
export const LEAF_WORKER_DELEGATION_LIMITS: Readonly<OrchestrationDelegationLimits> = Object.freeze({
	maxDepth: 0,
	maxChildrenPerAgent: 0,
	maxNestedAgentsPerSession: 0,
});

/** Materialize an optional profile limit inside the process-independent host safety ceiling. */
export function resolveWorkerFleetLimits(
	delegationLimits?: Readonly<OrchestrationDelegationLimits>,
): Readonly<WorkerFleetLimits> {
	return {
		...DEFAULT_WORKER_FLEET_LIMITS,
		maxDepth: Math.min(
			delegationLimits?.maxDepth ?? DEFAULT_WORKER_FLEET_LIMITS.maxDepth,
			MAX_ORCHESTRATION_AGENT_DEPTH,
		),
		maxChildrenPerAgent: Math.min(
			delegationLimits?.maxChildrenPerAgent ?? DEFAULT_WORKER_FLEET_LIMITS.maxChildrenPerAgent,
			MAX_ORCHESTRATION_DIRECT_CHILDREN,
		),
		maxNestedAgentsPerSession: Math.min(
			delegationLimits?.maxNestedAgentsPerSession ?? DEFAULT_WORKER_FLEET_LIMITS.maxNestedAgentsPerSession,
			MAX_ORCHESTRATION_AGENT_BINDINGS,
		),
	};
}

/** Legacy recovery may preserve or narrow a persisted lineage boundary, never widen it. */
export function intersectWorkerDelegationLimits(
	requested?: Readonly<OrchestrationDelegationLimits>,
	boundary?: Readonly<OrchestrationDelegationLimits>,
): OrchestrationDelegationLimits | undefined {
	if (!requested && !boundary) return undefined;
	const requestedLimits = resolveWorkerFleetLimits(requested);
	const boundaryLimits = resolveWorkerFleetLimits(boundary);
	return {
		maxDepth: Math.min(requestedLimits.maxDepth, boundaryLimits.maxDepth),
		maxChildrenPerAgent: Math.min(requestedLimits.maxChildrenPerAgent, boundaryLimits.maxChildrenPerAgent),
		maxNestedAgentsPerSession: Math.min(
			requestedLimits.maxNestedAgentsPerSession,
			boundaryLimits.maxNestedAgentsPerSession,
		),
	};
}

export type NewWorkerAdmission =
	| { ok: true; depth: number }
	| {
			ok: false;
			reasonCode:
				| "worker_agent_parent_unknown"
				| "worker_agent_parent_retired"
				| "worker_agent_depth_limit_reached"
				| "worker_agent_child_limit_reached"
				| "worker_agent_nested_session_limit_reached"
				| "worker_agent_session_limit_reached";
	  };

export type WorkerIdentityHeadroomAdmission =
	| { ok: true }
	| { ok: false; reasonCode: "worker_agent_session_limit_reached" };

/** The verifier counter: one scan per projection revision (each revision is a new frozen snapshot object). */
const pendingVerifierSubjectsByRevision = new WeakMap<object, ReadonlySet<string>>();

/** Only admitted verifiers of the current attempt consume a pending reservation, once per subject. */
export function pendingVerifierSlots(
	snapshot: Pick<TaskRuntimeProjection, "agents" | "tasks" | "attempts">,
	admitted: readonly { verificationOfTaskId?: string; verificationOfAttemptId?: string }[] = [],
	mode: "all" | "terminal_subjects" = "all",
): number {
	let pending = pendingVerifierSubjectsByRevision.get(snapshot);
	if (!pending) {
		pending = scanPendingVerifierSubjects(snapshot);
		if (Object.isFrozen(snapshot)) pendingVerifierSubjectsByRevision.set(snapshot, pending);
	}
	if (!pending.size) return 0;
	// A live subject already holds the tree slot its sequential verifier will use after it ends.
	const reserves = (taskId: string) =>
		pending.has(taskId) &&
		(mode === "all" || !NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(selectedTaskAttempt(snapshot, taskId)?.status ?? ""));
	let reserved = pending.size;
	if (mode === "terminal_subjects") {
		reserved = 0;
		for (const taskId of pending) if (reserves(taskId)) reserved++;
	}
	if (!reserved) return 0;
	let claimed: Set<string> | undefined;
	for (const { verificationOfTaskId: taskId, verificationOfAttemptId: attemptId } of admitted) {
		if (!taskId || !reserves(taskId) || !isCurrentVerificationSubject(snapshot, taskId, attemptId)) continue;
		if (admitted.length === 1) return reserved - 1;
		claimed ??= new Set();
		claimed.add(taskId);
	}
	return reserved - (claimed?.size ?? 0);
}

function scanPendingVerifierSubjects(
	snapshot: Pick<TaskRuntimeProjection, "agents" | "tasks" | "attempts">,
): Set<string> {
	const agents = snapshot.agents ?? {};
	const tasks = snapshot.tasks ?? {};
	const attempts = snapshot.attempts ?? {};
	const pending = new Set<string>();
	for (const taskId in tasks) {
		if (!Object.hasOwn(tasks, taskId)) continue;
		const subject = tasks[taskId];
		if (!subject) continue;
		const attempt = selectedTaskAttempt(snapshot, taskId);
		if (attempt && attemptVerification(snapshot, attempt)) continue;
		if (!attempt?.dispatch.executionContract?.verifier) continue;
		if (
			NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(attempt.status) ||
			attempt.result?.nextAction === "independent_verification_required"
		) {
			pending.add(subject.task.taskId);
		}
	}
	if (pending.size === 0) return pending;
	for (const taskId in tasks) {
		if (!Object.hasOwn(tasks, taskId)) continue;
		const verifierTask = tasks[taskId];
		const verificationOfTaskId = verifierTask?.task.verificationOfTaskId;
		if (!verifierTask || !verificationOfTaskId || !pending.has(verificationOfTaskId)) continue;
		if (
			verificationSubjectAttempt(snapshot, verifierTask.task)?.attemptId !==
			selectedTaskAttempt(snapshot, verificationOfTaskId)?.attemptId
		)
			continue;
		let verifierAttempt: AttemptRuntimeState | undefined;
		for (let index = verifierTask.attemptIds.length - 1; index >= 0; index -= 1) {
			verifierAttempt = attempts[verifierTask.attemptIds[index]!];
			if (verifierAttempt) break;
		}
		const verifierAgentId = workerIdForAttempt(verifierAttempt) ?? verifierTask.task.taskId;
		if (agents[verifierAgentId]) pending.delete(verificationOfTaskId);
		if (pending.size === 0) break;
	}
	return pending;
}

/** Reserve durable identity slots without applying parent depth or direct-child limits. */
function evaluateWorkerIdentityHeadroom(
	agents: Readonly<Record<string, AgentBindingContract>>,
	requiredAgentSlots: number,
	limits: Readonly<WorkerFleetLimits> = DEFAULT_WORKER_FLEET_LIMITS,
): WorkerIdentityHeadroomAdmission {
	if (!Number.isSafeInteger(requiredAgentSlots) || requiredAgentSlots < 0) {
		throw new TypeError("requiredAgentSlots must be a non-negative safe integer.");
	}
	let liveAgents = 0;
	let totalAgents = 0;
	for (const agent of Object.values(agents)) {
		totalAgents += 1;
		if (agent.status !== "retired") liveAgents += 1;
	}
	return requiredAgentSlots > limits.maxAgentsPerSession - liveAgents ||
		totalAgents + requiredAgentSlots > MAX_ORCHESTRATION_AGENT_BINDINGS
		? { ok: false, reasonCode: "worker_agent_session_limit_reached" }
		: { ok: true };
}

/**
 * A persistent-agent turn consumes no implementation identity, but its retained immutable contract
 * can still require a fresh verifier. Protect both that verifier and every earlier reservation.
 */
export function evaluateReusableWorkerTaskAdmission(
	snapshot: Pick<TaskRuntimeProjection, "agents" | "tasks" | "attempts">,
	agentId: string,
	limits: Readonly<WorkerFleetLimits> = DEFAULT_WORKER_FLEET_LIMITS,
): WorkerIdentityHeadroomAdmission {
	const dispatch = agentTurnDispatch(snapshot, agentId);
	const requiredAgentSlots = pendingVerifierSlots(snapshot) + (dispatch?.executionContract?.verifier ? 1 : 0);
	return evaluateWorkerIdentityHeadroom(snapshot.agents, requiredAgentSlots, limits);
}

/** Evaluate a new durable identity before a task, conversation, or scheduler entry is created. */
export function evaluateNewWorkerAdmission(
	agents: Readonly<Record<string, AgentBindingContract>>,
	parentAgentId?: string,
	limits: Readonly<WorkerFleetLimits> = DEFAULT_WORKER_FLEET_LIMITS,
	requiredAgentSlots = 1,
): NewWorkerAdmission {
	if (!Number.isSafeInteger(requiredAgentSlots) || requiredAgentSlots < 1) {
		throw new TypeError("requiredAgentSlots must be a positive safe integer.");
	}
	const headroom = evaluateWorkerIdentityHeadroom(agents, requiredAgentSlots, limits);
	if (!headroom.ok) return headroom;
	if (!parentAgentId) return { ok: true, depth: 0 };
	const parent = agents[parentAgentId];
	if (!parent) return { ok: false, reasonCode: "worker_agent_parent_unknown" };
	if (parent.status === "retired") return { ok: false, reasonCode: "worker_agent_parent_retired" };
	const depth = parent.depth + 1;
	if (depth > limits.maxDepth) return { ok: false, reasonCode: "worker_agent_depth_limit_reached" };
	let directChildren = 0;
	for (const agent of Object.values(agents)) {
		if (agent.parentAgentId === parent.agentId && agent.status !== "retired") directChildren += 1;
	}
	if (directChildren >= limits.maxChildrenPerAgent) {
		return { ok: false, reasonCode: "worker_agent_child_limit_reached" };
	}
	let nestedAgents = 0;
	for (const agent of Object.values(agents)) {
		// Retired bindings remain in the hot projection only until retention releases them
		// (`evaluateWorkerIdentityHeadroom` guards the total projection ceiling), and no longer
		// occupy a live direct-child or nested-fleet slot.
		if (agent.parentAgentId && agent.status !== "retired") nestedAgents += 1;
	}
	if (nestedAgents >= limits.maxNestedAgentsPerSession) {
		return { ok: false, reasonCode: "worker_agent_nested_session_limit_reached" };
	}
	return { ok: true, depth };
}
