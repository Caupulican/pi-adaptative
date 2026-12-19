import type { Usage } from "@caupulican/pi-ai";
import type {
	CapabilityEnvelope,
	WorkerClaim,
	WorkerClaimStatus,
	WorkerRequest,
} from "../../kernel/autonomy-contracts.ts";
import { type LeaderAction, parseLeaderAction } from "../../kernel/leader-action.ts";
import type { SessionManager } from "../../kernel/node.ts";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import type { AgentSessionEvent } from "../agent-session-contracts.ts";
import { hostFindingBlockerLine } from "../autonomy/host-findings.ts";
import { getPrivateLaneDeniedPaths } from "../autonomy/lane-private-paths.ts";
import {
	isActiveLaneStatus,
	isLaneTerminalStatus,
	type LaneRecord,
	type LaneTerminalStatus,
} from "../autonomy/lane-tracker.ts";
import { ProtectedPathWatch } from "../autonomy/protected-path-watch.ts";
import { appendLaneRecordSnapshot, getLatestLaneRecordSnapshots } from "../autonomy/session-lane-record.ts";
import { recordUsageReceipt, type UsageReceipt, usageReceiptOf, validUsageReceipt } from "../cost/usage-receipt.ts";
import {
	MAX_MANAGED_LANE_SUMMARY_BYTES,
	type ManagedLaneDispatch,
	type ManagedLaneEvent,
	type ManagedLaneHostFacts,
	ManagedLaneRuntimeAdmissionError,
} from "../extensions/managed-lane-records.ts";
import type { GoalState } from "../goals/goal-state.ts";
import { parseKnowledgeGrantReferences } from "../memory/knowledge-grant.ts";
import { conversationTurnOrigin } from "../orchestration/attempt-agent-identity.ts";
import { EMPTY_ATTEMPT_USAGE, validateProviderUsage } from "../orchestration/attempt-usage.ts";
import { type ExecutionGrant, objectiveTakesNewWork } from "../orchestration/contracts.ts";
import { isLeaderDelegationObjectiveId } from "../orchestration/delegation-ledger.ts";
import {
	linkedInvoiceOwner,
	linkedMachineId,
	linkedTurnRole,
	remoteLeaderRole,
} from "../orchestration/linked-placement.ts";
import {
	type AttemptRuntimeState,
	attemptAwaitingLease,
	isLeasedOrRunningAttemptStatus,
	NONTERMINAL_WORKER_ATTEMPT_STATUSES,
} from "../orchestration/task-runtime-state.ts";
import {
	endAbandonedPlacements,
	type PlacedLateCharge,
	type PlacedLateReceipt,
} from "../remote/abandoned-placements.ts";
import { JobStore } from "../remote/job-store.ts";
import { wrapUntrustedText } from "../security/untrusted-boundary.ts";
import { getActiveSessionBranchEntries } from "../storage/session-snapshot.ts";
import { registerInFlightWork } from "../util/reload-blockers.ts";
import { type RuntimeWorkLease, runtimeGenerationAdmission } from "../util/runtime-generation-admission.ts";
import type { WorktreeLaneLifecycle } from "../worktree-sync/lane-lifecycle.ts";
import { getWorkerClaimSnapshotForAttempt } from "./session-worker-claim.ts";
import {
	inconclusiveLinesIn,
	normalizeWorkerClaimForHost,
	normalizeWorkerClaimReasonCode,
	reviewManagedLaneChangedFiles,
} from "./worker-claim.ts";
import { compileManagedProcessExecutionGrant } from "./worker-execution-policy.ts";
import { isWorkerTimeoutReasonCode } from "./worker-lane-projection.ts";
import { ManagedLaneLifetimeInputError, type WorkerLifecycle } from "./worker-lifecycle.ts";
import { finalizeWorkerClaim } from "./worker-terminal-finalizer.ts";

const LEGACY_MANAGED_LEASE_TTL_MS = 24 * 60 * 60 * 1_000;
const LEGACY_MANAGED_READ_TOOLS = ["read", "grep", "find", "ls"] as const;

export function resolveManagedLaneTerminalStatus(status: string | undefined): LaneTerminalStatus {
	if (isLaneTerminalStatus(status)) return status;
	switch (status) {
		case "done":
		case "completed":
			return "succeeded";
		case "blocked":
			return "blocked";
		case "dismissed":
		case "cancelled":
		case "stopped":
			return "canceled";
		default:
			return "failed";
	}
}

export function mapManagedLaneTerminalStatus(status: LaneTerminalStatus): WorkerClaimStatus {
	switch (status) {
		case "succeeded":
			return "completed";
		case "partial":
		case "budget_exhausted":
			return "partial";
		case "blocked":
			return "blocked";
		case "canceled":
			return "cancelled";
		case "failed":
		// A claim has no timeout status: a timeout stays `failed` and is carried by its exact reason code (see below).
		case "timeout":
			return "failed";
	}
}

