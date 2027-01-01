import { stripVTControlCharacters } from "node:util";
import { singleLinePreview } from "@caupulican/pi-ai";
import { truncateToWidth, visibleWidth } from "@caupulican/pi-tui";
import {
	isActiveLaneStatus,
	isWorkerLaneWait,
	type LaneRecord,
	type WorkerLaneWait,
	workerHold,
} from "../../../core/autonomy/lane-tracker.ts";
import { type GoalState, isGoalExecutionActive, isGoalUnfinishedStatus } from "../../../core/goals/goal-state.ts";
import { interfaceText } from "../../../core/language/interface-text.ts";
import type { PlanView } from "../../../core/plan/plan-view.ts";
import { runningRootPlan } from "../../../core/plan/plan-view.ts";
import type { TaskStep, TaskStepsState } from "../../../core/tasks/task-state.ts";
import type { SessionWorkState } from "../../../kernel/session-work-state.ts";
import { workerTitle } from "../../../presentation/plain-text.ts";
import type { Theme, ThemeColor } from "../../../presentation/theme-model.ts";
import {
	ACTIVITY_FRAME_MS,
	type ActivityStatusMode,
	activityStatusPhrase,
	activityStatusPulse,
	renderActivityStatusText,
} from "./activity-status-animation.ts";
import { reducedMotionFromEnv } from "./flow-animator.ts";
import { visibleWorkerAssignments } from "./worker-display.ts";

export type ActivityLaneKind = "runtime" | "tool" | "task" | "worker" | "goal" | "queue" | "notice";
export type ActivityLaneStatus = "active" | "waiting" | "success" | "warning" | "failure" | "neutral";

function isActivityRunning(status: ActivityLaneStatus): boolean {
	return status === "active";
}

export interface ActivityLaneItem {
	id: string;
	kind: ActivityLaneKind;
	label: string;
	status: ActivityLaneStatus;
	/** Delivery details stay in the label. The available editor actions can change independently. */
	queueControls?: (foregroundBusy: boolean) => { count: string; send: string; edit: string };
	/** Short aggregation key (e.g. "bash", "python", "agent") for the concurrency slot. */
	tag?: string;
	toolCallId?: string;
	phase?: "input" | "worker-wait" | WorkerLaneWait;
	scope?: "foreground" | "background" | "worker";
	/** Target view visibility for notices (`"root"` hides Root session warnings while viewing a bot/team chat). */
	chatScope?: "root" | "global";
	/** Epoch ms when the work began; the live row shows the elapsed time next to its subject. */
	startedAt?: number;
	/**
	 * Epoch ms when this turn's first provider token arrived (`ActivityLaneController.markFirstToken`).
	 * Belongs to the turn that owns `startedAt`: a fresh clock always begins unmarked.
	 */
	firstTokenAt?: number;
	/** Epoch ms when the first provider content visible in the transcript arrived. */
	firstVisibleTokenAt?: number;
	/** Frozen display-clock end, independent of terminal retention. */
	completedAt?: number;
	/** Producer wall-clock origin, converted once into `startedAt`. */
	originAt?: string;
	/** Validated milliseconds to subtract from `originAt` (background handoff). */
	elapsedBeforeMs?: number;
	/** `observed` means first-seen, not a trustworthy producer start. */
	clockKind?: "known" | "observed";
	timingRole?: "oldest";
}

export interface ActivityLaneCanonicalSnapshot {
	goalState?: GoalState;
	taskState?: TaskStepsState;
	/** Retained plans in `listPlanViews` order; the running root plan takes the plan slot before task steps. */
	plans?: readonly PlanView[];
	laneRecords: readonly LaneRecord[];
}

/** Input and external admission waits have independent owners, even when the parent is hidden or settled. */
function isParentRuntimeItem(item: ActivityLaneItem): boolean {
	return item.kind === "runtime" && item.phase !== "input" && item.scope !== "background" && item.scope !== "worker";
}

export interface ActivityLaneProjection {
	active: ActivityLaneItem[];
	terminal: ActivityLaneItem[];
}
const DEFAULT_TERMINAL_HOLD_MS = 2_000;
const ELAPSED_TICK_MS = 1_000;
/**
 * Below this, the wait for the first token is not news and the row stays exactly as it was: one
 * elapsed figure. Above it the operator can no longer tell "the provider has not answered" from
 * "it is writing", which is the whole reason the mark exists (measured: p50 11.5 s to first token
 * on a slow-first-token provider, ~40 % of the turn's active time).
 */

/** `12s`, `1m12s`, `1h02m`: the coarsest unit the operator needs to judge "is it stuck". */
export function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}
const MAX_ACTIVITY_LABEL_LENGTH = 240;
const MAX_SEEN_TERMINALS = 512;
const MAX_TRANSIENT_ITEMS = 32;

export const BACKGROUND_TOOL_ACTIVITY_ID_PREFIX = "background-tool:";

/** The one live item that brackets a whole assistant turn, and so the only one that awaits a first token. */
export const RUNTIME_TURN_ACTIVITY_ID = "runtime:turn";

export function isTurnActivityItem(item: Pick<ActivityLaneItem, "id" | "kind">): boolean {
	return item.kind === "runtime" && item.id === RUNTIME_TURN_ACTIVITY_ID;
}

export function backgroundToolActivityId(taskId: string): string {
	return `${BACKGROUND_TOOL_ACTIVITY_ID_PREFIX}${taskId}`;
}

