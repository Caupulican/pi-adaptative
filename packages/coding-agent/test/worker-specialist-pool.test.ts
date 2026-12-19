import { expect, it, vi } from "vitest";
import { BackgroundLaneController } from "../src/core/background-lane-controller.ts";
import { failedWorkerClaim } from "../src/core/delegation/worker-failure-settlement.ts";
import {
	onSpecialistSettlement,
	SpecialistSettlement,
	trimSpecialists,
} from "../src/core/delegation/worker-specialist-pool.ts";
import {
	describeWorkerSpecialization,
	selectReusableWorkerSpecialist,
	type WorkerSpecialistReuseInput,
} from "../src/core/delegation/worker-specialization-match.ts";
import type { OrchestrationEvent, WorkerExecutionContract } from "../src/core/orchestration/contracts.ts";
import type { TaskRuntimeProjection } from "../src/core/orchestration/task-runtime-state.ts";
import { createWorkerResultContract } from "../src/core/orchestration/worker-result-adapter.ts";
import { workerTerminalNotificationId } from "../src/core/orchestration/worker-terminal-notification.ts";
import type { WorkerClaim } from "../src/kernel/autonomy-contracts.ts";

const contract = {
	worker: {
		profile: { role: "implementer", profileId: "test", resourceProfileNames: [] },
		authority: {
			cwd: "/repo",
			capabilities: ["filesystem.read"],
			toolNames: ["read"],
			readPaths: ["/repo"],
			writePaths: [],
			deniedPaths: [],
		},
		resourcePointers: [],
		modelBinding: { provider: "fixture", modelId: "fast" },
	},
} as unknown as WorkerExecutionContract;

function fixture(count = 4) {
	const rows = Array.from({ length: count }, (_, i) => {
		const agentId = `worker-${i + 1}`;
		const taskId = `task-${agentId}`;
		const attemptId = `turn-${agentId}`;
		const agent = {
			agentId,
			rootAgentId: agentId,
			status: "registered",
			updatedAt: new Date(1000 + i).toISOString(),
			resumeContext: { sessionId: `context-${agentId}` },
		};
		const task = {
			task: { taskId, role: "implementer", status: "completed", objectiveId: "objective" },
			attemptIds: [attemptId],
		};
		const attempt = {
			attemptId,
			taskId,
			agentId,
			status: "completed",
			dispatch: { profileId: "test", executionContract: contract },
			result: { status: "completed", nextAction: "accept" },
		};
		const notice = { attemptId, status: "delivered" };
		const claim = {
			status: "completed",
			parentReviewRequired: false,
			hostVerdict: { verdict: "accepted", coveredRequirementIds: [] },
		};
		return { agent, task, attempt, notice, claim };
	});
	const snapshot = {
		agents: Object.fromEntries(rows.map((r) => [r.agent.agentId, r.agent])),
		tasks: Object.fromEntries(rows.map((r) => [r.attempt.taskId, r.task])),
		attempts: Object.fromEntries(rows.map((r) => [r.attempt.attemptId, r.attempt])),
		notifications: Object.fromEntries(rows.map((r) => [workerTerminalNotificationId(r.attempt.attemptId), r.notice])),
		objectives: {},
		approvals: {},
		plans: {},
		checkpoints: {},
		eventDeliveries: {},
		threadSubscriptions: {},
	};
	const state = snapshot as unknown as TaskRuntimeProjection;
	const blocked = new Set<string>();
	const retired: string[] = [];
	const warn = vi.fn();
	const pool: Parameters<typeof trimSpecialists>[0] = {
		snapshot: () => state,
		goal: () => undefined,
		claim: (attempt) =>
			rows.find((r) => r.attempt.attemptId === attempt.attemptId)?.claim as unknown as WorkerClaim | undefined,
		settled: (id) => !blocked.has(id),
		retire: (agent, check) => {
			if (!check()) return;
			retired.push(agent.agentId);
			snapshot.agents[agent.agentId]!.status = "retired";
		},
		warn,
	};
	const choose = (overrides: Partial<WorkerSpecialistReuseInput> = {}) =>
		selectReusableWorkerSpecialist({
			snapshot: state,
			candidate: describeWorkerSpecialization(contract, undefined, () => "repo"),
			namespaceKeyOf: () => "repo",
			isSettled: pool.settled,
			isInitializationCompatible: () => true,
			isContextReadable: () => true,
			...overrides,
		});
	return { rows, snapshot, pool, choose, retired, blocked, warn };
}

