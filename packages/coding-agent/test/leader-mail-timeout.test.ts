/** A stalled mail ends a leader goal as blocked without losing its late reply or its spend. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { goalMailWait, MAIL_HOLD_LIMIT_MS } from "../src/core/delegation/goal-mail.ts";
import { composeDelegationOutcome, LEAD_LIMITS, type LeaderBotView } from "../src/core/delegation/leader-delegation.ts";
import { WorkerMailLedger } from "../src/core/delegation/worker-mail-ledger.ts";
import { storedOutcomeFromValue } from "../src/core/delegation/worker-outcome-codec.ts";
import type { TaskRuntimeProjection } from "../src/core/orchestration/task-runtime.ts";

const bot: LeaderBotView = {
	agentId: "reader",
	displayName: "Reader",
	leader: false,
	canWrite: false,
	retired: false,
	remote: false,
};
const bots = new Map([[bot.agentId, bot]]);

function ledger(sessionFile: string, now: () => number): WorkerMailLedger {
	return new WorkerMailLedger({
		sessionId: () => "session",
		sessionFile: () => sessionFile,
		now,
		warn: (message) => {
			throw new Error(message);
		},
		replyTurnOver: () => false,
	});
}

function waitForMail(mail: WorkerMailLedger, now: () => number, held: () => boolean) {
	return goalMailWait({
		objectiveId: "goal",
		bots,
		mail,
		inFlight: new Set(),
		now: now(),
		answersInSession: () => true,
		holdsMail: held,
		activeLimitMs: LEAD_LIMITS.maxMinutes * 60_000,
	});
}

it.each(["held", "unreadable"] as const)("bounds %s mail across a restart and preserves its late spend", (state) => {
	const directory = mkdtempSync(join(tmpdir(), "leader-mail-timeout-"));
	try {
		const file = join(directory, "session.jsonl");
		let time = 1_000;
		const now = () => time;
		const held = () => {
			if (state === "unreadable") throw new Error("inbox read failed");
			return true;
		};
		let mail = ledger(file, now);
		mail.sent({ mailId: "mail-1", objectiveId: "goal", agentId: "reader", worker: "worker", hop: 1 });
		expect(waitForMail(mail, now, held)).toEqual({ waits: true });
		expect(waitForMail(mail, now, held)).toEqual({ waits: true });
		expect(mail.openMail("mail-1")?.awaitedAt).toBe(1_000);
		time += MAIL_HOLD_LIMIT_MS - 1;
		mail = ledger(file, now);
		expect(waitForMail(mail, now, held)).toEqual({ waits: true });
		time++;
		expect(waitForMail(mail, now, held).timedOut).toMatchObject({
			mail: { mailId: "mail-1" },
			cause: state === "unreadable" ? "mail could not be read" : "the reply has not arrived",
		});
		if (state === "held") {
			time = 1_000 + LEAD_LIMITS.maxMinutes * 60_000;
			mail = ledger(file, now);
			expect(
				goalMailWait({
					objectiveId: "goal",
					bots,
					mail,
					inFlight: new Set(),
					now: time,
					answersInSession: () => true,
					holdsMail: held,
					activeWorker: () => true,
					activeLimitMs: LEAD_LIMITS.maxMinutes * 60_000,
				}).timedOut?.cause,
			).toBe("active mail wait reached its maximum duration");
		}
		mail.retainGoals(new Set(), new Set(["goal"]), new Set(["goal"]));
		mail = ledger(file, now);
		expect(mail.openMail("mail-1")?.objectiveId).toBe("goal");
		mail.ended("mail-1", { how: "answered", replyHop: 2, meteredUsd: 0.4 });
		mail.ended("mail-1", { how: "answered", replyHop: 2, meteredUsd: 0.4 });
		expect(ledger(file, now).goalSpentUsd("goal")).toBe(0.4);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("does not time out a reply that was handed on before reconciliation", () => {
	const mail = new WorkerMailLedger({
		sessionId: () => "session",
		sessionFile: () => undefined,
		now: () => 100,
		warn: () => undefined,
		replyTurnOver: () => false,
	});
	mail.sent({ mailId: "mail-1", objectiveId: "goal", agentId: "reader", worker: "worker", hop: 1 });
	mail.awaited("mail-1");
	mail.ended("mail-1", { how: "answered", meteredUsd: 0.4 });
	expect(
		waitForMail(
			mail,
			() => 100 + MAIL_HOLD_LIMIT_MS,
			() => true,
		),
	).toEqual({ waits: false });
	expect(mail.goalSpentUsd("goal")).toBe(0.4);
});

it("keeps only proven active unbudgeted work past the mail bound", () => {
	const mail = new WorkerMailLedger({
		sessionId: () => "session",
		sessionFile: () => undefined,
		now: () => 100,
		warn: () => undefined,
		replyTurnOver: () => false,
	});
	mail.sent({ mailId: "mail-1", objectiveId: "goal", agentId: "reader", worker: "worker", hop: 1 });
	mail.awaited("mail-1");
	const input = {
		objectiveId: "goal",
		bots,
		mail,
		inFlight: new Set<string>(),
		now: 100 + MAIL_HOLD_LIMIT_MS,
		answersInSession: () => true,
		holdsMail: () => true,
		activeLimitMs: LEAD_LIMITS.maxMinutes * 60_000,
	};
	expect(goalMailWait({ ...input, activeWorker: () => true })).toEqual({ waits: true });
	expect(goalMailWait({ ...input, now: 100 + input.activeLimitMs - 1, activeWorker: () => true })).toEqual({
		waits: true,
	});
	expect(goalMailWait({ ...input, now: 100 + input.activeLimitMs, activeWorker: () => true }).timedOut?.cause).toBe(
		"active mail wait reached its maximum duration",
	);
	expect(goalMailWait({ ...input, activeWorker: () => false }).timedOut?.cause).toBe("the reply has not arrived");
	expect(goalMailWait({ ...input, activeWorker: () => true, budgetLimited: true }).timedOut?.cause).toBe(
		"live spend not verified",
	);
	expect(
		goalMailWait({
			...input,
			holdsMail: () => {
				throw new Error("unreadable");
			},
			activeWorker: () => true,
		}).timedOut?.cause,
	).toBe("mail could not be read");
});

it("releases missing mail rather than reporting an expired wait", () => {
	// No file is needed for this case: the same ledger semantics apply in memory.
	const memory = new WorkerMailLedger({
		sessionId: () => "session",
		sessionFile: () => undefined,
		now: () => 100,
		warn: () => undefined,
		replyTurnOver: () => false,
	});
	memory.sent({ mailId: "mail-1", objectiveId: "goal", agentId: "reader", worker: "worker", hop: 1 });
	const result = waitForMail(
		memory,
		() => 100 + MAIL_HOLD_LIMIT_MS,
		() => false,
	);
	expect(result).toEqual({ waits: false });
	expect(memory.goalMails("goal")[0]?.end?.how).toBe("gone");
});

it("reports a mail timeout as blocked with an actionable non-owner remedy", () => {
	const outcome = composeDelegationOutcome({
		objectiveId: "goal",
		snapshot: { tasks: {} } as TaskRuntimeProjection,
		leaderAttempts: [],
		ownedAttempts: [],
		reason: "mail_timeout",
		recordedAt: "2026-12-15T00:00:00.000Z",
	});
	expect(outcome).toMatchObject({
		status: "blocked",
		blocker: "external_unavailable",
		assurance: "unverified",
		nextAction: { kind: "fix_request" },
	});
	expect(storedOutcomeFromValue(outcome, "outcome")).toEqual(outcome);
});
