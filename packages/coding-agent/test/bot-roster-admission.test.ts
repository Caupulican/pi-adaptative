import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { BotChatTranscript } from "../src/core/delegation/bot-chat-transcript.ts";
import { teamIncarnation } from "../src/core/delegation/bot-group-room.ts";
import { BotOperatorDispatch } from "../src/core/delegation/bot-operator-dispatch.ts";
import { isIsolatedGroupBotRuntimeId } from "../src/core/delegation/bot-runtime-id.ts";
import { PersistentBotTeamStore } from "../src/core/delegation/persistent-bot-team-store.ts";
import { workerAgentMessageId } from "../src/core/delegation/worker-agent-control.ts";
import { routineBotMessageOrigin } from "../src/core/routines/routine-parent-input.ts";

it("rechecks membership under the store lock and keeps existing retired and linked members", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-team-admission-"));
	const first = new PersistentBotTeamStore(dir);
	const second = new PersistentBotTeamStore(dir);
	try {
		first.upsertBot({ agentId: "kept" });
		first.upsertBot({ agentId: "retired" });
		first.upsertBot({ agentId: "linked" });
		first.upsertBot({ agentId: "newly-retired" });
		first.upsertTeam({ teamId: "room", memberAgentIds: ["kept", "retired", "linked"] });
		second.retireBot("retired");
		second.retireBot("newly-retired");
		second.upsertBot({ agentId: "linked", remote: true });
		// This writer had loaded the old active records; the mutation must adopt the other writer's retirement.
		expect(() => first.setTeamMembers("room", ["kept", "retired", "linked", "newly-retired"])).toThrow();
		expect(first.getTeam("room")?.memberAgentIds).toEqual(["kept", "retired", "linked"]);
		expect(() => first.upsertTeam({ teamId: "missing", memberAgentIds: ["typo"] })).toThrow();
		expect(() => first.upsertTeam({ teamId: "linked-room", memberAgentIds: ["linked"] })).toThrow();
		expect(first.getBot("typo")).toBeUndefined();
		expect(first.getTeam("missing")).toBeUndefined();
		first.upsertTeam({ teamId: "room", name: "Renamed", memberAgentIds: ["kept", "retired", "linked"] });
		expect(first.getTeam("room")?.name).toBe("Renamed");
	} finally {
		second.dispose();
		first.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("checks group generation and bot reachability without stamping direct chat", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-team-check-"));
	const first = new PersistentBotTeamStore(dir);
	const second = new PersistentBotTeamStore(dir);
	try {
		first.upsertBot({ agentId: "member" });
		const team = first.upsertTeam({ teamId: "room", memberAgentIds: ["member"] });
		const generation = teamIncarnation(team);
		const before = first.getBot("member");
		expect(first.requireGroupBot("member", "room", generation)).toEqual(before);
		expect(first.getBot("member")).toEqual(before);
		second.setTeamMembers("room", []);
		expect(() => first.requireGroupBot("member", "room", generation)).toThrow();
		second.setTeamMembers("room", ["member"]);
		second.retireBot("member");
		expect(() => first.requireGroupBot("member", "room", generation)).toThrow();
		second.deleteTeam("room");
		second.upsertBot({ agentId: "member", retired: false });
		second.upsertTeam({ teamId: "room", memberAgentIds: ["member"] });
		expect(() => first.requireGroupBot("member", "room", generation)).toThrow();
	} finally {
		second.dispose();
		first.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("refuses a pinned schedule for a missing or concurrently retired bot", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-bot-clock-admission-"));
	const first = new PersistentBotTeamStore(dir);
	const second = new PersistentBotTeamStore(dir);
	try {
		first.upsertBot({ agentId: "member" });
		const input = {
			routineId: "check",
			target: { kind: "bot" as const, agentId: "member" },
			prompt: "Check work",
			schedule: { kind: "interval" as const, intervalMs: 60_000 },
			receiptOrigin: { sessionId: "root", leafId: "owner" },
			botProjectCwd: dir,
			nowMs: Date.now(),
		};
		expect(first.upsertRoutine({ ...input, routineId: "valid" }).target).toEqual(input.target);
		expect(() => first.upsertRoutine({ ...input, target: { kind: "bot", agentId: "missing" } })).toThrow();
		second.retireBot("member");
		expect(() => first.upsertRoutine(input)).toThrow();
		expect(first.getRoutine("check")).toBeUndefined();
	} finally {
		second.dispose();
		first.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it.each(["owner", "root", "routine"] as const)(
	"isolates %s group work and marks only owner chat as silent",
	async (source) => {
		const dir = mkdtempSync(join(tmpdir(), "pi-team-isolation-"));
		const store = new PersistentBotTeamStore(dir);
		try {
			store.upsertBot({ agentId: "member" });
			const team = store.upsertTeam({ teamId: "room", memberAgentIds: ["member"] });
			writeFileSync(store.getBotMemoryFilePath("member"), "private-direct-memory");
			const before = store.getBot("member");
			const manager = { getSessionId: () => "root", captureBranchContext: () => () => {} };
			const bind = vi.fn();
			const sessionDelivery = vi.fn();
			const noteHistoryRun = vi.fn();
			const directHistory = vi.fn(() => [{ role: "user", content: "private-direct-chat", timestamp: 1 }]);
			const start = vi.fn(async (request: { preferredAgentId: string }) => ({
				started: true as const,
				record: { laneId: request.preferredAgentId, agentId: request.preferredAgentId },
			}));
			const dispatch = new BotOperatorDispatch(
				{
					getSessionManager: () => manager as never,
					isDisposed: () => false,
					getSettingsManager: () => ({ getWorkerModelPinPolicy: () => ({ status: "absent" }) }) as never,
				},
				{ runtime: () => "member", bind } as never,
				{
					getBotTeamStore: () => store,
					invalidateBotViews: () => {},
					botSessions: { runsAsSession: () => true, deliver: sessionDelivery, noteHistoryRun },
					listWorkerAgents: () => [],
					getLaneRecords: () => [],
					startWorkerDelegation: start,
				} as never,
			);
			const result = await dispatch.sendOperatorMessageToTeam(
				team.teamId,
				"Group request",
				source === "routine" ? { v: 1, k: "routine", ref: "group-run" } : source,
			);
			expect(result.deliveries).toMatchObject([{ agentId: "member", outcome: "started" }]);
			const request = start.mock.calls[0]![0] as {
				preferredAgentId: string;
				forkTurns?: string;
				instructions: string;
				ownerDirect?: true;
			};
			expect(request.ownerDirect).toBe(source === "owner" ? true : undefined);
			expect(isIsolatedGroupBotRuntimeId(request.preferredAgentId)).toBe(true);
			expect(request.forkTurns).toBe("none");
			expect(request.instructions).not.toContain("private-direct-memory");
			expect(request.instructions).not.toContain("private-direct-chat");
			expect(sessionDelivery).not.toHaveBeenCalled();
			expect(noteHistoryRun).not.toHaveBeenCalled();
			expect(store.getBot("member")).toEqual(before);
			const transcript = new BotChatTranscript(
				{ runtime: () => request.preferredAgentId } as never,
				{
					getBotTeamStore: () => store,
					getLaneRecords: () => [],
					openWorkerTranscript: () => undefined,
					botSessions: { readHistory: directHistory },
				} as never,
			);
			expect(JSON.stringify(transcript.readBotChatMessages("member", "room"))).not.toContain("private-direct-chat");
			expect(directHistory).not.toHaveBeenCalled();
		} finally {
			store.dispose();
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

it("replays a keyed group start with its admitted room snapshot and rejects mismatched evidence", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-team-replay-"));
	const store = new PersistentBotTeamStore(dir);
	try {
		store.upsertBot({ agentId: "member" });
		const team = store.upsertTeam({ teamId: "room", memberAgentIds: ["member"] });
		const manager = { getSessionId: () => "root", captureBranchContext: () => () => {} };
		let runtime = "member";
		let record: { type: "worker"; laneId: string; agentId: string; attemptId: string } | undefined;
		let attempt:
			| {
					taskId: string;
					agentId: string;
					dispatch: { instructions: string; controlMessageId: string; logicalLaneId: string };
			  }
			| undefined;
		const starts: Array<{ preferredAgentId: string; instructions: string; messageReplayKey?: string }> = [];
		const bindings = {
			runtime: () => runtime,
			bind: (_alias: string, id: string) => {
				runtime = id;
			},
			generationContext: () => ({ agentId: "member", teamId: "room", teamIncarnationId: teamIncarnation(team) }),
		};
		const host = {
			getBotTeamStore: () => store,
			invalidateBotViews: () => {},
			botSessions: { runsAsSession: () => true },
			listWorkerAgents: () => [],
			getLaneRecords: () => (record ? [record] : []),
			getWorkerAttempt: () => attempt,
			startWorkerDelegation: async (request: {
				preferredAgentId: string;
				instructions: string;
				messageReplayKey?: string;
			}) => {
				starts.push(request);
				if (!record) {
					record = {
						type: "worker",
						laneId: request.preferredAgentId,
						agentId: request.preferredAgentId,
						attemptId: "attempt",
					};
					attempt = {
						taskId: record.laneId,
						agentId: record.agentId,
						dispatch: {
							instructions: request.instructions,
							controlMessageId: workerAgentMessageId("root", request.messageReplayKey!),
							logicalLaneId: record.agentId,
						},
					};
				}
				return { started: true as const, record };
			},
		};
		const deps = {
			getSessionManager: () => manager as never,
			isDisposed: () => false,
			getSettingsManager: () => ({ getWorkerModelPinPolicy: () => ({ status: "absent" }) }) as never,
		};
		const dispatcher = () => new BotOperatorDispatch(deps, bindings as never, host as never);
		vi.spyOn(store, "recordTeamMessageDelivery").mockImplementationOnce(() => {
			throw new Error("delivery receipt interrupted");
		});
		await expect(
			dispatcher().sendOperatorMessageToTeam("room", "Original question", undefined, "key"),
		).rejects.toThrow(/receipt interrupted/);
		const originalInstructions = starts[0]!.instructions;
		const originalKey = starts[0]!.messageReplayKey!;
		const messageId = store.listTeamMessages("room")[0]!.messageId;
		writeFileSync(store.getTeamMemoryFilePath("room"), "changed room after admission");
		await expect(
			dispatcher().sendOperatorMessageToBot("member", "Different question", {
				teamId: "room",
				teamIncarnationId: teamIncarnation(team),
				teamMessageId: messageId,
				idempotencyKey: originalKey,
			}),
		).rejects.toThrow(/cannot be verified/);
		attempt!.dispatch.controlMessageId = "wrong-control";
		await expect(
			dispatcher().sendOperatorMessageToBot("member", "Original question", {
				teamId: "room",
				teamIncarnationId: teamIncarnation(team),
				teamMessageId: messageId,
				idempotencyKey: originalKey,
			}),
		).rejects.toThrow(/cannot be verified/);
		attempt!.dispatch.controlMessageId = workerAgentMessageId("root", originalKey);
		const replay = await dispatcher().sendOperatorMessageToTeam("room", "Original question", undefined, "key");
		expect(replay.deliveries[0]?.outcome).toBe("started");
		expect(starts[1]!.instructions).toBe(originalInstructions);
	} finally {
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it.each(["worker", "session"])("rejects an edited bot schedule at final %s admission", async (route) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-bot-run-admission-"));
	const store = new PersistentBotTeamStore(dir);
	try {
		store.upsertBot({ agentId: "member" });
		const input = {
			routineId: "check",
			target: { kind: "bot" as const, agentId: "member" },
			prompt: "Check the queue",
			schedule: { kind: "interval" as const, intervalMs: 60_000 },
			receiptOrigin: { sessionId: "root", leafId: "owner" },
			botProjectCwd: dir,
			nowMs: 1_000,
		};
		const saved = store.upsertRoutine(input);
		const run = store.claimManualRoutineOccurrence({
			routineId: saved.routineId,
			expectedRevision: saved.revision,
			parentSessionId: "root",
			receiptOrigin: input.receiptOrigin,
			commandId: "manual",
			owner: "root",
			nowMs: 2_000,
			leaseMs: 120_000,
		});
		store.markRoutineDispatching({
			occurrenceId: run.occurrenceId,
			claimToken: run.claim!.token,
			dispatchKey: `routine:${run.occurrenceId}`,
			nowMs: 2_000,
		});
		const guard = () => store.assertRoutineMessageDispatch(run, 2_001);
		guard();
		expect(() =>
			store.assertRoutineMessageDispatch({ ...run, target: { kind: "bot", agentId: "other" } }, 2_001),
		).toThrow();
		expect(() => store.assertRoutineMessageDispatch(run, 122_000)).toThrow();
		const accept = vi.fn();
		const prepare = async (admit: () => void) => {
			await Promise.resolve();
			store.upsertRoutine({ ...input, expectedRevision: saved.revision, prompt: "Changed", nowMs: 2_001 });
			admit();
			accept();
		};
		const manager = { getSessionId: () => "root", captureBranchContext: () => () => {} };
		const dispatch = new BotOperatorDispatch(
			{
				getSessionManager: () => manager,
				isDisposed: () => false,
				getSettingsManager: () => ({ getWorkerModelPinPolicy: () => ({ status: "absent" }) }),
			} as never,
			{ runtime: () => "member", bind: vi.fn() } as never,
			{
				getBotTeamStore: () => store,
				invalidateBotViews: vi.fn(),
				listWorkerAgents: () => [],
				getLaneRecords: () => [],
				botSessions: {
					runsAsSession: () => route === "session",
					noteHistoryRun: vi.fn(),
					deliver: (_id: string, _message: string, options: { beforeAccept: () => void }) =>
						prepare(options.beforeAccept),
				},
				startWorkerDelegation: (request: { assertReceiptAdmission: () => void }) =>
					prepare(request.assertReceiptAdmission),
			} as never,
		);
		const fromRoutine = routineBotMessageOrigin(run, input.prompt);
		await expect(dispatch.sendOperatorMessageToBot("member", input.prompt, { fromRoutine }, guard)).rejects.toThrow(
			/dispatch claim changed/,
		);
		expect(accept).not.toHaveBeenCalled();
	} finally {
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});