/**
 * The reason code a managed terminal report ends its attempt with. A timeout is carried by an exact timeout code, which the
 * lane projection reads: a reported timeout code is kept, any other reported code (or none) makes it the bare `timeout`, and
 * a parent-review hold never replaces it (the review is still named in the claim summary).
 */
function managedTerminalReasonCode(args: {
	status: LaneTerminalStatus;
	reportedCode: string | undefined;
	reviewCode: string | undefined;
}): string {
	if (args.status === "timeout") {
		const code = normalizeWorkerClaimReasonCode(args.reportedCode, "timeout");
		return isWorkerTimeoutReasonCode(code) ? code : "timeout";
	}
	return normalizeWorkerClaimReasonCode(args.reviewCode ?? args.reportedCode, `managed_worker_${args.status}`);
}

export interface ManagedLaneControllerDeps {
	isDisposed(): boolean;
	getAgentDir(): string;
	getCwd(): string;
	getSessionManager(): SessionManager;
	getGoalStateSnapshot(): GoalState | undefined;
	/** Current foreground submission epoch, or undefined when none is held. Read once, at genuine
	 * dispatch-phase lane creation in `record()`, to stamp the new lane's owner epoch via
	 * `noteAttemptOwnerEpoch` -- mirrors `WorkerDelegationControllerDeps.getCurrentSubmissionEpoch`. */
	getCurrentSubmissionEpoch?(): number | undefined;
	/** The origin of the run in progress; a dispatch reported while it carries a third party's words carries them. */
	getRunTurnOrigin?(): TurnOriginRecord | undefined;
	getCapabilityEnvelope(): CapabilityEnvelope | undefined;
	saveWorkerClaimSnapshot(claim: WorkerClaim, request?: WorkerRequest): void;
	/**
	 * Findings a worker could not settle, for the owner. Under a handoff they are written to the
	 * owner's follow-up document and its path is returned; with the owner in the loop, undefined.
	 */
	recordUnsettledForOwner?(items: readonly string[]): string | undefined;
	/**
	 * The session's event stream. A usage receipt written raises `usage_updated`, as a spawned usage report does
	 * (`SessionAnalytics.addSpawnedUsage`): the views redraw and a bot's host charges what its session spent at once.
	 */
	emit?(event: AgentSessionEvent): void;
	/** Optional only for minimal host embeddings; normal AgentSession integration always supplies this. */
	addSpawnedUsage?(
		usage: Usage,
		opts: { label?: string; sourceSessionId?: string; reportId: string },
	): string | undefined;
}

/** Out-of-process adapter over the same durable worker lifecycle used by in-process delegation. */
export class ManagedLaneController {
	private readonly deps: ManagedLaneControllerDeps;
	private readonly lifecycle: WorkerLifecycle;
	private readonly recordTerminal: (record: LaneRecord, durableNotificationId: string) => void;
	private readonly noteAttemptOwnerEpoch: (attemptId: string, ownerEpoch: number) => void;
	private readonly warn: (message: string) => void;
	private readonly worktreeLanes: WorktreeLaneLifecycle | undefined;
	private readonly deregisterByLane = new Map<string, () => void>();
	/**
	 * Parent-side fingerprints of the harness write-protected set, taken when a managed worker is dispatched and
	 * compared at its terminal report. The worker is a separate process whose own tool calls this host cannot
	 * see, and a detector inside it would be under the control of what it watches, so the comparison runs here.
	 */
	private readonly protectedPathWatches = new Map<string, ProtectedPathWatch>();
	private readonly worktreeLaneSteps = new Map<string, Promise<void>>();
	private hydrated = false;
	/** Last adoption failure per legacy lane, so a retried failure is reported once, not on every read. */
	private readonly legacyAdoptionFailures = new Map<string, string>();

	constructor(
		deps: ManagedLaneControllerDeps,
		lifecycle: WorkerLifecycle,
		recordTerminal: (record: LaneRecord, durableNotificationId: string) => void,
		warn: (message: string) => void = () => {},
		noteAttemptOwnerEpoch: (attemptId: string, ownerEpoch: number) => void = () => {},
		worktreeLanes?: WorktreeLaneLifecycle,
	) {
		this.deps = deps;
		this.lifecycle = lifecycle;
		this.recordTerminal = recordTerminal;
		this.warn = warn;
		this.noteAttemptOwnerEpoch = noteAttemptOwnerEpoch;
		this.worktreeLanes = worktreeLanes;
	}

