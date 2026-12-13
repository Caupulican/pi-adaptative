/**
 * Silence/idle watchdogs for the reliability kernel.
 *
 * A silence watchdog bounds "running but mute" — it never bounds total runtime,
 * so long tasks that produce output are never killed (autonomy constraint).
 */

import { recordActiveRunInfraStall } from "./infra-degradation.ts";

export interface SilenceWatchdog {
	/** Report activity (output chunk / stream event); resets the countdown.
	 *  Pass silenceMs to also change the bound for this and subsequent countdowns. */
	touch(silenceMs?: number): void;
	/** Stop permanently (normal completion). Idempotent. */
	disarm(): void;
}

export interface SilenceWatchdogOptions {
	silenceMs: number;
	/** Fired at most once, after silenceMs with no touch(). The watchdog self-disarms. */
	onSilence: () => void;
}

export function createSilenceWatchdog(opts: SilenceWatchdogOptions): SilenceWatchdog {
	let timer: NodeJS.Timeout | undefined;
	let disarmed = false;
	let currentSilenceMs = opts.silenceMs;

	const arm = () => {
		timer = setTimeout(() => {
			disarmed = true;
			timer = undefined;
			opts.onSilence();
		}, currentSilenceMs);
		// Never keep the host process alive just for a watchdog.
		timer.unref?.();
	};

	arm();

	return {
		touch(silenceMs?: number): void {
			if (disarmed) return;
			if (silenceMs !== undefined) currentSilenceMs = silenceMs;
			if (timer) clearTimeout(timer);
			arm();
		},
		disarm(): void {
			disarmed = true;
			if (timer) clearTimeout(timer);
			timer = undefined;
		},
	};
}

// --- Stream-idle watchdog (wraps a StreamFn) -------------------------------

import { assistantMessageFromEvent as partialFromEvent } from "@caupulican/pi-ai";
import { createAssistantMessageEventStream } from "@caupulican/pi-ai/event-stream";
import { probeRequestAuthorityRefusal, RequestAuthorityRefusedError } from "@caupulican/pi-ai/stream";
import type { Api, AssistantMessage, AssistantMessageEvent, Model, ProviderResponse } from "@caupulican/pi-ai/types";
import { createEmptyUsage } from "@caupulican/pi-ai/usage";
import { harnessLog } from "../harness-log.ts";
import type { StreamFn } from "../loop-config.ts";

export type StallPhase = "connect" | "first-progress" | "quiet" | "active";

/** Structured abort reason shared with profilers; the user-facing message remains stable. */
export class StreamStallError extends Error {
	readonly phase: StallPhase;
	readonly elapsedMs: number;

	constructor(phase: StallPhase, elapsedMs: number) {
		super(`stream stalled: no events for ${elapsedMs}ms (${phase} phase)`);
		this.name = "StreamStallError";
		this.phase = phase;
		this.elapsedMs = elapsedMs;
	}
}

export function isStreamStallError(value: unknown): value is StreamStallError {
	return value instanceof StreamStallError;
}

export interface StreamIdleOptions {
	/**
	 * Output repetition guard: when the trailing `outputRepetitionWindowChars` of generated text
	 * already occur this many times in the recent output, the response is a runaway and the stream
	 * is ended with an `output runaway` error. Measured live, one model streamed a single sentence
	 * for twenty-three minutes and 486 KB before any bound applied. 0 disables the guard.
	 */
	outputRepetitionRepeats?: number;
	/** Size of the repeated window the guard looks for. */
	outputRepetitionWindowChars?: number;
	/** Max ms to wait for the FIRST event (connection/first-token allowance). */
	connectMs: number;
	/** Max ms without further model progress after text or tool-call output. */
	activeIdleMs: number;
	/** Max ms after transport confirmation until the first non-empty model delta.
	 *  Headers and structural start frames prove connectivity, not generation progress. */
	firstProgressMs: number;
	/** Max ms without further model progress after non-empty thinking. Deep-thinking
	 *  models legitimately sit here for minutes, so this bound is deliberately generous. */
	quietIdleMs: number;
	/** Fired once when a stall is detected, before the inner request is aborted. */
	onStall?: (info: { phase: StallPhase; elapsedMs: number }) => void;
}

/** Defaults: connect 120s / first progress 120s / active 180s / quiet 600s. The quiet bound must stay
 *  below the HTTP dispatcher idle timeout (see coding-agent http-dispatcher.ts, 660s) or the
 *  HTTP layer would kill quiet-but-healthy streams before this watchdog ever sees the gap. */
