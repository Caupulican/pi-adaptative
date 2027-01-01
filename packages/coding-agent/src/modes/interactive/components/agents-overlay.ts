import { type Component, parseMouseSequence, truncateToWidth } from "@caupulican/pi-tui";
import type { EdgeGrantView } from "../../../core/autonomy/edge-policy.ts";
import { isActiveLaneStatus, type LaneRecord } from "../../../core/autonomy/lane-tracker.ts";
import type { GoalState } from "../../../core/goals/goal-state.ts";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { panelPlans, planPanelRows } from "../../../core/plan/plan-panel.ts";
import { type PlanView, planIsMoving, planNeedsAttention } from "../../../core/plan/plan-view.ts";
import type { SemanticVerificationObligationView } from "../../../core/system-one/verification-obligations.ts";
import type { TaskStepsState } from "../../../core/tasks/task-state.ts";
import {
	goalEvidencePanelRow,
	goalRequirementPanelRow,
	type OrchestrationPanelModel,
	type OrchestrationPanelRow,
	renderOrchestrationPanelLines,
	taskStepPanelRow,
} from "../../../core/tools/orchestration-panel.ts";
import type { KeybindingsManager } from "../../../core/util/keybindings.ts";
import { harnessLog } from "../../../kernel/harness-log.ts";
import type { VerificationObligationView } from "../../../kernel/verification-obligations.ts";
import { formatKeyText } from "../../../presentation/keybinding-hints.ts";
import { workerTitle } from "../../../presentation/plain-text.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { verificationSummary } from "../verification-commands.ts";
import { type ActivityLaneItem, isBackgroundToolActivityItem } from "./activity-lane.ts";
import { plainWaitReason } from "./decision-graph-model.ts";
import { MissionControl, type MissionControlPort } from "./mission-control.ts";
import { wheelScrollDelta } from "./viewport-selection.ts";
import { countWorkerStates, visibleWorkerAssignments, workerCountLabels, workerHold } from "./worker-display.ts";

/**
 * On-demand work inspector behind the compact activity lane. One canonical snapshot
 * exposes goal, requirements, plan, workers, and background tools without duplicating
 * lifecycle state. The viewport is scrollable; the same key that opens it closes it.
 */

export interface AgentsOverlaySnapshot {
	goalState?: GoalState;
	taskState?: TaskStepsState;
	/** Retained plans in `listPlanViews` order, derived from the orchestration projection. */
	plans?: readonly PlanView[];
	/** A plan member's step task by attempt id (`planStepByAttempt`): its worker row reads as the step. */
	planStepByAttempt?: ReadonlyMap<string, string>;
	laneRecords: readonly LaneRecord[];
	items: readonly ActivityLaneItem[];
	/** Failed verifications still open on the branch; shown so the operator never learns of them from an error. */
	verification?: readonly VerificationObligationView[];
	/** Active mandatory verification findings from their lifecycle owner. */
	peerFindings?: readonly SemanticVerificationObligationView[];
	/** Edge classes granted (instructions, this session, settings); an ungranted class asks once. */
	edge?: readonly EdgeGrantView[];
}

export interface AgentsOverlayOptions {
	control?: MissionControlPort;
	initialWorker?: LaneRecord;
	keybindings: KeybindingsManager;
	snapshot: () => AgentsOverlaySnapshot;
	requestRender: () => void;
	onClose: () => void;
	/** Opens the Bot & Team chat switcher; the overlay closes first. */
	onSwitchChat?: () => void;
	/** Injectable clock for tests. */
	now?: () => number;
	/** Terminal row budget used by the scrollable inspector. */
	viewportRows?: () => number;
}

const MAX_FINISHED_WORKERS = 4;
const ELAPSED_REDRAW_INTERVAL_MS = 1_000;

