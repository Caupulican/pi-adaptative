/**
 * The bot messaging directory one bot runtime reads and writes through: which bots and groups it may reach, the
 * conversation's group admission, and the leader moves a leader bot may make (ask the root, start an owned bot, hand a
 * part of its goal to a standing leader, update a leader it handed a goal to). No bot creates a bot here: only the
 * orchestrator does, through its own `bot` tool. It is built per attempt from a host of
 * the coordinator's ports; the coordinator's private members are reached through arrow functions in its own method, never
 * through a cast. `createBotMessageBroker` turns the directory into the broker the bot_message tool calls.
 *
 * A direct send to a bot that answers in a session of its own is mail from the sending worker (`workerMail`). Group sends
 * use only the recipient's worker in that group and incarnation, even when it has a direct session of its own.
 *
 * A session that directs workers and manages no bots (a bot's own) gets `createSessionScopedBotMessageDirectory`: its
 * workers stay inside it, so they reach no bot and no group, and answer only their session root.
 */

import type { SessionManager } from "../../kernel/node.ts";
import { isCurrentTeamMember } from "../bots/bot-group-room.ts";
import { MAX_BOT_MAIL_HOPS, replayedMailId, workerMail } from "../bots/bot-mail.ts";
import { botReplyView } from "../bots/bot-reply-view.ts";
import type { BotRuntimeBindings } from "../bots/bot-runtime-bindings.ts";
import { isIsolatedGroupBotRuntimeId } from "../bots/bot-runtime-id.ts";
import type { BotSessionHost } from "../bots/bot-session-host.ts";
import { BotUnreachableError, requireLocalGroupBot } from "../bots/bot-unreachable.ts";
import { captureActiveSessionBranch } from "../storage/session-snapshot.ts";
import type {
	BotMessageBroker,
	BotMessageDirectory,
	BotOwnedStartOutcome,
	BotSessionMailInput,
	GroupPeerSend,
} from "./bot-message-contract.ts";
import type { LeaderController } from "./leader-controller.ts";
import type { LeadRequest } from "./leader-delegation.ts";
import type { DelegationRecord } from "./leader-delegation-ledger.ts";
import { currentDelegationFor } from "./leader-view.ts";
import {
	normalizeBotOrTeamId,
	type PersistentBotRecord,
	type PersistentBotTeamStore,
} from "./persistent-bot-team-store.ts";
import { sessionRootAddress } from "./session-root-mailbox.ts";
import type { WorkerAgentView } from "./worker-agent-control.ts";
import type { WorkerAgentControlCoordinator } from "./worker-agent-control-coordinator.ts";
import { normalizeWorkerMessageContent } from "./worker-agent-message-options.ts";
import type { WorkerMailLedger } from "./worker-mail-ledger.ts";
import { ReplyAuthorizationError } from "./worker-reply-authorization.ts";

/** The coordinator's members one bot messaging directory uses; each is a plain port, bound at the call. */
export interface BotMessageDirectoryHost {
	getSessionManager(): SessionManager;
	isDisposed(): boolean;
	/** The bots that answer in sessions of their own: a send to one is mail to its session. */
	readonly botSessions: Pick<BotSessionHost, "runsAsSession" | "stateOf" | "mailFromWorker">;
	readonly botBindings: Pick<BotRuntimeBindings, "generationContext" | "runtime">;
	getBotTeamStore(): PersistentBotTeamStore;
	invalidateBotViews(): void;
	listWorkerAgents(): WorkerAgentView[];
	getLeaders(): LeaderController;
	/** The session's record of its workers' mail: the hop of the bots' replies its workers' turns continue. */
	workerMail(): Pick<WorkerMailLedger, "hopAfter">;
	/** Every delegation to a leader, read without building the leader controller. */
	leaderDelegations(): DelegationRecord[];
	senderGoal(sender: string, attemptId: string): string | undefined;
	canStartOwnedBot(sender: string): boolean;
	startOwnedBotAsChild(
		leaderAgentId: string,
		leaderAlias: string,
		alias: string,
		message: string,
		invocationId: string,
		assertCurrent: () => void,
	): Promise<BotOwnedStartOutcome>;
	startGroupPeer(
		agentId: string,
		teamId: string,
		incarnation: string,
		message: string,
		peer: GroupPeerSend,
		assertCurrent: () => void,
	): Promise<ReturnType<WorkerAgentControlCoordinator["messageWorkerPeer"]>>;
}

