import { unwrapProviderRequestGuardError } from "../provider-request-guard.ts";
import { abortableSleep, createAbortError } from "./abort-signals.ts";
import { getProviderHeader, getServerRetryDelayMs, getStructuredAvailability } from "./error-body.ts";
import { asRecord, isNonNullObject } from "./value-guards.ts";

export const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;

export interface ProviderRetryTelemetry {
	attempts: number;
	delayMs: number;
	status?: number;
	exhausted: boolean;
}

export interface ProviderRetryOptions {
	maxRetries?: number;
	maxRetryDelayMs?: number;
	signal?: AbortSignal;
	sleep?: typeof abortableSleep;
	onRetry?: (telemetry: ProviderRetryTelemetry) => void;
	telemetry?: (telemetry: ProviderRetryTelemetry) => void;
}

export interface ProviderRetryDirective {
	/** Explicit provider override from headers or structured availability metadata. */
	shouldRetry?: boolean;
	/** Minimum provider-requested delay before another request. */
	retryAfterMs?: number;
}

type ProviderHeaders = Headers | Record<string, string | string[] | undefined>;

interface ProviderError extends Error {
	status: number | undefined;
	headers: ProviderHeaders | undefined;
	/** Structured provider body retained by SDK errors, when available. */
	error?: unknown;
}

const providerRetryDirectiveOverrides = new WeakMap<Error, ProviderRetryDirective>();

export class ProviderRateLimitError extends Error {
	readonly failureCode = "rate_limit" as const;
	readonly status: number;
	readonly headers?: ProviderHeaders;
	readonly error?: unknown;
	readonly attempts: number;
	readonly retryAfterMs?: number;
	readonly directive?: ProviderRetryDirective;

	constructor(
		message: string,
		options: {
			status?: number;
			headers?: ProviderHeaders;
			error?: unknown;
			attempts: number;
			retryAfterMs?: number;
			directive?: ProviderRetryDirective;
			cause?: unknown;
		},
	) {
		super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
		this.name = "ProviderRateLimitError";
		this.status = options.status ?? 429;
		this.headers = options.headers;
		this.error = options.error;
		this.attempts = options.attempts;
		const directive = options.directive ?? (options.cause ? getProviderRetryDirective(options.cause) : undefined);
		this.directive = directive;
		this.retryAfterMs = options.retryAfterMs ?? directive?.retryAfterMs;
		if (directive) {
			providerRetryDirectiveOverrides.set(this, directive);
		}
	}
}

function isProviderHeaders(value: unknown): value is ProviderHeaders | undefined {
	return value === undefined || isNonNullObject(value);
}

function isProviderError(error: unknown): error is ProviderError {
	if (!(error instanceof Error) || !("status" in error) || !("headers" in error)) return false;
	return (error.status === undefined || typeof error.status === "number") && isProviderHeaders(error.headers);
}

function getExplicitShouldRetry(headers: ProviderHeaders | undefined): boolean | undefined {
	const value = getProviderHeader(headers, "x-should-retry")?.trim().toLowerCase();
	if (value === "true") return true;
	if (value === "false") return false;
	return undefined;
}

function providerRetryPreference(error: ProviderError): boolean | undefined {
	const header = getExplicitShouldRetry(error.headers);
	const retryable = getStructuredAvailability(error.error)?.retryable;
	const body = typeof retryable === "boolean" ? retryable : undefined;
	return header === false || body === false ? false : (header ?? body);
}

/** Extract redacted semantic retry guidance without retaining raw provider headers. */
export function getProviderRetryDirective(error: unknown): ProviderRetryDirective | undefined {
	if (!(error instanceof Error)) return undefined;
	const override = providerRetryDirectiveOverrides.get(error);
	if (override) return override;
	if (!isProviderError(error)) return undefined;

	const shouldRetry = providerRetryPreference(error);
	const retryAfterMs = getServerRetryDelayMs(error);
	if (shouldRetry === undefined && retryAfterMs === undefined) return undefined;
	return {
		...(shouldRetry !== undefined ? { shouldRetry } : {}),
		...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
	};
}

function formatRetrySeconds(delayMs: number): string {
	const seconds = delayMs / 1000;
	return Number.isInteger(seconds) ? String(seconds) : String(Number(seconds.toFixed(3)));
}

/** Preserve retry guidance through string-only error/session boundaries. */
export function appendProviderRetryDirective(message: string, error: unknown): string {
	const directive = getProviderRetryDirective(error);
	let suffix: string | undefined;
	if (directive?.shouldRetry === false) {
		suffix = `Provider retry directive: do not retry.${
			directive.retryAfterMs !== undefined ? ` Retry after ${formatRetrySeconds(directive.retryAfterMs)}s.` : ""
		}`;
	} else if (directive?.retryAfterMs !== undefined) {
		suffix = `Provider retry directive: retry after ${formatRetrySeconds(directive.retryAfterMs)}s.`;
	} else if (directive?.shouldRetry === true) {
		suffix = "Provider retry directive: retry.";
	}
	if (!suffix || message.includes(suffix)) return message;
	return message.length > 0 ? `${message}\n${suffix}` : suffix;
}

