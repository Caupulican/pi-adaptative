import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { LaneRecord } from "../src/core/autonomy/lane-tracker.ts";
import { captureWorkerReceiptOrigin } from "../src/core/delegation/worker-receipt-origin.ts";
import type { WorkerResultContract } from "../src/core/orchestration/contracts.ts";
import { OrchestrationEventStore } from "../src/core/orchestration/event-store.ts";
import { DurableTaskRuntime } from "../src/core/orchestration/task-runtime.ts";
import { localFacts, type ModelFact } from "../src/core/remote/capabilities.ts";
import { JobHost } from "../src/core/remote/job-host.ts";
import { JobInvoicePublisher } from "../src/core/remote/job-invoice-publisher.ts";
import {
	bindJobOutcomeToOffer,
	digestOffer,
	digestOutcome,
	JOB_INVOICE_FEATURE,
	JOBS_FEATURE,
	type JobOffer,
	type JobOutcome,
	type LinkPeer,
	MIN_JOB_DEADLINE_MS,
	parseJobFrame,
	parseJobOffer,
	parseJobOutcome,
	parseLeaderTurn,
	placedJobReference,
} from "../src/core/remote/job-protocol.ts";
import { buildJobWorkerRequest, JobRunner, type JobRunnerSession } from "../src/core/remote/job-runner.ts";
import {
	type ExecutorJobRecord,
	JobStore,
	publishRunner,
	readRunner,
	remoteRecordName,
} from "../src/core/remote/job-store.ts";
import { JobTransport } from "../src/core/remote/job-transport.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { SYSTEM_TIMER_PORT } from "../src/kernel/timer-port.ts";

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "pi-leader-executor-"));
	directories.push(directory);
	return directory;
}

function offer(role: "leader" | "helper" = "leader"): JobOffer {
	return {
		v: 1,
		jobId: "turn-one",
		kind: "leader",
		leader: { objectiveId: "delegation-goal", role, budgetUsd: 0.12 },
		label: "Inspect evidence",
		instructions: "Inspect the supplied evidence and report the next step.",
		envelope: { writes: false },
		deadlineMs: MIN_JOB_DEADLINE_MS,
		hops: ["placing-hub"],
	};
}

function record(request = offer()): ExecutorJobRecord {
	return {
		v: 1,
		jobId: request.jobId,
		offer: request,
		offerDigest: digestOffer(request),
		placerId: "placing-hub",
		placerName: "Hub",
		state: "admitted",
		admittedAt: 1_000,
		deadlineAt: 1_000 + request.deadlineMs,
		seq: 0,
		ackedSeq: 0,
		outbox: [],
	};
}

it("preserves a leader turn's scope in its wire and stored digest", () => {
	const request = offer();
	expect(parseJobOffer(request)).toEqual(request);
	expect(parseJobFrame({ t: "job.offer", offer: request })).toEqual({ t: "job.offer", offer: request });
	expect(digestOffer(request)).not.toBe(digestOffer({ ...request, leader: { ...request.leader!, role: "helper" } }));
	expect(parseJobOffer({ ...request, kind: "task" })).toBeUndefined();
	expect(parseJobOffer({ ...request, leader: undefined })).toEqual({ ...request, leader: undefined });
});

it.each([
	{ objectiveId: "", role: "leader" },
	{ objectiveId: " goal", role: "leader" },
	{ objectiveId: "goal\nother", role: "leader" },
	{ objectiveId: "g".repeat(257), role: "leader" },
	{ objectiveId: "goal", role: "root" },
	{ objectiveId: "goal", role: "leader", budgetUsd: 0 },
	{ objectiveId: "goal", role: "leader", budgetUsd: -1 },
	{ objectiveId: "goal", role: "leader", budgetUsd: Number.POSITIVE_INFINITY },
	{ objectiveId: "goal", role: "leader", budgetUsd: Number.NaN },
	{ objectiveId: "goal", role: "leader", writes: true },
])("refuses malformed leader scope %#", (scope) => {
	expect(parseLeaderTurn(scope)).toBeUndefined();
	expect(parseJobOffer({ ...offer(), leader: scope })).toBeUndefined();
});

