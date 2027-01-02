import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type SessionSemanticUsageDelivery, sessionSemanticUsageOf } from "../src/core/cost/semantic-usage-delivery.ts";
import {
	acknowledgeSummarySpend,
	cancelUndispatchedSummarySpend,
	classifyJournalFailure,
	type JournalDocument,
	journalSlotOf,
	readJournal,
	readSummarySpendReceipt,
	recordRetiredSummaryIdLocked,
	requestSummarySpendRecovery,
	retainRecordChange,
	updateJournal,
} from "../src/core/cost/semantic-usage-journal.ts";
import type { SemanticUsageLedgerIdentity } from "../src/core/cost/session-ledger-port.ts";
import { SEMANTIC_USAGE_CUSTOM_TYPE, semanticUsageReportOf } from "../src/core/cost/usage-records.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import type { TypeSafeUsageReceipt } from "../src/core/review/system-one-review-port.ts";
import { parseTypeSafeUsageReceipt } from "../src/core/review/typesafe-usage-receipt-codec.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { waitForCondition } from "./fixtures/wait-for-condition.ts";

const usage = {
	input: 10,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 15,
	cost: { input: 0.1, output: 0.15, cacheRead: 0, cacheWrite: 0, total: 0.25 },
};

function fixture() {
	const directory = mkdtempSync(join(tmpdir(), "pi-summary-outbox-"));
	const agentDir = join(directory, "agent"),
		sessionDir = join(directory, "sessions");
	const manager = SessionManager.create(directory, ownerSessionStorageRoots(agentDir), sessionDir);
	manager.appendMessage({ role: "user", content: "Summarize history.", timestamp: 1 });
	manager.flushBufferedEntries();
	const delivery = sessionSemanticUsageOf(manager, { now: () => 1, setTimeout: () => 1, clearTimeout: () => {} });
	const identity: SemanticUsageLedgerIdentity = delivery.summarySpendIdentity();
	const receipt: TypeSafeUsageReceipt = {
		receiptId: "summary:receipt-1",
		provider: "test-provider",
		model: "test-model",
		attempt: 1,
		route: "history_summary",
		origin: { sessionId: identity.sessionId, operationId: "summary:receipt-1" },
		usage,
		costStatus: "catalog_priced",
		priceKnown: true,
		summaryAccounting: { observedAtMs: 1234 },
	};
	return { directory, manager, delivery, identity, receipt };
}

function seedReceipt(identity: SemanticUsageLedgerIdentity, receipt: TypeSafeUsageReceipt): void {
	const slot = journalSlotOf(identity);
	if (!slot) throw new Error("fixture identity has no journal slot");
	const now = new Date().toISOString();
	updateJournal(slot, (current) => {
		const base: JournalDocument = current ?? {
			version: 1,
			kind: "semantic-usage-pending",
			sessionId: slot.sessionId,
			sessionFile: slot.sessionFile,
			headerTimestamp: slot.headerTimestamp,
			updatedAt: now,
			records: [],
			conflicts: [],
			droppedConflicts: 0,
		};
		return {
			...base,
			records: [
				...base.records,
				{ reportId: receipt.receiptId, payload: receipt, createdAt: now, summarySpendPending: true },
			],
		};
	});
}

function recordReceipt(delivery: SessionSemanticUsageDelivery, receipt: TypeSafeUsageReceipt) {
	const lease = delivery.beginMaintenance("history_summary", 1, receipt.origin);
	try {
		return lease.record(receipt);
	} finally {
		lease.release();
	}
}

