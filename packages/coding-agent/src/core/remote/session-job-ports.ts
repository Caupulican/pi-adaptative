/** Bind a live session's placement authority and durable attempt invoices to the remote jobs protocol. */

import { recordedAttemptCostUsd, recordedAttemptMeteredCostUsd } from "../orchestration/attempt-usage.ts";
import { sameAttemptUsage, totalAttemptGenerationUsage } from "../orchestration/attempt-usage-generations.ts";
import type { BackgroundLaneControllerDeps } from "../orchestration/background-lane-deps.ts";
import { isMeteredSpend } from "../orchestration/risk-budget.ts";
import type { AttemptRuntimeState, TaskRuntimeProjection } from "../orchestration/task-runtime-state.ts";
import { terminalAttemptStatus } from "../orchestration/task-runtime-state.ts";
import { placedJobRef } from "./job-protocol.ts";
import type { RemoteJobPorts, RemoteJobSession } from "./remote-jobs.ts";
import { placedRoutineJobScope } from "./routine-job-origin.ts";

export function sessionJobPorts(
	deps: Pick<
		BackgroundLaneControllerDeps,
		"standing" | "hostedChannels" | "getSessionManager" | "getSessionId" | "getCwd" | "getModelRegistry"
	>,
	session: RemoteJobSession & { getStoredTaskRuntimeSnapshot(): TaskRuntimeProjection | undefined },
	attemptIsMetered: (attempt: AttemptRuntimeState) => boolean,
): RemoteJobPorts {
	return {
		session,
		placementOnly: !deps.standing.ownsProcessSingletons || !!deps.hostedChannels,
		routineJobScope: (receipt) => placedRoutineJobScope(deps.getSessionManager(), receipt),
		sessionId: () => deps.getSessionId(),
		cwd: () => deps.getCwd(),
		models: () => deps.getModelRegistry().getAvailable(),
		usesSubscription: (model) => !isMeteredSpend(model, deps.getModelRegistry()),
		attemptInvoice: (id, expectedJobRef) => {
			const snapshot = session.getStoredTaskRuntimeSnapshot();
			const attempt = snapshot?.attempts[id];
			if (!attempt || !snapshot) return undefined;
			if (!expectedJobRef || placedJobRef(attempt.dispatch.turnOrigin) !== expectedJobRef) return undefined;
			const accounting = attempt.usageAccounting;
			if (!terminalAttemptStatus(attempt.status) || !accounting) return undefined;
			const first = Object.values(accounting.generations).reduce<
				(typeof accounting.generations)[string] | undefined
			>(
				(found, candidate) => (!found || candidate.fencingToken < found.fencingToken ? candidate : found),
				undefined,
			);
			if (
				first?.fencingToken !== 1 ||
				first.baseline.costUsd !== 0 ||
				first.baseline.providerRequestsOpened !== 0 ||
				first.baseline.providerRequestsClosed !== 0
			)
				return undefined;
			try {
				if (
					!sameAttemptUsage(
						accounting.total,
						totalAttemptGenerationUsage(accounting.generations, accounting.legacyMetered),
					)
				)
					return undefined;
			} catch {
				return undefined;
			}
			const { providerRequestsOpened: opened, providerRequestsClosed: closed } = accounting.total;
			if (
				opened === undefined ||
				closed === undefined ||
				opened === 0 ||
				opened !== closed ||
				Object.values(accounting.generations).some(
					(generation) =>
						generation.baseline.providerRequestsOpened === undefined ||
						generation.baseline.providerRequestsClosed === undefined ||
						generation.reported.providerRequestsOpened === undefined ||
						generation.reported.providerRequestsClosed === undefined,
				)
			)
				return undefined;
			const costUsd = recordedAttemptCostUsd(attempt, snapshot.checkpoints);
			if (costUsd === undefined) return undefined;
			// Only a legacy attempt that never switched models has a reliable single billing class.
			const metered = !!attempt.runningModel || attemptIsMetered(attempt);
			return {
				costUsd,
				meteredCostUsd: costUsd === 0 ? 0 : recordedAttemptMeteredCostUsd(attempt, metered, snapshot.checkpoints),
				totalTokens: accounting.total.totalTokens,
			};
		},
	};
}