function addEarlierAttempt(
	f: ReturnType<typeof fixture>,
	options: {
		attemptId?: string;
		taskId?: string;
		taskStatus?: string;
		attemptStatus?: string;
		nextAction?: string;
		parentReviewRequired?: boolean;
		noticeStatus?: "pending" | "delivered";
	} = {},
) {
	const first = f.rows[0]!;
	const attemptId = options.attemptId ?? "earlier";
	const taskId = options.taskId ?? "past";
	const attemptStatus = options.attemptStatus ?? "partial";
	const earlierAttempt = {
		...first.attempt,
		attemptId,
		taskId,
		status: attemptStatus,
		result: { status: attemptStatus, nextAction: options.nextAction ?? "parent_review" },
	};
	const earlierTask = {
		task: { ...first.task.task, taskId, status: options.taskStatus ?? "completed" },
		attemptIds: [attemptId],
	};
	const earlierNotice = { attemptId, status: options.noticeStatus ?? "delivered" };
	const earlierClaim = {
		...first.claim,
		status: attemptStatus,
		parentReviewRequired: options.parentReviewRequired ?? false,
	};
	f.snapshot.tasks[taskId] = earlierTask;
	f.snapshot.attempts = { [attemptId]: earlierAttempt, ...f.snapshot.attempts };
	f.snapshot.notifications[workerTerminalNotificationId(attemptId)] = earlierNotice;
	const baseClaim = f.pool.claim;
	f.pool.claim = (attempt) =>
		attempt.attemptId === attemptId ? (earlierClaim as unknown as WorkerClaim) : baseClaim(attempt);
	return { earlierAttempt, earlierNotice, earlierClaim };
}

it("uses the most recent eligible equivalent, preserving named, independent and unavailable choices", () => {
	const { rows, choose, blocked } = fixture();
	expect(choose()).toEqual({ outcome: "reuse", agentId: "worker-4" });
	rows[2]!.agent.updatedAt = rows[3]!.agent.updatedAt;
	expect(choose()).toEqual({ outcome: "reuse", agentId: "worker-3" });
	blocked.add("worker-3");
	expect(choose({ agentId: "worker-3", releaseHold: () => ({ kind: "retained", cause: "busy" }) })).toMatchObject({
		skipReason: "worker_specialist_release_retained:worker-3:busy",
	});
	expect(choose({ agentId: "worker-2" })).toEqual({ outcome: "reuse", agentId: "worker-2" });
	expect(choose({ independentParallelIntent: true })).toEqual({ outcome: "fresh" });
	expect(choose({ isContextReadable: () => false })).toMatchObject({
		skipReason: "worker_specialist_context_unavailable",
	});
	Object.assign(rows[3]!.agent, { contextOrigin: { parentSessionId: "other" } });
	expect(choose()).toMatchObject({ outcome: "unavailable", skipReason: expect.stringContaining("choice_required") });
});

