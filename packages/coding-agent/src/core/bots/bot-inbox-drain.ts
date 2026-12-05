/**
 * How the host holding a bot's lock takes the bot's inbox (`bot-inbox.ts`): every waiting message, oldest first, given to
 * the bot's loaded session, the owner's words as the owner's and a mail record under its origin. A mail record is given
 * only to an idle session and stays until the turn that took it is over, so a mail that waits behind a running turn is
 * never held in the session's own queue, whose record keeps no origin, and is given under its origin after a restart. A message the session accepted leaves the queue; one it refused is kept as
 * a refused record with its reason, which every session's chat shows, and the host's own session is warned. The owner's
 * stop is taken before any message, at every pass while one waits: a message waits behind a stop not taken. One pass runs
 * per bot at a time; a change during a pass reads the inbox again when it ends. Passes start when the session is loaded,
 * when the home watch sees a message written and, while that watch does not run, on a timer.
 */
import { existsSync } from "node:fs";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import { interfaceText } from "../language/interface-text.ts";
import type { TimerPort } from "../util/timer-port.ts";
import { errorText } from "./bot-error-text.ts";
import {
	type BotInboxMessage,
	botInboxStopWaiting,
	botInboxWaiting,
	markBotInboxMailGiven,
	readBotInbox,
	readBotInboxGiven,
	refuseBotInboxMessage,
	takeBotInboxMessage,
	tellUnreadableInboxRecord,
} from "./bot-inbox.ts";
import { botFailureForModel } from "./bot-owner-error.ts";

/** How often the inboxes of the hosted bots are read while the home watch does not run. */
const INBOX_POLL_MS = 5 * 1000;

export interface BotInboxDrainPorts {
	agentDir(): string;
	timers(): TimerPort;
	/** Whether the home watch runs (it announces each message written). */
	watching(): boolean;
	/** The bots whose sessions this host runs now. */
	hosted(): readonly string[];
	/**
	 * Gives one message to the bot's loaded session, or leaves it waiting. Resolves `take` once the record may leave the
	 * queue (given, or a mail its transcript already holds), `given` for a mail record the session took, kept as given
	 * until its turn ends, `keep` for a mail record that waits while the session runs, `gone` when no session of the bot
	 * is loaded here any more (the message waits for the next host); rejects with the session's refusal.
	 */
	give(agentId: string, message: BotInboxMessage): Promise<BotInboxGiven>;
	/**
	 * Writes the reply a mail record given before this pass owes (the orchestrator's ask, a worker's mail:
	 * `settleReturnedMail`), read from the bot's transcript, before the record leaves: false when it could not be written,
	 * which keeps the record for the next pass. True for any other record.
	 */
	settleGiven(agentId: string, message: BotInboxMessage): boolean;
	/** Answers the sender of a mail the session refused, or set aside, that no answer comes (`refuseUntakenMail`). */
	refuseMail(agentId: string, origin: TurnOriginRecord | undefined, reason: string): void;
	/** Whether the bot's loaded session runs a turn or holds input; undefined when none is loaded here. */
	busy(agentId: string): boolean | undefined;
	/** Monotonic stop epoch advanced whenever a stop cancels active/waiting work for `agentId`. */
	stopEpoch?(agentId: string): number;
	/**
	 * Takes the owner's stops waiting for the bot (`bot-stop.ts`) in its loaded session: false when none is loaded here or
	 * they could not be taken (the host tells the owner and tries again); the bot's messages wait then.
	 */
	takeStops(agentId: string): boolean;
	/** An owner-facing warning of the host's own session. */
	warn(message: string): void;
	/** The bot's chat changed (a message left the queue). */
	changed(agentId: string): void;
}

/** What became of one message a pass gave (`BotInboxDrainPorts.give`). */
export type BotInboxGiven = "take" | "given" | "keep" | "gone";

/** Per-entry stop epoch and live submission counter shared with {@link BotSessionHost}. */
export class BotEntryGates<T extends object> {
	private readonly gates = new WeakMap<T, { stops: number; submitted: number }>();

	for(entry: T): { stops: number; submitted: number } {
		let gate = this.gates.get(entry);
		if (!gate) {
			gate = { stops: 0, submitted: 0 };
			this.gates.set(entry, gate);
		}
		return gate;
	}

	stopEpoch(entry: T | undefined): number {
		return entry ? this.for(entry).stops : 0;
	}
}

/** Runs one bot prompt submission and resolves on preflight acceptance while keeping `settled` running until end. */
export async function awaitBotPromptAcceptance(
	submit: (preflight: (accepted: boolean, e?: { reason?: string }) => void) => Promise<void>,
	onAcceptedFailure: (error: unknown) => void,
	onSettled: () => void,
): Promise<{ accepted: boolean; reason?: string }> {
	let wasAccepted = false;
	let accept: (accepted: boolean, reason?: string) => void = () => {};
	const accepted = new Promise<{ accepted: boolean; reason?: string }>((resolve) => {
		accept = (value, reason) => {
			wasAccepted ||= value;
			resolve({ accepted: value, ...(reason ? { reason } : {}) });
		};
	});
	void submit((ok, e) => accept(ok, e?.reason))
		.then(
			() => accept(false),
			(error: unknown) => {
				if (wasAccepted) onAcceptedFailure(error);
				else accept(false, errorText(error));
			},
		)
		.finally(onSettled);
	return accepted;
}

export class BotInboxDrain {
	private readonly ports: BotInboxDrainPorts;
	/** The bots whose inbox a pass is taking now: whether a change asked for another read when it ends, and its end. */
	private readonly passes = new Map<string, { again: boolean; done?: Promise<void> }>();
	private poll: unknown;
	/** What the poll last told for each bot whose inbox it did not take: one cause is told once. */
	private readonly toldNotTaken = new Map<string, string>();
	private stopped = false;

