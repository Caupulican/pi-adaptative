import { interfaceText } from "../../../core/language/interface-text.ts";
import { isRecordObject } from "../../../core/util/value-guards.ts";
import type { AgentMessage } from "../../../kernel/index.ts";
import { isAssistantDisplayText } from "../../../kernel/message-phase.ts";
import { sanitizeBinaryOutput } from "../../../kernel/utils/shell-output.ts";
import { stripAnsi } from "../../../utils/ansi.ts";
import { readTeamMessageView } from "./team-message-view.ts";
import { toolReceiptOutcome } from "./tool-failure-text.ts";

/** A human question/answer is conversation even though its wire representation is a tool result. */
export function isConversationMessage(message: AgentMessage): boolean {
	return (
		message.role === "user" ||
		message.role === "assistant" ||
		(message.role === "toolResult" && message.toolName === "ask_question")
	);
}

export function questionConversationText(
	args: unknown,
	result: { content: readonly { type: string; text?: string }[]; isError: boolean; details?: unknown } | undefined,
	partial = false,
): string | undefined {
	if (!result) return undefined;
	const details = isRecordObject(result.details) ? result.details : undefined;
	// A streamed tool call can still be declined. Only the tool's waiting phase represents a dialog.
	if (partial ? details?.phase !== "waiting" : toolReceiptOutcome(details) === "not_started") return undefined;
	const questions =
		isRecordObject(args) && Array.isArray(args.questions)
			? args.questions
			: Array.isArray(details?.questions)
				? details.questions
				: [];
	const question = questions
		.slice(0, 4)
		.filter(isRecordObject)
		.map((item) => (typeof item.question === "string" ? item.question.slice(0, 1000) : ""))
		.filter(Boolean)
		.join("\n\n");
	const answer = result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
	const status = result.isError || details?.cancelled === true || details?.reason === "owner_unavailable";
	const text = interfaceText().dialogs.question;
	return sanitizeBinaryOutput(
		stripAnsi(
			`${question ? `${text.assistant}\n${question}\n\n` : ""}${partial ? text.waiting : `${status ? text.status : text.you}\n${answer}`}`,
		),
	);
}

/** Explicit copy path, never a render hot path. Rejects oversize copies instead of silently truncating. */
export function fullConversationText(messages: Iterable<AgentMessage>): string {
	const text = interfaceText().dialogs.question;
	const parts: string[] = [];
	const questions = new Map<string, unknown>();
	let bytes = 0;
	for (const message of messages) {
		let part: string;
		if (message.role === "custom") {
			const view = message.display ? readTeamMessageView(message) : undefined;
			if (!view?.text.trim()) continue;
			const header = view.recipients ? `${view.who} → ${view.recipients}` : view.who;
			part = sanitizeBinaryOutput(stripAnsi(`${header}\n${view.text}`));
		} else if (!isConversationMessage(message)) continue;
		else if (message.role === "toolResult") {
			const exchange = questionConversationText(questions.get(message.toolCallId), message);
			questions.delete(message.toolCallId);
			if (!exchange) continue;
			part = exchange;
		} else if (message.role === "assistant" || message.role === "user") {
			if (message.role === "assistant")
				for (const block of message.content) {
					if (block.type === "toolCall" && block.name === "ask_question") questions.set(block.id, block.arguments);
				}
			const content =
				typeof message.content === "string"
					? message.content
					: message.content
							.filter(
								(block) =>
									block.type === "text" && (message.role === "user" || isAssistantDisplayText(block, true)),
							)
							.map((block) => (block.type === "text" ? block.text : ""))
							.join("\n\n");
			if (!content.trim()) continue;
			part = `${message.role === "user" ? text.you : text.assistant}\n${content}`;
		} else continue;
		bytes += Buffer.byteLength(part) + 2;
		if (bytes > 10 * 1024 * 1024) throw new Error(text.clipboardLimit);
		parts.push(part);
	}
	return parts.join("\n\n");
}
