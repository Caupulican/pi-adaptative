/** Project the first peer task into one visible prompt with its mailbox identity and group context. */
import { workerControlOf } from "../../kernel/worker-control-stamp.ts";
import { mailboxMessage } from "./worker-control-transcript.ts";

export interface InitialPeerPromptInput {
	readonly room?: string;
	readonly senderAgentId: string;
	readonly threadId: string;
	readonly expectReply: boolean;
}

/** Present first-contact peer words once, with the same visible and typed identity as ordinary mailbox delivery. */
export function initialPeerPrompt(
	peer: InitialPeerPromptInput | undefined,
	messageId: string | undefined,
	instructions: string,
) {
	if (!peer) return undefined;
	if (!messageId) throw new Error("First peer task has no mailbox identity.");
	const message = mailboxMessage({
		messageId,
		kind: "follow_up",
		content: instructions,
		senderAgentId: peer.senderAgentId,
		threadId: peer.threadId,
		expectReply: peer.expectReply,
		externalEvidence: true,
		createdAt: new Date().toISOString(),
	});
	if (typeof message.content !== "string") throw new Error("First peer task is not textual.");
	return {
		text: message.content,
		body: workerControlOf(message)?.body,
		control: {
			externalEvidence: true as const,
			mailboxId: messageId,
			from: peer.senderAgentId,
			th: peer.threadId,
			...(peer.expectReply ? { reply: true as const } : {}),
		},
		context: (context: string) => (peer.room ? `${context}\n\n${peer.room}` : context),
	};
}
