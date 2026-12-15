import { expect, it, vi } from "vitest";
import type { TaskRuntimeProjection } from "../src/core/orchestration/task-runtime.ts";
import { PLAN_RECORD_VERSION } from "../src/core/plan/plan-graph.ts";
import { PlanResultGates } from "../src/core/plan/plan-result-gates.ts";

vi.mock("../src/core/plan/plan-evidence.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/core/plan/plan-evidence.ts")>()),
	planNodePacket: () => ({ status: "succeeded", uncovered: ["open"], remaining: [], findings: [] }),
	findingPairs: () => [{ key: "pair" }],
}));
vi.mock("../src/core/system-one/plan-result-review.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/core/system-one/plan-result-review.ts")>()),
	reviewFindingPairs: () => new Promise(() => {}),
	reviewDependents: async (_engine: unknown, _packet: unknown, nodes: { id: string }[]) =>
		new Map(nodes.map((node) => [node.id, { exit: "R3a_replan", detail: `revise ${node.id}` }])),
}));

it("retries one failed hold without losing other reviews, and drops a superseded reading", async () => {
	const node = (id: string, inputs: string[] = []) => ({ id, kind: "work", inputs, after: [], since: 1 });
	const snapshot = {
		plans: {
			p: {
				record: { v: PLAN_RECORD_VERSION, nodes: [node("a"), node("b", ["a"]), node("c", ["a"])] },
				nodes: { a: { since: 1, settled: {}, release: { taskId: "t" } }, b: { since: 1 }, c: { since: 1 } },
			},
		},
		tasks: { t: { outcome: { v: 1, outcomeId: "one" } } },
		attempts: {},
	} as unknown as TaskRuntimeProjection;
	const hold = vi.fn().mockImplementationOnce(() => {
		throw new Error("transient write");
	});
	const retry = vi.fn();
	const drain = vi.fn();
	const gates = new PlanResultGates({
		engine: () => ({ evaluate: vi.fn() }),
		signal: new AbortController().signal,
		hold,
		canHold: () => true,
		holdFailed: retry,
		holdSucceeded: () => {},
		drain,
	});
	gates.refresh(snapshot, () => undefined);
	expect(gates.hasActiveOperation(snapshot, "p", "b")).toBe(true);
	expect(gates.hasActiveOperation(snapshot, "p", "missing")).toBe(false);
	await Promise.resolve();
	await Promise.resolve();
	expect(drain).toHaveBeenCalled();
	expect(gates.hasActiveOperation(snapshot, "p", "b")).toBe(false);
	gates.refresh(snapshot, () => undefined);
	expect(hold.mock.calls.map((call) => call[1])).toEqual(["b", "c"]);
	expect(retry).toHaveBeenCalledTimes(1);
	// A fresh snapshot changes b's spec before the retry: its old review must not hold it.
	const changed = structuredClone(snapshot);
	(changed as unknown as { plans: { p: { record: { nodes: { since: number }[] } } } }).plans.p.record.nodes[1]!.since =
		2;
	gates.refresh(changed, () => undefined);
	expect(hold.mock.calls.map((call) => call[1])).toEqual(["b", "c", "c"]);
});

it("keeps a failed review hold on cooldown while other holds proceed", async () => {
	const node = (id: string, inputs: string[] = []) => ({ id, kind: "work", inputs, after: [], since: 1 });
	const snapshot = {
		plans: {
			p: {
				record: { v: PLAN_RECORD_VERSION, nodes: [node("a"), node("b", ["a"]), node("c", ["a"])] },
				nodes: { a: { since: 1, settled: {}, release: { taskId: "t" } }, b: { since: 1 }, c: { since: 1 } },
			},
		},
		tasks: { t: { outcome: { v: 1, outcomeId: "one" } } },
		attempts: {},
	} as unknown as TaskRuntimeProjection;
	const cooling = new Set<string>();
	const hold = vi.fn().mockImplementationOnce(() => {
		throw new Error("transient");
	});
	const gates = new PlanResultGates({
		engine: () => ({ evaluate: vi.fn() }),
		signal: new AbortController().signal,
		hold,
		drain: () => {},
		canHold: (key) => !cooling.has(key),
		holdFailed: (key) => {
			cooling.add(key);
		},
		holdSucceeded: (key) => {
			cooling.delete(key);
		},
	});
	gates.refresh(snapshot, () => undefined);
	await Promise.resolve();
	await Promise.resolve();
	gates.refresh(snapshot, () => undefined);
	gates.refresh(snapshot, () => undefined);
	expect(hold.mock.calls.map((call) => call[1])).toEqual(["b", "c", "c"]);
	cooling.clear();
	gates.refresh(snapshot, () => undefined);
	expect(hold.mock.calls.map((call) => call[1])).toEqual(["b", "c", "c", "b", "c"]);
});