/** A separate bot session cannot enforce the file and spending limits of a delegated turn. */
function sessionMailRefusal(turn: BotSessionMailInput["turn"]): string | undefined {
	return turn?.objectiveId === undefined
		? undefined
		: "A goal cannot send to a bot session without its authority ceiling. Use a supervised helper for this goal.";
}

function directBotPairAllowed(members: ReadonlySet<string>, sender: string, target: string): boolean {
	return !members.has(sender) && !members.has(target);
}

function groupMemberIds(teams: readonly { readonly memberAgentIds: readonly string[] }[]): Set<string> {
	return new Set(teams.flatMap((team) => team.memberAgentIds));
}

function assertDirectBotPair(store: PersistentBotTeamStore, sender: string, target: string): void {
	if (!directBotPairAllowed(groupMemberIds(store.listTeams()), sender, target))
		throw new Error("Group messages require a conversation admitted to that group.");
}

/** Whether `sender`'s attempt `attemptId` still runs on the session and branch the directory was built on; throws otherwise. */
function senderFence(
	host: Pick<BotMessageDirectoryHost, "getSessionManager" | "isDisposed" | "listWorkerAgents">,
	sender: string,
	attemptId: string,
): () => void {
	const assertBranch = captureActiveSessionBranch(
		host,
		host.getSessionManager(),
		"Bot messaging session is no longer current.",
	);
	return () => {
		assertBranch();
		const source = host.listWorkerAgents().find((agent) => agent.agentId === sender);
		if (source?.attemptId !== attemptId || source.dispatch !== "running")
			throw new Error("Bot messaging sender generation is no longer current.");
	};
}

/**
 * The directory of a worker of a bot's own session: it lists nothing, resolves no bot, and authorizes a reply
 * only to its own session root. No leader move is offered.
 */
export function createSessionScopedBotMessageDirectory(
	host: Pick<BotMessageDirectoryHost, "getSessionManager" | "isDisposed" | "listWorkerAgents">,
	sender: string,
	attemptId: string,
): BotMessageDirectory {
	const manager = host.getSessionManager();
	const assertCurrent = senderFence(host, sender, attemptId);
	const reachesNoBot = (): never => {
		assertCurrent();
		throw new Error("This session's workers reach no bot or group: they answer only their session root.");
	};
	return {
		sessionRootOnly: true,
		assertCurrent,
		ownLeader: () => undefined,
		list: () => {
			assertCurrent();
			return { groups: [], totalGroups: 0, peers: [], total: 0 };
		},
		resolve: reachesNoBot,
		mailSession: async () => reachesNoBot(),
		threadId: () => {
			assertCurrent();
			return undefined;
		},
		replyAuthorizer: (teamId) => {
			assertCurrent();
			return (_thread, requester) => {
				if (teamId !== undefined || requester !== sessionRootAddress(manager.getSessionId()))
					throw new ReplyAuthorizationError("Reply requester is outside this session.");
			};
		},
		recordSent: () => {},
	};
}

