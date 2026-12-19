/**
 * The orchestrator's side of the bots: its `bot` tool (bot and group commands) and the replies bots give its asks
 * and its workers' mail. An ask to a leader running a goal is that goal's input (`delegationObjectiveId`); an ask to a bot
 * that answers in a session of its own is mail to that session (`rootAskMail`), whose answer comes back as a reply this
 * session reads (`RootBotReplies`); any other bot takes it as a worker, whose result reaches the session as a worker's
 * does. A worker's mail to such a bot (`workerMail`) is answered the same way, and the reply is handed to that worker's
 * mailbox (`toWorker`), or to this session when the worker has ended. The session keeps its workers' mail
 * (`WorkerMailLedger`): each goal's mail, which holds the goal open until its reply is handed on, and the hop of each
 * reply handed to a worker, which the mail of the worker turn it starts or whose attempt reads it continues, kept while the
 * worker's mailbox holds the reply unread or a turn of it runs. A refusal of the ask reaches the orchestrator's model in
 * English (`botFailureForModel`).
 */

import { harnessLog } from "../../kernel/harness-log.ts";
import { AGENT_MAIL_CHANNEL } from "../../kernel/turn-origin.ts";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { botReplyMessageKey, mailIdOfReply, replyTurnOver } from "../delegation/goal-mail.ts";
import type { LeaderController } from "../delegation/leader-controller.ts";
import { linkedLeaderMachine } from "../delegation/leader-delegation-ledger.ts";
import {
	type SessionRootWorkerAgentMessageOptions,
	type WorkerAgentControlPort,
	WorkerAgentMailbox,
	type WorkerAgentView,
	workerAgentMessageId,
} from "../delegation/worker-agent-control.ts";
import { WorkerMailLedger } from "../delegation/worker-mail-ledger.ts";
import { isPendingMessage } from "../delegation/worker-mailbox-obligations.ts";
import { captureWorkerReceiptOrigin } from "../delegation/worker-receipt-origin.ts";
import { createBotToolDefinitionViaPort } from "../execution/runtime-ports.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { interfaceText } from "../language/interface-text.ts";
import type { BackgroundLaneControllerDeps } from "../orchestration/background-lane-deps.ts";
import type { TaskRuntimeProjection } from "../orchestration/task-runtime.ts";
import type { BotToolPort } from "./bot-creation.ts";
import { errorText } from "./bot-error-text.ts";
import type { BotOperatorMessageOptions } from "./bot-operator-message-options.ts";
import { botFailureForModel } from "./bot-owner-error.ts";
import { RootBotReplies, type WorkerBotReply } from "./root-bot-replies.ts";

/** What the orchestrator's session lends its side of the bots, beyond its controller's dependencies. */
export interface RootBotsPorts {
	/** Sends the orchestrator's words to a bot (`BotOperatorDispatch.sendOperatorMessageToBot`). */
	send(agentId: string, message: string, options: BotOperatorMessageOptions): Promise<unknown>;
	/**
	 * The leader goals: the latest one handed to a leader, whose input an ask to it is while it runs, and the goal a
	 * worker's mail is held open by until its reply is handed on.
	 */
	leaders(): Pick<LeaderController, "currentFor" | "goalOfMail" | "mailEnded" | "recheckMail" | "update">;
	/** The session's orchestration projection: whether the worker turn a reply started, or the attempt that read it, runs. */
	snapshot(): TaskRuntimeProjection;
	/** The bot tool's actions other than the ask. */
	tool(): Omit<BotToolPort, "ask">;
	/** The session's workers, and the bot a worker's runtime is (in any generation), when it is one. */
	workers(): readonly WorkerAgentView[];
	botOf(runtime: string): string | undefined;
	/** Writes into a worker's mailbox as the session (`followUpSessionRootWorkerAgent`). */
	followUp(
		runtime: string,
		message: string,
		options: SessionRootWorkerAgentMessageOptions,
	): ReturnType<WorkerAgentControlPort["followUpSessionRootWorkerAgent"]>;
}

/** The origin a third party's reply carries into the worker's mailbox, which keeps only a third party's. */
function thirdPartyReplyOrigin(reply: WorkerBotReply): TurnOriginRecord {
	return { v: 1, k: "inbound-channel", channel: AGENT_MAIL_CHANNEL, thirdParty: true, ref: reply.replyId };
}

export class RootBots {
	private readonly ports: RootBotsPorts;
	private readonly sessionId: () => string;
	/** The bots' replies to this session's asks and its workers' mail, read while the session takes its inputs. */
	readonly replies: RootBotReplies;
	/** The session's record of its workers' mail to bots that answer in sessions of their own. */
	readonly workerMail: WorkerMailLedger;
	/** The cause last logged per worker whose mailbox did not read, until it reads again or is gone: each logged once. */
	private readonly unreadMailboxes = new Map<string, string>();
	private readonly warn: (message: string) => void;

	constructor(deps: BackgroundLaneControllerDeps, ports: RootBotsPorts) {
		this.ports = ports;
		this.sessionId = () => deps.getSessionManager().getSessionId();
		const warn = (message: string) => deps.emit({ type: "warning", message });
		this.warn = warn;
		this.workerMail = new WorkerMailLedger({
			sessionId: this.sessionId,
			sessionFile: () => deps.getSessionManager().getSessionFile(),
			now: () => deps.getTimers().port("orchestration").now(),
			warn,
			replyTurnOver: (turn) => {
				const over = replyTurnOver(ports.snapshot(), turn, () =>
					this.replyUnread(deps, turn.worker, turn.messageId),
				);
				// Over only once the worker is gone or its mailbox read: nothing more to warn of for it.
				if (over) this.unreadMailboxes.delete(turn.worker);
				return over;
			},
		});
		this.replies = new RootBotReplies({
			agentDir: () => deps.getAgentDir(),
			sessionId: () => deps.getSessionManager().getSessionId(),
			timers: deps.getTimers().port("bot-replies"),
			deliver: (input) => deps.deliverParentInput(input),
			hasDelivered: (id) => deps.getSessionManager().getParentInput(id) !== undefined,
			origin: () => captureWorkerReceiptOrigin(deps.getSessionManager()),
			toWorker: (runtime, reply) => this.toWorker(runtime, reply),
			mailEnded: (replyId, end) => ports.leaders().mailEnded(mailIdOfReply(replyId), end),
			warn,
			setAside: () => ports.leaders().recheckMail(),
		});
	}

