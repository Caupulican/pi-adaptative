/** Refresh the worker's lease, owner lineage and conversation origin for request planning and tool execution. */
import type { BeforeToolCallResult } from "../../kernel/index.ts";
import { conversationTurnOrigin, workerIdForAttempt } from "../orchestration/attempt-agent-identity.ts";
import type { StartedDelegationAttempt } from "../orchestration/delegation-ledger.ts";
import { assertRunningAttemptLease } from "../orchestration/task-runtime-reducer.ts";
import {
	type AttemptRuntimeState,
	DurableTaskRuntimeError,
	type TaskRuntimeProjection,
} from "../orchestration/task-runtime-state.ts";
import type { ParentExecutionContext } from "./parent-execution-context.ts";

export function workerAttemptAuthority(snapshot: TaskRuntimeProjection, handle: StartedDelegationAttempt, at: number) {
	const { attemptId, leaseId, fencingToken } = handle;
	let attempt: AttemptRuntimeState;
	try {
		attempt = assertRunningAttemptLease(snapshot, attemptId, leaseId, fencingToken, at);
	} catch (error) {
		if (!(error instanceof DurableTaskRuntimeError)) throw error;
		return { refusal: { block: true, reason: error.message } };
	}
	const conversation = conversationTurnOrigin(snapshot, attempt);
	return {
		agentId: workerIdForAttempt(attempt) ?? attempt.taskId,
		origin: conversation?.thirdParty ? conversation : (attempt.dispatch.turnOrigin ?? conversation),
		receipt: attempt.dispatch.receiptOrigin,
	};
}

export function workerExecutionBoundary(
	read: () => TaskRuntimeProjection,
	handle: StartedDelegationAttempt,
	clock: { now(): number },
	check: ParentExecutionContext["checkWorkerBoundary"],
): (toolName: string, args: unknown, cwd: string) => { carriesThirdParty: boolean; refusal?: BeforeToolCallResult } {
	const binding = { ...handle };
	return (toolName, args, cwd) => {
		const { origin, receipt, refusal } = workerAttemptAuthority(read(), binding, clock.now());
		return {
			carriesThirdParty: origin?.thirdParty === true,
			refusal: refusal ?? check?.(toolName, args, cwd, origin, receipt),
		};
	};
}
