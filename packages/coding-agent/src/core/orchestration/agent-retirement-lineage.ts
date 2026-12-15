/** Lineage and work constraints shared by retirement, leader rotation and durable model transfer. */
import { nativeAgentIdForAttempt } from "./attempt-agent-identity.ts";
import { modelTransferIsPending } from "./model-transfer.ts";
import {
	DurableTaskRuntimeError,
	NONTERMINAL_WORKER_ATTEMPT_STATUSES,
	type TaskRuntimeProjection,
	terminalAttemptStatus,
} from "./task-runtime-state.ts";

/** Memoize distance from the root so a tall tree still takes linear time. Unknown ancestry is outside the tree. */
export function* liveAgentDescendants(state: Pick<TaskRuntimeProjection, "agents">, agentId: string) {
	const distance = new Map<string, number | undefined>([[agentId, 0]]);
	for (const candidate of Object.values(state.agents)) {
		if (candidate.status === "retired" || candidate.agentId === agentId) continue;
		const path = new Set<string>();
		let current: string | undefined = candidate.agentId;
		while (current && !distance.has(current)) {
			if (path.has(current))
				throw new DurableTaskRuntimeError(`Agent '${candidate.agentId}' lineage contains a cycle.`);
			path.add(current);
			current = state.agents[current]?.parentAgentId;
		}
		const anchor = current ? distance.get(current) : undefined;
		const depth = anchor === undefined ? undefined : anchor + path.size;
		let step = depth;
		for (const id of path) {
			distance.set(id, step);
			if (step !== undefined) step--;
		}
		if (depth !== undefined) yield { id: candidate.agentId, depth };
	}
}

export function assertAgentHasNoLiveDescendant(state: TaskRuntimeProjection, agentId: string): void {
	for (const { id } of liveAgentDescendants(state, agentId)) {
		throw new DurableTaskRuntimeError(`Agent '${agentId}' has non-retired descendant '${id}'.`);
	}
}

/** Check the same work blockers before rotating a subtree and before committing each individual retirement. */
export function retirementWorkBlocker(
	state: Pick<TaskRuntimeProjection, "attempts" | "agents">,
	ids: ReadonlySet<string>,
): string | undefined {
	for (const id of ids) {
		const agent = state.agents[id];
		if (!agent) return `Unknown agent '${id}'.`;
		if (agent.status !== "registered") return `Agent '${id}' cannot retire from '${agent.status}'.`;
		if (agent.activeAttemptId) return `Agent '${id}' still owns active attempt '${agent.activeAttemptId}'.`;
	}
	let transferSource: string | undefined;
	for (const attempt of Object.values(state.attempts)) {
		const id = nativeAgentIdForAttempt(attempt);
		if (id && ids.has(id) && NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(attempt.status))
			return `Agent '${id}' owns active '${attempt.status}' attempt '${attempt.attemptId}'.`;
		const transfer = attempt.modelTransfer;
		if (transfer && ids.has(transfer.sourceAgentId) && modelTransferIsPending(transfer) && !transfer.successorStarted)
			transferSource = transfer.sourceAgentId;
	}
	return transferSource
		? `Agent '${transferSource}' has a model transfer whose successor has not started.`
		: undefined;
}

export function assertTransferHasNoDependentWork(state: TaskRuntimeProjection, agentId: string): void {
	assertAgentHasNoLiveDescendant(state, agentId);
	if (
		Object.values(state.attempts).some(
			(attempt) => attempt.dispatch.parentAgentId === agentId && !terminalAttemptStatus(attempt.status),
		)
	)
		throw new DurableTaskRuntimeError(`Agent '${agentId}' has an unfinished child dispatch.`);
}
