/**
 * The request Command Code's generate route takes: pi's context as that route's messages, tools and system sections,
 * under the identity headers of the client release whose protocol this speaks. None of the user's project (its path,
 * its files, its git state) is sent: pi's own system prompt already carries what the model needs.
 */

import type {
	CacheRetention,
	Context,
	ImageContent,
	Message,
	Model,
	TextContent,
	ToolResultMessage,
} from "../types.ts";
import { withNullableOptionals } from "../utils/nullable-optionals.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import type { ToolNameMap } from "../utils/tool-names.ts";
import { COMMAND_CODE_BASE_URL } from "./command-code-catalog.ts";
import { isCommandCodeThreadId, prepareCommandCodeDefaults } from "./command-code-session.ts";
import { joinTextContent, transformMessages } from "./transform-messages.ts";

export { COMMAND_CODE_BASE_URL };
export const COMMAND_CODE_GENERATE_ROUTE = "/v1/generate";
/** The Command Code client release whose wire protocol this adapter speaks. */
export const COMMAND_CODE_CLIENT_VERSION = "1.100.4";

type WireText = { type: "text"; text: string };
type WireImage = { type: "image"; image: string; mimeType: string };
type WireAssistantPart =
	| WireText
	| { type: "reasoning"; text: string }
	| { type: "tool-call"; toolCallId: string; toolName: string; input: Record<string, unknown> };
type WireToolResult = {
	type: "tool-result";
	toolCallId: string;
	toolName: string;
	output: { type: "text"; value: string };
};

export type CommandCodeWireMessage =
	| { role: "user"; content: (WireText | WireImage)[] }
	| { role: "assistant"; content: WireAssistantPart[] }
	| { role: "tool"; content: WireToolResult[] };

export interface CommandCodeRequestBody {
	config: {
		workingDir: string;
		date: string;
		environment: string;
		structure: string[];
		isGitRepo: boolean;
		currentBranch: string;
		mainBranch: string;
		gitStatus: string;
		recentCommits: string[];
	};
	memory: null;
	taste: null;
	skills: null;
	permissionMode: "standard";
	threadId?: string;
	promptCache?: "off";
	params: {
		model: string;
		messages: CommandCodeWireMessage[];
		tools: { name: string; description: string; input_schema: unknown }[];
		system?: (WireText & { cache_control?: { type: "ephemeral" } })[];
		max_tokens: number;
		stream: true;
		temperature?: number;
		reasoning_effort?: string;
	};
}

export interface CommandCodeRequestSettings {
	maxTokens?: number;
	temperature?: number;
	reasoningEffort?: string;
	cacheRetention: CacheRetention;
	sessionId?: string;
	/** A child may use a distinct thread under the session that owns the transport. */
	threadId?: string;
	/** The conversation's pinned `YYYY-MM-DD` date; unset captures the first turn's date per `sessionId`. */
	sessionDate?: string;
}

/** Maximum conversations whose first-turn `YYYY-MM-DD` date stays pinned in memory at once (FIFO). */
export const MAX_PINNED_SESSION_DATES = 256;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const pinnedSessionDates = new Map<string, string>();

const today = (): string => new Date().toISOString().slice(0, 10);

function pinSessionDate(sessionId: string, date: string): string {
	if (!pinnedSessionDates.has(sessionId) && pinnedSessionDates.size >= MAX_PINNED_SESSION_DATES) {
		const oldest = pinnedSessionDates.keys().next().value;
		if (oldest !== undefined) pinnedSessionDates.delete(oldest);
	}
	pinnedSessionDates.set(sessionId, date);
	return date;
}

/** `config.date` (`YYYY-MM-DD`), substituted into the service's upstream system prompt, pinned per conversation. */
function resolveCommandCodeDate(settings: CommandCodeRequestSettings): string {
	const explicit = settings.sessionDate?.trim();
	const sessionKey = settings.sessionId?.trim();
	if (explicit && ISO_DATE.test(explicit)) return sessionKey ? pinSessionDate(sessionKey, explicit) : explicit;
	return sessionKey ? pinSessionDate(sessionKey, pinnedSessionDates.get(sessionKey) ?? today()) : today();
}

