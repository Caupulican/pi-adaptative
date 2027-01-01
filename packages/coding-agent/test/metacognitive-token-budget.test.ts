/** Steering prices a semantic input delta from settled, model-matched requests in this lane only. */
import { type Context, createEmptyUsage } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { ContextPipeline, type ContextPipelineDeps } from "../src/core/context-pipeline.ts";
import type { WorkerAttemptExecutorOptions } from "../src/core/delegation/worker-attempt-executor.ts";
import { createWorkerAttemptRequestPlanner } from "../src/core/delegation/worker-attempt-request-planner.ts";
import { MetacognitiveSteering } from "../src/core/execution/metacognitive-delivery.ts";
import type { MetacognitiveInterventionRow } from "../src/core/operator-projection/decision-ledger-store.ts";
import { ModelTokenBudget, TokenBudget } from "../src/kernel/compaction/token-budget.ts";
import type { AgentContextPlan, AgentContextWire, SettledProviderTurn } from "../src/kernel/loop-config.ts";
import {
	estimateProviderRequestTokens,
	measureProviderRequestChars,
} from "../src/kernel/provider-request-estimator.ts";
import type { AgentRequestId } from "../src/kernel/types.ts";

const first = { provider: "fixture", id: "first" };
const second = { provider: "fixture", id: "second" };

function response(requestId: string, model = first, requestChars = 500): SettledProviderTurn {
	return {
		requestId: requestId as AgentRequestId,
		requestChars,
		assistant: {
			role: "assistant",
			provider: model.provider,
			model: model.id,
			api: "openai-completions",
			timestamp: 1,
			content: [],
			stopReason: "stop",
			usage: { ...createEmptyUsage(), input: 10, cacheRead: 75, cacheWrite: 15, output: 900, totalTokens: 1000 },
		},
		verificationBlocksCompletion: true,
		toolResults: [],
	};
}

function wire(requestId: string, model = first): AgentContextWire {
	return { requestId: () => requestId as AgentRequestId, model };
}

function accept(plan: AgentContextPlan, turn?: SettledProviderTurn) {
	plan.commit?.();
	plan.acceptProviderHistory?.();
	if (turn) plan.observeSettledTurn?.(turn);
}

it("measures the exact serialized semantic frame, omitting image-priced readings", () => {
	const context: Context = {
		systemPrompt: 'A quoted "word".',
		messages: [{ role: "user", timestamp: 4, content: "A newline\n🙂" }],
		tools: [],
	};
	expect(measureProviderRequestChars(context)).toBe(
		JSON.stringify({ ...context, messages: [{ role: "user", content: "A newline\n🙂" }] }).length,
	);
	context.messages.push({
		role: "user",
		timestamp: 5,
		content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
	});
	expect(measureProviderRequestChars(context)).toBeUndefined();
});

it("omits calibration chars for opaque assistant signatures and host-only tool metadata while keeping token estimates", () => {
	const base = {
		role: "assistant" as const,
		provider: first.provider,
		model: first.id,
		api: "openai-completions" as const,
		timestamp: 2,
		stopReason: "stop" as const,
		usage: createEmptyUsage(),
	};
	const clean: Context = { messages: [{ ...base, content: [{ type: "text", text: "ok" }] }] };
	expect(measureProviderRequestChars(clean)).toBeGreaterThan(0);
	const opaqueCases: Context[] = [
		{ messages: [{ ...base, content: [{ type: "thinking", thinking: "x", thinkingSignature: "sig" }] }] },
		{ messages: [{ ...base, content: [{ type: "thinking", thinking: "x", redacted: true }] }] },
		{ messages: [{ ...base, content: [{ type: "text", text: "ok", textSignature: "tsig" }] }] },
		{
			messages: [
				{
					...base,
					content: [{ type: "toolCall", id: "1", name: "read", arguments: {}, thoughtSignature: "gsig" }],
				},
			],
		},
		{
			messages: [
				{
					...base,
					content: [{ type: "toolCall", id: "1", name: "read", arguments: {}, rawArguments: { value: "{}" } }],
				},
			],
		},
		{
			messages: [
				{
					...base,
					content: [{ type: "toolCall", id: "1", name: "read", arguments: {}, repairNotes: ["fixed json"] }],
				},
			],
		},
	];
	for (const context of opaqueCases) {
		expect(measureProviderRequestChars(context)).toBeUndefined();
		expect(estimateProviderRequestTokens(context)).toBeGreaterThan(0);
	}
});

