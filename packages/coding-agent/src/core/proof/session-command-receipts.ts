/**
 * Session command receipts: the commands a session's tool calls ran, with exit codes and the tail of their output.
 *
 * Read from the active branch by tool call id, so a proof sheet shows exactly what ran and what it printed, never a
 * model's paraphrase. Output is redacted and cut to a short tail; a call with no terminal result reads as `unknown`.
 */

import type { ToolCall } from "@caupulican/pi-ai";
import type { SessionEntry } from "../../kernel/node.ts";
import { CHANNEL_REPLY_TOOL_NAME } from "../channels/channel-tool-names.ts";
import { producingCommand, pythonCallLanguage } from "../goals/session-goal-evidence.ts";
import { redactKnownSecrets, redactTokenShapes } from "../security/secret-text.ts";
import { messageContentText } from "../util/message-content-text.ts";
import type { ProofCommand } from "./proof-sheet.ts";
import { scriptStakesFromDetail } from "./proof-stakes.ts";

const MAX_TAIL_CHARS = 400;

/** The redacted last lines of a command's output, bounded to a short tail. */
export function redactedOutputTail(text: string, maxChars = MAX_TAIL_CHARS): string | undefined {
	const trimmed = text.trim();
	if (!trimmed) return undefined;
	const redacted = redactTokenShapes(redactKnownSecrets(trimmed));
	return redacted.length <= maxChars ? redacted : `...${redacted.slice(-maxChars)}`;
}

/** A citation can predate the goal. Only calls since its creation determine its own stakes. */
export function readSessionCommandReceipts(branch: readonly SessionEntry[], cited: ReadonlySet<string>, since: string) {
	const calls = new Map<string, ProofCommand>();
	const lifetime = new Set<string>();
	const outbound = new Set<string>();
	let outboundActions = 0;
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "assistant") {
			const during = entry.timestamp >= since;
			for (const part of message.content) {
				if (part.type !== "toolCall" || (!during && !cited.has(part.id))) continue;
				const call = part as ToolCall;
				if (during && call.name === CHANNEL_REPLY_TOOL_NAME && call.arguments?.action === "send")
					outbound.add(call.id);
				const command = producingCommand(call);
				if (command === undefined) continue;
				const language = pythonCallLanguage(call);
				calls.set(call.id, { command, outcome: "unknown", ref: call.id, ...(language ? { language } : {}) });
				if (during) lifetime.add(call.id);
			}
		} else if (message.role === "toolResult") {
			const id = message.toolCallId;
			if (outbound.has(id) && message.isError !== true) outboundActions++;
			const call = calls.get(id);
			if (!call) continue;
			const details = message.details as { exitCode?: unknown; scriptStakes?: unknown } | undefined;
			const scriptStakes =
				call.language === "python-file" ? scriptStakesFromDetail(details?.scriptStakes) : undefined;
			const tail = cited.has(id) ? redactedOutputTail(messageContentText(message.content)) : undefined;
			calls.set(id, {
				command: call.command,
				ref: id,
				outcome: message.isError === true ? "failed" : "passed",
				...(call.language ? { language: call.language } : {}),
				...(typeof details?.exitCode === "number" ? { exitCode: details.exitCode } : {}),
				...(tail ? { outputTail: tail } : {}),
				...(scriptStakes ? { scriptStakes } : {}),
			});
		}
	}
	return { calls, lifetimeCommands: Array.from(lifetime, (id) => calls.get(id)!), outboundActions };
}
