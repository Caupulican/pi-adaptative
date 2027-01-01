/** Read-only live worker queue and supervision projections. */
import { pathContains } from "../../kernel/utils/paths.ts";
import { isActiveLaneStatus, type LaneRecord } from "../autonomy/lane-tracker.ts";
import type { TaskRuntimeProjection } from "../orchestration/task-runtime.ts";
import type { WorkerSupervisionSignal } from "../supervision/types.ts";
import type { WorkerDispatchScheduler, WorkerDispatchWaitState } from "./worker-dispatch-scheduler.ts";

export type LiveWorkerLaneRecord = LaneRecord & {
	queueRank?: { rank: number; total: number };
	blockedBy?: readonly string[];
	toolCalls?: number;
	isolation?: "worktree" | "shared";
	supervision?: string;
};

/** Checkout provenance is for display only. Neither a missing ledger nor a path grants access. */
export function workerIsolation(record: Pick<LiveWorkerLaneRecord, "worktreeLaneKey" | "isolation">) {
	return record.worktreeLaneKey ? "worktree" : (record.isolation ?? "unknown");
}

export function workerQueueRanks(ordered: readonly { id: string }[]) {
	return new Map(ordered.map(({ id }, index) => [id, { rank: index + 1, total: ordered.length }]));
}

export function withWorkerSupervision(
	records: LaneRecord[],
	signals: readonly WorkerSupervisionSignal[],
): LaneRecord[] {
	const recent = new Map(
		signals.filter(({ action }) => action !== "continue").map((signal) => [signal.attempt_id, signal.action]),
	);
	return records.map((record) => {
		const supervision = record.attemptId && recent.get(record.attemptId);
		return supervision ? { ...record, supervision } : record;
	});
}

/** One line for status views: `write_reservation: … (since 2026-09-08T08:14:26.000Z)`. */
export function formatWorkerDispatchWait(state: WorkerDispatchWaitState): string {
	return `${state.reason}${state.detail ? `: ${state.detail}` : ""} (since ${state.since})`;
}

/** Receipts and status use the same attempt, including while it has no in-flight usage ledger. */
export function withWorkerQueueState(
	record: LaneRecord,
	scheduler: Partial<Pick<WorkerDispatchScheduler, "getWaitState">>,
	view?: {
		ranks: ReturnType<typeof workerQueueRanks>;
		snapshot: Pick<TaskRuntimeProjection, "tasks" | "attempts">;
		sessionCwd: string;
		isLaneDirectory(cwd: string): boolean;
		usageOf(record: LaneRecord): { toolCalls: number; costUsd: number } | undefined;
	},
): LiveWorkerLaneRecord {
	if (!isActiveLaneStatus(record.status)) return record;
	// A suspended attempt waiting to resume projects as running. Only a queue entry has a wait state.
	const wait = scheduler.getWaitState?.(record.laneId);
	if (!wait && !view) return record;
	const usage = view?.usageOf(record);
	const attempt = record.attemptId ? view?.snapshot.attempts[record.attemptId] : undefined;
	const cwd = attempt?.taskId === record.laneId ? attempt.dispatch.executionContract?.worker.authority.cwd : undefined;
	const isolation =
		cwd && view?.isLaneDirectory(cwd)
			? "worktree"
			: cwd && view?.sessionCwd && pathContains(view.sessionCwd, cwd)
				? "shared"
				: undefined;
	return {
		...record,
		...(view ? { queueRank: view.ranks.get(record.laneId) } : {}),
		...(wait ? { waitReason: formatWorkerDispatchWait(wait) } : {}),
		...(view && wait?.reason === "dependencies"
			? { blockedBy: view.snapshot.tasks[record.laneId]?.task.dependsOn }
			: {}),
		...(usage ? { toolCalls: usage.toolCalls, costUsd: usage.costUsd } : {}),
		...(isolation ? { isolation } : {}),
	};
}
