import { assistantMessageFromEvent, RequestAuthorityRefusedError } from "@caupulican/pi-ai";
import { createAssistantMessageEventStream, isFirstTokenEvent } from "@caupulican/pi-ai/event-stream";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	Model,
	ProviderResponse,
} from "@caupulican/pi-ai/types";
import { createEmptyUsage } from "@caupulican/pi-ai/usage";
import type { StreamFn } from "../../kernel/index.ts";
import { estimateProviderRequestTokens } from "../../kernel/provider-request-estimator.ts";
import { isStreamStallError, type StreamIdleOptions } from "../../kernel/reliability/index.ts";

const PERF_EWMA_ALPHA = 0.3;
const DEFERRED_HEADERS_MAX_GAP_MS = 100;
const DEFERRED_HEADERS_MIN_REQUEST_MS = 1_000;
const CLOUD_CONNECT_PROFILE_MIN_SAMPLES = 3;
const CLOUD_CONNECT_FLOOR_MS = 30_000;
const CLOUD_CONNECT_EXPECTED_MULTIPLIER = 6;
export const DEFAULT_ADAPTIVE_STREAM_IDLE_CEILING_MS = 30 * 60 * 1000;
export const MIN_PREFILL_DURATION_MS = 10;
export const MIN_DECODE_DURATION_MS = 100;
export const MIN_DECODE_TOKENS = 8;
export const MAX_DECODE_TOKENS_PER_SECOND = 5_000;

export interface ModelPerfStall {
	elapsedMs: number;
	promptTokens: number;
	consecutive: number;
	observedAt: string;
}

export interface ModelPerfProfile {
	prefillTokensPerSecond?: number;
	decodeTokensPerSecond?: number;
	loadMs?: number;
	firstProgressStall?: ModelPerfStall;
	connectStall?: ModelPerfStall;
	samples: number;
	updatedAt: string;
}

export interface ModelPerfSample {
	promptTokens?: number;
	completionTokens?: number;
	headersToFirstTokenMs?: number;
	requestToFirstTokenMs?: number;
	firstTokenToDoneMs?: number;
	loadMs?: number;
	/** Censored observation: transport connected but emitted no model token before this bound. */
	firstProgressStallMs?: number;
	/** Censored observation: the provider emitted no headers or stream event before this bound. */
	connectStallMs?: number;
	at?: string;
}

export interface AdaptiveStreamIdleInput {
	base: StreamIdleOptions;
	profile?: ModelPerfProfile;
	promptTokens: number;
	ceilingMs?: number;
	localClass?: boolean;
	provider?: string;
	/** The cloud connect budget is still at its default and may be reduced from established evidence. */
	allowCloudConnectReduction?: boolean;
}

export interface ModelPerfProfileStreamRecorder {
	modelKey: (model: Model<Api>) => string | undefined;
	recordSample: (modelKey: string, sample: ModelPerfSample) => void;
	nowMs?: () => number;
	nowIso?: () => string;
}

export function isModelPerfProfile(value: unknown): value is ModelPerfProfile {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	const samples = record.samples;
	return (
		(record.prefillTokensPerSecond === undefined || isPositiveFiniteNumber(record.prefillTokensPerSecond)) &&
		(record.decodeTokensPerSecond === undefined || isPositiveFiniteNumber(record.decodeTokensPerSecond)) &&
		(record.loadMs === undefined || isPositiveFiniteNumber(record.loadMs)) &&
		(record.firstProgressStall === undefined || isModelPerfStall(record.firstProgressStall)) &&
		(record.connectStall === undefined || isModelPerfStall(record.connectStall)) &&
		typeof samples === "number" &&
		Number.isInteger(samples) &&
		samples >= 0 &&
		typeof record.updatedAt === "string"
	);
}

export function hasUsableModelPerfSample(sample: ModelPerfSample): boolean {
	return (
		prefillRateFromSample(sample) !== undefined ||
		decodeRateFromSample(sample) !== undefined ||
		isPositiveFiniteNumber(sample.loadMs) ||
		((isPositiveFiniteNumber(sample.firstProgressStallMs) || isPositiveFiniteNumber(sample.connectStallMs)) &&
			isPositiveFiniteNumber(sample.promptTokens))
	);
}

