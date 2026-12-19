import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import type { BotMailSent } from "../bots/bot-mail.ts";
import type { BotPeerIdentity } from "../orchestration/bot-peer.ts";
import type { WorkerReceiptOrigin } from "../orchestration/worker-receipt-origin.ts";
import type { SenderTurn } from "./goal-mail.ts";
import type { LeadRequest, LeadResult } from "./leader-delegation.ts";
import type { WorkerAgentControlPort, WorkerAgentReplyResult } from "./worker-agent-control.ts";

/** Trusted peer send, captured before asynchronous group worker admission. */
export interface GroupPeerSend {
	readonly botPeer?: BotPeerIdentity;
	readonly senderAgentId: string;
	readonly threadId: string;
	readonly expectReply: boolean;
	readonly replayKey: string;
	readonly turnOrigin?: TurnOriginRecord;
	readonly receiptOrigin?: WorkerReceiptOrigin;
	readonly delegationObjectiveId?: string;
}

export { BOT_MESSAGE_TOOL_NAME } from "../../kernel/tool-contracts/tool-names.ts";

/** A question a leader put to the orchestrator in the middle of its goal: the id it was filed under. */
export interface BotAskRootResult {
	readonly askId: string;
}

/**
 * What a leader's send to one of its own bots did, when that bot had no live runtime and was started as the leader's
 * child: `handled: false` leaves the send to the ordinary mailbox path (a live bot, or a bot the leader did not make).
 */
export type BotOwnedStartOutcome =
	| { readonly handled: false }
	| { readonly handled: true; readonly accepted: boolean; readonly detail: string };

export interface BotMessagePeer {
	agentId: string;
	displayName: string;
	state: string;
	available: boolean;
	/** Present when the current turn cannot use this bot's otherwise available route. */
	reason?: string;
	/** Set on a bot the owner made a leader: the one to ask for a new bot. */
	leader?: true;
}

export interface BotOpenReplyRequest {
	readonly replyToMessageId: string;
	readonly sender: string;
	readonly untrustedText: string;
	readonly totalChars: number;
}

export type BotMessageList = ReturnType<BotMessageDirectory["list"]> & {
	readonly openRequests?: BotOpenReplyRequest[];
	readonly totalOpenRequests?: number;
	readonly nextOffset?: number;
};

/** Where a send to a bot goes: its live worker runtime, or the session of a bot that answers in one of its own. */
export type BotMessageTarget =
	| { readonly kind: "worker"; readonly runtime: string; readonly botPeer?: BotPeerIdentity }
	| { readonly kind: "group-inactive"; readonly agentId: string; readonly botPeer?: BotPeerIdentity }
	| { readonly kind: "session"; readonly agentId: string };

/** A send mailed to a bot's own session (`messageId`: the mail's id); the bot's answer comes back to the sender on its own. */
export interface BotSessionMailSent extends BotMailSent {
	readonly messageId: string;
	readonly detail: string;
}

/** One send mailed to a bot that answers in a session of its own (`BotMessageDirectory.mailSession`). */
export interface BotSessionMailInput {
	readonly agentId: string;
	readonly message: string;
	/** The send's replay key, which the mail id derives from. */
	readonly replayKey: string;
	/** A third party's words reached the sender's run. */
	readonly thirdParty: boolean;
	readonly teamId?: string;
	/** The live turn determines the reply chain and whether a separate session can accept the words. */
	readonly turn?: SenderTurn;
}

/** Parent-owned alias resolution, fenced to the sender's exact execution and branch. */
export interface BotMessageDirectory {
	/** Set where the sender reaches no bot or group and only replies to its own session root. */
	readonly sessionRootOnly?: true;
	assertCurrent(): void;
	list(
		teamId?: string,
		turn?: SenderTurn,
	): {
		groups: { teamId: string; name: string }[];
		totalGroups: number;
		peers: BotMessagePeer[];
		total: number;
	};
	resolve(agentId: string, teamId?: string): BotMessageTarget;
	/**
	 * Mails the words to a bot that answers in a session of its own, as the sender's (`workerMail`): a third party's when
	 * `thirdParty`, under the mail id its replay key derives. A leader goal cannot delegate to a separate session.
	 */
	mailSession(input: BotSessionMailInput): Promise<BotSessionMailSent>;
	startGroupPeer?(
		agentId: string,
		message: string,
		peer: GroupPeerSend,
	): Promise<ReturnType<WorkerAgentControlPort["followUpWorkerAgent"]>>;
	threadId(teamId?: string): string | undefined;
	/** Fenced roster view for one synchronous mailbox read or one reply; never retain across operations. */
	replyAuthorizer(teamId?: string): (threadId: string | undefined, sender: string | undefined) => void;
	recordSent(messageId: string, target: string, message: string): void;
	/** Present only for a leader: asks the orchestrator a question in the middle of its goal; the goal stays open. */
	askRoot?(question: string, idempotencyKey?: string): Promise<BotAskRootResult>;
	/** Present only for a leader: starts one of its own bots with no live runtime as the leader's child. */
	startOwnedBot?(agentId: string, message: string, invocationId: string): Promise<BotOwnedStartOutcome>;
	/** Present only for a leader whose goal may hand a part on: the leader handed a nested goal to a leader of its own. */
	lead?(request: LeadRequest, idempotencyKey?: string): LeadResult;
	/** Present only for a leader: sends to a leader it handed a goal to, as an update to that goal. False when that leader is not one of its goals. */
	sendToSubLeader?(agentId: string, message: string, idempotencyKey?: string): Promise<boolean>;
	/** The live leader that created the sender, when one did: the one it asks first. */
	ownLeader(): string | undefined;
}

/** No lifecycle controls or caller-selected sender identities cross this port. */
export interface BotMessageBroker {
	/** Restrict discovery and replies to requests from this worker’s own session root. */
	readonly sessionRootOnly?: true;
	openReplyCount(): number;
	list(teamId?: string, replyToMessageId?: string, offset?: number): BotMessageList;
	send(
		agentId: string,
		message: string,
		expectReply: boolean,
		invocationId: string,
		teamId?: string,
	): Promise<ReturnType<WorkerAgentControlPort["followUpWorkerAgent"]> | BotSessionMailSent>;
	reply(messageId: string, message: string, teamId?: string, invocationId?: string): WorkerAgentReplyResult;
	/** Present only for a leader: the orchestrator is asked now; its answer arrives as the leader's next turn. */
	askRoot?(question: string, invocationId?: string): Promise<BotAskRootResult>;
	/** Present only for a leader: starts one of its own bots with no live runtime as the leader's child. */
	startOwnedBot?(agentId: string, message: string, invocationId: string): Promise<BotOwnedStartOutcome>;
	/** Present only for a leader whose goal may hand a part on: the leader handed a nested goal to a leader of its own. */
	lead?(request: LeadRequest, invocationId?: string): LeadResult;
	/** Present only for a leader: sends to a leader it handed a goal to, as an update to that goal. False when that leader is not one of its goals. */
	sendToSubLeader?(agentId: string, message: string, invocationId?: string): Promise<boolean>;
	ownLeader(): string | undefined;
}
