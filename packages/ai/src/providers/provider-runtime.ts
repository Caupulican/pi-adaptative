import { acceptsReadOnlyProviderInput } from "../history-work.ts";
import { clampThinkingLevel, retiredDaybreakModelError } from "../model-capabilities.ts";
import {
	assertProviderTransportAuthorized,
	isProviderRequestGuardError,
	markProviderTransportPreWire,
	markProviderTransportWireSent,
	noteRecoveredProviderApiKey,
	probeProviderTransportAuthorityRefusal,
	propagateProviderTransportGuard,
	unwrapProviderRequestGuardError,
	wasProviderTransportWireSent,
} from "../provider-request-guard.ts";

export {
	assertProviderTransportAuthorized,
	markProviderTransportPreWire,
	propagateProviderTransportGuard,
	unwrapProviderRequestGuardError,
};

import type {
	Api,
	AssistantMessage,
	CacheRetention,
	ImagesOptions,
	Model,
	ProviderResponse,
	SimpleStreamOptions,
	StreamOptions,
	TextContent,
	ThinkingContent,
	ToolCall,
} from "../types.ts";
import { createEmptyUsage } from "../usage.ts";
import { appendAssistantMessageDiagnostic } from "../utils/diagnostics.ts";
import { normalizeProviderError } from "../utils/error-body.ts";
import type { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { headersToRecord } from "../utils/headers.ts";
import {
	appendProviderRetryDirective,
	type ProviderRetryOptions,
	type ProviderRetryTelemetry,
	retryProviderRequest,
} from "../utils/provider-retry.ts";
import { isNonNullObject, isRecord } from "../utils/value-guards.ts";
import { buildBaseOptions } from "./simple-options.ts";

export class RequestAuthorityRefusedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RequestAuthorityRefusedError";
	}
}

type ProviderRetrySource = Pick<StreamOptions | ImagesOptions, "signal" | "maxRetries" | "maxRetryDelayMs"> & {
	onRetry?: (telemetry: ProviderRetryTelemetry) => void;
	telemetry?: (telemetry: ProviderRetryTelemetry) => void;
};
type AssistantMessageOverrides = Partial<Pick<AssistantMessage, "stopReason" | "errorMessage">>;
type StreamingScratchField = "index" | "partialArgs" | "partialJson" | "streamIndex";

const committedSuccessfulParses = new WeakSet<AssistantMessage>();
const MAX_CACHE_POLICY_SCAN_BLOCKS = 2048;

function isSuccessfulStopReason(stopReason: AssistantMessage["stopReason"]) {
	return stopReason !== "aborted" && stopReason !== "error";
}

/** Mark a fully parsed assistant message so a later iterator abort cannot rewrite it. */
export function commitSuccessfulAssistantParse(output: AssistantMessage): boolean {
	if (!isSuccessfulStopReason(output.stopReason)) return false;
	committedSuccessfulParses.add(output);
	return true;
}

export function createAssistantMessage<TApi extends Api>(
	model: Model<TApi>,
	overrides: AssistantMessageOverrides = {},
): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: createEmptyUsage(),
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

export function requireProviderApiKey(provider: string, apiKey: string | undefined): string {
	if (!apiKey) throw new Error(`No API key for provider: ${provider}`);
	return apiKey;
}

export function buildClampedSimpleOptions<TApi extends Api>(
	model: Model<TApi>,
	options: SimpleStreamOptions | undefined,
	defaultReasoning?: SimpleStreamOptions["reasoning"],
): {
	base: StreamOptions;
	clampedReasoning: ReturnType<typeof clampThinkingLevel> | undefined;
} {
	const apiKey = requireProviderApiKey(model.provider, options?.apiKey);
	const reasoning = options?.reasoning ?? (defaultReasoning === "persistent" ? undefined : defaultReasoning);
	return {
		base: buildBaseOptions(model, options, apiKey),
		clampedReasoning: reasoning ? clampThinkingLevel(model, reasoning) : undefined,
	};
}

export function resolveCacheRetention(cacheRetention?: CacheRetention): CacheRetention {
	if (cacheRetention) return cacheRetention;
	if (typeof process !== "undefined" && process.env.PI_CACHE_RETENTION === "long") return "long";
	return "short";
}

