/** Stable delivery identity shared by a scheduled bot turn and the jobs that turn places. */
import { sha256Hex } from "../../kernel/utils/sha256.ts";

export const ROUTINE_BOT_CHANNEL = "routine";

export function routineBotOccurrenceRef(occurrenceId: string): string {
	return `routine:${sha256Hex(occurrenceId).slice(0, 32)}`;
}
