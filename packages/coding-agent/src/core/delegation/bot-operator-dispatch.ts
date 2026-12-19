/**
 * Operator messages to a bot or a group: each send to a bot is ordered behind the earlier send to the same bot generation,
 * then goes to the bot's own session as its turn (the owner's word, a routine's prompt, the
 * orchestrator's ask, to a bot that answers in a session of its own), or reaches the bot's live worker (a follow-up, a
 * queued message or a steer) or starts a fresh worker generation bound to the bot, and a group send fans out to its
 * members and records the group's message.
 * The branch and disposal guards are checked before each durable write. The coordinator supplies the lanes, workers and
 * roster through its host port.
 */

import { strictCanonicalDigest, withoutUndefinedMembers } from "../../kernel/canonical.ts";
import type { SessionManager } from "../../kernel/node.ts";
import { isActiveLaneStatus, type LaneRecord } from "../autonomy/lane-tracker.ts";
import { withBotMemoryBlock } from "../bots/bot-chat-text.ts";
import { isCurrentTeamMember, teamIncarnation } from "../bots/bot-group-room.ts";
import { rootAskMail } from "../bots/bot-mail.ts";
import {
	type BotDeliveryOrigin,
	type BotOperatorMessageDispatchResult,
	type BotOperatorMessageOptions,
	leaderMessageSource,
} from "../bots/bot-operator-message-options.ts";
import { assertBotId, type BotRuntimeBindings, type BotRuntimeContext } from "../bots/bot-runtime-bindings.ts";
import {
	freshBotRuntimeId,
	isIsolatedGroupBotRuntimeId,
	isolatedGroupBotRuntimeId,
	keyedBotRuntimeId,
} from "../bots/bot-runtime-id.ts";
import type { BotSessionDelivery } from "../bots/bot-session-host.ts";
import { assertBotReachable, requireLocalGroupBot } from "../bots/bot-unreachable.ts";
import { botWorkerStart } from "../bots/bot-worker-start.ts";
import { workerIdForAttempt } from "../orchestration/attempt-agent-identity.ts";
import type { BackgroundLaneControllerDeps } from "../orchestration/background-lane-deps.ts";
import { isSameBotPeer } from "../orchestration/bot-peer.ts";
import type { OrchestrationDelegationLimits, WorkerResultContract } from "../orchestration/contracts.ts";
import { LINKED_WORKER_RESULT_ORIGIN } from "../orchestration/linked-placement.ts";
import type { AttemptRuntimeState } from "../orchestration/task-runtime.ts";
import type { RemoteHubController } from "../remote/hub-controller.ts";
import { captureActiveSessionBranch } from "../storage/session-snapshot.ts";
import type { GroupPeerSend } from "./bot-message-contract.ts";
import {
	normalizeBotOrTeamId,
	type PersistentBotTeamStore,
	type PersistentTeamMemberDelivery,
	type PersistentTeamMessage,
	type TeamOperatorMessageDispatchResult,
} from "./persistent-bot-team-store.ts";
import type { WorkerAgentControlPort, WorkerAgentView } from "./worker-agent-control.ts";
import { workerAgentMessageId } from "./worker-agent-control.ts";
import type { WorkerDelegationRequest } from "./worker-delegation-request.ts";

/** What a dispatch reads from and asks of the coordinator: the roster, the lanes and the worker runtime. */
export interface BotOperatorDispatchHost
	extends Pick<
		WorkerAgentControlPort,
		"sendSessionRootWorkerAgentMessage" | "followUpSessionRootWorkerAgent" | "cancelWorkerAgent"
	> {
	/**
	 * The bots that run as sessions of their own: the owner's direct words and a routine's prompt to such
	 * a bot go to its session.
	 */
	readonly botSessions: BotSessionDelivery;
	getBotTeamStore(): PersistentBotTeamStore;
	getRemoteHub(): Pick<RemoteHubController, "ask" | "send">;
	/** Drops the cached bot roster: a bot or group changed under it. */
	invalidateBotViews(): void;
	listWorkerAgents(): WorkerAgentView[];
	resolveModelSpec(rawModel?: string): { provider: string; modelId: string; thinkingLevel?: string };
	getLaneRecords(): LaneRecord[];
	messageWorkerPeer(
		agentId: string,
		message: string,
		peer: GroupPeerSend,
	): { started: boolean; steering: boolean; messageId: string; record?: LaneRecord; skipReason?: string };
	startWorkerDelegation(
		request: WorkerDelegationRequest,
		signal?: AbortSignal,
	): Promise<{ started: false; skipReason: string } | { started: true; record: LaneRecord }>;
	leaderDelegationLimits(): OrchestrationDelegationLimits;
	prepareLeaderRuntime(alias: string, objectiveId?: string): boolean;
	getWorkerAttemptResult(attemptId: string): WorkerResultContract | undefined;
	getWorkerAttempt(attemptId: string): AttemptRuntimeState | undefined;
}

