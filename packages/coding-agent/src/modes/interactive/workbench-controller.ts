import {
	type Component,
	isKeyRelease,
	isKeyRepeat,
	isMouseSequence,
	parseMouseSequence,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@caupulican/pi-tui";
import { isActiveLaneStatus, type LaneRecord } from "../../core/autonomy/lane-tracker.ts";
import type { TaskExecutionMetrics } from "../../core/cost/cost-summary.ts";
import type { LeaderRow } from "../../core/delegation/leader-view.ts";
import {
	type ActiveChatTarget,
	type PersistentBotView,
	sameActiveChatTarget,
} from "../../core/delegation/persistent-bot-team-store.ts";
import { backgroundToolInvocationObservations } from "../../core/execution/background-tool-task-controller.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import type { ForegroundRouteSnapshot } from "../../core/model-router-controller.ts";
import type { OperatorProjection } from "../../core/operator-projection/types.ts";
import { runningRootPlan } from "../../core/plan/plan-view.ts";
import { formatRouteValue, shortModelName } from "../../core/route-text.ts";
import {
	DEFAULT_GRAPH_FRACTION,
	DEFAULT_WORKBENCH_SETTINGS,
	finiteNumberOrUndefined,
} from "../../core/settings/settings-rules.ts";
import {
	evaluationResultText,
	type SemanticEvaluationRecord,
} from "../../core/system-one/semantic-evaluation-ledger.ts";
import { type SemanticPlaneHealth, semanticPlaneHealthValue } from "../../core/system-one/semantic-plane-health.ts";
import {
	type OrchestrationPanelModel,
	type OrchestrationPanelWorkerTarget,
	renderOrchestrationPanelRows,
	workerTargetKey,
} from "../../core/tools/orchestration-panel.ts";
import { formatCompactDuration } from "../../core/util/format-duration.ts";
import type { KeybindingsManager } from "../../core/util/keybindings.ts";
import { isRecordObject } from "../../core/util/value-guards.ts";
import { type AgentMessage, type ToolInvocationObservation, ToolInvocationReport } from "../../kernel/index.ts";
import { sanitizeBinaryOutput } from "../../kernel/utils/shell-output.ts";
import { primaryKeyText } from "../../presentation/keybinding-hints.ts";
import { workerTitle } from "../../presentation/plain-text.ts";
import { theme } from "../../presentation/theme-model.ts";
import { stripAnsi } from "../../utils/ansi.ts";
import type { ActivityLaneItem } from "./components/activity-lane.ts";
import {
	type AgentsOverlaySnapshot,
	buildWorkPanelModel,
	compactWorkPanel,
	projectSpecialistLanes,
} from "./components/agents-overlay.ts";
import { type DecisionGraphModel, workerRouteText } from "./components/decision-graph-model.ts";
import { SYSTEM_ONE_TONE } from "./components/decision-graph-render.ts";
import { fullConversationText } from "./components/question-conversation.ts";
import { toolReceiptOutcome } from "./components/tool-failure-text.ts";
import {
	type ViewportSelectionBounds,
	type ViewportSelectionFrame,
	type ViewportSelectionPoint,
	wheelScrollDelta,
} from "./components/viewport-selection.ts";
import type { WorkbenchComponent, WorkbenchGeometry, WorkbenchHit, WorkbenchSection } from "./components/workbench.ts";
import type { WorkbenchPaneEntry } from "./components/workbench-pane.ts";
import {
	createExecutionPreview,
	createSystemOneEvaluationPreview,
	type EntryView,
	type ExecutionEntry,
	type ExecutionPreview,
	isExecutionPreview,
	isReadOnlyExecuteBatch,
	type PreviewAttribution,
	type RowRole,
} from "./components/workbench-tool-preview.ts";
import { WorkspaceObservation } from "./workbench-workspace.ts";

const HEADER_HITS: ReadonlySet<WorkbenchHit> = new Set([
	"conversationHeader",
	"graphTitle",
	"inspectorTitle",
	"executionTitle",
]);
type ResizeAxis = "rows" | "split" | "columns" | "graph";
type SelectionPress = ViewportSelectionPoint & ViewportSelectionFrame & { phase: "pressed" | "selecting" };
type PointerGesture =
	| (SelectionPress & { surface: "conversation"; screenRow: number; screenColumn: number })
	| (SelectionPress & { surface: "viewport"; bounds?: ViewportSelectionBounds; click?: () => void })
	| {
			surface: "resize";
			kind: ResizeAxis;
			phase: "pressed" | "off-axis" | "resizing";
			startRow: number;
			startColumn: number;
			origin: WorkbenchGeometry;
	  };
const resizeHandles: Partial<Record<WorkbenchHit, ResizeAxis>> = {
	divider: "rows",
	split: "split",
	columnSplit: "columns",
	graphSplit: "graph",
};
/** One receipt keeps its place and disclosure state when progress replaces its component. */
interface PreviewSlot {
	preview: Component;
	choice?: EntryView;
	drawn?: EntryView;
}
type ExecutionRowTarget =
	| { readonly slot: PreviewSlot; readonly id: string; readonly role: Exclude<RowRole, "body"> }
	| undefined;
interface ExecutionLayout {
	rows: string[];
	targets: ExecutionRowTarget[];
	entries: WorkbenchPaneEntry[];
}
interface WorkbenchPorts {
	keybindings: KeybindingsManager;
	isInteractive: () => boolean;
	requestRender: () => void;
	requestPresentationRender: () => void;
	messages: () => Iterable<AgentMessage>;
	copy: (text: string) => Promise<void>;
	notice: (text: string, error?: boolean) => void;
	/** Mouse ownership: absent when the host has no terminal mouse to hand over (tests, transcripts). */
	mouse?: { enabled: () => boolean; set: (enabled: boolean) => void };
	/** Persists the operator's work-area geometry after every change they make. */
	geometry?: { save: (geometry: WorkbenchGeometry) => void };
	/** Right click: the terminal's paste gesture, provided by the workbench while it owns the mouse. */
	paste?: () => Promise<void>;
	/** Previews retained per cycle (`workbench.previews`); the default keeps a long cycle readable. */
	previewLimit?: () => number;
	/** Session evidence restored after canonical conversation replacement. */
	semanticEvaluations?: () => readonly SemanticEvaluationRecord[];
	activeForegroundCount?: () => number;
	activeBackgroundCount?: () => number;
	/** Composes the Decision graph's model from live state; absent, the conversation zone is chat only. */
	graph?: (visible: boolean) => DecisionGraphModel | undefined;
	/** The lane's one ticker: told whether the drawn graph carries a running clock. */
	clock?: (running: boolean) => void;
	/** Who decides and who executes, read at render time so the Decider's clock and verdict stay live. */
	team?: () => WorkbenchTeamFacts;
	/** Current or last task execution metrics (duration, rounds, cost) so the Work plan header and summary keep them visible. */
	taskMetrics?: () => TaskExecutionMetrics | undefined;
	/** Who a foreground receipt belongs to at the moment it is created: the root on its active model. */
	attribution?: () => PreviewAttribution;
	/** The folder the session works in: output paths are shown relative to it. */
	workingDirectory?: () => string;
	/** Opens the Bot & Team chat switcher from the header chip. */
	onSwitchChat?: () => void;
	onOpenTranscript?: () => void;
	/** Opens the exact worker attempt selected in the inspector. */
	onInspectWorker?: (lane: LaneRecord) => void;
	/** Resumes the chat the operator clicked on the Chats & Teams roster (the left pane). */
	onSelectChatTarget?: (target: ActiveChatTarget) => void;
	/** Persistent teams listed under the inspector's Teams group. */
	persistentTeams?: () => readonly WorkbenchPersistentTeam[];
	/** Persistent bots listed under the inspector's Bots group: the same list the Chats roster draws. */
	persistentBots?: () => readonly PersistentBotView[];
	/** The goals handed to leaders, in plain words: the Team's Leaders group. */
	leaders?: () => readonly LeaderRow[];
}
/** What the Team section lists of a persistent team. */
export interface WorkbenchPersistentTeam {
	readonly teamId: string;
	readonly name: string;
	readonly memberAgentIds: readonly string[];
}

/** The live sources behind the inspector's sections, each read at render time. */
export interface WorkbenchSectionSources {
	/** Who decides and who executes; absent, the Team lists its members without the hierarchy. */
	team?: () => WorkbenchTeamFacts;
	/** Whether the Decision graph is drawn: it carries the Decider and Brain, so the Team then lists members only. */
	graphShown?: () => boolean;
	/** Whether the Chats & Teams roster is drawn: it lists every team and bot, so the Team does not list them again. */
	rosterShown?: () => boolean;
	persistentTeams?: () => readonly WorkbenchPersistentTeam[];
	persistentBots?: () => readonly PersistentBotView[];
	/** The goals handed to leaders; the Leaders group lists them while any is open or recently ended. */
	leaders?: () => readonly LeaderRow[];
	taskMetrics?: () => TaskExecutionMetrics | undefined;
}

/** Live facts behind the Team hierarchy: the decider's state, the root's model and route, the lanes. */
export interface WorkbenchTeamFacts {
	/** Whether the root is mid-turn now (the roster's own source): the projection names the root an actor even while the session stands by. */
	readonly rootStreaming: boolean;
	readonly projection: OperatorProjection;
	readonly health: SemanticPlaneHealth;
	readonly last?: SemanticEvaluationRecord;
	readonly route: ForegroundRouteSnapshot;
	readonly lanes: readonly LaneRecord[];
}

/** What the cycle produced so far, as the Decision graph counts it. */
export interface WorkbenchEvidenceCounts {
	readonly actions: number;
	readonly fileEffects: number;
	readonly failures: number;
}

/** UI-only cycle, input and copy coordinator. Task/worker state is never mutated here. */
export class WorkbenchController {
	readonly view: WorkbenchComponent;
	private readonly ports: WorkbenchPorts;
	private previews: PreviewSlot[] = [];
	private readonly invocations = new ToolInvocationReport();
	private fileEffects = 0;
	private executionLayout?: Omit<ExecutionLayout, "rows">;
	private readonly executionLayouts = new Map<number, ExecutionLayout>();
	private executionRev = 0;
	private readingExecution = false;
	/** A failed evaluation keeps its own row: it needs attention, unlike a routine judgment. */
	private readonly systemOneFailures = new Map<string, Component>();
	private readonly runningPreviews = new Map<string, Component>();
	/** Evidence of the previous cycle stays on screen until the new cycle produces its own. */
	private staleEvidence = false;
	private gesture?: PointerGesture;
	private snapshot?: AgentsOverlaySnapshot;
	private workTitle?: string;
	private disposed = false;
	private copyRequestId = 0;
	private readonly workspace: WorkspaceObservation;
	private lastObservationNote?: string;
	private observationReady?: Promise<void>;
	private observationTurn = 0;
	private submissionEpoch?: number;
	constructor(view: WorkbenchComponent, ports: WorkbenchPorts, workspace = new WorkspaceObservation()) {
		this.view = view;
		this.ports = ports;
		this.workspace = workspace;
		if (ports.onOpenTranscript) view.setTranscriptKey(() => primaryKeyText("app.transcript.open", ports.keybindings));
		if (ports.graph) view.setDecisionGraph(ports.graph, ports.clock, ports.requestPresentationRender);
	}
	/** Receipts of the current cycle: completed actions, observed file effects, negative outcomes. */
	evidenceCounts(): WorkbenchEvidenceCounts {
		const { current } = this.invocations.snapshot();
		return {
			actions: current.succeeded + current.negative + current.unknown + current.unclassified,
			fileEffects: this.fileEffects,
			failures: current.negative + current.postprocessing + current.conflicts,
		};
	}
	reset(): void {
		this.workspace.dispose();
		this.observationReady = undefined;
		this.observationTurn++;
		this.submissionEpoch = undefined;
		this.previews = [];
		this.clearExecutionLayouts();
		this.executionLayout = undefined;
		this.runningPreviews.clear();
		this.resetSystemOneEvidence();
		this.invocations.reset();
		this.fileEffects = 0;
		this.staleEvidence = false;
		this.lastObservationNote = undefined;
		this.snapshot = undefined;
		this.workTitle = undefined;
		this.view.conversation.reset();
		this.view.setExecution(undefined);
		this.view.setInspector([]);
		this.cancelPointerGesture();
		this.view.viewportSelection.clear();
		this.view.setHeadline({ title: this.workTitle });
		if (!this.disposed)
			for (const record of this.ports.semanticEvaluations?.() ?? []) this.recordSystemOneEvaluation(record);
	}
	dispose(): void {
		this.disposed = true;
		this.view.disposeGraphMotion();
		this.reset();
	}
	beginCycle(cwd?: string, epoch?: number): void {
		this.view.dismissUserShell();
		this.clearRunning();
		if (epoch === undefined || epoch !== this.submissionEpoch) {
			if (epoch !== undefined) this.submissionEpoch = epoch;
			this.workspace.dispose();
			this.observationReady = undefined;
			this.observationTurn++;
			if (cwd) this.observationReady = this.workspace.begin(cwd);
			this.staleEvidence = true;
			this.lastObservationNote = undefined;
			this.invocations.beginCycle();
		}
		this.refreshExecution();
	}
	complete(): void {
		if (this.runningPreviews.size) this.clearRunning();
		else this.refreshExecution();
	}
	private previewLimit(): number {
		const limit = finiteNumberOrUndefined(this.ports.previewLimit?.());
		return limit !== undefined && limit >= 1 ? Math.floor(limit) : DEFAULT_WORKBENCH_SETTINGS.previews;
	}
	/** The first evidence of a cycle replaces the previous cycle's previews and counters. */
	private beginEvidence(): void {
		if (!this.staleEvidence) return;
		this.staleEvidence = false;
		this.previews = [];
		this.executionLayout = undefined;
		this.runningPreviews.clear();
		this.resetSystemOneEvidence();
		this.fileEffects = 0;
	}
	/** The folder the session works in, for showing output paths relative to it. */
	workingDirectory(): string | undefined {
		return this.ports.workingDirectory?.();
	}
	/** The attribution a receipt created now carries; absent when the host gives none. */
	attribution(): PreviewAttribution | undefined {
		return this.ports.attribution?.();
	}
	/** Forgets System One evidence for the objective that just ended or completed. */
	resetSystemOneEvidence(): void {
		this.systemOneFailures.clear();
	}
	/** Replace `previous` with `next` where it stands, or append `next` when it is not shown, and enforce `previewLimit()`. */
	private placePreview(previous: Component | undefined, next: Component): void {
		const slot = previous && this.previews.find(({ preview }) => preview === previous);
		if (slot) slot.preview = next;
		else this.previews.push({ preview: next });
		this.trimPreviews();
	}
	private removePreview(target: Component): void {
		const index = this.previews.findIndex(({ preview }) => preview === target);
		if (index >= 0) this.previews.splice(index, 1);
	}
	private trimPreviews(): void {
		for (const limit = this.previewLimit(); this.previews.length > limit; ) {
			const dropped = this.previews.shift()?.preview;
			for (const tracked of [this.systemOneFailures, this.runningPreviews])
				for (const [id, candidate] of tracked) if (candidate === dropped) tracked.delete(id);
		}
	}
	trackRunning(toolCallId: string, preview: Component | undefined): void {
		if (this.disposed || !preview) return;
		this.view.dismissUserShell();
		this.beginEvidence();
		const previous = this.runningPreviews.get(toolCallId);
		this.runningPreviews.set(toolCallId, preview);
		this.placePreview(previous, preview);
		this.refreshExecution();
	}
	clearRunning(id?: string): void {
		const targets = id !== undefined ? [this.runningPreviews.get(id)] : [...this.runningPreviews.values()];
		if (id !== undefined) this.runningPreviews.delete(id);
		else this.runningPreviews.clear();
		for (const target of targets) if (target) this.removePreview(target);
		if (targets.some(Boolean)) this.refreshExecution();
	}
	/**
	 * A routine System One judgment is not Execution evidence: the Decision graph already shows the count, the
	 * last verdict and the kinds. A FAILED evaluation needs attention, so it keeps its own row here.
	 */
	recordSystemOneEvaluation(record: SemanticEvaluationRecord): void {
		if (this.disposed || record.outcome !== "failed") return;
		this.beginEvidence();
		const failure = createSystemOneEvaluationPreview(record);
		const previous = this.systemOneFailures.get(record.evaluationId);
		this.systemOneFailures.set(record.evaluationId, failure);
		this.placePreview(previous, failure);
		this.refreshExecution();
	}
	beforeTool(name: string, cwd: string, toolCallId?: string): void {
		if (name !== "python" && name !== "bash" && name !== "execute") return;
		const ready = this.workspace.begin(cwd);
		this.observationReady ??= ready;
		this.workspace.noteExecution(toolCallId, cwd);
	}
	async afterTool(name: string, details?: unknown, toolCallId?: string, cwd?: string): Promise<void> {
		if (name !== "python" && name !== "bash" && name !== "execute") return;
		if ((cwd === undefined && !this.observationReady) || toolReceiptOutcome(details) === "running") return;
		if (name === "execute" && isReadOnlyExecuteBatch(details)) {
			this.workspace.retireExecution(toolCallId, cwd);
			return;
		}
		if (cwd !== undefined) {
			const hadScope = this.workspace.hasScope(cwd);
			const ready = this.workspace.begin(cwd);
			this.observationReady ??= ready;
			if (!hadScope) this.workspace.noteExecution(toolCallId, cwd);
		}
		const turn = this.observationTurn;
		await this.workspace.readyFor(cwd);
		if (turn !== this.observationTurn || this.disposed) return;
		const result = await this.workspace.observe(cwd);
		if (!result || turn !== this.observationTurn || this.disposed) return;
		if (result.note && result.note !== this.lastObservationNote) this.ports.notice(result.note, true);
		this.lastObservationNote = result.note;
		if (!result.paths.length) return;
		this.beginEvidence();
		const shownPaths = result.paths.slice(0, 12).map((path) => sanitizeBinaryOutput(stripAnsi(path)));
		const patch = sanitizeBinaryOutput(stripAnsi(result.patch.slice(0, 16_384))).split("\n", 60);
		const count = result.paths.length;
		this.fileEffects += count;
		// Current workspace evidence, not an agent-only diff: it is attributed to the root plus whoever
		// else was running in the tree at the time, with no model claimed for it.
		const workers = (this.snapshot?.laneRecords ?? []).filter((record) => isActiveLaneStatus(record.status)).length;
		const body = [
			...shownPaths.map((path) => `${theme.fg("dim", "•")} ${theme.fg("text", path)}`),
			...(result.paths.length > shownPaths.length
				? [theme.fg("dim", interfaceText().panes.executionPane.more(result.paths.length - shownPaths.length))]
				: []),
			"",
			theme.fg("dim", interfaceText().panes.executionPane.currentDiff),
			...patch.map((line) =>
				theme.fg(
					line.startsWith("+") ? "toolDiffAdded" : line.startsWith("-") ? "toolDiffRemoved" : "toolDiffContext",
					line,
				),
			),
		];
		const entry: ExecutionEntry = {
			state: "done",
			name: interfaceText().panes.executionPane.fileChanges,
			subject: interfaceText().panes.executionPane.files(count),
			...(workers ? { by: interfaceText().panes.executionPane.byWorkers(workers) } : {}),
			outputLabel: interfaceText().panes.executionPane.filesAndDiff,
			body,
		};
		this.placePreview(undefined, createExecutionPreview(entry));
		this.refreshExecution();
	}
	record(preview: Component | undefined, observation: ToolInvocationObservation): void {
		this.view.dismissUserShell();
		this.beginEvidence();
		this.invocations.record(observation);
		const existing = this.runningPreviews.get(observation.toolCallId);
		this.runningPreviews.delete(observation.toolCallId);
		if (preview) this.placePreview(existing, preview);
		else if (existing) this.removePreview(existing);
		this.refreshExecution();
	}
	recordBackground(message: AgentMessage): void {
		if (message.role !== "custom") return;
		const observations = backgroundToolInvocationObservations(message);
		for (const observation of observations) {
			this.invocations.record(observation, "background");
			if (isRecordObject(observation.details) && typeof observation.details.toolName === "string") {
				const ec = observation.details.executionContext;
				const taskCwd = isRecordObject(ec) && typeof ec.cwd === "string" && ec.cwd.length > 0 ? ec.cwd : undefined;
				void this.afterTool(observation.details.toolName, observation.details, observation.toolCallId, taskCwd);
			}
		}
		if (observations.length) this.refreshExecution();
	}
	private clearExecutionLayouts(): void {
		this.executionRev++;
		this.executionLayouts.clear();
	}
	refreshExecution(): void {
		if (this.disposed) return;
		this.clearExecutionLayouts();
		const { current, retained, partial } = this.invocations.snapshot();
		const inFlight = this.ports.activeForegroundCount?.() ?? 0;
		const background = this.ports.activeBackgroundCount?.() ?? 0;
		if (!this.previews.length && !retained.calls && !partial && !inFlight && !background) {
			this.executionLayout = undefined;
			this.view.setExecution(undefined);
			this.ports.requestRender();
			return;
		}
		// The title carries the counts once, in plain words; the body lists only what went wrong.
		const pane = interfaceText().panes.executionPane;
		const problems = [
			...(current.negative ? [pane.failed(current.negative)] : []),
			...(current.unknown ? [pane.unknownEffects(current.unknown)] : []),
			...(current.unclassified ? [pane.unclassified(current.unclassified)] : []),
			...(current.postprocessing ? [pane.postprocessingFaults(current.postprocessing)] : []),
			...(current.conflicts ? [pane.conflictingReceipts(current.conflicts)] : []),
		];
		// The retained total includes this cycle and background results without cycle ownership.
		const otherErrors = retained.errorResults - current.errorResults;
		const summary = [
			...(problems.length
				? [theme.fg(current.postprocessing || current.conflicts ? "warning" : "muted", `! ${problems.join(" · ")}`)]
				: []),
			...(otherErrors ? [theme.fg("muted", pane.otherToolErrorResults(otherErrors))] : []),
		].join(" · ");
		const completed = current.succeeded + current.negative;
		const accounting = [
			...(partial ? ["partial"] : []),
			...(inFlight ? [`${inFlight} running`] : []),
			...(completed || !inFlight ? [`${completed} done`] : []),
			...(current.notStarted ? [`${current.notStarted} pending`] : []),
			...(background ? [`${background} in background`] : []),
			...(this.fileEffects ? [`${this.fileEffects} file ${this.fileEffects === 1 ? "change" : "changes"}`] : []),
		].join(" · ");
		const controller = this;
		this.view.setExecution({
			cycle: this.previews,
			meta: theme.fg("muted", accounting),
			hasContent: () => this.previews.length > 0 || summary.length > 0,
			get renderRevision() {
				return controller.executionRev;
			},
			entries: () => this.executionLayout?.entries,
			render: (width: number) => this.renderExecution(width, summary),
			invalidate: () => {
				this.clearExecutionLayouts();
				for (const { preview } of this.previews) preview.invalidate();
			},
		});
		this.ports.requestRender();
	}
	/**
	 * The pane manages its entries so a long run stays readable: the newest entry and any failed one are open,
	 * older ones fold to their call bar (with their output's summary), and an operator's click overrides the policy
	 * for that entry. Only the bar and show-all row need a click target.
	 */
	private renderExecution(width: number, summary: string): string[] {
		if (this.readingExecution !== this.view.executionPinned) {
			this.readingExecution = this.view.executionPinned;
			this.executionLayouts.clear();
		}
		const cached = this.executionLayouts.get(width);
		if (cached) {
			this.executionLayout = cached;
			return cached.rows;
		}
		const rows: string[] = [];
		const targets: ExecutionRowTarget[] = [];
		const entries: WorkbenchPaneEntry[] = [];
		const push = (row: string, target?: ExecutionRowTarget) => {
			rows.push(row);
			targets.push(target);
		};
		if (this.staleEvidence && this.previews.length)
			push(theme.fg("dim", interfaceText().panes.executionPane.previousTurn));
		this.previews.forEach((slot, index) => {
			if (index) push("");
			const { preview } = slot;
			const start = rows.length;
			const managed = isExecutionPreview(preview);
			if (managed) {
				slot.drawn = slot.choice ?? this.autoView(preview, index === this.previews.length - 1, slot.drawn);
				preview.setView(slot.drawn);
			}
			const entryRows = preview.render(width);
			const roles = managed ? preview.rowRoles() : undefined;
			for (let at = 0; at < entryRows.length; at++) {
				const role = roles?.[at];
				push(
					entryRows[at] ?? "",
					managed && role && role !== "body" ? { slot, id: preview.entryId, role } : undefined,
				);
			}
			if (rows.length > start)
				entries.push({ key: slot, start, end: rows.length, boxed: roles?.[0] === "bar" && roles.length > 1 });
		});
		if (summary) {
			if (this.previews.length) push("");
			for (const row of wrapTextWithAnsi(summary, width)) push(row);
		}
		this.executionLayout = { targets, entries };
		if (rows.length <= 1024 && rows.reduce((size, row) => size + row.length, 0) <= 128 * 1024) {
			if (this.executionLayouts.size >= 2) {
				const oldest = this.executionLayouts.keys().next().value;
				if (oldest !== undefined) this.executionLayouts.delete(oldest);
			}
			this.executionLayouts.set(width, { rows, targets, entries });
		}
		return rows;
	}
	/** A new receipt must not fold an open entry out from under a reader. */
	private autoView(preview: ExecutionPreview, newest: boolean, drawn?: EntryView): EntryView {
		return preview.failed || newest || !preview.collapsible || (this.readingExecution && drawn === "expanded")
			? "expanded"
			: "collapsed";
	}
	/** A click on an Execution row: a bar folds or unfolds its entry, the show-all row opens the whole output. */
	toggleExecutionRow(row: number): boolean {
		const target = this.executionLayout?.targets[row];
		if (!target || !isExecutionPreview(target.slot.preview) || target.slot.preview.entryId !== target.id)
			return false;
		target.slot.choice =
			target.role === "more" ? "full" : target.slot.drawn === "collapsed" ? "expanded" : "collapsed";
		this.clearExecutionLayouts();
		this.ports.requestPresentationRender();
		return true;
	}
	refresh(snapshot: AgentsOverlaySnapshot): void {
		this.snapshot = snapshot;
		this.publishSections(snapshot);
		this.workTitle = workTitle(snapshot.items);
		this.view.setHeadline({ title: this.workTitle });
	}
	/** The inspector's sections from one snapshot and the live sources; every writer goes through here. */
	private publishSections(snapshot: AgentsOverlaySnapshot): void {
		this.view.setInspector(
			buildWorkbenchSections(snapshot, Date.now(), {
				team: this.ports.team,
				graphShown: () => this.view.graphShown,
				rosterShown: () => this.view.chatsShown,
				persistentTeams: this.ports.persistentTeams,
				persistentBots: this.ports.persistentBots,
				leaders: this.ports.leaders,
				taskMetrics: this.ports.taskMetrics,
			}),
		);
	}
	invalidate(): void {
		if (this.snapshot) this.refresh(this.snapshot);
	}
	cancelPointerGesture(): void {
		if (this.gesture?.phase === "selecting") this.clearSelections();
		this.gesture = undefined;
	}
	private clearSelections(): void {
		this.view.viewportSelection.clear();
		this.view.conversation.clearSelection();
	}
	private paneClick(column: number, row: number, graph: boolean): (() => void) | undefined {
		if (!graph) {
			const pressedWorker = this.view.workerTargetAt(column, row);
			if (pressedWorker && this.ports.onInspectWorker) {
				return () => {
					const current = this.view.workerTargetAt(column, row);
					if (!current || !sameWorkerTarget(current, pressedWorker)) return;
					const lane = this.snapshot?.laneRecords.find((record) => sameWorkerTarget(record, pressedWorker));
					if (lane) this.ports.onInspectWorker?.(lane);
				};
			}
			const index = this.view.executionRowAt(column, row);
			const pressed = index === undefined ? undefined : this.executionLayout?.targets[index];
			if (!pressed) return undefined;
			return () => {
				const indexNow = this.view.executionRowAt(column, row);
				if (indexNow === undefined) return;
				const target = this.executionLayout?.targets[indexNow];
				if (target?.slot === pressed.slot && target.id === pressed.id && target.role === pressed.role)
					this.toggleExecutionRow(indexNow);
			};
		}
		const target = this.view.chatTargetAt(column, row);
		if (target !== undefined) {
			return () => {
				const current = this.view.chatTargetAt(column, row);
				if (!current || !sameActiveChatTarget(current, target)) return;
				this.ports.onSelectChatTarget?.(target);
				this.ports.requestRender();
			};
		}
		const stage = this.view.graphStageAt(column, row);
		if (stage === undefined) return undefined;
		return () => {
			if (this.view.graphStageAt(column, row) === stage)
				this.changeGeometry(() => this.view.toggleGraphStage(stage));
		};
	}
	private headerOrTitleClick(hit: WorkbenchHit, column: number, row: number): (() => void) | undefined {
		const action =
			hit === "conversationHeader" ? this.view.headerAction(column) : this.view.paneTitleAction(column, row);
		if (action === "latest") return () => this.view.conversation.latest();
		if (action === "transcript") return this.ports.onOpenTranscript;
		if (action === "switchChat") return this.ports.onSwitchChat;
		const geom: Partial<Record<string, () => void>> = {
			layout: () => this.view.toggleLayout(),
			showLeftPane: () => this.view.showLeftPane(),
			graphCycle: () => this.view.cycleGraphView(),
			followCurrent: () => this.view.followCurrentGraph(),
			hideLeftPane: () => this.view.hideLeftPane(),
			toggleLeftPaneMode: () => this.view.toggleLeftPaneMode(),
			hideInspector: () => this.view.toggleInspector(),
			showInspector: () => this.view.toggleInspector(),
			maximize: () => this.view.toggleExecutionMaximized(),
		};
		const mutate =
			(action && geom[action]) ||
			(hit === "inspectorTitle" && !this.view.inspectorHasTitleActions()
				? geom.hideInspector
				: hit === "executionTitle" && !this.view.executionHasTitleActions()
					? geom.maximize
					: undefined);
		return mutate ? () => this.changeGeometry(mutate) : undefined;
	}
	private pressLeft(hit: WorkbenchHit, column: number, row: number): void {
		this.cancelPointerGesture();
		if (hit === "conversation") {
			this.gesture = {
				surface: "conversation",
				phase: "pressed",
				screenRow: row,
				screenColumn: column,
				...this.view.toConversationPoint(column, row),
				...this.view.conversation.selectionFrame(),
			};
			return;
		}
		if (hit === "upper" || hit === "graph") {
			const bounds = this.view.paneBoundsAt(column, row);
			const selection = this.view.viewportSelection;
			this.gesture = {
				surface: "viewport",
				phase: "pressed",
				column,
				row,
				frameLines: [...selection.displayedLines(this.view.frameLines, bounds)],
				frameWidth: this.view.frameWidth,
				bounds,
				click: selection.isFrozen() ? undefined : this.paneClick(column, row, hit === "graph"),
			};
			return;
		}
		if (HEADER_HITS.has(hit)) {
			this.gesture = {
				surface: "viewport",
				phase: "pressed",
				column,
				row,
				frameLines: [],
				frameWidth: 0,
				click: this.headerOrTitleClick(hit, column, row),
			};
			return;
		}
		this.clearSelections();
		const kind = resizeHandles[hit];
		if (kind) {
			this.gesture = {
				surface: "resize",
				phase: "pressed",
				kind,
				startRow: row,
				startColumn: column,
				origin: this.view.geometry(),
			};
		}
	}
	handleInput(data: string): { consume: true } | undefined {
		if (this.disposed) return undefined;
		const mouseSequence = isMouseSequence(data);
		if (!mouseSequence && isKeyRelease(data)) return undefined;
		const keyRepeat = !mouseSequence && isKeyRepeat(data);
		const keys = this.ports.keybindings;
		const conversation = this.view.conversation;
		// Mouse ownership is a session choice, not a pane action: it works before the first frame too.
		if (!keyRepeat && keys.matches(data, "app.mouse.toggle")) {
			this.toggleMouse();
			this.ports.requestPresentationRender();
			return { consume: true };
		}
		if (!this.ports.isInteractive()) {
			this.cancelPointerGesture();
			return mouseSequence ? { consume: true } : undefined;
		}
		// Sidebar visibility is a preference even while a tall input takes the whole viewport.
		if (!keyRepeat && keys.matches(data, "app.graph.toggle")) {
			this.changeGeometry(() => this.view.toggleLeftPane());
			this.ports.requestPresentationRender();
			return { consume: true };
		}
		if (this.view.conversationHeight === 0) {
			this.cancelPointerGesture();
			this.clearSelections();
			return mouseSequence ? { consume: true } : undefined;
		}
		const page = keys.matches(data, "app.conversation.pageUp")
			? -1
			: keys.matches(data, "app.conversation.pageDown")
				? 1
				: 0;
		if (page || (!keyRepeat && keys.matches(data, "app.conversation.latest"))) {
			this.cancelPointerGesture();
			if (page) conversation.scroll(page * Math.max(1, this.view.conversationHeight - 1));
			else conversation.latest();
		} else if (keys.matches(data, "app.conversation.copy")) void this.copy(true);
		else if (!keyRepeat && keys.matches(data, "app.execution.toggle"))
			this.changeGeometry(() => this.view.toggleUpper());
		else if (keys.matches(data, "app.workbench.grow")) this.changeGeometry(() => this.view.growUpper());
		else if (keys.matches(data, "app.workbench.shrink")) this.changeGeometry(() => this.view.shrinkUpper());
		else if (keys.matches(data, "app.execution.pageUp") || keys.matches(data, "app.execution.pageDown")) {
			this.cancelPointerGesture();
			this.view.viewportSelection.clear();
			if (this.view.pageExecution(keys.matches(data, "app.execution.pageUp") ? -1 : 1)) {
				this.view.viewportSelection.markPendingPaint();
			}
		} else if (!keyRepeat && keys.matches(data, "app.inspector.toggle"))
			this.changeGeometry(() => this.view.toggleInspector());
		else if (!keyRepeat && keys.matches(data, "app.workbench.layout"))
			this.changeGeometry(() => this.view.toggleLayout());
		else if (keys.matches(data, "app.graph.narrow") || keys.matches(data, "app.graph.widen"))
			this.changeGeometry(() => this.view.stepLeftPaneWidth(keys.matches(data, "app.graph.narrow") ? -1 : 1));
		else if (!keyRepeat && keys.matches(data, "app.graph.view"))
			this.changeGeometry(() => this.view.cycleGraphView());
		else if (!keyRepeat && keys.matches(data, "app.graph.follow"))
			this.changeGeometry(() => this.view.followCurrentGraph());
		else if (!keyRepeat && keys.matches(data, "app.execution.maximize"))
			this.changeGeometry(() => this.view.toggleExecutionMaximized());
		else {
			const mouse = parseMouseSequence(data);
			if (!mouse) return undefined;
			const { button, action, column, row } = mouse;
			const hit = this.view.hitTest(column, row);
			const gesture = button === "left" && (action === "drag" || action === "up") ? this.gesture : undefined;
			// End the press before a copy or click can transfer focus. Completed selections stay visible.
			if (gesture && action === "up") this.gesture = undefined;
			if (action === "down" && button === "left") {
				this.pressLeft(hit, column, row);
			} else if (action === "scroll") {
				this.cancelPointerGesture();
				this.view.viewportSelection.clear();
				const delta = wheelScrollDelta(button);
				if (hit === "conversation") conversation.scroll(delta);
				else {
					const scrolled =
						hit === "graph"
							? this.view.scrollGraph(column, row, delta)
							: this.view.scrollUpper(column, row, delta);
					if (scrolled) this.view.viewportSelection.markPendingPaint();
				}
			} else if (gesture?.surface === "resize") {
				const drag = gesture;
				if (drag.kind === "rows" ? row !== drag.startRow : column !== drag.startColumn) drag.phase = "resizing";
				else if (drag.phase === "pressed" && (row !== drag.startRow || column !== drag.startColumn))
					drag.phase = "off-axis";
				if (drag.phase === "resizing") {
					const origin = drag.origin;
					if (drag.kind === "rows") {
						if (row === drag.startRow) {
							const { rows, collapsed, executionMaximized } = origin;
							this.view.applyGeometry({ ...this.view.geometry(), rows, collapsed, executionMaximized });
						} else this.view.resizeUpperFromPointer(row);
					} else if (drag.kind === "columns") {
						if (column === drag.startColumn) this.view.resizeConversation(origin.conversationFraction ?? 0.5);
						else this.view.resizeConversationFromPointer(column);
					} else if (drag.kind === "graph") {
						if (column === drag.startColumn)
							this.view.resizeGraph(origin.graphFraction ?? DEFAULT_GRAPH_FRACTION);
						else this.view.resizeGraphFromPointer(column);
					} else if (column === drag.startColumn) this.view.resizeInspector(origin.inspectorFraction ?? 0.3);
					else this.view.resizeInspectorFromPointer(column);
				}
				if (action === "up") {
					if (drag.phase === "pressed" && drag.kind === "rows") this.changeGeometry(() => this.view.toggleUpper());
					else if (drag.phase === "resizing") this.ports.geometry?.save(this.view.geometry());
				}
			} else if (gesture?.surface === "viewport") {
				const origin = gesture;
				const selection = this.view.viewportSelection;
				const moved = origin.column !== column || origin.row !== row;
				if (moved && origin.phase === "pressed") {
					origin.click = undefined;
					if (origin.bounds) {
						conversation.clearSelection();
						selection.select(origin, true, origin.frameLines, origin.frameWidth, origin.bounds);
						origin.phase = "selecting";
					}
				}
				if (origin.phase === "selecting")
					selection.select({ column, row }, false, origin.frameLines, origin.frameWidth);
				if (action === "up") {
					if (origin.phase === "selecting") void this.copy(false);
					else {
						this.clearSelections();
						origin.click?.();
					}
				}
			} else if (action === "down" && button === "right") {
				// The terminal cannot paste while the workbench owns the mouse, so the workbench does.
				void this.ports.paste?.();
			} else if (gesture?.surface === "conversation") {
				const origin = gesture;
				const moved = row !== origin.screenRow || column !== origin.screenColumn;
				const point = {
					row: origin.row + (row - origin.screenRow),
					column: origin.column + (column - origin.screenColumn),
				};
				if (origin.phase === "pressed" && moved) {
					this.view.viewportSelection.clear();
					conversation.select(origin, true, origin);
					origin.phase = "selecting";
				}
				if (origin.phase === "selecting") conversation.select(point, false);
				if (action === "up") {
					if (origin.phase === "selecting") void this.copy(false);
					else this.clearSelections();
				}
			}
			// Consume terminal mouse reports even outside the pane; never insert protocol bytes into input.
		}
		this.ports.requestPresentationRender();
		return { consume: true };
	}
	/** Every operator change to the work area is applied to the view and persisted in one step. */
	private changeGeometry(mutate: (() => void) | (() => boolean)): void {
		this.cancelPointerGesture();
		if (mutate() === false) return;
		this.view.viewportSelection.clear();
		if (this.snapshot) this.publishSections(this.snapshot);
		this.ports.geometry?.save(this.view.geometry());
	}
	/** Hand the mouse to the workbench or back to the terminal; the status line names the terminal as owner. */
	toggleMouse(): void {
		this.cancelPointerGesture();
		const mouse = this.ports.mouse;
		if (!mouse) {
			this.ports.notice(interfaceText().panes.executionPane.mouseUnavailable, true);
			return;
		}
		const enabled = !mouse.enabled();
		mouse.set(enabled);
		this.view.setMouseMode(enabled);
		const pane = interfaceText().panes.executionPane;
		this.ports.notice(enabled ? pane.mouseWorkbench : pane.mouseTerminal);
	}
	selectionText(): string | undefined {
		return this.view.conversation.selectionText() ?? this.view.viewportSelection.selectionText();
	}
	async copy(all: boolean): Promise<void> {
		const requestId = ++this.copyRequestId;
		const pane = interfaceText().panes.executionPane;
		try {
			const text = all ? fullConversationText(this.ports.messages()) : this.selectionText();
			if (!text) {
				this.ports.notice(all ? pane.copyNoConversation : pane.copySelectFirst);
				return;
			}
			await this.ports.copy(text);
			if (!this.disposed && requestId === this.copyRequestId)
				this.ports.notice(all ? pane.copyConversation : pane.copySelection);
		} catch (error) {
			if (!this.disposed && requestId === this.copyRequestId)
				this.ports.notice(error instanceof Error ? error.message : String(error), true);
		}
	}
}

/** The row headings that belong to the Team block rather than the plan's checklist. */
const TEAM_SECTIONS: ReadonlySet<string> = new Set(["workers", "backgroundTools"]);
function sameWorkerTarget(a: OrchestrationPanelWorkerTarget, b: OrchestrationPanelWorkerTarget): boolean {
	return workerTargetKey(a) === workerTargetKey(b);
}

function rowsComponent(
	model: OrchestrationPanelModel,
	workerTargets?: Map<number, OrchestrationPanelWorkerTarget>,
): Component {
	return {
		render: (width) => renderOrchestrationPanelRows(theme, model, width, false, workerTargets),
		invalidate() {},
	};
}
/** Plan or goal label the activity lane would show; commentary and tools never name the work. */
export function workTitle(items: readonly ActivityLaneItem[]): string | undefined {
	const live = (kind: ActivityLaneItem["kind"]) =>
		items.find((item) => item.kind === kind && item.status !== "success" && item.status !== "failure")?.label;
	return live("task") ?? live("goal");
}

/**
 * The Decider group: System One, first in the Team. What it is doing comes from the semantic plane's
 * in-flight evaluation, its last judgment, and who holds control — never a literal.
 */
export function renderDeciderRows(facts: WorkbenchTeamFacts, nowMs: number): string[] {
	const evaluating = facts.health.inFlightEvaluations?.at(-1);
	const owner = facts.projection.control.owner;
	const text = interfaceText().inspector;
	const name = theme.fg(SYSTEM_ONE_TONE, text.systemOne);
	const lastResult = facts.last && evaluationResultText(facts.last);
	const state = evaluating
		? theme.fg(SYSTEM_ONE_TONE, text.judging(evaluating.label, formatCompactDuration(nowMs - evaluating.startedAt)))
		: facts.last
			? theme.fg(
					facts.last.outcome === "failed" ? "error" : "muted",
					facts.last.outcome === "ok"
						? `${text.lastJudgment(facts.last.label)}${lastResult ? ` · ${lastResult}` : ""}`
						: `${facts.last.outcome}: ${facts.last.label}`,
				)
			: facts.health.state === "unbound" || facts.health.state === "no-engine"
				? theme.fg(
						facts.health.state === "no-engine" ? "warning" : "dim",
						semanticPlaneHealthValue({ state: facts.health.state }),
					)
				: theme.fg("dim", text.ready);
	const glyph = evaluating ? theme.fg(SYSTEM_ONE_TONE, "◆") : theme.fg("muted", "◇");
	// The session executing is the default and needs no word; only a handover is worth one.
	const control =
		owner === "system_one"
			? theme.fg("accent", text.decidesNext)
			: owner === "user"
				? theme.fg("warning", text.waitingForYou)
				: "";
	const head = `  ${glyph} ${name}${control ? ` ${theme.fg("dim", "·")} ${control}` : ""}`;
	// A state that says nothing happened (off, ready, no engine) shares the name's line; work or a judgment keeps its own.
	return evaluating || facts.last ? [head, `    ${state}`] : [`${head} ${theme.fg("dim", "·")} ${state}`];
}

/** The root executor: the model actually answering, its route when routed, and its current action. */
function renderRootRow(facts: WorkbenchTeamFacts): string {
	const { projection, route } = facts;
	const running =
		facts.rootStreaming &&
		projection.phase !== "done" &&
		projection.control.owner !== "user" &&
		projection.active_actors.some((actor) => actor.kind === "root");
	const model = shortModelName(route.activeModel ?? route.rootModel);
	const glyph = running ? theme.fg("accent", "●") : theme.fg("muted", "○");
	return `  ${glyph} ${theme.fg("muted", interfaceText().inspector.root)} ${theme.fg(running ? "accent" : "text", model)}${running ? `  ${theme.fg("muted", projection.current_action)}` : ""}`;
}
const LEADER_TONE = {
	working: "accent",
	waiting: "muted",
	paused: "warning",
	done: "success",
	attention: "warning",
} as const;
/** The Leaders group: who leads which goal and where it stands, in plain words; no ids. */
export function renderLeaderRows(rows: readonly LeaderRow[]): string[] {
	return rows.map((row) => {
		const tone = LEADER_TONE[row.tone];
		const glyph = row.tone === "working" ? "●" : row.tone === "done" ? "✓" : row.open ? "○" : "!";
		return `  ${theme.fg(tone, glyph)} ${theme.fg(row.open ? "text" : "muted", row.name)} ${theme.fg("dim", "·")} ${theme.fg("muted", row.goal)} ${theme.fg("dim", "·")} ${theme.fg(tone, row.state)}`;
	});
}

/** Routed choices that are live: who chose which model for whom, in the operator's words. */
export function renderRoutingRows(facts: WorkbenchTeamFacts): string[] {
	const text = interfaceText().inspector;
	const rows: string[] = [];
	if (facts.route.switched && facts.route.activeModel !== facts.route.rootModel) {
		rows.push(`    ${formatRouteValue(facts.route)} → ${shortModelName(facts.route.activeModel)} ${text.forRoot}`);
	}
	for (const lane of facts.lanes) {
		if (!isActiveLaneStatus(lane.status)) continue;
		const route = workerRouteText(lane);
		if (!route || !lane.modelRef) continue;
		rows.push(`    ${route} → ${shortModelName(lane.modelRef)} ${text.forActor(workerTitle(lane.label))}`);
	}
	return rows.map((row) => theme.fg("muted", row));
}

/**
 * Work plan and Team blocks for the inspector. Long plans show a bounded, prioritized slice; a
 * finished plan or an idle team folds to one summary row without deleting anything. With `team`
 * facts the Team is a hierarchy: Decider (System One) first, Executors (root, then the lanes)
 * second, Routing last and only while a routed choice is live.
 */
export function buildWorkbenchSections(
	snapshot: AgentsOverlaySnapshot,
	nowMs: number,
	sources: WorkbenchSectionSources = {},
): WorkbenchSection[] {
	const text = interfaceText().inspector;
	const { team, graphShown, taskMetrics, leaders } = sources;
	const model = buildWorkPanelModel(snapshot, nowMs);
	const rows = model.rows ?? [];
	const planRows = rows.filter(
		(row) => row.section !== "checks" && row.section !== "peerFindings" && !TEAM_SECTIONS.has(row.section ?? ""),
	);
	const teamRows = rows.filter((row) => TEAM_SECTIONS.has(row.section ?? ""));
	const sections: WorkbenchSection[] = [];
	const task = snapshot.taskState;
	const goal = snapshot.goalState;
	if (task || goal || planRows.length) {
		const plan = compactWorkPanel({ ...model, rows: planRows }, 6);
		const shown = plan.rows ?? [];
		const totalSteps = task ? task.steps.length + task.archive.completed + task.archive.cancelled : 0;
		const doneSteps = task
			? task.archive.completed + task.steps.filter((step) => step.status === "completed").length
			: 0;
		const satisfied = goal?.requirements.filter((requirement) => requirement.status === "satisfied").length ?? 0;
		const metrics = taskMetrics?.();
		const metricsMeta =
			metrics && (metrics.rounds > 0 || metrics.activeMs > 0)
				? ` · ${metrics.timingEstimated ? "~" : ""}${formatCompactDuration(metrics.activeMs)} · ${metrics.rounds}r`
				: "";
		// The running plan is the root's decomposition of the work; task steps are its own checklist beside it.
		const openPlan = runningRootPlan(snapshot.plans ?? []);
		const baseMeta = openPlan
			? `${openPlan.counts.accepted} / ${openPlan.counts.total}`
			: task
				? `${doneSteps} / ${totalSteps}`
				: goal
					? text.requirements(satisfied, goal.requirements.length)
					: "";
		const meta = `${baseMeta}${metricsMeta}`;
		const singleSection = new Set(shown.map((row) => row.section)).size <= 1;
		const doneSummary = [
			planRows.length ? text.workComplete(planRows.length) : text.noOpenSteps,
			metrics && metrics.activeMs > 0
				? text.activeTime(`${metrics.timingEstimated ? "~" : ""}${formatCompactDuration(metrics.activeMs)}`)
				: undefined,
			metrics && metrics.rounds > 0 ? interfaceText().frame.operator.rounds(metrics.rounds) : undefined,
			metrics && metrics.totalCostUsd > 0
				? `$${interfaceText().reports.formats.amount(metrics.totalCostUsd, 2)}`
				: undefined,
		]
			.filter(Boolean)
			.join(" · ");
		const body: Component | string[] = shown.length
			? rowsComponent({
					...plan,
					rows: singleSection ? shown.map((row) => ({ ...row, section: undefined })) : shown,
				})
			: [`  ${theme.fg("success", "✓")} ${theme.fg("text", doneSummary)}`];
		const nothingToShow = !shown.length && !planRows.length;
		sections.push({
			id: "plan",
			meta,
			body,
			...(nothingToShow ? { empty: true, quiet: true } : {}),
		});
	}
	// Failed verifications are the operator's to see and to resolve; they never hide inside an error.
	const checks = snapshot.verification ?? [];
	if (checks.length) {
		const rows = checks.slice(0, 3).map((c) => `  ${theme.fg("error", "✗")} ${theme.fg("text", c.command ?? c.id)}`);
		if (checks.length > 3) rows.push(`  ${theme.fg("dim", text.more(checks.length - 3))}`);
		sections.push({
			id: "checks",
			meta: text.failing(checks.length),
			body: [...rows, `  ${theme.fg("dim", text.checkHint)}`],
		});
	}
	const findings = rows.find((row) => row.section === "peerFindings");
	if (findings) sections.push({ id: "peerFindings", meta: "", body: [`  ${theme.fg("warning", findings.label)}`] });
	// Edge grants stay armed in the host; they are not a workbench inspector section.
	// The team is its specialists, not its task history: a specialist with three finished tasks and
	// nothing running is one idle agent, and it keeps its section even though it contributes no row.
	const specialists = projectSpecialistLanes(snapshot.laneRecords);
	// The panel is what runs the work (brain, decider, workers); the teams and bots to talk to are the Chats roster's.
	if (teamRows.length || specialists.length || team) {
		const panel = compactWorkPanel({ ...model, rows: teamRows }, 4);
		const shown = panel.rows ?? [];
		const active = specialists.filter(({ current }) => isActiveLaneStatus(current?.status)).length;
		const executors = active ? text.executorsRunning(active) : text.executorsIdle;
		const idle = [`  ${theme.fg("muted", text.noWorkersRunning)}`];
		const lanePanel = { ...panel, rows: shown.map((row) => ({ ...row, section: undefined })) };
		const workerTargets = new Map<number, OrchestrationPanelWorkerTarget>();
		const executorTargets = new Map<number, OrchestrationPanelWorkerTarget>();
		const executor = rowsComponent(lanePanel, executorTargets);
		const executorRows = (w: number) => (shown.length ? executor.render(w) : idle);
		const hasSpecialists = shown.length > 0 || specialists.length > 0;
		const group = (label: string) => `  ${theme.fg("dim", label.toUpperCase())}`;
		const clampLines = (lines: string[], w: number) => lines.map((line) => truncateToWidth(line, Math.max(1, w), ""));
		if (!team) {
			sections.push({
				id: "orchestration",
				meta: executors,
				body: shown.length ? rowsComponent(lanePanel, workerTargets) : idle,
				workerTargets,
				quiet: !shown.length && !specialists.length,
			});
			return sections;
		}
		// The body asks at render time whether the graph is drawn, so a pane hidden or shown since this build draws the
		// right rows (the workers alone beside the graph, the whole panel without it).
		const leaderLines = (): string[] => {
			const rows = renderLeaderRows(leaders?.() ?? []);
			return rows.length ? [group(text.group.leaders), ...rows] : [];
		};
		const body: Component = {
			render: (width) => {
				workerTargets.clear();
				const graph = graphShown?.() === true;
				let out: string[];
				let routing: string[] = [];
				if (graph) out = [...leaderLines(), ...(hasSpecialists ? [group(text.group.workers)] : [])];
				else {
					const facts = team();
					routing = renderRoutingRows(facts);
					out = [
						group(text.group.brain),
						renderRootRow(facts),
						group(text.group.decider),
						...renderDeciderRows(facts, Date.now()),
						...leaderLines(),
						group(text.group.workers),
					];
				}
				if (!graph || hasSpecialists) {
					const offset = out.length;
					out.push(...executorRows(width));
					for (const [row, target] of executorTargets) workerTargets.set(offset + row, target);
				}
				if (!graph && routing.length) out.push(group(text.group.routing), ...routing);
				return clampLines(out, width);
			},
			invalidate() {},
		};
		const hasLeaders = (leaders?.().length ?? 0) > 0;
		if (graphShown?.() === true && !hasSpecialists && !hasLeaders) return sections;
		sections.push({
			id: "orchestration",
			meta: executors,
			body,
			workerTargets,
			quiet: !hasSpecialists && !hasLeaders,
		});
	}
	return sections;
}
