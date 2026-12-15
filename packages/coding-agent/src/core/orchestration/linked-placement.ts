/** The immutable identity of a machine-bound placement, including both linked leader roles. */
import type { OrchestrationDispatchRequest } from "./contracts.ts";

/** The prefix of a placed job's authorization: `remote-job:<machineId>`, naming the machine that runs the job. */
const REMOTE_JOB_AUTHORIZATION_PREFIX = "remote-job:";
/** No placement record was written, so the job was never offered to its machine. */
export const PLACEMENT_ABANDONED = "placement_abandoned";
/** The authorization a placed job's managed lane is dispatched under: the machine that runs it (a lane is bound to one). */
export const remoteJobAuthorization = (machineId: string): string => `${REMOTE_JOB_AUTHORIZATION_PREFIX}${machineId}`;

/** Only an authorization bound to a specific installation can name a placed job. */
export function linkedMachineId(authorizationId: string | undefined): string | undefined {
	return authorizationId?.startsWith(REMOTE_JOB_AUTHORIZATION_PREFIX)
		? authorizationId.slice(REMOTE_JOB_AUTHORIZATION_PREFIX.length) || undefined
		: undefined;
}

/** The prefix of a placed job's lane id: `remote-<jobId>`. */
const REMOTE_LANE_PREFIX = "remote-";
/** The lane id of the placed job `jobId`: the one derivation every reader of a placed job's lane uses. */
export const remoteJobLaneId = (jobId: string): string => `${REMOTE_LANE_PREFIX}${jobId}`;
/**
 * The placed job a lane names: its machine (the lane's authorization names it) and its job id (the lane id holds it). Undefined for a
 * lane that is not a placed job's.
 */
export function placedJobOfLane(
	laneId: string,
	binding: { readonly authorizationId?: string },
): { readonly machineId: string; readonly jobId: string } | undefined {
	const machineId = linkedMachineId(binding.authorizationId);
	if (!machineId || !laneId.startsWith(REMOTE_LANE_PREFIX) || laneId.length === REMOTE_LANE_PREFIX.length)
		return undefined;
	return { machineId, jobId: laneId.slice(REMOTE_LANE_PREFIX.length) };
}

export const REMOTE_LEADER_PROFILE = "remote-leader";
export const REMOTE_HELPER_PROFILE = "remote-leader-helper";
export const LINKED_WORKER_RESULT_ORIGIN = { v: 1, k: "worker-result", thirdParty: true } as const;

export function remoteLeaderRole(profileId: string | undefined): "leader" | "helper" | undefined {
	if (profileId === REMOTE_LEADER_PROFILE) return "leader";
	if (profileId === REMOTE_HELPER_PROFILE) return "helper";
	return undefined;
}

/** Recognize only the host-bound dispatch of an actual linked leadership turn. */
export function linkedTurnRole(dispatch: OrchestrationDispatchRequest, machineId?: string) {
	const assigned = linkedMachineId(dispatch.authorizationId);
	if (
		dispatch.executionKind !== "managed-process" ||
		dispatch.provider !== "link" ||
		!dispatch.logicalLaneId ||
		!dispatch.placement ||
		dispatch.turnOrigin?.thirdParty !== true ||
		assigned === undefined ||
		(machineId !== undefined && assigned !== machineId)
	)
		return undefined;
	return remoteLeaderRole(dispatch.profileId);
}

/** A host-bound linked leader or ordinary placed job owns its executor's invoice. */
export function linkedInvoiceOwner(dispatch: OrchestrationDispatchRequest): boolean {
	return (
		linkedTurnRole(dispatch) !== undefined ||
		(dispatch.executionKind === "managed-process" &&
			dispatch.provider === "link" &&
			dispatch.profileId === "remote-job" &&
			dispatch.logicalLaneId !== undefined &&
			placedJobOfLane(dispatch.logicalLaneId, dispatch) !== undefined)
	);
}
