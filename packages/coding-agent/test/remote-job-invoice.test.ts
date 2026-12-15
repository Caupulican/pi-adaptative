import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { JobHost } from "../src/core/remote/job-host.ts";
import {
	digestOffer,
	digestOutcome,
	featureOfJobFrame,
	JOB_INVOICE_FEATURE,
	JOBS_FEATURE,
	type JobFrame,
	type JobOffer,
	type LinkPeer,
	parseJobFrame,
} from "../src/core/remote/job-protocol.ts";
import { JobStore } from "../src/core/remote/job-store.ts";
import { JobTransport } from "../src/core/remote/job-transport.ts";
import { negotiateFeatures, SEALED_FEATURE } from "../src/core/remote/session-keys.ts";

const offer: JobOffer = {
	v: 1,
	jobId: "invoice-job",
	kind: "task",
	label: "Read",
	instructions: "Inspect the notes.",
	envelope: { writes: false },
	deadlineMs: 60_000,
	hops: ["hub"],
};

it("negotiates invoice frames only with both sealed jobs and two valid monetary fields", () => {
	const features = [SEALED_FEATURE, JOBS_FEATURE, JOB_INVOICE_FEATURE];
	expect(negotiateFeatures(features, features)).toEqual(features);
	expect(negotiateFeatures(features, [SEALED_FEATURE, JOB_INVOICE_FEATURE])).not.toContain(JOB_INVOICE_FEATURE);
	expect(negotiateFeatures(features, [JOBS_FEATURE, JOB_INVOICE_FEATURE])).not.toContain(JOB_INVOICE_FEATURE);
	const frame = {
		t: "job.invoice",
		jobId: offer.jobId,
		seq: 2,
		outcomeDigest: "a".repeat(64),
		usage: { costUsd: 0.12, meteredCostUsd: 0 },
	} as const;
	expect(parseJobFrame(frame)).toEqual(frame);
	for (const usage of [{ costUsd: 0.12 }, { costUsd: 0.12, meteredCostUsd: 0.13 }, { costUsd: -1, meteredCostUsd: 0 }])
		expect(parseJobFrame({ ...frame, usage })).toBeUndefined();
	expect(parseJobFrame({ ...frame, outcomeDigest: "bad" })).toBeUndefined();
	const pending = {
		t: "job.outcome",
		jobId: offer.jobId,
		seq: 1,
		outcome: { status: "failed", summary: "Stopped." },
		invoicePending: true,
	};
	expect(parseJobFrame(pending)).toEqual(pending);
	expect(featureOfJobFrame(parseJobFrame(pending)!)).toBe(JOB_INVOICE_FEATURE);
	expect(featureOfJobFrame(parseJobFrame({ ...pending, invoicePending: undefined })!)).toBe(JOBS_FEATURE);
	expect(parseJobFrame({ ...pending, invoicePending: false })).toBeUndefined();
	expect(parseJobFrame({ ...pending, outcome: { ...pending.outcome, usage: { totalTokens: 1 } } })).toBeUndefined();
});