it("advertises and admits leaders only with an explicitly capable active runner", async () => {
	const agentDir = temporaryDirectory();
	const store = new JobStore(agentDir);
	const host = new JobHost(store, "executor");
	const send = vi.fn(() => true);
	const peer: LinkPeer = {
		machineId: "placing-hub",
		name: "Hub",
		role: "hub",
		features: ["cap/1", "jobs/1"],
		send,
	};
	const models: ModelFact[] = [{ provider: "model", modelClass: "test", access: "api", headroom: "unknown" }];
	const facts = () => localFacts({ checkouts: [], runner: readRunner(agentDir), acceptsJobs: true, activeJobs: 0 });
	publishRunner(agentDir, models, 2);
	expect(facts().accepts.leader).toBe(false);
	await host.offer(peer, offer());
	expect(send).toHaveBeenLastCalledWith({ t: "job.refuse", jobId: "turn-one", reason: "leader_unsupported" });
	expect(store.in.list()).toEqual([]);
	publishRunner(agentDir, models, 2, true);
	expect(facts().accepts.leader).toBe(true);
	await host.offer(peer, { ...offer(), leader: undefined });
	expect(send).toHaveBeenLastCalledWith({ t: "job.refuse", jobId: "turn-one", reason: "leader_unsupported" });
	await host.offer(peer, offer());
	expect(store.in.list()).toHaveLength(1);
	expect(store.in.list()[0]!.offer).toEqual(offer());
	await host.offer(peer, offer());
	expect(store.in.list()).toHaveLength(1);
	await host.offer(peer, { ...offer(), instructions: "A conflicting turn" });
	expect(send).toHaveBeenLastCalledWith({ t: "job.refuse", jobId: "turn-one", reason: "duplicate_conflict" });
	expect(
		localFacts({ checkouts: [], runner: readRunner(agentDir), acceptsJobs: false, activeJobs: 0 }).accepts.leader,
	).toBe(false);
});

it("keeps write and credential admission gates active for remote leaders", async () => {
	const agentDir = temporaryDirectory();
	const store = new JobStore(agentDir);
	const host = new JobHost(store, "executor");
	const send = vi.fn(() => true);
	const peer: LinkPeer = { machineId: "placing-hub", name: "Hub", role: "hub", features: ["jobs/1"], send };
	publishRunner(agentDir, [{ provider: "model", modelClass: "test", access: "api", headroom: "unknown" }], 2, true);
	await host.offer(peer, { ...offer(), envelope: { writes: true } });
	expect(send).toHaveBeenLastCalledWith({ t: "job.refuse", jobId: "turn-one", reason: "writes_disabled" });
	await host.offer(peer, { ...offer(), instructions: `Inspect with ghp_${"x".repeat(24)}` });
	expect(send).toHaveBeenLastCalledWith({ t: "job.refuse", jobId: "turn-one", reason: "bad_offer" });
	expect(store.in.list()).toEqual([]);
});

it("compiles only leader turns with action reports and retains checkout, budget and third-party ceilings", () => {
	const input = { ...record(), checkout: temporaryDirectory() };
	const request = buildJobWorkerRequest(input, input.checkout, 2_000);
	expect(request.objectiveId).toBeNull();
	expect(request.turnOrigin).toMatchObject({ k: "peer-agent", thirdParty: true, ref: "placing-hub/turn-one" });
	expect(request.messageReplayKey).toBe("remote-job:placing-hub:turn-one");
	expect(request.reportsLeaderActions).toBe(true);
	expect(request.authority).toEqual({
		readOnly: true,
		readPaths: [input.checkout],
		path: input.checkout,
		budget: { maxWallClockMs: MIN_JOB_DEADLINE_MS - 1_000, maxMeteredCostUsd: 0.12 },
	});
	const helper = buildJobWorkerRequest(record(offer("helper")), "empty", 2_000);
	expect(helper.reportsLeaderActions).toBeUndefined();
	expect(helper.authority?.readPaths).toEqual([]);
	expect(helper.authority?.budget?.maxMeteredCostUsd).toBe(0.12);
	const task = buildJobWorkerRequest(record({ ...offer(), kind: "task", leader: undefined }), "empty", 2_000);
	expect(task.reportsLeaderActions).toBeUndefined();
	expect(task.authority?.budget).toBeUndefined();
});

