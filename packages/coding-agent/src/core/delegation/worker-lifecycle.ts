import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { WorkerClaim } from "../../kernel/autonomy-contracts.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import {
	currentStorageRecord,
	sessionWorkerStorage,
	workerConversationMetadataFile,
	workerTranscriptLocation,
} from "../../kernel/session/worker-storage-identity.ts";
import { isActiveLaneStatus, type LaneRecord } from "../autonomy/lane-tracker.ts";
import { laneSubtreeId } from "../fleet/fleet-types.ts";
import type { GoalState } from "../goals/goal-state.ts";
import { sameAgentResumeIdentity } from "../orchestration/agent-resume.ts";
import { type AgentTurnBasis, agentTurnBasis, agentTurnDispatch } from "../orchestration/agent-turn-basis.ts";
import { latestAgentAttemptByDurableOrder, selectedTaskAttempt } from "../orchestration/attempt-ordering.ts";
import type {
	AgentBindingContract,
	AgentResumeContext,
	AttemptRetryState,
	AttemptUsageSnapshot,
	ExecutionGrant,
	ManagedLanePlacement,
	OrchestrationDispatchRequest,
	OrchestrationModelBinding,
	WorkerCheckpointInput,
	WorkerExecutionContract,
	WorkerResultContract,
	WorkerRole,
} from "../orchestration/contracts.ts";
import {
	assertManagedDelegationObjective,
	type DelegationLedgerOptions,
	DelegationOrchestrationLedger,
	isLeaderDelegationObjectiveId,
	type PrepareAgentTurnInput,
	type PrepareDelegationInput,
	type PrepareManagedDelegationInput,
	type StartedDelegationAttempt,
} from "../orchestration/delegation-ledger.ts";
import type { ModelTransferRecord } from "../orchestration/model-transfer.ts";
import { sessionRetentionArchives } from "../orchestration/retention-archive.ts";
import { reviewEvidenceVerdict } from "../orchestration/review-verdict.ts";
import type {
	AttemptDispatchReadiness,
	AttemptRuntimeState,
	TaskRuntimeProjection,
} from "../orchestration/task-runtime.ts";
import {
	ACTIVE_WORKER_ATTEMPT_STATUSES,
	attemptAwaitsDispatch,
	isLeasedOrRunningAttemptStatus,
	NONTERMINAL_WORKER_ATTEMPT_STATUSES,
} from "../orchestration/task-runtime-state.ts";
import {
	attemptVerification,
	currentTaskTerminalOverride,
	verificationSubjectAttempt,
} from "../orchestration/verification-identity.ts";
import { type VerifierVerdict, verdictReasonCode } from "../orchestration/verification-verdict.ts";
import { verifierWorkerExecutionContract } from "../orchestration/worker-execution-contract.ts";
import { generatedWorkerLaneId, generatedWorkerLaneNumber } from "../orchestration/worker-lane-id.ts";
import { workerTerminalNotificationId } from "../orchestration/worker-terminal-notification.ts";
import { placedJobRef } from "../remote/job-protocol.ts";
import { boundedRedactedDiagnosticText } from "../security/secret-text.ts";
import { type OrchestrationHome, orchestrationEventStoreDir } from "../storage/agent-paths.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import {
	attemptAwaitsVerification,
	isManagedWorkerAttempt,
	managedLaneId,
	projectWorkerAttemptLaneRecord,
	projectWorkerLaneRecord,
	projectWorkerLaneRecords,
	selectedManagedWorkerAttempt,
	selectedWorkerLaneAttempts,
} from "./worker-lane-projection.ts";
import { WorkerOutcomeRecorder } from "./worker-outcome-recorder.ts";
import { isLocalProcessAlive, isLocalWorkerProcessOwnerProvenDead } from "./worker-process-owner.ts";
import type { WorkerUsageAccountingStoragePort } from "./worker-usage-accounting.ts";

/** A lane's place in the fleet: the flow it is queued and charged in, and whether its grant holds write paths. */
export interface WorkerLaneFlow {
	readonly laneId: string;
	readonly objectiveId: string;
	/** The parent agent the lane serves; empty for the session root. */
	readonly subtreeId: string;
	readonly writes: boolean;
}

function laneFlow(laneId: string, objectiveId: string, attempt: AttemptRuntimeState): WorkerLaneFlow {
	return {
		laneId,
		objectiveId,
		subtreeId: laneSubtreeId(attempt.dispatch.parentAgentId),
		writes: (attempt.dispatch.executionContract?.worker.authority.writePaths.length ?? 0) > 0,
	};
}

export type PendingVerificationRecovery =
	| {
			action: "dispatch";
			subjectTaskId: string;
			subjectAttemptId: string;
			implementationProfileId: string;
			summary: string;
			artifactUris: readonly string[];
			verifierExecutionContract?: WorkerExecutionContract;
	  }
	| {
			action: "reconcile";
			subjectTaskId: string;
			subjectAttemptId: string;
			verifierTaskId: string;
			verifierAttemptId: string;
			verdict: "accepted" | "rejected" | "inconclusive";
			reasonCode: string;
	  };

/**
 * Sole owner of in-process worker lifecycle state. LaneRecord is a compatibility/UI projection;
 * all transitions are committed through DurableTaskRuntime before the projection is returned.
 */
/**
 * A managed lifetime report that cannot be attributed to a generation. It is a statement about the
 * REPORT, distinct from any durable runtime or store failure, so a caller can drop invalid input
 * without ever swallowing a persistence error and permanently acknowledging an unwritten closure.
 */
export class ManagedLaneLifetimeInputError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ManagedLaneLifetimeInputError";
	}
}

/** A managed lane's durable attempt as a placement reads it back: its ids, turn, dispatch authorization and whether it has ended. */
export interface ManagedLaneBinding {
	readonly attemptId: string;
	/** The task the attempt runs as: the lane's id and its dispatch turn. */
	readonly taskId: string;
	readonly dispatchSequence: number;
	readonly authorizationId: string | undefined;
	/**
	 * The placed job's placement key the lane was dispatched with. Absent on a lane an earlier build wrote (it names no plan) and on every
	 * lane that is not a placed job's.
	 */
	readonly placement?: ManagedLanePlacement;
	readonly ended: boolean;
}

