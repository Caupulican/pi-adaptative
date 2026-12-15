/** Durable first-contact peer identity and mailbox projection. */

import { type BotPeerIdentity, isSameBotPeer } from "../orchestration/bot-peer.ts";
import type { AttemptRuntimeState, TaskRuntimeProjection } from "../orchestration/task-runtime.ts";
import { retainWorkerReceiptAdmission, type WorkerReceiptAdmission } from "../orchestration/worker-receipt-origin.ts";
import { attemptDelegationObjectiveId } from "./delegation-spend.ts";
import type { WorkerAgentMailbox, WorkerAgentTaskMetadata } from "./worker-agent-control.ts";
import { WorkerControlIdentityConflictError, workerAgentMessageId } from "./worker-agent-control.ts";
import type { WorkerAgentMessageOptions } from "./worker-agent-message-options.ts";
import { normalizeWorkerMessageContent } from "./worker-agent-message-options.ts";
import type { WorkerDelegationRequest } from "./worker-delegation-request.ts";

/** Reconstruct the exact mailbox obligation from its accepted durable first-contact dispatch. */
export function reconcileInitialPeerMailbox(
	attempt: AttemptRuntimeState,
	sessionId: string,
	snapshot: TaskRuntimeProjection,
	assertTarget: (key: string) => void,
	enqueue: (intent: ReturnType<typeof initialPeerMailboxIntent>) => void,
): void {
	const peer = attempt.dispatch.initialPeer;
	if (!peer) return;
	if (workerAgentMessageId(sessionId, peer.replayKey) !== attempt.dispatch.controlMessageId)
		throw new Error("First peer message identity conflicts with its dispatch.");
	assertTarget(peer.replayKey);
	enqueue(initialPeerMailboxIntent(attempt, attemptDelegationObjectiveId(attempt, snapshot)));
}

export function senderReceiptOrigin(snapshot: TaskRuntimeProjection, senderAgentId: string) {
	const attemptId = snapshot.agents[senderAgentId]?.activeAttemptId;
	return attemptId ? snapshot.attempts[attemptId]?.dispatch.receiptOrigin : undefined;
}

export function retainInitialPeerFence(
	request: WorkerDelegationRequest,
	captured: WorkerDelegationRequest,
	fence?: WorkerReceiptAdmission,
): void {
	if (!request.initialPeer) return;
	if (!captured.receiptOrigin) throw new Error("First peer admission requires its sender's receipt origin.");
	if (fence) retainWorkerReceiptAdmission(captured.receiptOrigin, fence);
}

/** Replays retain the evidence classification under which their original receipt was admitted. */
export function replayedPeerPresentation(
	mailbox: WorkerAgentMailbox,
	messageId: string,
	content: string,
	options: WorkerAgentMessageOptions,
	task?: WorkerAgentTaskMetadata,
): { externalEvidence?: true; botPeer?: BotPeerIdentity } {
	const prior = mailbox.getMessage(messageId);
	if (prior) {
		return {
			...(prior.externalEvidence ? { externalEvidence: true as const } : {}),
			...(prior.botPeer && options.botPeer ? { botPeer: options.botPeer } : {}),
		};
	}
	const intent = { ...options, content, task };
	if (mailbox.matchesControlIntent(messageId, intent))
		return { externalEvidence: options.externalEvidence, botPeer: options.botPeer };
	const legacy = { ...intent, botPeer: undefined };
	if (mailbox.matchesControlIntent(messageId, legacy)) return { externalEvidence: options.externalEvidence };
	return {};
}

export function peerPresentationForEnqueue(
	mailbox: WorkerAgentMailbox,
	parentSessionId: string,
	sessionRootAddress: string,
	replay: boolean,
	content: string,
	options: WorkerAgentMessageOptions,
	delegationObjectiveId: string | undefined,
	task?: WorkerAgentTaskMetadata,
): { externalEvidence?: true; botPeer?: BotPeerIdentity } {
	if (options.botPeer && (!options.senderAgentId || options.senderAgentId === sessionRootAddress))
		throw new Error("Bot peer identity requires an authenticated worker sender.");
	const externalEvidence = options.botPeer ? true : options.externalEvidence;
	if (!replay || !options.idempotencyKey) return { externalEvidence, botPeer: options.botPeer };
	return replayedPeerPresentation(
		mailbox,
		workerAgentMessageId(parentSessionId, options.idempotencyKey),
		content,
		{
			...options,
			...(externalEvidence ? { externalEvidence } : {}),
			...(delegationObjectiveId ? { delegationObjectiveId } : {}),
		},
		task,
	);
}

export function assertInitialPeerRecipient(
	attempt: AttemptRuntimeState,
	agentId: string,
	assertCurrent?: (id: string) => void,
): void {
	if (!attempt.dispatch.initialPeer) return;
	if (!assertCurrent) throw new Error("Group peer recovery admission is unavailable.");
	assertCurrent(agentId);
}

export function assertInitialPeerReplay(
	attempt: AttemptRuntimeState,
	message: string,
	options: WorkerAgentMessageOptions,
	snapshot: TaskRuntimeProjection,
	objectiveId: string | undefined,
): void {
	if (!snapshot.tasks[attempt.taskId] || attemptDelegationObjectiveId(attempt, snapshot) !== objectiveId)
		throw new WorkerControlIdentityConflictError("First peer message conflicts with its durable goal scope.");
	const peer = attempt.dispatch.initialPeer;
	if (
		!peer ||
		peer.senderAgentId !== options.senderAgentId ||
		peer.threadId !== options.threadId ||
		peer.expectReply !== (options.expectReply === true) ||
		peer.replayKey !== options.idempotencyKey ||
		(peer.botPeer !== undefined && !isSameBotPeer(peer.botPeer, options.botPeer)) ||
		attempt.dispatch.instructions !== normalizeWorkerMessageContent(message)
	)
		throw new Error("First peer message conflicts with its durable dispatch.");
}

export function initialPeerMailboxIntent(attempt: AttemptRuntimeState, delegationObjectiveId?: string) {
	const peer = attempt.dispatch.initialPeer;
	if (!peer) throw new Error("First peer message envelope is missing.");
	return {
		kind: "follow_up" as const,
		externalEvidence: true as const,
		...(peer.botPeer ? { botPeer: peer.botPeer } : {}),
		content: attempt.dispatch.instructions,
		senderAgentId: peer.senderAgentId,
		threadId: peer.threadId,
		expectReply: peer.expectReply,
		idempotencyKey: peer.replayKey,
		...(attempt.dispatch.receiptOrigin ? { receiptOrigin: attempt.dispatch.receiptOrigin } : {}),
		...(attempt.dispatch.turnOrigin ? { turnOrigin: attempt.dispatch.turnOrigin } : {}),
		...(delegationObjectiveId ? { delegationObjectiveId } : {}),
	};
}