describe("semantic summary receipt outbox", () => {
	it("keeps unavailable usage paths in place and distinguishes malformed data from absence", () => {
		const state = fixture();
		try {
			const slot = journalSlotOf(state.identity)!;
			expect(readJournal(slot)).toBeUndefined();
			const change = vi.fn(() => undefined);
			const proof = `${slot.path}.retired`;
			for (const [path, read] of [
				[slot.path, () => updateJournal(slot, change)],
				[proof, () => recordRetiredSummaryIdLocked(slot, "held")],
			] as const) {
				mkdirSync(path);
				try {
					read();
					throw new Error("expected unavailable path");
				} catch (error) {
					expect(classifyJournalFailure(error)).toMatchObject({
						reason: "storage_refused",
						cause: expect.stringContaining("read failed"),
					});
				}
				rmSync(path, { recursive: true });
			}
			expect(change).not.toHaveBeenCalled();
			writeFileSync(slot.path, "null");
			expect(() => readJournal(slot)).toThrow("does not match its schema");
			const oversized = "x".repeat(512 * 1024 + 1);
			writeFileSync(proof, oversized);
			recordRetiredSummaryIdLocked(slot, "held");
			expect(readFileSync(`${proof}.corrupt.1`, "utf8")).toBe(oversized);
			expect(JSON.parse(readFileSync(proof, "utf8")).ids).toEqual(["held"]);
		} finally {
			state.delivery.dispose();
			rmSync(state.directory, { recursive: true, force: true });
		}
	});

	it("preserves an exact observation time only for history-summary receipts", () => {
		const valid = parseTypeSafeUsageReceipt({ ...fixtureReceipt(), summaryAccounting: { observedAtMs: 0 } });
		expect(valid?.summaryAccounting).toEqual({ observedAtMs: 0 });
		expect(
			parseTypeSafeUsageReceipt({
				...fixtureReceipt(),
				route: "compaction",
				summaryAccounting: { observedAtMs: 1 },
			}),
		).toBeUndefined();
		expect(
			parseTypeSafeUsageReceipt({
				...fixtureReceipt(),
				summaryAccounting: { observedAtMs: Number.MAX_SAFE_INTEGER + 1 },
			}),
		).toBeUndefined();
	});

	it("holds a catalog-labelled receipt when the dispatched price was not proven", () => {
		const state = fixture();
		try {
			const { priceKnown: _priceKnown, ...unproven } = state.receipt;
			seedReceipt(state.identity, unproven);
			expect(readSummarySpendReceipt(state.identity, unproven.receiptId)).toEqual({
				kind: "unknown",
				reason: "summary_price_unavailable",
			});
			expect(() => acknowledgeSummarySpend(state.identity, unproven.receiptId)).toThrow();
			expect(readSummarySpendReceipt(state.identity, unproven.receiptId).kind).toBe("unknown");
		} finally {
			state.delivery.dispose();
			rmSync(state.directory, { recursive: true, force: true });
		}
	});

	it("keeps the receipt until canonical and spend acknowledgments arrive, in either order", () => {
		const first = fixture();
		try {
			seedReceipt(first.identity, first.receipt);
			expect(() => cancelUndispatchedSummarySpend(first.identity, first.receipt.receiptId)).toThrow();
			expect(readSummarySpendReceipt(first.identity, first.receipt.receiptId)).toMatchObject({
				kind: "known",
				costUsd: 0.25,
				observedAtMs: 1234,
				summarySpendPending: true,
			});
			acknowledgeSummarySpend(first.identity, first.receipt.receiptId);
			expect(readSummarySpendReceipt(first.identity, first.receipt.receiptId)).toMatchObject({
				kind: "known",
				summarySpendPending: false,
			});
			expect(recordReceipt(first.delivery, first.receipt).kind).toBe("physically_recorded");
			expect(readSummarySpendReceipt(first.identity, first.receipt.receiptId).kind).toBe("missing");
		} finally {
			first.delivery.dispose();
			rmSync(first.directory, { recursive: true, force: true });
		}

		const second = fixture();
		try {
			expect(recordReceipt(second.delivery, second.receipt).kind).toBe("physically_recorded");
			expect(readSummarySpendReceipt(second.identity, second.receipt.receiptId)).toMatchObject({
				kind: "known",
				summarySpendPending: true,
			});
			acknowledgeSummarySpend(second.identity, second.receipt.receiptId);
			expect(readSummarySpendReceipt(second.identity, second.receipt.receiptId).kind).toBe("missing");
			// A stale duplicate after both proofs cannot recreate the acknowledged outbox record.
			expect(recordReceipt(second.delivery, second.receipt).kind).toBe("physically_recorded");
			expect(readSummarySpendReceipt(second.identity, second.receipt.receiptId).kind).toBe("missing");
		} finally {
			second.delivery.dispose();
			rmSync(second.directory, { recursive: true, force: true });
		}
	});

	it("distinguishes unresolved from missing and leaves malformed evidence untouched", () => {
		const state = fixture();
		try {
			const requestId = "summary:unresolved";
			const slot = journalSlotOf(state.identity)!;
			const now = new Date().toISOString();
			updateJournal(slot, (current) => ({
				...(current ?? {
					version: 1,
					kind: "semantic-usage-pending",
					sessionId: slot.sessionId,
					sessionFile: slot.sessionFile,
					headerTimestamp: slot.headerTimestamp,
					updatedAt: now,
					records: [],
					conflicts: [],
					droppedConflicts: 0,
				}),
				unresolved: [
					{
						requestId,
						provider: "test-provider",
						model: "test-model",
						route: "history_summary",
						origin: { sessionId: state.identity.sessionId, operationId: requestId },
						startedAt: now,
						summarySpendPending: true,
					},
				],
			}));
			expect(readSummarySpendReceipt(state.identity, requestId).kind).toBe("unresolved");
			expect(readSummarySpendReceipt(state.identity, "summary:missing").kind).toBe("missing");
			cancelUndispatchedSummarySpend(state.identity, requestId);
			cancelUndispatchedSummarySpend(state.identity, requestId);
			expect(readSummarySpendReceipt(state.identity, requestId).kind).toBe("missing");
			writeFileSync(slot.path, "{invalid journal", "utf8");
			expect(readSummarySpendReceipt(state.identity, requestId)).toMatchObject({ kind: "unknown" });
			expect(readFileSync(slot.path, "utf8")).toBe("{invalid journal");
		} finally {
			state.delivery.dispose();
			rmSync(state.directory, { recursive: true, force: true });
		}
	});

	it("recovers a pinned canonical summary without reopening its original session", async () => {
		const state = fixture();
		try {
			const slot = journalSlotOf(state.identity)!;
			const now = new Date().toISOString();
			updateJournal(slot, () => ({
				version: 1,
				kind: "semantic-usage-pending",
				sessionId: slot.sessionId,
				sessionFile: slot.sessionFile,
				headerTimestamp: slot.headerTimestamp,
				updatedAt: now,
				records: [],
				conflicts: [],
				droppedConflicts: 0,
				unresolved: [
					{
						requestId: state.receipt.receiptId,
						provider: state.receipt.provider,
						model: state.receipt.model,
						route: "history_summary",
						origin: state.receipt.origin!,
						startedAt: now,
						summarySpendPending: true,
					},
				],
			}));
			state.manager.appendCustomEntry(SEMANTIC_USAGE_CUSTOM_TYPE, semanticUsageReportOf(state.receipt));
			state.manager.flushBufferedEntries();
			state.delivery.dispose();
			requestSummarySpendRecovery(state.identity, state.receipt.receiptId);
			await waitForCondition(
				"pinned canonical summary recovered from disk",
				() => readSummarySpendReceipt(state.identity, state.receipt.receiptId).kind === "known",
			);
			expect(readSummarySpendReceipt(state.identity, state.receipt.receiptId)).toMatchObject({
				kind: "known",
				costUsd: 0.25,
				observedAtMs: 1234,
				summarySpendPending: true,
			});
			const recovered = readJournal(slot)!;
			expect(recovered.unresolved).toBeUndefined();
			expect(recovered.records).toMatchObject([
				{ reportId: state.receipt.receiptId, summarySpendPending: true, canonicalConfirmed: true },
			]);
			acknowledgeSummarySpend(state.identity, state.receipt.receiptId);
			expect(readSummarySpendReceipt(state.identity, state.receipt.receiptId).kind).toBe("missing");
		} finally {
			state.delivery.dispose();
			rmSync(state.directory, { recursive: true, force: true });
		}
	});

	it.each(["pending", "acknowledged", "conflict", "duplicate callback"] as const)(
		"reconciles live canonical replay with a %s receipt",
		async (state) => {
			const h = fixture();
			const lease = h.delivery.beginMaintenance("history_summary", 1, h.receipt.origin);
			try {
				const slot = journalSlotOf(h.identity)!;
				const createdAt = new Date().toISOString();
				lease.beginRequest({
					requestId: h.receipt.receiptId,
					route: "history_summary",
					provider: h.receipt.provider,
					model: h.receipt.model,
					origin: h.receipt.origin!,
					startedAt: createdAt,
					summarySpendPending: true,
				});
				h.manager.appendCustomEntry(SEMANTIC_USAGE_CUSTOM_TYPE, semanticUsageReportOf(h.receipt));
				if (state === "conflict") {
					h.manager.appendCustomEntry(
						SEMANTIC_USAGE_CUSTOM_TYPE,
						semanticUsageReportOf({ ...h.receipt, attempt: 2 }),
					);
				}
				h.manager.flushBufferedEntries();
				if (state === "duplicate callback") {
					// Physical settlement sees the persisted row before delivery's scheduled replay.
					expect(lease.record(h.receipt).kind).toBe("physically_recorded");
					expect(readSummarySpendReceipt(h.identity, h.receipt.receiptId).kind).toBe("known");
				}
				if (state === "acknowledged") {
					// Another owner recovers and acknowledges this receipt before the live owner's queued reconcile.
					updateJournal(
						slot,
						retainRecordChange(
							slot,
							{
								reportId: h.receipt.receiptId,
								payload: h.receipt,
								createdAt,
								summarySpendPending: true,
								canonicalConfirmed: true,
							},
							{},
						),
					);
					acknowledgeSummarySpend(h.identity, h.receipt.receiptId);
				}
				await Promise.resolve();
				const kind = state === "conflict" ? "unresolved" : state === "acknowledged" ? "missing" : "known";
				expect(readSummarySpendReceipt(h.identity, h.receipt.receiptId).kind).toBe(kind);
				expect(h.delivery.snapshot().unresolved).toBe(state === "conflict" ? 1 : 0);
			} finally {
				lease.release();
				h.delivery.dispose();
				rmSync(h.directory, { recursive: true, force: true });
			}
		},
	);

	it("merges replayed canonical proof without restoring an acknowledged spend", () => {
		const state = fixture();
		try {
			seedReceipt(state.identity, state.receipt);
			acknowledgeSummarySpend(state.identity, state.receipt.receiptId);
			const slot = journalSlotOf(state.identity)!;
			updateJournal(
				slot,
				retainRecordChange(
					slot,
					{
						reportId: state.receipt.receiptId,
						payload: state.receipt,
						createdAt: new Date().toISOString(),
						summarySpendPending: true,
						canonicalConfirmed: true,
					},
					{},
				),
			);
			expect(readSummarySpendReceipt(state.identity, state.receipt.receiptId).kind).toBe("missing");
		} finally {
			state.delivery.dispose();
			rmSync(state.directory, { recursive: true, force: true });
		}
	});
});

