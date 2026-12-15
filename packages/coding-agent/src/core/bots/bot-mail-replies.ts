/**
 * A direct bot answer belongs to the outside input that preceded it. The orchestrator and workers can take their
 * reply immediately at turn end. The durable inbox settles the same reply after interruption, and freezes each
 * bot-to-bot answer before delivery. Replies never open another exchange. Room posts run only in group workers.
 */
import type { SessionEntry } from "../../kernel/session/session-entries.ts";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import type {
	BotDeliveryOptions,
	BotDeliveryOrigin,
	BotOperatorMessageDispatchResult,
} from "../delegation/bot-operator-message-options.ts";
import { interfaceText } from "../language/interface-text.ts";
import { agentMailTurnOrigin } from "../turn-origin.ts";
import { errorText } from "./bot-error-text.ts";
import { type BotInboxItem, snapshotBotInboxReply } from "./bot-inbox.ts";
import { BotReplyUndeliverable } from "./bot-inbox-send.ts";
import {
	BOT_MAIL_REF_PREFIX,
	type BotMailAddress,
	botMailAddressText,
	botMailChain,
	botMailPrompt,
	botMailRefusedText,
	MAX_BOT_MAIL_HOPS,
	parseBotMailAddress,
} from "./bot-mail.ts";
import type { BotSender } from "./bot-session-host-ports.ts";
import type { BotSessionEntry } from "./bot-session-load.ts";
import { type BotTurnEvidence, botTurnAnswer, botTurnEvidence } from "./bot-turn-evidence.ts";
import { type RootBotReply, sendRootBotReply } from "./root-bot-replies.ts";

/** The reference of the reply to the mail `ref` names; undefined when `ref` is no mail's (a reply is not answered). */
export function botMailReplyRef(ref: string | undefined): string | undefined {
	return ref?.startsWith(BOT_MAIL_REF_PREFIX) ? `reply:${ref.slice(BOT_MAIL_REF_PREFIX.length)}` : undefined;
}

/** The sender a mail's answer is written back for (the orchestrator's ask, a worker's mail), when it is such a mail. */
export function returnedMailSender(
	origin: TurnOriginRecord | undefined,
): Extract<BotMailAddress, { kind: "root" | "worker" }> | undefined {
	const from = origin?.from === undefined ? undefined : parseBotMailAddress(origin.from);
	return from?.kind === "root" || from?.kind === "worker" ? from : undefined;
}

/** What sending a turn's answers reaches of the host. */
export interface BotMailReplyHost {
	/** Writes a reply for the session that asked or whose worker mailed (`sendRootBotReply`); throws when it cannot. */
	replyToRoot(reply: RootBotReply): void;
	deliver(
		agentId: string,
		message: string,
		options: BotDeliveryOptions,
		origin: BotDeliveryOrigin,
		/** The host's own sender when absent: a refusal no loaded session sends. */
		sender?: BotSender,
	): Promise<BotOperatorMessageDispatchResult>;
	/** The metered spend of the window the transcript entry `entryId` opened (`BotSpendWindows.meteredSpendOfEntry`). */
	meteredSpendOf(entryId: string): number;
	/** An owner-facing warning: an answer did not reach where its mail came from. */
	warn(message: string): void;
}

interface BotMailTurn {
	readonly agentId: string;
	readonly branch: readonly SessionEntry[];
}

function replyWords(evidence: BotTurnEvidence | undefined) {
	const assistant = evidence?.assistant;
	return {
		answer: botTurnAnswer(assistant),
		...(assistant?.stopReason === "error" && assistant.errorMessage ? { failure: assistant.errorMessage } : {}),
	};
}

/** Send waiting root/worker replies promptly. Inbox recovery uses the same branch evidence and reply identity. */
function sendBotMailAnswers(host: BotMailReplyHost, turn: BotMailTurn, since: number): void {
	for (const evidence of botTurnEvidence(turn.branch, since)) {
		const { origin } = evidence;
		const from = returnedMailSender(origin);
		if (!from) continue;
		try {
			replyToSender(host, turn, origin, from, evidence);
		} catch (error) {
			host.warn(interfaceText().botTeam.botAskReplyNotSent(turn.agentId, errorText(error)));
		}
	}
}

