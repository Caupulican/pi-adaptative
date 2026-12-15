import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	botInboxHoldsMail,
	enqueueBotInbox,
	holdBotInboxRefusal,
	markBotInboxMailGiven,
	readBotInbox,
	readBotInboxGiven,
	readBotInboxRefusals,
	readBotInboxRefusing,
	settleBotInboxRefusal,
} from "../src/core/bots/bot-inbox.ts";
import { BotInboxDrain } from "../src/core/bots/bot-inbox-drain.ts";
import { settleReturnedMail } from "../src/core/bots/bot-mail-replies.ts";
import { submitBotPrompt } from "../src/core/bots/bot-origin-submission.ts";
import type { BotSessionEntry } from "../src/core/bots/bot-session-load.ts";
import { agentMailTurnOrigin } from "../src/core/turn-origin.ts";
import { type SessionEntry, sessionEntryHeader } from "../src/kernel/session/session-entries.ts";
import type { AgentMessage } from "../src/kernel/types.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const origin = agentMailTurnOrigin({
	from: "bot:alice",
	hop: 1,
	ref: "mail:one",
	shown: "question",
	thirdParty: false,
});
const unreadable = () => {};
const question: SessionEntry = {
	...sessionEntryHeader("question", null),
	type: "message",
	message: { role: "user", content: "question", timestamp: 1 },
	turnOrigin: origin,
};

function answer(message: AgentMessage): SessionEntry {
	return { ...sessionEntryHeader("response", "question"), type: "message", message };
}

it("keeps a refused mail out of the runnable queue until its negative reply is accepted", () => {
	const dir = mkdtempSync(join(tmpdir(), "bot-refusal-"));
	dirs.push(dir);
	const item = enqueueBotInbox(dir, {
		agentId: "bob",
		text: "question",
		at: 1_700_000_000_000,
		from: { pid: 1, cwd: "/tmp" },
		origin,
	});
	holdBotInboxRefusal(item, "the owner stopped it", 1_700_000_000_001);
	expect(readBotInbox(dir, "bob", unreadable)).toHaveLength(0);
	expect(botInboxHoldsMail(dir, "bob", origin.ref!)).toBe(true);
	const [pending] = readBotInboxRefusing(dir, "bob", unreadable);
	expect(pending?.message.reason).toBe("the owner stopped it");
	settleBotInboxRefusal(pending!);
	expect(botInboxHoldsMail(dir, "bob", origin.ref!)).toBe(false);
	const replay = { agentId: "bob", text: "question", at: 1_700_000_000_002, from: { pid: 2, cwd: "/other" }, origin };
	const receipt = enqueueBotInbox(dir, replay);
	expect(receipt.file).toContain(".mail.refused.json");
	expect(readBotInbox(dir, "bob", unreadable)).toHaveLength(0);
	expect(() => enqueueBotInbox(dir, { ...replay, text: "different question" })).toThrow(/different input/);
	const otherSender = agentMailTurnOrigin({
		from: "bot:other",
		hop: 1,
		ref: origin.ref!,
		shown: "question",
		thirdParty: false,
	});
	expect(() => enqueueBotInbox(dir, { ...replay, origin: otherSender })).toThrow(/different input/);
});

it("reconstructs a bot reply from the transcript, uses the same reply id and propagates delivery failures", async () => {
	const dir = mkdtempSync(join(tmpdir(), "bot-answer-snapshot-"));
	dirs.push(dir);
	const incoming = enqueueBotInbox(dir, {
		agentId: "bob",
		text: "question",
		at: 1_700_000_000_000,
		from: { pid: 1, cwd: "/tmp" },
		origin,
	});
	markBotInboxMailGiven(incoming);
	const item = readBotInboxGiven(dir, "bob", unreadable)[0]!;
	const assistant = {
		role: "assistant",
		stopReason: "stop",
		content: [{ type: "text", text: "saved answer" }],
		timestamp: 2,
	} as AgentMessage;
	const deliver = vi
		.fn()
		.mockRejectedValueOnce(new Error("inbox full"))
		.mockResolvedValue({ agentId: "alice", mode: "queued", messageId: "1" });
	const host = { replyToRoot: vi.fn(), meteredSpendOf: () => 0, warn: vi.fn(), deliver };
	const turn = { agentId: "bob", branch: [question, answer(assistant)] };
	await expect(settleReturnedMail(host, turn, origin, item)).rejects.toThrow("inbox full");
	const persisted = readBotInboxGiven(dir, "bob", unreadable)[0]!;
	const changedTurn = { ...turn, branch: [question] };
	await settleReturnedMail(host, changedTurn, origin, persisted);
	expect(deliver).toHaveBeenCalledTimes(2);
	expect(deliver.mock.calls[1]?.[1]).toContain("saved answer");
	expect(deliver.mock.calls[1]?.[3].ref).toBe("reply:one");
	expect(deliver.mock.calls[0]?.[3].ref).toBe("reply:one");
});

