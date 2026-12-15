/** Ground direct tool clock schedules in the owner's stated timing before the semantic intent check. */
import { locateOwnerQuote, type OwnerWords } from "../learning/owner-evidence-ledger.ts";
import { canonicalCalendarTimeZone, hostTimeZone } from "./calendar-schedule.ts";
import type { RoutineScheduleInput } from "./routine-contract.ts";
import { compileIntakeTiming, statesIntakeTiming } from "./routine-intake-timing.ts";

/** A tool-supplied cadence is evidence only after the host reads it from the owner's unshown words. */
export function toolClockTimingMatches(owner: OwnerWords, schedule: RoutineScheduleInput, now: number): boolean {
	if (schedule.kind !== "interval" && schedule.kind !== "calendar") return false;
	if (schedule.kind === "calendar" && schedule.dailyWindow === undefined) {
		if (statesIntakeTiming(owner)) return true;
		if (!schedule.cron) return false;
		const quote = locateOwnerQuote(owner, schedule.cron);
		return quote.found && !quote.shown;
	}
	if (schedule.expiresAt !== undefined) return false;
	const dailyWindow = schedule.kind === "calendar" ? schedule.dailyWindow : undefined;
	const intervalMs = schedule.kind === "interval" ? schedule.intervalMs : dailyWindow!.everyMinutes * 60_000;
	if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs % 60_000 !== 0) return false;
	const localZone = hostTimeZone();
	let expectedZone: string | undefined;
	try {
		expectedZone = dailyWindow
			? canonicalCalendarTimeZone(schedule.kind === "calendar" ? (schedule.timeZone ?? localZone) : localZone)
			: undefined;
	} catch {
		return false;
	}
	const context = {
		owner,
		when: { start: 0, end: owner.text.length },
		instruction: { start: 0, end: owner.text.length },
		sentAt: now,
		now,
		hostTimeZone: localZone,
	};
	for (const timeZone of dailyWindow && schedule.kind === "calendar" && schedule.timeZone !== undefined
		? [undefined, schedule.timeZone]
		: [undefined]) {
		const result = compileIntakeTiming(
			{
				kind: "interval",
				every: intervalMs / 60_000,
				unit: "minute",
				...(dailyWindow ? { window: { start: dailyWindow.start, end: dailyWindow.end } } : {}),
				...(timeZone === undefined ? {} : { timeZone }),
			},
			context,
		);
		if ("refused" in result) continue;
		if (!dailyWindow && result.schedule.kind === "interval" && result.schedule.intervalMs === intervalMs) return true;
		if (
			dailyWindow &&
			result.schedule.kind === "calendar" &&
			result.schedule.dailyWindow &&
			result.schedule.dailyWindow.start === dailyWindow.start &&
			result.schedule.dailyWindow.end === dailyWindow.end &&
			result.schedule.dailyWindow.everyMinutes === dailyWindow.everyMinutes &&
			result.schedule.timeZone === expectedZone
		)
			return true;
	}
	return false;
}