function fixtureReceipt() {
	return {
		receiptId: "summary:codec",
		provider: "test-provider",
		model: "test-model",
		attempt: 1,
		route: "history_summary",
		origin: { sessionId: "session-id", operationId: "summary:codec" },
		usage,
		costStatus: "catalog_priced",
	};
}

it.each([false, true])("settles exactly one reserved late receipt (journal unavailable %s)", (unavailable) => {
	const { directory, delivery, identity, receipt: summary } = fixture();
	try {
		const receipt = { ...summary, route: undefined, summaryAccounting: undefined };
		const lease = delivery.begin(undefined, receipt.origin);
		const reservation = {
			requestId: receipt.receiptId,
			provider: receipt.provider,
			model: receipt.model,
			origin: receipt.origin!,
			startedAt: new Date().toISOString(),
		};
		if (unavailable) {
			const slot = journalSlotOf(identity)!;
			mkdirSync(slot.path);
			expect(() => lease.beginRequest!(reservation)).toThrow();
			lease.beginRequest!(reservation, "dispatched");
			rmSync(slot.path, { recursive: true });
		} else lease.beginRequest!(reservation);
		lease.release();
		expect(lease.record({ ...receipt, receiptId: "wrong" })).toMatchObject({ kind: "unretained" });
		expect(delivery.snapshot().unresolved).toBe(1);
		expect(lease.record(receipt)).toMatchObject({ kind: "physically_recorded" });
		expect(delivery.snapshot().unresolved).toBe(0);
		expect(lease.record(receipt)).toMatchObject({ kind: "unretained" });
	} finally {
		delivery.dispose();
		rmSync(directory, { recursive: true, force: true });
	}
});

