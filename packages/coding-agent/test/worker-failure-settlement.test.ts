import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import {
	hostFinding,
	uncertainWorkerMutationFinding,
	WORKER_UNCERTAIN_MUTATION_OBSERVATION,
} from "../src/core/autonomy/host-findings.ts";
import {
	MAX_WORKER_CLAIM_CHANGED_FILES,
	MAX_WORKER_CLAIM_SUMMARY_BYTES,
	normalizeWorkerClaimForHost,
} from "../src/core/delegation/worker-claim.ts";
import {
	failedWorkerClaim,
	settleFailedWorkerClaim,
	workerFailureReason,
} from "../src/core/delegation/worker-failure-settlement.ts";
import { blockerForSourceCode } from "../src/core/delegation/worker-outcome.ts";
import { EMPTY_ATTEMPT_USAGE } from "../src/core/orchestration/attempt-usage.ts";
import { WorkerCheckpointCapacityError } from "../src/core/orchestration/checkpoint-retention.ts";
import type { StartedDelegationAttempt } from "../src/core/orchestration/delegation-ledger.ts";
import { executionContract, lifecycleFor, openWorkerLifecycle, ROOT_AGENT } from "./fixtures/worker-lifecycle.ts";

const usage = {
	...EMPTY_ATTEMPT_USAGE,
	toolCalls: 3,
	inputTokens: 17,
	outputTokens: 4,
	cacheReadTokens: 2,
	totalTokens: 23,
	costUsd: 0.25,
	activeWallClockMs: 350,
};

function failure(
	handle: StartedDelegationAttempt,
	cwd: string,
	error: Error = new WorkerCheckpointCapacityError(),
	getUsage = () => usage,
) {
	return {
		handle,
		cwd,
		reasonCode: workerFailureReason(error, getUsage),
		warn: vi.fn<(message: string) => void>(),
		claim: failedWorkerClaim(
			handle.taskId,
			handle.attemptId,
			error,
			["changed.ts"],
			[uncertainWorkerMutationFinding()],
		),
	};
}

function unavailableUsage(): never {
	throw new Error("usage read failed");
}

it("keeps checkpoint capacity distinct from an unstarted refusal and an interrupted run", () => {
	const error = new WorkerCheckpointCapacityError();
	for (const getUsage of [unavailableUsage, () => EMPTY_ATTEMPT_USAGE, () => usage]) {
		const reason = workerFailureReason(error, getUsage);
		expect(reason).toBe("worker_checkpoint_capacity_exhausted");
		expect(blockerForSourceCode(reason)).toBe("capacity_unavailable");
	}
	const ordinary = new Error(error.message);
	const preflight = workerFailureReason(ordinary, () => EMPTY_ATTEMPT_USAGE);
	expect(preflight).toBe("worker_preflight_error");
	expect(blockerForSourceCode(preflight)).toBe("preflight_failed");
	expect(workerFailureReason(ordinary, unavailableUsage)).toBe("worker_delegation_error");
	expect(workerFailureReason(ordinary, () => EMPTY_ATTEMPT_USAGE, true)).toBe("worker_delegation_error");
	for (const started of [
		{ toolCalls: 1 },
		{ providerRequestsOpened: 1, providerRequestsClosed: 0 },
		{ totalTokens: 3 },
		{ costUsd: 0.01 },
	]) {
		const reason = workerFailureReason(ordinary, () => ({ ...EMPTY_ATTEMPT_USAGE, ...started }));
		expect(reason).toBe("worker_delegation_error");
		expect(blockerForSourceCode(reason)).toBe("action_outcome_unknown");
	}
});

