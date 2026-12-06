/**
 * Empirical active-work proactivity controller: while background workers or background tools run and the foreground
 * model sits idle, injects bounded "[proactive-angle]" turns inviting read-only empirical exploration of uncovered
 * angles outside reserved worker write scopes, with strict anti-deadlock, anti-uprising, and no-promotion brakes.
 */

import {
	PARENT_INPUT_WAKE_CUSTOM_TYPE,
	type ParentInputMode,
	type PersistedParentInput,
	PROACTIVE_ANGLE_CUSTOM_TYPE,
	parentInputOf,
} from "../../kernel/session/parent-input-ledger.ts";
import type { SessionEntry } from "../../kernel/session/session-entries.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import type { LaneRecord } from "../autonomy/lane-tracker.ts";
import type { BackgroundToolTaskRecord } from "../background-tool-task-controller.ts";
import { captureWorkerReceiptOrigin } from "../delegation/worker-receipt-origin.ts";
import type { GoalState } from "../goals/goal-state.ts";
import type { TaskRuntimeProjection } from "../orchestration/task-runtime-state.ts";
import { isOwnerSpokenInputId } from "../owner-input-ledger.ts";
import type { ParentInputDelivery, ParentInputDeliveryOptions, ParentInputReceipt } from "../parent-input-delivery.ts";
import { truncateWithEllipsis } from "../provider-tool-text.ts";
import { getActiveSessionBranchEntries } from "../session-snapshot.ts";
import type { SessionCapabilities } from "../session-standing.ts";
import { strictCanonicalDigest } from "../steering/canonical.ts";
import { messageContentText } from "../util/message-content-text.ts";
import { SYSTEM_TIMER_PORT, type TimerPort } from "../util/timer-port.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import type { ProactivityControllerSettingsSource } from "./proactivity-controller.ts";

export { PROACTIVE_ANGLE_CUSTOM_TYPE };
export const NO_ADDITIONAL_ANGLE_MARKER = "no_additional_angle";

const MAX_RESERVED_WRITE_PATHS_SHOWN = 24;

export interface ActiveInFlightWorker {
	readonly id: string;
	readonly summary: string;
	readonly writeScope: readonly string[];
}

export interface ActiveInFlightTool {
	readonly id: string;
	readonly label: string;
}

export interface ActiveInFlightWorkSnapshot {
	readonly workers: readonly ActiveInFlightWorker[];
	readonly backgroundTools: readonly ActiveInFlightTool[];
	readonly hasPendingHandoff: boolean;
}

export interface ActiveWorkProactivityDeps {
	isDisposed(): boolean;
	readonly standing: Pick<SessionCapabilities, "runsProactiveReview">;
	isForegroundBusy(): boolean;
	getSessionId(): string;
	getSessionManager(): SessionManager;
	getSettingsManager(): Pick<ProactivityControllerSettingsSource, "getProactivitySettings">;
	getGoalStateSnapshot(): GoalState | undefined;
	subscribeForegroundActivity(listener: () => void): () => void;
	getInFlightWorkSnapshot?(): ActiveInFlightWorkSnapshot;
	hasPendingOwnerInput?(): boolean;
	isToolReadOnly?(toolName: string): boolean | undefined;
	isToolBuiltin?(toolName: string): boolean;
	deliverParentInput(input: ParentInputDelivery, options?: ParentInputDeliveryOptions): Promise<ParentInputReceipt>;
	timers?: TimerPort;
}

export interface ActiveWorkProactivityOutcome {
	readonly started: boolean;
	readonly skipReason?: string;
	readonly workEpochKey?: string;
	readonly angleIndex?: number;
}

const EMPTY_IN_FLIGHT_SNAPSHOT: ActiveInFlightWorkSnapshot = {
	workers: [],
	backgroundTools: [],
	hasPendingHandoff: false,
};

export type ProactiveAngleKind = "ideation" | "boundary_audit" | "verification_prep";

export interface ProactiveAnglePlan {
	readonly kind: ProactiveAngleKind;
	readonly label: string;
}

