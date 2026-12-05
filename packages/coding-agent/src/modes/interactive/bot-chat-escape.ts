/** Stops an active local bot selected in the editor and reports the result to the same chat. */
import type { AgentSession } from "../../core/agent-session.ts";
import type { PersistentBotView } from "../../core/delegation/persistent-bot-team-store.ts";
import type { BotTeamChatController } from "./bot-team-chat-controller.ts";

interface BotChatEscapeHost {
	readonly session: Pick<AgentSession, "listPersistentBots" | "stopPersistentBot">;
	readonly botTeamChat: Pick<BotTeamChatController, "getActiveTarget" | "refreshActiveChatView">;
	showStatus(message: string): void;
	showWarning(message: string): void;
}

function hasActiveTurn(bot: PersistentBotView): boolean {
	return bot.state === "running" || bot.state === "queued";
}

export async function interruptActiveChatTarget(host: BotChatEscapeHost): Promise<void> {
	const { session, botTeamChat } = host;
	const target = botTeamChat.getActiveTarget();
	if (target.kind !== "bot") return;
	const isCurrent = () => host.session === session && botTeamChat.getActiveTarget() === target;
	try {
		const bots = session.listPersistentBots();
		const bot = bots.find((entry) => entry.agentId === target.agentId);
		if (!bot || bot.remote) return;
		// An idle leader can still have active work in an owned worker's subtree.
		const hasActiveChild =
			bot.state === "idle" &&
			bot.leader === true &&
			bots.some((child) => child.createdBy === bot.agentId && hasActiveTurn(child));
		if ((!hasActiveTurn(bot) && !hasActiveChild) || !isCurrent()) return;

		const result = session.stopPersistentBot(bot.agentId);
		if (!isCurrent()) return;
		await botTeamChat.refreshActiveChatView();
		if (!isCurrent()) return;
		if (result.stopped) host.showStatus(result.detail);
		else host.showWarning(result.detail);
	} catch (error) {
		if (isCurrent()) host.showWarning(error instanceof Error ? error.message : String(error));
	}
}

export function bindBotChatEscape(
	getSession: () => BotChatEscapeHost["session"],
	botTeamChat: BotChatEscapeHost["botTeamChat"] & Pick<BotTeamChatController, "isRootChatActive">,
	feedback: Pick<BotChatEscapeHost, "showStatus" | "showWarning">,
) {
	const host: BotChatEscapeHost = {
		get session() {
			return getSession();
		},
		botTeamChat,
		...feedback,
	};
	return {
		isRootChatActive: () => botTeamChat.isRootChatActive(),
		interruptActiveChatTarget: () => void interruptActiveChatTarget(host),
	};
}