it("retains an invoice until a capable peer receives and acknowledges it", () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-job-invoice-outbox-"));
	try {
		const store = new JobStore(directory);
		const host = new JobHost(store, "executor");
		const send = vi.fn(() => true);
		const old: LinkPeer = { machineId: "hub", name: "Hub", role: "hub", features: [JOBS_FEATURE], send };
		const capable: LinkPeer = { ...old, features: [JOBS_FEATURE, JOB_INVOICE_FEATURE] };
		store.admit({
			v: 1,
			jobId: offer.jobId,
			offer,
			offerDigest: digestOffer(offer),
			placerId: "hub",
			placerName: "Hub",
			state: "admitted",
			admittedAt: 1,
			deadlineAt: 60_001,
			seq: 0,
			ackedSeq: 0,
			outbox: [],
		});
		const outcome = { status: "failed", summary: "Stopped." } as const;
		const closed = store.appendOutbox(
			"hub",
			offer.jobId,
			(seq) => ({ t: "job.outcome", jobId: offer.jobId, seq, outcome }),
			"terminal",
			{ sessionId: "session", attemptId: "attempt", since: 2 },
		);
		const pending = closed!.pendingInvoice!;
		host.pump(old);
		expect(send).toHaveBeenCalledWith({ t: "job.outcome", jobId: offer.jobId, seq: 1, outcome });
		host.reset("hub");
		send.mockClear();
		host.pump(capable);
		expect(send).toHaveBeenCalledWith({
			t: "job.outcome",
			jobId: offer.jobId,
			seq: 1,
			outcome,
			invoicePending: true,
		});
		send.mockClear();
		host.ack(old, offer.jobId, 1);
		store.appendFinalInvoice("hub", offer.jobId, pending, { costUsd: 0.12, meteredCostUsd: 0 }, 3);
		host.pump(old);
		host.ack(old, offer.jobId, 2);
		expect(send).not.toHaveBeenCalled();
		expect(store.in.list()[0]?.outbox).toMatchObject([{ seq: 2, frame: { t: "job.invoice" } }]);
		host.reset("hub");
		host.pump(capable);
		expect(send).toHaveBeenCalledWith(expect.objectContaining({ t: "job.invoice", seq: 2 }));
		host.ack(capable, offer.jobId, 2);
		expect(store.in.list()[0]?.outbox).toEqual([]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it.each([{ totalTokens: 9 }, { costUsd: 0.1, meteredCostUsd: 0.1 }])(
	"does not replace a terminal receipt already recorded with the outcome (%j)",
	async (usage) => {
		const directory = mkdtempSync(join(tmpdir(), "pi-job-invoice-prior-"));
		const store = new JobStore(directory);
		const transport = new JobTransport({ agentDir: directory, selfId: "hub" });
		const send = vi.fn(() => true);
		const peer: LinkPeer = {
			machineId: "joiner",
			name: "Joiner",
			role: "joiner",
			features: [JOBS_FEATURE, JOB_INVOICE_FEATURE],
			send,
		};
		const outcome = { status: "failed" as const, summary: "Stopped.", usage };
		try {
			store.createPlaced({
				v: 1,
				jobId: offer.jobId,
				offer,
				offerDigest: digestOffer(offer),
				executorId: peer.machineId,
				executorName: peer.name,
				ownerSession: "owner",
				laneId: "remote-invoice-job",
				state: "terminal",
				createdAt: 1,
				deadlineAt: 60_001,
				lastSeq: 1,
				outcome,
				outcomeDigest: digestOutcome(outcome),
			});
			await Reflect.get(transport, "handle").call(transport, peer, {
				t: "job.invoice",
				jobId: offer.jobId,
				seq: 2,
				outcomeDigest: digestOutcome(outcome),
				usage: { costUsd: 0.1, meteredCostUsd: 0.1 },
			});
			expect(send).not.toHaveBeenCalled();
			expect(store.placedState(peer.machineId, offer.jobId)).toMatchObject({
				kind: "valid",
				record: { outcome, lastSeq: 1 },
			});
		} finally {
			transport.dispose();
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

it("persists one matching invoice before acknowledging and refuses gaps, conflicts and unnegotiated frames", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-job-invoice-"));
	const store = new JobStore(directory);
	const transport = new JobTransport({ agentDir: directory, selfId: "hub" });
	const send = vi.fn(() => true);
	const peer: LinkPeer = {
		machineId: "joiner",
		name: "Joiner",
		role: "joiner",
		features: [JOBS_FEATURE, JOB_INVOICE_FEATURE],
		send,
	};
	const outcome = { status: "failed", summary: "Stopped." } as const;
	const invoice = {
		t: "job.invoice",
		jobId: offer.jobId,
		seq: 2,
		outcomeDigest: digestOutcome(outcome),
		usage: { costUsd: 0.12, meteredCostUsd: 0 },
	} as const;
	const handle = (from: LinkPeer, frame: JobFrame) => Reflect.get(transport, "handle").call(transport, from, frame);
	try {
		store.createPlaced({
			v: 1,
			jobId: offer.jobId,
			offer,
			offerDigest: digestOffer(offer),
			executorId: peer.machineId,
			executorName: peer.name,
			ownerSession: "owner",
			laneId: "remote-invoice-job",
			state: "accepted",
			createdAt: 1,
			deadlineAt: 60_001,
			lastSeq: 0,
		});
		await handle(peer, invoice);
		expect(send).not.toHaveBeenCalled();
		await handle(
			{ ...peer, features: [JOBS_FEATURE] },
			{ t: "job.outcome", jobId: offer.jobId, seq: 1, outcome, invoicePending: true },
		);
		expect(send).not.toHaveBeenCalled();
		await handle(peer, { t: "job.outcome", jobId: offer.jobId, seq: 1, outcome });
		await handle(peer, { t: "job.outcome", jobId: offer.jobId, seq: 1, outcome, invoicePending: true });
		expect(store.placedState(peer.machineId, offer.jobId)).toMatchObject({
			kind: "valid",
			record: { outcome, awaitingInvoice: true },
		});
		store.updatePlaced(peer.machineId, offer.jobId, (record) => ({ ...record, appliedAt: 2 }));
		send.mockClear();
		await Reflect.get(transport, "resumePlaced").call(transport, peer, {
			jobId: offer.jobId,
			role: "executor",
			lastAckedSeq: 2,
		});
		expect(send).toHaveBeenCalledWith({ t: "job.ack", jobId: offer.jobId, seq: 1 });
		send.mockClear();
		await handle({ ...peer, features: [JOBS_FEATURE] }, invoice);
		await handle(peer, { ...invoice, seq: 3 });
		await handle(peer, { ...invoice, outcomeDigest: "b".repeat(64) });
		await handle({ ...peer, machineId: "other" }, invoice);
		expect(send).not.toHaveBeenCalled();
		await handle(peer, invoice);
		expect(store.placedState(peer.machineId, offer.jobId)).toMatchObject({
			kind: "valid",
			record: { outcome, finalInvoice: invoice.usage, lastSeq: 2 },
		});
		const after = store.placedState(peer.machineId, offer.jobId);
		expect(after.kind === "valid" && after.record.awaitingInvoice).toBeUndefined();
		expect(send).toHaveBeenCalledWith({ t: "job.ack", jobId: offer.jobId, seq: 2 });
		send.mockClear();
		await handle(peer, invoice);
		expect(send).toHaveBeenCalledOnce();
		send.mockClear();
		await handle(peer, { ...invoice, usage: { costUsd: 0.12, meteredCostUsd: 0.12 } });
		expect(send).not.toHaveBeenCalled();
		expect(store.placedState(peer.machineId, offer.jobId)).toMatchObject({
			kind: "valid",
			record: { finalInvoice: invoice.usage },
		});
	} finally {
		transport.dispose();
		rmSync(directory, { recursive: true, force: true });
	}
});
