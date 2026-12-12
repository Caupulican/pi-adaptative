/**
 * Leaders as sub-orchestrators: the root hands a goal to a leader bot, the leader works it with the bots it owns, and the
 * root hears back once, with one bounded Outcome, when the goal ends. A leader whose goal may nest (`leaders.maxDepth` above
 * 1) hands a part of it to a leader of its own: that part's Outcome goes to the leader that handed it on, and the goal
 * settles only after every part it handed on has ended and its Outcome reached that leader. A leader is a privileged
 * worker, never a second root: its turns are ordinary bot turns the root's controller admits, its authority is its parent's
 * narrowed (see `leader-delegation.ts`), and everything this controller decides comes from durable facts in the root's
 * orchestration store (the delegation record, attempts, outcomes), so a restart resumes exactly where it stood.
 *
 * Decisions, all code facts:
 * - a delegation is dispatched when its leader is idle and has no earlier open delegation (one at a time, oldest first);
 * - a turn filed under a delegation's objective is the delegation's: the leader's own, and those its work started (the
 *   sender's turn carries the objective into each message it writes); its terminal notice never wakes the root;
 * - the orchestrator's words to a leader for a goal are filed under that goal, an owner's chat with the leader is not;
 * - the delegation is final when the leader's latest turn ended, no leader turn or owned-bot turn is still running, no goal
 *   it handed on is open or undelivered, and that turn did not ask the orchestrator; then the Outcome (the children's
 *   aggregate, never re-judged) is recorded, the objective settles and the orchestrator (for a nested goal, its parent
 *   leader) is woken once;
 * - a turn that ended asking the orchestrator wakes it with that question and keeps the delegation open;
 * - the deadline, the metered budget, cancellation and a lost leader close it early, with its nested goals first (deepest
 *   first), stopping the leaders and their bots.
 */

import { randomUUID } from "node:crypto";
import { harnessLog } from "../../kernel/harness-log.ts";
import {
	type AttemptRuntimeState,
	NONTERMINAL_WORKER_ATTEMPT_STATUSES,
	type TaskRuntimeProjection,
} from "../orchestration/task-runtime-state.ts";
import { owesParentItsResult } from "../orchestration/worker-terminal-notification.ts";
import type { ParentInputDelivery } from "../parent-input-delivery.ts";
import { strictCanonicalDigest, withoutUndefinedMembers } from "../steering/canonical.ts";
import type { BotAskRootResult } from "./bot-message-contract.ts";
import { BotUnreachableError } from "./bot-unreachable.ts";
import { delegationBudgetLeftUsd, delegationBudgetStop } from "./delegation-spend.ts";
import type { LeaderControllerDeps } from "./leader-controller-ports.ts";
import {
	admitChain,
	briefBotsOwnedBy,
	composeDelegationOutcome,
	goalLeaderRequest,
	type LeaderBotView,
	type LeaderEnvelope,
	type LeadRequest,
	type LeadResult,
	LOCAL_MACHINE_ID,
	leaderAskNotice,
	leaderEnvelopeFromRecord,
	leaderOutcomeNotice,
	leaderQuestionNotice,
	namedLeaderRefusal,
	narrowEnvelope,
	outcomeDetails,
	questionOf,
	renderLeaderBrief,
	rootLeaderEnvelope,
	touchedByThirdParty,
	UNPRICED_BUDGET_REMEDY,
} from "./leader-delegation.ts";
import {
	type DelegationCloseReason,
	type DelegationRecord,
	earliestDeadlineMs,
	isOpenDelegation,
	LeaderDelegationLedger,
	openDescendantsDeepestFirst,
	readDelegations,
	splitTurnsByLeader,
	turnBelongsToDelegation,
} from "./leader-delegation-ledger.ts";
import { currentDelegationFor } from "./leader-view.ts";
import type { GoalMail, GoalMailEnd } from "./worker-mail-ledger.ts";
import type { WorkerTerminalHandoffRecord } from "./worker-notification-coordinator.ts";
import { type Outcome, sameOutcomeAttempt } from "./worker-outcome.ts";

export const LEADER_OUTCOME_CUSTOM_TYPE = "leader-outcome";
export const LEADER_QUESTION_CUSTOM_TYPE = "leader-question";

/** The longest single timer the platform keeps; a later deadline re-arms when this one fires. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/**
 * How long after a pass that kept a goal open for a bot's answer the next pass reads again whether the bot still holds
 * the mail: a mail its host dropped without a reply (one it could not write, a record that did not read) changes nothing
 * in this session's store, so no other pass may come to release it.
 */
export const MAIL_HOLD_RECHECK_MS = 60_000;

const LEADER_RETRY_INITIAL_MS = 1_000;
const LEADER_RETRY_MAX_MS = 60_000;

interface LeaderRetry {
	at: number;
	delay: number;
	visited: boolean;
}

function iso(ms: number): string {
	return new Date(ms).toISOString();
}

export class LeaderController {
	private readonly deps: LeaderControllerDeps;
	private readonly ledger: LeaderDelegationLedger;
	private unsubscribe: (() => void)[] | undefined;
	private timer: { handle: unknown; at: number } | undefined;
	/** When the next pass reads again the mail a goal waits for (`MAIL_HOLD_RECHECK_MS`); undefined when none waits. */
	private mailRecheckAt: number | undefined;
	private passRetry: LeaderRetry | undefined;
	private readonly effectRetries = new Map<string, LeaderRetry>();
	/** The mail of this process's workers being sent now: recorded on its goal, not yet in the bot's inbox. */
	private readonly mailsInFlight = new Set<string>();
	/** A reconcile pass runs: set before its first step, which may change the store or the mail synchronously. */
	private running = false;
	private closing = false;
	private again = false;
	/** Deliveries this process saw land; the session's parent-input ledger is the durable answer. */
	private readonly delivered = new Set<string>();
	/** Closed delegations whose delivery and goal-leader retirement are settled in this process. */
	private readonly settled = new Set<string>();
	/** Leaders whose fleet subtree is open in this process; a restart re-opens the subtree of each running goal. */
	private readonly openSubtrees = new Set<string>();
	/** Serializes `deps.send` per leader so concurrent goal dispatches, updates, resumes and child notices never race. */
	private readonly sendChains = new Map<string, Promise<unknown>>();
	private readonly listeners = new Set<() => void>();
	private disposed = false;

