/**
 * Proxy stream function for apps that route LLM calls through a server.
 * The server manages auth and proxies requests to LLM providers.
 */

// Internal import for JSON parsing utility
import { AssistantMessageEventStream } from "@caupulican/pi-ai/event-stream";
import { parseStreamingJson } from "@caupulican/pi-ai/json-parse";
import { StreamingLineDecoder } from "@caupulican/pi-ai/streaming-lines";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	Model,
	SimpleStreamOptions,
	StopReason,
	TextContent,
	ThinkingContent,
	ToolCall,
} from "@caupulican/pi-ai/types";
import { createEmptyUsage } from "@caupulican/pi-ai/usage";
import { GeometricStreamingProjector, StreamingTextBuffer } from "./utils/streaming-content.ts";

const textBuffers = new WeakMap<TextContent | ThinkingContent, StreamingTextBuffer>();
const toolArgumentProjectors = new WeakMap<ToolCall, GeometricStreamingProjector<Record<string, unknown>>>();

/**
 * Proxy event types - server sends these with partial field stripped to reduce bandwidth.
 */
export type ProxyAssistantMessageEvent =
	| { type: "start" }
	| { type: "text_start"; contentIndex: number }
	| { type: "text_delta"; contentIndex: number; delta: string }
	| { type: "text_end"; contentIndex: number; contentSignature?: string }
	| { type: "thinking_start"; contentIndex: number }
	| { type: "thinking_delta"; contentIndex: number; delta: string }
	| { type: "thinking_end"; contentIndex: number; contentSignature?: string }
	| { type: "toolcall_start"; contentIndex: number; id: string; toolName: string }
	| { type: "toolcall_delta"; contentIndex: number; delta: string }
	| { type: "toolcall_end"; contentIndex: number }
	| {
			type: "done";
			reason: Extract<StopReason, "stop" | "length" | "toolUse">;
			usage: AssistantMessage["usage"];
	  }
	| {
			type: "error";
			reason: Extract<StopReason, "aborted" | "error">;
			errorMessage?: string;
			usage: AssistantMessage["usage"];
	  };

type ProxySerializableStreamOptions = Pick<
	SimpleStreamOptions,
	| "temperature"
	| "maxTokens"
	| "interactionMode"
	| "reasoning"
	| "cacheRetention"
	| "sessionId"
	| "promptCacheKey"
	| "transportSessionId"
	| "headers"
	| "metadata"
	| "transport"
	| "thinkingBudgets"
	| "maxRetryDelayMs"
>;

export interface ProxyStreamOptions extends ProxySerializableStreamOptions {
	/** Local abort signal for the proxy request */
	signal?: AbortSignal;
	/** Auth token for the proxy server */
	authToken: string;
	/** Proxy server URL (e.g., "https://genai.example.com") */
	proxyUrl: string;
}

/**
 * Stream function that proxies through a server instead of calling LLM providers directly.
 * The server strips the partial field from delta events to reduce bandwidth.
 * We reconstruct the partial message client-side.
 *
 * Use this as the `streamFn` option when creating an Agent that needs to go through a proxy.
 *
 * @example
 * ```typescript
 * const agent = new Agent({
 *   streamFn: (model, context, options) =>
 *     streamProxy(model, context, {
 *       ...options,
 *       authToken: await getAuthToken(),
 *       proxyUrl: "https://genai.example.com",
 *     }),
 * });
 * ```
 */
function buildProxyRequestOptions(options: ProxyStreamOptions): ProxySerializableStreamOptions {
	return {
		temperature: options.temperature,
		maxTokens: options.maxTokens,
		interactionMode: options.interactionMode,
		reasoning: options.reasoning,
		cacheRetention: options.cacheRetention,
		sessionId: options.sessionId,
		promptCacheKey: options.promptCacheKey,
		transportSessionId: options.transportSessionId,
		headers: options.headers,
		metadata: options.metadata,
		transport: options.transport,
		thinkingBudgets: options.thinkingBudgets,
		maxRetryDelayMs: options.maxRetryDelayMs,
	};
}

