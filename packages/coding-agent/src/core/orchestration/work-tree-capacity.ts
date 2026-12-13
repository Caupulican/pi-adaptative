/** Outstanding native and managed attempts share the owning session's live work-tree ceiling. */
import { MAX_ORCHESTRATION_ATTEMPTS, type OrchestrationEvent } from "./contracts.ts";
import {
	DurableTaskRuntimeError,
	NONTERMINAL_WORKER_ATTEMPT_STATUSES,
	type TaskRuntimeProjection,
} from "./task-runtime-state.ts";

export const WORK_TREE_CAPACITY_EXHAUSTED = "worker_tree_capacity_exhausted";

export class WorkTreeCapacityError extends DurableTaskRuntimeError {
	readonly ceiling: number;
	constructor(ceiling: number) {
		super(
			`This work tree has reached its limit of ${ceiling} outstanding workers. Wait for work to finish or cancel an outstanding worker before starting more.`,
		);
		this.name = "WorkTreeCapacityError";
		this.ceiling = ceiling;
	}
}

function outstandingAttempts(state: TaskRuntimeProjection, stopAt = Infinity): number {
	let count = 0;
	for (const id in state.attempts) {
		if (Object.hasOwn(state.attempts, id) && NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(state.attempts[id]!.status)) {
			if (++count >= stopAt) break;
		}
	}
	return count;
}

/** Capacity queries stop once the ceiling is reached. Historical terminal attempts never consume room. */
export function workTreeHeadroom(state: TaskRuntimeProjection, ceiling: number): number {
	return Math.max(0, ceiling - outstandingAttempts(state, ceiling));
}

/** A settings decrease keeps existing work. Only a commit that increases outstanding work can be refused. */
export function assertWorkTreeCapacity(
	before: TaskRuntimeProjection,
	after: TaskRuntimeProjection,
	resolveCeiling: (() => number) | undefined,
	event: Pick<OrchestrationEvent, "type">,
): void {
	if (resolveCeiling === undefined) return;
	switch (event.type) {
		case "task.attempt_prepared":
		case "attempt.queued":
		case "model_transfer.successor_admitted":
			break;
		default:
			return;
	}
	const ceiling = resolveCeiling();
	if (!Number.isSafeInteger(ceiling) || ceiling < 1)
		throw new DurableTaskRuntimeError("Work-tree ceiling must be a positive safe integer.");
	// A validated projection already bounds all retained attempts, including completed history.
	if (ceiling >= MAX_ORCHESTRATION_ATTEMPTS) return;
	const next = outstandingAttempts(after, ceiling + 1);
	if (next <= ceiling) return;
	const previous = outstandingAttempts(before);
	if (outstandingAttempts(after) > previous) throw new WorkTreeCapacityError(ceiling);
}
