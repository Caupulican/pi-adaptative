/** Projects routine results and scheduled tasks into durable inputs for their original session. */
import { ROUTINE_SESSION_PROMPT_TYPE } from "../../kernel/session/parent-input-custom-types.ts";
import { parentInputOriginalDetails } from "../../kernel/session/parent-input-ledger.ts";
import type { SessionEntry } from "../../kernel/session/session-entries.ts";
import { quoted } from "../../kernel/tagged-view.ts";
import {
	MAX_TURN_ORIGIN_SHOWN_CHARS,
	parseTurnOriginRecord,
	type TurnOriginRecord,
} from "../../kernel/turn-origin-stamp.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import { isCiAttemptEvent } from "../events/host-event-contract.ts";
import { HOST_EVENT_KINDS } from "../events/host-event-kinds.ts";
import type { WorkerReceiptOrigin } from "../orchestration/worker-receipt-origin.ts";
import type { ParentInputDelivery, ParentInputDeliveryOptions, ParentInputReceipt } from "../parent-input-delivery.ts";
import { wrapUntrustedText } from "../security/untrusted-boundary.ts";
import { isEpochMillis, isPlainRecord } from "../util/value-guards.ts";
import { MAX_CALENDAR_MISSED_COUNT } from "./calendar-schedule.ts";
import { ROUTINE_BOT_CHANNEL, routineBotOccurrenceRef } from "./routine-bot-reference.ts";
import { sessionPromptWindowOpen } from "./routine-clock-schedule.ts";
import {
	MAX_ROUTINE_EVENT_MISSED_COUNT,
	MAX_ROUTINE_OCCURRENCES,
	nextRoutineAt,
	type RoutineDelivery,
	type RoutineEventTrigger,
	type RoutineIntakeNoticeRecord,
	type RoutineOccurrence,
	type RoutineResult,
	routineCursorAfter,
	routineStartDeadline,
	routineTriggerAt,
	routineTriggerEvents,
} from "./routine-contract.ts";
import { isSessionPromptOccurrence, isSessionPromptSchedule } from "./routine-save-origin.ts";
import type { RoutineStorePort } from "./routine-store-port.ts";
import { isOneShotWatch, routineWakeText, watchCauseText } from "./routine-watch-wake.ts";
import { watchFiredLine } from "./watch-contract.ts";

export { ROUTINE_SESSION_PROMPT_TYPE };
export const ROUTINE_COMPLETION_TYPE = "routine-completion";
/** Longest preview of a run's report the owner's history row carries; the model reads the whole fenced report. */
export const MAX_RESULT_PREVIEW_CHARS = 160;

/** The first words of a run's report on one line, control characters collapsed, for the owner's history row and a retired routine's record. */
export function resultPreview(summary: string): string | undefined {
	const flat = summary.replace(/[\p{Cc}\s]+/gu, " ").trim();
	if (flat.length === 0) return undefined;
	return flat.length > MAX_RESULT_PREVIEW_CHARS ? `${flat.slice(0, MAX_RESULT_PREVIEW_CHARS - 1)}…` : flat;
}
/** Why a result that would start a parent turn rides with the owner's next turn instead. */
export const ROUTINE_RESULT_WAKES_HOLD = "max_result_wakes_per_day_reached";
export const ROUTINE_INTAKE_NOTICE_TYPE = "routine-intake";

/**
 * Who wrote the words a routine run carries, when not the owner: an event trigger carrying any occurrence of a
 * third-party-authored kind, or a progress brief a third party's run wrote (`progressUntrusted`). It travels with the run,
 * in its worker dispatch and in its result, and derives from the occurrence alone, so a replay and a redelivery carry
 * the same origin.
 */
export function routineTurnOrigin(
	occurrence: Pick<RoutineOccurrence, "trigger" | "progressUntrusted">,
): TurnOriginRecord | undefined {
	if (occurrence.progressUntrusted === true) return { v: 1, k: "host-event", thirdParty: true };
	const trigger = occurrence.trigger;
	// A watch firing's excerpt (a command's output, a page's words) is untrusted data: the run that reads it is not the owner's.
	if (trigger.kind === "watch")
		return trigger.event.excerpt === undefined ? undefined : { v: 1, k: "host-event", thirdParty: true };
	if (
		trigger.kind !== "event" ||
		!routineTriggerEvents(trigger).some((event) => HOST_EVENT_KINDS[event.kind].authorship === "third-party-authored")
	)
		return undefined;
	return { v: 1, k: "host-event", thirdParty: true };
}

