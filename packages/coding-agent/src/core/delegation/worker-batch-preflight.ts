/** Reserves aggregate fan-out headroom against the ordinary worker and fleet admission facts. */
import type { LocalRoomInput } from "../fleet/fleet-scheduler.ts";
import type { TaskRuntimeProjection } from "../orchestration/task-runtime.ts";
import { WORK_TREE_CAPACITY_EXHAUSTED } from "../orchestration/work-tree-capacity.ts";
import { pendingVerifierSlots } from "../orchestration/worker-fleet-limits.ts";
import type { WorkerDelegationRequest, WorkerFanoutAdmissionMember } from "./worker-delegation-request.ts";
import type { FreshWorkerAdmission, WorkerAdmission } from "./worker-fit-route.ts";

export function workerFleetRoomInput(admission: FreshWorkerAdmission, objectiveId: string | undefined): LocalRoomInput {
	return {
		model: admission.shipment.model,
		writes: admission.executionContract.worker.authority.writePaths.length > 0,
		objectiveId,
	};
}

export function workerBatchHeadroom(
	members: readonly WorkerFanoutAdmissionMember[],
	port: {
		snapshot: TaskRuntimeProjection;
		willReplay(request: WorkerDelegationRequest): boolean;
		resolve(request: WorkerDelegationRequest): WorkerAdmission;
		identitySkipReason(request: WorkerDelegationRequest, required: number): string | undefined;
		canStartNow(admission: FreshWorkerAdmission): boolean;
		objectiveOf(request: WorkerDelegationRequest): string | undefined;
		directStarts(inputs: readonly LocalRoomInput[]): number;
		freeQueueSlots: number;
		treeHeadroom(): number;
	},
): string | undefined {
	const ready: LocalRoomInput[] = [];
	const admitted: WorkerDelegationRequest[] = [];
	let verifierSlots = 0;
	for (const { request, dependencyGated } of members) {
		if (port.willReplay(request)) continue;
		const admission = port.resolve(request);
		if (!admission.ok) continue;
		admitted.push(request);
		if (admission.verifierShipment) verifierSlots++;
		if (dependencyGated || request.taskContext?.dependsOnTaskIds.length || !port.canStartNow(admission)) continue;
		ready.push(workerFleetRoomInput(admission, port.objectiveOf(request)));
	}
	// Model-facing fan-out is one session-root command; all members share its admitting parent.
	if (!admitted.length) return undefined;
	const treeSlots = admitted.length + pendingVerifierSlots(port.snapshot, admitted, "terminal_subjects");
	if (treeSlots > port.treeHeadroom()) return WORK_TREE_CAPACITY_EXHAUSTED;
	const slots = admitted.length + verifierSlots + pendingVerifierSlots(port.snapshot, admitted);
	const refusal = port.identitySkipReason(admitted[0]!, slots);
	if (refusal) return refusal;
	const queueSlots = slots - port.directStarts(ready);
	return queueSlots > port.freeQueueSlots ? "worker_dispatch_queue_full" : undefined;
}
