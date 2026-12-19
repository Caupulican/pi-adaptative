/**
 * Work state of the session coordinator: derives whether the session is busy, blocked, done or faulted in liveness
 * from its foreground, worker, tool, evaluation and goal owners, runs the watchdog that recovers or blocks an
 * orphaned objective, and holds the wait on running workers. The coordinator supplies its owners through one ports object.
 */

import type { AssistantMessage } from "@caupulican/pi-ai";
import { IndependentObserverSet } from "../kernel/observer-dispatch.ts";
import type { SessionManager } from "../kernel/session/session-manager.ts";
import {
	deriveSessionWorkState,
	type SessionWorkerFacts,
	type SessionWorkerState,
} from "../kernel/session-work-state.ts";
import { isInterruptedAssistantStopReason } from "./agent-session-contracts.ts";
import { isActiveLaneStatus, type LaneRecord } from "./autonomy/lane-tracker.ts";
import type { BackgroundLaneController } from "./background-lane-controller.ts";
import type { BackgroundToolTaskController } from "./execution/background-tool-task-controller.ts";
import type { SessionSemanticPlaneController } from "./execution/session-semantic-plane-controller.ts";
import type { ForegroundRecoveryController } from "./foreground-recovery-controller.ts";
import { DEFAULT_GOAL_WORKER_WAIT_MS, EXPIRED_WORKER_RECHECK_MS } from "./goals/goal-continuation-defaults.ts";
import type { GoalSessionController } from "./goals/goal-session-controller.ts";
import { type GoalState, isGoalExecutionActive } from "./goals/goal-state.ts";
import { ObjectiveExecutionInterruptedError } from "./objective-execution/current-objective-execution.ts";
import type { ObjectiveWaitContext } from "./objective-execution/objective-route-execution.ts";
import type { RunningAttemptWaitOutcome } from "./orchestration/background-lane-deps.ts";
import { getResumableHumanInputSnapshot } from "./orchestration/human-input.ts";
import type { TaskRuntimeProjection } from "./orchestration/task-runtime.ts";
import { isLeasedOrRunningAttemptStatus } from "./orchestration/task-runtime-state.ts";

export interface AgentSessionWorkStatePorts {
	getForegroundActivity(): { sessionId: string; epoch?: number; busy: boolean };
	backgroundLanes(): BackgroundLaneController;
	backgroundToolTasks(): BackgroundToolTaskController;
	hasPendingIdleContinuation(): boolean;
	deliverablePendingMessageCount(): number;
	getGoalStateSnapshot(): GoalState | undefined;
	isProactiveAngleActive(): boolean;
	isStreaming(): boolean;
	isCompacting(): boolean;
	isRetrying(): boolean;
	foregroundRecovery(): ForegroundRecoveryController;
	semanticPlane(): SessionSemanticPlaneController;
	sessionManager(): SessionManager;
	findLastAssistantMessage(): AssistantMessage | undefined;
	goals(): GoalSessionController;
	isDisposed(): boolean;
	emitSettled(): Promise<void>;
	warn(message: string): void;
}

export class AgentSessionWorkState {
	private readonly ports: AgentSessionWorkStatePorts;
	private readonly background = new IndependentObserverSet<() => void>();
	private queued = false;
	private cancelPending?: () => void;

	constructor(ports: AgentSessionWorkStatePorts) {
		this.ports = ports;
	}

	/** Includes preparation leases, tree rewrites and every armed continuation. Held owner input cannot run itself. */
	isForegroundSettled(): boolean {
		return (
			!this.ports.isDisposed() &&
			!this.ports.foregroundRecovery().isForegroundOccupied &&
			!this.ports.isCompacting() &&
			this.ports.deliverablePendingMessageCount() === 0 &&
			!this.ports.hasPendingIdleContinuation()
		);
	}

	/** Activity observers see the state after a terminal has moved from its lane to its delivery owner. */
	readonly backgroundChanged = (): void => {
		if (this.queued || !this.background.size) return;
		this.queued = true;
		queueMicrotask(() => {
			this.queued = false;
			this.background.notify(
				(listener) => listener(),
				() => this.ports.warn("Session activity observer failed."),
			);
		});
	};

	subscribeActivity(listener: () => void): () => void {
		// Foreground recovery also wakes on continuation and self-compaction changes.
		const offForeground = this.ports.foregroundRecovery().subscribeActivity(listener);
		const offBackground = this.background.subscribe(listener);
		return () => {
			offForeground();
			offBackground();
		};
	}

