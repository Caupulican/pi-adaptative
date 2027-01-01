/** Adds queue position and in-process execution facts to existing delegate status lines. */
import { isActiveLaneStatus, type LaneRecord, type WorkerLaneWait, workerHold } from "../autonomy/lane-tracker.ts";
import { type LiveWorkerLaneRecord, workerIsolation } from "../delegation/worker-queue-view.ts";

export function delegateWorkerStateName(state: LaneRecord["status"] | WorkerLaneWait | "terminal"): string {
	return state === "verification" ? "awaiting verification" : state;
}

/** First dispatch is queued by definition. A resume is queued only when the scheduler says so. */
export function hasDelegateQueueState(record: LiveWorkerLaneRecord): boolean {
	if (record.status === "queued") return true;
	const hold = workerHold(record);
	return (hold === "suspended" || hold === "resuming") && !!(record.queueRank || record.waitReason);
}

export function formatDelegateStatusLive(record: LiveWorkerLaneRecord): string {
	if (!isActiveLaneStatus(record.status)) return "";
	if (hasDelegateQueueState(record)) {
		const queue = record.queueRank ? `${record.queueRank.rank}/${record.queueRank.total}` : "?";
		const blocked = record.blockedBy?.length ? ` | blockedBy:${record.blockedBy.slice(0, 4).join(",")}` : "";
		return ` [queue ${queue} | ${record.waitReason?.slice(0, 512) ?? "awaiting dispatch"}${blocked} | isolation:${workerIsolation(record)}]`;
	}
	if (workerHold(record)) return "";
	const start = Date.parse(record.firstStartedAt ?? record.startedAt ?? "");
	const seconds = Number.isFinite(start) ? Math.max(0, Math.floor((Date.now() - start) / 1000)) : undefined;
	const elapsed = seconds === undefined ? "unknown elapsed" : `${seconds}s`;
	return ` [${elapsed} | ${record.toolCalls ?? 0} tools | $${(record.costUsd ?? 0).toFixed(3)} | isolation:${workerIsolation(record)} | supervision:${record.supervision ?? "none"}]`;
}

/** Tool consumers receive the durable lane status and any current wait on this attempt. */
export function workerDispatchState(record?: LiveWorkerLaneRecord) {
	const workerWait = record && workerHold(record);
	return { status: record?.status, ...(workerWait ? { workerWait } : {}) };
}

/** The compatibility flag started=true proves admission, including a queue slot or a held lease. */
export function workerAdmissionText(record?: LiveWorkerLaneRecord) {
	const state = record && (workerHold(record) ?? record.status);
	return {
		verb: state === "running" ? "started" : "admitted",
		status: state && delegateWorkerStateName(state),
		worktree: !!record && workerIsolation(record) === "worktree",
	};
}

export const WORKTREE_FOLLOW_UP =
	"A worktree worker keeps its checkout and grants on follow_up. Review parent edits in the parent checkout.";
