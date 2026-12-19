/**
 * The fleet scheduler's shared contract: what a planner, a leader or the delegate tool hands it, what it answers, and the
 * room it reports back. Every term here is a code fact; the scheduler never asks a model whether there is room.
 */

import type { TaskBrief } from "../../kernel/comms-records.ts";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import type {
	HarnessCapability,
	OrchestrationThinkingLevel,
	RiskBudget,
	WorkerRole,
} from "../orchestration/contracts.ts";
import type { WorkerReceiptOrigin } from "../orchestration/worker-receipt-origin.ts";
import type { PlacementCapacitySource } from "../placement/capacity-source.ts";
import type { Placement } from "../placement/placement-types.ts";
import type { PlanNodeDemand } from "../plan/plan-graph.ts";
import type { RemoteBackendPort } from "./remote-admit.ts";

export type WeightClass = "probe" | "read" | "write" | "heavy";
/** The session scopes this key through the same worker command identity as direct starts. */
export function fleetWorkerReplayKey(idempotencyKey: string): string {
	return `fleet:${idempotencyKey}`;
}
export type ExecutionBackend = "in_process_lane" | "child_process" | "remote";
export type FleetWaitReason =
	| "provider_room"
	| "account_window"
	| "provider_outage"
	| "machine_memory"
	| "machine_heap"
	| "machine_cpu"
	| "machine_fds"
	| "machine_disk"
	| "projection_room"
	| "cost_budget"
	| "safety_ceiling"
	| "write_reservation"
	| "dependencies"
	| "foreground"
	| "fleet_stopped"
	| "fairness"
	| "placement_room"
	| "placement_offline"
	| "objective_paused"
	| "runtime_generation"
	| "preflight";
export type FleetRefusalCode =
	| "account_window"
	| "provider_outage"
	| "budget"
	| "placement"
	| "ceiling"
	| "authority_digest_mismatch"
	| "projection_capacity"
	/** The worker's own start preparation refused it (directory, task fitness, authority, a replay conflict). */
	| "preflight";

/**
 * The blocker codes a fleet refusal carries. The full `BlockerCode` union belongs to `delegation/worker-outcome.ts`; this is
 * the subset the fleet produces, each a member of that union, so the refusal widens to it without a mapping.
 */
export type FleetBlockerCode =
	| "provider_quota"
	| "provider_transient"
	| "budget_exhausted"
	| "placement_unreachable"
	| "capacity_unavailable"
	| "owner_authority_required"
	| "preflight_failed";

/** What a plan node demands of the fleet: defined once in `plan/plan-graph.ts`, re-exported for the fleet's readers. */
export type { PlanNodeDemand };

export type FleetPriority = 0 | 1 | 2 | 3;

/** A lane's place in its flow's order (`fleet-queue.ts`): its base priority, and whether it is on a plan's critical path. */
export interface FleetRank {
	readonly priority: FleetPriority;
	readonly criticalPath: boolean;
}

export interface FleetDispatch {
	/** plan:<planId>:<nodeId>:v<version> | escalation:<outcomeId>:r<rung> | adhoc:<toolCallId> */
	idempotencyKey: string;
	demand: PlanNodeDemand;
	/** At most 16 KiB. */
	instructions: string;
	brief?: TaskBrief;
	/** Repository-relative. */
	writeScope: readonly string[];
	isolation: "shared" | "worktree";
	requirementIds: readonly string[];
	/** Display mirror only. */
	dependsOnTaskIds: readonly string[];
	thinking: "inherit" | "raise_one" | OrchestrationThinkingLevel;
	/** Explicit or pinned; otherwise a route set is computed. */
	model?: { provider: string; modelId: string };
	plan?: { planId: string; version: number; nodeId: string };
	/**
	 * A plan step: the input the version that stated it serves (`planNodeOrigin`), so the step's attempts serve it rather
	 * than the transcript leaf the step happens to be released at. Absent for every other dispatch.
	 */
	receiptOrigin?: WorkerReceiptOrigin;
	/**
	 * A plan step whose predecessors' work a third party's words reached: the origin of the first such predecessor attempt
	 * (`planStepTurnOrigin`), so the step that reads their reports carries the taint. An attempt's own record, so its kind and
	 * fields are the ones every reader of an attempt's dispatch already parses. Absent for every other dispatch.
	 */
	turnOrigin?: TurnOriginRecord;
	/**
	 * An escalation rung's rerun. `writeScope` and `pinned` are relative to the original attempt's own cwd (the cwd entry
	 * itself is ".") and are rebuilt against the session cwd when the rerun is requested.
	 */
	escalation?: {
		outcomeId: string;
		rung: 1 | 2;
		authorityDigest: string;
		previousPlacement: Placement;
		requirementIds: string[];
		notBefore?: string;
		/** Completed sources only: the rerun is a successor task that supersedes the source. */
		supersedesTaskId?: string;
		/** A non-completed source whose agent is still registered: the rerun is a new attempt of this task. */
		attemptOfTaskId?: string;
		/**
		 * The source task's acceptance criteria, carried with `attemptOfTaskId`: the rerun states the same criteria the
		 * task was created with, so the ledger's identity check compares equal. Absent for every other rung.
		 */
		acceptanceCriterionIds?: readonly string[];
		pinned: EscalationPinnedAuthority;
	};
	/** Brokered starts. */
	delegation?: { objectiveId: string; leaderAttemptId: string };
	/**
	 * A plan verify step: the review run's anchor, the first worker result the step checks (`orchestration/plan-review-subjects.ts`),
	 * and the checkout to inspect. Review a worker in its lane until landing. A review of the merge needs the session
	 * checkout containing the combined changes, even when its first subject worked in a separate lane.
	 * Absent for every other dispatch.
	 */
	verification?: {
		readonly subjectTaskId: string;
		readonly subjectAttemptId: string;
		readonly directory?: string;
		readonly reviewedSubjectTasks?: readonly { readonly taskId: string; readonly attemptId: string }[];
		readonly reviewedFiles?: readonly string[];
		readonly subjectModels?: ReadonlyArray<{ readonly provider: string; readonly modelId: string }>;
	};
}

