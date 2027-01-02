import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { RemotePlacementSession } from "../src/core/remote/abandoned-placements.ts";
import { FleetMachines } from "../src/core/remote/fleet-machines.ts";
import { RemoteJobClient } from "../src/core/remote/job-client.ts";
import { digestOffer, digestOutcome, type JobOffer, type LinkPeer } from "../src/core/remote/job-protocol.ts";
import { JobStore, type PlacerJobRecord } from "../src/core/remote/job-store.ts";
import { JobTransport } from "../src/core/remote/job-transport.ts";
import { placedJobTerminal } from "../src/core/remote/outcome-adapter.ts";
import { waitForCondition } from "./fixtures/wait-for-condition.ts";

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture(changes: Partial<PlacerJobRecord> = {}, ordinary = false) {
	const directory = mkdtempSync(join(tmpdir(), "pi-leader-refusal-"));
	directories.push(directory);
	const offer: JobOffer = {
		v: 1,
		jobId: "turn-one",
		kind: ordinary ? "task" : "leader",
		...(!ordinary ? { leader: { objectiveId: "delegation-one", role: "leader" as const, budgetUsd: 1 } } : {}),
		label: "Read evidence",
		instructions: "Inspect and report.",
		envelope: { writes: false },
		deadlineMs: 60_000,
		hops: ["hub"],
	};
	const record: PlacerJobRecord = {
		v: 1,
		jobId: offer.jobId,
		offer,
		offerDigest: digestOffer(offer),
		executorId: "joiner",
		executorName: "Joiner",
		ownerSession: "owner",
		laneId: "remote-turn-one",
		attemptId: "attempt-one",
		state: "pending",
		createdAt: 1_000,
		deadlineAt: 61_000,
		lastSeq: 0,
		...changes,
	};
	const store = new JobStore(directory);
	store.createPlaced(record);
	const recordLane = vi.fn<RemotePlacementSession["recordManagedLane"]>();
	const charge = vi.fn<RemotePlacementSession["chargeLateReceipt"]>(() => "unattributed");
	const client = new RemoteJobClient({
		agentDir: directory,
		selfId: () => "hub",
		sessionId: () => "owner",
		machines: new FleetMachines(directory),
		session: {
			managedLaneBindings: () => new Map(),
			recordManagedLane: recordLane,
			chargeLateReceipt: charge,
		},
	});
	const transport = new JobTransport({ agentDir: directory, selfId: "hub" });
	const peer: LinkPeer = {
		machineId: "joiner",
		name: "Joiner",
		role: "joiner",
		features: ["jobs/1"],
		send: () => true,
	};
	return {
		record,
		transport,
		client,
		recordLane,
		charge,
		read() {
			const saved = new JobStore(directory).placedState("joiner", offer.jobId);
			if (saved.kind !== "valid") throw new Error("Expected the durable placed record.");
			return saved.record;
		},
		async frame(frame: Parameters<JobTransport["receive"]>[1]) {
			await Reflect.get(transport, "handle").call(transport, peer, frame);
		},
		async apply(saved: PlacerJobRecord) {
			const terminal = placedJobTerminal(saved);
			if (!terminal) throw new Error("Expected a terminal job.");
			await Reflect.get(client, "recordEnd").call(client, saved, terminal);
		},
		dispose() {
			transport.dispose();
			client.dispose();
		},
	};
}

it.each(["no_room", "no_model", "leader_unsupported", "offer_failed", "bad_offer", "duplicate_conflict"] as const)(
	"settles only definitive first admission refusals after durable reload (%s)",
	async (reason) => {
		const f = fixture();
		try {
			await f.frame({ t: "job.refuse", jobId: f.record.jobId, reason });
			const saved = f.read();
			expect(saved).toMatchObject({ state: "refused", refusal: reason });
			expect(saved.outcome).toBeUndefined();
			expect(saved.outcomeDigest).toBeUndefined();
			await f.apply(saved);
			const facts = f.recordLane.mock.calls[0]?.[1];
			if (reason === "bad_offer" || reason === "duplicate_conflict") expect(facts).not.toHaveProperty("receipt");
			else expect(facts).toMatchObject({ receipt: { costUsd: 0, meteredCostUsd: 0 } });
		} finally {
			f.dispose();
		}
	},
);

it("keeps accepted work uncertain when a later frame refuses admission", async () => {
	const f = fixture({ state: "accepted" });
	try {
		await f.frame({ t: "job.refuse", jobId: f.record.jobId, reason: "no_room" });
		expect(f.read().state).toBe("accepted");
		expect(placedJobTerminal(f.read())).toBeUndefined();
		expect(f.recordLane).not.toHaveBeenCalled();
	} finally {
		f.dispose();
	}
});

