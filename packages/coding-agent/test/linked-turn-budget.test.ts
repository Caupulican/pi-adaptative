/** Linked caps share native request currency and keep their liabilities across cancellation, promotion and restart. */

import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { attemptCostUsd, delegationSubtree, sumMeteredSpendUsd } from "../src/core/delegation/delegation-spend.ts";
import { leadRequestFrom, rootLeaderEnvelope } from "../src/core/delegation/leader-delegation.ts";
import { LeaderDelegationLedger } from "../src/core/delegation/leader-delegation-ledger.ts";
import { type LinkedTurnLiability, RequestCostBounds } from "../src/core/delegation/request-cost-bounds.ts";
import {
	readGoalMailSpentUsd,
	WorkerMailLedger,
	type WorkerMailPort,
} from "../src/core/delegation/worker-mail-ledger.ts";
import { WorkerTreeBudgetCoordinator } from "../src/core/delegation/worker-tree-budget-coordinator.ts";
import { EMPTY_ATTEMPT_USAGE } from "../src/core/orchestration/attempt-usage.ts";
import { ORCHESTRATION_SCHEMA_VERSION } from "../src/core/orchestration/contracts.ts";
import { OrchestrationEventStore } from "../src/core/orchestration/event-store.ts";
import { DurableTaskRuntime } from "../src/core/orchestration/task-runtime.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";

const parent = "delegation-parent";
const first = "delegation-first";
const second = "delegation-second";
const timestamp = "2026-12-13T12:00:00.000Z";

const invoiceModel: Model<Api> = {
	id: "priced",
	name: "Priced",
	api: "openai-completions",
	provider: "fixture",
	baseUrl: "https://unused.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 10000,
	maxTokens: 1000,
	cost: { input: 0, output: 1000000, cacheRead: 0, cacheWrite: 0 },
};

