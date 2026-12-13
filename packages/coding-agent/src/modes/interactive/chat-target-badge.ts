/**
 * The badge a chat title or switch chip shows for the chat target it names: the root chat, a bot with the state it is
 * in and the unfinished goal its own session holds (marked as the operator bar marks the root's), or a team with how many
 * bots it holds. The words come from the catalogue at draw time.
 */

import type {
	ActiveChatTarget,
	PersistentBotView,
	PersistentTeamRecord,
} from "../../core/delegation/persistent-bot-team-store.ts";
import { goalProgressMark } from "../../core/goals/goal-progress.ts";
import { interfaceText } from "../../core/language/interface-text.ts";

export function targetKey(target: ActiveChatTarget): string | undefined {
	if (target.kind === "bot") return `bot:${target.agentId}`;
	if (target.kind === "team") return `team:${target.teamId}`;
	return undefined;
}

export interface ChatBadgeSource {
	listPersistentBots(defaultModelRef?: string, teamId?: string): PersistentBotView[];
	listPersistentTeams(): PersistentTeamRecord[];
}

export function formatActiveChatTargetBadge(target: ActiveChatTarget, source: ChatBadgeSource): string {
	const text = interfaceText();
	switch (target.kind) {
		case "root":
			return text.chat.rootBadge;
		case "bot": {
			const bot = source.listPersistentBots().find((candidate) => candidate.agentId === target.agentId);
			if (bot) {
				const goal = bot.goal ? ` · ${goalProgressMark(bot.goal)}` : "";
				return `${text.chat.botBadge(target.agentId, text.common.botState(bot.state))}${goal}`;
			}
			return text.chat.botBadgeOnly(target.agentId);
		}
		case "team": {
			const team = source.listPersistentTeams().find((candidate) => candidate.teamId === target.teamId);
			if (team) {
				return text.chat.teamBadge(target.teamId, team.memberAgentIds.length);
			}
			return text.chat.teamBadgeOnly(target.teamId);
		}
		default: {
			target satisfies never;
			return text.chat.rootBadge;
		}
	}
}