export class WorkerLifecycle {
	readonly ledger: DelegationOrchestrationLedger;
	private readonly orchestrationHome: OrchestrationHome;
	private readonly sessionId: string;
	private readonly outcomes: WorkerOutcomeRecorder;
	private nextLaneNumber: number;
	private readonly isProcessAlive: (pid: number) => boolean;

	constructor(options: DelegationLedgerOptions & { isProcessAlive?: (pid: number) => boolean }) {
		this.orchestrationHome = options.orchestrationHome;
		this.sessionId = options.sessionId;
		this.ledger = new DelegationOrchestrationLedger(options);
		this.outcomes = new WorkerOutcomeRecorder({
			runtime: this.ledger.runtime,
			orchestrationHome: options.orchestrationHome,
			sessionId: options.sessionId,
			...(options.now ? { now: options.now } : {}),
		});
		this.isProcessAlive = options.isProcessAlive ?? isLocalProcessAlive;
		const snapshot = this.ledger.runtime.getSnapshot();
		const highest = [...Object.keys(snapshot.tasks), ...Object.keys(snapshot.agents)].reduce(
			(current, id) => Math.max(current, generatedWorkerLaneNumber(id) ?? 0),
			0,
		);
		this.nextLaneNumber = highest + 1;
	}

	prepare(
		input: Omit<PrepareDelegationInput, "laneId">,
		laneId?: string,
	): {
		record: LaneRecord;
		attempt: AttemptRuntimeState;
	} {
		let selectedLaneId = laneId ?? input.modelTransfer?.taskId;
		if (!selectedLaneId) {
			selectedLaneId = this.getNextAvailableLaneIdCandidate();
		}
		const attempt = this.ledger.prepare({ ...input, laneId: selectedLaneId });
		const generatedNumber = generatedWorkerLaneNumber(selectedLaneId);
		if (generatedNumber) {
			this.nextLaneNumber = Math.max(this.nextLaneNumber, generatedNumber + 1);
		}
		const record = this.getRecord(selectedLaneId);
		if (!record) throw new Error(`Durable worker '${selectedLaneId}' was not projected after enqueue.`);
		return { record, attempt };
	}

	/** Return the next generated lane id without reserving it or changing lifecycle state. */
	getNextAvailableLaneIdCandidate(): string {
		const snapshot = this.ledger.runtime.getSnapshot();
		let candidateNumber = this.nextLaneNumber;
		while (
			snapshot.tasks[generatedWorkerLaneId(candidateNumber)] ||
			snapshot.agents[generatedWorkerLaneId(candidateNumber)] ||
			this.hasRetainedWorkerConversation(generatedWorkerLaneId(candidateNumber))
		) {
			candidateNumber += 1;
		}
		return generatedWorkerLaneId(candidateNumber);
	}

	private hasRetainedWorkerConversation(laneId: string): boolean {
		const { sessionFile } = workerTranscriptLocation(this.orchestrationHome, {
			parentSessionId: this.sessionId,
			logicalAgentId: laneId,
		});
		return existsSync(sessionFile) || existsSync(workerConversationMetadataFile(sessionFile));
	}

	/** Queue the next distinct task/attempt for an idle logical agent. */
	prepareAgentTurn(input: PrepareAgentTurnInput): {
		record: LaneRecord;
		attempt: AttemptRuntimeState;
		/** True only when this call minted a genuinely new durable attempt -- false when a replayed
		 * `controlMessageId` handed back an attempt that already existed (possibly from a prior
		 * process, before a resume). Computed by the ledger at its own decision point; see
		 * `DelegationOrchestrationLedger.prepareAgentTurn`'s doc comment on that return. */
		created: boolean;
	} {
		const { attempt, created } = this.ledger.prepareAgentTurn(input);
		const record = this.getRecord(attempt.taskId);
		if (!record) throw new Error(`Logical worker '${input.agentId}' turn was not projected after enqueue.`);
		return { record, attempt, created };
	}

	ensureAgent(input: {
		agentId: string;
		contextOrigin?: AgentBindingContract["contextOrigin"];
		parentAgentId?: string;
		role: WorkerRole;
		resumeContext: AgentResumeContext;
	}): AgentBindingContract {
		const agentId = input.agentId.trim();
		const existing = this.ledger.runtime.getSnapshot().agents[agentId];
		if (!existing) return this.ledger.runtime.registerAgent(input);
		if (
			existing.role !== input.role ||
			!isDeepStrictEqual(existing.contextOrigin, input.contextOrigin) ||
			existing.parentAgentId !== input.parentAgentId ||
			!sameAgentResumeIdentity(existing.resumeContext, input.resumeContext)
		) {
			throw new Error(`Agent '${agentId}' was re-registered with conflicting identity.`);
		}
		return existing;
	}

	/** Retire one idle logical worker while retaining its durable binding and transcript identity. */
	retireAgent(agentId: string): AgentBindingContract {
		return this.ledger.runtime.retireAgent(agentId);
	}

	/**
	 * Statuses of bindings in this session that own `resumeContext`, folding committed retention archives when a retired
	 * binding has been pruned from the hot projection.
	 */
	getProjectOwnerBindingStatuses(resumeContext: {
		readonly sessionId?: string;
		readonly sessionFile?: string;
	}): readonly AgentBindingContract["status"][] {
		const snapshot = this.ledger.runtime.getSnapshot();
		const live = Object.values(snapshot.agents)
			.filter(
				(agent) =>
					agent.resumeContext.sessionId === resumeContext.sessionId &&
					agent.resumeContext.sessionFile === resumeContext.sessionFile,
			)
			.map((agent) => agent.status);
		if (live.length > 0 || !snapshot.retentionArchiveIds?.length) return live;
		const eventRoot = orchestrationEventStoreDir(this.orchestrationHome, this.sessionId);
		const archived: AgentBindingContract["status"][] = [];
		// Read with the paths the bundle holds now, as the store reads its own records.
		const storage = sessionWorkerStorage(this.orchestrationHome, this.sessionId);
		for (const archive of sessionRetentionArchives(eventRoot, this.sessionId, snapshot.retentionArchiveIds)) {
			for (const entry of Object.values(currentStorageRecord(storage, archive.records.agents) ?? {})) {
				if (!isPlainRecord(entry) || !isPlainRecord(entry.resumeContext) || typeof entry.status !== "string") {
					throw new Error("Archived agent binding is malformed.");
				}
				if (
					entry.resumeContext.sessionId === resumeContext.sessionId &&
					entry.resumeContext.sessionFile === resumeContext.sessionFile
				) {
					archived.push(entry.status as AgentBindingContract["status"]);
				}
			}
		}
		return archived;
	}