export const DEFAULT_STREAM_IDLE: StreamIdleOptions = {
	outputRepetitionRepeats: 6,
	outputRepetitionWindowChars: 200,
	connectMs: 120_000,
	firstProgressMs: 120_000,
	activeIdleMs: 180_000,
	quietIdleMs: 600_000,
};

/** Defaults for a cloud provider: connect 120s / first progress 120s / active 120s / quiet 300s.
 *  A hosted stream that goes silent is dead or wedged; the minutes of legitimate silence that
 *  {@link DEFAULT_STREAM_IDLE} allows are a property of a CPU-served local model loading and
 *  prefilling, not of a cloud endpoint. Connect stays at 120s because first-token waits of 65s
 *  were measured on xAI at high reasoning, and the quiet bound still has to sit below the HTTP
 *  dispatcher idle timeout. Hosts pick the set with the model's class; see the coding-agent
 *  session's stall resolver and `retry.stall.{local,cloud}`. */
export const DEFAULT_CLOUD_STREAM_IDLE: StreamIdleOptions = {
	...DEFAULT_STREAM_IDLE,
	connectMs: 120_000,
	activeIdleMs: 120_000,
	quietIdleMs: 300_000,
};

/** Re-resolved at the start of every request, so hosts can wire live-tunable settings. */
export type StreamIdleOptionsResolver = (...args: Parameters<StreamFn>) => Partial<StreamIdleOptions>;

/**
 * How many times the trailing window of generated text occurs in the recent output, when that
 * count reaches the guard's threshold; undefined otherwise. Text, thinking, and raw streaming
 * tool arguments all count, even when partial JSON parsing has stopped making progress.
 */
export const DEFAULT_OUTPUT_REPETITION_REPEATS = 6;
export const DEFAULT_OUTPUT_REPETITION_WINDOW_CHARS = 200;

/** An ordered-list marker: a number followed by "." or ")" and whitespace, not part of a word or version. */
const ORDERED_LIST_MARKER_RE = /(?<![\w.])\d+[.)](?=\s)/g;
const CALLER_ABORT_TERMINAL_GRACE_MS = 1_000;

function outputRepetition(text: string, opts: StreamIdleOptions): number | undefined {
	const repeatsNeeded = opts.outputRepetitionRepeats ?? DEFAULT_OUTPUT_REPETITION_REPEATS;
	const window = opts.outputRepetitionWindowChars ?? DEFAULT_OUTPUT_REPETITION_WINDOW_CHARS;
	if (!(repeatsNeeded > 0) || !(window > 0)) return undefined;
	if (text.length < window * repeatsNeeded) return undefined;
	// Compare with ordered-list markers collapsed: an enumerated loop ("2. retry the step",
	// "3. retry the step", ... "513. retry the step") changes only its marker per repetition and
	// slipped past an exact match for 16.7k tokens and three minutes (measured live). Only the
	// marker is collapsed, never every digit: rows that differ in their numbers alone (a table, a
	// log with timestamps) are ordinary output and must keep streaming.
	const recent = text.slice(-window * repeatsNeeded * 2).replace(ORDERED_LIST_MARKER_RE, "#.");
	const tail = recent.slice(-window);
	let count = 0;
	let from = 0;
	for (;;) {
		const at = recent.indexOf(tail, from);
		if (at === -1) break;
		count++;
		from = at + 1;
		if (count >= repeatsNeeded) return count;
	}
	return undefined;
}