export function createBotMessageDirectory(
	host: BotMessageDirectoryHost,
	sender: string,
	attemptId: string,
): BotMessageDirectory {
	const manager = host.getSessionManager();
	const assertSender = senderFence(host, sender, attemptId);
	const context = host.botBindings.generationContext(sender);
	const sourceAlias = context.agentId;
	const thread = context.teamId ? `team:${context.teamId}:${context.teamIncarnationId}` : undefined;
	const store = host.getBotTeamStore();
	const refresh = () => {
		if (store.reload(true)) host.invalidateBotViews();
	};
	refresh();
	const admittedMembers = new Set(context.teamId ? (store.getTeam(context.teamId)?.memberAgentIds ?? []) : []);
	const assertCurrent = (teamId?: string) => {
		assertSender();
		refresh();
		if (
			sourceAlias &&
			store.getBot(sourceAlias) &&
			host.botBindings.runtime(sourceAlias, context.teamId, context.teamIncarnationId) !== sender
		)
			throw new Error("Bot messaging sender alias has been rebound.");
		if (teamId !== undefined && teamId !== context.teamId)
			throw new Error("This bot conversation is not admitted to the requested group.");
		if (!context.teamId) return undefined;
		if (!isIsolatedGroupBotRuntimeId(sender))
			throw new Error(
				"This group worker predates conversation isolation; ask the parent to start a new group turn.",
			);
		requireLocalGroupBot(sourceAlias, store.getBot(sourceAlias));
		const team = store.getTeam(context.teamId);
		if (!isCurrentTeamMember(team, sourceAlias, context.teamIncarnationId) || !admittedMembers.has(sourceAlias))
			throw new Error("This bot's group membership was removed or replaced.");
		return team;
	};
	const senderRecord = sourceAlias ? store.getBot(sourceAlias) : undefined;
	// The one predicate the bots' host keeps a session by; a machine joined over the link takes no mail.
	const answersInSession = (bot: PersistentBotRecord) => bot.remote !== true && host.botSessions.runsAsSession(bot);
	const recordSent = (messageId: string, target: string, message: string) => {
		if (!context.teamId || !context.teamIncarnationId) return;
		store.appendScopedTeamMessage(
			{
				messageId,
				teamId: context.teamId,
				sender: { kind: "bot", agentId: sourceAlias },
				text: message,
				timestamp: Date.now(),
				targetAgentIds: [target],
				deliveries: [{ agentId: target, outcome: "queued", messageId }],
			},
			context.teamIncarnationId,
		);
	};
	const senderIsLeader = senderRecord?.leader === true && senderRecord.retired !== true;
	// A leader hands a part of its goal on only while that goal runs and its envelope still allows a nested leader.
	const ownGoal =
		senderIsLeader && sourceAlias ? currentDelegationFor(host.leaderDelegations(), sourceAlias) : undefined;
	const activeGoal =
		ownGoal?.state === "running" && host.senderGoal(sender, attemptId) === ownGoal.objectiveId ? ownGoal : undefined;
	const mayLead = activeGoal?.charter.envelope.capabilities.includes("delegate") === true;
	const isCurrentLeaderGoal = () => {
		if (!activeGoal) return false;
		const current = currentDelegationFor(host.leaderDelegations(), sourceAlias);
		const leader = store.getBot(sourceAlias);
		return (
			leader?.leader === true &&
			!leader.retired &&
			current?.state === "running" &&
			current.objectiveId === activeGoal.objectiveId &&
			host.senderGoal(sender, attemptId) === activeGoal.objectiveId
		);
	};
	const assertLeaderGoal = () => {
		assertCurrent();
		if (!isCurrentLeaderGoal()) throw new Error("This leader turn no longer belongs to its running goal.");
	};
	const assertDirectTarget = (target: string) => {
		assertLeaderGoal();
		const alias = normalizeBotOrTeamId(target, "agentId");
		assertDirectBotPair(store, sourceAlias, alias);
		return alias;
	};
	// A bot a leader made asks that leader for more bots, while the leader still leads.
	const ownLeader = () => {
		const creator = senderRecord?.createdBy ? store.getBot(senderRecord.createdBy) : undefined;
		if (
			!creator?.leader ||
			creator.retired ||
			currentDelegationFor(host.leaderDelegations(), creator.agentId)?.state !== "running"
		)
			return undefined;
		if (context.teamId) {
			const team = store.getTeam(context.teamId);
			return isCurrentTeamMember(team, creator.agentId, context.teamIncarnationId) &&
				admittedMembers.has(creator.agentId)
				? creator.agentId
				: undefined;
		}
		return directBotPairAllowed(groupMemberIds(store.listTeams()), sourceAlias, creator.agentId)
			? creator.agentId
			: undefined;
	};
	return {
		assertCurrent,
		ownLeader,
		...(activeGoal && !context.teamId
			? {
					askRoot: (question: string, idempotencyKey?: string) => {
						assertLeaderGoal();
						return host.getLeaders().askRoot(sourceAlias, question, idempotencyKey);
					},
					startOwnedBot: (agentId: string, message: string, invocationId: string) => {
						const alias = assertDirectTarget(agentId);
						return host.startOwnedBotAsChild(sender, sourceAlias, alias, message, invocationId, () => {
							assertDirectTarget(alias);
						});
					},
					...(mayLead
						? {
								lead: (request: LeadRequest, idempotencyKey?: string) => {
									if (request.agentId === undefined) assertLeaderGoal();
									else assertDirectTarget(request.agentId);
									return host.getLeaders().delegateFrom(sourceAlias, request, idempotencyKey);
								},
							}
						: {}),
					sendToSubLeader: async (agentId: string, message: string, idempotencyKey?: string) => {
						const alias = assertDirectTarget(agentId);
						if (!leadsGoalHandedBy(host.leaderDelegations(), sourceAlias, alias)) return false;
						await host.getLeaders().update(alias, message, sourceAlias, idempotencyKey);
						return true;
					},
				}
			: {}),
		list: (teamId, turn) => {
			const group = assertCurrent(teamId);
			const refusal = sessionMailRefusal(turn);
			const teams = store.listTeams();
			const members = groupMemberIds(teams);
			const mayStartOwned = !group && isCurrentLeaderGoal() && host.canStartOwnedBot(sender);
			const groups = teams.filter((team) =>
				group ? team.teamId === group.teamId : team.memberAgentIds.includes(sourceAlias),
			);
			const agents = new Map(host.listWorkerAgents().map((agent) => [agent.agentId, agent]));
			const peers = store
				.listBots({ includeRetired: true })
				.filter(
					(bot) =>
						bot.agentId !== sourceAlias &&
						(group
							? group.memberAgentIds.includes(bot.agentId) && admittedMembers.has(bot.agentId)
							: directBotPairAllowed(members, sourceAlias, bot.agentId)),
				)
				.map((bot) => {
					if (!group && !bot.retired && answersInSession(bot))
						return {
							agentId: bot.agentId,
							displayName: bot.displayName,
							state: host.botSessions.stateOf(bot.agentId) ?? "idle",
							available: refusal === undefined,
							...(refusal ? { reason: refusal } : {}),
						};
					const runtime = host.botBindings.runtime(bot.agentId, context.teamId, context.teamIncarnationId);
					const agent =
						group && (bot.remote || !isIsolatedGroupBotRuntimeId(runtime)) ? undefined : agents.get(runtime);
					const startable = mayStartOwned && bot.remote !== true && bot.createdBy === sourceAlias;
					return {
						agentId: bot.agentId,
						displayName: bot.displayName,
						state:
							bot.retired || (!group && agent?.status === "retired" && !startable)
								? "retired"
								: agent?.status === "retired"
									? "inactive"
									: (agent?.activity ?? "inactive"),
						available:
							!bot.retired &&
							(group ? !bot.remote : (agent !== undefined && agent.status !== "retired") || startable),
						...(bot.leader ? { leader: true as const } : {}),
					};
				});
			return {
				groups: groups.slice(0, 128).map(({ teamId, name }) => ({ teamId, name })),
				totalGroups: groups.length,
				peers: peers.slice(0, 128),
				total: peers.length,
			};
		},
		resolve: (target, teamId) => {
			const group = assertCurrent(teamId);
			const alias = normalizeBotOrTeamId(target, "agentId");
			if (group && (!group.memberAgentIds.includes(alias) || !admittedMembers.has(alias)))
				throw new Error("Group messages require a conversation admitted to that group.");
			if (!group) assertDirectBotPair(store, sourceAlias, alias);
			const found = store.getBot(alias);
			const bot = group ? requireLocalGroupBot(alias, found) : found;
			if (!bot || bot.retired) throw new Error(`Bot ${alias} is missing or retired.`);
			if (!group && answersInSession(bot)) {
				if (alias === sourceAlias) throw new Error("A bot cannot message itself.");
				return { kind: "session", agentId: alias };
			}
			const runtime = host.botBindings.runtime(alias, context.teamId, context.teamIncarnationId);
			if (runtime === sender) throw new Error("A bot cannot message itself.");
			const currentSender = store.getBot(sourceAlias);
			const botPeer =
				currentSender &&
				!currentSender.retired &&
				currentSender.remote !== true &&
				host.botBindings.runtime(sourceAlias, context.teamId, context.teamIncarnationId) === sender
					? { sender: sourceAlias, recipient: bot.agentId }
					: undefined;
			const recipient = host.listWorkerAgents().find((agent) => agent.agentId === runtime);
			if (group && (!recipient || recipient.status === "retired" || !isIsolatedGroupBotRuntimeId(runtime)))
				return { kind: "group-inactive", agentId: alias, ...(botPeer ? { botPeer } : {}) };
			if (!recipient || recipient.status === "retired")
				throw new Error(`Bot ${alias} is inactive in this parent session; ask the parent to start it.`);
			return { kind: "worker", runtime, ...(botPeer ? { botPeer } : {}) };
		},
		startGroupPeer: (alias, message, peer) => {
			const group = assertCurrent();
			if (
				!group ||
				!context.teamIncarnationId ||
				!admittedMembers.has(alias) ||
				!group.memberAgentIds.includes(alias)
			)
				throw new Error("Bot is not admitted to the current group.");
			requireLocalGroupBot(alias, store.getBot(alias));
			return host.startGroupPeer(alias, group.teamId, context.teamIncarnationId, message, peer, () => {
				const current = assertCurrent();
				if (!current?.memberAgentIds.includes(alias) || !admittedMembers.has(alias))
					throw new Error("Group recipient is no longer admitted.");
				requireLocalGroupBot(alias, store.getBot(alias));
			});
		},
		mailSession: async ({ agentId: alias, message, replayKey, thirdParty, teamId, turn }) => {
			if (assertCurrent(teamId)) throw new Error("Group messages must use the group's worker conversation.");
			const refusal = sessionMailRefusal(turn);
			if (refusal) throw new Error(refusal);
			const mailId = replayedMailId(replayKey);
			const sessionId = manager.getSessionId();
			// The mail continues the chain of a bot's reply that started the sender's turn or that the turn read, in a goal or not.
			const hop = host.workerMail().hopAfter(sender, turn);
			if (hop > MAX_BOT_MAIL_HOPS)
				throw new Error(
					`Not sent: this would be mail ${hop} in one chain of mails, past the bound of ${MAX_BOT_MAIL_HOPS}. Stop the exchange and report what you have in your answer.`,
				);
			const mail = workerMail({
				sessionId,
				runtime: sender,
				...(senderRecord ? { name: sourceAlias } : {}),
				text: message,
				thirdParty,
				mailId,
				hop,
			});
			const sent = await host.botSessions.mailFromWorker(sourceAlias, alias, mail);
			return {
				...sent,
				messageId: mailId,
				detail:
					"Mailed to the bot's own session: its answer reaches you on its own as a later message; do not wait for it.",
			};
		},
		threadId: (teamId) => {
			assertCurrent(teamId);
			return thread;
		},
		replyAuthorizer: (teamId) => {
			const group = assertCurrent();
			const members = group ? undefined : groupMemberIds(store.listTeams());
			return (requestThread, requester) => {
				if (teamId !== undefined && teamId !== context.teamId)
					throw new ReplyAuthorizationError("Reply belongs to another conversation group.");
				if (requester === sessionRootAddress(manager.getSessionId())) {
					if (group && requestThread !== thread)
						throw new ReplyAuthorizationError("Reply belongs to another conversation group.");
					return;
				}
				if (requestThread !== thread || !requester)
					throw new ReplyAuthorizationError("Reply belongs to another conversation group.");
				const peer = host.botBindings.generationContext(requester);
				if (
					(group && !isIsolatedGroupBotRuntimeId(requester)) ||
					(group && host.botBindings.runtime(peer.agentId, peer.teamId, peer.teamIncarnationId) !== requester) ||
					peer.teamId !== context.teamId ||
					peer.teamIncarnationId !== context.teamIncarnationId ||
					(group
						? !group.memberAgentIds.includes(peer.agentId) || !admittedMembers.has(peer.agentId)
						: !directBotPairAllowed(members!, sourceAlias, peer.agentId))
				)
					throw new ReplyAuthorizationError("Reply requester is outside this conversation group.");
				if (group) {
					const bot = store.getBot(peer.agentId);
					if (bot?.remote)
						throw new ReplyAuthorizationError("Reply requester is outside this conversation group.");
					try {
						requireLocalGroupBot(peer.agentId, bot);
					} catch (error) {
						if (error instanceof BotUnreachableError)
							throw new ReplyAuthorizationError("Reply requester is outside this conversation group.");
						throw error;
					}
				}
			};
		},
		recordSent,
	};
}

