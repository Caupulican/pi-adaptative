/**
 * The ports the leader controller runs through: the root's delegation store and orchestration projection, the bots and
 * workers it reads, the sends, stops and retirements it issues, the parent deliveries, the subtree accounting, the
 * timers and the clock. The controller takes one of these at construction; this file holds the contract only, so the
 * controller's decisions stay in `leader-controller.ts`.
 */
import type { TimerPort } from "../../kernel/timer-port.ts";
import type { BotCreationRequest, CreatedBotView } from "../bots/bot-creation.ts";
import type { ParentInputDelivery } from "../orchestration/session-contracts.ts";
import type { AttemptRuntimeState, TaskRuntimeProjection } from "../orchestration/task-runtime.ts";
import type { WorkerReceiptOrigin } from "../orchestration/worker-receipt-origin.ts";
import type { LeaderBotView } from "./leader-delegation.ts";
import type { LeaderLedgerRuntime } from "./leader-delegation-ledger.ts";
import type { RequestCostBounds } from "./request-cost-bounds.ts";
import type { WorkerAgentView } from "./worker-agent-control.ts";
import type { GoalMail, WorkerMailLedger } from "./worker-mail-ledger.ts";

/** Linked turns stay under the hub's objective owner and the existing managed-job lifecycle. */
export interface LinkedLeaderPort {
	machine(alias: string): string | undefined;
	place(input: {
		readonly alias: string;
		readonly machineId: string;
		readonly objectiveId: string;
		readonly role: "leader" | "helper";
		readonly instructions: string;
		readonly idempotencyKey: string;
		readonly origin: WorkerReceiptOrigin;
		readonly budgetUsd?: number;
		readonly deadlineAt?: string;
		readonly isCurrent: () => boolean;
	}): Promise<"placed" | "busy" | "stale" | { readonly refused: string }>;
	/** Attempt ids whose stop is durable or whose executor already reported its terminal. */
	stop(
		machineId: string,
		attempts: readonly AttemptRuntimeState[],
		reason: "owner" | "deadline" | "revoked" | "superseded",
	): readonly string[];
}

export interface LeaderControllerDeps {
	readonly linked?: LinkedLeaderPort;
	readonly reserveLinkedTurn: RequestCostBounds["reserveLinkedTurn"];
	refreshLinkedTurnBudgets(): void;
	/** The root session's durable task runtime: the one store the delegation record lives in. */
	runtime(): LeaderLedgerRuntime;
	snapshot(): TaskRuntimeProjection;
	/** Fires after every orchestration store commit. */
	subscribe(listener: () => void): () => void;
	/** Every bot, retired ones included. */
	bots(): readonly LeaderBotView[];
	/** Creates a goal leader for one goal the orchestrator delegates; only the orchestrator appoints one. */
	createGoalLeader(request: BotCreationRequest): CreatedBotView;
	/** The bot a runtime is a direct (not group) generation of; undefined for any other worker. */
	directBotOf(runtimeAgentId: string): string | undefined;
	/** Every runtime a bot has had, its current one included. */
	runtimesOf(alias: string): readonly string[];
	workers(): readonly WorkerAgentView[];
	/**
	 * Sends words for a delegation to a bot; the turn they start is filed under that delegation. `idempotencyKey` makes a
	 * repeated send one message (the Outcome of a nested goal, sent to its parent leader, is one). `fromLeader` is the alias
	 * of the leader whose words these are, when they are not the orchestrator's.
	 */
	send(
		alias: string,
		text: string,
		delegationObjectiveId: string,
		options?: { readonly idempotencyKey?: string; readonly fromLeader?: string; readonly thirdParty?: true },
	): Promise<void>;
	/** Stops a bot's running turn and those of the bots it owns. */
	stop(alias: string): void;
	retire(alias: string): { retired: boolean; detail: string };
	acknowledge(notificationIds: readonly string[]): void;
	deliver(input: ParentInputDelivery): Promise<unknown>;
	origin(): WorkerReceiptOrigin;
	hasDelivered(deliveryId: string): boolean;
	/** Whether the parent worker's durable control accepted the notice, even after its goal closed. */
	hasAcceptedParentNotice(idempotencyKey: string): boolean;
	maxDepth(): number;
	/**
	 * Prepare a runtime for an exact goal or, without an objective, owner-direct chat. Returns false if an incompatible
	 * generation is busy or has unread control messages; never retires such a generation.
	 */
	prepareLeaderRuntime(leader: string, objectiveId?: string): boolean;
	/**
	 * The fleet subtree of a leader: its children are charged to it, so its share is opened while a goal runs and
	 * released when the goal is over. A nested leader's share sits under its parent leader's.
	 */
	openSubtree(leader: string, parentLeader?: string): void;
	closeSubtree(leader: string, reasonCode: string): void;
	/**
	 * Whether a subscription login the given bots run on has no allowance left in its usage window. Subscription turns are
	 * not metered, so this is the bound a delegation has beyond its metered `budgetUsd`.
	 */
	subscriptionExhausted(aliases: readonly string[]): boolean;
	isMeteredAttempt(attempt: AttemptRuntimeState): boolean;
	/** Whether a message filed under this delegation still waits in some bot's mailbox (unfinished work of the goal). */
	hasPendingDelegatedMessage(delegationObjectiveId: string): boolean;
	/**
	 * Whether the bot answers in a session of its own (`BotSessionHost.runsAsSession`, a machine joined over the link
	 * excepted): the goal waits for such a bot's reply to its workers' mail only while it does.
	 */
	botAnswersInSession(alias: string): boolean;
	/**
	 * Whether the bot `alias` still holds the mail `mailId` a goal's worker sent it: its inbox keeps the mail's record
	 * (waiting, or given to a turn not yet ended), or this session's replies keep the reply to it unread. Read from files any
	 * process writes; throws when they cannot be read.
	 */
	botHoldsMail(alias: string, mailId: string): boolean;
	/** Verifies a live worker in the answering bot's session serves this exact mail. */
	botMailWorkerActive?(mail: GoalMail, now: number): boolean;
	/**
	 * The session's record of its workers' mail (`WorkerMailLedger`): each goal's mail, which holds it open until its
	 * answer is handed on, and the spend the answers made, which its budget counts. Its changes trigger a pass.
	 */
	readonly mail: Pick<
		WorkerMailLedger,
		"subscribe" | "goalMails" | "openMail" | "getMail" | "goalSpentUsd" | "awaited" | "ended" | "retainGoals"
	>;
	/** Starts the messages the goal filed while it was paused, now that it runs again. */
	reconcileDelegatedMessages(delegationObjectiveId: string): void;
	/** The orchestration clock: the one attempts are stamped on. */
	now(): number;
	timers: TimerPort;
}
