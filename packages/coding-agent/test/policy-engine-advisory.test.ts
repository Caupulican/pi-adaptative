import { afterEach, expect, it, vi } from "vitest";
import { AdvisoryPolicyEngine } from "../src/core/policy-engine/advisory-engine.ts";

afterEach(() => {
	vi.useRealTimers();
});

it.each(["timeout", "cancel"] as const)("settles on %s even if the advisory ignores its signal", async (end) => {
	vi.useFakeTimers();
	const pending = Promise.withResolvers<never>();
	const evaluator = { source: "test", evaluate: vi.fn(() => pending.promise) };
	const engine = new AdvisoryPolicyEngine({ evaluator, timeoutMs: 100 });
	const caller = new AbortController();
	const result = engine.evaluate({ action: "completion", subject: "test" }, caller.signal);
	if (end === "cancel") caller.abort(new Error("cancelled by caller"));
	else await vi.advanceTimersByTimeAsync(100);
	expect(await result).toMatchObject({
		lane: "advisory",
		source: "test",
		status: "failed_open",
		warning: end === "cancel" ? "cancelled by caller" : "Advisory policy evaluation timed out after 100ms",
	});
	expect(vi.getTimerCount()).toBe(0);
	pending.reject(new Error("late failure"));
});