it("coalesces delivery outside the store callback and retires only after the last review, even without another admission", async () => {
	const { rows, retired, pool, warn, choose } = fixture();
	const first = rows[0]!;
	first.claim.parentReviewRequired = true;
	first.notice.status = "pending";
	first.attempt.result.nextAction = "parent_review";
	const sweep = vi.fn(() => trimSpecialists(pool));
	const settlement = new SpecialistSettlement(sweep);
	let listener: ((event: OrchestrationEvent) => void) | undefined;
	const stop = onSpecialistSettlement(
		{
			subscribe: (callback) => {
				listener = callback;
				return () => {
					listener = undefined;
				};
			},
		},
		() => settlement.signal(),
	);
	const emit = (type: OrchestrationEvent["type"]) => listener?.({ type } as OrchestrationEvent);
	first.notice.status = "delivered";
	emit("notification.delivered");
	emit("attempt.usage_delivered");
	expect(sweep).not.toHaveBeenCalled();
	await Promise.resolve();
	expect(sweep).toHaveBeenCalledTimes(1);
	expect(retired).toEqual([]);
	Object.assign(first.claim, { parentReviewedAt: "2026-01-01T12:00:00Z" });
	const lanes = {
		_workerBackgroundReady: true,
		deps: { isDisposed: () => false },
		_workerLifecycle: {},
		_parentWriteHolds: new Set(),
		_workers: { specialists: settlement },
	} as unknown as BackgroundLaneController;
	BackgroundLaneController.prototype.signalWorkerReceiptDelivery.call(lanes, "parent_review");
	await Promise.resolve();
	expect(retired).toEqual(["worker-1"]);
	expect(rows[0]!.notice.status).toBe("delivered");
	expect(choose({ agentId: "worker-1" })).toEqual({ outcome: "fresh" });
	emit("agent.retired");
	await Promise.resolve();
	expect(sweep).toHaveBeenCalledTimes(2);
	emit("attempt.receipts_delivered");
	await Promise.resolve();
	stop();
	emit("approval.resolved");
	await Promise.resolve();
	expect(sweep).toHaveBeenCalledTimes(3);
	expect(retired).toEqual(["worker-1"]);
	expect(warn).not.toHaveBeenCalled();
});

it("keeps a reviewed worker until delivery, and ignores stale settlement after reassignment", async () => {
	const { rows, pool, retired, warn } = fixture();
	const first = rows[0]!;
	Object.assign(first.claim, { parentReviewRequired: true, parentReviewedAt: "2026-01-01T12:00:00Z" });
	first.notice.status = "pending";
	const settlement = new SpecialistSettlement(() => trimSpecialists(pool));
	settlement.signal();
	await Promise.resolve();
	expect(retired).toEqual([]);
	first.notice.status = "delivered";
	const retire = pool.retire;
	pool.retire = (agent, check) => {
		Object.assign(first.agent, { activeAttemptId: "new-attempt" });
		retire(agent, check);
	};
	settlement.signal();
	await Promise.resolve();
	expect(retired).toEqual([]);
	Object.assign(first.agent, { activeAttemptId: undefined, contextOrigin: { parentSessionId: "other" } });
	pool.retire = retire;
	trimSpecialists(pool);
	expect(retired).toEqual([]);
	Object.assign(first.agent, { contextOrigin: undefined });
	trimSpecialists(pool);
	expect(retired).toEqual(["worker-1"]);
	expect(warn).not.toHaveBeenCalled();
});

it("waits for both admissions and rechecks the surplus after ownership changes", async () => {
	const { rows, pool, retired, blocked, warn } = fixture(5);
	const settle = new SpecialistSettlement(() => trimSpecialists(pool));
	const release = Promise.withResolvers<void>();
	const one = settle.admit(() => release.promise);
	const two = settle.admit(async () => {
		settle.signal();
	});
	await two;
	expect(retired).toEqual([]);
	rows[0]!.agent.status = "active";
	release.resolve();
	await one;
	expect(retired).toEqual(["worker-2"]);
	rows[0]!.agent.status = "registered";
	const retire = pool.retire;
	pool.retire = (agent, check) => {
		blocked.add("worker-5");
		retire(agent, check);
	};
	trimSpecialists(pool);
	expect(retired).toEqual(["worker-2"]);
	expect(warn).not.toHaveBeenCalled();
});

it("retains earlier obligations, an outstanding verifier, and unacknowledged writes even after a later turn", () => {
	const f = fixture();
	const { rows, pool, retired, warn } = f;
	const first = rows[0]!;
	const { earlierAttempt: earlier } = addEarlierAttempt(f, { attemptStatus: "completed", nextAction: "accept" });
	Object.assign(earlier, { parentWrites: { claim: {} } });
	trimSpecialists(pool);
	expect(retired).toEqual([]);
	Object.assign(earlier, { parentWrites: {} });
	first.attempt.status = first.attempt.result.status = "partial";
	first.task.task.status = "blocked";
	first.attempt.result.nextAction = "parent_review";
	Object.assign(first.claim, { parentReviewRequired: true, parentReviewedAt: "2026-01-01T12:00:00Z" });
	trimSpecialists(pool);
	expect(retired).toEqual([]);
	first.attempt.result.nextAction = "independent_verification_required";
	expect(earlier.result.nextAction).toBe("accept");
	trimSpecialists(pool);
	expect(retired).toEqual([]);
	Object.assign(first.attempt, { verification: { verdict: "accepted", subjectAttemptId: first.attempt.attemptId } });
	first.task.task.status = "completed";
	trimSpecialists(pool);
	expect(retired).toEqual(["worker-1"]);
	expect(warn).not.toHaveBeenCalled();
});

