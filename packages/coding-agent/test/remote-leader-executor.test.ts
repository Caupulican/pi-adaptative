import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { LaneRecord } from "../src/core/autonomy/lane-tracker.ts";
import type { WorkerResultContract } from "../src/core/orchestration/contracts.ts";
import { localFacts, type ModelFact } from "../src/core/remote/capabilities.ts";
import { JobHost } from "../src/core/remote/job-host.ts";
import {
	bindJobOutcomeToOffer,
	digestOffer,
	type JobOffer,
	type JobOutcome,
	type LinkPeer,
	MIN_JOB_DEADLINE_MS,
	parseJobFrame,
	parseJobOffer,
	parseJobOutcome,
	parseLeaderTurn,
} from "../src/core/remote/job-protocol.ts";
import { buildJobWorkerRequest, JobRunner, type JobRunnerSession } from "../src/core/remote/job-runner.ts";
import {
	type ExecutorJobRecord,
	JobStore,
	publishRunner,
	readRunner,
	remoteRecordName,
} from "../src/core/remote/job-store.ts";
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

it.each([true, false, undefined])(
	"preserves usage after cancellation and classifies metered spend only from executor billing (%s)",
	(metered) => {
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
		const billing = vi.fn(() => metered);
		const runner = new JobRunner({
			agentDir: temporaryDirectory(),
			session,
			models: () => [],
			room: () => 1,
			isMeteredAttempt: billing,
		});
		const lane: LaneRecord = { laneId: "worker", attemptId: "actual-attempt", type: "worker", status: "succeeded" };
		const read = (input: ExecutorJobRecord): JobOutcome =>
			Reflect.get(runner, "outcomeOf").call(runner, input, lane, "succeeded");
		try {
			expect(read(record()).leaderAction).toBeUndefined();
			expect(read(record()).usage?.meteredCostUsd).toBe(metered === undefined ? undefined : metered ? 0.03 : 0);
			expect(billing).toHaveBeenCalledWith("actual-attempt");
			expect(read({ ...record(), cancel: "owner" })).toMatchObject({
				status: "cancelled",
				usage: { costUsd: 0.03, totalTokens: 12 },
			});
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
