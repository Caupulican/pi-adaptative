/**
 * Bot lifecycle on the authority of the root or the owner: a bot is created by the orchestrator alone (its id, model,
 * soul and write grant checked against the bot's owner, the orchestrator or the leader it is made for), upserted (a
 * binding change is refused while its worker is live), started as a leader's child under the leader's running goal,
 * stopped or retired. It also builds the message directory a bot's worker uses to
 * reach its own bots. The coordinator supplies the roster, the worker runtime and the leaders through its host port.
 */
import { harnessLog } from "../../kernel/harness-log.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { withBotMemoryBlock } from "../bots/bot-chat-text.ts";
import {
	type BotCreationRequest,
	type BotToolPort,
	type CreatedBotView,
	MAX_BOTS_PER_LEADER,
} from "../bots/bot-creation.ts";
import { ownerBotCreationGuard } from "../bots/bot-creation-owner-guard.ts";
import { RESERVED_BOT_CREATOR_IDS } from "../bots/bot-execution-policy.ts";
import { botIdForDisplayName, displayNameFor, suggestBotId } from "../bots/bot-naming.ts";
import type { BotRuntimeBindings } from "../bots/bot-runtime-bindings.ts";
import { leaderOwnedBotRuntimeId } from "../bots/bot-runtime-id.ts";
import type { BotSessionHost } from "../bots/bot-session-host.ts";
import { botWorkerStart } from "../bots/bot-worker-start.ts";
import { englishText, type InterfaceText, interfaceText } from "../language/interface-text.ts";
import type { BackgroundLaneControllerDeps } from "../orchestration/background-lane-deps.ts";
import { isGeneratedWorkerLaneId } from "../orchestration/worker-lane-id.ts";
import type { BotMessageDirectory, BotOwnedStartOutcome, GroupPeerSend } from "./bot-message-contract.ts";
import { createBotMessageDirectory, createSessionScopedBotMessageDirectory } from "./bot-message-directory.ts";
import type { LeaderController } from "./leader-controller.ts";
import type { DelegationRecord } from "./leader-delegation-ledger.ts";
import {
	normalizeBotOrTeamId,
	normalizeBotSoul,
	type PersistentBotRecord,
	type PersistentBotTeamStore,
	type UpsertPersistentBotInput,
} from "./persistent-bot-team-store.ts";
import type {
	WorkerAgentControlPort,
	WorkerAgentControlScope,
	WorkerAgentRetireOptions,
	WorkerAgentRetireResult,
	WorkerAgentView,
} from "./worker-agent-control.ts";
import type { WorkerDelegationController } from "./worker-delegation-controller.ts";
import type { WorkerLifecycle } from "./worker-lifecycle.ts";
import type { WorkerMailLedger } from "./worker-mail-ledger.ts";
import { contractGrantsChildren } from "./worker-nested-start.ts";

/** What the lifecycle reads from and asks of the coordinator: the roster, the worker runtime and the leaders. */
export interface BotLifecycleHost {
	/** The bots that run as sessions of their own: a stop reaches their running turn, a retirement or a change their session. */
	readonly botSessions: Pick<
		BotSessionHost,
		| "interrupt"
		| "isActive"
		| "noteHistoryRun"
		| "prepareRelease"
		| "recordChanged"
		| "runsAsSession"
		| "stateOf"
		| "mailFromWorker"
	>;
	getBotTeamStore(): PersistentBotTeamStore;
	/** Drops the cached bot roster: a bot changed under it. */
	invalidateBotViews(): void;
	hasWorkerState(): boolean;
	listWorkerAgents(): WorkerAgentView[];
	interruptWorkerAgent(
		agentId: string,
		scope?: WorkerAgentControlScope,
		options?: { message?: string; force?: boolean },
	): ReturnType<WorkerAgentControlPort["interruptWorkerAgent"]>;
	retireWorkerAgent(
		agentId: string,
		scope?: WorkerAgentControlScope,
		options?: WorkerAgentRetireOptions,
	): WorkerAgentRetireResult;
	assertBotDispatchIdle(agentId: string): void;
	resolveModelSpec(rawModel?: string): { provider: string; modelId: string; thinkingLevel?: string };
	getLeaders(): LeaderController;
	/** The session's record of its workers' mail to bots that answer in sessions of their own. */
	workerMail(): Pick<WorkerMailLedger, "hopAfter">;
	leaderDelegations(): DelegationRecord[];
	workerLifecycle(): Pick<WorkerLifecycle, "getAgentTurnDispatch" | "getAgentTurnBasis">;
	workerController(): Pick<WorkerDelegationController, "admitNested">;
	startGroupPeer(
		agentId: string,
		teamId: string,
		incarnation: string,
		message: string,
		peer: GroupPeerSend,
		assertCurrent: () => void,
	): Promise<
		ReturnType<import("./worker-agent-control-coordinator.ts").WorkerAgentControlCoordinator["messageWorkerPeer"]>
	>;
}

