import {
	type Component,
	isKeyRelease,
	isKeyRepeat,
	isMouseSequence,
	parseMouseSequence,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@caupulican/pi-tui";
import type { LaneRecord } from "../../core/autonomy/lane-tracker.ts";
import { backgroundToolInvocationObservations } from "../../core/background-tool-task-controller.ts";
import { isReadOnlyCodeModeReport } from "../../core/codemode/receipt.ts";
import type { TaskExecutionMetrics } from "../../core/cost/cost-summary.ts";
import type { LeaderRow } from "../../core/delegation/leader-view.ts";
import {
	type ActiveChatTarget,
	type PersistentBotView,
	sameActiveChatTarget,
} from "../../core/delegation/persistent-bot-team-store.ts";
import type { KeybindingsManager } from "../../core/keybindings.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import type { ForegroundRouteSnapshot } from "../../core/model-router-controller.ts";
import type { OperatorProjection } from "../../core/operator-projection/types.ts";
import { runningRootPlan } from "../../core/plan/plan-view.ts";
import { formatRouteValue, shortModelName } from "../../core/route-text.ts";
import { DEFAULT_GRAPH_FRACTION } from "../../core/settings/settings-rules.ts";
import {
	evaluationResultText,
	type SemanticEvaluationRecord,
} from "../../core/system-one/semantic-evaluation-ledger.ts";
import { type SemanticPlaneHealth, semanticPlaneHealthValue } from "../../core/system-one/semantic-plane-health.ts";
import { type OrchestrationPanelModel, renderOrchestrationPanelRows } from "../../core/tools/orchestration-panel.ts";
import { formatCompactDuration } from "../../core/util/format-duration.ts";
import { isRecordObject } from "../../core/util/value-guards.ts";
import { type AgentMessage, type ToolInvocationObservation, ToolInvocationReport } from "../../kernel/index.ts";
import { sanitizeBinaryOutput } from "../../kernel/utils/shell-output.ts";
import { theme } from "../../presentation/theme-model.ts";
import { stripAnsi } from "../../utils/ansi.ts";
import type { ActivityLaneItem } from "./components/activity-lane.ts";
import {
	type AgentsOverlaySnapshot,
	buildWorkPanelModel,
	compactWorkPanel,
	isActiveWorkerLane,
	projectSpecialistLanes,
} from "./components/agents-overlay.ts";
import { type DecisionGraphModel, workerRouteText } from "./components/decision-graph-model.ts";
import { SYSTEM_ONE_TONE } from "./components/decision-graph-render.ts";
import { fullConversationText } from "./components/question-conversation.ts";
import type {
	ViewportSelectionBounds,
	ViewportSelectionFrame,
	ViewportSelectionPoint,
} from "./components/viewport-selection.ts";
import type { WorkbenchComponent, WorkbenchGeometry, WorkbenchHit, WorkbenchSection } from "./components/workbench.ts";
import {
	createExecutionPreview,
	createSystemOneEvaluationPreview,
	type EntryView,
	type ExecutionEntry,
	type ExecutionPreview,
	isExecutionPreview,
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
const resizeHandles: Partial<Record<WorkbenchHit, ResizeAxis>> = {
	divider: "rows",
	split: "split",
	columnSplit: "columns",
	graphSplit: "graph",
};

type ExecutionRowTarget = { readonly id: string; readonly role: RowRole } | undefined;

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
	private previews: Component[] = [];
	private readonly invocations = new ToolInvocationReport();
	private fileEffects = 0;
	/** The operator's choice per entry (a click); entries without one follow the pane's own policy. */
	private readonly entryViews = new Map<string, EntryView>();
	/** What the Execution pane drew last: the entry and role of each content row, and each entry's view. */
	private executionRows: ExecutionRowTarget[] = [];
	private readonly executionLayouts = new Map<number, { rows: string[]; targets: ExecutionRowTarget[] }>();
	private readonly drawnViews = new Map<string, EntryView>();
	/** A failed evaluation keeps its own row: it needs attention, unlike a routine judgment. */
	private readonly systemOneFailures = new Map<string, Component>();
	private readonly runningPreviews = new Map<string, Component>();
	private runningEvidence?: { id: string; token: Component; target: Component };
	/** Evidence of the previous cycle stays on screen until the new cycle produces its own. */
	private staleEvidence = false;
	private selecting = false;
	/** Left button went down inside the conversation; a drag from here selects, a plain click does not. */
	private pressPoint?: ViewportSelectionPoint & ViewportSelectionFrame & { screenRow: number; screenColumn: number };
	private viewportPress?: ViewportSelectionPoint & ViewportSelectionFrame & { bounds?: ViewportSelectionBounds };
	private selectingViewport = false;
	private pendingClick?: () => void;
	/** Left button went down on a resize handle; a drag resizes, a still click on the divider toggles collapse. */
	private geometryDrag?: {
		kind: ResizeAxis;
		startRow: number;
		startColumn: number;
		moved: boolean;
		pointerMoved: boolean;
		origin: WorkbenchGeometry;
	};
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
		this.executionLayouts.clear();
		this.runningPreviews.clear();
		this.runningEvidence = undefined;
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
		this.publishHeadline();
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
		const limit = this.ports.previewLimit?.();
		return limit !== undefined && Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : DEFAULT_PREVIEW_LIMIT;
	}

	/** The first evidence of a cycle replaces the previous cycle's previews and counters. */
	private beginEvidence(): void {
		if (!this.staleEvidence) return;
		this.staleEvidence = false;
		this.previews = [];
		this.runningPreviews.clear();
		this.runningEvidence = undefined;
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
		const index = previous ? this.previews.indexOf(previous) : -1;
		if (index >= 0) {
			this.previews[index] = next;
			if (previous && isExecutionPreview(previous) && isExecutionPreview(next)) {
				for (const views of [this.entryViews, this.drawnViews]) {
					const saved = views.get(previous.entryId);
					if (saved !== undefined) {
						views.delete(previous.entryId);
						views.set(next.entryId, saved);
					}
				}
			}
		} else this.previews.push(next);
		this.trimPreviews();
	}

	private removePreview(target: Component): void {
		const index = this.previews.indexOf(target);
		if (index >= 0) this.previews.splice(index, 1);
	}

	private trimPreviews(): void {
		for (const limit = this.previewLimit(); this.previews.length > limit; ) {
			const dropped = this.previews.shift();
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
		this.syncRunningEvidence(toolCallId, preview, true);
		this.refreshExecution();
	}

	private syncRunningEvidence(id: string, preview: Component | undefined, create: boolean): void {
		const tail = this.previews.at(-1);
		if (preview && tail === preview && (create || this.runningEvidence?.id === id)) {
			const token = this.runningEvidence?.id === id ? this.runningEvidence.token : preview;
			this.runningEvidence = { id, token, target: preview };
		} else if (this.runningEvidence?.id === id || tail !== this.runningEvidence?.target) {
			this.runningEvidence = undefined;
		}
	}

	clearRunning(id?: string): void {
		const targets = id !== undefined ? [this.runningPreviews.get(id)] : [...this.runningPreviews.values()];
		if (
			(id !== undefined && this.runningEvidence?.id === id) ||
			targets.some((target) => target !== undefined && target === this.runningEvidence?.target)
		) {
			this.runningEvidence = undefined;
		}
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

	private publishHeadline(): void {
		this.view.setHeadline({ title: this.workTitle });
	}

	beforeTool(name: string, cwd: string, toolCallId?: string): void {
		if (name !== "python" && name !== "bash" && name !== "execute") return;
		this.observationReady ??= this.workspace.begin(cwd);
		this.workspace.noteExecution(toolCallId);
	}

	async afterTool(name: string, details?: unknown, toolCallId?: string): Promise<void> {
		if (!this.observationReady || (name !== "python" && name !== "bash" && name !== "execute")) return;
		if (name === "execute" && isReadOnlyExecuteBatch(details)) {
			this.workspace.retireExecution(toolCallId);
			return;
		}
		const turn = this.observationTurn;
		await this.observationReady;
		if (turn !== this.observationTurn || this.disposed) return;
		const result = await this.workspace.observe();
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
		const workers = (this.snapshot?.laneRecords ?? []).filter(isActiveWorkerLane).length;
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
		this.syncRunningEvidence(observation.toolCallId, preview, false);
		this.refreshExecution();
	}

	recordBackground(message: AgentMessage): void {
		if (message.role !== "custom") return;
		const observations = backgroundToolInvocationObservations(message);
		for (const observation of observations) this.invocations.record(observation, "background");
		if (observations.length) this.refreshExecution();
	}

	refreshExecution(): void {
		if (this.disposed) return;
		this.executionLayouts.clear();
		const { current, retained, partial } = this.invocations.snapshot();
		const inFlight = this.ports.activeForegroundCount?.() ?? 0;
		const background = this.ports.activeBackgroundCount?.() ?? 0;
		if (!this.previews.length && !retained.calls && !partial && !inFlight && !background) {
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
		const tail = this.previews.at(-1);
		const running = this.runningEvidence;
		if (running && tail !== running.target) this.runningEvidence = undefined;
		const evidence = tail && running && tail === running.target ? running.token : tail;
		const execution = {
			render: (width: number) => this.renderExecution(width, summary),
			invalidate: () => {
				this.executionLayouts.clear();
				for (const preview of this.previews) preview.invalidate();
			},
		};
		this.view.setExecution(execution, false, evidence, theme.fg("muted", accounting));
		this.ports.requestRender();
	}

	/**
	 * The pane manages its entries so a long run stays readable: the newest entry and any failed one are open,
	 * older ones fold to their call bar (with their output's summary), and an operator's click overrides the policy
	 * for that entry. Every row records which entry and what part of it it is, so a click can be answered.
	 */
	private renderExecution(width: number, summary: string): string[] {
		const cached = this.executionLayouts.get(width);
		if (cached) {
			this.executionRows = cached.targets;
			return cached.rows;
		}
		const rows: string[] = [];
		const targets: ExecutionRowTarget[] = [];
		const push = (row: string, target?: ExecutionRowTarget) => {
			rows.push(row);
			targets.push(target);
		};
		if (this.staleEvidence && this.previews.length)
			push(theme.fg("dim", interfaceText().panes.executionPane.previousTurn));
		const live = new Set<string>();
		this.previews.forEach((preview, index) => {
			if (index) push("");
			if (!isExecutionPreview(preview)) {
				for (const row of preview.render(width)) push(row);
				return;
			}
			live.add(preview.entryId);
			const view =
				this.entryViews.get(preview.entryId) ?? this.autoView(preview, index === this.previews.length - 1);
			preview.setView(view);
			this.drawnViews.set(preview.entryId, view);
			const entryRows = preview.render(width);
			const roles = preview.rowRoles();
			for (let at = 0; at < entryRows.length; at++) {
				push(entryRows[at] ?? "", { id: preview.entryId, role: roles[at] ?? "body" });
			}
		});
		for (const id of [...this.entryViews.keys()]) if (!live.has(id)) this.entryViews.delete(id);
		for (const id of [...this.drawnViews.keys()]) if (!live.has(id)) this.drawnViews.delete(id);
		if (summary) {
			if (this.previews.length) push("");
			for (const row of wrapTextWithAnsi(summary, width)) push(row);
		}
		this.executionRows = targets;
		if (rows.length <= 1024 && rows.reduce((size, row) => size + row.length, 0) <= 128 * 1024) {
			if (this.executionLayouts.size >= 2) {
				const oldest = this.executionLayouts.keys().next().value;
				if (oldest !== undefined) this.executionLayouts.delete(oldest);
			}
			this.executionLayouts.set(width, { rows, targets });
		}
		return rows;
	}

	/** The pane's own policy: the newest entry and anything that failed are open, the rest are folded. */
	private autoView(preview: ExecutionPreview, newest: boolean): EntryView {
		return preview.failed || newest || !preview.collapsible ? "expanded" : "collapsed";
	}

	/** A click on an Execution row: a bar folds or unfolds its entry, the show-all row opens the whole output. */
	toggleExecutionRow(row: number): boolean {
		const target = this.executionRows[row];
		if (!target || target.role === "body") return false;
		const current = this.drawnViews.get(target.id) ?? "expanded";
		this.entryViews.set(
			target.id,
			target.role === "more" ? "full" : current === "collapsed" ? "expanded" : "collapsed",
		);
		this.executionLayouts.clear();
		this.ports.requestPresentationRender();
		return true;
	}

	refresh(snapshot: AgentsOverlaySnapshot): void {
		this.snapshot = snapshot;
		this.publishSections(snapshot);
		this.workTitle = workTitle(snapshot.items);
		this.publishHeadline();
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
		this.selecting = this.selectingViewport = false;
		this.pressPoint = this.viewportPress = undefined;
		this.geometryDrag = undefined;
		this.pendingClick = undefined;
	}

	private clearSelections(): void {
		this.view.viewportSelection.clear();
		this.view.conversation.clearSelection();
	}

	private paneClick(column: number, row: number, graph: boolean): (() => void) | undefined {
		if (!graph) {
			const index = this.view.executionRowAt(column, row);
			const pressed = index === undefined ? undefined : this.executionRows[index];
			if (!pressed || pressed.role === "body") return undefined;
			return () => {
				const indexNow = this.view.executionRowAt(column, row);
				if (indexNow === undefined) return;
				const target = this.executionRows[indexNow];
				if (target?.id === pressed.id && target.role === pressed.role) this.toggleExecutionRow(indexNow);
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
			this.pressPoint = {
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
			this.viewportPress = {
				column,
				row,
				frameLines: [...selection.displayedLines(this.view.frameLines, bounds)],
				frameWidth: this.view.frameWidth,
				bounds,
			};
			if (!selection.isFrozen()) this.pendingClick = this.paneClick(column, row, hit === "graph");
			return;
		}
		if (HEADER_HITS.has(hit)) {
			this.viewportPress = { column, row, frameLines: [], frameWidth: 0 };
			this.pendingClick = this.headerOrTitleClick(hit, column, row);
			return;
		}
		this.clearSelections();
		const kind = resizeHandles[hit];
		if (kind) {
			this.geometryDrag = {
				kind,
				startRow: row,
				startColumn: column,
				moved: false,
				pointerMoved: false,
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
		if (keys.matches(data, "app.conversation.pageUp"))
			conversation.scroll(-Math.max(1, this.view.conversationHeight - 1));
		else if (keys.matches(data, "app.conversation.pageDown"))
			conversation.scroll(Math.max(1, this.view.conversationHeight - 1));
		else if (!keyRepeat && keys.matches(data, "app.conversation.latest")) conversation.latest();
		else if (keys.matches(data, "app.conversation.copy")) void this.copy(true);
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
		else if (keys.matches(data, "app.graph.narrow") || keys.matches(data, "app.graph.widen")) {
			if (this.view.stepLeftPaneWidth(keys.matches(data, "app.graph.narrow") ? -1 : 1)) {
				this.ports.geometry?.save(this.view.geometry());
			}
		} else if (!keyRepeat && keys.matches(data, "app.graph.view"))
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
			if (action === "down" && button === "left") {
				this.pressLeft(hit, column, row);
			} else if (action === "scroll") {
				this.cancelPointerGesture();
				this.view.viewportSelection.clear();
				const delta = button === "wheelUp" ? -3 : 3;
				if (hit === "conversation") conversation.scroll(delta);
				else {
					const scrolled =
						hit === "graph"
							? this.view.scrollGraph(column, row, delta)
							: this.view.scrollUpper(column, row, delta);
					if (scrolled) this.view.viewportSelection.markPendingPaint();
				}
			} else if (this.geometryDrag && (action === "drag" || action === "up") && button === "left") {
				const drag = this.geometryDrag;
				if (row !== drag.startRow || column !== drag.startColumn) drag.pointerMoved = true;
				if (drag.kind === "rows" ? row !== drag.startRow : column !== drag.startColumn) drag.moved = true;
				if (drag.moved) {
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
					if (!drag.pointerMoved && drag.kind === "rows") this.changeGeometry(() => this.view.toggleUpper());
					else if (drag.moved) this.ports.geometry?.save(this.view.geometry());
					this.geometryDrag = undefined;
				}
			} else if (this.viewportPress && button === "left" && (action === "drag" || action === "up")) {
				const origin = this.viewportPress;
				const selection = this.view.viewportSelection;
				const moved = origin.column !== column || origin.row !== row;
				if (moved && !this.selectingViewport) {
					this.pendingClick = undefined;
					if (origin.bounds) {
						conversation.clearSelection();
						selection.select(origin, true, origin.frameLines, origin.frameWidth, origin.bounds);
						this.selectingViewport = true;
					}
				}
				if (this.selectingViewport) selection.select({ column, row }, false, origin.frameLines, origin.frameWidth);
				if (action === "up") {
					if (this.selectingViewport) void this.copy(false);
					else {
						this.clearSelections();
						if (!moved) this.pendingClick?.();
					}
					this.cancelPointerGesture();
				}
			} else if (action === "down" && button === "right") {
				// The terminal cannot paste while the workbench owns the mouse, so the workbench does.
				void this.ports.paste?.();
			} else if (this.pressPoint && button === "left" && (action === "drag" || action === "up")) {
				const origin = this.pressPoint;
				const moved = row !== origin.screenRow || column !== origin.screenColumn;
				const point = {
					row: origin.row + (row - origin.screenRow),
					column: origin.column + (column - origin.screenColumn),
				};
				if (!this.selecting && moved) {
					this.view.viewportSelection.clear();
					conversation.select(origin, true, origin);
					this.selecting = true;
				}
				if (this.selecting) conversation.select(point, false);
				if (action === "up") {
					// Copy on release, as the terminal would have: the selection is the operator's intent.
					if (this.selecting) void this.copy(false);
					else this.clearSelections();
					this.selecting = false;
					this.pressPoint = undefined;
				}
			}
			// Consume terminal mouse reports even outside the pane; never insert protocol bytes into input.
		}
		this.ports.requestPresentationRender();
		return { consume: true };
	}

	/** Every operator change to the work area is applied to the view and persisted in one step. */
	private changeGeometry(mutate: () => void): void {
		this.view.viewportSelection.clear();
		mutate();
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
		try {
			const text = all ? fullConversationText(this.ports.messages()) : this.selectionText();
			if (!text) {
				this.ports.notice(
					all
						? interfaceText().panes.executionPane.copyNoConversation
						: interfaceText().panes.executionPane.copySelectFirst,
				);
				return;
			}
			await this.ports.copy(text);
			if (!this.disposed && requestId === this.copyRequestId)
				this.ports.notice(
					all
						? interfaceText().panes.executionPane.copyConversation
						: interfaceText().panes.executionPane.copySelection,
				);
		} catch (error) {
			if (!this.disposed && requestId === this.copyRequestId)
				this.ports.notice(error instanceof Error ? error.message : String(error), true);
		}
	}
}

const DEFAULT_PREVIEW_LIMIT = 24;
/** The row headings that belong to the Team block rather than the plan's checklist. */
const TEAM_SECTIONS: ReadonlySet<string> = new Set(["workers", "backgroundTools"]);

function isReadOnlyExecuteBatch(details: unknown): boolean {
	if (!isRecordObject(details)) return false;
	if (isRecordObject(details.codeMode) && details.codeMode.readOnly === false) return false;
	if (isRecordObject(details.codeMode) && details.codeMode.readOnly === true) {
		return !(typeof details.codeMode.settledMutations === "number" && details.codeMode.settledMutations > 0);
	}
	if (details.kind === "codemode_execute" && details.readOnlyExecute === true && details.settledMutations === 0) {
		return true;
	}
	if (!isRecordObject(details.codeMode)) return false;
	const { settledMutations, tools } = details.codeMode;
	return Array.isArray(tools) && isReadOnlyCodeModeReport(tools, settledMutations);
}

function rowsComponent(model: OrchestrationPanelModel): Component {
	return { render: (width) => renderOrchestrationPanelRows(theme, model, width), invalidate() {} };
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
		if (lane.status !== "queued" && lane.status !== "running") continue;
		const route = workerRouteText(lane);
		if (!route || !lane.modelRef) continue;
		rows.push(`    ${route} → ${shortModelName(lane.modelRef)} ${text.forActor(lane.label ?? lane.laneId)}`);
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
	const planRows = rows.filter((row) => !TEAM_SECTIONS.has(row.section ?? ""));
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
			metrics && metrics.rounds > 0 ? text.rounds(metrics.rounds) : undefined,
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
	const peerFindings = snapshot.peerFindings ?? [];
	if (peerFindings.length) {
		const rows = peerFindings
			.slice(0, 3)
			.map((f) => `  ${theme.fg("warning", "!")} ${theme.fg("text", `${f.id}: ${f.reason}`)}`);
		if (peerFindings.length > 3) rows.push(`  ${theme.fg("dim", text.more(peerFindings.length - 3))}`);
		sections.push({
			id: "peerFindings",
			meta: text.activeFindings(peerFindings.length),
			body: [...rows, `  ${theme.fg("dim", text.findingHint)}`],
		});
	}
	// Edge grants stay armed in the host; they are not a workbench inspector section.
	// The team is its specialists, not its task history: a specialist with three finished tasks and
	// nothing running is one idle agent, and it keeps its section even though it contributes no row.
	const specialists = projectSpecialistLanes(snapshot.laneRecords);
	// The panel is what runs the work (brain, decider, workers); the teams and bots to talk to are the Chats roster's.
	if (teamRows.length || specialists.length || team) {
		const panel = compactWorkPanel({ ...model, rows: teamRows }, 4);
		const shown = panel.rows ?? [];
		const workers = specialists.flatMap((specialist) => (specialist.current ? [specialist.current] : []));
		const active = workers.filter(isActiveWorkerLane).length;
		const executors = active ? text.executorsRunning(active) : text.executorsIdle;
		const idle = [`  ${theme.fg("muted", text.noWorkersRunning)}`];
		const lanePanel = { ...panel, rows: shown.map((row) => ({ ...row, section: undefined })) };
		const executorRows = (w: number) => (shown.length ? renderOrchestrationPanelRows(theme, lanePanel, w) : idle);
		const hasSpecialists = shown.length > 0 || specialists.length > 0;
		const group = (label: string) => `  ${theme.fg("dim", label.toUpperCase())}`;
		const clampLines = (lines: string[], w: number) => lines.map((line) => truncateToWidth(line, Math.max(1, w), ""));
		if (!team) {
			sections.push({
				id: "orchestration",
				meta: executors,
				body: shown.length ? rowsComponent(lanePanel) : idle,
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
				if (graphShown?.() === true)
					return clampLines(
						[...leaderLines(), ...(hasSpecialists ? [group(text.group.workers), ...executorRows(width)] : [])],
						width,
					);
				const facts = team();
				const routing = renderRoutingRows(facts);
				const out = [group(text.group.brain), renderRootRow(facts), group(text.group.decider)];
				out.push(...renderDeciderRows(facts, Date.now()), ...leaderLines(), group(text.group.workers));
				out.push(...(hasSpecialists ? executorRows(width) : idle));
				if (routing.length) out.push(group(text.group.routing), ...routing);
				return clampLines(out, width);
			},
			invalidate() {},
		};
		const hasLeaders = (leaders?.().length ?? 0) > 0;
		if (graphShown?.() === true && !hasSpecialists && !hasLeaders) return sections;
		sections.push({ id: "orchestration", meta: executors, body, quiet: !hasSpecialists && !hasLeaders });
	}
	return sections;
}
