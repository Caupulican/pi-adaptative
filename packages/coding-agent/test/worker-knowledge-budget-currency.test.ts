import type { Api, Model } from "@caupulican/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { appendWorkerKnowledgeContext } from "../src/core/delegation/worker-knowledge-context.ts";
import { WorkerProviderTurnProtocol } from "../src/core/delegation/worker-provider-turn-protocol.ts";
import {
	boundedByRunBudget,
	WorkerTreeBudgetCoordinator,
} from "../src/core/delegation/worker-tree-budget-coordinator.ts";
import {
	attemptUsageFromGatewayUsage,
	EMPTY_ATTEMPT_USAGE,
	usageDeltaFromProviderUsage,
	validateAttemptUsageSnapshot,
} from "../src/core/orchestration/attempt-usage.ts";
import {
	beginAttemptUsageGeneration,
	recordAttemptGenerationUsage,
} from "../src/core/orchestration/attempt-usage-generations.ts";
import { CapabilityGateway, type SharedCapabilityBudget } from "../src/core/orchestration/capability-gateway.ts";
import type { ExecutionGrant } from "../src/core/orchestration/contracts.ts";
import { createEmptyUsage } from "../src/kernel/usage.ts";

const model: Model<Api> = {
	id: "worker-budget-fixture",
	name: "Worker budget fixture",
	api: "openai-completions",
	provider: "fixture",
	baseUrl: "https://unused.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 100_000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
function grant(attemptId: string, maximum = 10_000): ExecutionGrant {
	return {
		schemaVersion: 1,
		grantId: `grant-${attemptId}`,
		objectiveId: "objective",
		taskId: "task",
		attemptId,
		subjectId: "worker",
		role: "implementer",
		capabilities: [],
		allowedTools: [],
		resources: [],
		readPaths: [],
		writePaths: [],
		deniedPaths: [],
		budget: { maxTokens: maximum },
		policyVersion: "fixture",
		decisionTrace: [],
		issuedAt: "2026-01-01T00:00:00.000Z",
	};
}
function gateway(attemptId: string, sharedBudget?: SharedCapabilityBudget): CapabilityGateway {
	return new CapabilityGateway({
		grant: grant(attemptId),
		cwd: "/workspace",
		...(sharedBudget ? { sharedBudget } : {}),
	});
}
function port(coordinator: WorkerTreeBudgetCoordinator, attemptId: string): SharedCapabilityBudget {
	return coordinator.createPort({
		treeKey: "tree",
		attemptId,
		budget: { maxTokens: 10_000 },
		seeds: [],
		initialUsage: EMPTY_ATTEMPT_USAGE,
	});
}

describe("worker knowledge context budget currency", () => {
	it("keeps its own preflight reservation current while sibling reservations still invalidate it", async () => {
		const tree = new WorkerTreeBudgetCoordinator();
		const a = port(tree, "attempt-a");
		const b = port(tree, "attempt-b");
		const gatewayA = gateway("attempt-a", a);
		const gatewayB = gateway("attempt-b", b);
		const signal = new AbortController().signal;
		const providerTurn = new WorkerProviderTurnProtocol({
			signal,
			onFailure: (error) => {
				throw error;
			},
			acquireReservation: (request) => gatewayA.reserveProviderBudget(400, "worker request", signal, request),
		});
		const result = await appendWorkerKnowledgeContext({
			plan: { messages: [] },
			model,
			measureRequest: async () => 100,
			projectKnowledge: () => ({
				revision: 1,
				text: "Knowledge.",
				includedCount: 1,
				omittedCount: 0,
				references: [],
				isCurrent: () => true,
			}),
			compactionReserveTokens: 0,
			maxOutputTokens: 64,
			remainingTokenAllowance: () => gatewayA.remainingContextTokenBudget(),
			signal,
		});
		if (result.kind !== "ready") throw new Error("Worker knowledge fixture did not fit.");
		expect(result.plan.isCurrent?.()).toBe(true);
		expect(result.plan.isDispatchCurrent?.()).toBe(true);
		await providerTurn.requestPreflight();
		expect(gatewayA.remainingTokenBudget()).toBe(9600);
		expect(gatewayA.remainingContextTokenBudget()).toBe(10_000);
		expect(result.plan.isCurrent?.()).toBe(true);
		expect(result.plan.isDispatchCurrent?.()).toBe(true);
		const sibling = await gatewayB.reserveProviderBudget(200, "sibling request", signal);
		expect(gatewayA.remainingContextTokenBudget()).toBe(9800);
		expect(gatewayB.remainingContextTokenBudget()).toBe(9600);
		expect(result.plan.isCurrent?.()).toBe(false);
		expect(result.plan.isDispatchCurrent?.()).toBe(false);
		sibling.release();
		expect(result.plan.isCurrent?.()).toBe(true);
		providerTurn.close();
	});

	it("keeps ordinary pooled headroom and actual admission bound across attempts", async () => {
		const tree = new WorkerTreeBudgetCoordinator();
		const a = port(tree, "attempt-a");
		const b = port(tree, "attempt-b");
		const own = await a.reserveProviderBudget(7000, "own");
		expect(a.remainingTokens()).toBe(3000);
		expect(a.remainingContextTokens()).toBe(10_000);
		const sibling = await b.reserveProviderBudget(5000, "sibling");
		expect(sibling.maxTokens).toBe(3000);
		expect(a.remainingContextTokens()).toBe(7000);
		expect(b.remainingContextTokens()).toBe(3000);
		sibling.release();
		own.release();
	});

	it("preserves the tree's context projection under run-budget composition and without a tree", async () => {
		const coordinator = new WorkerTreeBudgetCoordinator();
		const tree = port(coordinator, "attempt-a");
		const run = coordinator.createPort({
			treeKey: "run",
			attemptId: "attempt-a",
			budget: {},
			seeds: [],
			initialUsage: EMPTY_ATTEMPT_USAGE,
		});
		const composed = boundedByRunBudget(tree, run);
		const reservation = await composed.reserveProviderBudget(400, "request");
		expect(composed.remainingTokens()).toBe(9600);
		expect(composed.remainingContextTokens()).toBe(10_000);
		reservation.release();
		const standalone = gateway("standalone");
		const local = await standalone.reserveProviderBudget(400);
		expect(standalone.remainingContextTokenBudget()).toBe(standalone.remainingTokenBudget());
		local.release();
	});
});

describe("gateway accounting", () => {
	it("retains provider totals and distinguishes absent component costs from reported zero", () => {
		const gate = new CapabilityGateway({ grant: grant("totals"), cwd: "/workspace", now: () => 1 });
		gate.recordUsage({ inputTokens: 5, cacheReadTokens: 4, inputCostUsd: 0 });
		const partial = gate.getUsage();
		expect(partial.totalTokens).toBe(9);
		expect(partial.inputCostUsd).toBe(0);
		expect(partial).not.toHaveProperty("outputCostUsd");
		partial.inputTokens = 100;
		const provider = { ...createEmptyUsage(), input: 3, totalTokens: 1 };
		gate.recordUsage(usageDeltaFromProviderUsage(provider));
		expect(attemptUsageFromGatewayUsage(gate.getUsage())).toMatchObject({
			inputTokens: 8,
			totalTokens: 10,
			inputCostUsd: 0,
			outputCostUsd: 0,
		});
		const getter = vi.fn(() => 2);
		Object.defineProperty(provider.cost, "total", { get: getter });
		expect(() => usageDeltaFromProviderUsage(provider)).toThrow("cost.total must be a data field");
		expect(getter).not.toHaveBeenCalled();
	});

	it("rejects malformed usage and cumulative overflow before charging or binding", () => {
		const initialUsage = {
			...EMPTY_ATTEMPT_USAGE,
			inputTokens: Number.MAX_SAFE_INTEGER,
			outputCostUsd: Number.MAX_VALUE,
		};
		const gate = new CapabilityGateway({ grant: grant("overflow"), cwd: "/workspace", now: () => 1, initialUsage });
		const before = gate.getUsage();
		initialUsage.inputTokens = 0;
		expect(() => gate.recordUsage({ inputTokens: 1, costUsd: 2 })).toThrow("safe cumulative usage bounds");
		expect(() => gate.recordUsage({ outputTokens: 1, outputCostUsd: Number.MAX_VALUE })).toThrow(
			"safe cumulative usage bounds",
		);
		expect(() => gate.recordUsage({ cacheWriteCostUsd: Number.NaN })).toThrow("usage delta must contain");
		expect(() => validateAttemptUsageSnapshot({ ...EMPTY_ATTEMPT_USAGE, costUsd: null })).toThrow("costUsd");
		expect(gate.getUsage()).toStrictEqual(before);
		const identity = { leaseId: "registered", fencingToken: 1 };
		const baseline = EMPTY_ATTEMPT_USAGE;
		gate.bindUsageAccounting({
			identity,
			baseline,
			read: () => beginAttemptUsageGeneration(undefined, identity, baseline),
			record: vi.fn(),
		});
		expect(gate.getUsage().inputTokens).toBe(0);
	});

	it("freezes rebound time and records only local charges after a foreign correction", () => {
		let now = 100;
		const gate = new CapabilityGateway({ grant: grant("resume"), cwd: "/workspace", now: () => now });
		now = 200;
		expect(gate.getUsage().wallClockMs).toBe(100);
		const first = { leaseId: "first", fencingToken: 1 };
		const identity = { leaseId: "second", fencingToken: 2 };
		const baseline = { ...EMPTY_ATTEMPT_USAGE, activeWallClockMs: 5 };
		const previous = beginAttemptUsageGeneration(undefined, first, baseline);
		const registered = beginAttemptUsageGeneration(previous, identity);
		const corrected = recordAttemptGenerationUsage(registered, first, {
			...baseline,
			inputTokens: 11,
			totalTokens: 11,
		});
		const port = { identity, baseline, read: () => corrected, record: vi.fn() };
		gate.bindUsageAccounting(port);
		expect(() => gate.bindUsageAccounting(port)).toThrow("already bound");
		now = 220;
		expect(gate.getUsage().wallClockMs).toBe(25);
		now = 210;
		gate.stopUsageClock();
		now = 500;
		gate.recordUsage({ outputTokens: 4, costUsd: 0.25 });
		expect(port.record).not.toHaveBeenCalled();
		expect(gate.getUsage()).toMatchObject({ wallClockMs: 25, totalTokens: 15 });
		gate.flushUsage();
		expect(port.record).toHaveBeenCalledWith(
			{ ...baseline, activeWallClockMs: 25, outputTokens: 4, totalTokens: 4, costUsd: 0.25 },
			{ final: true },
		);
	});
});
