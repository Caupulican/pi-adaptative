/**
 * Live lane registry for autonomous background work (research/worker/learning lanes).
 *
 * This is the first real concurrency tracker behind `AutonomyStatusSnapshot.activeLaneCount`:
 * counts reflect lanes actually running in THIS process, never inferred/faked from historical
 * snapshots. Terminal lane records are persisted separately via `session-lane-record.ts`.
 */

import { getL2bRuntimePort } from "../../kernel/l2b-runtime-ports.ts";
import {
	AGENT_BINDING_STATUSES,
	type AgentBindingStatus,
	ORCHESTRATION_THINKING_LEVELS,
	type OrchestrationThinkingLevel,
	type WorkerModelRouteSource,
} from "../../kernel/orchestration-contracts.ts";
import { isRecordObject } from "../util/value-guards.ts";

export type LaneType = "research" | "worker" | "learning" | "managed-worker";

const ACTIVE_LANE_STATUSES = ["queued", "running"] as const;
const TERMINAL_STATUSES = [
	"succeeded",
	"partial",
	"blocked",
	"failed",
	"canceled",
	"timeout",
	"budget_exhausted",
] as const;

type ActiveLaneStatus = (typeof ACTIVE_LANE_STATUSES)[number];
export type LaneTerminalStatus = (typeof TERMINAL_STATUSES)[number];
export type LaneStatus = ActiveLaneStatus | LaneTerminalStatus;

/** An open worker lane can retain an attempt while it is not executing. */
export const WORKER_LANE_WAITS = ["leased", "suspended", "resuming", "verification"] as const;
export type WorkerLaneWait = (typeof WORKER_LANE_WAITS)[number];

export function isWorkerLaneWait(value: unknown): value is WorkerLaneWait {
	return WORKER_LANE_WAITS.some((wait) => value === wait);
}

export interface LaneRecord {
	laneId: string;
	type: LaneType;
	status: LaneStatus;
	/** Bounded human-readable work label retained across session resume. */
	label?: string;
	/** Owner-authored profile that fixed the worker's model, thinking, tools, and budget. */
	profileId?: string;
	/** Effective provider/model admitted into the immutable worker execution contract. */
	modelRef?: string;
	/** Effective thinking level admitted with modelRef. */
	thinkingLevel?: OrchestrationThinkingLevel;
	reasonCode?: string;
	/** Bounded host diagnostic accompanying a cancellation reason. */
	reasonDetail?: string;
	queuedAt?: string;
	startedAt?: string;
	/** Durable execution start, distinct from the lease timestamp on a worker lane. */
	firstStartedAt?: string;
	completedAt?: string;
	costUsd?: number;
	goalId?: string;
	evidenceEntryId?: string;
	/**
	 * Worktree-sync lane key this lane record was correlated to at dispatch (set only for a
	 * managed external lane whose fire_task carried a `worktreeLane` -- see `collaboration-dispatch.ts`'s
	 * `createLaneWorktree`). Optional so every pre-existing record/caller keeps compiling and
	 * behaving unchanged; `undefined` for a lane never bound to a worktree-sync lane.
	 */
	worktreeLaneKey?: string;
	/**
	 * Binding status of the logical agent that owns the selected attempt, projected from durable
	 * orchestration state. A retired agent has no session left to resume: the record stays for
	 * status, review, evidence, and recovery, but it is no longer a retained Team session. Absent
	 * for lanes that never had a logical agent.
	 */
	agentStatus?: AgentBindingStatus;
	/** Exact attempt's wait, independent of the shared agent's next assignment. */
	workerWait?: WorkerLaneWait;
	/** True when admitted from direct owner chat with a bot or group. */
	ownerDirect?: true;
	/**
	 * Durable identity of the logical agent that owns this lane's selected attempt. A persistent
	 * specialist owns one lane per task it has taken, so this is what groups those lanes into one
	 * agent. Absent for a lane whose attempt never belonged to a logical agent.
	 */
	agentId?: string;
	/**
	 * Durable identity of the exact attempt (generation) this record projects. A lane can run several
	 * generations; terminal observation and delivery identify each by this id. Absent on records that
	 * predate it or do not come from an orchestration attempt.
	 */
	attemptId?: string;
	/**
	 * Process-local, never persisted: why the scheduler has not dispatched a first attempt or a
	 * suspended attempt waiting to resume (capacity, dependencies, a write reservation, …).
	 */
	waitReason?: string;
	/** Who chose the worker's model (contract, inherited, model_pin, profile, authority); never the router. */
	routeSource?: WorkerModelRouteSource;
	/** The pin policy layer behind a `model_pin` route. */
	routePinSource?: string;
	/** The recorded outcome of this attempt in plain words (status, blocker, next step); no ids or codes. */
	outcomeText?: string;
}

