/** A leader's fleet share and the worker generations behind its persistent alias. */

import type { FleetScheduler } from "../fleet/fleet-types.ts";
import type { OrchestrationDispatchRequest } from "../orchestration/contracts.ts";
import { isLeaderDelegationObjectiveId } from "../orchestration/delegation-ledger.ts";
import type { TaskRuntimeProjection } from "../orchestration/task-runtime.ts";
import type { BotRuntimeBindings } from "./bot-runtime-bindings.ts";
import { goalWorkerDispatchCompatible, type WorkerGoalLanePlacement } from "./goal-worker-ceiling.ts";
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
	readonly snapshot: () => TaskRuntimeProjection;
	readonly cwd: () => string;
	readonly goalLanes?: () => WorkerGoalLanePlacement | undefined;
}

/** Share membership follows the worker runtime id. A top-level leader shares the root. */
export function leaderRuntimePorts({
	bindings,
	fleet,
	control,
	dispatch,
	snapshot,
	cwd,
	goalLanes,
}: LeaderRuntime): Pick<
	LeaderControllerDeps,
	"workers" | "directBotOf" | "runtimesOf" | "prepareLeaderRuntime" | "openSubtree" | "closeSubtree"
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
		prepareLeaderRuntime(alias, objectiveId) {
			// A worker generation's contract is immutable. A different goal (or owner chat after a goal) needs
			// another generation, but never discard an active turn or queued control message to get one.
			const runtimes = new Set(bindings.runtimes(alias));
			const live = control
				.listWorkerAgents()
				.filter((agent) => runtimes.has(agent.agentId) && agent.status !== "retired");
			const state = snapshot();
			const incompatible = live.filter((agent) => {
				const turn = dispatch(agent.agentId);
				if (objectiveId !== undefined) {
					return (
						!contractGrantsChildren(turn?.executionContract) ||
						!goalWorkerDispatchCompatible(state, objectiveId, cwd(), turn, goalLanes?.())
					);
				}
				const prior = turn && state.tasks[turn.taskId]?.task.objectiveId;
				return prior === undefined || isLeaderDelegationObjectiveId(prior);
			});
			if (
				incompatible.some(
					(agent) =>
						agent.activity !== "idle" ||
						agent.dispatch === "queued" ||
						agent.dispatch === "running" ||
						control.hasPendingControlMessages(agent.agentId),
				)
			)
				return false;
			for (const agent of incompatible) control.retireWorkerAgent(agent.agentId, undefined);
			return true;
		},
	};
}