/** Sample hot deltas, and always check the threshold crossing and the end of a block. */
function repetitionProbe(opts: StreamIdleOptions) {
	const window = opts.outputRepetitionWindowChars ?? DEFAULT_OUTPUT_REPETITION_WINDOW_CHARS;
	const repeatsNeeded = opts.outputRepetitionRepeats ?? DEFAULT_OUTPUT_REPETITION_REPEATS;
	const threshold = window * repeatsNeeded;
	const retainedChars = threshold * 2;
	const sampleChars = Math.min(256, threshold);
	const blocks = new Map<number, { chars: number; deltas: number; checked: boolean; rawToolText?: string }>();
	return (message: AssistantMessage, event: AssistantMessageEvent): number | undefined => {
		if (!(window > 0) || !(repeatsNeeded > 0) || !Number.isFinite(retainedChars) || !("contentIndex" in event))
			return undefined;
		const block = message.content[event.contentIndex];
		if (!block) return undefined;
		let state = blocks.get(event.contentIndex);
		if (!state) {
			state = { chars: 0, deltas: 0, checked: false };
			blocks.set(event.contentIndex, state);
		}
		if (event.type === "toolcall_delta") {
			state.rawToolText =
				event.delta.length >= retainedChars
					? event.delta.slice(-retainedChars)
					: ((state.rawToolText ?? "") + event.delta).slice(-retainedChars);
		}
		const text =
			block.type === "text" ? block.text : block.type === "thinking" ? block.thinking : (state.rawToolText ?? "");
		if ("delta" in event) {
			state.chars += event.delta.length;
			state.deltas++;
			if (!state.checked && text.length < threshold) return undefined;
			if (state.checked && state.chars < sampleChars && state.deltas < 16) return undefined;
		} else {
			blocks.delete(event.contentIndex);
		}
		// The provider may coalesce the last JSON token and its padding into a single delta.
		let repeats = outputRepetition(block.type === "toolCall" ? text.trimEnd() : text, opts);
		if (repeats === undefined && block.type === "toolCall") {
			repeats = outputRepetition(
				Object.values(block.arguments ?? {})
					.filter((value): value is string => typeof value === "string")
					.join("\n"),
				opts,
			);
		}
		state.checked = true;
		state.chars = 0;
		state.deltas = 0;
		return repeats;
	};
}

/**
 * Wrap a StreamFn so a silently dead connection cannot wedge a turn forever.
 *
 * Phase-aware: `connectMs` bounds the wait for transport confirmation,
 * `firstProgressMs` bounds headers and structural frames that contain no model output,
 * `quietIdleMs` covers silence after non-empty thinking, and `activeIdleMs` covers
 * silence after text or tool-call output. This keeps detection fast where silence is
 * anomalous without killing healthy deep-thinking or compaction-sized requests.
 * No bound ever limits total runtime (autonomy constraint).
 *
 * On stall, the inner request is aborted and the returned stream resolves immediately
 * with a synthetic `AssistantMessage` (`stopReason: "error"`, `errorMessage: "stream
 * stalled: no events for <n>ms (<phase> phase)"`) — the `stream stalled` phrasing is
 * what `classifyFailure` maps to a retryable `stream_stall`, so the host's
 * retry/failover path takes it from there.
 *
 * Options may be a resolver function; it is re-invoked at the start of every request,
 * so settings changes apply without rewrapping.
 *
 * A caller-initiated abort (via the options `signal`) is never treated as a stall: it
 * is chained into the wrapper's own controller. The inner stream's abort result is
 * forwarded untouched when it provides one; if it just ends, the wrapper synthesizes
 * an aborted terminal event so the returned stream always settles.
 */
