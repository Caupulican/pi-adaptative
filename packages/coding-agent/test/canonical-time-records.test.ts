import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { isUtcDay } from "../src/core/memory/continuous-chat-spend-recovery.ts";
import { isKnowledgeTimestamp } from "../src/core/memory/knowledge-record.ts";
import { MessageInbox } from "../src/core/messaging/inbox.ts";
import { retryStateFromValue } from "../src/core/orchestration/attempt-retry-state.ts";
import {
	parseRoutineIntakeBatch,
	parseRoutineSchedule,
	parseRoutineScheduleInput,
} from "../src/core/routines/routine-contract.ts";
import { missingCiRun } from "../src/host/ci/ci-status-record.ts";
import { isCanonicalIsoTimestamp } from "../src/kernel/utils/value-guards.ts";

it("checks canonical UTC spelling across replay while preserving narrower knowledge years", () => {
	for (const notBefore of ["1969-12-31T23:59:59.999Z", "2024-02-29T00:00:00.000Z", "+010000-01-01T00:00:00.000Z"]) {
		expect(isCanonicalIsoTimestamp(notBefore)).toBe(true);
		expect(isKnowledgeTimestamp(notBefore)).toBe(!notBefore.startsWith("+"));
		const state = { retriesUsed: 1, notBefore };
		expect(retryStateFromValue(state, "retry")).toEqual(state);
	}
	for (const notBefore of [
		null,
		0,
		"2025-02-29T00:00:00.000Z",
		"2024-02-29T00:00:00Z",
		"2024-02-29T00:00:00.000+00:00",
	]) {
		expect(isCanonicalIsoTimestamp(notBefore)).toBe(false);
		expect(isKnowledgeTimestamp(notBefore)).toBe(false);
		expect(() => retryStateFromValue({ retriesUsed: 1, notBefore }, "retry")).toThrow();
	}
});

it("admits each grounded intake key only once across retained requests and drops", () => {
	const sourceId = "s/1";
	const request = {
		key: "a".repeat(64),
		sourceId,
		prompt: "Read",
		schedule: { kind: "once", at: 1 },
		cadence: "once",
	};
	const drop = { key: "b".repeat(64), sourceId, excerpt: "Wait", reason: "ambiguous" };
	const batch = {
		operationId: "routine-intake:one",
		through: 1,
		sourceIds: [sourceId],
		requests: [request],
		dropped: [drop],
	};
	expect(parseRoutineIntakeBatch(batch, "s")).toEqual(batch);
	for (const invalid of [{ key: request.key }, { sourceId: "s/2" }, { prompt: "unexpected" }]) {
		expect(() => parseRoutineIntakeBatch({ ...batch, dropped: [{ ...drop, ...invalid }] }, "s")).toThrow(
			/intake drop/,
		);
	}
});

it("defaults watch cadence on intake and requires the normalized condition on replay", () => {
	const input = { kind: "event", source: "watch", condition: { type: "pid", pid: 123, on: "exited" } };
	const normalized = parseRoutineScheduleInput(input);
	expect(normalized).toMatchObject({ condition: { everyMs: expect.any(Number) } });
	expect(() => parseRoutineSchedule(input)).toThrow(/canonical condition/);
	expect(parseRoutineSchedule(normalized)).toEqual(normalized);
});

it("shares clock bounds while replay keeps foreign zones and requires canonical anchored rules", () => {
	const input = { kind: "calendar", cron: "0 9 * * *", expiresAt: 100000, maxLatenessMs: 60000 };
	const saved = { ...input, timeZone: "Other/Unavailable", anchorAt: 0 };
	expect(parseRoutineSchedule(saved)).toEqual(saved);
	expect(() => parseRoutineScheduleInput({ ...input, timeZone: saved.timeZone })).toThrow();
	expect(() => parseRoutineSchedule({ ...saved, cron: " 0 9 * * *" })).toThrow();
	for (const bad of [{ maxLatenessMs: 59999 }, { expiresAt: -1 }, { unexpected: true }]) {
		expect(() => parseRoutineScheduleInput({ ...input, ...bad })).toThrow();
		expect(() => parseRoutineSchedule({ ...saved, ...bad })).toThrow();
	}
	const interval = { kind: "interval", intervalMs: 10000, anchorAt: 0 };
	expect(parseRoutineSchedule(interval)).toEqual(interval);
	expect(() => parseRoutineScheduleInput(interval)).toThrow();
	expect(() => parseRoutineSchedule({ ...interval, anchorAt: 8640000000000000 })).toThrow();
	const ci = {
		kind: "event",
		source: "ci",
		anchorOrdinal: 0,
		anchorReplayGaps: "0".repeat(64),
		conclusions: ["failure"],
	};
	expect(parseRoutineSchedule(ci)).toEqual(ci);
	expect(() => parseRoutineSchedule({ ...ci, anchorAt: 0 })).toThrow();
	expect(() => parseRoutineSchedule({ ...ci, stopAfterFirstRun: false })).toThrow();
});