export function updateModelPerfProfile(
	current: ModelPerfProfile | undefined,
	sample: ModelPerfSample,
	at: string = sample.at ?? new Date().toISOString(),
): ModelPerfProfile | undefined {
	const prefillRate = prefillRateFromSample(sample);
	const decodeRate = decodeRateFromSample(sample);
	const loadMs = isPositiveFiniteNumber(sample.loadMs) ? sample.loadMs : undefined;
	const firstProgressStallMs = isPositiveFiniteNumber(sample.firstProgressStallMs)
		? sample.firstProgressStallMs
		: undefined;
	const connectStallMs = isPositiveFiniteNumber(sample.connectStallMs) ? sample.connectStallMs : undefined;
	const stallPromptTokens = isPositiveFiniteNumber(sample.promptTokens) ? sample.promptTokens : undefined;
	if (
		prefillRate === undefined &&
		decodeRate === undefined &&
		loadMs === undefined &&
		(firstProgressStallMs !== undefined || connectStallMs !== undefined) &&
		stallPromptTokens !== undefined
	) {
		const stallField = connectStallMs !== undefined ? "connectStall" : "firstProgressStall";
		const elapsedMs = connectStallMs ?? firstProgressStallMs;
		if (elapsedMs === undefined) return current;
		const previous = current?.[stallField];
		const comparablePrompt =
			previous !== undefined &&
			stallPromptTokens >= previous.promptTokens / 2 &&
			stallPromptTokens <= previous.promptTokens * 2;
		return {
			...current,
			[stallField]: {
				elapsedMs,
				promptTokens: stallPromptTokens,
				consecutive: comparablePrompt ? previous.consecutive + 1 : 1,
				observedAt: at,
			},
			samples: current?.samples ?? 0,
			updatedAt: at,
		};
	}
	if (prefillRate === undefined && decodeRate === undefined && loadMs === undefined) return current;

	const previousSamples = current?.samples ?? 0;
	const validPreviousDecode =
		current?.decodeTokensPerSecond !== undefined && current.decodeTokensPerSecond <= MAX_DECODE_TOKENS_PER_SECOND
			? current.decodeTokensPerSecond
			: undefined;
	return {
		...(prefillRate !== undefined && {
			prefillTokensPerSecond: updateEwma(current?.prefillTokensPerSecond, prefillRate, previousSamples),
		}),
		...(prefillRate === undefined && current?.prefillTokensPerSecond !== undefined
			? { prefillTokensPerSecond: current.prefillTokensPerSecond }
			: {}),
		...(decodeRate !== undefined && {
			decodeTokensPerSecond: updateEwma(validPreviousDecode, decodeRate, previousSamples),
		}),
		...(decodeRate === undefined && validPreviousDecode !== undefined
			? { decodeTokensPerSecond: validPreviousDecode }
			: {}),
		...(loadMs !== undefined && { loadMs: updateEwma(current?.loadMs, loadMs, previousSamples) }),
		...(loadMs === undefined && current?.loadMs !== undefined ? { loadMs: current.loadMs } : {}),
		samples: previousSamples + 1,
		updatedAt: at,
	};
}

