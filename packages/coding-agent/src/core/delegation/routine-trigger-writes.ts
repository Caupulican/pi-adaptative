/**
 * Writes that record a routine trigger outside the clock and host-event paths: one observation of a watch condition, a manual claim
 * of a routine, and the retirement of an ended routine with its terminal notice. The functions change the routine state they are
 * given; `persist` is the store's save.
 */

import { isDeepStrictEqual } from "node:util";
import type { WorkerReceiptOrigin } from "../orchestration/worker-receipt-origin.ts";
import { sessionPromptWindowOpen } from "../routines/routine-clock-schedule.ts";
import {
	MAX_ROUTINE_COMMAND_ID_CHARS,
	ROUTINE_JOURNAL_SHARE,
	type RoutineOccurrence,
	routineEnded,
	routineOccurrenceId,
	routineOccurrencesSettled,
} from "../routines/routine-contract.ts";
import { routineUnstartedMarker } from "../routines/routine-origin-reach.ts";
import type { RoutineRetireInput } from "../routines/routine-retired.ts";
import { isSessionPromptSchedule, routineReceiptOrigin } from "../routines/routine-save-origin.ts";
import {
	decideWatchObservation,
	type RoutineWatchObservationInput,
	type RoutineWatchOutcome,
	watchLastSeen,
} from "../routines/routine-watch-edge.ts";
import { WATCH_WAKE_SUMMARY } from "../routines/routine-watch-wake.ts";
import {
	admitRoutineFiring,
	createRoutineOccurrence,
	type RoutineStoreState,
	recordRetiredRoutine,
	recordRoutineFiring,
	routineHasJournalShare,
	routineJournalHasRoom,
	validRoutineLease,
} from "./routine-occurrence-journal.ts";
import { cancelUndispatchedRoutineOccurrences, recordSessionPromptDue, withResult } from "./routine-result-writes.ts";
import { assertRoutineRevision } from "./routine-revision.ts";
import { withRoutineRunState } from "./routine-run-state.ts";

/**
 * Retires the session's ended routines among `ended.routineIds` (`retireEndedRoutines` in the store) and its routines whose
 * saved origin is lost (`lostOrigins`). A lost routine can dispatch nothing more: its undispatched runs are cancelled in
 * this write with an `unstarted:` marker naming the loss, and it is removed, without an end notice that could never be delivered
 * either, once its dispatched runs are settled.
 */
export function retireEndedRoutines(
	state: RoutineStoreState,
	input: RoutineRetireInput,
	persist: () => void,
): { readonly retired: readonly string[]; readonly journalFull: boolean } {
	const retired: string[] = [];
	let journalFull = false;
	let settled = false;
	const losses = new Map((input.lostOrigins ?? []).map((lost) => [lost.routineId, lost.loss]));
	for (const routineId of new Set([...(input.ended?.routineIds ?? []), ...losses.keys()])) {
		const routine = state.routines.get(routineId);
		if (!routine || input.nowMs < Date.parse(routine.updatedAt)) continue;
		if (routine.target.kind === "session" && routine.target.parentSessionId !== input.parentSessionId) continue;
		const loss = losses.get(routineId);
		if (loss !== undefined) {
			if (routine.target.kind !== "session") continue;
			const marker = routineUnstartedMarker(loss);
			const summary = "The routine's origin in its session can never be reached; this run was never dispatched.";
			settled = cancelUndispatchedRoutineOccurrences(state, routineId, input.nowMs, summary, marker) || settled;
			if (!routineOccurrencesSettled(state.occurrences.values(), routine)) continue;
			recordRetiredRoutine(state, state.routines.get(routineId) ?? routine, "origin-lost", input.nowMs);
			state.routines.delete(routineId);
			retired.push(routineId);
			continue;
		}
		const ask = input.ended;
		const ended = ask && routineEnded(routine, input.nowMs);
		if (!ask || !ended || !routineOccurrencesSettled(state.occurrences.values(), routine)) continue;
		const met = ended === "condition" ? routine.conditionMet : undefined;
		if (met && input.nowMs < met.at) continue;
		const trigger: RoutineOccurrence["trigger"] | undefined = met
			? { kind: "condition", occurrenceId: met.occurrenceId, metAt: met.at }
			: ended === "expired" && routine.schedule.kind !== "once" && routine.schedule.expiresAt !== undefined
				? {
						kind: "expiry",
						expiresAt: routine.schedule.expiresAt,
						// A watch that timed out says what its last observation was, so the armer is not left to guess.
						...(routine.cursor.kind === "watch" ? { lastSeen: watchLastSeen(routine.cursor) } : {}),
					}
				: undefined;
		if (trigger) {
			const parentOrigin = routineReceiptOrigin(routine) ?? ask.receiptOrigin;
			if (!parentOrigin || parentOrigin.sessionId !== input.parentSessionId) continue;
			if (!routineJournalHasRoom(state, input.nowMs)) {
				journalFull = true;
				continue;
			}
			const notice = createRoutineOccurrence(
				state,
				routine,
				routineOccurrenceId(routine, trigger),
				trigger,
				input.nowMs,
				parentOrigin,
				ask,
			);
			state.occurrences.set(
				notice.occurrenceId,
				withResult(
					state,
					{ ...notice, phase: "terminal" },
					"cancelled",
					trigger.kind === "condition"
						? "A run reported the end the owner stated as met; the routine was removed."
						: "The routine reached its end time and was removed.",
					parentOrigin.sessionId,
				),
			);
		}
		recordRetiredRoutine(state, routine, ended, input.nowMs);
		state.routines.delete(routineId);
		retired.push(routineId);
	}
	if (retired.length > 0 || settled) persist();
	return { retired, journalFull };
}