it("holds only the result reviewed, and asks again after its outcome changes", async () => {
	const node = (id: string, inputs: string[] = []) => ({ id, kind: "work", inputs, after: [], since: 1 });
	const original = {
		plans: {
			p: {
				record: { v: PLAN_RECORD_VERSION, nodes: [node("a"), node("b", ["a"])] },
				nodes: { a: { since: 1, settled: {}, release: { taskId: "t" } }, b: { since: 1 } },
			},
		},
		tasks: { t: { outcome: { v: 1, outcomeId: "one" } } },
		attempts: {},
	} as unknown as TaskRuntimeProjection;
	const hold = vi.fn();
	const gates = new PlanResultGates({
		engine: () => ({ evaluate: vi.fn() }),
		signal: new AbortController().signal,
		hold,
		drain: () => {},
		canHold: () => true,
		holdFailed: () => {},
		holdSucceeded: () => {},
	});
	gates.refresh(original, () => undefined);
	const changed = structuredClone(original);
	(changed as unknown as { tasks: { t: { outcome: { outcomeId: string } } } }).tasks.t.outcome.outcomeId = "two";
	expect(gates.hasActiveOperation(original, "p", "b")).toBe(true);
	expect(gates.hasActiveOperation(changed, "p", "b")).toBe(false);
	await Promise.resolve();
	await Promise.resolve();
	gates.refresh(original, () => undefined);
	expect(hold).toHaveBeenCalledTimes(1);
	gates.refresh(changed, () => undefined);
	expect(hold).toHaveBeenCalledTimes(1);
	expect(gates.hasActiveOperation(changed, "p", "b")).toBe(true);
	await Promise.resolve();
	await Promise.resolve();
	gates.refresh(changed, () => undefined);
	expect(hold).toHaveBeenCalledTimes(2);
});

it("drops an active finding review when an ordering predecessor is no longer settled", () => {
	const work = (id: string) => ({ id, kind: "work", inputs: [], after: [], since: 1 });
	const snapshot = {
		plans: {
			p: {
				record: {
					v: PLAN_RECORD_VERSION,
					nodes: [
						work("a"),
						work("order"),
						{ id: "reduce", kind: "reduce", inputs: ["a"], after: ["order"], since: 1, join: { members: ["a"] } },
					],
				},
				nodes: {
					a: { since: 1, settled: {}, release: { taskId: "ta" } },
					order: { since: 1, settled: {}, release: { taskId: "to" } },
					reduce: { since: 1 },
				},
			},
		},
		tasks: { ta: { outcome: { v: 1, outcomeId: "one" } }, to: { outcome: { v: 1, outcomeId: "two" } } },
		attempts: {},
	} as unknown as TaskRuntimeProjection;
	const gates = new PlanResultGates({
		engine: () => ({ evaluate: vi.fn() }),
		signal: new AbortController().signal,
		hold: () => {},
		drain: () => {},
		canHold: () => true,
		holdFailed: () => {},
		holdSucceeded: () => {},
	});
	gates.refresh(snapshot, () => undefined);
	expect(gates.hasActiveOperation(snapshot, "p", "reduce")).toBe(true);
	const changed = structuredClone(snapshot);
	(
		changed as unknown as { plans: { p: { nodes: { order: { held: { reason: string } } } } } }
	).plans.p.nodes.order.held = { reason: "replan" };
	expect(gates.hasActiveOperation(changed, "p", "reduce")).toBe(false);
});