/**
 * Only an owner's direct message may create a bot or bring a retired one back. A leader's brief always goes to a
 * worker. Other sends can go to a bot's session with their own recorded origin.
 */
function botMessageRoute(context: BotRuntimeContext, options: BotOperatorMessageOptions | undefined) {
	if (
		context.teamId !== undefined ||
		options?.fromLeader !== undefined ||
		options?.delegationObjectiveId !== undefined
	)
		return "worker";
	return context.teamId === undefined && !options?.fromRoot && !options?.fromRoutine ? "owner" : "recorded";
}

/**
 * The words a routine's prompt or the orchestrator's ask gives a bot's own session, and the origin its
 * turn is stamped with: the orchestrator's ask is mail from its session (`rootAskMail`), and a
 * routine's prompt to the bot alone carries the routine's origin. Leaders always run as workers.
 */
function sessionWords(
	message: string,
	options: GroupMemberMessageOptions | undefined,
	asking: () => Pick<SessionManager, "getSessionId" | "getBranch">,
): { readonly message: string; readonly origin: BotDeliveryOrigin } {
	if (options?.fromRoot) {
		const manager = asking();
		const mail = rootAskMail(manager.getSessionId(), manager.getBranch(), message, options.idempotencyKey);
		return { message: mail.prompt, origin: mail.origin };
	}
	if (!options?.fromRoutine) throw new Error("Bot message has no recorded origin.");
	return { message, origin: options.fromRoutine };
}

/** A send to one bot, and for a group member the group, its incarnation and the group's message it delivers. */
type GroupMemberMessageOptions = BotOperatorMessageOptions & {
	peer?: GroupPeerSend;
	/** Who initiated a room chat. Scheduled and peer messages carry their own source. */
	teamChat?: "owner" | "root";
	teamId?: string;
	teamIncarnationId?: string;
	/** The group's message this send delivers: the room the member reads leaves it out, since it is the mail itself. */
	teamMessageId?: string;
};

type BotDispatchBindings = Pick<BotRuntimeBindings, "runtime" | "bind"> &
	Partial<Pick<BotRuntimeBindings, "generationContext">>;

/** A bounded identifier scopes caller keys without leaking their content into persistent identities. */
function dispatchIdentity(...scope: unknown[]): string {
	return strictCanonicalDigest(withoutUndefinedMembers(scope.map((value) => value ?? null)));
}

/** Parse an explicit address once, with identical body handling for admission and replay. */
function groupAssignment(text: string): { address?: string; body: string } {
	const trimmed = text.trim();
	if (!trimmed.startsWith("@")) return { body: trimmed };
	const space = trimmed.search(/\s/u);
	return {
		address: trimmed.slice(1, space < 0 ? undefined : space).replace(/[:,;]+$/, ""),
		body: space < 0 ? "" : trimmed.slice(space + 1).trim(),
	};
}

/** Dispatches operator messages to bots and groups, one send at a time per bot generation. */
export class BotOperatorDispatch {
	private readonly deps: Pick<BackgroundLaneControllerDeps, "getSessionManager" | "isDisposed" | "getSettingsManager">;
	private readonly botBindings: BotDispatchBindings;
	private readonly host: BotOperatorDispatchHost;

	constructor(
		deps: Pick<BackgroundLaneControllerDeps, "getSessionManager" | "isDisposed" | "getSettingsManager">,
		botBindings: BotDispatchBindings,
		host: BotOperatorDispatchHost,
	) {
		this.deps = deps;
		this.botBindings = botBindings;
		this.host = host;
	}

	/** Includes queued callers: configuration cannot pass a start that has not published its runtime yet. */
	private readonly botDispatches = new Map<string, Promise<void>>();
	// shortcut: process-local receipts cover transports without a durable keyed-send port; restart replay needs that port.
	private readonly receipts = new Map<
		string,
		{
			fingerprint: string;
			result: Promise<BotOperatorMessageDispatchResult>;
			assertCurrent: () => void;
			settled: boolean;
		}
	>();

