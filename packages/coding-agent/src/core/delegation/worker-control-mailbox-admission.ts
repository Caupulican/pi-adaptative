/** The control mailbox scopes for root-authored messaging and quiescent model-transfer publication. */

import { isDeepStrictEqual } from "node:util";
import { isLeaderDelegationObjectiveId } from "../orchestration/delegation-ledger.ts";
import { modelTransferPendingForAgent } from "../orchestration/model-transfer-pending-index.ts";
import type { TaskRuntimeProjection } from "../orchestration/task-runtime-state.ts";
import type { WorkerReceiptOrigin } from "../orchestration/worker-receipt-origin.ts";
import { goalWorkerDispatchCompatible } from "./goal-worker-ceiling.ts";
import type {
	SessionRootWorkerAgentMessageOptions,
	WorkerAgentBroadcastResult,
	WorkerAgentMessageOptions,
} from "./worker-agent-control.ts";
import { WorkerAgentMailbox, workerAgentBroadcastTargetIdempotencyKey } from "./worker-agent-control.ts";
import type { WorkerAgentControlCoordinatorOptions } from "./worker-agent-control-coordinator.ts";
import { canonicalWorkerAgentIds } from "./worker-agent-id-set.ts";

export const MAX_MAILBOX_FAILURE_CHARS = 512;

type GoalContinuationOptions = Pick<WorkerAgentControlCoordinatorOptions, "getLifecycle" | "getCwd" | "goalLanes">;

/** An unscoped transcript fallback is safe only when the worker's durable basis is also unscoped. */
export function canUseUnscopedWorkerTranscript(options: GoalContinuationOptions, agentId: string): boolean {
	const lifecycle = options.getLifecycle();
	const dispatch = lifecycle.getAgentTurnDispatch(agentId);
	const objective = dispatch && lifecycle.getTaskRuntimeSnapshot().tasks[dispatch.taskId]?.task.objectiveId;
	return objective !== undefined && !isLeaderDelegationObjectiveId(objective);
}

export function goalWorkerContinuationAllowed(
	options: GoalContinuationOptions,
	agentId: string,
	objectiveId: string,
): boolean {
	const cwd = options.getCwd?.();
	const lifecycle = options.getLifecycle();
	return (
		!!cwd &&
		goalWorkerDispatchCompatible(
			lifecycle.getTaskRuntimeSnapshot(),
			objectiveId,
			cwd,
			lifecycle.getAgentTurnDispatch(agentId),
			options.goalLanes?.(),
		)
	);
}

/** A goal can send only to a worker admitted under its durable authority. */
export function assertGoalWorkerContinuation(
	options: GoalContinuationOptions,
	agentId: string,
	objectiveId: string | undefined,
): void {
	if (!objectiveId) return;
	if (!goalWorkerContinuationAllowed(options, agentId, objectiveId))
		throw new Error(
			"The recipient's worker does not have this goal's authority; ask the parent to start a compatible worker.",
		);
}

/** Validate every target identity before attempting any broadcast delivery. */
export function prepareWorkerBroadcast(agentIds: readonly string[], idempotencyKey: string) {
	return canonicalWorkerAgentIds(agentIds, "Worker broadcast").map((agentId) => ({
		agentId,
		key: workerAgentBroadcastTargetIdempotencyKey(idempotencyKey, agentId),
	}));
}

/** Attempt every canonical broadcast recipient independently and keep the accepted message identity. */
export function broadcastWorkerMessages(
	recipients: ReturnType<typeof prepareWorkerBroadcast>,
	send: (agentId: string, key: string) => ReturnType<WorkerAgentMailbox["enqueueWithReceipt"]>,
): { result: WorkerAgentBroadcastResult; created: boolean } {
	let created = false;
	const results = recipients.map(({ agentId, key }) => {
		try {
			const queued = send(agentId, key);
			created ||= queued.status === "retained" && queued.created;
			return {
				agentId,
				accepted: true as const,
				queued: true as const,
				replayed: queued.status === "completed_replay" || !queued.created,
				messageId: queued.messageId,
			};
		} catch (error) {
			return {
				agentId,
				accepted: false as const,
				error: (error instanceof Error ? error.message : String(error)).slice(0, MAX_MAILBOX_FAILURE_CHARS),
			};
		}
	});
	return { result: { results }, created };
}

/** Open a mailbox under the current project claim; discard a cached handle when its claim changes. */
export function getWorkerControlMailbox(
	agentId: string,
	mailboxes: Map<string, WorkerAgentMailbox>,
	options: WorkerAgentControlCoordinatorOptions,
): WorkerAgentMailbox {
	const agent = options.getLifecycle().getAgent(agentId);
	const projectClaim = agent ? options.peekConversationClaim?.(agent) : undefined;
	let mailbox = mailboxes.get(agentId);
	if (!mailbox || !isDeepStrictEqual(mailbox.getProjectClaim(), projectClaim)) {
		mailbox = new WorkerAgentMailbox({
			agentDir: options.agentDir,
			orchestrationHome: options.orchestrationHome,
			parentSessionId: options.parentSessionId,
			agentId,
			projectClaim,
			assertNewIntake: () =>
				assertWorkerMailboxAcceptsIntake(options.getLifecycle().getTaskRuntimeSnapshot(), agentId),
		});
		mailboxes.set(agentId, mailbox);
	}
	return mailbox;
}

export function sessionRootWorkerMessageOptions(
	options: SessionRootWorkerAgentMessageOptions,
	senderAgentId: string,
	receiptOrigin: WorkerReceiptOrigin | undefined,
): WorkerAgentMessageOptions {
	return {
		senderAgentId,
		...(receiptOrigin ? { receiptOrigin } : {}),
		...(options.threadId !== undefined ? { threadId: options.threadId } : {}),
		...(options.expectReply === true ? { expectReply: true } : {}),
		...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
		...(options.delegationObjectiveId !== undefined ? { delegationObjectiveId: options.delegationObjectiveId } : {}),
		...(options.agentWords !== undefined ? { agentWords: options.agentWords } : {}),
		...(options.ownerDirect === true ? { ownerDirect: true as const } : {}),
	};
}

export function withModelTransferSourceMailbox<T>(mailbox: WorkerAgentMailbox, agentId: string, publish: () => T): T {
	let result: T | undefined;
	if (
		!mailbox.withQuiescentMailbox(() => {
			result = publish();
		})
	)
		throw new Error(`Logical worker agent '${agentId}' has unresolved mailbox obligations.`);
	return result!;
}

export function assertWorkerMailboxAcceptsIntake(snapshot: TaskRuntimeProjection, agentId: string): void {
	if (snapshot.agents[agentId]?.status === "retired") throw new Error(`Logical worker agent '${agentId}' is retired.`);
	if (modelTransferPendingForAgent(snapshot, agentId))
		throw new Error(`Logical worker agent '${agentId}' is transferring its task.`);
}
