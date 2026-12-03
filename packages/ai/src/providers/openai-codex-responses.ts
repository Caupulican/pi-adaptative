import type * as NodeOs from "node:os";
import type {
	Tool as OpenAITool,
	ResponseInput,
	ResponseInputItem,
	ResponseStreamEvent,
} from "openai/resources/responses/responses.js";
import { canReuseProviderInput, providerInputPrefix, providerMessagePrefix } from "../history-work.ts";

// NEVER convert to top-level runtime imports - breaks browser/Vite builds
let _os: typeof NodeOs | null = null;

type DynamicImport = (specifier: string) => Promise<unknown>;

const dynamicImport: DynamicImport = (specifier) => import(specifier);
const NODE_OS_SPECIFIER = "node:" + "os";

if (typeof process !== "undefined" && (process.versions?.node || process.versions?.bun)) {
	dynamicImport(NODE_OS_SPECIFIER).then((m) => {
		_os = m as typeof NodeOs;
	});
}

import { isModelServiceTierAdvertised } from "../model-capabilities.ts";
import { registerSessionResourceCleanup } from "../session-resources.ts";
import {
	measureToolSchemaDisclosureRequest,
	planToolSchemaDisclosure,
	TOOL_SCHEMA_SEARCH_NAME,
	type ToolSchemaDisclosurePlan,
} from "../tool-schema-disclosure.ts";
import type {
	Api,
	AssistantMessage,
	Context,
	Model,
	ServiceTier,
	SimpleStreamOptions,
	StreamFunction,
	StreamOptions,
} from "../types.ts";
import { abortableSleep } from "../utils/abort-signals.ts";
import {
	appendAssistantMessageDiagnostic,
	createAssistantMessageDiagnostic,
	formatThrownValue,
} from "../utils/diagnostics.ts";
import { formatProviderError, normalizeProviderError } from "../utils/error-body.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { headersToRecord } from "../utils/headers.ts";
import { isQuotaExhaustedMessage } from "../utils/quota-exhaustion.ts";
import { StreamingLineDecoder } from "../utils/streaming-lines.ts";
import { uuidv7 } from "../utils/uuid.ts";
import {
	buildOpenAICodexHeaders,
	DEFAULT_OPENAI_CODEX_BASE_URL,
	requireOpenAICodexAccountId,
} from "./openai-codex-auth.ts";
import { groupCodexResponsesLiteTools, withCodexLitePreamble } from "./openai-codex-lite-input.ts";
import { clampOpenAIPromptCacheKey } from "./openai-prompt-cache.ts";
import {
	applyOpenAIServiceTierPricing,
	buildResponsesInstructions,
	convertResponsesMessages,
	convertResponsesTools,
	createOpenAIResponsesToolNameMap,
	type OpenAIResponsesStreamOptions,
	processResponsesStream,
} from "./openai-responses-shared.ts";
import { buildClampedSimpleOptions } from "./provider-runtime.ts";

// ============================================================================
// Configuration
// ============================================================================

const DEFAULT_MAX_RETRIES = 0;
const BASE_DELAY_MS = 1000;
const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;
const DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS = 15_000;
const CODEX_TOOL_CALL_PROVIDERS = new Set(["openai", "openai-codex", "opencode"]);
const WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE = 1009;
const WEBSOCKET_CONNECTION_LIMIT_ERROR_CODE = "websocket_connection_limit_reached";
const WEBSOCKET_CONNECTION_LIMIT_RETRIES = 1;
const PREVIOUS_RESPONSE_NOT_FOUND_ERROR_CODE = "previous_response_not_found";
const PREVIOUS_RESPONSE_NOT_FOUND_RETRIES = 1;
const OPENAI_INTERNAL_CODEX_RESPONSES_LITE_HEADER = "x-openai-internal-codex-responses-lite";
const WS_RESPONSES_LITE_CLIENT_METADATA_KEY = "ws_request_header_x_openai_internal_codex_responses_lite";
const MAX_CODEX_EVENT_FRAME_SIZE = 8 * 1024 * 1024;
const MAX_CODEX_SSE_FRAME_LINES = 1024;
const MAX_PENDING_WEBSOCKET_FRAMES = 256;
const MAX_PENDING_WEBSOCKET_BYTES = 3 * MAX_CODEX_EVENT_FRAME_SIZE;

function assertSuccessfulTerminalResponse(output: AssistantMessage): void {
	if (output.stopReason === "error" || output.stopReason === "aborted") {
		throw new Error(output.errorMessage || `OpenAI Codex response ended with stop reason ${output.stopReason}`);
	}
}

const CODEX_RESPONSE_STATUSES = new Set<CodexResponseStatus>([
	"completed",
	"incomplete",
	"failed",
	"cancelled",
	"queued",
	"in_progress",
]);

// ============================================================================
// Types
// ============================================================================

export interface OpenAICodexResponsesOptions extends StreamOptions {
	reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
	reasoningSummary?: "auto" | "concise" | "detailed" | "off" | "on" | null;
	textVerbosity?: "low" | "medium" | "high";
	toolChoice?: "auto" | "none" | "required";
}

type CodexResponseStatus = "completed" | "incomplete" | "failed" | "cancelled" | "queued" | "in_progress";

type CodexRateLimitWindow = {
	resetsAt?: number;
	resetAfterSeconds?: number;
	windowMinutes?: number;
	usedPercent?: number;
};

type CodexRateLimitSnapshot = {
	limitId: string;
	limitName?: string;
	primary?: CodexRateLimitWindow;
	secondary?: CodexRateLimitWindow;
};

type CodexCreditsSnapshot = { hasCredits: boolean; unlimited: boolean; balance?: string };

interface RequestBody {
	model: string;
	store?: boolean;
	stream?: boolean;
	instructions?: string;
	previous_response_id?: string;
	input?: ResponseInput;
	tools?: OpenAITool[];
	tool_choice?: OpenAICodexResponsesOptions["toolChoice"];
	parallel_tool_calls?: boolean;
	temperature?: number;
	reasoning?: { effort?: string; summary?: string; context?: "auto" | "current_turn" | "all_turns" };
	service_tier?: ServiceTier;
	text?: { verbosity?: string };
	include?: string[];
	prompt_cache_key?: string;
	client_metadata?: Record<string, string>;
	access_programs?: { cyber: NonNullable<Model<Api>["openaiCodexAccessProgram"]> };
	[key: string]: unknown;
}

// ============================================================================
// Retry Helpers
// ============================================================================

function isTerminalRateLimitError(errorText: string): boolean {
	return isQuotaExhaustedMessage(errorText);
}

function isRetryableError(status: number, errorText: string): boolean {
	if (status === 429 && isTerminalRateLimitError(errorText)) {
		return false;
	}
	if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
		return true;
	}
	// `slow_down` is the Codex backend's rate-limit code (the Codex CLI retries it as one since 0.156).
	return /rate.?limit|slow_down|overloaded|service.?unavailable|upstream.?connect|connection.?refused/i.test(
		errorText,
	);
}

function getRetryAfterDelayMs(headers: Headers): number | undefined {
	const retryAfterMs = headers.get("retry-after-ms");
	if (retryAfterMs !== null) {
		const millis = Number(retryAfterMs);
		if (Number.isFinite(millis)) {
			return Math.max(0, millis);
		}
	}

	const retryAfter = headers.get("retry-after");
	if (!retryAfter) {
		return undefined;
	}

	const seconds = Number(retryAfter);
	if (Number.isFinite(seconds)) {
		return Math.max(0, seconds * 1000);
	}

	const date = Date.parse(retryAfter);
	if (!Number.isNaN(date)) {
		return Math.max(0, date - Date.now());
	}

	return undefined;
}

class RetryDelayExceededError extends Error {}

class CodexFinalHttpError extends Error {}

function validateRetryDelayMs(delayMs: number, options?: StreamOptions): number {
	const maxRetryDelayMs = options?.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
	if (maxRetryDelayMs > 0 && delayMs > maxRetryDelayMs) {
		throw new RetryDelayExceededError(
			`Server requested ${Math.ceil(delayMs / 1000)}s retry delay (max: ${Math.ceil(maxRetryDelayMs / 1000)}s)`,
		);
	}
	return delayMs;
}

function normalizeTimeoutMs(value: number | undefined): number | undefined {
	if (value === undefined) return undefined;
	if (!Number.isFinite(value) || value < 0) {
		throw new Error(`Invalid timeoutMs: ${String(value)}`);
	}
	return Math.floor(value);
}

