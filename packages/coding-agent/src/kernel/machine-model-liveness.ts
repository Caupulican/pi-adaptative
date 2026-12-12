/**
 * Liveness over an explored model graph, for the kernel model checker. A liveness property says that every fair run reaches its
 * goal. `checkLiveness` reports the ways a fair run can avoid the goal. A stall is a reachable state where the goal is unmet and no
 * fair action is enabled, so the run may stop there under weak fairness. A fair cycle is a non-trivial strongly connected set of
 * step edges inside the states that miss the goal, in which every fair action is either disabled in some state or taken on an edge
 * of the set. Crash and lossy edges consume a budget, so no cycle contains one: cycles are made of step edges only. Strong
 * components come from an iterative Tarjan pass, so a large graph cannot overflow the call stack. A breach carries the path format
 * of `tracePath`; the checking script merges these breaches with the invariant breaches of `summarizeModel`.
 */

import type { ModelAction, ModelGraph, ModelSpec } from "./machine-model.ts";
import { tracePath } from "./machine-model-explore.ts";

export interface LivenessBreach {
	readonly name: string;
	/** The path to the first state of the failing run, in the format of `tracePath`. */
	readonly path: readonly string[];
	/** The edge labels of the cycle that repeats forever, from the first state back to itself. Empty for a stall. */
	readonly cycle: readonly string[];
}

/** Whether `name` matches `pattern`, where `*` matches any run of characters and every other character stands for itself. */
function globMatches(pattern: string, name: string): boolean {
	const source = pattern
		.split("*")
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
		.join(".*");
	return new RegExp(`^${source}$`).test(name);
}

/** The action names of the model that some pattern in `patterns` names, in declaration order. */
export function fairNamesOf<V>(spec: ModelSpec<V>, patterns: readonly string[]): string[] {
	return spec.actions
		.map((action) => action.name)
		.filter((name) => patterns.some((pattern) => globMatches(pattern, name)));
}

/** Every way a liveness property's fair list is malformed: no entry, or a pattern that names no action of the model. */
export function livenessShapeFailures<V>(spec: ModelSpec<V>): string[] {
	const failures: string[] = [];
	for (const property of spec.liveness ?? []) {
		if (property.fair.length === 0) failures.push(`liveness "${property.name}" has no fair action`);
		for (const pattern of property.fair) {
			if (fairNamesOf(spec, [pattern]).length === 0)
				failures.push(`liveness "${property.name}" names no action for the fair pattern "${pattern}"`);
		}
	}
	return failures;
}

/** Visits filtered step components in Tarjan order; a true result stops at the first selected breach. */
function strongComponents<V>(
	graph: ModelGraph<V>,
	misses: Uint8Array,
	visit: (component: Uint32Array, inside: (index: number) => boolean) => boolean,
): void {
	const count = graph.nodes.length;
	// Zero is unseen, positive is on the component stack, negative identifies a completed component.
	const index = new Int32Array(count);
	const low = new Uint32Array(count);
	const stack = new Uint32Array(count);
	const workNodes = new Uint32Array(count);
	const nextEdges = new Uint32Array(count);
	let stacked = 0;
	let depth = 0;
	let counter = 0;
	for (let root = 0; root < count; root++) {
		if (!misses[root] || index[root] !== 0) continue;
		workNodes[depth] = root;
		nextEdges[depth++] = 0;
		index[root] = low[root] = ++counter;
		stack[stacked++] = root;
		while (depth > 0) {
			const node = workNodes[depth - 1];
			const out = graph.nodes[node].edges;
			if (nextEdges[depth - 1] < out.length) {
				const edge = out[nextEdges[depth - 1]++];
				if (edge.kind !== "step" || !misses[edge.to]) continue;
				const target = edge.to;
				if (index[target] === 0) {
					index[target] = low[target] = ++counter;
					stack[stacked++] = target;
					workNodes[depth] = target;
					nextEdges[depth++] = 0;
				} else if (index[target] > 0) {
					low[node] = Math.min(low[node], index[target]);
				}
				continue;
			}
			depth--;
			if (depth > 0) {
				const parent = workNodes[depth - 1];
				low[parent] = Math.min(low[parent], low[node]);
			}
			if (low[node] !== index[node]) continue;
			const componentId = -index[node];
			const end = stacked;
			let member: number;
			do {
				member = stack[--stacked];
				index[member] = componentId;
			} while (member !== node);
			if (end - stacked === 1 && !out.some((edge) => edge.kind === "step" && edge.to === node)) continue;
			// This view is consumed before later pushes reuse the popped slots; reverse preserves the original pop order.
			const component = stack.subarray(stacked, end).reverse();
			if (visit(component, (target) => index[target] === componentId)) return;
		}
	}
}

/** The labels of the BFS tree path from `start` down to `node`. */
function labelsFrom(
	prev: ReadonlyMap<number, { readonly from: number; readonly action: string }>,
	start: number,
	node: number,
): string[] {
	const labels: string[] = [];
	let at = node;
	while (at !== start) {
		const step = prev.get(at);
		if (step === undefined) break;
		labels.push(step.action);
		at = step.from;
	}
	return labels.reverse();
}

/** One cycle from `start` back to itself through step edges that stay inside the set `inside` accepts. */
function cycleThrough<V>(graph: ModelGraph<V>, start: number, inside: (index: number) => boolean): string[] {
	const prev = new Map<number, { readonly from: number; readonly action: string }>();
	const queue: number[] = [start];
	for (let head = 0; head < queue.length; head++) {
		const current = queue[head];
		for (const edge of graph.nodes[current].edges) {
			if (edge.kind !== "step" || !inside(edge.to)) continue;
			if (edge.to === start) return [...labelsFrom(prev, start, current), edge.action];
			if (prev.has(edge.to)) continue;
			prev.set(edge.to, { from: current, action: edge.action });
			queue.push(edge.to);
		}
	}
	return [];
}

/**
 * Every liveness breach of an explored graph, one per property (the shortest one found). A partial graph yields only real breaches:
 * a stall depends on the guards of expanded states and a cycle on explored edges, so a breach found there is in the model; a clean
 * partial graph proves nothing about the states it did not reach.
 */
export function checkLiveness<V>(spec: ModelSpec<V>, graph: ModelGraph<V>): LivenessBreach[] {
	const breaches: LivenessBreach[] = [];
	const actions = new Map(spec.actions.map((action) => [action.name, action] as const));
	for (const property of spec.liveness ?? []) {
		const fairActions = fairNamesOf(spec, property.fair)
			.map((name) => actions.get(name))
			.filter((action): action is ModelAction<V> => action !== undefined);
		const misses = new Uint8Array(graph.nodes.length);
		const stalled = graph.nodes.find((node) => {
			if (property.goal(node.state)) return false;
			misses[node.index] = 1;
			return node.expanded && !fairActions.some((action) => action.guard(node.state));
		});
		if (stalled !== undefined) {
			breaches.push({ name: property.name, path: tracePath(graph, stalled.index), cycle: [] });
			continue;
		}

		strongComponents(graph, misses, (component, inside) => {
			const first = component[0];
			const weaklyFair = fairActions.every(
				(action) =>
					component.some((index) => !action.guard(graph.nodes[index].state)) ||
					component.some((index) =>
						graph.nodes[index].edges.some(
							(edge) => edge.kind === "step" && edge.action === action.name && inside(edge.to),
						),
					),
			);
			if (!weaklyFair) return false;
			breaches.push({
				name: property.name,
				path: tracePath(graph, first),
				cycle: cycleThrough(graph, first, inside),
			});
			return true;
		});
	}
	return breaches;
}
