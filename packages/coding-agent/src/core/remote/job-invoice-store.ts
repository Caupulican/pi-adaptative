/** Validation and immutable transitions for a linked job's single late invoice. */
import { isDeepStrictEqual } from "node:util";
import { isNonNegativeSafeInteger, isPlainRecord, isSha256Hex } from "../util/value-guards.ts";
import { digestOutcome } from "./job-protocol.ts";
import type { ExecutorJobRecord, JobInvoiceSource, OutboxEntry, PendingJobInvoice } from "./job-store.ts";

export function parseInvoiceSource(value: unknown): JobInvoiceSource | undefined {
	if (
		!isPlainRecord(value) ||
		typeof value.sessionId !== "string" ||
		value.sessionId.length === 0 ||
		typeof value.attemptId !== "string" ||
		value.attemptId.length === 0 ||
		value.sessionId.length > 512 ||
		value.attemptId.length > 512
	)
		return undefined;
	return { sessionId: value.sessionId, attemptId: value.attemptId };
}

export function parsePendingInvoice(value: unknown): PendingJobInvoice | undefined {
	const source = parseInvoiceSource(value);
	if (!source || !isPlainRecord(value) || !isSha256Hex(value.outcomeDigest) || !isNonNegativeSafeInteger(value.since))
		return undefined;
	return { ...source, outcomeDigest: value.outcomeDigest, since: value.since };
}

export function sameInvoiceSource(a: JobInvoiceSource, b: JobInvoiceSource): boolean {
	return a.sessionId === b.sessionId && a.attemptId === b.attemptId;
}

/** The invoice, if still in the outbox, names the exact cost-free outcome and valid frame ordering. */
export function validInvoiceOutbox(
	jobId: string,
	seq: number,
	acked: number,
	entries: readonly OutboxEntry[],
): boolean {
	if (acked > seq) return false;
	let previous = acked;
	let outcome: Extract<OutboxEntry["frame"], { t: "job.outcome" }> | undefined;
	let invoice: Extract<OutboxEntry["frame"], { t: "job.invoice" }> | undefined;
	for (const entry of entries) {
		if (entry.seq <= previous || entry.seq > seq || entry.frame.seq !== entry.seq || entry.frame.jobId !== jobId)
			return false;
		previous = entry.seq;
		if (entry.frame.t === "job.outcome") outcome = entry.frame;
		if (entry.frame.t === "job.invoice") invoice = entry.frame;
	}
	return (
		!invoice ||
		!outcome ||
		(outcome.seq < invoice.seq &&
			outcome.outcome.usage === undefined &&
			digestOutcome(outcome.outcome) === invoice.outcomeDigest)
	);
}

/** Generic writes cannot change an existing invoice's identity or undo its pending or settled state. */
export function validInvoiceTransition(current: ExecutorJobRecord, next: ExecutorJobRecord, settling = false): boolean {
	if (!current.pendingInvoice && next.pendingInvoice && current.state === "terminal") return false;
	if (!current.invoiceSource && next.invoiceSource && current.state === "terminal") return false;
	if (!settling && current.invoiceRetainSince === undefined && next.invoiceRetainSince !== undefined) return false;
	if (current.v !== 2) return !next.outbox.some((entry) => entry.frame.t === "job.invoice");
	if (
		next.v !== 2 ||
		next.seq < current.seq ||
		next.ackedSeq < current.ackedSeq ||
		(current.invoiceSource && (!next.invoiceSource || !sameInvoiceSource(current.invoiceSource, next.invoiceSource)))
	)
		return false;
	if (current.pendingInvoice && !isDeepStrictEqual(current.pendingInvoice, next.pendingInvoice)) {
		if (!settling || next.pendingInvoice || next.invoiceRetainSince === undefined) return false;
	}
	if (current.invoiceRetainSince !== undefined && current.invoiceRetainSince !== next.invoiceRetainSince) return false;
	if (current.pendingInvoice || current.invoiceRetainSince !== undefined) {
		const outcome = current.outbox.find((entry) => entry.frame.t === "job.outcome");
		const retained = next.outbox.find((entry) => entry.frame.t === "job.outcome");
		if (outcome && (retained ? !isDeepStrictEqual(outcome, retained) : next.ackedSeq < outcome.seq)) return false;
	}
	const before = current.outbox.find((entry) => entry.frame.t === "job.invoice");
	const after = next.outbox.find((entry) => entry.frame.t === "job.invoice");
	if (before && (after ? !isDeepStrictEqual(before, after) : next.ackedSeq < before.seq)) return false;
	return !after || !!before || settling;
}
