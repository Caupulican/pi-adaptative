import { afterEach, expect, it, vi } from "vitest";
import { SystemOneReviewer } from "../src/core/review/typesafe-reviewer.ts";

import { SystemOneAccessResolver, type SystemOneProviderChoice } from "../src/core/system-one/access.ts";

const getApiKey = async () => "fixture-only";

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

it("owns review evidence once and keeps expected verdicts out of the evaluation", async () => {
	const input = {
		state: { value: "before" },
		questions: { decision: { instructions: null, criteria: { yes: null, no: null }, expected: "yes" } },
	};
	const send = vi.fn<typeof fetch>(async () =>
		Response.json({
			model: "fixture",
			usage: { input_tokens: 1, output_tokens: 1 },
			answers: { decision: { type: "choice", choice: "yes", confidence: 1, probabilities: { yes: 1, no: 0 } } },
		}),
	);
	const reviewer = new SystemOneReviewer({ getApiKey, fetch: send });
	const pending = reviewer.review(input);
	input.state.value = "after";
	input.questions.decision.expected = "no";
	await expect(pending).resolves.toMatchObject({ accepted: true, expected: { decision: "yes" } });
	const sent = JSON.parse(String(send.mock.calls[0]![1]?.body));
	expect(sent.state).toEqual({ value: "before" });
	expect(sent.questions.decision).toEqual({ type: "choice", instructions: null, criteria: { yes: null, no: null } });
	input.questions.decision.expected = "unknown";
	await expect(reviewer.review(input)).rejects.toThrow("Expected verdict");
	await expect(reviewer.evaluate({ state: {}, questions: {} })).rejects.toThrow("Invalid TypeSafe evaluation");
	await expect(
		reviewer.review({
			state: {
				get value() {
					return "accessor";
				},
			},
			questions: { decision: { instructions: null, criteria: { yes: null, no: null }, expected: "yes" } },
		}),
	).rejects.toThrow("ordinary JSON data");
	expect(send).toHaveBeenCalledOnce();
});

it.each([
	["status", 10_000],
	["evaluate", 12_000],
] as const)("keeps the %s deadline and its failure contract", async (call, ms) => {
	vi.useFakeTimers();
	const entered = Promise.withResolvers<AbortSignal>();
	const reviewer = new SystemOneReviewer({
		getApiKey,
		fetch: async (_, options) =>
			new Promise<Response>((_, reject) => {
				const signal = options!.signal!;
				entered.resolve(signal);
				signal.addEventListener("abort", () => reject(signal.reason), { once: true });
			}),
	});
	const done =
		call === "status"
			? expect(reviewer.status()).resolves.toMatchObject({
					enabled: true,
					authenticationVerified: false,
					message: "TypeSafe endpoint unreachable.",
				})
			: expect(
					reviewer.evaluate({ state: {}, questions: { decision: { type: "noul", instructions: null } } }),
				).rejects.toThrow("cancelled or timed out");
	const signal = await entered.promise;
	await vi.advanceTimersByTimeAsync(ms - 1);
	expect(signal.aborted).toBe(false);
	await vi.advanceTimersByTimeAsync(1);
	expect(signal.aborted).toBe(true);
	await done;
});

it("never borrows verification from another provider or clears it on a late foreign rejection", async () => {
	let provider: SystemOneProviderChoice = "typesafe";
	const access = new SystemOneAccessResolver({ getChoice: () => provider, getApiKey });
	const entered = Promise.withResolvers<void>();
	const late = Promise.withResolvers<Response>();
	const send = vi
		.fn<typeof fetch>()
		.mockImplementationOnce(async () => {
			entered.resolve();
			return late.promise;
		})
		.mockResolvedValueOnce(new Response())
		.mockResolvedValueOnce(new Response(null, { status: 401 }));
	const reviewer = new SystemOneReviewer({ access, fetch: send });
	const previous = reviewer.status();
	await entered.promise;
	provider = "openrouter";
	await expect(reviewer.status()).resolves.toMatchObject({ authenticationVerified: true });
	late.resolve(new Response(null, { status: 403 }));
	await expect(previous).resolves.toMatchObject({ authenticationVerified: false });
	await expect(reviewer.status()).resolves.toMatchObject({ authenticationVerified: true });
	expect(send).toHaveBeenCalledTimes(2);
	provider = "typesafe";
	await expect(reviewer.status()).resolves.toMatchObject({ authenticationVerified: false });
	expect(send).toHaveBeenCalledTimes(3);
});
