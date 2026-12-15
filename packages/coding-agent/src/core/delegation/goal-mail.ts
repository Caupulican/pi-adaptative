/**
 * A worker's mail to bots that answer in sessions of their own, as the session reads it from its store: the turn a
 * worker's words come from (`senderTurn`: its running attempt, the mailbox message that started it, and the goal it is
 * filed under), the mailbox key a bot's reply reaches that worker under (`botReplyMessageKey`), and whether a turn of the
 * worker still reads, or can yet read, a reply handed to it (`replyTurnOver`), which ends what the session keeps of the
 * reply's hop (`WorkerMailLedger`). It also reconciles a leader goal's waiting mail and identifies a bounded unresolved
 * wait; the controller owns the resulting goal transition.
 */

import { harnessLog } from "../../kernel/harness-log.ts";
import {
	NONTERMINAL_WORKER_ATTEMPT_STATUSES,
	type TaskRuntimeProjection,
} from "../orchestration/task-runtime-state.ts";
import { attemptDelegationObjectiveId } from "./delegation-spend.ts";
import type { LeaderBotView } from "./leader-delegation.ts";
import type { GoalMail, ReplyTurn, WorkerMailLedger, WorkerMailTurn } from "./worker-mail-ledger.ts";

/** A minute limits detection latency; the persisted first wait separately bounds the goal's wait. */
export const MAIL_HOLD_RECHECK_MS = 60_000;
export const MAIL_HOLD_LIMIT_MS = 30 * 60_000;

/** Reconcile one goal's mail without treating unreadable custody as a completed reply. */
export function goalMailWait(input: {
	readonly objectiveId: string;
	readonly bots: ReadonlyMap<string, LeaderBotView>;
	readonly mail: Pick<WorkerMailLedger, "goalMails" | "awaited" | "ended">;
	readonly inFlight: ReadonlySet<string>;
	readonly now: number;
	readonly answersInSession: (agentId: string) => boolean;
	readonly holdsMail: (agentId: string, mailId: string) => boolean;
	/** True only for a live, leased worker serving this mail's own request. */
	readonly activeWorker?: (mail: GoalMail) => boolean;
	/** Live mail spend is not yet charged to a leader's finite budget. */
	readonly budgetLimited?: boolean;
	/** Absolute limit from the original persisted wait, independent of renewable worker leases. */
	readonly activeLimitMs: number;
}): { waits: boolean; timedOut?: { mail: GoalMail; cause: string } } {
	let waits = false;
	let timedOut: { mail: GoalMail; cause: string } | undefined;
	for (const mail of input.mail.goalMails(input.objectiveId)) {
		if (mail.end) continue;
		const bot = input.bots.get(mail.agentId);
		let holding: "held" | "gone" | "sending" | "unreadable" = "gone";
		if (bot && !bot.retired && input.answersInSession(mail.agentId)) {
			if (input.inFlight.has(mail.mailId)) holding = "sending";
			else {
				try {
					holding = input.holdsMail(mail.agentId, mail.mailId) ? "held" : "gone";
				} catch (error) {
					harnessLog.warn("leaders", "a goal's mail to a bot could not be read", () => ({
						agentId: mail.agentId,
						error: error instanceof Error ? error.message : String(error),
					}));
					holding = "unreadable";
				}
			}
		}
		if (holding === "gone") {
			input.mail.ended(mail.mailId, { how: "gone", meteredUsd: 0 });
			continue;
		}
		waits = true;
		input.mail.awaited(mail.mailId);
		if (mail.awaitedAt !== undefined && input.now - mail.awaitedAt >= MAIL_HOLD_LIMIT_MS) {
			let active = false;
			if (holding === "held" && input.activeWorker) {
				try {
					active = input.activeWorker(mail);
				} catch (error) {
					harnessLog.warn("leaders", "a goal's mail worker could not be verified", () => ({
						agentId: mail.agentId,
						error: error instanceof Error ? error.message : String(error),
					}));
				}
			}
			if (active && !input.budgetLimited && input.now - mail.awaitedAt < input.activeLimitMs) continue;
			timedOut ??= {
				mail,
				cause:
					active && input.budgetLimited
						? "live spend not verified"
						: active
							? "active mail wait reached its maximum duration"
							: holding === "unreadable"
								? "mail could not be read"
								: holding === "sending"
									? "the send has not returned"
									: "the reply has not arrived",
			};
		}
	}
	return { waits, ...(timedOut ? { timedOut } : {}) };
}

/** The running turn of a worker: its attempt, the mailbox message that started it, and the leader goal it is filed under. */
export interface SenderTurn extends WorkerMailTurn {
	readonly objectiveId?: string;
}

/** The turn `senderAgentId` runs now: its active attempt; undefined when it runs none. */
export function senderTurn(snapshot: TaskRuntimeProjection, senderAgentId: string): SenderTurn | undefined {
	const activeAttemptId = snapshot.agents[senderAgentId]?.activeAttemptId;
	const attempt = activeAttemptId === undefined ? undefined : snapshot.attempts[activeAttemptId];
	if (!attempt) return undefined;
	const objectiveId = attemptDelegationObjectiveId(attempt, snapshot);
	const { controlMessageId } = attempt.dispatch;
	return {
		attemptId: attempt.attemptId,
		...(controlMessageId !== undefined ? { controlMessageId } : {}),
		...(objectiveId !== undefined ? { objectiveId } : {}),
	};
}

/** The mail id a reply answers: `reply:<mail id>`. */
export function mailIdOfReply(replyId: string): string {
	return replyId.startsWith("reply:") ? replyId.slice("reply:".length) : replyId;
}

/** The key a bot's reply `replyId` is written into the mailbox of the worker that mailed it under, once. */
export function botReplyMessageKey(replyId: string): string {
	return `bot-reply:${replyId}`;
}

/**
 * Whether no turn of the worker reads the reply's hop any more, nor can: its worker is retired or gone, or neither the
 * turn its mailbox message started (an attempt whose dispatch that message is) nor the attempt that read it into its
 * turn (`attemptId`, recorded when read) runs, and the worker's mailbox no longer holds the message unread
 * (`messagePending`, read only then): read, refused or forgotten, no turn takes it any more. A message one attempt read
 * and did not see marked delivered stays unread, so a turn that reads it later, or that it starts, still holds the hop.
 */
export function replyTurnOver(
	snapshot: TaskRuntimeProjection,
	turn: ReplyTurn,
	messagePending: () => boolean,
): boolean {
	const agent = snapshot.agents[turn.worker];
	if (!agent || agent.status === "retired") return true;
	const startedRuns = Object.values(snapshot.attempts).some(
		(attempt) =>
			attempt.dispatch.logicalLaneId === turn.worker &&
			attempt.dispatch.controlMessageId === turn.messageId &&
			NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(attempt.status),
	);
	if (startedRuns) return false;
	const read = turn.attemptId === undefined ? undefined : snapshot.attempts[turn.attemptId];
	if (read !== undefined && NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(read.status)) return false;
	return !messagePending();
}
