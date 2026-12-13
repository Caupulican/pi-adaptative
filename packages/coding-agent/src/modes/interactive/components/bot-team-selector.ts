import type { SelectItem, SelectListLayoutOptions } from "@caupulican/pi-tui";
import type {
	ActiveChatTarget,
	PersistentBotView,
	PersistentTeamRecord,
} from "../../../core/delegation/persistent-bot-team-store.ts";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { targetKey } from "../chat-target-badge.ts";
import { botActivityMarks, botDisplayText, botStateMark } from "./bot-state-mark.ts";
import { BorderedSelectListComponent } from "./selector-list.ts";

const BOT_TEAM_SELECT_LIST_LAYOUT: SelectListLayoutOptions = {
	minPrimaryColumnWidth: 16,
	maxPrimaryColumnWidth: 36,
};

export interface BotTeamSelectorOptions {
	readonly activeTarget: ActiveChatTarget;
	readonly rootModelLabel: string;
	readonly rootStatusLabel: string;
	readonly bots: readonly PersistentBotView[];
	readonly teams: readonly PersistentTeamRecord[];
	readonly onSelectTarget: (target: ActiveChatTarget) => void;
	readonly onCancel: () => void;
}

function namedTargetLabel(label: string, id: string): string {
	return `${label}: ${id}`;
}

function descriptionSuffix(description: string): string {
	return description ? ` · ${description}` : "";
}

function formatActiveTargetLabel(target: ActiveChatTarget): string {
	const text = interfaceText().selectors.botTeam;
	switch (target.kind) {
		case "root":
			return text.activeRoot;
		case "bot":
			return namedTargetLabel(text.bot, target.agentId);
		case "team":
			return namedTargetLabel(text.team, target.teamId);
		default: {
			const _exhaustive: never = target;
			return _exhaustive;
		}
	}
}

function parseTargetValue(value: string): ActiveChatTarget | undefined {
	if (value === "root") {
		return { kind: "root" };
	}
	if (value.startsWith("bot:")) {
		const agentId = value.slice("bot:".length).trim();
		return agentId.length > 0 ? { kind: "bot", agentId } : undefined;
	}
	if (value.startsWith("team:")) {
		const teamId = value.slice("team:".length).trim();
		return teamId.length > 0 ? { kind: "team", teamId } : undefined;
	}
	return undefined;
}

export class BotTeamSelectorComponent extends BorderedSelectListComponent {
	constructor(options: BotTeamSelectorOptions) {
		const activeValue = targetKey(options.activeTarget) ?? "root";
		const text = interfaceText().selectors.botTeam;
		const subtitleText = text.subtitle(formatActiveTargetLabel(options.activeTarget));
		const unread = (count = 0) => (count > 0 ? text.unread(count) : "");

		const isRootCurrent = options.activeTarget.kind === "root";
		const items: SelectItem[] = [
			{
				value: "root",
				label: `${isRootCurrent ? "✓" : "●"} ${text.activeRoot}`,
				description: text.rootDescription(options.rootModelLabel, options.rootStatusLabel),
			},
			...options.teams.map((team): SelectItem => {
				const isCurrent = options.activeTarget.kind === "team" && options.activeTarget.teamId === team.teamId;
				const members = team.memberAgentIds.length > 0 ? team.memberAgentIds.join(", ") : text.noMembers;
				const teamName = botDisplayText(team.name) || team.teamId;
				const teamDesc = botDisplayText(team.description);
				return {
					value: `team:${team.teamId}`,
					label: `${isCurrent ? "✓ " : "◆ "}${namedTargetLabel(text.team, teamName)}`,
					description: `[${members}]${unread(team.unreadCount)}${descriptionSuffix(teamDesc)}`,
				};
			}),
			...options.bots.map((bot): SelectItem => {
				const isCurrent = options.activeTarget.kind === "bot" && options.activeTarget.agentId === bot.agentId;
				// Plain: the list colours a selected row whole, and a toned glyph would cut that colour.
				const glyph = botStateMark(bot.state).glyph;
				const summaryOrDescText = botDisplayText(bot.currentSummary) || botDisplayText(bot.description);
				const summaryOrDesc = descriptionSuffix(summaryOrDescText);
				return {
					value: `bot:${bot.agentId}`,
					label: `${isCurrent ? "✓ " : `${glyph} `}${namedTargetLabel(text.bot, bot.agentId)}`,
					description: `${bot.modelRef}${bot.thinkingLevel ? ` (${bot.thinkingLevel})` : ""} · ${text.state(bot.state)}${unread(bot.unreadCount)}${botActivityMarks(bot)}${bot.teamIds.length ? text.botTeams(bot.teamIds.join(",")) : ""}${summaryOrDesc}`,
				};
			}),
		];

		super({
			items,
			maxVisible: 12,
			layout: BOT_TEAM_SELECT_LIST_LAYOUT,
			heading: [theme.fg("accent", theme.bold(text.title)), theme.fg("muted", subtitleText)],
			currentValue: activeValue,
			onSelect: (value) => {
				if (!value) return;
				const target = parseTargetValue(value);
				if (target) options.onSelectTarget(target);
			},
			onCancel: options.onCancel,
		});
	}
}
