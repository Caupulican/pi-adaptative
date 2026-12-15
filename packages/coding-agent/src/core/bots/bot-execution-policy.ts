/** Which bot conversations need the parent's supervision, and which can admit a scheduled turn on their own. */
import type { PersistentBotRecord } from "../delegation/persistent-bot-team-store.ts";
import type { PersistentRoutineDefinition } from "../routines/routine-contract.ts";

/**
 * The creator words `createdBy` stores besides a leader's id. A bot never takes one as its id, so "made by root" can never
 * read as "made by the bot named root".
 */
export const RESERVED_BOT_CREATOR_IDS: ReadonlySet<string> = new Set(["root", "owner"]);

/** A model-created bot's model remains subject to ordinary admission, including after an owner's later model edit. */
export function botModelChosenByOwner(bot: Pick<PersistentBotRecord, "createdBy" | "creationReceipt">): boolean {
	return bot.createdBy === "owner" && bot.creationReceipt === undefined;
}

/**
 * Whether the record may answer in a session of its own at all: a leader and a bot a leader made (it works inside that
 * leader's tree and reaches its leader through `bot_message`, which a session lacks) run as supervised workers. A bot
 * made from a profile also asks its profile (`profileBotSession`), keeping worker-only contracts on the worker path.
 */
export function botMayRunAsSession(record: Pick<PersistentBotRecord, "leader" | "createdBy">): boolean {
	return record.leader !== true && (record.createdBy === undefined || RESERVED_BOT_CREATOR_IDS.has(record.createdBy));
}

/** A native named bot can read its project-bound inbox without a root compiling or routing its turn. */
export function namedBotSessionRefusal(bot: PersistentBotRecord | undefined): string | undefined {
	if (!bot || bot.retired) return "The scheduled bot is missing or retired.";
	if (bot.profileId) return `A root session must open the bot's profile ${bot.profileId}.`;
	if (bot.remote || !botMayRunAsSession(bot)) return "A root session must dispatch to this bot.";
	return undefined;
}

/** Daily-window bot schedules need a native local session that can honor the inbox's start deadline. */
export function namedBotWindowRefusal(
	routine: Pick<PersistentRoutineDefinition, "target" | "schedule" | "botProjectCwd">,
	bot: PersistentBotRecord | undefined,
): string | undefined {
	if (
		routine.target.kind !== "bot" ||
		!routine.botProjectCwd ||
		routine.schedule.kind !== "calendar" ||
		!routine.schedule.dailyWindow
	)
		return undefined;
	const reason = namedBotSessionRefusal(bot);
	return reason
		? `A named bot daily window requires an active local bot without a profile or supervisor. ${reason} Choose an eligible bot or remove the daily window.`
		: undefined;
}
