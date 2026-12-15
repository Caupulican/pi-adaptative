import { expect, it } from "vitest";
import { EMPTY_ATTEMPT_USAGE } from "../src/core/orchestration/attempt-usage.ts";
import { ORCHESTRATION_SCHEMA_VERSION } from "../src/core/orchestration/contracts.ts";
import {
	PLACEMENT_ABANDONED,
	REMOTE_HELPER_PROFILE,
	remoteJobAuthorization,
} from "../src/core/orchestration/linked-placement.ts";
import { emptyProjection } from "../src/core/orchestration/task-runtime-projection.ts";
import type { AttemptRuntimeState, TaskRuntimeProjection } from "../src/core/orchestration/task-runtime-state.ts";
import { linkedTurnLiabilities } from "../src/core/remote/leader-liabilities.ts";

const time = "2026-12-13T12:00:00.000Z";

function attempt(id = "one", budgetUsd: number | undefined = 0.2): AttemptRuntimeState {
	return {
		attemptId: id,
		taskId: `task-${id}`,
		status: "running",
		checkpointIds: [],
		createdAt: time,
		updatedAt: time,
		dispatch: {
			taskId: `task-${id}`,
			instructions: "Read and report",
			resourcePointerIds: [],
			profileId: "remote-leader",
			executionKind: "managed-process",
			provider: "link",
			logicalLaneId: `remote-${id}`,
			authorizationId: remoteJobAuthorization("machine-one"),
			placement: { idempotencyKey: `placement-${id}` },
			turnOrigin: { v: 1, k: "worker-result", thirdParty: true },
		},
		grant: {
			schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
			grantId: `grant-${id}`,
			objectiveId: "delegation-goal",
			taskId: `task-${id}`,
			attemptId: id,
			subjectId: `remote-${id}`,
			role: "implementer",
			capabilities: [],
			allowedTools: ["read"],
			resources: [],
			readPaths: [],
			writePaths: [],
			deniedPaths: [],
			budget: budgetUsd === undefined ? {} : { maxCostUsd: budgetUsd },
			policyVersion: "fixture",
			decisionTrace: [],
			issuedAt: time,
		},
	};
}

function snapshot(...attempts: AttemptRuntimeState[]): TaskRuntimeProjection {
	return {
		...emptyProjection(),
		attempts: Object.fromEntries(attempts.map((entry) => [entry.attemptId, entry])),
		tasks: Object.fromEntries(
			attempts.map((entry) => [
				entry.taskId,
				{
					attemptIds: [entry.attemptId],
					task: {
						schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
						taskId: entry.taskId,
						objectiveId: "delegation-goal",
						title: "Read",
						description: "Read",
						role: "implementer",
						status: "running",
						dependsOn: [],
						requiredCapabilities: [],
						acceptanceCriterionIds: [],
						riskBudget: {},
						createdAt: time,
						updatedAt: time,
					},
				},
			]),
		),
	};
}

it.each(["running", "cancelled", "expired", "failed"] as const)(
	"retains the admitted cap without an executor invoice (%s)",
	(status) => {
		const turn = { ...attempt(), status, usageAccounting: { total: { ...EMPTY_ATTEMPT_USAGE }, generations: {} } };
		expect(linkedTurnLiabilities(snapshot(turn))).toEqual([
			{
				idempotencyKey: "placement-one",
				objectiveId: "delegation-goal",
				budgetUsd: 0.2,
				spentUsd: 0,
				settled: false,
			},
		]);
	},
);

it.each([0, 0.03])("settles an authoritative metered share, including a known zero invoice (%s)", (meteredCostUsd) => {
	const turn = {
		...attempt(),
		status: "cancelled" as const,
		usageAccounting: { total: { ...EMPTY_ATTEMPT_USAGE, costUsd: 0.1, meteredCostUsd }, generations: {} },
	};
	expect(linkedTurnLiabilities(snapshot(turn))[0]).toMatchObject({ spentUsd: meteredCostUsd, settled: true });
});

it("retains unknown token-only spend and releases a definite never-offered turn", () => {
	const unknown = {
		...attempt("unknown"),
		status: "cancelled" as const,
		usageAccounting: { total: { ...EMPTY_ATTEMPT_USAGE, totalTokens: 23 }, generations: {} },
	};
	const abandoned = { ...attempt("abandoned"), status: "cancelled" as const, reasonCode: PLACEMENT_ABANDONED };
	expect(linkedTurnLiabilities(snapshot(unknown, abandoned)).map((entry) => entry.settled)).toEqual([false, true]);
});

it("holds a completed helper's full reservation until its final invoice", () => {
	const base = attempt("helper");
	const helper = {
		...base,
		status: "completed" as const,
		dispatch: { ...base.dispatch, profileId: REMOTE_HELPER_PROFILE },
		usageAccounting: { total: { ...EMPTY_ATTEMPT_USAGE }, generations: {} },
	};
	expect(linkedTurnLiabilities(snapshot(helper))[0]).toMatchObject({ budgetUsd: 0.2, settled: false });
	const billed = {
		...helper,
		usageAccounting: { total: { ...EMPTY_ATTEMPT_USAGE, meteredCostUsd: 0 }, generations: {} },
	};
	expect(linkedTurnLiabilities(snapshot(billed))[0]).toMatchObject({ budgetUsd: 0.2, spentUsd: 0, settled: true });
});

it("uses a legacy positive invoice conservatively and keeps the absence of a cap explicit", () => {
	const legacy = attempt("legacy");
	legacy.grant = { ...legacy.grant!, budget: {} };
	legacy.usageAccounting = { total: { ...EMPTY_ATTEMPT_USAGE, costUsd: 0.04 }, generations: {} };
	// The charge can commit before the lifecycle transition. Keep the hold until both have landed.
	expect(linkedTurnLiabilities(snapshot(legacy))[0]).toMatchObject({ spentUsd: 0.04, settled: false });
	expect(linkedTurnLiabilities(snapshot({ ...legacy, status: "completed" }))).toEqual([
		{ idempotencyKey: "placement-legacy", objectiveId: "delegation-goal", spentUsd: 0.04, settled: true },
	]);
});

it("ignores unrelated or unbound attempts without assigning them to a linked objective", () => {
	const local = attempt("local");
	local.dispatch = { ...local.dispatch, executionKind: "in-process" };
	const unbound = attempt("unbound");
	unbound.dispatch = { ...unbound.dispatch, placement: undefined };
	const ordinary = attempt("ordinary");
	ordinary.dispatch = { ...ordinary.dispatch, profileId: "remote-job" };
	expect(linkedTurnLiabilities(snapshot(local, unbound, ordinary))).toEqual([]);
});
