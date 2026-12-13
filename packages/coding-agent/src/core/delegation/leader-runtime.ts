/** A leader's fleet share and the worker generations behind its persistent alias. */

import type { FleetScheduler } from "../fleet/fleet-types.ts";
import type { OrchestrationDispatchRequest } from "../orchestration/contracts.ts";
import type { BotRuntimeBindings } from "./bot-runtime-bindings.ts";
import type { LeaderControllerDeps } from "./leader-controller-ports.ts";
import type { WorkerAgentControlPort } from "./worker-agent-control.ts";
import { contractGrantsChildren } from "./worker-nested-start.ts";

interface LeaderRuntime {
	readonly bindings: Pick<BotRuntimeBindings, "runtime" | "runtimes" | "botOf">;
	readonly fleet: () => Pick<FleetScheduler, "openShare" | "closeShare">;
	readonly control: Pick<
		WorkerAgentControlPort,
		"listWorkerAgents" | "hasPendingControlMessages" | "retireWorkerAgent"
	>;
	readonly dispatch: (agentId: string) => OrchestrationDispatchRequest | undefined;
}

/** Share membership follows the worker runtime id. A top-level leader shares the root. */
export function leaderRuntimePorts({
	bindings,
	fleet,
	control,
	dispatch,
}: LeaderRuntime): Pick<
	LeaderControllerDeps,
	"workers" | "directBotOf" | "runtimesOf" | "restartLeaderRuntimeIfLeaf" | "openSubtree" | "closeSubtree"
> {
	return {
		workers: () => control.listWorkerAgents(),
		directBotOf: (runtime) => bindings.botOf(runtime)?.agentId,
		runtimesOf: (alias) => bindings.runtimes(alias),
		openSubtree: (alias, parent) =>
			fleet().openShare({
				subtreeId: bindings.runtime(alias),
				parentSubtreeId: parent === undefined ? "" : bindings.runtime(parent),
				weight: 1,
			}),
		closeSubtree: (alias, reason) => fleet().closeShare(bindings.runtime(alias), reason),
		restartLeaderRuntimeIfLeaf(alias) {
			// A generation started before promotion cannot grant children. Replace it only when its entire
			// family is idle and its inbox is empty, so neither a running turn nor a message can be lost.
			const runtimes = new Set(bindings.runtimes(alias));
			const live = control
				.listWorkerAgents()
				.filter((agent) => runtimes.has(agent.agentId) && agent.status !== "retired");
			const first = live[0];
			if (
				!first ||
				live.some((agent) => agent.activity !== "idle" || control.hasPendingControlMessages(agent.agentId))
			)
				return;
			if (contractGrantsChildren(dispatch(first.agentId)?.executionContract)) return;
			for (const agent of live) control.retireWorkerAgent(agent.agentId, undefined);
		},
	};
}