/** Tool call ids of other providers can carry characters and lengths this route's upstream providers refuse. */
function normalizeToolCallId(id: string): string {
	return id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}

function imagePart(image: ImageContent): WireImage {
	return { type: "image", image: `data:${image.mimeType};base64,${image.data}`, mimeType: image.mimeType };
}

function userParts(content: string | (TextContent | ImageContent)[]): (WireText | WireImage)[] {
	if (typeof content === "string") return content ? [{ type: "text", text: sanitizeSurrogates(content) }] : [];
	const parts: (WireText | WireImage)[] = [];
	for (const block of content) {
		if (block.type === "image") parts.push(imagePart(block));
		else if (block.text) parts.push({ type: "text", text: sanitizeSurrogates(block.text) });
	}
	return parts;
}

/** The route's tool result is text with no failure flag, so a failed call says so in its text. */
function toolResultText(result: ToolResultMessage): string {
	const text = sanitizeSurrogates(joinTextContent(result.content)).trim();
	const images = result.content.some((block) => block.type === "image");
	const body = text || (images ? "(see attached image)" : "(no tool output)");
	return result.isError ? `[tool error] ${body}` : body;
}

function toWireMessages(messages: readonly Message[], toolNameMap: ToolNameMap): CommandCodeWireMessage[] {
	const wire: CommandCodeWireMessage[] = [];
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message.role === "user") {
			const content = userParts(message.content);
			if (content.length > 0) wire.push({ role: "user", content });
			continue;
		}
		if (message.role === "assistant") {
			const content: WireAssistantPart[] = [];
			for (const block of message.content) {
				if (block.type === "text") {
					if (block.text.trim()) content.push({ type: "text", text: sanitizeSurrogates(block.text) });
				} else if (block.type === "thinking") {
					// Redacted thinking is another provider's sealed payload: this route has no part that carries it.
					if (!block.redacted && block.thinking.trim()) {
						content.push({ type: "reasoning", text: sanitizeSurrogates(block.thinking) });
					}
				} else {
					content.push({
						type: "tool-call",
						toolCallId: block.id,
						toolName: toolNameMap.toProviderName(block.name),
						input: block.arguments ?? {},
					});
				}
			}
			if (content.length > 0) wire.push({ role: "assistant", content });
			continue;
		}
		// The results of one assistant turn travel as one tool message; the route's tool result holds no image, so
		// their images follow in a user message.
		const results: WireToolResult[] = [];
		const images: WireImage[] = [];
		for (; index < messages.length; index++) {
			const result = messages[index];
			if (result.role !== "toolResult") break;
			results.push({
				type: "tool-result",
				toolCallId: result.toolCallId,
				toolName: toolNameMap.toProviderName(result.toolName),
				output: { type: "text", value: toolResultText(result) },
			});
			for (const block of result.content) if (block.type === "image") images.push(imagePart(block));
		}
		index--;
		wire.push({ role: "tool", content: results });
		if (images.length > 0) wire.push({ role: "user", content: images });
	}
	return wire;
}

/**
 * Whether the model's tools go out with nullable optional parameters. The service applies strict function schemas to
 * its OpenAI upstream, where every declared property is required, so "not set" must be a value the model can send.
 */
export function sendsNullForUnset(model: Model<"command-code-generate">): boolean {
	return model.upstream === "openai";
}

/** What the model is told where a strict upstream makes every parameter required. */
const UNSET_PARAMETER_NOTE = "Send null for a parameter you do not set.";

