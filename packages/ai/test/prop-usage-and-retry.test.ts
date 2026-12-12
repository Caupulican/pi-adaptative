import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
	ANTIGRAVITY_USAGE_ACCOUNTING,
	GEMINI_API_USAGE_ACCOUNTING,
	mergeGoogleUsage,
	projectGoogleUsage,
} from "../src/providers/google-usage.ts";
import { prepareSdkRequest } from "../src/providers/provider-runtime.ts";
import type { Api, Model } from "../src/types.ts";
import { calculateCost, createEmptyUsage, parseProviderReportedCost, resolveModelCost } from "../src/usage.ts";
import { abortableSleep } from "../src/utils/abort-signals.ts";
import { getHeaderRetryDelayMs, normalizeProviderError } from "../src/utils/error-body.ts";
import {
	appendProviderRetryDirective,
	getProviderRetryDirective,
	isRetryableProviderError,
	ProviderRateLimitError,
	retryProviderRequest,
	validateServerRetryDelayMs,
} from "../src/utils/provider-retry.ts";

const NUM_RUNS = 120;
const ASYNC_NUM_RUNS = 50;

const tokenCountArb = fc.integer({ min: 0, max: 10_000_000 });
const signedTokenCountArb = fc.integer({ min: -1_000_000, max: 10_000_000 });
const rateArb = fc.double({ min: 0, max: 500, noNaN: true, noDefaultInfinity: true });

function makeTestModel(cost: Model<Api>["cost"]): Model<Api> {
	return {
		api: "openai-responses",
		provider: "openai",
		name: "test-model",
		id: "test-model",
		baseUrl: "https://unused.invalid",
		input: ["text"],
		reasoning: false,
		contextWindow: 128_000,
		maxTokens: 4096,
		cost,
	};
}

function makeProviderError(
	message: string,
	status: number | undefined,
	headers?: Record<string, string>,
): Error & { status: number | undefined; headers: Record<string, string> | undefined } {
	const error = new Error(message) as Error & {
		status: number | undefined;
		headers: Record<string, string> | undefined;
	};
	error.status = status;
	error.headers = headers;
	return error;
}

