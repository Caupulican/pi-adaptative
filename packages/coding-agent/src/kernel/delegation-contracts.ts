/** Structural Layer 0 contracts replacing L2B -> L3 `core/delegation/*` and `core/bots/*` type/constant edges without pulling delegation runtime modules into L0 or L2B. */

export { BOT_MESSAGE_TOOL_NAME } from "./tool-contracts/tool-names.ts";

export const MAX_WORKER_CLAIM_BLOCKER_CHARS = 1_000;

/** Minimal structural surface of `core/delegation/bot-message-contract.ts` `BotMessageBroker`. */
export interface BotMessageBrokerRef {
	readonly sessionRootOnly?: true;
	openReplyCount(): number;
	list(teamId?: string, replyToMessageId?: string, offset?: number): unknown;
	send(
		agentId: string,
		message: string,
		expectReply: boolean,
		invocationId: string,
		teamId?: string,
	): Promise<unknown>;
	reply(messageId: string, message: string, teamId?: string, invocationId?: string): unknown;
	askRoot?(question: string, invocationId?: string): Promise<unknown>;
}

/** Minimal structural surface of `core/delegation/worker-parent-ceiling.ts` `WorkerCeilingSource`. */
export interface WorkerCeilingSourceRef {
	getSessionConfinement?():
		| {
				readonly readRoots?: readonly string[];
				readonly writeRoots?: readonly string[];
				readonly deniedRoots?: readonly string[];
		  }
		| undefined;
	getForegroundToolNames?(): readonly string[];
}
