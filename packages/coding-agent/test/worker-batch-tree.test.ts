/** Whole fan-outs reserve outstanding work without consuming tree room twice for sequential verification. */
import { expect, it } from "vitest";
import { workerBatchHeadroom } from "../src/core/delegation/worker-batch-preflight.ts";
import type { WorkerDelegationRequest } from "../src/core/delegation/worker-delegation-request.ts";
import type { FreshWorkerAdmission } from "../src/core/delegation/worker-fit-route.ts";
import { emptyProjection } from "../src/core/orchestration/task-runtime-projection.ts";
import type { TaskRuntimeProjection } from "../src/core/orchestration/task-runtime-state.ts";
import { WORK_TREE_CAPACITY_EXHAUSTED } from "../src/core/orchestration/work-tree-capacity.ts";

function room(
	requests: readonly WorkerDelegationRequest[],
	treeHeadroom: () => number,
	options: {
		replay?: (request: WorkerDelegationRequest) => boolean;
		snapshot?: TaskRuntimeProjection;
		verifier?: boolean;
	} = {},
) {
	return workerBatchHeadroom(
		requests.map((request) => ({ request, dependencyGated: true })),
		{
			snapshot: options.snapshot ?? emptyProjection(),
			willReplay: options.replay ?? (() => false),
			resolve: () => ({ ok: true, ...(options.verifier ? { verifierShipment: {} } : {}) }) as FreshWorkerAdmission,
			identitySkipReason: () => undefined,
			canStartNow: () => false,
			objectiveOf: () => undefined,
			directStarts: () => 0,
			freeQueueSlots: 100,
			treeHeadroom,
		},
	);
}

function subject(status: "running" | "completed"): TaskRuntimeProjection {
	return {
		...emptyProjection(),
		tasks: { subject: { task: { taskId: "subject" }, attemptIds: ["current"] } },
		attempts: {
			current: {
				attemptId: "current",
				status,
				dispatch: { executionContract: { verifier: {} } },
				...(status === "completed" ? { result: { nextAction: "independent_verification_required" } } : {}),
			},
		},
	} as unknown as TaskRuntimeProjection;
}

it("refuses the whole batch before starting either member when one tree slot remains", () => {
	expect(room([{ instructions: "First" }, { instructions: "Second" }], () => 1)).toBe(WORK_TREE_CAPACITY_EXHAUSTED);
});

it("counts a fresh turn of an idle reusable worker while excluding an exact replay", () => {
	const replay = { instructions: "Previously admitted", messageReplayKey: "same-command" };
	const reused = { instructions: "New turn", reuseAgentId: "idle-reader" };
	expect(room([replay, reused], () => 1, { replay: (request) => request === replay })).toBeUndefined();
	expect(room([reused], () => 0)).toBe(WORK_TREE_CAPACITY_EXHAUSTED);
	expect(
		room(
			[replay],
			() => {
				throw new Error("Replay must not read tree settings");
			},
			{ replay: () => true },
		),
	).toBeUndefined();
});

it("reuses a subject's slot for its sequential verifier", () => {
	expect(room([{ instructions: "Implement and verify" }], () => 1, { verifier: true })).toBeUndefined();
	expect(room([{ instructions: "Unrelated" }], () => 1, { snapshot: subject("running") })).toBeUndefined();
});

it("keeps room for a completed subject's current verifier and releases that reservation only once", () => {
	const snapshot = subject("completed");
	const verifier = { instructions: "Verify", verificationOfTaskId: "subject", verificationOfAttemptId: "current" };
	expect(room([{ instructions: "Unrelated" }], () => 1, { snapshot })).toBe(WORK_TREE_CAPACITY_EXHAUSTED);
	expect(room([verifier], () => 1, { snapshot })).toBeUndefined();
	expect(room([{ ...verifier, verificationOfAttemptId: "stale" }], () => 1, { snapshot })).toBe(
		WORK_TREE_CAPACITY_EXHAUSTED,
	);
});
