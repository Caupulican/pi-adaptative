/** Read-only, allocation-conscious projections of background tool task state. */
import type { BackgroundToolTaskRecord, BackgroundToolTaskRef } from "./background-tool-task-controller.ts";

export interface BackgroundToolTaskLiveView {
	taskId: string;
	toolCallId: string;
	toolName: string;
	description: string;
	startedAt?: string;
	deadlineAt?: string;
	elapsedBeforeHandoffMs?: number;
}

/** Match a goal/task_steps evidence uri to a session background tool task by task id or toolCallId. */
export function findBackgroundToolTask<T extends BackgroundToolTaskRef>(
	records: readonly T[],
	uri: string,
): T | undefined {
	const id = uri.trim();
	if (!id) return undefined;
	return records.find((record) => record.taskId === id || record.toolCallId === id);
}

export function collectCitedToolTasks(records: readonly BackgroundToolTaskRef[], uris: readonly string[]) {
	const cited = new Set<BackgroundToolTaskRef>();
	for (const uri of uris) {
		const task = findBackgroundToolTask(records, uri);
		if (task) cited.add(task);
	}
	return cited;
}

/** Tasks owned by this goal or explicitly cited by the caller's evidence. */
export function collectGoalToolTasks(
	records: readonly BackgroundToolTaskRef[],
	goalId: string | undefined,
	uris: readonly string[],
) {
	const selected = collectCitedToolTasks(records, uris);
	if (goalId) for (const task of records) if (task.goalId === goalId) selected.add(task);
	return selected;
}

interface BackgroundToolTaskStateView {
	readonly record: {
		readonly taskId: string;
		readonly status: string;
	};
}

function isRunning(state: BackgroundToolTaskStateView): boolean {
	return state.record.status === "running";
}

/** Count running tasks without materializing model-facing records or the resource diagnostic snapshot. */
export function runningBackgroundToolTaskCount(states: Iterable<BackgroundToolTaskStateView>): number {
	let running = 0;
	for (const state of states) if (isRunning(state)) running++;
	return running;
}

/** Running task identities for lifecycle diagnostics. */
export function runningBackgroundToolTaskIds(states: Iterable<BackgroundToolTaskStateView>): string[] {
	const ids: string[] = [];
	for (const state of states) if (isRunning(state)) ids.push(state.record.taskId);
	return ids;
}

/** Project only live tasks, without copying the retained terminal payloads. */
export function liveBackgroundToolTasks(
	states: Iterable<{ record: BackgroundToolTaskRecord }>,
): BackgroundToolTaskLiveView[] {
	const tasks: BackgroundToolTaskLiveView[] = [];
	for (const state of states) {
		if (!isRunning(state)) continue;
		const { taskId, toolCallId, toolName, summary, startedAt, deadlineAt, elapsedBeforeHandoffMs } = state.record;
		tasks.push({ taskId, toolCallId, toolName, description: summary, startedAt, deadlineAt, elapsedBeforeHandoffMs });
	}
	return tasks;
}
