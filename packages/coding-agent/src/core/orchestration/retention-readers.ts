/** Read mailboxes afresh without claiming them. An unreadable mailbox may hold work and must never permit pruning. */

import type { OrchestrationHome } from "../../kernel/session/session-bundle-paths.ts";
import { WorkerAgentMailbox, type WorkerAgentMessage } from "../delegation/worker-agent-control.ts";

interface MailboxScope {
	readonly agentDir: string;
	readonly orchestrationHome: OrchestrationHome;
	readonly sessionId: string;
	readonly warn: (message: string) => void;
}

function pendingMessages(scope: MailboxScope, agentId: string): WorkerAgentMessage[] | undefined {
	const { agentDir, orchestrationHome, sessionId } = scope;
	try {
		return new WorkerAgentMailbox({ agentDir, orchestrationHome, parentSessionId: sessionId, agentId }).pending();
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		scope.warn(
			`Orchestration retention: the worker mailbox of agent ${agentId} does not read (${reason}); its work is kept.`,
		);
		return undefined;
	}
}

export function hasPendingControlMessages(scope: MailboxScope, agentId: string): boolean {
	const messages = pendingMessages(scope, agentId);
	return messages === undefined || messages.length > 0;
}

/** An unreadable mailbox holds every objective because its pending messages cannot be attributed. */
export function delegatedMessagesPending(
	scope: MailboxScope,
	agentIds: readonly string[],
): (objectiveId: string) => boolean {
	const filed = new Set<string>();
	for (const agentId of agentIds) {
		const messages = pendingMessages(scope, agentId);
		if (messages === undefined) return () => true;
		for (const message of messages) {
			if (message.delegationObjectiveId !== undefined) filed.add(message.delegationObjectiveId);
		}
	}
	return (objectiveId) => filed.has(objectiveId);
}
