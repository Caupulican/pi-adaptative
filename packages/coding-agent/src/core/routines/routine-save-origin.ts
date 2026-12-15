/**
 * Where a session routine was saved in its parent session, and what it carries for it. A routine that runs workers (interval,
 * one-time, calendar, CI and GitHub events) carries the worker authority captured when it was saved, an execution snapshot
 * whose saved intent holds the parent position it was saved at (its receipt origin). A watch runs no worker (its firing wakes
 * whoever armed it), so it carries the receipt origin alone; a watch saved before that keeps the snapshot it was saved with. A
 * named bot clock schedule may pin a parent receipt origin; legacy bot and team schedules have none. Every read of the receipt origin goes through
 * {@link routineReceiptOrigin}, and the store and the parser hold the same shape through {@link routineSaveOriginRefusal}.
 */
import { posix, win32 } from "node:path";
import { parseWorkerSavedIntent, type WorkerSavedIntent } from "../delegation/worker-saved-intent.ts";
import { type WorkerReceiptOrigin, workerReceiptOriginFromValue } from "../orchestration/worker-receipt-origin.ts";
import { hasOnlyKeys, isPlainRecord } from "../util/value-guards.ts";
import type {
	PersistentRoutineDefinition,
	RoutineOccurrence,
	RoutineSchedule,
	RoutineScheduleInput,
	UpsertPersistentRoutineInput,
} from "./routine-contract.ts";
import { boundedRoutineText } from "./routine-field-guards.ts";

export interface RoutineExecutionSnapshot {
	readonly parentSessionId: string;
	/** Opaque, bounded parent-branch anchor captured with the routine; never refreshed from a later branch. */
	readonly parentBranchAnchor: string;
	readonly profileId?: string;
	readonly savedIntent: WorkerSavedIntent;
}

/** Where a routine was saved and, for a worker run, the authority admitted there. */
export interface RoutineSaveOrigin {
	readonly executionSnapshot?: RoutineExecutionSnapshot;
	readonly receiptOrigin?: WorkerReceiptOrigin;
	readonly botProjectCwd?: string;
	readonly teamProjectCwd?: string;
}

export function parseRoutineExecutionSnapshot(value: unknown): RoutineExecutionSnapshot {
	if (
		!isPlainRecord(value) ||
		!hasOnlyKeys(value, ["parentSessionId", "parentBranchAnchor", "profileId", "savedIntent"])
	)
		throw new TypeError("Routine execution snapshot is invalid.");
	const parentSessionId = boundedRoutineText(value.parentSessionId, 200, "parent session id");
	const parentBranchAnchor = boundedRoutineText(value.parentBranchAnchor, 512, "parent branch anchor");
	const profileId = value.profileId === undefined ? undefined : boundedRoutineText(value.profileId, 256, "profile id");
	const savedIntent = parseWorkerSavedIntent(value.savedIntent);
	if (
		savedIntent.receiptOrigin.sessionId !== parentSessionId ||
		savedIntent.receiptOrigin.leafId !== parentBranchAnchor
	)
		throw new TypeError("Routine execution snapshot does not match its parent session.");
	return { parentSessionId, parentBranchAnchor, ...(profileId ? { profileId } : {}), savedIntent };
}

/** The stored origin fields of a routine, parsed strictly; a malformed one makes the whole routine unreadable. */
export function parseRoutineSaveOrigin(value: {
	readonly executionSnapshot?: unknown;
	readonly receiptOrigin?: unknown;
	readonly botProjectCwd?: unknown;
	readonly teamProjectCwd?: unknown;
}): Pick<PersistentRoutineDefinition, "executionSnapshot" | "receiptOrigin" | "botProjectCwd" | "teamProjectCwd"> {
	const cwd =
		value.botProjectCwd === undefined
			? undefined
			: boundedRoutineText(value.botProjectCwd, 32768, "project directory");
	if (cwd && !posix.isAbsolute(cwd) && !win32.isAbsolute(cwd))
		throw new Error("A bot schedule requires an absolute project directory.");
	const teamCwd =
		value.teamProjectCwd === undefined
			? undefined
			: boundedRoutineText(value.teamProjectCwd, 32768, "team project directory");
	if (teamCwd && !posix.isAbsolute(teamCwd) && !win32.isAbsolute(teamCwd))
		throw new Error("A team schedule requires an absolute project directory.");
	return {
		...(cwd ? { botProjectCwd: cwd } : {}),
		...(teamCwd ? { teamProjectCwd: teamCwd } : {}),
		...(value.executionSnapshot === undefined
			? {}
			: { executionSnapshot: parseRoutineExecutionSnapshot(value.executionSnapshot) }),
		...(value.receiptOrigin === undefined
			? {}
			: { receiptOrigin: workerReceiptOriginFromValue(value.receiptOrigin) }),
	};
}

/** Session-only clock schedules deliver their prompt to the session instead of starting a worker. */
export function isSessionPromptSchedule(schedule: RoutineSchedule | RoutineScheduleInput): boolean {
	return (schedule.kind === "interval" || schedule.kind === "calendar") && schedule.wakeSession === true;
}

export function isSessionPromptOccurrence(occurrence: RoutineOccurrence): boolean {
	return (
		occurrence.target.kind === "session" &&
		isSessionPromptSchedule(occurrence.definition.schedule) &&
		(occurrence.trigger.kind === "schedule" || occurrence.trigger.kind === "manual") &&
		occurrence.phase === "terminal" &&
		occurrence.result?.outcome === "succeeded"
	);
}

