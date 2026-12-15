/** Frozen bot names for a peer handoff. Runtime identities and room membership still authorize delivery. */
import { readWireRecord } from "../../kernel/wire-record.ts";
import { isBotId } from "../delegation/bot-runtime-bindings.ts";

export interface BotPeerIdentity {
	readonly sender: string;
	readonly recipient: string;
}

const fields = new Set(["sender", "recipient"]);

/** Admit only exact local bot handles, never a display name, worker id or free-form label. */
export function parseBotPeer(value: unknown): BotPeerIdentity {
	const record = readWireRecord(value, fields);
	if (
		!record ||
		typeof record.sender !== "string" ||
		typeof record.recipient !== "string" ||
		!isBotId(record.sender) ||
		!isBotId(record.recipient) ||
		record.sender === record.recipient
	)
		throw new TypeError("Invalid bot peer identity.");
	return { sender: record.sender, recipient: record.recipient };
}

export function reverseBotPeer(peer: BotPeerIdentity): BotPeerIdentity {
	return { sender: peer.recipient, recipient: peer.sender };
}

export function isSameBotPeer(a: BotPeerIdentity | undefined, b: BotPeerIdentity | undefined): boolean {
	return a?.sender === b?.sender && a?.recipient === b?.recipient;
}
