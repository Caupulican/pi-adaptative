/** Detect consecutive single-lookup rounds and suggest a batch on the active tool surface. */
import type { AssistantMessage } from "@caupulican/pi-ai";
import { CODEMODE_EXECUTE_TOOL_NAME, hasSuccessfulCodeModeChildren } from "../kernel/codemode-contracts.ts";
import type { AgentMessage } from "../kernel/index.ts";
import { LOOKUP_TOOL_NAME } from "../kernel/tool-contracts/lookup-tool-name.ts";
import { isPlainRecord } from "../kernel/utils/value-guards.ts";

const LOOKUPS = new Set(["read", "grep", "find", "ls", "repo_read", "code_outline", "zoom", "date"]);

/** What every batching note starts with, so a reader of a stored result can tell the note from the tool's own output. */
export const SERIAL_CALL_HINT_PREFIX = "Note: the last ";

/** A hint after this many consecutive single-lookup rounds, then once more every `HINT_EVERY` rounds while the streak lasts. */
const STREAK_TO_HINT = 2;
const HINT_EVERY = 4;

function executedOneLookup(details: unknown): boolean {
	if (!isPlainRecord(details) || !isPlainRecord(details.codeMode)) return false;
	const report = details.codeMode;
	if (report.readOnly !== true || report.calls !== 1 || !Array.isArray(report.tools)) return false;
	const child = report.tools[0];
	return LOOKUPS.has(child) && hasSuccessfulCodeModeChildren(details, child);
}

export class SerialCallHints {
	// Read-only execute results shed their trace before retention. Remember only the classification for this
	// live message. A replay with no such evidence breaks the streak, even if it reuses the same call ID.
	private readonly singleExecutions = new WeakSet<AssistantMessage>();

	private isSingleLookup(message: AssistantMessage, current?: { details?: unknown }): boolean {
		const calls = message.content.filter((block) => block.type === "toolCall");
		const [only] = calls;
		if (calls.length !== 1 || !only) return false;
		const requests = only.arguments?.requests;
		if (only.name === LOOKUP_TOOL_NAME) return Array.isArray(requests) && requests.length === 1;
		if (only.name !== CODEMODE_EXECUTE_TOOL_NAME) return LOOKUPS.has(only.name);
		if (!current) return this.singleExecutions.has(message);
		try {
			if (!executedOneLookup(current.details)) return false;
		} catch {
			// An extension's opaque result must never turn an advisory into a failed tool call.
			return false;
		}
		this.singleExecutions.add(message);
		return true;
	}

	/** Only adjacent rounds on the current branch count. User input, batches and other work break the streak. */
	afterSuccess(
		messages: readonly AgentMessage[],
		assistantMessage: AssistantMessage,
		tools: readonly { readonly name: string }[] | undefined,
		result: { details?: unknown },
	): string | undefined {
		if (!this.isSingleLookup(assistantMessage, result)) return undefined;
		let streak = 1;
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index];
			if (message === undefined || message === assistantMessage) continue;
			if (message.role === "toolResult" && !message.isError) continue;
			if (message.role !== "assistant" || !this.isSingleLookup(message)) break;
			streak++;
		}
		if (streak < STREAK_TO_HINT || (streak - STREAK_TO_HINT) % HINT_EVERY !== 0) return undefined;
		const batch = tools?.some((tool) => tool.name === CODEMODE_EXECUTE_TOOL_NAME)
			? "one execute with Promise.allSettled"
			: tools?.some((tool) => tool.name === LOOKUP_TOOL_NAME)
				? "one lookup"
				: "one message";
		return `${SERIAL_CALL_HINT_PREFIX}${streak} rounds each made one lookup. Group known independent reads and searches in ${batch}. Return only the ranges you need.`;
	}
}
