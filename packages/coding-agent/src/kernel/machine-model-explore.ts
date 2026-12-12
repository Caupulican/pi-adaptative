/**
 * Bounded, exhaustive exploration of a model. `exploreGraph` runs a breadth-first search over the reachable nodes, where a
 * node is a state with the crash and drop counts its path has used, and it records every edge, including self-loops and
 * edges into nodes already seen, so that later checks (liveness, projection) can read the whole graph. `summarizeModel`
 * checks invariants and deadlocks over that graph; `tracePath` returns the path to any node. Order is fixed: initial states
 * in order, then actions in declaration order with their successors in returned order, then crash entries in declaration
 * order. One model therefore always yields one graph and one report.
 *
 * A search that reaches `bounds.maxStates` stops with `exhausted: false`, which is a failure, never a pass. A node the stop
 * prevented from expanding is never reported as a deadlock. A deadlock is a reachable state, not marked terminal, with no
 * successor from a step action; crash and lossy steps are environment moves and do not count as progress.
 *
 * Counterexample format: `init#<i>` followed by the edge labels from that initial state, where `<i>` is its position in
 * `init` and a crash edge is labelled `crash(<actor>)`. Breaches and deadlocks both use this format.
 */

import type {
	ModelAction,
	ModelBreach,
	ModelEdge,
	ModelGraph,
	ModelNode,
	ModelReport,
	ModelSpec,
} from "./machine-model.ts";
import { crash, crashLabel, createStateEncoder, defineModel } from "./machine-model.ts";

/** A node while `exploreGraph` builds it. The same shape as `ModelNode`, with the edge list still growing. */
interface DraftNode<V> {
	index: number;
	state: V;
	key: string;
	init: number;
	depth: number;
	via: ModelNode<V>["via"];
	crashes: number;
	drops: number;
	expanded: boolean;
	edges: ModelEdge[];
}

/** A model's pure guards and transitions depend only on the state. Reachability also depends on the path's budgets. */
interface State<V> {
	readonly value: V;
	readonly key: string;
	readonly visits: number[][];
	enabled?: Move<V>[];
}

interface Move<V> {
	readonly action: Pick<ModelAction<V>, "name" | "apply">;
	readonly kind: ModelEdge["kind"];
	targets?: State<V>[];
}

