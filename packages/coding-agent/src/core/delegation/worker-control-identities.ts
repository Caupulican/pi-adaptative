/** Resolve mailbox identities against durable attempt and worker records. */
import { workerIdForAttempt } from "../orchestration/attempt-agent-identity.ts";
import type { AttemptRuntimeState, TaskRuntimeProjection } from "../orchestration/task-runtime.ts";
import type { WorkerAgentMessage } from "./worker-agent-control.ts";

/** Find the unique worker attempt admitted under one mailbox identity. */
export function controlMessageAttemptById(
	snapshot: TaskRuntimeProjection,
	agentId: string,
	messageId: string,
): AttemptRuntimeState | undefined {
	const matches = Object.values(snapshot.attempts).filter(
		(attempt) => attempt.dispatch.logicalLaneId === agentId && attempt.dispatch.controlMessageId === messageId,
	);
	if (matches.length > 1) throw new Error(`Worker control message '${messageId}' owns multiple durable attempts.`);
	return matches[0];
}

export function admittedSpecialistForControlMessage(
	snapshot: TaskRuntimeProjection,
	messageId: string,
): string | undefined {
	for (const attempt of Object.values(snapshot.attempts)) {
		const owner = attempt.dispatch.controlMessageId === messageId && workerIdForAttempt(attempt);
		if (owner) return owner;
	}
	return undefined;
}

export function controlMessageAttempt(
	snapshot: TaskRuntimeProjection,
	agentId: string,
	message: WorkerAgentMessage,
): AttemptRuntimeState | undefined {
	const attempt = controlMessageAttemptById(snapshot, agentId, message.messageId);
	if (attempt && attempt.dispatch.instructions !== message.content)
		throw new Error(`Worker control message '${message.messageId}' conflicts with its durable dispatch.`);
	return attempt;
}
