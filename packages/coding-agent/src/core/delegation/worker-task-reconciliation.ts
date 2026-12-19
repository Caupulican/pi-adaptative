/** Turns a logical worker's pending task-bearing mailbox messages into scheduled attempts, one message at a time in durable order, with bounded settlement and runtime-generation waits. */

import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import type { LaneRecord } from "../autonomy/lane-tracker.ts";
import type { AgentBindingContract } from "../orchestration/contracts.ts";
import { objectiveIsPaused } from "../orchestration/contracts.ts";
import { type AttemptRuntimeState, isInFlightAttemptStatus } from "../orchestration/task-runtime-state.ts";
import { type RuntimeWorkLease, runtimeGenerationAdmission } from "../util/runtime-generation-admission.ts";
import type { WorkerGoalLanePlacement } from "./goal-worker-ceiling.ts";
import type { WorkerAgentActivity, WorkerAgentMailbox, WorkerAgentMessage } from "./worker-agent-control.ts";
import { canUseUnscopedWorkerTranscript, goalWorkerContinuationAllowed } from "./worker-control-mailbox-admission.ts";
import type { WorkerControlTranscript } from "./worker-control-transcript.ts";
import type { WorkerDelegationRequest } from "./worker-delegation-request.ts";
import type { WorkerDispatchScheduler } from "./worker-dispatch-scheduler.ts";
import type { WorkerLifecycle } from "./worker-lifecycle.ts";

export type TaskBearingReconciliation = {
	started: boolean;
	record?: LaneRecord;
	skipReason?: string;
};

interface WorkerTaskReconcilerOptions {
	readonly agentDir: string;
	getLifecycle(): WorkerLifecycle;
	getCwd?(): string;
	goalLanes?(): WorkerGoalLanePlacement | undefined;
	scheduler: Pick<WorkerDispatchScheduler, "enqueue" | "drain">;
	recoveredRequest(attempt: AttemptRuntimeState): WorkerDelegationRequest;
	runsControlMessage?(messageId: string): boolean;
	isSpecialistSettled?(agentId: string): boolean;
	taskStartHeadroomSkipReason?(agent: AgentBindingContract): string | undefined;
	getCurrentSubmissionEpoch?(): number | undefined;
	noteAttemptOwnerEpoch?(attemptId: string, ownerEpoch: number): void;
	warn?(message: string): void;
}

interface WorkerTaskReconcilerPort {
	readonly options: WorkerTaskReconcilerOptions;
	readonly sessionRootAddress: string;
	readonly transcript: WorkerControlTranscript;
	readonly reconcilingTaskBearingAgentIds: Set<string>;
	readonly taskBearingContinuationAgentIds: Set<string>;
	readonly runtimeWaiters: Map<string, () => void>;
	readonly isDisposed: () => boolean;
	readonly getMailbox: (agentId: string) => WorkerAgentMailbox;
	readonly activityForAgent: (agent: AgentBindingContract) => WorkerAgentActivity;
	readonly senderTurnOrigin: (senderAgentId: string | undefined, attemptId?: string) => TurnOriginRecord | undefined;
	readonly notifyStateChangedBestEffort: () => void;
	readonly acknowledgeDeliveredMailboxMessage: (agentId: string, messageId: string) => void;
	readonly beginWorkerReplyAcknowledgement: (target: AgentBindingContract, reply: WorkerAgentMessage) => unknown;
	readonly controlMessageAttempt: (agentId: string, message: WorkerAgentMessage) => AttemptRuntimeState | undefined;
	readonly cleanupPendingSkipReason: (agentId: string) => string;
	readonly reusableTaskAdmissionSkipReason: (agentId: string) => string | undefined;
}

/** Reconciles one agent's task-bearing mailbox; the coordinator owns the in-progress sets and the admission around it. */
export class WorkerTaskReconciler {
	private readonly port: WorkerTaskReconcilerPort;

	constructor(port: WorkerTaskReconcilerPort) {
		this.port = port;
	}