it("does not answer a reply and explains a turn without final words", async () => {
	const deliver = vi.fn().mockResolvedValue({ agentId: "alice", mode: "queued", messageId: "1" });
	const host = { replyToRoot: vi.fn(), meteredSpendOf: () => 0, warn: vi.fn(), deliver };
	const turn = { agentId: "bob", branch: [question] };
	await settleReturnedMail(host, turn, origin);
	expect(deliver.mock.calls[0]?.[1]).toContain("ended without an answer");
	await settleReturnedMail(host, turn, { ...origin, ref: "reply:one" });
	expect(deliver).toHaveBeenCalledTimes(1);
});

it("keeps a given mail and schedules a retry when reply delivery fails", async () => {
	const dir = mkdtempSync(join(tmpdir(), "bot-given-retry-"));
	dirs.push(dir);
	const item = enqueueBotInbox(dir, {
		agentId: "bob",
		text: "question",
		at: 1_700_000_000_000,
		from: { pid: 1, cwd: "/tmp" },
		origin,
	});
	markBotInboxMailGiven(item);
	const setTimeout = vi.fn(() => 1);
	const settleGiven = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
	const drain = new BotInboxDrain({
		agentDir: () => dir,
		timers: () => ({ now: () => 1_700_000_000_001, setTimeout, clearTimeout: vi.fn() }),
		watching: () => true,
		hosted: () => ["bob"],
		give: vi.fn(),
		settleGiven,
		refuseMail: () => true,
		busy: () => false,
		takeStops: () => true,
		warn: vi.fn(),
		changed: vi.fn(),
	});
	await drain.drain("bob");
	expect(readBotInboxGiven(dir, "bob", unreadable)).toHaveLength(1);
	expect(setTimeout).toHaveBeenCalledWith(expect.any(Function), 5_000);
	await drain.drain("bob");
	expect(readBotInboxGiven(dir, "bob", unreadable)).toHaveLength(0);
	drain.stop();
});

it("does not settle a refusal until its sender accepts the negative answer", async () => {
	const dir = mkdtempSync(join(tmpdir(), "bot-refusal-retry-"));
	dirs.push(dir);
	const item = enqueueBotInbox(dir, {
		agentId: "bob",
		text: "question",
		at: 1_700_000_000_000,
		from: { pid: 1, cwd: "/tmp" },
		origin,
	});
	holdBotInboxRefusal(item, "stopped", 1_700_000_000_001);
	const refuseMail = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
	const drain = new BotInboxDrain({
		agentDir: () => dir,
		timers: () => ({ now: () => 1_700_000_000_001, setTimeout: () => 1, clearTimeout: vi.fn() }),
		watching: () => true,
		hosted: () => ["bob"],
		give: vi.fn(),
		settleGiven: () => true,
		refuseMail,
		busy: () => false,
		takeStops: () => true,
		warn: vi.fn(),
		changed: vi.fn(),
	});
	await drain.drain("bob");
	expect(readBotInboxRefusing(dir, "bob", unreadable)).toHaveLength(1);
	expect(readBotInbox(dir, "bob", unreadable)).toHaveLength(0);
	await drain.drain("bob");
	expect(readBotInboxRefusing(dir, "bob", unreadable)).toHaveLength(0);
	expect(refuseMail).toHaveBeenCalledTimes(2);
	drain.stop();
});