export function resolveProactiveAnglePlan(angleIndex: number, maxAngles: number): ProactiveAnglePlan {
	if (angleIndex <= 1 && maxAngles <= 1) {
		return { kind: "ideation", label: "Out-of-the-box empirical ideation & boundary audit" };
	}
	if (angleIndex <= 1) {
		return { kind: "ideation", label: "Out-of-the-box empirical ideation & framing challenge" };
	}
	if (angleIndex === 2) {
		return { kind: "boundary_audit", label: "Empirical caller, invariant & sibling-defect audit" };
	}
	return { kind: "verification_prep", label: "Failure-mode, integration & edge-case stress prep" };
}

const ALLOWED_PROACTIVE_ANGLE_LOCAL_INSPECTION_TOOLS = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"repo_read",
	"lookup",
	"artifact_retrieve",
	"decision_ledger_read",
	"skill",
	"skill_audit",
]);
const ALLOWED_PROACTIVE_ANGLE_COORDINATION_READ_TOOLS = new Set(["peer"]);
const READ_ONLY_PEER_ACTIONS = new Set(["options", "status", "obligations"]);

/**
 * Host-enforced tool policy for `[proactive-angle]` wakes: built-in local read-only empirical
 * inspection only via explicit positive allowlist (plus read-only `peer` status queries), blocking
 * mutations, schema expansion/script execution (`tool_search`/`codemode`), `tool_task`, outbound
 * web access (`webfetch`/`web_search`), `systemone`, non-builtin tool overrides, and orchestration tools.
 */
export function enforceProactiveAngleToolPolicy(
	toolName: string,
	args: unknown,
	isReadOnly: boolean | undefined,
	isBuiltinSource = true,
): { block: true; reason: string } | undefined {
	const isAllowedLocalTool = ALLOWED_PROACTIVE_ANGLE_LOCAL_INSPECTION_TOOLS.has(toolName);
	const isAllowedCoordinationTool = ALLOWED_PROACTIVE_ANGLE_COORDINATION_READ_TOOLS.has(toolName);
	if (
		isReadOnly !== true ||
		!isBuiltinSource ||
		(!isAllowedLocalTool && !isAllowedCoordinationTool) ||
		(toolName === "peer" &&
			!(isPlainRecord(args) && typeof args.action === "string" && READ_ONLY_PEER_ACTIONS.has(args.action)))
	) {
		return {
			block: true,
			reason: `Active-work proactive-angle turns are read-only and non-blocking; tool '${toolName}' is not permitted.`,
		};
	}
	return undefined;
}

export type ProactiveAngleWakeInput =
	| { readonly customType?: string; readonly message?: { readonly customType?: string } }
	| undefined;

/** True iff every entry in a committed turn-wake batch is a `[proactive-angle]` prompt. */
export function isPureProactiveAngleWake(inputs: readonly ProactiveAngleWakeInput[]): boolean {
	return (
		inputs.length > 0 &&
		inputs.every((input) => (input?.customType ?? input?.message?.customType) === PROACTIVE_ANGLE_CUSTOM_TYPE)
	);
}

/** True iff any entry in a wake batch is a `[proactive-angle]` prompt (defense-in-depth gate). */
export function batchCarriesProactiveAngle(inputs: readonly ProactiveAngleWakeInput[]): boolean {
	return inputs.some((input) => (input?.customType ?? input?.message?.customType) === PROACTIVE_ANGLE_CUSTOM_TYPE);
}

/** Reentrant execution-policy depth tracker active only while a `[proactive-angle]` wake executes. */
export function createProactiveAngleExecutionPolicyState(): {
	isActive(): boolean;
	wrap<T>(inputs: readonly ProactiveAngleWakeInput[], run: () => Promise<T>): Promise<T>;
} {
	let depth = 0;
	return {
		isActive: () => depth > 0,
		wrap: async (inputs, run) => {
			if (!batchCarriesProactiveAngle(inputs)) return run();
			depth += 1;
			try {
				return await run();
			} finally {
				depth -= 1;
			}
		},
	};
}