	/**
	 * Adopt every legacy session-branch lane into the durable lifecycle, each independently. One lane
	 * whose adoption fails must not cost the others theirs or skip reload-blocker registration; it stays
	 * pending, and the next hydration retries only it. Hydration is complete once no lane is pending.
	 */
	ensureHydrated(): void {
		if (this.hydrated) return;
		// Reentrant hydration (a projection read from inside adoption) sees the pass already in progress.
		this.hydrated = true;
		// Pending until the pass proves otherwise: a throw outside one lane's adoption retries the pass.
		let pending = true;
		try {
			pending = this.adoptLegacyLanes();
			// Runs once per controller, before this process dispatches anything: placer orphans in this lane book end here.
			endAbandonedPlacements(
				{
					recordManagedLane: (event, host) => this.record(event, host),
					managedLaneBindings: () => this.lifecycle.getManagedBindings(),
				},
				new JobStore(this.deps.getAgentDir()),
			);
		} finally {
			if (pending) this.hydrated = false;
			for (const record of this.lifecycle.getManagedRecords()) {
				if (isActiveLaneStatus(record.status)) this.ensureRegistration(record.laneId);
			}
		}
	}

	/** True while at least one legacy lane could not be adopted yet. */
	private adoptLegacyLanes(): boolean {
		const durableIds = new Set(this.lifecycle.getManagedRecords().map((record) => record.laneId));
		let pending = false;
		for (const legacy of getLatestLaneRecordSnapshots(getActiveSessionBranchEntries(this.deps.getSessionManager()))) {
			if (legacy.type !== "managed-worker" || !isActiveLaneStatus(legacy.status) || durableIds.has(legacy.laneId)) {
				continue;
			}
			try {
				this.adoptLegacyLane(legacy);
				this.legacyAdoptionFailures.delete(legacy.laneId);
			} catch (error) {
				pending = true;
				const message = error instanceof Error ? error.message : String(error);
				// Retried on every hydration until it succeeds; the same failure is reported once.
				if (this.legacyAdoptionFailures.get(legacy.laneId) !== message) {
					this.legacyAdoptionFailures.set(legacy.laneId, message);
					this.warn(`Legacy managed worker ${legacy.laneId} could not be adopted; retrying: ${message}`);
				}
			}
		}
		return pending;
	}

	private adoptLegacyLane(legacy: LaneRecord): void {
		this.lifecycle.prepareManaged({
			laneId: legacy.laneId,
			dispatchSequence: 1,
			instructions: legacy.label ?? `Resume externally managed lane ${legacy.laneId}`,
			profileId: legacy.profileId ?? "legacy-managed-process",
			provider: "legacy",
			authorizationId: `legacy-session-lane:${legacy.laneId}`,
			role: "implementer",
			riskBudget: { maxAttempts: 1, maxWallClockMs: LEGACY_MANAGED_LEASE_TTL_MS },
			leaseTtlMs: LEGACY_MANAGED_LEASE_TTL_MS,
			compileGrant: (target) =>
				this.compileGrant(target, legacy.laneId, {
					sequence: 1,
					instructions: legacy.label ?? `Resume externally managed lane ${legacy.laneId}`,
					profileId: legacy.profileId ?? "legacy-managed-process",
					provider: "legacy",
					authorizationId: `legacy-session-lane:${legacy.laneId}`,
					authorizationKind: "legacy-recovery",
					allowedTools: LEGACY_MANAGED_READ_TOOLS,
					writePaths: [],
					leaseTtlMs: LEGACY_MANAGED_LEASE_TTL_MS,
				}),
			...(legacy.worktreeLaneKey ? { worktreeLaneKey: legacy.worktreeLaneKey } : {}),
		});
	}

	resolve(callerLaneId: string): string | undefined {
		this.ensureHydrated();
		const record = this.lifecycle.getManagedRecord(callerLaneId);
		return isActiveLaneStatus(record?.status) ? callerLaneId : undefined;
	}