/** Creates, upserts, starts, stops and retires bots, and builds the directory a bot's worker reaches its bots through. */
export class BotLifecycleController {
	private readonly deps: Pick<
		BackgroundLaneControllerDeps,
		"getSessionManager" | "getOwnerEvidence" | "getModel" | "standing" | "isDisposed" | "getSettingsManager"
	>;
	private readonly botBindings: BotRuntimeBindings;
	private readonly host: BotLifecycleHost;
	private readonly ownedBotStarts = new Map<string, Promise<unknown>>();

	constructor(
		deps: Pick<
			BackgroundLaneControllerDeps,
			"getSessionManager" | "getOwnerEvidence" | "getModel" | "standing" | "isDisposed" | "getSettingsManager"
		>,
		botBindings: BotRuntimeBindings,
		host: BotLifecycleHost,
	) {
		this.deps = deps;
		this.botBindings = botBindings;
		this.host = host;
	}

	private readonly canStartOwnedBot = (agentId: string) =>
		contractGrantsChildren(this.host.workerLifecycle().getAgentTurnDispatch(agentId)?.executionContract);

	/**
	 * A leader's send to one of its own bots that has no live runtime: the bot starts as the leader's child under the goal
	 * running now, and is held to that goal's envelope (its providers; its write paths only when the goal grants them). A
	 * live bot, or a bot the leader did not make, is left to the ordinary mailbox send.
	 */
	private startOwnedBotAsChild(
		leaderAgentId: string,
		leaderAlias: string,
		alias: string,
		message: string,
		invocationId: string,
		assertCurrent: () => void,
	): Promise<BotOwnedStartOutcome> {
		const sessionId = this.deps.getSessionManager()?.getSessionId() ?? "";
		const key = `${sessionId}\0${alias}`;
		const prior = this.ownedBotStarts.get(key) ?? Promise.resolve();
		const run = prior
			.catch(() => undefined)
			.then(() =>
				this.runOwnedBotChildStart(leaderAgentId, leaderAlias, alias, message, invocationId, assertCurrent),
			);
		const settled = run.then(
			() => undefined,
			() => undefined,
		);
		this.ownedBotStarts.set(key, settled);
		void settled.then(() => {
			if (this.ownedBotStarts.get(key) === settled) this.ownedBotStarts.delete(key);
		});
		return run;
	}