function fixture(directory: string, bounded = true) {
	const runtime = new DurableTaskRuntime({
		store: new OrchestrationEventStore({ orchestrationHome: ownerOrchestrationHome(directory), sessionId: "hub" }),
	});
	const ledger = new LeaderDelegationLedger(
		() => runtime,
		() => Date.parse(timestamp),
	);
	for (const id of [parent, first, second]) {
		const lead = leadRequestFrom({ goal: `Inspect ${id}`, ...(bounded ? { budgetUsd: 1 } : {}) });
		ledger.open(id, {
			v: 1,
			leader: id,
			appointedBy: "owner",
			lead,
			envelope: {
				...rootLeaderEnvelope(2),
				...(bounded ? { budgetUsd: 1 } : {}),
				chain: [{ machineId: "local", objectiveId: id, leader: id }],
			},
			clipped: [],
			createdAt: timestamp,
			...(id === parent ? {} : { parentObjectiveId: parent }),
		});
		ledger.markDispatched(id);
	}
	let liabilities: readonly LinkedTurnLiability[] = [];
	let spent = 0;
	let revision = 0;
	const liabilityReader = vi.fn(() => liabilities);
	const snapshot = vi.fn(() => runtime.getSnapshot());
	const make = (subscription = false, mail?: Pick<WorkerMailPort, "goalSpentUsd" | "goalSpendRevision">) =>
		new RequestCostBounds({
			snapshot,
			linkedLiabilities: liabilityReader,
			isSubscription: () => subscription,
			findModel: () => invoiceModel,
			goalMailSpentUsd: mail ? (id) => mail.goalSpentUsd(id) : (id) => (id === first ? spent : 0),
			...(mail?.goalSpendRevision ? { goalMailSpendRevision: () => mail.goalSpendRevision!() } : {}),
		});
	const update = (next: readonly LinkedTurnLiability[], paid = 0) => {
		liabilities = next;
		spent = paid;
		runtime.recordObjectiveEvidence(parent, {
			evidenceId: `receipt-${++revision}`,
			kind: "observation",
			summary: "Budget evidence changed",
			artifactIds: [],
			trusted: true,
			createdAt: timestamp,
		});
	};
	let actualTurns = 0;
	const recordUsage = (linked: boolean, rawUsd: number, meteredCostUsd?: number) => {
		const taskId = `actual-${++actualTurns}`;
		const { attempt } = runtime.prepareTaskAttempt(
			{
				taskId,
				objectiveId: first,
				title: "Invoice witness",
				description: "Read",
				role: "implementer",
			},
			{
				taskId,
				profileId: linked ? "remote-leader" : "native-reader",
				instructions: "Read",
				resourcePointerIds: [],
				...(linked
					? {
							executionKind: "managed-process" as const,
							provider: "link",
							logicalLaneId: `remote-${taskId}`,
							authorizationId: "remote-job:paired-machine",
							placement: { idempotencyKey: taskId },
							turnOrigin: { v: 1 as const, k: "worker-result" as const, thirdParty: true as const },
						}
					: {}),
			},
			"fixture-grant",
		);
		const agent = linked
			? undefined
			: runtime.registerAgent({
					agentId: taskId,
					role: "implementer",
					resumeContext: {
						provider: "pi",
						sessionId: taskId,
						cwd: directory,
						resourceProfileNames: [],
						contextPointers: [],
					},
				});
		const lease = runtime.leaseAttempt(attempt.attemptId, "fixture", 60000, agent?.agentId);
		runtime.startAttempt(attempt.attemptId, lease.leaseId, lease.fencingToken);
		runtime.recordAttemptRunningModel(attempt.attemptId, lease.leaseId, lease.fencingToken, {
			provider: "fixture",
			modelId: "priced",
			thinkingLevel: "off",
		});
		runtime.beginAttemptUsage(lease, EMPTY_ATTEMPT_USAGE);
		runtime.recordAttemptUsage(
			lease,
			{ ...EMPTY_ATTEMPT_USAGE, costUsd: rawUsd, ...(meteredCostUsd === undefined ? {} : { meteredCostUsd }) },
			undefined,
			{ final: true },
		);
		runtime.finishAttempt({
			schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
			resultId: `result-${taskId}`,
			objectiveId: first,
			taskId,
			attemptId: attempt.attemptId,
			leaseId: lease.leaseId,
			fencingToken: lease.fencingToken,
			status: "completed",
			reasonCode: "read_complete",
			summary: "Read",
			artifacts: [],
			evidence: [],
			errors: [],
			usage: { costUsd: rawUsd, wallClockMs: 1, toolCalls: 0 },
			createdAt: new Date().toISOString(),
		});
		return runtime.getSnapshot().attempts[attempt.attemptId]!;
	};
	return {
		make,
		recordUsage,
		records: () => ledger.list(),
		update,
		liabilityReader,
		snapshot,
		payMail: (usd: number) => {
			spent = usd;
		},
	};
}

function allowance(value: ReturnType<RequestCostBounds["reserveLinkedTurn"]>) {
	if (typeof value === "string") throw new Error(`Expected allowance, got ${value}`);
	return value;
}

it("reserves a common ancestor once across linked sibling goals and refunds an unpublished preparation", () => {
	using home = mkdtempDisposableSync(join(tmpdir(), "pi-linked-budget-"));
	const f = fixture(home.path);
	const bounds = f.make();
	const held = allowance(bounds.reserveLinkedTurn({ objectiveId: first, idempotencyKey: "first" }));
	expect(held.budgetUsd).toBe(1);
	expect(bounds.reserveLinkedTurn({ objectiveId: second, idempotencyKey: "second" })).toBe("busy");
	held.release();
	held.release();
	const next = allowance(bounds.reserveLinkedTurn({ objectiveId: second, idempotencyKey: "second" }));
	expect(next.budgetUsd).toBe(1);
	next.release();
});

it("promotes a published cap without doubling it and restores canceled but unsettled work after restart", () => {
	using home = mkdtempDisposableSync(join(tmpdir(), "pi-linked-budget-"));
	const f = fixture(home.path);
	const bounds = f.make();
	const held = allowance(bounds.reserveLinkedTurn({ objectiveId: first, idempotencyKey: "first" }));
	f.update([{ objectiveId: first, idempotencyKey: "first", budgetUsd: 1, spentUsd: 0, settled: false }]);
	held.release();
	expect(allowance(bounds.reserveLinkedTurn({ objectiveId: first, idempotencyKey: "first" })).budgetUsd).toBe(1);
	expect(bounds.reserveLinkedTurn({ objectiveId: second, idempotencyKey: "second" })).toBe("busy");
	expect(f.make().reserveLinkedTurn({ objectiveId: second, idempotencyKey: "second" })).toBe("busy");
});

