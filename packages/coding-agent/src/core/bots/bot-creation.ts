/**
 * Who may create a persistent bot. Only the orchestrator (the root session) creates bots on the fly, its own or a leader's
 * (`bot create` with `forLeader`, when the leader asks it); no bot creates one: a leader asks the orchestrator, and every
 * other bot asks its leader, a leader or its parent. Only the owner makes a standing leader; the orchestrator may appoint a
 * goal leader for one goal (`bot lead` without agentId).
 */

import type { LeadRequest, LeadResult } from "../delegation/leader-delegation.ts";
import { parseCreationReceipt } from "../delegation/persistent-bot-team-codecs.ts";
import type { PersistentBotRecord } from "../delegation/persistent-bot-team-store.ts";
import type { OrchestrationDelegationLimits } from "../orchestration/contracts.ts";
import { botNameKey } from "./bot-naming.ts";
import type { RootTeamCommands } from "./root-team-commands.ts";

/** The root session's tool for creating and listing bots. */
export { BOT_TOOL_NAME } from "../../kernel/tool-contracts/tool-names.ts";

/** How many live bots one leader may keep; the orchestrator's own are bounded by the owner's attention, not a count. */
export const MAX_BOTS_PER_LEADER = 12;

/** The maximum number of owned helpers at each level of a standing leader's tree. */
export function leaderDelegationLimits(maxDepth: number): OrchestrationDelegationLimits {
	return {
		maxDepth,
		maxChildrenPerAgent: MAX_BOTS_PER_LEADER,
		maxNestedAgentsPerSession: MAX_BOTS_PER_LEADER * maxDepth,
	};
}

export interface BotCreationRequest {
	/** The bot's id; when left out the harness names the bot from its purpose and the answer says which id it chose. */
	readonly agentId?: string;
	/** The human-readable name; the stable id remains a separate handle. */
	readonly displayName?: string;
	/** The bot's standing instructions; it opens the bot's system prompt on every turn. */
	readonly soul?: string;
	readonly description?: string;
	/** `<provider>/<model>`; own bots default to the session model, leader helpers retain worker routing. */
	readonly model?: string;
	readonly thinkingLevel?: string;
	/** The owner must grant persistent writes. Helpers also require a writable leader. */
	readonly canWrite?: boolean;
	/** Standing leader designation, only with the owner's explicit authorization. */
	readonly leader?: boolean;
}

/** The creation fields a tool call carries, with the absent ones left out. */
export function botCreationRequestFrom(input: BotCreationRequest): BotCreationRequest {
	return {
		...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
		...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
		...(input.soul !== undefined ? { soul: input.soul } : {}),
		...(input.description !== undefined ? { description: input.description } : {}),
		...(input.model !== undefined ? { model: input.model } : {}),
		...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
		...(input.canWrite !== undefined ? { canWrite: input.canWrite } : {}),
		...(input.leader !== undefined ? { leader: input.leader } : {}),
	};
}

export interface CreatedBotView {
	readonly agentId: string;
	readonly displayName: string;
	readonly modelRef: string;
	readonly canWrite: boolean;
	readonly leader: boolean;
	readonly createdBy: string;
}

export interface RosterCreationReceipt {
	readonly key: string;
	readonly intent: string;
}

/** The roster lock makes invocation replay and fresh-name admission a single decision. */
export function findRosterCreation<T extends { readonly creationReceipt?: RosterCreationReceipt }>(
	records: ReadonlyMap<string, T>,
	receipt: RosterCreationReceipt,
): T | undefined {
	const valid = parseCreationReceipt(receipt);
	if (!valid) throw new Error("A creation receipt is required.");
	let previous: T | undefined;
	for (const record of records.values()) {
		if (record.creationReceipt?.key !== valid.key) continue;
		if (previous) throw new Error("The creation receipt is ambiguous.");
		previous = record;
	}
	if (previous && previous.creationReceipt?.intent !== valid.intent)
		throw new Error("This creation was already used for a different request.");
	return previous;
}

export function assertFreshBot(
	bots: ReadonlyMap<string, PersistentBotRecord>,
	agentId: string,
	limit?: { readonly createdBy: string; readonly max: number },
	requestedName?: string,
): void {
	if (bots.has(agentId)) throw new Error(`A bot named ${agentId} already exists.`);
	if (requestedName !== undefined) {
		const name = botNameKey(requestedName);
		if ([...bots.values()].some((bot) => botNameKey(bot.displayName) === name))
			throw new Error(`A bot named ${requestedName.trim()} already exists.`);
	}
	if (!limit) return;
	const made = [...bots.values()].filter((bot) => bot.createdBy === limit.createdBy && !bot.retired).length;
	if (made >= limit.max)
		throw new Error(
			`${limit.createdBy} already keeps ${made} bots of its own; retire one before creating another for it.`,
		);
}

/** How a direct message reaches a bot, before its model and admission checks. */
export type BotExecutionRoute = "session" | "worker" | "linked" | "retired";

/** The direct-message route selected by the same session admission policy used by dispatch, not a readiness guarantee. */
export function botExecutionRoute(
	bot: PersistentBotRecord,
	runsAsSession: (bot: PersistentBotRecord) => boolean,
): BotExecutionRoute {
	if (bot.retired) return "retired";
	if (bot.remote) return "linked";
	return runsAsSession(bot) ? "session" : "worker";
}

/** One bot as the `bot` tool's list shows it. */
export type BotToolListEntry = {
	agentId: string;
	displayName?: string;
	modelRef: string;
	leader: boolean;
	/** Stored write grant; execution can be further restricted by its route or parent authority. */
	canWrite: boolean;
	remote?: true;
	retired: boolean;
	/** Direct-message route; model, authentication and admission may still refuse a message. */
	executionRoute: BotExecutionRoute;
	createdBy?: string;
};

export function botToolListEntry(bot: PersistentBotRecord, executionRoute: BotExecutionRoute): BotToolListEntry {
	return {
		agentId: bot.agentId,
		...(bot.displayName ? { displayName: bot.displayName } : {}),
		modelRef: `${bot.provider}/${bot.modelId}`,
		leader: bot.leader === true,
		canWrite: bot.canWrite === true,
		...(bot.remote ? { remote: true as const } : {}),
		retired: bot.retired === true,
		executionRoute,
		...(bot.createdBy ? { createdBy: bot.createdBy } : {}),
	};
}

export interface BotToolPort {
	readonly teams: RootTeamCommands;
	/** Sends a message to a bot and returns at once; the bot's answer reaches the orchestrator as an event. */
	ask(agentId: string, message: string, idempotencyKey?: string): Promise<void>;
	/** Creates a bot: the orchestrator's own, or with `forLeader` that leader's own bot (the record names it as creator). */
	create(request: BotCreationRequest, forLeader: string | undefined, invocationId: string): CreatedBotView;
	/** Hands a goal to a leader; its one Outcome reaches the orchestrator as an event when the goal ends. */
	lead(request: LeadRequest, invocationId: string): LeadResult;
	/** The bots the roster holds, each by the id the caller asks it by and the name its record shows. */
	list(): readonly BotToolListEntry[];
	/** Retires a bot as the owner's `/bot retire` does; `detail` says what happened or why it was refused. */
	retire(agentId: string): { retired: boolean; detail: string };
}