it("keeps typed actions intact through durable outcomes and excludes them from ordinary and helper jobs", () => {
	const outcome: JobOutcome = {
		status: "succeeded",
		summary: "Need evidence",
		usage: { costUsd: 0.01 },
		leaderAction: { action: "delegate", tasks: ["Inspect the test", "Inspect the receipt"] },
	};
	expect(parseJobOutcome(outcome)).toEqual(outcome);
	expect(parseJobFrame({ t: "job.outcome", jobId: "turn-one", seq: 1, outcome })).toEqual({
		t: "job.outcome",
		jobId: "turn-one",
		seq: 1,
		outcome,
	});
	const store = new JobStore(temporaryDirectory());
	const admitted = record();
	store.admit(admitted);
	store.appendOutbox(
		admitted.placerId,
		admitted.jobId,
		(seq) => ({ t: "job.outcome", jobId: admitted.jobId, seq, outcome }),
		"terminal",
	);
	expect(
		new JobStore(store.agentDir).in.read(remoteRecordName(admitted.placerId, admitted.jobId))?.outbox[0]?.frame,
	).toEqual({ t: "job.outcome", jobId: admitted.jobId, seq: 1, outcome });
	for (const target of [offer("helper"), { ...offer(), kind: "task" as const, leader: undefined }]) {
		expect(bindJobOutcomeToOffer(outcome, target)).toMatchObject({
			status: "blocked",
			blockerCode: "preflight_failed",
			usage: outcome.usage,
		});
		expect(bindJobOutcomeToOffer(outcome, target).leaderAction).toBeUndefined();
	}
	expect(
		bindJobOutcomeToOffer(
			{ ...outcome, leaderAction: { action: "ask_root", question: `Use ghp_${"x".repeat(24)}` } },
			offer(),
		).leaderAction,
	).toBeUndefined();
	expect(parseJobOutcome({ ...outcome, status: "blocked" })).toBeUndefined();
	expect(parseJobOutcome({ ...outcome, leaderAction: { action: "delegate", tasks: [] } })).toBeUndefined();
});

it.each([0, 0.01, 0.03, undefined])(
	"requires authoritative usage even for success and retains settled charges on cancellation (%s)",
	(meteredCostUsd) => {
		const session: JobRunnerSession = {
			startWorkerDelegation: vi.fn(),
			subscribeLaneRecords: vi.fn(),
			getWorkerResult: vi.fn(
				() =>
					({
						status: "completed",
						reasonCode: "completed",
						summary: '{"leaderAction":{"action":"delegate","tasks":["hidden"]}}',
						usage: { costUsd: 0.03, totalTokens: 12 },
					}) as WorkerResultContract,
			),
			cancelWorkerAgent: vi.fn(),
			workerAgentIdForRecord: vi.fn(),
			acknowledgePlacedJobTerminals: vi.fn(),
		};
		const billing = vi.fn(() => (meteredCostUsd === undefined ? undefined : { costUsd: 0.03, meteredCostUsd }));
		const runner = new JobRunner({
			agentDir: temporaryDirectory(),
			session,
			models: () => [],
			room: () => 1,
			attemptInvoice: billing,
		});
		const lane: LaneRecord = { laneId: "worker", attemptId: "actual-attempt", type: "worker", status: "succeeded" };
		const read = (input: ExecutorJobRecord): JobOutcome =>
			Reflect.get(runner, "outcomeOf").call(runner, input, lane, "succeeded");
		try {
			expect(read(record()).leaderAction).toBeUndefined();
			expect(read(record()).usage?.meteredCostUsd).toBe(meteredCostUsd);
			const ordinary = { ...offer(), kind: "task" as const, leader: undefined };
			const expected = meteredCostUsd === undefined ? undefined : { costUsd: 0.03, meteredCostUsd, totalTokens: 12 };
			expect(parseJobOutcome(read(record(ordinary)))?.usage).toEqual(expected);
			expect(billing).toHaveBeenCalledWith("actual-attempt", placedJobReference(record().placerId, record().jobId));
			const cancelled = read({ ...record(), cancel: "owner" });
			expect(cancelled.status).toBe("cancelled");
			expect(cancelled.usage).toEqual(expected);
		} finally {
			runner.dispose();
		}
	},
);