export function getAnthropicCacheControl(
	cacheRetention: CacheRetention | undefined,
	compat: { cacheControlFormat?: string; supportsLongCacheRetention: boolean },
) {
	if (compat.cacheControlFormat !== "anthropic") return undefined;
	const retention = resolveCacheRetention(cacheRetention);
	if (retention === "none") return undefined;
	return {
		type: "ephemeral" as const,
		...(retention === "long" && compat.supportsLongCacheRetention ? { ttl: "1h" as const } : {}),
	};
}

/** Only tool declarations may still share immutable schema nodes in a mutable request.
 * Leave history, transport signals and other SDK options alone. */
function detachPayloadTools(payload: unknown): void {
	if (!isRecord(payload)) return;
	const detach = (owner: unknown) => {
		if (isRecord(owner) && Array.isArray(owner.tools)) owner.tools = structuredClone(owner.tools);
	};
	detach(payload);
	detach(payload.config);
	detach(payload.params);
	detach(payload.toolConfig);
	// Responses Lite preambles and replayed tool searches hold declarations inside the input.
	if (Array.isArray(payload.input)) for (const item of payload.input) detach(item);
}

export async function applyProviderPayloadHook<TPayload, TModel extends Pick<Model<Api>, "api" | "provider" | "id">>(
	payload: TPayload,
	model: TModel,
	hook?: (payload: unknown, model: TModel) => unknown | undefined | Promise<unknown | undefined>,
	capture?: ProviderCachePolicyCapture,
): Promise<TPayload> {
	if (!acceptsReadOnlyProviderInput(hook)) detachPayloadTools(payload);
	const provider = model.provider;
	const replacement = await hook?.(payload, model);
	const selected = replacement === undefined ? payload : (replacement as TPayload);
	if (isRecord(selected) && typeof selected.model === "string") {
		const retired = retiredDaybreakModelError(provider, selected.model);
		if (retired) throw new Error(retired);
	}
	if (capture) recordProviderCachePolicy(capture.message, model, selected, capture);
	return selected;
}

/** Pi owns retries. Snapshot the SDK timeout, signal and retry budget together before the first send. */
export function prepareSdkRequest(
	options: StreamOptions | ImagesOptions | undefined,
	defaults?: Pick<StreamOptions, "timeoutMs" | "maxRetries">,
) {
	const timeout = options?.timeoutMs ?? defaults?.timeoutMs;
	const request = {
		...(options?.signal ? { signal: options.signal } : {}),
		...(timeout !== undefined ? { timeout } : {}),
		maxRetries: 0 as const,
	};
	const retry = createProviderRetryOptions(options, defaults?.maxRetries);
	return async <T>(
		send: (options: typeof request & { headers?: Record<string, string> }) => Promise<T>,
		headers?: Promise<Record<string, string>>,
	) => {
		const scoped = headers ? { ...request, headers: await headers } : request;
		return retryProviderRequest(() => send(scoped), retry);
	};
}

export function createProviderRetryOptions(
	options: ProviderRetrySource | undefined,
	defaultMaxRetries?: number,
): ProviderRetryOptions {
	return {
		maxRetries: options?.maxRetries ?? defaultMaxRetries,
		maxRetryDelayMs: options?.maxRetryDelayMs,
		signal: options?.signal,
		...(options?.onRetry ? { onRetry: options.onRetry } : {}),
		...(options?.telemetry ? { telemetry: options.telemetry } : {}),
	};
}

export async function beginAssistantResponseStream<TModel>(
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	response: { status: number; headers: Headers },
	model: TModel,
	onResponse?: (response: ProviderResponse, model: TModel) => void | Promise<void>,
): Promise<void> {
	await onResponse?.({ status: response.status, headers: headersToRecord(response.headers) }, model);
	stream.push({ type: "start", partial: output });
}

/**
 * Push the successful terminal event for a fully parsed assistant message.
 *
 * A late abort on `signal` must not discard that message: mid-stream abort is
 * the transport's job and is already converted by {@link terminateAssistantStreamWithError}.
 * Checking the signal here is a TOCTOU that drops completed-only / fast responses.
 */
export function completeAssistantStream(
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	_signal?: AbortSignal,
): void {
	if (!isSuccessfulStopReason(output.stopReason)) {
		throw new Error("An unknown error occurred");
	}
	stream.push({ type: "done", reason: output.stopReason, message: output });
	stream.end();
}

export function prepareProviderWireSend(options: StreamOptions | undefined, onWireSend?: () => void): void {
	options?.signal?.throwIfAborted();
	assertProviderTransportAuthorized(options);
	markProviderTransportWireSent(options);
	onWireSend?.();
}