export function isBackgroundToolActivityItem(item: Pick<ActivityLaneItem, "id" | "kind">): boolean {
	return item.kind === "tool" && item.id.startsWith(BACKGROUND_TOOL_ACTIVITY_ID_PREFIX);
}
const STATUS_COLORS: Record<ActivityLaneStatus, ThemeColor> = {
	active: "muted",
	waiting: "warning",
	success: "success",
	warning: "warning",
	failure: "error",
	neutral: "muted",
};
function taskLabel(step: TaskStep, state: TaskStepsState): string {
	const total = state.steps.length + state.archive.completed + state.archive.cancelled;
	const activeIndex = state.steps.findIndex((candidate) => candidate.id === step.id);
	const archived = state.archive.completed + state.archive.cancelled;
	const position = Math.min(total, archived + Math.max(0, activeIndex) + 1);
	const activity = interfaceText().frame.activity;
	const prefix =
		step.status === "blocked" ? activity.blocked : step.status === "pending" ? activity.next : activity.step;
	const content = step.status === "in_progress" ? (step.activeForm ?? step.content) : step.content;
	return singleLinePreview(`${prefix} ${position}/${total} · ${content}`, MAX_ACTIVITY_LABEL_LENGTH);
}
function projectTaskState(state: TaskStepsState | undefined): ActivityLaneProjection {
	if (!state) return { active: [], terminal: [] };
	const inProgress = state.steps.find((step) => step.status === "in_progress");
	const blocked = state.steps.find((step) => step.status === "blocked");
	const pending = state.steps.find((step) => step.status === "pending");
	const current = inProgress ?? blocked ?? pending;
	const active = current
		? [
				{
					id: `task:${current.id}`,
					kind: "task" as const,
					label: taskLabel(current, state),
					status: current.status === "blocked" ? ("waiting" as const) : ("active" as const),
				},
			]
		: [];
	const terminal = state.steps
		.filter((step) => step.status === "completed" || step.status === "cancelled")
		.map(
			(step): ActivityLaneItem => ({
				id: `terminal:task:${step.id}:${step.status}:${step.updatedAt}`,
				kind: "task",
				label: singleLinePreview(
					step.status === "completed"
						? interfaceText().frame.activity.completed(step.content)
						: interfaceText().frame.activity.cancelled(step.content),
					MAX_ACTIVITY_LABEL_LENGTH,
				),
				status: step.status === "completed" ? "success" : "neutral",
			}),
		);
	return { active, terminal };
}

/** The running root plan's step counts in the plan slot; it waits on the owner while a step needs them. */
function projectPlanState(plans: readonly PlanView[] | undefined): ActivityLaneProjection {
	const plan = runningRootPlan(plans ?? []);
	if (!plan) return { active: [], terminal: [] };
	const needsOwner = plan.counts.heldOnOwner > 0;
	return {
		active: [
			{
				id: `plan:${plan.planId}`,
				kind: "task",
				label: singleLinePreview(
					`${needsOwner ? interfaceText().frame.activity.needsYou : interfaceText().frame.activity.plan} ${plan.counts.accepted}/${plan.counts.total} · ${plan.title}`,
					MAX_ACTIVITY_LABEL_LENGTH,
				),
				status: needsOwner ? "waiting" : "active",
			},
		],
		terminal: [],
	};
}
function projectGoalState(state: GoalState | undefined): ActivityLaneProjection {
	if (!state) return { active: [], terminal: [] };
	const rounds = state.continuationTurnsUsed ?? 0;
	const activeMs = state.continuationWallClockMs ?? 0;
	const metricsSuffix =
		rounds > 0 || activeMs > 0
			? ` (${[activeMs > 0 ? formatElapsed(activeMs) : undefined, rounds > 0 ? `${rounds}r` : undefined].filter(Boolean).join(" · ")})`
			: "";
	if (isGoalUnfinishedStatus(state.status)) {
		const activity = interfaceText().frame.activity;
		const running = isGoalExecutionActive(state.status);
		return {
			active: [
				{
					id: `goal:${state.goalId}`,
					kind: "goal",
					label: `${isGoalExecutionActive(state.status) ? activity.goal : activity.goalStopped(state.status)}${metricsSuffix}`,
					status: running ? "active" : "waiting",
					...(state.createdAt ? { originAt: state.createdAt } : {}),
				},
			],
			terminal: [],
		};
	}
	return {
		active: [],
		terminal: [
			{
				id: `terminal:goal:${state.goalId}:${state.status}:${state.updatedAt}`,
				kind: "goal",
				label: `${state.status === "completed" ? interfaceText().frame.activity.goalAchieved : interfaceText().frame.activity.goalClosed}${metricsSuffix}`,
				status: state.status === "completed" ? "success" : "neutral",
			},
		],
	};
}
function projectLaneRecords(records: readonly LaneRecord[]): ActivityLaneProjection {
	const workers = visibleWorkerAssignments(records).filter(
		(record) => record.type === "worker" || record.type === "managed-worker",
	);
	const text = interfaceText().frame.activity;
	const active = workers
		.filter((record) => isActiveLaneStatus(record.status))
		.map((record): ActivityLaneItem => {
			const hold = workerHold(record);
			const queued = record.status === "queued";
			return {
				id: `worker:${record.laneId}`,
				kind: "worker",
				label: workerTitle(record.label),
				status: hold || queued ? "waiting" : "active",
				tag: hold
					? text.agentHold[hold]
					: record.type === "managed-worker"
						? queued
							? text.managedAgentQueued
							: text.managedAgentRunning
						: queued
							? text.agentQueued
							: text.agentRunning,
				...(hold ? { phase: hold } : record.startedAt ? { originAt: record.startedAt } : {}),
			};
		});
	// Terminal workers are projected only after the foreground delivery owner resolves the
	// observation receipt. This prevents already-read events from flashing in the TUI.
	return { active, terminal: [] };
}

export function projectActivityLane(snapshot: ActivityLaneCanonicalSnapshot): ActivityLaneProjection {
	const plan = projectPlanState(snapshot.plans);
	const task = projectTaskState(snapshot.taskState);
	const lanes = projectLaneRecords(snapshot.laneRecords);
	const goal = projectGoalState(snapshot.goalState);
	return {
		active: [...plan.active, ...task.active, ...lanes.active, ...goal.active],
		terminal: [...task.terminal, ...lanes.terminal, ...goal.terminal],
	};
}

/**
 * Slot layout. One row, fixed slot order and anchors, left to right by stability:
 *
 *   ● working  Step 2/5 · Confirming duplicate-charge risk      2 bash  Queued 1  ● Read finished
 *   turn       plan (only elastic slot)                         concurrency/queue  last event
 *
 * Queue actions are whole phrases. The live subject and plan can shrink around them
 * as optional events and concurrency counts drop away.
 * Color carries status only; labels stay in the text/muted hierarchy.
 */