/** The channel a routine's prompt to a bot's own session is recorded as having come by. */
export { ROUTINE_BOT_CHANNEL } from "./routine-bot-reference.ts";

/**
 * The origin a routine's prompt carries into a bot's own session: the routine's (the owner's automation, never the owner's
 * words), or a third party's host event when its occurrence carried a third party's words (`routineTurnOrigin`). Its
 * reference is its occurrence's, so an occurrence delivered again runs one turn of the bot's.
 */
export function routineBotMessageOrigin(
	occurrence: Pick<RoutineOccurrence, "occurrenceId" | "trigger" | "progressUntrusted">,
	prompt: string,
): TurnOriginRecord {
	const record = parseTurnOriginRecord({
		...(routineTurnOrigin(occurrence) ?? { v: 1, k: "routine" }),
		channel: ROUTINE_BOT_CHANNEL,
		ref: routineBotOccurrenceRef(occurrence.occurrenceId),
		...(prompt.trim().length > 0 ? { shown: prompt.slice(0, MAX_TURN_ORIGIN_SHOWN_CHARS) } : {}),
	});
	if (!record) throw new TypeError("A routine's turn origin is invalid.");
	return record;
}

/** What the parent reads about the event trigger, outside the worker's evidence: the host's own facts. */
function routineEventCause(trigger: RoutineEventTrigger, count: string): string {
	const { missedCount } = trigger;
	if (isCiAttemptEvent(trigger.event)) {
		const missed =
			missedCount > 0
				? ` It also covers ${count} earlier matching CI ${missedCount === 1 ? "attempt that did not start a run of its own" : "attempts that did not start a run of their own"}.`
				: "";
		const gap = trigger.historyGap
			? " Some CI history was not observed by this session; attempts in between may be missing."
			: "";
		return ` It ran for a CI ${trigger.event.conclusion} result.${missed}${gap}`;
	}
	const carried = routineTriggerEvents(trigger).length;
	const missed =
		missedCount > 0
			? ` ${count} more matching GitHub ${missedCount === 1 ? "occurrence was" : "occurrences were"} not carried by any run.`
			: "";
	const gap = trigger.historyGap
		? " Some GitHub history was not observed by this session; occurrences in between may be missing."
		: "";
	return ` It ran for ${carried} GitHub ${carried === 1 ? "occurrence" : "occurrences"}, the latest a ${trigger.event.kind} by ${trigger.event.author}.${missed}${gap}`;
}

/** Whether a result carries to the owner's next turn because it is quiet: the run reported that the owner needs no update. */
export function routineResultIsQuiet(result: Pick<RoutineResult, "ownerUpdate">): boolean {
	return result.ownerUpdate === "none";
}

/** The words the model reads after a routine's fenced report. A quiet result waits for the owner; a held one waited for the wake bound. */
function routineResultContent(flags: { readonly quiet: boolean; readonly holds: boolean }, report: string): string {
	if (flags.quiet)
		return `${report}\nNo owner update is needed; mention it only if it bears on what the owner asks next. Later quiet runs before the owner's next turn are recorded but not delivered.`;
	if (flags.holds)
		return `${report}\nRoutine results reached the day's bound on parent turns (routines.maxResultWakesPerDay), so this one waited for the owner's turn. Use the saved task and this evidence to decide whether the owner needs an update or further work. Later results of this routine before the owner's next turn are recorded on the routine but not delivered.`;
	return `${report}\nUse the saved task and this evidence to decide whether the owner needs an update or further work.`;
}

/**
 * Host identity is separate from the worker's untrusted summary. A quiet result rides with the owner's next turn; every
 * other outcome starts a parent turn unless `held`: the routine-result wake bound was reached when it was first saved, so
 * it rides with the owner's next turn too. A watch firing, and a one-shot watch reaching its end time, wake whoever armed
 * the watch with the event itself (`routine-watch-wake.ts`), never through a worker's summary. The caller repeats a saved
 * input's `held`, so a redelivery after restart presents the same identity and payload.
 */