	reconcileTaskBearingMailbox(
		agentId: string,
		expectedMessageId?: string,
		runtimeLease?: RuntimeWorkLease,
	): TaskBearingReconciliation {
		if (this.port.reconcilingTaskBearingAgentIds.has(agentId)) {
			return { started: false, skipReason: "worker_task_reconciliation_in_progress" };
		}
		this.port.reconcilingTaskBearingAgentIds.add(agentId);
		try {
			const agent = this.port.options.getLifecycle().getAgent(agentId);
			if (!agent) return { started: false, skipReason: "unknown_agent" };
			const mailbox = this.port.getMailbox(agentId);
			const retainedGoals = new Set<string>();
			const reconcile = (message: WorkerAgentMessage, attempt: AttemptRuntimeState | undefined) => {
				const scheduled = attempt && this.scheduleCorrelatedTaskBearingAttempt(attempt);
				if (scheduled?.skipReason?.startsWith("worker_task_terminal_")) {
					return this.settleTerminalTaskBearingMessage(agent, mailbox, message, scheduled, expectedMessageId);
				}
				if (expectedMessageId && message.messageId !== expectedMessageId) {
					return { started: false, skipReason: "worker_task_waiting_for_older_message" };
				}
				return scheduled;
			};
			for (let settlement = 0; settlement < 64; settlement++) {
				const pending = mailbox.pendingTaskBearing().filter((message) => !retainedGoals.has(message.messageId));
				// The caller's own message is held while its delegation is paused; the messages behind it are not its concern.
				const expected =
					expectedMessageId === undefined ? undefined : pending.find((m) => m.messageId === expectedMessageId);
				if (expected && this.heldByPausedDelegation(expected))
					return { started: false, skipReason: "delegation_paused" };
				// A message filed under a paused delegation waits in place; the first message that is not held runs, so only the
				// order within one delegation is kept.
				let message: WorkerAgentMessage | undefined;
				let unavailable = false;
				let settled = false;
				for (const candidate of pending) {
					if (this.heldByPausedDelegation(candidate)) continue;
					if (this.port.options.runsControlMessage?.(candidate.messageId) === false)
						return { started: false, skipReason: "worker_agent_runs_in_parent" };
					if (this.reconcileTaskBearingTranscriptDelivery(agent, candidate)) {
						if (expectedMessageId === candidate.messageId)
							return { started: false, skipReason: "worker_control_transcript_delivery_reconciled" };
						settled = true;
						break;
					}
					const objectiveId = candidate.delegationObjectiveId;
					if (objectiveId && !goalWorkerContinuationAllowed(this.port.options, agentId, objectiveId)) {
						const objective = this.port.options.getLifecycle().getTaskRuntimeSnapshot().objectives[
							objectiveId
						]?.objective;
						if (
							objective &&
							(objective.status === "completed" || objective.status === "cancelled") &&
							mailbox.deadLetterOrdinaryTask(candidate.messageId, "leader_goal_closed")
						) {
							this.port.notifyStateChangedBestEffort();
							if (expectedMessageId === candidate.messageId)
								return { started: false, skipReason: "leader_goal_closed" };
							settled = true;
							break;
						} else {
							unavailable = true;
						}
						continue;
					}
					message = candidate;
					break;
				}
				if (settled) continue;
				if (!message)
					return {
						started: false,
						...(unavailable || retainedGoals.size > 0 ? { skipReason: "leader_goal_authority_unavailable" } : {}),
					};
				this.port.beginWorkerReplyAcknowledgement(agent, message);
				const correlated = this.port.controlMessageAttempt(agent.agentId, message);
				const result = reconcile(message, correlated);
				if (result?.skipReason?.endsWith(":goal_message_retained") && expectedMessageId !== message.messageId) {
					retainedGoals.add(message.messageId);
					continue;
				}
				if (result) return result;
				if (correlated) continue;
				const activity = this.port.activityForAgent(agent);
				if (activity !== "idle") return { started: false, skipReason: `worker_${activity}` };
				if (this.port.options.isSpecialistSettled?.(agent.agentId) === false) {
					// The pending turn stays pending: reconciliation runs again when the execution that
					// still owns this context signals its state change after disposal.
					return { started: false, skipReason: this.port.cleanupPendingSkipReason(agent.agentId) };
				}
				if (agent.status !== "registered") {
					const settled = this.settleTerminalTaskBearingMessage(
						agent,
						mailbox,
						message,
						{ started: false, skipReason: `agent_${agent.status}` },
						expectedMessageId,
					);
					if (settled) return settled;
					continue;
				}
				if (this.port.isDisposed()) return { started: false, skipReason: "worker_control_disposed" };
				const reader =
					runtimeLease ??
					runtimeGenerationAdmission(this.port.options.agentDir).tryAdmitWork({
						kind: "worker-control",
						label: agentId,
					});
				if (!reader) {
					this.waitForRuntimeGeneration(agentId);
					return { started: false, skipReason: "runtime_generation_replacement" };
				}
				try {
					reader.assertCurrent();
					const reuseSkipReason =
						this.port.options.taskStartHeadroomSkipReason?.(agent) ??
						this.port.reusableTaskAdmissionSkipReason(agent.agentId);
					if (reuseSkipReason) {
						if (message.delegationObjectiveId || !canUseUnscopedWorkerTranscript(this.port.options, agentId)) {
							if (
								message.delegationObjectiveId &&
								mailbox.deadLetterOrdinaryTask(message.messageId, reuseSkipReason)
							) {
								this.port.notifyStateChangedBestEffort();
								if (expectedMessageId === message.messageId)
									return { started: false, skipReason: `${reuseSkipReason}:goal_message_failed` };
								continue;
							}
							if (expectedMessageId === message.messageId)
								return { started: false, skipReason: `${reuseSkipReason}:goal_message_retained` };
							retainedGoals.add(message.messageId);
							continue;
						}
						const delivery = this.port.transcript.reconcileControlTranscript(agent, message, true);
						if (!delivery.delivered) return { started: false, skipReason: "worker_control_transcript_pending" };
						this.port.acknowledgeDeliveredMailboxMessage(agent.agentId, message.messageId);
						const settlement = {
							started: false,
							skipReason: `${reuseSkipReason}:transcript_fallback_delivered`,
						};
						if (expectedMessageId === message.messageId) return settlement;
						continue;
					}
					try {
						if (agent.resumeContext.sessionFile)
							this.port.transcript.open(agent, "write").enableAttemptUsageBoundaries();
						const newTask = message.task?.kind === "agent_turn" ? message.task.newTask : undefined;
						// A sender that carried a third party's words passes them on in what it sends: the message names them
						// since it was written; one written before it did is read from the worker sender's latest attempt.
						const sender =
							message.senderAgentId && message.senderAgentId !== this.port.sessionRootAddress
								? this.port.options.getLifecycle().getAgent(message.senderAgentId)
								: undefined;
						const senderOrigin =
							message.turnOrigin ?? (sender ? this.port.senderTurnOrigin(sender.agentId) : undefined);
						const prepared = this.port.options.getLifecycle().prepareAgentTurn({
							agentId: agent.agentId,
							instructions: message.content,
							controlMessageId: message.messageId,
							...(message.botPeer
								? {
										botControl: {
											botPeer: message.botPeer,
											...(message.threadId ? { threadId: message.threadId } : {}),
											...(message.expectReply ? { expectReply: true as const } : {}),
											...(message.replyToMessageId ? { replyToMessageId: message.replyToMessageId } : {}),
										},
									}
								: {}),
							...(message.receiptOrigin ? { receiptOrigin: message.receiptOrigin } : {}),
							...(senderOrigin?.thirdParty ? { turnOrigin: senderOrigin } : {}),
							...(message.ownerDirect === true ? { ownerDirect: true as const } : {}),
							// Who started the turn, and the delegation its words belong to: both are read back from the mailbox.
							...(message.senderAgentId && message.senderAgentId !== this.port.sessionRootAddress
								? { senderAgentId: message.senderAgentId }
								: {}),
							...(message.delegationObjectiveId ? { delegationObjectiveId: message.delegationObjectiveId } : {}),
							...(message.task?.kind === "agent_turn" && message.task.dependsOnTaskIds
								? { dependsOnTaskIds: message.task.dependsOnTaskIds }
								: {}),
							// The persisted declaration of new work, read back from the mailbox: the process that
							// enqueued it may be long gone, and no caller repeats it after a restart.
							...(newTask
								? {
										...(newTask.goalId ? { goalId: newTask.goalId } : {}),
										objectiveRouteOrigin: newTask.objectiveRouteOrigin,
										...(newTask.controlForkMode ? { controlForkMode: newTask.controlForkMode } : {}),
										...(newTask.knowledgeReferences
											? { knowledgeReferences: newTask.knowledgeReferences }
											: {}),
										...(newTask.subscriptions ? { subscriptions: newTask.subscriptions } : {}),
										taskContext: {
											...(newTask.requirementIds ? { requirementIds: newTask.requirementIds } : {}),
											...(newTask.acceptanceCriterionIds
												? { acceptanceCriterionIds: newTask.acceptanceCriterionIds }
												: {}),
											...(newTask.resourcePointerIds
												? { resourcePointerIds: newTask.resourcePointerIds }
												: {}),
										},
									}
								: {}),
						});
						// `created` is the ledger's own decision, not a reconstruction of it -- a replayed
						// control message (e.g. a mailbox message redelivered after a resume) returns an
						// attempt that may predate the current process, and must never be re-stamped with
						// this process's epoch.
						if (prepared.created) {
							const ownerEpoch = this.port.options.getCurrentSubmissionEpoch?.();
							if (ownerEpoch !== undefined)
								this.port.options.noteAttemptOwnerEpoch?.(prepared.attempt.attemptId, ownerEpoch);
						}
						return this.scheduleTaskBearingAttempt(prepared.record, prepared.attempt);
					} catch (error) {
						const recovered = this.port.controlMessageAttempt(agent.agentId, message);
						if (recovered) {
							const scheduled = reconcile(message, recovered);
							if (!scheduled) continue;
							return scheduled.skipReason
								? scheduled
								: {
										...scheduled,
										skipReason: "worker_task_recovered_after_prepare_interruption",
									};
						}
						return { started: false, skipReason: error instanceof Error ? error.message : String(error) };
					}
				} finally {
					if (!runtimeLease) reader.release();
				}
			}
			this.scheduleTaskBearingReconciliationContinuation(agentId);
			return { started: false, skipReason: "worker_task_reconciliation_bound_reached" };
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			try {
				this.port.options.warn?.(`Worker task-bearing mailbox reconciliation failed for ${agentId}: ${reason}`);
			} catch {
				// Diagnostics are observers; the pending mailbox remains the recovery source of truth.
			}
			return { started: false, skipReason: reason };
		} finally {
			this.port.reconcilingTaskBearingAgentIds.delete(agentId);
		}
	}

