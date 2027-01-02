import "./setup-tool-catalog.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { enqueueBotInbox, readBotInbox } from "../src/core/bots/bot-inbox.ts";
import { rootAskMail } from "../src/core/bots/bot-mail.ts";
import { RootBots, type RootBotsPorts } from "../src/core/bots/root-bots.ts";
import type { BackgroundLaneControllerDeps } from "../src/core/orchestration/background-lane-deps.ts";

it("preserves each public ask's identity across a reconstructed root host", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-root-ask-"));
	const mailRefs: string[] = [];
	const session = { getSessionId: () => "session-a", getSessionFile: () => undefined };
	const deps = {
		getSessionManager: () => session,
		getTimers: () => ({ port: () => ({ now: () => 0 }) }),
	} as unknown as BackgroundLaneControllerDeps;
	const send = vi.fn(async (agentId: string, message: string, options: { idempotencyKey?: string }) => {
		const mail = rootAskMail(session.getSessionId(), [], message, options.idempotencyKey);
		mailRefs.push(mail.origin.ref!);
		enqueueBotInbox(dir, {
			agentId,
			text: mail.prompt,
			origin: mail.origin,
			at: Date.now(),
			from: { pid: 123, cwd: dir },
		});
	});
	const ports = {
		send,
		leaders: () => ({ currentFor: () => undefined }),
		tool: () => ({ create: vi.fn(), list: vi.fn(), retire: vi.fn(), lead: vi.fn() }),
	} as unknown as RootBotsPorts;
	const invoke = (host: RootBots, id: string) =>
		host
			.toolDefinition()
			.execute(id, { action: "ask", agentId: "helper", message: "Inspect it" }, undefined, undefined, {} as never);
	try {
		await invoke(new RootBots(deps, ports), "call-a");
		await invoke(new RootBots(deps, ports), "call-a");
		await invoke(new RootBots(deps, ports), "call-b");
		expect(mailRefs[0]).toBe(mailRefs[1]);
		expect(mailRefs[2]).not.toBe(mailRefs[0]);
		expect(send.mock.calls[0]![2].idempotencyKey).toBeTruthy();
		const waiting = readBotInbox(dir, "helper", () => {}).map((item) => item.message.origin?.ref);
		expect(waiting).toHaveLength(2);
		expect(waiting).toEqual(expect.arrayContaining([mailRefs[0], mailRefs[2]]));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("keeps the existing linked leader update key", async () => {
	const update = vi.fn(async () => {});
	const send = vi.fn();
	const deps = {
		getSessionManager: () => ({ getSessionId: () => "session-a" }),
		getTimers: () => ({ port: () => ({ now: () => 0 }) }),
	} as unknown as BackgroundLaneControllerDeps;
	const ports = {
		send,
		leaders: () => ({ currentFor: () => ({ charter: { envelope: { chain: [{ machineId: "remote" }] } } }), update }),
		tool: () => ({ create: vi.fn(), list: vi.fn(), retire: vi.fn(), lead: vi.fn() }),
	} as unknown as RootBotsPorts;
	await new RootBots(deps, ports)
		.toolDefinition()
		.execute("call-a", { action: "ask", agentId: "leader", message: "Continue" }, undefined, undefined, {} as never);
	expect(update).toHaveBeenCalledWith("leader", "Continue", undefined, "call-a");
	expect(send).not.toHaveBeenCalled();
});
