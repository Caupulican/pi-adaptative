import type { Message } from "@caupulican/pi-ai";
import { Value } from "typebox/value";
import { assistantResultText } from "../../kernel/assistant-answer.ts";
import type { WorkerCommandReceipt } from "../../kernel/autonomy-contracts.ts";
import { isPathWithinScope } from "../../kernel/path-scope.ts";
import { sessionLifecycleToolIdentityKey } from "../../kernel/session/lifecycle-ledger.ts";
import { executionContextScope } from "../../kernel/tool-invocation-binding.ts";
import { retainedToolInvocation } from "../../kernel/tool-invocation-receipt.ts";
import type { LaneRecord } from "../autonomy/lane-tracker.ts";
import { interfaceText } from "../language/interface-text.ts";
import { reconcileAttemptUsage } from "../orchestration/attempt-usage.ts";
import type { AttemptUsageSnapshot, ExecutionGrant, ResourcePointer, RiskBudget } from "../orchestration/contracts.ts";
import { modelTransferIsPending } from "../orchestration/model-transfer.ts";
import { planReviewAnchorOfTask } from "../orchestration/plan-review-subjects.ts";
import { planStepRankOfTask } from "../orchestration/plan-step-rank.ts";
import { isReviewRun } from "../orchestration/review-verdict.ts";
import type { AttemptRuntimeState } from "../orchestration/task-runtime.ts";
import { attemptModelBinding } from "../orchestration/task-runtime-state.ts";
import { isGoalObjectiveId } from "../orchestration/work-state-projection.ts";
import type { TimerPort } from "../util/timer-port.ts";
import type { RecoveredWorkerTerminalCompletion } from "./worker-attempt-executor.ts";
import type { WorkerConversation } from "./worker-conversation-store.ts";
import type { WorkerModelMoveReason } from "./worker-credential-health.ts";
import type { WorkerDelegationRequest } from "./worker-delegation-request.ts";
import type { WorkerDispatchScheduler } from "./worker-dispatch-scheduler.ts";
import type { WorkerExecutionPlan } from "./worker-execution-policy.ts";
import type { PendingVerificationRecovery, WorkerLifecycle } from "./worker-lifecycle.ts";
import { mayInvalidateWorkerReport } from "./worker-mutation-evidence.ts";
import { clearWorkerTimer, warnWorker } from "./worker-notification-coordinator.ts";
import { recordCommandReceipt } from "./worker-receipts.ts";
import {
	reportCapabilitiesOf,
	SUBMIT_REPORT_TOOL_NAME,
	type SubmittedWorkerReport,
	submitReportParametersFor,
	submittedReportFromArguments,
} from "./worker-report.ts";
import { evaluateWorkerRetry } from "./worker-retry-policy.ts";

export type WorkerRecoveryDispatchResult = { started: true } | { started: false; skipReason: string };

export type WorkerRetryScheduleResult =
	/** The retry is durably retained; an unavailable process alarm is reported separately. */
	| { scheduled: true; record: LaneRecord; retriesUsed: number; notBefore: string }
	| { scheduled: false; reason: string };

interface PendingRetryDispatch {
	laneId: string;
	notBefore: string;
	request: WorkerDelegationRequest;
	priority: boolean;
	wakeAt: number;
	handling: boolean;
	alarm?: { timer?: unknown };
	/** Consecutive failed reads or enqueues of this due retry, for its backoff alarm. */
	failures?: number;
}

/** Backoff bounds for a due retry whose durable read or enqueue failed for a reason other than capacity. */
const RETRY_ENQUEUE_FAILURE_BASE_MS = 1_000;
const RETRY_ENQUEUE_FAILURE_MAX_MS = 30_000;

export interface WorkerRecoveryCoordinatorOptions {
	/** The parent can be inspected before startup has installed its execution surface. */
	isReady?(): boolean;
	/**
	 * The session's `orchestration` port: the retry deadline is computed and rechecked on its clock and every retry
	 * alarm is armed on its timers. The lifecycle's task runtime reads the same clock when it checks the deadline again
	 * at resume.
	 */
	timers: TimerPort;
	lifecycle: WorkerLifecycle;
	scheduler: Pick<WorkerDispatchScheduler, "enqueue"> &
		Partial<Pick<WorkerDispatchScheduler, "onQueueCapacityAvailable">>;
	recoverWriteReservations(): void;
	recoverModelTransfers?(): void;
	publishTerminalRecord(record: LaneRecord): void;
	publishTerminalRecords?(records: readonly LaneRecord[]): void;
	/** Land the writes other hosts recorded for this parent before any terminal is republished; never throws. */
	importParentWrites?(): void;
	dispatchVerification(
		recovery: Extract<PendingVerificationRecovery, { action: "dispatch" }>,
	): WorkerRecoveryDispatchResult;
	recoverTaskBearingMailboxTurns(): void;
	recoverSessionRootReplies(): void;
	/**
	 * Present on a host that runs only part of its parent's work (a parent opened away): only the queued, suspended and
	 * verification work of attempts it admits is resumed here; the rest stays durable for the parent.
	 */
	runsAttempt?(attempt: AttemptRuntimeState): boolean;
	/**
	 * Ends a suspended attempt that must not be resumed after a restart (a placed job's worker: its runner ended the job as
	 * interrupted, so nothing supervises the worker). Returns true when it ended the attempt, which is then not requeued.
	 */
	endUnresumable?(attempt: AttemptRuntimeState): boolean;
	/** Wake the scheduler and UI: a retained retry deadline became eligible, or a restart's recovery put work back in the queue. */
	retryReady?(): void;
	/**
	 * Publish a rate limit or overload this worker's retry ladder is about to wait out, so sibling
	 * processes on the same account stop sending until the same reset (see provider-admission/).
	 */
	publishProviderLimit?(input: {
		provider: string;
		reason: "rate_limit" | "overloaded";
		delayMs: number;
		detail?: string;
	}): void;
	warn(message: string): void;
}