	prepareManaged(
		input: PrepareManagedDelegationInput & {
			leaseTtlMs: number;
			compileGrant(target: { objectiveId: string; taskId: string; attemptId: string }): ExecutionGrant;
		},
		/** Admit actual preparation only; an exact started/terminal replay has no new runtime work. */
		beforePreparation?: () => Pick<PrepareManagedDelegationInput, "goal">,
	): {
		record: LaneRecord;
		attempt: AttemptRuntimeState;
		handle: StartedDelegationAttempt;
		created: boolean;
	} {
		const before = selectedManagedWorkerAttempt(this.ledger.runtime.getSnapshot(), input.laneId);
		if (before?.dispatch.dispatchSequence === input.dispatchSequence) {
			const objectiveId = this.ledger.runtime.getSnapshot().tasks[before.taskId]?.task.objectiveId;
			if (
				(input.delegationObjectiveId !== undefined ||
					(objectiveId !== undefined && isLeaderDelegationObjectiveId(objectiveId))) &&
				objectiveId !== input.delegationObjectiveId
			)
				throw new Error(`Managed worker '${input.laneId}' replay names another delegation objective.`);
			// The placement key is not compared: a placed job's key is hashed into its job id, so a replay of that job carries the same
			// key, and a lane an earlier build wrote has none. The replay keeps the key the lane was first dispatched with.
			if (
				before.dispatch.provider !== "legacy" &&
				(before.dispatch.instructions !== input.instructions ||
					before.dispatch.profileId !== input.profileId ||
					before.dispatch.provider !== input.provider ||
					before.dispatch.worktreeLaneKey !== input.worktreeLaneKey ||
					before.dispatch.authorizationId !== input.authorizationId ||
					!isDeepStrictEqual(before.dispatch.knowledgeReferences ?? [], input.knowledgeReferences ?? []))
			) {
				throw new Error(
					`Managed worker '${input.laneId}' turn ${input.dispatchSequence} was re-reported with conflicting dispatch data.`,
				);
			}
			if (before.status === "queued") {
				beforePreparation?.();
				assertManagedDelegationObjective(this.ledger.runtime.getSnapshot(), input.delegationObjectiveId);
				const handle = this.startPreparedManagedAttempt(before, input.leaseTtlMs, input.compileGrant);
				const record = this.getManagedRecord(input.laneId);
				if (!record) throw new Error(`Managed worker '${input.laneId}' was not projected.`);
				return {
					record,
					attempt: this.ledger.runtime.getSnapshot().attempts[before.attemptId]!,
					handle,
					created: true,
				};
			}
			const record = this.getManagedRecord(input.laneId);
			if (!record) throw new Error(`Managed worker '${input.laneId}' was not projected.`);
			if (!before.lease) throw new Error(`Managed worker '${input.laneId}' has no durable lease.`);
			return {
				record,
				attempt: before,
				handle: this.startedHandle(before),
				created: false,
			};
		}
		if (before && ACTIVE_WORKER_ATTEMPT_STATUSES.has(before.status)) {
			throw new Error(
				`Managed worker '${input.laneId}' cannot dispatch turn ${input.dispatchSequence} while turn ${before.dispatch.dispatchSequence ?? 1} is active.`,
			);
		}
		const admitted = beforePreparation?.();
		const attempt = this.ledger.prepareManaged({ ...input, ...admitted });
		const handle = this.startPreparedManagedAttempt(attempt, input.leaseTtlMs, input.compileGrant);
		const record = this.getManagedRecord(input.laneId);
		if (!record) throw new Error(`Managed worker '${input.laneId}' was not projected after dispatch.`);
		return { record, attempt: this.ledger.runtime.getSnapshot().attempts[attempt.attemptId]!, handle, created: true };
	}

	/**
	 * Record that the external process behind a managed lane closed. This is a statement about the
	 * process, never about its work: the turn that already reached terminal keeps its result, usage
	 * and accounting, and only the binding's retained/retired lifetime changes. A closure reported
	 * against a superseded dispatch generation is rejected instead of retiring the current one.
	 */
	retireManaged(laneId: string, dispatchSequence?: number): LaneRecord | undefined {
		const attempt = selectedManagedWorkerAttempt(this.ledger.runtime.getSnapshot(), laneId);
		// A closure observed before any turn was ever admitted has no durable generation to attach to.
		// The lane genuinely holds nothing, so this is settled, not pending: reporting it again would
		// retry forever against work that does not exist.
		if (!attempt) return undefined;
		// An unversioned closure names no generation. Substituting the current one would make a
		// statement about a turn the producer never observed -- exactly the ownership inference the
		// generation fence exists to prevent -- so it is refused, not applied.
		if (dispatchSequence === undefined) {
			throw new ManagedLaneLifetimeInputError(
				`Managed worker '${laneId}' closure named no dispatch generation while turn ${attempt.dispatch.dispatchSequence ?? 1} is admitted.`,
			);
		}
		this.ledger.runtime.recordManagedLifetime(attempt.attemptId, {
			logicalLaneId: laneId,
			dispatchSequence,
			lifetime: "retired",
		});
		return this.getManagedRecord(laneId);
	}

	synchronizeGoalState(goal: GoalState): LaneRecord[] {
		const before = new Map(this.getRecords().map((record) => [record.laneId, record.status]));
		this.ledger.synchronizeGoalState(goal);
		return this.getRecords().filter(
			(record) => isActiveLaneStatus(before.get(record.laneId)) && !isActiveLaneStatus(record.status),
		);
	}

	start(laneId: string, leaseTtlMs: number): StartedDelegationAttempt {
		const attempt = this.requireActiveAttempt(laneId);
		return this.ledger.start(attempt.attemptId, leaseTtlMs);
	}

