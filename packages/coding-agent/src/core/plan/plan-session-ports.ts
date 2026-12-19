/** Bind a plan executor to the owning session's current branch, receipts and orchestration runtime. */

import { readWorkerClaimSnapshotForAttempt } from "../delegation/session-worker-claim.ts";
import type { WorkerLifecycle } from "../delegation/worker-lifecycle.ts";
import { captureWorkerReceiptOrigin } from "../delegation/worker-receipt-origin.ts";
import type { BackgroundLaneControllerDeps } from "../orchestration/background-lane-deps.ts";
import type { PlanExecutorDeps } from "./plan-executor.ts";

type Session = Pick<
	BackgroundLaneControllerDeps,
	| "getSessionManager"
	| "getGoalStateSnapshot"
	| "getOrchestrationHome"
	| "getSessionId"
	| "getSettingsManager"
	| "getTimers"
	| "deliverParentInput"
	| "observeHarnessNotice"
	| "systemOne"
>;

export function planSessionPorts(
	host: Session,
	lifecycle: Pick<WorkerLifecycle, "ledger" | "markNotificationsDelivered">,
) {
	const runtime = () => lifecycle.ledger.runtime;
	const rootEntries = () => host.getSessionManager().getBranch();
	return {
		runtime,
		rootEntries,
		engine: () => host.systemOne.semanticDecisionEngine(),
		goal: () => host.getGoalStateSnapshot(),
		sessionId: () => host.getSessionId(),
		orchestrationHome: () => host.getOrchestrationHome(),
		// An attempt can hold its newest claim in the outbox while its transcript still has the previous one.
		workerClaim: (taskId, attemptId) =>
			readWorkerClaimSnapshotForAttempt(
				rootEntries(),
				runtime().getSnapshot().attempts[attemptId]?.parentWrites,
				taskId,
				attemptId,
			)?.claim,
		captureOrigin: () => captureWorkerReceiptOrigin(host.getSessionManager()),
		deliverParentInput: host.deliverParentInput.bind(host),
		acknowledge: (ids) => lifecycle.markNotificationsDelivered(ids),
		observeNotice: (read) => host.observeHarnessNotice?.("plan-lost", read),
		timers: () => host.getTimers().port("orchestration"),
		landGate: () => host.getSettingsManager().getWorktreeSyncSettings(),
	} satisfies Partial<PlanExecutorDeps>;
}