it("holds a reused agent for an earlier selected attempt's unreviewed parent review until reviewed", () => {
	const f = fixture();
	const earlier = addEarlierAttempt(f, {
		attemptStatus: "partial",
		parentReviewRequired: true,
		noticeStatus: "delivered",
	});
	trimSpecialists(f.pool);
	expect(f.retired).toEqual([]);
	Object.assign(earlier.earlierClaim, { parentReviewedAt: "2026-01-01T12:00:00Z" });
	trimSpecialists(f.pool);
	expect(f.retired).toEqual(["worker-1"]);
	expect(f.warn).not.toHaveBeenCalled();
});

it("does not pin on failed or superseded earlier attempts, while an earlier pending notification still holds", () => {
	const failed = fixture();
	addEarlierAttempt(failed, {
		attemptStatus: "failed",
		taskStatus: "failed",
		nextAction: "parent_review",
		parentReviewRequired: false,
		noticeStatus: "delivered",
	});
	trimSpecialists(failed.pool);
	expect(failed.retired).toEqual(["worker-1"]);

	const superseded = fixture();
	const earlier = addEarlierAttempt(superseded, {
		taskId: superseded.rows[0]!.attempt.taskId,
		attemptStatus: "partial",
		parentReviewRequired: true,
		noticeStatus: "delivered",
	});
	superseded.snapshot.tasks[earlier.earlierAttempt.taskId]!.attemptIds = [
		earlier.earlierAttempt.attemptId,
		superseded.rows[0]!.attempt.attemptId,
	];
	trimSpecialists(superseded.pool);
	expect(superseded.retired).toEqual(["worker-1"]);

	const pending = fixture();
	const held = addEarlierAttempt(pending, {
		attemptStatus: "completed",
		nextAction: "accept",
		parentReviewRequired: false,
		noticeStatus: "pending",
	});
	trimSpecialists(pending.pool);
	expect(pending.retired).toEqual([]);
	held.earlierNotice.status = "delivered";
	trimSpecialists(pending.pool);
	expect(pending.retired).toEqual(["worker-1"]);
	expect(failed.warn).not.toHaveBeenCalled();
	expect(superseded.warn).not.toHaveBeenCalled();
	expect(pending.warn).not.toHaveBeenCalled();
});

function abandonFirst(f: ReturnType<typeof fixture>, status: "cancelled" | "failed" = "cancelled") {
	const first = f.rows[0]!;
	first.task.task.status = status;
	first.attempt.status = first.claim.status = status;
	Object.assign(first.attempt, { result: undefined });
	Object.assign(first.claim, { changedFiles: [] });
	Object.assign(first.task, {
		outcome: {
			v: 1,
			attempts: [{ attemptId: first.attempt.attemptId }],
			nextAction: { kind: "abandon", reason: "cancelled" },
		},
	});
	return first;
}

it("retires an abandoned failed or cancelled specialist without consuming the successful warm pool", () => {
	for (const status of ["cancelled", "failed"] as const) {
		const f = fixture(1);
		abandonFirst(f, status);
		trimSpecialists(f.pool);
		expect(f.retired).toEqual(["worker-1"]);
		expect(f.warn).not.toHaveBeenCalled();
	}
	const f = fixture(4);
	abandonFirst(f);
	trimSpecialists(f.pool);
	expect(f.retired).toEqual(["worker-1"]);
	expect(f.choose()).toEqual({ outcome: "reuse", agentId: "worker-4" });
});

