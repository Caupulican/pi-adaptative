/** Derive one action or wait for a goal from its lifecycle, live work and remaining requirements. */
import { getUnprovenGoalRequirementIds } from "./goal-acceptance.ts";
import { EXPIRED_WORKER_RECHECK_MS } from "./goal-continuation-defaults.ts";
import { currentGoalExecutorRefusal, executorAdmissionExhausted } from "./goal-executor-refusal.ts";
import { isSystemBlockedGoal } from "./goal-lifecycle.ts";
import type { GoalState, Requirement } from "./goal-state.ts";
import { boundRequirement, projectRunnableRequirements } from "./requirement-dependencies.ts";
import { currentGoalRequirements } from "./requirement-proof.ts";

/** Repeated failure under one premise is evidence about the premise: both stall steers carry this request. */
const SHARED_PREMISE_CHECK =
	"Name the one assumption every failed attempt shared and test that assumption directly before another attempt.";

function getBoundInFlightRequirements(
	requirements: readonly Requirement[],
	inFlightGoalLaneIds: ReadonlySet<string> | undefined,
): Requirement[] {
	if (!inFlightGoalLaneIds) return [];
	return requirements.filter(
		(requirement) =>
			requirement.status === "open" &&
			requirement.boundLaneId !== undefined &&
			inFlightGoalLaneIds.has(requirement.boundLaneId),
	);
}

/**
 * When every bound in-flight requirement's wait ends. A requirement's deadline is `maxWorkerWaitMs` after its binding, or
 * after its worker's attempt may run again when that is later (`retryOffsetMs`, keyed by the bound lane, negative once
 * the retry passed): a worker waiting out a subscription's usage reset is waiting correctly, and its full wait counts from
 * its resumption, while it is suspended and once it runs again.
 */
function workerWaitTiming(
	requirements: readonly Requirement[],
	now: string | undefined,
	maxWorkerWaitMs: number | undefined,
	retryOffsetMs: ReadonlyMap<string, number> | undefined,
): { timedOut: boolean; resumeAt?: string } {
	if (now === undefined || maxWorkerWaitMs === undefined) return { timedOut: false };
	const nowMs = Date.parse(now);
	if (!Number.isFinite(nowMs)) return { timedOut: false };
	let recoveryAtMs = Number.NEGATIVE_INFINITY;
	for (const requirement of requirements) {
		if (requirement.boundAt === undefined) return { timedOut: false };
		const boundAtMs = Date.parse(requirement.boundAt);
		const retryMs = requirement.boundLaneId === undefined ? undefined : retryOffsetMs?.get(requirement.boundLaneId);
		const waitFromMs = retryMs === undefined ? boundAtMs : Math.max(boundAtMs, nowMs + retryMs);
		const deadlineMs = waitFromMs + maxWorkerWaitMs;
		if (!Number.isFinite(deadlineMs)) return { timedOut: false };
		recoveryAtMs = Math.max(recoveryAtMs, deadlineMs);
	}
	if (!Number.isFinite(recoveryAtMs)) return { timedOut: false };
	return recoveryAtMs <= nowMs
		? { timedOut: true }
		: { timedOut: false, resumeAt: new Date(recoveryAtMs).toISOString() };
}

/**
 * A plan wait from what is left of it. `remainingMs` is measured on the orchestration clock that stamped the plan's last
 * movement, so the timeout is decided there and needs no reading of `now`. The resume instant is `now` plus what is left,
 * on the continuation clock that arms the wake. A wait with nothing left has timed out; without a remaining time it has no
 * deadline, as a worker wait does without a clock.
 */
function planWaitTiming(
	remainingMs: number | undefined,
	now: string | undefined,
): { timedOut: boolean; resumeAt?: string } {
	if (remainingMs === undefined) return { timedOut: false };
	if (remainingMs <= 0) return { timedOut: true };
	const nowMs = now === undefined ? Number.NaN : Date.parse(now);
	if (!Number.isFinite(nowMs)) return { timedOut: false };
	return { timedOut: false, resumeAt: new Date(nowMs + remainingMs).toISOString() };
}

/**
 * A watch bound to one of the goal's requirements (the `watch` tool's `forRequirement`), as the session's watch ledger holds
 * it: the latest armed for that requirement. Live while it still waits, with what is left of that wait in milliseconds on
 * the routines clock its end time is on (before its end time, until that time; a GitHub watch past it awaiting its last
 * read, until that read is due to settle, or one read interval); else how it ended.
 */
