import { mkdirSync, mkdtempDisposableSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { workerBatchHeadroom } from "../src/core/delegation/worker-batch-preflight.ts";
import type { WorkerAdmission } from "../src/core/delegation/worker-fit-route.ts";
import { projectWorkerLaneRecords } from "../src/core/delegation/worker-lane-projection.ts";
import { WorkerLifecycle } from "../src/core/delegation/worker-lifecycle.ts";
import { snapshotHandoff } from "../src/core/delegation/worker-terminal-handoff-coordinator.ts";
import { GoalCompatibilityAdapter } from "../src/core/objective-execution/goal-compatibility-adapter.ts";
import { nativeAgentIdForAttempt, workerIdForAttempt } from "../src/core/orchestration/attempt-agent-identity.ts";
import { EMPTY_ATTEMPT_USAGE } from "../src/core/orchestration/attempt-usage.ts";
import { ATTEMPT_STATUSES, ORCHESTRATION_SCHEMA_VERSION } from "../src/core/orchestration/contracts.ts";
import { projectionForStorage } from "../src/core/orchestration/dispatch-storage.ts";
import { OrchestrationEventStore } from "../src/core/orchestration/event-store.ts";
import { MAX_CURSOR_BYTES } from "../src/core/orchestration/event-store-files.ts";
import { parseRiskBudget, validateRiskBudget } from "../src/core/orchestration/risk-budget.ts";
import { DurableTaskRuntime } from "../src/core/orchestration/task-runtime.ts";
import {
	approvalResolutionFromValue,
	dispatchFromValue,
	evidenceFromPayload,
	projectionFromSnapshot,
	usageFromPayload,
} from "../src/core/orchestration/task-runtime-codecs.ts";
import {
	emptyProjection,
	PROJECTION_RECORD_FIELDS,
	ProjectionByteTracker,
	projectionSerializedBytes,
} from "../src/core/orchestration/task-runtime-projection.ts";
import {
	agentForResumeRequest,
	assertVerificationTransition,
	reduceOrchestrationEvent,
	resumingAttempt,
} from "../src/core/orchestration/task-runtime-reducer.ts";
import {
	ACTIVE_WORKER_ATTEMPT_STATUSES,
	isInFlightAttemptStatus,
	isLeasedOrRunningAttemptStatus,
	NONTERMINAL_WORKER_ATTEMPT_STATUSES,
	type TaskRuntimeProjection,
	terminalAttemptStatus,
	terminalTaskStatus,
} from "../src/core/orchestration/task-runtime-state.ts";
import { pendingVerifierSlots } from "../src/core/orchestration/worker-fleet-limits.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";
import { SystemOneController } from "../src/core/system-one/controller.ts";
import { ExecutionStore } from "../src/core/system-one/execution-state.ts";
import { parseTaskBrief } from "../src/kernel/comms-records.ts";

it("distinguishes missing and invalid durable values before decoding other fields", () => {
	expect(() => evidenceFromPayload({ evidence: { kind: "" } })).toThrow("evidence.kind is required.");
	expect(() => evidenceFromPayload({ evidence: { kind: "future" } })).toThrow("evidence.kind is invalid.");
	expect(() =>
		approvalResolutionFromValue({ schemaVersion: ORCHESTRATION_SCHEMA_VERSION, outcome: "future" }, "resolution"),
	).toThrow("Unknown approval outcome 'future'.");
});

it("keeps a suspended attempt open without treating it as active", () => {
	expect(ACTIVE_WORKER_ATTEMPT_STATUSES.has("suspended")).toBe(false);
	expect(NONTERMINAL_WORKER_ATTEMPT_STATUSES.has("suspended")).toBe(true);
	expect(isInFlightAttemptStatus("future")).toBe(false);
	expect(isLeasedOrRunningAttemptStatus(undefined)).toBe(false);
	for (const status of ATTEMPT_STATUSES) {
		expect(isLeasedOrRunningAttemptStatus(status)).toBe(status === "leased" || status === "running");
		expect(isInFlightAttemptStatus(status)).toBe(["leased", "running", "suspended"].includes(status));
		expect(terminalAttemptStatus(status)).toBe(!NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(status));
	}
});

it("keeps failed tasks terminal across replay and distinguishes blocked attempts from blocked tasks", () => {
	expect(terminalTaskStatus("blocked")).toBe(false);
	expect(terminalAttemptStatus("blocked")).toBe(true);
	const dir = mkdtempSync(join(tmpdir(), "pi-task-state-"));
	try {
		const store = new OrchestrationEventStore({
			orchestrationHome: ownerOrchestrationHome(dir),
			sessionId: "terminal",
		});
		const runtime = new DurableTaskRuntime({ store });
		const { objectiveId } = runtime.createObjective({ title: "Work", description: "Resolve task" });
		const { taskId } = runtime.createTask({ objectiveId, title: "Read", description: "Read", role: "implementer" });
		const start = store.lastCommittedOrdinal();
		expect(() => runtime.failTask(taskId, " ")).toThrow("task.failed.reasonCode is required.");
		expect(store.lastCommittedOrdinal()).toBe(start);
		expect(runtime.failTask(taskId, "  unavailable  ").status).toBe("failed");
		expect(store.readAll().at(-1)).toMatchObject({
			type: "task.failed",
			idempotencyKey: `task-failed:${taskId}:unavailable`,
			payload: { taskId, reasonCode: "unavailable" },
		});
		const reopened = new DurableTaskRuntime({ store });
		expect(reopened.cancelTask(taskId, "retry")).toBe(false);
		expect(reopened.failTask(taskId, "").status).toBe("failed");
		expect(store.lastCommittedOrdinal()).toBe(start + 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("reports the durable goal on start and replay while leaving proof to the host", async () => {
	using home = mkdtempDisposableSync(join(tmpdir(), "pi-legacy-goal-"));
	const events = new OrchestrationEventStore({
		orchestrationHome: ownerOrchestrationHome(home.path),
		sessionId: "legacy",
	});
	const runtime = new DurableTaskRuntime({ store: events });
	const goal = { goalId: "legacy", userGoal: "Verify delivery", tokenBudget: 1_200 };
	const store = new ExecutionStore({
		run_id: goal.goalId,
		repo: { root: home.path, baseline_revision: "base" },
		objective: {
			request: goal.userGoal,
			normalized_goal: goal.userGoal,
			acceptance_criteria: [{ id: "r", text: "Delivery succeeded" }],
		},
	});
	const systemOne = new SystemOneController({
		store,
		adapter: {
			async evaluate() {
				throw new Error("Legacy proposals cannot trigger evaluation");
			},
		},
	});
	const legacy = new GoalCompatibilityAdapter({ runtime, systemOne });
	const started = await legacy.start(goal);
	const { objectiveId, status, riskBudget } = runtime.getSnapshot().objectives[goal.goalId]!.objective;
	expect(started).toEqual({ objectiveId, status });
	expect(riskBudget).toEqual({ maxCostUsd: 10, maxTokens: goal.tokenBudget });
	expect(await legacy.start(goal)).toEqual(started);
	expect(await legacy.start({ ...goal, tokenBudget: 2_000 })).toEqual(started);
	expect(runtime.getSnapshot().objectives[goal.goalId]!.objective.riskBudget).toEqual(riskBudget);
	await expect(legacy.start({ ...goal, goalId: "invalid", tokenBudget: 0 })).rejects.toThrow(RangeError);
	await legacy.addRequirement({ id: "r", description: "Delivery succeeded" });
	const ordinal = events.lastCommittedOrdinal();
	const ids: string[] = [];
	for (const report of [
		{ kind: "test" },
		{ kind: "test", outcome: "failed" },
		{ kind: "test", outcome: "canceled" },
		{ kind: "test", outcome: "succeeded" },
		{ kind: "tool", outcome: "succeeded" },
	] as const) {
		const receipt = await legacy.addEvidence({ ...report, id: "report", summary: "Claimed success" });
		expect(receipt.verified).toBe(false);
		ids.push(receipt.observationId);
	}
	const { observations } = store.snapshot();
	expect(observations.map((item) => item.id)).toEqual(ids);
	expect(new Set(ids).size).toBe(ids.length);
	expect(observations.every((item) => item.source.trust === "repository_untrusted_text")).toBe(true);

	const proposal = { requirementId: "r", evidenceIds: ["report"] };
	const pending = { accepted: true, authoritativeSatisfied: false };
	expect(await legacy.satisfyRequirement(proposal)).toMatchObject(pending);
	store.recordVerification({ kind: "unit_test", status: "unavailable", covers_acceptance_ids: ["r"] });
	store.recordVerification({ kind: "unit_test", status: "passed", covers_acceptance_ids: ["other"] });
	expect(await legacy.satisfyRequirement(proposal)).toMatchObject(pending);
	expect(store.snapshot().objective.acceptance_criteria[0]?.status).toBe("unverified");
	const proof = store.recordVerification({ kind: "unit_test", status: "passed", covers_acceptance_ids: ["r"] });
	expect(await legacy.satisfyRequirement({ requirementId: "r", evidenceIds: ["missing"] })).toMatchObject(pending);
	expect(store.snapshot().objective.acceptance_criteria[0]).toMatchObject({
		status: "satisfied",
		evidence_ids: [proof.id],
	});
	expect(events.lastCommittedOrdinal()).toBe(ordinal);
});

it("replays a verification with the written reason and recognizes the same historical verdict", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-verification-"));
	try {
		const store = new OrchestrationEventStore({
			orchestrationHome: ownerOrchestrationHome(dir),
			sessionId: "review",
		});
		const runtime = new DurableTaskRuntime({ store });
		const { objectiveId } = runtime.createObjective({ title: "Work", description: "Verify" });
		const task = { objectiveId, title: "Read", description: "Read" };
		const dispatch = { profileId: "reader", instructions: "Read", resourcePointerIds: [] };
		const taskId = "subject";
		const {
			attempt: { attemptId: subjectAttemptId },
		} = runtime.prepareTaskAttempt({ ...task, taskId, role: "implementer" }, { ...dispatch, taskId }, "grant");
		const { leaseId, fencingToken } = runtime.leaseAttempt(subjectAttemptId, "worker", 60_000);
		const createdAt = new Date().toISOString();
		runtime.finishAttempt({
			schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
			objectiveId,
			taskId,
			attemptId: subjectAttemptId,
			leaseId,
			fencingToken,
			resultId: "result",
			status: "completed",
			reasonCode: "done",
			summary: "Read",
			artifacts: [],
			evidence: [],
			errors: [],
			usage: { wallClockMs: 1, toolCalls: 0 },
			createdAt,
			nextAction: "independent_verification_required",
		});
		const verifierTaskId = "review";
		const {
			attempt: { attemptId: verifierAttemptId },
		} = runtime.prepareTaskAttempt(
			{
				...task,
				taskId: verifierTaskId,
				role: "verifier",
				verificationOfTaskId: taskId,
				verificationOfAttemptId: subjectAttemptId,
			},
			{ ...dispatch, taskId: verifierTaskId },
		);
		expect(() => runtime.cancelAttempt(verifierAttemptId, "   ")).toThrow("Cancellation reason is required.");
		const queued = runtime.getSnapshot();
		expect(runtime.cancelAttempt(verifierAttemptId, " unavailable ").reasonCode).toBe("unavailable");
		const cancelled = runtime.getSnapshot();
		expect(queued.attempts[verifierAttemptId]?.status).toBe("queued");
		const restored = projectionFromSnapshot(projectionForStorage(cancelled), cancelled.lastOrdinal);
		const review = restored.tasks[verifierTaskId]!.task;
		expect(review).toMatchObject({
			verificationOfAttemptId: subjectAttemptId,
			verificationOfTaskId: taskId,
			status: "cancelled",
			updatedAt: restored.attempts[verifierAttemptId]!.updatedAt,
		});
		expect(restored.tasks[taskId]!.task).not.toHaveProperty("verificationOfAttemptId");
		// A malformed binding must fail at its exact path, never fall back to legacy task-only verification.
		review.verificationOfAttemptId = "";
		expect(() => projectionFromSnapshot(projectionForStorage(restored), restored.lastOrdinal)).toThrow(
			"orchestration projection snapshot.tasks.review.task.verificationOfAttemptId is required.",
		);
		const verdict = {
			verifierTaskId,
			verifierAttemptId,
			verdict: "inconclusive" as const,
			reasonCode: "  no review  ",
		};
		const args = { taskId, subjectAttemptId, ...verdict };
		const historical = structuredClone(runtime.getSnapshot());
		historical.tasks[taskId]!.verification = { ...verdict, completedAt: createdAt };
		expect(assertVerificationTransition(historical, taskId, { ...args, reasonCode: "no review" }).settled).toBe(true);
		expect(historical.tasks[taskId]!.verification?.reasonCode).toBe(verdict.reasonCode);

		const before = runtime.getSnapshot();
		const first = runtime.finishVerification(args);
		const ordinal = store.lastCommittedOrdinal();
		const event = store.readAll().at(-1)!;
		expect(event.payload.reasonCode).toBe("no review");
		expect(() =>
			reduceOrchestrationEvent(before, { ...event, payload: { ...event.payload, verdict: "future" } }),
		).toThrow("task.verification_finished.verdict is invalid.");
		const reopened = new DurableTaskRuntime({ store });
		expect(reopened.finishVerification(args)).toEqual(first);
		expect(() => reopened.finishVerification({ ...args, reasonCode: "no  review" })).toThrow(
			"reconciled differently",
		);
		expect(() => reopened.finishVerification({ ...args, verdict: "accepted" })).toThrow(
			"Invalid verification record",
		);
		expect(() => reopened.finishVerification({ ...args, subjectAttemptId: verifierAttemptId })).toThrow(
			"Unknown verification subject",
		);
		expect(store.lastCommittedOrdinal()).toBe(ordinal);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("recovers only malformed cursor contents and identifies each rejected durable record", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-event-records-"));
	try {
		const store = new OrchestrationEventStore({
			orchestrationHome: ownerOrchestrationHome(dir),
			sessionId: "records",
		});
		mkdirSync(store.snapshotsDir, { recursive: true });
		mkdirSync(store.eventsDir, { recursive: true });
		writeFileSync(store.cursorPath, "{");
		expect(store.lastCommittedOrdinal()).toBe(0);
		const snapshotFile = "0000000000000001.json";
		writeFileSync(join(store.eventsDir, snapshotFile), "{");
		expect(() => store.readAll()).toThrow(`Failed to parse orchestration event ${snapshotFile}:`);
		writeFileSync(store.cursorPath, " ".repeat(MAX_CURSOR_BYTES + 1));
		expect(() => store.lastCommittedOrdinal()).toThrow(
			"Failed to read orchestration cursor: Orchestration cursor exceeds its byte limit.",
		);
		const baseline = { version: 1, throughOrdinal: 1, snapshotFile, digest: "digest" };
		writeFileSync(store.baselinePath, JSON.stringify({ ...baseline, extra: true }));
		expect(() => store.readProjectionSnapshot()).toThrow("Invalid orchestration snapshot baseline.");
		writeFileSync(store.baselinePath, JSON.stringify(baseline));
		const snapshot = join(store.snapshotsDir, snapshotFile);
		writeFileSync(snapshot, "{");
		expect(() => store.readProjectionSnapshot()).toThrow("Failed to parse orchestration projection snapshot:");
		writeFileSync(snapshot, "{}");
		expect(() => store.readProjectionSnapshot()).toThrow("Invalid orchestration projection snapshot.");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("accounts for every map, escaped keys, replacements, removals, and retention metadata on publish", () => {
	let source = emptyProjection();
	const notification = {
		notificationId: "é",
		objectiveId: "task",
		status: "pending" as const,
		message: "α",
		createdAt: "2026-11-19T00:00:00Z",
	};
	const second = 'b"';
	for (const [index, key] of ["é", second, "é", second, "é"].entries()) {
		const tracker = new ProjectionByteTracker(source);
		const { notifications } = tracker.state;
		if (index < 3) notifications[key] = { ...notification, notificationId: key, message: "α".repeat(index + 1) };
		else delete notifications[key];
		if (index === 2) tracker.state.retentionArchiveIds = ["archive"];
		const result = tracker.finish(index + 9);
		expect(result.retentionArchiveIds).toEqual(index < 2 ? undefined : ["archive"]);
		for (const field of PROJECTION_RECORD_FIELDS) expect(result[field]).not.toBe(source[field]);
		expect(structuredClone(result)).toEqual(result);
		expect(projectionSerializedBytes(result)).toBe(Buffer.byteLength(JSON.stringify(projectionForStorage(result))));
		source = result;
	}
	expect(source.notifications).toEqual({});
});

it("refuses empty field names at each record boundary", () => {
	const extra = { "": true };
	const projection = { ...emptyProjection(), ...extra };
	expect(() => projectionSerializedBytes(projection)).toThrow("unsupported");
	expect(() => projectionFromSnapshot(projectionForStorage(projection), 0)).toThrow("unsupported");
	expect(() => dispatchFromValue(extra, "dispatch")).toThrow("unsupported");
	expect(() => usageFromPayload({ ...EMPTY_ATTEMPT_USAGE, ...extra }, "usage")).toThrow("unsupported");
	expect(() => parseTaskBrief({ v: 1, goal: "check", ...extra })).toThrow("unsupported");
	expect(() => parseRiskBudget(extra, "budget")).toThrow("unsupported");
});

it("normalizes only the legacy budget name and keeps zero distinct from null", () => {
	const legacy = { requireApprovalAboveCostUsd: 0 };
	expect(parseRiskBudget(legacy, "budget")).toEqual({ maxMeteredCostUsd: 0 });
	expect(() => validateRiskBudget(legacy, "budget")).toThrow("unsupported");
	expect(() => parseRiskBudget({ ...legacy, maxMeteredCostUsd: 0 }, "budget")).toThrow("both");
	expect(() => parseRiskBudget({ maxMeteredCostUsd: null }, "budget")).toThrow("number");
});

it("rechecks backoff for live retries while already recorded requests replay idempotently", () => {
	const state = {
		...emptyProjection(),
		agents: { a: { agentId: "a", status: "resuming", activeAttemptId: "try" } },
		attempts: {
			try: { attemptId: "try", agentId: "a", status: "suspended", retry: { notBefore: "2026-11-19T00:00:01Z" } },
		},
	} as unknown as TaskRuntimeProjection;
	const at = "2026-11-19T00:00:00Z";
	expect(agentForResumeRequest(state, "a", "try", at)).toBe(state.agents.a);
	expect(resumingAttempt(state, "try", "a").agent).toBe(state.agents.a);
	const replaced = { ...state, agents: { a: { ...state.agents.a!, activeAttemptId: "replacement" } } };
	expect(() => resumingAttempt(replaced, "try", "a")).toThrow("is not resuming attempt");
	expect(() => agentForResumeRequest(state, "a", "try", () => Date.parse(at))).toThrow("backoff");
	expect(() => agentForResumeRequest(state, "a", "other", at)).toThrow("cannot resume");
});

it("keeps a verifier reservation after a refused batch member and counts each current subject once", () => {
	const snapshot = Object.freeze({
		...emptyProjection(),
		tasks: { t: { task: { taskId: "t" }, attemptIds: ["current"] } },
		attempts: {
			current: { attemptId: "current", status: "running", dispatch: { executionContract: { verifier: {} } } },
		},
	}) as unknown as TaskRuntimeProjection;
	const verifier = { instructions: "verify", verificationOfTaskId: "t", verificationOfAttemptId: "current" };
	expect(pendingVerifierSlots(snapshot, [verifier, verifier])).toBe(0);
	expect(pendingVerifierSlots(snapshot, [{ ...verifier, verificationOfAttemptId: "old" }])).toBe(1);
	const result = workerBatchHeadroom(
		[verifier, { instructions: "other work" }].map((request) => ({ request, dependencyGated: true })),
		{
			snapshot,
			willReplay: () => false,
			resolve: (request) =>
				request === verifier ? { ok: false, skipReason: "refused" } : ({ ok: true } as WorkerAdmission),
			identitySkipReason: (_, required) => {
				expect(required).toBe(2);
				return undefined;
			},
			canStartNow: () => false,
			objectiveOf: () => undefined,
			directStarts: () => 0,
			freeQueueSlots: 1,
			treeHeadroom: () => Infinity,
		},
	);
	expect(result).toBe("worker_dispatch_queue_full");
	expect(pendingVerifierSlots(snapshot)).toBe(1);
});

it("prefers a binding over the dispatch and keeps a same-named managed lane out of native ownership", () => {
	const queued = { dispatch: { logicalLaneId: "queued" } };
	const bound = { ...queued, agentId: "bound" };
	const managed = { dispatch: { executionKind: "managed-process", logicalLaneId: "bound" } } as const;
	expect(workerIdForAttempt(undefined)).toBeUndefined();
	expect(workerIdForAttempt({ dispatch: {} })).toBeUndefined();
	expect(workerIdForAttempt(queued)).toBe("queued");
	expect(nativeAgentIdForAttempt(bound)).toBe("bound");
	expect(workerIdForAttempt(managed)).toBe("bound");
	expect(nativeAgentIdForAttempt(managed)).toBeUndefined();
});

it("projects an exact worker wait while preserving the compatibility lane and its final verdict", () => {
	const project = (status: string, agentStatus: string, taskStatus = "running", accepted = false) => {
		const attempt = {
			attemptId: "a",
			taskId: "task",
			agentId: "agent",
			status,
			dispatch: {},
			checkpointIds: [],
			...(status === "completed"
				? { result: { nextAction: "independent_verification_required", usage: EMPTY_ATTEMPT_USAGE } }
				: {}),
			...(accepted ? { verification: { verdict: "accepted" } } : {}),
		};
		const snapshot = {
			...emptyProjection(),
			tasks: { task: { task: { taskId: "task", title: "Review", status: taskStatus }, attemptIds: ["a"] } },
			attempts: { a: attempt },
			agents: { agent: { status: agentStatus, activeAttemptId: status === "completed" ? "other" : "a" } },
		} as unknown as TaskRuntimeProjection;
		return projectWorkerLaneRecords(snapshot, "worker")[0]!;
	};
	expect(project("leased", "active")).toMatchObject({ status: "running", workerWait: "leased" });
	expect(project("suspended", "suspended")).toMatchObject({ status: "running", workerWait: "suspended" });
	expect(project("suspended", "resuming")).toMatchObject({ status: "running", workerWait: "resuming" });
	expect(project("running", "active").workerWait).toBeUndefined();
	const handoff = (record: ReturnType<typeof project>) =>
		snapshotHandoff({ terminalAttemptId: "a", parentAgentId: "parent", childAgentId: "agent", record }).record;
	const pending = project("completed", "suspended");
	expect(pending).toMatchObject({ status: "running", workerWait: "verification" });
	expect(() => handoff(pending)).toThrow("requires a terminal lane record");
	const accepted = project("completed", "registered", "completed", true);
	expect(accepted.status).toBe("succeeded");
	expect(accepted.workerWait).toBeUndefined();
	expect(handoff(accepted)).toMatchObject({ status: "succeeded", attemptId: "a" });
	expect(() => handoff({ ...accepted, workerWait: "verification" })).toThrow("requires a valid lane record");
	const cancelled = project("completed", "resuming", "cancelled");
	expect(cancelled.status).toBe("canceled");
	expect(cancelled.workerWait).toBeUndefined();
	expect(handoff(cancelled)).not.toHaveProperty("workerWait");
	const suspendedCancelled = {
		...emptyProjection(),
		tasks: { task: { task: { taskId: "task", title: "Review", status: "cancelled" }, attemptIds: ["a"] } },
		attempts: {
			a: {
				attemptId: "a",
				taskId: "task",
				agentId: "agent",
				status: "suspended",
				dispatch: {},
				checkpointIds: [],
				result: { nextAction: "independent_verification_required", usage: EMPTY_ATTEMPT_USAGE },
			},
		},
		agents: { agent: { status: "resuming", activeAttemptId: "a" } },
	} as unknown as TaskRuntimeProjection;
	const suspendedCancelledRecord = projectWorkerLaneRecords(suspendedCancelled, "worker")[0]!;
	expect(suspendedCancelledRecord.status).toBe("canceled");
	expect(suspendedCancelledRecord.workerWait).toBeUndefined();
	expect(handoff(suspendedCancelledRecord)).not.toHaveProperty("workerWait");
});

it("keeps native order and uses the first managed tie for display but the last for placement in one snapshot", () => {
	const tasks: Record<string, unknown> = {};
	const attempts: Record<string, unknown> = {};
	for (const [taskId, sequence] of [
		["old", 1],
		["native", 0],
		["winner", 2],
		["tie", 2],
		["other", 1],
	] as const) {
		tasks[taskId] = {
			task: { taskId, title: taskId },
			attemptIds: [taskId],
		};
		attempts[taskId] = {
			taskId,
			attemptId: taskId,
			status: "queued",
			createdAt: "2026-01-01T00:00:00.000Z",
			checkpointIds: [],
			dispatch: sequence
				? {
						executionKind: "managed-process",
						logicalLaneId: taskId === "other" ? "other" : "shared",
						dispatchSequence: sequence,
					}
				: {},
		};
	}
	const state = { ...emptyProjection(), tasks, attempts } as TaskRuntimeProjection;
	const all = projectWorkerLaneRecords(state, "all");
	expect(all.map(({ attemptId }) => attemptId)).toEqual(["native", "winner", "other"]);
	expect(projectWorkerLaneRecords(state, "worker")).toEqual(all.slice(0, 1));
	expect(projectWorkerLaneRecords(state, "managed-worker")).toEqual(all.slice(1));
	const dir = mkdtempSync(join(tmpdir(), "pi-managed-bindings-"));
	try {
		const lifecycle = new WorkerLifecycle({ orchestrationHome: ownerOrchestrationHome(dir), sessionId: "bindings" });
		const read = vi.spyOn(lifecycle.ledger.runtime, "getSnapshot").mockReturnValue(Object.freeze(state));
		const bindings = lifecycle.getManagedBindings();
		expect(read).toHaveBeenCalledTimes(1);
		expect([...bindings.keys()]).toEqual(["shared", "other"]);
		expect(bindings.get("shared")).toMatchObject({
			taskId: "tie",
			attemptId: "tie",
			dispatchSequence: 2,
			ended: false,
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
