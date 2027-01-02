import "./setup-tool-catalog.ts";
import type { Api, Model } from "@caupulican/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { LaneToolUsage } from "../src/core/autonomy/lane-tool-usage.ts";
import { appendWorkerKnowledgeContext } from "../src/core/delegation/worker-knowledge-context.ts";
import { WorkerProviderTurnProtocol } from "../src/core/delegation/worker-provider-turn-protocol.ts";
import {
	boundedByRunBudget,
	WorkerTreeBudgetCoordinator,
} from "../src/core/delegation/worker-tree-budget-coordinator.ts";
import {
	attemptUsageFromGatewayUsage,
	EMPTY_ATTEMPT_USAGE,
	recordedAttemptMeteredCostUsd,
	usageDeltaFromProviderUsage,
	validateAttemptUsageSnapshot,
} from "../src/core/orchestration/attempt-usage.ts";
import {
	beginAttemptUsageGeneration,
	reconcileAttemptUsageAccounting,
	recordAttemptGenerationUsage,
	totalAttemptGenerationUsage,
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
	it("keeps failed tool effects open and closes a successful settled invocation once", async () => {
		const events: string[] = [];
		const usage = new LaneToolUsage(
			undefined,
			() => events.push("open"),
			() => events.push("closed"),
		);
		await usage.run("success", async () => ({ content: [], details: {} }), true);
		expect(events).toEqual(["open"]);
		usage.settle("success");
		usage.settle("success");
		usage.close();
		expect(events).toEqual(["open", "closed"]);
	});

	it("leaves an interrupted tool effect unresolved", async () => {
		const events: string[] = [];
		const usage = new LaneToolUsage(
			undefined,
			() => events.push("open"),
			() => events.push("closed"),
		);
		await expect(
			usage.run("failure", async () => {
				throw new Error("interrupted");
			}),
		).rejects.toThrow("interrupted");
		usage.close();
		expect(events).toEqual(["open"]);
	});

	it("closes a host-local failure without closing an uncertain service failure", async () => {
		const events: string[] = [];
		const usage = new LaneToolUsage(
			undefined,
			() => events.push("open"),
			() => events.push("closed"),
		);
		await expect(
			usage.run(
				"local",
				async () => {
					throw new Error("missing file");
				},
				true,
			),
		).rejects.toThrow("missing file");
		await expect(
			usage.run("service", async () => {
				throw new Error("interrupted");
			}),
		).rejects.toThrow("interrupted");
		usage.close();
		expect(events).toEqual(["open", "open", "closed"]);
	});

	it.each(["success", "failure"])(
		"settles a local %s even when the lane closed before receiving it",
		async (outcome) => {
			const events: string[] = [];
			const usage = new LaneToolUsage(
				undefined,
				() => events.push("open"),
				() => events.push("closed"),
			);
			const pending = Promise.withResolvers<{ content: []; details: object }>();
			const running = usage.run("local", () => pending.promise, true);
			usage.close();
			expect(events).toEqual(["open"]);
			if (outcome === "success") {
				pending.resolve({ content: [], details: {} });
				await running;
			} else {
				pending.reject(new Error("local read failed"));
				await expect(running).rejects.toThrow("local read failed");
			}
			expect(events).toEqual(["open", "closed"]);
			usage.settle("local");
			usage.close();
			expect(events).toEqual(["open", "closed"]);
		},
	);

	it("does not certify token-bearing tool usage with no price evidence", async () => {
		const events: string[] = [];
		const owner = new LaneToolUsage(
			undefined,
			() => events.push("open"),
			() => events.push("closed"),
		);
		const usage = createEmptyUsage();
		usage.totalTokens = 5;
		await owner.run("service", async () => ({ content: [], details: {}, usage }));
		owner.settle("service", usage);
		owner.close();
		expect(events).toEqual(["open"]);
	});

	it("does not certify a nonlocal tool that provides no service receipt", async () => {
		const events: string[] = [];
		const owner = new LaneToolUsage(
			undefined,
			() => events.push("open"),
			() => events.push("closed"),
		);
		await owner.run("service", async () => ({ content: [], details: {} }));
		owner.settle("service");
		owner.close();
		expect(events).toEqual(["open"]);
	});

	it("rejects request closure attributed to a different generation", () => {
		const first = { leaseId: "first", fencingToken: 1 };
		const second = { leaseId: "second", fencingToken: 2 };
		const initial = { ...EMPTY_ATTEMPT_USAGE, providerRequestsOpened: 0, providerRequestsClosed: 0 };
		let accounting = beginAttemptUsageGeneration(undefined, first, initial);
		accounting = recordAttemptGenerationUsage(accounting, first, { ...initial, providerRequestsOpened: 1 });
		accounting = beginAttemptUsageGeneration(accounting, second);
		expect(() =>
			recordAttemptGenerationUsage(accounting, second, { ...accounting.total, providerRequestsClosed: 1 }),
		).toThrow("another generation");
	});
	it("keeps linked request evidence open across a retry until its late receipt is durable", async () => {
		const first = { leaseId: "old", fencingToken: 1 };
		const next = { leaseId: "new", fencingToken: 2 };
		const initial = { ...EMPTY_ATTEMPT_USAGE, providerRequestsOpened: 0, providerRequestsClosed: 0 };
		let accounting = beginAttemptUsageGeneration(undefined, first, initial);
		const bind = (identity: typeof first) => {
			const gateway = new CapabilityGateway({ grant: grant(identity.leaseId), cwd: "/workspace" });
			gateway.bindUsageAccounting({
				identity,
				baseline: accounting.generations[identity.leaseId]!.baseline,
				read: () => accounting,
				record: (usage) => {
					accounting = recordAttemptGenerationUsage(accounting, identity, usage);
				},
			});
			return gateway;
		};
		const makeTurn = (gateway: CapabilityGateway, signal: AbortSignal) =>
			new WorkerProviderTurnProtocol({
				signal,
				onFailure: (error) => {
					throw error;
				},
				acquireReservation: async () => ({ maxTokens: 1, release: () => undefined }),
				beginRequest: () => gateway.providerRequest(true),
				closeRequest: () => gateway.providerRequest(false),
				recordUsage: (usage, metered) => gateway.recordUsage(usage, metered),
			});
		const oldGateway = bind(first);
		const abort = new AbortController();
		const oldTurn = makeTurn(oldGateway, abort.signal);
		await oldTurn.requestPreflight({ model, context: { messages: [] } });
		abort.abort();
		oldTurn.close();
		accounting = beginAttemptUsageGeneration(accounting, next);
		const newTurn = makeTurn(bind(next), new AbortController().signal);
		await newTurn.requestPreflight({ model, context: { messages: [] } });
		const usage = createEmptyUsage();
		usage.totalTokens = 1;
		newTurn.accountAssistantUsage(usage);
		expect(accounting.total.providerRequestsOpened).toBe(2);
		expect(accounting.total.providerRequestsClosed).toBe(1);
		oldTurn.accountLateAssistantUsage(usage);
		expect(accounting.total.providerRequestsOpened).toBe(2);
		expect(accounting.total.providerRequestsClosed).toBe(2);
		expect(() => oldTurn.accountLateAssistantUsage(usage)).toThrow();
	});

	it("never closes an unpriced metered response but closes an unpriced subscription response", async () => {
		let metered = true;
		const events: string[] = [];
		const turn = new WorkerProviderTurnProtocol({
			signal: new AbortController().signal,
			onFailure: (error) => {
				throw error;
			},
			requestIsMetered: () => metered,
			beginRequest: () => events.push("open"),
			closeRequest: () => events.push("closed"),
			acquireReservation: async () => ({ maxTokens: 1, release: () => undefined }),
		});
		const unpriced = { ...model, costDefaulted: true };
		const usage = createEmptyUsage();
		usage.totalTokens = 1;
		await turn.requestPreflight({ model: unpriced, context: { messages: [] } });
		turn.accountAssistantUsage(usage);
		turn.consumeToolAssistantAndRelease();
		metered = false;
		await turn.requestPreflight({ model: unpriced, context: { messages: [] } });
		turn.accountAssistantUsage(usage);
		expect(events).toEqual(["open", "open", "closed"]);
	});

	it("does not certify a metered priced response with tokens and a missing zero cost", async () => {
		const events: string[] = [];
		const turn = new WorkerProviderTurnProtocol({
			signal: new AbortController().signal,
			onFailure: (error) => {
				throw error;
			},
			requestIsMetered: () => true,
			beginRequest: () => events.push("open"),
			closeRequest: () => events.push("closed"),
			acquireReservation: async () => ({ maxTokens: 1, release: () => undefined }),
		});
		await turn.requestPreflight({
			model: { ...model, cost: { ...model.cost, output: 1 } },
			context: { messages: [] },
		});
		const usage = createEmptyUsage();
		usage.output = 1;
		usage.totalTokens = 1;
		turn.accountAssistantUsage(usage);
		expect(events).toEqual(["open"]);
	});

	it("does not settle an errored or usage-free provider response", async () => {
		const events: string[] = [];
		const turn = new WorkerProviderTurnProtocol({
			signal: new AbortController().signal,
			onFailure: (error) => {
				throw error;
			},
			beginRequest: () => events.push("open"),
			closeRequest: () => events.push("closed"),
			acquireReservation: async () => ({ maxTokens: 1, release: () => undefined }),
		});
		await turn.requestPreflight();
		const usage = createEmptyUsage();
		usage.totalTokens = 1;
		turn.accountAssistantUsage(usage, false);
		turn.consumeToolAssistantAndRelease();
		await turn.requestPreflight();
		turn.accountAssistantUsage(createEmptyUsage());
		expect(events).toEqual(["open", "open"]);
	});
	it("keeps fresh split accounting free of legacy migration and merges an older unsplit publication", () => {
		const first = { leaseId: "first", fencingToken: 1 };
		const next = { leaseId: "next", fencingToken: 2 };
		let base = beginAttemptUsageGeneration(undefined, first, EMPTY_ATTEMPT_USAGE);
		base = beginAttemptUsageGeneration(base, next);
		const split = recordAttemptGenerationUsage(base, next, {
			...EMPTY_ATTEMPT_USAGE,
			costUsd: 0.1,
			meteredCostUsd: 0.1,
		});
		expect(split.legacyMetered).toBeUndefined();
		const late = recordAttemptGenerationUsage(base, first, { ...EMPTY_ATTEMPT_USAGE, costUsd: 0.2 });
		const merged = reconcileAttemptUsageAccounting(split, late);
		expect(merged.total.costUsd).toBeCloseTo(0.3);
		expect(merged.total.meteredCostUsd).toBeCloseTo(0.3);
		expect(reconcileAttemptUsageAccounting(merged, late)).toEqual(merged);
	});

	it("rejects legacy attribution that overlaps a generation's metered share", () => {
		const id = { leaseId: "metered", fencingToken: 1 };
		let accounting = beginAttemptUsageGeneration(undefined, id, EMPTY_ATTEMPT_USAGE);
		accounting = recordAttemptGenerationUsage(accounting, id, {
			...EMPTY_ATTEMPT_USAGE,
			costUsd: 1,
			meteredCostUsd: 1,
		});
		expect(accounting.legacyMetered).toBeUndefined();
		expect(() =>
			totalAttemptGenerationUsage(accounting.generations, { baselineUsd: 0, generations: { metered: 1 } }),
		).toThrow("Invalid legacy metered generation");
	});

	it("refuses billing changes against the admitted shared budget and releases a waiting reservation", async () => {
		let metered = false;
		let grantReservation: ((reservation: { maxTokens: number; release(): void }) => void) | undefined;
		const release = vi.fn();
		const shared = {
			...port(new WorkerTreeBudgetCoordinator(), "billing-change"),
			admittedMetered: false,
			reserveProviderBudget: () =>
				new Promise<{ maxTokens: number; release(): void }>((resolve) => {
					grantReservation = resolve;
				}),
		};
		const gate = new CapabilityGateway({
			grant: grant("billing-change"),
			cwd: "/workspace",
			sharedBudget: shared,
			meteredSpend: () => metered,
		});
		const waiting = gate.reserveProviderBudget(1);
		metered = true;
		grantReservation!({ maxTokens: 1, release });
		await expect(waiting).rejects.toThrow("billing changed");
		expect(release).toHaveBeenCalledOnce();
		await expect(gate.reserveProviderBudget(1)).rejects.toThrow("billing changed");
		metered = false;
		expect(gate.requestIsMetered()).toBe(false);
	});
	it("retains request billing for late receipts after a credential change", async () => {
		let metered = true;
		const abort = new AbortController();
		const gate = new CapabilityGateway({
			grant: grant("late-billing"),
			cwd: "/workspace",
			meteredSpend: () => metered,
		});
		const turn = new WorkerProviderTurnProtocol({
			signal: abort.signal,
			onFailure: (error) => {
				throw error;
			},
			requestIsMetered: () => gate.requestIsMetered(),
			recordUsage: (delta, billed) => gate.recordUsage(delta, billed),
			acquireReservation: async () => ({ maxTokens: 1, release: () => undefined }),
		});
		await turn.requestPreflight();
		metered = false;
		abort.abort();
		turn.close();
		const usage = createEmptyUsage();
		usage.cost.total = 0.4;
		turn.accountLateAssistantUsage(usage);
		expect(gate.getUsage().meteredCostUsd).toBe(0.4);
		expect(() => turn.accountLateAssistantUsage(usage)).toThrow();
	});

	it("holds per-epoch billing and conservatively prices mixed aggregate-only supplements", async () => {
		let metered = false;
		const gate = new CapabilityGateway({
			grant: grant("mixed-epochs"),
			cwd: "/workspace",
			meteredSpend: () => metered,
		});
		const turn = new WorkerProviderTurnProtocol({
			signal: new AbortController().signal,
			onFailure: (error) => {
				throw error;
			},
			requestIsMetered: () => gate.requestIsMetered(),
			recordUsage: (delta, billed) => gate.recordUsage(delta, billed),
			acquireReservation: async () => ({ maxTokens: 1, release: () => undefined }),
		});
		const usage = (cost: number) => {
			const value = createEmptyUsage();
			value.cost.total = cost;
			return value;
		};
		await turn.requestPreflight();
		metered = true;
		turn.accountAssistantUsage(usage(0.2));
		turn.consumeToolAssistantAndRelease();
		await turn.requestPreflight();
		metered = false;
		turn.accountAssistantUsage(usage(0.4));
		turn.consumeTerminalAssistantAndHold();
		turn.accountUnverifiedResultUsageDelta(usage(0.8));
		expect(gate.getUsage().costUsd).toBeCloseTo(0.8);
		expect(gate.getUsage().meteredCostUsd).toBeCloseTo(0.6);
	});

	it("keeps aggregate-only subscription usage at zero after discarding an API preflight", async () => {
		let metered = true;
		const gate = new CapabilityGateway({
			grant: grant("subscription-aggregate"),
			cwd: "/workspace",
			meteredSpend: () => metered,
		});
		const turn = new WorkerProviderTurnProtocol({
			signal: new AbortController().signal,
			onFailure: (error) => {
				throw error;
			},
			requestIsMetered: () => gate.requestIsMetered(),
			recordUsage: (delta, billed) => gate.recordUsage(delta, billed),
			acquireReservation: async () => ({ maxTokens: 1, release: () => undefined }),
		});
		const discarded = await turn.requestPreflight();
		discarded.discardUndispatched?.();
		metered = false;
		await turn.requestPreflight();
		const usage = createEmptyUsage();
		usage.cost.total = 0.7;
		turn.accountUnverifiedResultUsageDelta(usage);
		expect(gate.getUsage().meteredCostUsd).toBe(0);
	});
	it("classifies a shared unsplit legacy baseline only once across overlapping generations", () => {
		const first = { leaseId: "old", fencingToken: 1 };
		const second = { leaseId: "new", fencingToken: 2 };
		let accounting = beginAttemptUsageGeneration(undefined, first, { ...EMPTY_ATTEMPT_USAGE, costUsd: 1 });
		accounting = beginAttemptUsageGeneration(accounting, second);
		const gate = (identity: typeof first) => {
			const gateway = new CapabilityGateway({
				grant: grant(identity.leaseId),
				cwd: "/workspace",
				meteredSpend: () => true,
			});
			gateway.bindUsageAccounting({
				identity,
				baseline: accounting.generations[identity.leaseId]!.baseline,
				read: () => accounting,
				record: (usage) => {
					accounting = recordAttemptGenerationUsage(accounting, identity, usage);
				},
			});
			return gateway;
		};
		const old = gate(first);
		const next = gate(second);
		next.recordUsage({ costUsd: 0.1 });
		next.flushUsage();
		old.recordUsage({ costUsd: 0.1 });
		old.flushUsage();
		expect(accounting.total.costUsd).toBeCloseTo(1.2);
		expect(accounting.total.meteredCostUsd).toBeCloseTo(1.2);
		expect(accounting.legacyMetered?.baselineUsd).toBe(1);
	});

	it("accepts a managed zero invoice even if its total was previously unsplit", () => {
		const identity = { leaseId: "managed", fencingToken: 1 };
		let accounting = beginAttemptUsageGeneration(undefined, identity, EMPTY_ATTEMPT_USAGE);
		accounting = recordAttemptGenerationUsage(accounting, identity, { ...EMPTY_ATTEMPT_USAGE, costUsd: 2 });
		accounting = recordAttemptGenerationUsage(
			accounting,
			identity,
			{ ...EMPTY_ATTEMPT_USAGE, costUsd: 2, meteredCostUsd: 0 },
			true,
		);
		expect(accounting.total.meteredCostUsd).toBe(0);
	});

	it("merges independent late legacy receipts by generation", () => {
		const one = { leaseId: "one", fencingToken: 1 };
		const two = { leaseId: "two", fencingToken: 2 };
		const current = { leaseId: "current", fencingToken: 3 };
		let base = beginAttemptUsageGeneration(undefined, one, { ...EMPTY_ATTEMPT_USAGE, costUsd: 1 });
		base = beginAttemptUsageGeneration(base, two);
		base = beginAttemptUsageGeneration(base, current);
		base = recordAttemptGenerationUsage(base, current, { ...EMPTY_ATTEMPT_USAGE, costUsd: 1, meteredCostUsd: 0 });
		const left = recordAttemptGenerationUsage(base, one, { ...EMPTY_ATTEMPT_USAGE, costUsd: 1.2 });
		const right = recordAttemptGenerationUsage(base, two, { ...EMPTY_ATTEMPT_USAGE, costUsd: 1.2 });
		const merged = reconcileAttemptUsageAccounting(left, right);
		expect(merged.total.costUsd).toBeCloseTo(1.4);
		expect(merged.total.meteredCostUsd).toBeCloseTo(1.4);
		expect(reconcileAttemptUsageAccounting(merged, left)).toEqual(merged);
	});

	it("preserves legacy work already reported after a zero baseline", () => {
		const first = { leaseId: "first", fencingToken: 1 };
		const next = { leaseId: "next", fencingToken: 2 };
		let accounting = beginAttemptUsageGeneration(undefined, first, EMPTY_ATTEMPT_USAGE);
		accounting = recordAttemptGenerationUsage(accounting, first, { ...EMPTY_ATTEMPT_USAGE, costUsd: 1 });
		accounting = beginAttemptUsageGeneration(accounting, next);
		accounting = recordAttemptGenerationUsage(accounting, next, {
			...EMPTY_ATTEMPT_USAGE,
			costUsd: 1.1,
			meteredCostUsd: 0.1,
		});
		accounting = recordAttemptGenerationUsage(accounting, first, {
			...EMPTY_ATTEMPT_USAGE,
			costUsd: 1.1,
			meteredCostUsd: 0.1,
		});
		expect(accounting.total.costUsd).toBeCloseTo(1.2);
		expect(accounting.total.meteredCostUsd).toBeCloseTo(1.2);
	});

	it("keeps each generation's metered share through failover and a late receipt", () => {
		const first = { leaseId: "api", fencingToken: 1 };
		const second = { leaseId: "subscription", fencingToken: 2 };
		let accounting = beginAttemptUsageGeneration(undefined, first, EMPTY_ATTEMPT_USAGE);
		const api = new CapabilityGateway({ grant: grant("mixed"), cwd: "/workspace", meteredSpend: () => true });
		api.bindUsageAccounting({
			identity: first,
			baseline: accounting.total,
			read: () => accounting,
			record: (usage) => {
				accounting = recordAttemptGenerationUsage(accounting, first, usage);
			},
		});
		api.recordUsage({ costUsd: 0.4 });
		api.flushUsage();
		accounting = beginAttemptUsageGeneration(accounting, second);
		const subscription = new CapabilityGateway({
			grant: grant("mixed"),
			cwd: "/workspace",
			meteredSpend: () => false,
		});
		subscription.bindUsageAccounting({
			identity: second,
			baseline: accounting.total,
			read: () => accounting,
			record: (usage) => {
				accounting = recordAttemptGenerationUsage(accounting, second, usage);
			},
		});
		subscription.recordUsage({ costUsd: 0.7 });
		subscription.flushUsage();
		api.recordUsage({ costUsd: 0.2 });
		api.flushUsage();
		expect(accounting.total.costUsd).toBeCloseTo(1.3);
		expect(accounting.total.meteredCostUsd).toBeCloseTo(0.6);
		const attempt = { checkpointIds: [], usageAccounting: accounting };
		expect(recordedAttemptMeteredCostUsd(attempt, false)).toBeCloseTo(0.6);
		expect(recordedAttemptMeteredCostUsd(attempt, true)).toBeCloseTo(0.6);
	});

	it("charges priced shared pools only the recorded metered share", () => {
		const coordinator = new WorkerTreeBudgetCoordinator();
		const usage = { ...EMPTY_ATTEMPT_USAGE, costUsd: 1.2, meteredCostUsd: 0.3 };
		coordinator.createPort({
			treeKey: "mixed",
			attemptId: "a",
			budget: { maxCostUsd: 1 },
			pricesRequests: true,
			seeds: [{ attemptId: "a", usage }],
			initialUsage: usage,
		});
		expect(coordinator.costRoom("mixed", "another").unspentUsd).toBeCloseTo(0.7);
	});

	it("does not carry subscription spending into an API generation's own dollar ceiling", () => {
		const gate = new CapabilityGateway({
			grant: { ...grant("after-subscription"), budget: { maxCostUsd: 1 } },
			cwd: "/workspace",
			initialUsage: { ...EMPTY_ATTEMPT_USAGE, costUsd: 2, meteredCostUsd: 0 },
			meteredSpend: () => true,
		});
		expect(() => gate.assertBudgetAvailable()).not.toThrow();
		gate.recordUsage({ costUsd: 1 });
		expect(() => gate.assertBudgetAvailable()).toThrow("Cost budget exhausted");
	});

	it("keeps the legacy billing fallback and respects a managed invoice of zero", () => {
		const legacy = {
			checkpointIds: [],
			usageAccounting: { total: { ...EMPTY_ATTEMPT_USAGE, costUsd: 2 }, generations: {} },
		};
		expect(recordedAttemptMeteredCostUsd(legacy, true)).toBe(2);
		expect(recordedAttemptMeteredCostUsd(legacy, false)).toBe(0);
		const invoiced = {
			checkpointIds: [],
			usageAccounting: { total: { ...EMPTY_ATTEMPT_USAGE, costUsd: 2, meteredCostUsd: 0 }, generations: {} },
		};
		expect(recordedAttemptMeteredCostUsd(invoiced, true)).toBe(0);
		const checkpoint = { ...EMPTY_ATTEMPT_USAGE, costUsd: 2, meteredCostUsd: 0.5 };
		const terminal = {
			checkpointIds: ["checkpoint"],
			result: { usage: { costUsd: 3, wallClockMs: 0, toolCalls: 0 } },
		} as unknown as Parameters<typeof recordedAttemptMeteredCostUsd>[0];
		// A terminal extension has no billing attribution and must not disappear from the bound.
		expect(
			recordedAttemptMeteredCostUsd(terminal, false, { checkpoint: { usage: checkpoint } } as unknown as NonNullable<
				Parameters<typeof recordedAttemptMeteredCostUsd>[2]
			>),
		).toBe(1.5);
	});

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
			{ ...baseline, activeWallClockMs: 25, outputTokens: 4, totalTokens: 4, costUsd: 0.25, meteredCostUsd: 0.25 },
			{ final: true },
		);
	});
});
