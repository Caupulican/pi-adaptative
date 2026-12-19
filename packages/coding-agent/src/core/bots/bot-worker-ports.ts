/** Adapt bot dispatch to the session's worker control surface. Peer messages retain their sender and replay key. */
import type { BotOperatorDispatchHost } from "../delegation/bot-operator-dispatch.ts";
import type { LeaderController } from "../delegation/leader-controller.ts";
import { leaderRuntimePorts } from "../delegation/leader-runtime.ts";
import type { WorkerAgentControlPort } from "../delegation/worker-agent-control.ts";
import type { WorkerDelegationController } from "../delegation/worker-delegation-controller.ts";
import type { WorkerLifecycle } from "../delegation/worker-lifecycle.ts";
import type { BotRuntimeBindings } from "./bot-runtime-bindings.ts";

type WorkerCommands = Pick<
	BotOperatorDispatchHost,
	| "listWorkerAgents"
	| "getLaneRecords"
	| "sendSessionRootWorkerAgentMessage"
	| "followUpSessionRootWorkerAgent"
	| "startWorkerDelegation"
	| "getWorkerAttemptResult"
	| "cancelWorkerAgent"
>;

export function botWorkerPorts(
	commands: WorkerCommands &
		Pick<WorkerAgentControlPort, "hasOpenControlObligations" | "retireWorkerAgent"> & {
			getLeaders(): Pick<LeaderController, "leadsOpenDelegation">;
		},
	getWorkerController: () => Pick<WorkerDelegationController, "getAgentControl" | "getFleet" | "goalLanes">,
	lifecycle: () => Pick<WorkerLifecycle, "getTaskRuntimeSnapshot">,
	bindings: BotRuntimeBindings,
	cwd: () => string,
) {
	const leaders = leaderRuntimePorts({
		control: commands,
		bindings,
		cwd,
		fleet: () => getWorkerController().getFleet(),
		goalLanes: () => getWorkerController().goalLanes,
		snapshot: () => lifecycle().getTaskRuntimeSnapshot(),
	});
	const worker: WorkerCommands &
		Pick<BotOperatorDispatchHost, "messageWorkerPeer" | "getWorkerAttempt" | "prepareLeaderRuntime"> = {
		prepareLeaderRuntime: (id, objectiveId) =>
			(objectiveId !== undefined || !commands.getLeaders().leadsOpenDelegation(id)) &&
			leaders.prepareLeaderRuntime(id, objectiveId),
		getWorkerAttempt: (id) => lifecycle().getTaskRuntimeSnapshot().attempts[id],
		listWorkerAgents: () => commands.listWorkerAgents(),
		getLaneRecords: () => commands.getLaneRecords(),
		sendSessionRootWorkerAgentMessage: (...args) => commands.sendSessionRootWorkerAgentMessage(...args),
		followUpSessionRootWorkerAgent: (...args) => commands.followUpSessionRootWorkerAgent(...args),
		messageWorkerPeer: (agentId, message, peer) =>
			getWorkerController()
				.getAgentControl()
				.messageWorkerPeer(agentId, message, {
					senderAgentId: peer.senderAgentId,
					threadId: peer.threadId,
					expectReply: peer.expectReply,
					externalEvidence: true,
					idempotencyKey: peer.replayKey,
					...(peer.botPeer ? { botPeer: peer.botPeer } : {}),
					...(peer.turnOrigin ? { agentWords: { turnOrigin: peer.turnOrigin } } : {}),
					receiptOrigin: peer.receiptOrigin,
					delegationObjectiveId: peer.delegationObjectiveId,
				}),
		startWorkerDelegation: (...args) => commands.startWorkerDelegation(...args),
		getWorkerAttemptResult: (attemptId) => commands.getWorkerAttemptResult(attemptId),
		cancelWorkerAgent: (...args) => commands.cancelWorkerAgent(...args),
	};
	return { leaders, worker };
}
