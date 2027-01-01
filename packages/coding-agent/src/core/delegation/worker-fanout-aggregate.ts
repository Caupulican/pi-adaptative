/** Projects durable fanout members and terminal claims into a bounded status response. */
import { isLaneTerminalStatus, type LaneRecord, workerHold, workerLaneReason } from "../autonomy/lane-tracker.ts";
import type { WorkerResultContract } from "../orchestration/contracts.ts";
import { wrapUntrustedText } from "../security/untrusted-boundary.ts";
import { utf8PrefixByBytes } from "../util/bounded-value.ts";
import type { WorkerClaimSnapshotPayload } from "./session-worker-claim.ts";
import type { FanoutGroupReport } from "./worker-fanout.ts";
import { workerTerminalOutputArtifact } from "./worker-terminal-output-artifact.ts";

export const UNTRUSTED_WORKER_OUTPUT = "UNTRUSTED worker output — verify before acting on it";

const boundedIdentifier = (text: string): string => utf8PrefixByBytes(text.replace(/[^\p{L}\p{N}_.:/-]/gu, "_"), 128);

interface ClaimPort {
	getWorkerClaimSnapshot(taskId: string, attemptId: string): WorkerClaimSnapshotPayload | undefined;
	getWorkerResult?(attemptId: string): Pick<WorkerResultContract, "artifacts"> | undefined;
}

export function compactWorkerClaim(record: LaneRecord | undefined, port: ClaimPort) {
	if (!record?.attemptId || !isLaneTerminalStatus(record.status)) return undefined;
	const claim = port.getWorkerClaimSnapshot(record.laneId, record.attemptId)?.claim;
	if (!claim) return undefined;
	return {
		claimSummary: wrapUntrustedText(utf8PrefixByBytes(claim.summary, 256), UNTRUSTED_WORKER_OUTPUT),
		changedFiles: claim.changedFiles.slice(0, 4).map((file) => utf8PrefixByBytes(file, 96)),
		findingsCount: claim.evidence?.findings?.length ?? 0,
		blockers: (claim.blockers ?? [])
			.slice(0, 2)
			.map((blocker) => wrapUntrustedText(utf8PrefixByBytes(blocker, 96), UNTRUSTED_WORKER_OUTPUT)),
		outputArtifactUri: workerTerminalOutputArtifact(port.getWorkerResult?.(record.attemptId))?.uri,
	};
}

export function aggregateWorkerFanout(group: FanoutGroupReport, records: readonly LaneRecord[], port: ClaimPort) {
	const byId = new Map(records.map((record) => [record.laneId, record]));
	const summaryCounts: Partial<Record<FanoutGroupReport["members"][number]["state"], number>> = {};
	const members = group.members.map(({ memberId, agentId, laneId, reasonCode, state }) => {
		summaryCounts[state] = (summaryCounts[state] ?? 0) + 1;
		const record = laneId ? byId.get(laneId) : undefined;
		const hold = record && workerHold(record);
		const reason = record ? workerLaneReason(record) : reasonCode;
		return {
			memberId,
			agentId: agentId && boundedIdentifier(agentId),
			laneId: laneId && boundedIdentifier(laneId),
			status: record?.status ?? state,
			...(hold ? { workerWait: hold } : {}),
			reasonCode: reason && boundedIdentifier(reason),
			record,
		};
	});
	const rows = members.map(({ record: _record, ...member }) => member);
	const details = {
		evidenceBoundary: UNTRUSTED_WORKER_OUTPUT,
		groupId: group.groupId,
		kind: group.kind,
		settled: group.settled,
		covered: group.covered,
		summaryCounts,
		members: rows,
	};
	const limit = 16 * 1024;
	for (const [index, { record }] of members.entries()) {
		const proof = compactWorkerClaim(record, port);
		if (!proof) continue;
		const previous = rows[index]!;
		rows[index] = { ...previous, ...proof };
		if (Buffer.byteLength(JSON.stringify(details)) > limit) rows[index] = previous;
	}
	return details;
}
