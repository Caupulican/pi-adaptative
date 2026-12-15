import { Value } from "typebox/value";
import { expect, it, vi } from "vitest";
import { createBotMessageToolDefinition } from "../src/core/tools/bot-message.ts";

function fixture(sessionRootOnly = false) {
	const list = vi.fn((_team?: string, id?: string, offset?: number) => ({
		groups: [{ teamId: "room", name: "Room" }],
		totalGroups: 1,
		peers: [{ agentId: "peer", displayName: "Peer", state: "active", available: true }],
		total: 1,
		openRequests: [{ replyToMessageId: id ?? "request", sender: "peer", untrustedText: `chunk ${offset ?? 0}` }],
		totalOpenRequests: 9,
		nextOffset: (offset ?? 0) + (id ? 4096 : 8),
	}));
	const reply = vi.fn(() => ({ replied: true }));
	const send = vi.fn();
	const askRoot = vi.fn();
	const lead = vi.fn();
	const broker = {
		...(sessionRootOnly ? { sessionRootOnly: true as const } : {}),
		list,
		reply,
		send,
		askRoot,
		lead,
		ownLeader: () => undefined,
		openReplyCount: () => 9,
	};
	const tool = createBotMessageToolDefinition(broker as never);
	const call = (input: unknown) => tool.execute("call", input as never, undefined, undefined, {} as never);
	return { tool, call, list, reply, send, askRoot, lead };
}

it("forwards list pagination and focused request offsets without sending or acknowledging", async () => {
	const f = fixture();
	const page = await f.call({ action: "list", teamId: "room", offset: 8 });
	expect(f.list).toHaveBeenLastCalledWith("room", undefined, 8);
	expect(page.details).toMatchObject({ totalOpenRequests: 9, nextOffset: 16 });
	const chunk = await f.call({ action: "list", teamId: "room", replyToMessageId: "request", offset: 4096 });
	expect(f.list).toHaveBeenLastCalledWith("room", "request", 4096);
	expect(chunk.details).toMatchObject({
		openRequests: [{ replyToMessageId: "request", untrustedText: "chunk 4096" }],
		nextOffset: 8192,
	});
	expect(f.send).not.toHaveBeenCalled();
	expect(f.reply).not.toHaveBeenCalled();
});

it("keeps the session-root schema and execution confined even when validation is bypassed", async () => {
	const f = fixture(true);
	expect(Value.Check(f.tool.parameters, { action: "list", replyToMessageId: "request", offset: 0 })).toBe(true);
	expect(Value.Check(f.tool.parameters, { action: "reply", replyToMessageId: "request", message: "answer" })).toBe(
		true,
	);
	for (const input of [
		{ action: "send", agentId: "peer", message: "hello" },
		{ action: "ask_root", message: "hello" },
		{ action: "list", teamId: "room" },
		{ action: "reply", teamId: "room", replyToMessageId: "request", message: "answer" },
		{ action: "list", agentId: "peer" },
	]) {
		expect(Value.Check(f.tool.parameters, input)).toBe(false);
		await expect(f.call(input)).rejects.toThrow();
	}
	const listed = await f.call({ action: "list", offset: 8 });
	expect(listed.details).toEqual({
		openRequests: [{ replyToMessageId: "request", sender: "peer", untrustedText: "chunk 8" }],
		totalOpenRequests: 9,
		nextOffset: 16,
	});
	await f.call({ action: "reply", replyToMessageId: "request", message: "answer" });
	expect(f.reply).toHaveBeenCalledWith("request", "answer", undefined, "call");
	expect(f.send).not.toHaveBeenCalled();
	expect(f.askRoot).not.toHaveBeenCalled();
	expect(f.lead).not.toHaveBeenCalled();
});

it("refuses invalid list combinations and offsets on every other action", async () => {
	const f = fixture();
	for (const input of [
		{ action: "list", message: "unexpected" },
		{ action: "list", expectReply: false },
		{ action: "list", replyToMessageId: " " },
		{ action: "list", offset: -1 },
		{ action: "list", offset: 0.5 },
		{ action: "list", offset: Number.MAX_SAFE_INTEGER + 1 },
		{ action: "reply", replyToMessageId: "request", message: "answer", offset: 0 },
		{ action: "send", agentId: "peer", message: "question", offset: 0 },
		{ action: "ask_root", message: "question", offset: 0 },
		{ action: "lead", goal: "task", offset: 0 },
	])
		await expect(f.call(input)).rejects.toThrow();
	expect(f.list).not.toHaveBeenCalled();
	expect(f.reply).not.toHaveBeenCalled();
	expect(f.send).not.toHaveBeenCalled();
	expect(f.askRoot).not.toHaveBeenCalled();
	expect(f.lead).not.toHaveBeenCalled();
});