	constructor(deps: LeaderControllerDeps) {
		this.deps = deps;
		this.ledger = new LeaderDelegationLedger(
			() => deps.runtime(),
			() => deps.now(),
		);
	}

	/** Follows the store and reconciles what the last process left: a restart adopts every open delegation. */
	start(): void {
		if (this.unsubscribe || this.disposed) return;
		this.unsubscribe = [this.deps.subscribe(() => this.trigger()), this.deps.mail.subscribe(() => this.trigger())];
		this.trigger();
	}

	dispose(): void {
		this.disposed = true;
		for (const unsubscribe of this.unsubscribe ?? []) unsubscribe();
		this.unsubscribe = undefined;
		if (this.timer) this.deps.timers.clearTimeout(this.timer.handle);
		this.timer = undefined;
		this.effectRetries.clear();
		this.passRetry = undefined;
		this.listeners.clear();
	}

	/** Every delegation, oldest first; the panel and `/lead` read it. */
	snapshot(): DelegationRecord[] {
		return this.ledger.list();
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** Whether a turn belongs to a delegation (see `turnBelongsToDelegation`). */
	private belongs(snapshot: TaskRuntimeProjection, record: DelegationRecord, attempt: AttemptRuntimeState): boolean {
		return turnBelongsToDelegation({
			snapshot,
			record,
			attempt,
			directBotOf: (agentId) => this.deps.directBotOf(agentId),
			bots: () => this.deps.bots(),
		});
	}

	/** Every turn that belongs to a delegation, oldest first. */
	private turnsOf(snapshot: TaskRuntimeProjection, record: DelegationRecord): AttemptRuntimeState[] {
		return Object.values(snapshot.attempts)
			.filter((attempt) => this.belongs(snapshot, record, attempt))
			.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
	}

	/** Opens a leader's fleet subtree once; a goal still running keeps it open. */
	private ensureSubtree(leader: string, parentLeader: string | undefined): void {
		if (this.openSubtrees.has(leader)) return;
		this.deps.openSubtree(leader, parentLeader);
		this.openSubtrees.add(leader);
	}

	/**
	 * Releases a leader's fleet subtree when its goal is over. A leader with another goal running keeps it: that goal is
	 * the subtree's work now.
	 */
	private releaseSubtree(leader: string, reasonCode: string): void {
		const current = this.currentFor(leader);
		if (current?.state === "running" || current?.state === "paused") return;
		if (!this.openSubtrees.has(leader)) return;
		this.deps.closeSubtree(leader, reasonCode);
		this.openSubtrees.delete(leader);
	}

	/** The open delegation a leader is working, else the oldest one waiting for it. */
	currentFor(leader: string): DelegationRecord | undefined {
		return currentDelegationFor(this.ledger.list(), leader);
	}

	/** True while a bot leads an open delegation: retiring it then would orphan the goal. */
	leadsOpenDelegation(alias: string): boolean {
		return this.ledger.list().some((record) => isOpenDelegation(record) && record.charter.leader === alias);
	}

	/**
	 * A delegation's leader turn is the delegation's input: its terminal notice is claimed here and acknowledged by the
	 * reconcile pass, which acts from the durable store, never from the notice.
	 */
	claimsTerminal(record: Pick<WorkerTerminalHandoffRecord, "attemptId">): boolean {
		if (!record.attemptId) return false;
		const snapshot = this.deps.snapshot();
		const attempt = snapshot.attempts[record.attemptId];
		if (!attempt) return false;
		const claimed = readDelegations(snapshot).some((delegation) => this.belongs(snapshot, delegation, attempt));
		if (claimed) queueMicrotask(() => this.trigger());
		return claimed;
	}

	/** Opens a delegation for the orchestrator; dispatch follows as soon as the leader is free. */
	delegate(lead: LeadRequest, idempotencyKey?: string): LeadResult {
		return this.open(lead, { envelope: rootLeaderEnvelope(this.deps.maxDepth()) }, idempotencyKey);
	}

	/**
	 * Opens a nested delegation: a running leader that may delegate hands a part of its goal to a standing leader it names.
	 * The part's envelope is its parent's narrowed, and its Outcome goes to the parent leader.
	 */
	delegateFrom(parentLeader: string, lead: LeadRequest, idempotencyKey?: string): LeadResult {
		const parent = this.requireCurrent(parentLeader);
		if (parent.state !== "running")
			throw new Error(`${this.displayName(parentLeader)}'s goal is not running, so it cannot hand a part on.`);
		if (!parent.charter.envelope.capabilities.includes("delegate"))
			throw new Error("This goal cannot hand a part on: leaders.maxDepth allows no deeper nesting.");
		const remaining = delegationBudgetLeftUsd(
			this.deps.snapshot(),
			this.ledger.list(),
			parent,
			this.deps.isMeteredAttempt,
			this.mailSpent,
		);
		return this.open(
			lead,
			{
				envelope: leaderEnvelopeFromRecord(parent, remaining),
				record: parent,
			},
			idempotencyKey,
		);
	}

	/**
	 * Opens a delegation under a parent envelope: the leader is the named standing leader or, for the orchestrator's own
	 * delegation only, a goal leader appointed for it (only the orchestrator creates bots); the chain is admitted (no
	 * cycle, not too deep) and the envelope narrowed. A nested delegation is refused when it names no standing leader or
	 * its leader already leads a goal; a root delegation queues behind it.
	 */
	private open(
		lead: LeadRequest,
		parent: { envelope: LeaderEnvelope; record?: DelegationRecord },
		idempotencyKey?: string,
	): LeadResult {
		const objectiveId = this.ledger.newObjectiveId(
			idempotencyKey === undefined
				? undefined
				: strictCanonicalDigest({
						parent: parent.record?.objectiveId ?? "root",
						idempotencyKey,
					}),
		);
		const existing = this.ledger.get(objectiveId);
		if (existing) {
			this.trigger();
			return {
				delegated: true,
				leader: existing.charter.leader,
				goalLeader: existing.charter.lead.agentId === undefined,
				envelope: existing.charter.envelope,
				clipped: existing.charter.clipped,
			};
		}
		const bots = this.deps.bots();
		let leader: LeaderBotView;
		let appointedBy: "owner" | "root";
		let goalLeader = false;
		if (lead.agentId !== undefined) {
			const named = bots.find((bot) => bot.agentId === lead.agentId);
			const refusal = namedLeaderRefusal(named, lead.agentId, parent.record === undefined);
			if (!named || refusal !== undefined) throw new Error(refusal);
			leader = named;
			const madeByLeader = bots.some((bot) => bot.leader && bot.agentId === named.createdBy);
			appointedBy = named.createdBy === "root" || madeByLeader ? "root" : "owner";
		} else if (parent.record) {
			throw new Error(
				"A leader hands a part on only to a standing leader: name one with agentId (bot_message list marks them). Only the orchestrator appoints a goal leader or creates a bot; for a leader you do not have, ask it with ask_root.",
			);
		} else {
			const created = this.deps.createGoalLeader(goalLeaderRequest(lead));
			const found = this.deps.bots().find((bot) => bot.agentId === created.agentId);
			if (!found) throw new Error(`The goal leader ${created.agentId} was not saved.`);
			leader = found;
			appointedBy = "root";
			goalLeader = true;
		}
		const hop = { machineId: LOCAL_MACHINE_ID, objectiveId, leader: leader.agentId };
		const maxDepth = this.deps.maxDepth();
		const admission = admitChain(parent.envelope.chain, hop, maxDepth);
		if (admission !== "ok") {
			if (goalLeader) this.deps.retire(leader.agentId);
			throw new Error(
				admission === "cycle_refused"
					? `${leader.displayName} already works on this chain of goals.`
					: "This goal would nest leaders deeper than leaders.maxDepth allows.",
			);
		}
		const nowMs = this.deps.now();
		const { envelope, clipped } = narrowEnvelope(parent.envelope, {
			lead,
			leaderCanWrite: leader.canWrite,
			appointedBy,
			hop,
			nowMs,
		});
		const ahead = this.currentFor(leader.agentId);
		if (parent.record && ahead)
			throw new Error(`${leader.displayName} already leads a goal; name a standing leader that is free.`);
		try {
			this.ledger.open(objectiveId, {
				v: 1,
				leader: leader.agentId,
				appointedBy,
				lead,
				envelope,
				clipped,
				createdAt: iso(nowMs),
				...(parent.record ? { parentObjectiveId: parent.record.objectiveId } : {}),
			});
		} catch (error) {
			if (goalLeader) this.deps.retire(leader.agentId);
			throw error;
		}
		harnessLog.info("leaders", "a goal was delegated to a leader", () => ({
			leader: leader.agentId,
			goalLeader,
			queued: ahead !== undefined,
			clipped: clipped.length,
		}));
		this.trigger();
		return {
			delegated: true,
			leader: leader.agentId,
			goalLeader,
			envelope,
			clipped,
			...(ahead ? { queuedBehind: ahead.title } : {}),
		};
	}

	/**
	 * Sends the leader more words for its goal; the update is recorded on the delegation first. `fromLeader` names the parent
	 * leader that sent it; without it the words come from the orchestrator.
	 */
	async update(leader: string, text: string, fromLeader?: string, idempotencyKey?: string): Promise<void> {
		const record = this.requireCurrent(leader);
		this.ledger.recordUpdate(record.objectiveId, text, idempotencyKey);
		if (record.state === "running") {
			const source = fromLeader === undefined ? "the orchestrator" : this.displayName(fromLeader);
			const content = `Update from ${source} for your goal:\n${text}`;
			await this.sendToLeader(leader, content, record.objectiveId, {
				fromLeader,
				idempotencyKey:
					idempotencyKey === undefined
						? undefined
						: `leader-update:${record.objectiveId}:${strictCanonicalDigest(idempotencyKey)}`,
			});
		}
	}

	async cancel(leader: string): Promise<DelegationRecord> {
		const record = this.requireCurrent(leader);
		this.closing = true;
		try {
			return this.forceClose(record, "cancelled");
		} finally {
			this.closing = false;
			this.trigger();
			this.notifyListeners();
		}
	}

	/**
	 * A leader's question in the middle of its goal: delivered now, the goal stays open, and the answer (`bot` action ask from
	 * the orchestrator, or `bot_message` send from the parent leader of a nested goal) is the leader's next turn. The question
	 * reserves its keyed identity before delivery; after delivery the goal waits for a later leader turn. A question that
	 * did not land is refused, so the leader knows to ask again.
	 */
	async askRoot(leader: string, question: string, idempotencyKey?: string): Promise<BotAskRootResult> {
		const record = this.currentFor(leader);
		if (record?.state !== "running")
			throw new Error(
				`${leader} has no goal running to ask about; outside a goal, name the bot you need in your answer.`,
			);
		const askId = `${record.objectiveId}:ask:${idempotencyKey === undefined ? randomUUID().replace(/-/g, "").slice(0, 16) : strictCanonicalDigest(idempotencyKey)}`;
		const deliveryId = `leader-ask:${askId}`;
		if (
			this.deps.hasAcceptedParentNotice(deliveryId) ||
			this.deps.hasDelivered(deliveryId) ||
			this.delivered.has(deliveryId)
		) {
			this.ledger.markAskDelivered(record.objectiveId, askId);
			return { askId };
		}
		if (idempotencyKey === undefined) this.ledger.assertAskCapacity(record.objectiveId);
		else this.ledger.recordAsk(record.objectiveId, askId, true);
		const notice = { title: record.title, leader, leaderName: this.displayName(leader), askId, question };
		const parent = this.parentOf(record);
		if (parent) {
			if (parent.state !== "running")
				throw new Error("The leader that handed this goal on is paused; ask again later.");
			await this.sendToParent(parent, leaderAskNotice({ ...notice, to: "parent_leader" }), deliveryId, leader).catch(
				(error) => {
					throw new Error("The leader that handed this goal on did not receive the question yet; ask again.", {
						cause: error,
					});
				},
			);
			this.ledger.markAskDelivered(record.objectiveId, askId);
			return { askId };
		}
		const delivered = await this.deliverOnce(deliveryId, {
			customType: LEADER_QUESTION_CUSTOM_TYPE,
			display: true,
			content: leaderAskNotice({ ...notice, to: "orchestrator" }),
			details: { objectiveId: record.objectiveId, leader, askId },
		});
		if (!delivered) throw new Error("The orchestrator did not receive the question yet; ask again.");
		this.ledger.markAskDelivered(record.objectiveId, askId);
		return { askId };
	}

	pause(leader: string): DelegationRecord {
		const record = this.requireCurrent(leader);
		if (record.state === "paused") return record;
		if (record.state !== "running") throw new Error(`${leader}'s goal has not started; cancel it instead.`);
		this.ledger.pause(record.objectiveId);
		this.deps.stop(leader);
		return this.ledger.get(record.objectiveId) ?? record;
	}

	async resume(leader: string, idempotencyKey?: string): Promise<DelegationRecord> {
		const record = this.requireCurrent(leader);
		const deliveryKey =
			idempotencyKey === undefined
				? undefined
				: `leader-resume:${record.objectiveId}:${strictCanonicalDigest(idempotencyKey)}`;
		if (deliveryKey !== undefined && this.deps.hasAcceptedParentNotice(deliveryKey)) return record;
		const replay = idempotencyKey !== undefined && this.ledger.hasResume(record.objectiveId, idempotencyKey);
		if (record.state !== "paused" && !replay) throw new Error(`${leader}'s goal is not paused.`);
		if (record.state === "paused") this.ledger.resume(record.objectiveId, idempotencyKey);
		// The goal's messages held while it was paused start first, in the order they were filed.
		this.deps.reconcileDelegatedMessages(record.objectiveId);
		await this.sendToLeader(leader, "Continue your goal from where you stopped.", record.objectiveId, {
			idempotencyKey: deliveryKey,
		});
		return this.ledger.get(record.objectiveId) ?? record;
	}

	/** The spend bots answering in sessions of their own made for a goal's mail, which its budget counts. */
	private readonly mailSpent = (objectiveId: string): number => this.deps.mail.goalSpentUsd(objectiveId);

	/**
	 * Records, before it is sent, that a worker of the open goal `objectiveId` mailed a bot that answers in a session of
	 * its own: the goal stays open until the reply reaches that worker (`mailEnded`). False when the goal is not open.
	 */
	mailSent(objectiveId: string, mail: Omit<GoalMail, "objectiveId" | "sentAt" | "awaitedAt" | "end">): boolean {
		const record = this.ledger.get(objectiveId);
		if (record === undefined || !isOpenDelegation(record)) return false;
		this.deps.mail.sent({ ...mail, objectiveId });
		this.mailsInFlight.add(mail.mailId);
		return true;
	}

	/** The send of the mail `mailId` (`mailSent`) returned: the bot's inbox holds it now, or it was not sent. */
	mailLeft(mailId: string): void {
		this.mailsInFlight.delete(mailId);
	}

	/** The goal no longer waits for the mail `mailId`: its reply was handed on, it was not sent, or it expired unread. */
	mailEnded(mailId: string, end: GoalMailEnd): void {
		this.deps.mail.ended(mailId, end);
	}

	/** The open goal whose worker sent the mail `mailId`, while the goal waits for it: the reply's turn is that goal's. */
	goalOfMail(mailId: string): string | undefined {
		const objectiveId = this.deps.mail.openMail(mailId)?.objectiveId;
		const record = objectiveId === undefined ? undefined : this.ledger.get(objectiveId);
		return record && isOpenDelegation(record) ? record.objectiveId : undefined;
	}

	/** The mail the goal's workers sent bots that answer in sessions of their own, open and recently ended. */
	goalMails(objectiveId: string): readonly GoalMail[] {
		return this.deps.mail.goalMails(objectiveId);
	}

	/**
	 * Reads again the mail the open goals wait for: a store a reply waits in changed outside this session's stores (it
	 * was set aside as unreadable), so a mail it held may be gone.
	 */
	recheckMail(): void {
		this.trigger();
	}

	private requireCurrent(leader: string): DelegationRecord {
		const record = this.currentFor(leader);
		if (!record) throw new Error(`${leader} leads no open goal.`);
		return record;
	}

	// -------------------------------------------------------------------------------------------------------------
	// Reconcile: one pass at a time, rerun when the store moved while it ran.
	// -------------------------------------------------------------------------------------------------------------

	private trigger(): void {
		if (this.disposed || this.closing || (this.passRetry && this.deps.timers.now() < this.passRetry.at)) return;
		if (this.running) {
			this.again = true;
			return;
		}
		// Taken before the pass starts: its synchronous first steps (the mail kept for the goals, the notices acknowledged in
		// the store) tell this controller's own listeners at once, whose trigger then asks for one more pass, not a second.
		this.running = true;
		void this.reconcileUntilSettled();
	}

	/** Runs passes while one more is asked for. Each complete pass drops retries for effects that no longer apply. */
	private async reconcileUntilSettled(): Promise<void> {
		try {
			do {
				this.again = false;
				for (const retry of this.effectRetries.values()) retry.visited = false;
				await this.reconcile();
				for (const [key, retry] of this.effectRetries) {
					if (!retry.visited) this.effectRetries.delete(key);
				}
				if (this.disposed) return;
				const deadline = earliestDeadlineMs(this.ledger.list());
				this.passRetry = undefined;
				this.armAlarm(deadline);
			} while (this.again && !this.disposed);
		} catch (error) {
			if (this.disposed) return;
			this.passRetry = this.nextRetry(this.passRetry);
			// The failing pass may not have been able to read deadlines. Retry without reading the store again here.
			this.armAlarm();
			harnessLog.warn("leaders", "a leader reconcile pass failed", () => ({
				error: error instanceof Error ? error.message : String(error),
			}));
		} finally {
			this.running = false;
		}
	}

	private async reconcile(): Promise<void> {
		this.mailRecheckAt = undefined;
		this.ledger.reconcileAskDeliveries(
			(deliveryId) =>
				this.deps.hasAcceptedParentNotice(deliveryId) ||
				this.deps.hasDelivered(deliveryId) ||
				this.delivered.has(deliveryId),
		);
		const snapshot = this.deps.snapshot();
		const records = readDelegations(snapshot);
		// The mail kept for goals the store no longer holds open (or at all) is released.
		this.deps.mail.retainGoals(
			new Set(records.filter(isOpenDelegation).map((record) => record.objectiveId)),
			new Set(records.map((record) => record.objectiveId)),
		);
		if (records.length === 0) return;
		const aliases = new Map<string, string | undefined>();
		const aliasOf = (agentId: string) => {
			if (!aliases.has(agentId)) aliases.set(agentId, this.deps.directBotOf(agentId));
			return aliases.get(agentId);
		};
		this.acknowledgeClaimed(snapshot, records);
		const bots = new Map(this.deps.bots().map((bot) => [bot.agentId, bot]));
		const nowMs = this.deps.now();
		let changed = false;
		for (const listed of records) {
			if (this.disposed) return;
			// A nested goal that an earlier cascade of this pass closed is read from the store, not from the snapshot taken before it.
			const record = this.ledger.get(listed.objectiveId) ?? listed;
			if (!isOpenDelegation(record)) {
				if (!this.settled.has(record.objectiveId)) await this.settleClosed(record, snapshot, bots, aliasOf);
				continue;
			}
			if (record.state !== "running") continue;
			const leader = bots.get(record.charter.leader);
			if (!leader || leader.retired) {
				this.forceClose(record, "leader_unavailable");
				changed = true;
				continue;
			}
			this.ensureSubtree(leader.agentId, this.parentOf(record, records)?.charter.leader);
			const deadline = record.charter.envelope.deadlineAt;
			if (deadline !== undefined && Date.parse(deadline) <= nowMs) {
				this.forceClose(record, "deadline");
				changed = true;
				continue;
			}
			// Every turn filed under this delegation: the leader's own and those its work started, nothing else.
			const delegated = this.turnsOf(snapshot, record);
			const { leaderTurns, ownedTurns } = splitTurnsByLeader(delegated, aliasOf, leader.agentId);
			const stop = delegationBudgetStop(
				record,
				snapshot,
				records,
				delegated,
				this.deps.isMeteredAttempt,
				this.mailSpent,
			);
			if (stop !== undefined) {
				this.forceClose(record, "budget", stop === "unpriced" ? UNPRICED_BUDGET_REMEDY : undefined);
				changed = true;
				continue;
			}
			const ranAliases = [
				...new Set([
					leader.agentId,
					...delegated.flatMap((turn) => {
						const alias = turn.agentId === undefined ? undefined : aliasOf(turn.agentId);
						return alias === undefined ? [] : [alias];
					}),
				]),
			];
			if (this.deps.subscriptionExhausted(ranAliases)) {
				this.forceClose(record, "allowance");
				changed = true;
				continue;
			}
			const last = leaderTurns.at(-1);
			if (!last || NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(last.status)) continue;
			// A bot's result that has not reached the agent that started it is the goal's unfinished work: its handoff files
			// that agent's next turn under the goal, and a goal that settled first would leave that turn outside it.
			if (
				ownedTurns.some(
					(turn) => NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(turn.status) || owesParentItsResult(snapshot, turn),
				)
			)
				continue;
			// A message filed under this goal still waiting in a bot's mailbox is the goal's unfinished work; an owner's chat is not.
			if (this.deps.hasPendingDelegatedMessage(record.objectiveId)) continue;
			// A bot's answer to a worker's mail that has not reached that worker is the goal's unfinished work too.
			if (this.awaitsMail(record, bots)) continue;
			// A question the leader asked in the middle of its goal waits for its answer: a leader turn that started after it.
			const lastAsk = record.askedAt.at(-1);
			if (lastAsk !== undefined && last.createdAt <= lastAsk) continue;
			const lastOutcome = sameOutcomeAttempt(snapshot.tasks[last.taskId]?.outcome, last.attemptId);
			if (
				lastOutcome &&
				(lastOutcome.nextAction.kind === "ask_owner" || lastOutcome.nextAction.kind === "ask_root")
			) {
				await this.deliverQuestion(record, leader, last, lastOutcome, snapshot, records);
				continue;
			}
			// A goal this leader handed on settles first: each one is open, or its Outcome has not reached this leader yet.
			const handedOn = records.filter((child) => child.charter.parentObjectiveId === record.objectiveId);
			if (handedOn.some((child) => isOpenDelegation(child) || !child.outcomeDeliveredToParent)) continue;
			const outcome = this.composeOutcome(record, snapshot, leaderTurns, ownedTurns, "settled");
			const closed = this.ledger.close(record.objectiveId, outcome, "settled");
			harnessLog.info("leaders", "a delegated goal ended", () => ({
				leader: leader.agentId,
				status: outcome.status,
				blocker: outcome.blocker,
			}));
			await this.settleClosed(closed, this.deps.snapshot(), bots, aliasOf);
			changed = true;
		}
		if (this.disposed) return;
		changed = (await this.dispatchQueued(bots)) || changed;
		if (changed) this.notifyListeners();
	}

	/**
	 * Whether the goal, done but for them, still waits for a bot's reply to its workers' mail: each such mail is recorded as
	 * awaited, and read again after `MAIL_HOLD_RECHECK_MS`. A mail waits while it is being sent, or while the bot's inbox
	 * or this session's replies hold it (`botHoldsMail`); one neither holds, or whose bot is gone, retired or no longer
	 * answers in a session of its own, gets no reply (its host dropped it without one), so the goal stops waiting for it.
	 */
	private awaitsMail(record: DelegationRecord, bots: ReadonlyMap<string, LeaderBotView>): boolean {
		let waits = false;
		for (const mail of this.deps.mail.goalMails(record.objectiveId)) {
			if (mail.end) continue;
			const bot = bots.get(mail.agentId);
			const answers = bot !== undefined && !bot.retired && this.deps.botAnswersInSession(mail.agentId);
			if (answers && (this.mailsInFlight.has(mail.mailId) || this.mailHeld(mail))) {
				waits = true;
				this.deps.mail.awaited(mail.mailId);
			} else this.deps.mail.ended(mail.mailId, { how: "gone", meteredUsd: 0 });
		}
		if (waits) this.mailRecheckAt = this.deps.now() + MAIL_HOLD_RECHECK_MS;
		return waits;
	}

	/** Whether the bot holds the mail (`botHoldsMail`); a read that fails holds it until a later pass reads it. */
	private mailHeld(mail: GoalMail): boolean {
		try {
			return this.deps.botHoldsMail(mail.agentId, mail.mailId);
		} catch (error) {
			harnessLog.warn("leaders", "a goal's mail to a bot could not be read", () => ({
				agentId: mail.agentId,
				error: error instanceof Error ? error.message : String(error),
			}));
			return true;
		}
	}

	/**
	 * The open delegation a nested goal was handed on under: its parent leader receives the goal's notices while that goal is
	 * open. Undefined for a goal the orchestrator delegated, and once its parent is closed or missing (the orchestrator hears
	 * about it then).
	 */
	private parentOf(
		record: DelegationRecord,
		records: readonly DelegationRecord[] = this.ledger.list(),
	): DelegationRecord | undefined {
		const parentId = record.charter.parentObjectiveId;
		const parent = parentId === undefined ? undefined : records.find((entry) => entry.objectiveId === parentId);
		return parent && isOpenDelegation(parent) ? parent : undefined;
	}

	private sendToLeader(
		leader: string,
		content: string,
		objectiveId: string,
		options?: { readonly idempotencyKey?: string; readonly fromLeader?: string },
	): Promise<void> {
		const prior = this.sendChains.get(leader) ?? Promise.resolve();
		const run = prior.then(() => {
			if (this.disposed) throw new Error("Leader controller is disposed.");
			return this.deps.send(leader, content, objectiveId, options);
		});
		const settled = run.then(
			() => undefined,
			() => undefined,
		);
		this.sendChains.set(leader, settled);
		void settled.then(() => {
			if (this.sendChains.get(leader) === settled) this.sendChains.delete(leader);
		});
		return run;
	}

	/**
	 * Sends a notice from a nested leader (`fromLeader`) to the parent leader of its goal, filed under that parent's goal. The
	 * key makes a repeated send one message, so a restart that sends again delivers nothing twice. A send that did not land
	 * propagates its error to the caller.
	 */
	private async sendToParent(
		parent: DelegationRecord,
		content: string,
		idempotencyKey: string,
		fromLeader: string,
	): Promise<void> {
		return this.sendToLeader(parent.charter.leader, content, parent.objectiveId, { idempotencyKey, fromLeader });
	}

	/** Every pending terminal notice of a delegation's leader turn is consumed here; the store already says what it means. */
	private acknowledgeClaimed(snapshot: TaskRuntimeProjection, records: readonly DelegationRecord[]): void {
		const ids: string[] = [];
		for (const notification of Object.values(snapshot.notifications)) {
			if (notification.status !== "pending" || !notification.attemptId) continue;
			const attempt = snapshot.attempts[notification.attemptId];
			if (!attempt || NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(attempt.status)) continue;
			if (records.some((record) => this.belongs(snapshot, record, attempt))) ids.push(notification.notificationId);
		}
		if (ids.length > 0) this.deps.acknowledge(ids);
	}

	private leaderIdle(alias: string): boolean {
		const runtimes = new Set(this.deps.runtimesOf(alias));
		return !this.deps
			.workers()
			.some((worker) => runtimes.has(worker.agentId) && worker.status !== "retired" && worker.activity !== "idle");
	}

	/** One delegation per leader at a time, oldest first, and only once the leader has no other turn running. */
	private async dispatchQueued(bots: ReadonlyMap<string, LeaderBotView>): Promise<boolean> {
		const records = this.ledger.list().filter(isOpenDelegation);
		const busy = new Set(
			records.filter((record) => record.state !== "queued").map((record) => record.charter.leader),
		);
		let changed = false;
		for (const record of records) {
			if (this.disposed) return changed;
			if (record.state !== "queued" || busy.has(record.charter.leader)) continue;
			busy.add(record.charter.leader);
			const leader = bots.get(record.charter.leader);
			if (!leader || leader.retired) {
				this.forceClose(record, "leader_unavailable");
				changed = true;
				continue;
			}
			if (!this.leaderIdle(leader.agentId)) continue;
			// A standing leader's idle runtime from before it could lead bots is restarted, so the goal's start is granted its children.
			this.deps.restartLeaderRuntimeIfLeaf(leader.agentId);
			const brief = renderLeaderBrief({
				lead: record.charter.lead,
				envelope: record.charter.envelope,
				clipped: record.charter.clipped,
				ownedBots: briefBotsOwnedBy(bots.values(), leader.agentId),
			});
			this.ledger.markDispatched(record.objectiveId);
			changed = true;
			try {
				await this.sendToLeader(leader.agentId, brief, record.objectiveId, {
					idempotencyKey: `leader-dispatch:${record.objectiveId}`,
				});
			} catch (error) {
				if (this.disposed) return changed;
				harnessLog.warn("leaders", "a leader could not be started for its goal", () => ({
					leader: leader.agentId,
					error: error instanceof Error ? error.message : String(error),
				}));
				const current = this.ledger.get(record.objectiveId);
				if (current && isOpenDelegation(current)) this.forceClose(current, "leader_unavailable");
			}
		}
		return changed;
	}

	/**
	 * Ends a delegation before its leader did: stop the leader and its bots, record the Outcome, wake the orchestrator. Its
	 * nested goals end first, deepest first, and every one is recorded closed before any is settled: a settled nested goal's
	 * Outcome then goes to the orchestrator, not to a parent that is closing.
	 */
	private forceClose(record: DelegationRecord, reason: DelegationCloseReason, remedy?: string): DelegationRecord {
		for (const child of openDescendantsDeepestFirst(this.ledger.list(), record.objectiveId))
			this.closeRecord(child, reason);
		return this.closeRecord(record, reason, remedy);
	}

	/** Stops one delegation's leader and records its Outcome as the close: the settle (delivery) follows the whole cascade. */
	private closeRecord(record: DelegationRecord, reason: DelegationCloseReason, remedy?: string): DelegationRecord {
		if (record.state === "running" || record.state === "paused") this.deps.stop(record.charter.leader);
		const snapshot = this.deps.snapshot();
		const { leaderTurns, ownedTurns } = splitTurnsByLeader(
			this.turnsOf(snapshot, record),
			(agentId) => this.deps.directBotOf(agentId),
			record.charter.leader,
		);
		const outcome = this.composeOutcome(record, snapshot, leaderTurns, ownedTurns, reason, remedy);
		const closed = this.ledger.close(record.objectiveId, outcome, reason);
		harnessLog.info("leaders", "a delegated goal was closed early", () => ({
			leader: record.charter.leader,
			reason,
		}));
		return closed;
	}

	/** The delegation's Outcome at this moment; see `composeDelegationOutcome`. */
	private composeOutcome(
		record: DelegationRecord,
		snapshot: TaskRuntimeProjection,
		leaderTurns: readonly AttemptRuntimeState[],
		ownedTurns: readonly AttemptRuntimeState[],
		reason: DelegationCloseReason,
		remedy?: string,
	): Outcome {
		return composeDelegationOutcome({
			objectiveId: record.objectiveId,
			snapshot,
			leaderAttempts: leaderTurns,
			ownedAttempts: ownedTurns,
			reason,
			remedy,
			recordedAt: iso(this.deps.now()),
		});
	}

	/** After a close: wake the orchestrator (or the parent leader) once with the Outcome, then retire a goal leader whose only goal this was. */
	private async settleClosed(
		record: DelegationRecord,
		snapshot: TaskRuntimeProjection,
		bots: ReadonlyMap<string, LeaderBotView>,
		aliasOf: (agentId: string) => string | undefined,
	): Promise<void> {
		this.releaseSubtree(record.charter.leader, `delegation_${record.closeReason ?? "settled"}`);
		// Every close releases what the goal's messages held while it was paused, including a close from paused (a cancel).
		this.deps.reconcileDelegatedMessages(record.objectiveId);
		if (!record.outcome) {
			// The objective was settled outside this controller; the Outcome still has to be recorded and told.
			if (record.objectiveStatus === "completed" || record.objectiveStatus === "cancelled") {
				const outcome = this.composeOutcome(record, snapshot, [], [], "cancelled");
				const closed = this.ledger.close(record.objectiveId, outcome, "cancelled");
				if (closed.outcome) await this.settleClosed(closed, snapshot, bots, aliasOf);
			}
			return;
		}
		// A crash between recording the Outcome and settling the objective left it open; the record says how it ends.
		if (record.objectiveStatus === "active" || record.objectiveStatus === "paused")
			record = this.ledger.settle(record.objectiveId);
		if (!(await this.deliverOutcome(record, snapshot, aliasOf)) || this.disposed) return;
		const leader = bots.get(record.charter.leader);
		// A standing leader whose goal has ended restarts an idle runtime that predates leading bots (see the restart below).
		if (leader && !leader.retired && record.charter.appointedBy === "owner" && this.leaderIdle(leader.agentId))
			this.deps.restartLeaderRuntimeIfLeaf(leader.agentId);
		const retireDue =
			record.charter.appointedBy === "root" &&
			leader !== undefined &&
			!leader.retired &&
			!this.leadsOpenDelegation(leader.agentId);
		if (retireDue) {
			const retired = await this.retryEffect(`leader-retire:${record.objectiveId}`, async () => {
				if (!this.leaderIdle(leader.agentId)) return false;
				const result = this.deps.retire(leader.agentId);
				if (!result.retired) throw new Error(result.detail);
				return true;
			});
			if (!retired) return;
		}
		this.settled.add(record.objectiveId);
	}

	/**
	 * Delivers a closed goal's Outcome once: to its parent leader while that goal is open (recorded on the goal, so a restart
	 * does not send again), else to the orchestrator as before. Returns whether the Outcome is delivered.
	 */
	private async deliverOutcome(
		record: DelegationRecord,
		snapshot: TaskRuntimeProjection,
		aliasOf: (agentId: string) => string | undefined,
	): Promise<boolean> {
		const outcome = record.outcome;
		if (!outcome) return false;
		const deliveryId = `leader-outcome:${record.objectiveId}`;
		if (record.outcomeDeliveredToParent || this.delivered.has(deliveryId)) return true;
		const { leaderTurns } = splitTurnsByLeader(this.turnsOf(snapshot, record), aliasOf, record.charter.leader);
		const last = leaderTurns.at(-1);
		const notice = {
			title: record.title,
			objectiveId: record.objectiveId,
			leaderName: this.displayName(record.charter.leader),
			closeReason: record.closeReason,
			outcome,
			report: record.closeReason === "settled" ? last?.result?.summary?.trim() : undefined,
		};
		const parent = this.parentOf(record);
		const parentAlreadyReceived =
			record.charter.parentObjectiveId !== undefined && this.deps.hasAcceptedParentNotice(deliveryId);
		if (parent || parentAlreadyReceived) {
			// A paused parent takes the Outcome when it resumes. A receipt can be recorded even after a pause or close.
			if (!parentAlreadyReceived && parent?.state !== "running") return false;
			return this.retryEffect(deliveryId, async () => {
				if (parent && !parentAlreadyReceived) {
					const content = leaderOutcomeNotice({ ...notice, to: "parent_leader" });
					await this.sendToParent(parent, content, deliveryId, record.charter.leader);
					if (this.disposed) return false;
				}
				this.ledger.recordChildOutcomeDelivered(record.objectiveId);
				return true;
			});
		}
		if (this.deps.hasDelivered(deliveryId)) return true;
		return this.retryEffect(deliveryId, () =>
			this.deliverOnce(deliveryId, {
				customType: LEADER_OUTCOME_CUSTOM_TYPE,
				display: true,
				content: leaderOutcomeNotice({ ...notice, to: "orchestrator" }),
				details: {
					objectiveId: record.objectiveId,
					leader: record.charter.leader,
					outcome: outcomeDetails(outcome),
					...(record.closeReason ? { closeReason: record.closeReason } : {}),
					...(touchedByThirdParty(snapshot, leaderTurns) ? { thirdParty: true } : {}),
				},
			}),
		);
	}

	/**
	 * A leader's turn that ended with a question. An `ask_root` question goes to the parent leader of a nested goal, an
	 * `ask_owner` question always to the orchestrator; the answer is the leader's next turn.
	 */
	private async deliverQuestion(
		record: DelegationRecord,
		leader: LeaderBotView,
		attempt: AttemptRuntimeState,
		outcome: Outcome,
		snapshot: TaskRuntimeProjection,
		records: readonly DelegationRecord[],
	): Promise<void> {
		const deliveryId = `leader-question:${record.objectiveId}:${attempt.attemptId}`;
		if (
			this.delivered.has(deliveryId) ||
			this.deps.hasDelivered(deliveryId) ||
			this.deps.hasAcceptedParentNotice(deliveryId)
		)
			return;
		const notice = {
			title: record.title,
			objectiveId: record.objectiveId,
			leader: leader.agentId,
			leaderName: leader.displayName,
			outcome,
			question: questionOf(outcome),
			report: attempt.result?.summary?.trim(),
			attemptId: attempt.attemptId,
		};
		const parent = outcome.nextAction.kind === "ask_root" ? this.parentOf(record, records) : undefined;
		if (parent) {
			if (parent.state !== "running") return;
			const content = leaderQuestionNotice({ ...notice, to: "parent_leader" });
			if (
				await this.retryEffect(deliveryId, async () => {
					await this.sendToParent(parent, content, deliveryId, leader.agentId);
					return true;
				})
			)
				this.delivered.add(deliveryId);
			return;
		}
		await this.retryEffect(deliveryId, () =>
			this.deliverOnce(deliveryId, {
				customType: LEADER_QUESTION_CUSTOM_TYPE,
				display: true,
				content: leaderQuestionNotice({ ...notice, to: "orchestrator" }),
				details: {
					objectiveId: record.objectiveId,
					leader: leader.agentId,
					attemptId: attempt.attemptId,
					...(touchedByThirdParty(snapshot, [attempt]) ? { thirdParty: true } : {}),
				},
			}),
		);
	}

	private async deliverOnce(deliveryId: string, message: ParentInputDelivery["message"]): Promise<boolean> {
		try {
			await this.deps.deliver({
				deliveryId,
				payloadDigest: strictCanonicalDigest(withoutUndefinedMembers({ message })),
				message,
				origin: this.deps.origin(),
			});
			this.delivered.add(deliveryId);
			return true;
		} catch (error) {
			harnessLog.warn("leaders", "a leader notice could not reach the orchestrator yet", () => ({
				deliveryId,
				error: error instanceof Error ? error.message : String(error),
			}));
			return false;
		}
	}

	private displayName(alias: string): string {
		return this.deps.bots().find((bot) => bot.agentId === alias)?.displayName ?? alias;
	}

	private nextRetry(previous?: LeaderRetry): LeaderRetry {
		const delay = previous ? Math.min(previous.delay * 2, LEADER_RETRY_MAX_MS) : LEADER_RETRY_INITIAL_MS;
		return { at: this.deps.timers.now() + delay, delay, visited: true };
	}

	private async retryEffect(key: string, effect: () => Promise<boolean>): Promise<boolean> {
		if (this.disposed) return false;
		const retry = this.effectRetries.get(key);
		if (retry && this.deps.timers.now() < retry.at) {
			retry.visited = true;
			return false;
		}
		try {
			if (await effect()) {
				this.effectRetries.delete(key);
				return true;
			}
		} catch (error) {
			harnessLog.warn("leaders", "a leader effect could not complete", () => ({
				key,
				error: error instanceof Error ? error.message : String(error),
			}));
			if (error instanceof BotUnreachableError) {
				this.effectRetries.delete(key);
				return false;
			}
		}
		if (!this.disposed) this.effectRetries.set(key, this.nextRetry(retry));
		return false;
	}

	/** One alarm for deadlines, held mail, and the next eligible retry. */
	private armAlarm(deadline?: number): void {
		if (this.disposed) return;
		const now = this.deps.timers.now();
		let next = this.passRetry?.at ?? Infinity;
		if (!this.passRetry) {
			const orchestrationNow = this.deps.now();
			next = now + Math.min(deadline ?? Infinity, this.mailRecheckAt ?? Infinity) - orchestrationNow;
			for (const retry of this.effectRetries.values()) next = Math.min(next, retry.at);
		}
		if (this.timer?.at === next) return;
		if (this.timer) this.deps.timers.clearTimeout(this.timer.handle);
		this.timer = undefined;
		if (!Number.isFinite(next)) return;
		const delay = Math.min(MAX_TIMER_DELAY_MS, Math.max(0, next - now));
		this.timer = {
			at: next,
			handle: this.deps.timers.setTimeout(() => {
				this.timer = undefined;
				this.trigger();
			}, delay),
		};
	}

	private notifyListeners(): void {
		for (const listener of [...this.listeners]) {
			try {
				listener();
			} catch {
				// A view listener never stops the controller.
			}
		}
	}
}
