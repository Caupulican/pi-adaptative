/** Join branch-local goal evidence with the live workers, plans, tool tasks and watches that can advance it. */

import type { EvidenceBundle, LearningDecision, WorkerClaim } from "../../kernel/autonomy-contracts.ts";
import type { AgentMessage } from "../../kernel/index.ts";
import type { SessionManager } from "../../kernel/node.ts";
import { VerificationObligationTracker } from "../../kernel/verification-obligations.ts";
import { isActiveLaneStatus, type LaneRecord } from "../autonomy/lane-tracker.ts";
import { getWorkerClaimSnapshots } from "../delegation/session-worker-claim.ts";
import type { BackgroundToolTaskRef } from "../execution/background-tool-task-controller.ts";
import { getLearningDecisionSnapshots } from "../learning/session-learning-decision.ts";
import { evidenceMarkerOf } from "../objective-execution/objective-stall-fingerprint.ts";
import {
	isInFlightAttemptStatus,
	NONTERMINAL_WORKER_ATTEMPT_STATUSES,
	type TaskRuntimeProjection,
} from "../orchestration/task-runtime-state.ts";
import {
	goalObjectiveId,
	projectSessionWorkState,
	type SessionWorkStateProjection,
} from "../orchestration/work-state-projection.ts";
import { activeRootPlan, planLastActivityAt } from "../plan/plan-view.ts";
import { getLatestEvidenceBundleSnapshot } from "../research/session-evidence-bundle.ts";
import { getActiveSessionBranchEntries } from "../storage/session-snapshot.ts";
import { getLatestTaskStepsStateSnapshot } from "../tasks/session-task-state.ts";
import type { OpenTaskStepProjection } from "../tasks/task-projection.ts";
import type { GoalAutoContinueState } from "./goal-auto-continue-state.ts";
import {
	boundWatchesOf,
	evaluateGoalContinuation,
	type GoalBoundWatch,
	type GoalContinuationDecision,
} from "./goal-continuation-controller.ts";
import { DEFAULT_GOAL_WORKER_WAIT_MS, EXPIRED_WORKER_RECHECK_MS } from "./goal-continuation-defaults.ts";
import type { GoalState } from "./goal-state.ts";
import { goalProgressSnapshot } from "./goal-tool-core.ts";
import { requirementCoverageProbe } from "./requirement-dependencies.ts";
import { attachCurrentWorkerEvidence } from "./requirement-proof.ts";
import { getLatestGoalStateSnapshot, goalIdentityConflict } from "./session-goal-state.ts";
import { currentWorkerEvidenceIds } from "./worker-requirement-evidence.ts";

export interface GoalRuntimeSnapshotSettings {
	maxStallTurns: number;
}

/**
 * A read-only projection of one OPEN (non-terminal) task_steps step, included in the goal
 * runtime snapshot purely for cross-visibility. This is NOT a shared state machine: the goal
 * loop never writes back to task state through this snapshot, and the task store stays the
 * single source of truth for its own steps.
 */
export type GoalRuntimeOpenTaskStep = OpenTaskStepProjection;

/**
 * Live, per-worktree-sync-lane status for one lane bound to a dispatched worker, as the caller
 * (runtime-builder / whatever host process has live git-engine access) derives it. `boundLaneId` is
 * the host `LaneRecord.laneId` the lane's registration was correlated to
 * (`LaneRegistration.boundLaneId`, same id-space as `Requirement.boundLaneId`) -- `undefined` for a
 * lane never bound to a dispatch. `fresh`/`stale` mirror `LaneFacts`; `syncRequired` is the
 * staleness-propagation verdict (`WorktreeSyncPolicy`-derived); `rebaseInProgress` marks a sync that
 * stopped on conflicts (a rebase left in progress) -- see `core/worktree-sync/git-engine.ts`.
 */
export interface GoalRuntimeWorktreeLaneStatus {
	laneKey: string;
	boundLaneId?: string;
	fresh: boolean;
	stale: boolean;
	syncRequired: boolean;
	rebaseInProgress: boolean;
}

/**
 * Per-requirement projection of {@link GoalRuntimeWorktreeLaneStatus}, joined via
 * `requirement.boundLaneId === status.boundLaneId` -- read-only cross-visibility for snapshot
 * consumers (e.g. a future continuation-prompt render), mirroring `openTaskSteps`'s role. This is
 * NOT what feeds `evaluateGoalContinuation` (that reads the raw `boundLaneId`-keyed sets directly);
 * it exists purely so a requirement's worktree state is visible without re-deriving the join.
 */