export interface GoalBoundWatch {
	readonly requirementId: string;
	readonly definitionKey?: string;
	readonly watchId: string;
	readonly status: "live" | "fired" | "timed-out" | "cancelled";
	readonly remainingMs?: number;
}

/** The latest bound watch of each open requirement: those still waiting, and those that ended while it is open. */
export function boundWatchesOf(
	state: GoalState,
	watches: readonly GoalBoundWatch[] | undefined,
	current = currentGoalRequirements(state),
): { live: GoalBoundWatch[]; ended: GoalBoundWatch[] } {
	const bound = watches?.filter((watch) => boundRequirement(state, { goalId: state.goalId, ...watch }, current)) ?? [];
	return {
		live: bound.filter((watch) => watch.status === "live"),
		ended: bound.filter((watch) => watch.status !== "live"),
	};
}

/**
 * The wait on live bound watches: each wakes the session with its result or, at its end time, with what it last saw, so
 * the loop has nothing to do until then. The resume instant (the earliest end time, turned from the routines clock's
 * remaining time into the continuation clock) only recovers a lost wake, as a plan wait's deadline does.
 */
function watchWait(
	live: readonly GoalBoundWatch[],
	baseDecision: GoalContinuationBaseDecision,
	now: string | undefined,
	message: string,
): GoalContinuationDecision {
	const remaining = live.flatMap((watch) => (watch.remainingMs === undefined ? [] : [watch.remainingMs]));
	const timing = planWaitTiming(remaining.length > 0 ? Math.max(1, Math.min(...remaining)) : undefined, now);
	return {
		...baseDecision,
		action: "waiting",
		reasonCode: "watch_in_flight",
		message,
		...(timing.resumeAt ? { resumeAt: timing.resumeAt } : {}),
	};
}

function namedWatches(watches: readonly GoalBoundWatch[]): string {
	return watches.map((watch) => `${watch.watchId} (requirement ${watch.requirementId}, ${watch.status})`).join(", ");
}

function planWaitTimeoutMessage(steps: number, maxWaitMs: number, stepIds?: readonly string[]): string {
	const hours = Math.round((maxWaitMs / 3_600_000) * 10) / 10;
	const named = stepIds && stepIds.length > 0 ? ` (${stepIds.join(", ")})` : "";
	return `The plan has shown no progress for ${hours} h on ${steps} pending step(s)${named}. Continue the goal with what is known and re-plan what is stuck.`;
}

export type GoalContinuationAction = "continue" | "ask-user" | "finalize" | "stop" | "waiting";
export type GoalContinuationReasonCode =
	| "goal_identity_conflict"
	| "goal_active"
	| "goal_completed"
	| "goal_paused"
	| "goal_blocked"
	| "goal_usage_limited"
	| "goal_budget_limited"
	| "goal_cancelled"
	| "stall_limit_reached"
	| "goal_completion_required"
	| "acceptance_evidence_required"
	| "blocked_requirements_present"
	| "missing_goal_state"
	| "worker_in_flight"
	| "tool_task_in_flight"
	| "plan_in_flight"
	| "watch_in_flight"
	| "worker_wait_timeout"
	| "worker_recovery_backoff"
	| "lane_sync_conflict"
	| "lane_sync_required"
	| "verification_repair_required"
	| "executor_admission_backoff"
	| "executor_admission_exhausted";

export interface GoalContinuationDecision {
	action: GoalContinuationAction;
	reasonCode: GoalContinuationReasonCode;
	message: string;
	/** Exact event-driven wake boundary for a currently valid wait; absent when no safe deadline exists. */
	resumeAt?: string;
	goalId?: string;
	stallTurns?: number;
	maxStallTurns?: number;
	openRequirementIds: readonly string[];
	blockedRequirementIds: readonly string[];
	satisfiedRequirementIds: readonly string[];
	runnableRequirementIds?: readonly string[];
	readonly planStepIds?: readonly string[];
	readonly timedOutRequirementIds?: readonly string[];
	/** The exact plan revision or worker bindings that aged out. Replaced work must never inherit recovery. */
	readonly timeoutIdentity?: {
		readonly evidenceMarker: number;
		readonly plan?: { id: string; version: number; activityAt?: number; stepIds: readonly string[] };
		readonly workers: readonly { requirementId: string; laneId: string; boundAt?: string; attemptId?: string }[];
	};
	readonly syncRequirementIds?: readonly string[];
	readonly endedWatches?: readonly GoalBoundWatch[];
	readonly unwatchedRequirementIds?: readonly string[];
}

