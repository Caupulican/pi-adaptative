/**
 * Live lane registry for autonomous background work (research/worker/learning lanes).
 *
 * This is the first real concurrency tracker behind `AutonomyStatusSnapshot.activeLaneCount`:
 * counts reflect lanes actually running in THIS process, never inferred/faked from historical
 * snapshots. Terminal lane records are persisted separately via `session-lane-record.ts`.
 */

import { deriveWorkerTaskLabel } from "../delegation/worker-task-label.ts";
import {
	AGENT_BINDING_STATUSES,
	type AgentBindingStatus,
	ORCHESTRATION_THINKING_LEVELS,
	type OrchestrationThinkingLevel,
	type WorkerModelRouteSource,
} from "../orchestration/contracts.ts";

export type LaneType = "research" | "worker" | "learning" | "managed-worker";

export type LaneTerminalStatus =
	| "succeeded"
	| "partial"
	| "blocked"
	| "failed"
	| "canceled"
	| "timeout"
	| "budget_exhausted";

export type LaneStatus = "queued" | "running" | LaneTerminalStatus;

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
	/** True when admitted from direct owner chat with a persistent bot. */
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
	 * Process-local, never persisted: why a `queued` lane has not been dispatched by this controller
	 * generation (capacity, dependencies, a write reservation held elsewhere, …). Absent for lanes that
	 * are not queued or whose scheduler has not evaluated them yet.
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
const TERMINAL_STATUSES: readonly string[] = [
	"succeeded",
	"partial",
	"blocked",
	"failed",
	"canceled",
	"timeout",
	"budget_exhausted",
];
const LANE_STATUSES: readonly string[] = ["queued", "running", ...TERMINAL_STATUSES];
const ORCHESTRATION_THINKING_LEVEL_SET: ReadonlySet<string> = new Set(ORCHESTRATION_THINKING_LEVELS);

export function isLaneTerminalStatus(value: unknown): value is LaneTerminalStatus {
	return typeof value === "string" && TERMINAL_STATUSES.includes(value);
}

function isOptionalString(value: unknown): boolean {
	return value === undefined || typeof value === "string";
}

