import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { captureTeamScheduleTarget } from "../src/core/delegation/bot-group-room.ts";
import { PersistentBotTeamStore } from "../src/core/delegation/persistent-bot-team-store.ts";
import { parseRoutineOccurrence, type RoutineOccurrence } from "../src/core/routines/routine-contract.ts";
import { RoutineRuntimeAssembly } from "../src/core/routines/routine-runtime-assembly.ts";

it("pins team schedules and admits claims only against the saved revision", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-team-schedule-"));
	const store = new PersistentBotTeamStore(dir);
	try {
		store.upsertBot({ agentId: "member" });
		const team = store.upsertTeam({ teamId: "room", memberAgentIds: ["member"] });
		const input = {
			routineId: "check",
			target: captureTeamScheduleTarget(team),
			teamProjectCwd: dir,
			prompt: "Check",
			schedule: { kind: "interval" as const, intervalMs: 60_000 },
			nowMs: 1_000,
		};
		expect(() => store.upsertRoutine({ ...input, target: { kind: "team", teamId: "room" } })).toThrow();
		const saved = store.upsertRoutine(input);
		const claim = {
			nowMs: 61_000,
			owner: "root",
			leaseMs: 120_000,
			limit: 1,
			eligibleRoutineIds: ["check"],
			receiptOrigin: { sessionId: "parent", leafId: "owner" },
		};
		expect(store.claimDueRoutineOccurrences(claim).claimed).toHaveLength(0);
		expect(
			store.claimDueRoutineOccurrences({ ...claim, teamScheduleRevisions: new Map([["check", saved.revision + 1]]) })
				.claimed,
		).toHaveLength(0);
		const claims = store.claimDueRoutineOccurrences({
			...claim,
			teamScheduleRevisions: new Map([["check", saved.revision]]),
		}).claimed;
		expect(claims).toHaveLength(1);
		const claimed = claims[0]!;
		expect(claimed?.definition).toMatchObject({ target: input.target, teamProjectCwd: dir });
		expect(parseRoutineOccurrence(claimed)).toBeDefined();
		expect(
			parseRoutineOccurrence({
				...claimed,
				definition: { ...claimed!.definition, teamProjectCwd: undefined },
			}),
		).toBeUndefined();
		store.reload(true);
		expect(store.listRoutineOccurrences({ routineId: "check" })[0]?.definition).toMatchObject({
			target: input.target,
			teamProjectCwd: dir,
		});
		store.deleteTeam("room");
		store.upsertTeam({ teamId: "room", memberAgentIds: ["member"] });
		expect(() => store.upsertRoutine(input)).toThrow(/removed or replaced/u);
	} finally {
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("dispatches a paused team's manual claim and reports partial member delivery", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-team-manual-"));
	const store = new PersistentBotTeamStore(dir);
	try {
		store.upsertBot({ agentId: "one" });
		store.upsertBot({ agentId: "two" });
		const team = store.upsertTeam({ teamId: "room", memberAgentIds: ["one", "two"] });
		const input = {
			routineId: "check",
			target: captureTeamScheduleTarget(team),
			teamProjectCwd: dir,
			prompt: "Check",
			schedule: { kind: "interval" as const, intervalMs: 60_000 },
			enabled: false,
			nowMs: 1_000,
		};
		const saved = store.upsertRoutine(input);
		expect(() =>
			store.upsertRoutine({ ...input, routineId: "early", schedule: { ...input.schedule, readyBy: true } }),
		).toThrow(/cannot start before/u);
		expect(() =>
			store.upsertRoutine({
				...input,
				routineId: "lead",
				schedule: { ...input.schedule, intervalMs: 120_000, readyBy: true, readyLeadMs: 60_000 },
			}),
		).toThrow(/cannot start before/u);
		const run = store.claimManualRoutineOccurrence({
			routineId: "check",
			expectedRevision: saved.revision,
			parentSessionId: "parent",
			receiptOrigin: { sessionId: "parent", leafId: "owner" },
			commandId: "manual",
			owner: "root",
			nowMs: 61_000,
			leaseMs: 120_000,
		});
		expect(run.definition).toMatchObject({ target: input.target, teamProjectCwd: dir });
		expect(parseRoutineOccurrence(run)).toBeDefined();
		store.markRoutineDispatching({
			occurrenceId: run.occurrenceId,
			claimToken: run.claim!.token,
			dispatchKey: `routine:${run.occurrenceId}`,
			nowMs: 61_000,
		});
		const send = vi.fn(
			async (
				_team: string,
				_prompt: string,
				_origin: unknown,
				_key: string,
				_incarnation: string,
				guard: () => void,
			) => {
				guard();
				return {
					deliveries: [
						{ agentId: "one", outcome: "started" },
						{ agentId: "two", outcome: "failed", detail: "offline" },
					],
				};
			},
		);
		const assembly = new RoutineRuntimeAssembly(
			{
				getCwd: () => dir,
				isDisposed: () => false,
				getTimers: () => ({ port: () => ({ now: () => 61_001 }) }),
			} as never,
			{ sendOperatorMessageToTeam: send } as never,
		);
		const dispatch = assembly as unknown as {
			dispatchRoutineMessage(
				run: RoutineOccurrence,
				store: PersistentBotTeamStore,
			): Promise<{ outcome: string; summary: string }>;
		};
		const result = await dispatch.dispatchRoutineMessage(run, store);
		expect(result.outcome).toBe("failed");
		expect(result.summary).toContain("one: started");
		expect(result.summary).toContain("two: failed (offline)");
		expect(send).toHaveBeenCalledOnce();
		expect(() => store.assertRoutineMessageDispatch(run, 181_000)).toThrow();
		const fakeScheduled = { ...run, trigger: { kind: "schedule" as const, scheduledAt: 61_000, missedCount: 0 } };
		// The authoritative stored trigger, not the caller's copy, decides paused eligibility.
		expect(() => store.assertRoutineMessageDispatch(fakeScheduled, 61_001)).not.toThrow();
		const enabled = store.upsertRoutine({ ...input, enabled: true, expectedRevision: saved.revision });
		expect(() => store.assertRoutineMessageDispatch(run, 61_001)).toThrow();
		expect(enabled.enabled).toBe(true);
		const scheduled = store.upsertRoutine({ ...input, routineId: "scheduled", enabled: true });
		const due = store.claimDueRoutineOccurrences({
			nowMs: 61_000,
			owner: "root",
			leaseMs: 120_000,
			limit: 1,
			eligibleRoutineIds: ["scheduled"],
			teamScheduleRevisions: new Map([["scheduled", scheduled.revision]]),
			receiptOrigin: { sessionId: "parent", leafId: "owner" },
		}).claimed[0]!;
		store.markRoutineDispatching({
			occurrenceId: due.occurrenceId,
			claimToken: due.claim!.token,
			dispatchKey: `routine:${due.occurrenceId}`,
			nowMs: 61_000,
		});
		store.upsertRoutine({ ...input, routineId: "scheduled", expectedRevision: scheduled.revision });
		expect(() => store.assertRoutineMessageDispatch(due, 61_001)).toThrow();
	} finally {
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("records team intake against the author session and rejects another session's source", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-team-intake-"));
	const store = new PersistentBotTeamStore(dir);
	try {
		store.upsertBot({ agentId: "member" });
		const team = store.upsertTeam({ teamId: "room", memberAgentIds: ["member"] });
		const input = {
			routineId: "check",
			target: captureTeamScheduleTarget(team),
			teamProjectCwd: dir,
			teamAuthorSessionId: "parent",
			prompt: "Check",
			createOnly: true,
			schedule: { kind: "interval" as const, intervalMs: 60_000 },
			intakeOrigin: { key: "a".repeat(64), sourceId: "parent/owner" },
		};
		expect(() =>
			store.upsertRoutine({ ...input, intakeOrigin: { ...input.intakeOrigin, sourceId: "other/owner" } }),
		).toThrow(/author session/u);
		const saved = store.upsertRoutine(input);
		expect(saved.origin?.sourceId).toBe("parent/owner");
		store.reload(true);
		expect(store.getRoutine("check")?.origin?.sourceId).toBe("parent/owner");
		expect(() => store.upsertRoutine({ ...input, routineId: "another" })).toThrow();
	} finally {
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("recovers a persisted team claim only for its original parent", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-team-claim-restart-"));
	let store = new PersistentBotTeamStore(dir);
	try {
		store.upsertBot({ agentId: "member" });
		const team = store.upsertTeam({ teamId: "room", memberAgentIds: ["member"] });
		const saved = store.upsertRoutine({
			routineId: "check",
			target: captureTeamScheduleTarget(team),
			teamProjectCwd: dir,
			prompt: "Check",
			schedule: { kind: "interval", intervalMs: 60_000 },
			nowMs: 1_000,
		});
		const claim = {
			nowMs: 61_000,
			owner: "first",
			leaseMs: 120_000,
			limit: 1,
			parentSessionId: "parent",
			receiptOrigin: { sessionId: "parent", leafId: "owner" },
			eligibleRoutineIds: ["check"],
			teamScheduleRevisions: new Map([["check", saved.revision]]),
		};
		const first = store.claimDueRoutineOccurrences(claim).claimed[0];
		expect(first).toBeDefined();
		store.dispose();
		store = new PersistentBotTeamStore(dir);
		const recovery = { ...claim, nowMs: 181_001, owner: "second", eligibleOccurrenceIds: [first!.occurrenceId] };
		expect(store.claimDueRoutineOccurrences({ ...recovery, parentSessionId: "other" }).claimed).toHaveLength(0);
		expect(store.claimDueRoutineOccurrences(recovery).claimed[0]?.occurrenceId).toBe(first!.occurrenceId);
	} finally {
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});