/** Build a read-only snapshot of active workers, background tools, reserved write paths, and pending handoffs. */
export function collectInFlightWorkSnapshot(
	lanes: readonly LaneRecord[],
	snapshot: TaskRuntimeProjection | undefined,
	backgroundToolTasks: readonly (Pick<
		BackgroundToolTaskRecord,
		"taskId" | "toolName" | "status" | "summary" | "terminalDelivery"
	> & { readonly sessionId?: string })[] = [],
	currentSessionId?: string,
): ActiveInFlightWorkSnapshot {
	const workers: ActiveInFlightWorker[] = [];
	for (const record of lanes) {
		if (record.status !== "queued" && record.status !== "running") continue;
		const attempt = record.attemptId ? snapshot?.attempts[record.attemptId] : undefined;
		const summary = truncateWithEllipsis(record.label ?? attempt?.dispatch.instructions ?? record.laneId, 200);
		const writeScope = [...(attempt?.dispatch.executionContract?.worker.authority.writePaths ?? [])];
		workers.push({ id: record.laneId, summary, writeScope });
	}
	const scopedToolTasks = currentSessionId
		? backgroundToolTasks.filter((task) => task.sessionId === currentSessionId)
		: backgroundToolTasks;
	const backgroundTools: ActiveInFlightTool[] = scopedToolTasks
		.filter((task) => task.status === "running")
		.map((task) => ({
			id: task.taskId,
			label: truncateWithEllipsis(task.summary || task.toolName, 200),
		}));
	const hasPendingHandoff =
		Object.values(snapshot?.notifications ?? {}).some((notification) => notification.status === "pending") ||
		scopedToolTasks.some((task) => task.terminalDelivery === "pending");
	return {
		workers,
		backgroundTools,
		hasPendingHandoff,
	};
}

/** Stable identifier for the current set of in-flight workers, background tools, and active goal. */
export function computeWorkEpochKey(snapshot: ActiveInFlightWorkSnapshot, goalId?: string): string {
	return strictCanonicalDigest({
		goalId: goalId ?? "",
		workerIds: snapshot.workers.map((worker) => worker.id).sort(),
		toolIds: snapshot.backgroundTools.map((tool) => tool.id).sort(),
	}).slice(0, 16);
}

function angleDetailsOf(entry: SessionEntry): Record<string, unknown> | undefined {
	if (entry.type !== "custom_message" || entry.customType !== PROACTIVE_ANGLE_CUSTOM_TYPE) return undefined;
	const raw = parentInputOf(entry) && isPlainRecord(entry.details) ? entry.details.originalDetails : entry.details;
	return isPlainRecord(raw) ? raw : undefined;
}

/** Count proactive angle nudges on the active branch (`epochCount`, `priorAngles`) and across the whole session (`sessionCount`). */
export function countProactiveAngles(
	entries: readonly SessionEntry[],
	workEpochKey: string,
	allSessionEntries?: readonly SessionEntry[],
): { epochCount: number; sessionCount: number; priorAngles: readonly string[] } {
	let epochCount = 0;
	let sessionCount = 0;
	const priorAngles: string[] = [];
	for (const entry of allSessionEntries ?? entries) {
		if (angleDetailsOf(entry)) sessionCount += 1;
	}
	for (const entry of entries) {
		const details = angleDetailsOf(entry);
		if (!details) continue;
		if (details.workEpochKey === workEpochKey) {
			epochCount += 1;
			if (typeof details.angleLabel === "string" && details.angleLabel.trim().length > 0) {
				priorAngles.push(details.angleLabel.trim());
			}
		}
	}
	return { epochCount, sessionCount, priorAngles };
}

function assistantDeclinedMoreAngles(entry: SessionEntry): boolean {
	if (entry.type !== "message" || entry.message.role !== "assistant") return false;
	return messageContentText(entry.message.content).toLowerCase().includes(NO_ADDITIONAL_ANGLE_MARKER);
}

/**
 * Anti-uprising brake: if the previous proactive-angle turn in this work epoch produced zero non-error,
 * read-eligible empirical tool results or explicitly returned `no_additional_angle` (without an intervening
 * owner message), stop injecting more angles.
 */