	private waitForRuntimeGeneration(agentId: string): void {
		if (this.port.isDisposed() || this.port.runtimeWaiters.has(agentId)) return;
		const admission = runtimeGenerationAdmission(this.port.options.agentDir);
		const unsubscribe = admission.subscribeAvailability(() => {
			if (admission.isReplacing || this.port.isDisposed()) return;
			unsubscribe();
			this.port.runtimeWaiters.delete(agentId);
			this.reconcileTaskBearingMailbox(agentId);
			this.port.notifyStateChangedBestEffort();
		});
		this.port.runtimeWaiters.set(agentId, unsubscribe);
	}

	private scheduleTaskBearingReconciliationContinuation(agentId: string): void {
		if (this.port.taskBearingContinuationAgentIds.has(agentId)) return;
		this.port.taskBearingContinuationAgentIds.add(agentId);
		queueMicrotask(() => {
			this.port.taskBearingContinuationAgentIds.delete(agentId);
			this.reconcileTaskBearingMailbox(agentId);
		});
	}

	reconcileTaskBearingTranscriptDelivery(target: AgentBindingContract, message: WorkerAgentMessage): boolean {
		if (!this.port.transcript.reconcileControlTranscript(target, message, false).delivered) return false;
		this.port.acknowledgeDeliveredMailboxMessage(target.agentId, message.messageId);
		return true;
	}

