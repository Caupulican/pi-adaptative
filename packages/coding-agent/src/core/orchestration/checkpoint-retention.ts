/** Bounded worker progress. A rotation and its new checkpoint share one fenced ledger ordinal. */
import {
	type AppendOrchestrationEventInput,
	type AttemptCheckpoint,
	MAX_ORCHESTRATION_ATTEMPTS,
	MAX_ORCHESTRATION_CHECKPOINTS,
	type OrchestrationEvent,
	toJsonObject,
} from "./contracts.ts";
import type { ProjectionByteTracker } from "./task-runtime-projection.ts";
import {
	type AttemptRuntimeState,
	DurableTaskRuntimeError,
	type TaskRuntimeProjection,
	terminalAttemptStatus,
} from "./task-runtime-state.ts";

export const WORKER_CHECKPOINT_CAPACITY = "worker_checkpoint_capacity_exhausted";

export class WorkerCheckpointCapacityError extends DurableTaskRuntimeError {
	readonly code = WORKER_CHECKPOINT_CAPACITY;
	constructor() {
		super(
			"Retained worker evidence and resume points leave no room for another worker checkpoint. Finish or reconcile existing work before delegating again.",
		);
		this.name = "WorkerCheckpointCapacityError";
	}
}

// Sweep in batches. The normal case leaves one progress record per attempt, even for a full task tree.
function checkpointEventType(state: TaskRuntimeProjection) {
	let count = 0;
	for (const id in state.attempts) {
		if (!Object.hasOwn(state.attempts, id)) continue;
		count += state.attempts[id]!.checkpointIds.length;
		if (count >= MAX_ORCHESTRATION_ATTEMPTS * 2) return "attempt.checkpoint_rotated";
	}
	return "attempt.checkpointed";
}

export function workerCheckpointEvent(
	state: TaskRuntimeProjection,
	checkpoint: AttemptCheckpoint,
	leaseId: string,
): AppendOrchestrationEventInput {
	return {
		type: checkpointEventType(state),
		aggregateId: checkpoint.attemptId,
		actor: "worker",
		idempotencyKey: `attempt-checkpointed:${checkpoint.checkpointId}`,
		payload: toJsonObject({ checkpoint, leaseId }),
	};
}

/** A newer progress point supersedes old summaries, including those predating usage accounting. */
function replaceable(point: AttemptCheckpoint): boolean {
	return !point.artifactIds.length && !point.evidenceIds.length;
}

/**
 * The same selection serves read-only admission and the rotation reducer. Only the latter edits the tracked draft.
 * The incoming checkpoint supersedes its own attempt's progress and moves its agent's resume pointer atomically.
 * Keep earlier usage across summary-only checkpoints, including snapshots predating generation accounting.
 * The retained IDs are part of the replay contract. A different selection needs a new event type because
 * subsequent retention.pruned events commit the digest of these exact dependents.
 */
function retainedSlots(
	state: TaskRuntimeProjection,
	rotation?: { draft: ProjectionByteTracker["state"]; incoming: AttemptCheckpoint },
): number {
	let slots = 0;
	for (const attempt of Object.values(state.attempts)) {
		const incoming = rotation?.incoming.attemptId === attempt.attemptId ? rotation.incoming : undefined;
		const resumeId = attempt.agentId && state.agents[attempt.agentId]?.resumeContext.latestCheckpointId;
		const ids = attempt.checkpointIds;
		const latest = incoming ?? state.checkpoints[ids.at(-1) ?? ""];
		if (incoming) slots++;
		let hasProgressSlot = incoming !== undefined && replaceable(incoming);
		let hasUsage = incoming?.usage !== undefined;
		let released: Set<string> | undefined;
		for (let i = ids.length - 1; i >= 0; i--) {
			const id = ids[i]!;
			const point = state.checkpoints[id];
			if (!point || point.attemptId !== attempt.attemptId || point.checkpointId !== id)
				throw new DurableTaskRuntimeError("Worker checkpoint ownership is inconsistent.");
			const progress = replaceable(point);
			if (point === latest || (!hasUsage && point.usage) || !progress || (!incoming && resumeId === id)) {
				slots++;
				if (progress) hasProgressSlot = true;
				if (point.usage !== undefined) hasUsage = true;
			} else if (rotation) {
				released ??= new Set();
				released.add(id);
				delete rotation.draft.checkpoints[id];
			}
		}
		// A native worker's next cumulative report can replace an earlier usage point even after pinned evidence.
		if (
			!hasProgressSlot &&
			attempt.dispatch.executionKind !== "managed-process" &&
			!terminalAttemptStatus(attempt.status)
		)
			slots++;
		if (rotation && released)
			rotation.draft.attempts[attempt.attemptId] = {
				...attempt,
				checkpointIds: ids.filter((id) => !released.has(id)),
			};
	}
	return slots;
}

/** Preflight multiple native starts, including mandatory verifiers. Managed processes use their own progress store. */
export function assertWorkerCheckpointRoom(state: TaskRuntimeProjection, additional: number): void {
	if (retainedSlots(state) + additional > MAX_ORCHESTRATION_CHECKPOINTS) throw new WorkerCheckpointCapacityError();
}

/** The ordinal lock rechecks the actual dispatch and any resumed worker before it can begin I/O. */
export function assertCheckpointAdmission(
	before: TaskRuntimeProjection,
	after: TaskRuntimeProjection,
	event: OrchestrationEvent,
): void {
	switch (event.type) {
		case "agent.resume_requested": {
			const id = after.agents[event.aggregateId]?.activeAttemptId;
			if (id && after.attempts[id]?.dispatch.executionKind !== "managed-process")
				assertWorkerCheckpointRoom(after, 0);
			return;
		}
		case "task.attempt_prepared":
		case "attempt.queued":
		case "model_transfer.successor_admitted":
		case "attempt.leased":
		case "attempt.started":
		case "attempt.resumed":
			for (const attempt of Object.values(after.attempts)) {
				if (
					attempt !== before.attempts[attempt.attemptId] &&
					attempt.dispatch.executionKind !== "managed-process" &&
					!terminalAttemptStatus(attempt.status)
				) {
					assertWorkerCheckpointRoom(after, 0);
					return;
				}
			}
	}
}

/** Only the explicit rotation event releases progress. Historical retention digests depend on the original id lists. */
export function rotateWorkerCheckpoints(
	draft: ProjectionByteTracker["state"],
	incoming: AttemptCheckpoint,
): AttemptRuntimeState {
	if (retainedSlots(draft, { draft, incoming }) > MAX_ORCHESTRATION_CHECKPOINTS)
		throw new WorkerCheckpointCapacityError();
	return draft.attempts[incoming.attemptId]!;
}
