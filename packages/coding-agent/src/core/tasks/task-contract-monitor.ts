/** Deliver one advisory per streak of three completed turns with runnable steps and no active step. */
import type { AgentSession } from "../agent-session.ts";
import { observeSessionTurns } from "../session-turn-boundary.ts";
import { findNextPendingStep } from "./task-state.ts";

const TASK_CONTRACT_VIOLATION_THRESHOLD = 3;

export function observeTaskStepsContract(session: AgentSession, isCurrent: () => boolean): () => void {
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
			const content = `Harness note: task_steps contract violated for ${violations} consecutive turns (${reason}) — set exactly one runnable step to in_progress before continuing.`;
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