	private settleTerminalTaskBearingMessage(
		agent: AgentBindingContract,
		mailbox: WorkerAgentMailbox,
		message: WorkerAgentMessage,
		scheduled: TaskBearingReconciliation,
		expectedMessageId?: string,
	): TaskBearingReconciliation | undefined {
		const returnSettlement = expectedMessageId === message.messageId;
		if (scheduled.skipReason && mailbox.deadLetterOrdinaryTask(message.messageId, scheduled.skipReason)) {
			return returnSettlement ? scheduled : undefined;
		}
		const retained = mailbox.getMessage(message.messageId);
		if (!retained || retained.deliveredAt !== undefined || retained.failedAt !== undefined) {
			return returnSettlement ? scheduled : undefined;
		}
		const activity = this.port.activityForAgent(agent);
		if (activity !== "idle") {
			return { ...scheduled, skipReason: `worker_${activity}:transcript_fallback_waiting` };
		}
		if (retained.delegationObjectiveId || !canUseUnscopedWorkerTranscript(this.port.options, agent.agentId))
			return { ...scheduled, skipReason: `${scheduled.skipReason ?? "worker_task_terminal"}:goal_message_retained` };
		const delivery = this.port.transcript.reconcileControlTranscript(agent, retained, true);
		if (!delivery.delivered) return { ...scheduled, skipReason: "worker_control_transcript_pending" };
		this.port.acknowledgeDeliveredMailboxMessage(agent.agentId, retained.messageId);
		const settlement = {
			...scheduled,
			skipReason: `${scheduled.skipReason ?? "worker_task_terminal"}:transcript_fallback_delivered`,
		};
		return returnSettlement ? settlement : undefined;
	}

