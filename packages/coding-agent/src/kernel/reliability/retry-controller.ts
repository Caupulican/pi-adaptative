/**
 * Host-agnostic auto-retry driver.
 *
 * Owns the retry attempt counter and the abortable backoff for one agent run. It reads the
 * failure verdict from {@link classifyFailure} (fed a host-computed context-overflow flag), so
 * billing/auth are terminal and overflow routes to compaction — never to a pointless retry.
 * The controller only ever touches `agent.state.messages` (it drops the trailing assistant error
 * before retrying); durable history stays the host session's responsibility.
 *
 * Ported from AgentSession._prepareRetry / _isRetryableError so the exact event ordering and
 * exhaustion semantics carry over: the retry window is marked active (isRetrying) before the
 * start event fires, so prompts arriving inside start handlers queue as steering instead of
 * racing the retry continuation.
 */

import { isContextOverflow } from "@caupulican/pi-ai/overflow";
import type { AssistantMessage } from "@caupulican/pi-ai/types";
import type { AgentMessage } from "../types.ts";
import { type ClassifiedError, classifyFailure } from "./classifier.ts";
import { recordActiveRunInfraRetryWait } from "./infra-degradation.ts";
import { computeRetryDelayMs, RetryDelayExceededError, type RetryPolicy, sleepAbortable } from "./retry.ts";

/** The slice of an Agent the retry driver reads and mutates: just the live transcript. */
export interface RetryAgent {
	readonly state: { messages: AgentMessage[] };
}

export interface RetryStartInfo {
	attempt: number;
	maxAttempts: number;
	delayMs: number;
	errorMessage: string;
}

export interface RetryEndInfo {
	success: boolean;
	attempt: number;
	finalError?: string;
}

export interface RetryEvents {
	onRetryStart(info: RetryStartInfo): void;
	onRetryEnd(info: RetryEndInfo): void;
}

/** Runtime retry policy: the backoff shape plus the on/off switch the host resolves per call. */
export type RetryControllerPolicy = RetryPolicy & { enabled: boolean };

/** How one backoff ended: its delay `elapsed`, or the retry's signal `aborted` it first. */
export type RetryBackoffEnd = "elapsed" | "aborted";

/**
 * Waits out one backoff of `delayMs`, ending `aborted` as soon as `signal` aborts. The host injects its own so the
 * backoff runs on its clock and reports its status; a rejection is a defect of the wait and propagates.
 */
export type RetryBackoff = (delayMs: number, signal: AbortSignal) => Promise<RetryBackoffEnd>;

/** The default backoff: an abortable sleep on the system timers. */
const sleepBackoff: RetryBackoff = (delayMs, signal) =>
	sleepAbortable(delayMs, signal).then(
		(): RetryBackoffEnd => "elapsed",
		(): RetryBackoffEnd => "aborted",
	);

function hasMeaningfulAssistantProgress(message: AssistantMessage): boolean {
	return message.content.some((block) => {
		if (block.type === "text") return block.text.trim().length > 0;
		if (block.type === "thinking") return block.thinking.trim().length > 0;
		return block.type === "toolCall";
	});
}

/**
 * xAI can accept a subscription request, allocate a response id, emit an empty reasoning item,
 * and then remain silent until the quiet watchdog fires. Repeating that exact zero-progress wait
 * through every configured retry held one observed foreground run for four consecutive 10-minute
 * windows. Preserve one recovery attempt, but require real generated content before granting the
 * ordinary retry allowance. Capacity responses and stalls after real progress remain unchanged.
 */
function effectiveMaxAttempts(
	message: AssistantMessage,
	reason: ClassifiedError["reason"],
	configuredMaxAttempts: number,
): number {
	if (message.provider === "xai" && reason === "stream_stall" && !hasMeaningfulAssistantProgress(message)) {
		return Math.min(configuredMaxAttempts, 1);
	}
	return configuredMaxAttempts;
}

export class RetryController {
	private _attempt = 0;
	private _abortController: AbortController | undefined;
	private readonly agent: RetryAgent;
	private readonly getPolicy: () => RetryControllerPolicy;
	private readonly events: RetryEvents;
	private readonly getContextWindow: () => number;
	private readonly backoff: RetryBackoff;

	constructor(
		agent: RetryAgent,
		getPolicy: () => RetryControllerPolicy,
		events: RetryEvents,
		getContextWindow: () => number,
		backoff: RetryBackoff = sleepBackoff,
	) {
		this.agent = agent;
		this.getPolicy = getPolicy;
		this.events = events;
		this.getContextWindow = getContextWindow;
		this.backoff = backoff;
	}

	/** Completed retry attempts for the current run (0 when not retrying). */
	get attempt(): number {
		return this._attempt;
	}

