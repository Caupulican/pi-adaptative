/** Adds queue position and in-process execution facts to existing delegate status lines. */
import type { LiveWorkerLaneRecord } from "../delegation/worker-queue-view.ts";

export function formatDelegateStatusLive(record: LiveWorkerLaneRecord): string {
	if (record.queueRank || record.status === "queued") {
		const queue = record.queueRank ? `${record.queueRank.rank}/${record.queueRank.total}` : "?";
		const blocked = record.blockedBy?.length ? ` | blockedBy:${record.blockedBy.slice(0, 4).join(",")}` : "";
		return ` [queue ${queue} | ${record.waitReason?.slice(0, 512) ?? "awaiting dispatch"}${blocked}]`;
	}
	if (record.status !== "running") return "";
	const start = Date.parse(record.firstStartedAt ?? record.startedAt ?? "");
	const seconds = Number.isFinite(start) ? Math.max(0, Math.floor((Date.now() - start) / 1000)) : undefined;
	const elapsed = seconds === undefined ? "unknown elapsed" : `${seconds}s`;
	return ` [${elapsed} | ${record.toolCalls ?? 0} tools | $${(record.costUsd ?? 0).toFixed(3)} | isolation:${record.isolation ?? (record.worktreeLaneKey ? "worktree" : "shared")} | supervision:${record.supervision ?? "none"}]`;
}