const TURN_TEXT_MAX = 32;
const ANIMATED_TURN_TEXT_MAX = 44;
const INDICATOR_TEXT_MAX = 48;
/** The subject keeps at least this much of the slot when the timing suffix is long. */
const TURN_TEXT_MIN_LABEL = 8;
const EVENT_TEXT_MAX = 36;
const SECONDARY_TEXT_MAX = 80;
const AGGREGATE_GROUP_MAX = 3;
const PLAN_TEXT_MIN = 24;
const SLOT_GAP_WIDTH = 2;
function isTerminalStatus(status: ActivityLaneStatus): boolean {
	return status === "success" || status === "warning" || status === "failure" || status === "neutral";
}
interface AggregateGroup {
	tag: string;
	count: number;
	waiting: boolean;
	kind?: ActivityLaneKind;
}
interface LaneSlots {
	turn: ActivityLaneItem | undefined;
	overlay: ActivityLaneItem | undefined;
	externalWait: ActivityLaneItem | undefined;
	/** The one live tool or worker when exactly one runs: it becomes the subject of the turn slot. */
	soloTool: ActivityLaneItem | undefined;
	running: ActivityLaneItem[];
	plan: ActivityLaneItem | undefined;
	groups: AggregateGroup[];
	queue: ActivityLaneItem | undefined;
	event: ActivityLaneItem | undefined;
}
function normalizeActivityTag(tag: string | undefined, fallback: "tool" | "worker"): string {
	const normalized = (tag ?? fallback)
		.replace(/[_\s-]+/g, " ")
		.trim()
		.toLowerCase();
	return normalized || fallback;
}
function classifySlots(items: readonly ActivityLaneItem[]): LaneSlots {
	let turn: ActivityLaneItem | undefined;
	let overlay: ActivityLaneItem | undefined;
	let externalWait: ActivityLaneItem | undefined;
	let plan: ActivityLaneItem | undefined;
	let goal: ActivityLaneItem | undefined;
	let queue: ActivityLaneItem | undefined;
	let event: ActivityLaneItem | undefined;
	const groups = new Map<string, AggregateGroup>();
	const running: ActivityLaneItem[] = [];
	const inputCalls = new Set(items.filter((item) => item.phase === "input").map((item) => `tool:${item.toolCallId}`));
	for (const item of items) {
		if (isTerminalStatus(item.status)) {
			event = item; // last one wins: transients are ordered oldest-first
			continue;
		}
		switch (item.kind) {
			case "runtime":
				if (isTurnActivityItem(item)) turn = item;
				else if (item.scope === "background" || item.scope === "worker") externalWait ??= item;
				else if (item.phase === "input" || !overlay || (item.status === "waiting" && overlay.phase !== "input"))
					overlay = item;
				break;
			case "task":
				plan ??= item;
				break;
			case "goal":
				goal ??= item;
				break;
			case "queue":
				queue ??= item;
				break;
			case "tool":
			case "worker": {
				const waiting = item.status === "waiting" || inputCalls.has(item.id);
				running.push(waiting ? { ...item, status: "waiting" } : item);
				const tag = normalizeActivityTag(item.tag, item.kind);
				const group = groups.get(tag) ?? { tag, count: 0, waiting: false, kind: item.kind };
				group.count += 1;
				if (waiting) group.waiting = true;
				if (item.kind === "worker") group.kind = "worker";
				groups.set(tag, group);
				break;
			}
			case "notice":
				break;
		}
	}
	return {
		turn,
		overlay,
		externalWait,
		soloTool: running.length === 1 ? running[0] : undefined,
		running,
		plan: plan ?? goal,
		groups: [...groups.values()],
		queue,
		event,
	};
}

/** Match the displayed activity, including a wait overlay suppressing the parent pulse. */
function hasAnimatedActivity(slots: LaneSlots): boolean {
	if (slots.running.some((item) => isActivityRunning(item.status))) return true;
	const primary = slots.overlay ?? (!slots.turn ? slots.externalWait : undefined) ?? slots.turn;
	return primary !== undefined && isActivityRunning(primary.status);
}
function oldestTimedItem(items: readonly ActivityLaneItem[]): ActivityLaneItem | undefined {
	const active = items.filter((item) => isActivityRunning(item.status));
	const candidates = active.length ? active : items;
	const known = candidates.filter((item) => item.startedAt !== undefined && item.clockKind !== "observed");
	const timed = known.length ? known : candidates.filter((item) => item.startedAt !== undefined);
	if (timed.length === 0) {
		const first = items[0];
		return first ? { ...first, clockKind: first.clockKind ?? "observed" } : undefined;
	}
	const oldest = timed.reduce((current, item) =>
		(item.startedAt ?? Number.POSITIVE_INFINITY) < (current.startedAt ?? Number.POSITIVE_INFINITY) ? item : current,
	);
	return {
		...oldest,
		timingRole:
			oldest.clockKind === "observed" || (oldest.kind === "tool" && !isBackgroundToolActivityItem(oldest))
				? undefined
				: "oldest",
	};
}
function resolveDisplayClock(
	item: Omit<ActivityLaneItem, "status">,
	now: number,
	previous: ActivityLaneItem | undefined,
	observedIfMissing: boolean,
	wallNow = now,
): Pick<ActivityLaneItem, "startedAt" | "clockKind"> {
	if (
		previous?.startedAt !== undefined &&
		item.originAt === previous.originAt &&
		item.elapsedBeforeMs === previous.elapsedBeforeMs &&
		item.startedAt === undefined
	) {
		return { startedAt: previous.startedAt, clockKind: previous.clockKind };
	}
	const extra = item.elapsedBeforeMs;
	if (extra !== undefined && (!Number.isFinite(extra) || extra < 0)) {
		return { startedAt: previous?.startedAt ?? now, clockKind: "observed" };
	}
	if (item.originAt) {
		const parsed = Date.parse(item.originAt);
		if (!Number.isFinite(parsed)) return { startedAt: previous?.startedAt ?? now, clockKind: "observed" };
		if (parsed > wallNow) return { startedAt: previous?.startedAt ?? now, clockKind: "observed" };
		const origin = now - (wallNow - parsed + (extra ?? 0));
		const startedAt = previous?.startedAt !== undefined ? Math.min(previous.startedAt, origin) : origin;
		return { startedAt, clockKind: "known" };
	}
	if (item.startedAt !== undefined) {
		if (!Number.isFinite(item.startedAt) || item.startedAt < 0 || item.startedAt > now) {
			return { startedAt: previous?.startedAt ?? now, clockKind: "observed" };
		}
		const startedAt =
			previous?.startedAt !== undefined ? Math.min(previous.startedAt, item.startedAt) : item.startedAt;
		return { startedAt, clockKind: item.clockKind ?? previous?.clockKind ?? "known" };
	}
	if (previous?.startedAt !== undefined) {
		return { startedAt: previous.startedAt, clockKind: previous.clockKind };
	}
	if (item.kind === "runtime" || item.kind === "tool" || item.kind === "worker") {
		return { startedAt: now, clockKind: observedIfMissing ? "observed" : "known" };
	}
	return {};
}
function sameActivityItem(a: ActivityLaneItem | undefined, b: ActivityLaneItem): boolean {
	return (
		a !== undefined &&
		a.id === b.id &&
		a.kind === b.kind &&
		a.label === b.label &&
		a.status === b.status &&
		a.tag === b.tag &&
		a.toolCallId === b.toolCallId &&
		a.phase === b.phase &&
		a.scope === b.scope &&
		a.chatScope === b.chatScope &&
		a.queueControls === b.queueControls &&
		a.startedAt === b.startedAt &&
		a.firstTokenAt === b.firstTokenAt &&
		a.firstVisibleTokenAt === b.firstVisibleTokenAt &&
		a.completedAt === b.completedAt &&
		a.originAt === b.originAt &&
		a.elapsedBeforeMs === b.elapsedBeforeMs &&
		a.clockKind === b.clockKind &&
		a.timingRole === b.timingRole
	);
}
function renderConcurrency(theme: Theme, groups: readonly AggregateGroup[]): string {
	const parts: string[] = [];
	const shown = groups.slice(0, AGGREGATE_GROUP_MAX);
	for (const group of shown) {
		const tag = group.count === 1 ? group.tag : group.tag.replace(/\bagent\b/, "agents");
		parts.push(theme.fg(group.waiting ? "warning" : "muted", `${group.count} ${tag}`));
	}
	const overflow = groups.length - shown.length;
	if (overflow > 0) parts.push(theme.fg("dim", `+${overflow}`));
	return parts.join(theme.fg("dim", " · "));
}

