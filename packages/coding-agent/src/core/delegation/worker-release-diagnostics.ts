/** Report remaining worker processes and cleanup errors with bounded diagnostics. */
import { listReapedProcesses } from "../autonomy/worker-run-environment.ts";
import { boundedLine } from "../util/bounded-line.ts";

/** Bounded, worker-attributed description of processes stopped when a worker ended. */
export function describeReapedWorkerProcesses(laneId: string, processes: readonly string[]): string {
	return `Worker ${laneId} ended with ${processes.length} process(es) still running; they were stopped (${listReapedProcesses(processes)}). A worker leaves nothing behind: start a durable long-running process from the root (bash with background: true; tool_task inspects it), or have the worker report that it needs one.`;
}

/** A release cause as a refusal quotes it: one line, bounded (head and tail kept, never cut inside a path). */
export function boundedReleaseCause(cause: string): string {
	return boundedLine(cause, 240);
}