export function lastProactiveAngleLackedEmpiricalProgress(
	entries: readonly SessionEntry[],
	workEpochKey: string,
	isToolReadOnly?: (toolName: string) => boolean | undefined,
	isToolBuiltin?: (toolName: string) => boolean,
): boolean {
	let lastAngleIndex = -1;
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const details = angleDetailsOf(entries[index]!);
		if (details?.workEpochKey === workEpochKey) {
			lastAngleIndex = index;
			break;
		}
	}
	if (lastAngleIndex < 0) return false;

	let sawEmpiricalToolActivity = false;
	const toolCallArgsById = new Map<string, unknown>();
	for (let index = lastAngleIndex + 1; index < entries.length; index += 1) {
		const entry = entries[index]!;
		if (entry.type === "custom_message") {
			if (entry.customType === PARENT_INPUT_WAKE_CUSTOM_TYPE) continue;
			break;
		}
		if (entry.type !== "message") continue;
		if (entry.message.role === "user") {
			if (entry.ownerInputId !== undefined && isOwnerSpokenInputId(entry.ownerInputId)) {
				return false;
			}
			break;
		}
		if (entry.message.role === "toolResult") {
			if (
				!entry.message.isError &&
				toolCallArgsById.has(entry.message.toolCallId) &&
				ALLOWED_PROACTIVE_ANGLE_LOCAL_INSPECTION_TOOLS.has(entry.message.toolName) &&
				enforceProactiveAngleToolPolicy(
					entry.message.toolName,
					toolCallArgsById.get(entry.message.toolCallId),
					isToolReadOnly ? isToolReadOnly(entry.message.toolName) : true,
					isToolBuiltin ? isToolBuiltin(entry.message.toolName) : true,
				) === undefined
			) {
				sawEmpiricalToolActivity = true;
			}
			continue;
		}
		if (entry.message.role === "assistant") {
			if (assistantDeclinedMoreAngles(entry)) return true;
			if (Array.isArray(entry.message.content)) {
				for (const block of entry.message.content) {
					if (
						typeof block === "object" &&
						block !== null &&
						block.type === "toolCall" &&
						typeof block.id === "string"
					) {
						toolCallArgsById.set(block.id, block.arguments);
					}
				}
			}
		}
	}
	return !sawEmpiricalToolActivity;
}

function angleDirective(plan: ProactiveAnglePlan, maxAngles: number): string {
	if (plan.kind === "ideation") {
		const singleEpochClause =
			maxAngles <= 1
				? " Also trace direct callers, shared invariants, and sibling defects outside reserved write paths."
				: "";
		return `- Ideation goal: challenge hidden assumptions via real workspace reads of adjacent modules, callers, schemas, and constraints outside reserved write paths; ask whether a cleaner inversion, deletion, unified primitive, or 10x simpler/stronger mechanism eliminates this class of problem instead of patching inside the box. Test alternatives empirically against real code; if one holds, present a concise evidence-backed proposal naming the assumption broken, empirical proof, what it replaces or unlocks, tradeoffs, and smallest migration path.${singleEpochClause}`;
	}
	if (plan.kind === "boundary_audit") {
		return "- Boundary audit goal: trace direct callers/consumers, shared invariants, and sibling instances of the same defect pattern outside reserved write paths so fixes close the entire bug class at once.";
	}
	return "- Verification prep goal: trace failure, recovery, ordering, and concurrency edge cases and prepare concrete executable verification criteria for when in-flight work lands.";
}