export function resolveAdaptiveStreamIdleOptions(input: AdaptiveStreamIdleInput): Partial<StreamIdleOptions> {
	const profile = input.profile;
	const result: Partial<StreamIdleOptions> = {};
	const localConnectDefaultMs = input.localClass
		? Math.max(input.base.connectMs, input.base.quietIdleMs)
		: input.base.connectMs;
	// Grok CLI keeps the accepted stream alive while the model is silent before its first generated
	// block. xAI therefore uses the same allowance before and after first thinking progress instead
	// of Pi's generic short first-token bound. The HTTP constraint has already bounded quietIdleMs.
	const firstProgressDefaultMs =
		input.provider === "xai"
			? Math.max(input.base.firstProgressMs, input.base.quietIdleMs)
			: input.base.firstProgressMs;
	if (firstProgressDefaultMs > input.base.firstProgressMs) result.firstProgressMs = firstProgressDefaultMs;
	const firstProgressCeilingMs = Math.max(
		firstProgressDefaultMs,
		input.ceilingMs ?? DEFAULT_ADAPTIVE_STREAM_IDLE_CEILING_MS,
	);
	const quietCeilingMs = Math.max(input.base.quietIdleMs, input.ceilingMs ?? DEFAULT_ADAPTIVE_STREAM_IDLE_CEILING_MS);
	const connectCeilingMs = Math.max(localConnectDefaultMs, input.ceilingMs ?? DEFAULT_ADAPTIVE_STREAM_IDLE_CEILING_MS);

	const expectedPrefillMs = expectedPrefillFromProfile(profile, input.promptTokens);
	if (
		input.allowCloudConnectReduction &&
		!input.localClass &&
		input.provider !== "xai" &&
		profile !== undefined &&
		profile.samples >= CLOUD_CONNECT_PROFILE_MIN_SAMPLES &&
		expectedPrefillMs !== undefined &&
		!isComparableStall(profile.connectStall, input.promptTokens)
	) {
		const profiledConnectMs = Math.max(
			CLOUD_CONNECT_FLOOR_MS,
			Math.ceil(expectedPrefillMs * CLOUD_CONNECT_EXPECTED_MULTIPLIER),
		);
		if (profiledConnectMs < input.base.connectMs) result.connectMs = profiledConnectMs;
	}
	if (expectedPrefillMs !== undefined) {
		const firstProgressMs = adaptiveBound(firstProgressDefaultMs, firstProgressCeilingMs, expectedPrefillMs);
		const currentFirstProgressMs = result.firstProgressMs ?? input.base.firstProgressMs;
		if (firstProgressMs > currentFirstProgressMs) result.firstProgressMs = firstProgressMs;
		const quietIdleMs = adaptiveBound(input.base.quietIdleMs, quietCeilingMs, expectedPrefillMs);
		if (quietIdleMs > input.base.quietIdleMs) result.quietIdleMs = quietIdleMs;
	}
	const firstProgressStall = profile?.firstProgressStall;
	if (firstProgressStall && input.promptTokens >= firstProgressStall.promptTokens / 2) {
		const nextAttemptBoundMs = Math.min(Math.ceil(firstProgressStall.elapsedMs * 2), firstProgressCeilingMs);
		const currentBoundMs = result.firstProgressMs ?? input.base.firstProgressMs;
		if (nextAttemptBoundMs > currentBoundMs) result.firstProgressMs = nextAttemptBoundMs;
	}

	if (input.localClass) {
		const expectedConnectWorkMs =
			expectedPrefillMs !== undefined ? expectedPrefillMs + (profile?.loadMs ?? 0) : profile?.loadMs;
		const connectMs =
			expectedConnectWorkMs !== undefined
				? adaptiveBound(localConnectDefaultMs, connectCeilingMs, expectedConnectWorkMs)
				: localConnectDefaultMs;
		if (connectMs > input.base.connectMs) result.connectMs = connectMs;
	}

	return result;
}

export function estimateContextPromptTokens(context: Context): number {
	return estimateProviderRequestTokens(context);
}

