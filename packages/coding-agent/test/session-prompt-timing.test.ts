import { expect, it } from "vitest";
import { hostTimeZone } from "../src/core/routines/calendar-schedule.ts";
import {
	compileIntakeTiming,
	enclosedIntakeInstructionHasWork,
	type IntakeTiming,
} from "../src/core/routines/routine-intake-timing.ts";
import { toolClockTimingMatches } from "../src/core/routines/routine-tool-timing.ts";

function compile(text: string, timing: IntakeTiming) {
	const match = /\b(?:every|a cada|cada) /i.exec(text);
	if (!match) throw new Error("test requires a timing phrase");
	return compileIntakeTiming(timing, {
		owner: { text },
		when: { start: match.index, end: text.length },
		instruction: { start: 0, end: text.length },
		sentAt: Date.parse("2026-01-01T00:00:00Z"),
		now: Date.parse("2026-01-01T00:00:00Z"),
		hostTimeZone: "America/Sao_Paulo",
	});
}

const window = { kind: "interval", every: 30, unit: "minute", window: { start: "08:00", end: "18:00" } } as const;

it("recognizes work enclosed by a windowed timing excerpt without accepting timing alone", () => {
	const text = "Every 30 minutes check the queue from 8am to 6pm only";
	const start = text.indexOf("check the queue");
	const instruction = { start, end: start + "check the queue".length };
	const context = {
		owner: { text },
		when: { start: 0, end: text.length },
		instruction,
		sentAt: Date.parse("2026-01-01T00:00:00Z"),
		now: Date.parse("2026-01-01T00:00:00Z"),
		hostTimeZone: "America/Sao_Paulo",
	};
	expect(enclosedIntakeInstructionHasWork(context.owner, instruction)).toBe(true);
	expect(compileIntakeTiming(window, context)).toMatchObject({
		schedule: { kind: "calendar", dailyWindow: { start: "08:00", end: "18:00", everyMinutes: 30 } },
	});
	expect(compileIntakeTiming({ ...window, window: { start: "08:00", end: "17:00" } }, context)).toHaveProperty(
		"refused",
	);
	const timingOnly = "Every 30 minutes from 8am to 6pm only";
	expect(enclosedIntakeInstructionHasWork({ text: timingOnly }, { start: 0, end: timingOnly.length })).toBe(false);
	expect(enclosedIntakeInstructionHasWork({ text, pasted: [{ start: 0, end: text.length }] }, instruction)).toBe(
		false,
	);
	const quoted = `"${text}"`;
	expect(enclosedIntakeInstructionHasWork({ text: quoted }, { start: 1, end: quoted.length - 1 })).toBe(false);
});

it.each([
	"Check queue every 30 minutes from 8am to 6pm only",
	"Check every 30 minutes queue, 08:00 to 18:00 only",
	"Verifique a fila a cada 30 minutos das 08:00 às 18:00 somente",
	"Revisa la cola cada 30 minutos de 08:00 a 18:00 solamente",
])("compiles a grounded daily window: %s", (text) => {
	expect(compile(text, window)).toMatchObject({
		schedule: {
			kind: "calendar",
			dailyWindow: { start: "08:00", end: "18:00", everyMinutes: 30 },
			timeZone: "America/Sao_Paulo",
			wakeSession: true,
		},
	});
});

it.each([
	["Verifique a fila a cada 30 minutos das 08:00 às 18:00 somente", "a cada"],
	["Revisa la cola cada 30 minutos de 08:00 a 18:00 solamente", "cada"],
])("grounds the task separately from the stated local window: %s", (text, phrase) => {
	const at = text.indexOf(phrase);
	const result = compileIntakeTiming(window, {
		owner: { text },
		when: { start: at, end: text.length },
		instruction: { start: 0, end: at - 1 },
		sentAt: Date.parse("2026-01-01T00:00:00Z"),
		now: Date.parse("2026-01-01T00:00:00Z"),
		hostTimeZone: "America/Sao_Paulo",
	});
	expect(result).toMatchObject({
		schedule: {
			kind: "calendar",
			dailyWindow: { start: "08:00", end: "18:00", everyMinutes: 30 },
			timeZone: "America/Sao_Paulo",
		},
	});
});