export function formatElapsed(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "";
	const totalSeconds = Math.floor(ms / 1000);
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const minutes = Math.floor(totalSeconds / 60);
	if (minutes < 60) return `${minutes}m${String(totalSeconds % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

function workerElapsed(record: LaneRecord, nowMs: number): string {
	if (!record.startedAt) return "";
	const started = Date.parse(record.startedAt);
	if (Number.isNaN(started)) return "";
	const end = record.completedAt ? Date.parse(record.completedAt) : nowMs;
	if (Number.isNaN(end)) return "";
	return formatElapsed(end - started);
}

/** A stored ISO time as the owner's local clock time; undefined when it does not parse. */
function clockTime(iso: string | undefined): string | undefined {
	if (!iso) return undefined;
	const at = new Date(iso);
	return Number.isNaN(at.getTime()) ? undefined : at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Ids the rows no longer draw are kept in the harness log, once per key: rows are built on every frame. */
const loggedIdKeys = new Set<string>();
function keepIdsInLog(key: string, ids: Readonly<Record<string, string | undefined>>): void {
	const signature = JSON.stringify(ids);
	if (loggedIdKeys.has(`${key}|${signature}`)) return;
	if (loggedIdKeys.size >= 256) loggedIdKeys.clear();
	loggedIdKeys.add(`${key}|${signature}`);
	harnessLog.debug("ui", "agents overlay ids kept in the log, not on screen", () => ({ key, ...ids }));
}

function workerRow(record: LaneRecord, nowMs: number, planStep: string | undefined): OrchestrationPanelRow {
	keepIdsInLog(record.laneId, {
		lane: record.laneId,
		goal: record.goalId,
		reason: record.reasonCode,
		worktree: record.worktreeLaneKey,
		evidence: record.evidenceEntryId,
	});
	const text = interfaceText().agentsOverlay;
	const hold = workerHold(record);
	const waitReason = (hold || record.status === "queued") && record.waitReason;
	const reasonCode = hold || record.status !== "running" ? record.reasonCode : undefined;
	const started = clockTime(record.startedAt);
	const completed = clockTime(record.completedAt);
	const meta = [
		record.type === "managed-worker" ? text.kindManaged : text.kindAgent,
		record.profileId,
		record.modelRef,
		record.thinkingLevel,
		hold ? text.hold[hold] : workerElapsed(record, nowMs),
		record.costUsd !== undefined ? `$${interfaceText().reports.formats.amount(record.costUsd, 2)}` : undefined,
	].filter((value): value is string => value !== undefined && value !== "");
	const details = [
		waitReason
			? plainWaitReason(waitReason)
			: (record.outcomeText ?? (reasonCode ? text.reason(reasonCode.replace(/_/g, " ")) : undefined)),
		started ? text.started(started) : undefined,
		completed ? text.completed(completed) : undefined,
	].filter((value): value is string => value !== undefined);
	return {
		status: hold ? "pending" : record.status,
		label: planStep ?? record.label ?? text.unnamedTask,
		section: "workers",
		workerTarget: record,
		meta,
		details,
	};
}

function backgroundToolRow(item: ActivityLaneItem): OrchestrationPanelRow {
	return {
		status: item.status === "waiting" ? "queued" : "running",
		label: item.label,
		section: "backgroundTools",
		meta: item.tag ? [item.tag] : [],
	};
}

const ACTIVE_BACKGROUND_TOOL_STATUSES = new Set<ActivityLaneItem["status"]>(["active", "waiting"]);

/** Keep active admissions and retained sessions, not terminal native lanes that never acquired a binding. */
export function isRetainedWorkerLane(record: LaneRecord): boolean {
	if (record.agentStatus === "retired") return false;
	if (record.type === "managed-worker") return true;
	return record.type === "worker" && (isActiveLaneStatus(record.status) || record.agentStatus !== undefined);
}

/** One retained specialist and the single lane it is working on right now, if any. */
export interface SpecialistLaneProjection {
	/** Durable identity owning these lanes; absent for a one-shot lane with no persistent agent. */
	agentId?: string;
	/** Queued or running lane this specialist currently owns, or its own record when it is one-shot. */
	current?: LaneRecord;
	/** Every retained lane this specialist owns, newest last, exactly as the durable projection gave them. */
	records: readonly LaneRecord[];
}

/**
 * Group retained lanes by the specialist that owns them. A persistent specialist runs one task at a
 * time and keeps its finished tasks as history, so its "current" lane is the queued or running one;
 * when it has none it is idle and available, which is a fact about the agent rather than a row of
 * work. A lane with no owning specialist is its own agent, so its record stays current either way.
 *
 * Selection never depends on the order the records arrive in: the current lane is the one the
 * durable projection still reports as active.
 */
export function projectSpecialistLanes(records: readonly LaneRecord[]): SpecialistLaneProjection[] {
	const grouped = new Map<string, LaneRecord[]>();
	for (const record of records.filter(isRetainedWorkerLane)) {
		const owner = JSON.stringify([record.type, record.agentId ?? null, record.agentId ? null : record.laneId]);
		const existing = grouped.get(owner);
		if (existing) existing.push(record);
		else grouped.set(owner, [record]);
	}
	return [...grouped.values()].map((owned) => {
		const active = visibleWorkerAssignments(owned).find((record) => isActiveLaneStatus(record.status));
		const current = active ?? (owned[0]?.agentId === undefined ? owned[0] : undefined);
		return {
			...(owned[0]?.agentId !== undefined ? { agentId: owned[0].agentId } : {}),
			...(current ? { current } : {}),
			records: owned,
		};
	});
}

interface WorkActivityProjection {
	specialistCount: number;
	workerLabels: string[];
	/** One lane per specialist: what it is doing now, never what it finished earlier. */
	currentLanes: LaneRecord[];
	workerStatus: "running" | "pending" | "info";
	rows: OrchestrationPanelRow[];
	summary: string[];
}

function projectWorkActivity(snapshot: AgentsOverlaySnapshot, nowMs: number): WorkActivityProjection {
	const specialists = projectSpecialistLanes(snapshot.laneRecords);
	const currentLanes = specialists.flatMap((specialist) => (specialist.current ? [specialist.current] : []));
	const idleSpecialists = specialists.length - currentLanes.length;
	const activeWorkers = currentLanes.filter((record) => isActiveLaneStatus(record.status));
	const finishedWorkers = currentLanes
		.filter((record) => !isActiveLaneStatus(record.status))
		.sort((a, b) => (b.completedAt ?? "").localeCompare(a.completedAt ?? ""))
		.slice(0, MAX_FINISHED_WORKERS);
	const backgroundTools = snapshot.items.filter(
		(item) => isBackgroundToolActivityItem(item) && ACTIVE_BACKGROUND_TOOL_STATUSES.has(item.status),
	);
	const counts = countWorkerStates(activeWorkers);
	const workerLabels = workerCountLabels(counts);
	const row = (record: LaneRecord) =>
		workerRow(
			record,
			nowMs,
			record.attemptId === undefined ? undefined : snapshot.planStepByAttempt?.get(record.attemptId),
		);
	const text = interfaceText().agentsOverlay;
	return {
		specialistCount: specialists.length,
		workerLabels,
		currentLanes,
		workerStatus: counts.running ? "running" : activeWorkers.length ? "pending" : "info",
		rows: [...activeWorkers.map(row), ...finishedWorkers.map(row), ...backgroundTools.map(backgroundToolRow)],
		summary: [
			...workerLabels,
			idleSpecialists > 0 ? text.idle(idleSpecialists) : undefined,
			backgroundTools.length > 0 ? text.backgroundToolCount(backgroundTools.length) : undefined,
		].filter((value): value is string => value !== undefined),
	};
}

/** Complete, bounded projection for the interactive work inspector. */
export function buildWorkPanelModel(
	snapshot: AgentsOverlaySnapshot,
	nowMs: number,
): OrchestrationPanelModel & Pick<WorkActivityProjection, "specialistCount" | "workerLabels"> {
	const goal = snapshot.goalState;
	const task = snapshot.taskState;
	const text = interfaceText().agentsOverlay;
	const activity = projectWorkActivity(snapshot, nowMs);
	const peerFindings = snapshot.peerFindings ?? [];
	const failures = snapshot.verification?.length ?? 0;
	const satisfied = goal?.requirements.filter((requirement) => requirement.status === "satisfied").length ?? 0;
	const shownPlans = panelPlans(snapshot.plans ?? []);
	const planRows = planPanelRows(shownPlans);
	const rows: OrchestrationPanelRow[] = [
		...(goal?.requirements.map(goalRequirementPanelRow) ?? []),
		...(goal?.evidence.map(goalEvidencePanelRow) ?? []),
		...planRows,
		...(task?.steps.map((step) => ({ ...taskStepPanelRow(step), section: "taskSteps" })) ?? []),
		...(failures
			? [
					{
						status: "failed" as const,
						section: "checks",
						label: `${interfaceText().inspector.failing(failures)} · /verify list`,
					},
				]
			: []),
		...(peerFindings.length
			? [
					{
						status: "blocked" as const,
						section: "peerFindings",
						label: `${verificationSummary(peerFindings)} · /verification list`,
					},
				]
			: []),
		...activity.rows,
	];
	const summary = [
		goal ? text.goal(goal.status.replace(/_/g, " ")) : undefined,
		goal ? text.requirements(satisfied, goal.requirements.length) : undefined,
		shownPlans.length > 0 ? text.plans(shownPlans.length) : undefined,
		task ? text.taskStepCount(task.steps.length + task.archive.completed + task.archive.cancelled) : undefined,
		...activity.summary,
	].filter((value): value is string => value !== undefined);
	return {
		label: text.work,
		specialistCount: activity.specialistCount,
		workerLabels: activity.workerLabels,
		status:
			goal?.status === "blocked" ||
			goal?.status === "paused" ||
			activity.currentLanes.some((record) => record.status === "failed") ||
			shownPlans.some(planNeedsAttention)
				? "warning"
				: task?.steps.some((step) => step.status === "in_progress") || shownPlans.some(planIsMoving)
					? "running"
					: activity.workerStatus,
		summary,
		description: goal?.userGoal,
		wrapRows: true,
		rows,
		notices: goal?.blockedReason ? [{ status: "warning", text: goal.blockedReason }] : [],
		emptyText: text.emptyWork,
	};
}

/** Content-sized preview of the same inspector model. Detail remains in the work inspector. */
export function compactWorkPanel(model: OrchestrationPanelModel, limit = 6): OrchestrationPanelModel {
	const text = interfaceText().agentsOverlay;
	const rows = model.rows ?? [];
	const urgent = rows.filter((row) =>
		["blocked", "failed", "timeout", "budget_exhausted", "partial"].includes(row.status),
	);
	const active = rows.filter((row) => ["running", "in_progress", "queued"].includes(row.status));
	const pending = rows.filter((row) => row.status === "pending");
	const shown = [...urgent, ...active, ...pending].slice(0, limit);
	return {
		...model,
		label: text.compact,
		rows: shown.map((row) => ({
			...row,
			...(row.section === "workers" ? { label: workerTitle(row.label) } : {}),
			meta: undefined,
			details: undefined,
		})),
		summary:
			shown.length === 0 && rows.length > 0 ? [...(model.summary ?? []), text.finished(rows.length)] : model.summary,
		description: undefined,
		wrapRows: false,
		emptyText: undefined,
		hiddenRowCount: shown.length ? rows.length - shown.length : 0,
	};
}

export class AgentsOverlay implements Component {
	private readonly options: AgentsOverlayOptions;
	private readonly control?: MissionControl;
	private mounted = false;
	private elapsedRedrawEnabled = false;
	private elapsedRedrawTimer: ReturnType<typeof setTimeout> | undefined;
	private scrollTop = 0;
	private lastPageRows = 1;
	private lastMaxScroll = 0;

	constructor(options: AgentsOverlayOptions) {
		this.options = options;
		if (options.control)
			this.control = new MissionControl(
				options.control,
				options.keybindings,
				options.requestRender,
				options.initialWorker,
			);
	}

	mount(): void {
		if (this.mounted) return;
		this.mounted = true;
		this.scheduleElapsedRedraw();
	}

	private scheduleElapsedRedraw(): void {
		if (!this.mounted || !this.elapsedRedrawEnabled || this.elapsedRedrawTimer) return;
		this.elapsedRedrawTimer = setTimeout(() => {
			this.elapsedRedrawTimer = undefined;
			if (!this.mounted || !this.elapsedRedrawEnabled) return;
			this.options.requestRender();
			this.scheduleElapsedRedraw();
		}, ELAPSED_REDRAW_INTERVAL_MS);
		this.elapsedRedrawTimer.unref?.();
	}

	private setElapsedRedrawEnabled(enabled: boolean): void {
		this.elapsedRedrawEnabled = enabled;
		if (!enabled) {
			if (this.elapsedRedrawTimer) clearTimeout(this.elapsedRedrawTimer);
			this.elapsedRedrawTimer = undefined;
			return;
		}
		this.scheduleElapsedRedraw();
	}

	get capturesMouse(): boolean {
		return !!this.control;
	}
	cancelPointer(): void {
		this.control?.cancelPointer();
	}

	handleInput(data: string): void {
		if (this.control?.handleInput(data)) return;
		const mouse = parseMouseSequence(data);
		if (mouse) {
			if (mouse.action === "scroll") this.scrollBy(wheelScrollDelta(mouse.button));
			return;
		}
		if (
			this.options.onSwitchChat &&
			(this.options.keybindings.matches(data, "app.chat.switch") ||
				this.options.keybindings.matches(data, "app.agents.switchChat"))
		) {
			this.dispose();
			this.options.onClose();
			this.options.onSwitchChat();
			return;
		}
		if (
			this.options.keybindings.matches(data, "app.agents.close") ||
			this.options.keybindings.matches(data, "app.agents.open")
		) {
			this.dispose();
			this.options.onClose();
			return;
		}
		if (this.options.keybindings.matches(data, "app.transcript.top")) this.scrollTo(0);
		else if (this.options.keybindings.matches(data, "app.transcript.bottom")) this.scrollTo(this.lastMaxScroll);
		else if (this.options.keybindings.matches(data, "app.transcript.scrollUp")) this.scrollBy(-1);
		else if (this.options.keybindings.matches(data, "app.transcript.scrollDown")) this.scrollBy(1);
		else if (this.options.keybindings.matches(data, "app.transcript.pageUp")) this.scrollBy(-this.lastPageRows);
		else if (this.options.keybindings.matches(data, "app.transcript.pageDown")) this.scrollBy(this.lastPageRows);
	}

	render(width: number): string[] {
		const nowMs = this.options.now?.() ?? Date.now();
		const snapshot = this.options.snapshot();
		this.setElapsedRedrawEnabled(
			snapshot.laneRecords.some(
				(record) =>
					(record.type === "worker" || record.type === "managed-worker") &&
					record.status === "running" &&
					!workerHold(record) &&
					record.startedAt !== undefined &&
					!Number.isNaN(Date.parse(record.startedAt)),
			),
		);
		if (this.control) {
			const lanes = projectSpecialistLanes(snapshot.laneRecords);
			const view = this.control.render(
				width,
				this.options.viewportRows?.() ?? 24,
				lanes,
				(record) =>
					(record.attemptId ? snapshot.planStepByAttempt?.get(record.attemptId) : undefined) ?? record.label,
			);
			if (view) return view;
		}
		const model = buildWorkPanelModel(snapshot, nowMs);
		const surface = (text: string) => theme.bg("customMessageBg", truncateToWidth(text, width, "", true));
		const key = (action: Parameters<KeybindingsManager["getKeys"]>[0]) =>
			formatKeyText(this.options.keybindings.getKeys(action).join("/"), { capitalize: true });
		const body = renderOrchestrationPanelLines(theme, model, Math.max(1, width - 2), true);
		const viewportRows = Math.max(6, this.options.viewportRows?.() ?? 24);
		const pageRows = Math.max(3, viewportRows - 2);
		this.lastPageRows = pageRows;
		this.lastMaxScroll = Math.max(0, body.length - pageRows);
		this.scrollTop = Math.min(this.scrollTop, this.lastMaxScroll);
		const visible = body.slice(this.scrollTop, this.scrollTop + pageRows);
		const position =
			this.lastMaxScroll > 0 ? ` · ${this.scrollTop + 1}-${this.scrollTop + visible.length}/${body.length}` : "";
		const text = interfaceText().agentsOverlay;
		const switchChat = this.options.onSwitchChat ? ` · ${key("app.agents.switchChat")} ${text.switchChatHint}` : "";
		const tree = this.control?.hasWorkers ? `Tab ${text.control.tree} · ` : "";
		const footer = ` ${tree}${key("app.transcript.scrollUp")}/${key("app.transcript.scrollDown")} ${text.scrollHint} · ${key("app.transcript.pageUp")}/${key("app.transcript.pageDown")} ${text.pageHint} · ${key("app.transcript.top")}/${key("app.transcript.bottom")} ${text.jumpHint}${switchChat} · ${key("app.agents.close")} ${text.closeHint}${position}`;
		return [surface(""), ...visible.map((line) => surface(` ${line}`)), surface(theme.fg("muted", footer))];
	}

	invalidate(): void {}

	private scrollBy(delta: number): void {
		this.scrollTo(this.scrollTop + delta);
	}

	private scrollTo(next: number): void {
		this.scrollTop = Math.max(0, Math.min(this.lastMaxScroll, next));
		this.options.requestRender();
	}

	dispose(): void {
		this.control?.dispose();
		this.mounted = false;
		this.setElapsedRedrawEnabled(false);
	}
}
