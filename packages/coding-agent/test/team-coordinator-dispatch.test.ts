import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { captureTeamScheduleTarget } from "../src/core/delegation/bot-group-room.ts";
import { BotOperatorDispatch } from "../src/core/delegation/bot-operator-dispatch.ts";
import { PersistentBotTeamStore } from "../src/core/delegation/persistent-bot-team-store.ts";
import type { RoutineOccurrence } from "../src/core/routines/routine-contract.ts";
import { RoutineRuntimeAssembly } from "../src/core/routines/routine-runtime-assembly.ts";

function fixture(guided = true) {
	const dir = mkdtempSync(join(tmpdir(), "pi-team-coordinator-"));
	const store = new PersistentBotTeamStore(dir);
	store.upsertBot({ agentId: "lead" });
	store.upsertBot({ agentId: "specialist" });
	const team = store.upsertTeam({
		teamId: "room",
		memberAgentIds: ["lead", "specialist"],
		...(guided ? { coordinatorAgentId: "lead" } : {}),
	});
	const start = vi.fn(async (request: { preferredAgentId: string }) => ({
		started: true as const,
		record: { laneId: request.preferredAgentId, agentId: request.preferredAgentId },
	}));
	const manager = { getSessionId: () => "root", captureBranchContext: () => () => {} };
	const dispatch = new BotOperatorDispatch(
		{
			getSessionManager: () => manager as never,
			isDisposed: () => false,
			getSettingsManager: () => ({ getWorkerModelPinPolicy: () => ({ status: "absent" }) }) as never,
		},
		{ runtime: () => "member", bind: vi.fn() } as never,
		{
			getBotTeamStore: () => store,
			invalidateBotViews: () => {},
			botSessions: { runsAsSession: () => true },
			listWorkerAgents: () => [],
			getLaneRecords: () => [],
			startWorkerDelegation: start,
		} as never,
	);
	return {
		dir,
		store,
		team,
		start,
		dispatch,
		dispose: () => {
			store.dispose();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

it.each([
	["root", "Check the queue", ["lead"]],
	["routine", "Check the queue", ["lead"]],
	["owner", "Check the queue", ["lead", "specialist"]],
	["root", "@specialist Check the queue", ["specialist"]],
	["routine", "@specialist Check the queue", ["specialist"]],
	["owner", "@specialist Check the queue", ["specialist"]],
] as const)("routes %s guided-team message %s", async (source, prompt, targets) => {
	const f = fixture();
	try {
		const origin = source === "routine" ? { v: 1 as const, k: "routine" as const, ref: "occurrence" } : source;
		const result = await f.dispatch.sendOperatorMessageToTeam("room", prompt, origin);
		expect(result.deliveries.map((delivery) => delivery.agentId)).toEqual(targets);
		expect(f.store.listTeamMessages("room")[0]).toMatchObject({ text: prompt, targetAgentIds: targets });
		expect(f.start).toHaveBeenCalledTimes(targets.length);
	} finally {
		f.dispose();
	}
});

it("keeps unaddressed legacy root and routine messages as broadcasts", async () => {
	const f = fixture(false);
	try {
		for (const origin of ["root" as const, { v: 1 as const, k: "routine" as const, ref: "legacy" }]) {
			const result = await f.dispatch.sendOperatorMessageToTeam("room", "Check the queue", origin);
			expect(result.deliveries.map((delivery) => delivery.agentId)).toEqual(["lead", "specialist"]);
		}
	} finally {
		f.dispose();
	}
});

it.each([false, true])(
	"routes a saved interval through the shared dispatcher; unavailable lead: %s",
	async (unavailable) => {
		const f = fixture();
		try {
			const prompt = "Check the queue every 30 minutes";
			const saved = f.store.upsertRoutine({
				routineId: "check",
				target: captureTeamScheduleTarget(f.team),
				teamProjectCwd: f.dir,
				prompt,
				schedule: { kind: "interval", intervalMs: 1_800_000 },
				nowMs: 1_000,
			});
			f.store.reload(true);
			expect(f.store.getRoutine("check")?.prompt).toBe(prompt);
			const run = f.store.claimDueRoutineOccurrences({
				nowMs: 1_801_000,
				owner: "root",
				leaseMs: 120_000,
				limit: 1,
				eligibleRoutineIds: ["check"],
				teamScheduleRevisions: new Map([["check", saved.revision]]),
				receiptOrigin: { sessionId: "root", leafId: "owner" },
			}).claimed[0]!;
			f.store.markRoutineDispatching({
				occurrenceId: run.occurrenceId,
				claimToken: run.claim!.token,
				dispatchKey: `routine:${run.occurrenceId}`,
				nowMs: 1_801_000,
			});
			if (unavailable) f.store.retireBot("lead");
			const assembly = new RoutineRuntimeAssembly(
				{
					getCwd: () => f.dir,
					isDisposed: () => false,
					getTimers: () => ({ port: () => ({ now: () => 1_801_001 }) }),
				} as never,
				{ sendOperatorMessageToTeam: f.dispatch.sendOperatorMessageToTeam.bind(f.dispatch) } as never,
			);
			const deliver = assembly as unknown as {
				dispatchRoutineMessage(run: RoutineOccurrence, store: PersistentBotTeamStore): Promise<{ outcome: string }>;
			};
			const first = await deliver.dispatchRoutineMessage(run, f.store);
			expect(first.outcome).toBe(unavailable ? "failed" : "succeeded");
			const messages = f.store.listTeamMessages("room");
			expect(messages).toHaveLength(1);
			expect(messages[0]).toMatchObject({ text: prompt, targetAgentIds: ["lead"] });
			expect(f.start).toHaveBeenCalledTimes(unavailable ? 0 : 1);
			if (!unavailable) {
				await deliver.dispatchRoutineMessage(run, f.store);
				expect(f.store.listTeamMessages("room")).toHaveLength(1);
				expect(f.start).toHaveBeenCalledTimes(1);
			}
		} finally {
			f.dispose();
		}
	},
);