export interface GoalRuntimeRequirementWorktreeState {
	requirementId: string;
	laneKey: string;
	fresh: boolean;
	stale: boolean;
	syncRequired: boolean;
	rebaseInProgress: boolean;
}

export interface GoalRuntimeSnapshot {
	goalState?: GoalState;
	latestEvidenceBundle?: EvidenceBundle;
	workerClaims: readonly WorkerClaim[];
	learningDecisions: readonly LearningDecision[];
	continuation: GoalContinuationDecision;

	/**
	 * Open (non-terminal) task_steps steps on the active branch, latest-wins. Read-only.
	 * Optional (like `goalState`/`latestEvidenceBundle`) so hand-built snapshots in existing
	 * tests/call sites that predate this field keep compiling unchanged; `buildGoalRuntimeSnapshot`
	 * itself always populates a concrete array (possibly empty).
	 */
	openTaskSteps?: readonly GoalRuntimeOpenTaskStep[];
	/** Canonical read model joining requirements, foreground steps, and delegated DAG tasks. */
	workState?: SessionWorkStateProjection;
	/**
	 * Per-requirement worktree-sync state, present only for requirements whose `boundLaneId` matches
	 * a `worktreeLaneStatus` entry supplied to the builder. Optional (like `openTaskSteps`) so every
	 * pre-existing caller/test keeps compiling unchanged; omitted entirely (not an empty array) when
	 * the builder was never given `worktreeLaneStatus`, since "no data supplied" and "data supplied,
	 * nothing bound" are genuinely different states worth distinguishing.
	 */
	requirementWorktreeStates?: readonly GoalRuntimeRequirementWorktreeState[];
	/**
	 * Why automatic continuation is running, waiting or stopped, attached by the session controller from the scheduler's
	 * own facts. Absent from a snapshot built without a scheduler. A description only: no decision reads it.
	 */
	autoContinue?: GoalAutoContinueState;
}

/** What the session's watches tell a goal's continuation: read at each snapshot, never written to the goal's state. */
export interface GoalWatchFacts {
	/** The watches bound to `goalId`'s requirements, one per requirement. */
	boundTo(goalId: string): readonly GoalBoundWatch[];
	/** Whether a watch the session armed for itself (a worker's waits are its own) still waits. */
	anyLive(): boolean;
	/** The open requirements of `state` System One judged to wait on state outside the session (`goal-outside-wait.ts`). */
	waitsOutside(state: GoalState): readonly string[];
}

/**
 * The live facts a goal's runtime snapshot reads beside the branch (the goal runtime facts port,
 * `GoalSessionControllerDeps.runtimeFacts`): the session's lanes, its task runtime, its tool tasks and its watches.
 */
export interface GoalRuntimeFacts {
	readonly laneRecords?: readonly LaneRecord[];
	readonly taskRuntime?: TaskRuntimeProjection;
	readonly hasActivePlanOperation?: (planId: string, nodeId: string) => boolean;
	readonly backgroundToolTasks?: readonly BackgroundToolTaskRef[];
	readonly watches?: GoalWatchFacts;
}

/** Where a session's goal runtime facts are read: its background lanes, which hold its watches too. */
export interface GoalRuntimeFactSources {
	getLaneRecords(): readonly LaneRecord[];
	getTaskRuntimeSnapshot(): TaskRuntimeProjection | undefined;
	hasActivePlanOperation?(planId: string, nodeId: string): boolean;
	ownWatches(): { readonly goals: GoalWatchFacts };
}

export function goalRuntimeFactsOf(
	lanes: GoalRuntimeFactSources,
	backgroundToolTasks: readonly BackgroundToolTaskRef[],
): GoalRuntimeFacts {
	return {
		laneRecords: lanes.getLaneRecords(),
		taskRuntime: lanes.getTaskRuntimeSnapshot(),
		hasActivePlanOperation: lanes.hasActivePlanOperation?.bind(lanes),
		backgroundToolTasks,
		watches: lanes.ownWatches().goals,
	};
}

/**
 * Whether work dispatched for `state` still runs: a worker bound to one of its requirements, a background tool task of the
 * goal, or a live watch bound to one of its open requirements (the same bound watches the continuation waits on).
 */