it("keeps release refusals durable across a failed delivery and retries without running the mail", async () => {
	const { settleReleasedMail } = await import("../src/core/bots/bot-release-mail.ts");
	const { readBotInboxOwed } = await import("../src/core/bots/bot-inbox.ts");
	const dir = mkdtempSync(join(tmpdir(), "bot-release-mail-"));
	dirs.push(dir);
	const item = enqueueBotInbox(dir, {
		agentId: "bob",
		text: "question",
		at: 1_700_000_000_000,
		from: { pid: 1, cwd: "/tmp" },
		origin,
	});
	markBotInboxMailGiven(item);
	const settle = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
	const ports = {
		agentDir: () => dir,
		now: () => 1_700_000_000_001,
		waiting: (id: string) =>
			readBotInboxOwed(
				dir,
				id,
				() => {},
				() => {},
			),
		settle,
		warn: vi.fn(),
		changed: vi.fn(),
	};
	await expect(settleReleasedMail(ports, "bob")).rejects.toThrow(/waiting for delivery/);
	expect(readBotInbox(dir, "bob", unreadable)).toHaveLength(0);
	expect(readBotInboxRefusing(dir, "bob", unreadable)).toHaveLength(1);
	await settleReleasedMail(ports, "bob");
	expect(readBotInboxRefusing(dir, "bob", unreadable)).toHaveLength(0);
	expect(settle).toHaveBeenCalledTimes(2);
});

it("settles a permanently undeliverable bot answer and keeps transient failures retryable", async () => {
	const { BotMailAnswering } = await import("../src/core/bots/bot-mail-replies.ts");
	const { BotReplyUndeliverable } = await import("../src/core/bots/bot-inbox-send.ts");
	const deliver = vi
		.fn()
		.mockRejectedValueOnce(new BotReplyUndeliverable(() => "recipient retired"))
		.mockRejectedValueOnce(new Error("temporary read error"));
	const warn = vi.fn();
	const answers = new BotMailAnswering({
		agentDir: () => "/tmp",
		now: () => 1,
		deliver,
		warn,
	});
	expect(await answers.refuse("bob", origin, "released")).toBe(true);
	expect(await answers.refuse("bob", origin, "released")).toBe(false);
	expect(warn).toHaveBeenCalledTimes(2);
});

it("refuses a group message queued by an older host before prompting the private chat", async () => {
	const prompt = vi.fn();
	const entry = { agentId: "bob", session: { prompt } } as unknown as BotSessionEntry;
	await expect(
		submitBotPrompt(
			{ agentDir: vi.fn(), store: vi.fn(), timers: vi.fn() },
			entry,
			"group task",
			true,
			{ ...origin, from: "group:audit:incarnation" },
			vi.fn(),
		),
	).rejects.toThrow(/group|grupo/i);
	expect(prompt).not.toHaveBeenCalled();
});

it("never sends tool narration or the answer to a later owner input as a bot reply", async () => {
	const deliver = vi.fn().mockResolvedValue({ agentId: "alice", mode: "queued", messageId: "1" });
	const host = { replyToRoot: vi.fn(), meteredSpendOf: () => 0, warn: vi.fn(), deliver };
	const branch: SessionEntry[] = [
		question,
		answer({
			role: "assistant",
			timestamp: 2,
			stopReason: "toolUse",
			content: [{ type: "text", text: "working now" }],
		} as AgentMessage),
		{
			...sessionEntryHeader("new", "response"),
			type: "message",
			message: { role: "user", content: "different input", timestamp: 3 },
		},
		answer({
			role: "assistant",
			timestamp: 4,
			stopReason: "stop",
			content: [{ type: "text", text: "private answer" }],
		} as AgentMessage),
	];
	await settleReturnedMail(host, { agentId: "bob", branch }, origin);
	const sent = deliver.mock.calls[0]?.[1];
	expect(sent).toContain("ended without an answer");
	expect(sent).not.toContain("working now");
	expect(sent).not.toContain("private answer");
});

