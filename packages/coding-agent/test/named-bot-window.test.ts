import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { PersistentBotTeamStore } from "../src/core/delegation/persistent-bot-team-store.ts";
import { type RoutineStoreState, routineJournalHasRoom } from "../src/core/delegation/routine-occurrence-journal.ts";
import { NamedBotScheduleClock } from "../src/core/routines/named-bot-schedule.ts";
import { botScheduleWindowEnd, botScheduleWindowOpen } from "../src/core/routines/routine-clock-schedule.ts";
import {
	MAX_ROUTINE_OCCURRENCES,
	parseRoutineOccurrence,
	parseRoutineSchedule,
	parseRoutineScheduleInput,
	type RoutineOccurrence,
} from "../src/core/routines/routine-contract.ts";
import { routineJournalRoom } from "../src/core/routines/routine-journal-selection.ts";
import { RoutineRuntimeAssembly } from "../src/core/routines/routine-runtime-assembly.ts";
import { routineSaveOriginRefusal } from "../src/core/routines/routine-save-origin.ts";
import { parseBotSchedule } from "../src/modes/interactive/chat-routines.ts";

const start = Date.parse("2026-12-15T00:00:00Z");
const origin = { sessionId: "parent", leafId: "owner" };
const dailyWindow = { start: "08:00", end: "18:00", everyMinutes: 30 };

it("enforces native local bot eligibility under the save lock and still permits disabling", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-bot-window-eligibility-"));
	const store = new PersistentBotTeamStore(dir);
	onTestFinished(() => {
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	});
	store.upsertBot({ agentId: "profiled", profileId: "review" });
	store.upsertBot({ agentId: "supervisor", leader: true });
	store.upsertBot({ agentId: "supervised", createdBy: "supervisor" });
	store.upsertBot({ agentId: "remote", remote: true });
	store.upsertBot({ agentId: "retired" });
	store.retireBot("retired");
	store.upsertBot({ agentId: "native" });
	const input = (agentId: string) => ({
		routineId: `daily-${agentId}`,
		target: { kind: "bot" as const, agentId },
		prompt: "Check X",
		receiptOrigin: origin,
		botProjectCwd: dir,
		nowMs: start,
		schedule: { kind: "calendar" as const, dailyWindow, wakeSession: false, timeZone: "UTC" },
	});
	for (const agentId of ["profiled", "supervisor", "supervised", "remote", "retired", "missing"])
		expect(() => store.upsertRoutine(input(agentId))).toThrow(/daily window requires an active local bot/u);
	const saved = store.upsertRoutine(input("native"));
	store.upsertBot({ agentId: "native", profileId: "review" });
	expect(() => store.upsertRoutine({ ...input("native"), expectedRevision: saved.revision })).toThrow(/daily window/u);
	const paused = store.upsertRoutine({ ...input("native"), expectedRevision: saved.revision, enabled: false });
	expect(paused.enabled).toBe(false);
	expect(() => store.upsertRoutine({ ...input("native"), expectedRevision: paused.revision, enabled: true })).toThrow(
		/daily window/u,
	);
	expect(
		store.upsertRoutine({ ...input("profiled"), schedule: { kind: "interval", intervalMs: 60_000 } }).target,
	).toEqual({ kind: "bot", agentId: "profiled" });
});

