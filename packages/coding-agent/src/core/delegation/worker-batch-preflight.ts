/** Reserves aggregate fan-out headroom against the ordinary worker and fleet admission facts. */
import type { LocalRoomInput } from "../fleet/fleet-scheduler.ts";
import type { TaskRuntimeProjection } from "../orchestration/task-runtime.ts";
import { isCurrentVerificationSubject } from "../orchestration/verification-identity.ts";
import type { WorkerDelegationRequest, WorkerFanoutAdmissionMember } from "./worker-delegation-request.ts";
import type { WorkerAdmission } from "./worker-fit-route.ts";
import { pendingVerifierSubjectTaskIds } from "./worker-fleet-limits.ts";

type Admitted = Extract<WorkerAdmission, { ok: true }>;

export function workerFleetRoomInput(admission: Admitted, objectiveId: string | undefined): LocalRoomInput {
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
		canStartNow(admission: Admitted): boolean;
		objectiveOf(request: WorkerDelegationRequest): string | undefined;
		directStarts(inputs: readonly LocalRoomInput[]): number;
		freeQueueSlots: number;
	},
): string | undefined {
	const pending = pendingVerifierSubjectTaskIds(port.snapshot);
	const ready: LocalRoomInput[] = [];
	let firstRequest: WorkerDelegationRequest | undefined;
	let verifierSlots = 0;
	let starts = 0;
	for (const { request, dependencyGated } of members) {
		if (port.willReplay(request)) continue;
		if (isCurrentVerificationSubject(port.snapshot, request.verificationOfTaskId, request.verificationOfAttemptId))
			pending.delete(request.verificationOfTaskId!);
		const admission = port.resolve(request);
		if (!admission.ok) continue;
		starts++;
		const verified = admission.verifierShipment ? 1 : 0;
		verifierSlots += verified;
		firstRequest ??= request;
		if (dependencyGated || request.taskContext?.dependsOnTaskIds.length || !port.canStartNow(admission)) continue;
		ready.push(workerFleetRoomInput(admission, port.objectiveOf(request)));
	}
	// Model-facing fan-out is one session-root command; all members share its admitting parent.
	if (!firstRequest) return undefined;
	const refusal = port.identitySkipReason(firstRequest, starts + verifierSlots + pending.size);
	if (refusal) return refusal;
	const queueSlots = starts - port.directStarts(ready) + verifierSlots + pending.size;
	return queueSlots > port.freeQueueSlots ? "worker_dispatch_queue_full" : undefined;
}
