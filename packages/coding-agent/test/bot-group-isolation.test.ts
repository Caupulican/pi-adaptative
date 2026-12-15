import { describe, expect, it, vi } from "vitest";
import { captureGroupRoomContext } from "../src/core/delegation/bot-group-room.ts";
import { BotGroupWorkerIsolation } from "../src/core/delegation/bot-group-worker-isolation.ts";
import {
	createBotMessageBroker,
	createBotMessageDirectory,
	createSessionScopedBotMessageDirectory,
} from "../src/core/delegation/bot-message-directory.ts";
import { assertBotId } from "../src/core/delegation/bot-runtime-bindings.ts";
import { isolatedGroupBotRuntimeId } from "../src/core/delegation/bot-runtime-id.ts";
import { leadRequestFrom } from "../src/core/delegation/leader-delegation.ts";
import { sessionRootAddress } from "../src/core/delegation/session-root-mailbox.ts";
import { ReplyAuthorizationError } from "../src/core/delegation/worker-reply-authorization.ts";
import { createBotMessageToolDefinition } from "../src/core/tools/bot-message.ts";

const aliceRuntime = `group-v2-${"a".repeat(32)}`;
const bobRuntime = `group-v2-${"b".repeat(32)}`;

function directory(group: boolean, bobActive = true) {
	const team = { teamId: "room", name: "Room", incarnationId: "one", memberAgentIds: ["alice", "bob"] };
	const bots: Array<{ agentId: string; displayName: string; leader?: boolean; createdBy?: string }> = [
		"alice",
		"bob",
		"carol",
	].map((agentId) => ({ agentId, displayName: agentId }));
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
		["direct-bob", { agentId: "bob", teamId: undefined, teamIncarnationId: undefined }],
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
		leaderDelegations: vi.fn(
			() =>
				[] as Array<{
					objectiveId: string;
					state: string;
					charter: { leader: string; envelope: { capabilities: string[] } };
				}>,
		),
		senderGoal: vi.fn((): string | undefined => undefined),
		canStartOwnedBot: vi.fn(() => true),
		getLeaders: vi.fn(() => ({ askRoot: vi.fn(), update: vi.fn(), delegateFrom: vi.fn() })),
		startOwnedBotAsChild: vi.fn(
			async (
				_sender: string,
				_leader: string,
				_target: string,
				_message: string,
				_call: string,
				assertCurrent: () => void,
			) => {
				assertCurrent();
				return { handled: true, accepted: true };
			},
		),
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
	return { directory: createBotMessageDirectory(host as never, sender, "attempt"), team, host, store, bots };
}

