/** A scheduled prompt's own transcript evidence. No answer text crosses the bot's project boundary. */
import type { SessionEntry } from "../../kernel/session/session-entries.ts";
import { scheduledBotSourceRef } from "../remote/routine-job-origin.ts";
import { botTurnAnswer, botTurnEvidence } from "./bot-turn-evidence.ts";

export type BotTurnOutcome = "answered" | "failed" | "interrupted" | "unanswered" | "expired" | "unknown";
export type NamedBotReceipt = "queued" | "submitted" | "refused" | BotTurnOutcome;

export function readBotTurnOutcome(value: unknown): BotTurnOutcome {
	switch (value) {
		case "answered":
		case "failed":
		case "interrupted":
		case "unanswered":
		case "expired":
			return value;
		default:
			return "unknown";
	}
}

/** An unrelated owner message, a watch or another scheduled slot cannot supply this answer. */
export function scheduledBotTurnOutcome(branch: readonly SessionEntry[], ref: string): BotTurnOutcome {
	for (const { origin, assistant } of botTurnEvidence(branch)) {
		if (origin.ref !== ref || scheduledBotSourceRef(origin) !== ref) continue;
		switch (assistant?.stopReason) {
			case "error":
				return "failed";
			case "aborted":
			case "length":
				return "interrupted";
			case "stop":
				return botTurnAnswer(assistant) ? "answered" : "unanswered";
			default:
				return "unknown";
		}
	}
	return "unknown";
}

/** Expiry applies until prompt admission. An already admitted turn may finish outside the window. */
export class BotScheduleWindowClosed extends Error {
	constructor() {
		super("The bot's daily window closed before the queued prompt could start.");
	}
}

export function requireOpenBotWindow(expiresAt: number, now: number): void {
	if (now >= expiresAt) throw new BotScheduleWindowClosed();
}
