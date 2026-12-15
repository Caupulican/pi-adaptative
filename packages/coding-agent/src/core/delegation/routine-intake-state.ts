/**
 * Owner-intake state of routines: the admission of one intake creation (its origin consumed, its per-session window and its live
 * caps), the per-session intake progress a write records, and the answers a routine tool save marks. The functions change the
 * routine state they are given; `persist` is the store's save.
 */
import {
	MAX_ROUTINE_INTAKE_ANSWERED,
	MAX_ROUTINE_INTAKE_ORIGINS,
	MAX_ROUTINE_INTAKE_SESSIONS,
	MAX_ROUTINE_INTAKE_UNANNOUNCED,
	type PersistentRoutineTarget,
	parseRoutineIntakeOrigin,
	parseRoutineIntakeSessions,
	ROUTINE_INTAKE_CAP_WINDOW_MS,
	ROUTINE_INTAKE_LIVE_CAP,
	ROUTINE_INTAKE_WINDOW_CAP,
	type RoutineIntakeChange,
	type RoutineIntakeOrigin,
	RoutineIntakeRefusal,
	type RoutineIntakeSession,
	type UpsertPersistentRoutineInput,
} from "../routines/routine-contract.ts";
import type { RoutineSaveOrigin } from "../routines/routine-save-origin.ts";
import type { RoutineStoreState } from "./routine-occurrence-journal.ts";

/**
 * Admits one host intake creation under the store lock: create-only and session-anchored, refused when its
 * origin is consumed, when the session created {@link ROUTINE_INTAKE_WINDOW_CAP} routines within the cap
 * window, or when it holds {@link ROUTINE_INTAKE_LIVE_CAP} live intake routines.
 */
export function admitRoutineIntake(
	state: RoutineStoreState,
	input: UpsertPersistentRoutineInput,
): RoutineIntakeOrigin & { parentSessionId: string } {
	const origin = parseRoutineIntakeOrigin(input.intakeOrigin);
	const parentSessionId =
		input.target.kind === "session"
			? input.target.parentSessionId
			: input.target.kind === "bot" && input.botProjectCwd
				? input.receiptOrigin?.sessionId
				: input.target.kind === "team" && input.teamProjectCwd && input.target.teamIncarnationId
					? input.teamAuthorSessionId
					: undefined;
	if (!parentSessionId || !input.createOnly || input.expectedRevision !== undefined)
		throw new Error("A routine intake creation needs a create-only, session-anchored target.");
	if (input.target.kind === "team" && !origin.sourceId.startsWith(`${parentSessionId}/`))
		throw new Error("Team intake source does not belong to its author session.");
	if (
		state.intakeOrigins.has(origin.key) ||
		state.intakeSessions.get(parentSessionId)?.answered?.includes(origin.sourceId)
	)
		throw new RoutineIntakeRefusal("consumed", "This owner request was already turned into a routine.");
	const nowMs = input.nowMs ?? Date.now();
	let recent = 0;
	for (const consumption of state.intakeOrigins.values())
		if (consumption.parentSessionId === parentSessionId && consumption.at > nowMs - ROUTINE_INTAKE_CAP_WINDOW_MS)
			recent++;
	if (recent >= ROUTINE_INTAKE_WINDOW_CAP)
		throw new RoutineIntakeRefusal(
			"window_cap",
			"The daily limit of automatic routines for this session is reached.",
		);
	let live = 0;
	for (const routine of state.routines.values())
		if (
			routine.origin &&
			(routine.target.kind === "session"
				? routine.target.parentSessionId === parentSessionId
				: routine.target.kind === "team"
					? routine.origin.sourceId.startsWith(`${parentSessionId}/`)
					: routine.target.kind === "bot" &&
						!!routine.botProjectCwd &&
						routine.receiptOrigin?.sessionId === parentSessionId)
		)
			live++;
	if (live >= ROUTINE_INTAKE_LIVE_CAP)
		throw new RoutineIntakeRefusal("live_cap", "This session already holds its limit of automatic routines.");
	return { ...origin, parentSessionId };
}

/**
 * Applies one change to a session's intake state inside the caller's mutation and moves it to the newest
 * position. Once the bound is reached the least recently written session with no pass in flight and no notice
 * owed leaves first, so another session's progress never displaces work this one still owes its owner.
 */