	startAgent(laneId: string, agentId: string, leaseTtlMs: number, ownerId = agentId): StartedDelegationAttempt {
		const attempt = this.requireActiveAttempt(laneId);
		return this.ledger.start(attempt.attemptId, leaseTtlMs, ownerId, agentId);
	}

	/** The attempt runs on a model other than its contract's first binding (a quota failover). */
	recordRunningModel(laneId: string, model: OrchestrationModelBinding): void {
		const attempt = this.requireActiveAttempt(laneId);
		if (!attempt.lease) throw new Error(`Durable worker '${laneId}' has no live lease.`);
		this.ledger.runtime.recordAttemptRunningModel(
			attempt.attemptId,
			attempt.lease.leaseId,
			attempt.lease.fencingToken,
			model,
		);
	}

	renewLease(laneId: string, leaseTtlMs: number) {
		const attempt = this.requireActiveAttempt(laneId);
		if (!attempt.lease) throw new Error(`Durable worker '${laneId}' has no live lease.`);
		return this.ledger.runtime.renewAttemptLease(
			attempt.attemptId,
			attempt.lease.leaseId,
			attempt.lease.fencingToken,
			leaseTtlMs,
		);
	}

	checkpoint(
		handle: Pick<StartedDelegationAttempt, "attemptId" | "leaseId" | "fencingToken">,
		input: WorkerCheckpointInput,
	) {
		// Preserve the caller's execution generation. Resolving the lane's current lease here
		// would let a callback from before suspension checkpoint under a resumed worker's fence.
		return this.ledger.runtime.checkpointAttempt({
			attemptId: handle.attemptId,
			leaseId: handle.leaseId,
			fencingToken: handle.fencingToken,
			summary: input.summary,
			artifactIds: input.artifactIds,
			evidenceIds: input.evidenceIds,
			usage: input.usage,
		});
	}

	/** Admit one accounting generation while live; its receipt port survives execution fencing. */
	beginUsageAccounting(
		handle: Pick<StartedDelegationAttempt, "attemptId" | "leaseId" | "fencingToken">,
		recoveryBaseline: AttemptUsageSnapshot,
	): WorkerUsageAccountingStoragePort {
		const identity = { attemptId: handle.attemptId, leaseId: handle.leaseId, fencingToken: handle.fencingToken };
		const runtime = this.ledger.runtime;
		const existing = runtime.getSnapshot().attempts[identity.attemptId]?.usageAccounting;
		const attempt = runtime.getSnapshot().attempts[identity.attemptId];
		const freshLinked =
			!existing &&
			identity.fencingToken === 1 &&
			placedJobRef(attempt?.dispatch.turnOrigin) !== undefined &&
			recoveryBaseline.costUsd === 0 &&
			recoveryBaseline.totalTokens === 0 &&
			recoveryBaseline.toolCalls === 0;
		const baseline = runtime.beginAttemptUsage(
			identity,
			existing
				? undefined
				: freshLinked
					? { ...recoveryBaseline, providerRequestsOpened: 0, providerRequestsClosed: 0 }
					: recoveryBaseline,
		);
		return {
			identity: Object.freeze({ leaseId: identity.leaseId, fencingToken: identity.fencingToken }),
			baseline,
			record: (usage, lockOptions, options) => {
				runtime.recordAttemptUsage(identity, usage, lockOptions, options);
			},
			read: (lockOptions) => {
				const accounting = runtime.getSnapshot(lockOptions).attempts[identity.attemptId]?.usageAccounting;
				const generation = accounting?.generations[identity.leaseId];
				if (!accounting || !generation || generation.fencingToken !== identity.fencingToken) {
					throw new Error("Worker usage accounting lost its registered generation.");
				}
				return accounting;
			},
		};
	}

	/**
	 * Suspend only attempts whose exact controller owner is known (explicit shutdown) or whose
	 * recorded local owner PID is proven gone (recovery). A live/unknown owner is never stolen.
	 */
	suspendBoundInProcessAttemptsForRestart(ownerId?: string): string[] {
		const suspended: string[] = [];
		for (const attempt of Object.values(this.ledger.runtime.getSnapshot().attempts)) {
			if (
				!isLeasedOrRunningAttemptStatus(attempt.status) ||
				!attempt.agentId ||
				attempt.dispatch.executionKind === "managed-process" ||
				!attempt.lease
			) {
				continue;
			}
			const ownsAttempt =
				ownerId !== undefined
					? attempt.lease.ownerId === ownerId
					: isLocalWorkerProcessOwnerProvenDead(attempt.lease.ownerId, this.isProcessAlive);
			if (!ownsAttempt) continue;
			this.suspendBoundAttempt({
				laneId: attempt.taskId,
				ownerId: attempt.lease.ownerId,
				leaseId: attempt.lease.leaseId,
				fencingToken: attempt.lease.fencingToken,
				reasonCode:
					ownerId === undefined ? "agent_process_recovered_after_owner_exit" : "agent_process_interrupted",
			});
			suspended.push(attempt.attemptId);
		}
		return suspended;
	}

	/**
	 * Applies an explicitly authorized restart suspension. The caller must identify both the logical
	 * lane and the current lease fence; process liveness policy is intentionally kept by this class.
	 */
	suspendBoundAttempt(args: {
		laneId: string;
		ownerId: string;
		leaseId: string;
		fencingToken: number;
		reasonCode: string;
		retry?: AttemptRetryState;
	}): void {
		const attempt = this.getActiveAttempt(args.laneId);
		if (!attempt?.agentId || !attempt.lease) {
			throw new Error(`Durable worker '${args.laneId}' has no live agent-bound attempt for suspension.`);
		}
		this.ledger.runtime.suspendBoundAttempt({
			attemptId: attempt.attemptId,
			ownerId: args.ownerId,
			leaseId: args.leaseId,
			fencingToken: args.fencingToken,
			reasonCode: args.reasonCode,
			...(args.retry ? { retry: args.retry } : {}),
		});
	}