export interface ActivityStatusRow {
	readonly preferredWidth: number;
	/** Room for both the live subject and a usable queue action before telemetry. */
	readonly minimumWidth?: number;
	readonly awaitingInput?: boolean;
	render(width: number): string;
}
type ActivityIndicator = (width: number) => readonly string[];
type ActivityWork = Pick<SessionWorkState, "phase" | "foregroundBusy">;
function queueChoices({ queue: item, overlay }: LaneSlots, foregroundBusy: boolean) {
	if (!item?.queueControls) return undefined;
	const { count, send: submit, edit } = item.queueControls(foregroundBusy);
	// A compaction overlay can still be visible while its completion event settles.
	const compacting = overlay?.id === "runtime:compaction";
	const send = compacting ? "" : submit;
	const join = (...parts: string[]) => parts.filter(Boolean).join(" · ");
	const full = join(item.label, send, edit);
	const primary = join(count, send || edit);
	const choices = [full, join(item.label, send || edit), join(count, send, edit), primary, count];
	return {
		cancellable: compacting || overlay?.id === "runtime:retry",
		preferred: visibleWidth(full),
		primary: visibleWidth(primary),
		count: visibleWidth(count),
		fit: (width: number) => choices.find((text) => visibleWidth(text) <= width) ?? "",
	};
}
function activityStatusRow(
	theme: Theme,
	items: readonly ActivityLaneItem[],
	now: number,
	animate: boolean,
	compatibilityIndicator?: ActivityIndicator,
	work?: ActivityWork,
): ActivityStatusRow | undefined {
	const slots = classifySlots(items);
	if (!slots.turn && !slots.overlay) slots.overlay = slots.externalWait;
	const indicator =
		slots.overlay?.status === "waiting"
			? ""
			: (compatibilityIndicator?.(INDICATOR_TEXT_MAX)
					.find((line) => stripVTControlCharacters(line).trim())
					?.trim() ?? "");
	if (
		!indicator &&
		!slots.turn &&
		!slots.overlay &&
		!slots.plan &&
		!slots.groups.length &&
		!slots.queue &&
		!slots.event
	)
		return undefined;

	// Compaction can settle before the next sample. Its busy flag never enables empty submit.
	const queue = queueChoices(slots, work?.phase !== "compacting" && work?.foregroundBusy === true);
	let subjectMinimum = indicator || slots.turn || slots.overlay || slots.running.length ? TURN_TEXT_MIN_LABEL + 2 : 0;
	// A finished turn can leave a held queue. Its failure or cancellation is still the leading fact.
	if (
		queue &&
		!indicator &&
		!slots.turn &&
		!slots.overlay &&
		!slots.running.length &&
		(slots.event?.status === "failure" || (slots.event?.kind === "runtime" && slots.event.status === "neutral"))
	) {
		slots.overlay = slots.event;
		slots.event = undefined;
		subjectMinimum = Math.min(TURN_TEXT_MAX, visibleWidth(slots.overlay.label)) + 2;
	} else if (queue?.cancellable && slots.overlay) {
		// The cancel binding is part of the retry/compaction title.
		subjectMinimum = visibleWidth(slots.overlay.label) + 2;
	}
	const minimumWidth = queue ? queue.primary + (subjectMinimum ? subjectMinimum + SLOT_GAP_WIDTH : 0) : undefined;
	const preferredWidth =
		(indicator ? Math.min(INDICATOR_TEXT_MAX, visibleWidth(indicator)) : Math.max(subjectMinimum, TURN_TEXT_MAX)) +
		(slots.plan ? PLAN_TEXT_MIN + SLOT_GAP_WIDTH : 0) +
		(slots.queue
			? (queue?.preferred ?? Math.min(SECONDARY_TEXT_MAX, visibleWidth(slots.queue.label))) + SLOT_GAP_WIDTH
			: 0);
	return {
		preferredWidth,
		minimumWidth,
		awaitingInput: slots.overlay?.phase === "input" && !slots.running.some((item) => isActivityRunning(item.status)),
		render: (width) =>
			renderActivityLaneLine(theme, slots, width, now, animate, indicator, queue, subjectMinimum, work),
	};
}
function renderActivityLaneLine(
	theme: Theme,
	slots: LaneSlots,
	safeWidth: number,
	now: number,
	animate: boolean,
	indicator: string,
	queue: ReturnType<typeof queueChoices>,
	subjectMinimum: number,
	work?: ActivityWork,
): string {
	if (safeWidth < 3) return "";
	let subjectWidth = safeWidth;
	if (queue && subjectMinimum) {
		const space = safeWidth - subjectMinimum - SLOT_GAP_WIDTH;
		const reserved = space >= queue.primary ? queue.primary : space >= queue.count ? queue.count : 0;
		if (reserved) subjectWidth -= reserved + SLOT_GAP_WIDTH;
	}
	const gap = " ".repeat(SLOT_GAP_WIDTH);
	// Keep timing at the end of the subject, in units that do not depend on the label.
	const elapsed = (item: ActivityLaneItem | undefined): string => {
		if (item?.startedAt === undefined) return "";
		const total = formatElapsed((item.completedAt ?? now) - item.startedAt);
		const activity = interfaceText().frame.activity;
		const kind =
			item.clockKind === "observed" ? activity.observed : item.timingRole === "oldest" ? activity.oldest : "";
		return ` (${kind}${total})`;
	};

	// A specific tool can replace the generic Working subject; it keeps the turn's clock.
	let turnPart = "";
	let namesSoloTool = false;
	const backgroundSubject = !slots.turn && slots.running.length > 0 ? oldestTimedItem(slots.running) : undefined;
	const externalRunning = slots.running.some((item) => isActivityRunning(item.status));
	const wait = slots.overlay?.status === "waiting" ? slots.overlay : undefined;
	const subject = slots.turn ?? (queue?.cancellable ? slots.overlay : backgroundSubject) ?? slots.overlay;
	if (indicator) {
		turnPart = truncateToWidth(indicator, Math.min(INDICATOR_TEXT_MAX, subjectWidth), "…");
	} else if (subject) {
		const status = externalRunning ? "active" : (wait?.status ?? subject.status);
		const dotColor: ThemeColor = status === "active" ? "accent" : STATUS_COLORS[status];
		const elapsedMs = subject.startedAt === undefined ? 0 : Math.max(0, now - subject.startedAt);
		const solo = slots.soloTool;
		const soloTool = solo?.kind === "tool" && !isBackgroundToolActivityItem(solo) ? solo : undefined;
		const toolSubject =
			!slots.overlay &&
			soloTool &&
			isActivityRunning(soloTool.status) &&
			slots.turn?.label === interfaceText().frame.working.workingMessage
				? soloTool
				: undefined;
		let mode: ActivityStatusMode | undefined;
		if (!slots.overlay && !toolSubject) {
			if (work?.phase !== "proactive_nudge" && slots.running.some((item) => item.phase === "worker-wait"))
				mode = "worker-wait";
			else if (slots.turn?.label === interfaceText().frame.working.thinkingMessage) mode = "thinking";
			else if (slots.turn?.label === interfaceText().frame.working.workingMessage) mode = "working";
			else if (backgroundSubject?.kind === "worker" && isActivityRunning(backgroundSubject.status))
				mode = work?.phase === "waiting_worker" ? "worker-wait" : "workers";
		}
		const turnTextMax = mode && !slots.queue ? ANIMATED_TURN_TEXT_MAX : TURN_TEXT_MAX;
		let animatedLabel = "";
		const withTiming = (label: string, item: ActivityLaneItem): string => {
			let suffix = elapsed(item);
			const maximum = Math.max(turnTextMax, subjectMinimum - 2 + visibleWidth(suffix));
			const available = Math.max(0, Math.min(maximum, subjectWidth - 2));
			if (visibleWidth(suffix) + TURN_TEXT_MIN_LABEL > available && item.startedAt !== undefined) {
				const kind = item.clockKind === "observed" ? interfaceText().frame.activity.observed : "";
				suffix = ` (${kind}${formatElapsed((item.completedAt ?? now) - item.startedAt)})`;
			}
			if (queue && visibleWidth(suffix) + subjectMinimum - 2 > available) suffix = "";
			if (
				(mode === "worker-wait" || work?.phase === "proactive_nudge") &&
				visibleWidth(suffix) + TURN_TEXT_MIN_LABEL > available
			)
				suffix = "";
			if (!label) return suffix.trim();
			const labelWidth = Math.max(0, available - visibleWidth(suffix));
			if (mode) label = activityStatusPhrase(mode);
			if (mode && subjectWidth < 24 && visibleWidth(label) > labelWidth)
				label =
					mode === "worker-wait" ? interfaceText().frame.activity.waiting : interfaceText().frame.activity.working;
			const renderedLabel = truncateToWidth(label, labelWidth, "…");
			if (mode) animatedLabel = renderedLabel;
			return `${renderedLabel}${suffix}`;
		};
		let text = "";
		if (slots.turn) {
			namesSoloTool = toolSubject !== undefined;
			text = withTiming(
				wait
					? externalRunning && !queue?.cancellable
						? interfaceText().frame.activity.working
						: wait.label
					: (slots.overlay?.label ?? toolSubject?.label ?? slots.turn.label),
				slots.turn,
			);
		} else if (slots.overlay && (!externalRunning || queue?.cancellable)) {
			text = withTiming(slots.overlay.label, slots.overlay);
		} else if (backgroundSubject) {
			namesSoloTool = soloTool !== undefined && isActivityRunning(soloTool.status);
			const label =
				backgroundSubject.status === "waiting"
					? isWorkerLaneWait(backgroundSubject.phase)
						? interfaceText().frame.activity.agentHold[backgroundSubject.phase]
						: interfaceText().frame.activity.agentsQueued
					: namesSoloTool
						? backgroundSubject.label
						: interfaceText().frame.activity.backgroundWork;
			text = withTiming(label, backgroundSubject);
		} else if (slots.overlay) {
			text = withTiming(slots.overlay.label, slots.overlay);
		}
		const motion = animate && hasAnimatedActivity(slots);
		const pulse = theme.fg(dotColor, activityStatusPulse(elapsedMs, motion));
		const renderedText = animatedLabel
			? renderActivityStatusText(theme, animatedLabel, elapsedMs, motion) +
				theme.fg("muted", text.slice(animatedLabel.length))
			: theme.fg("muted", text);
		turnPart = text ? `${pulse} ${renderedText}` : pulse;
		if (slots.plan && !slots.queue && safeWidth >= TURN_TEXT_MAX + PLAN_TEXT_MIN + 4) {
			const padTarget =
				safeWidth >= ANIMATED_TURN_TEXT_MAX + PLAN_TEXT_MIN + 4 ? ANIMATED_TURN_TEXT_MAX + 2 : turnTextMax + 2;
			turnPart += " ".repeat(Math.max(0, padTarget - visibleWidth(turnPart)));
		}
	}

	// Plan slot: task/goal only. With no timed activity, its label leads.
	const planItem = slots.plan;
	const planText = planItem?.label ?? "";
	const planColor: ThemeColor = planItem
		? planItem.kind === "goal"
			? "accent"
			: planItem.status === "waiting"
				? "warning"
				: "text"
		: "muted";

	// Right-aligned slots at natural size. Events and concurrency drop before the plan
	// shrinks below its preferred width; the user-owned queue state remains visible.
	let concurrencyPart = namesSoloTool ? "" : renderConcurrency(theme, slots.groups);
	const secondary =
		slots.queue?.label ??
		(externalRunning && wait
			? `${isParentRuntimeItem(wait) ? interfaceText().frame.activity.parent : ""}${wait.label}`
			: slots.externalWait !== slots.overlay
				? slots.externalWait?.label
				: undefined);
	const leftBase = visibleWidth(turnPart);
	const secondaryBudget = Math.max(0, safeWidth - leftBase - (leftBase ? SLOT_GAP_WIDTH : 0));
	const secondaryText = queue
		? queue.fit(secondaryBudget)
		: truncateToWidth(secondary ?? "", Math.min(secondaryBudget, SECONDARY_TEXT_MAX), "…");
	const queuePart = secondaryText ? theme.fg("warning", secondaryText) : "";
	let eventPart =
		slots.event &&
		!(
			slots.event.kind === "runtime" &&
			(slots.running.length > 0 || slots.turn || slots.overlay || slots.externalWait)
		)
			? `${theme.fg(STATUS_COLORS[slots.event.status], "●")} ${theme.fg(
					"muted",
					truncateToWidth(slots.event.label + elapsed(slots.event), EVENT_TEXT_MAX, "…"),
				)}`
			: "";
	const rightPart = (): string => [concurrencyPart, queuePart, eventPart].filter(Boolean).join(gap);
	if (queuePart) {
		if (visibleWidth(rightPart()) > secondaryBudget) eventPart = "";
		if (visibleWidth(rightPart()) > secondaryBudget) concurrencyPart = "";
	}
	const planGap = turnPart && planText ? SLOT_GAP_WIDTH : 0;
	const planBudget = (): number => {
		let right = visibleWidth(rightPart());
		if (right > 0) right += SLOT_GAP_WIDTH; // breathing room before the right block
		return safeWidth - leftBase - planGap - right;
	};
	const preferredPlanWidth = Math.max(PLAN_TEXT_MIN, Math.min(visibleWidth(planText), TURN_TEXT_MAX));
	const hasWorkerGroup = slots.groups.some((g) => g.kind === "worker");
	if (planText && planBudget() < preferredPlanWidth && eventPart) eventPart = "";
	if (planText && planBudget() < preferredPlanWidth && concurrencyPart && !hasWorkerGroup) concurrencyPart = "";
	const planAvailable = Math.max(0, planBudget());
	const planPart = planText ? theme.fg(planColor, truncateToWidth(planText, planAvailable, "…")) : "";
	const renderedRightPart = rightPart();
	let line = turnPart + (turnPart && planPart ? gap : "") + planPart;
	if (renderedRightPart) {
		const pad = Math.max(line ? SLOT_GAP_WIDTH : 0, safeWidth - visibleWidth(line) - visibleWidth(renderedRightPart));
		line += " ".repeat(pad) + renderedRightPart;
	}
	return truncateToWidth(line, safeWidth, "");
}