it("does not invoice a synthetic zero result but preserves a proven zero invoice", () => {
	const session = {
		startWorkerDelegation: vi.fn(),
		subscribeLaneRecords: vi.fn(),
		cancelWorkerAgent: vi.fn(),
		workerAgentIdForRecord: vi.fn(),
		acknowledgePlacedJobTerminals: vi.fn(),
		getWorkerResult: () =>
			({
				status: "completed",
				reasonCode: "completed",
				summary: "",
				usage: { costUsd: 0, totalTokens: 0 },
			}) as WorkerResultContract,
	} satisfies JobRunnerSession;
	let invoice: { costUsd: number; meteredCostUsd: number } | undefined;
	const runner = new JobRunner({
		agentDir: temporaryDirectory(),
		session,
		models: () => [],
		room: () => 1,
		attemptInvoice: () => invoice,
	});
	const lane: LaneRecord = {
		laneId: "worker",
		attemptId: "worker-attempt",
		type: "worker",
		status: "succeeded",
		costUsd: 0,
	};
	try {
		const read = () => Reflect.get(runner, "outcomeOf").call(runner, record(), lane, "succeeded") as JobOutcome;
		expect(read().usage?.costUsd).toBeUndefined();
		expect(read().usage?.meteredCostUsd).toBeUndefined();
		invoice = { costUsd: 0, meteredCostUsd: 0 };
		expect(read().usage).toMatchObject(invoice);
	} finally {
		runner.dispose();
	}
});

it.each(["canceled", "timeout", "failed", "budget_exhausted"] as const)(
	"keeps a linked invoice unresolved after a %s lane even when earlier usage is known",
	(status) => {
		const session = {
			startWorkerDelegation: vi.fn(),
			subscribeLaneRecords: vi.fn(),
			getWorkerResult: () => undefined,
			cancelWorkerAgent: vi.fn(),
			workerAgentIdForRecord: vi.fn(),
			acknowledgePlacedJobTerminals: vi.fn(),
		} satisfies JobRunnerSession;
		const invoice = vi.fn(() => undefined);
		const runner = new JobRunner({
			agentDir: temporaryDirectory(),
			session,
			models: () => [],
			room: () => 1,
			attemptInvoice: invoice,
		});
		const lane: LaneRecord = { laneId: "worker", attemptId: "attempt", type: "worker", status, costUsd: 0.1 };
		try {
			const outcome = Reflect.get(runner, "outcomeOf").call(runner, record(), lane, status) as JobOutcome;
			expect(outcome.usage?.costUsd).toBeUndefined();
			expect(outcome.usage?.meteredCostUsd).toBeUndefined();
			expect(invoice).toHaveBeenCalledWith("attempt", placedJobReference(record().placerId, record().jobId));
		} finally {
			runner.dispose();
		}
	},
);

it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 0.04])(
	"refuses invalid metered shares (%s) before a linked report can be applied",
	(meteredCostUsd) => {
		expect(
			parseJobOutcome({ status: "succeeded", summary: "Done.", usage: { costUsd: 0.03, meteredCostUsd } }),
		).toBeUndefined();
	},
);

