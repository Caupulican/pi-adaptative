/**
 * Where a released plan step runs: the base placement, or a linked machine for a read-only step when local room is zero, as
 * ordered code exits.
 */

import type { Placement } from "../placement/placement-types.ts";
import type { PlanNodeSpec } from "./plan-graph.ts";

export type PlanBotTarget =
	| { readonly kind: "local"; readonly botId: string; readonly canWrite: boolean }
	| { readonly kind: "remote"; readonly machineId: string };

export interface PlacementFacts {
	readonly namedBot?: PlanBotTarget;
	readonly localRunnable: number;
	readonly candidates: readonly { readonly machineId: string; readonly slots: number }[];
	readonly refused: ReadonlySet<string>;
	/** A remote-machine backend is registered: without one no machine can take a step, so a must-pin runs here. */
	readonly remoteBackend: boolean;
	/** The linked machine a placed job for this release already exists on: a replay returns to it, picking no candidate. */
	readonly boundMachine?: string;
}

/** The exit of a must-pinned step that runs here because no remote backend can take it. */
export const PIN_MUST_LOCAL = "pin_machine_must_local";

type Chosen = { readonly placement: Placement; readonly exit: string };

function remote(machineId: string, exit: string): Chosen {
	return { placement: { kind: "remote_machine", machineId }, exit };
}

/** The machine a step's pin names (prefer or must), or undefined for a pin on a bot, a leader or here, or no pin. */
export function pinnedMachineOf(node: PlanNodeSpec): string | undefined {
	const target = node.pin?.target;
	return typeof target === "object" && "machineId" in target ? target.machineId : undefined;
}

/** A bot name chooses an existing profile. It can never appoint a leader or create a new bot. */
export function pinnedBotOf(node: PlanNodeSpec): string | undefined {
	const target = node.pin?.target;
	return typeof target === "object" && "botId" in target ? target.botId : undefined;
}

/** Existing offers keep their machine while eligible. A new remote step must be a standalone read. */
export function placementFor(node: PlanNodeSpec, facts: PlacementFacts): Chosen | { readonly hold: string } {
	const base: Chosen = { placement: { kind: "local_worker" }, exit: node.pin ? "pin_kept_local" : "local_default" };
	const machine = pinnedMachineOf(node);
	const must = node.pin?.mode === "must";
	if (must && machine !== undefined)
		return facts.remoteBackend ? remote(machine, "pin_machine_must") : { ...base, exit: PIN_MUST_LOCAL };
	const portable =
		node.kind === "work" &&
		node.writeScope.length === 0 &&
		node.inputs.length === 0 &&
		!node.brief?.refs?.length &&
		node.pin?.target !== "here";
	const open = (id: string): boolean =>
		facts.remoteBackend &&
		facts.candidates.some((candidate) => candidate.machineId === id && candidate.slots > 0) &&
		!facts.refused.has(id);
	if (portable && facts.boundMachine !== undefined && open(facts.boundMachine))
		return remote(facts.boundMachine, "bound_machine");
	const alias = pinnedBotOf(node);
	if (alias !== undefined) {
		const target = facts.namedBot;
		if (target?.kind === "local" && node.kind === "work" && (node.writeScope.length === 0 || target.canWrite))
			return { placement: { kind: "bot", botId: target.botId }, exit: "pin_bot_local" };
		if (target?.kind === "remote" && portable && facts.remoteBackend && (must || open(target.machineId)))
			return remote(target.machineId, must ? "pin_machine_must" : "pin_bot_remote");
		if (must)
			return {
				hold: `The required bot ${alias} is unavailable or cannot take this step. Revise the target or the scope.`,
			};
	}
	if (!portable) return base;
	if (machine !== undefined && open(machine)) return remote(machine, "pin_machine_remote");
	if (facts.localRunnable >= 1) return base;
	const first = facts.candidates.find((candidate) => candidate.slots > 0 && !facts.refused.has(candidate.machineId));
	return first && facts.remoteBackend ? remote(first.machineId, "remote_room") : base;
}