it("keeps overnight windows and named zones exact", () => {
	expect(
		compile("Check queue every 30 minutes from 10pm to 6am UTC", {
			kind: "interval",
			every: 30,
			unit: "minute",
			window: { start: "22:00", end: "06:00" },
			timeZone: "UTC",
		}),
	).toMatchObject({
		schedule: {
			kind: "calendar",
			dailyWindow: { start: "22:00", end: "06:00", everyMinutes: 30 },
			timeZone: "UTC",
			wakeSession: true,
		},
	});
});

it("refuses mismatched, ambiguous, and unsafe windows", () => {
	expect(
		compile("Check queue every 30 minutes from 8am to 6pm only", {
			...window,
			window: { start: "08:00", end: "17:00" },
		}),
	).toHaveProperty("refused");
	expect(compile("Check queue every 30 minutes from 8 to 6 only", window)).toHaveProperty("refused");
	expect(compile("Check queue every 5 minutes from 8am to 6pm only", { ...window, every: 5 })).toHaveProperty(
		"refused",
	);
	expect(compile("Check queue every 30 minutes from 8am to 6pm UTC", window)).toHaveProperty("refused");
});

it("preserves plain elapsed intervals and a periodic CI check", () => {
	expect(compile("Check queue every 30 minutes", { kind: "interval", every: 30, unit: "minute" })).toMatchObject({
		schedule: { kind: "interval", intervalMs: 1_800_000 },
	});
	expect(compile("Check CI status every 30 minutes from 8am to 6pm only", window)).toMatchObject({
		schedule: { kind: "calendar", dailyWindow: { start: "08:00", end: "18:00", everyMinutes: 30 } },
	});
});

it("admits tool clocks only when the owner stated their exact interval and window", () => {
	const now = Date.parse("2026-01-01T00:00:00Z");
	const interval = { kind: "interval", intervalMs: 1_800_000, wakeSession: true } as const;
	const daily = {
		kind: "calendar",
		dailyWindow: { start: "08:00", end: "18:00", everyMinutes: 30 },
		timeZone: hostTimeZone(),
		wakeSession: true,
	} as const;
	expect(toolClockTimingMatches({ text: "Check every 30 minutes queue" }, interval, now)).toBe(true);
	expect(toolClockTimingMatches({ text: "Check queue every 30 minutes from 8am to 6pm only" }, daily, now)).toBe(true);
	expect(toolClockTimingMatches({ text: "Check every 30 minutes queue, 8am to 6pm only" }, daily, now)).toBe(true);
	expect(toolClockTimingMatches({ text: "Check queue every 30 minutes from 8am to 6pm only" }, interval, now)).toBe(
		false,
	);
	expect(toolClockTimingMatches({ text: "Check queue every 30 minutes" }, daily, now)).toBe(false);
	expect(toolClockTimingMatches({ text: "Check queue every 60 minutes from 8am to 6pm" }, daily, now)).toBe(false);
	expect(toolClockTimingMatches({ text: "Check queue every 30 minutes from 8am to 5pm" }, daily, now)).toBe(false);
	expect(toolClockTimingMatches({ text: "Check queue every 30 minutes until the job ends" }, interval, now)).toBe(
		false,
	);
	expect(
		toolClockTimingMatches({ text: "Check queue every 30 minutes" }, { ...interval, expiresAt: now + 60_000 }, now),
	).toBe(false);
	const text = "Check queue every 30 minutes";
	expect(toolClockTimingMatches({ text, pasted: [{ start: 12, end: text.length }] }, interval, now)).toBe(false);
	expect(toolClockTimingMatches({ text: 'She wrote "check queue every 30 minutes"' }, interval, now)).toBe(false);
});

it("requires stated calendar timing or an unshown raw cron for the semantic judge", () => {
	const now = Date.parse("2026-01-01T00:00:00Z");
	const calendar = { kind: "calendar", cron: "0 9 * * 1-5", timeZone: "UTC", wakeSession: true } as const;
	expect(toolClockTimingMatches({ text: "Check the queue every morning at 9" }, calendar, now)).toBe(true);
	expect(toolClockTimingMatches({ text: "Use cron 0 9 * * 1-5 for the queue" }, calendar, now)).toBe(true);
	expect(toolClockTimingMatches({ text: "Check the queue when convenient" }, calendar, now)).toBe(false);
	expect(toolClockTimingMatches({ text: 'They wrote "0 9 * * 1-5"' }, calendar, now)).toBe(false);
});
