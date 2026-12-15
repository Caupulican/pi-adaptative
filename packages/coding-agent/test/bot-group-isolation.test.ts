import { describe, expect, it, vi } from "vitest";
import { captureGroupRoomContext } from "../src/core/delegation/bot-group-room.ts";
import { BotGroupWorkerIsolation } from "../src/core/delegation/bot-group-worker-isolation.ts";
import { createBotMessageBroker, createBotMessageDirectory } from "../src/core/delegation/bot-message-directory.ts";
import { assertBotId } from "../src/core/delegation/bot-runtime-bindings.ts";
import { isolatedGroupBotRuntimeId } from "../src/core/delegation/bot-runtime-id.ts";
import { sessionRootAddress } from "../src/core/delegation/session-root-mailbox.ts";

const aliceRuntime = `group-v2-${"a".repeat(32)}`;
const bobRuntime = `group-v2-${"b".repeat(32)}`;

function directory(group: boolean, bobActive = true) {
	const team = { teamId: "room", name: "Room", incarnationId: "one", memberAgentIds: ["alice", "bob"] };
	const bots = ["alice", "bob", "carol"].map((agentId) => ({ agentId, displayName: agentId }));
	const sender = group ? aliceRuntime : "direct-alice";
	const manager = { getSessionId: () => "root", captureBranchContext: () => () => {} };
	const store = {
		reload: () => false,
		getTeam: (id: string) => (id === team.teamId ? team : undefined),
		listTeams: () => [team],
		getBot: (id: string) => bots.find((bot) => bot.agentId === id),
		listBots: () => bots,
		appendScopedTeamMessage: vi.fn(),
	};
	const contexts = new Map([
		[aliceRuntime, { agentId: "alice", teamId: "room", teamIncarnationId: "one" }],
		[bobRuntime, { agentId: "bob", teamId: "room", teamIncarnationId: "one" }],
		["direct-alice", { agentId: "alice", teamId: undefined, teamIncarnationId: undefined }],
	]);
	const host = {
		getSessionManager: () => manager,
		isDisposed: () => false,
		getBotTeamStore: () => store,
		invalidateBotViews: vi.fn(),
		botBindings: {
			generationContext: (id: string) => contexts.get(id) ?? { agentId: id },
			runtime: (id: string, teamId?: string) =>
				teamId ? (id === "alice" ? aliceRuntime : bobRuntime) : `direct-${id}`,
		},
		botSessions: { runsAsSession: () => true, stateOf: () => "running" },
		listWorkerAgents: () => [
			{ agentId: sender, attemptId: "attempt", dispatch: "running", status: "registered" },
			...(bobActive ? [{ agentId: bobRuntime, dispatch: "running", status: "registered", activity: "active" }] : []),
		],
		startGroupPeer: vi.fn(
			async (
				_alias: string,
				_team: string,
				_incarnation: string,
				_message: string,
				_peer: unknown,
				assertCurrent: () => void,
			) => {
				assertCurrent();
				return { started: true, steering: false, messageId: "message-1" };
			},
		),
	};
	return { directory: createBotMessageDirectory(host as never, sender, "attempt"), team, host, store };
}