export class ActivityLaneComponent {
	private readonly theme: Theme;
	private readonly requestRender: (kind?: "presentation") => void;
	private readonly terminalHoldMs: number;
	private sessionKey: string | undefined;
	private readonly canonical = new Map<string, ActivityLaneItem>();
	private readonly live = new Map<string, ActivityLaneItem>();
	private readonly transient = new Map<string, ActivityLaneItem>();
	private readonly transientTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly seenTerminalKeys = new Set<string>();
	private transientSequence = 0;
	private readonly now: () => number;
	private readonly wallNow: () => number;
	private foregroundEpoch?: number;
	private foregroundOutcome?: { status: "success" | "failure" | "neutral"; label: string };
	private parentVisible = true;
	private rootChatActive = true;
	/** Runs only while timed work is live, so the elapsed figure advances; never keeps the process alive. */
	private ticker?: ReturnType<typeof setInterval>;
	private tickerIntervalMs = ELAPSED_TICK_MS;
	/** Clocks on screen the lane does not own (the Decision graph's stage and System One evaluation). */
	private readonly externalClocks = new Set<string>();
	constructor(
		theme: Theme,
		requestRender: (kind?: "presentation") => void,
		terminalHoldMs = DEFAULT_TERMINAL_HOLD_MS,
		wallNow: () => number = Date.now,
		monotonicNow: () => number = wallNow === Date.now ? () => performance.now() : wallNow,
	) {
		this.theme = theme;
		this.requestRender = requestRender;
		this.terminalHoldMs = terminalHoldMs;
		this.wallNow = wallNow;
		const wallAnchor = wallNow();
		const monotonicAnchor = monotonicNow();
		this.now = () => wallAnchor + Math.max(0, monotonicNow() - monotonicAnchor);
	}

