import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { PersistentBotTeamStore } from "../src/core/delegation/persistent-bot-team-store.ts";
import { claimDueRoutineOccurrences } from "../src/core/delegation/routine-claim-admission.ts";
import {
	assertRoutineStatePersistable,
	type RoutineStoreState,
} from "../src/core/delegation/routine-occurrence-journal.ts";
import { routineStoreFormatVersion } from "../src/core/routines/routine-store-format.ts";

const START = Date.parse("2026-12-15T00:00:00.000Z");
const HALF_HOUR = 30 * 60_000;
const origin = { sessionId: "parent", leafId: "owner" };

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "pi-session-prompt-"));
	const store = new PersistentBotTeamStore(dir);
	onTestFinished(() => {
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	});
	const create = (schedule = { kind: "interval" as const, intervalMs: HALF_HOUR, wakeSession: true }) =>
		store.upsertRoutine({
			routineId: "check",
			target: { kind: "session", parentSessionId: "parent" },
			receiptOrigin: origin,
			prompt: "Check progress",
			schedule,
			nowMs: START,
		});
	const claim = (nowMs: number, sessionOpenedAt = START) =>
		store.claimDueRoutineOccurrences({
			nowMs,
			sessionOpenedAt,
			parentSessionId: "parent",
			owner: "host",
			leaseMs: 10_000,
			limit: 10,
		});
	return { store, create, claim, dir };
}

it("records 48 distinct half-hour slots per day and replays each without a second occurrence", () => {
	const f = fixture();
	f.create();
	for (let index = 1; index <= 48; index++) {
		const now = START + index * HALF_HOUR;
		expect(f.claim(now).claimed).toEqual([]);
		const pending = f.store.listPendingRoutineDeliveries("parent", 256);
		expect(pending).toHaveLength(1);
		const { occurrence, result } = pending[0]!;
		expect(occurrence).toMatchObject({
			phase: "terminal",
			trigger: { kind: "schedule", scheduledAt: now },
			result: { outcome: "succeeded", summary: "Scheduled session prompt due.", delivery: "pending" },
		});
		expect(occurrence.claim).toBeUndefined();
		expect(occurrence.dispatchKey).toBeUndefined();
		expect(f.claim(now).claimed).toEqual([]);
		expect(f.store.listPendingRoutineDeliveries("parent", 256)).toHaveLength(1);
		f.store.acknowledgeRoutineDelivery({
			occurrenceId: occurrence.occurrenceId,
			recipient: "parent",
			resultDigest: result.digest,
			deliveryMarker: `entry-${index}`,
			nowMs: now,
		});
	}
	expect(f.store.listRoutineOccurrences({ routineId: "check", limit: 256 })).toHaveLength(48);
	const reopened = new PersistentBotTeamStore(f.dir);
	try {
		expect(reopened.listRoutineOccurrences({ routineId: "check", limit: 256 })).toHaveLength(48);
		expect(routineStoreFormatVersion(reopened.listRoutines(), reopened.listRoutineOccurrences({ limit: 256 }))).toBe(
			11,
		);
	} finally {
		reopened.dispose();
	}
});

it("skips downtime slots on reopening and coalesces only slots while the session was open", () => {
	const f = fixture();
	f.create();
	const opened = START + 4 * HALF_HOUR + 1;
	f.claim(opened, opened);
	expect(f.store.listPendingRoutineDeliveries("parent", 10)).toEqual([]);
	f.claim(START + 7 * HALF_HOUR, opened);
	const [delivery] = f.store.listPendingRoutineDeliveries("parent", 10);
	expect(delivery?.occurrence.trigger).toEqual({
		kind: "schedule",
		scheduledAt: START + 7 * HALF_HOUR,
		missedCount: 2,
	});
});

it("does not claim on an away host or without a valid open-session boundary", () => {
	const f = fixture();
	f.create();
	const nowMs = START + HALF_HOUR;
	const base = { nowMs, parentSessionId: "parent", owner: "host", leaseMs: 10_000, limit: 10 };
	f.store.claimDueRoutineOccurrences(base);
	f.store.claimDueRoutineOccurrences({ ...base, sessionOpenedAt: nowMs + 1 });
	f.store.claimDueRoutineOccurrences({ ...base, sessionOpenedAt: START, away: { maxUsdPerRun: 1, maxUsdPerDay: 10 } });
	expect(f.store.listRoutineOccurrences({ routineId: "check" })).toEqual([]);
	expect(f.store.getRoutine("check")?.nextRunAt).toBe(nowMs);
});