	/** Records a lane's report; `host` holds what only the host knows of it, never read from the report itself. */
	record(event: ManagedLaneEvent, host: ManagedLaneHostFacts): LaneRecord | undefined {
		if (this.deps.isDisposed()) throw new Error("Cannot record a managed lane after its owning session is disposed.");
		this.ensureHydrated();
		if (event.phase === "dispatch") {
			let runtimeLease: RuntimeWorkLease | undefined;
			if (event.dispatch.profileId === "remote-job" && host.linkedJob !== true)
				throw new Error("A remote-job dispatch requires its host-owned linked-job placer.");
			// The delegated lanes' grant parser: a malformed or oversized claim is refused before any durable state.
			const knowledgeReferences = parseKnowledgeGrantReferences(event.dispatch.knowledgeReferences ?? []);
			const delegationObjectiveId = host.delegationObjectiveId;
			if (
				delegationObjectiveId !== undefined &&
				(remoteLeaderRole(event.dispatch.profileId) === undefined ||
					event.dispatch.provider !== "link" ||
					!linkedMachineId(event.dispatch.authorizationId) ||
					event.dispatch.writePaths.length !== 0 ||
					knowledgeReferences.length !== 0 ||
					host.placement === undefined ||
					host.turnOrigin?.thirdParty !== true ||
					event.goalId !== undefined)
			)
				throw new Error("Managed leader dispatch requires a read-only placed turn with third-party origin.");
			if (delegationObjectiveId === undefined && remoteLeaderRole(event.dispatch.profileId) !== undefined)
				throw new Error("Managed leader dispatch requires its host-owned delegation objective.");
			// A placed job's lane carries its dispatch's origin (a runtime start, not the run in progress); any other lane the run's.
			const runOrigin = host.placement ? host.turnOrigin : this.deps.getRunTurnOrigin?.();
			try {
				const prepared = this.lifecycle.prepareManaged(
					{
						laneId: event.laneId,
						dispatchSequence: event.dispatch.sequence,
						instructions: event.dispatch.instructions,
						profileId: event.dispatch.profileId,
						provider: event.dispatch.provider,
						authorizationId: event.dispatch.authorizationId,
						leaseTtlMs: event.dispatch.leaseTtlMs,
						compileGrant: (target) => this.compileGrant(target, event.laneId, event.dispatch),
						role: "implementer",
						riskBudget: { maxAttempts: 1, maxWallClockMs: event.dispatch.leaseTtlMs },
						...(delegationObjectiveId !== undefined ? { delegationObjectiveId } : {}),
						...(event.goalId ? { goalId: event.goalId } : {}),
						...(event.worktreeLaneKey ? { worktreeLaneKey: event.worktreeLaneKey } : {}),
						...(event.worktreeLaneKey && event.worktreeLanePath
							? { worktreeLanePath: event.worktreeLanePath }
							: {}),
						...(knowledgeReferences.length ? { knowledgeReferences } : {}),
						...(runOrigin?.thirdParty ? { turnOrigin: runOrigin } : {}),
						...(host.placement ? { placement: host.placement } : {}),
						...(host.receiptOrigin ? { receiptOrigin: host.receiptOrigin } : {}),
					},
					() => {
						const runtime = runtimeGenerationAdmission(this.deps.getAgentDir());
						// A recovery callback may outlive its awaited candidate hook while the writer
						// still owns replacement. Refuse preparation before requesting new authority;
						// the retained report retries through its live extension after settlement.
						runtimeLease = runtime.isReplacing
							? undefined
							: runtime.tryAdmitWork({ kind: "lane", label: `managed dispatch:${event.laneId}` });
						if (!runtimeLease) {
							throw new ManagedLaneRuntimeAdmissionError((retry) => {
								let active = true;
								const wake = () => {
									if (!active || runtime.isReplacing) return;
									active = false;
									unsubscribe();
									retry();
								};
								const unsubscribe = runtime.subscribeAvailability(wake);
								if (!runtime.isReplacing) queueMicrotask(wake);
								return () => {
									active = false;
									unsubscribe();
								};
							});
						}
						runtimeLease.assertCurrent();
						if (delegationObjectiveId !== undefined) return {};
						const goal = this.deps.getGoalStateSnapshot();
						return goal && Array.isArray(goal.requirements) && (!event.goalId || goal.goalId === event.goalId)
							? { goal }
							: {};
					},
				);
				// Register the actual execution fence while live so a paid receipt can still reach this
				// objective after cancellation. A replay preserves the existing generation and its counters.
				if (
					linkedInvoiceOwner(prepared.attempt.dispatch) &&
					isLeasedOrRunningAttemptStatus(prepared.attempt.status)
				)
					this.lifecycle.ledger.runtime.beginAttemptUsage(
						prepared.handle,
						prepared.attempt.usageAccounting ? undefined : EMPTY_ATTEMPT_USAGE,
					);
				if (!prepared.created) return undefined;
				this.watchProtectedPaths(event.laneId, event.worktreeLanePath);
				this.ensureRegistration(event.laneId);
				appendLaneRecordSnapshot(this.deps.getSessionManager(), prepared.record);
				// Genuine dispatch (guarded by `prepared.created` above -- a replayed/idempotent dispatch of
				// an already-durable lane returns `undefined` earlier and never reaches here). Capture the
				// owner epoch exactly once, at this same creation moment, never on a later terminal report
				// for the same laneId.
				const ownerEpoch = this.deps.getCurrentSubmissionEpoch?.();
				if (ownerEpoch !== undefined) this.noteAttemptOwnerEpoch(prepared.attempt.attemptId, ownerEpoch);
				if (event.worktreeLaneKey) {
					const worktreeLaneKey = event.worktreeLaneKey;
					const worktreeLanePath = event.worktreeLanePath;
					this.runWorktreeLaneStep(event.laneId, () =>
						this.worktreeLanes?.bind(worktreeLaneKey, event.laneId, worktreeLanePath),
					);
				}
				return prepared.record;
			} finally {
				runtimeLease?.release();
			}
		}