export function withStreamIdleWatchdog(
	streamFn: StreamFn,
	options?: Partial<StreamIdleOptions> | StreamIdleOptionsResolver,
): StreamFn {
	return (model, context, streamOptions) => {
		const resolved = typeof options === "function" ? options(model, context, streamOptions) : options;
		const cleaned: Partial<StreamIdleOptions> = {};
		if (resolved) {
			for (const [key, val] of Object.entries(resolved)) {
				if (val !== undefined) {
					(cleaned as any)[key] = val;
				}
			}
		}
		const opts = { ...DEFAULT_STREAM_IDLE, ...cleaned };

		const controller = new AbortController();
		const callerSignal = streamOptions?.signal;
		let callerAborted = callerSignal?.aborted ?? false;
		const outer = createAssistantMessageEventStream();
		let readySettled = false;
		let resolveReady: (stream: typeof outer) => void = () => {};
		const ready = new Promise<typeof outer>((resolve) => {
			resolveReady = resolve;
		});
		const settleReady = () => {
			if (readySettled) return;
			readySettled = true;
			resolveReady(outer);
		};

		// Seeded so a connect-phase stall (no event ever arrived) still has a base message
		// to report on; overwritten with the latest real snapshot once events start flowing.
		let latest: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: createEmptyUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		let streamSetupSettled = false;
		let dispatchState: "pre_send" | "unknown" | "wire_sent" = "pre_send";
		let terminalPushed = false;
		let detachPending: (() => void) | undefined;
		const untilTerminal = <T>(pending: PromiseLike<T>): Promise<T | undefined> =>
			new Promise((resolve, reject) => {
				if (terminalPushed) resolve(undefined);
				else detachPending = () => resolve(undefined);
				void pending.then(resolve, reject);
			});
		const checkRepetition = repetitionProbe(opts);
		let abortSettlementTimer: NodeJS.Timeout | undefined;
		const clearAbortSettlementTimer = () => {
			if (abortSettlementTimer) clearTimeout(abortSettlementTimer);
			abortSettlementTimer = undefined;
		};
		const settleTerminal = (event: Extract<AssistantMessageEvent, { type: "done" | "error" }>) => {
			if (terminalPushed) return;
			terminalPushed = true;
			detachPending?.();
			detachPending = undefined;
			transportObserver.notify = undefined;
			clearAbortSettlementTimer();
			watchdog.disarm();
			callerSignal?.removeEventListener("abort", onCallerAbort);
			outer.push(event);
			settleReady();
		};
		const pushFailure = (error?: unknown) => {
			if (terminalPushed) return;
			const refused = error instanceof RequestAuthorityRefusedError;
			const stopReason = callerAborted || refused ? "aborted" : "error";
			const detail = error instanceof Error ? `: ${error.message}` : error === undefined ? "" : `: ${String(error)}`;
			settleTerminal({
				type: "error",
				reason: stopReason,
				error: {
					...latest,
					stopReason,
					...(refused
						? {
								diagnostics: [
									...(latest.diagnostics ?? []),
									{ type: "authority_refused", timestamp: Date.now() },
								],
							}
						: {}),
					errorMessage: refused
						? error.message
						: callerAborted
							? `stream aborted before terminal event${detail}`
							: `stream ended without terminal event${detail}`,
				},
			});
		};

		// Both fields describe the armed deadline. Structural frames leave it alone.
		let currentPhase: StallPhase = "connect";
		let currentBoundMs = opts.connectMs;

		// Emits the stall result directly (rather than after the inner loop finishes) so a
		// connection that never resolves at all still yields a result promptly — providers
		// are contractually expected to end their stream after abort, but the watchdog does
		// not depend on that to report the stall itself.
		const stall = (phase: StallPhase, elapsedMs: number) => {
			if (callerAborted || terminalPushed) return;
			recordActiveRunInfraStall(elapsedMs);
			const stallError = new StreamStallError(phase, elapsedMs);
			const message: AssistantMessage = {
				...latest,
				stopReason: "error",
				errorMessage: stallError.message,
			};
			settleTerminal({ type: "error", reason: "error", error: message });
			try {
				opts.onStall?.({ phase, elapsedMs });
			} catch (error) {
				harnessLog.warn("provider", "a stream stall observer failed", () => ({
					phase,
					elapsedMs,
					error: error instanceof Error ? error.message : String(error),
				}));
			} finally {
				controller.abort(stallError);
			}
		};

		const watchdog = createSilenceWatchdog({
			silenceMs: opts.connectMs,
			onSilence: () => stall(currentPhase, currentBoundMs),
		});
		const markTransportConfirmed = () => {
			dispatchState = "wire_sent";
			if (callerAborted || terminalPushed || currentPhase !== "connect") return;
			currentPhase = "first-progress";
			currentBoundMs = opts.firstProgressMs;
			watchdog.touch(opts.firstProgressMs);
		};
		const originalOnResponse = streamOptions?.onResponse;
		const originalProviderResponseObserver = streamOptions?.providerResponseObserver;
		const transportObserver = {
			notify: async (response: ProviderResponse, responseModel: Model<Api>) => {
				markTransportConfirmed();
				await originalOnResponse?.(response, responseModel);
			},
		} as { notify?: typeof originalOnResponse };
		const pushAbortFallback = () => {
			abortSettlementTimer = undefined;
			if (!callerAborted || terminalPushed) return;
			const refusal =
				dispatchState === "pre_send"
					? probeRequestAuthorityRefusal(streamOptions?.requestGuard, model, streamOptions?.apiKey)
					: undefined;
			settleTerminal({
				type: "error",
				reason: "aborted",
				error: {
					...latest,
					stopReason: "aborted",
					...(refusal
						? {
								diagnostics: [
									...(latest.diagnostics ?? []),
									{ type: "authority_refused", timestamp: Date.now() },
								],
							}
						: {}),
					errorMessage: refusal
						? refusal.message
						: streamSetupSettled
							? "stream aborted before terminal event"
							: "stream aborted before terminal event during stream setup",
				},
			});
		};
		const onCallerAbort = () => {
			callerAborted = true;
			watchdog.disarm();
			controller.abort(callerSignal?.reason);
			if (!streamSetupSettled) {
				pushAbortFallback();
				return;
			}
			abortSettlementTimer = setTimeout(pushAbortFallback, CALLER_ABORT_TERMINAL_GRACE_MS);
			abortSettlementTimer.unref?.();
		};
		if (callerAborted) {
			onCallerAbort();
			return ready;
		}
		callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

		void (async () => {
			try {
				const inner = await untilTerminal(
					Promise.resolve(
						streamFn(model, context, {
							...streamOptions,
							signal: controller.signal,
							onResponse: (response, responseModel) => transportObserver.notify?.(response, responseModel),
							...(originalProviderResponseObserver
								? {
										providerResponseObserver: {
											begin: (requestModel, requestSignal) => {
												if (dispatchState === "pre_send") dispatchState = "unknown";
												const ticket = originalProviderResponseObserver.begin(requestModel, requestSignal);
												return {
													complete: (message) => ticket.complete(message),
													failed: (error) => ticket.failed(error),
													markPreWire: () => {
														if (dispatchState !== "wire_sent") dispatchState = "pre_send";
														ticket.markPreWire?.();
													},
													markWireSent: () => {
														dispatchState = "wire_sent";
														ticket.markWireSent?.();
													},
												};
											},
										},
									}
								: {}),
						}),
					),
				);
				detachPending = undefined;
				if (!inner) return;
				streamSetupSettled = true;
				settleReady();

				// A setup promise may resolve after a connect stall or caller abort. The outer
				// stream is already terminal in that case, so never attach a late event pump.
				if (terminalPushed || callerAborted) return;
				const completedBlocks = new Set<number>();
				const iterator = inner[Symbol.asyncIterator]();
				try {
					for (;;) {
						const next = await untilTerminal(iterator.next());
						detachPending = undefined;
						if (terminalPushed || !next) return;
						if (next.done) break;
						const event = next.value;
						if (event.type === "done" || event.type === "error") {
							settleTerminal(event);
							return;
						}
						latest = partialFromEvent(event);
						if (!callerAborted) {
							const phase = eventProgressPhase(event, completedBlocks);
							if (phase === undefined) {
								markTransportConfirmed();
							} else {
								const repeats = checkRepetition(latest, event);
								if (repeats !== undefined) {
									settleTerminal({
										type: "error",
										reason: "error",
										error: {
											...latest,
											stopReason: "error",
											errorMessage: `output runaway: the last ${opts.outputRepetitionWindowChars ?? DEFAULT_OUTPUT_REPETITION_WINDOW_CHARS} characters repeated ${repeats} times`,
										},
									});
									controller.abort();
									return;
								}
								currentPhase = phase;
								currentBoundMs = phase === "quiet" ? opts.quietIdleMs : opts.activeIdleMs;
								watchdog.touch(currentBoundMs);
							}
						}
						outer.push(event);
					}
					pushFailure();
				} finally {
					void Promise.resolve(iterator.return?.()).catch(() => undefined);
				}
			} catch (error) {
				pushFailure(error);
			}
		})();

		return ready;
	};
}

function eventProgressPhase(
	event: AssistantMessageEvent,
	completedBlocks: Set<number>,
): "quiet" | "active" | undefined {
	switch (event.type) {
		case "text_delta":
		case "toolcall_delta":
		case "thinking_delta":
			if (event.delta.length === 0 || completedBlocks.has(event.contentIndex)) return undefined;
			// A provider can keep sending JSON padding after its last useful argument. Padding alone neither
			// renews the deadline nor proves a runaway, even when a valid JSON value has a long whitespace suffix.
			if (event.type === "toolcall_delta" && !/\S/u.test(event.delta)) return undefined;
			return event.type === "thinking_delta" ? "quiet" : "active";
		case "text_end":
		case "thinking_end":
		case "toolcall_end":
			if (completedBlocks.has(event.contentIndex)) return undefined;
			completedBlocks.add(event.contentIndex);
			if (event.type !== "toolcall_end" && event.content.length === 0) return undefined;
			return event.type === "thinking_end" ? "quiet" : "active";
		default:
			return undefined;
	}
}