	async sendOperatorMessageToBot(
		agentId: string,
		message: string,
		options?: GroupMemberMessageOptions,
		beforeAccept?: () => void,
	): Promise<BotOperatorMessageDispatchResult> {
		const suppliedKey = options?.idempotencyKey ?? options?.fromRoutine?.ref;
		if (suppliedKey === "") throw new Error("A bot message replay key must not be empty.");
		if (suppliedKey !== undefined) options = { ...options, idempotencyKey: suppliedKey };
		const normId = normalizeBotOrTeamId(agentId, "agentId");
		assertBotId(normId);
		const manager = this.deps.getSessionManager();
		const teamId = options?.teamId ? normalizeBotOrTeamId(options.teamId, "teamId") : undefined;
		const team = teamId ? this.host.getBotTeamStore().getTeam(teamId) : undefined;
		const incarnation = team && teamIncarnation(team);
		if (
			teamId &&
			(!team?.memberAgentIds.includes(normId) ||
				(options?.teamIncarnationId && options.teamIncarnationId !== incarnation))
		)
			throw new Error("Bot is not a member of the selected group generation.");
		const context: BotRuntimeContext = {
			agentId: normId,
			...(team ? { teamId: team.teamId, teamIncarnationId: incarnation } : {}),
		};
		const assertBranch = captureActiveSessionBranch(
			this.deps,
			manager,
			"Bot message belongs to a previous session.",
			"Cannot dispatch a bot message after session disposal.",
		);
		const key = JSON.stringify([manager.getSessionId(), normId, context.teamId, context.teamIncarnationId]);
		const receiptKey = suppliedKey === undefined ? undefined : dispatchIdentity(key, suppliedKey);
		const fingerprint = dispatchIdentity(message, options);
		if (receiptKey !== undefined) {
			const receipt = this.receipts.get(receiptKey);
			if (receipt) {
				assertBranch();
				receipt.assertCurrent();
				if (receipt.fingerprint !== fingerprint)
					throw new Error("Bot message key conflicts with recorded content.");
				return receipt.result;
			}
		}
		const previous = this.botDispatches.get(key) ?? Promise.resolve();
		const result = previous.then(() => {
			assertBranch();
			beforeAccept?.();
			return this.dispatchOperatorMessageToBot(context, message, options, assertBranch, beforeAccept);
		});
		if (receiptKey !== undefined) {
			const receipt = { fingerprint, result, assertCurrent: assertBranch, settled: false };
			this.receipts.set(receiptKey, receipt);
			void result.then(
				() => {
					receipt.settled = true;
					// Pending sends are never evicted; discard the oldest completed receipts first.
					for (const [key, entry] of this.receipts) {
						if (this.receipts.size <= 512) break;
						if (entry.settled) this.receipts.delete(key);
					}
				},
				() => {
					if (this.receipts.get(receiptKey)?.result === result) this.receipts.delete(receiptKey);
				},
			);
		}
		const settled = result.then(
			() => undefined,
			() => undefined,
		);
		this.botDispatches.set(key, settled);
		void settled.then(() => {
			if (this.botDispatches.get(key) === settled) this.botDispatches.delete(key);
		});
		return result;
	}

	async sendGroupPeer(
		agentId: string,
		teamId: string,
		incarnation: string,
		message: string,
		peer: GroupPeerSend,
		assertCurrent: () => void,
	) {
		const result = await this.sendOperatorMessageToBot(
			agentId,
			message,
			{
				teamId,
				teamIncarnationId: incarnation,
				idempotencyKey: peer.replayKey,
				peer,
				...(peer.delegationObjectiveId ? { delegationObjectiveId: peer.delegationObjectiveId } : {}),
			},
			assertCurrent,
		);
		if (!result.messageId) throw new Error("Group peer message did not acquire a mailbox identity.");
		return {
			started: result.mode === "started" || result.mode === "followed_up",
			steering: result.mode === "steered",
			messageId: result.messageId,
		};
	}

	assertBotDispatchIdle(agentId: string): void {
		const sessionId = this.deps.getSessionManager().getSessionId();
		if (
			[...this.botDispatches.keys()].some((key) => {
				const [parent, alias] = JSON.parse(key);
				return parent === sessionId && alias === agentId;
			})
		)
			throw new Error(
				`Bot ${agentId} has a pending message dispatch; wait for it before editing or retiring the bot.`,
			);
	}

