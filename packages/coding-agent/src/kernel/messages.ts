/**
 * Custom message types and transformers for the agent kernel.
 *
 * Extends the base AgentMessage type with the kernel's custom message types,
 * and provides a transformer to convert them to LLM-compatible messages.
 */

import type { ImageContent, Message, TextContent } from "@caupulican/pi-ai";
import { isSuppressedPathAliasLegend, sanitizeLegacyPathAliasLegends } from "./legacy-path-alias-legend.ts";
import { ownerInputIdOf } from "./owner-input-stamp.ts";
import { GOAL_CONTINUATION_EVENT, GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE } from "./session/parent-input-custom-types.ts";
import type { AgentMessage } from "./types.ts";

/** Text typed by the sender, without adding separators between text parts or including image payloads. */
export function getUserMessageText(message: Message): string {
	if (message.role !== "user") return "";
	if (typeof message.content === "string") return message.content;
	let text = "";
	for (const part of message.content) if (part.type === "text") text += part.text;
	return text;
}

export const COMPACTION_SUMMARY_PREFIX = `The conversation history before this point was compacted into the following summary:

<summary>
`;

export const COMPACTION_SUMMARY_SUFFIX = `
</summary>`;

export const BRANCH_SUMMARY_PREFIX = `The following is a summary of a branch that this conversation came back from:

<summary>
`;

export const BRANCH_SUMMARY_SUFFIX = `</summary>`;

/**
 * Message type for bash executions via the ! command.
 */
export interface BashExecutionMessage {
	role: "bashExecution";
	command: string;
	output: string;
	exitCode: number | undefined;
	cancelled: boolean;
	truncated: boolean;
	fullOutputPath?: string;
	timestamp: number;
	/** If true, this message is excluded from LLM context (!! prefix) */
	excludeFromContext?: boolean;
}

/**
 * Message type for extension-injected messages via sendMessage().
 * These are custom messages that extensions can inject into the conversation.
 */
export interface CustomMessage<T = unknown> {
	role: "custom";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	display: boolean;
	details?: T;
	timestamp: number;
}

export interface BranchSummaryMessage {
	role: "branchSummary";
	summary: string;
	fromId: string;
	timestamp: number;
}

export interface CompactionSummaryMessage {
	role: "compactionSummary";
	summary: string;
	tokensBefore: number;
	/** Trusted bounded compaction metadata retained for host-owned provider gates. */
	details?: unknown;
	/** Id of the compaction entry this summary was materialized from; never sent to the provider. */
	compactionEntryId?: string;
	timestamp: number;
}

// Extend CustomAgentMessages via declaration merging
declare module "./types.ts" {
	interface CustomAgentMessages {
		bashExecution: BashExecutionMessage;
		custom: CustomMessage;
		branchSummary: BranchSummaryMessage;
		compactionSummary: CompactionSummaryMessage;
	}
}

/**
 * Convert a BashExecutionMessage to user message text for LLM context.
 */
export function bashExecutionToText(msg: BashExecutionMessage): string {
	let text = `Ran \`${msg.command}\`\n`;
	if (msg.output) {
		text += `\`\`\`\n${msg.output}\n\`\`\``;
	} else {
		text += "(no output)";
	}
	if (msg.cancelled) {
		text += "\n\n(command cancelled)";
	} else if (msg.exitCode !== null && msg.exitCode !== undefined && msg.exitCode !== 0) {
		text += `\n\nCommand exited with code ${msg.exitCode}`;
	}
	if (msg.truncated && msg.fullOutputPath) {
		text += `\n\n[Output truncated. Full output: ${msg.fullOutputPath}]`;
	}
	return text;
}

export function createBranchSummaryMessage(summary: string, fromId: string, timestamp: string): BranchSummaryMessage {
	return {
		role: "branchSummary",
		summary,
		fromId,
		timestamp: new Date(timestamp).getTime(),
	};
}

export function createCompactionSummaryMessage(
	summary: string,
	tokensBefore: number,
	timestamp: string,
	details?: unknown,
	compactionEntryId?: string,
): CompactionSummaryMessage {
	return {
		role: "compactionSummary",
		summary: summary,
		tokensBefore,
		details,
		...(compactionEntryId !== undefined ? { compactionEntryId } : {}),
		timestamp: new Date(timestamp).getTime(),
	};
}

/** Convert CustomMessageEntry to AgentMessage format */
export function createCustomMessage(
	customType: string,
	content: string | (TextContent | ImageContent)[],
	display: boolean,
	details: unknown | undefined,
	timestamp: string,
): CustomMessage {
	return {
		role: "custom",
		customType,
		content,
		display,
		details,
		timestamp: new Date(timestamp).getTime(),
	};
}

/**
 * Transform AgentMessages (including custom types) to LLM-compatible Messages.
 *
 * This is used by:
 * - Agent's transormToLlm option (for prompt calls and queued messages)
 * - Compaction's generateSummary (for summarization)
 * - Custom extensions and tools
 */
export function convertToLlm(messages: AgentMessage[]): Message[] {
	return convertTranscriptSlice(messages);
}