/** A strict upstream takes every property as required, so an optional one is sent as nullable. */
function toolsForUpstream(
	model: Model<"command-code-generate">,
	context: Context,
	toolNameMap: ToolNameMap,
): CommandCodeRequestBody["params"]["tools"] {
	const nullable = sendsNullForUnset(model);
	return (context.tools ?? []).map((tool) => ({
		name: toolNameMap.toProviderName(tool.name),
		description: nullable ? `${tool.description} ${UNSET_PARAMETER_NOTE}` : tool.description,
		input_schema: nullable ? withNullableOptionals(tool.parameters) : tool.parameters,
	}));
}

/** The body of one generate request. */
export function buildCommandCodeRequest(
	model: Model<"command-code-generate">,
	context: Context,
	toolNameMap: ToolNameMap,
	settings: CommandCodeRequestSettings,
): CommandCodeRequestBody {
	const caching = settings.cacheRetention !== "none";
	// The caller's cap narrows the model's own cap; nothing widens it.
	const maxTokens = Math.min(settings.maxTokens ?? model.maxTokens, model.maxTokens);
	const params: CommandCodeRequestBody["params"] = {
		model: model.id,
		messages: toWireMessages(transformMessages(context.messages, model, normalizeToolCallId), toolNameMap),
		tools: toolsForUpstream(model, context, toolNameMap),
		max_tokens: maxTokens,
		stream: true,
	};
	if (context.systemPrompt) {
		const text = sanitizeSurrogates(context.systemPrompt);
		params.system = [caching ? { type: "text", text, cache_control: { type: "ephemeral" } } : { type: "text", text }];
	}
	if (settings.temperature !== undefined) params.temperature = settings.temperature;
	if (settings.reasoningEffort) params.reasoning_effort = settings.reasoningEffort;
	const body: CommandCodeRequestBody = {
		config: {
			workingDir: "",
			date: resolveCommandCodeDate(settings),
			environment: typeof process !== "undefined" && process.platform ? process.platform : "unknown",
			structure: [],
			isGitRepo: false,
			currentBranch: "",
			mainBranch: "",
			gitStatus: "",
			recentCommits: [],
		},
		memory: null,
		taste: null,
		skills: null,
		permissionMode: "standard",
		params,
	};
	// The route takes a conversation's thread only as a UUID.
	const threadId = settings.threadId ?? settings.sessionId;
	if (threadId && isCommandCodeThreadId(threadId)) body.threadId = threadId;
	if (!caching) body.promptCache = "off";
	return body;
}

/** Lowercase hex of `words` random 32-bit words, filled as the client's tracer fills its ids. */
function randomHex(words: number): string {
	const hex = Array.from({ length: words }, () =>
		Math.floor(Math.random() * 0x100000000)
			.toString(16)
			.padStart(8, "0"),
	).join("");
	return /^0+$/.test(hex) ? `${hex.slice(0, -1)}1` : hex; // an all-zero id ends in 1, as the tracer corrects it
}

/** The headers of one generate request; caller headers may add to them but never replace the key. */
export function commandCodeHeaders(apiKey: string, sessionId: string, extra?: Record<string, string>): Headers {
	const defaults = { ...extra };
	prepareCommandCodeDefaults("command-code-generate", COMMAND_CODE_BASE_URL, defaults);
	const headers = new Headers(defaults);
	headers.set("Content-Type", "application/json");
	headers.set("User-Agent", "cli");
	headers.set("Authorization", `Bearer ${apiKey}`);
	headers.set("x-command-code-version", COMMAND_CODE_CLIENT_VERSION);
	headers.set("x-cli-environment", "production");
	// The client sends the project folder's name here; pi sends its own name instead.
	headers.set("x-project-slug", "pi");
	headers.set("x-taste-learning", "false");
	// This transport consumes model events and has no separate sponsored reply surface.
	headers.set("x-cli-reply-ads", "none");
	headers.set("x-session-id", sessionId);
	// The client names its surface (cli, rpc, acp) and traces each generate request; a caller's value stands.
	if (!headers.has("x-cli-surface")) headers.set("x-cli-surface", "cli");
	if (!headers.has("traceparent")) headers.set("traceparent", `00-${randomHex(4)}-${randomHex(2)}-01`);
	return headers;
}
