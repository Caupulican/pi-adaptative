import { expect, it } from "vitest";
import { savedRoutineSchedule } from "../src/core/delegation/routine-save-writes.ts";
import {
	parseRoutineDefinition,
	parseRoutineIntakeNoticeRecord,
	parseRoutineOccurrence,
	parseRoutineSchedule,
	parseRoutineScheduleInput,
	type RoutineDefinitionView,
	type RoutineIntakeSession,
	routineOccurrenceId,
	routineResultDigest,
	routineScheduleInputOf,
	routineSlotRule,
} from "../src/core/routines/routine-contract.ts";
import { routineIntakeNotice } from "../src/core/routines/routine-parent-input.ts";
import {
	isSessionPromptOccurrence,
	isSessionPromptSchedule,
	routineRunsWorkers,
	routineSaveOriginRefusal,
} from "../src/core/routines/routine-save-origin.ts";
import { ROUTINE_STORE_VERSIONS, routineStoreFormatVersion } from "../src/core/routines/routine-store-format.ts";

const origin = { sessionId: "session", leafId: "leaf" };
const definition = {
	routineId: "clock",
	incarnationId: "0123456789abcdef",
	revision: 1,
	target: { kind: "session" as const, parentSessionId: "session" },
	prompt: "Continue work",
	schedule: { kind: "interval" as const, intervalMs: 10000, wakeSession: true, anchorAt: 0 },
	receiptOrigin: origin,
	enabled: true,
	createdAt: "1970-01-01T00:00:00.000Z",
	updatedAt: "1970-01-01T00:00:00.000Z",
};

it.each(["bot", "team"] as const)("keeps a truthful %s recipient in a durable intake notice", (recipient) => {
	const record = parseRoutineIntakeNoticeRecord({
		key: "a".repeat(64),
		sourceId: "session/source",
		prompt: "check the queue",
		outcome: { kind: "created", routineId: "clock", cadence: "every 30 minutes", recipient, recipientId: "research" },
	});
	const delivery = routineIntakeNotice(record, origin);
	expect(delivery.message.content).toContain(`Scheduled (${recipient} research)`);
	expect(delivery.message.content).not.toContain("read-only");
	expect(() =>
		parseRoutineIntakeNoticeRecord({ ...record, outcome: { ...record.outcome, recipientId: "" } }),
	).toThrow();
	expect(
		routineStoreFormatVersion([], [], false, [{ parentSessionId: "session", updatedAt: 0, unannounced: [record] }]),
	).toBe(12);
});

it("canonicalizes session clocks without changing legacy worker schedules", () => {
	const legacy = parseRoutineScheduleInput({ kind: "interval", intervalMs: 10000 });
	const explicitFalse = parseRoutineScheduleInput({ kind: "interval", intervalMs: 10000, wakeSession: false });
	expect(routineRunsWorkers(legacy)).toBe(true);
	expect(routineRunsWorkers(explicitFalse)).toBe(true);
	expect(explicitFalse).toMatchObject({ wakeSession: false });
	expect(
		isSessionPromptSchedule(parseRoutineScheduleInput({ kind: "interval", intervalMs: 10000, wakeSession: true })),
	).toBe(true);
	for (const invalid of [
		{ kind: "interval", intervalMs: 10000, wakeSession: "true" },
		{ kind: "interval", intervalMs: 10000, wakeSession: true, readyBy: true },
		{ kind: "calendar", cron: "0 9 * * *", wakeSession: true, readyLeadMs: 60000 },
	])
		expect(() => parseRoutineScheduleInput(invalid)).toThrow();
});

it("validates exactly one calendar rule and retains the window through storage and slot identity", () => {
	const dailyWindow = { start: "09:00", end: "17:00", everyMinutes: 30 };
	const input = parseRoutineScheduleInput({ kind: "calendar", dailyWindow });
	expect(input).toEqual({ kind: "calendar", dailyWindow, wakeSession: true });
	const stored = parseRoutineSchedule({ ...input, timeZone: "UTC", anchorAt: 0 });
	expect(routineScheduleInputOf(stored)).toEqual({ ...input, timeZone: "UTC" });
	expect(routineSlotRule(routineScheduleInputOf(stored))).toEqual({ kind: "calendar", dailyWindow, timeZone: "UTC" });
	for (const invalid of [
		{ kind: "calendar" },
		{ kind: "calendar", cron: "0 9 * * *", dailyWindow },
		{ kind: "calendar", dailyWindow, readyBy: true },
		{ kind: "calendar", dailyWindow: { ...dailyWindow, start: "9:00" } },
	])
		expect(() => parseRoutineScheduleInput(invalid)).toThrow();
	expect(() => parseRoutineSchedule({ kind: "calendar", dailyWindow, timeZone: "UTC", anchorAt: 0 })).toThrow();
});

