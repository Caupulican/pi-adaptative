import { expect, it, vi } from "vitest";
import { savedRoutineSchedule } from "../src/core/delegation/routine-save-writes.ts";
import {
	initialRoutineCursor,
	nextRoutineAt,
	ROUTINE_NO_NEXT_RUN_AT,
	type RoutineDefinitionView,
	RoutineIntakeRefusal,
	type UpsertPersistentRoutineInput,
} from "../src/core/routines/routine-contract.ts";
import { RoutineSessionController } from "../src/core/routines/routine-session-controller.ts";
import type { RoutineToolInput } from "../src/core/routines/routine-tool.ts";

function fixture(namedBot?: string, servesProject: (cwd: string) => boolean = (cwd) => cwd === "/project") {
	let recipient = namedBot;
	let stored: RoutineDefinitionView | undefined;
	let ownerSources = ["owner"];
	const origin = { sessionId: "parent", leafId: "owner" };
	const capture = vi.fn(async () => ({
		receiptOrigin: origin,
		knowledgeReferences: [],
		executionContract: { worker: { profile: { reportsProgress: true } } },
	}));
	const upsert = vi.fn((input: UpsertPersistentRoutineInput) => {
		input.requestGuard?.();
		const { schedule, scheduleChanged } = savedRoutineSchedule(input, stored, input.routineId, new Map());
		const cursor = scheduleChanged || !stored ? initialRoutineCursor(schedule) : stored.cursor;
		const instant = new Date(input.nowMs ?? 0).toISOString();
		stored = {
			...input,
			revision: (stored?.revision ?? 0) + 1,
			incarnationId: "0123456789abcdef",
			schedule,
			cursor,
			nextRunAt: nextRoutineAt(schedule, cursor) ?? ROUTINE_NO_NEXT_RUN_AT,
			enabled: input.enabled ?? true,
			createdAt: stored?.createdAt ?? instant,
			updatedAt: instant,
		};
		return stored;
	});
	const store = {
		reload: vi.fn(),
		getRoutine: () => stored,
		botScheduleStatus: () => ({}),
		upsertRoutine: upsert,
		listRoutines: () => (stored ? [stored] : []),
		listRoutineOccurrences: () => [],
		listRetiredRoutines: () => [],
	};
	const scheduler = { run: vi.fn(() => "occurrence") };
	const deps = {
		store,
		scheduler,
		parentSessionId: "parent",
		servesProject,
		namedBotFromSources: () => recipient,
		resolveNamedBot: vi.fn((name: string) => {
			if (name !== "analyst" && name !== "@analyst") throw new Error("missing bot");
			return { agentId: "analyst", projectCwd: "/project", guard: () => {} };
		}),
		capture,
		captureOrigin: () => origin,
		admitWatch: (condition: unknown) => condition,
		ownerTurnSources: () => ownerSources,
		admitSessionClock: vi.fn(async () => ({ sourceId: "owner", guard: () => {} })),
		invocationKey: (id: string) => id,
		awayHost: () => ({ daemon: "stopped", autostart: "off", enabled: false, ciEvents: false, now: 0 }),
		now: () => 0,
		isDisposed: () => false,
	};
	return {
		controller: new RoutineSessionController(deps as never),
		setNamedBot: (name?: string) => {
			recipient = name;
		},
		upsert,
		capture,
		scheduler,
		admit: deps.admitSessionClock,
		resolve: deps.resolveNamedBot,
		origin,
		clearOwner: () => {
			ownerSources = [];
		},
	};
}

const interval: RoutineToolInput = {
	routineId: "check",
	prompt: "Check progress",
	schedule: { kind: "interval", intervalMs: 1_800_000 },
};

it("defaults a plain periodic create to a pinned session prompt and exposes its mode", async () => {
	const f = fixture();
	const saved = await f.controller.create(interval, "call");
	expect(saved.mode).toBe("session_prompt");
	expect(saved.nextRunAt).toBe(1_800_000);
	expect(saved.unattended.state).toBe("waiting");
	expect(f.upsert).toHaveBeenCalledWith(
		expect.objectContaining({
			schedule: expect.objectContaining({ wakeSession: true }),
			receiptOrigin: f.origin,
		}),
	);
	expect(f.upsert.mock.calls[0]![0].executionSnapshot).toBeUndefined();
	expect(f.capture).not.toHaveBeenCalled();
	expect((await f.controller.list(undefined, 20)).routines[0]?.mode).toBe("session_prompt");
	expect(await f.controller.run("check", 1, "manual")).toEqual({ occurrenceId: "occurrence", status: "scheduled" });
});

it("preserves worker mode on update and honors explicit worker and session choices", async () => {
	const f = fixture();
	await f.controller.create(
		{ ...interval, schedule: { ...interval.schedule, wakeSession: false } } as RoutineToolInput,
		"one",
	);
	expect(f.capture).toHaveBeenCalledOnce();
	const updated = await f.controller.update(interval, 1, "two");
	expect(updated.mode).toBe("worker");
	expect(f.upsert.mock.calls[1]![0].schedule).toMatchObject({ wakeSession: false });
	const changed = await f.controller.update(
		{ ...interval, schedule: { ...interval.schedule, wakeSession: true } } as RoutineToolInput,
		2,
		"three",
	);
	expect(changed.mode).toBe("session_prompt");
	expect(f.upsert.mock.calls[2]![0].executionSnapshot).toBeUndefined();
});