	resumeAgent(laneId: string, agentId: string, leaseTtlMs: number, ownerId = agentId): StartedDelegationAttempt {
		const attempt = this.getActiveAttempt(laneId);
		if (!attempt) throw new Error(`Durable worker '${laneId}' has no resumable attempt.`);
		this.ledger.runtime.assertAttemptReadyForResume(attempt.attemptId);
		this.ledger.runtime.requestAgentResume(agentId, attempt.attemptId);
		const lease = this.ledger.runtime.resumeAttempt(attempt.attemptId, agentId, leaseTtlMs, ownerId);
		return this.startedHandle(this.ledger.runtime.startAttempt(attempt.attemptId, lease.leaseId, lease.fencingToken));
	}

	suspendAgent(
		laneId: string,
		agentId: string,
		ownerId: string,
		reasonCode = "agent_interrupted",
		retry?: AttemptRetryState,
	): void {
		const attempt = this.getActiveAttempt(laneId);
		if (!attempt || attempt.agentId !== agentId || !attempt.lease) {
			throw new Error(`Logical worker '${agentId}' has no live attempt for interruption.`);
		}
		this.suspendBoundAttempt({
			laneId,
			ownerId,
			leaseId: attempt.lease.leaseId,
			fencingToken: attempt.lease.fencingToken,
			reasonCode,
			...(retry ? { retry } : {}),
		});
	}

	scheduleAgentRetry(args: {
		laneId: string;
		agentId: string;
		ownerId: string;
		reasonCode: string;
		retry: AttemptRetryState;
	}): AttemptRuntimeState {
		this.suspendAgent(args.laneId, args.agentId, args.ownerId, args.reasonCode, args.retry);
		harnessLog.warn("workers", "a worker attempt was suspended for retry", {
			laneId: args.laneId,
			agentId: args.agentId,
			reasonCode: args.reasonCode,
		});
		const attempt = this.getActiveAttempt(args.laneId);
		if (!attempt) throw new Error(`Durable worker '${args.laneId}' disappeared after retry suspension.`);
		return attempt;
	}

	bindGrant(attemptId: string, grant: ExecutionGrant): void {
		this.ledger.runtime.bindAttemptGrant(attemptId, grant);
	}

	/** The session is closing: what its lifecycles share for the session (the outcome observer) is released. */
	closeSession(): void {
		this.outcomes.releaseObserver();
	}

	/** `claim` is the host-normalized claim the result was built from; the outcome reads its host verdict and findings. */
	finish(result: WorkerResultContract, options: { notify?: boolean; claim?: WorkerClaim } = {}): LaneRecord {
		this.ledger.runtime.finishAttempt(result);
		this.outcomes.record(result.attemptId, options.claim);
		const record = this.getRecord(result.taskId);
		if (!record) throw new Error(`Durable worker '${result.taskId}' was not projected after completion.`);
		if (options.notify !== false) this.enqueueTerminalNotification(record);
		return record;
	}

	reconcileVerification(args: {
		subjectTaskId: string;
		subjectAttemptId?: string;
		verifierTaskId: string;
		verifierAttemptId: string;
		verdict: "accepted" | "rejected" | "inconclusive";
		reasonCode: string;
	}): LaneRecord {
		const snapshot = this.ledger.runtime.getSnapshot();
		const verifier = snapshot.tasks[args.verifierTaskId]?.task;
		const subjectAttemptId =
			args.subjectAttemptId ?? (verifier ? verificationSubjectAttempt(snapshot, verifier)?.attemptId : undefined);
		if (!subjectAttemptId) throw new Error(`Verifier '${args.verifierTaskId}' has no unambiguous subject attempt.`);
		this.ledger.runtime.finishVerification({
			taskId: args.subjectTaskId,
			subjectAttemptId,
			verifierTaskId: args.verifierTaskId,
			verifierAttemptId: args.verifierAttemptId,
			verdict: args.verdict,
			reasonCode: args.reasonCode,
		});
		this.outcomes.record(subjectAttemptId);
		const settled = this.ledger.runtime.getSnapshot();
		const subject = projectWorkerAttemptLaneRecord(settled, subjectAttemptId);
		if (!subject) throw new Error(`Verified worker attempt '${subjectAttemptId}' was not projected.`);
		this.enqueueAttemptTerminalNotificationFrom(settled, settled.attempts[subjectAttemptId]!, subject);
		return subject;
	}

	/** A failed executor can cancel only its original selected attempt and execution generation. */
	cancelFailedExecution(
		handle: Pick<StartedDelegationAttempt, "attemptId" | "taskId" | "leaseId" | "fencingToken">,
		reasonCode: string,
		reasonDetail: string,
	): LaneRecord | undefined {
		const snapshot = this.ledger.runtime.getSnapshot();
		const attempt = selectedTaskAttempt(snapshot, handle.taskId);
		if (
			attempt?.attemptId !== handle.attemptId ||
			!NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(attempt.status) ||
			attempt.status === "suspended" ||
			attempt.lease?.leaseId !== handle.leaseId ||
			attempt.lease.fencingToken !== handle.fencingToken
		)
			return undefined;
		this.ledger.runtime.cancelAttempt(
			handle.attemptId,
			reasonCode,
			{
				expectedLastOrdinal: snapshot.lastOrdinal,
				leaseId: handle.leaseId,
				fencingToken: handle.fencingToken,
			},
			reasonDetail,
		);
		this.outcomes.record(handle.attemptId);
		return this.getAttemptTerminalNotification(handle.attemptId)?.record;
	}

	cancel(
		laneId: string,
		reasonCode: string,
		reasonDetail?: string,
		transfer?: ModelTransferRecord,
	): LaneRecord | undefined {
		const attempt = this.getActiveAttempt(laneId);
		if (transfer && attempt?.attemptId !== transfer.sourceAttemptId)
			throw new Error("The model transfer source changed.");
		if (!attempt) return this.getRecord(laneId);
		const wasOpen = NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(attempt.status);
		this.ledger.cancel(attempt.attemptId, reasonCode, reasonDetail, transfer?.commandId);
		if (wasOpen) this.outcomes.record(attempt.attemptId);
		const record = this.getRecord(laneId);
		if (record) this.enqueueTerminalNotification(record);
		return record;
	}