it.each([false, true])(
	"persists a failed worker's evidence independently of progress and usage flush (pending=%s)",
	(pending) => {
		const { lifecycle, directory, handle } = lifecycleFor(2);
		try {
			const changedPath = join(directory, "changed.ts");
			writeFileSync(changedPath, "changed");
			const checkpoint = vi.spyOn(lifecycle, "checkpoint").mockImplementation(() => {
				throw new WorkerCheckpointCapacityError();
			});
			const accounting = lifecycle.beginUsageAccounting(handle, EMPTY_ATTEMPT_USAGE);
			const flushUsage = vi.fn(() => {
				if (pending) throw new Error("receipt held");
				accounting.record(usage, undefined, { final: true });
			});
			const input = failure(handle, directory);
			expect(input.claim).toMatchObject({
				terminalAttemptId: handle.attemptId,
				parentReviewRequired: true,
				changedFiles: ["changed.ts"],
				hostFindings: [uncertainWorkerMutationFinding()],
			});
			settleFailedWorkerClaim(lifecycle, { flushUsage, ledger: { getUsage: () => usage } }, input);
			expect(checkpoint).not.toHaveBeenCalled();
			expect(flushUsage).toHaveBeenCalledOnce();
			expect(input.warn).toHaveBeenCalledTimes(pending ? 1 : 0);
			if (pending) expect(input.warn).toHaveBeenCalledWith(expect.stringContaining("receipt held"));

			const snapshot = lifecycle.getTaskRuntimeSnapshot();
			const terminal = snapshot.attempts[handle.attemptId]!;
			expect(terminal.status).toBe("failed");
			expect(terminal.checkpointIds).toEqual([]);
			expect(terminal.result).toMatchObject({
				status: "failed",
				reasonCode: "worker_checkpoint_capacity_exhausted",
				nextAction: "parent_review",
				usage: { inputTokens: 17, outputTokens: 4, totalTokens: 23, costUsd: 0.25, toolCalls: 3, wallClockMs: 350 },
				artifacts: [{ uri: pathToFileURL(changedPath).href, metadata: { fileState: "regular" } }],
				evidence: expect.arrayContaining([
					expect.objectContaining({
						trusted: true,
						metadata: { observation: WORKER_UNCERTAIN_MUTATION_OBSERVATION },
					}),
				]),
			});
			expect(terminal.usageAccounting?.total.totalTokens).toBe(pending ? 0 : usage.totalTokens);
			expect(snapshot.tasks[handle.taskId]?.outcome).toMatchObject({ blocker: "unverified_result" });
			expect(Object.keys(snapshot.notifications)).toHaveLength(1);

			// The same cumulative receipt may arrive after the failed result and again after a retry.
			accounting.record(usage);
			accounting.record(usage);
			const reopened = openWorkerLifecycle(directory);
			try {
				const recovered = reopened.getTaskRuntimeSnapshot().attempts[handle.attemptId]!;
				expect(recovered.result).toEqual(terminal.result);
				expect(recovered.usageAccounting?.total).toMatchObject(usage);
				expect(Object.values(recovered.usageReceipts ?? {})).toHaveLength(1);
			} finally {
				reopened.closeSession();
			}
		} finally {
			lifecycle.closeSession();
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

it("retains mutation evidence and prior receipts without inventing a final usage total when counters are unreadable", () => {
	const { lifecycle, directory, handle } = lifecycleFor(2);
	try {
		const accounting = lifecycle.beginUsageAccounting(handle, EMPTY_ATTEMPT_USAGE);
		accounting.record(usage);
		const executor = { flushUsage: vi.fn(), ledger: { getUsage: unavailableUsage } };
		const input = failure(handle, directory, new Error("interrupted after a write"), executor.ledger.getUsage);
		const original = structuredClone(input.claim);
		const claim = settleFailedWorkerClaim(lifecycle, executor, input);
		expect(executor.flushUsage).toHaveBeenCalledOnce();
		expect(input.warn).toHaveBeenCalledWith(expect.stringContaining("usage read failed"));
		expect(claim).toMatchObject({
			...original,
			status: "cancelled",
			blockers: [...(original.blockers ?? []), expect.stringContaining("worker_usage_unavailable")],
		});
		const snapshot = lifecycle.getTaskRuntimeSnapshot();
		const cancelled = snapshot.attempts[handle.attemptId]!;
		expect(cancelled).toMatchObject({
			status: "cancelled",
			reasonCode: "worker_delegation_error",
			usageAccounting: { total: usage },
		});
		expect(cancelled.result).toBeUndefined();
		expect(snapshot.tasks[handle.taskId]?.outcome).toMatchObject({ blocker: "action_outcome_unknown" });
		expect(Object.keys(snapshot.notifications)).toHaveLength(1);
	} finally {
		lifecycle.closeSession();
		rmSync(directory, { recursive: true, force: true });
	}
});

it("accepts late usage from a suspended generation without letting its failure end the resumed run", () => {
	const { lifecycle, directory, handle } = lifecycleFor(2);
	try {
		const accounting = lifecycle.beginUsageAccounting(handle, EMPTY_ATTEMPT_USAGE);
		lifecycle.suspendAgent(ROOT_AGENT, ROOT_AGENT, ROOT_AGENT);
		const suspended = lifecycle.getTaskRuntimeSnapshot();
		const { leaseId, fencingToken } = handle;
		expect(suspended.attempts[handle.attemptId]).toMatchObject({
			status: "suspended",
			lease: { leaseId, fencingToken },
		});
		expect(() =>
			lifecycle.ledger.runtime.cancelAttempt(handle.attemptId, "worker_delegation_error", {
				expectedLastOrdinal: suspended.lastOrdinal,
				leaseId,
				fencingToken,
			}),
		).toThrow(/lease changed/);
		const cancel = () => lifecycle.cancelFailedExecution(handle, "worker_delegation_error", "Late failure");
		expect(cancel()).toBeUndefined();
		expect(lifecycle.getTaskRuntimeSnapshot()).toEqual(suspended);
		const resumed = lifecycle.resumeAgent(ROOT_AGENT, ROOT_AGENT, 60_000);
		const executor = { flushUsage: () => accounting.record(usage), ledger: { getUsage: () => usage } };
		expect(() => settleFailedWorkerClaim(lifecycle, executor, failure(handle, directory))).toThrow(/stale/);
		expect(cancel()).toBeUndefined();
		const snapshot = lifecycle.getTaskRuntimeSnapshot();
		const inaccessible = failure(handle, directory);
		expect(() =>
			settleFailedWorkerClaim(
				lifecycle,
				{ flushUsage: () => {}, ledger: { getUsage: unavailableUsage } },
				inaccessible,
			),
		).toThrow(/original lease/);
		expect(inaccessible.warn).toHaveBeenCalledWith(expect.stringContaining("usage read failed"));
		const running = snapshot.attempts[handle.attemptId]!;
		expect(running.status).toBe("running");
		expect(running.lease?.fencingToken).toBe(resumed.fencingToken);
		expect(running.usageAccounting?.total).toMatchObject(usage);
		expect(running.result).toBeUndefined();
		expect(snapshot.notifications).toEqual({});

		const guard = {
			expectedLastOrdinal: snapshot.lastOrdinal,
			leaseId: resumed.leaseId,
			fencingToken: resumed.fencingToken,
		};
		for (const stale of [
			{ expectedLastOrdinal: snapshot.lastOrdinal - 1 },
			{ leaseId: handle.leaseId },
			{ fencingToken: handle.fencingToken },
		]) {
			expect(() =>
				lifecycle.ledger.runtime.cancelAttempt(handle.attemptId, "worker_delegation_error", { ...guard, ...stale }),
			).toThrow(/lease changed/);
		}
		expect(lifecycle.getTaskRuntimeSnapshot()).toEqual(snapshot);
		expect(lifecycle.cancelFailedExecution(resumed, "worker_delegation_error", "Current failure")).toMatchObject({
			status: "canceled",
			reasonCode: "worker_delegation_error",
		});
		expect(lifecycle.getTaskRuntimeSnapshot().tasks[handle.taskId]?.outcome).toMatchObject({
			blocker: "action_outcome_unknown",
		});
	} finally {
		lifecycle.closeSession();
		rmSync(directory, { recursive: true, force: true });
	}
});

it("does not cancel a new task attempt while handling the previous attempt's late failure", () => {
	const { lifecycle, directory, handle } = lifecycleFor(2);
	try {
		const executor = { flushUsage: () => {}, ledger: { getUsage: () => usage } };
		settleFailedWorkerClaim(lifecycle, executor, failure(handle, directory));
		const settled = lifecycle.getTaskRuntimeSnapshot();
		expect(lifecycle.cancelFailedExecution(handle, "worker_delegation_error", "Late failure")).toBeUndefined();
		expect(lifecycle.getTaskRuntimeSnapshot()).toEqual(settled);
		const replacement = lifecycle.prepare(
			{
				instructions: "Retry the same failed task.",
				executionContract: executionContract(2),
				requiredCapabilities: [],
				attemptOfTaskId: handle.taskId,
			},
			handle.taskId,
		);
		expect(replacement.attempt.attemptId).not.toBe(handle.attemptId);
		const before = lifecycle.getTaskRuntimeSnapshot();
		expect(lifecycle.cancelFailedExecution(handle, "worker_delegation_error", "Late failure")).toBeUndefined();
		expect(lifecycle.getTaskRuntimeSnapshot()).toEqual(before);
	} finally {
		lifecycle.closeSession();
		rmSync(directory, { recursive: true, force: true });
	}
});

it("settles bounded and redacted provider errors while preserving the failure's observed changes", () => {
	const { lifecycle, directory, handle } = lifecycleFor(2);
	try {
		const credential = ["apikey", "synthetic_provider_fixture"].join("_");
		const input = failure(
			handle,
			directory,
			new Error(`provider refused ${credential} ${"界".repeat(MAX_WORKER_CLAIM_SUMMARY_BYTES)}`),
		);
		const claim = normalizeWorkerClaimForHost(input.claim);
		expect(claim.summary).not.toContain(credential);
		expect(claim.summary).toContain("[REDACTED]");
		expect(Buffer.byteLength(claim.summary, "utf8")).toBeLessThanOrEqual(MAX_WORKER_CLAIM_SUMMARY_BYTES);
		expect(claim).toMatchObject({ changedFiles: ["changed.ts"], parentReviewRequired: true });
		settleFailedWorkerClaim(
			lifecycle,
			{ flushUsage: () => {}, ledger: { getUsage: () => usage } },
			{ ...input, claim },
		);
		expect(lifecycle.getTaskRuntimeSnapshot().attempts[handle.attemptId]?.result).toMatchObject({
			status: "failed",
			summary: claim.summary,
		});
	} finally {
		lifecycle.closeSession();
		rmSync(directory, { recursive: true, force: true });
	}
});

it.each([0, 1, 2])(
	"keeps one mutation uncertainty when paths overflow and eight overlaps compete with %s existing copies",
	(copies) => {
		const overlaps = Array.from({ length: 8 }, (_, index) => hostFinding("overlap", `Concurrent change ${index}`));
		const findings = [...overlaps, ...Array.from({ length: copies }, uncertainWorkerMutationFinding)];
		const paths = Array.from({ length: MAX_WORKER_CLAIM_CHANGED_FILES + 1 }, (_, index) => `changed-${index}.ts`);
		const claim = normalizeWorkerClaimForHost(
			failedWorkerClaim("task", "attempt", new Error("Interrupted"), paths, findings),
		);
		expect(claim.changedFiles).toHaveLength(MAX_WORKER_CLAIM_CHANGED_FILES);
		expect(claim.parentReviewRequired).toBe(true);
		expect(claim.hostFindings?.filter((finding) => finding.code === "mutation_uncertain")).toEqual([
			uncertainWorkerMutationFinding(),
		]);
		expect(claim.hostFindings?.filter((finding) => finding.code === "overlap")).toHaveLength(7);
		expect(claim.hostFindings?.at(-1)).toMatchObject({
			code: "omitted",
			text: expect.stringContaining("1 further host finding"),
		});
		expect(claim.blockers?.filter((line) => line.startsWith("worker_mutation_uncertain:"))).toHaveLength(1);
	},
);