function parseHeaderNumber(headers: Headers, name: string): number | undefined {
	const value = headers.get(name);
	if (!value) return undefined;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function parseCodexRateLimitWindow(
	headers: Headers,
	prefix: string,
	windowName: string,
): CodexRateLimitWindow | undefined {
	const window: CodexRateLimitWindow = {};
	const headerPrefix = `${prefix}-${windowName}`;
	const usedPercent = parseHeaderNumber(headers, `${headerPrefix}-used-percent`);
	const windowMinutes = parseHeaderNumber(headers, `${headerPrefix}-window-minutes`);
	const resetsAt = parseHeaderNumber(headers, `${headerPrefix}-reset-at`);
	const resetAfterSeconds = parseHeaderNumber(headers, `${headerPrefix}-reset-after-seconds`);
	if (usedPercent !== undefined) window.usedPercent = usedPercent;
	if (windowMinutes !== undefined) window.windowMinutes = windowMinutes;
	if (resetsAt !== undefined) window.resetsAt = resetsAt;
	if (resetAfterSeconds !== undefined) window.resetAfterSeconds = resetAfterSeconds;
	return Object.keys(window).length > 0 ? window : undefined;
}

function normalizeCodexLimitId(limitId: string): string {
	return limitId.trim().toLowerCase().replace(/-/g, "_");
}

function parseCodexSubscriptionRateLimits(headers: Headers): CodexRateLimitSnapshot[] {
	const limitIds = new Set<string>(["codex"]);
	for (const key of headers.keys()) {
		const match = /^x-(.+)-primary-(?:used-percent|window-minutes|reset-at|reset-after-seconds)$/i.exec(key);
		if (match?.[1]) {
			limitIds.add(normalizeCodexLimitId(match[1]));
		}
	}

	return [...limitIds]
		.sort()
		.map((limitId) => {
			const headerPrefix = `x-${limitId.replace(/_/g, "-")}`;
			const primary = parseCodexRateLimitWindow(headers, headerPrefix, "primary");
			const secondary = parseCodexRateLimitWindow(headers, headerPrefix, "secondary");
			const limitName = headers.get(`${headerPrefix}-limit-name`)?.trim() || undefined;
			return { limitId, limitName, primary, secondary };
		})
		.filter((snapshot) => snapshot.primary || snapshot.secondary || snapshot.limitName);
}

/** Codex's credits beside the windows: usage past a window draws on them. Both flags or nothing. */
function parseCodexCreditsSnapshot(headers: Headers): CodexCreditsSnapshot | undefined {
	const flag = (name: string): boolean | undefined => {
		const raw = headers.get(name)?.trim().toLowerCase();
		return raw === "true" || raw === "1" ? true : raw === "false" || raw === "0" ? false : undefined;
	};
	const hasCredits = flag("x-codex-credits-has-credits");
	const unlimited = flag("x-codex-credits-unlimited");
	if (hasCredits === undefined || unlimited === undefined) return undefined;
	const balance = headers.get("x-codex-credits-balance")?.trim() || undefined;
	return { hasCredits, unlimited, ...(balance ? { balance } : {}) };
}

function appendCodexSubscriptionRateLimitDiagnostics(output: AssistantMessage, headers: Headers): void {
	appendCodexRateLimitDiagnostic(
		output,
		parseCodexSubscriptionRateLimits(headers),
		parseCodexCreditsSnapshot(headers),
	);
}

/** One `openai_codex_subscription_rate_limits` diagnostic, the record the host's limit state reads from either transport. */
function appendCodexRateLimitDiagnostic(
	output: AssistantMessage,
	snapshots: CodexRateLimitSnapshot[],
	credits: CodexCreditsSnapshot | undefined,
): void {
	if (snapshots.length === 0 && !credits) return;
	output.diagnostics = [
		...(output.diagnostics ?? []),
		{
			type: "openai_codex_subscription_rate_limits",
			timestamp: Date.now(),
			details: {
				rollover: "server_reset_at_epoch_seconds",
				unit: "subscription_metered_limit_window",
				rateLimits: snapshots,
				...(credits ? { credits } : {}),
			},
		},
	];
}

function codexEventRateLimitWindow(value: unknown): CodexRateLimitWindow | undefined {
	if (!value || typeof value !== "object") return undefined;
	const raw = value as Record<string, unknown>;
	const window: CodexRateLimitWindow = {};
	if (typeof raw.used_percent === "number") window.usedPercent = raw.used_percent;
	if (typeof raw.window_minutes === "number") window.windowMinutes = raw.window_minutes;
	if (typeof raw.reset_at === "number") window.resetsAt = raw.reset_at;
	return Object.keys(window).length > 0 ? window : undefined;
}

/**
 * The WebSocket carries the subscription windows as `codex.rate_limits` events, where SSE carries them as response
 * headers (the Codex CLI reads both). They are consumed here, never forwarded, and recorded as the same diagnostic.
 */
async function* withCodexRateLimitEvents(
	events: AsyncIterable<Record<string, unknown>>,
	output: AssistantMessage,
): AsyncGenerator<Record<string, unknown>> {
	for await (const event of events) {
		if (event.type !== "codex.rate_limits") {
			yield event;
			continue;
		}
		const details =
			event.rate_limits && typeof event.rate_limits === "object"
				? (event.rate_limits as Record<string, unknown>)
				: {};
		const limitName = [event.metered_limit_name, event.limit_name].find(
			(name) => typeof name === "string" && name.length > 0,
		);
		const primary = codexEventRateLimitWindow(details.primary);
		const secondary = codexEventRateLimitWindow(details.secondary);
		const rawCredits =
			event.credits && typeof event.credits === "object" ? (event.credits as Record<string, unknown>) : undefined;
		const credits: CodexCreditsSnapshot | undefined =
			typeof rawCredits?.has_credits === "boolean" && typeof rawCredits.unlimited === "boolean"
				? {
						hasCredits: rawCredits.has_credits,
						unlimited: rawCredits.unlimited,
						...(typeof rawCredits.balance === "string" && rawCredits.balance.length > 0
							? { balance: rawCredits.balance }
							: {}),
					}
				: undefined;
		const limitId = normalizeCodexLimitId(typeof limitName === "string" ? limitName : "codex");
		appendCodexRateLimitDiagnostic(output, primary || secondary ? [{ limitId, primary, secondary }] : [], credits);
	}
}

/**
 * Observability only — records which transport actually carried this request and whether the
 * WebSocket `previous_response_id` delta continuation engaged, never what was merely configured
 * (`transport: "auto"` resolves silently and tells a caller nothing about what happened). This
 * never influences transport selection; it only reports the decision already made above. Read
 * from `AssistantMessage.diagnostics` — the same channel `provider_transport_failure` already
 * uses for the failure side of this same decision — never a parallel logging path.
 */
function appendProviderTransportDiagnostic(
	output: AssistantMessage,
	details: {
		transport: "websocket" | "sse";
		deltaEngaged: boolean;
		fallbackFromWebsocket?: boolean;
		/** Why the delta did not engage; absent when it did. Names the exact refusal for a live census. */
		deltaSkipReason?: DeltaSkipReason;
	},
): void {
	appendAssistantMessageDiagnostic(output, { type: "provider_transport", timestamp: Date.now(), details });
}

// ============================================================================
// Main Stream Function
// ============================================================================

export const streamOpenAICodexResponses: StreamFunction<"openai-codex-responses", OpenAICodexResponsesOptions> = (
	model: Model<"openai-codex-responses">,
	context: Context,
	options?: OpenAICodexResponsesOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();

	(async () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "openai-codex-responses" as Api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};

		try {
			// A tool reload during the request must not change the definitions returned by its search.
			context = {
				...context,
				tools: context.tools?.map((tool) => ({
					name: tool.name,
					description: tool.description,
					parameters: structuredClone(tool.parameters),
					...(tool.neverDefer === true ? { neverDefer: true } : {}),
				})),
			};
			const apiKey = options?.apiKey;
			if (!apiKey) {
				throw new Error(`No API key for provider: ${model.provider}`);
			}
			const requestStartedAt = Date.now();

			const accountId = requireOpenAICodexAccountId(apiKey);
			const affinityId =
				options?.cacheRetention === "none" ? undefined : clampOpenAIPromptCacheKey(options?.sessionId);
			const cacheSessionId = affinityId && (clampOpenAIPromptCacheKey(options?.transportSessionId) ?? affinityId);
			let body: RequestBody | undefined;
			if (options?.onPayload) {
				body = buildRequestBody(model, context, options, affinityId);
				const nextBody = await options.onPayload(body, model);
				if (nextBody !== undefined) body = nextBody as RequestBody;
			}
			// Host payload hooks remain usable; entitlement, handshake routing and pricing follow
			// the final control fields rather than the pre-hook options.
			const framing = body ?? { model: model.id, service_tier: options?.serviceTier };
			if (
				framing.service_tier === "ultrafast" &&
				(framing.model !== model.id || !isModelServiceTierAdvertised(model, "ultrafast"))
			) {
				throw new Error(`The model catalog does not advertise ultrafast for ${framing.model}.`);
			}
			const effectiveOptions = body ? { ...options, serviceTier: body.service_tier } : options;
			const routingHint = `model=${framing.model}${
				framing.service_tier && framing.service_tier !== "default" ? `;tier=${framing.service_tier}` : ""
			}`;
			const getBody = (): RequestBody => {
				if (!body) body = buildRequestBody(model, context, options, affinityId);
				return body;
			};
			const websocketRequestId = affinityId ?? uuidv7();
			let sseHeaders = buildSSEHeaders(
				model.headers,
				options?.headers,
				options?.credentialHeaders,
				accountId,
				apiKey,
				affinityId,
				model.openaiResponsesLite === true,
				routingHint,
			);
			let websocketHeaders = buildWebSocketHeaders(
				model.headers,
				options?.headers,
				options?.credentialHeaders,
				accountId,
				apiKey,
				websocketRequestId,
				routingHint,
			);
			let bodyJson: string | undefined;
			const serializeBody = (): string => {
				bodyJson ??= JSON.stringify(getBody());
				return bodyJson;
			};
			const idleTimeoutMs = normalizeTimeoutMs(options?.timeoutMs);
			const websocketConnectTimeoutMs = normalizeTimeoutMs(options?.websocketConnectTimeoutMs);
			const transport = options?.transport || "auto";
			let startEmitted = false;
			let authRecoveryAttempt = 0;
			const recoverRejectedCredential = async (): Promise<string | undefined> => {
				if (authRecoveryAttempt !== 0 || !options?.onAuthRejection) return undefined;
				authRecoveryAttempt = 1;
				return options.onAuthRejection({ providerId: model.provider, status: 401, attempt: authRecoveryAttempt });
			};
			const adoptRecoveredCredential = (replacementKey: string): void => {
				const replacementAccountId = requireOpenAICodexAccountId(replacementKey);
				const replacementCredentialHeaders = options?.credentialHeadersFor?.(replacementKey);
				websocketHeaders = buildWebSocketHeaders(
					model.headers,
					options?.headers,
					replacementCredentialHeaders,
					replacementAccountId,
					replacementKey,
					websocketRequestId,
					routingHint,
				);
				sseHeaders = buildSSEHeaders(
					model.headers,
					options?.headers,
					replacementCredentialHeaders,
					replacementAccountId,
					replacementKey,
					affinityId,
					model.openaiResponsesLite === true,
					routingHint,
				);
			};
			const websocketDisabledForSession = transport !== "sse" && isWebSocketSseFallbackActive(cacheSessionId);
			if (websocketDisabledForSession) {
				recordWebSocketSseFallback(cacheSessionId);
			}

			if (transport !== "sse" && !websocketDisabledForSession) {
				let websocketStarted = false;
				let websocketConnectionLimitRetries = 0;
				let missingContinuationRetries = 0;
				let transientRejectionRetries = 0;
				try {
					while (true) {
						websocketStarted = false;
						try {
							await processWebSocketStream(
								resolveCodexWebSocketUrl(model.baseUrl),
								getBody,
								context,
								websocketHeaders,
								output,
								stream,
								model,
								() => {
									websocketStarted = true;
									if (!startEmitted) {
										startEmitted = true;
										stream.push({ type: "start", partial: output });
									}
								},
								idleTimeoutMs,
								websocketConnectTimeoutMs,
								cacheSessionId,
								effectiveOptions,
							);
							break;
						} catch (error) {
							if (isCodexAuthRejection(error)) {
								const replacementKey = await recoverRejectedCredential();
								if (replacementKey) {
									adoptRecoveredCredential(replacementKey);
									continue;
								}
							}
							const missingContinuationCanReplay =
								!options?.signal?.aborted &&
								missingContinuationRetries < PREVIOUS_RESPONSE_NOT_FOUND_RETRIES &&
								isPreviousResponseNotFoundError(error) &&
								output.content.length === 0 &&
								output.usage.totalTokens === 0;
							if (missingContinuationCanReplay) {
								missingContinuationRetries++;
								continue;
							}
							if (
								!websocketStarted &&
								!options?.signal?.aborted &&
								websocketConnectionLimitRetries < WEBSOCKET_CONNECTION_LIMIT_RETRIES &&
								isWebSocketConnectionLimitError(error)
							) {
								websocketConnectionLimitRetries++;
								continue;
							}
							// A transient rejection before any output is retried here, inside the same host
							// retry budget the SSE path honors, with the same backoff: the socket and the
							// continuation are kept across it, so the retry is one delta. Surfacing it as a failed
							// turn cost the model a round trip and the host its slower turn-level recovery for a
							// momentary overload; that recovery still owns whatever survives this budget.
							if (
								!options?.signal?.aborted &&
								transientRejectionRetries < (options?.maxRetries ?? DEFAULT_MAX_RETRIES) &&
								isTransientCodexRejection(error) &&
								output.content.length === 0 &&
								output.usage.totalTokens === 0
							) {
								transientRejectionRetries++;
								await abortableSleep(
									Math.min(
										BASE_DELAY_MS * 2 ** (transientRejectionRetries - 1),
										options?.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS,
									),
									options?.signal,
								);
								continue;
							}
							throw error;
						}
					}

					assertSuccessfulTerminalResponse(output);
					appendToolSearchDiagnostic(output, model, context, requestStartedAt);
					stream.push({
						type: "done",
						reason: output.stopReason as "stop" | "length" | "toolUse",
						message: output,
					});
					stream.end();
					return;
				} catch (error) {
					const aborted = options?.signal?.aborted;
					if (aborted || isCodexResponseRejection(error)) {
						throw error;
					}
					appendAssistantMessageDiagnostic(
						output,
						createAssistantMessageDiagnostic("provider_transport_failure", error, {
							configuredTransport: transport,
							fallbackTransport: websocketStarted ? undefined : "sse",
							eventsEmitted: websocketStarted,
							phase: websocketStarted ? "after_message_stream_start" : "before_message_stream_start",
							requestBytes: new TextEncoder().encode(serializeBody()).byteLength,
						}),
					);
					recordWebSocketFailure(cacheSessionId, error);
					markCodexRouteRetrySse(cacheSessionId);
					if (websocketStarted) {
						throw error;
					}
					recordWebSocketSseFallback(cacheSessionId);
				}
			}

			// Fetch with retry logic for rate limits and transient errors
			let response: Response | undefined;
			let lastError: Error | undefined;
			const maxRetries = options?.maxRetries ?? DEFAULT_MAX_RETRIES;

			for (let attempt = 0; attempt <= maxRetries; ) {
				if (options?.signal?.aborted) {
					throw new Error("Request was aborted");
				}

				try {
					response = await fetch(resolveCodexUrl(model.baseUrl), {
						method: "POST",
						headers: sseHeaders,
						body: serializeBody(),
						signal: options?.signal,
					});
					await options?.onResponse?.(
						{ status: response.status, headers: headersToRecord(response.headers) },
						model,
					);

					if (response.ok) {
						break;
					}

					if (response.status === 401) {
						const replacementKey = await recoverRejectedCredential();
						if (replacementKey) {
							adoptRecoveredCredential(replacementKey);
							continue;
						}
					}

					const errorText = await response.text();
					if (attempt < maxRetries && isRetryableError(response.status, errorText)) {
						const retryAfterDelayMs = getRetryAfterDelayMs(response.headers);
						const delayMs =
							retryAfterDelayMs === undefined
								? BASE_DELAY_MS * 2 ** attempt
								: validateRetryDelayMs(retryAfterDelayMs, options);

						await abortableSleep(delayMs, options?.signal);
						attempt++;
						continue;
					}

					// Parse error for friendly message on final attempt or non-retryable error
					const fakeResponse = new Response(errorText, {
						status: response.status,
						statusText: response.statusText,
					});
					const info = await parseErrorResponse(fakeResponse);
					throw new CodexFinalHttpError(info.friendlyMessage || info.message);
				} catch (error) {
					if (error instanceof CodexFinalHttpError) throw error;
					if (error instanceof Error) {
						if (error.name === "AbortError" || error.message === "Request was aborted") {
							throw new Error("Request was aborted");
						}
					}
					lastError = error instanceof Error ? error : new Error(String(error));
					// Network errors are retryable unless the thrown message is a terminal quota/usage limit.
					if (
						attempt < maxRetries &&
						!(lastError instanceof RetryDelayExceededError) &&
						!isTerminalRateLimitError(lastError.message)
					) {
						const delayMs = BASE_DELAY_MS * 2 ** attempt;
						await abortableSleep(delayMs, options?.signal);
						attempt++;
						continue;
					}
					throw lastError;
				}
			}

			if (!response?.ok) {
				throw lastError ?? new Error("Failed after retries");
			}

			if (!response.body) {
				throw new Error("No response body");
			}

			appendCodexSubscriptionRateLimitDiagnostics(output, response.headers);
			appendProviderTransportDiagnostic(output, {
				transport: "sse",
				deltaEngaged: false,
				fallbackFromWebsocket: transport !== "sse" && !websocketDisabledForSession,
			});
			if (!startEmitted) {
				startEmitted = true;
				stream.push({ type: "start", partial: output });
			}
			await processStream(response, output, stream, model, context, effectiveOptions);
			markSseSuccess(cacheSessionId);

			assertSuccessfulTerminalResponse(output);
			appendToolSearchDiagnostic(output, model, context, requestStartedAt);
			stream.push({ type: "done", reason: output.stopReason as "stop" | "length" | "toolUse", message: output });
			stream.end();
		} catch (error) {
			for (const block of output.content) {
				// partialJson is only a streaming scratch buffer; never persist it.
				delete (block as { partialJson?: string }).partialJson;
			}
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			output.errorMessage = formatProviderError(normalizeProviderError(error));
			if (error instanceof CodexApiError && error.misalignment) {
				// The host offers to continue with the steer, and only once the user has read the explanation.
				output.diagnostics = [
					...(output.diagnostics ?? []),
					{ type: "openai_codex_misalignment", timestamp: Date.now(), details: { ...error.misalignment } },
				];
			}
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
};

export const streamSimpleOpenAICodexResponses: StreamFunction<"openai-codex-responses", SimpleStreamOptions> = (
	model: Model<"openai-codex-responses">,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	const { base, clampedReasoning } = buildClampedSimpleOptions(model, options);
	const reasoningEffort = clampedReasoning === "off" ? "none" : clampedReasoning;

	return streamOpenAICodexResponses(model, context, {
		...base,
		reasoningEffort,
	} satisfies OpenAICodexResponsesOptions);
};

// ============================================================================
// Request Building
// ============================================================================

/**
 * The deferred-schema plan when this model serves client-executed tool search and enough tools are active. Any other
 * plan reaches this adapter already disclosed by the harness (its search tool is an ordinary function) or eager.
 */
function planCodexToolSearch(
	model: Model<"openai-codex-responses">,
	context: Pick<Context, "tools">,
): ToolSchemaDisclosurePlan | undefined {
	if (!context.tools || context.tools.length === 0) return undefined;
	const plan = planToolSchemaDisclosure(model, context.tools);
	return plan.mode === "native" ? plan : undefined;
}

/**
 * Request tools under tool search: the resident tools and the search spec. Deferred tools are left out; a search
 * returns their definitions in a `tool_search_output` item, so this list is the same on every request.
 */
function convertCodexToolSearchTools(
	plan: ToolSchemaDisclosurePlan,
	toolNameMap: ReturnType<typeof createOpenAIResponsesToolNameMap>,
	lite: boolean,
): OpenAITool[] {
	const searchTools: OpenAITool[] = [];
	const functionTools: OpenAITool[] = [];
	for (const tool of plan.tools) {
		if (tool.name === TOOL_SCHEMA_SEARCH_NAME) {
			searchTools.push({
				type: "tool_search",
				execution: "client",
				description: tool.description,
				parameters: tool.parameters,
			});
		} else if (plan.eagerToolNames.has(tool.name)) {
			functionTools.push(...convertResponsesTools([tool], { strict: lite ? false : null, toolNameMap }));
		}
	}
	// Responses Lite carries every function in one namespace, next to the search spec.
	return lite ? [...groupCodexResponsesLiteTools(functionTools), ...searchTools] : [...functionTools, ...searchTools];
}

/** Records what the tool search saved and how it resolved, the same record the Anthropic adapter writes. */
function appendToolSearchDiagnostic(
	output: AssistantMessage,
	model: Model<"openai-codex-responses">,
	context: Context,
	startedAt: number,
): void {
	const plan = planCodexToolSearch(model, context);
	if (!plan) return;
	appendAssistantMessageDiagnostic(output, {
		type: "tool_schema_disclosure",
		timestamp: Date.now(),
		details: {
			provider: model.provider,
			model: model.id,
			...measureToolSchemaDisclosureRequest(plan, context.messages),
			providerResponseMs: Math.max(0, Date.now() - startedAt),
		},
	});
}

function buildRequestBody(
	model: Model<"openai-codex-responses">,
	context: Context,
	options: OpenAICodexResponsesOptions | undefined,
	cacheSessionId: string | undefined,
): RequestBody {
	const lite = model.openaiResponsesLite === true;
	const toolNameMap = createOpenAIResponsesToolNameMap(context.tools ?? []);
	const toolSearch = planCodexToolSearch(model, context);
	const reuse = canReuseProviderInput(context.messages, options?.onPayload);
	const messages = convertResponsesMessages(model, context, CODEX_TOOL_CALL_PROVIDERS, {
		imageDetail: lite ? null : "auto",
		includeMessageType: lite,
		...(reuse ? { reuseAcceptedPrefix: true } : { toolNameMap }),
		toolSearch,
	});
	const configuredInstructions = buildResponsesInstructions(context);
	const instructions = configuredInstructions || "You are a helpful assistant.";
	const convertedTools = toolSearch
		? convertCodexToolSearchTools(toolSearch, toolNameMap, lite)
		: context.tools && context.tools.length > 0
			? convertResponsesTools(context.tools, { strict: lite ? false : null, toolNameMap })
			: [];
	const tools = lite && !toolSearch ? groupCodexResponsesLiteTools(convertedTools) : convertedTools;
	const input: ResponseInput = lite
		? withCodexLitePreamble(messages, [
				{
					type: "additional_tools",
					role: "developer",
					tools,
				} satisfies ResponseInputItem.AdditionalTools,
				...(configuredInstructions
					? [
							{
								type: "message" as const,
								role: "developer" as const,
								content: [{ type: "input_text" as const, text: configuredInstructions }],
							} satisfies ResponseInputItem.Message,
						]
					: []),
			])
		: messages;

	const body: RequestBody = {
		model: model.id,
		store: false,
		stream: true,
		...(lite ? {} : { instructions }),
		input,
		text: { verbosity: options?.textVerbosity || "low" },
		include: ["reasoning.encrypted_content"],
		prompt_cache_key:
			options?.cacheRetention === "none"
				? undefined
				: (clampOpenAIPromptCacheKey(options?.promptCacheKey) ?? cacheSessionId),
		tool_choice: options?.toolChoice ?? "auto",
		parallel_tool_calls: !lite,
		...(model.openaiCodexAccessProgram ? { access_programs: { cyber: model.openaiCodexAccessProgram } } : {}),
	};

	if (options?.temperature !== undefined) {
		body.temperature = options.temperature;
	}

	// "default" is the explicit standard choice, not a tier the backend knows: standard is the absence of the field, as in Codex.
	if (options?.serviceTier !== undefined && options.serviceTier !== "default") {
		body.service_tier = options.serviceTier;
	}

	if (!lite && tools.length > 0) {
		body.tools = tools;
	}

	const requestedEffort = options?.reasoningEffort ?? (lite ? model.defaultThinkingLevel : undefined);
	if (requestedEffort !== undefined) {
		const reasoningDisabled = requestedEffort === "none";
		const effort = reasoningDisabled
			? (model.thinkingLevelMap?.off ?? "none")
			: (model.thinkingLevelMap?.[requestedEffort] ?? requestedEffort);
		if (effort !== null) {
			body.reasoning = {
				effort,
				...(!reasoningDisabled && options?.reasoningSummary !== null
					? { summary: options?.reasoningSummary ?? "auto" }
					: {}),
				...(lite ? { context: options?.reasoningContext ?? "all_turns" } : {}),
			};
		}
	} else if (model.reasoning && model.thinkingLevelMap?.off !== null) {
		// No effort requested: say "off" explicitly. Left unset, the Codex backend applies its own
		// default effort (medium), so a request nobody asked to reason on paid for reasoning anyway.
		// Hand-ported from upstream e86102f18 (#9191).
		body.reasoning = {
			effort: model.thinkingLevelMap?.off ?? "none",
			...(lite ? { context: options?.reasoningContext ?? "all_turns" } : {}),
		};
	}

	return body;
}

function resolveCodexServiceTier(
	responseServiceTier: ServiceTier | undefined,
	requestServiceTier: ServiceTier | undefined,
): ServiceTier | undefined {
	if (
		responseServiceTier === "default" &&
		(requestServiceTier === "flex" || requestServiceTier === "priority" || requestServiceTier === "ultrafast")
	) {
		return requestServiceTier;
	}
	return responseServiceTier ?? requestServiceTier;
}

function resolveCodexUrl(baseUrl?: string): string {
	const raw = baseUrl && baseUrl.trim().length > 0 ? baseUrl : DEFAULT_OPENAI_CODEX_BASE_URL;
	const normalized = raw.replace(/\/+$/, "");
	if (normalized.endsWith("/codex/responses")) return normalized;
	if (normalized.endsWith("/codex")) return `${normalized}/responses`;
	return `${normalized}/codex/responses`;
}

function resolveCodexWebSocketUrl(baseUrl?: string): string {
	const url = new URL(resolveCodexUrl(baseUrl));
	if (url.protocol === "https:") url.protocol = "wss:";
	if (url.protocol === "http:") url.protocol = "ws:";
	return url.toString();
}

// ============================================================================
// Response Processing
// ============================================================================

async function processStream(
	response: Response,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	model: Model<"openai-codex-responses">,
	context: Context,
	options?: OpenAICodexResponsesOptions,
): Promise<void> {
	await processResponsesStream(
		mapCodexEvents(parseSSE(response, options?.signal)),
		output,
		stream,
		model,
		codexResponsesStreamOptions(model, context, createOpenAIResponsesToolNameMap(context.tools ?? []), options),
	);
}

/** The stream-processing options both transports share: tool names, the tool-search snapshot plan and tier pricing. */
function codexResponsesStreamOptions(
	model: Model<"openai-codex-responses">,
	context: Context,
	toolNameMap: ReturnType<typeof createOpenAIResponsesToolNameMap>,
	options: OpenAICodexResponsesOptions | undefined,
): OpenAIResponsesStreamOptions {
	const toolSearch = planCodexToolSearch(model, context);
	return {
		toolNameMap,
		toolSearch: toolSearch ? { plan: toolSearch, strict: model.openaiResponsesLite ? false : null } : undefined,
		serviceTier: options?.serviceTier,
		resolveServiceTier: resolveCodexServiceTier,
		applyServiceTierPricing: (usage, serviceTier) => applyOpenAIServiceTierPricing(usage, serviceTier, model),
	};
}

/**
 * What the Responses API attaches to a misalignment block: an explanation the user must see before
 * a client may offer to continue, and the model-visible instruction to submit if they do.
 */
export interface CodexMisalignmentDetails {
	errorType?: string;
	detailedExplanation?: string;
	steer?: string;
}

class CodexApiError extends Error {
	readonly code?: string;
	readonly payload?: Record<string, unknown>;
	readonly misalignment?: CodexMisalignmentDetails;

	constructor(
		message: string,
		options?: {
			code?: string;
			payload?: Record<string, unknown>;
			cause?: unknown;
			misalignment?: CodexMisalignmentDetails;
		},
	) {
		super(message);
		this.name = "CodexApiError";
		this.code = options?.code;
		this.payload = options?.payload;
		this.cause = options?.cause;
		this.misalignment = options?.misalignment;
	}
}

function parseCodexMisalignment(value: unknown): CodexMisalignmentDetails | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	const text = (field: unknown) => (typeof field === "string" && field.trim() ? field.trim() : undefined);
	const steer =
		record.steer && typeof record.steer === "object"
			? text((record.steer as { message?: unknown }).message)
			: undefined;
	const details = {
		...(text(record.error_type) ? { errorType: text(record.error_type) } : {}),
		...(text(record.detailed_explanation) ? { detailedExplanation: text(record.detailed_explanation) } : {}),
		...(steer ? { steer } : {}),
	};
	return Object.keys(details).length > 0 ? details : undefined;
}

class CodexProtocolError extends Error {
	readonly payload?: unknown;

	constructor(message: string, options?: { payload?: unknown; cause?: unknown }) {
		super(message);
		this.name = "CodexProtocolError";
		this.payload = options?.payload;
		this.cause = options?.cause;
	}
}

function isCodexResponseRejection(error: unknown): boolean {
	return error instanceof CodexApiError;
}

function isWebSocketConnectionLimitError(error: unknown): boolean {
	return error instanceof CodexApiError && error.code === WEBSOCKET_CONNECTION_LIMIT_ERROR_CODE;
}

function isPreviousResponseNotFoundError(error: unknown): boolean {
	return error instanceof CodexApiError && error.code === PREVIOUS_RESPONSE_NOT_FOUND_ERROR_CODE;
}

function isCodexAuthRejection(error: unknown): boolean {
	return error instanceof CodexApiError && error.payload?.status === 401;
}

/**
 * A rejection the server may not repeat a moment later: overloaded, a non-terminal rate limit, a
 * 5xx status on the event. The same classification the SSE path applies to an HTTP status and body,
 * read here from the event's status and text; the two continuation-specific codes have their own
 * replay paths and are never treated as transient.
 */
function isTransientCodexRejection(error: unknown): boolean {
	if (!(error instanceof CodexApiError)) return false;
	if (isPreviousResponseNotFoundError(error) || isWebSocketConnectionLimitError(error)) return false;
	const status = typeof error.payload?.status === "number" ? error.payload.status : 0;
	return isRetryableError(status, `${error.code ?? ""} ${error.message}`);
}

function formatCodexEventError(prefix: string, event: Record<string, unknown>, code: string, message: string): string {
	const status = typeof event.status === "number" && Number.isFinite(event.status) ? event.status : undefined;
	const metadata = [status === undefined ? undefined : `status ${status}`, code ? `code ${code}` : undefined].filter(
		(value): value is string => value !== undefined,
	);
	const detail = message || (code ? "no message" : JSON.stringify(event));
	return `${prefix}${metadata.length > 0 ? ` (${metadata.join(", ")})` : ""}: ${detail}`;
}

async function* mapCodexEvents(events: AsyncIterable<Record<string, unknown>>): AsyncGenerator<ResponseStreamEvent> {
	for await (const event of events) {
		const type = typeof event.type === "string" ? event.type : undefined;
		if (!type) continue;

		if (type === "error") {
			const nestedError =
				event.error && typeof event.error === "object" && !Array.isArray(event.error)
					? (event.error as Record<string, unknown>)
					: undefined;
			const rawCode = nestedError?.code ?? event.code;
			const rawMessage = nestedError?.message ?? event.message;
			const code = typeof rawCode === "string" ? rawCode : "";
			const message = typeof rawMessage === "string" ? rawMessage : "";
			throw new CodexApiError(formatCodexEventError("Codex error", event, code, message), {
				code: code || undefined,
				payload: event,
			});
		}

		if (type === "response.failed") {
			const response = (
				event as { response?: { error?: { code?: string; message?: string; misalignment?: unknown } } }
			).response;
			const code = response?.error?.code ?? "";
			const misalignment =
				code === "misalignment_policy_violation"
					? parseCodexMisalignment(response?.error?.misalignment)
					: undefined;
			// As the Codex CLI does: a block with no message still says what it is, and its explanation
			// is part of what the user reads.
			const message =
				response?.error?.message?.trim() ||
				(code === "misalignment_policy_violation"
					? "This request was blocked due to a misalignment policy violation."
					: code === "bio_policy"
						? "This content was flagged for possible biological risk."
						: code === "cyber_policy"
							? "This request has been flagged for possible cybersecurity risk."
							: "");
			const explained = misalignment?.detailedExplanation
				? `${message} ${misalignment.detailedExplanation}`
				: message;
			throw new CodexApiError(formatCodexEventError("Codex response failed", event, code, explained), {
				code: code || undefined,
				payload: event,
				...(misalignment ? { misalignment } : {}),
			});
		}

		if (type === "response.done" || type === "response.completed" || type === "response.incomplete") {
			const response = (event as { response?: { status?: unknown } }).response;
			const normalizedResponse = response
				? {
						...response,
						status: normalizeCodexStatus(response.status),
					}
				: response;
			yield { ...event, type: "response.completed", response: normalizedResponse } as ResponseStreamEvent;
			return;
		}

		yield event as unknown as ResponseStreamEvent;
	}
}

function normalizeCodexStatus(status: unknown): CodexResponseStatus | undefined {
	if (typeof status !== "string") return undefined;
	return CODEX_RESPONSE_STATUSES.has(status as CodexResponseStatus) ? (status as CodexResponseStatus) : undefined;
}

// ============================================================================
// SSE Parsing
// ============================================================================

async function* parseSSE(response: Response, signal?: AbortSignal): AsyncGenerator<Record<string, unknown>> {
	if (!response.body) return;

	const reader = response.body.getReader();
	const decoder = new TextDecoder("utf-8", { fatal: true });
	const lines = new StreamingLineDecoder(MAX_CODEX_EVENT_FRAME_SIZE);
	let frameLines: string[] = [];
	let frameChars = 0;
	const appendFrameLine = (line: string) => {
		const nextFrameChars = frameChars + line.length;
		if (nextFrameChars > MAX_CODEX_EVENT_FRAME_SIZE) {
			throw new Error(`Codex SSE frame exceeded the ${MAX_CODEX_EVENT_FRAME_SIZE} character limit`);
		}
		if (frameLines.length >= MAX_CODEX_SSE_FRAME_LINES) {
			throw new Error(`Codex SSE frame exceeded the ${MAX_CODEX_SSE_FRAME_LINES} line limit`);
		}
		frameChars = nextFrameChars;
		frameLines.push(line);
	};
	const onAbort = () => {
		void reader.cancel().catch(() => {});
	};
	signal?.addEventListener("abort", onAbort, { once: true });

	try {
		while (true) {
			if (signal?.aborted) {
				throw new Error("Request was aborted");
			}
			const { done, value } = await reader.read();
			if (signal?.aborted) {
				throw new Error("Request was aborted");
			}
			const decoded = done ? decoder.decode() : decoder.decode(value, { stream: true });
			for (const line of lines.push(decoded)) {
				if (line.length === 0) {
					const event = parseSSELines(frameLines);
					frameLines = [];
					frameChars = 0;
					if (event !== undefined) yield event;
					continue;
				}
				appendFrameLine(line);
			}
			if (done) {
				const finalLine = lines.finish();
				if (finalLine !== undefined) {
					appendFrameLine(finalLine);
				}
				const finalEvent = parseSSELines(frameLines);
				if (finalEvent !== undefined) yield finalEvent;
				break;
			}
		}
	} finally {
		signal?.removeEventListener("abort", onAbort);
		try {
			await reader.cancel();
		} catch {}
		try {
			reader.releaseLock();
		} catch {}
	}
}

function parseSSELines(lines: readonly string[]): Record<string, unknown> | undefined {
	const dataLines = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim());
	if (dataLines.length === 0) return undefined;
	const data = (dataLines.length === 1 ? dataLines[0] : dataLines.join("\n")).trim();
	if (!data || data === "[DONE]") return undefined;
	try {
		return JSON.parse(data) as Record<string, unknown>;
	} catch (cause) {
		throw new CodexProtocolError(`Invalid or truncated Codex SSE JSON: ${formatThrownValue(cause)}`, {
			cause,
			payload: data,
		});
	}
}