it("refuses an ineligible scheduled window before sending while leaving a manual run available", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-bot-window-changed-"));
	const store = new PersistentBotTeamStore(dir);
	onTestFinished(() => {
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	});
	store.upsertBot({ agentId: "analyst" });
	const routine = store.upsertRoutine({
		routineId: "daily",
		target: { kind: "bot", agentId: "analyst" },
		prompt: "Check X",
		receiptOrigin: origin,
		botProjectCwd: dir,
		nowMs: start,
		schedule: { kind: "calendar", dailyWindow, wakeSession: false, timeZone: "UTC" },
	});
	const [scheduled] = store.claimDueRoutineOccurrences({
		nowMs: start + 8 * 3_600_000,
		owner: "root",
		leaseMs: 120_000,
		limit: 8,
		eligibleRoutineIds: [routine.routineId],
	}).claimed;
	const manual = store.claimManualRoutineOccurrence({
		routineId: "daily",
		expectedRevision: routine.revision,
		parentSessionId: "parent",
		receiptOrigin: origin,
		commandId: "manual",
		owner: "root",
		nowMs: start + 8 * 3_600_000,
		leaseMs: 120_000,
	});
	store.markRoutineDispatching({
		occurrenceId: manual.occurrenceId,
		claimToken: manual.claim!.token,
		dispatchKey: `routine:${manual.occurrenceId}`,
		nowMs: start + 8 * 3_600_000,
	});
	expect(
		parseRoutineOccurrence({ ...manual, definition: { ...manual.definition, botProjectCwd: undefined } }),
	).toBeUndefined();
	store.upsertBot({ agentId: "analyst", profileId: "review" });
	const send = vi.fn(async (_agent: string, _prompt: string, _options: unknown, beforeAccept?: () => void) => {
		beforeAccept?.();
		return { mode: "started" };
	});
	const assembly = new RoutineRuntimeAssembly(
		{
			getCwd: () => dir,
			isDisposed: () => false,
			getTimers: () => ({ port: () => ({ now: () => start + 8 * 3_600_000 + 1 }) }),
		} as never,
		{ sendOperatorMessageToBot: send } as never,
	);
	const dispatch = assembly as unknown as {
		dispatchRoutineMessage(
			run: RoutineOccurrence,
			store: PersistentBotTeamStore,
		): Promise<{ outcome: string; summary: string }>;
	};
	const refused = await dispatch.dispatchRoutineMessage(scheduled!, store);
	expect(refused).toMatchObject({ outcome: "failed" });
	expect(refused.summary).toContain("daily window requires an active local bot");
	expect(send).not.toHaveBeenCalled();
	expect(await dispatch.dispatchRoutineMessage(manual, store)).toMatchObject({ outcome: "succeeded" });
	expect(send).toHaveBeenCalledOnce();
	let liveProject = dir;
	const accepted = vi.fn();
	const delayed = new RoutineRuntimeAssembly(
		{
			getCwd: () => liveProject,
			isDisposed: () => false,
			getTimers: () => ({ port: () => ({ now: () => start + 8 * 3_600_000 + 1 }) }),
		} as never,
		{
			sendOperatorMessageToBot: async (
				_agent: string,
				_prompt: string,
				_options: unknown,
				beforeAccept: () => void,
			) => {
				liveProject = tmpdir();
				beforeAccept();
				accepted();
				return { mode: "started" };
			},
		} as never,
	) as unknown as typeof dispatch;
	await expect(delayed.dispatchRoutineMessage(manual, store)).rejects.toThrow(/saved project/);
	expect(accepted).not.toHaveBeenCalled();
	const otherProject = new RoutineRuntimeAssembly(
		{ getCwd: () => tmpdir() } as never,
		{ sendOperatorMessageToBot: send } as never,
	) as unknown as typeof dispatch;
	expect(await otherProject.dispatchRoutineMessage(manual, store)).toMatchObject({
		outcome: "cancelled",
		facts: { reasonCode: "bot_project_changed" },
	});
	expect(send).toHaveBeenCalledOnce();
});

it("records an away eligibility refusal once without continuously rescheduling the due slot", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-bot-window-away-ineligible-"));
	const store = new PersistentBotTeamStore(dir);
	onTestFinished(() => {
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	});
	store.upsertBot({ agentId: "analyst" });
	store.upsertRoutine({
		routineId: "daily",
		target: { kind: "bot", agentId: "analyst" },
		prompt: "Check X",
		receiptOrigin: { ...origin, sessionFile: join(dir, "parent.jsonl") },
		botProjectCwd: dir,
		nowMs: start,
		schedule: { kind: "calendar", dailyWindow, wakeSession: false, timeZone: "UTC" },
	});
	store.upsertBot({ agentId: "analyst", profileId: "review" });
	const clock = new NamedBotScheduleClock({
		agentDir: dir,
		store,
		now: () => start + 8 * 3_600_000,
		serves: () => true,
		away: () => ({ maxUsdPerRun: 1, maxUsdPerDay: 10 }),
	});
	expect(clock.advance()).toMatchObject({ next: Number.POSITIVE_INFINITY, dispatched: [], failed: [] });
	const refusal = store.getRoutine("daily")?.awayRefusal;
	expect(refusal?.reason).toContain("profile");
	expect(clock.advance()).toMatchObject({ next: Number.POSITIVE_INFINITY, dispatched: [], failed: [] });
	expect(store.getRoutine("daily")?.awayRefusal).toEqual(refusal);
	expect(store.listRoutineOccurrences({ routineId: "daily" })).toEqual([]);
});