export function withModelPerfProfile(streamFn: StreamFn, recorder: ModelPerfProfileStreamRecorder): StreamFn {
	return async (model, context, streamOptions) => {
		const nowMs = recorder.nowMs ?? Date.now;
		const nowIso = recorder.nowIso ?? (() => new Date().toISOString());
		const requestStartedAtMs = nowMs();
		let responseHeadersAtMs: number | undefined;
		let firstTokenAtMs: number | undefined;
		let progressStallRecorded = false;
		const originalOnResponse = streamOptions?.onResponse;
		const signal = streamOptions?.signal;
		const recordProgressStall = (): void => {
			const reason = signal?.reason;
			if (
				progressStallRecorded ||
				firstTokenAtMs !== undefined ||
				!isStreamStallError(reason) ||
				(reason.phase !== "connect" && reason.phase !== "first-progress")
			) {
				return;
			}
			progressStallRecorded = true;
			const modelKey = recorder.modelKey(model);
			if (!modelKey) return;
			try {
				recorder.recordSample(modelKey, {
					promptTokens: estimateContextPromptTokens(context),
					...(reason.phase === "connect"
						? { connectStallMs: reason.elapsedMs }
						: { firstProgressStallMs: reason.elapsedMs }),
					at: nowIso(),
				});
			} catch {
				// Perf profiling must never fail the user turn.
			}
		};
		if (signal?.aborted) recordProgressStall();
		else signal?.addEventListener("abort", recordProgressStall, { once: true });
		const outer = createAssistantMessageEventStream();
		let latest = emptyAssistantMessage(model);
		let inner: Awaited<ReturnType<StreamFn>>;
		try {
			inner = await streamFn(model, context, {
				...streamOptions,
				onResponse: async (response: ProviderResponse, responseModel: Model<Api>) => {
					responseHeadersAtMs ??= nowMs();
					await originalOnResponse?.(response, responseModel);
				},
			});
		} catch (error) {
			signal?.removeEventListener("abort", recordProgressStall);
			outer.push(perfStreamFailure(latest, streamOptions?.signal?.aborted === true, error));
			return outer;
		}

		void (async () => {
			let terminalPushed = false;
			try {
				for await (const event of inner) {
					latest = assistantMessageFromEvent(event);
					if (firstTokenAtMs === undefined && isFirstTokenEvent(event)) {
						firstTokenAtMs = nowMs();
					}
					if (event.type === "done") {
						terminalPushed = true;
						recordSuccessfulStreamSample({
							completionTokens: event.message.usage.output,
							doneAtMs: nowMs(),
							firstTokenAtMs,
							model,
							nowIso,
							promptTokens:
								event.message.usage.input + event.message.usage.cacheRead + event.message.usage.cacheWrite,
							recorder,
							requestStartedAtMs,
							responseHeadersAtMs,
						});
					} else if (event.type === "error") {
						terminalPushed = true;
					}
					outer.push(event);
					if (terminalPushed) return;
				}
				outer.push(perfStreamFailure(latest, streamOptions?.signal?.aborted === true));
			} catch (error) {
				outer.push(perfStreamFailure(latest, streamOptions?.signal?.aborted === true, error));
			} finally {
				signal?.removeEventListener("abort", recordProgressStall);
			}
		})();

		return outer;
	};
}