it("rejects incompatible session prompt preferences before saving", async () => {
	const f = fixture();
	await expect(
		f.controller.create(
			{
				...interval,
				profileId: "worker",
				schedule: { ...interval.schedule, wakeSession: true },
			} as RoutineToolInput,
			"one",
		),
	).rejects.toThrow(/cannot specify/);
	await expect(
		f.controller.create(
			{ ...interval, schedule: { ...interval.schedule, wakeSession: true, readyBy: true } } as RoutineToolInput,
			"two",
		),
	).rejects.toThrow(/cannot specify/);
	expect(f.capture).not.toHaveBeenCalled();
	expect(f.upsert).not.toHaveBeenCalled();
});

it("classifies only complete and owned non-worker commands without delegation", async () => {
	const f = fixture();
	const watch = {
		action: "create",
		routineId: "watch",
		prompt: "Wake",
		schedule: { kind: "event", source: "watch", condition: { type: "pid", pid: 123, on: "exited" } },
	};
	expect(f.controller.callFacts(watch)?.targetRunsWorkers).toBe(false);
	expect(f.controller.callFacts({ ...watch, invalid: true })?.targetRunsWorkers).toBe(true);
	await f.controller.createForHost({
		routineId: "watch",
		prompt: "Wake",
		schedule: watch.schedule,
	} as RoutineToolInput);
	expect(
		f.controller.callFacts({ action: "resume", routineId: "watch", expectedRevision: 1 })?.targetRunsWorkers,
	).toBe(false);
	const f2 = fixture();
	expect(f2.controller.callFacts({ action: "create", ...interval })?.targetRunsWorkers).toBe(false);
	await f2.controller.create(interval, "call");
	for (const action of ["run", "resume"])
		expect(f2.controller.callFacts({ action, routineId: "check", expectedRevision: 1 })?.targetRunsWorkers).toBe(
			false,
		);
	expect(
		f2.controller.callFacts({ action: "resume", routineId: "check", expectedRevision: 2 })?.targetRunsWorkers,
	).toBe(true);
});

it("saves an intake session prompt once with its pinned origin and branch guard", async () => {
	const f = fixture();
	const intake = { key: "a".repeat(64), sourceId: "owner-entry" };
	const guard = vi.fn();
	const outcome = await f.controller.createFromIntake(
		{ prompt: "Check", schedule: { kind: "interval", intervalMs: 60_000, wakeSession: true } },
		intake,
		guard,
	);
	expect(outcome).toMatchObject({ created: { mode: "session_prompt" } });
	expect(f.capture).not.toHaveBeenCalled();
	expect(f.upsert).toHaveBeenCalledOnce();
	expect(f.upsert.mock.calls[0]![0]).toMatchObject({
		intakeOrigin: intake,
		receiptOrigin: f.origin,
		requestGuard: guard,
	});
	expect(guard).toHaveBeenCalledTimes(2);
});

it("authors a daily window as a session prompt and preserves owner-turn admission", async () => {
	const f = fixture();
	const schedule = {
		kind: "calendar" as const,
		dailyWindow: { start: "09:00", end: "17:00", everyMinutes: 30 },
		timeZone: "UTC",
	};
	const saved = await f.controller.create({ routineId: "window", prompt: "Check", schedule }, "call");
	expect(saved.mode).toBe("session_prompt");
	expect(f.upsert.mock.calls[0]![0].schedule).toMatchObject({ ...schedule, wakeSession: true });
	await expect(
		f.controller.create({ routineId: "bad", prompt: "Check", schedule, profileId: "worker" }, "other"),
	).rejects.toThrow(/daily window/);
	await expect(
		f.controller.create(
			{ routineId: "bad", prompt: "Check", schedule: { ...schedule, wakeSession: false } },
			"other",
		),
	).rejects.toThrow(/daily window/);
	f.clearOwner();
	await expect(f.controller.run("window", 1, "manual")).rejects.toThrow(/owner has not spoken/);
	expect(f.scheduler.run).not.toHaveBeenCalled();
});

it("requires current owner intent to run or resume a saved session check and allows a pause without it", async () => {
	const f = fixture();
	await f.controller.create(interval, "create");
	f.admit.mockRejectedValueOnce(new Error("unrequested run"));
	await expect(f.controller.run("check", 1, "manual")).rejects.toThrow("unrequested run");
	expect(f.scheduler.run).not.toHaveBeenCalled();
	await f.controller.setEnabled("check", 1, false);
	f.admit.mockRejectedValueOnce(new Error("unrequested resume"));
	await expect(f.controller.setEnabled("check", 2, true)).rejects.toThrow("unrequested resume");
	expect(f.upsert).toHaveBeenCalledTimes(2);
});

