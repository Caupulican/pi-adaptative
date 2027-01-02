import "./setup-tool-catalog.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEmptyUsage, getModel } from "@caupulican/pi-ai";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { RequestSpendBudget, RequestSpendRefusal } from "../src/core/cost/request-spend-budget.ts";
import { disposeDiscardedSessionUsage, sessionSemanticUsageOf } from "../src/core/cost/semantic-usage-delivery.ts";
import { DecisionEngineRouter } from "../src/core/decision/engine-router.ts";
import { MechanicalDecisionEngine } from "../src/core/decision/engines/mechanical-decision-engine.ts";
import { runBoundedSubmissionCompletion } from "../src/core/memory/bounded-submission-completion.ts";
import { judgeDecision } from "../src/core/memory/knowledge-admission.ts";
import { sessionJudgment } from "../src/core/memory/knowledge-judgment-runner.ts";
import { KnowledgeStore } from "../src/core/memory/knowledge-store.ts";
import { KnowledgeWorkUnresolved } from "../src/core/memory/knowledge-work-journal.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { evidencedAnswer } from "../src/core/system-one/answer-acceptance.ts";
import type { SemanticDecisionEngine } from "../src/kernel/decision/engine.ts";
import { createDecisionProgram } from "../src/kernel/decision/program.ts";
import { knowledgeBoolean, knowledgeIdentityMatch } from "../src/kernel/decision/thresholds.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

it("requires sufficient evidence before accepting either answer at its inclusive threshold", () => {
	expect(evidencedAnswer(undefined, 0, "yes", "no")).toBe("unasked");
	expect(evidencedAnswer(1, undefined, "yes", "no")).toBe("unasked");
	expect(evidencedAnswer(0, 0.899, "yes", "no")).toBe("evidence_insufficient");
	expect(evidencedAnswer(0.1, 0.9, "yes", "no")).toBe("no");
	expect(evidencedAnswer(0.899, 1, "yes", "no")).toBe("open");
	expect(evidencedAnswer(0.9, 0.9, "yes", "no")).toBe("yes");
});

it("keeps knowledge identity unresolved without a valid probability and sufficient confidence", () => {
	expect(knowledgeBoolean(0.1, 0.9)).toBe(false);
	expect(knowledgeBoolean(0.9, 0.9)).toBe(true);
	for (const value of [undefined, Number.NaN, Infinity, -0.1, 1.1, 0.101, 0.899]) {
		expect(knowledgeBoolean(value, 1)).toBeUndefined();
		expect(knowledgeBoolean(1, value)).toBeUndefined();
	}
});

it("uses the selected engine first and records every allowed fallback in rank order", async () => {
	const program = createDecisionProgram({
		id: "readiness",
		decisions: [{ id: "work_remaining", kind: "boolean", instruction: "Does work remain?" }],
	});
	const fallback = new MechanicalDecisionEngine();
	const first = {
		id: "first",
		model: fallback.model,
		capabilities: () => fallback.capabilities(),
		evaluate: async () => {
			throw new Error("unavailable");
		},
	};
	const router = new DecisionEngineRouter([fallback, first, { ...first, id: "denied" }], {
		allowed: (engine, consequence) => consequence === "high" && engine.id !== "denied",
		score: (engine) => (engine === fallback ? 0 : 1),
	});
	expect(router.select(program)).toBeUndefined();
	expect(router.select(program, "high")).toBe(first);
	const result = await router.evaluateOrFallback(program, {}, { consequence: "high" });
	expect(result.audit).toMatchObject({
		engineId: fallback.id,
		fallbackChain: [first.id, fallback.id],
		policyDisposition: "accept",
	});
});

it("reuses the session judge only for the same host, model, accounting owner and route", () => {
	const model = getModel("openai", "gpt-4o");
	if (!model) throw new Error("Expected the judgment fixture model.");
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
	const host = {
		usageOwner: () => sessionSemanticUsageOf(manager),
		runIsolatedCompletion: async () => {
			throw new Error("selection must not spend");
		},
	};
	try {
		const route = "knowledge_collection";
		const current = sessionJudgment(host, model, route, undefined);
		expect(sessionJudgment(host, { ...model }, route, current).engine).toBe(current.engine);
		expect(sessionJudgment(host, { ...model, maxTokens: model.maxTokens + 1 }, route, current).engine).not.toBe(
			current.engine,
		);
		expect(sessionJudgment(host, model, "routine_intake", current).engine).not.toBe(current.engine);
		expect(sessionJudgment({ ...host }, model, route, current).engine).not.toBe(current.engine);
		disposeDiscardedSessionUsage(manager);
		expect(sessionJudgment(host, model, route, current).engine).not.toBe(current.engine);
	} finally {
		disposeDiscardedSessionUsage(manager);
	}
});