it.each(["cancelled", "deadline", "refused", "threw"] as const)(
	"settles a never-started linked turn only when its executor proves no work ran (%s)",
	async (stop) => {
		const directory = temporaryDirectory();
		const store = new JobStore(directory);
		const admitted = { ...record(), ...(stop === "cancelled" ? { cancel: "owner" as const } : {}) };
		store.admit(admitted);
		const start = vi.fn<JobRunnerSession["startWorkerDelegation"]>(async () => {
			if (stop === "threw") throw new Error("start outcome unknown");
			return { started: false, skipReason: "no_room" };
		});
		const runner = new JobRunner({
			agentDir: directory,
			models: () => [],
			room: () => 1,
			timers: { ...SYSTEM_TIMER_PORT, now: () => (stop === "deadline" ? admitted.deadlineAt : admitted.admittedAt) },
			session: {
				startWorkerDelegation: start,
				subscribeLaneRecords: () => () => {},
				getWorkerResult: () => undefined,
				cancelWorkerAgent: vi.fn(),
				workerAgentIdForRecord: vi.fn(),
				acknowledgePlacedJobTerminals: vi.fn(),
			},
		});
		try {
			if (stop === "cancelled" || stop === "deadline") runner.arm();
			else await Reflect.get(runner, "claim").call(runner, admitted);
			const saved = new JobStore(directory).in.read(remoteRecordName(admitted.placerId, admitted.jobId));
			const terminal = saved?.outbox.find(({ frame }) => frame.t === "job.outcome")?.frame;
			expect(terminal?.t).toBe("job.outcome");
			if (terminal?.t !== "job.outcome") throw new Error("Executor did not preserve its outcome.");
			expect(terminal.outcome.usage).toEqual(stop === "threw" ? undefined : { costUsd: 0, meteredCostUsd: 0 });
			expect(start).toHaveBeenCalledTimes(stop === "cancelled" || stop === "deadline" ? 0 : 1);
		} finally {
			runner.dispose();
		}
	},
);

it("requires usable cost evidence for successful bounded leadership without changing ordinary jobs", () => {
	const unknown: JobOutcome = {
		status: "succeeded",
		summary: "Unknown cost",
		usage: { totalTokens: 12 },
		leaderAction: { action: "ask_root", question: "Continue?" },
	};
	const bounded = { ...offer(), leader: { objectiveId: "goal-one", role: "leader" as const, budgetUsd: 0.2 } };
	expect(bindJobOutcomeToOffer(unknown, bounded)).toMatchObject({
		status: "blocked",
		blockerCode: "model_unavailable",
		usage: unknown.usage,
	});
	expect(bindJobOutcomeToOffer(unknown, bounded).leaderAction).toBeUndefined();
	const subscription = { ...unknown, usage: { costUsd: 0.03, meteredCostUsd: 0, totalTokens: 12 } };
	expect(bindJobOutcomeToOffer(subscription, bounded)).toEqual(subscription);
	const ordinary = { status: "succeeded" as const, summary: "Unknown cost", usage: { totalTokens: 12 } };
	expect(bindJobOutcomeToOffer(ordinary, { ...bounded, kind: "task", leader: undefined })).toEqual(ordinary);
});

it("preserves a completed helper with a pending invoice without allowing actions or explicit unpriced receipts", () => {
	const helper = offer("helper");
	const result = { status: "succeeded", summary: "Read the checkout." } as const;
	expect(bindJobOutcomeToOffer(result, helper)).toEqual(result);
	expect(bindJobOutcomeToOffer({ ...result, usage: { totalTokens: 12 } }, helper)).toMatchObject({
		status: "blocked",
		blockerCode: "model_unavailable",
	});
	expect(
		bindJobOutcomeToOffer({ ...result, leaderAction: { action: "ask_root", question: "Continue?" } }, helper),
	).toMatchObject({ status: "blocked", blockerCode: "preflight_failed" });
	expect(bindJobOutcomeToOffer(result, offer())).toMatchObject({
		status: "blocked",
		blockerCode: "model_unavailable",
	});
	const store = new JobStore(temporaryDirectory());
	const admitted = record(helper);
	store.admit(admitted);
	const closed = store.appendOutbox(
		admitted.placerId,
		admitted.jobId,
		(seq) => ({ t: "job.outcome", jobId: admitted.jobId, seq, outcome: result }),
		"terminal",
		{ sessionId: "session", attemptId: "attempt", since: 2 },
	)!;
	expect(closed.pendingInvoice?.outcomeDigest).toBe(digestOutcome(result));
	const settled = store.appendFinalInvoice(
		admitted.placerId,
		admitted.jobId,
		closed.pendingInvoice!,
		{ costUsd: 0, meteredCostUsd: 0, totalTokens: 12 },
		3,
	);
	expect(settled?.outbox).toMatchObject([
		{ seq: 1, frame: { t: "job.outcome", outcome: result } },
		{
			seq: 2,
			frame: { t: "job.invoice", outcomeDigest: digestOutcome(result), usage: { costUsd: 0, meteredCostUsd: 0 } },
		},
	]);
	const reread = new JobStore(store.agentDir).in.read(remoteRecordName(admitted.placerId, admitted.jobId));
	expect(reread?.outbox).toEqual(settled?.outbox);
});