export function streamProxy(
	model: Model<Api>,
	context: Context,
	options: ProxyStreamOptions,
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();

	(async () => {
		// Initialize the partial message that we'll build up from events
		const partial: AssistantMessage = {
			role: "assistant",
			stopReason: "stop",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: createEmptyUsage(),
			timestamp: Date.now(),
		};

		let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
		let terminalPushed = false;
		const pushProxyLine = (line: string) => {
			if (!line.startsWith("data: ")) return;
			const data = line.slice(6).trim();
			if (!data) return;
			const proxyEvent = JSON.parse(data) as ProxyAssistantMessageEvent;
			const event = processProxyEvent(proxyEvent, partial);
			if (!event) return;
			if (event.type === "done" || event.type === "error") terminalPushed = true;
			stream.push(event);
		};

		const abortHandler = () => {
			if (reader) {
				reader.cancel("Request aborted by user").catch(() => {});
			}
		};

		options.signal?.addEventListener("abort", abortHandler);

		try {
			const response = await fetch(`${options.proxyUrl}/api/stream`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${options.authToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					model,
					context,
					options: buildProxyRequestOptions(options),
				}),
				signal: options.signal,
			});

			if (!response.ok) {
				let errorMessage = `Proxy error: ${response.status} ${response.statusText}`;
				try {
					const errorData = (await response.json()) as { error?: string };
					if (errorData.error) {
						errorMessage = `Proxy error: ${errorData.error}`;
					}
				} catch {
					// Couldn't parse error response
				}
				throw new Error(errorMessage);
			}

			reader = response.body!.getReader();
			const decoder = new TextDecoder();
			const lines = new StreamingLineDecoder(64 * 1024 * 1024);

			for (;;) {
				const chunk = await reader.read();
				if (!chunk.done && options.signal?.aborted) throw new Error("Request aborted by user");
				for (const line of lines.pushBytes(decoder, chunk)) pushProxyLine(line);
				if (chunk.done) break;
			}

			if (options.signal?.aborted) throw new Error("Request aborted by user");
			if (!terminalPushed) throw new Error("stream ended before terminal event");
		} catch (error) {
			if (!options.signal?.aborted) void reader?.cancel().catch(() => {});
			const errorMessage = error instanceof Error ? error.message : String(error);
			const reason = options.signal?.aborted ? "aborted" : "error";
			finalizeStreamingContent(partial);
			partial.stopReason = reason;
			partial.errorMessage = errorMessage;
			stream.push({
				type: "error",
				reason,
				error: partial,
			});
		} finally {
			stream.end();
			options.signal?.removeEventListener("abort", abortHandler);
			reader?.releaseLock();
		}
	})();

	return stream;
}

/**
 * Process a proxy event and update the partial message.
 */