it("charges settled receipt evidence once, refunds unused allowance and retries a never-sent key", () => {
	using home = mkdtempDisposableSync(join(tmpdir(), "pi-linked-budget-"));
	const f = fixture(home.path);
	f.update([{ objectiveId: first, idempotencyKey: "first", budgetUsd: 1, spentUsd: 0.25, settled: true }], 0.25);
	const bounds = f.make();
	const held = allowance(bounds.reserveLinkedTurn({ objectiveId: second, idempotencyKey: "second" }));
	expect(held.budgetUsd).toBe(0.75);
	held.release();
	const replay = allowance(bounds.reserveLinkedTurn({ objectiveId: first, idempotencyKey: "first" }));
	expect(replay.budgetUsd).toBe(0.75);
	replay.release();
});

it("keeps unknown cap liabilities closed and distinguishes actual exhaustion from in-flight work", () => {
	using home = mkdtempDisposableSync(join(tmpdir(), "pi-linked-budget-"));
	const f = fixture(home.path);
	f.update([{ objectiveId: first, idempotencyKey: "unknown", spentUsd: 0, settled: false }]);
	const bounds = f.make();
	expect(bounds.reserveLinkedTurn({ objectiveId: second, idempotencyKey: "second" })).toBe("busy");
	f.update([], 1);
	expect(bounds.reserveLinkedTurn({ objectiveId: second, idempotencyKey: "second" })).toBe("exhausted");
});

it("does no snapshot or liability work until a finite delegation pool exists", () => {
	using home = mkdtempDisposableSync(join(tmpdir(), "pi-linked-budget-"));
	const f = fixture(home.path, false);
	const bounds = f.make();
	bounds.refreshLinkedTurnBudgets();
	expect(f.snapshot).not.toHaveBeenCalled();
	const held = allowance(bounds.reserveLinkedTurn({ objectiveId: first, idempotencyKey: "unbounded" }));
	expect(held.budgetUsd).toBeUndefined();
	expect(f.liabilityReader).not.toHaveBeenCalled();
	held.release();
});

it("shares native request reservations with linked caps", async () => {
	const coordinator = new WorkerTreeBudgetCoordinator();
	const definition = { treeKey: "delegation:goal", budget: { maxCostUsd: 4 }, pricesRequests: true, seeds: [] };
	const native = coordinator.createPort({ ...definition, attemptId: "native", initialUsage: EMPTY_ATTEMPT_USAGE });
	const model: Model<Api> = {
		id: "priced",
		name: "Priced",
		api: "openai-completions",
		provider: "fixture",
		baseUrl: "https://unused.invalid",
		reasoning: false,
		input: ["text"],
		contextWindow: 10000,
		maxTokens: 1000,
		cost: { input: 0, output: 1000000, cacheRead: 0, cacheWrite: 0 },
	};
	const request = { model, context: { messages: [] }, maxTokens: 1 };
	const nativeHeld = await native.reserveProviderBudget(1, "native request", undefined, request);
	expect(coordinator.costRoom(definition.treeKey, "linked").availableUsd).toBe(3);
	const release = coordinator.reserveCost(definition.treeKey, "linked", 3);
	let granted = false;
	const pending = native.reserveProviderBudget(1, "later native request", undefined, request).then((value) => {
		granted = true;
		return value;
	});
	nativeHeld.release();
	// A second native request can use the first one's returned room, while the linked allowance stays protected.
	const next = await pending;
	expect(granted).toBe(true);
	expect(coordinator.costRoom(definition.treeKey, "other").availableUsd).toBeCloseTo(0);
	next.release();
	release();
});