	/** True while the start event and its backoff are in progress. */
	get isRetrying(): boolean {
		return this._abortController !== undefined;
	}

	/** Clear the attempt counter — the host calls this after a successful turn or a final failure. */
	reset(): void {
		this._attempt = 0;
	}

	/** Cancel an in-progress backoff; the pending prepareRetry resolves false. */
	abort(): void {
		this._abortController?.abort();
	}

	/**
	 * Re-send the failed request on another model at once: the host has already switched the model
	 * (the failure was about the model itself, so waiting would not help). Drops the trailing assistant
	 * error and counts one attempt against the same ceiling as a retry.
	 * @returns true if the caller should continue the agent, false when retries are off or used up.
	 */
	prepareModelSwitchRetry(message: AssistantMessage, detail: string): boolean {
		const policy = this.getPolicy();
		if (!policy.enabled) return false;
		const nextAttempt = this._attempt + 1;
		if (nextAttempt > policy.maxAttempts) return false;
		this._attempt = nextAttempt;
		// The provider's text and the host's continuation note are two sentences: a text without terminal punctuation gets a full stop.
		const reason = (message.errorMessage || "Unknown error").trim();
		const sentence = /[.!?]$/.test(reason) ? reason : `${reason}.`;
		this.startAttempt(policy.maxAttempts, 0, `${sentence} ${detail}`.trim());
		return true;
	}

	/**
	 * Announce the attempt just counted and drop the trailing assistant error from live agent state
	 * (the host session keeps it in history), so the continuation re-sends the request.
	 */
	private startAttempt(maxAttempts: number, delayMs: number, errorMessage: string): void {
		this.events.onRetryStart({ attempt: this._attempt, maxAttempts, delayMs, errorMessage });
		const messages = this.agent.state.messages;
		if (messages.length > 0 && messages[messages.length - 1].role === "assistant") {
			this.agent.state.messages = messages.slice(0, -1);
		}
	}

	classifyAssistantError(message: AssistantMessage): ClassifiedError | undefined {
		if (message.stopReason !== "error" || !message.errorMessage) return undefined;
		return classifyFailure({
			message: message.errorMessage,
			contextOverflow: isContextOverflow(message, this.getContextWindow()),
			provider: message.provider,
		});
	}

	/** Check retry eligibility without opening a retry window or sampling backoff jitter. */
	canRetry(message: AssistantMessage): boolean {
		return this.eligibleRetry(message) !== undefined;
	}

	private eligibleRetry(message: AssistantMessage) {
		const policy = this.getPolicy();
		if (!policy.enabled || this.isRetrying) return undefined;
		const classified = this.classifyAssistantError(message);
		if (!classified?.retryable) return undefined;
		const maxAttempts = effectiveMaxAttempts(message, classified.reason, policy.maxAttempts);
		const nextAttempt = this._attempt + 1;
		if (nextAttempt > maxAttempts) return undefined;

		let providerDelayMs: number | undefined;
		if (classified.retryAfterMs !== undefined) {
			try {
				providerDelayMs = computeRetryDelayMs(policy, nextAttempt, { retryAfterMs: classified.retryAfterMs });
			} catch (error) {
				if (error instanceof RetryDelayExceededError) return undefined;
				throw error;
			}
		}
		return { policy, maxAttempts, nextAttempt, providerDelayMs };
	}

	/**
	 * If retry is eligible, announce it, drop the live assistant error and wait out the backoff.
	 * @returns true if the caller should continue the agent, false otherwise.
	 */
	async prepareRetry(message: AssistantMessage): Promise<boolean> {
		const retry = this.eligibleRetry(message);
		if (!retry) return false;
		const { policy, maxAttempts, nextAttempt, providerDelayMs } = retry;
		const delayMs = providerDelayMs ?? computeRetryDelayMs(policy, nextAttempt);
		this._attempt = nextAttempt;

		// The retry window counts as active work from the instant listeners hear about it:
		// isRetrying must already be true inside onRetryStart handlers so prompts arriving there
		// queue as steering instead of racing the retry continuation.
		const abortController = new AbortController();
		this._abortController = abortController;

		let end: RetryBackoffEnd;
		const backoffStartedAt = Date.now();
		try {
			this.startAttempt(maxAttempts, delayMs, message.errorMessage || "Unknown error");
			end = await this.backoff(delayMs, abortController.signal);
		} finally {
			this._abortController = undefined;
			recordActiveRunInfraRetryWait(Math.max(0, Date.now() - backoffStartedAt));
		}
		if (end === "aborted") {
			// Aborted mid-backoff: report the cancellation and reset so the next turn starts clean.
			const attempt = this._attempt;
			this._attempt = 0;
			this.events.onRetryEnd({ success: false, attempt, finalError: "Retry cancelled" });
			return false;
		}
		return true;
	}
}