		if (event.phase === "lifecycle") {
			// "retained" is the state every dispatched lane already starts in, so only a closure carries
			// new information. Nothing here touches the turn: no claim, no usage, no parent handoff.
			if (event.agentLifecycle !== "retired") return undefined;
			// The lane key is read from the host-retained dispatch, never from this closure report.
			const dispatched = this.lifecycle.getManagedAttempt(event.laneId)?.dispatch;
			const worktreeLaneKey = dispatched?.worktreeLaneKey;
			const worktreeLanePath = dispatched?.worktreeLanePath;
			let record: LaneRecord | undefined;
			try {
				record = this.lifecycle.retireManaged(event.laneId, event.dispatchSequence);
			} catch (error) {
				// Only an unattributable REPORT is dropped -- it names no generation this lane can own.
				// A durable runtime or store failure keeps propagating: swallowing it here would let the
				// producer mark this closure published when nothing was persisted.
				if (!(error instanceof ManagedLaneLifetimeInputError)) throw error;
				this.warn(`Rejected lifetime report for managed worker ${event.laneId}: ${error.message}`);
				return undefined;
			}
			if (record) appendLaneRecordSnapshot(this.deps.getSessionManager(), record);
			this.releaseRegistration(event.laneId);
			if (worktreeLaneKey) {
				this.runWorktreeLaneStep(event.laneId, () =>
					this.worktreeLanes?.retire(worktreeLaneKey, event.laneId, worktreeLanePath),
				);
			}
			return record;
		}