it("saves clock fields and preserves the anchor on prompt or delivery-mode edits", () => {
	const input = {
		routineId: "clock",
		target: definition.target,
		prompt: "Continue",
		receiptOrigin: origin,
		schedule: { kind: "interval" as const, intervalMs: 10000, wakeSession: true },
		nowMs: 5000,
	};
	const saved = savedRoutineSchedule(input, undefined, "clock", new Map());
	expect(saved.schedule).toEqual({ ...input.schedule, anchorAt: 5000 });
	const existing = {
		...definition,
		schedule: saved.schedule,
		cursor: { kind: "interval" as const, nextIndex: 3 },
		nextRunAt: 35000,
	};
	const changedPrompt = savedRoutineSchedule(
		{ ...input, prompt: "Updated", nowMs: 25000 },
		existing,
		"clock",
		new Map(),
	);
	expect(changedPrompt.scheduleChanged).toBe(false);
	expect(changedPrompt.schedule).toEqual(saved.schedule);
	const changedMode = savedRoutineSchedule(
		{ ...input, schedule: { ...input.schedule, wakeSession: false }, nowMs: 25000 },
		existing,
		"clock",
		new Map(),
	);
	expect(changedMode.scheduleChanged).toBe(false);
	expect(changedMode.schedule).toEqual({ ...input.schedule, wakeSession: false, anchorAt: 5000 });
	const dailyWindow = { start: "09:00", end: "17:00", everyMinutes: 30 };
	const calendar = savedRoutineSchedule(
		{ ...input, schedule: { kind: "calendar", dailyWindow, timeZone: "UTC" } },
		undefined,
		"clock",
		new Map(),
	);
	expect(calendar.schedule).toEqual({
		kind: "calendar",
		dailyWindow,
		timeZone: "UTC",
		wakeSession: true,
		anchorAt: 5000,
	});
	const botWindow = savedRoutineSchedule(
		{ ...input, schedule: { kind: "calendar", dailyWindow, wakeSession: false, timeZone: "UTC" } },
		undefined,
		"clock",
		new Map(),
	);
	expect(routineSaveOriginRefusal({ ...input, schedule: botWindow.schedule })).toBeDefined();
});

it("admits direct-session origins and successful terminal deliveries without worker execution", () => {
	const parsed = parseRoutineDefinition(definition)!;
	expect(parsed).toBeDefined();
	expect(parseRoutineDefinition({ ...definition, target: { kind: "bot", agentId: "bot" } })).toBeUndefined();
	expect(parseRoutineDefinition({ ...definition, executionSnapshot: {} })).toBeUndefined();
	const trigger = { kind: "schedule" as const, scheduledAt: 10000, missedCount: 0 };
	const occurrence = {
		occurrenceId: routineOccurrenceId(parsed, trigger),
		routineId: parsed.routineId,
		routineRevision: 1,
		definition: parsed,
		parentOrigin: origin,
		target: parsed.target,
		trigger,
		phase: "terminal" as const,
		createdAt: 10000,
		updatedAt: 10000,
		result: {
			outcome: "succeeded" as const,
			summary: "Ready",
			recipient: "session",
			delivery: "pending" as const,
			digest: routineResultDigest("succeeded", "Ready", "session"),
		},
	};
	const admitted = parseRoutineOccurrence(occurrence)!;
	expect(admitted).toBeDefined();
	expect(isSessionPromptOccurrence(admitted)).toBe(true);
	for (const extra of [
		{ phase: "pending", result: undefined },
		{ phase: "claimed", claim: { token: "t", owner: "o", leaseUntil: 20000 }, result: undefined },
		{ claim: { token: "t", owner: "o", leaseUntil: 20000 } },
		{ dispatchKey: `routine:${occurrence.occurrenceId}` },
		{ executionRef: { taskId: "task", attemptId: "attempt" } },
		{ phase: "running" },
		{ executor: "away" },
		{ progressBrief: "worker-only" },
	])
		expect(parseRoutineOccurrence({ ...occurrence, ...extra })).toBeUndefined();
});

it("writes version 11 for new fields in routines, frozen occurrences, pending intake and notices", () => {
	const view = {
		...definition,
		cursor: { kind: "interval", nextIndex: 1 },
		nextRunAt: 10000,
	} as RoutineDefinitionView;
	expect(ROUTINE_STORE_VERSIONS).toContain(11);
	expect(routineStoreFormatVersion([view], [])).toBe(11);
	expect(routineStoreFormatVersion([{ ...view, schedule: { ...definition.schedule, wakeSession: false } }], [])).toBe(
		11,
	);
	expect(routineStoreFormatVersion([], [{ definition }] as never)).toBe(11);
	const pending = {
		parentSessionId: "session",
		updatedAt: 0,
		batch: { requests: [{ schedule: definition.schedule }] },
	} as unknown as RoutineIntakeSession;
	expect(routineStoreFormatVersion([], [], false, [pending])).toBe(11);
	const notice = {
		key: "a".repeat(64),
		sourceId: "session/source",
		prompt: "Do work",
		outcome: { kind: "created", routineId: "clock", cadence: "daily", wakeSession: true },
	} as const;
	expect(parseRoutineIntakeNoticeRecord(notice)).toMatchObject({ outcome: { wakeSession: true } });
	expect(() =>
		parseRoutineIntakeNoticeRecord({ ...notice, outcome: { ...notice.outcome, wakeSession: false } }),
	).toThrow();
	const session = { parentSessionId: "session", updatedAt: 0, unannounced: [notice] } as RoutineIntakeSession;
	expect(routineStoreFormatVersion([], [], false, [session])).toBe(11);
});