/**
 * Mails `text` to the bot `to` as the reply to its mail `origin`, one hop further on: nothing for words that are no
 * mail's (a reply is not answered) or past `MAX_BOT_MAIL_HOPS`. The owner is told when it cannot be delivered.
 */
async function replyToBot(
	host: Pick<BotMailReplyHost, "deliver" | "warn">,
	agentId: string,
	to: string,
	origin: TurnOriginRecord,
	text: string,
	thirdParty: boolean,
	sender?: BotSender,
): Promise<void> {
	const ref = botMailReplyRef(origin.ref);
	const hop = (origin.hop ?? 1) + 1;
	if (ref === undefined || hop > MAX_BOT_MAIL_HOPS) return;
	const address: BotMailAddress = { kind: "bot", agentId };
	const reply = agentMailTurnOrigin({ from: botMailAddressText(address), hop, ref, shown: text, thirdParty });
	await host.deliver(to, botMailPrompt(address, hop, text, true), { mode: "queue" }, reply, sender);
}

/** Writes the reply to the orchestrator's ask or a worker's mail `origin`, with the metered spend of the turn that took it. */
function replyToSender(
	host: Pick<BotMailReplyHost, "replyToRoot" | "meteredSpendOf">,
	turn: BotMailTurn,
	origin: TurnOriginRecord,
	from: Extract<BotMailAddress, { kind: "root" | "worker" }>,
	evidence: BotTurnEvidence | undefined,
): void {
	const replyId = botMailReplyRef(origin.ref);
	if (replyId === undefined) return;
	const entryId = evidence?.entryId;
	const reply = replyWords(evidence);
	host.replyToRoot({
		replyId,
		agentId: turn.agentId,
		rootSessionId: from.sessionId,
		...(from.kind === "worker" ? { worker: from.runtime } : {}),
		hop: (origin.hop ?? 1) + 1,
		thirdParty: origin.thirdParty === true || botMailChain(turn.branch).thirdParty,
		answer: reply.answer,
		...(reply.answer.length === 0 && reply.failure !== undefined ? { failure: reply.failure } : {}),
		meteredUsd: entryId === undefined ? 0 : host.meteredSpendOf(entryId),
	});
}

/**
 * Writes the reply to the returned mail `origin` (the orchestrator's ask, a worker's mail) that the bot's session took,
 * read from its transcript: the turn that took it ended where no answer was sent (its host stopped first, or the reply
 * could not be written then). A reply written before stays as it was. Nothing for other words; throws when it cannot
 * write the reply.
 */
export async function settleReturnedMail(
	host: Pick<BotMailReplyHost, "replyToRoot" | "meteredSpendOf" | "deliver" | "warn">,
	turn: BotMailTurn,
	origin: TurnOriginRecord,
	item?: BotInboxItem,
): Promise<void> {
	const from = origin.from === undefined ? undefined : parseBotMailAddress(origin.from);
	if (!from || from.kind === "group" || botMailReplyRef(origin.ref) === undefined) return;
	let evidence: BotTurnEvidence | undefined;
	if (!item?.message.replySnapshot) {
		for (const candidate of botTurnEvidence(turn.branch)) {
			if (candidate.origin.ref !== origin.ref || candidate.origin.from !== origin.from) continue;
			evidence = candidate;
			break;
		}
	}
	if (from.kind === "bot") {
		const found = replyWords(evidence);
		const snapshot = item?.message.replySnapshot ?? {
			answer: found.answer || `The turn ended without an answer${found.failure ? `: ${found.failure}` : "."}`,
			thirdParty: origin.thirdParty === true || botMailChain(turn.branch).thirdParty,
		};
		if (item && !item.message.replySnapshot) snapshotBotInboxReply(item, snapshot);
		await replyToBot(host, turn.agentId, from.agentId, origin, snapshot.answer, snapshot.thirdParty);
		return;
	}
	replyToSender(host, turn, origin, from, evidence);
}

/**
 * Answers the sender of a mail `origin` a bot's host did not take (refused, set aside, or covered by the owner's stop)
 * that no answer comes and why (`reason`), in English for its model: a refusal reply written for the orchestrator's ask
 * or a worker's mail, and one mailed back to a bot that mailed, as its answer would be (`replyToBot`). Nothing for other
 * words; throws when it cannot write the reply.
 */