/** Builds the reachable graph of a model. Returns with `exhausted: false` as soon as `bounds.maxStates` would be exceeded. */
export function exploreGraph<V>(spec: ModelSpec<V>): ModelGraph<V> {
	defineModel(spec);
	const { maxStates, maxCrashes, maxDrops } = spec.bounds;
	const nodes: DraftNode<V>[] = [];
	const encodeState = createStateEncoder();
	const states = new Map<string, State<V>>();
	const queue: State<V>[] = [];
	const restarts = (spec.crashes ?? []).map(({ actor }) => ({
		name: crashLabel(actor),
		apply: (value: V) => crash(spec, actor, value),
	}));

	function intern(value: V): State<V> {
		const key = encodeState(value);
		const known = states.get(key);
		if (known) return known;
		const state: State<V> = { key, value, visits: [] };
		states.set(key, state);
		return state;
	}

	// Admit a separate BFS node for every reachable (state, crashes, drops), keeping its first path.
	function admit(
		state: State<V>,
		crashes: number,
		drops: number,
		init: number,
		parent?: number,
		action?: string,
	): number | undefined {
		state.visits[crashes] ??= [];
		const visits = state.visits[crashes];
		const known = visits[drops];
		if (known !== undefined) return known;
		if (nodes.length >= maxStates) return undefined;
		const index = nodes.length;
		const via = parent === undefined || action === undefined ? undefined : { parent, action };
		const depth = via === undefined ? 0 : nodes[via.parent].depth + 1;
		nodes.push({
			index,
			state: state.value,
			key: state.key,
			init,
			depth,
			via,
			crashes,
			drops,
			expanded: false,
			edges: [],
		});
		queue.push(state);
		visits[drops] = index;
		return index;
	}

	// Generate on first use so a cutoff cannot run later guards or validate unvisited successors.
	function* enabled(state: State<V>): Generator<Move<V>> {
		const moves: Move<V>[] = [];
		state.enabled = moves;
		for (const action of spec.actions) {
			if (!action.guard(state.value)) continue;
			const move: Move<V> = { action, kind: action.lossy === true ? "loss" : "step" };
			moves.push(move);
			yield move;
		}
		for (const action of restarts) {
			const move: Move<V> = { action, kind: "crash" };
			moves.push(move);
			yield move;
		}
	}

	function targets(move: Move<V>, value: V): Iterable<State<V>> {
		const next = move.action.apply(value);
		if (Array.isArray(next)) return manyTargets(move, next);
		move.targets = [intern(next as V)];
		return move.targets;
	}

	function* manyTargets(move: Move<V>, successors: readonly V[]): Generator<State<V>> {
		const values: State<V>[] = [];
		move.targets = values;
		for (const next of successors) {
			const state = intern(next);
			values.push(state);
			yield state;
		}
	}

	for (const [init, value] of spec.init.entries()) {
		if (admit(intern(value), 0, 0, init) === undefined) return { nodes, exhausted: false };
	}
	for (const node of nodes) {
		const state = queue[node.index];
		let evaluated = state.enabled === undefined;
		for (const move of state.enabled ?? enabled(state)) {
			const crashes = node.crashes + (move.kind === "crash" ? 1 : 0);
			const drops = node.drops + (move.kind === "loss" ? 1 : 0);
			if (crashes > maxCrashes || drops > maxDrops) continue;
			evaluated ||= move.targets === undefined;
			for (const next of move.targets ?? targets(move, state.value)) {
				const to = admit(next, crashes, drops, node.init, node.index, move.action.name);
				if (to === undefined) return { nodes, exhausted: false };
				node.edges.push({ action: move.action.name, kind: move.kind, to });
			}
		}
		if (evaluated && encodeState(node.state) !== node.key) {
			throw new Error(`model "${spec.name}": an action changed a state it was given; apply must return a new state`);
		}
		node.expanded = true;
	}
	return { nodes, exhausted: true };
}

/** The counterexample path to `index`: the initial state's position, then each edge label on the BFS tree down to it. */
export function tracePath<V>(graph: ModelGraph<V>, index: number): string[] {
	const steps: string[] = [];
	let node = graph.nodes[index];
	while (node.via !== undefined) {
		steps.push(node.via.action);
		node = graph.nodes[node.via.parent];
	}
	steps.reverse();
	return [`init#${node.init}`, ...steps];
}

/**
 * Checks every invariant and deadlock over an explored graph. Nodes are visited in discovery order, so the first breach of
 * an invariant, and the first deadlock of a state, are the shortest ones.
 */
export function summarizeModel<V>(spec: ModelSpec<V>, graph: ModelGraph<V>): ModelReport {
	const broken: ModelBreach[] = [];
	const breached = new Set<string>();
	const deadlocks: (readonly string[])[] = [];
	const deadlocked = new Set<string>();
	const fired = new Set<string>();
	for (const node of graph.nodes) {
		for (const invariant of spec.invariants) {
			if (breached.has(invariant.name) || invariant.holds(node.state)) continue;
			breached.add(invariant.name);
			broken.push({ invariant: invariant.name, path: tracePath(graph, node.index) });
		}
		for (const edge of node.edges) fired.add(edge.action);
		const hasStep = node.edges.some((edge) => edge.kind === "step");
		const stuck = node.expanded && !hasStep && spec.terminal?.(node.state) !== true;
		if (stuck && !deadlocked.has(node.key)) {
			deadlocked.add(node.key);
			deadlocks.push(tracePath(graph, node.index));
		}
	}
	return {
		states: graph.nodes.length,
		exhausted: graph.exhausted,
		broken,
		deadlocks,
		fired: [...fired].sort(),
	};
}