it("keeps the last admitted occurrence when equal-time runs finish out of order and the store reopens", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-bot-window-equal-time-"));
	const store = new PersistentBotTeamStore(dir);
	onTestFinished(() => {
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	});
	store.upsertBot({ agentId: "analyst" });
	const routine = store.upsertRoutine({
		routineId: "daily",
		target: { kind: "bot", agentId: "analyst" },
		prompt: "Check X",
		receiptOrigin: origin,
		botProjectCwd: dir,
		nowMs: start,
		schedule: { kind: "interval", intervalMs: 60_000 },
	});
	const nowMs = start + 60_000;
	const manual = (commandId: string) =>
		store.claimManualRoutineOccurrence({
			routineId: "daily",
			expectedRevision: routine.revision,
			parentSessionId: "parent",
			receiptOrigin: origin,
			commandId,
			owner: "root",
			nowMs,
			leaseMs: 120_000,
		});
	const first = manual("first");
	const second = manual("second");
	for (const run of [first, second])
		store.markRoutineDispatching({
			occurrenceId: run.occurrenceId,
			claimToken: run.claim!.token,
			dispatchKey: `routine:${run.occurrenceId}`,
			nowMs,
		});
	store.finishRoutineOccurrence({
		occurrenceId: second.occurrenceId,
		claimToken: second.claim!.token,
		nowMs: nowMs + 1,
		recipient: "parent",
		outcome: "succeeded",
		summary: "Second accepted",
	});
	store.finishRoutineOccurrence({
		occurrenceId: first.occurrenceId,
		claimToken: first.claim!.token,
		nowMs: nowMs + 2,
		recipient: "parent",
		outcome: "failed",
		summary: "First failed",
	});
	const verify = (snapshot: PersistentBotTeamStore) => {
		const current = snapshot.getRoutine("daily")!;
		expect(current.lastStatus).toBe("succeeded");
		expect(current.lastSummary).toBe("Second accepted");
		expect(snapshot.botScheduleStatus(current).occurrenceId).toBe(second.occurrenceId);
	};
	verify(store);
	const reopened = new PersistentBotTeamStore(dir);
	try {
		verify(reopened);
	} finally {
		reopened.dispose();
	}
	const current = store.getRoutine("daily")!;
	const finished = store
		.listRoutineOccurrences({ routineId: "daily" })
		.find((item) => item.occurrenceId === second.occurrenceId)!;
	const acknowledged = {
		...finished,
		result: { ...finished.result!, delivery: "acknowledged" as const, deliveryMarker: "done" },
	};
	const occurrences = new Map<string, RoutineOccurrence>([
		[first.occurrenceId, first],
		[second.occurrenceId, acknowledged],
	]);
	for (let index = 0; index < MAX_ROUTINE_OCCURRENCES - 2; index++) {
		const id = `filler-${index}`;
		occurrences.set(id, { ...first, occurrenceId: id, routineId: "other" });
	}
	const state: RoutineStoreState = {
		routines: new Map([[current.routineId, current]]),
		occurrences,
		replayTombstones: new Set(),
		intakeOrigins: new Map(),
		intakeSessions: new Map(),
		retired: new Map(),
	};
	const room = () => routineJournalRoom([...occurrences.values()], nowMs + 10, state.routines);
	expect(room().room).toBe(false);
	expect(routineJournalHasRoom(state, nowMs + 10)).toBe(false);
	expect(occurrences.has(second.occurrenceId)).toBe(true);
	// Once the older run settles, pruning removes it and retains the identity of the last admitted run.
	occurrences.set(first.occurrenceId, {
		...acknowledged,
		occurrenceId: first.occurrenceId,
		trigger: first.trigger,
		updatedAt: nowMs + 5,
	});
	expect(room().room).toBe(true);
	expect(routineJournalHasRoom(state, nowMs + 10)).toBe(true);
	expect(occurrences.has(first.occurrenceId)).toBe(false);
	expect(occurrences.has(second.occurrenceId)).toBe(true);
});

it("parses explicit bot windows, zones and ordinary intervals without consuming the prompt", () => {
	expect(parseBotSchedule("30m", "from 8am to 6pm only in UTC Check X")).toEqual({
		schedule: { kind: "calendar", dailyWindow, wakeSession: false, timeZone: "UTC" },
		prompt: "Check X",
	});
	expect(parseBotSchedule("1h", "Check X")).toEqual({
		schedule: { kind: "interval", intervalMs: 3_600_000 },
		prompt: "Check X",
	});
	for (const rest of [
		"from 13pm to 6pm only Check X",
		"from 8am until 6pm Check X",
		"from 8am to 6pm only in Invalid/Zone Check X",
	])
		expect(() => parseBotSchedule("30m", rest)).toThrow();
	expect(() => parseBotSchedule("30s", "from 8am to 6pm only Check X")).toThrow();
});

it("admits a non-session window only for a pinned named bot", () => {
	const authored = parseRoutineScheduleInput({ kind: "calendar", dailyWindow, wakeSession: false });
	const schedule = parseRoutineSchedule({ ...authored, anchorAt: start, timeZone: "UTC" });
	const base = { schedule, receiptOrigin: origin, botProjectCwd: "/project" };
	expect(routineSaveOriginRefusal({ ...base, target: { kind: "bot", agentId: "analyst" } })).toBeUndefined();
	expect(routineSaveOriginRefusal({ ...base, target: { kind: "team", teamId: "team" } })).toBeDefined();
	expect(
		routineSaveOriginRefusal({
			...base,
			target: { kind: "bot", agentId: "analyst" },
			schedule: { ...schedule, kind: "calendar", dailyWindow, timeZone: "UTC", anchorAt: start, readyBy: true },
		}),
	).toBeDefined();
	expect(
		routineSaveOriginRefusal({ ...base, botProjectCwd: undefined, target: { kind: "bot", agentId: "analyst" } }),
	).toBeDefined();
	expect(
		routineSaveOriginRefusal({
			...base,
			botProjectCwd: undefined,
			target: { kind: "session", parentSessionId: "parent" },
		}),
	).toBeDefined();
});