	private async runOwnedBotChildStart(
		leaderAgentId: string,
		leaderAlias: string,
		alias: string,
		message: string,
		invocationId: string,
		assertCurrent: () => void,
	): Promise<BotOwnedStartOutcome> {
		assertCurrent();
		const store = this.host.getBotTeamStore();
		const bot = store.getBot(alias);
		if (!bot || bot.retired || bot.remote === true || bot.createdBy !== leaderAlias) return { handled: false };
		const runtime = this.botBindings.runtime(alias);
		if (this.host.listWorkerAgents().some((agent) => agent.agentId === runtime && agent.status !== "retired"))
			return { handled: false };
		const goal = this.host.getLeaders().currentFor(leaderAlias);
		if (goal?.state !== "running")
			return {
				handled: true,
				accepted: false,
				detail: `${leaderAlias} has no goal running, so ${alias} is not started.`,
			};
		if (!this.canStartOwnedBot(leaderAgentId))
			return {
				handled: true,
				accepted: false,
				detail: `${leaderAlias} cannot start bots yet: its running worker was started before it could lead, and it restarts once its goal ends and nothing is waiting for it.`,
			};
		const envelope = goal.charter.envelope;
		if (envelope.models.providers !== undefined && !envelope.models.providers.includes(bot.provider))
			return {
				handled: true,
				accepted: false,
				detail: `${alias} runs on ${bot.provider}, which this goal may not use.`,
			};
		const writable = bot.canWrite === true && envelope.leaderMayWrite && envelope.writePaths.length > 0;
		// Named by the invocation: a repeated call names the same runtime, and the admission's replay key starts nothing new.
		const preferredAgentId = leaderOwnedBotRuntimeId(invocationId, alias);
		const instructions = withBotMemoryBlock(message, store.composeBotUnifiedMemoryContext(alias).promptBlock);
		const start = botWorkerStart(this.deps.getSettingsManager().getWorkerModelPinPolicy(), {
			...bot,
			canWrite: writable,
		});
		// Bound before the start, as an owner's start is: the worker's first turn builds its bot tools from this binding, and
		// one built before it would not know which bot it is. After a refused start the binding names a runtime that never
		// existed, which reads everywhere as a bot that is not running.
		this.botBindings.bind(alias, preferredAgentId);
		const assertAdmission = () => {
			assertCurrent();
			const current = store.getBot(alias);
			if (
				!current ||
				current.retired ||
				current.remote ||
				current.createdBy !== leaderAlias ||
				current.createdAt !== bot.createdAt ||
				current.provider !== bot.provider ||
				current.modelId !== bot.modelId ||
				current.thinkingLevel !== bot.thinkingLevel ||
				current.soul !== bot.soul ||
				current.profileId !== bot.profileId ||
				current.canWrite !== bot.canWrite ||
				current.leader !== bot.leader ||
				this.botBindings.runtime(alias) !== preferredAgentId
			)
				throw new Error("The owned bot changed before its start was admitted.");
		};
		// The run joins the bot's history in its home, as an owner's start does, so every process reads its conversation.
		this.host.botSessions.noteHistoryRun(alias, this.deps.getSessionManager().getSessionId(), preferredAgentId);
		const outcome = await this.host.workerController().admitNested({
			parentAgentId: leaderAgentId,
			delegationObjectiveId: goal.objectiveId,
			assertAdmission,
			instructions,
			...(writable ? { writePaths: [...envelope.writePaths] } : {}),
			messageReplayKey: `leader-owned-start:${invocationId}:${alias}`,
			bot: { ...start, preferredAgentId },
		});
		if (!outcome.started)
			return { handled: true, accepted: false, detail: `${alias} was not started: ${outcome.skipReason}.` };
		return {
			handled: true,
			accepted: true,
			detail: `${alias} started under ${leaderAlias}; its answer reaches your next turn.`,
		};
	}

	/**
	 * The directory a worker of this session messages through: the owner's bots and groups, and the leader moves, only in
	 * the session that manages bots (the root, whose leaders are its workers); in any other session (a bot's own, a worker
	 * or vehicle that starts workers), only its session root, so those workers reach no bot of the owner's.
	 */
	createBotMessageDirectory(sender: string, attemptId: string): BotMessageDirectory {
		if (!this.deps.standing.managesBots)
			return createSessionScopedBotMessageDirectory(
				{
					getSessionManager: () => this.deps.getSessionManager(),
					isDisposed: () => this.deps.isDisposed(),
					listWorkerAgents: () => this.host.listWorkerAgents(),
				},
				sender,
				attemptId,
			);
		return createBotMessageDirectory(
			{
				getSessionManager: () => this.deps.getSessionManager(),
				isDisposed: () => this.deps.isDisposed(),
				botSessions: this.host.botSessions,
				botBindings: this.botBindings,
				getBotTeamStore: () => this.host.getBotTeamStore(),
				invalidateBotViews: () => {
					this.host.invalidateBotViews();
				},
				listWorkerAgents: () => this.host.listWorkerAgents(),
				getLeaders: () => this.host.getLeaders(),
				workerMail: () => this.host.workerMail(),
				leaderDelegations: () => this.host.leaderDelegations(),
				senderGoal: (agentId, attemptId) => {
					const basis = this.host.workerLifecycle().getAgentTurnBasis(agentId);
					return basis?.live && basis.attemptId === attemptId ? basis.objectiveId : undefined;
				},
				canStartOwnedBot: this.canStartOwnedBot,
				startOwnedBotAsChild: (leaderAgentId, leaderAlias, alias, message, invocationId, assertCurrent) =>
					this.startOwnedBotAsChild(leaderAgentId, leaderAlias, alias, message, invocationId, assertCurrent),
				startGroupPeer: (agentId, teamId, incarnation, message, peer, assertCurrent) =>
					this.host.startGroupPeer(agentId, teamId, incarnation, message, peer, assertCurrent),
			},
			sender,
			attemptId,
		);
	}