/**
 * A suspension recorded because the attempt's owner process is gone (proven dead, or an explicit shutdown). A suspension this
 * process made itself (a retry it scheduled) is never one: that attempt is live and is requeued as before.
 */
export function ownerLostSuspension(attempt: AttemptRuntimeState): boolean {
	return (
		attempt.reasonCode === "agent_process_recovered_after_owner_exit" ||
		attempt.reasonCode === "agent_process_interrupted"
	);
}

function restartResumableSuspension(
	attempt: AttemptRuntimeState,
	newlySuspendedAttemptIds: ReadonlySet<string>,
): boolean {
	return (
		newlySuspendedAttemptIds.has(attempt.attemptId) ||
		attempt.reasonCode === "agent_process_recovered_after_owner_exit" ||
		attempt.reasonCode === "agent_process_interrupted" ||
		attempt.reasonCode?.startsWith("retry_scheduled:") === true
	);
}

/**
 * Owns restart-only worker state repair. It has no provider or tool execution authority: it
 * reconstructs bounded durable requests, requeues them through the owner scheduler, and supplies
 * the execution layer with narrow transcript/usage/grant recovery decisions.
 */
export class WorkerRecoveryCoordinator {
	private readonly options: WorkerRecoveryCoordinatorOptions;
	private readonly warn: (message: string) => void;
	private queueRecovered = false;
	private recoveringDurableState = false;
	private disposed = false;
	private readonly verificationRecoveryFailures = new Map<string, string>();
	private readonly pendingRetries = new Map<string, PendingRetryDispatch>();
	private readonly unsubscribeQueueCapacity: (() => void) | undefined;

	constructor(options: WorkerRecoveryCoordinatorOptions) {
		this.options = options;
		this.warn = warnWorker.bind(undefined, options);
		this.unsubscribeQueueCapacity = options.scheduler.onQueueCapacityAvailable?.(() => {
			// Mandatory verifier dispatches remain derivable from durable subject state even after the
			// ordinary queue was fully recovered. Every released slot must replay that retained demand.
			this.recover();
		});
	}

