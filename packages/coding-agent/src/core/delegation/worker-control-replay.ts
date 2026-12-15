/** Canonical, versioned worker control intent and its durable replay receipt. */
import { domainSha256 } from "../../kernel/utils/sha256.ts";
import type {
	WorkerAgentMessage,
	WorkerAgentMessageEnvelope,
	WorkerAgentTaskMetadata,
} from "./worker-agent-control.ts";

export interface ControlIntent {
	content: string;
	/** The delegation objective the sender addressed, including its absence for session work. */
	delegationObjectiveId?: string;
	externalEvidence?: true;
	senderAgentId?: string;
	threadId?: string;
	replyToMessageId?: string;
	expectReply?: boolean;
	task?: WorkerAgentTaskMetadata;
}

/** Version 3 binds the delegation objective, including its absence. */
type ControlDigestVersion = 1 | 2 | 3;

export function messageDigestVersion(env: WorkerAgentMessageEnvelope | undefined): ControlDigestVersion {
	return env === undefined ? 1 : env.v === 1 ? 2 : 3;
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
	digestVersion?: 2 | 3;
	deliveredAt?: string;
	failed?: true;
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
	if (version === 3) fields.push(input.delegationObjectiveId ?? null);
	return domainSha256(`pi-worker-agent-control-intent-v${version}`, JSON.stringify(fields));
}

export function receiptRecordsIntent(
	receipt: WorkerControlReplayReceipt,
	messageId: string,
	intent: ControlIntent,
): boolean {
	return receipt.intentDigest === controlDigestFor(receipt.digestVersion ?? 1, messageId, intent);
}

export function controlReplayReceipt(
	messageId: string,
	intentDigest: string,
	deliveredAt?: string,
	failed?: true,
	digestVersion?: 2 | 3,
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