const LANE_TYPES: readonly string[] = ["research", "worker", "learning", "managed-worker"];
const ORCHESTRATION_THINKING_LEVEL_SET: ReadonlySet<string> = new Set(ORCHESTRATION_THINKING_LEVELS);

export function isActiveLaneStatus(value: unknown): value is ActiveLaneStatus {
	return (ACTIVE_LANE_STATUSES as readonly unknown[]).includes(value);
}

type WorkerLaneState = Pick<LaneRecord, "status" | "workerWait" | "agentStatus" | "reasonCode">;

/** Older records carry only the shared agent binding. Never apply its state to a finished task. */
export function workerHold({ status, workerWait, agentStatus }: WorkerLaneState): WorkerLaneWait | undefined {
	if (status !== "running") return undefined;
	return workerWait ?? (agentStatus === "suspended" || agentStatus === "resuming" ? agentStatus : undefined);
}

export const WORKER_RETRY_PREFIX = "retry_scheduled:";

/** A resumed attempt can retain its earlier suspension reason until a new result arrives. */
export function workerLaneReason(record: WorkerLaneState): string | undefined {
	if (record.status === "running" && record.reasonCode?.startsWith(WORKER_RETRY_PREFIX)) {
		const hold = workerHold(record);
		if (hold !== "suspended" && hold !== "resuming") return undefined;
	}
	return record.reasonCode;
}

export function isDelegatedWorkerLane(record: LaneRecord): boolean {
	return record.type === "worker" || record.type === "managed-worker";
}

/** All task lanes in a status query, or the current assignment per specialist in a live view. */
export function countWorkerLanes(records: readonly LaneRecord[]) {
	const counts = { running: 0, queued: 0, leased: 0, suspended: 0, resuming: 0, verification: 0, terminal: 0 };
	for (const record of records) {
		if (!isDelegatedWorkerLane(record)) continue;
		if (isActiveLaneStatus(record.status)) counts[workerHold(record) ?? record.status]++;
		else counts.terminal++;
	}
	return counts;
}

export function isLaneTerminalStatus(value: unknown): value is LaneTerminalStatus {
	return (TERMINAL_STATUSES as readonly unknown[]).includes(value);
}

function isOptionalString(value: unknown): boolean {
	return value === undefined || typeof value === "string";
}

export function isLaneRecord(value: unknown): value is LaneRecord {
	if (!isRecordObject(value)) return false;
	if (typeof value.laneId !== "string" || value.laneId.length === 0) return false;
	if (typeof value.type !== "string" || !LANE_TYPES.includes(value.type)) return false;
	const status = value.status;
	if (!isActiveLaneStatus(status) && !isLaneTerminalStatus(status)) return false;
	if (
		value.workerWait !== undefined &&
		(status !== "running" ||
			(value.type !== "worker" && value.type !== "managed-worker") ||
			!isWorkerLaneWait(value.workerWait))
	)
		return false;
	if (!isOptionalString(value.label)) return false;
	if (!isOptionalString(value.profileId)) return false;
	if (!isOptionalString(value.modelRef)) return false;
	if (
		value.thinkingLevel !== undefined &&
		(typeof value.thinkingLevel !== "string" || !ORCHESTRATION_THINKING_LEVEL_SET.has(value.thinkingLevel))
	) {
		return false;
	}
	if (!isOptionalString(value.reasonCode)) return false;
	if (!isOptionalString(value.reasonDetail)) return false;
	if (!isOptionalString(value.queuedAt)) return false;
	if (!isOptionalString(value.firstStartedAt) || !isOptionalString(value.startedAt)) return false;
	if (!isOptionalString(value.completedAt)) return false;
	if (value.costUsd !== undefined && (typeof value.costUsd !== "number" || !Number.isFinite(value.costUsd))) {
		return false;
	}
	if (!isOptionalString(value.goalId)) return false;
	if (!isOptionalString(value.evidenceEntryId)) return false;
	if (!isOptionalString(value.worktreeLaneKey)) return false;
	if (
		value.agentStatus !== undefined &&
		!AGENT_BINDING_STATUSES.some((candidate) => candidate === value.agentStatus)
	) {
		return false;
	}
	if (!isOptionalString(value.agentId)) return false;
	if (value.attemptId !== undefined && (typeof value.attemptId !== "string" || value.attemptId.length === 0)) {
		return false;
	}
	if (!isOptionalString(value.waitReason)) return false;
	if (!isOptionalString(value.outcomeText)) return false;
	if (value.ownerDirect !== undefined && value.ownerDirect !== true) return false;
	return true;
}