/** Whether `child` leads the open goal that `parent` handed on: the child's goal is nested under the parent's current goal. */
function leadsGoalHandedBy(records: readonly DelegationRecord[], parent: string, child: string): boolean {
	const parentGoal = currentDelegationFor(records, parent);
	const childGoal = currentDelegationFor(records, child);
	return parentGoal !== undefined && childGoal?.charter.parentObjectiveId === parentGoal.objectiveId;
}

/** What a bot's send and reply go through: the coordinator's control calls, the sender's runtime and the invocation's replay key. */
export interface BotMessageBrokerPorts {
	readonly senderAgentId: string;
	readonly control: Pick<
		WorkerAgentControlCoordinator,
		| "messageWorkerPeer"
		| "openWorkerReplyRequests"
		| "replyToWorkerAgentMessage"
		| "senderTurnOrigin"
		| "senderTurn"
		| "senderReceiptOrigin"
	>;
	/** The replay key of one tool invocation: a repeated call with the same key is one message. */
	idempotencyKey(invocationId: string): string;
}

/**
 * The broker the bot_message tool calls for one bot runtime: every member the directory offers, the sends and replies
 * through the coordinator, and each leader-only move present only where the directory offers it.
 */
export function createBotMessageBroker(directory: BotMessageDirectory, ports: BotMessageBrokerPorts): BotMessageBroker {
	const { askRoot, startOwnedBot, lead, sendToSubLeader, sessionRootOnly } = directory;
	const openRequests = (teamId?: string) => {
		const authorize = directory.replyAuthorizer(teamId);
		return ports.control.openWorkerReplyRequests(ports.senderAgentId, (request) =>
			authorize(request.threadId, request.senderAgentId),
		);
	};
	return {
		...(sessionRootOnly ? { sessionRootOnly } : {}),
		openReplyCount: () => openRequests().length,
		list: (teamId, replyToMessageId, offset) => {
			const requests = openRequests(teamId);
			const replyView = botReplyView(requests, replyToMessageId, offset);
			return { ...directory.list(teamId, ports.control.senderTurn(ports.senderAgentId)), ...replyView };
		},
		send: async (target, message, expectReply, invocationId, teamId) => {
			const resolved = directory.resolve(target, teamId);
			const turn = ports.control.senderTurn(ports.senderAgentId);
			// A bot with a session of its own takes the words as mail, carrying the sender's third party's taint; its answer
			// always comes back, so expectReply does not apply.
			if (resolved.kind === "session") {
				return directory.mailSession({
					agentId: resolved.agentId,
					message,
					replayKey: ports.idempotencyKey(invocationId),
					thirdParty: ports.control.senderTurnOrigin(ports.senderAgentId) !== undefined,
					...(teamId !== undefined ? { teamId } : {}),
					...(turn ? { turn } : {}),
				});
			}
			if (resolved.kind === "group-inactive") {
				if (!directory.startGroupPeer) throw new Error("Group peer admission is unavailable.");
				const threadId = directory.threadId(teamId);
				if (!threadId) throw new Error("Group peer thread is unavailable.");
				const turnOrigin = ports.control.senderTurnOrigin(ports.senderAgentId);
				const receiptOrigin = ports.control.senderReceiptOrigin(ports.senderAgentId);
				const delegationObjectiveId = turn?.objectiveId;
				const outcome = await directory.startGroupPeer(resolved.agentId, normalizeWorkerMessageContent(message), {
					senderAgentId: ports.senderAgentId,
					...(resolved.botPeer ? { botPeer: resolved.botPeer } : {}),
					threadId,
					expectReply,
					replayKey: ports.idempotencyKey(invocationId),
					...(turnOrigin ? { turnOrigin } : {}),
					...(receiptOrigin ? { receiptOrigin } : {}),
					...(delegationObjectiveId ? { delegationObjectiveId } : {}),
				});
				if (!outcome.messageId)
					throw new Error(`Bot message was not accepted: ${outcome.skipReason ?? "unknown reason"}`);
				directory.recordSent(outcome.messageId, target, message);
				return outcome;
			}
			const threadId = directory.threadId(teamId);
			const outcome = ports.control.messageWorkerPeer(resolved.runtime, message, {
				senderAgentId: ports.senderAgentId,
				expectReply,
				threadId,
				...(threadId || resolved.botPeer ? { externalEvidence: true as const } : {}),
				...(resolved.botPeer ? { botPeer: resolved.botPeer } : {}),
				idempotencyKey: ports.idempotencyKey(invocationId),
			});
			if (!outcome.messageId)
				throw new Error(`Bot message was not accepted: ${outcome.skipReason ?? "unknown reason"}`);
			directory.recordSent(outcome.messageId, target, message);
			return outcome;
		},
		reply: (messageId, message, teamId) => {
			const authorize = directory.replyAuthorizer(teamId);
			return ports.control.replyToWorkerAgentMessage(ports.senderAgentId, message, messageId, (request) =>
				authorize(request.threadId, request.senderAgentId),
			);
		},
		ownLeader: () => directory.ownLeader(),
		...(askRoot
			? {
					askRoot: (question: string, invocationId?: string) => {
						directory.assertCurrent();
						return askRoot(question, invocationId ? ports.idempotencyKey(invocationId) : undefined);
					},
				}
			: {}),
		...(startOwnedBot
			? {
					startOwnedBot: (agentId: string, message: string, invocationId: string) => {
						directory.assertCurrent();
						return startOwnedBot(agentId, message, invocationId);
					},
				}
			: {}),
		...(lead
			? {
					lead: (request: LeadRequest, invocationId?: string) => {
						directory.assertCurrent();
						return lead(request, invocationId ? ports.idempotencyKey(invocationId) : undefined);
					},
				}
			: {}),
		...(sendToSubLeader
			? {
					sendToSubLeader: (agentId: string, message: string, invocationId?: string) => {
						directory.assertCurrent();
						return sendToSubLeader(
							agentId,
							message,
							invocationId ? ports.idempotencyKey(invocationId) : undefined,
						);
					},
				}
			: {}),
	};
}
