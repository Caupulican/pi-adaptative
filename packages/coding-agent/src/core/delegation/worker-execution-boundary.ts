/** Refresh the worker's lease, owner lineage and current conversation origin before executing a tool. */
import type { BeforeToolCallResult } from "../../kernel/index.ts";
import { conversationTurnOrigin } from "../orchestration/attempt-agent-identity.ts";
import type { StartedDelegationAttempt } from "../orchestration/delegation-ledger.ts";
import { assertRunningAttemptLease } from "../orchestration/task-runtime-reducer.ts";
import {
	type AttemptRuntimeState,
	DurableTaskRuntimeError,
	type TaskRuntimeProjection,
} from "../orchestration/task-runtime-state.ts";
import type { ParentExecutionContext } from "./parent-execution-context.ts";

export function workerExecutionBoundary(
	read: () => TaskRuntimeProjection,
	handle: StartedDelegationAttempt,
	clock: { now(): number },
	check: ParentExecutionContext["checkWorkerBoundary"],
): (toolName: string, args: unknown, cwd: string) => { carriesThirdParty: boolean; refusal?: BeforeToolCallResult } {
	const { attemptId, leaseId, fencingToken } = handle;
	return (toolName, args, cwd) => {
		const snapshot = read();
		let attempt: AttemptRuntimeState;
		try {
			attempt = assertRunningAttemptLease(snapshot, attemptId, leaseId, fencingToken, clock.now());
		} catch (error) {
			if (!(error instanceof DurableTaskRuntimeError)) throw error;
			return { carriesThirdParty: false, refusal: { block: true, reason: error.message } };
		}
		const conversation = conversationTurnOrigin(snapshot, attempt);
		const carriesThirdParty = conversation?.thirdParty === true;
		const origin = carriesThirdParty ? conversation : (attempt.dispatch.turnOrigin ?? conversation);
		return { carriesThirdParty, refusal: check?.(toolName, args, cwd, origin, attempt.dispatch.receiptOrigin) };
	};
}