it("settles a late final invoice on its original attempt after a retry", async () => {
	const outcome = { status: "cancelled", summary: "Stopped after work." } as const;
	const invoice = { costUsd: 0.07, meteredCostUsd: 0.04, totalTokens: 19 };
	const f = fixture({
		v: 2,
		state: "ended",
		ending: "owner_cancelled",
		cancel: "owner",
		outcome,
		outcomeDigest: digestOutcome(outcome),
		appliedAt: 2000,
		finalInvoice: invoice,
	});
	try {
		f.charge.mockReturnValueOnce("running").mockReturnValue("charged");
		// A previous legacy usage check must not suppress the later invoice.
		Reflect.get(Reflect.get(f.client, "receipts"), "usageSent").add(f.record.jobId);
		Reflect.get(f.client, "receipts").charge(f.read());
		await vi.waitFor(() => expect(f.charge).toHaveBeenCalledTimes(1));
		await vi.waitFor(() =>
			expect(Reflect.get(Reflect.get(f.client, "receipts"), "invoiceApplying").has(f.record.jobId)).toBe(false),
		);
		expect(f.read().invoiceAppliedAt).toBeUndefined();
		Reflect.get(f.client, "receipts").charge(f.read());
		await waitForCondition("durable final invoice settlement", () => typeof f.read().invoiceAppliedAt === "number");
		expect(f.read().invoiceAppliedAt).toEqual(expect.any(Number));
		expect(f.charge).toHaveBeenLastCalledWith({
			laneId: f.record.laneId,
			attemptId: "attempt-one",
			placement: undefined,
			receipt: invoice,
			requireDurableMatch: true,
		});
		expect(f.read().outcome).toEqual(outcome);
		expect(f.read().outcomeDigest).toBe(digestOutcome(outcome));
	} finally {
		f.dispose();
	}
});

it("replays the charge if the invoice settlement could not be written", async () => {
	const outcome = { status: "succeeded", summary: "Finished before billing was known." } as const;
	const f = fixture(
		{
			v: 2,
			state: "terminal",
			outcome,
			outcomeDigest: digestOutcome(outcome),
			appliedAt: 2000,
			finalInvoice: { costUsd: 0.05, meteredCostUsd: 0.05 },
		},
		true,
	);
	try {
		f.charge.mockReturnValue("charged");
		const store = Reflect.get(f.client, "store") as JobStore;
		const update = store.updatePlaced.bind(store);
		vi.spyOn(store, "updatePlaced")
			.mockImplementationOnce(() => {
				throw new Error("write interrupted");
			})
			.mockImplementation(update);
		Reflect.get(f.client, "receipts").charge(f.read());
		await vi.waitFor(() =>
			expect(Reflect.get(Reflect.get(f.client, "receipts"), "invoiceApplying").has(f.record.jobId)).toBe(false),
		);
		expect(f.read().invoiceAppliedAt).toBeUndefined();
		Reflect.get(f.client, "receipts").charge(f.read());
		await waitForCondition("durable final invoice settlement", () => typeof f.read().invoiceAppliedAt === "number");
		expect(f.read().invoiceAppliedAt).toEqual(expect.any(Number));
		expect(f.charge).toHaveBeenCalledTimes(2);
	} finally {
		f.dispose();
	}
});

it("applies an invoice already present when the original end is recorded", async () => {
	const outcome = {
		status: "blocked",
		blockerCode: "unclassified",
		summary: "Stopped before billing was known.",
	} as const;
	const f = fixture({
		v: 2,
		state: "terminal",
		outcome,
		outcomeDigest: digestOutcome(outcome),
		finalInvoice: { costUsd: 0.05, meteredCostUsd: 0.05 },
	});
	try {
		f.charge.mockReturnValue("charged");
		Reflect.get(f.client, "apply").call(f.client, f.read());
		await waitForCondition("durable final invoice settlement", () => typeof f.read().invoiceAppliedAt === "number");
		expect(f.read().invoiceAppliedAt).toEqual(expect.any(Number));
		expect(f.read().appliedAt).toEqual(expect.any(Number));
		expect(f.recordLane).toHaveBeenCalledTimes(1);
		expect(f.recordLane.mock.calls[0]?.[1]).not.toHaveProperty("receipt");
		expect(f.charge).toHaveBeenCalledTimes(1);
	} finally {
		f.dispose();
	}
});

it("keeps a local cancellation unsettled and preserves the actual late executor invoice", async () => {
	const f = fixture({ state: "ended", ending: "owner_cancelled", cancel: "owner" });
	try {
		await f.apply(f.read());
		expect(f.recordLane.mock.calls[0]?.[1]).not.toHaveProperty("receipt");
		await f.frame({
			t: "job.outcome",
			jobId: f.record.jobId,
			seq: 1,
			outcome: {
				status: "cancelled",
				summary: "Stopped after paid work.",
				usage: { costUsd: 0.07, meteredCostUsd: 0.07 },
			},
		});
		const saved = f.read();
		expect(saved.state).toBe("ended");
		expect(saved.conflict).toBeUndefined();
		await f.apply(saved);
		expect(f.recordLane.mock.calls[1]?.[1]).toMatchObject({ receipt: { costUsd: 0.07, meteredCostUsd: 0.07 } });
	} finally {
		f.dispose();
	}
});