describe("bot group isolation", () => {
	it("refreshes only activity before the current message in the same room incarnation", () => {
		const team = { teamId: "room", incarnationId: "one", memberAgentIds: [] };
		const message = (messageId: string, incarnation: string, timestamp: number) => ({
			messageId,
			teamIncarnationId: incarnation,
			sender: { kind: "operator" },
			text: messageId,
			timestamp,
		});
		const messages = [
			message("old", "old", 1),
			message("prior", "one", 2),
			message("anchor", "one", 3),
			message("later", "one", 4),
		];
		const snapshot = captureGroupRoomContext(team as never, messages as never, undefined, 2);
		expect(snapshot).toContain("prior");
		expect(snapshot).not.toMatch(/old|anchor|later/);
	});

	it("reserves isolated runtime identities from bot names and scopes keyed identities", () => {
		const first = isolatedGroupBotRuntimeId("bot:room:one:message");
		expect(isolatedGroupBotRuntimeId("bot:room:one:message")).toBe(first);
		expect(isolatedGroupBotRuntimeId("bot:room:two:message")).not.toBe(first);
		expect(() => assertBotId(first)).toThrow(/runtime/);
	});

	it("keeps descendants inside their group root and withholds root memory and unscoped peer messaging", () => {
		const isolation = new BotGroupWorkerIsolation(
			(id) => id === aliceRuntime,
			(id) => (id === "child" ? aliceRuntime : undefined),
		);
		const plan = {
			readMemory: true,
			toolManifests: [
				{ toolName: "zoom", capabilities: ["memory.query"] },
				{ toolName: "bot_message", capabilities: ["workflow.message"] },
				{ toolName: "bot_mail", capabilities: ["workflow.message"] },
				{ toolName: "read", capabilities: ["filesystem.read"] },
			],
			requiredCapabilities: ["memory.query", "workflow.message", "filesystem.read"],
		};
		expect(isolation.root("child")).toBe(aliceRuntime);
		expect(isolation.plan(plan as never, false).toolManifests.map((tool) => tool.toolName)).toEqual([
			"bot_message",
			"read",
		]);
		const child = isolation.plan(plan as never, true);
		expect(child.toolManifests.map((tool) => tool.toolName)).toEqual(["read"]);
		expect(child.requiredCapabilities).toEqual(["filesystem.read"]);
		expect(child.readMemory).toBe(false);
	});

	it("does not advertise direct peers that the sender cannot reach", () => {
		const { directory: direct } = directory(false);
		expect(direct.list().peers).toEqual([]);
		expect(() => direct.resolve("carol")).toThrow(/conversation admitted/);
	});

	it("routes a session-hosted member through its group worker and binds replies to the room", () => {
		const { directory: group, team } = directory(true);
		expect(group.list().peers).toMatchObject([{ agentId: "bob", available: true }]);
		expect(group.resolve("bob")).toEqual({ kind: "worker", runtime: bobRuntime });
		expect(() => group.resolve("carol")).toThrow(/conversation admitted/);
		expect(() => group.authorizeReply("team:other:one", sessionRootAddress("root"))).toThrow(/another conversation/);
		expect(() => group.authorizeReply("team:room:one", sessionRootAddress("root"))).not.toThrow();
		team.incarnationId = "two";
		expect(() => group.list()).toThrow(/membership was removed/);
		team.incarnationId = "one";
		team.memberAgentIds = ["bob"];
		expect(() => group.list()).toThrow(/membership was removed/);
	});

	it("admits an inactive group peer with the original sender, thread, reply bit and replay key", async () => {
		const { directory: group, host, store } = directory(true, false);
		const broker = createBotMessageBroker(group, {
			senderAgentId: aliceRuntime,
			idempotencyKey: () => "stable-invocation",
			control: {
				senderTurn: () => undefined,
				senderTurnOrigin: () => undefined,
				senderReceiptOrigin: () => ({ sessionId: "root", leafId: "leaf" }),
			} as never,
		});
		expect(group.resolve("bob")).toEqual({ kind: "group-inactive", agentId: "bob" });
		expect(group.list().peers).toMatchObject([{ agentId: "bob", available: true }]);
		expect(await broker.send("bob", "check queue", true, "call")).toMatchObject({ messageId: "message-1" });
		expect(host.startGroupPeer).toHaveBeenCalledWith(
			"bob",
			"room",
			"one",
			"check queue",
			expect.objectContaining({
				senderAgentId: aliceRuntime,
				threadId: "team:room:one",
				expectReply: true,
				replayKey: "stable-invocation",
			}),
			expect.any(Function),
		);
		expect(store.appendScopedTeamMessage).toHaveBeenCalledOnce();
	});

	it("classifies messages to an active group peer as peer evidence", async () => {
		const { directory: group } = directory(true);
		const messageWorkerPeer = vi.fn(() => ({ started: true, steering: false, messageId: "active-message" }));
		const broker = createBotMessageBroker(group, {
			senderAgentId: aliceRuntime,
			idempotencyKey: () => "stable-invocation",
			control: { messageWorkerPeer, senderTurn: () => undefined } as never,
		});
		await broker.send("bob", "check queue", true, "call");
		expect(messageWorkerPeer).toHaveBeenCalledWith(
			bobRuntime,
			"check queue",
			expect.objectContaining({
				senderAgentId: aliceRuntime,
				threadId: "team:room:one",
				expectReply: true,
				idempotencyKey: "stable-invocation",
				externalEvidence: true,
			}),
		);
	});

	it("does not mail a goal's work to a separately hosted bot session", async () => {
		const { directory: direct, team } = directory(false);
		team.memberAgentIds = [];
		const broker = createBotMessageBroker(direct, {
			senderAgentId: "direct-alice",
			idempotencyKey: () => "invocation",
			control: { senderTurn: () => ({ objectiveId: "delegation-one" }) } as never,
		});
		await expect(broker.send("carol", "work", false, "call")).rejects.toThrow(/authority ceiling/);
	});
});