it("skips an expired daily window without creating a stale notice", () => {
	const f = fixture();
	f.store.upsertRoutine({
		routineId: "check",
		target: { kind: "session", parentSessionId: "parent" },
		receiptOrigin: origin,
		prompt: "Check progress",
		nowMs: START,
		schedule: {
			kind: "calendar",
			dailyWindow: { start: "08:00", end: "18:00", everyMinutes: 30 },
			timeZone: "UTC",
			wakeSession: true,
		},
	});
	f.claim(START + 18 * 3_600_000);
	expect(f.store.listRoutineOccurrences({ routineId: "check" })).toEqual([]);
	expect(f.store.getRoutine("check")?.nextRunAt).toBe(START + 32 * 3_600_000);
});

it("persists and reloads a late direct calendar notice without a worker claim", () => {
	const f = fixture();
	f.store.upsertRoutine({
		routineId: "check",
		target: { kind: "session", parentSessionId: "parent" },
		receiptOrigin: origin,
		prompt: "Check progress",
		nowMs: START,
		schedule: { kind: "calendar", cron: "0 1 * * *", timeZone: "UTC", maxLatenessMs: 60_000, wakeSession: true },
	});
	f.claim(START + 3_600_000 + 120_000);
	const [notice] = f.store.listRoutineOccurrences({ routineId: "check" });
	expect(notice).toMatchObject({ phase: "terminal", result: { outcome: "cancelled" } });
	expect(notice?.claim).toBeUndefined();
	const reopened = new PersistentBotTeamStore(f.dir);
	try {
		expect(reopened.listRoutineOccurrences({ routineId: "check" })).toEqual([notice]);
	} finally {
		reopened.dispose();
	}
});

it("writes a valid notice when a stored direct calendar zone is unsupported here", () => {
	const f = fixture();
	const routine = f.store.upsertRoutine({
		routineId: "check",
		target: { kind: "session", parentSessionId: "parent" },
		receiptOrigin: origin,
		prompt: "Check progress",
		nowMs: START,
		schedule: { kind: "calendar", cron: "0 1 * * *", timeZone: "UTC", wakeSession: true },
	});
	if (routine.schedule.kind !== "calendar") throw new Error("Expected a calendar schedule.");
	const state: RoutineStoreState = {
		routines: new Map([["check", { ...routine, schedule: { ...routine.schedule, timeZone: "Missing/Zone" } }]]),
		occurrences: new Map(),
		replayTombstones: new Set(),
		intakeOrigins: new Map(),
		intakeSessions: new Map(),
		retired: new Map(),
	};
	claimDueRoutineOccurrences(
		state,
		{
			nowMs: START + 3_600_000,
			sessionOpenedAt: START,
			parentSessionId: "parent",
			owner: "host",
			leaseMs: 10_000,
			limit: 10,
		},
		() => assertRoutineStatePersistable(state),
	);
	const [notice] = [...state.occurrences.values()];
	expect(notice).toMatchObject({ phase: "terminal", result: { outcome: "cancelled" } });
	expect(notice?.claim).toBeUndefined();
	assertRoutineStatePersistable(state);
});

it("journals manual runs once without dispatch and keeps them across reopen", () => {
	const f = fixture();
	const routine = f.create();
	const manual = {
		routineId: "check",
		expectedRevision: routine.revision,
		parentSessionId: "parent",
		commandId: "once",
		nowMs: START + 1,
		owner: "host",
		leaseMs: 10_000,
	};
	const first = f.store.claimManualRoutineOccurrence(manual);
	expect(first).toMatchObject({
		phase: "terminal",
		trigger: { kind: "manual" },
		result: { summary: "Scheduled session prompt due.", delivery: "pending" },
	});
	expect(first.claim).toBeUndefined();
	expect(f.store.claimManualRoutineOccurrence(manual).occurrenceId).toBe(first.occurrenceId);
	const reopened = new PersistentBotTeamStore(f.dir);
	try {
		expect(reopened.claimManualRoutineOccurrence(manual).occurrenceId).toBe(first.occurrenceId);
		expect(reopened.listPendingRoutineDeliveries("parent", 10)).toHaveLength(1);
	} finally {
		reopened.dispose();
	}
});