function releasePendingReview(state: Pick<ReturnType<typeof fixture>, "delivery" | "receipt">) {
	const { receipt: summary, delivery } = state;
	const receipt = { ...summary, route: undefined, summaryAccounting: undefined };
	const lease = delivery.begin(undefined, { ...receipt.origin!, goalId: undefined });
	const reservation = {
		requestId: receipt.receiptId,
		provider: receipt.provider,
		model: receipt.model,
		origin: receipt.origin!,
		startedAt: new Date().toISOString(),
	};
	lease.beginRequest!(reservation);
	lease.release();
	delivery.dispose();
	return { lease, receipt, reservation };
}

it.each([false, true])("keeps a late in-memory receipt on its original manager identity (changed %s)", (changed) => {
	const directory = mkdtempSync(join(tmpdir(), "pi-late-usage-"));
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(directory), directory);
	let delivery = sessionSemanticUsageOf(manager);
	try {
		const { lease, receipt } = releasePendingReview({
			delivery,
			receipt: {
				...fixtureReceipt(),
				route: undefined,
				costStatus: "catalog_priced",
				origin: { sessionId: manager.getSessionId(), operationId: "summary:codec" },
			},
		});
		if (changed) manager.newSession();
		delivery = sessionSemanticUsageOf(manager);
		expect(lease.record(receipt).kind).toBe(changed ? "unretained" : "physically_recorded");
		expect(delivery.hasUsageReceipt(receipt.receiptId)).toBe(!changed);
	} finally {
		delivery.dispose();
		rmSync(directory, { recursive: true, force: true });
	}
});