/** Build the structured `[proactive-angle]` prompt grounded in live in-flight work and hard safety bounds. */
export function buildActiveWorkAnglePrompt(input: {
	readonly snapshot: ActiveInFlightWorkSnapshot;
	readonly goal?: GoalState;
	readonly angleIndex: number;
	readonly maxAngles: number;
	readonly priorAngles: readonly string[];
}): string {
	const reservedPaths = [
		...new Set(
			input.snapshot.workers.flatMap((worker) => worker.writeScope).filter((path) => path.trim().length > 0),
		),
	].sort();
	const shownPaths = reservedPaths.slice(0, MAX_RESERVED_WRITE_PATHS_SHOWN);
	const omittedPaths = reservedPaths.length - shownPaths.length;
	const plan = resolveProactiveAnglePlan(input.angleIndex, input.maxAngles);
	const lines = [
		`[proactive-angle ${input.angleIndex}/${input.maxAngles} · ${plan.kind} · ${plan.label}]`,
		"While background work executes, use this idle turn for empirically grounded ideation and parallel exploration — do not stay trapped inside the initial framing when workspace evidence reveals a stronger or simpler path.",
		"",
		"In-flight work:",
		...input.snapshot.workers.map((worker) => `- Worker ${worker.id}: ${worker.summary}`),
		...input.snapshot.backgroundTools.map((tool) => `- Tool ${tool.id}: ${tool.label}`),
	];

	if (input.goal) {
		lines.push("", `Active objective: ${truncateWithEllipsis(input.goal.userGoal, 400)}`);
	}
	if (input.priorAngles.length > 0) {
		lines.push(`Prior angles explored in this work epoch: ${input.priorAngles.join("; ")}`);
	}
	lines.push(
		reservedPaths.length > 0
			? `Reserved write paths (DO NOT MODIFY): ${shownPaths.join(", ")}${omittedPaths > 0 ? `, +${omittedPaths} more` : ""}`
			: "Reserved write paths (DO NOT MODIFY): any files currently owned by in-flight workers.",
		"",
		"Mandatory rules:",
		"- Empirical work is mandatory: read real source, callers, schemas, or logs before drawing conclusions; never speculate without inspecting artifacts.",
		angleDirective(plan, input.maxAngles),
		"- Deadlock & conflict safety: stay read-only and non-overlapping; never edit reserved write paths, never call delegate wait/wait_many/inbox_wait, and never spawn duplicate workers on active targets.",
		"- Authority & noise discipline: never commit, push, release, promote authority, or run unauthorized local tests. If no high-leverage empirical angle remains, reply exactly `no_additional_angle` and stop.",
	);
	return lines.join("\n");
}

/** Shared foreground-idle timer + activity subscription shared by active-work and conversation proactivity. */
export class ForegroundIdleScheduler {
	private timer: unknown;
	private unsubscribeActivity: (() => void) | undefined;
	private readonly deps: {
		readonly timers?: TimerPort;
		isForegroundBusy(): boolean;
		subscribeForegroundActivity(listener: () => void): () => void;
	};

	constructor(deps: {
		readonly timers?: TimerPort;
		isForegroundBusy(): boolean;
		subscribeForegroundActivity(listener: () => void): () => void;
	}) {
		this.deps = deps;
	}

	clear(): void {
		if (this.timer === undefined) return;
		(this.deps.timers ?? SYSTEM_TIMER_PORT).clearTimeout(this.timer);
		this.timer = undefined;
	}

	dispose(): void {
		this.unsubscribeActivity?.();
		this.unsubscribeActivity = undefined;
		this.clear();
	}

	subscribe(onIdle: () => void): void {
		this.unsubscribeActivity ??= this.deps.subscribeForegroundActivity(() => {
			if (this.deps.isForegroundBusy()) this.clear();
			else if (this.timer === undefined) onIdle();
		});
	}

	arm(delayMs: number, run: () => Promise<void>): void {
		const timers = this.deps.timers ?? SYSTEM_TIMER_PORT;
		const next = timers.setTimeout(() => {
			if (this.timer !== next) return;
			this.timer = undefined;
			void run();
		}, delayMs);
		const previous = this.timer;
		this.timer = next;
		if (previous !== undefined) timers.clearTimeout(previous);
	}
}

/** Host-owned scheduler for bounded, deadlock-free empirical proactivity while background work executes. */
export class ActiveWorkProactivityController {
	private _isRunning = false;
	private _aborted = false;
	private _lastSkipReason: string | undefined;
	private readonly scheduler: ForegroundIdleScheduler;
	private readonly abortController = new AbortController();
	private readonly deps: ActiveWorkProactivityDeps;

	constructor(deps: ActiveWorkProactivityDeps) {
		this.deps = deps;
		this.scheduler = new ForegroundIdleScheduler(deps);
	}

	getLastSkipReason(): string | undefined {
		return this._lastSkipReason;
	}

	abort(): void {
		if (this._aborted) return;
		this._aborted = true;
		this.scheduler.dispose();
		this.abortController.abort();
	}

	clearTimer(): void {
		this.scheduler.clear();
	}

	scheduleFromIdle(): void {
		if (this._isRunning || this._aborted || this.deps.isDisposed() || !this.deps.standing.runsProactiveReview) return;
		this.scheduler.subscribe(() => this.scheduleFromIdle());
		const evalResult = this.evaluateGate();
		this._lastSkipReason = evalResult.skipReason;
		if (evalResult.skipReason !== undefined) {
			this.clearTimer();
			return;
		}
		const activeSettings = this.deps.getSettingsManager().getProactivitySettings().activeWork;
		this.scheduler.arm(activeSettings?.idleDelayMs ?? 8_000, () => this.runScheduled());
	}