type GoalContinuationBaseDecision = Pick<
	GoalContinuationDecision,
	| "goalId"
	| "stallTurns"
	| "maxStallTurns"
	| "openRequirementIds"
	| "blockedRequirementIds"
	| "satisfiedRequirementIds"
	| "runnableRequirementIds"
>;

function boundWorkerContinuation(args: {
	boundInFlightRequirements: readonly Requirement[];
	baseDecision: GoalContinuationBaseDecision;
	now: string | undefined;
	maxWorkerWaitMs: number | undefined;
	retryOffsetMs: ReadonlyMap<string, number> | undefined;
	admissionPending?: ReadonlySet<string>;
	waitingMessage: string;
}): GoalContinuationDecision | undefined {
	if (args.boundInFlightRequirements.length === 0) return undefined;
	let timing = workerWaitTiming(args.boundInFlightRequirements, args.now, args.maxWorkerWaitMs, args.retryOffsetMs);
	if (
		timing.timedOut &&
		args.boundInFlightRequirements.some(
			({ boundLaneId }) => boundLaneId !== undefined && args.admissionPending?.has(boundLaneId),
		)
	)
		timing = planWaitTiming(EXPIRED_WORKER_RECHECK_MS, args.now);
	if (timing.timedOut && args.maxWorkerWaitMs !== undefined) {
		return {
			...args.baseDecision,
			action: "continue",
			reasonCode: "worker_wait_timeout",
			timedOutRequirementIds: args.boundInFlightRequirements.map((requirement) => requirement.id),
			message: `A dispatched worker has not completed within the maximum wait of ${args.maxWorkerWaitMs}ms. Inspect its authoritative status and evidence, then recover it, reassign the requirement, or use another approach without waiting indefinitely.`,
		};
	}
	return {
		...args.baseDecision,
		action: "waiting",
		reasonCode: "worker_in_flight",
		message: args.waitingMessage,
		...(timing.resumeAt ? { resumeAt: timing.resumeAt } : {}),
	};
}

/**
 * The decision while steps of the goal's running plan are in flight: the loop waits on the plan as it does on a bound
 * worker. The plan's own wake is the primary one; the stable deadline (the plan's last movement plus the worker wait limit)
 * recovers a lost wake and ends a plan that has stopped moving, as a worker wait ends. Undefined when no step is in flight.
 */
function planContinuation(args: {
	stepsInFlight: number | undefined;
	inFlightStepIds?: readonly string[];
	remainingMs: number | undefined;
	baseDecision: GoalContinuationBaseDecision;
	now: string | undefined;
	maxWorkerWaitMs: number | undefined;
}): GoalContinuationDecision | undefined {
	const steps = args.stepsInFlight ?? 0;
	if (steps <= 0) return undefined;
	const timing = planWaitTiming(args.remainingMs, args.now);
	if (timing.timedOut && args.maxWorkerWaitMs !== undefined) {
		return {
			...args.baseDecision,
			action: "continue",
			reasonCode: "worker_wait_timeout",
			planStepIds: args.inFlightStepIds ?? [],
			message: planWaitTimeoutMessage(steps, args.maxWorkerWaitMs, args.inFlightStepIds),
		};
	}
	return {
		...args.baseDecision,
		action: "waiting",
		reasonCode: "plan_in_flight",
		message: `The plan is handling ${steps} step(s). It wakes you with each combined result and when a step needs you.`,
		...(timing.resumeAt ? { resumeAt: timing.resumeAt } : {}),
	};
}

export interface GoalContinuationSettings {
	maxStallTurns: number;
}