	/**
	 * Registers or clears a named clock that lives outside the lane; the one existing ticker covers
	 * it too. Never a second interval, never a row.
	 */
	setExternalClock(id: string, running: boolean): void {
		if (running === this.externalClocks.has(id)) return;
		if (running) this.externalClocks.add(id);
		else this.externalClocks.delete(id);
		this.syncTicker();
	}
	private syncTicker(): void {
		const visible = [...this.live.values(), ...this.canonical.values()].filter(
			(item) => this.parentVisible || !isParentRuntimeItem(item),
		);
		const timed = this.externalClocks.size > 0 || visible.some((item) => item.startedAt !== undefined);
		const intervalMs =
			!reducedMotionFromEnv() && hasAnimatedActivity(classifySlots(visible)) ? ACTIVITY_FRAME_MS : ELAPSED_TICK_MS;
		if (this.ticker && intervalMs !== this.tickerIntervalMs) {
			clearInterval(this.ticker);
			this.ticker = undefined;
		}
		if (timed && !this.ticker) {
			this.tickerIntervalMs = intervalMs;
			let second = Math.floor(this.now() / ELAPSED_TICK_MS);
			this.ticker = setInterval(() => {
				// Animation only needs a paint. Refresh the sampled graph and other views at clock cadence.
				const nextSecond = Math.floor(this.now() / ELAPSED_TICK_MS);
				this.requestRender(intervalMs === ACTIVITY_FRAME_MS && second === nextSecond ? "presentation" : undefined);
				second = nextSecond;
			}, intervalMs);
			this.ticker.unref?.();
		} else if (!timed && this.ticker) {
			clearInterval(this.ticker);
			this.ticker = undefined;
		}
	}
	private setLive(item: Omit<ActivityLaneItem, "status">, status: "active" | "waiting", publish = true): boolean {
		const previous = this.live.get(item.id);
		const clock = resolveDisplayClock(item, this.now(), previous, isBackgroundToolActivityItem(item), this.wallNow());
		const firstTokenAt = item.firstTokenAt ?? previous?.firstTokenAt;
		const firstVisibleTokenAt = item.firstVisibleTokenAt ?? previous?.firstVisibleTokenAt;
		const next = {
			...item,
			label: singleLinePreview(item.label, MAX_ACTIVITY_LABEL_LENGTH),
			status,
			...clock,
			firstTokenAt,
			firstVisibleTokenAt,
		};
		if (sameActivityItem(previous, next)) return false;
		this.live.set(item.id, next);
		if (publish) {
			this.syncTicker();
			this.requestRender();
		}
		return true;
	}
	private rememberTerminal(key: string): void {
		this.seenTerminalKeys.add(key);
		while (this.seenTerminalKeys.size > MAX_SEEN_TERMINALS) {
			const oldest = this.seenTerminalKeys.values().next().value;
			if (oldest === undefined) break;
			this.seenTerminalKeys.delete(oldest);
		}
	}
	private addTransient(item: ActivityLaneItem): void {
		while (this.transient.size >= MAX_TRANSIENT_ITEMS) {
			const oldest = this.transient.keys().next().value;
			if (oldest === undefined) break;
			clearTimeout(this.transientTimers.get(oldest));
			this.transient.delete(oldest);
			this.transientTimers.delete(oldest);
		}
		const id = `${item.id}:${++this.transientSequence}`;
		this.transient.set(id, { ...item, id });
		const holdMs = item.status === "failure" ? Math.max(4_000, this.terminalHoldMs) : this.terminalHoldMs;
		const timer = setTimeout(() => {
			this.transient.delete(id);
			this.transientTimers.delete(id);
			this.requestRender();
		}, holdMs);
		timer.unref?.();
		this.transientTimers.set(id, timer);
	}
	private applyProjection(projection: ActivityLaneProjection, showNewTerminals: boolean): void {
		const keep = new Set<string>();
		let changed = false;
		for (const item of projection.active) {
			keep.add(item.id);
			const previous = this.canonical.get(item.id);
			const phaseChanged =
				previous !== undefined && (previous.status !== item.status || previous.originAt !== item.originAt);
			const clock = isWorkerLaneWait(item.phase)
				? {}
				: resolveDisplayClock(item, this.now(), phaseChanged ? undefined : previous, true, this.wallNow());
			const next = { ...item, ...clock };
			if (!sameActivityItem(previous, next)) {
				this.canonical.set(item.id, next);
				changed = true;
			}
		}
		for (const id of this.canonical.keys()) {
			if (keep.has(id)) continue;
			this.canonical.delete(id);
			changed = true;
		}
		for (const item of projection.terminal.slice(-MAX_SEEN_TERMINALS)) {
			if (showNewTerminals && !this.seenTerminalKeys.has(item.id)) {
				this.addTransient(item);
				changed = true;
			}
			this.rememberTerminal(item.id);
		}
		if (changed) {
			this.syncTicker();
			this.requestRender();
		}
	}
	replaceCanonical(sessionKey: string, snapshot: ActivityLaneCanonicalSnapshot): void {
		if (this.sessionKey !== sessionKey) {
			this.clearTransient();
			this.live.clear();
			this.canonical.clear();
			this.foregroundEpoch = undefined;
			this.foregroundOutcome = undefined;
			this.syncTicker();
			this.seenTerminalKeys.clear();
			this.sessionKey = sessionKey;
			this.requestRender();
		}
		this.applyProjection(projectActivityLane(snapshot), false);
	}
	updateCanonical(sessionKey: string, snapshot: ActivityLaneCanonicalSnapshot): void {
		if (this.sessionKey !== sessionKey) {
			this.replaceCanonical(sessionKey, snapshot);
			return;
		}
		this.applyProjection(projectActivityLane(snapshot), true);
	}
	start(item: Omit<ActivityLaneItem, "status">): void {
		this.setLive(item, "active");
	}
	wait(item: Omit<ActivityLaneItem, "status">): void {
		this.setLive(item, "waiting");
	}