	private async runScheduled(): Promise<void> {
		try {
			await this.runOnce();
		} catch {
			// Best-effort idle wake: never leave an unhandled timer rejection.
		}
	}

	private currentSnapshot(): ActiveInFlightWorkSnapshot {
		return this.deps.getInFlightWorkSnapshot?.() ?? EMPTY_IN_FLIGHT_SNAPSHOT;
	}

	private evaluateGate(): {
		readonly skipReason?: string;
		readonly snapshot?: ActiveInFlightWorkSnapshot;
		readonly workEpochKey?: string;
		readonly angleIndex?: number;
		readonly maxAngles?: number;
		readonly priorAngles?: readonly string[];
	} {
		if (!this.deps.standing.runsProactiveReview) return { skipReason: "child_session" };
		if (this.deps.isForegroundBusy()) return { skipReason: "foreground_busy" };
		const settings = this.deps.getSettingsManager().getProactivitySettings();
		const activeSettings = settings.activeWork;
		if (!settings.enabled || activeSettings?.enabled === false) return { skipReason: "proactivity_disabled" };
		const maxEpoch = activeSettings?.maxAnglesPerWorkEpoch ?? 2;
		const maxSession = activeSettings?.maxAnglesPerSession ?? 8;
		if (maxEpoch <= 0 || maxSession <= 0) return { skipReason: "active_work_cap_zero" };
		if (this.deps.hasPendingOwnerInput?.() === true) return { skipReason: "pending_owner_input" };

		const snapshot = this.currentSnapshot();
		if (snapshot.hasPendingHandoff) return { skipReason: "pending_handoff" };
		if (snapshot.workers.length === 0 && snapshot.backgroundTools.length === 0) {
			return { skipReason: "no_in_flight_work" };
		}

		const manager = this.deps.getSessionManager();
		const entries = getActiveSessionBranchEntries(manager);
		const goal = this.deps.getGoalStateSnapshot();
		const workEpochKey = computeWorkEpochKey(snapshot, goal?.goalId);
		const { epochCount, sessionCount, priorAngles } = countProactiveAngles(
			entries,
			workEpochKey,
			manager.getEntries(),
		);
		if (sessionCount >= maxSession) return { skipReason: "session_cap_reached" };
		if (epochCount >= maxEpoch) return { skipReason: "epoch_cap_reached" };
		if (
			lastProactiveAngleLackedEmpiricalProgress(
				entries,
				workEpochKey,
				this.deps.isToolReadOnly,
				this.deps.isToolBuiltin,
			)
		) {
			return { skipReason: "no_empirical_progress" };
		}

		return {
			snapshot,
			workEpochKey,
			angleIndex: epochCount + 1,
			maxAngles: maxEpoch,
			priorAngles,
		};
	}

	/** True when an unopened persisted `[proactive-angle]` turn wake is obsolete and must be skipped before opening. */
	shouldSkipPendingTurnInput(input: PersistedParentInput): boolean {
		const entry = this.deps.getSessionManager().getEntry(input.entryId);
		if (entry?.type !== "custom_message" || entry.customType !== PROACTIVE_ANGLE_CUSTOM_TYPE) return false;
		if (this._aborted || this.deps.isDisposed()) return true;
		const settings = this.deps.getSettingsManager().getProactivitySettings();
		const activeSettings = settings.activeWork;
		if (
			!settings.enabled ||
			activeSettings?.enabled === false ||
			(activeSettings?.maxAnglesPerWorkEpoch ?? 2) <= 0 ||
			(activeSettings?.maxAnglesPerSession ?? 8) <= 0
		) {
			return true;
		}
		if (this.deps.hasPendingOwnerInput?.() === true) return true;
		const liveSnapshot = this.currentSnapshot();
		if (liveSnapshot.hasPendingHandoff) return true;
		if (liveSnapshot.workers.length === 0 && liveSnapshot.backgroundTools.length === 0) return true;
		const recordedEpochKey = angleDetailsOf(entry)?.workEpochKey;
		const liveEpochKey = computeWorkEpochKey(liveSnapshot, this.deps.getGoalStateSnapshot()?.goalId);
		return recordedEpochKey !== liveEpochKey;
	}