export async function refuseUntakenMail(
	host: Pick<BotMailReplyHost, "replyToRoot" | "deliver" | "warn">,
	agentId: string,
	origin: TurnOriginRecord | undefined,
	reason: string,
): Promise<void> {
	const from = origin?.from === undefined ? undefined : parseBotMailAddress(origin.from);
	if (!origin || !from) return;
	if (from.kind === "bot") {
		await replyToBot(
			host,
			agentId,
			from.agentId,
			origin,
			botMailRefusedText(agentId, "mail", reason),
			origin.thirdParty === true,
		);
		return;
	}
	const replyId = botMailReplyRef(origin.ref);
	if ((from.kind !== "root" && from.kind !== "worker") || replyId === undefined) return;
	host.replyToRoot({
		replyId,
		agentId,
		rootSessionId: from.sessionId,
		...(from.kind === "worker" ? { worker: from.runtime } : {}),
		hop: (origin.hop ?? 1) + 1,
		thirdParty: origin.thirdParty === true,
		answer: "",
		failure: reason,
		refused: true,
	});
}

/** What answering a host's mail needs of it beyond each loaded session. */
export interface BotMailAnsweringPorts {
	agentDir(): string;
	/** The clock the replies are stamped on. */
	now(): number;
	deliver: BotMailReplyHost["deliver"];
	/** An owner-facing warning of the host's own session. */
	warn(message: string): void;
}

/** A loaded bot session, as answering its mail reads it. */
export type BotMailSession = Pick<BotSessionEntry, "agentId" | "sessionManager" | "sender" | "meteredSpendOf">;

/**
 * How one host answers the mail its bots' sessions take: each ended turn's answers (`turnEnded`), a returned mail a
 * turn took and left unanswered (`settle`), and one the host did not take (`refuse`).
 */
export class BotMailAnswering {
	private readonly ports: BotMailAnsweringPorts;

	constructor(ports: BotMailAnsweringPorts) {
		this.ports = ports;
	}

	/** Writes a bot's reply for the session that asked or whose worker mailed (`sendRootBotReply`). */
	private replyToRoot(reply: RootBotReply): void {
		sendRootBotReply(
			this.ports.agentDir(),
			() => this.ports.now(),
			reply,
			(message) => this.ports.warn(message),
		);
	}

	private host(entry?: BotMailSession): BotMailReplyHost {
		return {
			replyToRoot: (reply) => this.replyToRoot(reply),
			deliver: (...args) => this.ports.deliver(...args),
			meteredSpendOf: (entryId) => entry?.meteredSpendOf(entryId) ?? 0,
			warn: (message) => (entry?.sender ?? this.ports).warn(message),
		};
	}

	turnEnded(entry: BotMailSession, since: number): void {
		const { agentId, sessionManager } = entry;
		sendBotMailAnswers(this.host(entry), { agentId, branch: sessionManager.getBranch() }, since);
	}

	/** Only an unreachable destination is terminal. An I/O failure leaves the original obligation in custody. */
	private async deliverOutcome(
		agentId: string,
		send: (host: BotMailReplyHost) => Promise<void>,
		entry?: BotMailSession,
	): Promise<boolean> {
		const host = this.host(entry);
		try {
			await send(host);
			return true;
		} catch (error) {
			host.warn(interfaceText().botTeam.botAskReplyNotSent(agentId, errorText(error)));
			return error instanceof BotReplyUndeliverable;
		}
	}

	async settle(entry: BotMailSession, origin: TurnOriginRecord | undefined, item?: BotInboxItem): Promise<boolean> {
		if (origin === undefined) return true;
		const { agentId, sessionManager } = entry;
		return this.deliverOutcome(
			agentId,
			(host) => settleReturnedMail(host, { agentId, branch: sessionManager.getBranch() }, origin, item),
			entry,
		);
	}

	refuse(agentId: string, origin: TurnOriginRecord | undefined, reason: string): Promise<boolean> {
		return this.deliverOutcome(agentId, (host) => refuseUntakenMail(host, agentId, origin, reason));
	}

	/** Finish a frozen reply without reopening a retired bot's session. */
	release(agentId: string, item: BotInboxItem, reason: string): Promise<boolean> {
		const origin = item.message.origin;
		if (!origin || !item.message.replySnapshot) return this.refuse(agentId, origin, reason);
		return this.deliverOutcome(agentId, (host) => settleReturnedMail(host, { agentId, branch: [] }, origin, item));
	}
}