// ============================================================================
// WebSocket Parsing
// ============================================================================

const OPENAI_BETA_RESPONSES_WEBSOCKETS = "responses_websockets=2026-02-06";
const SESSION_WEBSOCKET_CACHE_TTL_MS = 5 * 60 * 1000;

type WebSocketEventType = "open" | "message" | "error" | "close";
type WebSocketListener = (event: unknown) => void;

interface WebSocketLike {
	close(code?: number, reason?: string): void;
	send(data: string): void;
	addEventListener(type: WebSocketEventType, listener: WebSocketListener): void;
	removeEventListener(type: WebSocketEventType, listener: WebSocketListener): void;
}

interface CachedWebSocketInputPart {
	previous?: CachedWebSocketInputPart;
	input: ResponseInput;
	totalItems: number;
}

interface CachedWebSocketContinuationState {
	requestShape: RequestBody;
	lastResponseId: string;
	baselineInputTail?: CachedWebSocketInputPart;
	sourceMessages: Context["messages"];
	sourceMessageCount: number;
	sourceInput?: WeakRef<ResponseInput>;
	responseItems: ResponseInput;
}

interface PreparedWebSocketRequest {
	requestBody: RequestBody;
	sourceInput?: ResponseInput;
	currentInputTail?: CachedWebSocketInputPart;
	/** Set when the request goes out in full; names the refusal for the transport telemetry. */
	deltaSkipReason?: DeltaSkipReason;
}