export function evaluateGoalContinuation(args: {
	state?: GoalState;
	identityConflict?: string;
	settings: GoalContinuationSettings;
	/**
	 * LaneIds currently queued/running AND tagged with THIS goal's id (see `LaneRecord.goalId`).
	 * When an open requirement is bound (`Requirement.boundLaneId`) to one of these lanes, the
	 * goal is WAITING on that worker rather than stalled or ready for another pass: the loop must not
	 * submit a hollow continuation prompt (which would waste a turn while no parent work can advance),
	 * and the idle scheduler must not race a re-dispatch against the same open requirement. Optional
	 * so every pre-existing (in-flight-unaware) caller keeps compiling and behaving unchanged.
	 */
	inFlightGoalLaneIds?: ReadonlySet<string>;
	/** A queued, leased or suspended attempt still belongs to the scheduler or retry owner. */
	admissionPendingLaneIds?: ReadonlySet<string>;
	/**
	 * Current time as an ISO string, paired with `maxWorkerWaitMs` to detect a bound in-flight
	 * requirement that has hung past its deadline (see below). Optional so every pre-existing
	 * caller that omits it keeps behaving byte-identically -- the goal waits indefinitely, exactly
	 * as before this field existed.
	 */
	now?: string;
	/**
	 * Maximum milliseconds a bound in-flight requirement (`Requirement.boundAt`) may wait before
	 * this returns `action:"continue"`/`reasonCode:"worker_wait_timeout"` for autonomous recovery
	 * instead of `"waiting"` -- a worker that is alive-but-hung past its deadline must not wait
	 * forever. Only takes effect when BOTH `now` and this are supplied; recovery fires only once EVERY
	 * bound-in-flight open requirement has individually passed `boundAt + maxWorkerWaitMs`, so a
	 * goal with a mix of fresh and stale bindings keeps waiting on the fresh one.
	 */
	maxWorkerWaitMs?: number;
	/**
	 * Bound lanes (`Requirement.boundLaneId`) whose in-flight worker attempt was given a later retry (suspended for it, or
	 * leased and running after it), with the retry's offset from now in milliseconds (negative once it passed), measured
	 * on the orchestration clock that stamped the retry. The worker wait of such a lane counts from that retry instead of
	 * from its binding when later, so a worker waiting out a usage reset is not given up on, nor once it runs again.
	 */
	workerRetryOffsetMs?: ReadonlyMap<string, number>;
	/**
	 * Bound lanes (`Requirement.boundLaneId` -- SAME id-space as `inFlightGoalLaneIds`, not the raw
	 * worktree-sync `laneKey`) whose worktree-sync lane has a rebase stopped on conflicts
	 * (`LaneFacts.rebaseInProgress`). The caller (`goal-runtime-snapshot.ts`) is responsible for
	 * translating live per-worktree-lane status into this id-space by matching each status entry's
	 * own `boundLaneId` against the requirement -- this function stays pure and never resolves a
	 * worktree laneKey itself, exactly like `inFlightGoalLaneIds` never resolves a herdr job id.
	 * Checked BEFORE the waiting branch (see `lane_sync_conflict` below): a stalled-but-conflicted
	 * worker must get the resolve directive, not silently wait forever. Optional so every
	 * pre-existing caller keeps compiling and behaving byte-identically when omitted or empty.
	 */
	laneSyncConflictLaneKeys?: ReadonlySet<string>;
	/**
	 * Bound lanes (`Requirement.boundLaneId`, same id-space note as {@link laneSyncConflictLaneKeys})
	 * whose worktree-sync lane is stale and must sync with current main before further work
	 * (`sync_required`, i.e. NOT already covered by `laneSyncConflictLaneKeys` -- a lane with a
	 * rebase in progress is reported as a conflict, never double-counted here). Checked BEFORE the
	 * waiting branch, same precedence rationale as above. Optional so every pre-existing caller keeps
	 * compiling and behaving byte-identically when omitted or empty.
	 */
	syncRequiredLaneKeys?: ReadonlySet<string>;
	/**
	 * Background tool_task ids that are still running and cited by this goal's evidence or by
	 * linked open task_steps. The loop must wait for those terminals the same way it waits on
	 * a bound worker — a handoff stub is not completion.
	 */
	inFlightToolTaskIds?: ReadonlySet<string>;
	/**
	 * Steps of this goal's running plan that the plan moves by itself: running, starting, or ready (being released or
	 * decided now). The plan executor wakes the root with each combined result and whenever a step needs it, so while any
	 * is in flight the loop waits as it does for a bound worker, whether or not the goal has an open requirement. A step
	 * that is held or unable to move does not hold the loop, so a plan that cannot go on never parks the goal.
	 */
	planStepsInFlight?: number;
	/** IDs of the in-flight plan steps counted in `planStepsInFlight`, named when the plan wait times out. */
	planInFlightStepIds?: readonly string[];
	/**
	 * What is left of the running plan's wait, in milliseconds, measured on the orchestration clock that stamped the plan's
	 * last movement (a release, a settlement, a hold or a join): the snapshot computes it as that movement plus
	 * `maxWorkerWaitMs`, minus the orchestration clock's reading now. Its deadline is therefore fixed while the plan is quiet.
	 */
	planRemainingMs?: number;
	/**
	 * Verification obligations still failed on the branch. Once nothing else stands between the
	 * goal and completion, they are the operator's call — rerun the check or `/verify dismiss` —
	 * not a reason to keep spending continuation turns on an answer the host will never accept.
	 */
	activeVerificationIds?: readonly string[];
	/**
	 * The watches bound to the goal's requirements, the latest per requirement (`GoalWatchFacts.boundTo`). While every open
	 * requirement waits on a live one, the loop waits for its wake as it does for a bound worker; a requirement still open
	 * after its watch ended is work to act on.
	 */
	boundWatches?: readonly GoalBoundWatch[];
	isCovered?: (requirementId: string) => boolean;
	/** Whether a watch the session armed for itself still waits. */
	sessionWatchLive?: boolean;
	/** Open requirements System One judged, at p >= 0.90, to wait on state outside the session (`goal-outside-wait.ts`). */
	outsideWaitRequirementIds?: readonly string[];
}): GoalContinuationDecision {
	if (!args.state) {
		return {
			action: "ask-user",
			reasonCode: "missing_goal_state",
			message: "No goal state is present.",
			openRequirementIds: [],
			blockedRequirementIds: [],
			satisfiedRequirementIds: [],
		};
	}

	const state = { ...args.state, requirements: currentGoalRequirements(args.state) };
	const openRequirementIds: string[] = [];
	const blockedRequirementIds: string[] = [];
	const satisfiedRequirementIds: string[] = [];

	for (const req of state.requirements) {
		if (req.status === "open") openRequirementIds.push(req.id);
		else if (req.status === "blocked") blockedRequirementIds.push(req.id);
		else if (req.status === "satisfied") satisfiedRequirementIds.push(req.id);
	}

	const admissionTime = args.now === undefined ? Date.now() : Date.parse(args.now);
	const watched = boundWatchesOf(state, args.boundWatches, state.requirements);
	const { runnable, waitingOnWatch, waitingOnExecutor, refusalWaits } = projectRunnableRequirements(
		state.requirements,
		new Set(watched.live.map((item) => item.requirementId)),
		args.isCovered ?? (() => false),
		admissionTime,
	);
	const baseDecision = {
		runnableRequirementIds: runnable,
		goalId: state.goalId,
		stallTurns: state.stallTurns,
		maxStallTurns: args.settings.maxStallTurns,
		openRequirementIds,
		blockedRequirementIds,
		satisfiedRequirementIds,
	};

	if (args.identityConflict)
		return {
			...baseDecision,
			action: "waiting",
			reasonCode: "goal_identity_conflict",
			message: args.identityConflict,
		};
	if (state.status === "completed") {
		return {
			...baseDecision,
			action: "finalize",
			reasonCode: "goal_completed",
			message: "The goal is marked as completed.",
		};
	}

	if (state.status === "paused") {
		return {
			...baseDecision,
			action: "stop",
			reasonCode: "goal_paused",
			message: "The goal is paused by the owner.",
		};
	}

	if (state.status === "blocked") {
		// Explicit owner blocks stay distinguishable and prompt the operator immediately.
		if (!isSystemBlockedGoal(state)) {
			return {
				...baseDecision,
				action: "ask-user",
				reasonCode: "goal_blocked",
				message: state.blockedReason
					? `The goal is blocked: ${state.blockedReason}`
					: "The goal is explicitly blocked.",
			};
		}

		// A system-originated block (transient provider failure, runaway guard, temporary tool
		// unavailability) is recoverable. If independent work is running, wait on it.
		const boundInFlightRequirements = getBoundInFlightRequirements(state.requirements, args.inFlightGoalLaneIds);
		const blockedWorkerContinuation = boundWorkerContinuation({
			boundInFlightRequirements,
			admissionPending: args.admissionPendingLaneIds,
			baseDecision,
			now: args.now,
			maxWorkerWaitMs: args.maxWorkerWaitMs,
			retryOffsetMs: args.workerRetryOffsetMs,
			waitingMessage:
				"A system interruption occurred, but a worker is dispatched against an open requirement; waiting for it before stopping.",
		});
		if (blockedWorkerContinuation) return blockedWorkerContinuation;
		if (args.inFlightToolTaskIds && args.inFlightToolTaskIds.size > 0) {
			return {
				...baseDecision,
				action: "waiting",
				reasonCode: "tool_task_in_flight",
				message: `A system interruption occurred, but background tool_task(s) ${[...args.inFlightToolTaskIds].join(", ")} are still running; waiting before continuing.`,
			};
		}
		const blockedWatches = watched.live;
		if (blockedWatches.length > 0) {
			return watchWait(
				blockedWatches,
				baseDecision,
				args.now,
				`A system interruption occurred, but watch(es) ${namedWatches(blockedWatches)} still wait on outside work for open requirements; waiting for their wake before stopping.`,
			);
		}

		return {
			...baseDecision,
			action: "ask-user",
			reasonCode: "goal_blocked",
			message: state.blockedReason
				? `The goal is blocked: ${state.blockedReason}`
				: "The goal is explicitly blocked.",
		};
	}

	if (state.status === "usage_limited") {
		return {
			...baseDecision,
			action: "ask-user",
			reasonCode: "goal_usage_limited",
			message: "The goal stopped after the active provider reached a usage limit.",
		};
	}

	if (state.status === "budget_limited") {
		return {
			...baseDecision,
			action: "stop",
			reasonCode: "goal_budget_limited",
			message: "The goal exhausted its configured budget.",
		};
	}

	if (state.status === "cancelled") {
		return {
			...baseDecision,
			action: "stop",
			reasonCode: "goal_cancelled",
			message: "The goal has been cancelled.",
		};
	}

	const objectiveRefusal = currentGoalExecutorRefusal(state, admissionTime);
	if (objectiveRefusal)
		return {
			...baseDecision,
			action: "waiting",
			reasonCode: "executor_admission_backoff",
			message:
				"The objective's requested executor declined admission. A new admission is scheduled at the recorded deadline.",
			resumeAt: objectiveRefusal.retryAt,
		};

	// Worktree-sync directives take precedence over the "waiting" branch below: a worker whose bound
	// lane is conflicted or stale is NOT merely in-flight-and-quiet -- it needs an explicit directive
	// (resolve conflicts, or sync) delivered through the continuation prompt, and a stalled-but-stale
	// worker must never be left waiting indefinitely for a sync it was never told to run. Conflict is
	// checked first: a lane with a rebase already stopped on conflicts cannot usefully be told to
	// "sync" again (that lane's `sync_required` flag is never set while `rebaseInProgress` is true --
	// see `goal-runtime-snapshot.ts` -- so the two sets below are disjoint by construction, not by a
	// priority check here).
	const laneSyncConflictLaneKeys = args.laneSyncConflictLaneKeys;
	const conflictedRequirements = laneSyncConflictLaneKeys
		? state.requirements.filter(
				(requirement) =>
					requirement.status === "open" &&
					requirement.boundLaneId !== undefined &&
					laneSyncConflictLaneKeys.has(requirement.boundLaneId),
			)
		: [];
	if (conflictedRequirements.length > 0) {
		return {
			...baseDecision,
			action: "continue",
			reasonCode: "lane_sync_conflict",
			syncRequirementIds: conflictedRequirements.map((requirement) => requirement.id),
			message: `Requirement(s) ${conflictedRequirements.map((requirement) => requirement.id).join(", ")} are bound to a worktree-sync lane with a rebase stopped on conflicts; resolve via worktree_sync action:"continue" (or "abort_sync") before this goal can progress further.`,
		};
	}

	const syncRequiredLaneKeys = args.syncRequiredLaneKeys;
	const syncRequiredRequirements = syncRequiredLaneKeys
		? state.requirements.filter(
				(requirement) =>
					requirement.status === "open" &&
					requirement.boundLaneId !== undefined &&
					syncRequiredLaneKeys.has(requirement.boundLaneId),
			)
		: [];
	if (syncRequiredRequirements.length > 0) {
		return {
			...baseDecision,
			action: "continue",
			reasonCode: "lane_sync_required",
			syncRequirementIds: syncRequiredRequirements.map((requirement) => requirement.id),
			message: `Requirement(s) ${syncRequiredRequirements.map((requirement) => requirement.id).join(", ")} are bound to a worktree-sync lane that must rebase current main before further work; deliver worktree_sync action:"sync" to the bound worker, or run it directly for an idle lane.`,
		};
	}

	// A running plan under the goal holds the loop whether or not a requirement is open: a goal recorded without
	// requirements, or one whose requirements are all closed, has put its remaining work into the plan just the same.
	const planWait = planContinuation({
		stepsInFlight: args.planStepsInFlight,
		inFlightStepIds: args.planInFlightStepIds,
		remainingMs: args.planRemainingMs,
		baseDecision,
		now: args.now,
		maxWorkerWaitMs: args.maxWorkerWaitMs,
	});

	// A worker is dispatched (queued/running) against an open requirement this goal owns — wait
	// for it rather than submit a hollow pass or let the stall counter judge the goal unproductive.
	// Checked BEFORE the stall check so an in-flight worker always wins over an accumulated stall
	// count: the goal isn't stalled, it's actively being worked by something other than this loop.
	const boundInFlightRequirements = getBoundInFlightRequirements(state.requirements, args.inFlightGoalLaneIds);
	// Never-hang backstop: a worker alive-but-hung past its deadline must return control to the
	// autonomous parent for inspection and recovery instead of waiting forever. Only evaluated when
	// the caller supplies BOTH a clock reading and a deadline; recovers only once EVERY bound-in-flight
	// requirement has individually timed out, so one fresh binding keeps the goal legitimately waiting.
	const workerContinuation = boundWorkerContinuation({
		boundInFlightRequirements,
		admissionPending: args.admissionPendingLaneIds,
		baseDecision,
		now: args.now,
		maxWorkerWaitMs: args.maxWorkerWaitMs,
		retryOffsetMs: args.workerRetryOffsetMs,
		waitingMessage: "A worker is dispatched against an open requirement; waiting for it to finish before continuing.",
	});

	// Live work holds ordinary recovery; a timed-out peer is reconsidered once the live work settles.
	if (
		planWait?.action === "waiting" &&
		!planWait.resumeAt &&
		workerContinuation?.action === "waiting" &&
		workerContinuation.resumeAt
	)
		return workerContinuation;
	if (planWait?.action === "waiting") return planWait;
	if (workerContinuation?.action === "waiting") return workerContinuation;
	if (args.inFlightToolTaskIds?.size) {
		return {
			...baseDecision,
			action: "waiting",
			reasonCode: "tool_task_in_flight",
			message: `Background tool_task(s) ${[...args.inFlightToolTaskIds].join(", ")} are still running; wait once via tool_task before continuing or completing.`,
		};
	}
	if (workerContinuation) return workerContinuation;
	if (planWait) return planWait;

	// Only active goals may recover repeated requirement blockers; lifecycle stops above retain
	// authority over their preserved requirement history. Recovery is not permission to abandon work.
	const MAX_REQUIREMENT_BLOCKS = 3;
	const exhaustedIds = new Set(state.requirements.filter(executorAdmissionExhausted).map((item) => item.id));
	for (const reqId of blockedRequirementIds) {
		if (exhaustedIds.has(reqId)) continue;
		const blockCount = state.events.filter((e) => e.type === "block_requirement" && e.id === reqId).length;

		if (blockCount >= MAX_REQUIREMENT_BLOCKS) {
			return {
				...baseDecision,
				action: "continue",
				reasonCode: "stall_limit_reached",
				message: `Requirement '${reqId}' has been blocked ${blockCount} times. Inspect the blocker evidence and use a distinct recovery approach; ask the owner only when the blocker is a verified owner/approval boundary. ${SHARED_PREMISE_CHECK}`,
			};
		}
	}

	if (openRequirementIds.length === 0) {
		if (blockedRequirementIds.length > 0 && blockedRequirementIds.every((id) => exhaustedIds.has(id))) {
			return {
				...baseDecision,
				action: "ask-user",
				reasonCode: "executor_admission_exhausted",
				message:
					"Every remaining requirement exhausted its three executor admissions. Restore an eligible executor or revise its scope, then resume the goal.",
			};
		}
		if (blockedRequirementIds.length > 0) {
			return {
				...baseDecision,
				action: "continue",
				reasonCode: "blocked_requirements_present",
				message:
					"All remaining legacy goal requirements are blocked. Verify each blocker, reopen recoverable work, and ask the owner only for a proven owner/approval boundary.",
			};
		}
		const unprovenRequirementIds = getUnprovenGoalRequirementIds(state);
		if (unprovenRequirementIds.length > 0) {
			return {
				...baseDecision,
				action: "continue",
				reasonCode: "acceptance_evidence_required",
				message: `Requirement(s) ${unprovenRequirementIds.join(", ")} still need trusted acceptance evidence.`,
			};
		}

		const activeVerificationIds = args.activeVerificationIds;
		if (activeVerificationIds && activeVerificationIds.length > 0) {
			// A red check is ordinary iteration, not a stopping point: compiles and tests fail many
			// times before work lands. Asking the operator here threw away the autonomy the goal exists
			// for. The loop keeps going; the runaway and stall guards bound it, and only an
			// environment failure is the operator's to dismiss.
			return {
				...baseDecision,
				action: "continue",
				reasonCode: "verification_repair_required",
				message: `Verification obligation(s) ${activeVerificationIds.join(", ")} are red. Read the failing output, find why it broke, repair the owning code, then rerun the same check in the same directory; the goal completes only after it passes. If the failure is environmental (missing toolchain, package, network, permissions), attempt authorized recovery within granted capabilities first; ask the operator or request /verify dismissal only when authorized recovery is exhausted, ungranted, or requires a proven owner/approval boundary.`,
			};
		}
		if (state.requirements.length > 0)
			return {
				...baseDecision,
				action: "continue",
				reasonCode: "goal_completion_required",
				message:
					"All requirements are proven. Mark the goal complete only after confirming no required work remains.",
			};
	}

	const heldIds = new Set([...waitingOnExecutor, ...waitingOnWatch]);
	if (
		refusalWaits.length > 0 &&
		openRequirementIds.every((id) => heldIds.has(id)) &&
		blockedRequirementIds.every((id) => heldIds.has(id))
	) {
		const retryAt = refusalWaits
			.filter((item) => !exhaustedIds.has(item.id))
			.map((item) => item.executorRefusal!.retryAt)
			.sort()[0];
		if (!retryAt && watched.live.length === 0)
			return {
				...baseDecision,
				action: "ask-user",
				reasonCode: "executor_admission_exhausted",
				message:
					"Executor admission was refused three times for the remaining scope. Change the requirement or restore the required executor before retrying.",
			};
		return {
			...baseDecision,
			action: "waiting",
			reasonCode: "executor_admission_backoff",
			message:
				"The remaining work waits on an eligible executor or a bound watch. Admission will be retried at its deadline.",
			...(retryAt ? { resumeAt: retryAt } : {}),
		};
	}

	// Every open requirement waits on outside work a live watch follows: a pass now has nothing to advance.
	if (waitingOnWatch.size > 0 && openRequirementIds.every((id) => waitingOnWatch.has(id))) {
		return watchWait(
			watched.live,
			baseDecision,
			args.now,
			`Every open requirement waits on a live watch: ${namedWatches(watched.live)}. Each wakes you with its result, or with what it last saw when its deadline passes.`,
		);
	}

	if (args.settings.maxStallTurns > 0 && state.stallTurns >= args.settings.maxStallTurns) {
		return {
			...baseDecision,
			action: "continue",
			reasonCode: "stall_limit_reached",
			message: `The goal has reached the recovery threshold of ${args.settings.maxStallTurns} unchanged turns. Do not repeat the same operation: inspect failure evidence, use a different approach, tool, or route, and keep working unless a true owner/approval boundary is proven. ${SHARED_PREMISE_CHECK}`,
		};
	}

	if (watched.ended.length > 0) {
		return {
			...baseDecision,
			action: "continue",
			reasonCode: "goal_active",
			endedWatches: watched.ended,
			message: `Watch(es) ${namedWatches(watched.ended)} ended while their requirement is still open. Act on each result: record the requirement's evidence when the outside work succeeded; repair it when it failed; when it is still pending, arm a new watch on it with forRequirement.`,
		};
	}

	// System One judged these requirements to wait on outside state, and nothing the session armed follows any of it.
	const linked = new Set([...watched.live, ...watched.ended].map((watch) => watch.requirementId));
	const unwatched = args.sessionWatchLive
		? []
		: (args.outsideWaitRequirementIds ?? []).filter((id) => openRequirementIds.includes(id) && !linked.has(id));
	if (unwatched.length > 0) {
		return {
			...baseDecision,
			action: "continue",
			reasonCode: "goal_active",
			unwatchedRequirementIds: unwatched,
			message: `Requirement(s) ${unwatched.join(", ")} wait on state outside the session, and no watch follows it. Read that state now; while it is still pending, arm a watch on it with forRequirement set to the requirement and end the turn instead of polling.`,
		};
	}

	return {
		...baseDecision,
		action: "continue",
		reasonCode: "goal_active",
		message: state.requirements.length
			? "The goal is active and making progress."
			: "The compact goal record is active.",
	};
}