it("skips missed closed-window slots and retains manual dispatch outside the window", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-bot-window-"));
	const store = new PersistentBotTeamStore(dir);
	onTestFinished(() => {
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	});
	store.upsertBot({ agentId: "analyst" });
	const routine = store.upsertRoutine({
		routineId: "daily",
		target: { kind: "bot", agentId: "analyst" },
		prompt: "Check X",
		receiptOrigin: origin,
		botProjectCwd: dir,
		nowMs: start,
		schedule: { kind: "calendar", dailyWindow, wakeSession: false, timeZone: "UTC" },
	});
	const reopened = new PersistentBotTeamStore(dir);
	try {
		expect(reopened.getRoutine("daily")?.schedule).toEqual(routine.schedule);
	} finally {
		reopened.dispose();
	}
	const claim = (nowMs: number) =>
		store.claimDueRoutineOccurrences({
			nowMs,
			owner: "bot-clock:test",
			leaseMs: 120_000,
			limit: 8,
			eligibleRoutineIds: [routine.routineId],
			namedBotRevisions: new Map([[routine.routineId, routine.revision]]),
		});
	expect(claim(start + 18 * 3_600_000).claimed).toEqual([]);
	expect(store.getRoutine("daily")?.nextRunAt).toBe(start + 32 * 3_600_000);
	const [next] = claim(start + 32 * 3_600_000).claimed;
	expect(next).toBeDefined();
	expect(botScheduleWindowEnd(next!)).toBe(start + 42 * 3_600_000);
	expect(botScheduleWindowOpen(next!, start + 32 * 3_600_000)).toBe(true);
	expect(botScheduleWindowOpen(next!, start + 42 * 3_600_000)).toBe(false);
	const manual = store.claimManualRoutineOccurrence({
		routineId: "daily",
		expectedRevision: routine.revision,
		parentSessionId: "parent",
		receiptOrigin: origin,
		commandId: "manual",
		owner: "bot-clock:test",
		nowMs: start + 42 * 3_600_000,
		leaseMs: 120_000,
	});
	expect(botScheduleWindowOpen(manual, start + 42 * 3_600_000)).toBe(true);
	expect(botScheduleWindowEnd(manual)).toBeUndefined();
});

it("settles a claimed-away bot slot cancelled before dispatch without retaining a charge", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-bot-window-away-"));
	const store = new PersistentBotTeamStore(dir);
	onTestFinished(() => {
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	});
	store.upsertBot({ agentId: "analyst" });
	const routine = store.upsertRoutine({
		routineId: "daily",
		target: { kind: "bot", agentId: "analyst" },
		prompt: "Check X",
		receiptOrigin: origin,
		botProjectCwd: dir,
		nowMs: start,
		schedule: { kind: "calendar", dailyWindow, wakeSession: false, timeZone: "UTC" },
	});
	const nowMs = start + 8 * 3_600_000;
	const [claim] = store.claimDueRoutineOccurrences({
		nowMs,
		owner: "bot-clock:test",
		leaseMs: 120_000,
		limit: 8,
		eligibleRoutineIds: [routine.routineId],
		namedBotRevisions: new Map([[routine.routineId, routine.revision]]),
		away: { maxUsdPerRun: 1, maxUsdPerDay: 10 },
	}).claimed;
	expect(claim).toMatchObject({ phase: "claimed", executor: "away" });
	store.finishRoutineOccurrence({
		occurrenceId: claim!.occurrenceId,
		claimToken: claim!.claim!.token,
		nowMs: nowMs + 1,
		recipient: "parent",
		outcome: "cancelled",
		summary: "The scheduled bot window closed before dispatch.",
		facts: { reasonCode: "window_closed", step: "dispatch" },
	});
	const [cancelled] = store.listRoutineOccurrences({ routineId: "daily" });
	expect(cancelled).toMatchObject({ phase: "terminal", result: { outcome: "cancelled" } });
	expect(cancelled?.claim).toBeUndefined();
	expect(cancelled?.executor).toBeUndefined();
	expect(cancelled?.awaySettlement).toBeUndefined();
	const reopened = new PersistentBotTeamStore(dir);
	try {
		expect(reopened.listRoutineOccurrences({ routineId: "daily" })).toEqual([cancelled]);
	} finally {
		reopened.dispose();
	}
});