it("distinguishes a genuine four-character reading from the default and rejects invalid or unmatched readings", () => {
	const budget = new TokenBudget();
	expect(budget.calibrated).toBe(false);
	budget.anchor(0, 400);
	expect(budget.calibrated).toBe(false);
	budget.anchor(100, 400);
	expect(budget).toMatchObject({ calibrated: true, ratio: 4 });
	const lane = new ModelTokenBudget();
	const turn = response("a");
	lane.observe(turn, second);
	lane.observe({ ...turn, requestChars: undefined }, first);
	lane.observe({ ...turn, assistant: { ...turn.assistant, usage: createEmptyUsage() } }, first);
	lane.observe({ ...turn, assistant: { ...turn.assistant, stopReason: "aborted" } }, first);
	expect(lane.forModel(first)).toBeUndefined();
	expect(lane.forModel(second)).toBeUndefined();
	lane.observe(turn, first);
	expect(lane.forModel(first)?.ratio).toBe(5);
	lane.observe(response("b", first, 300), first);
	expect(lane.forModel(first)?.ratio).toBe(4);
	expect(lane.forModel({ ...first, provider: "other" })).toBeUndefined();
	lane.observe(response("c", second, 600), second);
	expect(lane.forModel(second)?.ratio).toBe(6);
	expect(lane.forModel(first)).toBeUndefined();
});

it("uses independent calibrated frames before compaction in the root and each worker attempt", async () => {
	const rows: MetacognitiveInterventionRow[] = [];
	const host = {
		getSessionId: () => "session",
		getSettings: () => ({}),
		getLedger: () => ({
			recordMetacognitiveIntervention: (row: MetacognitiveInterventionRow) => rows.push(row),
			recordMetacognitiveOutcome: vi.fn(),
		}),
		isDisposed: () => false,
	};
	const pipeline = new ContextPipeline({} as ContextPipelineDeps);
	const root = new MetacognitiveSteering(
		host,
		"root",
		() => ({ sessionId: "session", cwd: ".", attemptId: "turn" }),
		undefined,
		pipeline.steeringBudget,
	);
	accept(root.plan({ messages: [] }, wire("root")), response("root"));
	expect(rows.at(-1)?.tokenMeasurement).toBe("estimated");
	expect(pipeline.steeringBudget.forModel(first)?.ratio).toBe(5);
	const rejected = root.plan<AgentContextPlan>({ messages: [] }, wire("rejected", second));
	rejected.commit?.();
	rejected.rejectProviderHistory?.();
	rejected.observeSettledTurn?.(response("rejected", second));
	expect(rows.at(-1)?.tokenMeasurement).toBe("estimated");
	expect(pipeline.steeringBudget.forModel(second)).toBeUndefined();
	accept(root.plan({ messages: [] }, wire("advised")));
	expect(rows.at(-1)).toMatchObject({ deliveryState: "accepted", tokenMeasurement: "calibrated" });
	const rootPrice = rows.at(-1)!.tokenOverhead;
	function worker(attempt: string) {
		const planner = createWorkerAttemptRequestPlanner(
			{
				model: { ...first, maxTokens: 100 },
				grant: { budget: {} },
				executionPlan: { readOnly: true },
				toolSurface: {},
				steering: MetacognitiveSteering.worker(host, attempt, "."),
			} as unknown as WorkerAttemptExecutorOptions,
			{
				attemptTools: [],
				checkpointUsage: vi.fn(),
				runIsolatedCompletion: vi.fn(),
				filesChanged: () => 0,
				progressFor: () => undefined,
			},
		);
		const { planContext: plan } = planner.completionHooks(
			new AbortController().signal,
			vi.fn(),
			{ cacheRetention: "short" },
			undefined,
		);
		return (id: string, model = first) =>
			plan({ messages: [], attempt: 0, sentPrefixCount: 0, wire: wire(id, model) });
	}
	const child = worker("child");
	accept(await child("initial"), response("initial", first, 600));
	expect(rows.at(-1)?.tokenMeasurement).toBe("estimated");
	accept(await child("next"));
	expect(rows.at(-1)).toMatchObject({ deliveryState: "accepted", tokenMeasurement: "calibrated" });
	expect(rows.at(-1)!.tokenOverhead).toBeLessThan(rootPrice);
	expect(pipeline.steeringBudget.forModel(first)?.ratio).toBe(5);
	accept(await child("switched", second));
	expect(rows.at(-1)?.tokenMeasurement).toBe("estimated");
	accept(await worker("sibling")("initial-sibling"));
	expect(rows.at(-1)?.tokenMeasurement).toBe("estimated");
});