/** Mirrors the pinned OpenAI and Anthropic SDK retry policy. */
export function isRetryableProviderError(error: unknown): boolean {
	if (!isProviderError(error)) return false;
	const shouldRetry = providerRetryPreference(error);
	if (shouldRetry !== undefined) return shouldRetry;
	if (error.status === undefined) return true;
	return error.status === 408 || error.status === 409 || error.status === 429 || error.status >= 500;
}

export function isRateLimitError(error: unknown): boolean {
	if (error instanceof ProviderRateLimitError) return true;
	if (isProviderError(error)) {
		if (error.status === 429) return true;
		if (typeof error.message === "string" && /rate.?limit|too many requests/i.test(error.message)) return true;
		const body = asRecord(error.error);
		const code = typeof body?.code === "string" ? body.code : undefined;
		if (code && /rate_limit|rate.?limit/i.test(code)) return true;
		const type = typeof body?.type === "string" ? body.type : undefined;
		if (type && /rate_limit/i.test(type)) return true;
	}
	if (
		error instanceof Error &&
		/rate.?limit|too many requests|(?<![A-Za-z0-9])429(?![A-Za-z0-9])/i.test(error.message)
	) {
		return true;
	}
	return false;
}

export class RetryDelayExceededError extends Error {}

export function validateServerRetryDelayMs(
	delayMs: number,
	maxDelayMs = DEFAULT_MAX_RETRY_DELAY_MS,
	error?: ProviderError,
): number {
	if (Number.isFinite(delayMs) && !(maxDelayMs > 0 && delayMs > maxDelayMs)) return delayMs;
	// Raw HTTP failures expose whole seconds and have no SDK cause or directive.
	const seconds = error ? formatRetrySeconds : (ms: number) => Math.ceil(ms / 1000);
	const message = `Server requested ${seconds(delayMs)}s retry delay (max: ${seconds(maxDelayMs)}s)`;
	if (!error) throw new RetryDelayExceededError(message);
	const boundedError = new RetryDelayExceededError(`${message}. ${error.message}`, { cause: error });
	providerRetryDirectiveOverrides.set(boundedError, { shouldRetry: false, retryAfterMs: delayMs });
	throw boundedError;
}

function getFallbackRetryDelayMs(retryIndex: number): number {
	const exponentialDelay = Math.min(0.5 * 2 ** retryIndex, 8) * 1000;
	return exponentialDelay * (1 - Math.random() * 0.25);
}

/**
 * Reproduce the retry behavior used by the OpenAI and Anthropic SDKs with an abortable backoff.
 * Call the SDK with `maxRetries: 0`; this helper is the sole provider-request retry owner.
 */
export async function retryProviderRequest<T>(
	request: () => Promise<T>,
	options: ProviderRetryOptions = {},
): Promise<T> {
	const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 0));
	let retriesRemaining = maxRetries;
	let attempts = 0;

	for (;;) {
		try {
			return await request();
		} catch (error) {
			const guardError = unwrapProviderRequestGuardError(error);
			if (guardError !== undefined) throw guardError;
			if (options.signal?.aborted) throw createAbortError();
			if (!isProviderError(error) || !isRetryableProviderError(error)) throw error;

			attempts++;
			const serverDelayMs = getServerRetryDelayMs(error);
			const boundedServerDelayMs =
				serverDelayMs === undefined
					? undefined
					: validateServerRetryDelayMs(serverDelayMs, options.maxRetryDelayMs, error);

			if (retriesRemaining <= 0) {
				const telemetryEvent: ProviderRetryTelemetry = {
					attempts,
					delayMs: boundedServerDelayMs ?? 0,
					status: error.status,
					exhausted: true,
				};
				options.onRetry?.(telemetryEvent);
				options.telemetry?.(telemetryEvent);

				if (isRateLimitError(error)) {
					const directive = getProviderRetryDirective(error);
					throw new ProviderRateLimitError(error.message, {
						status: error.status ?? 429,
						headers: error.headers,
						error: error.error,
						attempts,
						retryAfterMs: directive?.retryAfterMs,
						directive,
						cause: error,
					});
				}
				throw error;
			}

			const retryIndex = maxRetries - retriesRemaining;
			retriesRemaining--;
			const delayMs = boundedServerDelayMs ?? getFallbackRetryDelayMs(retryIndex);

			const telemetryEvent: ProviderRetryTelemetry = {
				attempts,
				delayMs,
				status: error.status,
				exhausted: false,
			};
			options.onRetry?.(telemetryEvent);
			options.telemetry?.(telemetryEvent);

			await (options.sleep ?? abortableSleep)(delayMs, options.signal);
		}
	}
}