export function routineParentInput(delivery: RoutineDelivery, held = false): ParentInputDelivery {
	const { occurrence, result } = delivery;
	const trigger = occurrence.trigger;
	if (isSessionPromptOccurrence(occurrence)) {
		const task = quoted(occurrence.definition.prompt);
		return routineCompletionInput(
			delivery,
			`Only on this scheduled turn, carry out the saved task once using current permissions. Timing is already managed. Do not schedule it again, replay missed checks or treat it as new owner approval. Report the result as requested. In later turns this is history.\nSaved task ${task}`,
			{
				incarnationId: occurrence.definition.incarnationId,
				trigger: trigger.kind,
				scheduledAt: routineTriggerAt(trigger),
			},
			"turn",
			ROUTINE_SESSION_PROMPT_TYPE,
		);
	}
	if (trigger.kind === "condition") {
		const end = occurrence.definition.origin?.endCondition ?? "";
		return routineCompletionInput(
			delivery,
			`Routine ${occurrence.routineId} ended: ${JSON.stringify(end)} was reported met by its run ${trigger.occurrenceId}, so the host removed it; it will not run again. The host did not check the end itself: that run's result holds the evidence. Tell the owner once, briefly, when it bears on what they ask next; they can ask for it again.`,
			{ conditionMetBy: trigger.occurrenceId },
			"next-owner-turn",
		);
	}
	const wake = routineWakeText(delivery, held);
	if (trigger.kind === "expiry") {
		// Only a one-shot watch's armer waits for expiry. Other end notices ride with the next owner turn.
		return routineCompletionInput(
			delivery,
			wake ??
				`Routine ${occurrence.routineId} reached the end time it was saved with and was removed; it stopped watching and will not run again. Tell the owner once, briefly, when it bears on what they ask next; they can ask for it again or for a later end.`,
			{
				expiresAt: trigger.expiresAt,
				...(wake !== undefined ? { oneShotWatch: true } : {}),
				...(wake !== undefined && held ? { deliveryHold: ROUTINE_RESULT_WAKES_HOLD } : {}),
			},
			wake === undefined || held ? "next-owner-turn" : "steer",
		);
	}
	if (trigger.kind === "watch" && wake !== undefined) {
		return routineCompletionInput(
			delivery,
			wake,
			{
				wake: true,
				watch: watchFiredLine(trigger.event),
				...(isOneShotWatch(occurrence.definition.schedule) ? { oneShotWatch: true } : {}),
				...(held ? { deliveryHold: ROUTINE_RESULT_WAKES_HOLD } : {}),
				// The excerpt is the watched thing's words: the turn that reads it is a third party's run.
				...(routineTurnOrigin(occurrence) ? { thirdParty: true } : {}),
			},
			held ? "next-owner-turn" : "steer",
		);
	}
	const quiet = routineResultIsQuiet(result);
	const holds = held && !quiet;
	const missedCount = trigger.kind === "manual" || trigger.kind === "watch" ? 0 : trigger.missedCount;
	// A count recorded at its saturation bound stands for that many or more.
	const saturated =
		trigger.kind === "event"
			? missedCount >= MAX_ROUTINE_EVENT_MISSED_COUNT
			: occurrence.definition.schedule.kind === "calendar" && missedCount >= MAX_CALENDAR_MISSED_COUNT;
	const count = saturated ? `at least ${missedCount}` : `${missedCount}`;
	let missed = "";
	if (trigger.kind === "event") missed = routineEventCause(trigger, count);
	else if (trigger.kind === "watch") missed = ` It ran because of this: ${watchCauseText(trigger.event)}.`;
	else if (missedCount > 0)
		missed = ` It also covers ${count} earlier scheduled ${missedCount === 1 ? "slot" : "slots"} that did not run.`;
	const evidence = wrapUntrustedText(result.summary, `routine-result:${occurrence.occurrenceId}`, {
		nonce: result.digest,
	});
	const head = `Routine ${occurrence.routineId} ended: ${quiet ? "succeeded with nothing for the owner" : result.outcome}.`;
	const preview = resultPreview(result.summary);
	return routineCompletionInput(
		delivery,
		routineResultContent({ quiet, holds }, `${head}${missed}\n${evidence}`),
		{
			...(preview ? { resultPreview: preview } : {}),
			...(missedCount > 0 ? { missedCount } : {}),
			...(saturated ? { missedCountIsLowerBound: true as const } : {}),
			...(trigger.kind === "event"
				? {
						hostEvent: {
							eventId: trigger.event.eventId,
							...(isCiAttemptEvent(trigger.event)
								? { runAttempt: trigger.event.identity.runAttempt, conclusion: trigger.event.conclusion }
								: { eventIds: routineTriggerEvents(trigger).map((event) => event.eventId) }),
							...(trigger.historyGap ? { historyGap: true as const } : {}),
						},
					}
				: {}),
			...(trigger.kind === "watch"
				? {
						watch: watchFiredLine(trigger.event),
					}
				: {}),
			...(quiet ? { ownerUpdate: "none" as const } : {}),
			...(holds ? { deliveryHold: ROUTINE_RESULT_WAKES_HOLD } : {}),
			// The run's report can quote the third party's words: the turn that reads it is a third party's run.
			...(routineTurnOrigin(occurrence) ? { thirdParty: true as const } : {}),
		},
		quiet || holds ? "next-owner-turn" : undefined,
	);
}

