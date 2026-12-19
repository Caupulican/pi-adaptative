/** A leader's fleet share and the worker generations behind its persistent alias. */

import type { BotRuntimeBindings } from "../bots/bot-runtime-bindings.ts";
import { isGeneratedBotRuntimeId } from "../bots/bot-runtime-id.ts";
import type { FleetScheduler } from "../fleet/fleet-types.ts";
import { liveAgentDescendants, retirementWorkBlocker } from "../orchestration/agent-retirement-lineage.ts";
import { agentTurnBasis } from "../orchestration/agent-turn-basis.ts";
import { isLeaderDelegationObjectiveId } from "../orchestration/delegation-ledger.ts";
import { type TaskRuntimeProjection, terminalAttemptStatus } from "../orchestration/task-runtime-state.ts";
import { goalWorkerDispatchCompatible, type WorkerGoalLanePlacement } from "./goal-worker-ceiling.ts";
import type { LeaderControllerDeps } from "./leader-controller-ports.ts";
import type { WorkerAgentControlPort } from "./worker-agent-control.ts";
import { contractGrantsChildren } from "./worker-nested-start.ts";

interface LeaderRuntime {
	readonly bindings: Pick<BotRuntimeBindings, "runtime" | "runtimes" | "botOf" | "generationContext">;
	readonly fleet: () => Pick<FleetScheduler, "openShare" | "closeShare">;
	readonly control: Pick<
		WorkerAgentControlPort,
		"listWorkerAgents" | "hasOpenControlObligations" | "retireWorkerAgent"
	>;
	readonly snapshot: () => TaskRuntimeProjection;
	readonly cwd: () => string;
	readonly goalLanes?: () => WorkerGoalLanePlacement | undefined;
}

/** Share membership follows the worker runtime id. A top-level leader shares the root. */
export function leaderRuntimePorts({
	bindings,
	fleet,
	control,
	snapshot,
	cwd,
	goalLanes,
}: LeaderRuntime): Pick<
	LeaderControllerDeps,
	"workers" | "directBotOf" | "runtimesOf" | "prepareLeaderRuntime" | "openSubtree" | "closeSubtree"
> {
	const runtimesOf = (alias: string) =>
		bindings.runtimes(alias).filter((runtime) => bindings.botOf(runtime)?.agentId === alias);
	return {
		workers: () => control.listWorkerAgents(),
		directBotOf: (runtime) => bindings.botOf(runtime)?.agentId,
		runtimesOf,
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
			const runtimes = new Set(runtimesOf(alias));
			const workers = control.listWorkerAgents();
			const live = workers.filter((agent) => runtimes.has(agent.agentId) && agent.status !== "retired");
			const state = snapshot();
			const incompatible = live.filter((agent) => {
				const basis = agentTurnBasis(state, agent.agentId);
				const turn = basis?.dispatch;
				if (objectiveId !== undefined) {
					return (
						!contractGrantsChildren(turn?.executionContract) ||
						!goalWorkerDispatchCompatible(state, objectiveId, cwd(), turn, goalLanes?.())
					);
				}
				const prior = basis?.sourceObjectiveId;
				return prior === undefined || isLeaderDelegationObjectiveId(prior);
			});
			if (!incompatible.length) return true;
			const depthById = new Map<string, number>();
			for (const root of incompatible) {
				const basis = agentTurnBasis(state, root.agentId);
				const prior = basis?.sourceObjectiveId;
				if (!basis || !prior || (!basis.live && !terminalAttemptStatus(basis.status))) return false;
				const objective = state.objectives[prior]?.objective;
				// Pruning carries terminal turns of a closed delegation. A missing live objective proves nothing.
				const closed = objective
					? objective.status === "completed" || objective.status === "cancelled"
					: !basis.live;
				if (!depthById.has(root.agentId)) depthById.set(root.agentId, 0);
				for (const { id, depth } of liveAgentDescendants(state, root.agentId)) {
					const child = agentTurnBasis(state, id);
					if (
						!isLeaderDelegationObjectiveId(prior) ||
						!closed ||
						!child ||
						(!child.live && !terminalAttemptStatus(child.status)) ||
						child.sourceObjectiveId !== prior ||
						bindings.generationContext(id).teamId !== undefined ||
						(isGeneratedBotRuntimeId(id) && !bindings.botOf(id))
					)
						return false;
					depthById.set(id, Math.max(depthById.get(id) ?? 0, depth));
				}
			}
			if (retirementWorkBlocker(state, new Set(depthById.keys()))) return false;
			const views = new Map(workers.map((agent) => [agent.agentId, agent]));
			for (const id of depthById.keys()) {
				const agent = views.get(id);
				if (
					agent?.activity !== "idle" ||
					agent.dispatch === "queued" ||
					agent.dispatch === "running" ||
					control.hasOpenControlObligations(id)
				)
					return false;
			}
			// Each retirement rechecks the live state. A retry after interruption resumes at the remaining leaves.
			for (const [id] of [...depthById].sort((left, right) => right[1] - left[1]))
				control.retireWorkerAgent(id, undefined);
			return true;
		},
	};
}
