import "./setup-tool-catalog.ts";
import { afterEach, expect, it, vi } from "vitest";
import type { SystemOneUsageLease, UnresolvedUsageRequest } from "../src/core/review/system-one-review-port.ts";
import { SystemOneReviewer } from "../src/core/review/typesafe-reviewer.ts";
import { SystemOneAccessResolver, type SystemOneProviderChoice } from "../src/core/system-one/access.ts";
import { SystemOneJevAdapter } from "../src/core/system-one/adapter.ts";
import { SYSTEM_ONE_GATING_TIMEOUT_MS } from "../src/core/system-one/config.ts";
import { RequestSpendBudget } from "../src/kernel/cost-contracts.ts";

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

const question = { state: {}, questions: { decision: { type: "noul" as const, instructions: null } } };
function answer() {
	return Response.json({
		model: "fixture",
		usage: { input_tokens: 1, output_tokens: 1 },
		answers: { decision: { type: "noul", noul: 0.9 } },
	});
}

it.each([
	"adapter access",
	"adapter key",
	"adapter user keys",
	"reviewer access",
	"reviewer key",
	"sensitive values",
	"status key",
])("cancels a stalled %s lookup before a usage lease or transport starts", async (stage) => {
	const caller = new AbortController();
	const entered = Promise.withResolvers<void>();
	const pending = Promise.withResolvers<never>();
	const stall = () => {
		entered.resolve();
		return pending.promise;
	};
	const access = new SystemOneAccessResolver({ getChoice: () => "typesafe", getApiKey: stall });
	const send = vi.fn<typeof fetch>();
	const begin = vi.fn(() => ({ record: vi.fn(), release: vi.fn() }));
	const reviewer = new SystemOneReviewer({
		access: stage === "reviewer access" ? access : undefined,
		getApiKey: stage === "reviewer key" || stage === "status key" ? stall : getApiKey,
		credentialBoundary: {
			redactSensitiveText: (text) => text,
			getSensitiveValues: stage === "sensitive values" ? stall : undefined,
		},
		fetch: send,
		usage: { begin },
	});
	const adapter = new SystemOneJevAdapter(reviewer, undefined, {
		access: stage === "adapter access" ? access : undefined,
		getApiKey: stage === "adapter key" ? stall : getApiKey,
		getUserKeys: stage === "adapter user keys" ? stall : undefined,
	});
	const result =
		stage === "status key" ? reviewer.status(caller.signal) : adapter.evaluate(question, { signal: caller.signal });
	await entered.promise;
	const reason = new Error("cancelled during preparation");
	caller.abort(reason);
	await expect(result).rejects.toBe(reason);
	pending.reject(new Error("late preparation failure"));
	expect(begin).not.toHaveBeenCalled();
	expect(send).not.toHaveBeenCalled();
});

it("applies the adapter deadline while its key is still pending", async () => {
	const deadline = new AbortController();
	const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
	const lookup = Promise.withResolvers<string>();
	const send = vi.fn<typeof fetch>();
	const adapter = new SystemOneJevAdapter(new SystemOneReviewer({ getApiKey, fetch: send }), undefined, {
		getApiKey: () => lookup.promise,
	});
	const result = adapter.evaluate(question, { timeoutMs: 250 });
	expect(timeout).toHaveBeenCalledWith(250);
	deadline.abort();
	await expect(result).rejects.toMatchObject({ kind: "timeout", receipts: [] });
	lookup.resolve("late-fixture");
	await Promise.resolve();
	expect(send).not.toHaveBeenCalled();
});

it("shares only compatible reviews and charges the initiating session once", async () => {
	const begin = vi.fn(() => ({
		record: vi.fn(() => ({ kind: "physically_recorded" as const })),
		release: vi.fn(),
	}));
	const send = vi.fn<typeof fetch>(async () => answer());
	const reviewer = new SystemOneReviewer({ getApiKey, fetch: send, usage: { begin } });
	const separate = new SystemOneReviewer({ getApiKey, fetch: send });
	const owner = { sessionId: "primary" };
	const [first, repeated, other] = await Promise.all([
		reviewer.evaluate(question, undefined, undefined, owner),
		reviewer.evaluate(question, undefined, undefined, { ...owner }),
		reviewer.evaluate(question, undefined, undefined, { sessionId: "secondary" }),
		separate.evaluate(question, undefined, undefined, owner),
	]);
	expect(send).toHaveBeenCalledTimes(3);
	expect(begin).toHaveBeenCalledTimes(2);
	expect(first.receipts).toHaveLength(1);
	expect(repeated.receipts).toEqual(first.receipts);
	expect(other.receipts[0]?.payload.origin?.sessionId).toBe("secondary");
	expect(first.receipts[0]?.payload.origin?.sessionId).toBe("primary");
});

