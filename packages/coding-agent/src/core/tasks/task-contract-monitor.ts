/** Deliver one advisory per streak of three completed turns with runnable steps and no active step. */
import { observeSessionTurns, type SessionTurnBoundaryHost } from "../orchestration/session-turn-boundary.ts";
import { findNextPendingStep, TASK_STEPS_ACTIVE_GUIDANCE, type TaskStepsState } from "./task-state.ts";

const TASK_CONTRACT_VIOLATION_THRESHOLD = 3;

export type TaskContractMonitorSession = SessionTurnBoundaryHost & {
	readonly sessionId: string;
	getTaskStepsStateSnapshot(): TaskStepsState | undefined;
	sendCustomMessage(
		message: { customType: string; content: string; display: boolean },
		options: { deliverAs: "nextTurn" },
	): Promise<unknown>;
};

export function observeTaskStepsContract(session: TaskContractMonitorSession, isCurrent: () => boolean): () => void {
	let sessionId = session.sessionId;
	let violations = 0;
	return observeSessionTurns(session, {
		started() {
			if (sessionId !== session.sessionId) {
				sessionId = session.sessionId;
				violations = 0;
			}
		},
		ended() {
			if (!isCurrent() || sessionId !== session.sessionId) return;
			const steps = session.getTaskStepsStateSnapshot()?.steps;
			const active = steps?.filter((step) => step.status === "in_progress").length ?? 0;
			if (!steps || active === 1 || (active === 0 && !findNextPendingStep(steps))) {
				violations = 0;
				return;
			}
			if (++violations !== TASK_CONTRACT_VIOLATION_THRESHOLD) return;
			const reason =
				active > 1 ? `${active} steps are in_progress at once` : "pending task_steps have none in_progress";
			const content = `Harness note: task_steps contract violated for ${violations} consecutive turns (${reason}). ${TASK_STEPS_ACTIVE_GUIDANCE}`;
			void session
				.sendCustomMessage(
					{ customType: "task_contract_nudge", content, display: false },
					{ deliverAs: "nextTurn" },
				)
				.catch(() => {
					// An advisory delivery failure must never disrupt the session.
				});
		},
	});
}