		const attempt = this.lifecycle.getManagedAttempt(event.laneId);
		const handle = this.lifecycle.getManagedHandle(event.laneId);
		if (!attempt) throw new Error(`Unknown managed worker '${event.laneId}'.`);
		if (event.dispatchSequence !== undefined && event.dispatchSequence !== attempt.dispatch.dispatchSequence)
			throw new Error(`Managed worker '${event.laneId}' terminal sequence does not match its current dispatch.`);
		// An ended attempt takes no second terminal, yet a receipt that reaches it after its end (a placed job's outcome the
		// executor delivered after the placer ended the lane at its deadline or offline hold, or after its lease ran out) is still
		// what the job spent: it is charged once, under the report id the lane's own terminal would have used.
		if (!NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(attempt.status)) {
			if (host.receipt) this.chargeAttemptReceipt(attempt, validUsageReceipt(host.receipt));
			return undefined;
		}
		if (!handle && attemptAwaitingLease(attempt) && resolveManagedLaneTerminalStatus(event.status) === "canceled")
			return this.endUnleased(event, attempt);
		if (!handle) throw new Error(`Unknown managed worker '${event.laneId}'.`);
		if (!isLeasedOrRunningAttemptStatus(attempt.status)) return undefined;
		let usage: Usage | undefined;
		let receipt: UsageReceipt | undefined;
		const resolvedStatus = resolveManagedLaneTerminalStatus(event.status);
		let leaderAction: LeaderAction | undefined;
		let usageReportId: string | undefined;
		let claim: WorkerClaim;
		try {
			if (host.leaderAction !== undefined) {
				const snapshot = this.lifecycle.getTaskRuntimeSnapshot();
				const objectiveId = snapshot.tasks[attempt.taskId]?.task.objectiveId;
				const parsed = parseLeaderAction(host.leaderAction);
				if (
					!parsed ||
					resolvedStatus !== "succeeded" ||
					linkedTurnRole(attempt.dispatch) !== "leader" ||
					attempt.grant?.writePaths.length !== 0 ||
					objectiveId === undefined ||
					!isLeaderDelegationObjectiveId(objectiveId) ||
					conversationTurnOrigin(snapshot, attempt)?.thirdParty !== true
				)
					throw new Error("Managed leader action requires a successful, authorized remote leader turn.");
				// Usage from work already done still belongs to this turn. A paused or closed goal admits no new action.
				if (objectiveTakesNewWork(snapshot.objectives[objectiveId]?.objective)) leaderAction = parsed;
			}
			usage = event.usage ? validateProviderUsage(event.usage, "managed lane usage") : undefined;
			// A lane's own usage claim and its placer's receipt are two accounts of one spend: both at once is a broken report.
			if (usage && host.receipt)
				throw new Error("A managed lane's terminal carries both its own usage and a placer's receipt.");
			receipt = host.receipt ? validUsageReceipt(host.receipt) : undefined;
			usageReportId =
				(usage && this.deps.addSpawnedUsage) || receipt ? `managed-worker:${handle.attemptId}` : undefined;
			const descriptor = Object.getOwnPropertyDescriptor(event, "summary");
			if (descriptor && !("value" in descriptor))
				throw new Error("Managed terminal summary must not be an accessor.");
			const summary: unknown = descriptor?.value;
			if (
				summary !== undefined &&
				(typeof summary !== "string" ||
					summary.length > MAX_MANAGED_LANE_SUMMARY_BYTES ||
					Buffer.byteLength(summary, "utf8") > MAX_MANAGED_LANE_SUMMARY_BYTES)
			)
				throw new Error(
					`Managed terminal summary exceeds ${MAX_MANAGED_LANE_SUMMARY_BYTES} UTF-8 bytes or is not text.`,
				);
			claim = normalizeWorkerClaimForHost({
				requestId: event.laneId,
				terminalAttemptId: handle.attemptId,
				status: mapManagedLaneTerminalStatus(resolvedStatus),
				summary: `Managed worker lane ${event.laneId} reported terminal status "${resolvedStatus}".${summary ? `\n${wrapUntrustedText(summary, `managed-worker:${event.laneId}`, { nonce: handle.attemptId })}` : ""}`,
				changedFiles: event.changedFiles ?? [],
				...(usageReportId ? { usageReportId } : {}),
				createdAt: new Date().toISOString(),
			});
		} catch (error) {
			this.warn(
				`Rejected terminal report for managed worker ${event.laneId}: ${error instanceof Error ? error.message : String(error)}`,
			);
			throw error;
		}
		const tamper = this.protectedPathWatches.get(event.laneId)?.finishFindings(this.warn) ?? [];
		const review = reviewManagedLaneChangedFiles({
			changedFiles: claim.changedFiles,
			envelope: this.deps.getCapabilityEnvelope() ?? {},
			cwd: this.deps.getCwd(),
		});
		// An out-of-process lane leaves no transcript the host can judge its findings from, and its own
		// narrative is not a receipt: what it marks inconclusive goes to the owner as reported.
		const inconclusive = inconclusiveLinesIn(typeof event.summary === "string" ? event.summary : undefined);
		for (const item of inconclusive) this.warn(`Managed worker ${event.laneId} could not settle: ${item}`);
		const ownerFollowUp = inconclusive.length > 0 ? this.deps.recordUnsettledForOwner?.(inconclusive) : undefined;
		claim = normalizeWorkerClaimForHost({
			...claim,
			summary: `${claim.summary}${
				review.reviewRequired ? ` Changed files require parent review (${review.reasonCode}).` : ""
			}`,
			parentReviewRequired: review.reviewRequired || inconclusive.length > 0 || tamper.length > 0,
			...(tamper.length > 0
				? {
						blockers: [...(claim.blockers ?? []), ...tamper.map(hostFindingBlockerLine)],
						hostFindings: tamper,
					}
				: {}),
			...(inconclusive.length > 0 ? { inconclusive } : {}),
			...(ownerFollowUp ? { ownerFollowUp } : {}),
		});
		let record: LaneRecord | undefined;
		let finalized = false;
		try {
			// Accounting must commit before the lifecycle terminal transition. A failed append leaves the
			// fenced attempt active so the same terminal event can retry with this stable report id.
			if (usage && usageReportId) {
				this.deps.addSpawnedUsage?.(usage, { label: "managed-worker", reportId: usageReportId });
			}
			if (receipt && usageReportId) receipt = this.chargeAttemptReceipt(attempt, receipt);
			if (!this.hasPersistedClaimForAttempt(claim)) this.deps.saveWorkerClaimSnapshot(claim);
			const terminal = finalizeWorkerClaim(this.lifecycle, {
				handle,
				claim,
				accepted: resolvedStatus === "succeeded" && claim.parentReviewRequired !== true,
				...(leaderAction !== undefined ? { leaderAction } : {}),
				cwd: this.deps.getCwd(),
				// The receipt's fields are charged as received: an unknown one stays unknown.
				...(usage
					? {
							costUsd: usage.cost.total,
							inputTokens: usage.input,
							outputTokens: usage.output,
							totalTokens: usage.totalTokens,
						}
					: { ...receipt }),
				wallClockMs: Math.max(0, Date.now() - Date.parse(attempt.createdAt)),
				toolCalls: 0,
				reasonCode: managedTerminalReasonCode({
					status: resolvedStatus,
					reportedCode: event.reasonCode,
					reviewCode: review.reviewRequired ? `parent_review_required:${review.reasonCode}` : undefined,
				}),
			});
			record = terminal.record;
			finalized = true;
			if (terminal.notification) this.recordTerminal(record, terminal.notification.notificationId);
			appendLaneRecordSnapshot(this.deps.getSessionManager(), record);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (finalized) {
				this.warn(
					`Managed worker ${event.laneId} finalized, but terminal projection or handoff failed: ${message}`,
				);
				return record;
			}
			this.warn(`Managed worker ${event.laneId} terminal processing failed and remains retryable: ${message}`);
			throw error;
		} finally {
			if (finalized) {
				this.releaseRegistration(event.laneId);
				this.protectedPathWatches.delete(event.laneId);
			}
		}
		return record;
	}

