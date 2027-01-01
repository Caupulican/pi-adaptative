/** Operator inspection and exact-generation commands over the existing native worker controls. */

import type { LaneRecord } from "../autonomy/lane-tracker.ts";
import { formatModelBinding } from "../models/model-identity.ts";
import { nativeAgentIdForAttempt } from "../orchestration/attempt-agent-identity.ts";
import { latestAgentAttemptByDurableOrder, selectedTaskAttempt } from "../orchestration/attempt-ordering.ts";
import type { AttemptRuntimeState, TaskRuntimeProjection } from "../orchestration/task-runtime.ts";
import { isLeasedOrRunningAttemptStatus } from "../orchestration/task-runtime-state.ts";
import { attemptVerification } from "../orchestration/verification-identity.ts";
import type { WorkerAgentControlPort, WorkerAgentTranscriptPage } from "./worker-agent-control.ts";
import { sameOutcomeAttempt } from "./worker-outcome-words.ts";
import { type LiveWorkerLaneRecord, workerIsolation } from "./worker-queue-view.ts";

export interface WorkerOperatorTarget {
	readonly sessionId: string;
	readonly taskId: string;
	readonly agentId: string;
	readonly attemptId: string;
}

export interface WorkerOperatorNode {
	readonly target: WorkerOperatorTarget;
	readonly parentAgentId?: string;
	readonly title: string;
	readonly status: AttemptRuntimeState["status"];
	readonly agentStatus: string;
	readonly modelRef?: string;
	readonly waitReason?: string;
	readonly reason?: string;
	readonly costUsd?: number;
}

export interface WorkerOperatorInspection {
	readonly node: WorkerOperatorNode;
	readonly cwd?: string;
	readonly isolation: "worktree" | "shared" | "unknown";
	readonly readPaths: readonly string[];
	readonly writePaths: readonly string[];
	readonly toolNames: readonly string[];
	readonly summary?: string;
	readonly artifacts: readonly string[];
	readonly changedFiles: readonly string[];
	readonly verification?: AttemptRuntimeState["verification"];
	readonly nextAction?: string;
	readonly transcript: WorkerAgentTranscriptPage;
}

export type WorkerOperatorCommand =
	| { readonly action: "steer"; readonly message: string }
	| { readonly action: "interrupt"; readonly message?: string; readonly force?: boolean }
	| { readonly action: "resume" };

/** Available commands follow the existing worker lifecycle, including its registered idle specialists. */
export function workerOperatorActions(
	node: Pick<WorkerOperatorNode, "status" | "agentStatus">,
): readonly WorkerOperatorCommand["action"][] {
	if (node.agentStatus === "retired") return [];
	if (node.status === "suspended") return ["resume"];
	if (isLeasedOrRunningAttemptStatus(node.status)) return ["steer", "interrupt"];
	if (node.status === "queued" || node.agentStatus === "registered") return ["steer"];
	return [];
}

export interface WorkerOperatorControlResult {
	readonly accepted: boolean;
	readonly reason?: string;
	readonly record?: LaneRecord;
}

export interface WorkerOperatorPort {
	getSessionId(): string;
	isDisposed(): boolean;
	readonly workers: Pick<
		WorkerAgentControlPort,
		"readWorkerAgentTranscript" | "followUpSessionRootWorkerAgent" | "interruptWorkerAgent" | "resumeWorkerAgent"
	> & {
		getTaskRuntimeSnapshot(): TaskRuntimeProjection | undefined;
		getLaneRecords(): LaneRecord[];
	};
}

function isCurrent(snapshot: TaskRuntimeProjection, target: WorkerOperatorTarget): boolean {
	return (
		selectedTaskAttempt(snapshot, target.taskId)?.attemptId === target.attemptId &&
		latestAgentAttemptByDurableOrder(snapshot, target.agentId)?.attemptId === target.attemptId &&
		snapshot.agents[target.agentId] !== undefined &&
		snapshot.agents[target.agentId]?.status !== "retired"
	);
}

function workerNode(
	snapshot: TaskRuntimeProjection,
	target: WorkerOperatorTarget,
	attempt: AttemptRuntimeState,
	lane?: LaneRecord,
): WorkerOperatorNode {
	const agentId = target.agentId;
	const agent = snapshot.agents[agentId]!;
	const binding = attempt.runningModel ?? attempt.dispatch.executionContract?.worker.modelBinding;
	return {
		target,
		parentAgentId: agent.parentAgentId ?? attempt.dispatch.parentAgentId,
		title: snapshot.tasks[attempt.taskId]?.task.title ?? lane?.label ?? "Worker",
		status: attempt.status,
		agentStatus: agent.status,
		modelRef: lane?.modelRef ?? (binding ? formatModelBinding(binding) : undefined),
		waitReason: lane?.waitReason,
		reason: lane?.outcomeText ?? attempt.reasonDetail ?? attempt.reasonCode,
		costUsd: lane?.costUsd,
	};
}

