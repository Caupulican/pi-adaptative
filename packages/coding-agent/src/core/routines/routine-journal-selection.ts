/** Latest-run identity and capacity projection for the bounded routine journal. */
import { routineAwayCharge } from "./routine-away-spend.ts";
import {
	MAX_ROUTINE_OCCURRENCES,
	type RoutineDefinitionView,
	type RoutineOccurrence,
	routineJournalRemovable,
	routineOccurrenceSettled,
	routineOwnsOccurrence,
	routineSettlesAt,
	routineTriggerAt,
} from "./routine-contract.ts";

/** The last admitted run at a routine's cached time; the journal preserves insertion order across reload. */
export function routineOccurrenceAtLastRun(
	routine: Pick<RoutineDefinitionView, "routineId" | "incarnationId" | "lastRunAt">,
	item: RoutineOccurrence,
): boolean {
	return routineOwnsOccurrence(routine, item) && routineTriggerAt(item.trigger) === routine.lastRunAt;
}

export function latestRoutineOccurrenceAt(
	routine: Pick<RoutineDefinitionView, "routineId" | "incarnationId" | "lastRunAt">,
	occurrences: Iterable<RoutineOccurrence>,
): RoutineOccurrence | undefined {
	let latest: RoutineOccurrence | undefined;
	for (const item of occurrences) if (routineOccurrenceAtLastRun(routine, item)) latest = item;
	return latest;
}

/** A later equal-time run must outlive the earlier runs whose status it disambiguates. */
export function routineLastRunGroups(
	occurrences: Iterable<RoutineOccurrence>,
	routines: ReadonlyMap<string, RoutineDefinitionView>,
): Map<string, { id: string; count: number }> {
	const groups = new Map<string, { id: string; count: number }>();
	for (const item of occurrences) {
		const routine = routines.get(item.routineId);
		if (!routine || !routineOccurrenceAtLastRun(routine, item)) continue;
		const group = groups.get(item.routineId);
		groups.set(item.routineId, { id: item.occurrenceId, count: (group?.count ?? 0) + 1 });
	}
	return groups;
}

/**
 * Whether the journal can take one more entry, and when a retained entry next becomes droppable by time alone.
 * Replay tombstone capacity is the store's own concern.
 */
export function routineJournalRoom(
	occurrences: readonly RoutineOccurrence[],
	nowMs: number,
	routines: ReadonlyMap<string, RoutineDefinitionView>,
): { readonly room: boolean; readonly exit?: number } {
	if (occurrences.length < MAX_ROUTINE_OCCURRENCES) return { room: true };
	const groups = routineLastRunGroups(occurrences, routines);
	let exit: number | undefined;
	for (const item of occurrences) {
		const group = groups.get(item.routineId);
		if (routineJournalRemovable(item, nowMs) && !(group?.id === item.occurrenceId && group.count > 1))
			return { room: true };
		const settledAt = routineOccurrenceSettled(item, nowMs) ? nowMs : routineSettlesAt(item, nowMs);
		if (settledAt === undefined) continue;
		const charge = routineAwayCharge(item, { maxUsdPerRun: 0 }, nowMs);
		if (charge && charge.until === undefined) continue;
		const at = Math.max(settledAt, charge?.until ?? settledAt);
		if (at > nowMs) exit = Math.min(exit ?? Number.POSITIVE_INFINITY, at);
	}
	return { room: false, ...(exit === undefined ? {} : { exit }) };
}