/** Watches and session-prompt clocks wake the session; all other schedules start workers. */
export function routineRunsWorkers(schedule: RoutineSchedule | RoutineScheduleInput): boolean {
	return !isSessionPromptSchedule(schedule) && (schedule.kind !== "event" || schedule.source !== "watch");
}

/** The branch position pinned when a session routine or named bot schedule was saved. */
export function routineReceiptOrigin(
	definition: Pick<PersistentRoutineDefinition, "executionSnapshot" | "receiptOrigin">,
): WorkerReceiptOrigin | undefined {
	return definition.executionSnapshot?.savedIntent.receiptOrigin ?? definition.receiptOrigin;
}

/** The parent that owns scheduling and receipts. Unpinned bot and group schedules may be held by any root. */
export function routineParentId(
	definition: Pick<PersistentRoutineDefinition, "target" | "receiptOrigin">,
): string | undefined {
	return definition.target.kind === "session"
		? definition.target.parentSessionId
		: definition.receiptOrigin?.sessionId;
}

/** Room schedules deliver at the requested slot. Early preparation belongs to a named bot. */
export function teamReadyWindowRefusal(schedule: RoutineSchedule): string | undefined {
	return schedule.kind === "interval" && (schedule.readyBy || schedule.readyLeadMs !== undefined)
		? "A team schedule cannot start before its scheduled slot."
		: undefined;
}

/**
 * Why a routine's origin fields do not fit its target and schedule, or undefined when they do: a session routine carries
 * exactly one origin of that session, a routine that runs workers carries it in its execution snapshot, and a named clock schedule may pin its parent without any worker authority.
 */
export function routineSaveOriginRefusal(
	definition: Pick<
		PersistentRoutineDefinition,
		"target" | "schedule" | "executionSnapshot" | "receiptOrigin" | "botProjectCwd" | "teamProjectCwd"
	>,
): string | undefined {
	const { target, executionSnapshot, receiptOrigin } = definition;
	if (target.kind === "team") {
		if (executionSnapshot || receiptOrigin || definition.botProjectCwd)
			return "A team schedule cannot carry a session or bot origin.";
		if (isSessionPromptSchedule(definition.schedule)) return "A team schedule cannot be a session prompt.";
		if (Boolean(target.teamIncarnationId) !== Boolean(definition.teamProjectCwd))
			return "A team schedule saves its project and group identity together.";
		if (definition.teamProjectCwd && definition.schedule.kind !== "interval")
			return "A team schedule requires an interval.";
		if (definition.teamProjectCwd) return teamReadyWindowRefusal(definition.schedule);
		return undefined;
	}
	if (definition.teamProjectCwd) return "Only a team schedule can pin a team project.";
	if (
		definition.schedule.kind === "calendar" &&
		definition.schedule.dailyWindow &&
		definition.schedule.wakeSession === false &&
		(target.kind !== "bot" || !receiptOrigin || !definition.botProjectCwd || executionSnapshot)
	)
		return "A non-session daily window requires a project-bound named bot.";
	if (
		definition.schedule.kind === "calendar" &&
		definition.schedule.dailyWindow &&
		definition.schedule.wakeSession === false &&
		(definition.schedule.readyBy || definition.schedule.readyLeadMs !== undefined)
	)
		return "A named bot daily window cannot start before its scheduled slot.";
	if (isSessionPromptSchedule(definition.schedule)) {
		if (target.kind !== "session") return "A session wake must target a session.";
		if (executionSnapshot || !receiptOrigin || definition.botProjectCwd)
			return "A session wake requires only its saved session receipt origin.";
		return receiptOrigin.sessionId === target.parentSessionId
			? undefined
			: "Routine snapshot does not match its session target.";
	}
	if (target.kind === "bot" && definition.schedule.kind !== "event" && !executionSnapshot)
		return Boolean(receiptOrigin) === Boolean(definition.botProjectCwd)
			? undefined
			: "A bot schedule saves its project and receipt origin together.";
	if (definition.botProjectCwd) return "Only a named bot clock schedule can pin a project.";
	if (target.kind !== "session")
		return executionSnapshot || receiptOrigin ? "A bot or team routine has no session to be saved in." : undefined;
	if (executionSnapshot && receiptOrigin) return "A session routine records where it was saved once.";
	if (!executionSnapshot && !receiptOrigin)
		return "A session routine requires the host-admitted position it was saved at.";
	if (!executionSnapshot && routineRunsWorkers(definition.schedule))
		return "Session routines that run workers require a host-admitted execution snapshot.";
	return routineReceiptOrigin(definition)?.sessionId === target.parentSessionId &&
		(executionSnapshot === undefined || executionSnapshot.parentSessionId === target.parentSessionId)
		? undefined
		: "Routine snapshot does not match its session target.";
}

/** Editing or pausing the same bot without resubmitting its binding preserves the project and recipient together. */
export function savedRoutineOrigin(
	input: UpsertPersistentRoutineInput,
	existing: PersistentRoutineDefinition | undefined,
) {
	if (
		input.teamProjectCwd === undefined &&
		input.target.kind === "team" &&
		existing?.target.kind === "team" &&
		input.target.teamId === existing.target.teamId
	)
		return parseRoutineSaveOrigin({ ...input, teamProjectCwd: existing.teamProjectCwd });
	if (
		input.receiptOrigin === undefined &&
		input.botProjectCwd === undefined &&
		input.target.kind === "bot" &&
		existing?.target.kind === "bot" &&
		input.target.agentId === existing.target.agentId
	)
		return parseRoutineSaveOrigin({
			...input,
			receiptOrigin: existing.receiptOrigin,
			botProjectCwd: existing.botProjectCwd,
		});
	return parseRoutineSaveOrigin(input);
}
