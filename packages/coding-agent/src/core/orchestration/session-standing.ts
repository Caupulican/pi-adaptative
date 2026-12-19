/**
 * Session standing: what one session is (a root, a worker, a bot's own session or a vehicle) and the one
 * code-owned table of what each standing may do. session-role.ts answers the process question (is this process a
 * worker); this module answers the per-session one. Every session-scoped gate reads a named capability from
 * `sessionCapabilities`, so two sessions answer differently only through the table below.
 */

import { isWorkerSession } from "../../kernel/boundary-ports.ts";
import type { RoutineScope } from "../routines/routine-holder.ts";

export type SessionStanding =
	/** The owner's own session: interactive, SDK or CLI. */
	| { readonly kind: "root" }
	/** A worker reporting to a parent: a worker process, `PI_CHILD_SESSION=1`, or an SDK child. */
	| { readonly kind: "worker" }
	/** A bot's own session. `agentId` names its per-bot state roots; its routine wakes wait behind that bot's owner stops. */
	| { readonly kind: "bot"; readonly agentId: string }
	/**
	 * A session a host drives for its own work, with no owner duty: an away channel's third-party turn, an away
	 * parent's model calls, a model fitness trial (`lfm3-setup.ts`).
	 */
	| { readonly kind: "vehicle" };

export interface SessionCapabilities {
	/**
	 * Holds the process-wide singletons: runtime update, the shared bot session host (and reopening the bots owed work on
	 * it), the remote hub and its placed-job route.
	 */
	readonly ownsProcessSingletons: boolean;
	/** Does the host's duties: serves channels and `channel_reply`, reconciles the always-on service. */
	readonly ownsHostDuties: boolean;
	/**
	 * Lends its workers the owner's reach: a worker it starts is bounded by its profile, the edge mode and the session's
	 * envelope reads alone. Any other session holds its workers to its own reach (`worker-parent-ceiling.ts`).
	 */
	readonly lendsOwnerReach: boolean;
	/** Reads the owner's memory: the knowledge store, prompt, reader and tool, the USER.md persona, the file-store block. */
	readonly readsOwnerMemory: boolean;
	/**
	 * Writes the owner's memory: MEMORY.md and USER.md, the memory tool, provider writes, knowledge admission and
	 * collection, the memory recovery that rebuilds its stores.
	 */
	readonly ownsMemoryWrites: boolean;
	/** Owns the owner's history: the ICM project chat and its wire, history recall, `zoom`/`date`, the transcript hierarchy. */
	readonly ownsHistory: boolean;
	/** Owns the agentDir's learning: durable learning state, reflection passes and learner writes. */
	readonly ownsLearning: boolean;
	/** Curates the owner's skills: archives stale ones at start, and `skill` repairs their sources. */
	readonly curatesOwnerSkills: boolean;
	/** Holds the soul gate: writes to the owner's soul.md are held and reviewed through this session. */
	readonly reviewsSoulWrites: boolean;
	/** Edits the owner's settings: the `proactivity` tool, the memory system switch it persists. */
	readonly writesOwnerSettings: boolean;
	/** Answers for its checkout: pins the GitHub origin and acts ahead on the checkout's failing CI. */
	readonly answersForCheckout: boolean;
	/** Manages bots: the `bot` tool, leaders and their terminal route, the retire-leader refusal, its workers' bot directory. */
	readonly managesBots: boolean;
	/**
	 * Directs workers: the delegation gate, director prompt, delegation and plan rules, plan tool and executor, retention.
	 * A bot directs its own workers with the director tools its session holds (`delegate`, `assign` and `plan`, one unit),
	 * its plan executor included, and is never hosted in a worker process (`resolveSessionStanding`).
	 */
	readonly directsWorkers: boolean;
	/**
	 * Runs the proactive review of its own conversation and goal (`proactivity-controller.ts`). A bot's review reads none
	 * of the owner's memory (it holds neither `readsOwnerMemory` nor `ownsMemoryWrites`, so its review context is empty),
	 * and its rolling-day spend and wake bounds count its own sessions alone (their usage scope is its home).
	 */
	readonly runsProactiveReview: boolean;
	/** Runs the research lane: idle research on the owner's work (`research-lane-controller.ts`). */
	readonly runsResearchLane: boolean;
	/** Carries the owner's work from survey to delivery: the work lifecycle prompt and its rule. */
	readonly ownsWorkLifecycle: boolean;
	/** Compacts its own context by a note it writes: `self_compact`, and the self-monitoring lines that ask for the note. */
	readonly compactsOwnContext: boolean;
	/** Holds semantic doubts of its own: the System One uncertainties journal its `system_one` tool lists and dispositions. */
	readonly holdsOwnDoubts: boolean;
	/** May ask the owner live: an edge operation without a grant gets the confirmation handler instead of a refusal. */
	readonly asksOwnerLive: boolean;
	/** Keeps owner follow-ups: a refused handoff operation is deferred to the owner, and announced when the session starts. */
	readonly keepsOwnerFollowUps: boolean;
	/** An owner may wait on its foreground turns, so their requests may buy the fast tier. */
	readonly liveOwnerTurns: boolean;
	/** Its provider requests run in the caller's interaction mode, with interactive auth recovery, not as background. */
	readonly interactiveAuth: boolean;
	/** What its routine runtime holds; undefined where it holds none. */
	readonly routineScope: RoutineScope | undefined;
	/**
	 * Where its harness notices go (`harness-notice.ts`): its own transcript, or the owner line its host keeps (a bot's
	 * chat); undefined where it keeps none, and a state the owner hears of in any session arrives as a warning.
	 */
	readonly noticeDestination: NoticeDestination | undefined;
}