/**
 * The parent inputs that can carry a stored result to its session: its own input, and the session wake that stands in for
 * the worker that armed its watch when that worker cannot take it (`routine-runtime-assembly.ts`).
 */
export function routineResultInputIds(delivery: RoutineDelivery): readonly [own: string, sessionWake: string] {
	const own = `routine:${sha256Json([delivery.occurrence.occurrenceId, delivery.result.digest])}`;
	return [own, `${own}:session`];
}

/** A delivered result's parent input receipt, or `"settled"`: it was settled elsewhere first and nothing was appended. */
export type RoutineDeliveryReceipt = { readonly entryId: string } | "settled";

/** Thrown under the transcript lock by {@link deliverWhileOwed}'s append: the delivery is no longer owed. */
class DeliverySettled extends Error {}

interface SessionPromptClock {
	readonly openedAt: number | undefined;
	now(): number;
}

/**
 * An occurrence can wait for the foreground both before and after its canonical append. Check exactly the same
 * saved identity and slot at each handoff, even after the bounded occurrence journal has pruned the result.
 */
function currentSessionPrompt(
	store: Pick<RoutineStorePort, "getRoutine">,
	details: unknown,
	openedAt: number | undefined,
	nowMs: number,
): boolean {
	if (!isEpochMillis(openedAt) || !isEpochMillis(nowMs)) throw new Error("The session clock is unavailable.");
	if (!isPlainRecord(details) || typeof details.routineId !== "string" || !isEpochMillis(details.scheduledAt))
		return false;
	const routine = store.getRoutine(details.routineId);
	if (!routine || routine.revision !== details.routineRevision || routine.incarnationId !== details.incarnationId)
		return false;
	const { schedule } = routine;
	const at = details.scheduledAt;
	if (!isSessionPromptSchedule(schedule) || !sessionPromptWindowOpen(schedule, at, openedAt, nowMs)) return false;
	// A manual run is an explicit request of its own, even for a paused routine. An edit still changes its revision.
	if (details.trigger === "manual") return true;
	if (details.trigger !== "schedule" || !routine.enabled || schedule.kind === "event") return false;
	const deadline = routineStartDeadline(schedule, at);
	const next = nextRoutineAt(schedule, routineCursorAfter(schedule, at));
	return (deadline === undefined || nowMs <= deadline) && (next === undefined || nowMs < next);
}

/** Called only for a pending turn, including recovery of an opened wake with no provider request. */
export function obsoleteSessionPrompt(
	store: Pick<RoutineStorePort, "reload" | "getRoutine">,
	entry: SessionEntry | undefined,
	clock: SessionPromptClock,
): boolean {
	if (entry?.type !== "custom_message" || entry.customType !== ROUTINE_SESSION_PROMPT_TYPE) return false;
	store.reload();
	return !currentSessionPrompt(store, parentInputOriginalDetails(entry), clock.openedAt, clock.now());
}