function processProxyEvent(
	proxyEvent: ProxyAssistantMessageEvent,
	partial: AssistantMessage,
): AssistantMessageEvent | undefined {
	switch (proxyEvent.type) {
		case "start":
			return { type: "start", partial };

		case "text_start":
		case "thinking_start": {
			const { type, contentIndex } = proxyEvent;
			partial.content[contentIndex] = createStreamingTextContent(type === "text_start" ? "text" : "thinking");
			return { type, contentIndex, partial };
		}

		case "text_delta":
		case "thinking_delta":
		case "text_end":
		case "thinking_end": {
			const { type, contentIndex } = proxyEvent;
			const expected = type === "text_delta" || type === "text_end" ? "text" : "thinking";
			const content = partial.content[contentIndex];
			if (content?.type !== expected) throw new Error(`Received ${type} for non-${expected} content`);
			if (type === "text_delta" || type === "thinking_delta") {
				textBuffers.get(content)?.append(proxyEvent.delta);
				return { type, contentIndex, delta: proxyEvent.delta, partial };
			}
			finalizeStreamingText(content);
			if (content.type === "text") content.textSignature = proxyEvent.contentSignature;
			else content.thinkingSignature = proxyEvent.contentSignature;
			return { type, contentIndex, content: content.type === "text" ? content.text : content.thinking, partial };
		}

		case "toolcall_start": {
			const toolCall: ToolCall = {
				type: "toolCall",
				id: proxyEvent.id,
				name: proxyEvent.toolName,
				arguments: {},
			};
			toolArgumentProjectors.set(
				toolCall,
				new GeometricStreamingProjector((text) => parseStreamingJson<Record<string, unknown>>(text)),
			);
			partial.content[proxyEvent.contentIndex] = toolCall;
			return { type: "toolcall_start", contentIndex: proxyEvent.contentIndex, partial };
		}

		case "toolcall_delta": {
			const content = partial.content[proxyEvent.contentIndex];
			if (content?.type === "toolCall") {
				const projected = toolArgumentProjectors.get(content)?.append(proxyEvent.delta);
				if (projected) content.arguments = projected;
				partial.content[proxyEvent.contentIndex] = { ...content }; // Trigger reactivity
				const projectedContent = partial.content[proxyEvent.contentIndex];
				if (projectedContent.type === "toolCall") {
					const projector = toolArgumentProjectors.get(content);
					if (projector) toolArgumentProjectors.set(projectedContent, projector);
				}
				return {
					type: "toolcall_delta",
					contentIndex: proxyEvent.contentIndex,
					delta: proxyEvent.delta,
					partial,
				};
			}
			throw new Error("Received toolcall_delta for non-toolCall content");
		}

		case "toolcall_end": {
			const content = partial.content[proxyEvent.contentIndex];
			if (content?.type === "toolCall") {
				content.arguments = toolArgumentProjectors.get(content)?.finish() ?? content.arguments;
				toolArgumentProjectors.delete(content);
				return {
					type: "toolcall_end",
					contentIndex: proxyEvent.contentIndex,
					toolCall: content,
					partial,
				};
			}
			return undefined;
		}

		case "done":
			finalizeStreamingContent(partial);
			partial.stopReason = proxyEvent.reason;
			partial.usage = proxyEvent.usage;
			return { type: "done", reason: proxyEvent.reason, message: partial };

		case "error":
			finalizeStreamingContent(partial);
			partial.stopReason = proxyEvent.reason;
			partial.errorMessage = proxyEvent.errorMessage;
			partial.usage = proxyEvent.usage;
			return { type: "error", reason: proxyEvent.reason, error: partial };

		default: {
			const _exhaustiveCheck: never = proxyEvent;
			console.warn(`Unhandled proxy event type: ${(proxyEvent as { type?: unknown }).type}`);
			return undefined;
		}
	}
}

function createStreamingTextContent(type: "text" | "thinking"): TextContent | ThinkingContent {
	const buffer = new StreamingTextBuffer();
	const content =
		type === "text" ? ({ type, text: "" } satisfies TextContent) : ({ type, thinking: "" } satisfies ThinkingContent);
	Object.defineProperty(content, type, {
		configurable: true,
		enumerable: true,
		get: () => buffer.materialize(),
	});
	textBuffers.set(content, buffer);
	return content;
}

function finalizeStreamingText(content: TextContent | ThinkingContent): void {
	const buffer = textBuffers.get(content);
	if (!buffer) return;
	Object.defineProperty(content, content.type, {
		configurable: true,
		enumerable: true,
		value: buffer.materialize(),
		writable: true,
	});
	textBuffers.delete(content);
}

function finalizeStreamingContent(message: AssistantMessage): void {
	for (const content of message.content) {
		if (content.type === "text" || content.type === "thinking") {
			finalizeStreamingText(content);
		} else {
			content.arguments = toolArgumentProjectors.get(content)?.finish() ?? content.arguments;
			toolArgumentProjectors.delete(content);
		}
	}
}