function requireCurrent(
	port: WorkerOperatorPort,
	target: WorkerOperatorTarget,
): { attempt: AttemptRuntimeState; snapshot: TaskRuntimeProjection } {
	if (port.isDisposed() || port.getSessionId() !== target.sessionId)
		throw new Error("The worker belongs to a different or closed session. Select it again.");
	const snapshot = port.workers.getTaskRuntimeSnapshot();
	const attempt = snapshot?.attempts[target.attemptId];
	if (
		!snapshot ||
		!attempt ||
		attempt.taskId !== target.taskId ||
		nativeAgentIdForAttempt(attempt) !== target.agentId ||
		attempt.dispatch.executionKind === "managed-process" ||
		!isCurrent(snapshot, target)
	)
		throw new Error("The worker assignment changed. Select its current attempt again.");
	return { attempt, snapshot };
}

/** Transcript access is explicit and bounded, and never substitutes another attempt's conversation. */
export function inspectOperatorWorker(
	port: WorkerOperatorPort,
	target: WorkerOperatorTarget,
	cursor = 0,
): WorkerOperatorInspection {
	const { attempt, snapshot } = requireCurrent(port, target);
	const authority = attempt.dispatch.executionContract?.worker.authority;
	const lane = port.workers.getLaneRecords().find((item) => item.attemptId === target.attemptId) as
		| LiveWorkerLaneRecord
		| undefined;
	const currentOutcome = sameOutcomeAttempt(snapshot.tasks[target.taskId]?.outcome, target.attemptId);
	const node = workerNode(snapshot, target, attempt, lane);
	const transcript = port.workers.readWorkerAgentTranscript(target.agentId, {
		cursor,
		maxMessages: 32,
		maxBytes: 48 * 1024,
	});
	requireCurrent(port, target);
	return {
		node,
		cwd: authority?.cwd,
		isolation: workerIsolation({
			worktreeLaneKey: attempt.dispatch.worktreeLaneKey ?? lane?.worktreeLaneKey,
			isolation: lane?.isolation,
		}),
		readPaths: authority?.readPaths ?? attempt.grant?.readPaths ?? [],
		writePaths: authority?.writePaths ?? attempt.grant?.writePaths ?? [],
		toolNames: authority?.toolNames ?? attempt.grant?.allowedTools ?? [],
		summary: attempt.result?.summary,
		artifacts: (attempt.result?.artifacts ?? []).slice(0, 64).map((artifact) => artifact.uri),
		changedFiles: currentOutcome?.changedFiles ?? [],
		verification: attemptVerification(snapshot, attempt),
		nextAction: attempt.result?.nextAction,
		transcript,
	};
}

/** Identity checks and the existing synchronous control admission run without an asynchronous gap. */
export function controlOperatorWorker(
	port: WorkerOperatorPort,
	target: WorkerOperatorTarget,
	command: WorkerOperatorCommand,
): WorkerOperatorControlResult {
	const { attempt, snapshot } = requireCurrent(port, target);
	const agent = snapshot.agents[target.agentId];
	if (!agent || !workerOperatorActions({ status: attempt.status, agentStatus: agent.status }).includes(command.action))
		return { accepted: false, reason: "The worker cannot accept this command in its current state." };
	switch (command.action) {
		case "steer": {
			if (!command.message.trim()) throw new Error("A worker message cannot be empty.");
			// Supply the operator’s own words while retaining parent handoff for this session worker.
			const result = port.workers.followUpSessionRootWorkerAgent(target.agentId, command.message, {
				agentWords: {},
			});
			return { accepted: result.started || result.steering, reason: result.skipReason, record: result.record };
		}
		case "interrupt": {
			const result = port.workers.interruptWorkerAgent(target.agentId, undefined, command);
			return { accepted: result.interrupted, reason: result.reason };
		}
		case "resume": {
			const result = port.workers.resumeWorkerAgent(target.agentId);
			return { accepted: result.started, reason: result.waitReason ?? result.skipReason, record: result.record };
		}
	}
}