it("keeps concurrent account changes and incompatible deadlines isolated", async () => {
	const send = vi.fn<typeof fetch>(async () => answer());
	const keys = vi.fn(getApiKey).mockResolvedValueOnce("other-fixture");
	const reviewer = new SystemOneReviewer({ getApiKey: keys, fetch: send });
	const evaluate = (timeoutMs: number) =>
		reviewer.evaluate(question, undefined, undefined, undefined, undefined, undefined, { timeoutMs });
	await Promise.all([evaluate(1000), evaluate(1000), evaluate(2000)]);
	expect(send).toHaveBeenCalledTimes(3);
});

it("drops a cancelled last waiter before the shared dispatch microtask can buy a review", async () => {
	const caller = new AbortController();
	const send = vi.fn<typeof fetch>(async () => answer());
	const begin = vi.fn(() => ({ record: vi.fn(), release: vi.fn() }));
	const reviewer = new SystemOneReviewer({
		getApiKey,
		fetch: send,
		usage: { begin },
		credentialBoundary: {
			redactSensitiveText: (text) => {
				queueMicrotask(() => caller.abort(new Error("left before dispatch")));
				return text;
			},
		},
	});
	await expect(reviewer.evaluate(question, caller.signal)).rejects.toThrow("left before dispatch");
	expect(send).not.toHaveBeenCalled();
	expect(begin).not.toHaveBeenCalled();
});

it("cancels a shared review only on the last departure and never reattaches to the abandoned request", async () => {
	const entered = Promise.withResolvers<AbortSignal>();
	const delayed = Promise.withResolvers<Response>();
	const send = vi
		.fn<typeof fetch>(async () => answer())
		.mockImplementationOnce(async (_, options) => {
			entered.resolve(options!.signal!);
			return delayed.promise;
		});
	const reviewer = new SystemOneReviewer({ getApiKey, fetch: send });
	const first = new AbortController();
	const second = new AbortController();
	const left = reviewer.evaluate(question, first.signal);
	const right = reviewer.evaluate(question, second.signal);
	const transport = await entered.promise;
	first.abort(new Error("first"));
	await expect(left).rejects.toThrow("first");
	expect(transport.aborted).toBe(false);
	second.abort(new Error("second"));
	expect(transport.aborted).toBe(true);
	await expect(right).rejects.toThrow("second");
	const replacement = reviewer.evaluate(question);
	await new Promise<void>((resolve) => setImmediate(resolve));
	delayed.resolve(answer());
	await expect(replacement).resolves.toMatchObject({ attempts: 1 });
	expect(send).toHaveBeenCalledTimes(2);
});

it("cancels an unread status response body and bounds stalled evaluation body reads", async () => {
	vi.useFakeTimers();
	const cancelled = vi.fn();
	const reading = Promise.withResolvers<void>();
	const send = vi
		.fn<typeof fetch>(
			async () => new Response(new ReadableStream({ pull: () => reading.resolve(), cancel: cancelled })),
		)
		.mockResolvedValueOnce(new Response(new ReadableStream({ cancel: cancelled })));
	const reviewer = new SystemOneReviewer({ getApiKey, fetch: send });
	await reviewer.status();
	expect(cancelled).toHaveBeenCalledOnce();
	const result = expect(
		reviewer.evaluate(question, undefined, undefined, undefined, undefined, undefined, { timeoutMs: 200 }),
	).rejects.toThrow("cancelled or timed out");
	await reading.promise;
	await vi.advanceTimersByTimeAsync(200);
	await result;
	expect(cancelled).toHaveBeenCalledTimes(2);
});