	/**
	 * Stamp the arrival of provider content and whether the operator can see it. The first provider
	 * and first visible stamps are independently idempotent, so callers may mark every content delta.
	 * A no-op for an item that is not live or has no clock to measure against.
	 */
	markFirstToken(id: string, visibility: "visible" | "hidden" = "visible", at: number = this.now()): void {
		const current = this.live.get(id);
		if (!current || current.startedAt === undefined) return;
		const firstTokenAt = current.firstTokenAt ?? at;
		const firstVisibleTokenAt =
			visibility === "visible" ? (current.firstVisibleTokenAt ?? at) : current.firstVisibleTokenAt;
		if (firstTokenAt === current.firstTokenAt && firstVisibleTokenAt === current.firstVisibleTokenAt) return;
		this.live.set(id, { ...current, firstTokenAt, firstVisibleTokenAt });
		this.requestRender();
	}
	update(id: string, label: string): void {
		const current = this.live.get(id);
		if (!current) return;
		const next = singleLinePreview(label, MAX_ACTIVITY_LABEL_LENGTH);
		if (current.label === next) return;
		this.live.set(id, { ...current, label: next });
		this.requestRender();
	}
	remove(id: string): void {
		if (!this.live.delete(id)) return;
		this.syncTicker();
		this.requestRender();
	}
	removeByPrefix(prefix: string): void {
		this.removeMatching((item) => item.id.startsWith(prefix));
	}
	private removeMatching(matches: (item: ActivityLaneItem) => boolean): void {
		let removed = false;
		for (const [id, item] of this.live) {
			if (!matches(item)) continue;
			this.live.delete(id);
			removed = true;
		}
		if (!removed) return;
		this.syncTicker();
		this.requestRender();
	}
	reconcileByPrefix(prefix: string, items: readonly Omit<ActivityLaneItem, "status">[]): void {
		const keep = new Set(items.map((item) => item.id));
		let changed = false;
		for (const id of [...this.live.keys()]) {
			if (!id.startsWith(prefix) || keep.has(id)) continue;
			this.live.delete(id);
			changed = true;
		}
		for (const item of items) {
			if (!item.id.startsWith(prefix)) continue;
			changed = this.setLive(item, "active", false) || changed;
		}
		if (changed) {
			this.syncTicker();
			this.requestRender();
		}
	}
	finish(id: string, status: "success" | "failure" | "neutral", fallback?: Omit<ActivityLaneItem, "status">): void {
		const current = this.live.get(id) ?? fallback;
		this.live.delete(id);
		this.syncTicker();
		if (current)
			this.addTransient({
				...current,
				label: singleLinePreview(fallback?.label ?? current.label, MAX_ACTIVITY_LABEL_LENGTH),
				status,
				completedAt: this.now(),
			});
		this.requestRender();
	}
	announce(
		label: string,
		status: "success" | "warning" | "failure" | "neutral" = "success",
		options?: { chatScope?: "root" | "global" },
	): void {
		this.addTransient({
			id: "notice",
			kind: "notice",
			label: singleLinePreview(label, MAX_ACTIVITY_LABEL_LENGTH),
			status,
			...(options?.chatScope ? { chatScope: options.chatScope } : {}),
		});
		this.requestRender();
	}
	private clearTransient(): void {
		for (const timer of this.transientTimers.values()) clearTimeout(timer);
		this.transientTimers.clear();
		this.transient.clear();
	}
	getItems(): ActivityLaneItem[] {
		// Slot classification decides visibility; the turn state always feeds the turn slot.
		return [...this.transient.values(), ...this.live.values(), ...this.canonical.values()];
	}