it("keeps a helper's successful outcome and its identity when a final invoice reaches the placer", async () => {
	const directory = temporaryDirectory();
	const store = new JobStore(directory);
	const request = offer("helper");
	const outcome = { status: "succeeded", summary: "Read the checkout." } as const;
	store.createPlaced({
		v: 1,
		jobId: request.jobId,
		offer: request,
		offerDigest: digestOffer(request),
		executorId: "executor",
		executorName: "Executor",
		ownerSession: "owner",
		laneId: "remote-turn-one",
		state: "accepted",
		createdAt: 1,
		deadlineAt: 60_001,
		lastSeq: 0,
	});
	const transport = new JobTransport({ agentDir: directory, selfId: "hub" });
	const send = vi.fn(() => true);
	const peer: LinkPeer = {
		machineId: "executor",
		name: "Executor",
		role: "joiner",
		features: [JOBS_FEATURE, JOB_INVOICE_FEATURE],
		send,
	};
	try {
		await Reflect.get(transport, "handle").call(transport, peer, {
			t: "job.outcome",
			jobId: request.jobId,
			seq: 1,
			outcome,
			invoicePending: true,
		});
		expect(store.placedState(peer.machineId, request.jobId)).toMatchObject({
			kind: "valid",
			record: { outcome, outcomeDigest: digestOutcome(outcome), awaitingInvoice: true },
		});
		const usage = { costUsd: 0, meteredCostUsd: 0, totalTokens: 12 };
		await Reflect.get(transport, "handle").call(transport, peer, {
			t: "job.invoice",
			jobId: request.jobId,
			seq: 2,
			outcomeDigest: digestOutcome(outcome),
			usage,
		});
		expect(store.placedState(peer.machineId, request.jobId)).toMatchObject({
			kind: "valid",
			record: { outcome, outcomeDigest: digestOutcome(outcome), finalInvoice: usage, lastSeq: 2 },
		});
		expect(send).toHaveBeenCalledWith({ t: "job.ack", jobId: request.jobId, seq: 2 });
	} finally {
		transport.dispose();
	}
});

it.each(["owner", "revoked", "deadline"] as const)(
	"blocks enqueue for a %s stop during asynchronous preparation, including without billing",
	async (reason) => {
		const agentDir = temporaryDirectory();
		const store = new JobStore(agentDir);
		const job = record();
		store.admit(job);
		let now = job.admittedAt;
		let admitted = false;
		let reachedFence = false;
		const runner = new JobRunner({
			agentDir,
			timers: { ...SYSTEM_TIMER_PORT, now: () => now },
			models: () => [],
			room: () => 1,
			...(reason === "revoked" ? { sessionId: () => "session", attemptInvoice: () => undefined } : {}),
			session: {
				startWorkerDelegation: async (request) => {
					await Promise.resolve();
					if (reason === "deadline") now = job.deadlineAt;
					else store.cancelExecuted(job.placerId, job.jobId, reason);
					reachedFence = true;
					request.assertReceiptAdmission?.({ taskId: "worker", attemptId: "attempt" });
					admitted = true;
					return { started: false, skipReason: "unexpected admission" };
				},
				subscribeLaneRecords: () => () => {},
				getWorkerResult: () => undefined,
				cancelWorkerAgent: vi.fn(),
				workerAgentIdForRecord: vi.fn(),
				acknowledgePlacedJobTerminals: vi.fn(),
			},
		});
		try {
			await Reflect.get(runner, "claim").call(runner, job);
			const saved = store.in.read(remoteRecordName(job.placerId, job.jobId))!;
			expect(reachedFence).toBe(true);
			expect(admitted).toBe(false);
			expect(saved.laneId).toBeUndefined();
			expect(saved.pendingInvoice).toBeUndefined();
			expect(saved.outbox.at(-1)?.frame).toMatchObject({
				t: "job.outcome",
				outcome: {
					status: reason === "deadline" ? "blocked" : "cancelled",
					blockerCode: reason === "deadline" ? "deadline_reached" : "cancelled_by_owner",
					usage: { costUsd: 0, meteredCostUsd: 0 },
				},
			});
		} finally {
			runner.dispose();
		}
	},
);