	/** Idempotently rebuild in-process queues, terminal outboxes, and task-bearing mailboxes. */
	recover(): void {
		if (this.disposed || this.recoveringDurableState || this.options.isReady?.() === false) return;
		this.recoveringDurableState = true;
		const { lifecycle } = this.options;
		try {
			this.options.importParentWrites?.();
			if (this.disposed) return;
			this.flushDueRetries();
			if (this.disposed) return;
			if (!this.queueRecovered) {
				const newlySuspendedAttemptIds = new Set(lifecycle.suspendBoundInProcessAttemptsForRestart());
				this.options.recoverModelTransfers?.();
				if (this.disposed) return;
				try {
					this.options.recoverWriteReservations();
				} catch (error) {
					this.warn(
						`Worker write reservation recovery failed closed: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
				if (this.disposed) return;
				const queued = lifecycle.recoverQueued();
				if (this.disposed) return;
				const snapshot = lifecycle.getTaskRuntimeSnapshot();
				for (const attempt of Object.values(snapshot.attempts)) {
					if (
						attempt.status !== "suspended" ||
						!attempt.agentId ||
						attempt.dispatch.executionKind === "managed-process" ||
						!restartResumableSuspension(attempt, newlySuspendedAttemptIds)
					) {
						continue;
					}
					const record = lifecycle.getRecord(attempt.taskId);
					const task = snapshot.tasks[attempt.taskId]?.task;
					if (!record || !task) continue;
					queued.push({
						record,
						attempt,
						...(task.verificationOfTaskId ? { verificationOfTaskId: task.verificationOfTaskId } : {}),
					});
				}
				let recoveredAll = true;
				let enqueued = false;
				for (const { attempt, record, verificationOfTaskId } of queued) {
					if (this.disposed) return;
					if (this.options.runsAttempt?.(attempt) === false) continue;
					if (ownerLostSuspension(attempt) && this.options.endUnresumable?.(attempt)) continue;
					let retained: boolean;
					try {
						retained = this.enqueueOrDeferRetry(
							record,
							attempt,
							this.recoveredRequest(attempt, verificationOfTaskId),
							verificationOfTaskId !== undefined,
						);
					} catch (error) {
						recoveredAll = false;
						this.warn(
							`Failed to recover queued worker ${record.laneId}; retaining durable dispatch: ${error instanceof Error ? error.message : String(error)}`,
						);
						continue;
					}
					if (retained) {
						enqueued = true;
						continue;
					}
					recoveredAll = false;
					break;
				}
				if (this.disposed) return;
				this.queueRecovered = recoveredAll;
				// Work this recovery put back in the queue is ready to run, as a retry whose time has come is. The queue is
				// woken once the read that entered recovery returns, so a session opened again goes on with its work without
				// waiting for its owner's next prompt.
				if (enqueued)
					queueMicrotask(() => {
						if (!this.disposed) this.options.retryReady?.();
					});
			}

			for (const recovery of lifecycle.getPendingVerificationRecoveries()) {
				if (this.disposed) return;
				const runsAttempt = this.options.runsAttempt;
				if (runsAttempt) {
					const subject = lifecycle.getTaskRuntimeSnapshot().attempts[recovery.subjectAttemptId];
					if (!subject || !runsAttempt(subject)) continue;
				}
				if (recovery.action === "reconcile") {
					try {
						const record = lifecycle.reconcileVerification(recovery);
						if (this.disposed) return;
						this.options.publishTerminalRecord(record);
						if (this.disposed) return;
						this.verificationRecoveryFailures.delete(recovery.subjectAttemptId);
					} catch (error) {
						this.warn(
							`Failed to reconcile recovered verification for ${recovery.subjectTaskId}: ${error instanceof Error ? error.message : String(error)}`,
						);
					}
					continue;
				}
				let started: WorkerRecoveryDispatchResult;
				try {
					started = this.options.dispatchVerification(recovery);
					if (this.disposed) return;
				} catch (error) {
					if (this.disposed) return;
					const reason = error instanceof Error ? error.message : String(error);
					const failureKey = `dispatch_threw:${reason}`;
					if (this.verificationRecoveryFailures.get(recovery.subjectAttemptId) !== failureKey) {
						this.verificationRecoveryFailures.set(recovery.subjectAttemptId, failureKey);
						this.warn(`Recovered verification for ${recovery.subjectTaskId} threw during dispatch: ${reason}`);
					}
					continue;
				}
				if (started.started) {
					this.verificationRecoveryFailures.delete(recovery.subjectAttemptId);
					continue;
				}
				if (this.verificationRecoveryFailures.get(recovery.subjectAttemptId) === started.skipReason) continue;
				this.verificationRecoveryFailures.set(recovery.subjectAttemptId, started.skipReason);
				this.warn(`Recovered verification for ${recovery.subjectTaskId} did not start: ${started.skipReason}`);
			}

			if (this.disposed) return;
			const terminalRecords = lifecycle
				.getPendingTerminalNotifications()
				.map((notification) => notification.record)
				// ManagedLaneController owns managed-lane projection and durable delivery; replaying it here
				// creates a second publisher every time unrelated foreground state triggers recovery.
				.filter((record) => record.type !== "managed-worker")
				.filter((record) => this.runsRecordAttempt(record));
			if (this.disposed) return;
			if (terminalRecords.length > 0) {
				if (this.options.publishTerminalRecords) this.options.publishTerminalRecords(terminalRecords);
				else {
					for (const record of terminalRecords) {
						if (this.disposed) return;
						this.options.publishTerminalRecord(record);
					}
				}
			}
			if (this.disposed) return;
			this.options.recoverSessionRootReplies();
			if (this.disposed) return;
			this.options.recoverTaskBearingMailboxTurns();
		} finally {
			this.recoveringDurableState = false;
		}
	}

	/** Whether this host publishes a recovered terminal: every one, unless it runs only part of the parent's work. */
	private runsRecordAttempt(record: LaneRecord): boolean {
		const runsAttempt = this.options.runsAttempt;
		if (!runsAttempt) return true;
		const attempt =
			record.attemptId === undefined
				? undefined
				: this.options.lifecycle.getTaskRuntimeSnapshot().attempts[record.attemptId];
		return attempt !== undefined && runsAttempt(attempt);
	}

	/** Evaluate, persist, and arm one retry through the same durable path used by restart recovery. */
	scheduleAttemptRetry(args: {
		laneId: string;
		agentId: string;
		ownerId: string;
		request: WorkerDelegationRequest;
		outcome: { laneStatus: string; reasonCode: string; reasonDetail?: string };
		provider: string;
		maxAttempts?: number;
		/** The attempt's contract has another usable candidate for a quota failure (see evaluateWorkerRetry). */
		failover?: WorkerModelMoveReason;
		/** The attempt's model is reached through a subscription (see evaluateWorkerRetry). */
		subscription?: boolean;
	}): WorkerRetryScheduleResult {
		if (this.disposed) return { scheduled: false, reason: "disposed" };
		const attempt = this.options.lifecycle.getActiveAttempt(args.laneId);
		const record = this.options.lifecycle.getRecord(args.laneId);
		if (!attempt || !record) return { scheduled: false, reason: "attempt_missing" };
		if (modelTransferIsPending(attempt.modelTransfer)) return { scheduled: false, reason: "model_transfer" };
		const retriesUsed = attempt.retry?.retriesUsed ?? 0;
		const resetWaits = attempt.retry?.resetWaits ?? 0;
		const decision = evaluateWorkerRetry({
			laneStatus: args.outcome.laneStatus,
			reasonCode: args.outcome.reasonCode,
			...(args.outcome.reasonDetail ? { reasonDetail: args.outcome.reasonDetail } : {}),
			provider: args.provider,
			retriesUsed,
			resetWaits,
			...(args.maxAttempts !== undefined ? { maxAttempts: args.maxAttempts } : {}),
			...(args.failover ? { failover: args.failover } : {}),
			...(args.subscription ? { subscription: true } : {}),
		});
		if (!decision.retry) return { scheduled: false, reason: decision.reason };
		if (decision.reason === "rate_limit" || decision.reason === "overloaded") {
			try {
				this.options.publishProviderLimit?.({
					provider: args.provider,
					reason: decision.reason,
					delayMs: decision.delayMs,
					...(args.outcome.reasonDetail ? { detail: args.outcome.reasonDetail } : {}),
				});
			} catch {
				// Shared-state bookkeeping must never fail the retry it observes.
			}
		}
		if (this.disposed) return { scheduled: false, reason: "disposed" };
		const nextRetriesUsed = retriesUsed + 1;
		const nextResetWaits = resetWaits + (decision.usageReset ? 1 : 0);
		const notBefore = new Date(this.now() + decision.delayMs).toISOString();
		let suspended: AttemptRuntimeState;
		try {
			suspended = this.options.lifecycle.scheduleAgentRetry({
				laneId: args.laneId,
				agentId: args.agentId,
				ownerId: args.ownerId,
				reasonCode: `retry_scheduled:${decision.reason}`,
				retry: {
					retriesUsed: nextRetriesUsed,
					notBefore,
					...(nextResetWaits > 0 ? { resetWaits: nextResetWaits } : {}),
				},
			});
		} catch (error) {
			this.warn(
				`Worker ${args.laneId} retry suspension failed; terminalizing instead: ${error instanceof Error ? error.message : String(error)}`,
			);
			return { scheduled: false, reason: "retry_suspension_failed" };
		}
		this.warn(
			decision.usageReset
				? interfaceText().notices.usageReset.workerWaits(args.laneId, notBefore)
				: `Worker ${args.laneId} failed (${decision.reason}); retrying from the persisted transcript in ${Math.ceil(decision.delayMs / 1000)}s (attempt ${nextRetriesUsed + 1}).`,
		);
		this.enqueueOrDeferRetry(record, suspended, args.request, args.request.verificationOfTaskId !== undefined);
		return { scheduled: true, record, retriesUsed: nextRetriesUsed, notBefore };
	}

	/** Cancel only process-local alarms; the retained deadline remains authoritative on disk. */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		const entries = [...this.pendingRetries.values()];
		this.pendingRetries.clear();
		for (const entry of entries) this.disarmRetry(entry);
		try {
			this.unsubscribeQueueCapacity?.();
		} catch (error) {
			this.warn(
				`Worker recovery queue-capacity unsubscribe failed during disposal: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	clearScheduledRetry(attemptId: string): void {
		const entry = this.pendingRetries.get(attemptId);
		if (!entry) return;
		this.removeRetry(attemptId, entry);
	}

	/** Keep an externally requested wake queued while the durable retry deadline is still retained. */
	deferRetryIfNeeded(record: LaneRecord, request: WorkerDelegationRequest): boolean {
		if (this.disposed) return false;
		const attempt = this.options.lifecycle.getActiveAttempt(record.laneId);
		if (attempt?.status !== "suspended" || !attempt.retry || Date.parse(attempt.retry.notBefore) <= this.now()) {
			return false;
		}
		this.enqueueOrDeferRetry(record, attempt, request, request.verificationOfTaskId !== undefined);
		return true;
	}

	private enqueueOrDeferRetry(
		record: LaneRecord,
		attempt: AttemptRuntimeState,
		request: WorkerDelegationRequest,
		priority: boolean,
	): boolean {
		if (this.disposed) return false;
		const retry = attempt.retry;
		if (!retry) {
			try {
				this.options.scheduler.enqueue(record, request, true, priority);
				return true;
			} catch (error) {
				if (error instanceof Error && error.message === "worker_dispatch_queue_full") return false;
				throw error;
			}
		}
		const existing = this.pendingRetries.get(attempt.attemptId);
		let entry = existing;
		if (!entry || entry.notBefore !== retry.notBefore) {
			entry = {
				laneId: record.laneId,
				notBefore: retry.notBefore,
				request,
				priority,
				wakeAt: Date.parse(retry.notBefore),
				handling: false,
			};
			this.pendingRetries.set(attempt.attemptId, entry);
			if (existing) this.disarmRetry(existing);
		}
		this.tryEnqueueDueRetry(attempt.attemptId, entry);
		return true;
	}

	/** Arms the wake for what `now` leaves of `entry.wakeAt`; `now` is the one clock read of the decision that needs the alarm. */
	private armRetry(attemptId: string, entry: PendingRetryDispatch, now: number): void {
		if (this.disposed || this.pendingRetries.get(attemptId) !== entry || entry.alarm || entry.handling) return;
		const alarm: NonNullable<PendingRetryDispatch["alarm"]> = {};
		entry.alarm = alarm;
		try {
			const timer = this.options.timers.setTimeout(
				() => {
					if (this.disposed || this.pendingRetries.get(attemptId) !== entry || entry.alarm !== alarm) return;
					delete entry.alarm;
					this.tryEnqueueDueRetry(attemptId, entry);
				},
				Math.min(Math.max(0, entry.wakeAt - now), 2_147_000_000),
			);
			if (!this.disposed && this.pendingRetries.get(attemptId) === entry && entry.alarm === alarm) {
				alarm.timer = timer;
			} else {
				clearWorkerTimer(this.options, timer, `Worker ${entry.laneId} retry alarm`);
			}
		} catch (error) {
			if (entry.alarm === alarm) delete entry.alarm;
			this.warn(
				`Worker ${entry.laneId} retry alarm is unavailable; the durable retry remains pending until a recovery event or session restart: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	private disarmRetry(entry: PendingRetryDispatch): void {
		const alarm = entry.alarm;
		delete entry.alarm;
		if (alarm) clearWorkerTimer(this.options, alarm.timer, `Worker ${entry.laneId} retry alarm`);
	}

	private removeRetry(attemptId: string, entry: PendingRetryDispatch): void {
		if (this.pendingRetries.get(attemptId) !== entry) return;
		this.pendingRetries.delete(attemptId);
		this.disarmRetry(entry);
	}

	/**
	 * A retained retry uses its deadline/backoff alarm or the queue-capacity event. Unavailable alarms
	 * retain the same wake deadline and are retried at the next explicit recovery boundary.
	 */
	private tryEnqueueDueRetry(
		attemptId: string,
		entry: PendingRetryDispatch,
	): "enqueued" | "full" | "stale" | "retained" {
		if (this.disposed || this.pendingRetries.get(attemptId) !== entry) return "stale";
		if (entry.handling || entry.alarm) return "retained";
		// One clock read per decision: a failure's backoff deadline and the alarm armed for it measure from the same instant.
		const now = this.now();
		entry.handling = true;
		let needsAlarm = false;
		try {
			let attempt: AttemptRuntimeState | undefined;
			let record: LaneRecord | undefined;
			try {
				attempt = this.options.lifecycle.getActiveAttempt(entry.laneId);
				record = attempt ? this.options.lifecycle.getRecord(entry.laneId) : undefined;
			} catch (error) {
				this.retainFailedRetry(attemptId, entry, "durable read", error, now);
				needsAlarm = true;
				return "retained";
			}
			if (this.disposed || this.pendingRetries.get(attemptId) !== entry) return "stale";
			if (
				!attempt ||
				attempt.attemptId !== attemptId ||
				attempt.status !== "suspended" ||
				attempt.retry?.notBefore !== entry.notBefore
			) {
				this.removeRetry(attemptId, entry);
				return "stale";
			}
			if (!record) {
				this.removeRetry(attemptId, entry);
				return "stale";
			}
			entry.wakeAt = Math.max(entry.wakeAt, Date.parse(entry.notBefore));
			if (entry.wakeAt > now) {
				needsAlarm = true;
				return "retained";
			}
			try {
				this.options.scheduler.enqueue(record, entry.request, true, entry.priority);
			} catch (error) {
				if (error instanceof Error && error.message === "worker_dispatch_queue_full") return "full";
				this.retainFailedRetry(attemptId, entry, "enqueue", error, now);
				needsAlarm = true;
				return "retained";
			}
			if (this.disposed || this.pendingRetries.get(attemptId) !== entry) return "stale";
			this.removeRetry(attemptId, entry);
			try {
				this.options.retryReady?.();
			} catch (error) {
				// The lane is queued; the wake may run on a timer, where a throw would escape uncaught.
				// The next scheduler signal drains it.
				this.warn(
					`Worker ${entry.laneId} retry was queued, but its scheduler wake failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			return "enqueued";
		} finally {
			entry.handling = false;
			if (needsAlarm) this.armRetry(attemptId, entry, now);
		}
	}

	/** Keep the due retry and arm a bounded backoff alarm: no capacity event is coming for this failure. */
	private retainFailedRetry(
		attemptId: string,
		entry: PendingRetryDispatch,
		step: string,
		error: unknown,
		now: number,
	): void {
		if (this.disposed || this.pendingRetries.get(attemptId) !== entry) return;
		entry.failures = (entry.failures ?? 0) + 1;
		const delayMs = Math.min(
			RETRY_ENQUEUE_FAILURE_MAX_MS,
			RETRY_ENQUEUE_FAILURE_BASE_MS * 2 ** Math.min(entry.failures - 1, 16),
		);
		entry.wakeAt = now + delayMs;
		this.warn(
			`Worker ${entry.laneId} retry ${step} failed; retaining the durable retry with ${Math.ceil(delayMs / 1000)}s backoff: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	private flushDueRetries(): void {
		if (this.disposed) return;
		for (const [attemptId, entry] of [...this.pendingRetries]) {
			if (this.disposed) return;
			if (this.tryEnqueueDueRetry(attemptId, entry) === "full") break;
		}
	}

	private now(): number {
		return this.options.timers.now();
	}

	/** Rebuild task metadata from its durable dispatch; no current profile/model selection is consulted. */
	recoveredRequest(attempt: AttemptRuntimeState, verificationOfTaskId?: string): WorkerDelegationRequest {
		const task = this.options.lifecycle.getTask(attempt.taskId)?.task;
		const durableVerificationOfTaskId = verificationOfTaskId ?? task?.verificationOfTaskId;
		// A plan review run is re-admitted under its anchor and the verifier preset its durable contract admitted: its derived
		// profile id is not in the profile store, so the store is not consulted for it.
		const snapshot = this.options.lifecycle.getTaskRuntimeSnapshot();
		const anchor = task && isReviewRun(task) ? planReviewAnchorOfTask(snapshot, attempt.taskId) : undefined;
		let reviewOf: WorkerDelegationRequest["reviewOf"] = anchor;
		if (anchor) {
			const scope = attempt.dispatch.reviewScope;
			const anchorAttempt = !scope?.subjectModels?.length ? snapshot.attempts[anchor.attemptId] : undefined;
			const anchorBinding = anchorAttempt ? attemptModelBinding(anchorAttempt) : undefined;
			const subjectModels = scope?.subjectModels?.length
				? scope.subjectModels
				: anchorBinding
					? [{ provider: anchorBinding.provider, modelId: anchorBinding.modelId }]
					: undefined;
			reviewOf = {
				...anchor,
				...(scope?.subjectTaskIds.length ? { reviewedSubjectTaskIds: scope.subjectTaskIds } : {}),
				...(scope ? { reviewedFiles: scope.reviewedFiles } : {}),
				...(subjectModels ? { subjectModels } : {}),
			};
		}
		const reviewContract = reviewOf ? attempt.dispatch.executionContract?.worker : undefined;
		// A plan step waits where its plan ranks it, read again from the plan as it stands.
		const fleetRank = planStepRankOfTask(this.options.lifecycle.getTaskRuntimeSnapshot(), attempt.taskId);
		return {
			instructions: attempt.dispatch.instructions,
			...(attempt.dispatch.initialPeer ? { initialPeer: attempt.dispatch.initialPeer } : {}),
			objectiveId:
				attempt.dispatch.objectiveRouteOrigin?.objectiveId ??
				(task && isGoalObjectiveId(task.objectiveId) ? task.objectiveId : null),
			...(attempt.dispatch.objectiveRouteOrigin && { objectiveRouteOrigin: attempt.dispatch.objectiveRouteOrigin }),
			...(attempt.dispatch.knowledgeReferences?.length ? { knowledge: attempt.dispatch.knowledgeReferences } : {}),
			...(attempt.dispatch.subscriptions?.length ? { subscriptions: attempt.dispatch.subscriptions } : {}),
			...(attempt.dispatch.receiptOrigin ? { receiptOrigin: attempt.dispatch.receiptOrigin } : {}),
			...(attempt.dispatch.turnOrigin ? { turnOrigin: attempt.dispatch.turnOrigin } : {}),
			...(attempt.dispatch.ownerDirect === true ? { ownerDirect: true as const } : {}),
			profileId: attempt.dispatch.profileId,
			...(attempt.dispatch.parentAgentId ? { parentAgentId: attempt.dispatch.parentAgentId } : {}),
			...(durableVerificationOfTaskId ? { verificationOfTaskId: durableVerificationOfTaskId } : {}),
			...(task?.verificationOfAttemptId ? { verificationOfAttemptId: task.verificationOfAttemptId } : {}),
			...(reviewOf ? { reviewOf } : {}),
			...(fleetRank ? { fleetRank } : {}),
			...(reviewContract
				? {
						verifierPreset: {
							profile: reviewContract.profile,
							resourcePointers: reviewContract.resourcePointers,
							...(reviewContract.soul ? { soul: reviewContract.soul } : {}),
						},
					}
				: {}),
			...(task
				? {
						taskContext: {
							requirementIds: attempt.dispatch.requirementIds ?? [],
							dependsOnTaskIds: task.dependsOn,
							acceptanceCriterionIds: task.acceptanceCriterionIds,
							resourcePointerIds: attempt.dispatch.resourcePointerIds,
						},
					}
				: {}),
		};
	}

	/** Append deterministic unknown outcomes only for tool calls not durably followed by a result. */
	repairInterruptedToolResults(conversation: WorkerConversation): void {
		const messages = conversation.getProviderMessages();
		const completedToolCallIds = new Set<string>();
		let index = messages.length - 1;
		while (index >= 0 && messages[index]?.role === "toolResult") {
			completedToolCallIds.add((messages[index] as Extract<Message, { role: "toolResult" }>).toolCallId);
			index -= 1;
		}
		const assistant = messages[index];
		if (assistant?.role !== "assistant") return;
		for (const content of assistant.content) {
			if (content.type !== "toolCall" || completedToolCallIds.has(content.id)) continue;
			conversation.appendMessage({
				role: "toolResult",
				toolCallId: content.id,
				toolName: content.name,
				content: [
					{
						type: "text",
						text: "Execution outcome is unknown because this worker was interrupted before a durable tool result was recorded. Inspect the workspace and prior evidence before deciding whether to retry this operation.",
					},
				],
				isError: true,
				timestamp: Date.now(),
			});
		}
	}

	/** Return an already-persisted final assistant response so recovery cannot duplicate provider work. */
	recoveredTerminalCompletion(
		conversation: WorkerConversation,
		attemptId: string,
	): RecoveredWorkerTerminalCompletion | undefined {
		const transcript = conversation.getAttemptTranscript(attemptId);
		if (!transcript || transcript.attemptId !== attemptId) return undefined;
		const last = transcript.messages.at(-1)?.message;
		if (last?.role !== "assistant" || last.stopReason === "error" || last.stopReason === "aborted") {
			return undefined;
		}
		if (last.content.some((content) => content.type === "toolCall")) return undefined;
		const attempt = this.options.lifecycle.getTaskRuntimeSnapshot().attempts[attemptId];
		if (!attempt) return undefined;
		const reportCapabilities = reportCapabilitiesOf(attempt.dispatch.executionContract?.worker);
		const reportSchema = submitReportParametersFor(reportCapabilities);
		const context = attempt.dispatch.executionContract?.worker.executionContext;
		const scope = context
			? executionContextScope({
					...context,
					sessionId: conversation.getResumeContext().sessionId,
					taskId: attempt.taskId,
				})
			: undefined;
		const calls = new Map<string, { name: string; arguments: unknown; entryId: string }>();
		const results = new Set<string>();
		const blockers = new Set<string>();
		const commandReceipts: WorkerCommandReceipt[] = [];
		let submittedReport: SubmittedWorkerReport | undefined;
		const profile = attempt.dispatch.executionContract?.worker.profile;
		const shellReadOnly = profile?.readOnly === true || profile?.shellReadOnly === true;
		// A request can cover only mutation results already present at its durable snapshot.
		let lastMutation = -1;
		let reportSnapshot = -1;
		for (const { entryId, message } of transcript.messages) {
			if (message.role === "assistant") {
				for (const content of message.content) {
					if (content.type !== "toolCall") continue;
					const key = sessionLifecycleToolIdentityKey(undefined, entryId, content.id);
					if (calls.has(key)) return undefined;
					calls.set(key, { name: content.name, arguments: content.arguments, entryId });
				}
			} else if (message.role === "toolResult") {
				const binding = transcript.toolResults.find((result) => result.resultMessageEntryId === entryId);
				if (!binding?.assistantMessageEntryId) return undefined;
				const key = sessionLifecycleToolIdentityKey(undefined, binding.assistantMessageEntryId, message.toolCallId);
				const call = calls.get(key);
				if (!call || results.has(key) || call.name !== message.toolName) return undefined;
				const invocation = retainedToolInvocation(message.details);
				if (
					!binding?.requestId ||
					binding.assistantMessageEntryId !== call.entryId ||
					binding.callId !== message.toolCallId ||
					binding.toolName !== call.name ||
					!invocation ||
					invocation.requestId !== binding.requestId ||
					invocation.execution !== "completed" ||
					(invocation.executionScope !== undefined && invocation.executionScope !== scope)
				)
					return undefined;
				for (const failure of invocation.postprocessingFailures)
					blockers.add(`recovered tool ${failure} failure for provider request ${invocation.requestId}`);
				results.add(key);
				if (call.name === SUBMIT_REPORT_TOOL_NAME) {
					if (invocation.operationStatus !== "success") return undefined;
					if (!Value.Check(reportSchema, call.arguments)) return undefined;
					try {
						submittedReport = submittedReportFromArguments(call.arguments, reportCapabilities, commandReceipts);
					} catch {
						return undefined;
					}
					reportSnapshot = binding.requestPosition;
				} else if (mayInvalidateWorkerReport(call.name, call.arguments, message.details, shellReadOnly)) {
					lastMutation = binding.position;
				}
				recordCommandReceipt(
					commandReceipts,
					{
						requestId: invocation.requestId,
						toolCallId: message.toolCallId,
						toolName: call.name,
						args: call.arguments,
						isError: invocation.operationStatus === "error",
						result: message,
					},
					false,
				);
			}
		}
		if ([...calls.keys()].some((id) => !results.has(id))) return undefined;
		const reportPredatesMutation = submittedReport !== undefined && !(reportSnapshot > lastMutation);
		if (reportPredatesMutation)
			blockers.add("A file operation may have invalidated the worker report. Submit an updated report.");
		return {
			attemptId,
			messages: transcript.messages.map(({ message }) => message),
			text: assistantResultText(last),
			...(reportPredatesMutation ? { outdatedReport: true } : {}),
			usage: last.usage,
			stopReason: last.stopReason,
			commandReceipts,
			blockers: [...blockers],
			...(submittedReport !== undefined && !reportPredatesMutation ? { submittedReport } : {}),
		};
	}

	/** Reconstruct legacy usage only before generation-attributed accounting becomes authoritative. */
	initialUsage(
		conversation: WorkerConversation,
		checkpointUsage: AttemptUsageSnapshot | undefined,
		attemptId: string,
	): AttemptUsageSnapshot {
		const accounting = this.options.lifecycle.getTaskRuntimeSnapshot().attempts[attemptId]?.usageAccounting;
		if (accounting) return structuredClone(accounting.total);
		const transcriptUsage = conversation.getRawTranscriptUsage(attemptId);
		return checkpointUsage ? reconcileAttemptUsage(checkpointUsage, transcriptUsage) : transcriptUsage;
	}

	/** Fail closed when the current owner profile no longer permits a persisted grant. */
	durableGrantIsStillPermitted(
		grant: ExecutionGrant,
		plan: WorkerExecutionPlan,
		selectedResources: readonly ResourcePointer[],
	): boolean {
		const allowedTools = new Set(plan.toolManifests.map((manifest) => manifest.toolName));
		const allowedCapabilities = new Set(plan.requiredCapabilities);
		const scopesRemainPermitted = (granted: readonly string[], permitted: readonly string[]) =>
			granted.every((scope) => permitted.some((candidate) => isPathWithinScope(scope, candidate)));
		const liveDenialsRemainEnforced = plan.deniedPaths.every((denied) =>
			grant.deniedPaths.some((granted) => isPathWithinScope(denied, granted)),
		);
		const budgetRemainsPermitted = (Object.keys(plan.budget) as Array<keyof RiskBudget>).every((field) => {
			const current = plan.budget[field];
			const persisted = grant.budget[field];
			return current === undefined || (persisted !== undefined && persisted <= current);
		});
		const resourcesRemainPermitted =
			grant.resources.length === selectedResources.length &&
			grant.resources.every((granted, index) => {
				const selected = selectedResources[index];
				return (
					selected !== undefined &&
					granted.id === selected.id &&
					granted.kind === selected.kind &&
					granted.uri === selected.uri &&
					granted.readOnly === selected.readOnly &&
					typeof granted.digest === "string" &&
					(selected.digest === undefined || selected.digest === granted.digest) &&
					granted.metadata?.name === selected.metadata?.name
				);
			});
		return (
			grant.allowedTools.every((toolName) => allowedTools.has(toolName)) &&
			grant.capabilities.every((capability) => allowedCapabilities.has(capability)) &&
			resourcesRemainPermitted &&
			scopesRemainPermitted(grant.readPaths, plan.readPaths) &&
			scopesRemainPermitted(grant.writePaths, plan.writePaths) &&
			liveDenialsRemainEnforced &&
			budgetRemainsPermitted
		);
	}
}
