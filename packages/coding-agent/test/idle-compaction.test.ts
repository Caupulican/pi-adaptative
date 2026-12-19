import { afterEach, expect, it, vi } from "vitest";
import {
	compactionPricingFor,
	planIdlePreparation,
	resolveEffectiveModelPricing,
} from "../src/core/compaction/early-compaction-economics.ts";
import { IdlePreparation } from "../src/core/compaction/idle-preparation.ts";
import { RuntimeGenerationAdmission } from "../src/core/util/runtime-generation-admission.ts";

afterEach(() => {
	vi.useRealTimers();
});

it("prices both lanes at the highest strictly crossed tier and includes at least the next request", () => {
	const tiers = [
		{ inputTokensAbove: 100, input: 2 },
		{ inputTokensAbove: 300, input: 4 },
		{ inputTokensAbove: 200, input: 3, output: 6 },
		{ inputTokensAbove: 200, input: 9 },
	];
	const model = {
		cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 0, tiers },
		longContextPricing: { thresholdTokens: 50, inputMultiplier: 10, outputMultiplier: 10 },
	};
	expect(resolveEffectiveModelPricing(model, 100)?.input).toBe(1);
	expect(resolveEffectiveModelPricing(model, 300)?.input).toBe(3);
	expect(resolveEffectiveModelPricing(model, 301)?.input).toBe(4);
	expect(
		compactionPricingFor({
			model,
			summarizer: model,
			summarizerSharesLane: true,
			prefixTokens: 300,
			facts: { outcome: { afterRatio: 0.5, outputRatio: 0.1 }, remainingRequests: 0 },
		}),
	).toMatchObject({
		remainingRequests: 1,
		compactedTokens: 150,
		coldUsdPerMillion: 3,
		compactedColdUsdPerMillion: 2,
		outputUsdPerMillion: 6,
	});
	expect(tiers.map((tier) => tier.input)).toEqual([2, 4, 3, 9]);
});

it("detaches a blocked wake and rejects its replay even when the next plan uses the same settings", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(0);
	const runtime = new RuntimeGenerationAdmission();
	const subscriptions = vi.spyOn(runtime, "subscribeAvailability");
	const writer = runtime.tryBeginMutation({ action: "reload" });
	const idle = new IdlePreparation();
	const prepare = vi.fn(async () => true);
	const plan = { state: "armed", prepareAt: 10, valueUsd: 1 } as const;
	idle.arm(plan, "current", runtime, prepare);
	vi.advanceTimersByTime(10);
	expect(subscriptions).toHaveBeenCalledTimes(1);
	const staleWake = subscriptions.mock.calls[0]![0];
	expect(idle.view).toEqual(plan);
	idle.disarm();
	idle.arm({ ...plan, prepareAt: 50 }, "current", runtime, prepare);
	writer.release();
	staleWake();
	vi.advanceTimersByTime(39);
	expect(idle.job).toBeUndefined();
	expect(prepare).not.toHaveBeenCalled();
	vi.advanceTimersByTime(1);
	expect(idle.view).toEqual({ state: "preparing", since: 50 });
	expect(await idle.job?.done).toBe(true);
	expect(prepare).toHaveBeenCalledTimes(1);
	expect(idle.view).toEqual({ state: "prepared", at: 50 });
	runtime.tryBeginMutation({ action: "reload" }).release();
});

