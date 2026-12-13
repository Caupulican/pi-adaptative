/** Project reserved linked-turn spending from the admitted grant and its durable executor receipt, without reading files. */
import { attemptCostUsd } from "../delegation/delegation-spend.ts";
import type { LinkedTurnLiability } from "../delegation/request-cost-bounds.ts";
import { isLeaderDelegationObjectiveId } from "../orchestration/delegation-ledger.ts";
import { linkedTurnRole, PLACEMENT_ABANDONED } from "../orchestration/linked-placement.ts";
import {
	type AttemptRuntimeState,
	type TaskRuntimeProjection,
	terminalAttemptStatus,
} from "../orchestration/task-runtime-state.ts";

/** A terminal attempt's known charge proves its executor invoiced, including an explicitly metered zero. */
export function hasSettledLinkedTurnUsage(attempt: AttemptRuntimeState): boolean {
	const receipt = attempt.usageAccounting?.total;
	return (
		terminalAttemptStatus(attempt.status) &&
		(receipt?.meteredCostUsd !== undefined || (receipt !== undefined && receipt.costUsd > 0))
	);
}

/** One bounded pass over the current projection. Local terminal status alone never releases a linked budget. */
export function linkedTurnLiabilities(snapshot: TaskRuntimeProjection): readonly LinkedTurnLiability[] {
	const liabilities: LinkedTurnLiability[] = [];
	for (const attemptId in snapshot.attempts) {
		if (!Object.hasOwn(snapshot.attempts, attemptId)) continue;
		const attempt = snapshot.attempts[attemptId]!;
		if (!linkedTurnRole(attempt.dispatch)) continue;
		const objectiveId = snapshot.tasks[attempt.taskId]?.task.objectiveId;
		const key = attempt.dispatch.placement?.idempotencyKey;
		if (!key || !objectiveId || !isLeaderDelegationObjectiveId(objectiveId)) continue;
		// Linked generations start with no known metered share and zero raw counters. Only a
		// received executor invoice adds a known share or positive raw cost. A synthetic zero
		// in a local terminal result does not establish that the executor stopped or invoiced.
		const settled =
			(attempt.result?.reasonCode ?? attempt.reasonCode) === PLACEMENT_ABANDONED ||
			hasSettledLinkedTurnUsage(attempt);
		const budgetUsd = attempt.grant?.budget.maxCostUsd;
		liabilities.push({
			idempotencyKey: key,
			objectiveId,
			...(budgetUsd !== undefined ? { budgetUsd } : {}),
			spentUsd: attemptCostUsd(attempt),
			settled,
		});
	}
	return liabilities;
}