	/** Submission identity and settlement are owned by the existing foreground lease. */
	syncForegroundActivity(
		activity: { sessionId: string; epoch?: number; busy: boolean; foregroundBusy?: boolean },
		label = interfaceText().frame.activity.preparing,
	): void {
		const isBusy = activity.foregroundBusy ?? activity.busy;
		if (this.sessionKey !== activity.sessionId) {
			this.replaceCanonical(activity.sessionId, { laneRecords: [] });
		}
		if (isBusy && activity.epoch !== undefined) {
			if (this.foregroundEpoch === activity.epoch) return;
			this.removeMatching(isParentRuntimeItem);
			this.foregroundEpoch = activity.epoch;
			this.foregroundOutcome = undefined;
			this.start({ id: RUNTIME_TURN_ACTIVITY_ID, kind: "runtime", label });
		} else if ((!isBusy || activity.epoch === undefined) && this.foregroundEpoch !== undefined) {
			// The submission ended when its lease did. Background work (a backgrounded tool, an armed
			// continuation, System One checking the answer) keeps the session busy, but it has its own
			// rows; holding the turn row open for it reported a finished turn as still preparing.
			const outcome = this.foregroundOutcome ?? {
				status: "neutral" as const,
				label: interfaceText().frame.activity.stopped,
			};
			this.finish(RUNTIME_TURN_ACTIVITY_ID, outcome.status, {
				id: RUNTIME_TURN_ACTIVITY_ID,
				kind: "runtime",
				label: outcome.label,
			});
			this.removeMatching(isParentRuntimeItem);
			this.foregroundEpoch = undefined;
			this.foregroundOutcome = undefined;
		}
	}
	setForegroundOutcome(status: "success" | "failure" | "neutral", label: string): void {
		if (this.foregroundEpoch !== undefined) this.foregroundOutcome = { status, label };
	}
	syncHumanInputActivity(activity: { requestId: string; toolCallId?: string; waiting: boolean }): void {
		const id = `runtime:input:${activity.requestId}`;
		if (activity.waiting) {
			this.wait({
				id,
				kind: "runtime",
				phase: "input",
				toolCallId: activity.toolCallId,
				label: interfaceText().frame.activity.awaitingYou,
			});
		} else {
			this.remove(id);
		}
	}
	setParentVisible(visible: boolean): void {
		if (this.parentVisible === visible) return;
		this.parentVisible = visible;
		this.syncTicker();
		this.requestRender();
	}
	setRootChatActive(active: boolean): void {
		if (this.rootChatActive === active) return;
		this.rootChatActive = active;
		this.syncTicker();
		this.requestRender();
	}
	readStatusRow(indicator?: ActivityIndicator, work?: ActivityWork): ActivityStatusRow | undefined {
		return activityStatusRow(
			this.theme,
			this.getItems().filter(
				(item) =>
					(this.parentVisible || !isParentRuntimeItem(item)) && (this.rootChatActive || item.chatScope !== "root"),
			),
			this.now(),
			!reducedMotionFromEnv(),
			indicator,
			work,
		);
	}
	dispose(): void {
		if (this.ticker) clearInterval(this.ticker);
		this.ticker = undefined;
		this.externalClocks.clear();
		this.clearTransient();
		this.live.clear();
		this.canonical.clear();
		this.seenTerminalKeys.clear();
	}
}