it("keeps a claimed prompt's frozen revision across a later edit", () => {
	const f = fixture();
	const initial = f.create();
	f.claim(START + HALF_HOUR);
	const first = f.store.listPendingRoutineDeliveries("parent", 10)[0]!;
	const revised = f.store.upsertRoutine({
		routineId: "check",
		expectedRevision: initial.revision,
		target: { kind: "session", parentSessionId: "parent" },
		receiptOrigin: origin,
		prompt: "Check the updated progress",
		schedule: { kind: "interval", intervalMs: HALF_HOUR, wakeSession: true },
		nowMs: START + HALF_HOUR + 1,
	});
	f.claim(START + 2 * HALF_HOUR);
	const deliveries = f.store.listPendingRoutineDeliveries("parent", 10);
	expect(deliveries).toHaveLength(2);
	expect(deliveries[0]!.occurrence).toMatchObject({
		occurrenceId: first.occurrence.occurrenceId,
		routineRevision: initial.revision,
		definition: { prompt: "Check progress" },
	});
	expect(deliveries[1]!.occurrence).toMatchObject({
		routineRevision: revised.revision,
		definition: { prompt: "Check the updated progress" },
	});
});

it("does not repeat a pruned slot after the clock moves backwards", () => {
	const f = fixture();
	const routine = f.create();
	f.claim(START + HALF_HOUR);
	const occurrence = f.store.listRoutineOccurrences({ routineId: "check" })[0]!;
	const state: RoutineStoreState = {
		routines: new Map([
			["check", { ...routine, cursor: { kind: "interval", nextIndex: 3 }, nextRunAt: START + 3 * HALF_HOUR }],
		]),
		occurrences: new Map(),
		replayTombstones: new Set([occurrence.occurrenceId]),
		intakeOrigins: new Map(),
		intakeSessions: new Map(),
		retired: new Map(),
	};
	const claim = (nowMs: number) =>
		claimDueRoutineOccurrences(
			state,
			{
				nowMs,
				sessionOpenedAt: START,
				parentSessionId: "parent",
				owner: "host",
				leaseMs: 10_000,
				limit: 10,
			},
			() => {},
		);
	claim(START + HALF_HOUR - 1);
	claim(START + HALF_HOUR);
	expect(state.occurrences.size).toBe(0);
	expect(state.routines.get("check")?.nextRunAt).toBe(START + 2 * HALF_HOUR);
});

it("keeps distinct checks from one message while refusing a second name for the same clock across reopen", () => {
	const f = fixture();
	const input = {
		routineId: "check",
		target: { kind: "session", parentSessionId: "parent" },
		receiptOrigin: origin,
		prompt: "Check progress",
		schedule: { kind: "interval", intervalMs: HALF_HOUR, wakeSession: true },
		createOnly: true,
		armedBy: { kind: "owner", sourceIds: ["owner"] },
		toolAnsweredSources: ["owner"],
		nowMs: START,
	} as const;
	f.store.upsertRoutine(input);
	const reopened = new PersistentBotTeamStore(f.dir);
	try {
		expect(() => reopened.upsertRoutine({ ...input, routineId: "copy" })).toThrow(/already saved as check/);
		expect(reopened.upsertRoutine({ ...input, routineId: "logs", prompt: "Check logs" }).routineId).toBe("logs");
		expect(() =>
			reopened.upsertRoutine({
				...input,
				routineId: "auto",
				armedBy: undefined,
				toolAnsweredSources: undefined,
				intakeOrigin: { key: "a".repeat(64), sourceId: "owner" },
			}),
		).toThrow(/already turned into a routine/);
		expect(reopened.getRoutine("auto")).toBeUndefined();
	} finally {
		reopened.dispose();
	}
});