it("revalidates mail spend on an unchanged projection and an active replay against only its remaining liability", () => {
	using home = mkdtempDisposableSync(join(tmpdir(), "pi-linked-budget-"));
	const f = fixture(home.path);
	const bounds = f.make();
	const held = allowance(bounds.reserveLinkedTurn({ objectiveId: first, idempotencyKey: "first" }));
	expect(held.current()).toBe(true);
	f.payMail(0.25);
	expect(held.current()).toBe(false);
	f.update([{ objectiveId: first, idempotencyKey: "first", budgetUsd: 1, spentUsd: 0.25, settled: false }], 0.25);
	held.release();
	const replay = allowance(bounds.reserveLinkedTurn({ objectiveId: first, idempotencyKey: "first" }));
	expect(replay.current()).toBe(true);
	f.update([{ objectiveId: first, idempotencyKey: "first", budgetUsd: 1, spentUsd: 0.25, settled: true }], 0.25);
	expect(replay.current()).toBe(false);
});

it("wakes a native provider after a durable linked receipt settles without charging its full cap", async () => {
	const coordinator = new WorkerTreeBudgetCoordinator();
	const definition = { treeKey: "delegation:goal", budget: { maxCostUsd: 4 }, pricesRequests: true, seeds: [] };
	const native = coordinator.createPort({ ...definition, attemptId: "native", initialUsage: EMPTY_ATTEMPT_USAGE });
	const release = coordinator.reserveCost(definition.treeKey, "linked", 4);
	const model: Model<Api> = {
		id: "priced",
		name: "Priced",
		api: "openai-completions",
		provider: "fixture",
		baseUrl: "https://unused.invalid",
		reasoning: false,
		input: ["text"],
		contextWindow: 10000,
		maxTokens: 1000,
		cost: { input: 0, output: 1000000, cacheRead: 0, cacheWrite: 0 },
	};
	const request = { model, context: { messages: [] }, maxTokens: 1 };
	let granted = false;
	const pending = native.reserveProviderBudget(1, "native request", undefined, request).then((value) => {
		granted = true;
		return value;
	});
	await Promise.resolve();
	expect(granted).toBe(false);
	coordinator.synchronizeCostBudget({ ...definition, externalReservations: new Map([["linked", 4]]) });
	release();
	await Promise.resolve();
	expect(granted).toBe(false);
	coordinator.synchronizeCostBudget({
		...definition,
		externalReservations: new Map(),
		seeds: [{ attemptId: "remote", usage: { ...EMPTY_ATTEMPT_USAGE, costUsd: 1 } }],
	});
	const next = await pending;
	expect(coordinator.costRoom(definition.treeKey, "other").availableUsd).toBe(2);
	next.release();
	expect(coordinator.costRoom(definition.treeKey, "other").availableUsd).toBe(3);
});

it.each([
	{ linked: true, subscription: false, invoice: 0, expected: 1 },
	{ linked: true, subscription: true, invoice: 0.25, expected: 0.75 },
	{ linked: false, subscription: false, invoice: undefined, expected: 0.25 },
	{ linked: false, subscription: true, invoice: undefined, expected: 1 },
	{ linked: false, subscription: false, invoice: 0, expected: 1 },
	{ linked: false, subscription: true, invoice: 0.25, expected: 0.75 },
])(
	"uses actual attempt billing for linked=$linked and local subscription=$subscription",
	({ linked, subscription, invoice, expected }) => {
		using home = mkdtempDisposableSync(join(tmpdir(), "pi-linked-invoice-"));
		const f = fixture(home.path);
		const attempt = f.recordUsage(linked, 0.75, invoice);
		const bounds = f.make(subscription);
		const held = allowance(bounds.reserveLinkedTurn({ objectiveId: second, idempotencyKey: "next" }));
		expect(held.budgetUsd).toBe(expected);
		expect(sumMeteredSpendUsd([attempt], () => !subscription)).toBe(1 - expected);
		expect(attemptCostUsd(attempt)).toBe(linked ? invoice : 0.75);
		held.release();
	},
);

it("reuses a frozen delegation index while mutable ancestry still follows its current records", () => {
	using home = mkdtempDisposableSync(join(tmpdir(), "pi-linked-subtree-"));
	const f = fixture(home.path);
	const records = Object.freeze(f.records());
	const subtree = delegationSubtree(records, parent);
	expect(subtree).toEqual(new Set([parent, first, second]));
	expect(delegationSubtree(records, parent)).toBe(subtree);
	expect(delegationSubtree(records, first)).toEqual(new Set([first]));
	const mutable = [...records];
	expect(delegationSubtree(mutable, parent)).toEqual(subtree);
	mutable.splice(
		mutable.findIndex((record) => record.objectiveId === first),
		1,
	);
	expect(delegationSubtree(mutable, parent)).toEqual(new Set([parent, second]));
	expect(
		delegationSubtree(
			records.filter((record) => record.objectiveId !== parent),
			parent,
		),
	).toEqual(new Set([parent]));
});

