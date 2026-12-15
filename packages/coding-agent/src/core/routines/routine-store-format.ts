/**
 * Which format version the routine store is written in. Each version adds fields an earlier build cannot read, and a store is
 * written in the oldest version that holds every field it carries, so a build that predates a field refuses the store instead of
 * dropping the routines it cannot read: 3 is the current shape (a revision counter, no legacy routine key), 4 adds progress, 5
 * arming stamps and wake addresses, 6 a watch saved with its receipt origin and no execution snapshot, 7 a worker's watch
 * scope, 8 a goal's arming stamp that names the owner source the goal was started from. 9 pins a named bot schedule to its saved
 * project. 10 preserves pending task stops. 11 preserves session clocks, daily windows and their intake decisions.
 * 12 preserves team creation receipts, frozen room excerpts and project-bound team schedules. 13 protects team coordinators.
 */
import type {
	RoutineDefinitionView,
	RoutineIntakeSession,
	RoutineOccurrence,
	RoutineSchedule,
	RoutineScheduleInput,
} from "./routine-contract.ts";
import { carriesRoutineArming } from "./routine-provenance.ts";

/** Every store version this build reads; 1 and 2 are the first shapes, which it rewrites in the current one. */
export const ROUTINE_STORE_VERSIONS: readonly number[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];

/** The version to write for these routines and occurrences (an occurrence's frozen definition counts like a routine). */
export function routineStoreFormatVersion(
	routines: readonly RoutineDefinitionView[],
	occurrences: readonly RoutineOccurrence[],
	pendingTaskStops = false,
	intakeSessions: readonly RoutineIntakeSession[] = [],
): number {
	const definitions = [...routines, ...occurrences.map((occurrence) => occurrence.definition)];
	if (
		definitions.some((definition) => definition.teamProjectCwd !== undefined) ||
		intakeSessions.some((session) =>
			session.unannounced?.some(({ outcome }) => outcome.kind === "created" && outcome.recipient !== undefined),
		)
	)
		return 12;
	const needs11 = (schedule: RoutineSchedule | RoutineScheduleInput) =>
		(schedule.kind === "interval" || schedule.kind === "calendar") &&
		(schedule.wakeSession !== undefined || (schedule.kind === "calendar" && schedule.dailyWindow !== undefined));
	if (
		definitions.some(({ schedule }) => needs11(schedule)) ||
		intakeSessions.some(
			(session) =>
				session.batch?.requests?.some(({ schedule }) => needs11(schedule)) ||
				session.unannounced?.some(({ outcome }) => outcome.kind === "created" && outcome.wakeSession === true),
		)
	)
		return 11;
	if (pendingTaskStops) return 10;
	if (definitions.some((definition) => definition.botProjectCwd !== undefined)) return 9;
	if (definitions.some((definition) => definition.armedBy?.kind === "goal" && definition.armedBy.ownerSourceId))
		return 8;
	if (definitions.some((definition) => definition.workerScope !== undefined)) return 7;
	if (definitions.some((definition) => definition.receiptOrigin !== undefined)) return 6;
	if (definitions.some(carriesRoutineArming)) return 5;
	return routines.some((routine) => routine.progress !== undefined) ||
		occurrences.some(
			(occurrence) => occurrence.progressBrief !== undefined || occurrence.progressUntrusted !== undefined,
		)
		? 4
		: 3;
}
