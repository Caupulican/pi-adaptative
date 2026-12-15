/** Resolve delivery and execution separately for one generation of one named bot's schedule. */
import type { PersistentBotRecord, PersistentBotTeamStore } from "../delegation/persistent-bot-team-store.ts";
import type { RoutineDefinitionView } from "../routines/routine-contract.ts";
import { latestRoutineOccurrenceAt } from "../routines/routine-journal-selection.ts";
import { readNamedBotReceipt } from "./bot-inbox.ts";
import type { NamedBotReceipt } from "./bot-schedule-outcome.ts";

export interface BotScheduleStatus {
	readonly bot?: PersistentBotRecord;
	readonly occurrenceId?: string;
	readonly turn?: NamedBotReceipt;
}

/** The shared journal supplies identity. A missing, damaged or older inbox receipt proves no execution. */
export function readBotScheduleStatus(
	store: Pick<PersistentBotTeamStore, "getAgentDir" | "getBot" | "namedBotWork">,
	routine: RoutineDefinitionView,
): BotScheduleStatus {
	if (routine.target.kind !== "bot") return {};
	const { agentId } = routine.target;
	const bot = store.getBot(agentId);
	if (routine.lastRunAt === undefined) return { bot };
	const latest = latestRoutineOccurrenceAt(routine, store.namedBotWork().byBotTask.get(routine.incarnationId) ?? []);
	const run = latest?.target.kind === "bot" && latest.target.agentId === agentId ? latest : undefined;
	const receipt = { bot, occurrenceId: run?.occurrenceId };
	if (!routine.botProjectCwd || routine.lastStatus !== "succeeded") return receipt;
	if (run?.definition.botProjectCwd === routine.botProjectCwd) {
		try {
			const turn = readNamedBotReceipt(
				store.getAgentDir(),
				agentId,
				run.occurrenceId,
				run.createdAt,
				routine.botProjectCwd,
			);
			if (turn !== undefined) return { ...receipt, turn };
		} catch {
			// Status is a read-only projection. Scheduler recovery must still fail closed on unreadable evidence.
		}
	}
	return { ...receipt, turn: "unknown" };
}