it.each(["same manager", "reopened file", "discarded candidate"])(
	"delivers the original lease's late charge into the live replacement (%s)",
	(order) => {
		const state = fixture();
		const { directory, identity } = state;
		const roots = ownerSessionStorageRoots(join(directory, "agent"));
		let replacement = state.delivery;
		try {
			const { lease, receipt } = releasePendingReview(state);
			const manager = order === "same manager" ? state.manager : SessionManager.open(identity.sessionFile!, roots);
			replacement = sessionSemanticUsageOf(manager);
			if (order === "discarded candidate")
				sessionSemanticUsageOf(SessionManager.open(identity.sessionFile!, roots)).dispose();
			expect(replacement.snapshot().unresolved).toBe(1);
			const changed = vi.fn();
			replacement.subscribeSpending(changed);
			expect(lease.record(receipt)).toMatchObject({ kind: "physically_recorded" });
			expect(changed).toHaveBeenCalled();
			expect(replacement.snapshot().unresolved).toBe(0);
			expect(replacement.spending("summary:", receipt.receiptId)).toEqual({
				totalUsd: 0.25,
				operationUsd: 0.25,
				unresolved: false,
			});
			expect(lease.record(receipt)).toMatchObject({ kind: "unretained" });
			expect(
				manager
					.getEntries()
					.filter((entry) => entry.type === "custom" && entry.customType === SEMANTIC_USAGE_CUSTOM_TYPE),
			).toHaveLength(1);
		} finally {
			replacement.dispose();
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

it("keeps the original journal when another file has the same session and pending request IDs", () => {
	const state = fixture();
	const roots = ownerSessionStorageRoots(join(state.directory, "agent"));
	let foreign = state.delivery;
	try {
		const { lease, receipt, reservation } = releasePendingReview(state);
		const otherFile = join(state.directory, "sessions", "other.jsonl");
		copyFileSync(state.identity.sessionFile!, otherFile);
		foreign = sessionSemanticUsageOf(SessionManager.open(otherFile, roots));
		const other = foreign.begin(undefined, receipt.origin);
		other.beginRequest!(reservation);
		other.release();
		expect(lease.record(receipt)).toMatchObject({ kind: "durably_pending" });
		expect(foreign.snapshot().unresolved).toBe(1);
		expect(foreign.spending("summary:", receipt.receiptId)).toEqual({
			totalUsd: 0,
			operationUsd: 0,
			unresolved: true,
		});
		expect(readJournal(journalSlotOf(state.identity)!)?.records).toMatchObject([{ reportId: receipt.receiptId }]);
	} finally {
		foreign.dispose();
		rmSync(state.directory, { recursive: true, force: true });
	}
});

it("exposes unresolved dispatched usage across owner recovery and clears it on a measured free receipt", () => {
	const state = fixture();
	let delivery = state.delivery;
	try {
		const receipt = { ...state.receipt, route: "proactivity" as const, summaryAccounting: undefined };
		const lease = delivery.beginMaintenance("proactivity", 1, receipt.origin);
		const before = delivery.pendingProjection().revision;
		lease.beginRequest({
			requestId: receipt.receiptId,
			provider: receipt.provider,
			model: receipt.model,
			route: "proactivity",
			origin: receipt.origin!,
			startedAt: new Date().toISOString(),
		});
		lease.release();
		expect(delivery.pendingProjection()).toMatchObject({ unresolved: 1 });
		expect(delivery.pendingProjection().revision).toBeGreaterThan(before);
		delivery.dispose();
		delivery = sessionSemanticUsageOf(state.manager);
		expect(delivery.pendingProjection()).toMatchObject({ unresolved: 1 });
		const free = { ...usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
		const completion = delivery.beginMaintenance("proactivity", 1, receipt.origin);
		expect(completion.record({ ...receipt, usage: free })).toMatchObject({ kind: "physically_recorded" });
		completion.release();
		expect(delivery.pendingProjection().unresolved).toBeUndefined();
		expect(delivery.snapshot().unresolved).toBe(0);
		const cancelled = delivery.beginMaintenance("proactivity", 1, receipt.origin);
		cancelled.beginRequest({
			requestId: "never-dispatched",
			provider: receipt.provider,
			model: receipt.model,
			route: "proactivity",
			origin: receipt.origin!,
			startedAt: new Date().toISOString(),
		});
		cancelled.cancelUndispatchedRequest("never-dispatched");
		cancelled.release();
		expect(delivery.pendingProjection().unresolved).toBeUndefined();
	} finally {
		delivery.dispose();
		rmSync(state.directory, { recursive: true, force: true });
	}
});

it.each(["corrupt", "unreadable"])(
	"projects incomplete accounting when the usage journal is %s without inventing a count",
	(kind) => {
		const state = fixture();
		let delivery = state.delivery;
		try {
			const slot = journalSlotOf(state.identity)!;
			delivery.dispose();
			if (kind === "corrupt") writeFileSync(slot.path, "{invalid");
			else mkdirSync(slot.path);
			delivery = sessionSemanticUsageOf(state.manager);
			expect(delivery.pendingProjection()).toMatchObject({ uncertain: true });
			expect(delivery.pendingProjection().unresolved).toBeUndefined();
		} finally {
			delivery.dispose();
			rmSync(state.directory, { recursive: true, force: true });
		}
	},
);

it("does not resolve a dispatched request from conflicting non-summary canonical receipts", () => {
	const state = fixture();
	let delivery = state.delivery;
	try {
		const receipt = { ...state.receipt, route: "proactivity" as const, summaryAccounting: undefined };
		const lease = delivery.beginMaintenance("proactivity", 1, receipt.origin);
		lease.beginRequest({
			requestId: receipt.receiptId,
			provider: receipt.provider,
			model: receipt.model,
			route: "proactivity",
			origin: receipt.origin!,
			startedAt: new Date().toISOString(),
		});
		lease.release();
		delivery.dispose();
		state.manager.appendCustomEntry(SEMANTIC_USAGE_CUSTOM_TYPE, semanticUsageReportOf(receipt));
		state.manager.appendCustomEntry(
			SEMANTIC_USAGE_CUSTOM_TYPE,
			semanticUsageReportOf({ ...receipt, usage: { ...usage, totalTokens: 30, input: 25 } }),
		);
		state.manager.flushBufferedEntries();
		delivery = sessionSemanticUsageOf(state.manager);
		expect(delivery.snapshot().unresolved).toBe(1);
		expect(delivery.pendingProjection().unresolved).toBe(1);
	} finally {
		delivery.dispose();
		rmSync(state.directory, { recursive: true, force: true });
	}
});