export function writeRoutineIntakeSession(
	state: RoutineStoreState,
	parentSessionId: string,
	nowMs: number,
	change: (current: RoutineIntakeSession | undefined) => Partial<Omit<RoutineIntakeSession, "parentSessionId">>,
): void {
	const current = state.intakeSessions.get(parentSessionId);
	// Parsed as the next load reads it: a write never persists state that load would refuse.
	const [next] = parseRoutineIntakeSessions([
		JSON.parse(JSON.stringify({ ...current, ...change(current), parentSessionId, updatedAt: nowMs })),
	]);
	state.intakeSessions.delete(parentSessionId);
	state.intakeSessions.set(parentSessionId, next!);
	while (state.intakeSessions.size > MAX_ROUTINE_INTAKE_SESSIONS) {
		let evicted: string | undefined;
		for (const [id, session] of state.intakeSessions)
			if (id !== parentSessionId && !session.batch && !session.unannounced) {
				evicted = id;
				break;
			}
		state.intakeSessions.delete(evicted ?? state.intakeSessions.keys().next().value!);
	}
}

/**
 * Records a consumed origin and its request's decision in the creating write, so the creation and its outcome are
 * one durable fact; the oldest origin leaves first once the journal is full.
 */
export function consumeRoutineIntake(
	state: RoutineStoreState,
	intake: RoutineIntakeOrigin & { parentSessionId: string },
	routineId: string,
	at: number,
): void {
	state.intakeOrigins.set(intake.key, { key: intake.key, parentSessionId: intake.parentSessionId, at });
	for (const oldest of state.intakeOrigins.keys()) {
		if (state.intakeOrigins.size <= MAX_ROUTINE_INTAKE_ORIGINS) break;
		state.intakeOrigins.delete(oldest);
	}
	const batch = state.intakeSessions.get(intake.parentSessionId)?.batch;
	if (!batch?.requests?.some((request) => request.key === intake.key)) return;
	const requests = batch.requests.map((request) =>
		request.key === intake.key ? { ...request, outcome: { kind: "created" as const, routineId } } : request,
	);
	writeRoutineIntakeSession(state, intake.parentSessionId, at, () => ({ batch: { ...batch, requests } }));
}

/** A routine tool save marks its originating session's owner sources as answered in the same write. */
export function recordRoutineToolAnswers(
	state: RoutineStoreState,
	target: PersistentRoutineTarget,
	sourceIds: readonly string[],
	at: number,
	receiptOrigin?: RoutineSaveOrigin["receiptOrigin"],
	teamAuthorSessionId?: string,
): void {
	const parentSessionId =
		target.kind === "session"
			? target.parentSessionId
			: target.kind === "bot"
				? receiptOrigin?.sessionId
				: teamAuthorSessionId;
	if (!parentSessionId) throw new Error("Routine answers need a session-anchored target.");
	if (target.kind === "team" && sourceIds.some((id) => !id.startsWith(`${parentSessionId}/`)))
		throw new Error("Team answer source does not belong to its author session.");
	writeRoutineIntakeSession(state, parentSessionId, at, (current) => {
		const fresh = new Set(sourceIds);
		const answered = [...(current?.answered ?? []).filter((sourceId) => !fresh.has(sourceId)), ...fresh].slice(
			-MAX_ROUTINE_INTAKE_ANSWERED,
		);
		return answered.length > 0 ? { answered } : {};
	});
}

export function recordRoutineIntake(
	state: RoutineStoreState,
	parentSessionId: string,
	nowMs: number,
	change: RoutineIntakeChange,
	persist: () => void,
): void {
	const { batch, through } = change;
	const announced = new Set(change.announced ?? []);
	writeRoutineIntakeSession(state, parentSessionId, nowMs, (current) => {
		const records = [...(current?.unannounced ?? [])];
		const kept = new Set(records.map((record) => record.key));
		for (const record of change.announce ?? []) {
			if (kept.has(record.key)) continue;
			kept.add(record.key);
			records.push(record);
		}
		const unannounced = records.filter((record) => !announced.has(record.key)).slice(-MAX_ROUTINE_INTAKE_UNANNOUNCED);
		return {
			...(through !== undefined && (current?.through === undefined || through > current.through) ? { through } : {}),
			...(batch === undefined ? {} : { batch: batch ?? undefined }),
			unannounced: unannounced.length > 0 ? unannounced : undefined,
		};
	});
	persist();
}