it("retains reviewed abandoned workers until usage and notification delivery finish", () => {
	const f = fixture(1);
	const first = abandonFirst(f);
	const claim = failedWorkerClaim(
		first.attempt.taskId,
		first.attempt.attemptId,
		new Error("stopped"),
		["src/changed.ts"],
		[{ code: "mutation_uncertain", text: "Unconfirmed write." }],
	);
	claim.status = "cancelled";
	f.pool.claim = () => claim;
	Object.assign(first.attempt, { usageReceipts: { receipt: {} } });
	trimSpecialists(f.pool);
	expect(f.retired).toEqual([]);
	claim.parentReviewedAt = "2026-01-01T12:00:00Z";
	trimSpecialists(f.pool);
	expect(f.retired).toEqual([]);
	Object.assign(first.attempt, { usageReceipts: {} });
	first.notice.status = "pending";
	trimSpecialists(f.pool);
	expect(f.retired).toEqual([]);
	first.notice.status = "delivered";
	trimSpecialists(f.pool);
	expect(f.retired).toEqual(["worker-1"]);
	expect(claim.hostFindings).toHaveLength(1);
	expect(claim.blockers).toHaveLength(1);
});

it("requires a matching final abandonment and rechecks failed workers after reassignment", () => {
	const f = fixture(1);
	const first = abandonFirst(f);
	const outcome = (
		first.task as unknown as { outcome: { attempts: { attemptId: string }[]; nextAction: { kind: string } } }
	).outcome;
	outcome.nextAction.kind = "retry_after";
	trimSpecialists(f.pool);
	expect(f.retired).toEqual([]);
	outcome.nextAction.kind = "abandon";
	outcome.attempts[0]!.attemptId = "previous";
	trimSpecialists(f.pool);
	expect(f.retired).toEqual([]);
	outcome.attempts[0]!.attemptId = first.attempt.attemptId;
	const retire = f.pool.retire;
	f.pool.retire = (agent, check) => {
		Object.assign(first.agent, { activeAttemptId: "next-turn" });
		retire(agent, check);
	};
	trimSpecialists(f.pool);
	expect(f.retired).toEqual([]);
});

it("requires final abandonment before a reviewed earlier failed mutation releases its binding", () => {
	const f = fixture();
	const { earlierClaim, earlierAttempt } = addEarlierAttempt(f, {
		attemptStatus: "failed",
		taskStatus: "failed",
		parentReviewRequired: true,
		noticeStatus: "delivered",
	});
	const claim = failedWorkerClaim(
		earlierAttempt.taskId,
		earlierAttempt.attemptId,
		new Error("stopped"),
		["src/changed.ts"],
		[{ code: "mutation_uncertain", text: "Unconfirmed write." }],
	);
	Object.assign(earlierClaim, claim, { parentReviewedAt: "2026-01-01T12:00:00Z" });
	trimSpecialists(f.pool);
	expect(f.retired).toEqual([]);
	Object.assign(f.snapshot.tasks[earlierAttempt.taskId]!, {
		outcome: {
			v: 1,
			attempts: [{ attemptId: earlierAttempt.attemptId }],
			nextAction: { kind: "abandon", reason: "stopped" },
		},
	});
	trimSpecialists(f.pool);
	expect(f.retired).toEqual(["worker-1"]);
	expect((earlierClaim as unknown as WorkerClaim).hostFindings).toEqual(claim.hostFindings);
});

it("retires a no-claim cancellation only with durable evidence it never entered execution", () => {
	const f = fixture(1);
	const first = abandonFirst(f);
	Object.assign(first.attempt, { reasonCode: "user_cancelled", checkpointIds: [] });
	f.pool.claim = () => undefined;
	trimSpecialists(f.pool);
	expect(f.retired).toEqual(["worker-1"]);
});

it("keeps no-claim cancellations with admitted execution, unknown outcomes or progress", () => {
	for (const evidence of [
		{ lease: { leaseId: "held-provider" } },
		{ executionStartedAt: "2026-01-01T12:00:00Z" },
		{ checkpointIds: ["progress"] },
		{ usageAccounting: { total: {}, generations: {} } },
		{ reasonCode: "worker_delegation_error" },
		{ reasonCode: "worker_action_outcome_unknown" },
		{ reasonCode: undefined },
	]) {
		const f = fixture(1);
		const first = abandonFirst(f);
		Object.assign(first.attempt, { reasonCode: "user_cancelled", checkpointIds: [], ...evidence });
		f.pool.claim = () => undefined;
		trimSpecialists(f.pool);
		expect(f.retired, JSON.stringify(evidence)).toEqual([]);
		expect(f.warn).not.toHaveBeenCalled();
	}
});

