/** The model can save a team, then target the exact saved roster through the ordinary room dispatcher. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { rootTeamCommands } from "../src/core/bots/root-team-commands.ts";
import { BotOperatorDispatch } from "../src/core/delegation/bot-operator-dispatch.ts";
import { PersistentBotTeamStore } from "../src/core/delegation/persistent-bot-team-store.ts";
import { botTeamStoreFile } from "../src/core/storage/agent-paths.ts";
import { createBotToolDefinition } from "../src/core/tools/bot.ts";

function conversation(store: PersistentBotTeamStore) {
	const manager = { getSessionId: () => "parent", captureBranchContext: () => () => {} };
	const dispatch = new BotOperatorDispatch(
		{ getSessionManager: () => manager, isDisposed: () => false } as never,
		{} as never,
		{ getBotTeamStore: () => store } as never,
	);
	const send = vi.spyOn(dispatch, "sendOperatorMessageToBot").mockImplementation(async (agentId) => ({
		agentId,
		modelRef: "fixture/bot",
		mode: "started" as const,
	}));
	const teams = rootTeamCommands(() => store, manager.getSessionId, dispatch.sendOperatorMessageToTeam.bind(dispatch));
	const tool = createBotToolDefinition({
		teams,
		create: vi.fn() as never,
		list: () => [],
		lead: vi.fn() as never,
		ask: vi.fn(),
		retire: vi.fn() as never,
	});
	const call = async (id: string, input: Parameters<typeof tool.execute>[1]) =>
		(await tool.execute(id, input, undefined, undefined, {} as never)).details;
	return { call, send, teams };
}

const create = { action: "create_team" as const, displayName: "Café Review", members: ["reader", "writer"] };

it("saves a roster without dispatch, reuses the exact creation and addresses one member after restart", async () => {
	const dir = mkdtempSync(join(tmpdir(), "team-tool-"));
	let store = new PersistentBotTeamStore(dir);
	try {
		for (const agentId of create.members) store.upsertBot({ agentId });
		const initial = conversation(store);
		const result = await initial.call("save", create);
		const [team] = initial.teams.list();
		expect(result).toMatchObject({ teamId: "cafe-review", members: create.members, teamRef: team!.teamRef });
		expect(await initial.call("list", { action: "list" })).toMatchObject({ teams: [team] });
		expect(initial.send).not.toHaveBeenCalled();
		expect(JSON.parse(readFileSync(botTeamStoreFile(dir), "utf8")).version).toBe(12);
		store.dispose();
		store = new PersistentBotTeamStore(dir);
		const { call, send } = conversation(store);
		expect(await call("save", create)).toEqual(result);
		await expect(call("save", { ...create, members: ["reader"] })).rejects.toThrow(/different request/);
		await expect(call("other", { ...create, members: ["reader"] })).rejects.toThrow(/already exists/);
		const ask = { action: "ask_team" as const, teamRef: team!.teamRef, message: "@reader Review the queue" };
		const accepted = await call("send", ask);
		expect(accepted).toMatchObject({ allAccepted: true, deliveries: [{ agentId: "reader", outcome: "started" }] });
		expect(await call("send", ask)).toEqual(accepted);
		expect(send).toHaveBeenCalledExactlyOnceWith(
			"reader",
			"Review the queue",
			expect.objectContaining({ teamId: "cafe-review", teamChat: "root" }),
			expect.any(Function),
		);
		await expect(call("send", { ...ask, message: "@reader A different task" })).rejects.toThrow(/conflicts/);
		expect(store.listTeamMessages("cafe-review")).toHaveLength(1);
	} finally {
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("persists an ordinary coordinator and routes a natural task to it after restart", async () => {
	const dir = mkdtempSync(join(tmpdir(), "team-coordinator-"));
	let store = new PersistentBotTeamStore(dir);
	try {
		for (const agentId of create.members) store.upsertBot({ agentId });
		const initial = conversation(store);
		const request = { ...create, coordinatorAgentId: "reader" };
		await expect(initial.call("missing", { ...create, coordinatorAgentId: "absent" })).rejects.toThrow();
		const saved = await initial.call("save", request);
		expect(saved).toMatchObject({ members: create.members, coordinatorAgentId: "reader" });
		expect(await initial.call("list", { action: "list" })).toMatchObject({ teams: [saved] });
		expect(initial.send).not.toHaveBeenCalled();
		expect(JSON.parse(readFileSync(botTeamStoreFile(dir), "utf8")).version).toBe(13);
		store.dispose();
		store = new PersistentBotTeamStore(dir);
		const { call, send, teams } = conversation(store);
		expect(await call("save", request)).toEqual(saved);
		await expect(call("save", { ...request, coordinatorAgentId: "writer" })).rejects.toThrow(/different request/);
		const { teamRef } = teams.list()[0]!;
		const ask = { action: "ask_team" as const, teamRef, message: "Review the queue" };
		const accepted = await call("send", ask);
		expect(accepted).toMatchObject({ allAccepted: true, deliveries: [{ agentId: "reader", outcome: "started" }] });
		expect(await call("send", ask)).toEqual(accepted);
		expect(send).toHaveBeenCalledOnce();
		expect(send.mock.calls[0]?.[0]).toBe("reader");
		expect(store.listTeamMessages("cafe-review")[0]?.text).toBe("Review the queue");
		await call("override", { ...ask, message: "@writer Check the draft" });
		expect(send.mock.calls[1]?.[0]).toBe("writer");
		await expect(call("send", { ...ask, message: "A different task" })).rejects.toThrow(/conflicts/);
		for (const action of ["list", "ask_team", "read_team", "create", "ask", "lead", "retire"] as const) {
			await expect(call(`bad-${action}`, { action, coordinatorAgentId: "reader" })).rejects.toThrow(/create_team/);
		}
	} finally {
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("preserves partial delivery and refuses changed or replaced rosters, including a concurrent writer", async () => {
	const dir = mkdtempSync(join(tmpdir(), "team-fence-"));
	const store = new PersistentBotTeamStore(dir);
	const other = new PersistentBotTeamStore(dir);
	try {
		for (const agentId of create.members) store.upsertBot({ agentId });
		const { call, send, teams } = conversation(store);
		await expect(call("missing", { ...create, members: ["reader", "missing"] })).rejects.toThrow();
		await expect(call("invalid", { ...create, message: "start now" })).rejects.toThrow(/separately/);
		await expect(call("invalid", { ...create, canWrite: true })).rejects.toThrow();
		expect(store.countTeams()).toBe(0);
		await call("save", create);
		const ref = teams.list()[0]!.teamRef;
		const ask = { action: "ask_team" as const, teamRef: ref, message: "Review the queue" };
		send.mockRejectedValueOnce(new Error("busy"));
		expect(await call("broadcast", ask)).toMatchObject({
			allAccepted: false,
			deliveries: [
				{ agentId: "reader", outcome: "failed" },
				{ agentId: "writer", outcome: "started" },
			],
		});
		expect(await call("broadcast", ask)).toMatchObject({ allAccepted: true });
		expect(send.mock.calls.map(([id]) => id)).toEqual(["reader", "writer", "reader"]);
		other.setTeamMembers("cafe-review", ["reader"]);
		await expect(call("stale", ask)).rejects.toThrow(/membership changed|changed team/);
		await expect(call("save", create)).rejects.toThrow(/has changed/);
		other.deleteTeam("cafe-review");
		other.upsertTeam({ teamId: "cafe-review", memberAgentIds: create.members });
		await expect(call("replaced", ask)).rejects.toThrow(/changed|replaced/);
		expect(send).toHaveBeenCalledTimes(3);
		expect(other.listTeamMessages("cafe-review")).toEqual([]);
	} finally {
		store.dispose();
		other.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("reads bounded current-room reports after an assignment without exposing private or later owner text", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-team-evidence-"));
	const store = new PersistentBotTeamStore(dir);
	try {
		for (const agentId of create.members) store.upsertBot({ agentId });
		const { call, teams, send } = conversation(store);
		await call("create", create);
		const { teamId, teamRef } = teams.list()[0]!;
		await expect(call("empty", { action: "ask_team", teamRef, message: "@reader  " })).rejects.toThrow(/task/);
		expect(send).not.toHaveBeenCalled();
		const assignment = await teams.ask(teamRef, "@reader\nCheck the queue", "one");
		expect(assignment.deliveries.map((row) => row.agentId)).toEqual(["reader"]);
		const read = { action: "read_team" as const, teamRef, messageId: assignment.messageId };
		expect(await call("pending", read)).toMatchObject({ reports: [], otherAssignments: 0 });
		store.recordBotTurnOutcome({ agentId: "reader", summary: "private chat" });
		await teams.ask(teamRef, "@writer Another owner request", "two");
		for (let i = 0; i < 14; i++)
			store.recordBotTurnOutcome({
				teamId,
				teamIncarnationId: store.getTeam(teamId)!.incarnationId,
				agentId: "reader",
				summary: `Run result ${i}`,
				teamMessageId: `report-${i}`,
			});
		store.appendScopedTeamMessage(
			{
				teamId,
				messageId: "handoff",
				sender: { kind: "bot", agentId: "reader" },
				text: "Please check this for me",
				timestamp: Date.now(),
				targetAgentIds: ["writer"],
				deliveries: [{ agentId: "writer", outcome: "queued", messageId: "handoff" }],
			},
			store.getTeam(teamId)!.incarnationId!,
		);
		const later = await call("later", read);
		expect(later).toMatchObject({
			otherAssignments: 1,
			omittedReports: 2,
			reports: expect.arrayContaining([
				expect.objectContaining({
					agentId: "reader",
					messageId: "report-13",
					excerpt: expect.stringContaining("Run result 13"),
				}),
			]),
		});
		expect(JSON.stringify(later)).not.toMatch(/private chat|Another owner request|Please check this|report-0"/);
		await expect(call("wrong", { ...read, messageId: "report-13" })).rejects.toThrow(/missing/);
		await expect(call("mixed", { ...read, message: "send" })).rejects.toThrow(/only/);
		store.setTeamMembers(teamId, ["writer"]);
		await expect(call("stale", read)).rejects.toThrow(/changed/);
	} finally {
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it.each(["before", "after"])("rechecks a schedule until worker admission, with a pause %s admission", async (pause) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-team-late-pause-"));
	const store = new PersistentBotTeamStore(dir);
	try {
		store.upsertBot({ agentId: "member" });
		store.upsertTeam({ teamId: "room", memberAgentIds: ["member"] });
		let enabled = true;
		const launch = vi.fn();
		const manager = { getSessionId: () => "parent", captureBranchContext: () => () => {} };
		const dispatch = new BotOperatorDispatch(
			{
				getSessionManager: () => manager,
				isDisposed: () => false,
				getSettingsManager: () => ({ getWorkerModelPinPolicy: () => ({ status: "absent" }) }),
			} as never,
			{ runtime: () => "member", bind: vi.fn() } as never,
			{
				getBotTeamStore: () => store,
				invalidateBotViews: () => {},
				listWorkerAgents: () => [],
				getLaneRecords: () => [],
				botSessions: { runsAsSession: () => false },
				startWorkerDelegation: async (request: {
					assertReceiptAdmission: () => void;
					preferredAgentId: string;
				}) => {
					if (pause === "before") enabled = false;
					request.assertReceiptAdmission();
					launch();
					enabled = false;
					return {
						started: true,
						record: { agentId: request.preferredAgentId, laneId: request.preferredAgentId },
					};
				},
			} as never,
		);
		const result = await dispatch.sendOperatorMessageToTeam(
			"room",
			"Check progress",
			{ v: 1, k: "routine", ref: "key" },
			"key",
			undefined,
			() => {
				if (!enabled) throw new Error("Schedule paused.");
			},
		);
		expect(launch).toHaveBeenCalledTimes(pause === "before" ? 0 : 1);
		expect(result.deliveries[0]?.outcome).toBe(pause === "before" ? "failed" : "started");
	} finally {
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it.each([
	["remove", "before"],
	["replace", "before"],
	["remove", "after"],
	["replace", "after"],
] as const)("fences group %s %s final worker admission", async (change, when) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-team-admission-"));
	const store = new PersistentBotTeamStore(dir);
	const concurrent = new PersistentBotTeamStore(dir);
	try {
		store.upsertBot({ agentId: "member" });
		store.upsertBot({ agentId: "other" });
		const team = store.upsertTeam({ teamId: "room", memberAgentIds: ["member", "other"] });
		let enter!: () => void;
		let release!: () => void;
		const started = new Promise<void>((resolve) => {
			enter = resolve;
		});
		const resume = new Promise<void>((resolve) => {
			release = resolve;
		});
		const admitted = vi.fn();
		const manager = { getSessionId: () => "parent", captureBranchContext: () => () => {} };
		const dispatch = new BotOperatorDispatch(
			{
				getSessionManager: () => manager,
				isDisposed: () => false,
				getSettingsManager: () => ({ getWorkerModelPinPolicy: () => ({ status: "absent" }) }),
			} as never,
			{ runtime: () => "member", bind: vi.fn() } as never,
			{
				getBotTeamStore: () => store,
				invalidateBotViews: () => {},
				listWorkerAgents: () => [],
				getLaneRecords: () => [],
				botSessions: { runsAsSession: () => false },
				startWorkerDelegation: async (request: {
					assertReceiptAdmission: () => void;
					preferredAgentId: string;
				}) => {
					if (when === "after") {
						request.assertReceiptAdmission();
						admitted();
					}
					enter();
					await resume;
					if (when === "before") {
						request.assertReceiptAdmission();
						admitted();
					}
					return {
						started: true,
						record: { agentId: request.preferredAgentId, laneId: request.preferredAgentId },
					};
				},
			} as never,
		);
		const delivery = dispatch.sendOperatorMessageToBot("member", "Check progress", {
			teamId: "room",
			teamIncarnationId: team.incarnationId,
		});
		await Promise.race([
			started,
			delivery.then(() => {
				throw new Error("Worker returned before the admission barrier.");
			}),
		]);
		if (change === "remove") concurrent.setTeamMembers("room", ["other"]);
		else {
			concurrent.deleteTeam("room");
			concurrent.upsertTeam({ teamId: "room", memberAgentIds: ["member", "other"] });
		}
		release();
		if (when === "before") {
			await expect(delivery).rejects.toThrow(/group generation/);
			expect(admitted).not.toHaveBeenCalled();
		} else {
			await expect(delivery).resolves.toMatchObject({ mode: "started", agentId: "member" });
			expect(admitted).toHaveBeenCalledOnce();
		}
	} finally {
		store.dispose();
		concurrent.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});
