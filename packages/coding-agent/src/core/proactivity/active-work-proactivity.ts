/**
 * Empirical active-work proactivity controller: while background workers or background tools run and the foreground
 * model sits idle, injects bounded "[proactive-angle]" turns inviting read-only empirical exploration of uncovered
 * angles outside reserved worker write scopes, with strict anti-deadlock, anti-uprising, and no-promotion brakes.
 */

import { collectToolActivationNames, planToolSchemaDisclosure } from "@caupulican/pi-ai";
import { strictCanonicalDigest } from "../../kernel/canonical.ts";
import { isProactiveDeclineText } from "../../kernel/message-phase.ts";
import { messageSourceOf } from "../../kernel/message-revision.ts";
import { isOwnerSpokenInputId } from "../../kernel/owner-input-ledger.ts";
import { projectToolsForProvider, toolActivationHistory } from "../../kernel/provider-tool-projection.ts";
import { truncateWithEllipsis } from "../../kernel/provider-tool-text.ts";
import { NO_ADDITIONAL_ANGLE_MARKER } from "../../kernel/session/parent-input-custom-types.ts";
import {
	PARENT_INPUT_WAKE_CUSTOM_TYPE,
	type ParentInputMode,
	type PersistedParentInput,
	PROACTIVE_ANGLE_CUSTOM_TYPE,
	parentInputOf,
} from "../../kernel/session/parent-input-ledger.ts";
import type { SessionEntry } from "../../kernel/session/session-entries.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import type { AgentState } from "../../kernel/types.ts";
import { isActiveLaneStatus, type LaneRecord } from "../autonomy/lane-tracker.ts";
import { captureWorkerReceiptOrigin, isWorkerReceiptAnchorCurrent } from "../delegation/worker-receipt-origin.ts";
import type { BackgroundToolTaskRecord } from "../execution/background-tool-task-controller.ts";
import type { GoalState } from "../goals/goal-state.ts";
import { isGoalExecutionActive } from "../goals/goal-status.ts";
import { nativeAgentIdForAttempt } from "../orchestration/attempt-agent-identity.ts";
import { getResumableHumanInputSnapshot } from "../orchestration/human-input.ts";
import { ORDINARY_WORK_CONTINUATION_TYPE, ordinaryWorkContinuationRef } from "../orchestration/ordinary-work-policy.ts";
import type {
	ParentInputDelivery,
	ParentInputDeliveryOptions,
	ParentInputReceipt,
} from "../orchestration/session-contracts.ts";
import type { SessionCapabilities } from "../orchestration/session-standing.ts";
import type { AttemptRuntimeState, TaskRuntimeProjection } from "../orchestration/task-runtime-state.ts";
import { resolveActiveWorkProactivitySettings } from "../settings/proactivity-lane-settings.ts";
import type { ResolvedProactivitySettings } from "../settings/settings-schema.ts";
import { getActiveSessionBranchEntries } from "../storage/session-snapshot.ts";
import { SYSTEM_TIMER_PORT, type TimerPort } from "../util/timer-port.ts";
import { isPlainRecord } from "../util/value-guards.ts";

export { PROACTIVE_ANGLE_CUSTOM_TYPE };

const MAX_RESERVED_WRITE_PATHS_SHOWN = 24;
const ACTIVE_WORK_DEFAULTS = resolveActiveWorkProactivitySettings();