describe("usage accounting and provider retry properties", () => {
	it("computes non-negative component costs and exact total conservation in calculateCost", () => {
		fc.assert(
			fc.property(
				tokenCountArb,
				tokenCountArb,
				tokenCountArb,
				tokenCountArb,
				rateArb,
				rateArb,
				rateArb,
				rateArb,
				(input, output, cacheRead, cacheWrite, inputRate, outputRate, cacheReadRate, cacheWriteRate) => {
					const model = makeTestModel({
						input: inputRate,
						output: outputRate,
						cacheRead: cacheReadRate,
						cacheWrite: cacheWriteRate,
					});
					const usage = createEmptyUsage();
					usage.input = input;
					usage.output = output;
					usage.cacheRead = cacheRead;
					usage.cacheWrite = cacheWrite;
					usage.totalTokens = input + output + cacheRead + cacheWrite;

					const cost = calculateCost(model, usage);
					expect(cost.input).toBeGreaterThanOrEqual(0);
					expect(cost.output).toBeGreaterThanOrEqual(0);
					expect(cost.cacheRead).toBeGreaterThanOrEqual(0);
					expect(cost.cacheWrite).toBeGreaterThanOrEqual(0);
					expect(cost.total).toBeGreaterThanOrEqual(0);

					const sum = cost.input + cost.output + cost.cacheRead + cost.cacheWrite;
					expect(Math.abs(cost.total - sum)).toBeLessThanOrEqual(1e-9);
				},
			),
			{ numRuns: NUM_RUNS },
		);
	});

	it("gives multi-tiered pricing precedence over legacy longContextPricing and validates reported costs", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 500_000 }),
				fc.double({ min: 0, max: 100, noNaN: true, noDefaultInfinity: true }),
				(tokens, reported) => {
					const model: Pick<Model<Api>, "cost" | "longContextPricing"> = {
						cost: {
							input: 10,
							output: 20,
							cacheRead: 1,
							cacheWrite: 2,
							tiers: [
								{ inputTokensAbove: 50_000, input: 15, output: 30, cacheRead: 1.5, cacheWrite: 3 },
								{ inputTokensAbove: 200_000, input: 25, output: 50, cacheRead: 2.5, cacheWrite: 5 },
							],
						},
						longContextPricing: {
							thresholdTokens: 10_000,
							inputMultiplier: 10,
							outputMultiplier: 10,
						},
					};
					const resolved = resolveModelCost(model, tokens);
					if (tokens > 200_000) expect(resolved.input).toBe(25);
					else if (tokens > 50_000) expect(resolved.input).toBe(15);
					else expect(resolved.input).toBe(10);

					expect(parseProviderReportedCost(0, reported)).toBe(0);
					expect(parseProviderReportedCost(undefined, reported)).toBe(reported);
					expect(parseProviderReportedCost(null, reported)).toBe(reported);
				},
			),
			{ numRuns: NUM_RUNS },
		);
	});

	it("floors negative Google usage counts and uncached input while isolating toolUsePrompt per transport", () => {
		fc.assert(
			fc.property(
				signedTokenCountArb,
				signedTokenCountArb,
				signedTokenCountArb,
				signedTokenCountArb,
				signedTokenCountArb,
				(prompt, cached, candidates, thoughts, toolUse) => {
					const merged = mergeGoogleUsage(undefined, {
						promptTokenCount: prompt,
						cachedContentTokenCount: cached,
						candidatesTokenCount: candidates,
						thoughtsTokenCount: thoughts,
						toolUsePromptTokenCount: toolUse,
					});

					expect(merged.promptTokenCount).toBeGreaterThanOrEqual(0);
					expect(merged.cachedContentTokenCount).toBeGreaterThanOrEqual(0);
					expect(merged.candidatesTokenCount).toBeGreaterThanOrEqual(0);
					expect(merged.thoughtsTokenCount).toBeGreaterThanOrEqual(0);
					expect(merged.toolUsePromptTokenCount).toBeGreaterThanOrEqual(0);

					const gemini = projectGoogleUsage(merged, {}, GEMINI_API_USAGE_ACCOUNTING);
					const agy = projectGoogleUsage(merged, {}, ANTIGRAVITY_USAGE_ACCOUNTING);

					expect(gemini.input).toBeGreaterThanOrEqual(0);
					expect(gemini.output).toBeGreaterThanOrEqual(0);
					expect(gemini.cacheRead).toBe(merged.cachedContentTokenCount);
					expect(gemini.totalTokens).toBeGreaterThanOrEqual(0);

					expect(agy.input).toBe(
						Math.max(0, (merged.promptTokenCount ?? 0) - (merged.cachedContentTokenCount ?? 0)),
					);
					expect(gemini.input).toBe(agy.input + (merged.toolUsePromptTokenCount ?? 0));
					expect(agy.output).toBe(gemini.output);
				},
			),
			{ numRuns: NUM_RUNS },
		);
	});

	it("displays and schedules the longest applicable provider delay", () => {
		const error = Object.assign(makeProviderError("busy", 429, { "Retry-After": "1" }), {
			error: { error: { availability: { retry_after: 10 } } },
		});
		expect(normalizeProviderError(error).retryAfterMs).toBe(10_000);
		expect(getProviderRetryDirective(error)?.retryAfterMs).toBe(10_000);
		const wrapped = Object.assign(new Error("wrapped"), { statusCode: 429, headers: { "Retry-After": ["3"] } });
		expect(normalizeProviderError(wrapped).retryAfterMs).toBe(3000);
		expect(getProviderRetryDirective(wrapped)).toBeUndefined();
	});

	it("keeps uncapped retries pending and cancellable beyond a native timer interval", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		try {
			const controller = new AbortController();
			const delay = validateServerRetryDelayMs(3_000_000_000, 0);
			const sleep = abortableSleep(delay, controller.signal);
			await vi.advanceTimersByTimeAsync(2_147_483_647);
			expect(vi.getTimerCount()).toBe(1);
			controller.abort();
			await expect(sleep).rejects.toMatchObject({ name: "AbortError" });
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps whole-value HTTP parsing and refuses overflowing retry intervals", () => {
		const headers = new Headers({ "retry-after-ms": "50ms", "retry-after": "2" });
		expect(getHeaderRetryDelayMs(headers)).toBe(50);
		expect(getHeaderRetryDelayMs(headers, Number)).toBe(2000);
		const delay = getHeaderRetryDelayMs(new Headers({ "retry-after": "1e308" }), Number);
		expect(delay).toBe(Infinity);
		expect(() => validateServerRetryDelayMs(delay!, undefined)).toThrow("Server requested");
		expect(() => validateServerRetryDelayMs(delay!, 0)).toThrow("Server requested");
	});

	it.each([true, false])("lets a retry refusal win when header preference is %s", (header) => {
		const error = Object.assign(makeProviderError("conflict", 503, { "x-should-retry": String(header) }), {
			error: { availability: { retryable: !header } },
		});
		expect(getProviderRetryDirective(error)?.shouldRetry).toBe(false);
		expect(isRetryableProviderError(error)).toBe(false);
	});

	it("preserves retry directives idempotently and rejects delays above maxRetryDelayMs", () => {
		fc.assert(
			fc.property(
				fc.string({ maxLength: 40 }),
				fc.constantFrom(undefined, 400, 408, 409, 429, 500, 503),
				fc.constantFrom(undefined, "true", "false"),
				fc.integer({ min: 0, max: 120_000 }),
				fc.integer({ min: 1, max: 60_000 }),
				(message, status, shouldRetryHeader, delayMs, maxDelayMs) => {
					const headers: Record<string, string> = { "retry-after-ms": String(delayMs) };
					if (shouldRetryHeader !== undefined) headers["x-should-retry"] = shouldRetryHeader;
					const err = makeProviderError("provider error", status, headers);

					if (shouldRetryHeader === "false") {
						expect(isRetryableProviderError(err)).toBe(false);
					} else if (shouldRetryHeader === "true") {
						expect(isRetryableProviderError(err)).toBe(true);
					} else {
						const expected =
							status === undefined || status === 408 || status === 409 || status === 429 || status >= 500;
						expect(isRetryableProviderError(err)).toBe(expected);
					}

					const appendedOnce = appendProviderRetryDirective(message, err);
					const appendedTwice = appendProviderRetryDirective(appendedOnce, err);
					expect(appendedTwice).toBe(appendedOnce);

					if (delayMs > maxDelayMs) {
						let caught: unknown;
						try {
							validateServerRetryDelayMs(delayMs, maxDelayMs, err);
						} catch (thrown) {
							caught = thrown;
						}
						expect(caught).toBeInstanceOf(Error);
						const directive = getProviderRetryDirective(caught);
						expect(directive?.shouldRetry).toBe(false);
						expect(directive?.retryAfterMs).toBe(delayMs);
					} else {
						expect(validateServerRetryDelayMs(delayMs, maxDelayMs, err)).toBe(delayMs);
					}
				},
			),
			{ numRuns: NUM_RUNS },
		);
	});

	it("keeps retries in Pi and reuses the original SDK timeout and signal on every attempt", async () => {
		const signal = new AbortController().signal;
		const options = { signal, maxRetries: 1 };
		const send = prepareSdkRequest(options, { timeoutMs: 321, maxRetries: 0 });
		options.maxRetries = 0;
		const seen: unknown[] = [];
		await expect(
			send(async (request) => {
				seen.push(request);
				if (seen.length === 1) throw makeProviderError("rate limited", 429, { "retry-after-ms": "0" });
				return "ok";
			}),
		).resolves.toBe("ok");
		expect(seen).toEqual([
			{ signal, timeout: 321, maxRetries: 0 },
			{ signal, timeout: 321, maxRetries: 0 },
		]);
		expect(seen[0]).toBe(seen[1]);
	});

	it("bounds retryProviderRequest attempts to maxRetries + 1 and stops immediately on abort", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 0, max: 3 }),
				fc.integer({ min: 0, max: 5 }),
				fc.boolean(),
				async (maxRetries, failCount, abortAfterFirst) => {
					const controller = new AbortController();
					let calls = 0;
					const telemetryEvents: number[] = [];

					const run = retryProviderRequest(
						async () => {
							calls++;
							if (calls <= failCount) {
								if (abortAfterFirst && calls === 1) {
									controller.abort();
								}
								throw makeProviderError("rate limited", 429, { "retry-after-ms": "0" });
							}
							return "ok";
						},
						{
							maxRetries,
							signal: controller.signal,
							telemetry: (event) => telemetryEvents.push(event.attempts),
						},
					);

					if (failCount === 0) {
						await expect(run).resolves.toBe("ok");
						expect(calls).toBe(1);
						expect(telemetryEvents).toEqual([]);
					} else if (abortAfterFirst) {
						await expect(run).rejects.toMatchObject({ name: "AbortError" });
						expect(calls).toBe(1);
					} else if (failCount <= maxRetries) {
						await expect(run).resolves.toBe("ok");
						expect(calls).toBe(failCount + 1);
						expect(telemetryEvents.length).toBe(failCount);
					} else {
						await expect(run).rejects.toBeInstanceOf(ProviderRateLimitError);
						expect(calls).toBe(maxRetries + 1);
						expect(telemetryEvents.length).toBe(maxRetries + 1);
					}
				},
			),
			{ numRuns: ASYNC_NUM_RUNS },
		);
	});
});
