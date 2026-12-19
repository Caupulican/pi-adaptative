import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createEmptyUsage } from "@caupulican/pi-ai/usage";
import { expect, it, vi } from "vitest";
import { teamIncarnation } from "../src/core/bots/bot-group-room.ts";
import { BotMail } from "../src/core/bots/bot-mail.ts";
import type { BotSender } from "../src/core/bots/bot-session-host-ports.ts";
import { withTeamMessageDelivery } from "../src/core/delegation/bot-team-routine-helpers.ts";
import { PersistentBotTeamStore } from "../src/core/delegation/persistent-bot-team-store.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { RemoteHub, RemotePreWriteError } from "../src/core/remote/hub.ts";
import { RemoteHubController } from "../src/core/remote/hub-controller.ts";
import { loadIdentity, readHubMachines, renameIdentity } from "../src/core/remote/registry.ts";
import { createBotMailToolDefinition } from "../src/core/tools/bot-mail.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { TerminalWarnings } from "../src/kernel/terminal-warnings.ts";
import { BOT_MAIL_TOOL_NAME } from "../src/kernel/tool-contracts/bot-mail-tool-name.ts";
import { type RpcCommand, type RpcResponse, type RpcRuntimeHost, runRpcMode } from "../src/modes/rpc/rpc-mode.ts";

vi.mock("../src/core/util/http-dispatcher.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/core/util/http-dispatcher.ts")>()),
	disposeHttpDispatcher: async () => {},
}));

function rpcSession() {
	const abort = vi.fn(async () => {});
	const setSessionName = vi.fn<(name: string) => void>();
	const session = {
		abort,
		agent: { subscribe: () => () => {} },
		announceRestoredQueuedInput() {},
		async bindExtensions() {},
		resumeSelfCompaction() {},
		async resumePendingHumanInput() {},
		restoreOrdinaryWorkAfterResume() {},
		setSessionName,
		subscribe: () => () => {},
	};
	return { session: session as unknown as RpcRuntimeHost["session"], abort, setSessionName };
}

it("runs repeated RPC controls and admits an identical queued mutation in the replacement session", async () => {
	const first = rpcSession();
	const replacement = rpcSession();
	let rebind: Parameters<RpcRuntimeHost["setRebindSession"]>[0];
	const runtime = {
		session: first.session,
		isReplacing: false,
		setRebindSession(callback: typeof rebind) {
			rebind = callback;
		},
		async newSession() {
			runtime.session = replacement.session;
			await rebind?.(replacement.session);
			return { cancelled: false };
		},
		async dispose() {},
	};
	const stdin = new PassThrough();
	const exited = Promise.withResolvers<number>();
	const responses = new Map<string, (response: RpcResponse) => void>();
	void runRpcMode(runtime as RpcRuntimeHost, new TerminalWarnings(() => {}), {
		stdin,
		environment: {},
		takeOverStdout() {},
		writeStdout(text) {
			const response = JSON.parse(text) as RpcResponse;
			if (response.type === "response" && response.id !== undefined) responses.get(response.id)?.(response);
		},
		async flushStdout() {},
		async waitForStdoutBackpressure() {},
		stderr() {},
		exit: exited.resolve,
		onTerminationSignal: () => () => {},
		onOutputFailure: () => () => {},
	}).catch(exited.reject);

	const send = (command: RpcCommand & { id: string }) => {
		const { promise, resolve } = Promise.withResolvers<RpcResponse>();
		responses.set(command.id, resolve);
		stdin.write(`${JSON.stringify(command)}\n`);
		return promise;
	};

	try {
		const abort = { type: "abort", id: "stop" } as const;
		expect(await send(abort)).toMatchObject({ success: true });
		expect(await send(abort)).toMatchObject({ success: true });
		expect(first.abort).toHaveBeenCalledTimes(2);

		const rename = { type: "set_session_name", id: "name", name: "Working session" } as const;
		expect(await send(rename)).toMatchObject({ success: true });
		expect(await send(rename)).toMatchObject({ success: true });
		expect(first.setSessionName).toHaveBeenCalledTimes(1);

		const replacing = send({ type: "new_session", id: "new" });
		const renaming = send(rename);
		expect(await replacing).toMatchObject({ success: true });
		expect(await renaming).toMatchObject({ success: true });
		expect(await send(rename)).toMatchObject({ success: true });
		expect(replacement.setSessionName).toHaveBeenCalledExactlyOnceWith(rename.name);
	} finally {
		stdin.end();
		expect(await exited.promise).toBe(0);
	}
});

