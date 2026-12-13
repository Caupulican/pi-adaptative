import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { RemotePlacementSession } from "../src/core/remote/abandoned-placements.ts";
import { FleetMachines } from "../src/core/remote/fleet-machines.ts";
import { RemoteJobClient } from "../src/core/remote/job-client.ts";
import { digestOffer, type JobOffer, type LinkPeer } from "../src/core/remote/job-protocol.ts";
import { JobStore, type PlacerJobRecord } from "../src/core/remote/job-store.ts";
import { JobTransport } from "../src/core/remote/job-transport.ts";
import { placedJobTerminal } from "../src/core/remote/outcome-adapter.ts";

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture(changes: Partial<PlacerJobRecord> = {}) {
	const directory = mkdtempSync(join(tmpdir(), "pi-leader-refusal-"));
	directories.push(directory);
	const offer: JobOffer = {
		v: 1,
		jobId: "turn-one",
		kind: "leader",
		leader: { objectiveId: "delegation-one", role: "leader", budgetUsd: 1 },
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
	const client = new RemoteJobClient({
		agentDir: directory,
		selfId: () => "hub",
		sessionId: () => "owner",
		machines: new FleetMachines(directory),
		session: {
			managedLaneBindings: () => new Map(),
			recordManagedLane: recordLane,
			chargeLateReceipt: () => "unattributed",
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
