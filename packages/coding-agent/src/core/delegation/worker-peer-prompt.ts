/** Give a peer that starts a turn the same visible sender and typed identity as live mailbox delivery. */
import { type WorkerControlBody, workerControlOf } from "../../kernel/worker-control-stamp.ts";
import { dispatchPeerMessage, mailboxMessage, type WorkerPeerDispatch } from "./worker-control-transcript.ts";

export function peerTaskPrompt(dispatch: WorkerPeerDispatch, prompt: string, span: WorkerControlBody | undefined) {
	const peer = dispatchPeerMessage(dispatch);
	if (!peer) return undefined;
	const message = mailboxMessage(peer);
	const stamp = workerControlOf(message);
	if (typeof message.content !== "string" || !stamp?.body) throw new Error("Peer task has no textual mailbox body.");
	// First contact already carries a room frame. For a resumed task keep the runner's grant and reporting guidance.
	let prefix = "";
	let suffix = "";
	if (dispatch.botControl) {
		if (!span || prompt.slice(span.from, span.to) !== peer.content)
			throw new Error("Worker prompt conflicts with its admitted peer task.");
		prefix = prompt.slice(0, span.from);
		suffix = prompt.slice(span.to);
	}
	const room = dispatch.initialPeer?.room;
	return {
		text: prefix + message.content + suffix,
		body: { from: prefix.length + stamp.body.from, to: prefix.length + stamp.body.to },
		control: {
			externalEvidence: true as const,
			mailboxId: stamp.id,
			from: stamp.from,
			...(stamp.th ? { th: stamp.th } : {}),
			...(stamp.to ? { to: stamp.to } : {}),
			...(stamp.reply ? { reply: true as const } : {}),
		},
		context: (context: string) => (room ? `${context}\n\n${room}` : context),
	};
}