	/**
	 * Cancel scheduler-owned work only while the exact attempt remains unleased. The runtime's ordinal
	 * fence carries that observation through the append lock, so a competing start wins without being
	 * cancelled by this stale owner. Unrelated durable writes remain retryable errors.
	 */
	cancelUnleased(
		laneId: string,
		reasonCode: string,
		expectedAttemptId?: string,
		reasonDetail?: string,
	): { cancelled: boolean; record: LaneRecord | undefined } {
		const snapshot = this.ledger.runtime.getSnapshot();
		const attempt = selectedTaskAttempt(snapshot, laneId);
		const record = attempt && projectWorkerAttemptLaneRecord(snapshot, attempt.attemptId);
		const expectedAttempt = expectedAttemptId === undefined || attempt?.attemptId === expectedAttemptId;
		const detail = reasonDetail ? boundedRedactedDiagnosticText(reasonDetail) : undefined;
		if (
			attempt?.status === "cancelled" &&
			expectedAttempt &&
			attempt.reasonCode === reasonCode.trim() &&
			attempt.reasonDetail === detail
		) {
			if (record) this.enqueueTerminalNotification(record);
			return { cancelled: true, record };
		}
		if (!attempt || !expectedAttempt || attempt.lease || !attemptAwaitsDispatch(attempt)) {
			return { cancelled: false, record };
		}
		try {
			this.ledger.runtime.cancelAttempt(
				attempt.attemptId,
				reasonCode,
				{ expectedLastOrdinal: snapshot.lastOrdinal, unleasedOnly: true },
				detail,
			);
		} catch (error) {
			let currentSnapshot: TaskRuntimeProjection;
			try {
				currentSnapshot = this.ledger.runtime.getSnapshot();
			} catch {
				throw error;
			}
			const current = selectedTaskAttempt(currentSnapshot, laneId);
			const stillOwned =
				current?.attemptId === attempt.attemptId && !current.lease && attemptAwaitsDispatch(current);
			if (stillOwned) throw error;
			return {
				cancelled: false,
				record: current && projectWorkerAttemptLaneRecord(currentSnapshot, current.attemptId),
			};
		}
		this.outcomes.record(attempt.attemptId);
		const terminal = this.getRecord(laneId);
		if (terminal) this.enqueueTerminalNotification(terminal);
		return { cancelled: true, record: terminal };
	}

	recoverQueued(): Array<{
		record: LaneRecord;
		attempt: AttemptRuntimeState;
		verificationOfTaskId?: string;
	}> {
		return this.ledger
			.recoverQueuedDispatches((ownerId) => isLocalWorkerProcessOwnerProvenDead(ownerId, this.isProcessAlive))
			.flatMap((attempt) => {
				if (isManagedWorkerAttempt(attempt)) return [];
				const record = this.getRecord(attempt.taskId);
				const task = this.ledger.runtime.getSnapshot().tasks[attempt.taskId]?.task;
				return record
					? [
							{
								record,
								attempt,
								...(task?.verificationOfTaskId ? { verificationOfTaskId: task.verificationOfTaskId } : {}),
							},
						]
					: [];
			});
	}

	/** Close crash windows between implementation completion, verifier dispatch, and reconciliation. */
	getPendingVerificationRecoveries(): PendingVerificationRecovery[] {
		const snapshot = this.ledger.runtime.getSnapshot();
		const verifiers = new Map<string, TaskRuntimeProjection["tasks"][string]>();
		for (const candidate of Object.values(snapshot.tasks)) {
			const subject = verificationSubjectAttempt(snapshot, candidate.task);
			if (subject) verifiers.set(subject.attemptId, candidate);
		}
		return Object.values(snapshot.attempts).flatMap<PendingVerificationRecovery>((implementationAttempt) => {
			const subject = snapshot.tasks[implementationAttempt.taskId];
			if (
				!subject ||
				implementationAttempt.result?.nextAction !== "independent_verification_required" ||
				attemptVerification(snapshot, implementationAttempt)
			)
				return [];
			const verifier = verifiers.get(implementationAttempt.attemptId);
			if (!verifier) {
				if (currentTaskTerminalOverride(snapshot, implementationAttempt)) return [];
				if (selectedTaskAttempt(snapshot, subject.task.taskId)?.attemptId !== implementationAttempt.attemptId)
					return [];
				const verifierExecutionContract = implementationAttempt.dispatch.executionContract
					? verifierWorkerExecutionContract(implementationAttempt.dispatch.executionContract)
					: undefined;
				return [
					{
						action: "dispatch" as const,
						subjectTaskId: subject.task.taskId,
						subjectAttemptId: implementationAttempt.attemptId,
						implementationProfileId: implementationAttempt.dispatch.profileId,
						summary: implementationAttempt.result.summary,
						artifactUris: implementationAttempt.result.artifacts.map((artifact) => artifact.uri),
						...(verifierExecutionContract ? { verifierExecutionContract } : {}),
					},
				];
			}
			const verifierAttempt = selectedTaskAttempt(snapshot, verifier.task.taskId);
			if (!verifierAttempt || NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(verifierAttempt.status)) return [];
			const verdict: VerifierVerdict = reviewEvidenceVerdict(verifierAttempt, {
				taskId: subject.task.taskId,
				...(verifier.task.verificationOfAttemptId ? { attemptId: implementationAttempt.attemptId } : {}),
			}) ?? {
				kind: "inconclusive",
				cause: verifierAttempt.reasonCode ?? verifierAttempt.result?.reasonCode ?? "interrupted",
			};
			return [
				{
					action: "reconcile" as const,
					subjectTaskId: subject.task.taskId,
					subjectAttemptId: implementationAttempt.attemptId,
					verifierTaskId: verifier.task.taskId,
					verifierAttemptId: verifierAttempt.attemptId,
					verdict: verdict.kind,
					reasonCode: verdictReasonCode(verdict),
				},
			];
		});
	}

	getTask(taskId: string): TaskRuntimeProjection["tasks"][string] | undefined {
		return this.ledger.runtime.getSnapshot().tasks[taskId];
	}

	getAgent(agentId: string): AgentBindingContract | undefined {
		return this.ledger.runtime.getSnapshot().agents[agentId];
	}

	getLatestAgentAttempt(agentId: string): AttemptRuntimeState | undefined {
		return latestAgentAttemptByDurableOrder(this.ledger.runtime.getSnapshot(), agentId);
	}