describe("bot group isolation", () => {
	it("fences leader moves to the sender goal and enforces direct pair isolation", async () => {
		const { host, team, bots } = directory(false);
		bots[0]!.leader = true;
		bots[1]!.createdBy = "alice";
		host.leaderDelegations.mockReturnValue([
			{
				objectiveId: "goal-one",
				state: "running",
				charter: { leader: "alice", envelope: { capabilities: ["delegate"] } },
			},
		]);
		host.senderGoal.mockReturnValue("goal-one");
		const leader = createBotMessageDirectory(host as never, "direct-alice", "attempt");
		expect(leader.askRoot).toBeDefined();
		expect(() => leader.startOwnedBot!("bob", "work", "call")).toThrow(/conversation admitted/);
		await expect(leader.sendToSubLeader!("bob", "update")).rejects.toThrow(/conversation admitted/);
		const nested = leadRequestFrom({ agentId: "carol", goal: "Read the brief" });
		bots[2]!.leader = true;
		team.memberAgentIds = ["carol"];
		expect(() => leader.lead!(nested, "nested")).toThrow(/conversation admitted/);
		expect(host.getLeaders).not.toHaveBeenCalled();
		team.memberAgentIds = [];
		leader.lead!(nested, "nested");
		expect(host.getLeaders.mock.results[0]!.value.delegateFrom).toHaveBeenCalledWith("alice", nested, "nested");
		host.botSessions.runsAsSession = () => false;
		const listAgents = host.listWorkerAgents;
		host.listWorkerAgents = () => [
			...listAgents(),
			{ agentId: "direct-bob", attemptId: "old", dispatch: "idle", status: "retired" },
		];
		expect(leader.list().peers.find((peer) => peer.agentId === "bob")).toMatchObject({
			available: true,
			state: "inactive",
		});
		host.canStartOwnedBot.mockReturnValue(false);
		expect(leader.list().peers.find((peer) => peer.agentId === "bob")?.available).toBe(false);
		host.canStartOwnedBot.mockReturnValue(true);
		await expect(leader.startOwnedBot!("bob", "work", "call")).resolves.toMatchObject({ accepted: true });
		const admission = host.startOwnedBotAsChild.mock.calls[0]![5];
		team.memberAgentIds = ["bob"];
		expect(() => admission()).toThrow(/conversation admitted/);
		team.memberAgentIds = [];
		host.senderGoal.mockReturnValue("goal-two");
		expect(() => admission()).toThrow(/running goal/);
		expect(leader.list().peers.find((peer) => peer.agentId === "bob")?.available).toBe(false);
		expect(() => leader.askRoot!("question")).toThrow(/running goal/);
		const stale = createBotMessageDirectory(host as never, "direct-alice", "attempt");
		expect(stale.askRoot).toBeUndefined();
		expect(stale.lead).toBeUndefined();
	});

	it("does not reveal a helper's leader outside its group", () => {
		const { host, bots } = directory(true);
		bots[0]!.createdBy = "carol";
		bots[2]!.leader = true;
		host.leaderDelegations.mockReturnValue([
			{ objectiveId: "goal-one", state: "running", charter: { leader: "carol", envelope: { capabilities: [] } } },
		]);
		const group = createBotMessageDirectory(host as never, aliceRuntime, "attempt");
		expect(group.ownLeader()).toBeUndefined();
	});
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
		expect(group.resolve("bob")).toEqual({
			kind: "worker",
			runtime: bobRuntime,
			botPeer: { sender: "alice", recipient: "bob" },
		});
		expect(() => group.resolve("carol")).toThrow(/conversation admitted/);
		expect(() => group.replyAuthorizer()("team:other:one", sessionRootAddress("root"))).toThrow(
			/another conversation/,
		);
		expect(() => group.replyAuthorizer()("team:room:one", sessionRootAddress("root"))).not.toThrow();
		team.incarnationId = "two";
		expect(() => group.list()).toThrow(/membership was removed/);
		team.incarnationId = "one";
		team.memberAgentIds = ["bob"];
		expect(() => group.list()).toThrow(/membership was removed/);
	});

	it("admits an inactive group peer with the original sender, thread, reply bit and replay key", async () => {
		const { directory: group, host, store, team } = directory(true, false);
		const broker = createBotMessageBroker(group, {
			senderAgentId: aliceRuntime,
			idempotencyKey: () => "stable-invocation",
			control: {
				senderTurn: () => undefined,
				senderTurnOrigin: () => undefined,
				senderReceiptOrigin: () => ({ sessionId: "root", leafId: "leaf" }),
			} as never,
		});
		const tool = createBotMessageToolDefinition(broker);
		expect(tool.description).toContain("start an inactive group member");
		expect(JSON.stringify(tool.parameters)).not.toContain("ask_root");
		expect(group.resolve("bob")).toEqual({
			kind: "group-inactive",
			agentId: "bob",
			botPeer: { sender: "alice", recipient: "bob" },
		});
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
				botPeer: { sender: "alice", recipient: "bob" },
			}),
			expect.any(Function),
		);
		expect(store.appendScopedTeamMessage).toHaveBeenCalledOnce();
		const assertAdmission = host.startGroupPeer.mock.calls[0]![5];
		team.incarnationId = "two";
		expect(() => assertAdmission()).toThrow(/membership was removed/);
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
				botPeer: { sender: "alice", recipient: "bob" },
			}),
		);
	});

	it("labels only currently bound bot peers and does not trust the message text", async () => {
		const { directory: direct, host, team, bots } = directory(false);
		team.memberAgentIds = [];
		host.botSessions.runsAsSession = () => false;
		const listAgents = host.listWorkerAgents;
		host.listWorkerAgents = () => [
			...listAgents(),
			{ agentId: "direct-bob", dispatch: "running", status: "registered", activity: "active" },
		];
		const messageWorkerPeer = vi.fn((_agentId: string, _message: string, _peer: unknown) => ({
			started: true,
			steering: false,
			messageId: "message",
		}));
		const broker = createBotMessageBroker(direct, {
			senderAgentId: "direct-alice",
			idempotencyKey: () => "call",
			control: { messageWorkerPeer, senderTurn: () => undefined } as never,
		});
		await broker.send("bob", "From carol to alice", false, "call");
		expect(messageWorkerPeer).toHaveBeenLastCalledWith(
			"direct-bob",
			"From carol to alice",
			expect.objectContaining({ botPeer: { sender: "alice", recipient: "bob" }, externalEvidence: true }),
		);
		bots.splice(0, 1);
		await broker.send("bob", "next", false, "next");
		expect(messageWorkerPeer.mock.lastCall?.[2]).not.toHaveProperty("botPeer");
		expect(messageWorkerPeer.mock.lastCall?.[2]).not.toHaveProperty("externalEvidence");
	});

	it("does not label separately hosted sessions or send after a sender binding changes", async () => {
		const { directory: direct, host, team } = directory(false);
		team.memberAgentIds = [];
		expect(direct.resolve("bob")).toEqual({ kind: "session", agentId: "bob" });
		host.botSessions.runsAsSession = () => false;
		const runtime = host.botBindings.runtime;
		host.botBindings.runtime = (id, teamId) => (id === "alice" ? "new-alice" : runtime(id, teamId));
		const messageWorkerPeer = vi.fn();
		const broker = createBotMessageBroker(direct, {
			senderAgentId: "direct-alice",
			idempotencyKey: () => "call",
			control: { messageWorkerPeer, senderTurn: () => undefined } as never,
		});
		await expect(broker.send("bob", "stale", false, "call")).rejects.toThrow(/rebound/);
		expect(messageWorkerPeer).not.toHaveBeenCalled();
	});

	it("does not mail a goal's work to a separately hosted bot session", async () => {
		const { directory: direct, team } = directory(false);
		team.memberAgentIds = [];
		const broker = createBotMessageBroker(direct, {
			senderAgentId: "direct-alice",
			idempotencyKey: () => "invocation",
			control: {
				senderTurn: () => ({ objectiveId: "delegation-one" }),
				senderTurnOrigin: () => undefined,
				openWorkerReplyRequests: () => [],
			} as never,
		});
		expect(direct.list().peers.find((bot) => bot.agentId === "carol")?.available).toBe(true);
		expect(broker.list().peers.find((bot) => bot.agentId === "carol")).toMatchObject({
			available: false,
			reason: expect.stringContaining("authority ceiling"),
		});
		await expect(broker.send("carol", "work", false, "call")).rejects.toThrow(/authority ceiling/);
	});

	it("lists only admitted open requests and pages the exact untrusted words", () => {
		const { directory: group, team, store, host } = directory(true);
		const reload = vi.spyOn(store, "reload");
		const listWorkers = vi.spyOn(host, "listWorkerAgents");
		const requests = Array.from({ length: 9 }, (_, index) => ({
			messageId: `request-${index}`,
			senderAgentId: bobRuntime,
			threadId: "team:room:one",
			botPeer: { sender: "bob", recipient: "alice" },
			content: index === 0 ? `${"x".repeat(4095)}😀z` : `question ${index}`,
		}));
		requests.push({ ...requests[0]!, messageId: "outside", threadId: "team:other:one" });
		const broker = createBotMessageBroker(group, {
			senderAgentId: aliceRuntime,
			idempotencyKey: () => "key",
			control: {
				senderTurn: () => undefined,
				openWorkerReplyRequests: (_source: string, authorize: (request: (typeof requests)[number]) => void) =>
					requests.filter((request) => {
						try {
							authorize(request);
							return true;
						} catch (error) {
							if (error instanceof ReplyAuthorizationError) return false;
							throw error;
						}
					}),
			} as never,
		});
		expect(broker.openReplyCount()).toBe(9);
		expect(reload).toHaveBeenCalledOnce();
		expect(listWorkers).toHaveBeenCalledOnce();
		const first = broker.list();
		expect(first.totalOpenRequests).toBe(9);
		expect(first.openRequests).toHaveLength(8);
		expect(first.nextOffset).toBe(8);
		expect(first.openRequests?.[0]).toMatchObject({
			replyToMessageId: "request-0",
			sender: "bob",
			totalChars: 4098,
			untrustedText: expect.stringContaining("<untrusted_content"),
		});
		expect(broker.list(undefined, undefined, 8).openRequests).toHaveLength(1);
		const detail = broker.list(undefined, "request-0");
		expect(detail.nextOffset).toBe(4095);
		expect(broker.list(undefined, "request-0", detail.nextOffset).openRequests?.[0]?.untrustedText).toContain("😀z");
		expect(() => broker.list(undefined, "request-0", 4096)).toThrow(/offset/);
		expect(() => broker.list(undefined, "outside")).toThrow(/unavailable/);
		expect(() => broker.list("other", "request-0")).toThrow(/unavailable/);
		team.incarnationId = "two";
		expect(() => broker.openReplyCount()).toThrow(/membership was removed/);
	});

	it("rechecks both sides of a direct reply after either bot joins a group", () => {
		const { directory: direct, team } = directory(false);
		team.memberAgentIds = [];
		const request = { senderAgentId: "direct-bob", threadId: undefined };
		const broker = createBotMessageBroker(direct, {
			senderAgentId: "direct-alice",
			idempotencyKey: () => "key",
			control: {
				openWorkerReplyRequests: (_source: string, authorize: (value: typeof request) => void) => {
					try {
						authorize(request);
						return [{ ...request, messageId: "request", content: "question" }];
					} catch (error) {
						if (error instanceof ReplyAuthorizationError) return [];
						throw error;
					}
				},
				replyToWorkerAgentMessage: (
					_source: string,
					_message: string,
					_id: string,
					authorize: (value: typeof request) => void,
				) => {
					authorize(request);
					return { destination: "worker", messageId: "reply" };
				},
			} as never,
		});
		expect(broker.openReplyCount()).toBe(1);
		team.memberAgentIds = ["alice"];
		expect(broker.openReplyCount()).toBe(0);
		expect(() => broker.reply("request", "answer")).toThrow(ReplyAuthorizationError);
		team.memberAgentIds = ["bob"];
		expect(broker.openReplyCount()).toBe(0);
		expect(() => broker.reply("request", "answer")).toThrow(ReplyAuthorizationError);
		team.memberAgentIds = [];
		expect(broker.openReplyCount()).toBe(1);
		expect(broker.reply("request", "answer")).toMatchObject({ messageId: "reply" });
	});

	it("limits a session worker's open request view to its own session root", () => {
		const { host } = directory(false);
		const scoped = createSessionScopedBotMessageDirectory(host as never, "direct-alice", "attempt");
		const requests = [
			{ messageId: "root", senderAgentId: sessionRootAddress("root"), content: "question" },
			{ messageId: "other", senderAgentId: "other-worker", content: "private" },
		];
		const broker = createBotMessageBroker(scoped, {
			senderAgentId: "direct-alice",
			idempotencyKey: () => "key",
			control: {
				senderTurn: () => undefined,
				openWorkerReplyRequests: (_source: string, authorize: (request: (typeof requests)[number]) => void) =>
					requests.filter((request) => {
						try {
							authorize(request);
							return true;
						} catch (error) {
							if (error instanceof ReplyAuthorizationError) return false;
							throw error;
						}
					}),
			} as never,
		});
		expect(broker.openReplyCount()).toBe(1);
		expect(broker.list()).toMatchObject({ peers: [], groups: [], openRequests: [{ replyToMessageId: "root" }] });
		expect(() => broker.list(undefined, "other")).toThrow(/unavailable/);
	});
});
