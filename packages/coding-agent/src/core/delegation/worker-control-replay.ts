/** Canonical, versioned worker control intent and its durable replay receipt. */
import { domainSha256 } from "../../kernel/utils/sha256.ts";
import { type BotPeerIdentity, parseBotPeer } from "../orchestration/bot-peer.ts";
import { hasOnlyKeys, isRecordObject, isSha256Hex } from "../util/value-guards.ts";
import { readMailboxTransition } from "./replay-safe-mailbox-bounds.ts";
import { sessionRootAddress } from "./session-root-mailbox.ts";
import type {
	WorkerAgentMessage,
	WorkerAgentMessageEnvelope,
	WorkerAgentMessageKind,
	WorkerAgentTaskMetadata,
} from "./worker-agent-control.ts";

export interface ControlIntent {
	content: string;
	/** The delegation objective the sender addressed, including its absence for session work. */
	delegationObjectiveId?: string;
	externalEvidence?: true;
	botPeer?: BotPeerIdentity;
	senderAgentId?: string;
	threadId?: string;
	replyToMessageId?: string;
	expectReply?: boolean;
	task?: WorkerAgentTaskMetadata;
}

/** Version 3 binds the delegation objective, including its absence. */
type ControlDigestVersion = 1 | 2 | 3 | 4;

export function parseControlEnvelope(
	value: unknown,
	kind: WorkerAgentMessageKind,
): WorkerAgentMessageEnvelope | undefined {
	if (value === undefined) return undefined;
	if (
		!isRecordObject(value) ||
		!Object.keys(value).every((field) => field === "v" || field === "k") ||
		(value.v !== 1 && value.v !== 2 && value.v !== 3) ||
		value.k !== kind
	)
		throw new Error("Worker agent mailbox contains an invalid message envelope.");
	return { v: value.v, k: kind };
}

/** Peer aliases are host evidence attached only to a worker-originated, non-owner control. */
export function normalizeControlBotPeer(
	value: unknown,
	sender: unknown,
	evidence: unknown,
	ownerDirect?: unknown,
	parentSessionId?: string,
): BotPeerIdentity | undefined {
	if (value === undefined) return undefined;
	const peer = parseBotPeer(value);
	if (
		typeof sender !== "string" ||
		!sender.trim() ||
		evidence !== true ||
		ownerDirect !== undefined ||
		(parentSessionId !== undefined && sender === sessionRootAddress(parentSessionId))
	)
		throw new TypeError("Bot peer identity requires a worker sender, external evidence and no owner-direct flag.");
	return peer;
}

/** Version 3 and the peer identity must occur together; keyed receipts also bind their contents. */
export function validateControlBotPeer(
	message: WorkerAgentMessage,
	parentSessionId: string,
): BotPeerIdentity | undefined {
	const peer = normalizeControlBotPeer(
		message.botPeer,
		message.senderAgentId,
		message.externalEvidence,
		message.ownerDirect,
		parentSessionId,
	);
	if ((message.env?.v === 3) !== (peer !== undefined))
		throw new Error("Worker agent mailbox bot peer envelope conflicts with its identity.");
	return peer;
}

export function messageDigestVersion(env: WorkerAgentMessageEnvelope | undefined): ControlDigestVersion {
	return env === undefined ? 1 : env.v === 1 ? 2 : env.v === 2 ? 3 : 4;
}

export function messageReplayReceipt(message: WorkerAgentMessage): WorkerControlReplayReceipt {
	const version = messageDigestVersion(message.env);
	return controlReplayReceipt(
		message.messageId,
		controlDigestFor(version, message.messageId, message),
		message.deliveredAt,
		undefined,
		version === 1 ? undefined : version,
	);
}

export interface WorkerControlReplayReceipt {
	kind: "control";
	messageId: string;
	intentDigest: string;
	/** Absent means version 1. */
	digestVersion?: 2 | 3 | 4;
	deliveredAt?: string;
	failed?: true;
}

/** Strictly decode persisted receipt evidence, including its original digest version. */
export function parseControlReplayReceipt(
	receipt: Record<string, unknown>,
	messageId: string,
): WorkerControlReplayReceipt {
	const version = receipt.digestVersion;
	if (
		!isSha256Hex(receipt.intentDigest) ||
		!hasOnlyKeys(receipt, ["kind", "messageId", "intentDigest", "digestVersion", "deliveredAt", "failed"]) ||
		(version !== undefined && version !== 2 && version !== 3 && version !== 4) ||
		(receipt.failed !== undefined && (receipt.failed !== true || receipt.deliveredAt !== undefined))
	)
		throw new Error("Worker agent mailbox contains invalid control replay receipt state.");
	return controlReplayReceipt(
		messageId,
		receipt.intentDigest,
		readMailboxTransition(receipt.deliveredAt, "Worker agent mailbox message replay delivery"),
		receipt.failed === true ? true : undefined,
		version,
	);
}

export function controlDigestFor(version: ControlDigestVersion, messageId: string, input: ControlIntent): string {
	const fields: unknown[] = [
		input.content,
		input.senderAgentId ?? null,
		input.threadId ?? null,
		input.replyToMessageId ?? null,
		input.expectReply === true,
		input.task ?? null,
	];
	if (input.externalEvidence === true) fields.push({ externalEvidence: true });
	if (version >= 2) fields.unshift({ v: 1, id: messageId });
	if (version >= 3) fields.push(input.delegationObjectiveId ?? null);
	if (version === 4) fields.push(input.botPeer ?? null);
	return domainSha256(`pi-worker-agent-control-intent-v${version}`, JSON.stringify(fields));
}

export function receiptRecordsIntent(
	receipt: WorkerControlReplayReceipt,
	messageId: string,
	intent: ControlIntent,
): boolean {
	return (
		(receipt.digestVersion === 4) === (intent.botPeer !== undefined) &&
		receipt.intentDigest === controlDigestFor(receipt.digestVersion ?? 1, messageId, intent)
	);
}

export function controlReplayReceipt(
	messageId: string,
	intentDigest: string,
	deliveredAt?: string,
	failed?: true,
	digestVersion?: 2 | 3 | 4,
): WorkerControlReplayReceipt {
	return {
		kind: "control",
		messageId,
		intentDigest,
		...(digestVersion !== undefined ? { digestVersion } : {}),
		...(deliveredAt ? { deliveredAt } : {}),
		...(failed ? { failed } : {}),
	};
}