/**
 * Delivers `input` through `deliver` only while `owed` holds, read under the transcript lock right before the append,
 * so a delivery settled while it waited for the session (an owner's stop settles the ones it ends) is never delivered
 * too, and resolves `"settled"`. While `stopWaiting` (an owner's stop of the bot whose session this is waits to be
 * taken) nothing is appended either: the delivery fails, to be tried again once the stop, taken, has settled what it
 * covers, so no wake starts a turn across a stop. A replay of an input already saved appends nothing and resolves its
 * receipt.
 */
export async function deliverWhileOwed(
	input: ParentInputDelivery,
	deliver: (input: ParentInputDelivery, options: ParentInputDeliveryOptions) => Promise<ParentInputReceipt>,
	owed: () => boolean,
	stopWaiting: () => boolean,
): Promise<RoutineDeliveryReceipt> {
	const withAppend: ParentInputDeliveryOptions["withAppend"] = (append) => {
		if (!owed()) throw new DeliverySettled(`Delivery ${input.deliveryId} was settled before its append.`);
		if (stopWaiting())
			throw new Error(`Delivery ${input.deliveryId} waits for the owner's stop of the bot to be taken.`);
		return append();
	};
	try {
		return await deliver(input, { withAppend });
	} catch (error) {
		if (error instanceof DeliverySettled) return "settled";
		throw error;
	}
}

/**
 * Delivers `input`, a parent input of `delivery`, only while its result is still pending in `store`
 * ({@link deliverWhileOwed}): the store is read again under the transcript lock, so a result an owner's stop marked by
 * its note is never delivered too.
 */
export function deliverWhilePending(
	store: Pick<
		RoutineStorePort,
		"reload" | "listPendingRoutineDeliveries" | "getRoutine" | "acknowledgeRoutineDelivery"
	>,
	{ occurrence, result }: RoutineDelivery,
	input: ParentInputDelivery,
	deliver: (input: ParentInputDelivery, options: ParentInputDeliveryOptions) => Promise<ParentInputReceipt>,
	stopWaiting: () => boolean,
	clock: SessionPromptClock,
): Promise<RoutineDeliveryReceipt> {
	const pending = (): boolean => {
		store.reload();
		const owed = store
			.listPendingRoutineDeliveries(result.recipient, 2 * MAX_ROUTINE_OCCURRENCES)
			.some(
				(entry) =>
					entry.occurrence.occurrenceId === occurrence.occurrenceId && entry.result.digest === result.digest,
			);
		if (!owed || !isSessionPromptOccurrence(occurrence)) return owed;
		const nowMs = clock.now();
		if (currentSessionPrompt(store, input.message.details, clock.openedAt, nowMs)) return true;
		// The transcript already checked for a saved receipt before entering withAppend. Retire only this unsent slot.
		store.acknowledgeRoutineDelivery({
			occurrenceId: occurrence.occurrenceId,
			recipient: result.recipient,
			resultDigest: result.digest,
			deliveryMarker: "skipped:obsolete_session_prompt",
			nowMs,
		});
		return false;
	};
	return deliverWhileOwed(input, deliver, pending, stopWaiting);
}

/** One stored result's parent input: its identity is the occurrence and result digest, so a redelivery is the same. */
function routineCompletionInput(
	delivery: RoutineDelivery,
	content: string,
	details: Record<string, unknown>,
	mode: ParentInputDelivery["mode"],
	customType = ROUTINE_COMPLETION_TYPE,
): ParentInputDelivery {
	const { occurrence, result } = delivery;
	// Field order is part of the payload digest used on replay.
	const message = {
		customType,
		display: true,
		content,
		details: {
			occurrenceId: occurrence.occurrenceId,
			routineId: occurrence.routineId,
			routineRevision: occurrence.routineRevision,
			...(customType === ROUTINE_SESSION_PROMPT_TYPE ? {} : { outcome: result.outcome }),
			resultDigest: result.digest,
			...details,
		},
	};
	return {
		deliveryId: routineResultInputIds(delivery)[0],
		payloadDigest: sha256Json(message),
		message,
		origin: occurrence.parentOrigin,
		...(mode ? { mode } : {}),
	};
}