	isSettled(): boolean {
		return (
			this.isForegroundSettled() &&
			!this.ports.backgroundToolTasks().hasActivity &&
			!this.ports.backgroundLanes().hasActivity
		);
	}

	cancelSettlement(): void {
		this.cancelPending?.();
	}

	/** Called after prompt release. A detached handoff may need the same lease, so never wait inline for it. */
	async settlePrompt(signal: AbortSignal, assertBranch: () => void, autoContinueGoal = true): Promise<void> {
		this.cancelSettlement();
		if (signal.aborted || this.ports.isDisposed()) return;
		const cancel = () => {
			if (this.cancelPending !== cancel) return;
			this.cancelPending = undefined;
			off();
			signal.removeEventListener("abort", cancel);
		};
		const ready = () => {
			if (this.cancelPending !== cancel) return false;
			try {
				assertBranch();
			} catch {
				cancel();
				return false;
			}
			if (signal.aborted || this.ports.isDisposed()) cancel();
			return this.cancelPending === cancel && this.isSettled();
		};
		const check = async () => {
			if (!ready()) return;
			// Recovery can synchronously arm the next turn or change the branch.
			if (autoContinueGoal) {
				this.checkOrphanedObjectiveWatchdog();
				if (!ready()) return;
			}
			cancel();
			await this.ports.emitSettled();
		};
		let queued = false;
		const off = this.subscribeActivity(() => {
			if (queued) return;
			queued = true;
			queueMicrotask(() => {
				queued = false;
				void check().catch((error) => {
					cancel();
					this.ports.warn(`Deferred session settlement failed: ${String(error)}`);
				});
			});
		});
		this.cancelPending = cancel;
		signal.addEventListener("abort", cancel, { once: true });
		try {
			await check();
		} catch (error) {
			cancel();
			throw error;
		}
	}

	getSessionWorkState(): SessionWorkerState {
		const activity = this.ports.getForegroundActivity();
		const lanes = this.ports.backgroundLanes();
		const lanesInFlight = lanes.getLaneRecords().filter((lane) => isActiveLaneStatus(lane.status));
		// The phase counts every lane in flight, a worker waiting for its retry included.
		const hasRunningWorker = lanesInFlight.length > 0 || lanes.hasPendingWorkerHandoff;
		const hasRunningTool = this.ports.backgroundToolTasks().getRunningTaskCount() > 0;
		const hasPendingContinuation = this.ports.hasPendingIdleContinuation();
		const goalSnapshot = this.ports.getGoalStateSnapshot();
		// Manual and interrupted goals have an owner. Only an unattended automatic goal can be orphaned.
		const active = goalSnapshot && isGoalExecutionActive(goalSnapshot.status);
		const hold = active && lanes.goalAutoContinueHold();
		const session = this.ports.sessionManager();
		const isAwaitingUser = getResumableHumanInputSnapshot(session)?.status === "pending";
		const semantic = this.ports.semanticPlane();
		const state = deriveSessionWorkState({
			isProactiveAngleActive: this.ports.isProactiveAngleActive(),
			isStreaming: this.ports.isStreaming(),
			isCompacting: this.ports.isCompacting(),
			isRetrying: this.ports.isRetrying(),
			hasSubmissionLease: activity.epoch !== undefined,
			isRunActive: this.ports.foregroundRecovery().isRunActive,
			isSystemOneEvaluating: semantic.controller?.isEvaluating ?? false,
			isSemanticEvaluating: semantic.health.getHealth(true).state === "evaluating",
			hasRunningWorker,
			hasRunningTool,
			hasPendingContinuation,
			isAwaitingUser,
			isBlocked: goalSnapshot?.status === "blocked",
			isDone: goalSnapshot?.status === "completed",
			isObjectiveActive: active && hold !== "off" && hold !== "interrupted",
			epoch: activity.epoch,
			sessionId: session.getSessionId(),
			objectiveId: goalSnapshot?.goalId,
		});
		return {
			...state,
			...workerFacts(lanesInFlight, () => lanes.getTaskRuntimeSnapshot()),
			hasRunningTool,
			busyBesideWorkers: state.foregroundBusy || hasRunningTool,
		};
	}