	/** The orchestrator's `bot` tool. */
	toolDefinition(): ToolDefinition {
		return createBotToolDefinitionViaPort({
			...this.ports.tool(),
			ask: (agentId, message, key) => this.ask(agentId, message, key),
		});
	}

	private async ask(agentId: string, message: string, key?: string): Promise<void> {
		try {
			const leaders = this.ports.leaders();
			const goal = leaders.currentFor(agentId);
			if (goal && linkedLeaderMachine(goal)) {
				await leaders.update(agentId, message, undefined, key);
				return;
			}
			await this.ports.send(agentId, message, {
				fromRoot: true,
				...(key === undefined
					? {}
					: { idempotencyKey: sha256Hex(JSON.stringify(["root", this.sessionId(), key])) }),
				delegationObjectiveId: goal?.state === "running" ? goal.objectiveId : undefined,
			});
		} catch (error) {
			throw botFailureForModel(error);
		}
	}

	/** The goal a leader runs now, whose input words to it are. */
	private runningGoalOf(alias: string): string | undefined {
		const current = this.ports.leaders().currentFor(alias);
		return current?.state === "running" ? current.objectiveId : undefined;
	}

	/**
	 * Hands a bot's reply to the worker that mailed it, once (keyed by the reply), as the bot's words, not the session's:
	 * under the goal the mail was sent in while that goal is open (its turn is the goal's). A reply to a closed goal goes to
	 * the parent instead of entering a later goal. Mail with unknown goal provenance also goes to the parent when the worker
	 * leads a goal. The reply's hop is
	 * recorded first, under the mailbox message it is handed on as, so a mail of the turn that
	 * message starts, or of the attempt that reads it (`WorkerMailLedger.messagesRead`), continues the chain. "ended" when
	 * that worker takes no message any more.
	 */
	private toWorker(
		runtime: string,
		reply: WorkerBotReply,
	): "taken" | "ended" | { closedGoal: string } | { goalUnknown: true } {
		const original = this.ports.leaders().goalOfMail(mailIdOfReply(reply.replyId));
		if (original?.state === "closed") return { closedGoal: original.objectiveId };
		const worker = this.ports.workers().find((agent) => agent.agentId === runtime);
		if (!worker || worker.status === "retired") return "ended";
		const alias = this.ports.botOf(runtime);
		if (original === undefined && alias !== undefined && this.runningGoalOf(alias) !== undefined)
			return { goalUnknown: true };
		const goal = original?.objectiveId;
		const idempotencyKey = botReplyMessageKey(reply.replyId);
		const messageId = workerAgentMessageId(this.sessionId(), idempotencyKey);
		try {
			this.workerMail.replyHanded({ messageId, worker: runtime, hop: reply.hop });
			const result = this.ports.followUp(runtime, reply.text, {
				idempotencyKey,
				agentWords: reply.thirdParty ? { turnOrigin: thirdPartyReplyOrigin(reply) } : {},
				...(goal !== undefined ? { delegationObjectiveId: goal } : {}),
			});
			if (result.messageId) return "taken";
			if (result.skipReason?.startsWith("agent_")) {
				this.workerMail.replyDropped(messageId);
				return "ended";
			}
			throw new Error(`worker ${runtime} did not take it: ${result.skipReason ?? "no reason given"}`);
		} finally {
			this.releaseReply(messageId);
		}
	}

	/**
	 * Taken or not, the reply's hop now lives as long as a turn of the worker can read it. A failed write of that release
	 * is told on its own, never in place of the hand-on's outcome: the ledger no longer holds the reply as being handed on,
	 * so its next change releases it if no turn can read it.
	 */
	private releaseReply(messageId: string): void {
		try {
			this.workerMail.replyLeft(messageId);
		} catch (error) {
			this.warn(interfaceText().botTeam.workerMailLedgerUnwritten(errorText(error)));
		}
	}

	/**
	 * Whether the worker's mailbox holds the reply's message unread, read without a claim as the retention pass reads it. A
	 * mailbox that does not read holds it: what became of the message is unknown, so its hop is kept (until the worker is
	 * gone) rather than lost to a turn that may still read it. Each cause is logged once per worker until its mailbox reads.
	 */
	private replyUnread(deps: BackgroundLaneControllerDeps, worker: string, messageId: string): boolean {
		try {
			const message = new WorkerAgentMailbox({
				agentDir: deps.getAgentDir(),
				orchestrationHome: deps.getOrchestrationHome(),
				parentSessionId: this.sessionId(),
				agentId: worker,
			}).getMessage(messageId);
			this.unreadMailboxes.delete(worker);
			return message !== undefined && isPendingMessage(message);
		} catch (error) {
			const cause = errorText(error);
			if (this.unreadMailboxes.get(worker) !== cause) {
				this.unreadMailboxes.set(worker, cause);
				harnessLog.warn("bots", "a worker's mailbox did not read; the hop of a reply handed to it is kept", () => ({
					worker,
					messageId,
					error: cause,
				}));
			}
			return true;
		}
	}
}