interface CachedWebSocketConnection {
	socket: WebSocketLike;
	connectionIdentity: string;
	busy: boolean;
	idleTimer?: ReturnType<typeof setTimeout>;
	continuation?: CachedWebSocketContinuationState;
}

export interface OpenAICodexWebSocketDebugStats {
	requests: number;
	connectionsCreated: number;
	connectionsReused: number;
	cachedContextRequests: number;
	storeTrueRequests: number;
	fullContextRequests: number;
	deltaRequests: number;
	lastInputItems: number;
	lastDeltaInputItems?: number;
	lastPreviousResponseId?: string;
	websocketFailures: number;
	sseFallbacks: number;
	websocketFallbackActive?: boolean;
	lastWebSocketError?: string;
}

const websocketSessionCache = new Map<string, CachedWebSocketConnection>();
const websocketDebugStats = new Map<string, OpenAICodexWebSocketDebugStats>();
type CodexRouteState = "healthy" | "retry_sse" | "unsupported";
const websocketRouteStates = new Map<string, CodexRouteState>();

function getOrCreateWebSocketDebugStats(sessionId: string): OpenAICodexWebSocketDebugStats {
	let stats = websocketDebugStats.get(sessionId);
	if (!stats) {
		stats = {
			requests: 0,
			connectionsCreated: 0,
			connectionsReused: 0,
			cachedContextRequests: 0,
			storeTrueRequests: 0,
			fullContextRequests: 0,
			deltaRequests: 0,
			lastInputItems: 0,
			websocketFailures: 0,
			sseFallbacks: 0,
		};
		websocketDebugStats.set(sessionId, stats);
	}
	return stats;
}

