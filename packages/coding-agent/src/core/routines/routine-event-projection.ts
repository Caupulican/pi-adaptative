/** Branch-local event feed, source readiness and routine interests for the routine scheduler. */
import { ciSubjectKey, hostEventHash, isCiEnvelope } from "../events/host-event-contract.ts";
import type { GithubThreadInterest } from "../events/host-event-kinds.ts";
import { ciRootSubjectApplies, hostEventIsCurrent } from "../events/host-event-reducer.ts";
import type { TaskRuntimeProjection } from "../orchestration/task-runtime-state.ts";
import {
	type RoutineDefinitionView,
	type RoutineEventAnchor,
	type RoutineHostEventFact,
	type RoutineHostEventFeed,
	routineEnded,
	routineGithubInterest,
} from "./routine-contract.ts";

/**
 * Changes on a new replay gap and when a successor source replaces its store's earlier source. An ended source counts
 * through its successor, so removing its record later changes nothing.
 */
function routineReplayGapDigest(state: TaskRuntimeProjection): string {
	const gaps = Object.values(state.eventSources)
		.filter((source) => !source.ended && (source.lastReplayGap !== undefined || source.replaced))
		.map((source) =>
			source.replaced
				? [source.registration.sourceId, source.lastReplayGap ?? null, "replaced"]
				: [source.registration.sourceId, source.lastReplayGap],
		)
		.sort(([left], [right]) => String(left).localeCompare(String(right)));
	return hostEventHash("pi-routine-replay-gaps-v1", gaps);
}

/** Ledger position a new or changed event routine is anchored at: nothing accepted earlier can start it. */
export function routineEventAnchor(state: TaskRuntimeProjection): RoutineEventAnchor {
	return { ordinal: state.lastOrdinal, replayGaps: routineReplayGapDigest(state) };
}

/** Retained host events with the root note's eligibility facts; readiness is this live session's seal. */
export function routineHostEventFeed(
	state: TaskRuntimeProjection,
	isSourceReady: (sourceId: string) => boolean,
): RoutineHostEventFeed {
	const ready = new Map<string, boolean>();
	const events = Object.values(state.hostEvents).map((accepted): RoutineHostEventFact => {
		const envelope = accepted.envelope;
		const sourceId = envelope.sourceId;
		if (!ready.has(sourceId)) ready.set(sourceId, isSourceReady(sourceId));
		return {
			acceptedOrdinal: accepted.acceptedOrdinal,
			sourceSequence: envelope.sourceSequence,
			event: envelope.event,
			ready: ready.get(sourceId) === true,
			current: hostEventIsCurrent(state, accepted),
			// GitHub occurrences are repository-scoped. Only CI follows the root checkout's revision.
			rootApplicable:
				!isCiEnvelope(envelope) || ciRootSubjectApplies(state.eventSources[sourceId], ciSubjectKey(envelope.event)),
		};
	});
	return { events, replayGaps: routineReplayGapDigest(state) };
}

/**
 * The workflow paths this session's live CI sources watch, read from the attempts they delivered to the ledger: an
 * attempt counts when its workflow is the one a live source watches for the current checkout (its root subjects).
 * Undefined while no source is live here; empty until a watched attempt was delivered.
 */
export function routineCiWorkflowPaths(
	state: TaskRuntimeProjection,
	isSourceReady: (sourceId: string) => boolean,
): readonly string[] | undefined {
	const workflowKey = (host: string, repositoryId: number, workflowId: number) =>
		JSON.stringify([host, repositoryId, workflowId]);
	const watched = new Set<string>();
	let live = false;
	for (const source of Object.values(state.eventSources)) {
		if (!isSourceReady(source.registration.sourceId)) continue;
		live = true;
		for (const subject of source.registration.rootSubjects)
			watched.add(workflowKey(subject.host, subject.repositoryId, subject.workflowId));
	}
	if (!live) return undefined;
	const paths = new Set<string>();
	for (const accepted of Object.values(state.hostEvents)) {
		if (!isCiEnvelope(accepted.envelope)) continue;
		const { identity, workflowPath } = accepted.envelope.event;
		if (watched.has(workflowKey(identity.host, identity.repositoryId, identity.workflowId))) paths.add(workflowPath);
	}
	return [...paths].sort();
}

/**
 * What this session's GitHub routines ask its CI source to collect: one interest per enabled, unended routine of the
 * session, at most {@link HOST_EVENT_LISTENER_LIMITS}.maxListenersPerSource (the store refuses more at save).
 */
export function routineGithubInterests(
	routines: readonly RoutineDefinitionView[],
	parentSessionId: string,
	nowMs: number,
): readonly GithubThreadInterest[] {
	return routines.flatMap((routine) =>
		routine.enabled &&
		routine.schedule.kind === "event" &&
		routine.schedule.source === "github" &&
		routine.target.kind === "session" &&
		routine.target.parentSessionId === parentSessionId &&
		routineEnded(routine, nowMs) === undefined
			? [routineGithubInterest(routine.schedule)]
			: [],
	);
}