it("rechecks a steering change at the locked tool save", async () => {
	const f = fixture();
	f.upsert.mockImplementationOnce((input) => {
		f.clearOwner();
		input.requestGuard?.();
		throw new Error("stale write reached persistence");
	});
	await expect(f.controller.create(interval, "call")).rejects.toThrow(/owner request changed/);
});

it("uses the clock host's project identity for listing and editing a named bot schedule", async () => {
	let current = "/alias";
	const servesProject = vi.fn((saved: string) => saved === "/project" && current === "/alias");
	const f = fixture("analyst", servesProject);
	const saved = await f.controller.create(interval, "call");
	expect(await f.controller.get(saved.routineId)).toMatchObject({ targetBot: "analyst" });
	expect(servesProject).toHaveBeenCalledWith("/project");
	current = "/elsewhere";
	expect(await f.controller.get(saved.routineId)).toBeUndefined();
	await expect(f.controller.setEnabled(saved.routineId, saved.revision, false)).rejects.toThrow();
	expect(f.upsert).toHaveBeenCalledTimes(1);
});

it("pins an owner-named bot clock to its project and retains it on an hours update", async () => {
	const f = fixture("analyst");
	const saved = await f.controller.create(interval, "call");
	expect(saved).toMatchObject({ mode: "bot", targetBot: "analyst" });
	expect(f.upsert.mock.calls[0]![0]).toMatchObject({
		target: { kind: "bot", agentId: "analyst" },
		botProjectCwd: "/project",
		receiptOrigin: f.origin,
		schedule: { kind: "interval", wakeSession: false },
	});
	expect(f.capture).not.toHaveBeenCalled();
	await f.controller.update(
		{
			...interval,
			schedule: {
				kind: "calendar",
				dailyWindow: { start: "08:00", end: "18:00", everyMinutes: 30 },
			},
		},
		1,
		"update",
	);
	expect(f.upsert.mock.calls[1]![0]).toMatchObject({
		target: { kind: "bot", agentId: "analyst" },
		schedule: { wakeSession: false, dailyWindow: { start: "08:00", end: "18:00" } },
	});
});

it("resolves the stored ID exactly on a later update, resume and manual run", async () => {
	const f = fixture("@analyst");
	const created = await f.controller.create(interval, "create");
	f.setNamedBot();
	f.resolve.mockClear();
	const updated = await f.controller.update(interval, created.revision, "change");
	const paused = await f.controller.setEnabled(created.routineId, updated.revision, false);
	const resumed = await f.controller.setEnabled(created.routineId, paused.revision, true);
	await f.controller.run(created.routineId, resumed.revision, "manual");
	expect(f.resolve.mock.calls).toEqual([["@analyst"], ["@analyst"], ["@analyst"]]);
	expect(resumed.targetBot).toBe("analyst");
});

it("refuses a missing named bot before saving anything", async () => {
	const f = fixture("missing");
	await expect(f.controller.create(interval, "call")).rejects.toThrow(/missing bot/);
	expect(f.upsert).not.toHaveBeenCalled();
});

it("creates a named bot intake window with the same parent anchor", async () => {
	const f = fixture("analyst");
	const result = await f.controller.createFromIntake(
		{
			prompt: "check the queue",
			bot: f.controller.bindNamedBot("analyst"),
			schedule: {
				kind: "calendar",
				dailyWindow: { start: "08:00", end: "18:00", everyMinutes: 30 },
				wakeSession: false,
			},
		},
		{ key: "a".repeat(64), sourceId: "parent/one" },
		() => {},
	);
	expect(result).toHaveProperty("created.targetBot", "analyst");
	expect(f.upsert.mock.calls[0]![0]).toMatchObject({
		target: { kind: "bot", agentId: "analyst" },
		botProjectCwd: "/project",
		receiptOrigin: f.origin,
		schedule: { wakeSession: false, dailyWindow: { start: "08:00", end: "18:00", everyMinutes: 30 } },
	});
	expect(f.capture).not.toHaveBeenCalled();
});

it("refuses a changed recipient instead of rebinding the name after intake judgment", async () => {
	const f = fixture("analyst");
	const bot = f.controller.bindNamedBot("analyst");
	const check = vi.spyOn(bot, "guard").mockImplementation(() => {
		throw new RoutineIntakeRefusal("admission", "recipient changed");
	});
	const result = await f.controller.createFromIntake(
		{ prompt: "check the queue", bot, schedule: { kind: "interval", intervalMs: 1_800_000, wakeSession: false } },
		{ key: "a".repeat(64), sourceId: "parent/one" },
		() => {},
	);
	expect(result).toEqual({ refused: "admission", reason: "recipient changed" });
	expect(check).toHaveBeenCalledOnce();
	expect(f.capture).not.toHaveBeenCalled();
});

it("does not retarget an existing parent-session routine", async () => {
	const f = fixture();
	await f.controller.create(interval, "create");
	f.setNamedBot("analyst");
	await expect(f.controller.update(interval, 1, "update")).rejects.toThrow(/cannot be retargeted/);
	expect(f.upsert).toHaveBeenCalledTimes(1);
});
