import { expect, it, vi } from "vitest";
import { appendLaneRecordSnapshot } from "../src/core/autonomy/session-lane-record.ts";
import { AutonomyTelemetry } from "../src/core/autonomy-telemetry.ts";
import { createSessionCostSummary } from "../src/core/cost/cost-summary.ts";
import { aggregateDailyUsageFromEntries } from "../src/core/cost/daily-usage.ts";
import { appendWorkerClaimSnapshot } from "../src/core/delegation/session-worker-claim.ts";
import { appendLearningDecisionSnapshot } from "../src/core/learning/session-learning-decision.ts";
import { appendEvidenceBundleSnapshot } from "../src/core/research/session-evidence-bundle.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

it("reads one full session tree and keeps lane limits and metadata separate for each diagnostic family", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const root = appendLaneRecordSnapshot(manager, { laneId: "old", type: "research", status: "running" });
	appendLaneRecordSnapshot(manager, { laneId: "r", type: "research", status: "succeeded", goalId: "g" });
	appendEvidenceBundleSnapshot(manager, { query: "earlier branch", sources: [], findings: [] });
	manager.branch(root);
	appendLaneRecordSnapshot(manager, { laneId: "w", type: "worker", status: "running", goalId: "private" });
	appendWorkerClaimSnapshot(manager, { requestId: "w", status: "completed", summary: "finished", changedFiles: [] });
	appendLearningDecisionSnapshot(manager, {
		kind: "no-op",
		reasonCode: "skip",
		summary: "no change",
		confidence: 1,
		requiresApproval: false,
	});
	const getEntries = vi.fn(() => manager.getEntries());
	const todayWindow = { startMs: 0, endMs: 1 };
	const telemetry = new AutonomyTelemetry({
		getSessionManager: () => ({
			getEntries,
			appendCustomEntry: () => {
				throw new Error("unexpected write");
			},
		}),
		getLastModelRouterDecision: () => undefined,
		getLastResearchLaneSkipReason: () => "skip",
		getCostSummary: () =>
			createSessionCostSummary({ todayWindow, dailyTotals: aggregateDailyUsageFromEntries([], todayWindow) }),
		getGoalStateSnapshot: () => undefined,
		getActiveLaneCount: () => 0,
		getLearningAuditRecords: () => [],
	});
	const snapshot = telemetry.getDiagnosticSnapshot({ maxEntriesPerFamily: 1 });
	expect(getEntries).toHaveBeenCalledTimes(1);
	expect(snapshot.research).toMatchObject([
		{ title: "Lane r (succeeded)", metadata: { goalId: "g" } },
		{ title: "Research: earlier branch" },
		{ title: "Last skip" },
	]);
	expect(snapshot.delegation).toMatchObject([{ title: "Lane w (running)" }, { title: "Worker w (completed)" }]);
	expect(snapshot.delegation?.[0]?.metadata).not.toHaveProperty("goalId");
	expect(snapshot.learning).toMatchObject([{ title: "Learning (no-op)" }]);
});
