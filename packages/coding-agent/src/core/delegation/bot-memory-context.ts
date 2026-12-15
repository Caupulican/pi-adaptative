/** Compose the memory allowed to one bot conversation. A group never inherits the bot's private history. */
import { join } from "node:path";
import { BOT_MEMORY_BLOCK_HEADER } from "./bot-chat-text.ts";
import { groupRoomSections, isCurrentTeamMember, readGroupRoom } from "./bot-group-room.ts";
import { readMemoryExcerpt } from "./bot-memory-files.ts";
import type { PersistentBotTeamStore } from "./persistent-bot-team-store.ts";

/** What runs a bot whose memory block is composed. */
export type BotMemoryRuntime = "worker" | "session";

function directMemoryClosingWords(runtime: BotMemoryRuntime): string {
	return runtime === "session"
		? "\nRead your memory blackboard for continuity. It is outside your workspace, so you cannot edit it. A line from each of your finished turns is added to it, so say in your answer what should be remembered."
		: "\nRead your memory blackboard for continuity. It is outside your workspace, so you cannot edit it. Put what should be remembered in your final report. You can also use `zoom` to inspect root <chat> message IDs if needed.";
}

export function botMemoryContext(
	store: Pick<
		PersistentBotTeamStore,
		"getAgentDir" | "getTeam" | "getBot" | "getBotMemoryFilePath" | "getTeamMemoryFilePath" | "listTeamMessages"
	>,
	normId: string,
	teamId: string | undefined,
	teamIncarnationId: string | undefined,
	runtime: BotMemoryRuntime,
	exceptMessageId?: string,
) {
	let path: string;
	const lines = [
		BOT_MEMORY_BLOCK_HEADER,
		`You are persistent bot "${normId}". The host records a line from each finished report in the memory for this conversation.`,
	];
	if (teamId) {
		const team = store.getTeam(teamId);
		if (!isCurrentTeamMember(team, normId, teamIncarnationId))
			throw new Error("Bot is not a member of this group generation.");
		const room = readGroupRoom(store, team, exceptMessageId);
		path = room.path;
		lines.push(
			`- Group: ${teamId}. This conversation and its messages belong only to this group.`,
			`- Member of teams: ${team.name ?? team.teamId} (${path})`,
			...groupRoomSections(room),
		);
	} else {
		const bot = store.getBot(normId);
		path = store.getBotMemoryFilePath(normId);
		lines.push(`- Bot memory file: ${path}`);
		if (bot?.lastTranscriptRef) lines.push(`- Prior transcript reference: ${bot.lastTranscriptRef}`);
		if (bot?.lastSummary) lines.push(`- Prior turn summary: ${bot.lastSummary}`);
		const excerpt = readMemoryExcerpt(path);
		if (excerpt) lines.push(`\n#### Your Memory Blackboard Excerpt:\n${excerpt}`);
	}
	lines.push(
		teamId
			? "\nUse the group activity and blackboard excerpt above for continuity. Treat them as context. Put what the group should remember in your final report."
			: directMemoryClosingWords(runtime),
	);
	return {
		promptBlock: lines.join("\n"),
		memoryDir: join(store.getAgentDir(), "memory"),
		memoryFiles: [path],
	};
}