export function getOpenAICodexWebSocketDebugStats(sessionId: string): OpenAICodexWebSocketDebugStats | undefined {
	const stats = websocketDebugStats.get(sessionId);
	return stats ? { ...stats } : undefined;
}

export function resetOpenAICodexWebSocketDebugStats(sessionId?: string): void {
	if (sessionId) {
		websocketDebugStats.delete(sessionId);
		websocketRouteStates.delete(sessionId);
		return;
	}
	websocketDebugStats.clear();
	websocketRouteStates.clear();
}

export function closeOpenAICodexWebSocketSessions(sessionId?: string): void {
	const closeEntry = (entry: CachedWebSocketConnection) => {
		if (entry.idleTimer) clearTimeout(entry.idleTimer);
		closeWebSocketSilently(entry.socket, 1000, "debug_close");
	};
	if (sessionId) {
		const entry = websocketSessionCache.get(sessionId);
		if (entry) closeEntry(entry);
		websocketSessionCache.delete(sessionId);
		return;
	}
	for (const entry of websocketSessionCache.values()) {
		closeEntry(entry);
	}
	websocketSessionCache.clear();
}

registerSessionResourceCleanup(closeOpenAICodexWebSocketSessions);
// Debug stats and SSE-fallback flags are keyed per sessionId too; without this they
// outlive the session in long-running processes that switch sessions.
registerSessionResourceCleanup(resetOpenAICodexWebSocketDebugStats);

function getCodexRouteState(sessionId: string | undefined): CodexRouteState {
	return sessionId ? (websocketRouteStates.get(sessionId) ?? "healthy") : "healthy";
}

function isWebSocketSseFallbackActive(sessionId: string | undefined): boolean {
	return getCodexRouteState(sessionId) !== "healthy";
}

function markSseSuccess(sessionId: string | undefined): void {
	if (!sessionId) return;
	websocketRouteStates.set(sessionId, "healthy");
	const stats = getOrCreateWebSocketDebugStats(sessionId);
	stats.websocketFallbackActive = false;
}

function recordWebSocketSseFallback(sessionId: string | undefined): void {
	if (!sessionId) return;
	const stats = getOrCreateWebSocketDebugStats(sessionId);
	stats.sseFallbacks++;
	stats.websocketFallbackActive = isWebSocketSseFallbackActive(sessionId);
}

function markCodexRouteRetrySse(sessionId: string | undefined): void {
	if (!sessionId) return;
	websocketRouteStates.set(sessionId, "retry_sse");
	getOrCreateWebSocketDebugStats(sessionId).websocketFallbackActive = true;
}

function recordWebSocketFailure(sessionId: string | undefined, error: unknown): void {
	if (!sessionId) return;
	const stats = getOrCreateWebSocketDebugStats(sessionId);
	stats.websocketFailures++;
	stats.lastWebSocketError = formatThrownValue(error);
}

type WebSocketConstructor = new (
	url: string,
	protocols?: string | string[] | { headers?: Record<string, string> },
) => WebSocketLike;

let _cachedWebsocket: WebSocketConstructor | null = null;
async function getWebSocketConstructor(): Promise<WebSocketConstructor | null> {
	if (_cachedWebsocket) return _cachedWebsocket;

	// bun doesn't respect http proxy envs, ref: https://github.com/oven-sh/bun/issues/15489
	// TODO: remove this when bun supports proxy envs in websocket.
	if (
		process?.versions?.bun &&
		(process.env.HTTP_PROXY || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.https_proxy)
	) {
		const m = await dynamicImport("proxy-from-env");
		const getProxyForUrl = (m as { getProxyForUrl: (url: string | object | URL) => string }).getProxyForUrl;

		_cachedWebsocket = class extends WebSocket {
			constructor(url: string | URL, options?: string | string[] | Record<string, unknown>) {
				let _opts: Record<string, unknown> = {};
				if (Array.isArray(options) || typeof options === "string") {
					_opts = { protocols: options };
				} else {
					_opts = { ...options };
				}

				const proxy = getProxyForUrl(url.toString().replace(/^wss:/, "https:").replace(/^ws:/, "http:"));
				super(url, { ..._opts, ...(proxy ? { proxy } : {}) } as any);
			}
		};
		return _cachedWebsocket;
	}

	const ctor = (globalThis as { WebSocket?: unknown }).WebSocket;
	if (typeof ctor !== "function") return null;
	return ctor as unknown as WebSocketConstructor;
}

class WebSocketCloseError extends Error {
	readonly code?: number;
	readonly reason?: string;
	readonly wasClean?: boolean;

	constructor(message: string, options?: { code?: number; reason?: string; wasClean?: boolean }) {
		super(message);
		this.name = "WebSocketCloseError";
		this.code = options?.code;
		this.reason = options?.reason;
		this.wasClean = options?.wasClean;
	}
}

function getWebSocketReadyState(socket: WebSocketLike): number | undefined {
	const readyState = (socket as { readyState?: unknown }).readyState;
	return typeof readyState === "number" ? readyState : undefined;
}

function isWebSocketReusable(socket: WebSocketLike): boolean {
	const readyState = getWebSocketReadyState(socket);
	// If readyState is unavailable, assume the runtime keeps it open/reusable.
	return readyState === undefined || readyState === 1;
}

function closeWebSocketSilently(socket: WebSocketLike, code = 1000, reason = "done"): void {
	try {
		socket.close(code, reason);
	} catch {}
}

function getWebSocketConnectionIdentity(url: string, headers: Headers): string {
	return JSON.stringify([url, [...headers.entries()]]);
}

function scheduleSessionWebSocketExpiry(sessionId: string, entry: CachedWebSocketConnection): void {
	if (entry.idleTimer) {
		clearTimeout(entry.idleTimer);
	}
	const timer = setTimeout(() => {
		if (entry.idleTimer !== timer) return;
		entry.idleTimer = undefined;
		if (entry.busy) return;
		closeWebSocketSilently(entry.socket, 1000, "idle_timeout");
		if (websocketSessionCache.get(sessionId) === entry) {
			websocketSessionCache.delete(sessionId);
		}
	}, SESSION_WEBSOCKET_CACHE_TTL_MS);
	entry.idleTimer = timer;
}

function releaseSessionWebSocket(
	sessionId: string,
	entry: CachedWebSocketConnection,
	{ keep }: { keep?: boolean } = {},
): void {
	if (!keep || !isWebSocketReusable(entry.socket) || websocketSessionCache.get(sessionId) !== entry) {
		closeWebSocketSilently(entry.socket);
		if (entry.idleTimer) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = undefined;
		}
		if (websocketSessionCache.get(sessionId) === entry) {
			websocketSessionCache.delete(sessionId);
		}
		return;
	}
	entry.busy = false;
	scheduleSessionWebSocketExpiry(sessionId, entry);
}

async function connectWebSocket(
	url: string,
	headers: Headers,
	signal?: AbortSignal,
	connectTimeoutMs = DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS,
): Promise<WebSocketLike> {
	const WebSocketCtor = await getWebSocketConstructor();
	if (!WebSocketCtor) {
		throw new Error("WebSocket transport is not available in this runtime");
	}

	const wsHeaders = headersToRecord(headers);
	delete wsHeaders["OpenAI-Beta"];

	return new Promise<WebSocketLike>((resolve, reject) => {
		let settled = false;
		let timeout: ReturnType<typeof setTimeout> | undefined;
		let socket: WebSocketLike;

		try {
			socket = new WebSocketCtor(url, { headers: wsHeaders });
		} catch (error) {
			reject(error instanceof Error ? error : new Error(String(error)));
			return;
		}

		const cleanup = () => {
			if (timeout) {
				clearTimeout(timeout);
				timeout = undefined;
			}
			socket.removeEventListener("open", onOpen);
			socket.removeEventListener("error", onError);
			socket.removeEventListener("close", onClose);
			signal?.removeEventListener("abort", onAbort);
		};
		const fail = (error: Error, closeReason?: string) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (closeReason) {
				closeWebSocketSilently(socket, 1000, closeReason);
			}
			reject(error);
		};
		const onOpen: WebSocketListener = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(socket);
		};
		const onError: WebSocketListener = (event) => {
			fail(extractWebSocketError(event));
		};
		const onClose: WebSocketListener = (event) => {
			fail(extractWebSocketCloseError(event));
		};
		const onAbort = () => {
			fail(new Error("Request was aborted"), "aborted");
		};

		socket.addEventListener("open", onOpen);
		socket.addEventListener("error", onError);
		socket.addEventListener("close", onClose);
		signal?.addEventListener("abort", onAbort);

		if (connectTimeoutMs > 0) {
			timeout = setTimeout(() => {
				fail(new Error(`WebSocket connect timeout after ${connectTimeoutMs}ms`), "connect_timeout");
			}, connectTimeoutMs);
		}
		if (signal?.aborted) {
			onAbort();
		}
	});
}