	/** A recovered first peer turn must still belong to the same live local group member. */
	assertCurrentGroupPeer(runtime: string): void {
		const context = this.botBindings.generationContext(runtime);
		if (
			!context.teamId ||
			!context.teamIncarnationId ||
			!context.agentId ||
			this.botBindings.runtime(context.agentId, context.teamId, context.teamIncarnationId) !== runtime
		)
			throw new Error("Group peer runtime was replaced.");
		this.host.getBotTeamStore().requireGroupBot(context.agentId, context.teamId, context.teamIncarnationId);
	}

	private botWorkers(agentId: string, agents: readonly WorkerAgentView[]): WorkerAgentView[] {
		const runtimes = new Set(this.botBindings.runtimes(agentId));
		return agents.filter((agent) => runtimes.has(agent.agentId));
	}

	/** Explicit owner creation must never replace an existing, including retired, bot. */
	createPersistentBot(input: UpsertPersistentBotInput): PersistentBotRecord {
		const agentId = normalizeBotOrTeamId(input.agentId, "agentId");
		this.host.assertBotDispatchIdle(agentId);
		const saved = this.host.getBotTeamStore().createBotIfAbsent({ ...input, agentId, createdBy: "owner" });
		this.host.botSessions.recordChanged(saved);
		return saved;
	}

	upsertPersistentBot(rawInput: UpsertPersistentBotInput): PersistentBotRecord {
		const store = this.host.getBotTeamStore();
		const agentId = normalizeBotOrTeamId(rawInput.agentId, "agentId");
		// Judge the soul before the grant guard: an invalid soul is the error to show, whatever the bot is doing.
		const input = rawInput.soul === undefined ? rawInput : { ...rawInput, soul: normalizeBotSoul(rawInput.soul) };
		this.host.assertBotDispatchIdle(agentId);
		store.reload();
		const existing = store.getBot(agentId);
		if (input.leader === true && existing?.createdBy !== undefined && existing.createdBy !== "owner")
			throw new Error(
				`Bot ${agentId} is owned by ${existing.createdBy}; it cannot be promoted to an owner-appointed leader. Create a separate standing leader instead.`,
			);
		if (existing?.remote && input.canWrite) throw new Error("A linked bot works read-only on its own machine.");
		const bindingFields = [
			"provider",
			"modelId",
			"thinkingLevel",
			"profileId",
			"canWrite",
			"soul",
			"leader",
		] as const;
		const bindingChanged =
			existing &&
			bindingFields.some((field) => {
				const value = input[field];
				if (value === undefined) return false;
				const previous = existing[field];
				const next = typeof value === "string" ? value.trim() || undefined : value;
				return next !== (typeof previous === "string" ? previous.trim() || undefined : previous);
			});
		if (
			bindingChanged &&
			existing.leader &&
			this.host.hasWorkerState() &&
			this.host.getLeaders().leadsOpenDelegation(agentId)
		)
			throw new Error(interfaceText().botTeam.botLeadsOpenGoal(agentId));
		if (
			bindingChanged &&
			this.host.hasWorkerState() &&
			this.botWorkers(agentId, this.host.listWorkerAgents()).some((agent) => agent.status !== "retired")
		)
			throw new Error(
				`Retire bot ${input.agentId} (/bot retire ${input.agentId}) before changing its model, profile, permissions, soul or leadership: its live worker keeps the grant and soul it started with, and only a new worker generation gets the new ones.`,
			);
		// A bot's own session keeps the model, grant and soul it started with, as a live worker does.
		if (bindingChanged && this.host.botSessions.isActive(agentId))
			throw new Error(interfaceText().botTeam.botChangeWhileRunning(agentId));
		if (input.leader !== undefined)
			harnessLog.info("bots", input.leader ? "a bot was made a leader" : "a bot stopped being a leader", {
				agentId,
			});
		const saved = store.upsertBot({ ...input, agentId });
		this.host.botSessions.recordChanged(saved);
		return saved;
	}

