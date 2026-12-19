/** Bot answers are bounded by persisted outside inputs, even when compaction dropped the input from live context. */
import { assistantAnswerTextParts } from "../../kernel/assistant-answer.ts";
import type { SessionEntry } from "../../kernel/session/session-entries.ts";
import { entryTurnOrigin, isOutsideInputKind } from "../../kernel/turn-origin.ts";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import type { AgentMessage } from "../../kernel/types.ts";

export interface BotTurnEvidence {
	readonly origin: TurnOriginRecord;
	readonly entryId: string;
	readonly assistant: Extract<AgentMessage, { role: "assistant" }> | undefined;
}

/** Walk back from the leaf. Only the last assistant response before the next outside input can finish a turn. */
export function* botTurnEvidence(branch: readonly SessionEntry[], since?: number): Generator<BotTurnEvidence> {
	let assistant: BotTurnEvidence["assistant"];
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type === "message" && entry.message.role === "assistant") {
			if (since !== undefined && entry.message.timestamp < since) break;
			assistant ??= entry.message;
			continue;
		}
		const origin = entryTurnOrigin(entry);
		// A legacy or otherwise unstamped user input cannot prove whose answer follows it.
		if (!origin && entry.type === "message" && entry.message.role === "user") {
			assistant = undefined;
			continue;
		}
		if (!origin || !isOutsideInputKind(origin.k)) continue;
		yield { origin, entryId: entry.id, assistant };
		assistant = undefined;
	}
}

/** Ignore commentary, tool narration, incomplete generations and failed attempts. */
export function botTurnAnswer(assistant: BotTurnEvidence["assistant"]): string {
	return assistant?.stopReason === "stop" ? assistantAnswerTextParts(assistant).join("\n").trim() : "";
}