it("restores a frozen answer instead of sending a refusal when a released bot reopens", async () => {
	const { snapshotBotInboxReply } = await import("../src/core/bots/bot-inbox.ts");
	const dir = mkdtempSync(join(tmpdir(), "bot-release-reopened-"));
	dirs.push(dir);
	const item = enqueueBotInbox(dir, {
		agentId: "bob",
		text: "question",
		at: 1_700_000_000_000,
		from: { pid: 1, cwd: "/tmp" },
		origin,
	});
	markBotInboxMailGiven(item);
	snapshotBotInboxReply(readBotInboxGiven(dir, "bob", unreadable)[0]!, {
		answer: "answer to preserve",
		thirdParty: false,
	});
	holdBotInboxRefusal(readBotInboxGiven(dir, "bob", unreadable)[0]!, "released", 1_700_000_000_001);
	const settleGiven = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
	const refuseMail = vi.fn();
	const drain = new BotInboxDrain({
		agentDir: () => dir,
		timers: () => ({ now: () => 1_700_000_000_002, setTimeout: () => 1, clearTimeout: vi.fn() }),
		watching: () => true,
		hosted: () => ["bob"],
		give: vi.fn(),
		settleGiven,
		refuseMail,
		busy: () => true,
		takeStops: () => true,
		warn: vi.fn(),
		changed: vi.fn(),
	});
	await drain.drain("bob");
	expect(readBotInboxRefusing(dir, "bob", unreadable)).toHaveLength(1);
	expect(readBotInboxRefusals(dir, "bob", unreadable)).toHaveLength(0);
	await drain.drain("bob");
	expect(settleGiven.mock.calls[0]?.[1].message.replySnapshot.answer).toBe("answer to preserve");
	expect(settleGiven).toHaveBeenCalledTimes(2);
	expect(refuseMail).not.toHaveBeenCalled();
	expect(readBotInboxRefusing(dir, "bob", unreadable)).toHaveLength(0);
	expect(readBotInboxRefusals(dir, "bob", unreadable)).toHaveLength(0);
	drain.stop();
});

it("settles a released frozen answer without creating a refusal receipt", async () => {
	const { settleReleasedMail } = await import("../src/core/bots/bot-release-mail.ts");
	const { readBotInboxOwed, snapshotBotInboxReply } = await import("../src/core/bots/bot-inbox.ts");
	const dir = mkdtempSync(join(tmpdir(), "bot-release-answer-"));
	dirs.push(dir);
	const item = enqueueBotInbox(dir, {
		agentId: "bob",
		text: "question",
		at: 1_700_000_000_000,
		from: { pid: 1, cwd: "/tmp" },
		origin,
	});
	markBotInboxMailGiven(item);
	snapshotBotInboxReply(readBotInboxGiven(dir, "bob", unreadable)[0]!, {
		answer: "saved answer",
		thirdParty: false,
	});
	const settle = vi.fn().mockResolvedValue(true);
	await settleReleasedMail(
		{
			agentDir: () => dir,
			now: () => 1_700_000_000_001,
			waiting: (id) =>
				readBotInboxOwed(
					dir,
					id,
					() => {},
					() => {},
				),
			settle,
			warn: vi.fn(),
			changed: vi.fn(),
		},
		"bob",
	);
	expect(settle.mock.calls[0]?.[1].message.replySnapshot.answer).toBe("saved answer");
	expect(readBotInboxRefusals(dir, "bob", unreadable)).toHaveLength(0);
	expect(readBotInboxRefusing(dir, "bob", unreadable)).toHaveLength(0);
});

it("hides an older false refusal receipt while retaining its replay evidence", async () => {
	const { snapshotBotInboxReply } = await import("../src/core/bots/bot-inbox.ts");
	const dir = mkdtempSync(join(tmpdir(), "bot-old-answer-receipt-"));
	dirs.push(dir);
	const input = { agentId: "bob", text: "question", at: 1_700_000_000_000, from: { pid: 1, cwd: "/tmp" }, origin };
	markBotInboxMailGiven(enqueueBotInbox(dir, input));
	snapshotBotInboxReply(readBotInboxGiven(dir, "bob", unreadable)[0]!, { answer: "saved answer", thirdParty: false });
	holdBotInboxRefusal(readBotInboxGiven(dir, "bob", unreadable)[0]!, "released", input.at + 1);
	const pending = readBotInboxRefusing(dir, "bob", unreadable)[0]!;
	const oldReceipt = pending.file.replace(/\.mail\.refusing\.json$/, ".mail.refused.json");
	writeFileSync(oldReceipt, JSON.stringify(pending.message));
	rmSync(pending.file);
	expect(readBotInboxRefusals(dir, "bob", unreadable)).toHaveLength(0);
	expect(enqueueBotInbox(dir, input).file).toBe(oldReceipt);
	expect(readBotInbox(dir, "bob", unreadable)).toHaveLength(0);
});
