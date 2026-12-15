/** Host-written control messages in a logical worker's durable transcript: the append-or-reconcile of one control message, and the model-facing projection of a mailbox message. */

import { isDeepStrictEqual } from "node:util";
import type { UserMessage } from "@caupulican/pi-ai";
import type { OrchestrationHome } from "../../kernel/session/session-bundle-paths.ts";
import { stampWorkerControl } from "../../kernel/worker-control-stamp.ts";
import type { AgentBindingContract } from "../orchestration/contracts.ts";
import type { SpecialistContextClaim } from "../orchestration/specialist-context-ownership.ts";
import type { AttemptRuntimeState } from "../orchestration/task-runtime.ts";
import {
	type WorkerAgentActivity,
	type WorkerAgentMessage,
	type WorkerAgentTaskMetadata,
	workerAgentMessageId,
} from "./worker-agent-control.ts";
import { agentConversation, type WorkerConversationStore } from "./worker-conversation-store.ts";
import { workerHostEventMessage } from "./worker-host-event-transport.ts";
import type { WorkerControlTranscriptExpectation } from "./worker-transcript-projection.ts";

export type MandatoryTranscriptControlInput = {
	idempotencyKey: string;
	content: string;
	senderAgentId: string;
	externalEvidence?: true;
	threadId?: string;
	replyToMessageId?: string;
	task: WorkerAgentTaskMetadata;
};

interface WorkerControlTranscriptOptions {
	readonly agentDir: string;
	readonly orchestrationHome: OrchestrationHome;
	readonly parentSessionId: string;
	getConversationClaim?(agent: AgentBindingContract): SpecialistContextClaim | undefined;
}

interface WorkerControlTranscriptPort {
	readonly options: WorkerControlTranscriptOptions;
	readonly conversations: WorkerConversationStore;
	readonly activityForAgent: (agent: AgentBindingContract) => WorkerAgentActivity;
	readonly getControlAttempt: (agentId: string, messageId: string) => AttemptRuntimeState | undefined;
}

export function mailboxMessage(message: WorkerAgentMessage): UserMessage {
	if (message.task?.kind === "host_event") return workerHostEventMessage(message.task.binding, message.content);
	const metadata = [
		message.senderAgentId ? `from=${message.senderAgentId}` : undefined,
		message.threadId ? `thread=${message.threadId}` : undefined,
		message.replyToMessageId ? `replyTo=${message.replyToMessageId}` : undefined,
		message.expectReply ? "replyExpected=true" : undefined,
	].filter((value): value is string => value !== undefined);
	const header = `[Worker control ${message.messageId}${metadata.length > 0 ? ` ${metadata.join(" ")}` : ""}]\n`;
	const projected: UserMessage = {
		role: "user",
		content: `${header}${message.content}`,
		timestamp: Date.now(),
	};
	// The rendered text is for the model; everything that must recognize this message reads its typed identity.
	stampWorkerControl(projected, {
		v: 1,
		k: message.kind,
		id: message.messageId,
		...(message.senderAgentId ? { from: message.senderAgentId } : {}),
		...(message.threadId ? { th: message.threadId } : {}),
		...(message.replyToMessageId ? { to: message.replyToMessageId } : {}),
		...(message.expectReply ? { reply: true as const } : {}),
		...(message.externalEvidence ? { externalEvidence: true as const } : {}),
		body: { from: header.length, to: header.length + message.content.length },
	});
	return projected;
}