	/**
	 * Charges a placed job's usage that reached its lane after the lane took its end to the attempt the job ran as, under the
	 * report id that attempt's own terminal charges (`managed-worker:<attemptId>`), so an outcome already charged with the end
	 * records nothing more. The attempt is the one the record names. A record an older build or a replayed dispatch wrote names
	 * none: its attempt is then the lane's attempt dispatched with the record's placement, else the lane's selected attempt, the
	 * one whose terminal took the job's end. "running" while that attempt has not ended, since its own terminal charges it then;
	 * "unattributed" when the lane holds no attempt the record could name, since a report id no terminal used could charge an
	 * outcome the end already charged a second time.
	 */
	chargeLateReceipt(charge: PlacedLateReceipt): PlacedLateCharge {
		if (charge.requireDurableMatch && !charge.attemptId) return "unattributed";
		const attempts = this.lifecycle.getTaskRuntimeSnapshot().attempts;
		const attemptId =
			charge.attemptId ??
			(charge.placement
				? Object.values(attempts).find(
						(attempt) =>
							attempt.dispatch.logicalLaneId === charge.laneId &&
							attempt.dispatch.placement?.idempotencyKey === charge.placement?.idempotencyKey,
					)?.attemptId
				: undefined) ??
			this.lifecycle.getManagedAttempt(charge.laneId)?.attemptId;
		if (attemptId === undefined) return "unattributed";
		const attempt = attempts[attemptId];
		if (
			!attempt ||
			attempt.dispatch.logicalLaneId !== charge.laneId ||
			(charge.placement && attempt.dispatch.placement?.idempotencyKey !== charge.placement.idempotencyKey)
		)
			return "unattributed";
		if (NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(attempt.status)) return "running";
		this.chargeAttemptReceipt(attempt, validUsageReceipt(charge.receipt), charge.requireDurableMatch === true);
		return "charged";
	}

	/** The session receipt and the objective share the admitted attempt's accounting identity. */
	private chargeAttemptReceipt(
		attempt: AttemptRuntimeState,
		receipt: UsageReceipt,
		requireDurableMatch = false,
	): UsageReceipt {
		if (requireDurableMatch && (!linkedInvoiceOwner(attempt.dispatch) || !attempt.lease || !attempt.usageAccounting))
			throw new Error("The placed attempt has no durable invoice accounting generation.");
		const manager = this.deps.getSessionManager();
		const reportId = `managed-worker:${attempt.attemptId}`;
		const { recorded, receipt: received } = recordUsageReceipt(manager, {
			reportId,
			label: "managed-worker",
			...receipt,
		});
		if (requireDurableMatch) {
			if (
				received.costUsd !== receipt.costUsd ||
				received.meteredCostUsd !== receipt.meteredCostUsd ||
				received.totalTokens !== receipt.totalTokens
			)
				throw new Error("The attempt already holds a different usage receipt.");
			const entry = manager.getEntries().find((candidate) => usageReceiptOf(candidate)?.reportId === reportId);
			if (entry && manager.isPersisted() && !manager.isEntryPersisted(entry.id)) manager.flushBufferedEntries();
			if (!entry || !manager.isEntryPersisted(entry.id))
				throw new Error("The final invoice receipt is not yet persisted.");
		}
		if (recorded) this.deps.emit?.({ type: "usage_updated" });
		if (linkedInvoiceOwner(attempt.dispatch) && attempt.lease && attempt.usageAccounting) {
			// An invoiced zero settles a hold even when the executor did not split its billing.
			// An omitted amount, or a synthetic local terminal with no receipt, establishes nothing.
			const meteredCostUsd = received.meteredCostUsd ?? (received.costUsd === 0 ? 0 : undefined);
			const { leaseId, fencingToken } = attempt.lease;
			const generation = attempt.usageAccounting.generations[leaseId];
			if (!generation || generation.fencingToken !== fencingToken)
				throw new Error("Linked receipt lost its admitted usage generation.");
			this.lifecycle.ledger.runtime.recordAttemptUsage(
				{ attemptId: attempt.attemptId, leaseId, fencingToken },
				{
					...generation.reported,
					...(received.costUsd !== undefined ? { costUsd: received.costUsd } : {}),
					...(meteredCostUsd !== undefined ? { meteredCostUsd } : {}),
					...(received.totalTokens !== undefined ? { totalTokens: received.totalTokens } : {}),
				},
			);
		}
		return received;
	}