	constructor(ports: BotInboxDrainPorts) {
		this.ports = ports;
	}

	/**
	 * Takes the bot's inbox now, resolving once it was taken; a pass already running reads it again when it ends, and this
	 * resolves then.
	 */
	async drain(agentId: string): Promise<void> {
		if (this.stopped) return;
		const running = this.passes.get(agentId);
		if (running) {
			running.again = true;
			return running.done;
		}
		const pass: { again: boolean; done?: Promise<void> } = { again: false };
		this.passes.set(agentId, pass);
		pass.done = this.passesOf(agentId, pass).finally(() => this.passes.delete(agentId));
		return pass.done;
	}

	/** The passes of one drain: again while a change asked for another read during the last. */
	private async passesOf(agentId: string, pass: { again: boolean }): Promise<void> {
		do {
			pass.again = false;
			if (!(await this.pass(agentId))) return;
		} while (pass.again && !this.stopped);
	}

	/** One read of the inbox, every message given in order; false when the bot's session is no longer loaded here. */
	private async pass(agentId: string): Promise<boolean> {
		const agentDir = this.ports.agentDir();
		const words = interfaceText().botTeam;
		if (botInboxStopWaiting(agentDir, agentId) && !this.ports.takeStops(agentId)) return false;
		const stopEpoch = this.ports.stopEpoch?.(agentId);
		const busy = this.ports.busy(agentId);
		if (busy === undefined) return false;
		const unreadable = tellUnreadableInboxRecord(
			agentId,
			(message) => this.ports.warn(message),
			(origin, reason) => this.ports.refuseMail(agentId, origin, reason),
		);
		// The mail given before this pass: an idle session has ended the turns that took it, and each is answered.
		if (!busy)
			for (const item of readBotInboxGiven(agentDir, agentId, unreadable))
				if (this.ports.settleGiven(agentId, item.message)) takeBotInboxMessage(item);
		const items = readBotInbox(agentDir, agentId, unreadable);
		const stopIntervened = (): boolean =>
			this.ports.stopEpoch?.(agentId) !== stopEpoch || botInboxStopWaiting(agentDir, agentId);
		for (const item of items) {
			if (this.stopped) return false;
			if (stopIntervened() || !existsSync(item.file)) {
				const active = this.passes.get(agentId);
				if (active) active.again = true;
				break;
			}
			let given: BotInboxGiven;
			try {
				given = await this.ports.give(agentId, item.message);
			} catch (error) {
				const intervened = stopIntervened();
				if (intervened) {
					const active = this.passes.get(agentId);
					if (active) active.again = true;
					if (!existsSync(item.file) || botInboxStopWaiting(agentDir, agentId)) break;
				}
				const reason = errorText(error);
				// The sender of a mail (the orchestrator, a worker, a bot) is answered first, in English for its model.
				this.ports.refuseMail(agentId, item.message.origin, errorText(botFailureForModel(error)));
				refuseBotInboxMessage(agentDir, item, reason, this.ports.timers().now());
				this.ports.warn(words.botInboxRefused(agentId, reason));
				this.ports.changed(agentId);
				if (intervened) break;
				continue;
			}
			if (given === "gone") return false;
			if (given === "keep") {
				if (stopIntervened()) {
					const active = this.passes.get(agentId);
					if (active) active.again = true;
					break;
				}
				continue;
			}
			if (given === "given") markBotInboxMailGiven(item);
			else takeBotInboxMessage(item);
			this.ports.changed(agentId);
			if (item.message.phone?.action === "stop" || stopIntervened()) {
				this.passes.get(agentId)!.again = true;
				break; // The stop may have removed or superseded waiting records from this snapshot.
			}
		}
		return true;
	}

	/**
	 * While the home watch does not run, reads the hosted bots' inboxes on a timer: nothing else tells this host a message
	 * or a stop was written. Armed again after each read while it hosts a bot.
	 */
	arm(): void {
		if (this.poll !== undefined || this.stopped || this.ports.hosted().length === 0 || this.ports.watching()) return;
		const timers = this.ports.timers();
		this.poll = timers.setTimeout(() => {
			this.poll = undefined;
			const agentDir = this.ports.agentDir();
			for (const agentId of this.ports.hosted()) {
				let waits: boolean;
				try {
					waits = botInboxWaiting(agentDir, agentId) || botInboxStopWaiting(agentDir, agentId);
				} catch (error) {
					// Its inbox does not list: the other bots' are read, and this one again at the next poll.
					this.tellNotTaken(agentId, error);
					continue;
				}
				if (!waits) this.toldNotTaken.delete(agentId);
				else
					void this.drain(agentId).then(
						() => this.toldNotTaken.delete(agentId),
						(error: unknown) => this.tellNotTaken(agentId, error),
					);
			}
			this.arm();
		}, INBOX_POLL_MS);
	}

	/** The bot's inbox was not taken on the poll (`error`): told once per cause, until a poll reads it clean again. */
	private tellNotTaken(agentId: string, error: unknown): void {
		const message = interfaceText().botTeam.botInboxNotTaken(agentId, errorText(error));
		if (this.toldNotTaken.get(agentId) !== message) this.ports.warn(message);
		this.toldNotTaken.set(agentId, message);
	}

	/** No pass starts after it, and the timer ends. */
	stop(): void {
		this.stopped = true;
		if (this.poll !== undefined) this.ports.timers().clearTimeout(this.poll);
		this.poll = undefined;
	}
}
