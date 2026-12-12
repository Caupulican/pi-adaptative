import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { PersistentBotTeamStore } from "../src/core/delegation/persistent-bot-team-store.ts";
import { RemoteHub } from "../src/core/remote/hub.ts";
import {
	digestOffer,
	type JobOffer,
	MAX_PROGRESS_LINE_CHARS,
	MIN_JOB_DEADLINE_MS,
	parseJobFrame,
} from "../src/core/remote/job-protocol.ts";
import { recordFileName } from "../src/core/remote/job-record-name.ts";
import { type ExecutorJobRecord, JobStore, jobsDir, remoteRecordName } from "../src/core/remote/job-store.ts";
import {
	RoutineOccurrenceStopped,
	stopRoutineJobScope,
	withRoutineScopeAdmission,
} from "../src/core/remote/routine-job-index.ts";
import { AwayService } from "../src/core/routines/away-service.ts";
import { SYSTEM_TIMER_PORT } from "../src/kernel/timer-port.ts";

const offer: JobOffer = {
	v: 1,
	jobId: "ordered",
	kind: "task",
	label: "Read",
	instructions: "Inspect the notes",
	envelope: { writes: false },
	deadlineMs: MIN_JOB_DEADLINE_MS,
	hops: ["owner"],
};

it("keeps the job payload under its own identity and replays interrupted occurrence stops", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-routine-job-"));
	try {
		const store = new JobStore(agentDir);
		const scope = "a".repeat(64);
		const progress = { seq: 1, phase: "running" as const, line: "reading", jobId: "other" };
		const name = remoteRecordName("worker", offer.jobId);
		store.createPlaced({
			v: 1,
			jobId: offer.jobId,
			executorId: "worker",
			executorName: "Worker",
			ownerSession: "parent",
			laneId: "lane",
			offer,
			offerDigest: digestOffer(offer),
			state: "terminal",
			createdAt: 1,
			deadlineAt: MIN_JOB_DEADLINE_MS + 1,
			lastSeq: 2,
			progress,
			routineScope: scope,
			outcome: { status: "succeeded", summary: "Done" },
		});
		const read = store.out.read(name);
		expect(read?.offer).toEqual(offer);
		expect(read?.progress).toBeUndefined();
		expect(read?.outcome).toEqual({ status: "succeeded", summary: "Done" });
		const frame = { t: "job.progress", ...progress };
		expect(parseJobFrame(frame)).toEqual(frame);
		expect(parseJobFrame({ ...frame, jobId: undefined })).toBeUndefined();
		expect(parseJobFrame({ ...frame, line: "x".repeat(MAX_PROGRESS_LINE_CHARS + 1) })).toBeUndefined();
		expect(parseJobFrame({ ...frame, seq: 0 })).toBeUndefined();
		const jobs = jobsDir(agentDir);
		expect(() =>
			stopRoutineJobScope(jobs, scope, () => {
				throw new Error("interrupted");
			}),
		).toThrow("interrupted");
		expect(() => withRoutineScopeAdmission(jobs, scope, vi.fn())).toThrow(RoutineOccurrenceStopped);
		const stop = vi.fn();
		stopRoutineJobScope(jobs, scope, stop);
		expect(stop.mock.calls).toEqual([[name]]);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("binds replayed frames to the admitted job and keeps unreadable records out of circulation", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-job-outbox-"));
	try {
		const store = new JobStore(agentDir);
		const { jobId } = offer;
		const record: ExecutorJobRecord = {
			v: 1,
			jobId,
			offer,
			offerDigest: digestOffer(offer),
			placerId: "owner",
			placerName: "Owner",
			state: "admitted",
			admittedAt: 1,
			deadlineAt: 1 + offer.deadlineMs,
			seq: 0,
			ackedSeq: 0,
			outbox: [],
		};
		const name = remoteRecordName(record.placerId, jobId);
		const path = join(store.in.dir, recordFileName(name));
		expect(store.admit(record).kind).toBe("admitted");
		const frame = { t: "job.progress", phase: "running", jobId, seq: 1 } as const;
		expect(() => store.appendOutbox(record.placerId, jobId, () => ({ ...frame, jobId: "other" }))).toThrow(
			/identity/u,
		);
		expect(() => store.appendOutbox(record.placerId, jobId, () => ({ ...frame, seq: 2 }))).toThrow(/identity/u);
		expect(store.in.read(name)).toEqual(record);
		store.appendOutbox(record.placerId, jobId, () => frame);
		expect(store.in.read(name)?.outbox).toEqual([{ seq: 1, frame }]);
		for (const damage of [
			{ offer: { ...offer, jobId: "other" } },
			{ outbox: {} },
			{ outbox: [{ seq: 1, frame: { ...frame, jobId: "other" } }] },
			{ outbox: [{ seq: 2, frame }] },
		]) {
			writeFileSync(path, JSON.stringify({ ...record, seq: 2, ...damage }));
			expect(store.in.inspect(name).kind).toBe("unreadable");
			expect(store.admit(record).kind).toBe("unreadable");
		}
		writeFileSync(path, JSON.stringify({ ...record, outbox: undefined, cancel: "owner" }));
		expect(store.in.read(name)).toEqual({ ...record, cancel: "owner" });
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("never resets or overwrites a placement turn when the ledger is damaged", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-placement-turn-"));
	try {
		const store = new JobStore(agentDir);
		const read = () => store.readPlacementTurn("worker", "step");
		const raise = (turn: number) => store.raisePlacementTurn("worker", "step", turn);
		expect(read().kind).toBe("absent");
		expect(raise(0)).toBe(false);
		expect(raise(2)).toBe(true);
		expect(raise(1)).toBe(true);
		expect(read()).toEqual({ kind: "valid", record: 2 });
		const turns = join(jobsDir(agentDir), "turns");
		const path = join(turns, readdirSync(turns).find((name) => name.endsWith(".json"))!);
		for (const bad of ["{", '{"v":2,"turn":2}', '{"v":1,"turn":0}']) {
			writeFileSync(path, bad);
			expect(read().kind).toBe("unreadable");
			expect(raise(3)).toBe(false);
			expect(readFileSync(path, "utf8")).toBe(bad);
		}
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("removes peer ownership before destroying a socket and only reports it down once", async () => {
	const down = vi.fn();
	const hub = new RemoteHub({
		agentDir: tmpdir(),
		identity: { machineId: "local", name: "local" },
		events: { presence: vi.fn(), reply: vi.fn() },
		peers: { up: vi.fn(), receive: vi.fn(), down },
	});
	const socket = { destroy: vi.fn(() => expect(hub.isConnected("worker")).toBe(false)) };
	Object.assign(hub, { live: new Map([["peer", { name: "worker", machineId: "peer", socket }]]) });
	await hub.close();
	await hub.close();
	expect(socket.destroy).toHaveBeenCalledOnce();
	expect(down.mock.calls).toEqual([["peer"]]);
});

it("resolves the away service once per status and cancels pending commands on close", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-away-service-"));
	const store = new PersistentBotTeamStore(root);
	const getStore = vi.fn(() => store);
	const projectDir = vi.fn(() => root);
	const service = new AwayService({
		store: getStore,
		projectDir,
		clock: SYSTEM_TIMER_PORT,
		autostart: () => "off",
		host: { platform: "aix", home: root, env: {}, user: "fixture" },
		observeNotice: () => false,
		warn: vi.fn(),
	});
	try {
		service.reconcile(1);
		expect(getStore).not.toHaveBeenCalled();
		await service.status();
		expect(getStore).toHaveBeenCalledOnce();
		expect(projectDir).toHaveBeenCalledOnce();
		const pending = [service.install(), service.uninstall()];
		await service.close();
		for (const outcome of await Promise.all(pending)) expect(outcome.ok).toBe(false);
		expect(getStore).toHaveBeenCalledOnce();
	} finally {
		await service.close();
		store.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});
