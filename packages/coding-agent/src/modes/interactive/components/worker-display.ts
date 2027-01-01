/** What a worker is doing within a compatibility lane that stays open between executions. */
import {
	isActiveLaneStatus,
	type LaneRecord,
	WORKER_LANE_WAITS,
	type WorkerLaneWait,
} from "../../../core/autonomy/lane-tracker.ts";
import { interfaceText } from "../../../core/language/interface-text.ts";

/** Older records carry only the shared agent binding. Never apply its state to a finished task. */
export function workerHold({ status, workerWait, agentStatus }: LaneRecord): WorkerLaneWait | undefined {
	if (status !== "running") return undefined;
	return workerWait ?? (agentStatus === "suspended" || agentStatus === "resuming" ? agentStatus : undefined);
}

/** Retired bindings have no live assignment. A submitted result may stay open after reassignment. */
export function visibleWorkerAssignments(records: readonly LaneRecord[]): readonly LaneRecord[] {
	if (!records.some((r) => r.agentStatus === "retired" || r.workerWait === "verification")) return records;
	const current = new Map<string, LaneRecord>();
	for (const lane of records) {
		if (lane.type !== "worker" || !lane.agentId || lane.agentStatus === "retired" || !isActiveLaneStatus(lane.status))
			continue;
		const previous = current.get(lane.agentId);
		if (!previous || previous.workerWait === "verification") current.set(lane.agentId, lane);
	}
	return records.filter(
		(lane) =>
			lane.agentStatus !== "retired" &&
			(lane.type !== "worker" ||
				!lane.agentId ||
				lane.workerWait !== "verification" ||
				current.get(lane.agentId) === lane),
	);
}

export type WorkerCounts = Readonly<{ running: number; queued: number } & Partial<Record<WorkerLaneWait, number>>>;

export function countWorkerStates(records: readonly LaneRecord[]) {
	const counts = { running: 0, queued: 0, leased: 0, suspended: 0, resuming: 0, verification: 0 };
	for (const record of visibleWorkerAssignments(records)) {
		if (record.type !== "worker" && record.type !== "managed-worker") continue;
		if (isActiveLaneStatus(record.status)) counts[workerHold(record) ?? record.status]++;
	}
	return counts;
}

const states = ["running", "queued", ...WORKER_LANE_WAITS] as const;

export function workerCountLabels(counts: WorkerCounts): string[] {
	const text = interfaceText().agentsOverlay;
	const labels: string[] = [];
	for (const state of states) {
		const count = counts[state];
		if (count) labels.push(text[state](count));
	}
	return labels;
}