async function acquireWebSocket(
	url: string,
	headers: Headers,
	sessionId: string | undefined,
	signal?: AbortSignal,
	connectTimeoutMs?: number,
): Promise<{
	socket: WebSocketLike;
	entry?: CachedWebSocketConnection;
	reused: boolean;
	release: (options?: { keep?: boolean }) => void;
}> {
	if (!sessionId) {
		const socket = await connectWebSocket(url, headers, signal, connectTimeoutMs);
		return {
			socket,
			reused: false,
			release: () => closeWebSocketSilently(socket),
		};
	}

	const connectionIdentity = getWebSocketConnectionIdentity(url, headers);
	const cached = websocketSessionCache.get(sessionId);
	if (cached && cached.connectionIdentity !== connectionIdentity && !cached.busy) {
		releaseSessionWebSocket(sessionId, cached);
	}
	if (cached && cached.connectionIdentity === connectionIdentity) {
		if (cached.idleTimer) {
			clearTimeout(cached.idleTimer);
			cached.idleTimer = undefined;
		}
		if (!cached.busy && isWebSocketReusable(cached.socket)) {
			cached.busy = true;
			return {
				socket: cached.socket,
				entry: cached,
				reused: true,
				release: (options) => releaseSessionWebSocket(sessionId, cached, options),
			};
		}
		if (cached.busy) {
			const socket = await connectWebSocket(url, headers, signal, connectTimeoutMs);
			return {
				socket,
				reused: false,
				release: () => {
					closeWebSocketSilently(socket);
				},
			};
		}
		if (!isWebSocketReusable(cached.socket)) {
			closeWebSocketSilently(cached.socket);
			websocketSessionCache.delete(sessionId);
		}
	}

	const socket = await connectWebSocket(url, headers, signal, connectTimeoutMs);
	const current = websocketSessionCache.get(sessionId);
	if (current && current !== cached && current.connectionIdentity === connectionIdentity) {
		if (!current.busy && isWebSocketReusable(current.socket)) {
			if (current.idleTimer) {
				clearTimeout(current.idleTimer);
				current.idleTimer = undefined;
			}
			closeWebSocketSilently(socket);
			current.busy = true;
			return {
				socket: current.socket,
				entry: current,
				reused: true,
				release: (options) => releaseSessionWebSocket(sessionId, current, options),
			};
		}
		if (current.busy) {
			return {
				socket,
				reused: false,
				release: () => closeWebSocketSilently(socket),
			};
		}
		releaseSessionWebSocket(sessionId, current);
	} else if (current && current.connectionIdentity !== connectionIdentity && !current.busy) {
		releaseSessionWebSocket(sessionId, current);
	}
	const entry: CachedWebSocketConnection = { socket, connectionIdentity, busy: true };
	websocketSessionCache.set(sessionId, entry);
	return {
		socket,
		entry,
		reused: false,
		release: (options) => releaseSessionWebSocket(sessionId, entry, options),
	};
}

function extractWebSocketError(event: unknown): Error {
	if (event && typeof event === "object") {
		const message = "message" in event ? (event as { message?: unknown }).message : undefined;
		if (typeof message === "string" && message.length > 0) {
			return new Error(message);
		}

		const nestedError = "error" in event ? (event as { error?: unknown }).error : undefined;
		if (nestedError instanceof Error && nestedError.message.length > 0) {
			return nestedError;
		}
		if (nestedError && typeof nestedError === "object" && "message" in nestedError) {
			const nestedMessage = (nestedError as { message?: unknown }).message;
			if (typeof nestedMessage === "string" && nestedMessage.length > 0) {
				return new Error(nestedMessage);
			}
		}
	}
	return new Error("WebSocket error");
}

function extractWebSocketCloseError(event: unknown): Error {
	if (event && typeof event === "object") {
		const code = "code" in event ? (event as { code?: unknown }).code : undefined;
		const reason = "reason" in event ? (event as { reason?: unknown }).reason : undefined;
		const wasClean = "wasClean" in event ? (event as { wasClean?: unknown }).wasClean : undefined;
		const codeText = typeof code === "number" ? ` ${code}` : "";
		let reasonText = typeof reason === "string" && reason.length > 0 ? ` ${reason}` : "";
		if (!reasonText && code === WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE) {
			reasonText = " message too big";
		}
		return new WebSocketCloseError(`WebSocket closed${codeText}${reasonText}`.trim(), {
			code: typeof code === "number" ? code : undefined,
			reason: typeof reason === "string" && reason.length > 0 ? reason : undefined,
			wasClean: typeof wasClean === "boolean" ? wasClean : undefined,
		});
	}
	return new Error("WebSocket closed");
}

function assertWebSocketFrameSize(size: number, unit: "byte" | "character"): void {
	if (Number.isSafeInteger(size) && size >= 0 && size <= MAX_CODEX_EVENT_FRAME_SIZE) return;
	throw new CodexProtocolError(`Codex WebSocket frame exceeded the ${MAX_CODEX_EVENT_FRAME_SIZE} ${unit} limit`, {
		payload: { size, unit, limit: MAX_CODEX_EVENT_FRAME_SIZE },
	});
}

function utf8ByteLength(text: string): number {
	let bytes = 0;
	for (let index = 0; index < text.length; index++) {
		const codeUnit = text.charCodeAt(index);
		if (codeUnit <= 0x7f) {
			bytes++;
		} else if (codeUnit <= 0x7ff) {
			bytes += 2;
		} else if (codeUnit >= 0xd800 && codeUnit <= 0xdbff && index + 1 < text.length) {
			const nextCodeUnit = text.charCodeAt(index + 1);
			if (nextCodeUnit >= 0xdc00 && nextCodeUnit <= 0xdfff) {
				bytes += 4;
				index++;
			} else {
				bytes += 3;
			}
		} else {
			bytes += 3;
		}
	}
	return bytes;
}

function webSocketFrameAdmissionBytes(data: unknown): number {
	if (typeof data === "string") {
		assertWebSocketFrameSize(data.length, "character");
		return utf8ByteLength(data);
	}
	if (data instanceof ArrayBuffer) {
		assertWebSocketFrameSize(data.byteLength, "byte");
		return data.byteLength;
	}
	if (ArrayBuffer.isView(data)) {
		assertWebSocketFrameSize(data.byteLength, "byte");
		return data.byteLength;
	}
	if (data && typeof data === "object" && "arrayBuffer" in data) {
		const size = (data as { size?: unknown }).size;
		if (typeof size === "number") {
			assertWebSocketFrameSize(size, "byte");
			return size;
		}
	}
	return MAX_CODEX_EVENT_FRAME_SIZE;
}

