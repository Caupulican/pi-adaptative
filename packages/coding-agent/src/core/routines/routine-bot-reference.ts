/** Stable delivery identity shared by a scheduled bot turn and the jobs that turn places. */
import { sha256Hex } from "../../kernel/utils/sha256.ts";

import type { RoutineDefinitionView } from "./routine-contract.ts";

/** The clock for a bot or a team delivers a prompt. Only the recipient can report the work. */
export function routinePromptDelivered(routine: RoutineDefinitionView): boolean {
	return routine.target.kind !== "session" && routine.lastStatus === "succeeded";
}

/** The clock's standard bot acceptance repeats the status. Keep failure details and partial team deliveries. */
export function routineDeliverySummary(routine: RoutineDefinitionView): string | undefined {
	return routine.target.kind === "bot" && routinePromptDelivered(routine) ? undefined : routine.lastSummary;
}

export const ROUTINE_BOT_CHANNEL = "routine";

export function routineBotOccurrenceRef(occurrenceId: string): string {
	return `routine:${sha256Hex(occurrenceId).slice(0, 32)}`;
}