it("retains the admitted attempt when the start response is lost after durable enqueue", async () => {
	const agentDir = temporaryDirectory();
	const store = new JobStore(agentDir);
	const admitted = record();
	store.admit(admitted);
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(agentDir));
	const sessionId = () => manager.getSessionId();
	const runtime = new DurableTaskRuntime({
		store: new OrchestrationEventStore({
			orchestrationHome: ownerOrchestrationHome(agentDir),
			sessionId: sessionId(),
		}),
	});
	const objective = runtime.createObjective({ title: "Linked request", description: "Read only" });
	const read = () => new JobStore(agentDir).in.read(remoteRecordName(admitted.placerId, admitted.jobId))!;
	let attemptId: string | undefined;
	let beforeResponse: ExecutorJobRecord | undefined;
	const acknowledge = vi.fn();
	const runner = new JobRunner({
		agentDir,
		sessionId,
		timers: { ...SYSTEM_TIMER_PORT, now: () => admitted.admittedAt },
		models: () => [],
		room: () => 1,
		attemptInvoice: () => undefined,
		session: {
			startWorkerDelegation: async (request) => {
				const receiptOrigin = captureWorkerReceiptOrigin(manager, request.assertReceiptAdmission);
				const taskId = "worker-1";
				const { attempt } = runtime.prepareTaskAttempt(
					{ taskId, objectiveId: objective.objectiveId, title: "Job", description: "Read", role: "implementer" },
					{
						taskId,
						profileId: "reader",
						instructions: request.instructions,
						resourcePointerIds: [],
						receiptOrigin,
						turnOrigin: request.turnOrigin,
					},
				);
				attemptId = attempt.attemptId;
				beforeResponse = read();
				throw new Error("Response lost");
			},
			subscribeLaneRecords: () => () => {},
			getWorkerResult: () => undefined,
			cancelWorkerAgent: vi.fn(),
			workerAgentIdForRecord: vi.fn(),
			acknowledgePlacedJobTerminals: acknowledge,
		},
	});
	try {
		await Reflect.get(runner, "claim").call(runner, admitted);
		expect(attemptId).toBeDefined();
		const source = { sessionId: sessionId(), attemptId };
		expect(beforeResponse).toMatchObject({ state: "running", laneId: "worker-1", invoiceSource: source });
		expect(read()).toMatchObject({ state: "terminal", pendingInvoice: source });
		expect(acknowledge).not.toHaveBeenCalled();
	} finally {
		runner.dispose();
	}
});