export function cloneLaneRecordForStorage(record: LaneRecord): LaneRecord {
	return { ...record };
}

/** Terminal records kept in memory for diagnostics; older ones are evicted (the session log holds history). */
const MAX_TERMINAL_LANES_IN_MEMORY = 100;

export class LaneTracker {
	private readonly _lanes = new Map<string, LaneRecord>();
	private _nextLaneNumber = 1;
	private readonly _now: () => string;
	private readonly _onChange: (() => void) | undefined;
	constructor(options?: { now?: () => string; onChange?: () => void }) {
		this._now = options?.now ?? (() => new Date().toISOString());
		this._onChange = options?.onChange;
	}

	/** Seed the id counter (e.g. from persisted lane records) so resumed sessions don't reuse ids. */
	ensureCounterAtLeast(next: number): void {
		if (Number.isFinite(next) && next > this._nextLaneNumber) {
			this._nextLaneNumber = Math.floor(next);
		}
	}
	private _evictOldTerminal(): void {
		let terminal = 0;
		for (const record of this._lanes.values()) {
			if (isLaneTerminalStatus(record.status)) terminal++;
		}
		if (terminal <= MAX_TERMINAL_LANES_IN_MEMORY) return;
		// Map iteration is insertion-ordered: drop oldest terminal records first.
		for (const [laneId, record] of this._lanes) {
			if (terminal <= MAX_TERMINAL_LANES_IN_MEMORY) break;
			if (isLaneTerminalStatus(record.status)) {
				this._lanes.delete(laneId);
				terminal--;
			}
		}
	}
	start(args: { type: LaneType; label?: string; goalId?: string; worktreeLaneKey?: string }): LaneRecord {
		const record: LaneRecord = {
			laneId: `${args.type}-${this._nextLaneNumber++}`,
			type: args.type,
			status: "running",
			startedAt: this._now(),
		};
		const label = args.label === undefined ? undefined : getL2bRuntimePort().deriveWorkerTaskLabel(args.label, "");
		if (label) record.label = label;
		if (args.goalId !== undefined) record.goalId = args.goalId;
		if (args.worktreeLaneKey !== undefined) record.worktreeLaneKey = args.worktreeLaneKey;
		this._lanes.set(record.laneId, record);
		this._onChange?.();
		return cloneLaneRecordForStorage(record);
	}
	complete(
		laneId: string,
		args: { status: LaneTerminalStatus; reasonCode?: string; costUsd?: number; evidenceEntryId?: string },
	): LaneRecord | undefined {
		const record = this._lanes.get(laneId);
		if (!record || isLaneTerminalStatus(record.status)) return undefined;
		const next: LaneRecord = {
			...record,
			status: args.status,
			completedAt: this._now(),
		};
		if (args.reasonCode !== undefined) next.reasonCode = args.reasonCode;
		if (args.costUsd !== undefined) next.costUsd = args.costUsd;
		if (args.evidenceEntryId !== undefined) next.evidenceEntryId = args.evidenceEntryId;
		this._lanes.set(laneId, next);
		this._evictOldTerminal();
		this._onChange?.();
		return cloneLaneRecordForStorage(next);
	}
	getRecords(): LaneRecord[] {
		return Array.from(this._lanes.values(), cloneLaneRecordForStorage);
	}
}