	/** The dispatch an agent's next turn is built from, live or carried past retention (agent-turn-basis.ts). */
	getAgentTurnDispatch(agentId: string): OrchestrationDispatchRequest | undefined {
		return agentTurnDispatch(this.ledger.runtime.getSnapshot(), agentId);
	}

	/** The turn an agent's next turn is built from, live or carried past retention (agent-turn-basis.ts). */
	getAgentTurnBasis(agentId: string): AgentTurnBasis | undefined {
		return agentTurnBasis(this.ledger.runtime.getSnapshot(), agentId);
	}

	/** The outcome recorder's members the outcome follow-up uses: recording an outcome and installing the ladder context. */
	outcomeRecorder(): Pick<WorkerOutcomeRecorder, "record" | "useLadderContext"> {
		return this.outcomes;
	}

	getTaskRuntimeSnapshot(): TaskRuntimeProjection {
		return this.ledger.runtime.getSnapshot();
	}

	/** Read-only dispatch gate for an already persisted queued worker attempt. */
	getAttemptDispatchReadiness(attemptId: string): AttemptDispatchReadiness {
		return this.ledger.runtime.getAttemptDispatchReadiness(attemptId);
	}

	getRecords(): LaneRecord[] {
		return projectWorkerLaneRecords(this.ledger.runtime.getSnapshot(), "worker");
	}

	getManagedRecords(): LaneRecord[] {
		return projectWorkerLaneRecords(this.ledger.runtime.getSnapshot(), "managed-worker");
	}

	getAllRecords(): LaneRecord[] {
		return projectWorkerLaneRecords(this.ledger.runtime.getSnapshot(), "all");
	}

	getRecord(laneId: string): LaneRecord | undefined {
		return projectWorkerLaneRecord(this.ledger.runtime.getSnapshot(), laneId);
	}

	getManagedRecord(laneId: string, snapshot = this.ledger.runtime.getSnapshot()): LaneRecord | undefined {
		for (const attempt of selectedWorkerLaneAttempts(snapshot, "managed-worker")) {
			if (managedLaneId(attempt) === laneId) return projectWorkerAttemptLaneRecord(snapshot, attempt.attemptId);
		}
		return undefined;
	}

	getManagedAttempt(laneId: string): AttemptRuntimeState | undefined {
		return selectedManagedWorkerAttempt(this.ledger.runtime.getSnapshot(), laneId);
	}

	/** Every managed lane's durable binding, by lane id: a restart reads the placer-side lanes a predecessor left open. */
	getManagedBindings(): ReadonlyMap<string, ManagedLaneBinding> {
		const snapshot = this.ledger.runtime.getSnapshot();
		const bindings = new Map<string, ManagedLaneBinding>();
		for (const selected of selectedWorkerLaneAttempts(snapshot, "managed-worker")) {
			// Selected tasks determine lane membership. Placement reads the last durable attempt on each lane.
			const laneId = managedLaneId(selected);
			const attempt = selectedManagedWorkerAttempt(snapshot, laneId);
			if (!attempt) continue;
			bindings.set(laneId, {
				attemptId: attempt.attemptId,
				taskId: attempt.taskId,
				dispatchSequence: attempt.dispatch.dispatchSequence ?? 1,
				authorizationId: attempt.dispatch.authorizationId,
				...(attempt.dispatch.placement ? { placement: attempt.dispatch.placement } : {}),
				ended: !NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(attempt.status),
			});
		}
		return bindings;
	}

	getManagedHandle(laneId: string): StartedDelegationAttempt | undefined {
		const attempt = this.getManagedAttempt(laneId);
		return attempt?.lease ? this.startedHandle(attempt) : undefined;
	}

	getActiveAttempt(laneId: string): AttemptRuntimeState | undefined {
		return selectedTaskAttempt(this.ledger.runtime.getSnapshot(), laneId);
	}

	getResult(laneId: string): WorkerResultContract | undefined {
		return this.getActiveAttempt(laneId)?.result;
	}

	getAttemptUsage(laneId: string): AttemptUsageSnapshot | undefined {
		const attempt = this.getActiveAttempt(laneId);
		return attempt ? this.ledger.getAttemptUsage(attempt.attemptId) : undefined;
	}

	getRunningCount(profileId?: string): number {
		const snapshot = this.ledger.runtime.getSnapshot();
		return Object.keys(snapshot.tasks).filter((taskId) => {
			const attempt = selectedTaskAttempt(snapshot, taskId);
			return (
				attempt?.status === "running" &&
				!isManagedWorkerAttempt(attempt) &&
				(!profileId || attempt.dispatch.profileId === profileId)
			);
		}).length;
	}

	/** A lane's fleet flow (its task's objective and the parent agent it serves) and whether its grant writes. */
	getLaneFlow(laneId: string): WorkerLaneFlow | undefined {
		const snapshot = this.ledger.runtime.getSnapshot();
		const attempt = selectedTaskAttempt(snapshot, laneId);
		const task = snapshot.tasks[laneId]?.task;
		return attempt && task ? laneFlow(laneId, task.objectiveId, attempt) : undefined;
	}

	/** The fleet's local running facts: every running unmanaged lane with its flow. */
	getRunningLaneFlows(): WorkerLaneFlow[] {
		const snapshot = this.ledger.runtime.getSnapshot();
		const flows: WorkerLaneFlow[] = [];
		for (const [taskId, task] of Object.entries(snapshot.tasks)) {
			const attempt = selectedTaskAttempt(snapshot, taskId);
			if (attempt?.status === "running" && !isManagedWorkerAttempt(attempt))
				flows.push(laneFlow(taskId, task.task.objectiveId, attempt));
		}
		return flows;
	}

	getPendingTerminalNotifications(): Array<{ notificationId: string; record: LaneRecord }> {
		this.ensureTerminalNotifications();
		const snapshot = this.ledger.runtime.getSnapshot();
		return Object.values(snapshot.notifications).flatMap((notification) => {
			if (notification.status !== "pending" || !notification.attemptId) return [];
			const attempt = snapshot.attempts[notification.attemptId];
			if (!attempt) return [];
			const record = projectWorkerAttemptLaneRecord(snapshot, attempt.attemptId);
			if (!record || isActiveLaneStatus(record.status)) return [];
			return [{ notificationId: notification.notificationId, record }];
		});
	}

