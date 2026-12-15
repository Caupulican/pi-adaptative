/** Canonical authoring and admission checks shared by routine clock schedules. */
import { dailyWindowEndAt } from "./calendar-schedule.ts";
import type {
	RoutineDefinitionView,
	RoutineOccurrence,
	RoutineReadyWindow,
	RoutineResult,
	RoutineSchedule,
} from "./routine-contract.ts";

export const MIN_ROUTINE_START_WINDOW_MS = 60_000;
export const MAX_ROUTINE_READY_LEAD_MS = 12 * 3_600_000;
export const ROUTINE_READY_LEAD_DEFAULT_MS = 15 * 60_000;
export const MAX_ROUTINE_DERIVED_READY_LEAD_MS = 2 * 3_600_000;

/** A due session slot cannot cross a shutdown, the end of its local window or a saved expiry. */
export function sessionPromptWindowOpen(
	schedule: RoutineSchedule,
	at: number,
	openedAt: number,
	nowMs: number,
): boolean {
	if (schedule.kind !== "interval" && schedule.kind !== "calendar") return false;
	if (at < openedAt || at > nowMs || (schedule.expiresAt !== undefined && nowMs >= schedule.expiresAt)) return false;
	if (schedule.kind !== "calendar" || !schedule.dailyWindow) return true;
	const end = dailyWindowEndAt(schedule.dailyWindow, schedule.timeZone, at);
	return end !== undefined && nowMs < end;
}

/** The exclusive local-window end travels with a scheduled bot prompt to its inbox. */
export function botScheduleWindowEnd(occurrence: RoutineOccurrence): number | undefined {
	const schedule = occurrence.definition.schedule;
	if (
		occurrence.target.kind !== "bot" ||
		occurrence.trigger.kind !== "schedule" ||
		schedule.kind !== "calendar" ||
		!schedule.dailyWindow
	)
		return undefined;
	return dailyWindowEndAt(schedule.dailyWindow, schedule.timeZone, occurrence.trigger.scheduledAt);
}

/** Whether a scheduled instant still belongs to its daily window at the dispatch time. */
export function botDailyWindowOpen(
	schedule: Extract<RoutineSchedule, { kind: "calendar" }>,
	at: number,
	nowMs: number,
): boolean {
	if (!schedule.dailyWindow) return true;
	const end = dailyWindowEndAt(schedule.dailyWindow, schedule.timeZone, at);
	return end !== undefined && at <= nowMs && nowMs < end;
}

/** Only scheduled bot dispatches are bounded by the window; a manual run remains explicit and immediate. */
export function botScheduleWindowOpen(occurrence: RoutineOccurrence, nowMs: number): boolean {
	const schedule = occurrence.definition.schedule;
	if (
		occurrence.target.kind !== "bot" ||
		occurrence.trigger.kind !== "schedule" ||
		schedule.kind !== "calendar" ||
		!schedule.dailyWindow
	)
		return true;
	return botDailyWindowOpen(schedule, occurrence.trigger.scheduledAt, nowMs);
}

/** Direct session delivery never owns worker execution state. */
export function hasSessionPromptWorkerFields(value: Record<string, unknown>, result?: RoutineResult): boolean {
	return (
		value.phase !== "terminal" ||
		value.dispatchKey !== undefined ||
		value.executionRef !== undefined ||
		value.executor !== undefined ||
		value.awaySettlement !== undefined ||
		value.progressBrief !== undefined ||
		value.progressUntrusted !== undefined ||
		value.priorUncertaintyResult !== undefined ||
		result?.ownerUpdate !== undefined ||
		value.claim !== undefined
	);
}

export function routineStartDeadline(schedule: RoutineSchedule, scheduledAt: number): number | undefined {
	if (schedule.kind === "once") return schedule.notAfter;
	return schedule.kind === "calendar" && schedule.maxLatenessMs !== undefined
		? scheduledAt + schedule.maxLatenessMs
		: undefined;
}

export function routineLongestReadyLead(schedule: RoutineSchedule): number {
	return schedule.kind === "event" || !schedule.readyBy
		? 0
		: (schedule.readyLeadMs ?? MAX_ROUTINE_DERIVED_READY_LEAD_MS);
}

export function routineReadyLead(
	routine: Pick<RoutineDefinitionView, "schedule" | "runDurations">,
): number | undefined {
	const schedule = routine.schedule;
	if (schedule.kind === "event" || !schedule.readyBy) return undefined;
	if (schedule.readyLeadMs !== undefined) return schedule.readyLeadMs;
	const durations = routine.runDurations ?? [];
	if (durations.length === 0) return ROUTINE_READY_LEAD_DEFAULT_MS;
	const derived = Math.ceil(Math.max(...durations) * 1.25) + 60_000;
	return Math.min(MAX_ROUTINE_DERIVED_READY_LEAD_MS, Math.max(MIN_ROUTINE_START_WINDOW_MS, derived));
}

export function readyWindowOf(value: Record<string, unknown>, intervalMs?: number): RoutineReadyWindow {
	if (value.readyBy === undefined && value.readyLeadMs === undefined) return {};
	if (value.readyBy !== true) throw new TypeError("Routine readyLeadMs needs readyBy: true.");
	const lead = value.readyLeadMs;
	if (lead === undefined) return { readyBy: true };
	if (
		typeof lead !== "number" ||
		!Number.isSafeInteger(lead) ||
		lead < MIN_ROUTINE_START_WINDOW_MS ||
		lead > MAX_ROUTINE_READY_LEAD_MS ||
		(intervalMs !== undefined && lead >= intervalMs)
	)
		throw new TypeError("Routine readyLeadMs must be one minute to 12 hours and shorter than its interval.");
	return { readyBy: true, readyLeadMs: lead };
}

export function sessionWakeOf(value: Record<string, unknown>, dailyWindow = false): { wakeSession?: boolean } {
	if (value.wakeSession !== undefined && typeof value.wakeSession !== "boolean")
		throw new TypeError("Routine wakeSession must be a boolean.");
	const authoredWake = value.wakeSession as boolean | undefined;
	const wakeSession = dailyWindow ? (authoredWake ?? true) : authoredWake;
	if (wakeSession && (value.readyBy !== undefined || value.readyLeadMs !== undefined))
		throw new TypeError("A session wake cannot use readyBy or readyLeadMs.");
	return wakeSession === undefined ? {} : { wakeSession };
}