it.each([
	["received", false],
	["healthy", false],
	["received", true],
] as const)("enforces %s settlement when retention failure is %s", async (settlement, failRetention) => {
	const fault = new Error("retention failed");
	const model = getModel("openai", "gpt-4o");
	if (!model) throw new Error("Missing fixture model");
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
	const usageOwner = sessionSemanticUsageOf(manager);
	const budget = new RequestSpendBudget(1);
	let late: (() => Promise<unknown>) | undefined;
	try {
		const reading = runBoundedSubmissionCompletion({
			settlement,
			systemPrompt: "fixture",
			messages: [],
			model,
			maxTokens: 100,
			maxTurns: 1,
			budget,
			usageOwner,
			origin: usageOwner.captureOrigin(),
			stoppedLabel: "Fixture",
			lane: settlement === "healthy" ? "routine_intake" : "knowledge_collection",
			submission: {
				name: "submit",
				label: "Submit",
				description: "fixture",
				parameters: Type.Object({}),
				accept: () => ({ submission: "kept", text: "ok" }),
				retain: () => {
					if (failRetention) throw fault;
				},
			},
			runIsolatedCompletion: async ({ tools }) => {
				const submit = tools![0]!;
				late = () => submit.execute("call", {});
				if (failRetention) {
					await expect(late()).rejects.toBe(fault);
					return { stopReason: "stop", text: "", usage: createEmptyUsage() };
				}
				budget.record("response", 2, 1);
				await late();
				await expect(late()).rejects.toThrow(/already received/);
				return { stopReason: "stop", text: "", usage: createEmptyUsage() };
			},
		});
		if (failRetention) {
			await expect(reading).rejects.toBe(fault);
			await expect(late!()).rejects.toBe(fault);
			return;
		}
		if (settlement === "healthy") await expect(reading).rejects.toThrow(RequestSpendRefusal);
		else await expect(reading).resolves.toEqual({ status: "submitted", submission: "kept" });
		expect(late).toBeDefined();
		await expect(late!()).rejects.toThrow(/already ended/);
	} finally {
		disposeDiscardedSessionUsage(manager);
	}
});

it("requires the promised checkpoint, retains a completed judgment and fences an unmeasured retry", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-knowledge-checkpoint-"));
	const store = KnowledgeStore.open(dir, undefined, (id) => id === "measured");
	try {
		const program = createDecisionProgram({
			id: "readiness",
			decisions: [{ id: "work_remaining", kind: "boolean", instruction: "Does work remain?" }],
		});
		const local = new MechanicalDecisionEngine();
		let calls = 0;
		const engine: SemanticDecisionEngine = {
			id: local.id,
			model: local.model,
			capabilities: () => ({ ...local.capabilities(), requestLifecycle: true }),
			evaluate: async (p, state, options) => {
				calls++;
				if (calls > 1) options?.onRequestAdmitted?.("measured");
				if (calls === 3) {
					options?.onRequestAdmitted?.("unmeasured");
					throw new Error("missing response");
				}
				return local.evaluate(p, state);
			},
		};
		const judge = (revision: number) => judgeDecision({ engine, store }, program, { revision });
		await expect(judge(1)).rejects.toThrow("omitted request admission");
		const first = await judge(1);
		expect(await judge(1)).toEqual(first);
		await expect(judge(2)).rejects.toThrow("missing response");
		await expect(judge(2)).rejects.toBeInstanceOf(KnowledgeWorkUnresolved);
		expect(calls).toBe(3);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("applies knowledgeIdentityMatch distinct upper bound while keeping knowledgeBoolean strict", () => {
	expect(knowledgeIdentityMatch(0.9, 0.9)).toBe(true);
	expect(knowledgeIdentityMatch(0.25, 0.5)).toBe(false);
	expect(knowledgeIdentityMatch(0.0, undefined)).toBe(false);
	expect(knowledgeIdentityMatch(0.251, 1)).toBeUndefined();
	expect(knowledgeIdentityMatch(0.899, 1)).toBeUndefined();
	expect(knowledgeIdentityMatch(0.95, 0.899)).toBeUndefined();
});

it("reaps stale unclaimed started knowledge work and discards measured crashed attempts on read", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-knowledge-reap-"));
	let nowMs = 1_000_000;
	const clock = { now: () => nowMs };
	const store = KnowledgeStore.open(dir, clock, (id) => id === "measured-crash");
	const workId = "a".repeat(64);
	const measuredId = "b".repeat(64);
	const ownerId = "c".repeat(64);
	const windowId = "d".repeat(64);
	try {
		const staleAttempt = store.work.attempt([{ id: workId, owner: ownerId, window: windowId, kind: "extraction" }]);
		staleAttempt.admit("unmeasured-crash");
		expect(store.work.reapStaleStarted()).toBe(0);
		nowMs += 10 * 60_000;
		expect(store.work.reapStaleStarted()).toBe(1);
		expect(store.work.read(workId)).toBeUndefined();

		const measuredAttempt = store.work.attempt([
			{ id: measuredId, owner: ownerId, window: windowId, kind: "grounding" },
		]);
		measuredAttempt.admit("measured-crash");
		// Interrupted started work refuses automatic replay even when its usage receipt is known; only settle() or 10m reap clears it.
		expect(() => store.work.read(measuredId)).toThrow(KnowledgeWorkUnresolved);
		measuredAttempt.settle();
		expect(store.work.read(measuredId)).toBeUndefined();
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("keeps an unmeasured follow-up request unresolved across restart when the first request was measured", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-knowledge-multi-crash-"));
	const workId = "e".repeat(64);
	const ownerId = "c".repeat(64);
	const windowId = "d".repeat(64);
	const hasReceipt = (id: string) => id === "r1-measured" || id === "r3-measured";
	let store: KnowledgeStore | undefined = KnowledgeStore.open(dir, undefined, hasReceipt);
	try {
		const attempt = store.work.attempt([{ id: workId, owner: ownerId, window: windowId, kind: "extraction" }]);
		attempt.admit("r1-measured");
		attempt.admit("r2-unmeasured");
		attempt.admit("r3-measured");
		store.close();
		store = undefined;
		// Restart without in-process unmeasuredInProcess state.
		store = KnowledgeStore.open(dir, undefined, hasReceipt);
		expect(() => store!.work.read(workId)).toThrow(KnowledgeWorkUnresolved);
	} finally {
		store?.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