	/**
	 * Watchdog for orphaned objectives (F2 / OC-03):
	 * Detects an active objective with no owner, worker, evaluation, or continuation.
	 * Bounded recovery schedules an idle continuation pass; otherwise transitions to blocked.
	 */
	checkOrphanedObjectiveWatchdog(): boolean {
		const workState = this.getSessionWorkState();
		if (!workState.livenessFault) return false;

		// Bounded recovery: try scheduling continuation from idle
		if (!isInterruptedAssistantStopReason(this.ports.findLastAssistantMessage()?.stopReason)) {
			this.ports.backgroundLanes().scheduleGoalAutoContinueFromIdle();
			if (this.ports.backgroundLanes().hasPendingIdleContinuation()) {
				return false;
			}
		}

		// Recovery exhausted or not allowed: block explicitly
		return this.ports
			.goals()
			.markLivenessFaultBlocked(
				workState.faultReason ??
					"Liveness fault: objective has no active owner, worker, evaluation, or continuation",
			);
	}

	/**
	 * The objective loop's wait: every captured running attempt, in-process or managed, until one of them leaves
	 * "running", the goal's worker-wait bound elapses, the loop is cancelled or the session is disposed. Only a
	 * captured terminal is observed; the loop re-reads readiness after a terminal or the bound, and stops on disposal.
	 */
	async waitForObjectiveWorkers(
		context: ObjectiveWaitContext,
		signal?: AbortSignal,
	): Promise<RunningAttemptWaitOutcome | undefined> {
		const assertCurrent = () => {
			if (this.ports.isDisposed()) throw new ObjectiveExecutionInterruptedError("session_disposed");
			signal?.throwIfAborted();
		};
		assertCurrent();
		if (!("inFlightAttempts" in context) || !context.inFlightAttempts.length) return;
		const { inFlightAttempts: attempts, recovery } = context;
		const lanes = this.ports.backgroundLanes();
		let outcome: RunningAttemptWaitOutcome;
		try {
			if (recovery) {
				lanes.signalWorkerReceiptDelivery();
				assertCurrent();
			}
			outcome = await lanes.waitForRunningAttempts(
				attempts.map((attempt) => attempt.attemptId),
				{
					timeoutMs: recovery ? EXPIRED_WORKER_RECHECK_MS : DEFAULT_GOAL_WORKER_WAIT_MS,
					...(signal ? { signal } : {}),
				},
			);
		} catch (error) {
			assertCurrent();
			throw error;
		}
		// A disposed session ends the loop, whichever event settled the wait first.
		if (outcome.kind === "disposed") throw new ObjectiveExecutionInterruptedError("session_disposed");
		assertCurrent();
		return outcome;
	}
}

function hasStartedWorkerLane(lane: LaneRecord): boolean {
	return lane.status === "running" || lane.attemptId !== undefined;
}

/**
 * The facts of the lanes in flight (`SessionWorkerFacts`), each worker lane read by its attempt in `snapshot`: leased or
 * running is running; suspended until a retry waits for it; queued, suspended for another reason or awaiting its result's
 * verification is other work. An unstarted queued lane is other work even when it has no attempt.
 * The projection is read only when a lane in flight names an attempt.
 */
function workerFacts(
	lanes: readonly LaneRecord[],
	readSnapshot: () => TaskRuntimeProjection | undefined,
): Pick<SessionWorkerFacts, "hasRunningWorker" | "workerLanes"> {
	const snapshot = lanes.some((lane) => lane.attemptId !== undefined) ? readSnapshot() : undefined;
	let running = false;
	let other = false;
	let until: number | undefined;
	for (const lane of lanes) {
		const attempt = lane.attemptId === undefined ? undefined : snapshot?.attempts[lane.attemptId];
		const retryAt =
			attempt?.status === "suspended" && attempt.retry ? Date.parse(attempt.retry.notBefore) : Number.NaN;
		if (!hasStartedWorkerLane(lane)) other = true;
		else if (!attempt || isLeasedOrRunningAttemptStatus(attempt.status)) running = true;
		else if (Number.isFinite(retryAt)) until = Math.min(until ?? retryAt, retryAt);
		else other = true;
	}
	return {
		hasRunningWorker: running,
		workerLanes:
			lanes.length === 0
				? { kind: "none" }
				: running || other || until === undefined
					? { kind: "active" }
					: { kind: "retries", until },
	};
}