it("requires reconciliation of actual failed-worker mutation findings before retirement", () => {
	const f = fixture(1);
	const first = abandonFirst(f, "failed");
	const claim = failedWorkerClaim(
		first.attempt.taskId,
		first.attempt.attemptId,
		new Error("execution stopped"),
		["src/changed.ts"],
		[{ code: "mutation_uncertain", text: "The final write state is unknown." }],
	);
	f.pool.claim = () => claim;
	trimSpecialists(f.pool);
	expect(f.retired).toEqual([]);
	claim.parentReviewedAt = "2026-01-01T12:00:00Z";
	trimSpecialists(f.pool);
	expect(f.retired).toEqual(["worker-1"]);
	expect(claim.hostFindings).toHaveLength(1);
	expect(claim.blockers).toHaveLength(1);
	expect(claim.status).toBe("failed");
});

it("retires exact unleased capacity refusals without claims", () => {
	for (const reasonCode of [
		"worker_dispatch_queue_full",
		"write_reservation_unavailable",
		"worker_checkpoint_capacity_exhausted",
	]) {
		const f = fixture(1);
		const first = abandonFirst(f);
		Object.assign(first.attempt, { reasonCode, checkpointIds: [] });
		Object.assign(first.task, {
			outcome: {
				v: 1,
				status: "cancelled",
				blocker: "capacity_unavailable",
				attempts: [{ attemptId: first.attempt.attemptId }],
				nextAction: { kind: "abandon", reason: "cancelled" },
			},
		});
		f.pool.claim = () => undefined;
		trimSpecialists(f.pool);
		expect(f.retired, reasonCode).toEqual(["worker-1"]);
	}
});

it("does not require an unavailable review for a real clean cancelled result", () => {
	const f = fixture(1);
	const first = abandonFirst(f);
	const claim: WorkerClaim = {
		requestId: first.attempt.taskId,
		terminalAttemptId: first.attempt.attemptId,
		status: "cancelled",
		summary: "Cancelled before work",
		changedFiles: [],
		parentReviewRequired: false,
	};
	const result = createWorkerResultContract({
		handle: {
			objectiveId: "objective",
			taskId: first.attempt.taskId,
			attemptId: first.attempt.attemptId,
			leaseId: "cancelled-lease",
			fencingToken: 1,
			expiresAt: "2026-01-01T12:00:00Z",
		},
		claim,
		accepted: false,
		cwd: "/repo",
		wallClockMs: 0,
		toolCalls: 0,
	});
	expect(result.nextAction).toBe("parent_review");
	Object.assign(first.attempt, { result });
	f.pool.claim = () => claim;
	trimSpecialists(f.pool);
	expect(f.retired).toEqual(["worker-1"]);
});

it("preserves accounting and independent follow-up holds after reviewing abandoned mutations", () => {
	for (const hold of [
		{ blockers: ["worker_usage_unconfirmed"] },
		{ pending: ["verification"] },
		{ inconclusive: ["The result still needs verification"] },
		{ ownerFollowUp: "follow-up.md" },
		{ verification: { verdict: "inconclusive" } },
		{ hostFindings: [{ code: "overlap", text: "Another worker owns this write." }] },
	]) {
		const f = fixture(1);
		const first = abandonFirst(f, "failed");
		const claim = failedWorkerClaim(
			first.attempt.taskId,
			first.attempt.attemptId,
			new Error("stopped"),
			["src/changed.ts"],
			[{ code: "mutation_uncertain", text: "Unconfirmed write." }],
		);
		Object.assign(claim, { parentReviewedAt: "2026-01-01T12:00:00Z" }, hold);
		f.pool.claim = () => claim;
		trimSpecialists(f.pool);
		expect(f.retired, JSON.stringify(hold)).toEqual([]);
	}
});