export function isLaneRecord(value: unknown): value is LaneRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	if (typeof record.laneId !== "string" || record.laneId.length === 0) return false;
	if (typeof record.type !== "string" || !LANE_TYPES.includes(record.type)) return false;
	if (typeof record.status !== "string" || !LANE_STATUSES.includes(record.status)) return false;
	if (!isOptionalString(record.label)) return false;
	if (!isOptionalString(record.profileId)) return false;
	if (!isOptionalString(record.modelRef)) return false;
	if (
		record.thinkingLevel !== undefined &&
		(typeof record.thinkingLevel !== "string" || !ORCHESTRATION_THINKING_LEVEL_SET.has(record.thinkingLevel))
	) {
		return false;
	}
	if (!isOptionalString(record.reasonCode)) return false;
	if (!isOptionalString(record.reasonDetail)) return false;
	if (!isOptionalString(record.queuedAt)) return false;
	if (!isOptionalString(record.firstStartedAt) || !isOptionalString(record.startedAt)) return false;
	if (!isOptionalString(record.completedAt)) return false;
	if (record.costUsd !== undefined && (typeof record.costUsd !== "number" || !Number.isFinite(record.costUsd))) {
		return false;
	}
	if (!isOptionalString(record.goalId)) return false;
	if (!isOptionalString(record.evidenceEntryId)) return false;
	if (!isOptionalString(record.worktreeLaneKey)) return false;
	if (
		record.agentStatus !== undefined &&
		!AGENT_BINDING_STATUSES.some((candidate) => candidate === record.agentStatus)
	) {
		return false;
	}
	if (!isOptionalString(record.agentId)) return false;
	if (record.attemptId !== undefined && (typeof record.attemptId !== "string" || record.attemptId.length === 0)) {
		return false;
	}
	if (!isOptionalString(record.waitReason)) return false;
	if (!isOptionalString(record.outcomeText)) return false;
	if (record.ownerDirect !== undefined && record.ownerDirect !== true) return false;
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

	/**
	 * The tracker's one mint point: every new record is built and registered here, so the label is
	 * bounded once and no entry point can persist a record shaped differently from the others.
	 */
	private _mint(args: {
		laneId: string;
		type: LaneType;
		status: LaneStatus;
		startedAt?: string;
		label?: string;
		goalId?: string;
		worktreeLaneKey?: string;
	}): LaneRecord {
		const record: LaneRecord = { laneId: args.laneId, type: args.type, status: args.status };
		if (args.status === "queued") record.queuedAt = this._now();
		if (args.startedAt !== undefined) record.startedAt = args.startedAt;
		const label = args.label === undefined ? undefined : deriveWorkerTaskLabel(args.label, "");
		if (label) record.label = label;
		if (args.goalId !== undefined) record.goalId = args.goalId;
		if (args.worktreeLaneKey !== undefined) record.worktreeLaneKey = args.worktreeLaneKey;
		this._lanes.set(record.laneId, record);
		this._onChange?.();
		return { ...record };
	}

	enqueue(args: { type: LaneType; label?: string; goalId?: string; worktreeLaneKey?: string }): LaneRecord {
		return this._mint({ ...args, laneId: `${args.type}-${this._nextLaneNumber++}`, status: "queued" });
	}

	/** Restore an exact durable projection without minting a replacement logical id or timestamp. */
	restore(record: LaneRecord): LaneRecord {
		const restored = { ...record };
		this._lanes.set(restored.laneId, restored);
		const suffix = /-(\d+)$/.exec(restored.laneId)?.[1];
		if (suffix) this.ensureCounterAtLeast(Number(suffix) + 1);
		this._evictOldTerminal();
		this._onChange?.();
		return { ...restored };
	}

	/** Start or restart a caller-named lane. The supplied id is its durable logical identity. */
	startNamed(args: {
		laneId: string;
		type: LaneType;
		label?: string;
		goalId?: string;
		worktreeLaneKey?: string;
	}): LaneRecord {
		if (!args.laneId) throw new TypeError("A named lane requires a non-empty laneId.");
		const record = this._mint({ ...args, status: "running", startedAt: this._now() });
		const suffix = /-(\d+)$/.exec(record.laneId)?.[1];
		if (suffix) this.ensureCounterAtLeast(Number(suffix) + 1);
		return record;
	}

	markRunning(laneId: string): LaneRecord | undefined {
		const record = this._lanes.get(laneId);
		if (record?.status !== "queued") return undefined;
		const next = { ...record, status: "running" as const, startedAt: this._now() };
		this._lanes.set(laneId, next);
		this._onChange?.();
		return { ...next };
	}

	start(args: { type: LaneType; label?: string; goalId?: string; worktreeLaneKey?: string }): LaneRecord {
		return this._mint({
			...args,
			laneId: `${args.type}-${this._nextLaneNumber++}`,
			status: "running",
			startedAt: this._now(),
		});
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
		return { ...next };
	}

	getActiveCount(type?: LaneType): number {
		let count = 0;
		for (const record of this._lanes.values()) {
			if (isLaneTerminalStatus(record.status)) continue;
			if (type !== undefined && record.type !== type) continue;
			count++;
		}
		return count;
	}

	getRunningCount(type?: LaneType): number {
		let count = 0;
		for (const record of this._lanes.values()) {
			if (record.status !== "running") continue;
			if (type !== undefined && record.type !== type) continue;
			count++;
		}
		return count;
	}

	getRecords(): LaneRecord[] {
		return [...this._lanes.values()].map((record) => ({ ...record }));
	}

	getRecord(laneId: string): LaneRecord | undefined {
		const record = this._lanes.get(laneId);
		return record ? { ...record } : undefined;
	}
}