	/**
	 * The orchestrator's `bot` tool's lifecycle actions, worded for its model: `create` and `retire`, which retires a bot
	 * as the owner's `/bot retire` does.
	 */
	botToolLifecycle(): Pick<BotToolPort, "create" | "retire"> {
		return {
			create: (request, forLeader, invocationId) => this.createBot(request, forLeader, invocationId),
			retire: (agentId) => this.retire(agentId, englishText().botTeam),
		};
	}

	/**
	 * The orchestrator's `bot create`: a bot of its own, or with `forLeader` a bot of that leader's (the leader asked for
	 * it). The record names the leader as creator, so the leader's send starts it under the leader's goal; it writes only
	 * when the leader can, and counts toward the bots the leader keeps.
	 */
	private createBot(request: BotCreationRequest, forLeader: string | undefined, invocationId: string): CreatedBotView {
		if (!this.deps.standing.managesBots) throw new Error("Only the orchestrator creates bots.");
		if (forLeader !== undefined && request.leader === true)
			throw new Error("Only the owner appoints standing leaders; a leader's helper cannot be created as one.");
		const store = this.host.getBotTeamStore();
		const sessionId = this.deps.getSessionManager().getSessionId();
		const receipt = {
			key: sha256Hex(JSON.stringify(["bot-create", sessionId, invocationId])),
			intent: sha256Hex(
				JSON.stringify([
					request.agentId ?? null,
					request.displayName ?? null,
					request.soul ?? null,
					request.description ?? null,
					request.model ?? null,
					request.thinkingLevel ?? null,
					request.canWrite ?? null,
					request.leader ?? null,
					forLeader ?? null,
				]),
			),
		};
		const bot = store.createBotFromInvocation(receipt, () => {
			let owner: { readonly createdBy: string; readonly mayWrite: boolean; readonly max?: number } = {
				createdBy: forLeader === undefined && request.leader === true ? "owner" : "root",
				mayWrite: true,
			};
			if (forLeader !== undefined) {
				const leader = store.getBot(normalizeBotOrTeamId(forLeader, "forLeader"));
				if (leader?.remote)
					throw new Error(
						"Linked leaders request read-only helpers on their own machine. They cannot own bots on this machine.",
					);
				if (leader?.leader !== true || leader.retired === true)
					throw new Error(
						`${forLeader} is not a leader, so no bot is made for it: name a leader (bot list marks them), or leave forLeader out.`,
					);
				owner = { createdBy: leader.agentId, mayWrite: leader.canWrite === true, max: MAX_BOTS_PER_LEADER };
			}
			const prepared = this.prepareNewBot(store, request, owner, false, forLeader === undefined);
			// A helper's saved permission also applies to future direct asks, outside the leader's current goal.
			const revalidate = ownerBotCreationGuard(this.deps.getOwnerEvidence(), { ...request, forLeader }, sessionId);
			return {
				...prepared,
				...(revalidate ? { revalidate } : {}),
				...(request.displayName !== undefined || request.agentId !== undefined
					? { requestedName: prepared.input.displayName }
					: {}),
			};
		});
		return this.createdBot(bot);
	}

	/** The goal leader the orchestrator appoints for one goal (`bot lead` without agentId): a leader, for that goal only. */
	createGoalLeader(request: BotCreationRequest): CreatedBotView {
		const store = this.host.getBotTeamStore();
		store.reload();
		return this.saveNewBot(store, request, { createdBy: "root", mayWrite: true }, true);
	}