/**
 * The authority an escalation's original attempt was admitted with, rebuilt into the rerun's request. What the outcome was
 * recorded under is this set plus the write and read scope; an admission that rebuilds to another authority is refused.
 */
export interface EscalationPinnedAuthority {
	/** The registered profile the original ran under; absent when it was compiled from an adaptive profile. */
	readonly profileId?: string;
	/** The role, capabilities and tools compiled for an adaptive original when no registered profile id carries them. */
	readonly role?: WorkerRole;
	readonly capabilities?: readonly HarnessCapability[];
	readonly toolNames?: readonly string[];
	readonly parentAgentId?: string;
	readonly botSoul?: string;
	readonly readOnly: boolean;
	readonly shellReadOnly?: boolean;
	/**
	 * Where the original's cwd sat: `"lane"` for a worktree lane, else relative to the session cwd (`"."` for the session
	 * root) or an absolute path outside it. The rerun is admitted under the same placement, so its scopes and digest match.
	 */
	readonly location: string;
	/**
	 * The original worktree lane's directory when the rerun reuses that lane in place (a read-only review inspecting it, or a
	 * new attempt of the same worker continuing its conversation there); absent when a fresh worktree lane is isolated instead.
	 */
	readonly laneDirectory?: string;
	/** The original selected its workspace explicitly, including when it equals the session root. */
	readonly workspaceFocused?: true;
	/** Original workspace relative to its lane root, used to recreate it in a fresh lane. */
	readonly freshLaneWorkspace?: string;
	/** Read roots relative to the original's cwd; absent keeps the default read scope. */
	readonly readScope?: readonly string[];
	readonly budget: RiskBudget;
	/** Who wrote the original's words (a third party's taint): carried so a rerun never launders it. */
	readonly turnOrigin?: TurnOriginRecord;
	/** Where the original's result is delivered: carried so a rerun answers the same parent. */
	readonly receiptOrigin?: WorkerReceiptOrigin;
}

export type AdmitDecision =
	| {
			kind: "run";
			taskId: string;
			attemptId: string;
			laneId: string;
			backend: ExecutionBackend;
			accountKey: string;
			modelRef: string;
			weight: WeightClass;
	  }
	| {
			kind: "queued";
			taskId: string;
			attemptId: string;
			laneId: string;
			reason: FleetWaitReason;
			detail: string;
			etaMs?: number;
			/** When the room term holding it reopens, when known (a recorded reset, a budget period, a spend window). */
			retryAt?: number;
	  }
	| FleetRefusal;

export interface FleetRefusal {
	readonly kind: "refused";
	readonly reason: FleetRefusalCode;
	readonly blocker: FleetBlockerCode;
	readonly retryAt?: number;
	readonly retryAtBasis?: "recorded_reset" | "budget_period" | "backoff";
	readonly detail: string;
}

/** The answer of `prepare`: the dispatch is prepared and `admit` materializes it synchronously, or it is refused. */
export type PrepareDecision = { readonly kind: "prepared" } | FleetRefusal;

export type FleetScope =
	| { kind: "lane"; laneId: string }
	| { kind: "plan"; planId: string }
	| { kind: "subtree"; subtreeId: string }
	| { kind: "objective"; objectiveId: string }
	| { kind: "all" };

export interface RoomQuery {
	objectiveId: string;
	subtreeId?: string;
	weight: WeightClass;
}

export interface RoomSnapshot {
	readonly runnableNow: number;
	readonly readyWindowFree: number;
	readonly queued: number;
	readonly throughputPerMin: number;
	etaMs(additional: number): number;
	readonly limitedBy?: FleetWaitReason;
	readonly perAccount: readonly { accountKey: string; room: number; retryAt?: number }[];
	readonly revision: number;
}

export interface ShareSpec {
	subtreeId: string;
	parentSubtreeId: string;
	weight: number;
	maxConcurrent?: number;
}