	private scheduleCorrelatedTaskBearingAttempt(attempt: AttemptRuntimeState): TaskBearingReconciliation {
		const record = this.port.options.getLifecycle().getRecord(attempt.taskId);
		if (!record) return { started: false, skipReason: "orchestration_projection_missing" };
		if (attempt.status === "queued") return this.scheduleTaskBearingAttempt(record, attempt);
		if (isInFlightAttemptStatus(attempt.status)) {
			return { started: true, record };
		}
		return { started: false, record, skipReason: `worker_task_terminal_${attempt.status}` };
	}

	private scheduleTaskBearingAttempt(record: LaneRecord, attempt: AttemptRuntimeState): TaskBearingReconciliation {
		try {
			this.port.options.scheduler.enqueue(record, this.port.options.recoveredRequest(attempt));
		} catch (error) {
			return {
				started: false,
				record,
				skipReason: error instanceof Error ? error.message : String(error),
			};
		}
		try {
			this.port.options.scheduler.drain();
			return { started: true, record };
		} catch (error) {
			return {
				started: true,
				record,
				skipReason: `worker_task_recovery_pending:${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	/** Whether a message is held: filed under a delegation that is paused, so it runs only once that delegation resumes. */
	private heldByPausedDelegation(message: WorkerAgentMessage): boolean {
		if (message.delegationObjectiveId === undefined) return false;
		const objective = this.port.options.getLifecycle().getTaskRuntimeSnapshot().objectives[
			message.delegationObjectiveId
		];
		return objectiveIsPaused(objective?.objective);
	}
}