it("validates UTC spend days without accepting a rollover or expanded year", () => {
	expect(isUtcDay("2024-02-29")).toBe(true);
	expect(isUtcDay("2025-02-29")).toBe(false);
	expect(isUtcDay("+010000-01-01")).toBe(false);
});

it("keeps inbox reads, sweeping, and replay consistent across the exact expiry deadline", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-expiry-"));
	try {
		let now = 1000;
		const inbox = new MessageInbox({ dir, label: "fixture", now: () => now, limits: { ttlMs: 10 } });
		const message = { id: "test", recipient: "to", sender: "from", body: "hello", envelope: {} };
		expect(inbox.enqueue(message)).toEqual({ status: "queued" });
		now = 1010;
		expect(inbox.pending("to")).toHaveLength(1);
		expect(inbox.fate("to", "from", "test")).toEqual({ state: "pending" });
		expect(inbox.expiredUnread("to")).toEqual([]);
		now = 1011;
		const expiredAt = new Date(1010).toISOString();
		const fate = { state: "expired", settledAt: expiredAt };
		expect(inbox.pending("to")).toEqual([]);
		expect(inbox.fate("to", "from", "test")).toEqual(fate);
		expect(inbox.expiredUnread("to")).toMatchObject([{ id: "test", expiredAt }]);
		expect(inbox.enqueue(message)).toEqual({ status: "duplicate", fate });
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

it("settles only the matching sender and preserves the final receipt across retries", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-settlement-"));
	try {
		const inbox = new MessageInbox({ dir, label: "fixture", now: () => 1000, limits: { maxAttempts: 2 } });
		const message = { id: "shared", recipient: "to", sender: "first", body: "hello", envelope: {} };
		expect(inbox.enqueue(message)).toEqual({ status: "queued" });
		expect(inbox.enqueue({ ...message, sender: "second" })).toEqual({ status: "queued" });
		expect(inbox.recordFailure("to", "first", "shared", "retry")).toBe("retry");
		expect(inbox.settle("to", "second", "shared")).toBe(true);
		expect(inbox.pending("to")).toMatchObject([{ sender: "first", attempts: 1 }]);
		expect(inbox.recordFailure("to", "first", "shared", "stopped")).toBe("failed");
		expect(inbox.settle("to", "first", "shared")).toBe(false);
		expect(inbox.recordFailure("to", "second", "shared", "late")).toBe("missing");
		const settledAt = new Date(1000).toISOString();
		const fate = { state: "failed", settledAt, reason: "stopped" };
		expect(inbox.fate("to", "second", "shared")).toEqual({ state: "delivered", settledAt });
		expect(inbox.enqueue(message)).toEqual({ status: "duplicate", fate });
		expect(inbox.enqueue({ ...message, body: "changed" })).toEqual({ status: "conflict" });
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

it("requires a known start and the end of the full CI registration grace period", () => {
	const grace = 5 * 60_000;
	expect(missingCiRun("rev", "main", Number.NaN, grace + 1)).toBeUndefined();
	expect(missingCiRun("rev", "main", 0, grace)).toBeUndefined();
	expect(missingCiRun("rev", "main", 0, grace + 1)).toMatchObject({
		state: "no_run",
		branch: "main",
		sha: "rev",
		completedAt: new Date(grace + 1).toISOString(),
	});
});