it.each([false, true])("settles late POST usage once without resuming the review (budgeted %s)", async (budgeted) => {
	vi.useFakeTimers();
	const started = Promise.withResolvers<void>();
	const headers = Promise.withResolvers<Response>();
	const send = vi.fn<typeof fetch>(() => {
		started.resolve();
		return headers.promise;
	});
	const record = vi.fn<SystemOneUsageLease["record"]>(() => ({ kind: "physically_recorded" }));
	const release = vi.fn();
	const beginRequest = vi.fn<NonNullable<SystemOneUsageLease["beginRequest"]>>();
	const reportUnresolvedRequest = vi.fn();
	const onResponse = vi.fn();
	const budget = budgeted ? new RequestSpendBudget(1) : undefined;
	const charge = budget && vi.spyOn(budget, "record");
	const reviewer = new SystemOneReviewer({
		getApiKey,
		fetch: send,
		usage: {
			begin: () => ({ record, release, beginRequest, cancelUndispatchedRequest: vi.fn() }),
			reportUnresolvedRequest,
		},
	});
	const origin = { sessionId: "primary", goalId: "before" };
	const result = expect(
		reviewer.evaluate(question, undefined, onResponse, origin, budget, undefined, { timeoutMs: 200 }),
	).rejects.toThrow(budgeted ? "no valid priced usage" : "cancelled or timed out");
	await started.promise;
	expect(beginRequest).toHaveBeenCalledTimes(budgeted ? 1 : 0);
	origin.goalId = "after";
	await vi.advanceTimersByTimeAsync(200);
	await result;
	expect(release).toHaveBeenCalledOnce();
	expect(beginRequest).toHaveBeenCalledOnce();
	const reservation: UnresolvedUsageRequest = beginRequest.mock.calls[0]![0];
	expect(reservation.origin).toMatchObject({ sessionId: "primary", goalId: "before" });
	expect(reportUnresolvedRequest).toHaveBeenCalledWith(reservation.requestId);
	expect(record).not.toHaveBeenCalled();
	headers.resolve(answer());
	await vi.advanceTimersByTimeAsync(0);
	expect(send).toHaveBeenCalledOnce();
	expect(onResponse).not.toHaveBeenCalled();
	expect(record).toHaveBeenCalledOnce();
	expect(record.mock.calls[0]?.[0]).toMatchObject({
		receiptId: reservation.requestId,
		origin: reservation.origin,
		attempt: 1,
		usage: { totalTokens: 2 },
	});
	if (budget) {
		expect(charge).toHaveBeenCalledWith(reservation.requestId, expect.any(Number), 2);
		expect(() => budget.assertHealthy()).toThrow("no valid priced usage");
	}
});

it.each([false, true])("bounds late response disposal and reports the adapter timeout (owned %s)", async (owned) => {
	vi.useFakeTimers();
	const started = Promise.withResolvers<void>();
	const headers = Promise.withResolvers<Response>();
	const record = vi.fn();
	const reviewer = new SystemOneReviewer({
		getApiKey,
		usage: owned
			? {
					captureOrigin: () => ({ sessionId: "primary" }),
					begin: () => ({ beginRequest: vi.fn(), record, release: vi.fn() }),
				}
			: undefined,
		fetch: () => {
			started.resolve();
			return headers.promise;
		},
	});
	const adapter = new SystemOneJevAdapter(reviewer, undefined, { getApiKey });
	const done = expect(adapter.evaluate(question)).rejects.toMatchObject({ kind: "timeout" });
	await started.promise;
	await vi.advanceTimersByTimeAsync(SYSTEM_ONE_GATING_TIMEOUT_MS);
	await done;
	const cleanup = Promise.withResolvers<void>();
	const cancel = vi.fn(() => cleanup.promise);
	headers.resolve(new Response(new ReadableStream({ cancel })));
	await vi.advanceTimersByTimeAsync(0);
	if (owned) {
		expect(cancel).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(SYSTEM_ONE_GATING_TIMEOUT_MS);
	}
	expect(cancel).toHaveBeenCalledOnce();
	expect(record).not.toHaveBeenCalled();
	cleanup.reject(new Error("upstream cleanup failed"));
});