	private async dispatchOperatorMessageToBot(
		context: BotRuntimeContext,
		message: string,
		options: GroupMemberMessageOptions | undefined,
		assertCurrentBranch: () => void,
		beforeAccept?: () => void,
	): Promise<BotOperatorMessageDispatchResult> {
		// Do not revoke an already-admitted turn if its schedule changes afterwards.
		const assertAdmission = () => {
			assertCurrentBranch();
			beforeAccept?.();
			if (context.teamId) {
				if (!context.teamIncarnationId) throw new Error("Group generation is missing before admission.");
				this.host.getBotTeamStore().requireGroupBot(context.agentId, context.teamId, context.teamIncarnationId);
			}
		};
		const { agentId: normId, teamId, teamIncarnationId } = context;
		const store = this.host.getBotTeamStore();
		this.assertMembership(store, context, "before dispatch");
		// Only the owner's own word makes a bot it names or brings a retired one back; any other send to an id no bot has, or
		// to a retired bot, is refused before anything is written or started (`bot-unreachable.ts`).
		const route = botMessageRoute(context, options);
		const ownerDirect = route === "owner";
		// Room chat runs on isolated workers. Only a private owner send may create or revive a bot.
		const ownerChat = ownerDirect || (teamId !== undefined && options?.teamChat === "owner");
		const known = store.getBot(normId);
		const idempotencyKey = options?.idempotencyKey;
		if (
			teamId &&
			idempotencyKey !== undefined &&
			this.findKeyedWorkerStart(context, keyedBotRuntimeId(normId, idempotencyKey))
		)
			throw new Error(
				"This group message was already dispatched by an older worker generation; it cannot be replayed into a new conversation.",
			);
		const keyedRuntime =
			idempotencyKey === undefined
				? undefined
				: teamId
					? isolatedGroupBotRuntimeId(dispatchIdentity(normId, teamId, teamIncarnationId, idempotencyKey))
					: keyedBotRuntimeId(normId, idempotencyKey);
		let replayedStart = keyedRuntime === undefined ? undefined : this.findKeyedWorkerStart(context, keyedRuntime);
		if (known?.remote && !replayedStart) {
			if (options?.delegationObjectiveId)
				throw new Error("Delegated work for a linked leader must use its bound goal channel.");
			if (!ownerDirect) assertBotReachable(normId, known);
			if (teamId) requireLocalGroupBot(normId, known);
			// A machine joined over the link answers on its own; nothing here starts a worker for it.
			const hub = this.host.getRemoteHub();
			// The orchestrator's turn is a lane, so its end notifies the asker; the owner's own words stay chat.
			const remoteKey =
				idempotencyKey === undefined
					? undefined
					: dispatchIdentity(
							this.deps.getSessionManager().getSessionId(),
							teamId,
							teamIncarnationId,
							idempotencyKey,
						);
			assertAdmission();
			const messageId =
				options?.fromRoot || options?.answerInSession
					? await hub.ask(normId, message, remoteKey)
					: hub.send(normId, message, remoteKey);
			return { agentId: normId, mode: "queued", messageId, modelRef: "link/remote" };
		}
		// The owner's word, a routine's prompt and the orchestrator's ask to a bot with a session of its own
		// never need the worker runtime: they are that session's turn, the owner's or under their own origin.
		let bot =
			!replayedStart && route !== "worker"
				? store.ensureBotForDispatch(normId, ownerDirect ? () => this.host.resolveModelSpec() : undefined)
				: undefined;
		if (bot && this.host.botSessions.runsAsSession(bot)) {
			const words = ownerDirect
				? { message, origin: "owner" as const }
				: sessionWords(message, options, () => this.deps.getSessionManager());
			const wasRetired = bot.retired === true;
			if (wasRetired) store.upsertBot({ agentId: normId, retired: false });
			assertAdmission();
			try {
				const delivered = await this.host.botSessions.deliver(
					normId,
					words.message,
					beforeAccept ? { ...options, beforeAccept: assertAdmission } : (options ?? {}),
					words.origin,
				);
				this.host.invalidateBotViews();
				return delivered;
			} catch (error) {
				// A refused message (another session hosts the bot, its model is refused) leaves a retired bot retired.
				if (wasRetired) store.retireBot(normId);
				throw error;
			}
		}
		if (
			!teamId &&
			!replayedStart &&
			known?.leader &&
			!this.host.prepareLeaderRuntime(normId, options?.delegationObjectiveId)
		)
			throw new Error(
				"Leader is still handling a different goal or has pending messages. Wait for that work to finish.",
			);
		const runtime = this.botBindings.runtime(normId, teamId, teamIncarnationId);
		let liveAgents: WorkerAgentView[] = [];
		try {
			liveAgents = this.host.listWorkerAgents();
		} catch (error) {
			if (teamId) throw error;
			liveAgents = [];
		}
		// A session candidate already recorded this send. Adopt concurrent edits without stamping it twice.
		if (bot) {
			if (store.reload(true)) this.host.invalidateBotViews();
			bot = store.getBot(normId);
			if (!ownerDirect) assertBotReachable(normId, bot);
		}
		bot ??=
			teamId && teamIncarnationId
				? store.requireGroupBot(normId, teamId, teamIncarnationId)
				: store.ensureBotForDispatch(
						normId,
						ownerDirect
							? () => this.host.resolveModelSpec(liveAgents.find((agent) => agent.agentId === runtime)?.modelRef)
							: undefined,
					);

		const requestedMode = options?.mode ?? "follow_up";

		let existingAgent = liveAgents.find((a) => a.agentId === runtime && a.status !== "retired");
		if (teamId && existingAgent && !isIsolatedGroupBotRuntimeId(runtime)) {
			if (
				existingAgent.dispatch === "running" ||
				existingAgent.dispatch === "queued" ||
				existingAgent.activity === "active"
			)
				throw new Error(
					"The previous group worker is still active; wait for it to finish before starting an isolated conversation.",
				);
			existingAgent = undefined;
		}
		if (teamId && existingAgent && requestedMode === "start")
			throw new Error("This group already has a worker conversation; send a follow-up instead.");
		if (
			!replayedStart &&
			keyedRuntime !== undefined &&
			existingAgent?.agentId === keyedRuntime &&
			existingAgent.attemptId
		) {
			// Listing the agents may have loaded the worker projection for this session.
			replayedStart = this.findKeyedWorkerStart(context, keyedRuntime);
			if (!replayedStart) throw new Error("The original keyed bot start receipt is unavailable.");
		}

		if (!replayedStart && existingAgent && (requestedMode === "follow_up" || requestedMode === "queue")) {
			const group = this.assertMembership(store, context, "before dispatch");
			assertAdmission();
			if (options?.peer) {
				const sent = this.host.messageWorkerPeer(runtime, message, options.peer);
				if (!sent.messageId)
					throw new Error(`Bot ${normId} could not accept the peer message (${sent.skipReason ?? "refused"}).`);
				return {
					agentId: normId,
					mode: sent.steering ? "steered" : sent.started ? "followed_up" : "queued",
					messageId: sent.messageId,
					modelRef: existingAgent.modelRef ?? `${bot.provider}/${bot.modelId}`,
				};
			}
			const room =
				group && options?.teamMessageId
					? store.composeBotUnifiedMemoryContext(
							normId,
							group.teamId,
							teamIncarnationId,
							"worker",
							options.teamMessageId,
						).promptBlock
					: "";
			const words = withBotMemoryBlock(message, room);
			const messageOptions = {
				...(teamId ? { threadId: `team:${teamId}:${teamIncarnationId}` } : {}),
				...(options?.delegationObjectiveId ? { delegationObjectiveId: options.delegationObjectiveId } : {}),
				...(options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
				...leaderMessageSource(options, (alias) => this.botBindings.runtime(alias)),
				...(teamId && options?.fromRoutine?.thirdParty ? { agentWords: { turnOrigin: options.fromRoutine } } : {}),
				...(ownerChat ? { ownerDirect: true as const } : {}),
			};
			const modelRef = existingAgent.modelRef ?? `${bot.provider}/${bot.modelId}`;
			if (requestedMode === "queue") {
				const res = this.host.sendSessionRootWorkerAgentMessage(runtime, words, messageOptions);
				return { agentId: normId, mode: "queued", messageId: res.messageId, modelRef };
			}
			const res = this.host.followUpSessionRootWorkerAgent(runtime, words, messageOptions);
			if (!res.started && !res.steering && !res.messageId) {
				throw new Error(`Bot ${normId} could not accept the message (${res.skipReason ?? "refused"}).`);
			}
			return {
				agentId: normId,
				mode: res.steering ? "steered" : res.started ? "followed_up" : "queued",
				messageId: res.messageId,
				laneId: res.record?.laneId,
				modelRef,
			};
		}

		// Only the owner's own word reaches a retired bot here: the store refused every other send.
		if (bot.retired && !replayedStart) {
			bot = store.upsertBot({ agentId: normId, retired: false });
		}

		// Fresh worker start with preferredAgentId so lane and worker identity match the persistent bot
		// The memory block follows the task: the lane label, the roster line and the chat open on what the operator sent.
		let fullInstructions: string;
		if (options?.peer) {
			fullInstructions = message;
		} else if (replayedStart && teamId && teamIncarnationId && idempotencyKey && options?.teamMessageId) {
			const original = store.listTeamMessages(teamId).find((entry) => entry.messageId === options.teamMessageId);
			const attempt = replayedStart.attemptId ? this.host.getWorkerAttempt(replayedStart.attemptId) : undefined;
			if (
				!original ||
				original.teamIncarnationId !== teamIncarnationId ||
				original.sender.kind !== "operator" ||
				!original.targetAgentIds.includes(normId) ||
				groupAssignment(original.text).body !== message ||
				idempotencyKey !== dispatchIdentity(teamId, teamIncarnationId, original.messageId, normId) ||
				!attempt ||
				attempt.taskId !== replayedStart.laneId ||
				workerIdForAttempt(attempt) !== keyedRuntime ||
				attempt.dispatch.controlMessageId !==
					workerAgentMessageId(this.deps.getSessionManager().getSessionId(), idempotencyKey)
			)
				throw new Error("The original group dispatch cannot be verified for replay.");
			fullInstructions = attempt.dispatch.instructions;
		} else {
			if (replayedStart && teamId) throw new Error("The original group message is required for replay.");
			fullInstructions = withBotMemoryBlock(
				message,
				store.composeBotUnifiedMemoryContext(normId, teamId, teamIncarnationId, "worker", options?.teamMessageId)
					.promptBlock,
			);
		}

		const activeIds = Array.from(
			new Set(
				this.host
					.getLaneRecords()
					.filter((r) => isActiveLaneStatus(r.status))
					.map((r) => r.agentId ?? r.laneId)
					.filter((id): id is string => typeof id === "string" && id.length > 0 && id !== normId),
			),
		);

		const preferredAgentId = keyedRuntime ?? (teamId ? isolatedGroupBotRuntimeId() : freshBotRuntimeId());
		assertAdmission();
		if (!replayedStart) {
			// Publish the context before execution so recovery can identify the bot's group and history.
			this.botBindings.bind(normId, preferredAgentId, teamId, teamIncarnationId);
			if (!teamId)
				this.host.botSessions.noteHistoryRun(
					normId,
					this.deps.getSessionManager().getSessionId(),
					preferredAgentId,
				);
		}
		const peerRoom =
			options?.peer && !options.peer.turnOrigin?.thirdParty
				? replayedStart?.attemptId
					? this.host.getWorkerAttempt(replayedStart.attemptId)?.dispatch.initialPeer?.room
					: store.composeBotUnifiedMemoryContext(normId, teamId, teamIncarnationId, "worker").promptBlock ||
						undefined
				: undefined;
		const originalPeer = replayedStart?.attemptId
			? this.host.getWorkerAttempt(replayedStart.attemptId)?.dispatch.initialPeer
			: undefined;
		if (originalPeer?.botPeer && !isSameBotPeer(originalPeer.botPeer, options?.peer?.botPeer))
			throw new Error("The original group peer identity cannot be verified for replay.");
		const botPeer = replayedStart ? originalPeer?.botPeer : options?.peer?.botPeer;
		const started = await this.host.startWorkerDelegation({
			// The current record returned by the locked mutation, including another parent's edits.
			...botWorkerStart(this.deps.getSettingsManager().getWorkerModelPinPolicy(), bot),
			instructions: fullInstructions,
			...(options?.peer
				? {
						initialPeer: {
							senderAgentId: options.peer.senderAgentId,
							...(botPeer ? { botPeer } : {}),
							threadId: options.peer.threadId,
							expectReply: options.peer.expectReply,
							replayKey: options.peer.replayKey,
							...(peerRoom ? { room: peerRoom } : {}),
						},
						...(options.peer.receiptOrigin ? { receiptOrigin: options.peer.receiptOrigin } : {}),
						...(options.peer.turnOrigin ? { turnOrigin: options.peer.turnOrigin } : {}),
					}
				: {}),
			...(teamId ? { forkTurns: "none" } : {}),
			...(teamId || beforeAccept ? { assertReceiptAdmission: assertAdmission } : {}),
			preferredAgentId,
			// A leader's brief to a bot that has no live worker starts it under the delegation, not the foreground goal.
			...(options?.delegationObjectiveId ? { delegationObjectiveId: options.delegationObjectiveId } : {}),
			...(options?.idempotencyKey ? { messageReplayKey: options.idempotencyKey } : {}),
			...(options?.thirdParty === true ? { turnOrigin: LINKED_WORKER_RESULT_ORIGIN } : {}),
			...(teamId && options?.fromRoutine?.thirdParty ? { turnOrigin: options.fromRoutine } : {}),
			...(ownerChat ? { ownerDirect: true as const } : {}),
			// A standing leader's runtime is granted the children it may start (`admitNested`); any other bot is a leaf.
			...(bot.leader === true ? { delegationLimits: this.host.leaderDelegationLimits() } : {}),
			...(activeIds.length > 0
				? {
						parallelWork: {
							independentOf: activeIds,
							justification: `Direct operator chat with persistent bot ${normId}`,
						},
					}
				: {}),
		});

		if (!started.started) {
			throw new Error(`Failed to start persistent bot agent "${normId}": ${started.skipReason ?? "unknown error"}`);
		}
		const startedAgentId = started.record.agentId ?? started.record.laneId;
		if (replayedStart) {
			// Revalidate the command through worker admission without rewinding the current runtime binding.
			assertCurrentBranch();
			if (startedAgentId !== preferredAgentId || started.record.laneId !== replayedStart.laneId)
				throw new Error("Bot start replay returned a different runtime identity.");
		} else {
			this.confirmWorkerBinding(context, assertCurrentBranch, started.record, preferredAgentId);
			this.host.invalidateBotViews();
		}
		return {
			mode: "started",
			agentId: normId,
			laneId: started.record.laneId,
			modelRef: started.record.modelRef ?? `${bot.provider}/${bot.modelId}`,
			messageId: options?.peer
				? workerAgentMessageId(this.deps.getSessionManager().getSessionId(), options.peer.replayKey)
				: idempotencyKey === undefined
					? `bot-msg-${Date.now()}`
					: `bot-msg-${dispatchIdentity(normId, teamId, teamIncarnationId, idempotencyKey)}`,
		};
	}

	private findKeyedWorkerStart(context: BotRuntimeContext, keyedRuntime: string): LaneRecord | undefined {
		const { agentId, teamId, teamIncarnationId } = context;
		if (this.botBindings.runtime(agentId, teamId, teamIncarnationId) !== keyedRuntime) {
			const prior = this.botBindings.generationContext?.(keyedRuntime);
			if (prior?.agentId !== agentId || prior.teamId !== teamId || prior.teamIncarnationId !== teamIncarnationId)
				return undefined;
		}
		return this.host
			.getLaneRecords()
			.find(
				(record) => record.type === "worker" && record.laneId === keyedRuntime && record.attemptId !== undefined,
			);
	}

	private assertMembership(
		store: PersistentBotTeamStore,
		{ agentId, teamId, teamIncarnationId }: BotRuntimeContext,
		phase: "before dispatch" | "while starting",
	) {
		if (!teamId) return;
		if (store.reload(true)) this.host.invalidateBotViews();
		const team = store.getTeam(teamId);
		if (!isCurrentTeamMember(team, agentId, teamIncarnationId))
			throw new Error(`Bot membership or selected group changed ${phase}.`);
		return team;
	}

	private confirmWorkerBinding(
		context: BotRuntimeContext,
		assertCurrentBranch: () => void,
		record: LaneRecord,
		preferredAgentId: string,
	): void {
		const startedAgentId = record.agentId ?? record.laneId;
		try {
			assertCurrentBranch();
			if (startedAgentId !== preferredAgentId) throw new Error("Bot start returned a different runtime identity.");
		} catch (bindingError) {
			const { agentId } = context;
			try {
				const current = this.host.listWorkerAgents().find((agent) => agent.agentId === startedAgentId);
				if (!record.attemptId || current?.attemptId !== record.attemptId)
					throw new Error("The started attempt is no longer current; later work was not cancelled.");
				if (!this.host.getWorkerAttemptResult(record.attemptId)) {
					const cancelled = this.host.cancelWorkerAgent(startedAgentId, "bot_binding_publication_failed");
					if (cancelled?.attemptId !== record.attemptId)
						throw new Error("Cancellation did not confirm the exact started attempt.");
				}
			} catch (cleanupError) {
				throw new AggregateError(
					[bindingError, cleanupError],
					`Bot ${agentId} binding failed for ${startedAgentId}/${record.attemptId ?? "unknown"}; cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
				);
			}
			throw new Error(
				`Bot ${agentId} binding failed for ${startedAgentId}/${record.attemptId}; its started work was cancelled or already terminal: ${bindingError instanceof Error ? bindingError.message : String(bindingError)}`,
				{ cause: bindingError },
			);
		}
	}

	/** Room chat addresses everyone by default. Assignments and routines use the team's saved contact when present. */
	async sendOperatorMessageToTeam(
		teamIdRaw: string,
		message: string,
		source: BotDeliveryOrigin | "root" = "owner",
		idempotencyKey: string | undefined = typeof source === "string" ? undefined : source.ref,
		expectedIncarnation?: string,
		beforePublish?: () => void,
	): Promise<TeamOperatorMessageDispatchResult> {
		const manager = this.deps.getSessionManager();
		const assertContext = captureActiveSessionBranch(
			this.deps,
			manager,
			"Group message belongs to a previous session.",
		);
		assertContext();
		const teamId = normalizeBotOrTeamId(teamIdRaw, "teamId");
		const store = this.host.getBotTeamStore();
		const team = store.getTeam(teamId);
		if (!team) {
			throw new Error(`Cannot send message to nonexistent team "${teamId}". Create the team first.`);
		}

		const members = team.memberAgentIds;
		if (members.length === 0) {
			throw new Error(`Team "${teamId}" has no members to receive messages.`);
		}

		const incarnation = teamIncarnation(team);
		if (expectedIncarnation !== undefined && expectedIncarnation !== incarnation)
			throw new Error(`Group ${teamId} was replaced; the message belongs to a different generation.`);
		const timestamp = Date.now();
		const messageId =
			idempotencyKey === undefined
				? `team-msg-${timestamp}-${Math.random().toString(36).slice(2, 8)}`
				: `team-msg-${dispatchIdentity(teamId, incarnation, idempotencyKey)}`;
		const { address, body: contentForBots } = groupAssignment(message);
		if (!contentForBots) throw new Error("Give the team a task after the optional member address.");
		const recipient = address ?? (source === "owner" ? undefined : team.coordinatorAgentId);
		let targetAgentIds = members;
		if (recipient !== undefined) {
			// Saved handles are exact. Only an explicitly written address can use a case-insensitive match.
			const matched = members.includes(recipient)
				? recipient
				: address !== undefined && members.find((id) => id.toLowerCase() === address.toLowerCase());
			if (!matched) throw new Error(`Bot ${recipient} is not a member of group ${teamId}.`);
			targetAgentIds = [matched];
		}
		store.ensureTeamMemoryFile(teamId);
		// The owner's message enters the log before the first dispatch, so a member that answers at once is logged after
		// the question it answers. Each member's outcome is recorded on it as that member's dispatch settles.
		let teamMsg: PersistentTeamMessage = {
			messageId,
			teamId,
			sender: { kind: "operator" },
			text: message,
			timestamp,
			targetAgentIds: [...targetAgentIds],
			deliveries: [],
		};
		assertContext();
		teamMsg = store.appendScopedTeamMessage(teamMsg, incarnation, beforePublish);
		const targets = teamMsg.targetAgentIds;
		for (const memberId of targets) {
			assertContext();
			const previous = teamMsg.deliveries.find((delivery) => delivery.agentId === memberId);
			if (previous && previous.outcome !== "failed") continue;
			let delivery: PersistentTeamMemberDelivery;
			try {
				const botResult = await this.sendOperatorMessageToBot(
					memberId,
					contentForBots,
					{
						teamId,
						teamIncarnationId: incarnation,
						teamMessageId: messageId,
						...(idempotencyKey === undefined
							? {}
							: { idempotencyKey: dispatchIdentity(teamId, incarnation, messageId, memberId) }),
						...(typeof source === "string" ? { teamChat: source } : { fromRoutine: source }),
					},
					beforePublish,
				);
				// A member either takes the words as a steer or in a follow-up turn of its own, and the record keeps which.
				delivery = {
					agentId: memberId,
					outcome: botResult.mode === "steered" ? "steering" : botResult.mode,
					messageId: botResult.messageId,
				};
			} catch (err) {
				delivery = {
					agentId: memberId,
					outcome: "failed",
					detail: err instanceof Error ? err.message : String(err),
				};
			}
			assertContext();
			teamMsg = store.recordTeamMessageDelivery(team, messageId, delivery);
		}

		const deliveries = targets.map((memberId) => teamMsg.deliveries.find((entry) => entry.agentId === memberId)!);
		return {
			teamId,
			message: { ...teamMsg, deliveries: [...deliveries] },
			deliveries,
		};
	}
}
