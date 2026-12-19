/**
 * Session command receipts: the commands a session's tool calls ran, with exit codes and the tail of their output.
 *
 * Read from the active branch by tool call id, so a proof sheet shows exactly what ran and what it printed, never a
 * model's paraphrase. Output is redacted and cut to a short tail; a call with no terminal result reads as `unknown`.
 */

import type { ToolCall } from "@caupulican/pi-ai";
import { getContextL2aRuntimePort } from "../../kernel/context-contracts.ts";
import { getL2bRuntimePort } from "../../kernel/l2b-runtime-ports.ts";
import type { SessionEntry } from "../../kernel/node.ts";
import { CHANNEL_REPLY_TOOL_NAME } from "../../kernel/tool-contracts/tool-names.ts";
import { invocationSucceeded, retainedToolInvocation } from "../../kernel/tool-invocation-receipt.ts";
import { redactKnownSecrets, redactTokenShapes } from "../security/secret-text.ts";
import { messageContentText } from "../util/message-content-text.ts";
import { isRecordObject } from "../util/value-guards.ts";
import type { ProofCommand } from "./proof-sheet.ts";
import { scriptStakesFromDetail } from "./proof-stakes.ts";

const MAX_TAIL_CHARS = 400;

function permitsPassingResult(details: Record<string, unknown> | undefined): boolean {
	if (!details || !Object.hasOwn(details, "piToolInvocation")) return true;
	const invocation = retainedToolInvocation(details);
	return invocation !== undefined && invocationSucceeded(invocation);
}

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
	const background = new Map<string, { taskId: string; sessionId: string; toolName: string }>();
	const toolNames = new Map<string, string>();
	const lifetime = new Set<string>();
	const outbound = new Set<string>();
	let outboundActions = 0;
	for (const entry of branch) {
		if (entry.type === "custom_message") {
			for (const observation of getContextL2aRuntimePort().backgroundToolInvocationObservations(entry)) {
				const pending = background.get(observation.toolCallId);
				const call = calls.get(observation.toolCallId);
				const details = observation.details;
				if (
					!pending ||
					!call ||
					!isRecordObject(details) ||
					details.taskId !== pending.taskId ||
					details.sessionId !== pending.sessionId ||
					details.toolName !== pending.toolName
				)
					continue;
				calls.set(observation.toolCallId, {
					...call,
					outcome:
						details.status !== "completed" ? "failed" : permitsPassingResult(details) ? "passed" : "unknown",
				});
				background.delete(observation.toolCallId);
			}
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "assistant") {
			const during = entry.timestamp >= since;
			for (const part of message.content) {
				if (part.type !== "toolCall" || (!during && !cited.has(part.id))) continue;
				const call = part as ToolCall;
				if (during && call.name === CHANNEL_REPLY_TOOL_NAME && call.arguments?.action === "send")
					outbound.add(call.id);
				background.delete(call.id);
				const command = getL2bRuntimePort().producingCommand(call);
				if (command === undefined) continue;
				const language = getL2bRuntimePort().pythonCallLanguage(call);
				calls.set(call.id, { command, outcome: "unknown", ref: call.id, ...(language ? { language } : {}) });
				toolNames.set(call.id, call.name);
				if (during) lifetime.add(call.id);
			}
		} else if (message.role === "toolResult") {
			const id = message.toolCallId;
			if (outbound.has(id) && message.isError !== true) outboundActions++;
			const call = calls.get(id);
			if (!call || toolNames.get(id) !== message.toolName) continue;
			const details = isRecordObject(message.details) ? message.details : undefined;
			const placeholder = details !== undefined && "taskId" in details;
			background.delete(id);
			if (
				placeholder &&
				details.status === "running" &&
				typeof details.taskId === "string" &&
				details.taskId &&
				typeof details.sessionId === "string" &&
				details.sessionId
			) {
				background.set(id, { taskId: details.taskId, sessionId: details.sessionId, toolName: message.toolName });
			}
			const scriptStakes =
				call.language === "python-file" ? scriptStakesFromDetail(details?.scriptStakes) : undefined;
			const tail =
				cited.has(id) && !placeholder ? redactedOutputTail(messageContentText(message.content)) : undefined;
			calls.set(id, {
				command: call.command,
				ref: id,
				outcome: placeholder
					? "unknown"
					: message.isError === true || (typeof details?.exitCode === "number" && details.exitCode !== 0)
						? "failed"
						: permitsPassingResult(details)
							? "passed"
							: "unknown",
				...(call.language ? { language: call.language } : {}),
				...(typeof details?.exitCode === "number" ? { exitCode: details.exitCode } : {}),
				...(tail ? { outputTail: tail } : {}),
				...(scriptStakes ? { scriptStakes } : {}),
			});
		}
	}
	return { calls, lifetimeCommands: Array.from(lifetime, (id) => calls.get(id)!), outboundActions };
}
