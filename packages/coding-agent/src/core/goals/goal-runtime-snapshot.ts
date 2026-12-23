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

/** Read-only projection of an open task_steps step for cross-visibility in the goal snapshot. */
export type GoalRuntimeOpenTaskStep = OpenTaskStepProjection;

/** Live per-worktree-sync-lane status keyed by `boundLaneId` (same id-space as `Requirement.boundLaneId`). */
export interface GoalRuntimeWorktreeLaneStatus {
	laneKey: string;
	boundLaneId?: string;
	fresh: boolean;
	stale: boolean;
	syncRequired: boolean;
	rebaseInProgress: boolean;
}

/** Read-only per-requirement worktree-sync state joined via `boundLaneId`. */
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
	/** Open (non-terminal) task_steps steps on the active branch (read-only). */
	openTaskSteps?: readonly GoalRuntimeOpenTaskStep[];
	/** Canonical read model joining requirements, foreground steps, and delegated DAG tasks. */
	workState?: SessionWorkStateProjection;
	/** Per-requirement worktree-sync state; omitted when `worktreeLaneStatus` was not supplied. */
	requirementWorktreeStates?: readonly GoalRuntimeRequirementWorktreeState[];
	/** Descriptive scheduler auto-continue state; never read by decisions. */
	autoContinue?: GoalAutoContinueState;
}

/** What the session's watches tell a goal's continuation: read at each snapshot, never written to the goal's state. */
export interface GoalWatchFacts {
	/** The watches bound to `goalId`'s requirements, one per requirement. */
	boundTo(goalId: string): readonly GoalBoundWatch[];
	/** Whether a watch the session armed for itself (a worker's waits are its own) still waits. */
	anyLive(): boolean;
	/** Earliest remaining milliseconds across live own watches, when any exist. */
	liveRemainingMs?(): number | undefined;
	/** The open requirements of `state` System One judged to wait on state outside the session (`goal-outside-wait.ts`). */
	waitsOutside(state: GoalState): readonly string[];
}

/** Live runtime facts read beside the branch: lanes, task runtime, tool tasks and watches. */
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

/** True if a bound worker, goal background tool task, or live bound watch is still in flight for `state`. */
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

/** Build a branch-scoped goal runtime snapshot from the active branch and supplied live facts. */
export function buildGoalRuntimeSnapshot(
	args: GoalRuntimeFacts & {
		sessionManager: Pick<SessionManager, "getLatestCustomEntryOnBranch" | "getBranch">;
		settings: GoalRuntimeSnapshotSettings;
		/** ISO clock factory for worker wait-timeout evaluation (defaults to wall clock). */
		now?: () => string;
		/** Epoch ms factory on the orchestration clock for plan waits and worker retry offsets. */
		planNow?: () => number;
		/** Max ms a bound in-flight requirement waits before `worker_wait_timeout` (default `DEFAULT_GOAL_WORKER_WAIT_MS`). */
		maxWorkerWaitMs?: number;
		/** Live per-lane worktree-sync status for requirement projections and continuation sync directives. */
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
		// Live-derived spend re-summed from this goal's lane records (not persisted in event log).
		let workerSpendUsd = 0;
		for (const record of args.laneRecords) {
			if (record.goalId !== goalId) continue;
			if (isActiveLaneStatus(record.status)) inFlight.add(record.laneId);
			workerSpendUsd += record.costUsd ?? 0;
		}
		inFlightGoalLaneIds = inFlight;
		goalState = { ...goalState, continuationWorkerSpendUsd: workerSpendUsd };
	}

	// Worktree-sync sets are disjoint: rebaseInProgress feeds conflicts only, else syncRequired.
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
	// Retry offset (ms on orchestration clock) extends a waiting worker's deadline until retry runs.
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
	// Count admitted, running, and ready nodes so the loop stays parked between consecutive plan steps.
	const inFlightNodes =
		plan && goalState && plan.goalId === goalState.goalId
			? plan.nodes.filter((node) => node.state === "admitted" || node.state === "running" || node.state === "ready")
			: [];
	const planStepsInFlight = inFlightNodes.length;
	const planInFlightStepIds = inFlightNodes.map((node) => node.id);
	// Remaining plan wait measured on the orchestration clock that stamped last movement.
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
					...(watches.liveRemainingMs ? { sessionWatchRemainingMs: watches.liveRemainingMs() } : {}),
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
