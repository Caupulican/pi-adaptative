/**
 * The routine facts a chat names: what a routine's schedule says in a few words, and the routine a chat command names,
 * refused when it belongs to the main session. A chat draws both, and so does the routine output that reads them.
 */

import type { PersistentBotTeamStore } from "../../core/delegation/persistent-bot-team-store.ts";
import { formatDurationIntervalMs, parseDurationIntervalMs } from "../../core/delegation/persistent-bot-team-store.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import { canonicalCalendarTimeZone, canonicalDailyWindow } from "../../core/routines/calendar-schedule.ts";
import type { RoutineDefinitionView } from "../../core/routines/routine-contract.ts";
import { describeWatchCondition } from "../../core/routines/watch-contract.ts";

/** The explicit command grammar leaves the prompt untouched after its optional daily window. */
export function parseBotSchedule(interval: string, rest: string) {
	const intervalMs = parseDurationIntervalMs(interval);
	if (
		!/^from\s+(?:\d{1,2}:\S*|\d{1,2}(?:am|pm)\b|\d{1,2}\s+(?:am|pm|to|until)\b|\d{1,2}[-–]\d|noon\b|midnight\b)/iu.test(
			rest.trimStart(),
		)
	)
		return { schedule: { kind: "interval" as const, intervalMs }, prompt: rest.trim() };
	const match = /^\s*from\s+(\S+)\s+to\s+(\S+)\s+only(?:\s+in\s+(\S+))?\s+([\s\S]+)$/iu.exec(rest);
	if (!match) throw new Error("Expected from <time> to <time> only [in <IANA-zone>] <prompt>.");
	if (intervalMs % 60_000 !== 0) throw new Error("A daily window interval must be whole minutes.");
	const dailyWindow = canonicalDailyWindow({
		start: scheduleClock(match[1]!),
		end: scheduleClock(match[2]!),
		everyMinutes: intervalMs / 60_000,
	});
	return {
		schedule: {
			kind: "calendar" as const,
			dailyWindow,
			wakeSession: false as const,
			...(match[3] ? { timeZone: canonicalCalendarTimeZone(match[3]) } : {}),
		},
		prompt: match[4]!.trim(),
	};
}

function scheduleClock(text: string): string {
	const match = /^(\d{1,2})(?::([0-5]\d))?(am|pm)?$/iu.exec(text);
	if (!match) throw new Error(`Invalid schedule time "${text}".`);
	let hour = Number(match[1]);
	const suffix = match[3]?.toLowerCase();
	if (suffix) {
		if (hour < 1 || hour > 12) throw new Error(`Invalid schedule time "${text}".`);
		hour = (hour % 12) + (suffix === "pm" ? 12 : 0);
	} else if (hour > 23) throw new Error(`Invalid schedule time "${text}".`);
	return `${String(hour).padStart(2, "0")}:${match[2] ?? "00"}`;
}

/** A routine's schedule in a few words. */
export function routineScheduleLabel(routine: RoutineDefinitionView): string {
	const words = interfaceText().chat.routine;
	switch (routine.schedule.kind) {
		case "interval":
			return words.every(formatDurationIntervalMs(routine.schedule.intervalMs));
		case "once":
			return words.onceAt(new Date(routine.schedule.at).toISOString());
		case "calendar":
			return words.calendar(
				routine.schedule.dailyWindow
					? `${routine.schedule.dailyWindow.start}–${routine.schedule.dailyWindow.end} / ${routine.schedule.dailyWindow.everyMinutes}m`
					: (routine.schedule.cron ?? ""),
				routine.schedule.timeZone,
			);
		case "event": {
			const schedule = routine.schedule;
			if (schedule.source === "watch") return describeWatchCondition(schedule.condition, interfaceText().chat.watch);
			if (schedule.source === "github") {
				const scope = [
					schedule.pullRequest === undefined ? undefined : `#${schedule.pullRequest}`,
					schedule.branch === undefined ? undefined : words.branch(schedule.branch),
					schedule.ownPullRequests ? words.ownPullRequests : undefined,
					schedule.authors === undefined
						? undefined
						: words.by(schedule.authors.map((login) => `@${login}`).join(", ")),
				].filter((part) => part !== undefined);
				return words.github(schedule.kinds.join("/"), scope.join("; "));
			}
			return words.ci(schedule.conclusions.join("/"), schedule.workflowPath);
		}
	}
}

/** The routine a chat command names; a main-session routine is its owner's business, never a chat's. */
export function chatRoutine(store: PersistentBotTeamStore, routineId: string): RoutineDefinitionView | undefined {
	const routine = store.getRoutine(routineId);
	if (routine?.target.kind === "session") throw new Error(interfaceText().chat.routine.mainSessionOnly);
	return routine;
}