it("returns the accepted member delivery when another store records a later failure", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-team-delivery-"));
	const first = new PersistentBotTeamStore(dir);
	let concurrent: PersistentBotTeamStore | undefined;
	try {
		first.upsertBot({ agentId: "member" });
		const team = first.upsertTeam({ teamId: "group", memberAgentIds: ["member"] });
		const opened = first.appendScopedTeamMessage(
			{
				messageId: "group-message",
				teamId: team.teamId,
				sender: { kind: "operator" },
				text: "Read this",
				timestamp: 1_000,
				targetAgentIds: ["member"],
				deliveries: [],
			},
			teamIncarnation(team),
		);
		concurrent = new PersistentBotTeamStore(dir);
		expect(concurrent.listTeamMessages(team.teamId)).toEqual([opened]);
		const accepted = { agentId: "member", outcome: "queued", messageId: "member-message" } as const;
		const failed = { agentId: "member", outcome: "failed", detail: "temporarily unavailable" } as const;
		const acceptedMessage = first.recordTeamMessageDelivery(team, opened.messageId, accepted);

		expect(acceptedMessage.deliveries).toEqual([accepted]);
		expect(withTeamMessageDelivery(acceptedMessage, failed)).toBe(acceptedMessage);
		expect(concurrent.recordTeamMessageDelivery(team, opened.messageId, failed)).toEqual(acceptedMessage);
		expect(concurrent.listTeamMessages(team.teamId)).toEqual([acceptedMessage]);

		first.deleteTeam(team.teamId);
		const replacement = first.upsertTeam({ teamId: team.teamId, memberAgentIds: ["member"] });
		const reopened = first.appendScopedTeamMessage(
			{ ...opened, text: "New room", teamIncarnationId: teamIncarnation(replacement) },
			teamIncarnation(replacement),
		);
		const staleWriter = concurrent;
		expect(() => staleWriter.recordTeamMessageDelivery(team, opened.messageId, failed)).toThrow(/replaced/);
		expect(concurrent.listTeamMessages(team.teamId)).toEqual([reopened]);
	} finally {
		concurrent?.dispose();
		first.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("releases a remote claim for a proved pre-write refusal and fences an ambiguous send", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-remote-send-"));
	const store = new PersistentBotTeamStore(dir);
	const controller = new RemoteHubController({ agentDir: dir, getStore: () => store });
	const hub = new RemoteHub({
		agentDir: dir,
		identity: loadIdentity(dir),
		events: { reply() {}, presence() {} },
	});
	Object.assign(controller, { hub });
	vi.spyOn(hub, "isConnected").mockReturnValue(true);
	try {
		// The peer passes preflight, then the hub finds it disconnected at send time.
		expect(() => controller.send("remote-peer", "One message", "retry-key")).toThrow(RemotePreWriteError);
		expect(controller.chat("remote-peer")).toEqual([]);

		const send = vi.spyOn(hub, "send").mockImplementation((_name, _text, id) => id!);
		const id = controller.send("remote-peer", "One message", "retry-key");
		expect(controller.send("remote-peer", "One message", "retry-key")).toBe(id);
		expect(send).toHaveBeenCalledTimes(1);
		expect(controller.chat("remote-peer")).toHaveLength(1);

		send.mockImplementation(() => {
			throw new Error("socket write interrupted");
		});
		expect(() => controller.send("remote-peer", "Another message", "uncertain-key")).toThrow(
			"socket write interrupted",
		);
		expect(() => controller.send("remote-peer", "Another message", "uncertain-key")).toThrow("unresolved claim");
		expect(send).toHaveBeenCalledTimes(2);
		expect(controller.chat("remote-peer")).toHaveLength(1);
	} finally {
		await controller.stop();
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("reuses the Bot Mail reference within one provider request and scopes reused tool IDs to later requests", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-bot-mail-"));
	const store = new PersistentBotTeamStore(dir);
	try {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(dir), dir);
		store.upsertBot({ agentId: "receiver" });
		const sender: BotSender = {
			cwd: () => dir,
			settings: vi.fn<BotSender["settings"]>(),
			hostSessionId: () => manager.getSessionId(),
			hostKeepsFile: () => false,
			warn() {},
			reportUsage: vi.fn<BotSender["reportUsage"]>(),
			chargesHeld: vi.fn<BotSender["chargesHeld"]>(),
			chargesPersisted: () => () => {},
		};
		const refs: string[] = [];
		const mail = new BotMail({
			store: () => store,
			sending: () => ({ branch: manager.getBranch(), sender }),
			runsAsSession: () => true,
			async deliver(agentId, _message, _options, origin) {
				if (origin === "owner" || !origin.ref) throw new Error("Expected a Bot Mail origin reference.");
				refs.push(origin.ref);
				return { agentId, mode: "queued", modelRef: "test-model" };
			},
		});
		const tool = createBotMailToolDefinition(mail.port("sender"), (toolCallId, name) =>
			manager.activeProviderToolInvocationIdentity(toolCallId, name),
		);
		const callId = "reused-call";
		const startRequest = (requestId: string, message: string) => {
			manager.appendRequestSnapshot({
				requestId,
				reason: "initial",
				api: "openai-completions",
				provider: "fixture",
				modelId: "test-model",
				effectiveConfigFingerprint: "config",
				systemFingerprint: "system",
				toolsFingerprint: "tools",
				historyFingerprint: "history",
				messageEntryIds: [],
			});
			const input = { action: "send", to: "receiver", message };
			manager.appendMessage({
				role: "assistant",
				content: [{ type: "toolCall", id: callId, name: BOT_MAIL_TOOL_NAME, arguments: input }],
				api: "openai-completions",
				provider: "fixture",
				model: "test-model",
				usage: createEmptyUsage(),
				stopReason: "toolUse",
				timestamp: Date.now(),
			});
			return input;
		};

		const first = startRequest("request-one", "First message");
		await tool.execute(callId, first, undefined, undefined, {} as Parameters<typeof tool.execute>[4]);
		await tool.execute(callId, first, undefined, undefined, {} as Parameters<typeof tool.execute>[4]);
		const later = startRequest("request-two", "Different message");
		await tool.execute(callId, later, undefined, undefined, {} as Parameters<typeof tool.execute>[4]);

		expect(refs).toHaveLength(3);
		expect(refs[1]).toBe(refs[0]);
		expect(refs[2]).not.toBe(refs[0]);
	} finally {
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("keeps one machine ID across initial naming and rename, and distinguishes an unreadable registry", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-local-identity-"));
	try {
		const first = renameIdentity(dir, "first");
		expect(loadIdentity(dir)).toEqual(first);
		expect(renameIdentity(dir, "second")).toEqual({ ...first, name: "second" });
		expect(loadIdentity(dir).machineId).toBe(first.machineId);
		expect(readHubMachines(dir)).toEqual([]);
		writeFileSync(join(dir, "remote", "machines.json"), "{");
		expect(readHubMachines(dir)).toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
