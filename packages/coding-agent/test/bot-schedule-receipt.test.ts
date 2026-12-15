/** A clock can prove delivery independently of whether the bot ever answered. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { PromptOptions } from "../src/core/agent-session-contracts.ts";
import {
	hasNamedBotReceipt,
	markBotInboxMailGiven,
	readBotInbox,
	readBotInboxGiven,
	readNamedBotReceipt,
	restoreGivenBotInboxMail,
	takeBotInboxMessage,
} from "../src/core/bots/bot-inbox.ts";
import { awaitBotPromptAcceptance, BotInboxDrain } from "../src/core/bots/bot-inbox-drain.ts";
import { submitBotPrompt } from "../src/core/bots/bot-origin-submission.ts";
import { requireOpenBotWindow, scheduledBotTurnOutcome } from "../src/core/bots/bot-schedule-outcome.ts";
import type { BotSessionEntry } from "../src/core/bots/bot-session-load.ts";
import { taskStatus } from "../src/core/channels/owner-task.ts";
import { PersistentBotTeamStore } from "../src/core/delegation/persistent-bot-team-store.ts";
import { routineJobStatusLines } from "../src/core/remote/routine-job-results.ts";
import { NamedBotScheduleClock } from "../src/core/routines/named-bot-schedule.ts";
import { routineBotOccurrenceRef } from "../src/core/routines/routine-bot-reference.ts";
import { type SessionEntry, sessionEntryHeader } from "../src/kernel/session/session-entries.ts";
import type { AgentMessage } from "../src/kernel/types.ts";
import { formatRoutineList } from "../src/modes/interactive/bot-team-lines.ts";

const start = Date.parse("2026-12-15T00:00:00Z");
const end = start + 18 * 3_600_000;
const agentId = "analyst";
const unreadable = () => {
	throw new Error("unreadable test inbox");
};

function delivery() {
	const dir = mkdtempSync(join(tmpdir(), "pi-scheduled-answer-"));
	const store = new PersistentBotTeamStore(dir);
	onTestFinished(() => {
		store.dispose();
		rmSync(dir, { force: true, recursive: true });
	});
	store.upsertBot({ agentId });
	const target = { kind: "bot" as const, agentId };
	store.upsertRoutine({
		routineId: "audit",
		target,
		prompt: "Check the queue",
		receiptOrigin: { sessionId: "parent", leafId: "owner" },
		botProjectCwd: dir,
		nowMs: start,
		schedule: {
			kind: "calendar",
			timeZone: "UTC",
			wakeSession: false,
			dailyWindow: { start: "08:00", end: "18:00", everyMinutes: 30 },
		},
	});
	const clock = new NamedBotScheduleClock({
		agentDir: dir,
		store,
		now: () => end - 30 * 60_000,
		serves: (cwd) => cwd === dir,
	});
	expect(clock.advance().dispatched).toEqual(["audit"]);
	const routine = store.getRoutine("audit")!;
	const [run] = store.listRoutineOccurrences({ routineId: routine.routineId });
	const item = readBotInbox(dir, agentId, unreadable)[0]!;
	expect(item.message.expiresAt).toBe(end);
	const receipt = (cwd = dir) => readNamedBotReceipt(dir, agentId, run!.occurrenceId, run!.createdAt, cwd);
	return { dir, store, routine, run: run!, item, receipt };
}

function assistant(stopReason: string, text: string, commentary = false): SessionEntry {
	const message = {
		role: "assistant",
		timestamp: start,
		stopReason,
		content: [
			{ type: "text", text, ...(commentary ? { textSignature: JSON.stringify({ phase: "commentary" }) } : {}) },
		],
	} as AgentMessage;
	return { ...sessionEntryHeader("response", "prompt"), type: "message", message };
}

function prompt(ref: string): SessionEntry {
	return {
		...sessionEntryHeader("prompt", null),
		type: "message",
		message: { role: "user", content: "check", timestamp: start },
		turnOrigin: { v: 1, k: "routine", channel: "routine", ref },
	};
}

it("reports prompt delivery through answer recovery and never imports a later slot's reply", () => {
	const { dir, store, routine, run, item, receipt } = delivery();
	const ref = routineBotOccurrenceRef(run.occurrenceId);
	expect(receipt()).toBe("queued");
	expect(receipt(join(dir, "other"))).toBeUndefined();
	expect(readNamedBotReceipt(dir, agentId, run.occurrenceId, run.createdAt + 1, dir)).toBeUndefined();
	const desktop = () => formatRoutineList([routine], undefined, (row) => routineJobStatusLines(store, row));
	const phone = () =>
		taskStatus(
			{ getBotTeamStore: () => store, routineAwayReader: () => () => "" },
			{ bot: agentId, routine: routine.routineId, incarnation: routine.incarnationId },
		);
	for (const text of [desktop(), phone()]) {
		expect(text).toContain("prompt delivered");
		expect(text).toContain("Prompt queued for the bot");
		expect(text).not.toContain("succeeded");
	}
	markBotInboxMailGiven(item);
	expect(receipt()).toBe("submitted");
	restoreGivenBotInboxMail(dir, agentId);
	expect(receipt()).toBe("queued");
	markBotInboxMailGiven(readBotInbox(dir, agentId, unreadable)[0]!);
	const branch = [
		prompt(ref),
		assistant("stop", "private answer"),
		prompt(routineBotOccurrenceRef("other")),
		assistant("error", "unrelated"),
	];
	takeBotInboxMessage(readBotInboxGiven(dir, agentId, unreadable)[0]!, scheduledBotTurnOutcome(branch, ref));
	expect(hasNamedBotReceipt(dir, agentId, run.occurrenceId, run.createdAt, dir)).toBe(true);
	for (const text of [desktop(), phone()]) {
		expect(text).toContain("Bot answered");
		expect(text).not.toContain("private answer");
	}
	expect(store.botScheduleStatus({ ...routine, incarnationId: "other" }).turn).toBe("unknown");
});

it("keeps old delivery receipts without inventing an answer", () => {
	const { item, receipt } = delivery();
	takeBotInboxMessage(item);
	expect(receipt()).toBe("unknown");
});

it("requires terminal answer text and an exact routine origin", () => {
	const ref = routineBotOccurrenceRef("first");
	const input = prompt(ref);
	expect(scheduledBotTurnOutcome([input, assistant("stop", "progress", true)], ref)).toBe("unanswered");
	expect(scheduledBotTurnOutcome([input, assistant("toolUse", "working")], ref)).toBe("unknown");
	expect(scheduledBotTurnOutcome([input, assistant("aborted", "partial")], ref)).toBe("interrupted");
	expect(scheduledBotTurnOutcome([input, assistant("length", "partial")], ref)).toBe("interrupted");
	expect(scheduledBotTurnOutcome([input, assistant("error", "partial")], ref)).toBe("failed");
	expect(scheduledBotTurnOutcome([input, assistant("stop", "answer")], routineBotOccurrenceRef("other"))).toBe(
		"unknown",
	);
});

it("expires a prompt that crossed closing time during asynchronous preparation", async () => {
	const { dir, store, receipt } = delivery();
	let now = end - 1;
	const timers = { now: () => now, setTimeout: vi.fn(), clearTimeout: vi.fn() };
	const startModel = vi.fn();
	const entry = {
		agentId,
		session: {
			prompt: async (_text: string, options: PromptOptions) => {
				expect(options.streamingBehavior).toBeUndefined();
				await Promise.resolve();
				now = end;
				if (options.beforePromptStart?.()) startModel();
			},
		},
	} as unknown as BotSessionEntry;
	const drain = new BotInboxDrain({
		agentDir: () => dir,
		timers: () => timers,
		watching: () => true,
		hosted: () => [agentId],
		busy: () => false,
		takeStops: () => true,
		changed: vi.fn(),
		warn: vi.fn(),
		settleGiven: () => true,
		refuseMail: () => true,
		give: async (_id, message) => {
			await awaitBotPromptAcceptance(
				(preflight) =>
					submitBotPrompt(
						{
							agentDir: () => dir,
							store: () => store,
							timers: () => ({ port: () => timers, sleepSync: vi.fn() }),
						},
						entry,
						message.text,
						false,
						message.origin,
						preflight,
						message.expiresAt,
					),
				vi.fn(),
				vi.fn(),
			);
			return "given";
		},
	});
	try {
		await drain.drain(agentId);
	} finally {
		drain.stop();
	}
	expect(startModel).not.toHaveBeenCalled();
	expect(receipt()).toBe("expired");
	expect(readBotInbox(dir, agentId, unreadable)).toHaveLength(0);
});

it("rechecks an expiring prompt while the bot stays busy and its healthy watch sees no other activity", async () => {
	const { dir, receipt } = delivery();
	let now = end - 5;
	const setTimeout = vi.fn((_callback: () => void, _ms: number) => 1);
	const timers = { now: () => now, setTimeout, clearTimeout: vi.fn() };
	const drain = new BotInboxDrain({
		agentDir: () => dir,
		timers: () => timers,
		watching: () => true,
		hosted: () => [agentId],
		busy: () => true,
		takeStops: () => true,
		changed: vi.fn(),
		warn: vi.fn(),
		settleGiven: vi.fn(),
		refuseMail: vi.fn(),
		give: async (_id, message) => {
			requireOpenBotWindow(message.expiresAt!, now);
			return "keep";
		},
	});
	try {
		await drain.drain(agentId);
		expect(setTimeout).toHaveBeenCalledWith(expect.any(Function), 5);
		expect(receipt()).toBe("queued");
		now = end;
		setTimeout.mock.calls[0]![0]();
		await drain.drain(agentId);
		expect(receipt()).toBe("expired");
		expect(readBotInbox(dir, agentId, unreadable)).toHaveLength(0);
	} finally {
		drain.stop();
	}
});

it("checks the sending root again at bot prompt start even without a daily window", async () => {
	const { dir, store, item } = delivery();
	const accepted = vi.fn();
	const entry = {
		agentId,
		session: {
			prompt: async (_text: string, options: PromptOptions) => {
				expect(options.streamingBehavior).toBeUndefined();
				await Promise.resolve();
				options.beforePromptStart?.();
			},
		},
	} as unknown as BotSessionEntry;
	await expect(
		submitBotPrompt(
			{ agentDir: () => dir, store: () => store, timers: vi.fn() },
			entry,
			item.message.text,
			false,
			item.message.origin,
			accepted,
			undefined,
			() => {
				throw new Error("Project changed");
			},
		),
	).rejects.toThrow("Project changed");
	expect(accepted).not.toHaveBeenCalled();
});