/** Bind the projected control to the durable first-peer dispatch, if this message started one. */
export function workerControlTranscriptExpectation(
	message: WorkerAgentMessage,
	projected: UserMessage,
	attempt: AttemptRuntimeState | undefined,
	parentSessionId: string,
): WorkerControlTranscriptExpectation {
	if (typeof projected.content !== "string") throw new Error("Worker control transcript projection is not textual.");
	const base = {
		messageId: message.messageId,
		content: projected.content,
		...(message.externalEvidence ? { externalEvidence: true as const } : {}),
	};
	const peer = attempt?.dispatch.initialPeer;
	if (!peer) {
		// A first-peer mailbox entry has no independent task intent. Its dispatch is the only authority to deliver it.
		if (message.externalEvidence && message.task === undefined)
			throw new Error("First peer mailbox dispatch is unavailable.");
		return base;
	}
	if (
		attempt.dispatch.controlMessageId !== message.messageId ||
		workerAgentMessageId(parentSessionId, peer.replayKey) !== message.messageId ||
		attempt.dispatch.instructions !== message.content ||
		message.externalEvidence !== true ||
		peer.senderAgentId !== message.senderAgentId ||
		peer.threadId !== message.threadId ||
		peer.expectReply !== (message.expectReply === true) ||
		message.replyToMessageId !== undefined ||
		message.task !== undefined ||
		!isDeepStrictEqual(attempt.dispatch.receiptOrigin, message.receiptOrigin) ||
		!isDeepStrictEqual(attempt.dispatch.turnOrigin, message.turnOrigin)
	)
		throw new Error("First peer mailbox identity conflicts with its durable dispatch.");
	return {
		...base,
		body: attempt.dispatch.instructions,
		from: peer.senderAgentId,
		th: peer.threadId,
		...(peer.expectReply ? { reply: true as const } : {}),
		attemptId: attempt.attemptId,
	};
}

/** Writes host-written control messages into a worker's transcript; the coordinator supplies the claim and admission. */
export class WorkerControlTranscript {
	private readonly port: WorkerControlTranscriptPort;

	constructor(port: WorkerControlTranscriptPort) {
		this.port = port;
	}

	expectation(agentId: string, message: WorkerAgentMessage, projected = mailboxMessage(message)) {
		return workerControlTranscriptExpectation(
			message,
			projected,
			this.port.getControlAttempt(agentId, message.messageId),
			this.port.options.parentSessionId,
		);
	}

	open(target: AgentBindingContract, access: "inspect" | "write") {
		const options = agentConversation(this.port.options, target);
		if (access === "write") options.projectClaim = this.port.options.getConversationClaim?.(target);
		return this.port.conversations.open(options);
	}

	deliverMandatoryControlToRetiredTranscript(
		target: AgentBindingContract,
		input: MandatoryTranscriptControlInput,
	): string {
		if (target.status !== "retired" || this.port.activityForAgent(target) === "active") {
			throw new Error("Mandatory transcript fallback requires a terminal logical worker target.");
		}
		const delivery = this.reconcileMandatoryControlTranscript(target, input, true);
		return delivery.messageId;
	}

	reconcileMandatoryControlTranscript(
		target: AgentBindingContract,
		input: MandatoryTranscriptControlInput,
		appendIfMissing: boolean,
	): { messageId: string; delivered: boolean } {
		const messageId = workerAgentMessageId(this.port.options.parentSessionId, input.idempotencyKey);
		return this.reconcileControlTranscript(
			target,
			{
				messageId,
				kind: "follow_up",
				content: input.content,
				...(input.externalEvidence ? { externalEvidence: true as const } : {}),
				senderAgentId: input.senderAgentId,
				...(input.threadId ? { threadId: input.threadId } : {}),
				...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
				task: input.task,
				createdAt: new Date().toISOString(),
			},
			appendIfMissing,
		);
	}

	reconcileControlTranscript(
		target: AgentBindingContract,
		message: WorkerAgentMessage,
		appendIfMissing: boolean,
	): { messageId: string; delivered: boolean } {
		const messageId = message.messageId;
		if (!target.resumeContext.sessionFile) {
			if (appendIfMissing) {
				throw new Error("Mandatory transcript fallback target has no durable session transcript.");
			}
			return { messageId, delivered: false };
		}
		const projected = mailboxMessage(message);
		const expectation = this.expectation(target.agentId, message, projected);
		const mayAppend = appendIfMissing && expectation.attemptId === undefined;
		const conversation = this.open(target, mayAppend ? "write" : "inspect");
		// A first-peer turn owns one task row. Only its attempt executor may write that row.
		const reconciliation = conversation.reconcileWorkerControlMessage(expectation, projected, mayAppend);
		return { messageId, delivered: reconciliation.delivered };
	}
}
