/** Derive one action or wait for a goal from its lifecycle, live work and remaining requirements. */
import { getUnprovenGoalRequirementIds } from "./goal-acceptance.ts";
import { EXPIRED_WORKER_RECHECK_MS, hardStallStopTurns } from "./goal-continuation-defaults.ts";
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

/** Wait deadline for bound in-flight requirements (`maxWorkerWaitMs` after binding or later retry offset). */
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

/** Plan wait deadline derived from remaining orchestration-clock ms and continuation `now`. */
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

/** Latest watch bound to a goal requirement (`forRequirement`), with remaining ms on the routines clock while live. */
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

/** Wait decision for live bound watches; `resumeAt` recovers a lost wake. */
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
	| "stall_recovery_exhausted"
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

/** Wait decision while steps of the goal's running plan are in flight; undefined when none are. */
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
	/** Queued/running laneIds tagged with this goal's id (`LaneRecord.goalId`). */
	inFlightGoalLaneIds?: ReadonlySet<string>;
	/** A queued, leased or suspended attempt still belongs to the scheduler or retry owner. */
	admissionPendingLaneIds?: ReadonlySet<string>;
	/** Current ISO time, paired with `maxWorkerWaitMs` for worker wait timeouts. */
	now?: string;
	/** Max ms every bound in-flight requirement may wait past `boundAt` before escalating to `worker_wait_timeout`. */
	maxWorkerWaitMs?: number;
	/** Bound lanes with a later retry offset (ms from now on the orchestration clock). */
	workerRetryOffsetMs?: ReadonlyMap<string, number>;
	/** Bound `Requirement.boundLaneId` values with a worktree-sync rebase stopped on conflicts. */
	laneSyncConflictLaneKeys?: ReadonlySet<string>;
	/** Bound `Requirement.boundLaneId` values requiring rebase sync (disjoint from conflicts). */
	syncRequiredLaneKeys?: ReadonlySet<string>;
	/** Running background `tool_task` ids cited by this goal or its linked open steps. */
	inFlightToolTaskIds?: ReadonlySet<string>;
	/** In-flight steps of this goal's running plan (running, admitted, or ready). */
	planStepsInFlight?: number;
	/** IDs of in-flight plan steps counted in `planStepsInFlight`. */
	planInFlightStepIds?: readonly string[];
	/** Remaining ms on the running plan's wait on the orchestration clock. */
	planRemainingMs?: number;
	/** Verification obligations still failed on the branch. */
	activeVerificationIds?: readonly string[];
	/** Latest watches bound to this goal's requirements (`GoalWatchFacts.boundTo`). */
	boundWatches?: readonly GoalBoundWatch[];
	isCovered?: (requirementId: string) => boolean;
	/** Whether a watch the session armed for itself still waits. */
	sessionWatchLive?: boolean;
	/** Earliest remaining milliseconds across live own watches, when any exist. */
	sessionWatchRemainingMs?: number;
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

	const decide = (
		action: GoalContinuationAction,
		reasonCode: GoalContinuationReasonCode,
		message: string,
		extra?: Partial<GoalContinuationDecision>,
	): GoalContinuationDecision => ({ ...baseDecision, action, reasonCode, message, ...extra });

	if (args.identityConflict) return decide("waiting", "goal_identity_conflict", args.identityConflict);
	if (state.status === "completed") return decide("finalize", "goal_completed", "The goal is marked as completed.");
	if (state.status === "paused") return decide("stop", "goal_paused", "The goal is paused by the owner.");

	if (state.status === "blocked") {
		const blockedMsg = state.blockedReason
			? `The goal is blocked: ${state.blockedReason}`
			: "The goal is explicitly blocked.";
		if (!isSystemBlockedGoal(state)) return decide("ask-user", "goal_blocked", blockedMsg);

		// A system-originated block is recoverable; wait on any independent work still running.
		const blockedWorkerContinuation = boundWorkerContinuation({
			boundInFlightRequirements: getBoundInFlightRequirements(state.requirements, args.inFlightGoalLaneIds),
			admissionPending: args.admissionPendingLaneIds,
			baseDecision,
			now: args.now,
			maxWorkerWaitMs: args.maxWorkerWaitMs,
			retryOffsetMs: args.workerRetryOffsetMs,
			waitingMessage:
				"A system interruption occurred, but a worker is dispatched against an open requirement; waiting for it before stopping.",
		});
		if (blockedWorkerContinuation) return blockedWorkerContinuation;
		if (args.inFlightToolTaskIds?.size)
			return decide(
				"waiting",
				"tool_task_in_flight",
				`A system interruption occurred, but background tool_task(s) ${[...args.inFlightToolTaskIds].join(", ")} are still running; waiting before continuing.`,
			);
		if (watched.live.length > 0)
			return watchWait(
				watched.live,
				baseDecision,
				args.now,
				`A system interruption occurred, but watch(es) ${namedWatches(watched.live)} still wait on outside work for open requirements; waiting for their wake before stopping.`,
			);
		return decide("ask-user", "goal_blocked", blockedMsg);
	}

	if (state.status === "usage_limited")
		return decide(
			"ask-user",
			"goal_usage_limited",
			"The goal stopped after the active provider reached a usage limit.",
		);
	if (state.status === "budget_limited")
		return decide("stop", "goal_budget_limited", "The goal exhausted its configured budget.");
	if (state.status === "cancelled") return decide("stop", "goal_cancelled", "The goal has been cancelled.");

	const hardStop = hardStallStopTurns(args.settings.maxStallTurns);
	const stallExhaustedDecision = () =>
		decide(
			"ask-user",
			"stall_recovery_exhausted",
			`The goal remained unchanged for ${state.stallTurns} turns, exhausting its recovery grace after the ${args.settings.maxStallTurns}-turn threshold. Owner input or a changed plan is required before continuing. ${SHARED_PREMISE_CHECK}`,
		);
	const boundLiveIds = new Set(watched.live.map((item) => item.requirementId));
	const outsideOpenIds = args.sessionWatchLive
		? (args.outsideWaitRequirementIds ?? []).filter((id) => openRequirementIds.includes(id))
		: [];
	const hasUnboundOutsideWait = outsideOpenIds.some((id) => !boundLiveIds.has(id));
	const unboundWatchCovered =
		hasUnboundOutsideWait &&
		openRequirementIds.length > 0 &&
		openRequirementIds.every((id) =>
			projectRunnableRequirements(
				state.requirements,
				new Set([...boundLiveIds, ...outsideOpenIds]),
				args.isCovered ?? (() => false),
				admissionTime,
			).waitingOnWatch.has(id),
		);
	const allOpenWaitingOnBoundWatch =
		waitingOnWatch.size > 0 && openRequirementIds.every((id) => waitingOnWatch.has(id));
	const watchWaitDecision = (): GoalContinuationDecision | undefined => {
		if (allOpenWaitingOnBoundWatch) {
			return watchWait(
				watched.live,
				baseDecision,
				args.now,
				`Every open requirement waits on a live watch: ${namedWatches(watched.live)}. Each wakes you with its result, or with what it last saw when its deadline passes.`,
			);
		}
		if (unboundWatchCovered) {
			const remaining = [
				...watched.live.flatMap((watch) => (watch.remainingMs === undefined ? [] : [watch.remainingMs])),
				...(args.sessionWatchRemainingMs === undefined ? [] : [args.sessionWatchRemainingMs]),
			];
			const timing = planWaitTiming(
				remaining.length > 0 ? Math.max(1, Math.min(...remaining)) : undefined,
				args.now,
			);
			return {
				...baseDecision,
				action: "waiting",
				reasonCode: "watch_in_flight",
				message: `Every open requirement waits on live watch(es) covering outside work (${[...new Set([...boundLiveIds, ...outsideOpenIds])].join(", ")}). Each wakes you when it ends.`,
				...(timing.resumeAt ? { resumeAt: timing.resumeAt } : {}),
			};
		}
		return undefined;
	};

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

	// Worktree-sync directives precede waiting; conflict and sync_required sets are disjoint by construction.
	const laneSyncContinuation = (
		laneKeys: ReadonlySet<string> | undefined,
		reasonCode: "lane_sync_conflict" | "lane_sync_required",
		formatMessage: (ids: string) => string,
	): GoalContinuationDecision | undefined => {
		if (!laneKeys) return undefined;
		const reqs = state.requirements.filter(
			(r) => r.status === "open" && r.boundLaneId !== undefined && laneKeys.has(r.boundLaneId),
		);
		if (reqs.length === 0) return undefined;
		if (
			hardStop > 0 &&
			state.stallTurns >= hardStop &&
			!args.planStepsInFlight &&
			!args.inFlightToolTaskIds?.size &&
			!watchWaitDecision()
		)
			return stallExhaustedDecision();
		const syncRequirementIds = reqs.map((r) => r.id);
		return {
			...baseDecision,
			action: "continue",
			reasonCode,
			syncRequirementIds,
			message: formatMessage(syncRequirementIds.join(", ")),
		};
	};
	const laneSyncDecision =
		laneSyncContinuation(
			args.laneSyncConflictLaneKeys,
			"lane_sync_conflict",
			(ids) =>
				`Requirement(s) ${ids} are bound to a worktree-sync lane with a rebase stopped on conflicts; resolve via worktree_sync action:"continue" (or "abort_sync") before this goal can progress further.`,
		) ??
		laneSyncContinuation(
			args.syncRequiredLaneKeys,
			"lane_sync_required",
			(ids) =>
				`Requirement(s) ${ids} are bound to a worktree-sync lane that must rebase current main before further work; deliver worktree_sync action:"sync" to the bound worker, or run it directly for an idle lane.`,
		);
	if (laneSyncDecision) return laneSyncDecision;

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

	// Wait on bound workers before checking stall count so active workers never look stalled.
	const boundInFlightRequirements = getBoundInFlightRequirements(state.requirements, args.inFlightGoalLaneIds);
	// Never-hang backstop once every bound in-flight requirement has passed its deadline.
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
	if (args.inFlightToolTaskIds?.size)
		return decide(
			"waiting",
			"tool_task_in_flight",
			`Background tool_task(s) ${[...args.inFlightToolTaskIds].join(", ")} are still running; wait once via tool_task before continuing or completing.`,
		);
	const activeWatchWait = watchWaitDecision();
	if (activeWatchWait) return activeWatchWait;
	if (hardStop > 0 && state.stallTurns >= hardStop) return stallExhaustedDecision();
	if (workerContinuation) return workerContinuation;
	if (planWait) return planWait;

	// Only active goals may recover repeated requirement blockers; lifecycle stops above keep authority.
	const MAX_REQUIREMENT_BLOCKS = 3;
	const exhaustedIds = new Set(state.requirements.filter(executorAdmissionExhausted).map((item) => item.id));
	for (const reqId of blockedRequirementIds) {
		if (exhaustedIds.has(reqId)) continue;
		const blockCount = state.events.filter((e) => e.type === "block_requirement" && e.id === reqId).length;
		if (blockCount >= MAX_REQUIREMENT_BLOCKS)
			return decide(
				"continue",
				"stall_limit_reached",
				`Requirement '${reqId}' has been blocked ${blockCount} times. Inspect the blocker evidence and use a distinct recovery approach; ask the owner only when the blocker is a verified owner/approval boundary. ${SHARED_PREMISE_CHECK}`,
			);
	}

	if (openRequirementIds.length === 0) {
		if (blockedRequirementIds.length > 0 && blockedRequirementIds.every((id) => exhaustedIds.has(id)))
			return decide(
				"ask-user",
				"executor_admission_exhausted",
				"Every remaining requirement exhausted its three executor admissions. Restore an eligible executor or revise its scope, then resume the goal.",
			);
		if (blockedRequirementIds.length > 0)
			return decide(
				"continue",
				"blocked_requirements_present",
				"All remaining legacy goal requirements are blocked. Verify each blocker, reopen recoverable work, and ask the owner only for a proven owner/approval boundary.",
			);
		const unprovenRequirementIds = getUnprovenGoalRequirementIds(state);
		if (unprovenRequirementIds.length > 0)
			return decide(
				"continue",
				"acceptance_evidence_required",
				`Requirement(s) ${unprovenRequirementIds.join(", ")} still need trusted acceptance evidence.`,
			);
		if (args.activeVerificationIds?.length)
			// Red checks are ordinary iteration; keep repairing under stall/runaway guards.
			return decide(
				"continue",
				"verification_repair_required",
				`Verification obligation(s) ${args.activeVerificationIds.join(", ")} are red. Read the failing output, find why it broke, repair the owning code, then rerun the same check in the same directory; the goal completes only after it passes. If the failure is environmental (missing toolchain, package, network, permissions), attempt authorized recovery within granted capabilities first; ask the operator or request /verify dismissal only when authorized recovery is exhausted, ungranted, or requires a proven owner/approval boundary.`,
			);
		if (state.requirements.length > 0)
			return decide(
				"continue",
				"goal_completion_required",
				"All requirements are proven. Mark the goal complete only after confirming no required work remains.",
			);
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
			return decide(
				"ask-user",
				"executor_admission_exhausted",
				"Executor admission was refused three times for the remaining scope. Change the requirement or restore the required executor before retrying.",
			);
		return decide(
			"waiting",
			"executor_admission_backoff",
			"The remaining work waits on an eligible executor or a bound watch. Admission will be retried at its deadline.",
			retryAt ? { resumeAt: retryAt } : undefined,
		);
	}

	if (args.settings.maxStallTurns > 0 && state.stallTurns >= args.settings.maxStallTurns)
		return decide(
			"continue",
			"stall_limit_reached",
			`The goal has reached the recovery threshold of ${args.settings.maxStallTurns} unchanged turns. Do not repeat the same operation: inspect failure evidence, use a different approach, tool, or route, and keep working unless a true owner/approval boundary is proven. ${SHARED_PREMISE_CHECK}`,
		);
	if (watched.ended.length > 0)
		return decide(
			"continue",
			"goal_active",
			`Watch(es) ${namedWatches(watched.ended)} ended while their requirement is still open. Act on each result: record the requirement's evidence when the outside work succeeded; repair it when it failed; when it is still pending, arm a new watch on it with forRequirement.`,
			{ endedWatches: watched.ended },
		);
	// System One judged these requirements to wait on outside state, and nothing the session armed follows any of it.
	const linked = new Set([...watched.live, ...watched.ended].map((watch) => watch.requirementId));
	const unwatched = args.sessionWatchLive
		? []
		: (args.outsideWaitRequirementIds ?? []).filter((id) => openRequirementIds.includes(id) && !linked.has(id));
	if (unwatched.length > 0)
		return decide(
			"continue",
			"goal_active",
			`Requirement(s) ${unwatched.join(", ")} wait on state outside the session, and no watch follows it. Read that state now; while it is still pending, arm a watch on it with forRequirement set to the requirement and end the turn instead of polling.`,
			{ unwatchedRequirementIds: unwatched },
		);
	return decide(
		"continue",
		"goal_active",
		state.requirements.length ? "The goal is active and making progress." : "The compact goal record is active.",
	);
}