	/**
	 * Ends a queued managed attempt that never leased: nothing runs for it, so cancelling it settles the record and publishes
	 * the terminal the way a leased end does. Undefined when the cancel found the attempt no longer unleased; that attempt is
	 * then leased or ended, and takes nothing more here.
	 */
	private endUnleased(
		event: Extract<ManagedLaneEvent, { phase: "terminal" }>,
		attempt: AttemptRuntimeState,
	): LaneRecord | undefined {
		// The lifecycle takes the attempt's task here: a managed turn's task is `<lane>:turn:<n>`, not the lane id.
		const outcome = this.lifecycle.cancelUnleased(
			attempt.taskId,
			normalizeWorkerClaimReasonCode(event.reasonCode, "managed_lane_ended"),
			attempt.attemptId,
			typeof event.summary === "string" ? event.summary : undefined,
		);
		if (!outcome.cancelled) return undefined;
		const record = this.lifecycle.getManagedRecord(event.laneId);
		if (!record) throw new Error(`Managed worker '${event.laneId}' was not projected after cancellation.`);
		const notification = this.lifecycle.getTerminalNotification(event.laneId);
		if (notification) this.recordTerminal(record, notification.notificationId);
		appendLaneRecordSnapshot(this.deps.getSessionManager(), record);
		this.releaseRegistration(event.laneId);
		this.protectedPathWatches.delete(event.laneId);
		return record;
	}

	/** Take the dispatch-time fingerprint for one managed worker. Detection only: it can never fail a dispatch. */
	private watchProtectedPaths(laneId: string, worktreeLanePath?: string): void {
		try {
			const watchCwd = worktreeLanePath ?? this.deps.getCwd();
			this.protectedPathWatches.set(laneId, new ProtectedPathWatch(laneId, watchCwd, this.deps.getAgentDir()));
		} catch (error) {
			this.warn(
				`Protected-path watch for managed worker ${laneId} unavailable: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	/**
	 * Lane bookkeeping is best-effort and must never fail the ledger transition that triggered it. Steps
	 * of one managed lane run in the order their reports arrived: a closure that follows a dispatch
	 * closely must find the lane already bound to this worker, never race the binding.
	 */
	private runWorktreeLaneStep(laneId: string, step: () => Promise<void> | undefined): void {
		const previous = this.worktreeLaneSteps.get(laneId) ?? Promise.resolve();
		const next: Promise<void> = previous
			.then(step)
			.catch((error: unknown) => {
				this.warn(
					`Managed worker ${laneId} worktree lane step failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			})
			.finally(() => {
				if (this.worktreeLaneSteps.get(laneId) === next) this.worktreeLaneSteps.delete(laneId);
			});
		this.worktreeLaneSteps.set(laneId, next);
	}

	release(): void {
		for (const laneId of [...this.deregisterByLane.keys()]) this.releaseRegistration(laneId);
		this.protectedPathWatches.clear();
	}

	private ensureRegistration(laneId: string): void {
		if (this.deregisterByLane.has(laneId)) return;
		this.deregisterByLane.set(laneId, registerInFlightWork(this.deps.getAgentDir(), "lane", `managed:${laneId}`));
	}

	private releaseRegistration(laneId: string): void {
		const deregister = this.deregisterByLane.get(laneId);
		this.deregisterByLane.delete(laneId);
		try {
			deregister?.();
		} catch (error) {
			try {
				this.warn(
					`Managed worker ${laneId} reload-blocker deregistration failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			} catch {
				// Teardown must keep releasing sibling registrations even when diagnostics fail.
			}
		}
	}

	/** A replay after a crash between claim append and lifecycle finalization must not duplicate the claim. */
	private hasPersistedClaimForAttempt(claim: WorkerClaim): boolean {
		if (!claim.terminalAttemptId) return false;
		return (
			getWorkerClaimSnapshotForAttempt(
				getActiveSessionBranchEntries(this.deps.getSessionManager()),
				claim.requestId,
				claim.terminalAttemptId,
			) !== undefined
		);
	}

	private compileGrant(
		target: { objectiveId: string; taskId: string; attemptId: string },
		laneId: string,
		dispatch: ManagedLaneDispatch,
	): ExecutionGrant {
		const agentDir = this.deps.getAgentDir();
		const cwd = this.deps.getCwd();
		const compiled = compileManagedProcessExecutionGrant({
			agentDir,
			target,
			laneId,
			authorizationId: dispatch.authorizationId,
			role: "implementer",
			allowedTools: dispatch.allowedTools,
			writePaths: dispatch.writePaths,
			cwd,
			deniedPaths: getPrivateLaneDeniedPaths(cwd, agentDir),
			budget: {
				maxAttempts: 1,
				maxWallClockMs: dispatch.leaseTtlMs,
				...(dispatch.maxCostUsd !== undefined ? { maxCostUsd: dispatch.maxCostUsd } : {}),
			},
		});
		if (!compiled.ok) {
			throw new Error(`Managed worker '${laneId}' execution grant was denied: ${compiled.reasonCodes.join(", ")}`);
		}
		if (remoteLeaderRole(dispatch.profileId) !== undefined && compiled.grant.writePaths.length !== 0)
			throw new Error("Managed remote leaders and helpers require a read-only execution grant.");
		return compiled.grant;
	}
}
