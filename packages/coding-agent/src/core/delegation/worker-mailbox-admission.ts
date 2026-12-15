/**
 * What a worker attempt's admission of its mailbox messages records before the model reads them
 * (`WorkerAgentControlCoordinator.consumeHostEventMessages`, which every steer and follow-up a running attempt reads
 * passes): a third party's words a message carried taint the attempt, and the session is told which messages the attempt
 * read (`WorkerMailPort.messagesRead`), so a bot's reply a running turn reads continues its chain in that turn. Both are
 * recorded before the messages can be marked delivered, which happens only once the attempt's transcript holds them.
 */

import type { UserMessage } from "@caupulican/pi-ai";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import { isLeaderDelegationObjectiveId } from "../orchestration/delegation-ledger.ts";
import type { DurableTaskRuntime } from "../orchestration/task-runtime.ts";
import type { WorkerAgentMailbox, WorkerAgentMessage } from "./worker-agent-control.ts";
import { mailboxMessage, type WorkerControlTranscript } from "./worker-control-transcript.ts";
import type { WorkerConversation } from "./worker-conversation-store.ts";
import type { HostEventConsumingExecution } from "./worker-host-event-transport.ts";
import type { WorkerMailPort } from "./worker-mail-ledger.ts";

/** Mailbox identity and user content are kept separate from their transcript presentation. */
export interface WorkerMailboxConversationMessage {
	messageId: string;
	instructions: string;
	message: UserMessage;
	/** The third party's words the sender carried (`WorkerAgentMessage.turnOrigin`); admission records them. */
	turnOrigin?: TurnOriginRecord;
}

export function agentsWithPendingDelegation(
	agentIds: readonly string[],
	getMailbox: (agentId: string) => WorkerAgentMailbox,
	objectiveId: string,
): string[] {
	return agentIds.filter((agentId) =>
		getMailbox(agentId)
			.pending()
			.some((message) => message.delegationObjectiveId === objectiveId),
	);
}

/** Reconcile transcript delivery before projecting pending controls for a provider turn. */
export function mailboxMessagesForConversation(
	mailbox: WorkerAgentMailbox,
	conversation: WorkerConversation,
	includeFollowUp: boolean,
	runsControlMessage: ((messageId: string) => boolean) | undefined,
	acknowledge: (messageId: string) => void,
	transcript: Pick<WorkerControlTranscript, "expectation">,
	agentId: string,
	objectiveId: string,
): WorkerMailboxConversationMessage[] {
	const delegation = objectiveId && isLeaderDelegationObjectiveId(objectiveId) ? objectiveId : undefined;
	const admitted = (message: WorkerAgentMessage) =>
		message.task?.kind === "host_event" ||
		((!runsControlMessage || runsControlMessage(message.messageId)) && message.delegationObjectiveId === delegation);
	const pending = mailbox.pending().filter(admitted);
	if (pending.length === 0) return [];
	const delivered = conversation.findDeliveredWorkerControlMessageIds(
		pending
			.filter((message) => message.task?.kind !== "host_event")
			.map((message) => transcript.expectation(agentId, message)),
	);
	for (const messageId of delivered) acknowledge(messageId);
	return mailbox
		.pending()
		.filter(admitted)
		.filter((message) => message.task?.kind === "host_event" || message.kind === "steer" || includeFollowUp)
		.map((message) => ({
			messageId: message.messageId,
			instructions: message.content,
			message: mailboxMessage(message),
			...(message.turnOrigin ? { turnOrigin: message.turnOrigin } : {}),
		}));
}

/** Records what the running attempt `execution` of `agentId` admitted: the third party's words, and what it read. */
export function recordMailboxAdmission(
	runtime: Pick<DurableTaskRuntime, "recordAttemptThirdPartyWords">,
	agentId: string,
	execution: HostEventConsumingExecution,
	admitted: readonly WorkerMailboxConversationMessage[],
	messagesRead: WorkerMailPort["messagesRead"],
): void {
	if (admitted.length === 0) return;
	// A steer or follow-up carrying a third party's words taints the running attempt before the model reads it.
	const thirdParty = admitted.find((candidate) => candidate.turnOrigin?.thirdParty)?.turnOrigin;
	if (thirdParty)
		runtime.recordAttemptThirdPartyWords(execution.attemptId, execution.leaseId, execution.fencingToken, thirdParty);
	messagesRead?.(
		agentId,
		execution.attemptId,
		admitted.map(({ messageId }) => messageId),
	);
}