/** Check legacy aliases once against the visible history, even when only a slice goes on the wire. */
export function convertTranscriptSlice(
	messages: readonly AgentMessage[],
	evidenceMessages?: readonly AgentMessage[],
): Message[] {
	return convertMessageRows(sanitizeLegacyPathAliasLegends(messages, { evidenceMessages }), convertMessage);
}

type MessageConverter = (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
type ConvertProviderMessage = (message: AgentMessage) => Message | undefined;

function convertMessageRows(messages: AgentMessage[], convert: ConvertProviderMessage): Message[] {
	const converted: Message[] = [];
	for (const message of messages) {
		const wire = convert(message);
		if (wire !== undefined) converted.push(wire);
	}
	return converted;
}

const providerMessageConverters = new WeakMap<
	MessageConverter,
	() => { policy: boolean; convert: ConvertProviderMessage }
>();

/** Capture the SDK's per-request image setting once for a candidate and all its wire sections. */
export function createProviderMessageConverter(
	readBlockImages: () => boolean,
): (messages: AgentMessage[]) => Message[] {
	const capture = () => {
		const policy = readBlockImages();
		return { policy, convert: policy ? convertWithoutImages : convertMessage };
	};
	const convert = (messages: AgentMessage[]): Message[] => convertMessageRows(messages, capture().convert);
	providerMessageConverters.set(convert, capture);
	return convert;
}

export function captureProviderMessageConverter(converter: MessageConverter) {
	return converter === convertToLlm
		? { policy: false, convert: convertMessage }
		: providerMessageConverters.get(converter)?.();
}

const IMAGE_DISABLED_TEXT = "Image reading is disabled.";

function convertWithoutImages(message: AgentMessage): Message | undefined {
	const wire = convertMessage(message);
	if (
		(wire?.role !== "user" && wire?.role !== "toolResult") ||
		!Array.isArray(wire.content) ||
		!wire.content.some((block) => block.type === "image")
	)
		return wire;
	const filtered: (TextContent | ImageContent)[] = [];
	for (const block of wire.content) {
		const next = block.type === "image" ? { type: "text" as const, text: IMAGE_DISABLED_TEXT } : block;
		const previous = filtered.at(-1);
		if (
			next.type === "text" &&
			next.text === IMAGE_DISABLED_TEXT &&
			previous?.type === "text" &&
			previous.text === IMAGE_DISABLED_TEXT
		)
			continue;
		filtered.push(next);
	}
	return { ...wire, content: filtered };
}

/** Wire messages pass through unchanged. Custom records are durable but still need conversion. */
export function isWireNativeAgentMessage(message: AgentMessage): message is Message {
	switch (message.role) {
		case "user":
		case "assistant":
		case "toolResult":
			return true;
		default: {
			message satisfies Exclude<AgentMessage, Message>;
			return false;
		}
	}
}

/**
 * Old Pi wrote the entire continuation as a single user text block. Never consume a stamped owner quotation.
 * @deprecated Use the typed continuation marker for new turns. Remove when saved text continuations cannot replay.
 */
export function isLegacyGoalContinuation(message: AgentMessage): boolean {
	if (message.role !== "user") return false;
	const text =
		typeof message.content === "string"
			? message.content
			: message.content.length === 1 && message.content[0]?.type === "text"
				? message.content[0].text
				: undefined;
	// comms-legacy-decoder: before typed triggers, this was the stored continuation envelope.
	return (
		text?.startsWith("Goal continuation context\n=========================\n\nAction: continue\nReason: ") === true &&
		ownerInputIdOf(message) === undefined
	);
}

export function convertMessage(m: AgentMessage): Message | undefined {
	if (isLegacyGoalContinuation(m)) return undefined;
	if (isWireNativeAgentMessage(m)) return m;
	switch (m.role) {
		case "bashExecution":
			if (m.excludeFromContext) return undefined;
			return {
				role: "user",
				content: [{ type: "text", text: bashExecutionToText(m) }],
				timestamp: m.timestamp,
			};
		case "custom": {
			if (isSuppressedPathAliasLegend(m)) return undefined;
			// Prefix marks count source rows, including rows omitted from a request. Project the same tiny event
			// every time, even for an old routed trigger. Only the current goal record supplies the action.
			if (m.customType === GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE)
				return { role: "user", content: [{ type: "text", text: GOAL_CONTINUATION_EVENT }], timestamp: m.timestamp };
			const content = typeof m.content === "string" ? [{ type: "text" as const, text: m.content }] : m.content;
			return {
				role: "user",
				content,
				timestamp: m.timestamp,
			};
		}
		case "branchSummary":
			return {
				role: "user",
				content: [{ type: "text" as const, text: BRANCH_SUMMARY_PREFIX + m.summary + BRANCH_SUMMARY_SUFFIX }],
				timestamp: m.timestamp,
			};
		case "compactionSummary":
			return {
				role: "user",
				content: [
					{ type: "text" as const, text: COMPACTION_SUMMARY_PREFIX + m.summary + COMPACTION_SUMMARY_SUFFIX },
				],
				timestamp: m.timestamp,
			};
		default: {
			m satisfies never;
			return undefined;
		}
	}
}