/** Where a standing's harness notices go: its transcript, or the owner line its host keeps. */
export type NoticeDestination = "transcript" | "owner-line";

type FlagCapability = Exclude<keyof SessionCapabilities, "routineScope" | "noticeDestination">;

type Row = readonly [root: boolean, worker: boolean, bot: boolean, vehicle: boolean];

/** One row per capability, one column per standing kind. */
const FLAGS: Readonly<Record<FlagCapability, Row>> = {
	ownsProcessSingletons: [true, false, false, false],
	ownsHostDuties: [true, false, false, false],
	lendsOwnerReach: [true, false, false, false],
	readsOwnerMemory: [true, false, false, false],
	ownsMemoryWrites: [true, false, false, false],
	ownsHistory: [true, false, false, false],
	ownsLearning: [true, false, false, false],
	curatesOwnerSkills: [true, false, false, false],
	reviewsSoulWrites: [true, false, false, false],
	writesOwnerSettings: [true, false, false, false],
	answersForCheckout: [true, false, false, false],
	managesBots: [true, false, false, false],
	directsWorkers: [true, false, true, false],
	runsProactiveReview: [true, false, true, false],
	runsResearchLane: [true, false, false, false],
	ownsWorkLifecycle: [true, false, false, false],
	compactsOwnContext: [true, false, true, false],
	holdsOwnDoubts: [true, false, false, false],
	asksOwnerLive: [true, false, false, false],
	keepsOwnerFollowUps: [true, false, false, false],
	liveOwnerTurns: [true, false, false, false],
	interactiveAuth: [true, false, false, false],
};

const ROUTINE_SCOPES: Readonly<Record<SessionStanding["kind"], RoutineScope | undefined>> = {
	root: "session",
	worker: undefined,
	bot: "own-watches",
	vehicle: undefined,
};

const NOTICE_DESTINATIONS: Readonly<Record<SessionStanding["kind"], NoticeDestination | undefined>> = {
	root: "transcript",
	worker: undefined,
	bot: "owner-line",
	vehicle: undefined,
};

const COLUMNS = { root: 0, worker: 1, bot: 2, vehicle: 3 } as const;

function capabilitiesOf(kind: SessionStanding["kind"]): SessionCapabilities {
	const column = COLUMNS[kind];
	const flags = Object.fromEntries(Object.entries(FLAGS).map(([name, row]) => [name, row[column]]));
	return Object.freeze({
		...(flags as Record<FlagCapability, boolean>),
		routineScope: ROUTINE_SCOPES[kind],
		noticeDestination: NOTICE_DESTINATIONS[kind],
	});
}

const CAPABILITIES: Readonly<Record<SessionStanding["kind"], SessionCapabilities>> = {
	root: capabilitiesOf("root"),
	worker: capabilitiesOf("worker"),
	bot: capabilitiesOf("bot"),
	vehicle: capabilitiesOf("vehicle"),
};

/** What a session of this standing may do; the same frozen value for every session of one kind. */
export function sessionCapabilities(standing: SessionStanding): SessionCapabilities {
	return CAPABILITIES[standing.kind];
}

const ROOT: SessionStanding = Object.freeze({ kind: "root" });
const WORKER: SessionStanding = Object.freeze({ kind: "worker" });

/**
 * The session's standing, resolved once where the session is built. An explicit `standing` wins; otherwise the
 * deprecated `isChildSession` (true: a worker), or when that is absent `PI_CHILD_SESSION=1` (an external marker a
 * launcher may set), makes it a worker. A worker process turns a root into a worker; a bot or a vehicle keeps its
 * standing there, and a standing that directs workers is refused there.
 */
export function resolveSessionStanding(
	input: { readonly standing?: SessionStanding; readonly isChildSession?: boolean },
	env: NodeJS.ProcessEnv = process.env,
): SessionStanding {
	const declared = input.standing ?? ((input.isChildSession ?? env.PI_CHILD_SESSION === "1") ? WORKER : ROOT);
	if (!isWorkerSession(env)) return declared;
	// A worker process holds the worker tool surface whatever its sessions are (the process ceiling, which nothing sheds),
	// so a standing that directs workers would hold no tool to direct them with: such a session is hosted only outside one.
	if (sessionCapabilities(declared).directsWorkers && declared.kind !== "root")
		throw new Error(
			`A ${declared.kind} session directs workers, which a worker process never does; it is hosted only outside one.`,
		);
	return declared.kind === "root" ? WORKER : declared;
}
