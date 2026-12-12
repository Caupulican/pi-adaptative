import { expect, it } from "vitest";
import { encodeState, type ModelSpec, replaceModelStep } from "../src/kernel/machine-model.ts";
import { exploreGraph, summarizeModel, tracePath } from "../src/kernel/machine-model-explore.ts";
import { checkLiveness } from "../src/kernel/machine-model-liveness.ts";

type State = { value: number };
const spec: ModelSpec<State> = {
	name: "budgets",
	vars: { durable: [], volatile: { value: 0 } },
	init: [{ value: 0 }, { value: 0 }],
	actions: [
		{ name: "choose", actor: "a", guard: (s) => !s.value, apply: (s) => [s, { value: 1 }, { value: 1 }] },
		{
			name: "drop",
			actor: "a",
			lossy: true,
			guard: () => true,
			apply(state) {
				if (this.actor !== "a" || !this.lossy) throw new Error("lost action metadata");
				return state;
			},
		},
	],
	crashes: [{ actor: "a", volatile: { value: 0 } }],
	bounds: { maxStates: 8, maxCrashes: 1, maxDrops: 1 },
	invariants: [],
	covers: [],
	variants: {},
};

it("shares a state across budgets without merging paths, self loops or repeated edges", () => {
	const graph = exploreGraph(spec);
	expect(graph.exhausted).toBe(true);
	expect(graph.nodes.map((n) => [n.state.value, n.crashes, n.drops, ...n.edges.map((e) => e.to)])).toEqual([
		[0, 0, 0, 0, 1, 1, 2, 3],
		[1, 0, 0, 4, 3],
		[0, 0, 1, 2, 4, 4, 5],
		[0, 1, 0, 3, 6, 6, 5],
		[1, 0, 1, 5],
		[0, 1, 1, 5, 7, 7],
		[1, 1, 0, 7],
		[1, 1, 1],
	]);
	expect(tracePath(graph, 7)).toEqual(["init#0", "drop", "crash(a)", "choose"]);
	expect(summarizeModel(spec, graph).deadlocks).toEqual([["init#0", "choose"]]);
});

it("stops mid-action before validating later successors or running later steps", () => {
	const graph = exploreGraph({
		...spec,
		bounds: { ...spec.bounds, maxStates: 1 },
		actions: [
			{ ...spec.actions[0], apply: (s) => [s, { value: 1 }, { value: NaN }] },
			{
				...spec.actions[1],
				guard: () => {
					throw new Error("too late");
				},
			},
		],
	});
	expect(graph.exhausted).toBe(false);
	expect(graph.nodes).toMatchObject([{ expanded: false, edges: [{ action: "choose", kind: "step", to: 0 }] }]);
	expect(summarizeModel(spec, graph).deadlocks).toEqual([]);
});

it("keeps invalid and mutated states visible, and never executes a forbidden loss", () => {
	const bounds = { ...spec.bounds, maxDrops: 0, maxCrashes: 0 };
	const explore = (apply: (s: State) => State) =>
		exploreGraph({
			...spec,
			bounds,
			init: [{ value: 0 }],
			actions: [
				{ ...spec.actions[0], apply },
				{
					...spec.actions[1],
					apply: () => {
						throw new Error("no budget");
					},
				},
			],
		});
	expect(explore((s) => s).nodes).toHaveLength(1);
	expect(() => explore((s) => ({ ...s, [Symbol()]: true }))).toThrow("symbol key");
	expect(() => explore((s) => Object.defineProperty({ ...s }, "extra", { value: 1 }))).toThrow("non-enumerable");
	expect(() => explore(() => ({ value: NaN }))).toThrow("not JSON data");
	expect(() =>
		explore((s) => {
			s.value++;
			return s;
		}),
	).toThrow("changed a state");
});

it("excludes goal states from fair cycles and keeps the first counterexample in traversal order", () => {
	const loop: ModelSpec<State> = {
		...spec,
		bounds: { ...spec.bounds, maxDrops: 0, maxCrashes: 0 },
		actions: [
			{ name: "turn", actor: "a", guard: () => true, apply: (s) => ({ value: s.value ? 0 : 1 }) },
			{ name: "finish", actor: "a", guard: () => true, apply: () => ({ value: 2 }) },
		],
		liveness: [{ name: "done", goal: (s) => s.value === 2, fair: ["turn", "finish"], brokenVariant: "intermittent" }],
		variants: { intermittent: (model) => replaceModelStep(model, "finish", { guard: (s) => s.value !== 1 }) },
	};
	const check = (model: ModelSpec<State>) => checkLiveness(model, exploreGraph(model));
	expect(check(loop)).toEqual([]);
	const intermittent = loop.variants.intermittent(loop);
	expect(check(intermittent)).toEqual([{ name: "done", path: ["init#0", "turn"], cycle: ["turn", "turn"] }]);
	expect(check({ ...intermittent, bounds: { ...loop.bounds, maxStates: 1 } })).toEqual([]);
	const stuck = replaceModelStep(intermittent, "turn", { guard: (s) => s.value !== 1 });
	expect(check(stuck)).toEqual([{ name: "done", path: ["init#0", "turn"], cycle: [] }]);
});

it("uses the full strict key when order, nested values or fields change", () => {
	const first = { value: 0, "a,b": ["x", "y"] };
	const reordered = { "a,b": first["a,b"], value: 0 };
	const reverse = { ...first, "a,b": ["y", "x"] };
	const extra = { ...first, note: { code: -0, flag: false } };
	const states = [first, reordered, reverse, extra, { value: 0 }];
	const graph = exploreGraph({ ...spec, init: states, actions: [], crashes: [] });
	expect(graph.nodes.map((n) => n.key)).toEqual([...new Set(states.map((s) => encodeState(s)))]);
	const malformed = { ...first, "a,b": Array<string>(2) };
	expect(() => exploreGraph({ ...spec, init: [first, malformed] })).toThrow('$["a,b"][0]');
});
