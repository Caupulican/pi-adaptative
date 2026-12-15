/** Decide which delivered requests a running worker can read or answer in the current conversation. */
import type { AgentBindingContract } from "../orchestration/contracts.ts";
import type { SenderTurn } from "./goal-mail.ts";
import type { WorkerAgentMailbox, WorkerAgentMessage } from "./worker-agent-control.ts";
import { type GoalContinuationOptions, goalWorkerContinuationAllowed } from "./worker-control-mailbox-admission.ts";

/** An expected denial of a reply to a particular requester or conversation. */
export class ReplyAuthorizationError extends Error {}

/** The admission decision for a new reply, shared by discovery and reply submission. */
export function replyAccessRefusal(
	options: GoalContinuationOptions,
	source: AgentBindingContract,
	turn: SenderTurn | undefined,
	request: WorkerAgentMessage,
	rootAddress: string,
): string | undefined {
	if (source.status === "retired" || !turn) return "A live worker turn is required to answer this request.";
	if (request.delegationObjectiveId !== turn.objectiveId) return "The request belongs to a different delegation.";
	const target = request.senderAgentId;
	if (!target) return "Worker reply request has no routable requester.";
	if (target === rootAddress) return undefined;
	const agent = options.getLifecycle().getAgent(target);
	if (!agent || agent.status === "retired") return "The requester is unavailable or retired.";
	if (turn.objectiveId && !goalWorkerContinuationAllowed(options, target, turn.objectiveId))
		return "The requester's worker does not have this goal's authority.";
	return undefined;
}

/** Read one mailbox snapshot, suppressing only explicitly denied conversation access. */
export function openWorkerReplyRequests(
	options: GoalContinuationOptions,
	source: AgentBindingContract,
	turn: SenderTurn | undefined,
	mailbox: WorkerAgentMailbox,
	rootAddress: string,
	authorizeRequest: (request: Pick<WorkerAgentMessage, "senderAgentId" | "threadId">) => void,
): WorkerAgentMessage[] {
	return mailbox.replyCandidates().filter((request) => {
		if (replyAccessRefusal(options, source, turn, request, rootAddress)) return false;
		try {
			authorizeRequest(request);
			return true;
		} catch (error) {
			if (error instanceof ReplyAuthorizationError) return false;
			throw error;
		}
	});
}