	/**
	 * The one place a bot is created on a model's word, and only where the session manages bots (the orchestrator): no
	 * other session, and no bot, creates one. The owner's `/bot new` writes its record directly. The store was reloaded
	 * by the caller: `createdBy` names the bot's owner on its record, `mayWrite` whether it may be granted write access,
	 * and `max` bounds the live bots that owner keeps.
	 */
	private saveNewBot(
		store: PersistentBotTeamStore,
		request: BotCreationRequest,
		owner: { readonly createdBy: string; readonly mayWrite: boolean; readonly max?: number },
		goalLeader: boolean,
	): CreatedBotView {
		if (!this.deps.standing.managesBots) throw new Error("Only the orchestrator creates bots.");
		const prepared = this.prepareNewBot(store, request, owner, goalLeader, false);
		return this.createdBot(store.createBotIfAbsent(prepared.input, prepared.limit));
	}

	private prepareNewBot(
		store: PersistentBotTeamStore,
		request: BotCreationRequest,
		owner: { readonly createdBy: string; readonly mayWrite: boolean; readonly max?: number },
		goalLeader: boolean,
		useCurrentModel: boolean,
	): { input: UpsertPersistentBotInput; limit?: { createdBy: string; max: number } } {
		const { createdBy } = owner;
		if (
			request.displayName !== undefined &&
			(!request.displayName.trim() ||
				request.displayName.length > 128 ||
				/[\x00-\x1f\x7f]/u.test(request.displayName))
		)
			throw new Error(
				"A bot's display name must be nonblank, at most 128 characters, and contain no control characters.",
			);
		if (request.model !== undefined && !request.model.trim()) throw new Error("A model name cannot be blank.");
		const agentId = normalizeBotOrTeamId(
			request.agentId ??
				(request.displayName !== undefined ? botIdForDisplayName(request.displayName) : undefined) ??
				suggestBotId(
					request.description ?? request.soul,
					new Set([
						...RESERVED_BOT_CREATOR_IDS,
						...store.listBots({ includeRetired: true }).map((bot) => bot.agentId),
					]),
				),
			"agentId",
		);
		if (request.canWrite === true && !owner.mayWrite)
			throw new Error(`${createdBy} cannot write, so a bot of its own cannot either; leave canWrite out.`);
		const instructions =
			useCurrentModel && request.soul && request.description && request.soul.trim() !== request.description.trim()
				? `${request.description.trim()}\n\n${request.soul}`
				: (request.soul ?? (useCurrentModel ? request.description : undefined));
		const soul = instructions === undefined ? undefined : normalizeBotSoul(instructions);
		const current = useCurrentModel && !request.model ? this.deps.getModel() : undefined;
		if (useCurrentModel && !request.model && !current)
			throw new Error("No model is selected: give the model as <provider>/<model>.");
		const spec = current
			? { provider: current.provider, modelId: current.id, thinkingLevel: undefined }
			: this.host.resolveModelSpec(request.model);
		const thinkingLevel = request.thinkingLevel ?? spec.thinkingLevel;
		return {
			input: {
				agentId,
				displayName: request.displayName?.trim() || displayNameFor(agentId),
				provider: spec.provider,
				modelId: spec.modelId,
				...(thinkingLevel ? { thinkingLevel } : {}),
				...(soul ? { soul } : {}),
				...(request.description ? { description: request.description } : {}),
				canWrite: request.canWrite === true,
				leader: goalLeader || request.leader === true,
				createdBy,
			},
			...(owner.max === undefined ? {} : { limit: { createdBy, max: owner.max } }),
		};
	}

	private createdBot(bot: PersistentBotRecord): CreatedBotView {
		harnessLog.info("bots", "a bot was created", () => ({
			agentId: bot.agentId,
			by: bot.createdBy,
			model: `${bot.provider}/${bot.modelId}`,
			canWrite: bot.canWrite === true,
			goalLeader: bot.leader === true,
		}));
		return {
			agentId: bot.agentId,
			displayName: bot.displayName,
			modelRef: `${bot.provider}/${bot.modelId}`,
			canWrite: bot.canWrite === true,
			leader: bot.leader === true,
			createdBy: bot.createdBy ?? "root",
		};
	}

	/** The owner's `/bot retire`, worded in the interface's language. */
	retirePersistentBot(agentId: string): { retired: boolean; detail: string } {
		return this.retire(agentId, interfaceText().botTeam);
	}