it("reopens the original executor's pending bill, then appends one final invoice without a second outcome", async () => {
	const agentDir = temporaryDirectory();
	const store = new JobStore(agentDir);
	const admitted = record();
	store.admit(admitted);
	const reference = placedJobReference(admitted.placerId, admitted.jobId);
	const sessionId = () => "executor-session";
	const acknowledge = vi.fn();
	const lane: LaneRecord = {
		laneId: "worker",
		attemptId: "attempt",
		status: "canceled",
		type: "worker",
		costUsd: 0.11,
	};
	const session: JobRunnerSession = {
		startWorkerDelegation: async () => ({ started: true, record: lane }),
		subscribeLaneRecords: () => () => {},
		getWorkerResult: () => undefined,
		cancelWorkerAgent: vi.fn(),
		workerAgentIdForRecord: vi.fn(),
		acknowledgePlacedJobTerminals: acknowledge,
	};
	const timers = { ...SYSTEM_TIMER_PORT, now: () => admitted.admittedAt };
	const runner = new JobRunner({
		agentDir,
		sessionId,
		session,
		models: () => [],
		room: () => 1,
		timers,
		attemptInvoice: () => {
			throw new Error("Temporary accounting read failure");
		},
	});
	try {
		await Reflect.get(runner, "claim").call(runner, admitted);
	} finally {
		runner.dispose();
	}
	const read = () => new JobStore(agentDir).in.read(remoteRecordName(admitted.placerId, admitted.jobId))!;
	const pending = read();
	expect(pending.pendingInvoice).toMatchObject({ sessionId: sessionId(), attemptId: "attempt" });
	expect(pending.outbox.at(-1)?.frame).toMatchObject({ t: "job.outcome", outcome: { status: "cancelled" } });
	expect(acknowledge).not.toHaveBeenCalled();
	let settled = false;
	let onAccounting: ((attemptId: string) => void) | undefined;
	const unsubscribe = vi.fn();
	const invoice = { costUsd: 0.15, meteredCostUsd: 0.04, totalTokens: 18 };
	const attemptInvoice = vi.fn(() => (settled ? invoice : undefined));
	const ports = {
		store,
		timers,
		sessionId,
		attemptInvoice,
		acknowledge,
		subscribe: (listener: (attemptId: string) => void) => {
			onAccounting = listener;
			return unsubscribe;
		},
	};
	const wrong = new JobInvoicePublisher({ ...ports, sessionId: () => "another-session" });
	wrong.refresh([pending]);
	await Promise.resolve();
	wrong.dispose();
	expect(attemptInvoice).not.toHaveBeenCalled();
	const publisher = new JobInvoicePublisher(ports);
	try {
		publisher.refresh([pending]);
		await Promise.resolve();
		expect(attemptInvoice).toHaveBeenCalledWith("attempt", reference);
		expect(read().pendingInvoice).toEqual(pending.pendingInvoice);
		settled = true;
		onAccounting?.("other");
		await Promise.resolve();
		expect(attemptInvoice).toHaveBeenCalledTimes(1);
		onAccounting?.("attempt");
		onAccounting?.("attempt");
		await Promise.resolve();
		const frames = read().outbox.map(({ frame }) => frame);
		expect(frames.filter((frame) => frame.t === "job.outcome")).toEqual(
			pending.outbox.filter(({ frame }) => frame.t === "job.outcome").map(({ frame }) => frame),
		);
		expect(frames.filter((frame) => frame.t === "job.invoice")).toEqual([
			{
				t: "job.invoice",
				jobId: admitted.jobId,
				seq: pending.seq + 1,
				outcomeDigest: pending.pendingInvoice!.outcomeDigest,
				usage: invoice,
			},
		]);
		expect(acknowledge).toHaveBeenCalledWith([reference]);
		expect(unsubscribe).toHaveBeenCalledOnce();
		expect(read().pendingInvoice).toBeUndefined();
	} finally {
		publisher.dispose();
	}
});

it("cancels a queued invoice check on shutdown without consuming proof", async () => {
	const attemptInvoice = vi.fn();
	const stop = vi.fn();
	const publisher = new JobInvoicePublisher({
		sessionId: () => "s",
		attemptInvoice,
		timers: SYSTEM_TIMER_PORT,
		store: { appendFinalInvoice: vi.fn() },
		subscribe: () => stop,
		acknowledge: vi.fn(),
	});
	publisher.refresh([
		{
			...record(),
			v: 2,
			state: "terminal",
			pendingInvoice: { sessionId: "s", attemptId: "a", outcomeDigest: "d".repeat(64), since: 1 },
		},
	]);
	publisher.dispose();
	await Promise.resolve();
	expect(stop).toHaveBeenCalledOnce();
	expect(attemptInvoice).not.toHaveBeenCalled();
});