export interface ActiveInFlightWorker {
	readonly id: string;
	readonly agentId?: string;
	readonly attemptId?: string;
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
	/** True while the owner's turn, retry or follow-up holds the session. */
	isForegroundBusy(): boolean;
	getSessionId(): string;
	getSessionManager(): SessionManager;
	getSettingsManager(): { getProactivitySettings(): ResolvedProactivitySettings };
	getGoalStateSnapshot(): GoalState | undefined;
	subscribeForegroundActivity(listener: () => void): () => void;
	getInFlightWorkSnapshot?(): ActiveInFlightWorkSnapshot;
	hasPendingOwnerInput?(): boolean;
	getForegroundToolSurface(): Pick<AgentState, "model" | "tools" | "messages">;
	isToolBuiltin(toolName: string): boolean;
	/** Resolves on canonical acceptance. The parent ledger owns consumption. */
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
const READ_ONLY_PEER_ACTIONS = new Set(["options", "status", "obligations"]);

function angleToolAccess(
	name: string,
	args: unknown,
	readOnly: boolean | undefined,
	builtin: boolean,
): "inspection" | "coordination" | undefined {
	if (!builtin || readOnly !== true) return;
	if (ALLOWED_PROACTIVE_ANGLE_LOCAL_INSPECTION_TOOLS.has(name)) return "inspection";
	if (
		name === "peer" &&
		isPlainRecord(args) &&
		typeof args.action === "string" &&
		READ_ONLY_PEER_ACTIONS.has(args.action)
	)
		return "coordination";
}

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
	if (angleToolAccess(toolName, args, isReadOnly, isBuiltinSource)) return;
	return {
		block: true,
		reason: `Active-work proactive-angle turns are read-only and non-blocking; tool '${toolName}' is not permitted.`,
	};
}

