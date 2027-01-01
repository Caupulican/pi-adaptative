/**
 * Command Code's generate route: one streamed post per model turn, answered as newline-delimited JSON events.
 *
 * A turn is complete only when a `finish` event arrives: a stream that ends without one was cut short. A turn the
 * service paused (`pause_turn`) continues by posting the same request again, as the service's own client does. A
 * call the service ran itself is not the caller's to run and stays out of the message. A kind the adapter does not
 * read is not dropped in silence: a turn that saw one says which kinds and how many, once, on its message.
 */

import { calculateCost } from "../models.ts";
import type { AssistantMessage, Context, Model, SimpleStreamOptions, StreamFunction, StreamOptions } from "../types.ts";
import { appendAssistantMessageDiagnostic, singleLinePreview } from "../utils/diagnostics.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { parseStreamingJsonState } from "../utils/json-parse.ts";
import { dropNullOptionals } from "../utils/nullable-optionals.ts";
import { retryProviderRequest } from "../utils/provider-retry.ts";
import { createToolNameMap, type ToolNameMap } from "../utils/tool-names.ts";
import { uuidv7 } from "../utils/uuid.ts";
import { asRecord, isRecord } from "../utils/value-guards.ts";
import { readBoundedResponseText } from "./account-request.ts";
import {
	buildCommandCodeRequest,
	COMMAND_CODE_GENERATE_ROUTE,
	commandCodeHeaders,
	sendsNullForUnset,
} from "./command-code-request.ts";
import { resolveCommandCodeSessionId } from "./command-code-session.ts";
import { readLineEvents } from "./line-events.ts";
import {
	applyProviderPayloadHook,
	beginAssistantResponseStream,
	buildClampedSimpleOptions,
	completeAssistantStream,
	createAssistantMessage,
	createProviderRetryOptions,
	executeWithAuthRecovery,
	markProviderTransportPreWire,
	prepareProviderWireSend,
	propagateProviderTransportGuard,
	resolveCacheRetention,
	SequentialContent,
	terminateAssistantStreamWithError,
} from "./provider-runtime.ts";

export interface CommandCodeOptions extends StreamOptions {
	/** The effort sent as `reasoning_effort`. Left out, the model's own default applies. */
	reasoningEffort?: string;
	/** The conversation's pinned `YYYY-MM-DD` date sent as `config.date`; unset pins the first turn's date per `sessionId`. */
	sessionDate?: string;
}