it("holds a cancelled reader through cleanup and preserves the warm resume after a late result", async () => {
	vi.useFakeTimers();
	const runtime = new RuntimeGenerationAdmission();
	const writer = runtime.tryBeginMutation({ action: "reload" });
	const idle = new IdlePreparation();
	const release = Promise.withResolvers<boolean>();
	const prepare = vi.fn(() => release.promise);
	const plan = { state: "armed", prepareAt: Date.now() + 10, valueUsd: 1 } as const;
	idle.arm(plan, "current", runtime, prepare);
	vi.advanceTimersByTime(10);
	expect(idle.job).toBeUndefined();
	writer.release();
	await Promise.resolve();
	const running = idle.job!;
	expect(prepare).toHaveBeenCalledWith(running.abort.signal);
	const resume = { state: "resumed", fresh: false, at: Date.now() } as const;
	idle.cancel(resume);
	idle.cancel();
	idle.arm(plan, "other", runtime, prepare);
	expect(idle.job).toBe(running);
	expect(running.abort.signal.aborted).toBe(true);
	expect(() => runtime.tryBeginMutation({ action: "reload" })).toThrow(/in flight/);
	release.resolve(true);
	expect(await running.done).toBe(false);
	expect(idle.job).toBeUndefined();
	expect(idle.view).toEqual(resume);
	expect(prepare).toHaveBeenCalledTimes(1);
	runtime.tryBeginMutation({ action: "reload" }).release();
});

it("releases a failed preparation and a cancelled timer without leaving a runnable plan", async () => {
	vi.useFakeTimers();
	const runtime = new RuntimeGenerationAdmission();
	const idle = new IdlePreparation();
	const prepare = vi.fn(async () => {
		throw new Error("no summary");
	});
	const plan = { state: "armed", prepareAt: Date.now() + 10, valueUsd: 1 } as const;
	idle.arm(plan, "current", runtime, prepare);
	idle.cancel();
	vi.advanceTimersByTime(10);
	expect(idle.job).toBeUndefined();
	idle.arm({ ...plan, prepareAt: Date.now() + 10 }, "current", runtime, prepare);
	vi.advanceTimersByTime(10);
	await expect(idle.job?.done).rejects.toThrow("no summary");
	expect(prepare).toHaveBeenCalledTimes(1);
	runtime.tryBeginMutation({ action: "reload" }).release();
	expect(idle.view).toBeUndefined();
});

it("prices each useful return once, counts early returns, and prefers the latest equal saving", () => {
	const retainedAt = vi.fn((gap: number) => ({ retained: gap <= 50 ? 1 : 0, standardError: 0 }));
	const input = {
		prefixTokens: 100_000,
		compactedTokens: 10_000,
		summaryOutputTokens: 1_000,
		remainingRequests: 1,
		cacheReadUsdPerMillion: 1,
		coldUsdPerMillion: 10,
		outputUsdPerMillion: 1,
		summarizerSharesLane: true,
		candidateTimesMs: [50, 10, 30, 10, 200, 0, 500],
		returnGapsMs: [0, 10, 100, 200, -1, Number.NaN],
		retainedAt,
	};
	const plan = planIdlePreparation(input);
	expect(plan?.prepareAtMs).toBe(50);
	expect(plan?.valueUsd).toBeCloseTo((0.9 - 0.101) / 2);
	// Two useful returns share three preparation costs. Times at or beyond the last gap need no price.
	expect(retainedAt.mock.calls.flat().sort((a, b) => a - b)).toEqual([10, 30, 50, 100, 200]);
	retainedAt.mockClear();
	expect(planIdlePreparation({ ...input, returnGapsMs: [0, 5, 10] })).toBeUndefined();
	expect(retainedAt).not.toHaveBeenCalled();
	expect(planIdlePreparation({ ...input, retainedAt: () => undefined })).toBeUndefined();
});

it("exposes isStillValid on an in-flight preparation once the worker binds its read leaf", async () => {
	vi.useFakeTimers();
	const runtime = new RuntimeGenerationAdmission();
	const idle = new IdlePreparation();
	let valid = true;
	const release = Promise.withResolvers<boolean>();
	idle.arm(
		{ state: "armed", prepareAt: Date.now() + 10, valueUsd: 1 },
		"current",
		runtime,
		async (_signal, setValid) => {
			setValid?.(() => valid);
			return await release.promise;
		},
	);
	vi.advanceTimersByTime(10);
	await Promise.resolve();
	expect(idle.job?.isStillValid?.()).toBe(true);
	valid = false;
	expect(idle.job?.isStillValid?.()).toBe(false);
	release.resolve(false);
	await idle.job?.done;
	expect(idle.job).toBeUndefined();
});