export interface FleetScheduler {
	/**
	 * The asynchronous half of a start, run before `admit`. A local start: admission resolution, the worker's directory and
	 * task fitness, its authority and contract. A remote-machine start: the registered remote backend's job offer. Idempotent
	 * on the dispatch's key (a second call while one is prepared, or after its task exists, answers `prepared` again). A
	 * prepared dispatch that is never admitted is released by `cancel`, `releasePrepared`, `stop` or the scheduler's
	 * disposal. Other placements prepare nothing and answer `prepared`.
	 */
	prepare(dispatch: FleetDispatch, placement: Placement, signal?: AbortSignal): Promise<PrepareDecision>;
	/**
	 * Synchronous and idempotent on the dispatch's key; queued and run mean the task and attempt are materialized. A local
	 * or remote-machine dispatch must be prepared first; an unprepared local one is refused with reason `preflight`.
	 */
	admit(dispatch: FleetDispatch, placement: Placement): AdmitDecision;
	/** Releases one prepared dispatch (its allocation returns); a key not prepared is ignored. */
	releasePrepared(idempotencyKey: string): void;
	/** Whether a remote-machine backend is registered: a must-pinned plan step waits on it, and runs here without one. */
	hasRemoteBackend(): boolean;
	/** Linked machines a read-only plan step may go to now: online, not held, taking jobs, a free slot. */
	placementCandidates(): readonly { readonly machineId: string; readonly slots: number }[];
	/** The linked machine a placed job for this idempotency key already exists on, if any: a replay returns to it. */
	boundMachine(idempotencyKey: string): string | undefined;
	/** Fires when any placement capacity source changes. */
	subscribeCandidates(onChange: () => void): () => void;
	/** Registers the session's remote-machine backend; the returned function unregisters it when it is still registered. */
	registerRemoteBackend(port: RemoteBackendPort): () => void;
	cancel(scope: FleetScope, reasonCode: string): void;
	stop(): void;
	resume(): void;
	room(query: RoomQuery): RoomSnapshot;
	/** Fires when execution room crosses zero, doubles or halves, or the ready window crosses zero, coalesced per microtask. */
	subscribeRoom(query: RoomQuery, onChange: (snapshot: RoomSnapshot) => void): () => void;
	/** A DRR subtree flow. */
	openShare(spec: ShareSpec): void;
	/** Cancels the share's queued members. */
	closeShare(subtreeId: string, reasonCode: string): void;
	registerCapacitySource(source: PlacementCapacitySource): () => void;
}

/**
 * The input a dispatch's work serves: an escalation rerun's original's (so the rerun answers the same parent), else the
 * dispatch's own (a plan step's stated origin). One reading for a local start and a placement on another machine.
 */
export function dispatchReceiptOrigin(
	dispatch: Pick<FleetDispatch, "receiptOrigin" | "escalation">,
): WorkerReceiptOrigin | undefined {
	return dispatch.escalation?.pinned.receiptOrigin ?? dispatch.receiptOrigin;
}

/**
 * Who wrote the words a dispatch's work reads, when a third party did: an escalation rerun's original's, else the dispatch's
 * own (a plan step's predecessors'). One reading for a local start and a placement on another machine.
 */
export function dispatchTurnOrigin(
	dispatch: Pick<FleetDispatch, "turnOrigin" | "escalation">,
): TurnOriginRecord | undefined {
	return dispatch.escalation?.pinned.turnOrigin ?? dispatch.turnOrigin;
}

/**
 * The fleet subtree a worker lane is charged to: its parent agent's id, or the session root subtree "" when it has no
 * parent. The one derivation the queue's lane flow and a plan step's demand both read, so a prepared dispatch and its
 * queued lane always carry the same subtree.
 */
export function laneSubtreeId(parentAgentId: string | undefined): string {
	return parentAgentId ?? "";
}

/**
 * The service one dispatch of a class charges its flow in the fleet queue (`fleet-queue.ts`, divided by the flow's weight): a
 * heavy node is charged eight probes' worth.
 */
export const WEIGHT_CLASS_COST: Readonly<Record<WeightClass, number>> = { probe: 1, read: 2, write: 4, heavy: 8 };

/** One term of the room formula: how many more nodes it admits, the wait key that wakes it, and when it reopens. */
export interface RoomTerm {
	readonly reason: FleetWaitReason;
	readonly room: number;
	/** Shared units for a mixed-model batch when one admission can spend more than one unit. */
	readonly projectedUnits?: { readonly available: number; readonly perStart: number };
	/** The resource a waiter on this term is indexed under: `account:<key>`, `machine:memory`, `ceiling:running`, ... */
	readonly waitKey: string;
	readonly retryAt?: number;
	/** Plain words for the binding term, read by a status view; ids and counts only. */
	readonly detail: string;
}

/** The fleet's answer for one local dispatch: room, or the binding term it waits on. */
export type FleetRoomDecision =
	| { readonly ok: true; readonly room: number }
	| { readonly ok: false; readonly term: RoomTerm };