export function observeWatch(
	state: RoutineStoreState,
	input: RoutineWatchObservationInput,
	persist: () => void,
): RoutineWatchOutcome {
	const routine = state.routines.get(input.routineId);
	if (
		!routine?.enabled ||
		routine.incarnationId !== input.incarnationId ||
		routine.schedule.kind !== "event" ||
		routine.schedule.source !== "watch" ||
		routine.cursor.kind !== "watch" ||
		routine.target.kind !== "session" ||
		routine.target.parentSessionId !== input.parentSessionId ||
		routineEnded(routine, input.nowMs) ||
		input.nowMs < Date.parse(routine.updatedAt)
	)
		return "stale";
	const decision = decideWatchObservation(routine.cursor, input.observation);
	if (!decision.fire) {
		if (isDeepStrictEqual(decision.cursor, routine.cursor)) return "unchanged";
		state.routines.set(routine.routineId, { ...routine, cursor: decision.cursor });
		persist();
		return "recorded";
	}
	// An earlier firing the armer has not received holds the next one, so a burst of changes wakes it once for the latest state.
	for (const occurrence of state.occurrences.values())
		if (
			occurrence.routineId === routine.routineId &&
			(occurrence.phase === "pending" || occurrence.phase === "claimed" || occurrence.result?.delivery === "pending")
		)
			return "held-busy";
	const parentOrigin = admitRoutineFiring(state, routine, input.parentSessionId, input.nowMs);
	if (!parentOrigin) return "stale";
	if (typeof parentOrigin === "string") return "held-full";
	const sequence = routine.cursor.fires + 1;
	const trigger = { kind: "watch" as const, triggeredAt: input.nowMs, sequence, event: input.event };
	const occurrenceId = routineOccurrenceId(routine, trigger);
	// A replay of a firing already journaled advances the cursor past it without a second occurrence. The firing is its own
	// result, pending delivery to the armer: no worker runs, so nothing sits between the event and whoever waits for it.
	const occurrence =
		state.occurrences.get(occurrenceId) ??
		withResult(
			state,
			{
				...createRoutineOccurrence(state, routine, occurrenceId, trigger, input.nowMs, parentOrigin),
				phase: "terminal",
			},
			"succeeded",
			WATCH_WAKE_SUMMARY,
			parentOrigin.sessionId,
		);
	recordRoutineFiring(state, routine, occurrence, { ...decision.cursor, fires: sequence });
	persist();
	return "fired";
}

export function claimManualRoutineOccurrence(
	state: RoutineStoreState,
	input: {
		routineId: string;
		expectedRevision?: number;
		parentSessionId?: string;
		receiptOrigin?: WorkerReceiptOrigin;
		commandId: string;
		nowMs: number;
		owner: string;
		leaseMs: number;
	},
	persist: () => void,
): RoutineOccurrence {
	if (!validRoutineLease(input)) throw new Error("Routine manual claim requires a valid owner, clock and lease.");
	const routine = state.routines.get(input.routineId);
	if (!routine) throw new Error("Routine does not exist.");
	assertRoutineRevision(routine.revision, input.expectedRevision);
	if (routine.target.kind === "session" && routine.target.parentSessionId !== input.parentSessionId)
		throw new Error("Routine belongs to another parent session.");
	if (input.nowMs < Date.parse(routine.updatedAt))
		throw new Error(
			`This host's clock reads earlier than the routine's last edit (${routine.updatedAt}); run it once the clock has passed that time.`,
		);
	if (
		!input.commandId ||
		input.commandId.length > MAX_ROUTINE_COMMAND_ID_CHARS ||
		input.commandId.trim() !== input.commandId ||
		input.commandId.includes("\0")
	)
		throw new Error("Routine manual command identity is invalid.");
	const trigger = { kind: "manual" as const, commandId: input.commandId, requestedAt: input.nowMs };
	const id = routineOccurrenceId(routine, trigger);
	const existing = state.occurrences.get(id);
	if (existing) return structuredClone(existing);
	if (state.replayTombstones.has(id))
		throw new Error("This manual request was already consumed and has expired from the bounded replay journal.");
	const origin = routineReceiptOrigin(routine) ?? input.receiptOrigin;
	if (!origin || (input.parentSessionId && origin.sessionId !== input.parentSessionId))
		throw new Error("Routine parent receipt origin is unavailable.");
	if (!routineHasJournalShare(state, routine.routineId, input.nowMs))
		throw new Error(
			`Routine ${routine.routineId} already holds ${ROUTINE_JOURNAL_SHARE} unfinished, uncertain or undelivered runs; run it again once its results are delivered.`,
		);
	const direct = isSessionPromptSchedule(routine.schedule);
	if (direct && !sessionPromptWindowOpen(routine.schedule, input.nowMs, input.nowMs, input.nowMs))
		throw new Error("This session check is outside its saved hours or has expired.");
	const created = createRoutineOccurrence(
		state,
		routine,
		id,
		trigger,
		input.nowMs,
		origin,
		direct ? undefined : input,
	);
	const occurrence = direct ? recordSessionPromptDue(state, routine, created) : created;
	if (!direct) {
		state.routines.set(routine.routineId, withRoutineRunState(routine, created));
		state.occurrences.set(id, created);
	}
	persist();
	return structuredClone(occurrence);
}
