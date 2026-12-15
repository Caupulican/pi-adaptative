import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
	digestOffer,
	digestOutcome,
	type JobOffer,
	MIN_JOB_DEADLINE_MS,
	placedJobReference,
} from "../src/core/remote/job-protocol.ts";
import { recordFileName } from "../src/core/remote/job-record-name.ts";
import { type ExecutorJobRecord, JobStore, placedJobFinished, remoteRecordName } from "../src/core/remote/job-store.ts";

const offer: JobOffer = {
	v: 1,
	jobId: "invoice",
	kind: "task",
	label: "Read",
	instructions: "Inspect",
	envelope: { writes: false },
	deadlineMs: MIN_JOB_DEADLINE_MS,
	hops: ["owner"],
};
const outcome = { status: "succeeded", summary: "Done" } as const;
const usage = { costUsd: 2, meteredCostUsd: 1, totalTokens: 20 };
const week = 7 * 24 * 60 * 60_000;

it("keeps the pending executor evidence, binds one late invoice to the terminal, and retains it from the pending time", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-invoice-store-"));
	try {
		const store = new JobStore(dir);
		const record: ExecutorJobRecord = {
			v: 1,
			jobId: offer.jobId,
			offer,
			offerDigest: digestOffer(offer),
			deadlineAt: 1 + offer.deadlineMs,
			placerId: "owner",
			placerName: "Owner",
			state: "running",
			admittedAt: 1,
			seq: 0,
			ackedSeq: 0,
			outbox: [],
		};
		store.admit(record);
		const closed = store.appendOutbox(
			"owner",
			offer.jobId,
			(seq) => ({ t: "job.outcome", jobId: offer.jobId, seq, outcome }),
			"terminal",
			{ sessionId: "session", attemptId: "attempt", since: 100 },
		);
		const pending = closed!.pendingInvoice!;
		expect(pending.outcomeDigest).toBe(digestOutcome(outcome));
		expect(placedJobFinished(dir, placedJobReference("owner", offer.jobId))).toBe(false);
		store.updateExecuted("owner", offer.jobId, (current) => ({ ...current, outbox: [], ackedSeq: 1 }));
		const ack = vi.fn();
		store.prune(100 + 2 * week, ack);
		expect(store.in.read(remoteRecordName("owner", offer.jobId))?.pendingInvoice).toEqual(pending);
		expect(
			store.appendFinalInvoice("owner", offer.jobId, { ...pending, attemptId: "other" }, usage, 100 + 2 * week)
				?.pendingInvoice,
		).toEqual(pending);
		const invoiced = store.appendFinalInvoice("owner", offer.jobId, pending, usage, 100 + 2 * week)!;
		expect(invoiced.outbox).toEqual([
			{
				seq: 2,
				frame: { t: "job.invoice", jobId: offer.jobId, seq: 2, outcomeDigest: pending.outcomeDigest, usage },
			},
		]);
		expect(invoiced.pendingInvoice).toBeUndefined();
		expect(store.appendFinalInvoice("owner", offer.jobId, pending, usage, 100 + 2 * week)?.outbox).toEqual(
			invoiced.outbox,
		);
		store.updateExecuted("owner", offer.jobId, (current) => ({ ...current, outbox: [], ackedSeq: 2 }));
		store.prune(100 + 3 * week, ack);
		expect(store.in.read(remoteRecordName("owner", offer.jobId))).toBeDefined();
		store.prune(101 + 3 * week, ack);
		expect(store.in.read(remoteRecordName("owner", offer.jobId))).toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("retains an unapplied late invoice and fails closed for damaged or partial invoice records", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-invoice-owner-"));
	try {
		const store = new JobStore(dir);
		store.createPlaced({
			v: 1,
			jobId: offer.jobId,
			offer,
			offerDigest: digestOffer(offer),
			deadlineAt: 1 + offer.deadlineMs,
			executorId: "peer",
			executorName: "Peer",
			ownerSession: "session",
			laneId: "lane",
			state: "ended",
			createdAt: 1,
			lastSeq: 1,
			outcome,
			outcomeDigest: digestOutcome(outcome),
			appliedAt: 2,
		});
		const record = store.updatePlaced("peer", offer.jobId, (current) => ({
			...current,
			finalInvoice: usage,
			lastSeq: 2,
		}))!;
		expect(record.v).toBe(2);
		expect(store.hasUnappliedTerminal("session")).toBe(true);
		store.prune(week + 100, vi.fn());
		expect(store.placedState("peer", offer.jobId).kind).toBe("valid");
		const path = join(store.out.dir, recordFileName(remoteRecordName("peer", offer.jobId)));
		for (const damage of [
			{ finalInvoice: { costUsd: 2 } },
			{ finalInvoice: { ...usage, meteredCostUsd: 3 } },
			{ outcome: { ...outcome, usage: { totalTokens: 2 } } },
			{ outcomeDigest: "0".repeat(64) },
			{ invoiceAppliedAt: -1 },
		]) {
			writeFileSync(path, JSON.stringify({ ...record, ...damage }));
			expect(store.placedState("peer", offer.jobId).kind).toBe("unreadable");
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rejects invoice identity rollback and damaged outbox evidence while allowing acknowledgements", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-invoice-invariants-"));
	try {
		const store = new JobStore(dir);
		const name = remoteRecordName("owner", offer.jobId);
		store.admit({
			v: 2,
			invoiceSource: { sessionId: "session", attemptId: "attempt" },
			jobId: offer.jobId,
			offer,
			offerDigest: digestOffer(offer),
			deadlineAt: 1 + offer.deadlineMs,
			placerId: "owner",
			placerName: "Owner",
			state: "running",
			admittedAt: 1,
			seq: 0,
			ackedSeq: 0,
			outbox: [],
		});
		const closed = store.appendOutbox(
			"owner",
			offer.jobId,
			(seq) => ({ t: "job.outcome", jobId: offer.jobId, seq, outcome }),
			"terminal",
			{ sessionId: "session", attemptId: "attempt", since: 100 },
		)!;
		const pending = closed.pendingInvoice!;
		expect(() => store.updateExecuted("owner", offer.jobId, (current) => ({ ...current, v: 1 }))).toThrow();
		expect(() =>
			store.updateExecuted("owner", offer.jobId, (current) => ({
				...current,
				invoiceSource: { sessionId: "other", attemptId: "attempt" },
			})),
		).toThrow();
		expect(() =>
			store.updateExecuted("owner", offer.jobId, (current) => ({ ...current, pendingInvoice: undefined })),
		).toThrow();
		expect(() => store.updateExecuted("owner", offer.jobId, (current) => ({ ...current, outbox: [] }))).toThrow();
		const invoiced = store.appendFinalInvoice("owner", offer.jobId, pending, usage, 100 + 2 * week)!;
		expect(() =>
			store.updateExecuted("owner", offer.jobId, (current) => ({ ...current, invoiceRetainSince: undefined })),
		).toThrow();
		expect(() => store.updateExecuted("owner", offer.jobId, (current) => ({ ...current, outbox: [] }))).toThrow();
		const path = join(store.in.dir, recordFileName(name));
		const invoice = invoiced.outbox[1]!;
		for (const frame of [
			{ ...invoice.frame, jobId: "other" },
			{ ...invoice.frame, seq: 99 },
			{ ...invoice.frame, outcomeDigest: "0".repeat(64) },
		]) {
			writeFileSync(path, JSON.stringify({ ...invoiced, outbox: [invoiced.outbox[0], { ...invoice, frame }] }));
			expect(store.in.inspect(name).kind).toBe("unreadable");
		}
		writeFileSync(
			path,
			JSON.stringify({
				...invoiced,
				outbox: [
					{
						...invoiced.outbox[0],
						frame: { ...invoiced.outbox[0]!.frame, outcome: { ...outcome, usage: { totalTokens: 1 } } },
					},
					invoice,
				],
			}),
		);
		expect(store.in.inspect(name).kind).toBe("unreadable");
		writeFileSync(path, JSON.stringify(invoiced));
		expect(
			store.updateExecuted("owner", offer.jobId, (current) => ({ ...current, ackedSeq: current.seq, outbox: [] }))
				?.outbox,
		).toEqual([]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("retains explicit invoice obligations but not unrelated unpaid jobs", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-invoice-awaiting-"));
	try {
		const store = new JobStore(dir);
		store.createPlaced({
			v: 1,
			jobId: offer.jobId,
			offer,
			offerDigest: digestOffer(offer),
			deadlineAt: 1000,
			executorId: "peer",
			executorName: "Peer",
			ownerSession: "session",
			laneId: "lane",
			state: "ended",
			createdAt: 1,
			outcome,
			outcomeDigest: digestOutcome(outcome),
			lastSeq: 1,
			appliedAt: 2,
			ending: "owner_cancelled",
		});
		store.createPlaced({
			v: 1,
			jobId: offer.jobId,
			offer,
			offerDigest: digestOffer(offer),
			deadlineAt: 1000,
			executorId: "unrelated",
			executorName: "Other",
			ownerSession: "session",
			laneId: "other",
			state: "ended",
			createdAt: 1,
			outcome,
			outcomeDigest: digestOutcome(outcome),
			lastSeq: 1,
			appliedAt: 2,
			ending: "owner_cancelled",
		});
		const waiting = store.updatePlaced("peer", offer.jobId, (current) => ({ ...current, awaitingInvoice: true }))!;
		expect(waiting.v).toBe(2);
		expect(() =>
			store.updatePlaced("peer", offer.jobId, (current) => ({ ...current, awaitingInvoice: undefined })),
		).toThrow();
		expect(() =>
			store.updatePlaced("peer", offer.jobId, (current) => ({
				...current,
				outcome: { ...outcome, summary: "changed" },
			})),
		).toThrow();
		store.prune(100 + 2 * week, vi.fn());
		expect(store.placedState("unrelated", offer.jobId).kind).toBe("absent");
		expect(store.placedState("peer", offer.jobId).kind).toBe("valid");
		store.updatePlaced("peer", offer.jobId, (current) => ({
			...current,
			awaitingInvoice: undefined,
			finalInvoice: usage,
		}));
		store.prune(100 + 3 * week, vi.fn());
		expect(store.placedState("peer", offer.jobId).kind).toBe("valid");
		store.updatePlaced("peer", offer.jobId, (current) => ({ ...current, invoiceAppliedAt: 100 + 3 * week }));
		store.prune(100 + 4 * week, vi.fn());
		expect(store.placedState("peer", offer.jobId).kind).toBe("valid");
		store.prune(101 + 4 * week, vi.fn());
		expect(store.placedState("peer", offer.jobId).kind).toBe("absent");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