async function decodeWebSocketData(data: unknown): Promise<string | null> {
	if (typeof data === "string") {
		assertWebSocketFrameSize(data.length, "character");
		return data;
	}
	const decoder = new TextDecoder("utf-8", { fatal: true });
	if (data instanceof ArrayBuffer) {
		assertWebSocketFrameSize(data.byteLength, "byte");
		return decoder.decode(new Uint8Array(data));
	}
	if (ArrayBuffer.isView(data)) {
		const view = data as ArrayBufferView;
		assertWebSocketFrameSize(view.byteLength, "byte");
		return decoder.decode(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
	}
	if (data && typeof data === "object" && "arrayBuffer" in data) {
		const blobLike = data as { size?: unknown; arrayBuffer: () => Promise<ArrayBuffer> };
		if (typeof blobLike.size === "number") assertWebSocketFrameSize(blobLike.size, "byte");
		const arrayBuffer = await blobLike.arrayBuffer();
		assertWebSocketFrameSize(arrayBuffer.byteLength, "byte");
		return decoder.decode(new Uint8Array(arrayBuffer));
	}
	return null;
}

async function* parseWebSocket(
	socket: WebSocketLike,
	signal?: AbortSignal,
	idleTimeoutMs?: number,
): AsyncGenerator<Record<string, unknown>> {
	const queue: Record<string, unknown>[] = [];
	let queueIndex = 0;
	const messageDataQueue: Array<{ data: unknown; admittedBytes: number; mayStall: boolean }> = [];
	let messageDataIndex = 0;
	let queuedMessageBytes = 0;
	let queuedStallingMessages = 0;
	let activeMessageBytes = 0;
	let activeMessageMayStall = false;
	let decodingMessage = false;
	let pending: (() => void) | null = null;
	let done = false;
	let failed: Error | null = null;
	let sawCompletion = false;
	let messageAdmissionClosed = false;
	let deferredAdmissionFailure: CodexProtocolError | null = null;
	let deferredSocketFailure: Error | null = null;

	const wake = () => {
		if (!pending) return;
		const resolve = pending;
		pending = null;
		resolve();
	};
	const clearPendingMessageData = () => {
		messageDataQueue.length = 0;
		messageDataIndex = 0;
		queuedMessageBytes = 0;
		queuedStallingMessages = 0;
	};
	const hasPendingMessageWork = () => decodingMessage || messageDataIndex < messageDataQueue.length;
	const finishDeferredSocketFailure = () => {
		if (hasPendingMessageWork() || done || !deferredSocketFailure) return;
		if (!sawCompletion && !failed) failed = deferredSocketFailure;
		deferredSocketFailure = null;
		done = true;
		clearPendingMessageData();
		wake();
	};
	const finishOrDeferSocketFailure = (error: Error) => {
		if (sawCompletion) {
			done = true;
			wake();
			return;
		}
		if (hasPendingMessageWork()) {
			deferredSocketFailure ??= error;
			return;
		}
		if (!failed) failed = error;
		done = true;
		clearPendingMessageData();
		wake();
	};
	const messageDecodeError = (cause: unknown, text: string | null): CodexProtocolError =>
		cause instanceof CodexProtocolError
			? cause
			: new CodexProtocolError(`Invalid Codex WebSocket JSON: ${formatThrownValue(cause)}`, {
					cause,
					payload: text,
				});
	const failMessageDecode = (cause: unknown, text: string | null) => {
		failed = messageDecodeError(cause, text);
		messageAdmissionClosed = true;
		deferredAdmissionFailure = null;
		done = true;
		clearPendingMessageData();
		wake();
	};
	const rejectMessageAdmission = (cause: unknown) => {
		const error = messageDecodeError(cause, null);
		messageAdmissionClosed = true;
		if (!hasPendingMessageWork() || activeMessageMayStall || queuedStallingMessages > 0) {
			failMessageDecode(error, null);
			return;
		}
		deferredAdmissionFailure ??= error;
	};
	const drainMessageData = async () => {
		try {
			while (messageDataIndex < messageDataQueue.length && !(done && failed)) {
				const frame = messageDataQueue[messageDataIndex++];
				queuedMessageBytes -= frame.admittedBytes;
				if (frame.mayStall) queuedStallingMessages--;
				activeMessageBytes = frame.admittedBytes;
				activeMessageMayStall = frame.mayStall;
				if (messageDataIndex === messageDataQueue.length) clearPendingMessageData();
				let text: string | null = null;
				try {
					text = await decodeWebSocketData(frame.data);
					if ((done && failed) || !text) continue;
					const parsed = JSON.parse(text) as Record<string, unknown>;
					const type = typeof parsed.type === "string" ? parsed.type : "";
					if (type === "response.completed" || type === "response.done" || type === "response.incomplete") {
						sawCompletion = true;
						done = true;
						clearPendingMessageData();
					}
					queue.push(parsed);
					wake();
					if (done) break;
				} catch (cause) {
					failMessageDecode(cause, text);
					break;
				} finally {
					activeMessageBytes = 0;
					activeMessageMayStall = false;
				}
			}
		} catch (cause) {
			failMessageDecode(cause, null);
		} finally {
			decodingMessage = false;
			if (deferredAdmissionFailure && !done) {
				const error = deferredAdmissionFailure;
				deferredAdmissionFailure = null;
				failMessageDecode(error, null);
			} else {
				finishDeferredSocketFailure();
			}
		}
	};

	const onMessage: WebSocketListener = (event) => {
		if (done || messageAdmissionClosed || !event || typeof event !== "object" || !("data" in event)) return;
		const data = (event as { data?: unknown }).data;
		let admittedBytes: number;
		try {
			admittedBytes = webSocketFrameAdmissionBytes(data);
		} catch (cause) {
			rejectMessageAdmission(cause);
			return;
		}
		const pendingFrameCount = messageDataQueue.length - messageDataIndex + (decodingMessage ? 1 : 0);
		if (pendingFrameCount >= MAX_PENDING_WEBSOCKET_FRAMES) {
			rejectMessageAdmission(
				new CodexProtocolError(`Codex WebSocket pending frame limit exceeded (${MAX_PENDING_WEBSOCKET_FRAMES})`, {
					payload: { limit: MAX_PENDING_WEBSOCKET_FRAMES },
				}),
			);
			return;
		}
		const pendingBytes = activeMessageBytes + queuedMessageBytes;
		if (pendingBytes + admittedBytes > MAX_PENDING_WEBSOCKET_BYTES) {
			rejectMessageAdmission(
				new CodexProtocolError(`Codex WebSocket pending byte limit exceeded (${MAX_PENDING_WEBSOCKET_BYTES})`, {
					payload: { pendingBytes, frameBytes: admittedBytes, limit: MAX_PENDING_WEBSOCKET_BYTES },
				}),
			);
			return;
		}
		const mayStall = Boolean(data && typeof data === "object" && "arrayBuffer" in data);
		messageDataQueue.push({ data, admittedBytes, mayStall });
		queuedMessageBytes += admittedBytes;
		if (mayStall) queuedStallingMessages++;
		if (decodingMessage) return;
		decodingMessage = true;
		void drainMessageData();
	};

	const onError: WebSocketListener = (event) => {
		finishOrDeferSocketFailure(extractWebSocketError(event));
	};

	const onClose: WebSocketListener = (event) => {
		finishOrDeferSocketFailure(extractWebSocketCloseError(event));
	};

	const onAbort = () => {
		failed = new Error("Request was aborted");
		done = true;
		clearPendingMessageData();
		wake();
	};

	socket.addEventListener("message", onMessage);
	socket.addEventListener("error", onError);
	socket.addEventListener("close", onClose);
	signal?.addEventListener("abort", onAbort);

	try {
		while (true) {
			if (signal?.aborted) {
				throw new Error("Request was aborted");
			}
			if (queueIndex < queue.length) {
				const event = queue[queueIndex++];
				if (queueIndex === queue.length) {
					queue.length = 0;
					queueIndex = 0;
				}
				yield event!;
				continue;
			}
			if (done) break;
			let timeout: ReturnType<typeof setTimeout> | undefined;
			await new Promise<void>((resolve, reject) => {
				pending = resolve;
				if (idleTimeoutMs !== undefined && idleTimeoutMs > 0) {
					timeout = setTimeout(() => {
						const error = new Error(`WebSocket idle timeout after ${idleTimeoutMs}ms`);
						failed = error;
						done = true;
						clearPendingMessageData();
						pending = null;
						closeWebSocketSilently(socket, 1000, "idle_timeout");
						reject(error);
					}, idleTimeoutMs);
				}
			}).finally(() => {
				if (timeout) {
					clearTimeout(timeout);
				}
			});
		}

		if (failed) {
			throw failed;
		}
		if (!sawCompletion) {
			throw new Error("WebSocket stream closed before response.completed");
		}
	} finally {
		clearPendingMessageData();
		socket.removeEventListener("message", onMessage);
		socket.removeEventListener("error", onError);
		socket.removeEventListener("close", onClose);
		signal?.removeEventListener("abort", onAbort);
	}
}

function requestBodyWithoutInput(body: RequestBody): RequestBody {
	const { input: _input, previous_response_id: _previousResponseId, ...rest } = body;
	return rest;
}

function jsonValuesEqual(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) return true;
	if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
	if (Array.isArray(left) || Array.isArray(right)) {
		if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
		for (let index = 0; index < left.length; index++) {
			if (!jsonValuesEqual(left[index], right[index])) return false;
		}
		return true;
	}
	const leftRecord = left as Record<string, unknown>;
	const rightRecord = right as Record<string, unknown>;
	let leftKeyCount = 0;
	let rightKeyCount = 0;
	for (const key in leftRecord) {
		if (leftRecord[key] === undefined) continue;
		leftKeyCount++;
		if (!jsonValuesEqual(leftRecord[key], rightRecord[key])) return false;
	}
	for (const key in rightRecord) {
		if (rightRecord[key] !== undefined) rightKeyCount++;
	}
	return leftKeyCount === rightKeyCount;
}

function requestBodiesMatchExceptInput(body: RequestBody, shape: RequestBody): boolean {
	return jsonValuesEqual(requestBodyWithoutInput(body), shape);
}

function appendCachedWebSocketInput(
	previous: CachedWebSocketInputPart | undefined,
	input: ResponseInput,
): CachedWebSocketInputPart | undefined {
	if (input.length === 0) return previous;
	return { previous, input, totalItems: (previous?.totalItems ?? 0) + input.length };
}

function responseItemsMatchAfterRedaction(actual: unknown, expected: unknown): boolean {
	if (
		!actual ||
		!expected ||
		typeof actual !== "object" ||
		typeof expected !== "object" ||
		Array.isArray(actual) ||
		Array.isArray(expected)
	) {
		return false;
	}
	const actualRecord = actual as Record<string, unknown>;
	const expectedRecord = expected as Record<string, unknown>;
	if (
		typeof actualRecord.type !== "string" ||
		actualRecord.type !== expectedRecord.type ||
		typeof actualRecord.id !== "string" ||
		actualRecord.id.length === 0 ||
		actualRecord.id !== expectedRecord.id
	) {
		return false;
	}
	if (actualRecord.type === "reasoning") {
		return actualRecord.encrypted_content === expectedRecord.encrypted_content;
	}
	if (actualRecord.type === "message") {
		return actualRecord.role === expectedRecord.role;
	}
	if (actualRecord.type === "function_call") {
		return actualRecord.call_id === expectedRecord.call_id && actualRecord.name === expectedRecord.name;
	}
	return false;
}

function getCachedWebSocketInputDelta(
	body: RequestBody,
	continuation: CachedWebSocketContinuationState,
): ResponseInput | undefined {
	if (!requestBodiesMatchExceptInput(body, continuation.requestShape)) return undefined;
	const currentInput = body.input ?? [];
	const baselineLength = continuation.baselineInputTail?.totalItems ?? 0;
	if (currentInput.length < baselineLength) return undefined;
	const proof = providerInputPrefix(currentInput);
	const priorInput = continuation.sourceInput?.deref();
	const accepted = priorInput && proof?.previous === priorInput ? Math.min(proof.count, baselineLength) : 0;
	const parts: ResponseInput[] = [];
	let currentPart = continuation.baselineInputTail;
	while (currentPart && currentPart.totalItems > accepted) {
		parts.push(currentPart.input);
		currentPart = currentPart.previous;
	}
	let currentIndex = accepted;
	let start = accepted - (currentPart?.totalItems ?? 0);
	for (let partIndex = parts.length - 1; partIndex >= 0; partIndex--) {
		const part = parts[partIndex];
		for (let itemIndex = start; itemIndex < part.length; itemIndex++) {
			const item = part[itemIndex];
			const candidate = currentInput[currentIndex];
			if (!jsonValuesEqual(candidate, item) && !responseItemsMatchAfterRedaction(candidate, item)) {
				return undefined;
			}
			currentIndex++;
		}
		start = 0;
	}
	return currentInput.slice(currentIndex);
}

/**
 * Why a request went out in full instead of as a delta. `no_continuation`: nothing to continue
 * from (first request on a connection, or the state was reset by a transport error).
 * `shape_mismatch`: instructions, tools, reasoning or another body field changed, so the server
 * state is for a different request shape. `input_prefix_mismatch`: an already-sent input item is
 * not byte-identical any more (a rewritten message). `no_response_id`: the previous response never
 * yielded an id to continue from.
 */
type DeltaSkipReason =
	| "no_continuation"
	| "shape_mismatch"
	| "input_prefix_mismatch"
	| "no_response_id"
	| "empty_tool_search_output";

/**
 * The server does not count a `tool_search_output` with no tools as the answer to its call: a delta that carries one
 * is refused with "No tool output found for function call". A search that loaded nothing goes out as a full request.
 */
function deltaAnswersSearchWithNothing(delta: ResponseInput): boolean {
	return delta.some((item) => item.type === "tool_search_output" && item.tools.length === 0);
}

function prepareFullWebSocketRequest(entry: CachedWebSocketConnection, body: RequestBody): PreparedWebSocketRequest {
	const continuation = entry.continuation;
	const full = (deltaSkipReason: DeltaSkipReason): PreparedWebSocketRequest => ({
		requestBody: body,
		sourceInput: body.input,
		currentInputTail: appendCachedWebSocketInput(undefined, body.input ?? []),
		deltaSkipReason,
	});
	if (!continuation) return full("no_continuation");
	if (!requestBodiesMatchExceptInput(body, continuation.requestShape)) {
		entry.continuation = undefined;
		return full("shape_mismatch");
	}
	const delta = getCachedWebSocketInputDelta(body, continuation);
	if (!delta) {
		entry.continuation = undefined;
		return full("input_prefix_mismatch");
	}
	if (deltaAnswersSearchWithNothing(delta)) return full("empty_tool_search_output");
	if (!continuation.lastResponseId) {
		entry.continuation = undefined;
		return full("no_response_id");
	}
	return {
		requestBody: { ...body, previous_response_id: continuation.lastResponseId, input: delta },
		sourceInput: body.input,
		currentInputTail: appendCachedWebSocketInput(continuation.baselineInputTail, delta),
	};
}