export function goalHasInFlightWork(
	state: GoalState,
	{ laneRecords = [], backgroundToolTasks = [], watches }: GoalRuntimeFacts,
): boolean {
	const inFlightLanes = new Set(
		laneRecords.filter((r) => r.goalId === state.goalId && isActiveLaneStatus(r.status)).map((r) => r.laneId),
	);
	if (state.requirements.some((r) => r.boundLaneId !== undefined && inFlightLanes.has(r.boundLaneId))) return true;
	if (watches && boundWatchesOf(state, watches.boundTo(state.goalId)).live.length > 0) return true;
	return backgroundToolTasks.some((t) => t.goalId === state.goalId && t.status === "running");
}

/**
 * Branch-scoped: every resolver here reads from ONE source (the active branch), so the goal
 * state, evidence bundle, worker claims, learning decisions, and open task steps in the
 * returned snapshot are never a mix of the current branch and a sibling branch's history.
 */
export function buildGoalRuntimeSnapshot(
	args: GoalRuntimeFacts & {
		sessionManager: Pick<SessionManager, "getLatestCustomEntryOnBranch" | "getBranch">;
		settings: GoalRuntimeSnapshotSettings;
		/**
		 * Current time as an ISO-string factory, threaded into `evaluateGoalContinuation`'s never-hang
		 * wait-timeout check (`now`/`maxWorkerWaitMs` — see there) alongside `maxWorkerWaitMs` below.
		 * Defaults to the real wall clock. A factory (not a plain string) so a caller/test can inject a
		 * fixed clock without freezing global `Date`.
		 */
		now?: () => string;
		/**
		 * Current epoch milliseconds on the orchestration clock: the clock that stamps a running plan's movements and a
		 * suspended worker attempt's retry. The plan wait's remaining time and a suspended goal worker's time to its retry are
		 * measured on it, so the same clock that stamped each decides its deadline. Defaults to the system clock.
		 */
		planNow?: () => number;
		/**
		 * Maximum milliseconds a bound in-flight requirement may wait before the continuation escalates
		 * to `worker_wait_timeout` instead of `"waiting"` forever (see `evaluateGoalContinuation`).
		 * Defaults to `DEFAULT_GOAL_WORKER_WAIT_MS`.
		 */
		maxWorkerWaitMs?: number;
		/**
		 * Live per-lane worktree-sync status, independent of branch scoping -- exactly like `laneRecords`,
		 * this builder performs NO I/O of its own; the caller derives this array (e.g. from
		 * `core/worktree-sync/git-engine.ts`'s live status) and supplies it ready-made. Used to (a) build
		 * `requirementWorktreeStates` (per-requirement projection, matched via `boundLaneId`) and (b)
		 * derive the `laneSyncConflictLaneKeys`/`syncRequiredLaneKeys` sets threaded into
		 * `evaluateGoalContinuation`. Optional so every pre-existing caller (predating worktree-sync
		 * awareness) keeps compiling and behaving byte-identically: omitting it disables both, and never
		 * changes any OTHER continuation outcome.
		 */
		worktreeLaneStatus?: readonly GoalRuntimeWorktreeLaneStatus[];
	},
): GoalRuntimeSnapshot {
	const branchEntries = getActiveSessionBranchEntries(args.sessionManager);
	let goalState = getLatestGoalStateSnapshot(args.sessionManager);
	const latestEvidenceBundle = getLatestEvidenceBundleSnapshot(branchEntries);
	const workerClaims = getWorkerClaimSnapshots(branchEntries);
	if (goalState)
		goalState = attachCurrentWorkerEvidence(
			goalState,
			currentWorkerEvidenceIds(goalState, args.taskRuntime, workerClaims),
		);
	const learningDecisions = getLearningDecisionSnapshots(branchEntries);

	// Reuses the SAME branch-scoped primitive as goal-state resolution (getLatestCustomEntryOnBranch),
	// so the task-steps summary below can never leak a sibling branch's checklist either.
	const taskStepsState = getLatestTaskStepsStateSnapshot(args.sessionManager);
	const workState = projectSessionWorkState({
		goalState,
		taskStepsState,
		taskRuntime: args.taskRuntime,
		backgroundToolTasks: args.backgroundToolTasks,
	});
	const openTaskSteps = workState.openTaskSteps;

	let inFlightGoalLaneIds: ReadonlySet<string> | undefined;
	if (goalState && args.laneRecords) {
		const goalId = goalState.goalId;
		const inFlight = new Set<string>();
		// Live-derived, not durably persisted: the goal-state event log has no reducer branch that
		// writes `continuationWorkerSpendUsd` (see its doc comment on `GoalState`), so every read
		// re-sums THIS goal's own lane records instead of trusting a stale/zero persisted value.
		// `costUsd` is set for in-process worker/research lane completions (LaneTracker.complete) and for
		// managed-worker completions from the cost their terminal reports (a lane's own usage claim, or a
		// placed job's usage receipt); a managed lane whose terminal reports no cost adds nothing.
		let workerSpendUsd = 0;
		for (const record of args.laneRecords) {
			if (record.goalId !== goalId) continue;
			if (isActiveLaneStatus(record.status)) inFlight.add(record.laneId);
			workerSpendUsd += record.costUsd ?? 0;
		}
		inFlightGoalLaneIds = inFlight;
		goalState = { ...goalState, continuationWorkerSpendUsd: workerSpendUsd };
	}

	// Worktree-sync surfacing: (a) a per-requirement projection (matched via `boundLaneId`, purely for
	// snapshot consumers -- never read by `evaluateGoalContinuation` itself), and (b) the
	// `boundLaneId`-keyed sets `evaluateGoalContinuation` actually matches against
	// `Requirement.boundLaneId`, same id-space and matching pattern as `inFlightGoalLaneIds` above.
	// Disjoint by construction: a lane with `rebaseInProgress` feeds the conflict set only, never both.
	let requirementWorktreeStates: GoalRuntimeRequirementWorktreeState[] | undefined;
	const laneSyncConflictLaneKeys = new Set<string>();
	const syncRequiredLaneKeys = new Set<string>();
	if (args.worktreeLaneStatus) {
		for (const status of args.worktreeLaneStatus) {
			if (status.boundLaneId === undefined) continue;
			if (status.rebaseInProgress) laneSyncConflictLaneKeys.add(status.boundLaneId);
			else if (status.syncRequired) syncRequiredLaneKeys.add(status.boundLaneId);
		}
		if (goalState) {
			const states: GoalRuntimeRequirementWorktreeState[] = [];
			for (const requirement of goalState.requirements) {
				if (requirement.boundLaneId === undefined) continue;
				const status = args.worktreeLaneStatus.find(
					(candidate) => candidate.boundLaneId === requirement.boundLaneId,
				);
				if (!status) continue;
				states.push({
					requirementId: requirement.id,
					laneKey: status.laneKey,
					fresh: status.fresh,
					stale: status.stale,
					syncRequired: status.syncRequired,
					rebaseInProgress: status.rebaseInProgress,
				});
			}
			requirementWorktreeStates = states;
		}
	}

	const now = (args.now ?? (() => new Date().toISOString()))();
	const maxWorkerWaitMs = args.maxWorkerWaitMs ?? DEFAULT_GOAL_WORKER_WAIT_MS;
	const orchestrationNow = args.planNow ?? (() => Date.now());
	// Running attempts join through the objective waiter. The scheduler retains work between runs.
	const admissionPending = (attemptId: string) => {
		const status = args.taskRuntime?.attempts[attemptId]?.status;
		return status !== undefined && status !== "running" && NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(status);
	};
	const admissionPendingLaneIds = new Set<string>();
	// A goal worker whose attempt was given a later retry (a subscription's usage reset, a backoff) waits correctly until
	// it, and its wait counts from that retry: while it is suspended for it, and once it is leased and running again after
	// it. The retry's offset from now is measured on the orchestration clock that stamped it; a passed retry's is negative.
	let workerRetryOffsetMs: Map<string, number> | undefined;
	if (inFlightGoalLaneIds && args.laneRecords && args.taskRuntime) {
		for (const record of args.laneRecords) {
			if (!inFlightGoalLaneIds.has(record.laneId) || record.attemptId === undefined) continue;
			if (admissionPending(record.attemptId)) admissionPendingLaneIds.add(record.laneId);
			const attempt = args.taskRuntime.attempts[record.attemptId];
			if (attempt?.retry === undefined || !isInFlightAttemptStatus(attempt.status)) continue;
			const offsetMs = Date.parse(attempt.retry.notBefore) - orchestrationNow();
			if (!Number.isFinite(offsetMs)) continue;
			workerRetryOffsetMs ??= new Map();
			workerRetryOffsetMs.set(record.laneId, offsetMs);
		}
	}
	const inFlightToolTaskIds = new Set(workState.runningToolTaskIds);
	const plan = args.taskRuntime ? activeRootPlan(args.taskRuntime) : undefined;
	// A step the plan moves by itself counts: one that runs, one that is starting, and one that is ready, which the plan is
	// releasing or deciding now (a step whose predecessor just settled, a join being combined). Counting only running steps
	// ended the wait in the gap between one step settling and the next one starting, and prompted the root mid-plan.
	const inFlightNodes =
		plan && goalState && plan.goalId === goalState.goalId
			? plan.nodes.filter((node) => node.state === "admitted" || node.state === "running" || node.state === "ready")
			: [];
	const planStepsInFlight = inFlightNodes.length;
	const planInFlightStepIds = inFlightNodes.map((node) => node.id);
	// The plan wait's deadline counts from the plan's last movement, so a plan that keeps settling steps keeps its wait.
	// Its remaining time is measured on the orchestration clock that stamped that movement, never against `now`, which
	// reads the continuation clock; the continuation turns what is left into its own resume instant.
	const planActivityAt =
		plan && args.taskRuntime && planStepsInFlight > 0 ? planLastActivityAt(args.taskRuntime, plan.planId) : undefined;
	let planRemainingMs =
		planActivityAt === undefined ? undefined : planActivityAt + maxWorkerWaitMs - orchestrationNow();
	// A review, preparation or join can still be executing after the last worker has settled.
	if (
		plan &&
		planRemainingMs !== undefined &&
		planRemainingMs <= 0 &&
		inFlightNodes.some(
			(node) =>
				args.hasActivePlanOperation?.(plan.planId, node.id) ||
				(node.taskId && args.taskRuntime?.tasks[node.taskId]?.attemptIds.some(admissionPending)),
		)
	)
		planRemainingMs = EXPIRED_WORKER_RECHECK_MS;

	const watches = args.watches;
	const continuation = evaluateGoalContinuation({
		state: goalState,
		identityConflict: goalState && goalIdentityConflict(args.sessionManager, goalState),
		settings: { maxStallTurns: args.settings.maxStallTurns },
		// Only the completion decision needs this branch replay; waiting and other work do not.
		get activeVerificationIds() {
			return new VerificationObligationTracker(
				branchEntries.flatMap((entry) => (entry.type === "message" ? [entry.message as AgentMessage] : [])),
			).getActiveIds();
		},
		inFlightGoalLaneIds,
		admissionPendingLaneIds,
		now,
		maxWorkerWaitMs,
		...(workerRetryOffsetMs !== undefined ? { workerRetryOffsetMs } : {}),
		laneSyncConflictLaneKeys: laneSyncConflictLaneKeys.size > 0 ? laneSyncConflictLaneKeys : undefined,
		syncRequiredLaneKeys: syncRequiredLaneKeys.size > 0 ? syncRequiredLaneKeys : undefined,
		...(inFlightToolTaskIds.size > 0 ? { inFlightToolTaskIds } : {}),
		...(planStepsInFlight > 0 ? { planStepsInFlight, planInFlightStepIds } : {}),
		...(planRemainingMs !== undefined ? { planRemainingMs } : {}),
		isCovered:
			goalState &&
			requirementCoverageProbe({
				goal: goalState,
				snapshot: () => args.taskRuntime,
				claims: () => workerClaims,
			}),
		...(goalState && watches
			? {
					boundWatches: watches.boundTo(goalState.goalId),
					sessionWatchLive: watches.anyLive(),
					outsideWaitRequirementIds: watches.waitsOutside(goalState),
				}
			: {}),
	});

	let timeoutIdentity: GoalContinuationDecision["timeoutIdentity"];
	if (goalState && continuation.reasonCode === "worker_wait_timeout") {
		const targets = new Set(continuation.timedOutRequirementIds);
		const attempts = new Map(
			args.laneRecords
				?.filter((lane) => lane.goalId === goalState.goalId && isActiveLaneStatus(lane.status))
				.map((lane) => [lane.laneId, lane.attemptId]),
		);
		timeoutIdentity = {
			evidenceMarker: evidenceMarkerOf(
				args.taskRuntime,
				goalObjectiveId(goalState.goalId),
				goalProgressSnapshot(goalState),
			),
			plan:
				plan && planStepsInFlight
					? {
							id: plan.planId,
							version: plan.version,
							activityAt: planActivityAt,
							stepIds: planInFlightStepIds,
						}
					: undefined,
			workers: goalState.requirements.flatMap(({ id, boundLaneId, boundAt }) =>
				boundLaneId && targets.has(id)
					? [{ requirementId: id, laneId: boundLaneId, boundAt, attemptId: attempts.get(boundLaneId) }]
					: [],
			),
		};
	}
	return {
		goalState,
		latestEvidenceBundle,
		workerClaims,
		learningDecisions,
		continuation: timeoutIdentity ? { ...continuation, timeoutIdentity } : continuation,

		openTaskSteps,
		workState,
		...(requirementWorktreeStates !== undefined ? { requirementWorktreeStates } : {}),
	};
}