/**
 * The owner-visible notice of one decided intake request, carried with the owner's next turn: the host's plain cadence
 * and every timing part the host chose because the owner left it open, why a request was refused, or which words read
 * as a request the host could not compile. Its identity and payload derive from the retained record alone (the
 * request and how it ended), so a redelivery after restart is the same input; `origin` is captured per delivery.
 */
export function routineIntakeNotice(
	record: RoutineIntakeNoticeRecord,
	origin: WorkerReceiptOrigin,
): ParentInputDelivery {
	const { outcome } = record;
	const defaults = record.defaults?.length
		? `\nThe owner did not state everything, so the host chose: ${record.defaults.join("; ")}. The owner can change it in plain words.`
		: "";
	let content: string;
	if (outcome.kind === "created" && outcome.wakeSession)
		content = `Scheduled (same session): ${outcome.cadence} - ${JSON.stringify(record.prompt)}\nRoutine ${outcome.routineId} wakes the model while this session is open, with its current permissions and spending limits. The owner can change, pause or cancel it.${defaults}`;
	else if (outcome.kind === "created" && outcome.recipient)
		content = `Scheduled${outcome.recipient === "unknown" ? "" : ` (${outcome.recipient} ${outcome.recipientId})`}: ${outcome.cadence} - ${JSON.stringify(record.prompt)}\nRoutine ${outcome.routineId} was created from the owner's request. Its current status may have changed; inspect it before relying on it.${defaults}`;
	else if (outcome.kind === "created")
		content = `Scheduled (read-only): ${outcome.cadence} - ${JSON.stringify(record.prompt)}\nRoutine ${outcome.routineId} was created from the owner's own words. Its worker cannot edit existing files, create files outside its scratch area or use the network. The owner can ask to change, widen or cancel it.${defaults}`;
	else if (outcome.kind === "refused")
		content = `Not scheduled: ${outcome.reason} - ${JSON.stringify(record.prompt)}\nThe owner's request was recognized but no routine was created.`;
	else
		content = `Could not schedule what reads as a request: ${outcome.reason} - ${JSON.stringify(record.prompt)}\nNo routine was created. If it was meant, the owner can restate it.`;
	const message = {
		customType: ROUTINE_INTAKE_NOTICE_TYPE,
		display: true,
		content,
		details: {
			routineIntakeKey: record.key,
			sourceId: record.sourceId,
			...(outcome.kind === "created" ? { routineId: outcome.routineId } : { [outcome.kind]: outcome.reason }),
		},
	};
	return {
		deliveryId: routineIntakeNoticeId(record),
		payloadDigest: sha256Json(message),
		message,
		origin,
		mode: "next-owner-turn",
	};
}

/** One notice per request and outcome: a request's record always delivers under the same id. */
export function routineIntakeNoticeId(record: RoutineIntakeNoticeRecord): string {
	return `${ROUTINE_INTAKE_NOTICE_TYPE}:${sha256Json([record.key, record.outcome.kind])}`;
}

/**
 * Whether a canonical parent input is a result of this routine carried for the owner's next turn for the same cause:
 * a quiet result (`quiet`), or one the wake bound held (`held`).
 */
export function isCarriedRoutineCompletion(
	entry: SessionEntry | undefined,
	routineId: string,
	cause: "quiet" | "held",
): boolean {
	if (entry?.type !== "custom_message" || entry.customType !== ROUTINE_COMPLETION_TYPE) return false;
	const details = parentInputOriginalDetails(entry);
	if (typeof details !== "object" || details === null || !("routineId" in details) || details.routineId !== routineId)
		return false;
	// A watch's quiet result that the wake bound held carries both marks; it is the held one.
	return cause === "quiet"
		? "ownerUpdate" in details && details.ownerUpdate === "none" && !("deliveryHold" in details)
		: "deliveryHold" in details && details.deliveryHold === ROUTINE_RESULT_WAKES_HOLD;
}