function emptyAssistantMessage(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: createEmptyUsage(),
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function perfStreamFailure(latest: AssistantMessage, aborted: boolean, error?: unknown): AssistantMessageEvent {
	const refused = error instanceof RequestAuthorityRefusedError;
	const stopReason = aborted || refused ? "aborted" : "error";
	const detail = error instanceof Error ? `: ${error.message}` : error === undefined ? "" : `: ${String(error)}`;
	return {
		type: "error",
		reason: stopReason,
		error: {
			...latest,
			stopReason,
			...(refused
				? { diagnostics: [...(latest.diagnostics ?? []), { type: "authority_refused", timestamp: Date.now() }] }
				: {}),
			errorMessage: refused
				? error.message
				: aborted
					? `stream aborted before terminal event${detail}`
					: `stream ended without terminal event${detail}`,
		},
	};
}

function recordSuccessfulStreamSample(input: {
	model: Model<Api>;
	recorder: ModelPerfProfileStreamRecorder;
	requestStartedAtMs: number;
	responseHeadersAtMs: number | undefined;
	firstTokenAtMs: number | undefined;
	doneAtMs: number;
	promptTokens: number;
	completionTokens: number;
	nowIso: () => string;
}): void {
	if (input.firstTokenAtMs === undefined) return;
	const modelKey = input.recorder.modelKey(input.model);
	if (!modelKey) return;
	const requestToFirstTokenMs = input.firstTokenAtMs - input.requestStartedAtMs;
	const sample: ModelPerfSample = {
		promptTokens: input.promptTokens,
		completionTokens: input.completionTokens,
		requestToFirstTokenMs,
		firstTokenToDoneMs: input.doneAtMs - input.firstTokenAtMs,
		at: input.nowIso(),
	};
	if (input.responseHeadersAtMs !== undefined) {
		const headersToFirstTokenMs = input.firstTokenAtMs - input.responseHeadersAtMs;
		const headersWereEffectivelyDeferred =
			requestToFirstTokenMs >= DEFERRED_HEADERS_MIN_REQUEST_MS &&
			headersToFirstTokenMs <= DEFERRED_HEADERS_MAX_GAP_MS;
		if (!headersWereEffectivelyDeferred) sample.headersToFirstTokenMs = headersToFirstTokenMs;
	}
	if (!hasUsableModelPerfSample(sample)) return;
	try {
		input.recorder.recordSample(modelKey, sample);
	} catch {
		// Perf profiling must never fail the user turn.
	}
}

function expectedPrefillFromProfile(profile: ModelPerfProfile | undefined, promptTokens: number): number | undefined {
	const prefillRate = profile?.prefillTokensPerSecond;
	if (!profile || profile.samples < 1 || !prefillRate || promptTokens <= 0) return undefined;
	const expectedPrefillMs = (promptTokens / prefillRate) * 1000;
	return Number.isFinite(expectedPrefillMs) && expectedPrefillMs > 0 ? expectedPrefillMs : undefined;
}

function adaptiveBound(defaultMs: number, ceilingMs: number, expectedMs: number): number {
	return Math.min(Math.ceil(Math.max(defaultMs, expectedMs * 3)), ceilingMs);
}

function prefillRateFromSample(sample: ModelPerfSample): number | undefined {
	const durationMs = isPositiveFiniteNumber(sample.headersToFirstTokenMs)
		? sample.headersToFirstTokenMs
		: sample.requestToFirstTokenMs;
	if (!isPositiveFiniteNumber(durationMs) || durationMs < MIN_PREFILL_DURATION_MS) return undefined;
	return tokensPerSecond(sample.promptTokens, durationMs);
}

function decodeRateFromSample(sample: ModelPerfSample): number | undefined {
	if (!isPositiveFiniteNumber(sample.completionTokens) || sample.completionTokens < MIN_DECODE_TOKENS) {
		return undefined;
	}
	if (!isPositiveFiniteNumber(sample.firstTokenToDoneMs) || sample.firstTokenToDoneMs < MIN_DECODE_DURATION_MS) {
		return undefined;
	}
	const rate = tokensPerSecond(sample.completionTokens, sample.firstTokenToDoneMs);
	return rate !== undefined && rate <= MAX_DECODE_TOKENS_PER_SECOND ? rate : undefined;
}

function tokensPerSecond(tokens: number | undefined, durationMs: number | undefined): number | undefined {
	if (!isPositiveFiniteNumber(tokens) || !isPositiveFiniteNumber(durationMs)) return undefined;
	return tokens / (durationMs / 1000);
}

function updateEwma(previous: number | undefined, next: number, previousSamples: number): number {
	if (previous === undefined || previousSamples === 0) return next;
	return previous * (1 - PERF_EWMA_ALPHA) + next * PERF_EWMA_ALPHA;
}

function isPositiveFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isModelPerfStall(value: unknown): value is ModelPerfStall {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	return (
		isPositiveFiniteNumber(record.elapsedMs) &&
		isPositiveFiniteNumber(record.promptTokens) &&
		typeof record.consecutive === "number" &&
		Number.isSafeInteger(record.consecutive) &&
		record.consecutive > 0 &&
		typeof record.observedAt === "string"
	);
}

function isComparableStall(stall: ModelPerfProfile["connectStall"] | undefined, promptTokens: number): boolean {
	return stall !== undefined && promptTokens >= stall.promptTokens / 2 && promptTokens <= stall.promptTokens * 2;
}