	/**
	 * Retires a bot whoever asked (the owner or the orchestrator), in `words`: its workers and its own session end and its
	 * record stays retired; a bot that leads an open goal or has work under way is refused.
	 */
	private retire(agentId: string, words: InterfaceText["botTeam"]): { retired: boolean; detail: string } {
		try {
			agentId = normalizeBotOrTeamId(agentId, "agentId");
			// Only a bot record is retired: a delegate worker (or any id the store does not hold) is not a bot, and it is
			// cancelled with the delegate tool, never through the bot's runtime lookup.
			if (!this.host.getBotTeamStore().getBot(agentId))
				return {
					retired: false,
					detail: isGeneratedWorkerLaneId(agentId) ? words.notABotWorker(agentId) : words.botMissing(agentId),
				};
			// Retiring a leader mid-goal would orphan its goal and its bots: the goal is cancelled first.
			if (
				this.host.hasWorkerState() &&
				this.deps.standing.managesBots &&
				this.host.getLeaders().leadsOpenDelegation(agentId)
			)
				throw new Error(words.botLeadsOpenGoal(agentId));
			this.host.assertBotDispatchIdle(agentId);
			const workers = this.botWorkers(agentId, this.host.hasWorkerState() ? this.host.listWorkerAgents() : []);
			if (
				this.host.botSessions.isActive(agentId) ||
				workers.some((agent) => agent.status !== "retired" && agent.activity !== "idle")
			)
				throw new Error(words.botHasActiveWork(agentId));
			// Its session's release reads what it changes first: a read that fails retires nothing.
			const release = this.host.botSessions.prepareRelease(agentId);
			for (const worker of workers) this.host.retireWorkerAgent(worker.agentId, undefined, { discardPending: true });
			const bot = this.host.getBotTeamStore().retireBot(agentId);
			release();
			return {
				retired: bot !== undefined,
				detail: bot ? words.botRetired(agentId) : words.botMissing(agentId),
			};
		} catch (error) {
			return { retired: false, detail: error instanceof Error ? error.message : String(error) };
		}
	}

	stopPersistentBot(agentId: string): { stopped: boolean; detail: string } {
		// The bot's own session runs the owner's direct conversation: its turn stops first, whatever the worker runtime holds.
		// A session another host runs is stopped there; this process's runs of the bot stop all the same.
		let sessionStopped = false;
		try {
			agentId = normalizeBotOrTeamId(agentId, "agentId");
			const session = this.host.botSessions.interrupt(agentId);
			sessionStopped = session.stopped;
			const agents = this.host.hasWorkerState() ? this.host.listWorkerAgents() : [];
			const results = this.botWorkers(agentId, agents).map((agent) =>
				this.host.interruptWorkerAgent(agent.agentId, undefined, { force: false }),
			);
			// Stopping a leader stops the bots it owns: their work was its work. A bot is named once, in store order, and
			// only when one of its runtimes was running and the halt reached it.
			const stoppedBots: string[] = [];
			for (const bot of this.host.getBotTeamStore().listBots()) {
				if (bot.createdBy !== agentId) continue;
				const interrupted = this.botBindings
					.runtimes(bot.agentId)
					.filter((runtime) =>
						agents.some(
							(agent) => agent.agentId === runtime && agent.status !== "retired" && agent.activity !== "idle",
						),
					)
					.map((runtime) => this.host.interruptWorkerAgent(runtime, undefined, { force: false }))
					.some((result) => result.interrupted);
				if (interrupted) stoppedBots.push(bot.agentId);
			}
			const res = results.find((result) => result.interrupted) ?? results[0] ?? { interrupted: false };
			const words = interfaceText().botTeam;
			const stopped = res.interrupted || sessionStopped || stoppedBots.length > 0;
			const here =
				res.interrupted || sessionStopped
					? words.botStopped(agentId, stoppedBots, words.stopMode(res.mode ?? "halt"))
					: stoppedBots.length > 0
						? words.botStoppedOwn(agentId, stoppedBots)
						: undefined;
			return {
				stopped,
				detail:
					[here, session.elsewhere].filter((line) => line !== undefined).join("\n") ||
					(res.reason ?? words.botIdle(agentId)),
			};
		} catch (error) {
			return {
				stopped: sessionStopped,
				detail: error instanceof Error ? error.message : interfaceText().botTeam.botIdle(agentId),
			};
		}
	}
}
