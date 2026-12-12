/**
 * Defines the retry backoff policy, computes retry delays from provider retry-after and jitter, and sleeps abortably on an injected timer port.
 */
import { SYSTEM_TIMER_PORT, type TimerPort } from "../timer-port.ts";

/** Retry backoff policy. jitterRatio 0 reproduces legacy fixed 2s/4s/8s behavior. */
export interface RetryPolicy {
	maxAttempts: number;
	baseDelayMs: number;
	/** Cap for locally computed exponential backoff. */
	maxDelayMs: number;
	/** Longest provider-requested wait accepted; 0 disables this bound. Defaults to maxDelayMs. */
	maxRetryAfterMs?: number;
	/** Fraction of the computed delay added as uniform random jitter (0..1). */
	jitterRatio: number;
}

/**
 * Evidence for the caps (2026-09-12 census of the owner's failure corpus, 986 classified provider
 * failures): none carried a provider-stated retry delay, so `maxRetryAfterMs` never bound; with the
 * default three attempts at a 2 s base the local backoff peaks at 8 s, so `maxDelayMs` cannot bind
 * either. The values stay as documented ceilings, not tuned constants.
 */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
	maxAttempts: 3,
	baseDelayMs: 2000,
	maxDelayMs: 120_000,
	jitterRatio: 0,
};

export interface ComputeRetryDelayOptions {
	/** Provider-suggested minimum delay (e.g. from Retry-After); wins over local backoff. */
	retryAfterMs?: number;
	/** Injectable RNG for deterministic tests. Defaults to Math.random. */
	random?: () => number;
}

export class RetryDelayExceededError extends Error {
	readonly retryAfterMs: number;
	readonly maxRetryAfterMs: number;

	constructor(retryAfterMs: number, maxRetryAfterMs: number) {
		super(
			`Provider requested ${Math.ceil(retryAfterMs / 1000)}s retry delay (max: ${Math.ceil(maxRetryAfterMs / 1000)}s).\nProvider retry directive: do not retry.`,
		);
		this.name = "RetryDelayExceededError";
		this.retryAfterMs = retryAfterMs;
		this.maxRetryAfterMs = maxRetryAfterMs;
	}
}

export function computeRetryDelayMs(
	policy: Omit<RetryPolicy, "maxAttempts">,
	attempt: number,
	opts?: ComputeRetryDelayOptions,
): number {
	if (opts?.retryAfterMs !== undefined) {
		const retryAfterMs = Math.max(0, opts.retryAfterMs);
		if (!Number.isFinite(retryAfterMs)) throw new TypeError("Provider retry delay must be finite");
		const maxRetryAfterMs = policy.maxRetryAfterMs ?? policy.maxDelayMs;
		if (maxRetryAfterMs > 0 && retryAfterMs > maxRetryAfterMs) {
			throw new RetryDelayExceededError(retryAfterMs, maxRetryAfterMs);
		}
		return retryAfterMs;
	}
	const exponential = Math.min(policy.baseDelayMs * 2 ** (Math.max(1, attempt) - 1), policy.maxDelayMs);
	if (policy.jitterRatio <= 0) return exponential;
	const random = opts?.random ?? Math.random;
	return Math.round(exponential + policy.jitterRatio * exponential * random());
}

/**
 * Abortable sleep on `timers`: resolves after ms, rejects with the abort reason if the signal fires. The pending sleep
 * keeps the process alive (a one-shot run must not exit in the middle of a backoff it is waiting out).
 */
export async function sleepAbortable(
	ms: number,
	signal?: AbortSignal,
	timers: TimerPort = SYSTEM_TIMER_PORT,
	abortReason: (signal: AbortSignal) => unknown = (s) => (s.reason instanceof Error ? s.reason : new Error("Aborted")),
): Promise<void> {
	if (signal?.aborted) throw abortReason(signal);
	let onAbort: (() => void) | undefined;
	try {
		await new Promise<void>((resolve, reject) => {
			const timer = timers.setTimeout(resolve, ms, { keepAlive: true });
			if (!signal) return;
			onAbort = () => {
				timers.clearTimeout(timer);
				reject(abortReason(signal));
			};
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
		});
	} finally {
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	}
}