	/** The durable terminal notification of one exact attempt (generation), enqueued when missing. */
	getAttemptTerminalNotification(
		attemptId: string,
	): { notificationId: string; status: "pending" | "delivered"; record: LaneRecord } | undefined {
		let snapshot = this.ledger.runtime.getSnapshot();
		const attempt = snapshot.attempts[attemptId];
		const record = projectWorkerAttemptLaneRecord(snapshot, attemptId);
		if (!attempt || !record || isActiveLaneStatus(record.status)) return undefined;
		if (this.enqueueAttemptTerminalNotificationFrom(snapshot, attempt, record)) {
			snapshot = this.ledger.runtime.getSnapshot();
		}
		const notificationId = workerTerminalNotificationId(attemptId);
		const notification = snapshot.notifications[notificationId];
		return notification ? { notificationId, status: notification.status, record } : undefined;
	}

	getTerminalNotification(
		laneId: string,
	): { notificationId: string; status: "pending" | "delivered"; record: LaneRecord } | undefined {
		let snapshot = this.ledger.runtime.getSnapshot();
		const record = projectWorkerLaneRecord(snapshot, laneId) ?? this.getManagedRecord(laneId, snapshot);
		if (!record || isActiveLaneStatus(record.status)) return undefined;
		if (this.enqueueTerminalNotificationFrom(snapshot, record)) snapshot = this.ledger.runtime.getSnapshot();
		const attempt = selectedTaskAttempt(snapshot, laneId) ?? selectedManagedWorkerAttempt(snapshot, laneId);
		if (!attempt) return undefined;
		const notificationId = workerTerminalNotificationId(attempt.attemptId);
		const notification = snapshot.notifications[notificationId];
		return notification ? { notificationId, status: notification.status, record } : undefined;
	}

	markNotificationsDelivered(notificationIds: readonly string[]): void {
		for (const notificationId of notificationIds) this.ledger.runtime.markNotificationDelivered(notificationId);
	}

	private ensureTerminalNotifications(): void {
		const snapshot = this.ledger.runtime.getSnapshot();
		for (const taskId of Object.keys(snapshot.tasks)) {
			const record = projectWorkerLaneRecord(snapshot, taskId);
			if (record && !isActiveLaneStatus(record.status)) {
				this.enqueueTerminalNotificationFrom(snapshot, record);
			}
		}
	}

	private enqueueTerminalNotification(record: LaneRecord): void {
		this.enqueueTerminalNotificationFrom(this.ledger.runtime.getSnapshot(), record);
	}

	/**
	 * Idempotent against the given snapshot: a notification already enqueued with the same content
	 * is settled in memory, so polling every terminal lane costs no runtime round-trip per lane.
	 * Returns whether an event was appended.
	 */
	private enqueueTerminalNotificationFrom(snapshot: TaskRuntimeProjection, record: LaneRecord): boolean {
		const attempt =
			selectedTaskAttempt(snapshot, record.laneId) ?? selectedManagedWorkerAttempt(snapshot, record.laneId);
		return attempt ? this.enqueueAttemptTerminalNotificationFrom(snapshot, attempt, record) : false;
	}

	private enqueueAttemptTerminalNotificationFrom(
		snapshot: TaskRuntimeProjection,
		attempt: AttemptRuntimeState,
		record: LaneRecord,
	): boolean {
		if (NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(attempt.status)) return false;
		const task = snapshot.tasks[attempt.taskId];
		if (!task) return false;
		if (attemptAwaitsVerification(snapshot, attempt)) return false;
		const notification = {
			notificationId: workerTerminalNotificationId(attempt.attemptId),
			objectiveId: task.task.objectiveId,
			attemptId: attempt.attemptId,
			message: `Worker ${record.laneId} reached ${record.status}.`,
		};
		const existing = snapshot.notifications[notification.notificationId];
		const settled =
			existing !== undefined &&
			existing.objectiveId === notification.objectiveId &&
			existing.attemptId === notification.attemptId &&
			existing.message === notification.message;
		if (settled && existing.status === "delivered") return false;
		// A terminal fact committed outside this lifecycle reaches the parent with its outcome recorded first.
		const recorded = this.outcomes.ensure(snapshot, attempt, record.status);
		if (settled) return recorded;
		this.ledger.runtime.enqueueNotification(notification);
		return true;
	}

	private requireActiveAttempt(laneId: string): AttemptRuntimeState {
		const attempt = this.getActiveAttempt(laneId);
		if (!attempt || !ACTIVE_WORKER_ATTEMPT_STATUSES.has(attempt.status)) {
			throw new Error(`Durable worker '${laneId}' has no active attempt.`);
		}
		return attempt;
	}

	private startedHandle(attempt: AttemptRuntimeState): StartedDelegationAttempt {
		const task = this.ledger.runtime.getSnapshot().tasks[attempt.taskId];
		if (!task || !attempt.lease) throw new Error(`Attempt '${attempt.attemptId}' has no started handle.`);
		return {
			objectiveId: task.task.objectiveId,
			taskId: task.task.taskId,
			attemptId: attempt.attemptId,
			leaseId: attempt.lease.leaseId,
			fencingToken: attempt.lease.fencingToken,
			expiresAt: attempt.lease.expiresAt,
		};
	}

	private startPreparedManagedAttempt(
		attempt: AttemptRuntimeState,
		leaseTtlMs: number,
		compileGrant: (target: { objectiveId: string; taskId: string; attemptId: string }) => ExecutionGrant,
	): StartedDelegationAttempt {
		const task = this.ledger.runtime.getSnapshot().tasks[attempt.taskId];
		if (!task) throw new Error(`Managed attempt '${attempt.attemptId}' has no durable task.`);
		const grant = compileGrant({
			objectiveId: task.task.objectiveId,
			taskId: task.task.taskId,
			attemptId: attempt.attemptId,
		});
		this.bindGrant(attempt.attemptId, grant);
		return this.ledger.start(attempt.attemptId, leaseTtlMs, `managed:${managedLaneId(attempt)}`);
	}
}