function mailLedger(sessionFile?: string): WorkerMailLedger {
	return new WorkerMailLedger({
		sessionId: () => "hub",
		sessionFile: () => sessionFile,
		now: () => 100,
		warn: (text) => {
			throw new Error(text);
		},
		replyTurnOver: () => false,
	});
}

it("skips unchanged mail budget work and invalidates only when the owning ledger spend changes", () => {
	using home = mkdtempDisposableSync(join(tmpdir(), "pi-linked-mail-budget-"));
	const f = fixture(home.path);
	const mail = mailLedger();
	const read = vi.spyOn(mail, "goalSpentUsd");
	const bounds = f.make(false, mail);
	const held = allowance(bounds.reserveLinkedTurn({ objectiveId: first, idempotencyKey: "first" }));
	const identity = mail.goalSpendRevision();
	expect(Object.isFrozen(identity)).toBe(true);
	const initialReads = read.mock.calls.length;
	expect(initialReads).toBeGreaterThan(0);
	bounds.refreshLinkedTurnBudgets();
	bounds.refreshLinkedTurnBudgets();
	expect(held.current()).toBe(true);
	expect(read).toHaveBeenCalledTimes(initialReads);
	mail.sent({ mailId: "one", objectiveId: first, agentId: "bot", worker: "native", hop: 1 });
	mail.awaited("one");
	expect(mail.goalSpendRevision()).toBe(identity);
	expect(held.current()).toBe(true);
	expect(read).toHaveBeenCalledTimes(initialReads);
	mail.ended("one", { how: "answered", meteredUsd: 0.25 });
	const paid = mail.goalSpendRevision();
	expect(paid).not.toBe(identity);
	bounds.refreshLinkedTurnBudgets();
	expect(read.mock.calls.length).toBeGreaterThan(initialReads);
	expect(held.current()).toBe(false);
	const paidReads = read.mock.calls.length;
	mail.sent({ mailId: "unrelated", objectiveId: second, agentId: "bot", worker: "native", hop: 1 });
	mail.retainGoals(new Set([first]), new Set([parent, first, second]));
	expect(mail.goalSpendRevision()).toBe(paid);
	bounds.refreshLinkedTurnBudgets();
	expect(read).toHaveBeenCalledTimes(paidReads);
	held.release();
	const next = allowance(bounds.reserveLinkedTurn({ objectiveId: second, idempotencyKey: "second" }));
	expect(next.budgetUsd).toBe(0.75);
	next.release();
});

it("keeps non-owning mail readers fresh across a ledger restart without borrowing an owning cache identity", () => {
	using home = mkdtempDisposableSync(join(tmpdir(), "pi-linked-mail-restart-"));
	const file = join(home.path, "session.jsonl");
	const f = fixture(home.path);
	const firstHost = mailLedger(file);
	firstHost.sent({ mailId: "one", objectiveId: first, agentId: "bot", worker: "native", hop: 1 });
	firstHost.ended("one", { how: "answered", meteredUsd: 0.25 });
	const proof = firstHost.goalSpendRevision();
	const reader: WorkerMailPort = { goalSpentUsd: (id) => readGoalMailSpentUsd(file, "hub", id) };
	const bounds = f.make(false, reader);
	const held = allowance(bounds.reserveLinkedTurn({ objectiveId: second, idempotencyKey: "second" }));
	expect(held.budgetUsd).toBe(0.75);
	const restarted = mailLedger(file);
	expect(restarted.goalSpendRevision()).not.toBe(proof);
	restarted.sent({ mailId: "two", objectiveId: first, agentId: "bot", worker: "native", hop: 1 });
	restarted.ended("two", { how: "answered", meteredUsd: 0.25 });
	expect(held.current()).toBe(false);
	held.release();
	const next = allowance(bounds.reserveLinkedTurn({ objectiveId: second, idempotencyKey: "third" }));
	expect(next.budgetUsd).toBe(0.5);
	next.release();
});
