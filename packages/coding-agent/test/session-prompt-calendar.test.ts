import { describe, expect, it } from "vitest";
import {
	canonicalDailyWindow,
	countCalendarSlots,
	dailyWindowEndAt,
	latestCalendarSlotAtOrBefore,
	nextCalendarSlotAfter,
} from "../src/core/routines/calendar-schedule.ts";

const at = (value: string) => Date.parse(value);

describe("daily calendar windows", () => {
	it("uses a start-inclusive, end-exclusive interval and preserves arbitrary offsets", () => {
		const rule = { timeZone: "UTC", dailyWindow: { start: "08:00", end: "18:00", everyMinutes: 30 } };
		expect(nextCalendarSlotAfter(rule, at("2026-01-01T07:59:59Z"))).toBe(at("2026-01-01T08:00:00Z"));
		expect(countCalendarSlots(rule, at("2026-01-01T08:00:00Z"), at("2026-01-01T18:00:00Z"), 100)).toBe(20);
		expect(nextCalendarSlotAfter(rule, at("2026-01-01T17:30:00Z"))).toBe(at("2026-01-02T08:00:00Z"));
		const offset = { timeZone: "UTC", dailyWindow: { start: "08:15", end: "11:00", everyMinutes: 45 } };
		expect(nextCalendarSlotAfter(offset, at("2026-01-01T09:00:00Z"))).toBe(at("2026-01-01T09:45:00Z"));
		expect(latestCalendarSlotAtOrBefore(offset, at("2026-01-01T10:45:00Z"), at("2026-01-01T08:15:00Z"))).toBe(
			at("2026-01-01T10:30:00Z"),
		);
	});

	it("carries an overnight window to its following local day", () => {
		const dailyWindow = { start: "22:15", end: "01:00", everyMinutes: 45 };
		const rule = { timeZone: "UTC", dailyWindow };
		expect(nextCalendarSlotAfter(rule, at("2026-01-01T23:45:00Z"))).toBe(at("2026-01-02T00:30:00Z"));
		expect(dailyWindowEndAt(dailyWindow, "UTC", at("2026-01-02T00:30:00Z"))).toBe(at("2026-01-02T01:00:00Z"));
		expect(dailyWindowEndAt(dailyWindow, "UTC", at("2026-01-02T01:00:00Z"))).toBeUndefined();
	});

	it("coalesces spring gaps and chooses the earlier repeated wall time", () => {
		const rule = { timeZone: "America/New_York", dailyWindow: { start: "01:00", end: "04:00", everyMinutes: 30 } };
		expect(countCalendarSlots(rule, at("2026-03-08T05:00:00Z"), at("2026-03-08T09:00:00Z"), 100)).toBe(4);
		expect(nextCalendarSlotAfter(rule, at("2026-11-01T05:30:00Z"))).toBe(at("2026-11-01T07:00:00Z"));
		expect(dailyWindowEndAt(rule.dailyWindow, rule.timeZone, at("2026-03-08T07:00:00Z"))).toBe(
			at("2026-03-08T08:00:00Z"),
		);
	});

	it("rejects invalid windows and ambiguous calendar rules", () => {
		for (const value of [
			{ start: "8:00", end: "18:00", everyMinutes: 30 },
			{ start: "08:00", end: "08:00", everyMinutes: 30 },
			{ start: "08:00", end: "18:00", everyMinutes: 0 },
			{ start: "08:00", end: "18:00", everyMinutes: 1.5 },
			{ start: "08:00", end: "18:00", everyMinutes: 1441 },
			{ start: "08:00", end: "18:00", everyMinutes: 30, extra: true },
		])
			expect(() => canonicalDailyWindow(value)).toThrow();
		expect(() => nextCalendarSlotAfter({ timeZone: "UTC" }, 0)).toThrow();
		expect(() =>
			nextCalendarSlotAfter(
				{ timeZone: "UTC", cron: "* * * * *", dailyWindow: { start: "08:00", end: "18:00", everyMinutes: 30 } },
				0,
			),
		).toThrow();
		expect(dailyWindowEndAt({ start: "08:00", end: "18:00", everyMinutes: 30 }, "invalid/zone", 0)).toBeUndefined();
	});
});