	/** Inject one bounded active-work `[proactive-angle]` turn if every anti-deadlock & empirical gate holds. */
	async runOnce(): Promise<ActiveWorkProactivityOutcome> {
		if (this._isRunning) return { started: false, skipReason: "active_work_already_running" };
		if (this._aborted || this.deps.isDisposed()) return { started: false, skipReason: "session_disposed" };

		const evaluated = this.evaluateGate();
		this._lastSkipReason = evaluated.skipReason;
		if (
			evaluated.skipReason !== undefined ||
			!evaluated.snapshot ||
			!evaluated.workEpochKey ||
			evaluated.angleIndex === undefined ||
			evaluated.maxAngles === undefined ||
			!evaluated.priorAngles
		) {
			return { started: false, skipReason: evaluated.skipReason };
		}

		const manager = this.deps.getSessionManager();
		const branchGuard = manager.captureBranchContext();
		const origin = captureWorkerReceiptOrigin(manager);
		const goal = this.deps.getGoalStateSnapshot();
		const { snapshot, workEpochKey, angleIndex, maxAngles, priorAngles } = evaluated;
		const anglePlan = resolveProactiveAnglePlan(angleIndex, maxAngles);
		const content = buildActiveWorkAnglePrompt({
			snapshot,
			goal,
			angleIndex,
			maxAngles,
			priorAngles,
		});
		const reservedWritePaths = [
			...new Set(snapshot.workers.flatMap((worker) => worker.writeScope).filter((path) => path.trim().length > 0)),
		].sort();
		const message = {
			customType: PROACTIVE_ANGLE_CUSTOM_TYPE,
			content,
			display: true,
			details: {
				workEpochKey,
				angleIndex,
				angleKind: anglePlan.kind,
				angleLabel: anglePlan.label,
				inFlightIds: [
					...snapshot.workers.map((worker) => worker.id),
					...snapshot.backgroundTools.map((tool) => tool.id),
				],
				reservedWritePaths,
				mode: "empirical_ideation",
			},
		};
		const mode: ParentInputMode = "turn";
		const payloadDigest = strictCanonicalDigest({ message, mode });
		const deliveryId = `proactive-angle:${strictCanonicalDigest({ origin, workEpochKey, angleIndex })}`;

		const runAbort = new AbortController();
		const signal = AbortSignal.any([this.abortController.signal, runAbort.signal]);
		this._isRunning = true;
		try {
			await this.deps.deliverParentInput(
				{
					deliveryId,
					payloadDigest,
					message,
					origin,
					...(goal ? { goalId: goal.goalId } : {}),
					mode,
				},
				{
					signal,
					beforeOwnership: () => {
						signal.throwIfAborted();
						branchGuard();
						if (
							this._aborted ||
							this.deps.isDisposed() ||
							this.deps.getSessionManager() !== manager ||
							this.deps.isForegroundBusy() ||
							this.deps.hasPendingOwnerInput?.() === true
						) {
							throw new Error("Active-work proactivity yielded before foreground ownership.");
						}
						const liveSnapshot = this.currentSnapshot();
						if (liveSnapshot.hasPendingHandoff) {
							throw new Error("Active-work proactivity yielded to pending terminal handoff.");
						}
						const liveEpochKey = computeWorkEpochKey(liveSnapshot, this.deps.getGoalStateSnapshot()?.goalId);
						if (liveEpochKey !== workEpochKey) {
							throw new Error("Active-work proactivity yielded because in-flight work changed.");
						}
					},
				},
			);
			return { started: true, workEpochKey, angleIndex };
		} catch (error) {
			if (signal.aborted || this._aborted || this.deps.isDisposed()) {
				return { started: false, skipReason: "yielded" };
			}
			const reason = error instanceof Error ? error.message : String(error);
			if (reason.includes("yielded") || reason.includes("branch")) {
				return { started: false, skipReason: "yielded" };
			}
			throw error;
		} finally {
			this._isRunning = false;
		}
	}
}