export function wrapProviderWireFetch(options: StreamOptions | undefined, baseFetch?: typeof fetch): typeof fetch {
	const targetFetch = baseFetch ?? globalThis.fetch;
	return (input, init) => {
		const requestSignal =
			init && "signal" in init && init.signal !== undefined
				? init.signal
				: typeof Request !== "undefined" && input instanceof Request
					? input.signal
					: undefined;
		requestSignal?.throwIfAborted();
		prepareProviderWireSend(options);
		return targetFetch(input, init);
	};
}

const HTTP_HEADER_NAME = /^[\^_`a-zA-Z\-0-9!#$%&'*+.|~]+$/;
const INVALID_HTTP_HEADER_VALUE = /[^\t\x20-\x7e\x80-\xff]/;
const HTTP2_CONNECTION_HEADERS = new Set([
	"connection",
	"upgrade",
	"keep-alive",
	"proxy-connection",
	"transfer-encoding",
	"http2-settings",
]);
const HTTP2_SINGLETON_HEADERS = new Set([
	"access-control-allow-credentials",
	"access-control-max-age",
	"access-control-request-method",
	"age",
	"authorization",
	"content-encoding",
	"content-language",
	"content-length",
	"content-location",
	"content-md5",
	"content-range",
	"content-type",
	"date",
	"dnt",
	"etag",
	"expires",
	"from",
	"host",
	"if-match",
	"if-modified-since",
	"if-none-match",
	"if-range",
	"if-unmodified-since",
	"last-modified",
	"location",
	"max-forwards",
	"proxy-authorization",
	"range",
	"referer",
	"retry-after",
	"tk",
	"upgrade-insecure-requests",
	"user-agent",
	"x-content-type-options",
]);

function assertValidHttpHeaders(headers: unknown, isHttp2: boolean): void {
	if (!isNonNullObject(headers)) return;
	const seenSingletons = isHttp2 ? new Set<string>() : undefined;
	for (const [name, rawValue] of Object.entries(headers)) {
		if (!HTTP_HEADER_NAME.test(name)) {
			throw new TypeError(`Header name must be a valid HTTP token [${name}]`);
		}
		const lowerName = isHttp2 ? name.toLowerCase() : undefined;
		if (lowerName !== undefined && HTTP2_CONNECTION_HEADERS.has(lowerName)) {
			throw new TypeError(`Connection-specific header [${name}] is forbidden in HTTP/2`);
		}
		const values = Array.isArray(rawValue) ? rawValue : [rawValue];
		const definedTexts: string[] = [];
		for (const item of values) {
			if (item === undefined) continue;
			const text =
				typeof item === "string"
					? item
					: typeof item === "number" || typeof item === "boolean"
						? String(item)
						: undefined;
			if (text === undefined || INVALID_HTTP_HEADER_VALUE.test(text)) {
				throw new TypeError(`Invalid character in header content ["${name}"]`);
			}
			if (lowerName === "te" && text !== "trailers") {
				throw new TypeError(`Invalid HTTP/2 TE header value ["${text}"]`);
			}
			definedTexts.push(text);
		}
		if (lowerName !== undefined && HTTP2_SINGLETON_HEADERS.has(lowerName) && definedTexts.length > 0) {
			if (seenSingletons!.has(lowerName) || definedTexts.length > 1) {
				throw new TypeError(`Header "${name}" cannot appear more than once in HTTP/2`);
			}
			seenSingletons!.add(lowerName);
		}
	}
}

interface SmithyHandlerConfig {
	httpAgent?: unknown;
	httpAgentProvider?: () => Promise<unknown>;
	disableConcurrentStreams?: boolean;
	maxConcurrentStreams?: number;
	nodeHttp2ConnectOptions?: unknown;
}

interface SmithyHandlerTarget {
	config?: SmithyHandlerConfig | null;
	configProvider?: Promise<SmithyHandlerConfig> | null;
	connectionManager?: {
		setDisableConcurrentStreams?: (value: boolean) => void;
		setMaxConcurrentStreams?: (value: number) => void;
		setNodeHttp2ConnectOptions?: (value: unknown) => void;
	};
	handle: (request: { protocol?: string }, handlerOptions?: { abortSignal?: AbortSignal }) => Promise<unknown>;
}

export function wrapSmithyWireSendHandler<THandler extends object>(
	handler: THandler,
	options: StreamOptions | undefined,
): THandler {
	const raw = handler as Partial<SmithyHandlerTarget>;
	if (typeof raw.handle !== "function") return handler;
	return new Proxy(handler, {
		get(target, prop) {
			if (prop === "handle") {
				return async (request: { protocol?: string }, handlerOptions?: { abortSignal?: AbortSignal }) => {
					handlerOptions?.abortSignal?.throwIfAborted();
					assertProviderTransportAuthorized(options);
					const smithy = target as unknown as SmithyHandlerTarget;
					if (smithy.config == null && smithy.configProvider != null) {
						const resolved = await smithy.configProvider;
						if (smithy.connectionManager) {
							smithy.connectionManager.setDisableConcurrentStreams?.(resolved.disableConcurrentStreams ?? false);
							if (resolved.maxConcurrentStreams) {
								smithy.connectionManager.setMaxConcurrentStreams?.(resolved.maxConcurrentStreams);
							}
							if (resolved.nodeHttp2ConnectOptions) {
								smithy.connectionManager.setNodeHttp2ConnectOptions?.(resolved.nodeHttp2ConnectOptions);
							}
						}
						if (
							request?.protocol !== "https:" &&
							!resolved.httpAgent &&
							typeof resolved.httpAgentProvider === "function"
						) {
							resolved.httpAgent = await resolved.httpAgentProvider();
						}
						smithy.config = resolved;
					} else if (
						smithy.config &&
						request?.protocol !== "https:" &&
						!smithy.config.httpAgent &&
						typeof smithy.config.httpAgentProvider === "function"
					) {
						smithy.config.httpAgent = await smithy.config.httpAgentProvider();
					}
					handlerOptions?.abortSignal?.throwIfAborted();
					if (isNonNullObject(request) && "headers" in request) {
						assertValidHttpHeaders(request.headers, Boolean(smithy.connectionManager));
					}
					prepareProviderWireSend(options);
					return smithy.handle.call(target, request, handlerOptions);
				};
			}
			const value = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

const SDK_HOOK_NAMES = ["prepareOptions", "buildRequest", "prepareRequest"] as const;

export function wrapSdkClientWireFetch<TClient extends object>(
	client: TClient,
	options: StreamOptions | undefined,
): { readonly client: TClient; readonly wrapped: boolean } {
	const sdk = client as TClient & {
		fetch?: typeof fetch;
		withOptions?: (overrides: { fetch: typeof fetch }) => TClient;
	};
	if (typeof sdk.withOptions !== "function") return { client, wrapped: false };
	const baseFetch = typeof sdk.fetch === "function" ? sdk.fetch : undefined;
	const wrappedClient = sdk.withOptions({ fetch: wrapProviderWireFetch(options, baseFetch) });
	for (const hook of SDK_HOOK_NAMES) {
		const descriptor = Object.getOwnPropertyDescriptor(client, hook);
		if (descriptor) Object.defineProperty(wrappedClient, hook, descriptor);
	}
	return { client: wrappedClient, wrapped: true };
}

export function terminateAssistantStreamWithError(
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	signal: AbortSignal | undefined,
	error: unknown,
	options: {
		formatError?: (error: unknown) => string;
		scratchFields?: readonly StreamingScratchField[];
		requestOptions?: StreamOptions;
	} = {},
): void {
	if (options.scratchFields) {
		for (const block of output.content) {
			const scratchBlock = block as typeof block & Partial<Record<StreamingScratchField, unknown>>;
			for (const field of options.scratchFields) delete scratchBlock[field];
		}
	}
	if (committedSuccessfulParses.has(output) && isSuccessfulStopReason(output.stopReason)) {
		completeAssistantStream(stream, output);
		return;
	}
	const wireSent = wasProviderTransportWireSent(options.requestOptions);
	const refusal = wireSent
		? undefined
		: error instanceof RequestAuthorityRefusedError
			? error
			: signal?.aborted === true
				? probeProviderTransportAuthorityRefusal(options.requestOptions)
				: undefined;
	const aborted = signal?.aborted === true || error instanceof RequestAuthorityRefusedError || refusal !== undefined;
	output.stopReason = aborted ? "aborted" : "error";
	const formattedError = options.formatError
		? options.formatError(error)
		: error instanceof Error
			? error.message
			: String(error);
	output.errorMessage = refusal
		? refusal.message
		: aborted
			? formattedError
			: appendProviderRetryDirective(formattedError, error);
	if (refusal) appendAssistantMessageDiagnostic(output, { type: "authority_refused", timestamp: Date.now() });
	stream.push({ type: "error", reason: output.stopReason, error: output });
	stream.end();
}

export function appendTextOrThinkingDelta(
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	block: TextContent | ThinkingContent,
	contentIndex: number,
	delta: string,
): void {
	if (block.type === "text") block.text += delta;
	else block.thinking += delta;
	stream.push({ type: `${block.type}_delta`, contentIndex, delta, partial: output });
}

/** Call after provider-specific finalization (including parsing tool input and clearing scratch fields). */
export function finishContentBlock(
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	block: AssistantMessage["content"][number],
	contentIndex: number,
): void {
	if (block.type === "toolCall") {
		stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
	} else {
		const content = block.type === "text" ? block.text : block.thinking;
		stream.push({ type: `${block.type}_end`, contentIndex, content, partial: output });
	}
}

/** For protocols with at most one open text or thinking block, always at the end of the message. */
export class SequentialContent {
	private readonly stream: AssistantMessageEventStream;
	private readonly output: AssistantMessage;
	private open?: TextContent | ThinkingContent;

	constructor(stream: AssistantMessageEventStream, output: AssistantMessage) {
		this.stream = stream;
		this.output = output;
	}

	append(kind: "text" | "thinking", delta: string, signedPart?: Pick<ToolCall, "thoughtSignature">): void {
		const { stream, output } = this;
		if (this.open?.type !== kind) {
			this.close();
			this.open = kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" };
			if (signedPart && this.open.type === "thinking") this.open.thinkingSignature = undefined;
			output.content.push(this.open);
			stream.push({ type: `${kind}_start`, contentIndex: output.content.length - 1, partial: output });
		}
		if (signedPart) {
			// The signature can arrive on any fragment. Keep the last non-empty one on this block alone.
			const incoming = signedPart.thoughtSignature;
			const signature = typeof incoming === "string" && incoming ? incoming : undefined;
			if (this.open.type === "text") this.open.textSignature = signature ?? this.open.textSignature;
			else this.open.thinkingSignature = signature ?? this.open.thinkingSignature;
		}
		appendTextOrThinkingDelta(stream, output, this.open, output.content.length - 1, delta);
	}

	close(): void {
		if (!this.open) return;
		finishContentBlock(this.stream, this.output, this.open, this.output.content.length - 1);
		this.open = undefined;
	}

	toolCall(toolCall: ToolCall): void {
		const { stream, output } = this;
		const contentIndex = output.content.push(toolCall) - 1;
		stream.push({ type: "toolcall_start", contentIndex, partial: output });
		stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(toolCall.arguments), partial: output });
		finishContentBlock(stream, output, toolCall, contentIndex);
	}
}

export function mapCappedOpenAIEffort(level: SimpleStreamOptions["reasoning"]) {
	if (level === "off" || level === "persistent") return undefined;
	return level === "ultra" ? "max" : level;
}

export async function executeWithAuthRecovery<T>(
	providerId: string,
	options: StreamOptions | undefined,
	operation: (replacementKey?: string) => Promise<T>,
	behavior?: { readonly preserveTransportWireState?: boolean },
): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		if (isProviderRequestGuardError(error)) throw unwrapProviderRequestGuardError(error) ?? error;
		const status = normalizeProviderError(error).status;
		if (status === 401 && options?.onAuthRejection) {
			if (
				!behavior?.preserveTransportWireState &&
				!(isNonNullObject(error) && "preInferenceDiscovery" in error && error.preInferenceDiscovery === true)
			) {
				markProviderTransportWireSent(options);
			}
			const replacementKey = await options.onAuthRejection({
				providerId,
				status: 401,
				attempt: 1,
			});
			if (replacementKey) {
				noteRecoveredProviderApiKey(options, replacementKey);
				return await operation(replacementKey);
			}
		}
		throw error;
	}
}

export interface ProviderCachePolicyCapture {
	message: AssistantMessage;
	accountScope?: string;
	cacheControlFormat: "anthropic" | "openai" | "unknown";
	supportsLongCacheRetention?: boolean;
}

export function recordProviderCachePolicy(
	message: AssistantMessage,
	model: Pick<Model<Api>, "api" | "provider" | "id">,
	payload: unknown,
	capture: Omit<ProviderCachePolicyCapture, "message">,
): void {
	try {
		const policy = providerCachePolicyFromPayload(model, payload, capture) ?? {
			kind: "unknown",
			wirePolicy: "invalid-selected-payload",
		};
		appendAssistantMessageDiagnostic(message, {
			type: "provider_cache_policy",
			timestamp: Date.now(),
			details: {
				api: model.api,
				provider: model.provider,
				modelId: model.id,
				...(capture.accountScope !== undefined ? { accountScope: capture.accountScope } : {}),
				...policy,
			},
		});
	} catch {}
}

export function providerCachePolicyFromPayload(
	model: Pick<Model<Api>, "api" | "provider" | "id">,
	body: unknown,
	capture: Pick<ProviderCachePolicyCapture, "cacheControlFormat" | "supportsLongCacheRetention">,
): { kind: "fixed" | "automatic" | "disabled" | "unknown"; wirePolicy: string; ttlMs?: number } | undefined {
	if (!isNonNullObject(body)) return;
	if (body.model !== undefined && body.model !== model.id) return;
	const controls = new Set<string>();
	let scanned = 0;
	let overflow = false;
	let hasBreakpoint = false;
	const collect = (value: unknown): void => {
		if (++scanned > MAX_CACHE_POLICY_SCAN_BLOCKS) {
			overflow = true;
			return;
		}
		if (!isNonNullObject(value)) return;
		if (value.prompt_cache_breakpoint !== undefined) hasBreakpoint = true;
		const control = value.cache_control;
		if (control === undefined) return;
		if (!isNonNullObject(control)) {
			controls.add("invalid");
			return;
		}
		const { type, ttl } = control;
		controls.add(
			type !== "ephemeral"
				? "invalid"
				: ttl === undefined
					? "default"
					: ttl === "5m" || ttl === "1h"
						? ttl
						: "unsupported",
		);
	};
	collect(body);
	scan: for (const key of ["system", "tools", "messages", "input"]) {
		const values = body[key];
		if (!Array.isArray(values)) continue;
		for (const value of values) {
			if (overflow) break scan;
			collect(value);
			if (isNonNullObject(value) && Array.isArray(value.content))
				for (const block of value.content) {
					if (overflow) break scan;
					collect(block);
				}
		}
	}
	const retention = body.prompt_cache_retention;
	const retentionTag =
		retention === undefined ? "unset" : retention === "24h" || retention === "in_memory" ? retention : "unsupported";
	const options = body.prompt_cache_options;
	let optionTag = "unset";
	let optionsKind: "automatic" | "disabled" | "unknown" = "unknown";
	if (isRecord(options)) {
		const ttl =
			options.ttl === undefined
				? "unset"
				: options.ttl === "30m" || options.ttl === "12h"
					? options.ttl
					: "unsupported";
		const breakpoints =
			options.breakpoints === undefined || (Array.isArray(options.breakpoints) && options.breakpoints.length === 0)
				? "empty"
				: "unsupported";
		const valid = Object.keys(options).every((key) => ["mode", "ttl", "breakpoints"].includes(key));
		optionTag = JSON.stringify([
			options.mode === "implicit" || options.mode === "explicit" ? options.mode : "unsupported",
			ttl,
			breakpoints,
			valid,
		]);
		if (valid && breakpoints === "empty" && ttl !== "unsupported")
			optionsKind = options.mode === "explicit" ? "disabled" : options.mode === "implicit" ? "automatic" : "unknown";
	} else if (options !== undefined) optionTag = "invalid";
	if (overflow) controls.add("overflow");
	const format = capture.cacheControlFormat;
	const wirePolicy = JSON.stringify([
		format,
		[...controls].sort(),
		retentionTag,
		optionTag,
		typeof body.prompt_cache_key === "string",
		hasBreakpoint,
	]);
	if (controls.size) {
		const ttl = new Set(
			[...controls].map((value) =>
				value === "5m" || value === "default"
					? 300_000
					: value === "1h" && capture.supportsLongCacheRetention === true
						? 3_600_000
						: undefined,
			),
		);
		const known = format === "anthropic" && !hasBreakpoint && ttl.size === 1 && !ttl.has(undefined);
		return { kind: known ? "fixed" : "unknown", wirePolicy, ...(known ? { ttlMs: [...ttl][0] } : {}) };
	}
	if (format === "openai")
		return {
			kind: hasBreakpoint
				? "unknown"
				: options !== undefined
					? optionsKind
					: retentionTag === "unsupported"
						? "unknown"
						: "automatic",
			wirePolicy,
		};
	return { kind: format === "anthropic" ? "disabled" : "unknown", wirePolicy };
}