/** A nested Code Mode grant or a schema requiring tool_search cannot support a read-only wake. */
function foregroundInspectionTools(deps: ActiveWorkProactivityDeps): string[] {
	const surface = deps.getForegroundToolSurface();
	const tools = surface.tools;
	const projected = projectToolsForProvider(tools);
	const visible = new Set(projected.map((tool) => tool.name));
	const candidates = tools
		.filter(
			({ name, readOnly }) =>
				visible.has(name) && angleToolAccess(name, undefined, readOnly, deps.isToolBuiltin(name)) === "inspection",
		)
		.map((tool) => tool.name);
	if (candidates.length === 0) return [];
	const plan = planToolSchemaDisclosure(surface.model, projected);
	const resident = candidates.filter((name) => plan.eagerToolNames.has(name));
	// Only consult prior activations when they would make an otherwise impossible wake useful.
	if (resident.length || plan.mode !== "harness") return resident;
	const manager = deps.getSessionManager();
	const excluded = manager.getProactiveAngleWakeEntryIds();
	const history = toolActivationHistory(
		surface.messages,
		excluded.size ? (message) => excluded.has(manager.getMessageEntryId(messageSourceOf(message)) ?? "") : undefined,
	);
	const activated = new Set(collectToolActivationNames(plan, history));
	return candidates.filter((name) => activated.has(name));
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
		if (!isActiveLaneStatus(record.status)) continue;
		const attempt = record.attemptId ? snapshot?.attempts[record.attemptId] : undefined;
		const summary = truncateWithEllipsis(record.label ?? attempt?.dispatch.instructions ?? record.laneId, 200);
		const writeScope = [...(attempt?.dispatch.executionContract?.worker.authority.writePaths ?? [])];
		const agentId = attempt ? nativeAgentIdForAttempt(attempt) : record.agentId;
		workers.push({
			id: record.laneId,
			...(agentId && { agentId }),
			attemptId: attempt?.attemptId,
			summary,
			writeScope,
		});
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
export function computeWorkEpochKey(
	snapshot: ActiveInFlightWorkSnapshot,
	goalId?: string,
	identity: "task" | "agent" = "task",
): string {
	return strictCanonicalDigest({
		goalId: goalId ?? "",
		workerIds: snapshot.workers
			.map((worker) => (identity === "agent" ? (worker.agentId ?? worker.id) : worker.id))
			.sort(),
		toolIds: snapshot.backgroundTools.map((tool) => tool.id).sort(),
	}).slice(0, 16);
}

/** Keep a queued prompt bound to its original attempts and the tools it advertised. */
function openingKey(snapshot: ActiveInFlightWorkSnapshot, inspectionTools: readonly string[]): string {
	return strictCanonicalDigest({
		attempts: snapshot.workers.map((worker) => [worker.id, worker.attemptId ?? "", worker.agentId ?? ""]).sort(),
		inspectionTools,
	});
}

function angleDetailsOf(entry: SessionEntry): Record<string, unknown> | undefined {
	if (entry.type !== "custom_message" || entry.customType !== PROACTIVE_ANGLE_CUSTOM_TYPE) return undefined;
	const raw = parentInputOf(entry) && isPlainRecord(entry.details) ? entry.details.originalDetails : entry.details;
	return isPlainRecord(raw) ? raw : undefined;
}

export const WORKER_INITIATIVE_START = "worker-initiative-start";

function workerStart(entry: SessionEntry) {
	if (entry.type === "custom" && entry.customType === WORKER_INITIATIVE_START && isPlainRecord(entry.data))
		return entry.data;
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
		if (
			angleDetailsOf(entry) ||
			workerStart(entry) ||
			(entry.type === "custom_message" &&
				entry.customType === ORDINARY_WORK_CONTINUATION_TYPE &&
				ordinaryWorkContinuationRef(entry.details)?.initiative)
		)
			sessionCount += 1;
	}
	for (const entry of entries) {
		const details = angleDetailsOf(entry) ?? workerStart(entry);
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
	progressKey?: string,
): boolean {
	let lastAngleIndex = -1;
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index]!;
		if (
			entry.type === "message" &&
			entry.message.role === "user" &&
			entry.ownerInputId !== undefined &&
			isOwnerSpokenInputId(entry.ownerInputId)
		)
			return false;
		const details = angleDetailsOf(entry);
		// One conversation can take many mailbox tasks. Only a genuine owner turn resets an unproductive wake.
		if (
			details?.workEpochKey === workEpochKey ||
			(progressKey !== undefined && (details?.progressKey ?? details?.workEpochKey) === progressKey)
		) {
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
		if (entry.message.role === "user") break;
		if (entry.message.role === "toolResult") {
			if (
				!entry.message.isError &&
				toolCallArgsById.has(entry.message.toolCallId) &&
				angleToolAccess(
					entry.message.toolName,
					toolCallArgsById.get(entry.message.toolCallId),
					isToolReadOnly ? isToolReadOnly(entry.message.toolName) : true,
					isToolBuiltin ? isToolBuiltin(entry.message.toolName) : true,
				) === "inspection"
			) {
				sawEmpiricalToolActivity = true;
			}
			continue;
		}
		if (entry.message.role === "assistant") {
			if (isProactiveDeclineText(entry.message)) return true;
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

function reservedPathsOf(snapshot: ActiveInFlightWorkSnapshot): string[] {
	return [...new Set(snapshot.workers.flatMap((worker) => worker.writeScope).filter((path) => path.trim()))].sort();
}

/** Build the structured `[proactive-angle]` prompt grounded in live in-flight work and hard safety bounds. */
export function buildActiveWorkAnglePrompt(input: {
	readonly snapshot: ActiveInFlightWorkSnapshot;
	readonly inspectionTools: readonly string[];
	readonly goal?: GoalState;
	readonly angleIndex: number;
	readonly maxAngles: number;
	readonly priorAngles: readonly string[];
}): string {
	const reservedPaths = reservedPathsOf(input.snapshot);
	const shownPaths = reservedPaths.slice(0, MAX_RESERVED_WRITE_PATHS_SHOWN);
	const omittedPaths = reservedPaths.length - shownPaths.length;
	const plan = resolveProactiveAnglePlan(input.angleIndex, input.maxAngles);
	const lines = [
		`[proactive-angle ${input.angleIndex}/${input.maxAngles} · ${plan.kind} · ${plan.label}]`,
		"The instructions and work snapshot below apply only to this proactive-angle wake. Once it ends, treat them as historical and follow the current owner and host instructions.",
		"In-flight work:",
		truncateWithEllipsis(
			[
				...input.snapshot.workers.map((worker) => `- Worker ${worker.id}: ${worker.summary}`),
				...input.snapshot.backgroundTools.map((tool) => `- Tool ${tool.id}: ${tool.label}`),
			].join("\n"),
			1_200,
		),
	];

	if (input.goal) {
		lines.push("", `Active objective: ${truncateWithEllipsis(input.goal.userGoal, 400)}`);
	}
	if (input.priorAngles.length > 0) {
		lines.push(
			`Prior angles explored in this work epoch: ${truncateWithEllipsis(input.priorAngles.join("; "), 240)}`,
		);
	}
	lines.push(
		reservedPaths.length > 0
			? `Reserved write paths (DO NOT MODIFY): ${truncateWithEllipsis(shownPaths.join(", "), 600)}${omittedPaths > 0 ? `, +${omittedPaths} more` : ""}`
			: "Reserved write paths (DO NOT MODIFY): any files currently owned by in-flight workers.",
		"",
		"Rules for this wake:",
		`- Empirical work is mandatory. Inspect real evidence using only these direct read-only tools: ${input.inspectionTools.join(", ")}.`,
		angleDirective(plan, input.maxAngles),
		"- Deadlock & conflict safety: stay read-only and non-overlapping; never edit reserved write paths, never call delegate wait/wait_many/inbox_wait, and never spawn duplicate workers on active targets.",
		`- Never commit, push, release, promote authority, or run unauthorized local tests. If no high-leverage angle remains, reply exactly \`${NO_ADDITIONAL_ANGLE_MARKER}\` and stop.`,
	);
	return lines.join("\n");
}

/** One idle timer, activity subscription and run lifetime per proactive lane. */
export class ForegroundIdleScheduler {
	running = false;
	lastSkipReason: string | undefined;
	private aborted = false;
	private readonly abortController = new AbortController();
	private timer: unknown;
	private unsubscribeActivity: (() => void) | undefined;
	private readonly deps: ActiveWorkProactivityDeps;

	constructor(deps: ActiveWorkProactivityDeps) {
		this.deps = deps;
	}

	get stopped(): boolean {
		return this.aborted || this.deps.isDisposed();
	}

	get signal(): AbortSignal {
		return this.abortController.signal;
	}

	captureSession() {
		const manager = this.deps.getSessionManager();
		const branchGuard = manager.captureBranchContext();
		const origin = captureWorkerReceiptOrigin(manager);
		const isCurrent = (signal: AbortSignal) => {
			signal.throwIfAborted();
			branchGuard();
			return !this.stopped && this.deps.getSessionManager() === manager && !this.deps.isForegroundBusy();
		};
		return { manager, origin, isCurrent };
	}

	clear(): void {
		if (this.timer === undefined) return;
		(this.deps.timers ?? SYSTEM_TIMER_PORT).clearTimeout(this.timer);
		this.timer = undefined;
	}

	abort(): void {
		if (this.aborted) return;
		this.aborted = true;
		this.unsubscribeActivity?.();
		this.unsubscribeActivity = undefined;
		this.clear();
		this.abortController.abort();
	}

	schedule(
		onIdle: () => void,
		gate: () => string | undefined,
		delay: (settings: ResolvedProactivitySettings) => number,
		run: () => Promise<void>,
	): string | undefined {
		if (this.running || this.stopped || !this.deps.standing.runsProactiveReview) return;
		this.unsubscribeActivity ??= this.deps.subscribeForegroundActivity(() => {
			if (this.deps.isForegroundBusy()) this.clear();
			else if (this.timer === undefined) onIdle();
		});
		const reason = gate();
		this.lastSkipReason = reason;
		if (reason !== undefined) {
			this.clear();
			return reason;
		}
		const delayMs = delay(this.deps.getSettingsManager().getProactivitySettings());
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
	private readonly scheduler: ForegroundIdleScheduler;
	private readonly deps: ActiveWorkProactivityDeps;

	constructor(deps: ActiveWorkProactivityDeps) {
		this.deps = deps;
		this.scheduler = new ForegroundIdleScheduler(deps);
	}

	getLastSkipReason(): string | undefined {
		return this.scheduler.lastSkipReason;
	}

	abort(): void {
		this.scheduler.abort();
	}

	clearTimer(): void {
		this.scheduler.clear();
	}

	scheduleFromIdle(): void {
		this.scheduler.schedule(
			() => this.scheduleFromIdle(),
			() => this.evaluateGate().skipReason,
			(settings) => settings.activeWork?.idleDelayMs ?? ACTIVE_WORK_DEFAULTS.idleDelayMs,
			() => this.runScheduled(),
		);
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

	/** A pending wake still needs eligible live work, but has already counted against the start caps. */
	private eligibleWork(target: "foreground" | "worker") {
		const settings = this.deps.getSettingsManager().getProactivitySettings();
		const activeSettings = settings.activeWork;
		if (!settings.enabled || activeSettings?.enabled === false) return { skipReason: "proactivity_disabled" };
		const maxEpoch = activeSettings?.maxAnglesPerWorkEpoch ?? ACTIVE_WORK_DEFAULTS.maxAnglesPerWorkEpoch;
		const maxSession = activeSettings?.maxAnglesPerSession ?? ACTIVE_WORK_DEFAULTS.maxAnglesPerSession;
		if (maxEpoch <= 0 || maxSession <= 0) return { skipReason: "active_work_cap_zero" };
		if (this.deps.hasPendingOwnerInput?.() === true) return { skipReason: "pending_owner_input" };

		const snapshot = this.currentSnapshot();
		if (snapshot.hasPendingHandoff) return { skipReason: "pending_handoff" };
		if (snapshot.workers.length === 0 && snapshot.backgroundTools.length === 0) {
			return { skipReason: "no_in_flight_work" };
		}

		const goal = this.deps.getGoalStateSnapshot();
		if (target === "foreground" && goal && !isGoalExecutionActive(goal.status))
			return { skipReason: "inactive_goal" };
		const inspectionTools = target === "foreground" ? foregroundInspectionTools(this.deps) : [];
		if (target === "foreground") {
			if (!inspectionTools.length) return { skipReason: "no_inspection_tool" };
			if (getResumableHumanInputSnapshot(this.deps.getSessionManager())?.status === "pending")
				return { skipReason: "awaiting_owner" };
		}
		return { snapshot, maxEpoch, maxSession, goal, inspectionTools };
	}

	/** Charge the shared budget synchronously before returning control to the worker. Never queue a late reservation. */
	reserveWorkerInitiative(attempt: AttemptRuntimeState): boolean {
		if (this.scheduler.stopped || this.scheduler.running) return false;
		const gate = this.evaluateGate("worker");
		if ("skipReason" in gate) return false;
		const { attemptId, taskId, dispatch } = attempt;
		const manager = this.deps.getSessionManager();
		if (
			!gate.snapshot.workers.some((worker) => worker.id === taskId && worker.attemptId === attemptId) ||
			!dispatch.receiptOrigin ||
			!isWorkerReceiptAnchorCurrent(manager, dispatch.receiptOrigin) ||
			manager.isPersistenceStateUncertain() ||
			manager.getEntries().some((entry) => workerStart(entry)?.attemptId === attemptId)
		)
			return false;
		const entryId = manager.appendCustomEntry(WORKER_INITIATIVE_START, {
			workEpochKey: gate.workEpochKey,
			attemptId,
		});
		return !manager.isPersisted() || manager.isEntryPersisted(entryId);
	}

	private evaluateGate(target: "foreground" | "worker" = "foreground") {
		if (!this.deps.standing.runsProactiveReview) return { skipReason: "child_session" };
		if (this.deps.isForegroundBusy()) return { skipReason: "foreground_busy" };
		const work = this.eligibleWork(target);
		if ("skipReason" in work) return { skipReason: work.skipReason };
		const { snapshot, maxEpoch, maxSession, goal, inspectionTools } = work;
		const manager = this.deps.getSessionManager();
		const entries = getActiveSessionBranchEntries(manager);
		const workEpochKey = computeWorkEpochKey(snapshot, goal?.goalId);
		const progressKey = target === "foreground" ? computeWorkEpochKey(snapshot, goal?.goalId, "agent") : undefined;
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
				(name) => this.deps.getForegroundToolSurface().tools.find((tool) => tool.name === name)?.readOnly,
				this.deps.isToolBuiltin,
				progressKey,
			)
		) {
			return { skipReason: "no_empirical_progress" };
		}

		return {
			snapshot,
			goal,
			workEpochKey,
			progressKey,
			inspectionTools,
			angleIndex: epochCount + 1,
			maxAngles: maxEpoch,
			priorAngles,
		};
	}

	/** Recheck the recorded plan until the first request binds it. The ledger protects delivery after binding. */
	shouldSkipPendingTurnInput(input: PersistedParentInput): boolean {
		const entry = this.deps.getSessionManager().getEntry(input.entryId);
		if (entry?.type !== "custom_message" || entry.customType !== PROACTIVE_ANGLE_CUSTOM_TYPE) return false;
		return this.obsoleteAngle(angleDetailsOf(entry));
	}

	private obsoleteAngle(details: Record<string, unknown> | undefined): boolean {
		if (this.scheduler.stopped || !details) return true;
		const work = this.eligibleWork("foreground");
		if ("skipReason" in work) return true;
		const liveEpochKey = computeWorkEpochKey(work.snapshot, work.goal?.goalId);
		if (details.workEpochKey !== liveEpochKey) return true;
		return details.openingKey !== undefined && details.openingKey !== openingKey(work.snapshot, work.inspectionTools);
	}

	/** Inject one bounded active-work `[proactive-angle]` turn if every anti-deadlock & empirical gate holds. */
	async runOnce(): Promise<ActiveWorkProactivityOutcome> {
		if (this.scheduler.running) return { started: false, skipReason: "active_work_already_running" };
		if (this.scheduler.stopped) return { started: false, skipReason: "session_disposed" };

		const evaluated = this.evaluateGate();
		this.scheduler.lastSkipReason = evaluated.skipReason;
		if ("skipReason" in evaluated) return { started: false, skipReason: evaluated.skipReason };

		const { origin, isCurrent } = this.scheduler.captureSession();
		const { snapshot, goal, workEpochKey, progressKey, inspectionTools, angleIndex, maxAngles, priorAngles } =
			evaluated;
		const anglePlan = resolveProactiveAnglePlan(angleIndex, maxAngles);
		const content = buildActiveWorkAnglePrompt({
			snapshot,
			inspectionTools,
			goal,
			angleIndex,
			maxAngles,
			priorAngles,
		});
		const message = {
			customType: PROACTIVE_ANGLE_CUSTOM_TYPE,
			content,
			display: false,
			details: {
				workEpochKey,
				progressKey,
				openingKey: openingKey(snapshot, inspectionTools),
				angleIndex,
				angleKind: anglePlan.kind,
				angleLabel: anglePlan.label,
				inFlightIds: [
					...snapshot.workers.map((worker) => worker.id),
					...snapshot.backgroundTools.map((tool) => tool.id),
				],
				reservedWritePaths: reservedPathsOf(snapshot),
				mode: "empirical_ideation",
			},
		};
		const mode: ParentInputMode = "turn";
		const payloadDigest = strictCanonicalDigest({ message, mode });
		const deliveryId = `proactive-angle:${strictCanonicalDigest({ origin, workEpochKey, angleIndex })}`;

		const signal = AbortSignal.any([this.scheduler.signal]);
		this.scheduler.running = true;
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
						if (!isCurrent(signal) || this.obsoleteAngle(message.details)) {
							throw new Error("Active-work proactivity yielded before foreground ownership.");
						}
					},
				},
			);
			return { started: true, workEpochKey, angleIndex };
		} catch (error) {
			if (signal.aborted || this.scheduler.stopped) {
				return { started: false, skipReason: "yielded" };
			}
			const reason = error instanceof Error ? error.message : String(error);
			if (reason.includes("yielded") || reason.includes("branch")) {
				return { started: false, skipReason: "yielded" };
			}
			throw error;
		} finally {
			this.scheduler.running = false;
		}
	}
}