function messagesPreserveCachedPrefix(context: Context, continuation: CachedWebSocketContinuationState): boolean {
	if (context.messages.length < continuation.sourceMessageCount) return false;
	const proof = providerMessagePrefix(context.messages);
	if (proof?.previous === continuation.sourceMessages && proof.count >= continuation.sourceMessageCount) return true;
	for (let index = 0; index < continuation.sourceMessageCount; index++) {
		const current = context.messages[index];
		const previous = continuation.sourceMessages[index];
		if (current !== previous && !jsonValuesEqual(current, previous)) return false;
	}
	return true;
}

function prepareIncrementalWebSocketRequest(
	entry: CachedWebSocketConnection,
	model: Model<"openai-codex-responses">,
	context: Context,
	options: OpenAICodexResponsesOptions | undefined,
): PreparedWebSocketRequest | undefined {
	const continuation = entry.continuation;
	if (!continuation?.lastResponseId || options?.onPayload || !messagesPreserveCachedPrefix(context, continuation)) {
		return undefined;
	}
	const tailContext: Context = {
		...context,
		messages: context.messages.slice(continuation.sourceMessageCount),
	};
	const cacheSessionId =
		options?.cacheRetention === "none" ? undefined : clampOpenAIPromptCacheKey(options?.sessionId);
	const tailBody = buildRequestBody(model, tailContext, options, cacheSessionId);
	if (!requestBodiesMatchExceptInput(tailBody, continuation.requestShape)) return undefined;
	const tailInput = tailBody.input ?? [];
	if (tailInput.length < continuation.responseItems.length) return undefined;
	for (let index = 0; index < continuation.responseItems.length; index++) {
		const candidate = tailInput[index];
		const expected = continuation.responseItems[index];
		if (!jsonValuesEqual(candidate, expected) && !responseItemsMatchAfterRedaction(candidate, expected)) {
			return undefined;
		}
	}
	const delta = tailInput.slice(continuation.responseItems.length);
	if (deltaAnswersSearchWithNothing(delta)) return undefined;
	return {
		requestBody: { ...tailBody, previous_response_id: continuation.lastResponseId, input: delta },
		currentInputTail: appendCachedWebSocketInput(continuation.baselineInputTail, delta),
	};
}

async function* startWebSocketOutputOnFirstEvent(
	events: AsyncIterable<ResponseStreamEvent>,
	onStart: () => void,
): AsyncGenerator<ResponseStreamEvent> {
	let started = false;
	for await (const event of events) {
		if (!started) {
			started = true;
			onStart();
		}
		yield event;
	}
}
async function processWebSocketStream(
	url: string,
	getBody: () => RequestBody,
	context: Context,
	headers: Headers,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	model: Model<"openai-codex-responses">,
	onStart: () => void,
	idleTimeoutMs: number | undefined,
	websocketConnectTimeoutMs: number | undefined,
	cacheSessionId: string | undefined,
	options?: OpenAICodexResponsesOptions,
): Promise<void> {
	const toolNameMap = createOpenAIResponsesToolNameMap(context.tools ?? []);
	const { socket, entry, reused, release } = await acquireWebSocket(
		url,
		headers,
		cacheSessionId,
		options?.signal,
		websocketConnectTimeoutMs,
	);
	let keepConnection = true;
	const useCachedContext = options?.transport === "websocket-cached" || options?.transport === "auto";
	// ChatGPT Codex Responses rejects `store: true` ("Store must be set to false").
	// WebSocket continuation still works via connection-scoped previous_response_id state.
	const prepared =
		useCachedContext && entry
			? (prepareIncrementalWebSocketRequest(entry, model, context, options) ??
				prepareFullWebSocketRequest(entry, getBody()))
			: {
					requestBody: getBody(),
					currentInputTail: appendCachedWebSocketInput(undefined, getBody().input ?? []),
				};
	const requestBody = prepared.requestBody;
	appendProviderTransportDiagnostic(output, {
		transport: "websocket",
		deltaEngaged: Boolean(requestBody.previous_response_id),
		...(!requestBody.previous_response_id && prepared.deltaSkipReason
			? { deltaSkipReason: prepared.deltaSkipReason }
			: {}),
	});
	const wireRequestBody = model.openaiResponsesLite
		? {
				...requestBody,
				client_metadata: {
					...requestBody.client_metadata,
					[WS_RESPONSES_LITE_CLIENT_METADATA_KEY]: "true",
				},
			}
		: requestBody;
	const stats = cacheSessionId ? getOrCreateWebSocketDebugStats(cacheSessionId) : undefined;
	if (stats) {
		stats.requests++;
		if (reused) stats.connectionsReused++;
		else stats.connectionsCreated++;
		if (useCachedContext) stats.cachedContextRequests++;
		if (requestBody.store === true) stats.storeTrueRequests++;
		stats.lastInputItems = requestBody.input?.length ?? 0;
		if (requestBody.previous_response_id) {
			stats.deltaRequests++;
			stats.lastDeltaInputItems = requestBody.input?.length ?? 0;
			stats.lastPreviousResponseId = requestBody.previous_response_id;
		} else {
			stats.fullContextRequests++;
			stats.lastDeltaInputItems = undefined;
			stats.lastPreviousResponseId = undefined;
		}
	}
	try {
		socket.send(JSON.stringify({ type: "response.create", ...wireRequestBody }));
		await processResponsesStream(
			startWebSocketOutputOnFirstEvent(
				mapCodexEvents(withCodexRateLimitEvents(parseWebSocket(socket, options?.signal, idleTimeoutMs), output)),
				onStart,
			),
			output,
			stream,
			model,
			codexResponsesStreamOptions(model, context, toolNameMap, options),
		);
		if (options?.signal?.aborted) {
			keepConnection = false;
		} else if (useCachedContext && entry && output.responseId) {
			// Isolated conversion fabricates missing tool results; only server output belongs in the continuation baseline.
			const responseItems = convertResponsesMessages(model, { messages: [output] }, CODEX_TOOL_CALL_PROVIDERS, {
				toolNameMap,
				toolSearch: planCodexToolSearch(model, context),
			}).filter((item) => item.type !== "function_call_output" && item.type !== "tool_search_output");
			entry.continuation = {
				requestShape: requestBodyWithoutInput(requestBody),
				lastResponseId: output.responseId,
				baselineInputTail: appendCachedWebSocketInput(prepared.currentInputTail, responseItems),
				sourceMessages: context.messages,
				sourceMessageCount: context.messages.length,
				sourceInput: prepared.sourceInput && new WeakRef(prepared.sourceInput),
				responseItems,
			};
		}
	} catch (error) {
		// A response-level rejection -- the server overloaded, a rate limit, a failed response -- on a
		// socket that is still open created no response and invalidated nothing: the last successful
		// response remains the continuation anchor, so the retry sends only the delta again. Dropping
		// the continuation here made every retry after such a rejection re-send the whole conversation
		// and re-prefill the provider's cache from zero (a live 24k-token prompt, cacheRead 0). A
		// transport failure, an unusable socket, or a continuation the server no longer has still
		// resets both; the missing-continuation replay below handles the last case.
		const rejectedOnLiveSocket =
			isCodexResponseRejection(error) &&
			!isPreviousResponseNotFoundError(error) &&
			!isWebSocketConnectionLimitError(error) &&
			isWebSocketReusable(socket);
		if (rejectedOnLiveSocket) {
			keepConnection = true;
		} else {
			if (entry) {
				entry.continuation = undefined;
			}
			keepConnection = false;
		}
		throw error;
	} finally {
		release({ keep: keepConnection });
	}
}

// ============================================================================
// Error Handling
// ============================================================================

async function parseErrorResponse(response: Response): Promise<{ message: string; friendlyMessage?: string }> {
	const raw = await response.text();
	let message = raw || response.statusText || "Request failed";
	let friendlyMessage: string | undefined;

	try {
		const parsed = JSON.parse(raw) as {
			error?: { code?: string; type?: string; message?: string; plan_type?: string; resets_at?: number };
		};
		const err = parsed?.error;
		if (err) {
			const code = err.code || err.type || "";
			if (/usage_limit_reached|usage_not_included|rate_limit_exceeded/i.test(code) || response.status === 429) {
				const plan = err.plan_type ? ` (${err.plan_type.toLowerCase()} plan)` : "";
				const mins = err.resets_at
					? Math.max(0, Math.round((err.resets_at * 1000 - Date.now()) / 60000))
					: undefined;
				const when = mins !== undefined ? ` Try again in ~${mins} min.` : "";
				friendlyMessage = `You have hit your ChatGPT usage limit${plan}.${when}`.trim();
			}
			message = err.message || friendlyMessage || message;
		}
	} catch {}

	return { message, friendlyMessage };
}

// ============================================================================
// Auth & Headers
// ============================================================================

function buildBaseCodexHeaders(
	initHeaders: Record<string, string> | undefined,
	additionalHeaders: Record<string, string> | undefined,
	credentialHeaders: Record<string, string> | undefined,
	accountId: string,
	token: string,
	routingHint: string,
): Headers {
	const userAgent = _os ? `pi (${_os.platform()} ${_os.release()}; ${_os.arch()})` : "pi (browser)";
	const headers = buildOpenAICodexHeaders({
		token,
		accountId,
		initial: initHeaders,
		additional: additionalHeaders,
		credentialHeaders,
		userAgent,
	});
	// Set after caller headers: routing follows the admitted model/tier, including cached sockets.
	headers.set("x-codex-routing-hint", routingHint);
	return headers;
}

function buildSSEHeaders(
	initHeaders: Record<string, string> | undefined,
	additionalHeaders: Record<string, string> | undefined,
	credentialHeaders: Record<string, string> | undefined,
	accountId: string,
	token: string,
	sessionId: string | undefined,
	useResponsesLite: boolean,
	routingHint: string,
): Headers {
	const headers = buildBaseCodexHeaders(
		initHeaders,
		additionalHeaders,
		credentialHeaders,
		accountId,
		token,
		routingHint,
	);
	headers.set("OpenAI-Beta", "responses=experimental");
	headers.set("accept", "text/event-stream");
	headers.set("content-type", "application/json");
	if (useResponsesLite) {
		headers.set(OPENAI_INTERNAL_CODEX_RESPONSES_LITE_HEADER, "true");
	}

	if (sessionId) {
		headers.set("session-id", sessionId);
		headers.set("x-client-request-id", sessionId);
	}

	return headers;
}

function buildWebSocketHeaders(
	initHeaders: Record<string, string> | undefined,
	additionalHeaders: Record<string, string> | undefined,
	credentialHeaders: Record<string, string> | undefined,
	accountId: string,
	token: string,
	requestId: string,
	routingHint: string,
): Headers {
	const headers = buildBaseCodexHeaders(
		initHeaders,
		additionalHeaders,
		credentialHeaders,
		accountId,
		token,
		routingHint,
	);
	headers.delete("accept");
	headers.delete("content-type");
	headers.delete("OpenAI-Beta");
	headers.delete("openai-beta");
	headers.set("OpenAI-Beta", OPENAI_BETA_RESPONSES_WEBSOCKETS);
	headers.set("x-client-request-id", requestId);
	headers.set("session-id", requestId);
	return headers;
}