/** How many times the service's client continues a turn the service paused. */
const MAX_PAUSE_CONTINUATIONS = 5;
/** One event line: a tool call arrives whole, so a line can hold a file's worth of arguments. */
const MAX_EVENT_CHARS = 16 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_ERROR_TEXT_CHARS = 500;
const REFUSAL_FINISH_REASONS = new Set(["refusal", "content_filter", "content-filter"]);
/** Failures the service reports with no status that another try cannot change. */
const TERMINAL_ERROR_MARKERS = ["premium_credits_exhausted", "model_not_in_plan", "insufficient credits"];
/** The usage windows a plan has, as the service names them in `error.rateLimit.window`. */
const USAGE_WINDOWS = new Set(["fiveHour", "weekly", "daily"]);
/** The service's words for a used-up usage window, for a refusal that names no window. */
const USAGE_WINDOW_WORDS = /usage limit for your plan/i;
/** The time a used-up window opens again, as the service writes it in the refusal's message. */
const USAGE_WINDOW_RESET_WORDS = /resets at (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/i;
/** How many kinds a turn's report names; kinds past it are only counted. */
const MAX_REPORTED_UNREAD_KINDS = 20;
/** Bounds one kind's key in a report, because a kind is the service's own string and its length is not. */
const MAX_UNREAD_KIND_CHARS = 60;
/** The diagnostic type a turn reports its unread kinds under. */
const UNREAD_EVENTS_DIAGNOSTIC_TYPE = "command_code_unread_events";
/** Counts the distinct kinds a report left out, so the key can never be taken for a service kind. */
const UNREAD_KINDS_OVER_LIMIT = "kinds-over-limit";
/** The key an event that names no usable kind is counted under, so no event of a turn goes unreported. */
const UNTYPED_EVENT_KIND = "(no type)";
const TRUNCATED_TOOL_INPUT_MESSAGE =
	"Tool call arguments were truncated before complete JSON was received. Retry the tool call with complete JSON arguments.";

type ServiceEvent = Record<string, unknown> & { type: string };

/** A refused or failed request, in the shape the shared retry policy reads. */
class CommandCodeError extends Error {
	readonly status?: number;
	readonly headers?: Headers;
	/** The service's own word on trying again, when it gave one, and how many seconds it said to wait. */
	readonly error?: { availability: { retryable: boolean; retry_after?: number } };
	constructor(
		message: string,
		detail: {
			status?: number;
			headers?: Headers;
			retryable?: boolean;
			retryAfterSeconds?: number;
			cause?: unknown;
		} = {},
	) {
		super(message, detail.cause === undefined ? undefined : { cause: detail.cause });
		this.name = "CommandCodeError";
		this.status = detail.status;
		this.headers = detail.headers;
		const { retryable, retryAfterSeconds: retry_after } = detail;
		if (retryable !== undefined) {
			this.error = { availability: { retryable, ...(retry_after === undefined ? {} : { retry_after }) } };
		}
	}
}

/** Both HTTP and stream failures may carry a status followed by JSON or just a plain message. */
function errorDetail(text: string): { status?: number; message: string; body?: Record<string, unknown> } {
	const at = text.indexOf("{");
	let parsed: unknown;
	if (at >= 0) {
		try {
			parsed = JSON.parse(text.slice(at));
		} catch {
			// Plain provider messages may contain braces.
		}
	}
	const error = asRecord(asRecord(parsed)?.error);
	if (!error || typeof error.message !== "string") return { message: singleLinePreview(text, MAX_ERROR_TEXT_CHARS) };
	const prefix = text.slice(0, at).trim();
	return {
		...(/^\d{3}$/.test(prefix) ? { status: Number(prefix) } : {}),
		message: singleLinePreview(
			typeof error.type === "string" ? `${error.type}: ${error.message}` : error.message,
			MAX_ERROR_TEXT_CHARS,
		),
		body: error,
	};
}

/**
 * A usage window of the plan that is used up. The service refuses with status 429 (or the code `RATE_LIMITED`), names
 * the window in `error.rateLimit.window` or in words, and says when the window opens again: `rateLimit.reset` in epoch
 * seconds, or an ISO time after "resets at" in the message. Every try before that time is refused the same way, so the
 * failure tells the shared retry policy not to retry and, when the time is stated, how many seconds remain. Undefined
 * for every other refusal: an ordinary rate limit stays the policy's to retry.
 */
function usedUpUsageWindow(
	body: Record<string, unknown> | undefined,
	message: string,
	nowMs: number,
): { retryable: false; retryAfterSeconds?: number } | undefined {
	const limit = asRecord(body?.rateLimit);
	const named = typeof limit?.window === "string" && USAGE_WINDOWS.has(limit.window);
	if (!named && !USAGE_WINDOW_WORDS.test(message)) return undefined;
	const opensAt =
		typeof limit?.reset === "number" && Number.isFinite(limit.reset)
			? limit.reset * 1000
			: Date.parse(USAGE_WINDOW_RESET_WORDS.exec(message)?.[1] ?? "");
	const waitMs = opensAt - nowMs;
	return {
		retryable: false,
		...(Number.isFinite(waitMs) && waitMs > 0 ? { retryAfterSeconds: Math.ceil(waitMs / 1000) } : {}),
	};
}

async function httpFailure(response: Response): Promise<CommandCodeError> {
	const raw = ((await readBoundedResponseText(response, MAX_ERROR_BODY_BYTES).catch(() => "")) ?? "").trim();
	const { message: detail, body } = errorDetail(raw);
	return new CommandCodeError(`Command Code request failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`, {
		status: response.status,
		headers: response.headers,
		...(response.status === 429 ? usedUpUsageWindow(body, detail, Date.now()) : {}),
	});
}

/** The failure an `error` event reports, before or in the middle of an answer. */
function streamFailure(event: ServiceEvent): CommandCodeError {
	const reported = asRecord(event.error);
	const rawText = typeof event.error === "string" && event.error ? event.error : reported?.message;
	const text = typeof rawText === "string" && rawText ? rawText : "Stream error";
	const { message, body, status: embeddedStatus } = errorDetail(text);
	const status = embeddedStatus ?? (typeof reported?.statusCode === "number" ? reported.statusCode : undefined);
	// A used-up usage window is final whatever else the event says: no flag of the event makes another try succeed.
	const usedUp =
		status === 429 || reported?.code === "RATE_LIMITED"
			? usedUpUsageWindow(body ?? reported, message, Date.now())
			: undefined;
	if (usedUp) return new CommandCodeError(`Command Code reported an error: ${message}`, { status, ...usedUp });
	const lower = message.toLowerCase();
	// With a status the shared policy decides by it; with none, only the service's flag and its terminal failures do.
	const retryable =
		reported?.isRetryable === true
			? true
			: status === undefined &&
					(reported?.isRetryable === false || TERMINAL_ERROR_MARKERS.some((marker) => lower.includes(marker)))
				? false
				: undefined;
	return new CommandCodeError(`Command Code reported an error: ${message}`, { status, retryable });
}

async function postGenerate(
	model: Model<"command-code-generate">,
	headers: Headers,
	body: string,
	signal: AbortSignal | undefined,
	timeoutMs?: number,
): Promise<Response> {
	signal?.throwIfAborted();
	const timeoutController = timeoutMs && timeoutMs > 0 ? new AbortController() : undefined;
	// The timer ends at headers, but fetch must still receive caller cancellation while reading the body.
	const requestSignal =
		timeoutController && signal
			? AbortSignal.any([signal, timeoutController.signal])
			: (timeoutController?.signal ?? signal);
	const timeoutError = () => new CommandCodeError(`Command Code timed out after ${timeoutMs}ms`, { retryable: true });
	const timer = timeoutController ? setTimeout(() => timeoutController.abort(timeoutError()), timeoutMs) : undefined;
	try {
		let response: Response;
		try {
			const url = `${model.baseUrl.replace(/\/+$/, "")}${COMMAND_CODE_GENERATE_ROUTE}`;
			// The key goes to the service's own host only.
			response = await fetch(url, {
				method: "POST",
				redirect: "error",
				headers,
				body,
				signal: requestSignal,
			});
		} catch (error) {
			signal?.throwIfAborted();
			if (timeoutController?.signal.aborted) throw timeoutController.signal.reason;
			throw new CommandCodeError("Command Code could not be reached", { retryable: true, cause: error });
		}
		if (!response.ok) throw await httpFailure(response);
		if (!response.body) {
			const { status, headers: resHeaders } = response;
			throw new CommandCodeError("Command Code answered with no stream", {
				retryable: true,
				status,
				headers: resHeaders,
			});
		}
		return response;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/** One event line: skipped if non-JSON/non-object; untyped event objects report under one fixed key. */
function parseEventLine(line: string): ServiceEvent | undefined {
	const text = line.trim();
	if (!text) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isRecord(value)) return undefined;
	return typeof value.type === "string" && value.type
		? (value as ServiceEvent)
		: { ...value, type: UNTYPED_EVENT_KIND };
}

function readEvents(response: Response, signal: AbortSignal | undefined): AsyncGenerator<ServiceEvent> {
	return readLineEvents(response.body!, MAX_EVENT_CHARS, parseEventLine, {
		readError(cause) {
			signal?.throwIfAborted();
			return new CommandCodeError("Command Code's stream broke mid-answer", { retryable: true, cause });
		},
	});
}

function tokenCount(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** What a tool input was read as: its arguments, and why it could not be read as arguments when it could not. */
interface ToolInput {
	arguments: Record<string, unknown>;
	errorMessage?: string;
}

const SHAPE_NAMES: Partial<Record<string, string>> = { string: "text", number: "a number", boolean: "a boolean" };
/** A few words naming the shape of a value, never its content. */
function describeShape(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return `a list of ${value.length} ${value.length === 1 ? "item" : "items"}`;
	return SHAPE_NAMES[typeof value] ?? typeof value;
}

/** An object, or the object alone in a list: the two shapes that hold arguments. */
function argumentsOf(value: unknown): Record<string, unknown> | undefined {
	if (isRecord(value)) return value;
	if (Array.isArray(value) && value.length === 1 && isRecord(value[0])) return value[0];
	return undefined;
}

/** Reads a tool input as an object, a 1-item object list, JSON of either, or nothing. */
function readToolInput(raw: unknown): ToolInput {
	if (raw === undefined || raw === null) return { arguments: {} };
	let value = raw;
	if (typeof raw === "string") {
		const parsed = parseStreamingJsonState<object>(raw);
		if (!parsed.complete) return { arguments: {}, errorMessage: TRUNCATED_TOOL_INPUT_MESSAGE };
		value = parsed.value;
	}
	const found = argumentsOf(value);
	if (found) return { arguments: found };
	return {
		arguments: {},
		errorMessage: `Tool call arguments must be a JSON object, but ${describeShape(value)} was received. Retry the tool call with a JSON object of arguments.`,
	};
}

/**
 * Counts the event kinds a turn reads nothing from, across all of its posts. Kinds and counts only, no content: the
 * report exists so a finished run can say which kinds it did not read.
 */
class UnreadEventKinds {
	private readonly counts = new Map<string, number>();
	add(kind: string): void {
		const key = kind.length <= MAX_UNREAD_KIND_CHARS ? kind : `${kind.slice(0, MAX_UNREAD_KIND_CHARS - 1)}…`;
		this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
	}

	/** The kinds seen most often, busiest first; undefined when the turn read every kind it saw. */
	details(): Record<string, number> | undefined {
		if (this.counts.size === 0) return undefined;
		const ordered = [...this.counts].sort(([leftKind, leftCount], [rightKind, rightCount]) =>
			rightCount === leftCount ? (leftKind < rightKind ? -1 : leftKind > rightKind ? 1 : 0) : rightCount - leftCount,
		);
		const named = ordered.slice(0, MAX_REPORTED_UNREAD_KINDS);
		const details: Record<string, number> = Object.fromEntries(named);
		if (ordered.length > named.length) details[UNREAD_KINDS_OVER_LIMIT] = ordered.length - named.length;
		return details;
	}
}

interface PendingToolInput {
	id: string;
	toolName: string;
	providerExecuted: boolean;
	chunks: string[];
	chars: number;
}

function toolInputEventId(event: ServiceEvent): string | undefined {
	if (typeof event.id === "string" && event.id) return event.id;
	return typeof event.toolCallId === "string" && event.toolCallId ? event.toolCallId : undefined;
}

function isLengthFinish(finish: ServiceEvent): boolean {
	for (const candidate of [finish.finishReason, finish.rawFinishReason]) {
		if (typeof candidate !== "string") continue;
		if (["length", "max_tokens", "max_output_tokens"].includes(candidate.trim().toLowerCase())) return true;
	}
	return false;
}

/** One model turn being assembled from the service's events, over one or more posts. */
class CommandCodeTurn {
	private readonly model: Model<"command-code-generate">;
	private readonly output: AssistantMessage;
	private readonly blocks: SequentialContent;
	private readonly toolNameMap: ToolNameMap;
	/** The tools' own schemas by provider tool name. */
	private readonly toolSchemas: ReadonlyMap<string, object>;
	/** Kinds this turn read nothing from, counted across every post. */
	private readonly unreadKinds = new UnreadEventKinds();
	constructor(
		model: Model<"command-code-generate">,
		output: AssistantMessage,
		stream: AssistantMessageEventStream,
		toolNameMap: ToolNameMap,
		toolSchemas: ReadonlyMap<string, object>,
	) {
		this.model = model;
		this.output = output;
		this.blocks = new SequentialContent(stream, output);
		this.toolNameMap = toolNameMap;
		this.toolSchemas = toolSchemas;
	}

	/** Reads one post's answer; returns the service's own finish reason. */
	async readLeg(response: Response, signal: AbortSignal | undefined): Promise<string | undefined> {
		let finish: ServiceEvent | undefined;
		let aborted = false;
		let cacheWriteSeen: number | undefined;
		const pendingToolInputs = new Map<string, PendingToolInput>();
		for await (const event of readEvents(response, signal)) {
			// Command Code multiplexes a separate presentation channel over the same stream.
			if (event.id === "sponsored") continue;
			switch (event.type) {
				case "text-delta":
					if (typeof event.text === "string" && event.text) this.blocks.append("text", event.text);
					break;
				case "reasoning-start":
				case "reasoning-end":
					this.blocks.close();
					break;
				case "reasoning-delta":
					if (typeof event.text === "string" && event.text) this.blocks.append("thinking", event.text);
					break;
				case "tool-input-start": {
					this.blocks.close();
					const id = toolInputEventId(event);
					if (id) {
						pendingToolInputs.set(id, {
							id,
							toolName: typeof event.toolName === "string" ? event.toolName : "",
							providerExecuted: event.providerExecuted === true,
							chunks: [],
							chars: 0,
						});
					}
					break;
				}
				case "tool-input-delta": {
					const id = toolInputEventId(event);
					const pending = id ? pendingToolInputs.get(id) : undefined;
					const rawDelta = typeof event.delta === "string" ? event.delta : event.inputTextDelta;
					if (pending && typeof rawDelta === "string" && rawDelta && pending.chars < MAX_EVENT_CHARS) {
						const slice = rawDelta.slice(0, MAX_EVENT_CHARS - pending.chars);
						pending.chunks.push(slice);
						pending.chars += slice.length;
					}
					break;
				}
				case "tool-input-end":
					break;
				case "tool-call": {
					this.blocks.close();
					const id = toolInputEventId(event);
					if (id) pendingToolInputs.delete(id);
					if (event.providerExecuted !== true) this.toolCall(event);
					break;
				}
				case "tool-result":
					// The result of a call the service ran itself.
					this.blocks.close();
					break;
				case "cache-write-tokens":
					cacheWriteSeen = tokenCount(event.cacheWriteTokens) || cacheWriteSeen;
					break;
				case "finish":
					finish = event;
					break;
				case "abort":
					aborted = true;
					break;
				case "error":
					throw streamFailure(event);
				default:
					// No kind is ignored on purpose today: every kind the switch does not name is worth reporting.
					this.unreadKinds.add(event.type);
			}
		}
		this.blocks.close();
		if (!finish) {
			signal?.throwIfAborted();
			throw new CommandCodeError(
				aborted
					? "Command Code aborted the answer before it finished"
					: "Command Code's stream ended before the answer finished",
				{ retryable: true },
			);
		}
		if (isLengthFinish(finish)) {
			for (const pending of pendingToolInputs.values()) {
				if (pending.providerExecuted) continue;
				const raw = pending.chunks.join("");
				const input = raw.trim()
					? readToolInput(raw)
					: { arguments: {}, errorMessage: TRUNCATED_TOOL_INPUT_MESSAGE };
				const out = input.errorMessage ? input : { arguments: {}, errorMessage: TRUNCATED_TOOL_INPUT_MESSAGE };
				this.emitToolCall(pending.id, pending.toolName, out);
			}
		}
		return this.finishLeg(finish, cacheWriteSeen);
	}

	/**
	 * Appends the one diagnostic that names the kinds the turn read nothing from. Called wherever the turn ends, so a
	 * finished, failed and aborted turn all say the same thing, and a turn says it once.
	 */
	reportUnreadEventKinds(): void {
		if (this.output.diagnostics?.some((entry) => entry.type === UNREAD_EVENTS_DIAGNOSTIC_TYPE)) return;
		const details = this.unreadKinds.details();
		if (!details) return;
		appendAssistantMessageDiagnostic(this.output, {
			type: UNREAD_EVENTS_DIAGNOSTIC_TYPE,
			timestamp: Date.now(),
			details,
		});
	}
	private toolCall(event: ServiceEvent): void {
		const input = readToolInput(event.input ?? event.args);
		const providerToolName = typeof event.toolName === "string" ? event.toolName : "";
		const schema = providerToolName ? this.toolSchemas.get(providerToolName) : undefined;
		// An OpenAI-family model was asked to send null for a parameter it leaves unset; the caller never sees those.
		if (sendsNullForUnset(this.model) && schema) input.arguments = dropNullOptionals(input.arguments, schema);
		this.emitToolCall(toolInputEventId(event), providerToolName, input);
	}
	private emitToolCall(id: string | undefined, providerToolName: string, input: ToolInput): void {
		this.blocks.toolCall({
			type: "toolCall",
			id: id || `call_${uuidv7()}`,
			name: this.toolNameMap.toOriginalName(providerToolName),
			arguments: input.arguments,
			...(input.errorMessage ? { errorMessage: input.errorMessage } : {}),
		});
	}
	private finishLeg(finish: ServiceEvent, cacheWriteSeen: number | undefined): string | undefined {
		const reason = typeof finish.finishReason === "string" ? finish.finishReason : undefined;
		const raw = typeof finish.rawFinishReason === "string" ? finish.rawFinishReason : reason;
		const reported = asRecord(finish.totalUsage) ?? {};
		const details = asRecord(reported.inputTokenDetails) ?? {};
		const cacheRead = tokenCount(details.cacheReadTokens);
		const cacheWrite = tokenCount(details.cacheWriteTokens) || (cacheWriteSeen ?? 0);
		const usage = this.output.usage;
		// The service counts cached tokens inside its input total; a paused turn's posts add up.
		usage.input += Math.max(0, tokenCount(reported.inputTokens) - cacheRead - cacheWrite);
		usage.output += tokenCount(reported.outputTokens);
		usage.cacheRead += cacheRead;
		usage.cacheWrite += cacheWrite;
		usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
		calculateCost(this.model, usage);
		for (const value of [reason, raw]) {
			if (value !== undefined && REFUSAL_FINISH_REASONS.has(value.trim().toLowerCase())) {
				throw new CommandCodeError(`Command Code finish reason: ${value}`, { retryable: false });
			}
		}
		const lengthCutoff = isLengthFinish(finish);
		if (this.output.content.some((block) => block.type === "toolCall") && !lengthCutoff) {
			this.output.stopReason = "toolUse";
		} else {
			this.output.stopReason = lengthCutoff ? "length" : reason === "tool-calls" ? "toolUse" : "stop";
		}
		return raw;
	}
}

export const streamCommandCode: StreamFunction<"command-code-generate", CommandCodeOptions> = (
	model: Model<"command-code-generate">,
	context: Context,
	options?: CommandCodeOptions,
): AssistantMessageEventStream => {
	markProviderTransportPreWire(options);
	const stream = new AssistantMessageEventStream();
	(async () => {
		const output = createAssistantMessage(model);
		let turn: CommandCodeTurn | undefined;
		try {
			const apiKey = options?.apiKey;
			if (!apiKey) throw new Error("No Command Code key. Sign in with /login or set COMMAND_CODE_API_KEY.");
			const toolNameMap = createToolNameMap(context.tools ?? []);
			const sessionId = await resolveCommandCodeSessionId(options?.sessionId);
			// The native transport is session-scoped. Each worker owns its own conversation thread.
			const threadId = options?.transportSessionId?.trim()
				? await resolveCommandCodeSessionId(options.transportSessionId)
				: sessionId;
			const payload = await applyProviderPayloadHook(
				buildCommandCodeRequest(model, context, toolNameMap, {
					maxTokens: options?.maxTokens,
					temperature: options?.temperature,
					reasoningEffort: options?.reasoningEffort,
					cacheRetention: resolveCacheRetention(options?.cacheRetention),
					sessionId,
					threadId,
					sessionDate: options?.sessionDate,
				}),
				model,
				options?.onPayload,
			);
			if (payload?.threadId !== threadId)
				throw new Error("Command Code payload hook changed the conversation thread");
			const body = JSON.stringify(payload);
			const retryOptions = createProviderRetryOptions(options);
			const buildHeaders = (key: string) =>
				commandCodeHeaders(key, sessionId, { ...model.headers, ...options?.headers });
			let headers = buildHeaders(apiKey);
			const schemas = new Map((context.tools ?? []).map((t) => [toolNameMap.toProviderName(t.name), t.parameters]));
			turn = new CommandCodeTurn(model, output, stream, toolNameMap, schemas);
			let started = false;
			for (let post = 0; ; post++) {
				const noStreamRetry = () =>
					post > 0 || output.content.length > 0 || output.usage.totalTokens > 0 || options?.signal?.aborted;
				const result = await executeWithAuthRecovery("command-code", options, async (replacementKey) => {
					if (replacementKey) headers = buildHeaders(replacementKey);
					let unretryable: { error: unknown } | undefined;
					const finishReason = await retryProviderRequest(async () => {
						prepareProviderWireSend(options);
						const response = await postGenerate(model, headers, body, options?.signal, options?.timeoutMs);
						if (!started) {
							started = true;
							await beginAssistantResponseStream(stream, output, response, model, options?.onResponse);
						}
						try {
							return await turn!.readLeg(response, options?.signal);
						} catch (error) {
							if (noStreamRetry()) {
								unretryable = { error };
								return undefined;
							}
							throw error;
						}
					}, retryOptions);
					return { finishReason, unretryable };
				});
				if (result.unretryable) throw result.unretryable.error;
				if (result.finishReason !== "pause_turn" || post >= MAX_PAUSE_CONTINUATIONS) break;
			}
			turn.reportUnreadEventKinds();
			completeAssistantStream(stream, output, options?.signal);
		} catch (error) {
			turn?.reportUnreadEventKinds();
			terminateAssistantStreamWithError(stream, output, options?.signal, error, { requestOptions: options });
		}
	})();
	return stream;
};

export const streamSimpleCommandCode: StreamFunction<"command-code-generate", SimpleStreamOptions> = (
	model: Model<"command-code-generate">,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	const { base, clampedReasoning } = buildClampedSimpleOptions(model, options);
	// A model with no effort control takes none; one with it takes the level's own name unless the catalog maps it.
	const reasoningEffort =
		model.reasoning && clampedReasoning
			? (model.thinkingLevelMap?.[clampedReasoning] ?? clampedReasoning)
			: undefined;
	return streamCommandCode(
		model,
		context,
		propagateProviderTransportGuard(options, {
			...base,
			maxTokens: base.maxTokens ?? (reasoningEffort && reasoningEffort !== "off" ? model.maxTokens : undefined),
			reasoningEffort,
		} satisfies CommandCodeOptions),
	);
};
