import { type Component, Container, RenderRevision, visibleWidth } from "@caupulican/pi-tui";
import type { SelfCompactionView } from "../../../core/compaction/self-compaction-controller.ts";
import type { ActiveChatTarget } from "../../../core/delegation/persistent-bot-team-store.ts";
import { interfaceText } from "../../../core/language/interface-text.ts";
import type { DecisionStage } from "../../../core/operator-projection/decision-stage-log.ts";
import type { PullRequestView } from "../../../core/pull-request-view.ts";
import { clampUpperRows } from "../../../core/settings/session-runtime-settings.ts";
import {
	DEFAULT_GRAPH_FRACTION,
	DEFAULT_WORKBENCH_SETTINGS,
	MAX_GRAPH_FRACTION,
	MIN_GRAPH_FRACTION,
} from "../../../core/settings/settings-rules.ts";
import { WORKBENCH_GRAPH_VIEWS, type WorkbenchGraphView } from "../../../core/settings/settings-schema.ts";
import type { OrchestrationPanelWorkerTarget } from "../../../core/tools/orchestration-panel.ts";
import { keyText, primaryKeyText } from "../../../presentation/keybinding-hints.ts";
import { getSelectionStyle, theme } from "../../../presentation/theme-model.ts";
import type { BashExecutionComponent } from "./bash-execution.ts";
import { drawChatRosterPane, type WorkbenchChatRosterSnapshot } from "./chat-roster-pane.ts";
import {
	type ConversationWindow,
	createRootConversationWindow,
	type RootConversationHistoryNavigation,
} from "./conversation-window.ts";
import { type DecisionGraphModel, graphHasContent } from "./decision-graph-model.ts";
import { DecisionGraphPane } from "./decision-graph-pane.ts";
import { FlowAnimator } from "./flow-animator.ts";
import type { ActiveQuotaWindows } from "./usage-window-status.ts";
import { ViewportSelection, type ViewportSelectionBounds } from "./viewport-selection.ts";
import {
	ConversationRowsCache,
	compactEditorRows,
	composePaneTitle,
	dividerJunctions,
	dockSeparator,
	fitRow,
	joinPaneRows,
	labelRow,
	paneHeaderRow,
	readWorkbenchRenderRevision,
	renderDockSurfaceRows,
	renderWorkbenchDivider,
	surfaceRow,
	type WorkbenchDividerJunction,
	type WorkbenchHit,
	WorkbenchPane,
	type WorkbenchPaneSource,
	type WorkbenchPaneTitleButton,
} from "./workbench-pane.ts";
import { lastUserShell } from "./workbench-shell-lookup.ts";
import { type WorkbenchModelStatus, WorkbenchStatusLineCache } from "./workbench-status-bar.ts";

export type { WorkbenchDividerJunction, WorkbenchHit } from "./workbench-pane.ts";
export type { WorkbenchModelStatus } from "./workbench-status-bar.ts";

/** The title strip names the work; run state lives in the status band. */
export interface WorkbenchHeadline {
	title?: string;
}

/** One inspector block: a titled group of rows (plan steps, team members). */
export interface WorkbenchSection {
	/** What the block is; the words drawn as its title come from the catalogue's section names. */
	id: WorkbenchSectionId;
	meta?: string;
	body: Component | string[];
	/** Content-row identities recorded by the same render that draws the body. */
	workerTargets?: ReadonlyMap<number, OrchestrationPanelWorkerTarget>;
	/** Standing facts with no work in them (an idle team): listed beside real work, never a reason to open the panel. */
	quiet?: boolean;
	/** The section only says there is nothing to show (an empty plan): the inspector omits it when another section can head it. */
	empty?: boolean;
	/** Standing members worth keeping on screen (persistent teams): they hold the panel open, but never re-open one the operator hid. */
	standing?: boolean;
}

export type WorkbenchHeaderButtonAction = "latest" | "transcript" | "layout" | "showLeftPane" | "switchChat";

/** What the left pane shows: the Decision graph, or the Chats & Teams roster. */
export type WorkbenchLeftPaneMode = "chats" | "graph";

export interface WorkbenchOptions {
	conversation: Container;
	activeConversation?: () => Container;
	history?: RootConversationHistoryNavigation;
	onInvalidateCachedConversations?: () => void;
	editor: Container;
	dock: Component[];
	dockBelow?: Component[];
	nativeStatus?: Component;
	brand: string;
	title?: () => string;
	conversationHeader?: () => { title: string; switchLabel?: string };
	chatRoster?: () => WorkbenchChatRosterSnapshot | undefined;
	autoFoldEmptyChats?: boolean;
	branch?: () => string | null;
	pullRequest?: () => PullRequestView | undefined;
	model?: () => WorkbenchModelStatus | undefined;
	readonly contextView?: () => SelfCompactionView | undefined;
	readonly quotaWindows?: () => ActiveQuotaWindows | undefined;
	readonly cacheHitPercent?: () => number | undefined;
	readonly cacheRemainingMs?: () => number | undefined;
	viewportRows: () => number;
	header?: Component;
	operatorStatus?: Component;
}

/**
 * The inspector's sections, by what they hold: `plan` is the work plan, `orchestration` what runs the work (the brain,
 * the decider and the workers; chats live in the roster, not here), `checks` what verified it, `peerFindings` what
 * peers reported. Code compares these; the words drawn for them come from the catalogue at draw time.
 */
export type WorkbenchSectionId = "plan" | "orchestration" | "checks" | "peerFindings";
const MIN_INSPECTOR_WIDTH = 24;
const SIDE_BY_SIDE_MIN_COLUMNS = 80;
export const DEFAULT_INSPECTOR_FRACTION = 0.3;
export const MIN_INSPECTOR_FRACTION = 0.2;
export const MAX_INSPECTOR_FRACTION = 0.45;
export const DEFAULT_CONVERSATION_FRACTION = 0.5;
export const MIN_CONVERSATION_FRACTION = 0.3;
export const MAX_CONVERSATION_FRACTION = 0.7;
/** Until the operator resizes, the work area takes this share of the rows and the conversation keeps the rest. */
export const AUTO_WORK_AREA_SHARE = 0.35;
export const DEFAULT_UPPER_ROWS: WorkAreaRows = DEFAULT_WORKBENCH_SETTINGS.rows;
/** The conversation never drops below this many rows, whatever the operator gives the work area. */
export const MIN_CONVERSATION_ROWS = 6;
/** The diagram's node block plus the pane's gutters; below this the drawing would clip, so the graph folds. */
export const MIN_GRAPH_WIDTH = 48;
/** The chat keeps a readable measure: the graph folds before the conversation is squeezed under this many columns. */
export const MIN_CHAT_WIDTH = 60;
/** The Chats & Teams roster keeps its names and state glyphs readable at this many columns. */
export const MIN_CHAT_ROSTER_WIDTH = 26;

/** Explicit rows the operator chose, or "auto": a proportional split that follows the terminal's height. */
export type WorkAreaRows = number | "auto";

export type WorkbenchLayout = "stacked" | "columns";

export interface WorkbenchGeometry {
	rows: WorkAreaRows;
	collapsed: boolean;
	inspector: "shown" | "hidden";
	executionMaximized: boolean;
	inspectorFraction?: number;
	layout?: WorkbenchLayout;
	conversationFraction?: number;
	leftPane?: "shown" | "hidden";
	graph?: "shown" | "hidden";
	graphFraction?: number;
	graphView?: WorkbenchGraphView;
}

/** The zone width a left-pane mode needs: its own minimum, the rule and a readable chat beside it. */
function leftPaneZoneMinimum(mode: WorkbenchLeftPaneMode): number {
	return (mode === "chats" ? MIN_CHAT_ROSTER_WIDTH : MIN_GRAPH_WIDTH) + 2 + MIN_CHAT_WIDTH;
}
/** The proportional split for a given budget: the work area's share of what is left after the divider and the header. */
export function autoWorkAreaRows(available: number): number {
	return Math.max(0, Math.floor((available - 2) * AUTO_WORK_AREA_SHARE));
}

/**
 * Rows the work area takes out of `available` (the rows left after the title strip, the live row
 * and the dock; the divider and the conversation header come out of it too). Pure so the budget is
 * testable without a frame: collapsed takes none, maximized takes everything the conversation
 * minimum leaves, otherwise the operator's rows (or the even split) up to that cap.
 */
export function workAreaRows(available: number, geometry: WorkbenchGeometry): number {
	if (geometry.collapsed) return 0;
	const cap = Math.max(0, available - 2 - MIN_CONVERSATION_ROWS);
	const rows = geometry.rows === "auto" ? autoWorkAreaRows(available) : geometry.rows;
	return geometry.executionMaximized ? cap : Math.min(rows, cap);
}

/**
 * Human-facing composition only. The original transcript still owns all messages and actions.
 *
 * Rows, top to bottom: title strip, the work area (inspector left, execution right), its divider,
 * conversation header, conversation rows, the status band with live activity, input, rows below
 * the input and the status line. Zones separate by surface tone
 * and spacing, never by frames. Only the operator changes the work area's size or visibility.
 */
export class WorkbenchComponent extends Container {
	readonly conversation: ConversationWindow;
	readonly viewportSelection = new ViewportSelection();
	private lastFrameLines: string[] = [];
	get frameWidth(): number {
		return this.lastColumns;
	}
	get frameLines(): readonly string[] {
		return this.lastFrameLines;
	}
	paneBoundsAt(column: number, row: number): ViewportSelectionBounds | undefined {
		for (const pane of [this.executionPane, this.inspectorPane, this.graphPane, this.chatRosterPane]) {
			const bounds = pane.selectionBoundsAt(column, row);
			if (bounds) return bounds;
		}
		return undefined;
	}
	private readonly options: WorkbenchOptions;
	private operatorStatus?: Component;
	private sections: WorkbenchSection[] = [];
	private headlineState: WorkbenchHeadline = {};
	private execution?: WorkbenchPaneSource;
	private displayedShell?: BashExecutionComponent;
	private upperLimit: WorkAreaRows = DEFAULT_UPPER_ROWS;
	/** Row budget of the last frame; the automatic split resolves against it when the operator resizes. */
	private lastAvailable = 0;
	private collapsed = false;
	private inspectorHidden = false;
	private executionMaximized = false;
	/** Who owns the mouse; the status line reports the terminal owning it so a silent wheel is never a mystery. */
	private mouseMode = false;
	private readonly statusLineCache = new WorkbenchStatusLineCache();
	private readonly conversationRowCache = new ConversationRowsCache();
	private readonly revTracker = new RenderRevision();
	private localRevision = 0;
	private readonly inspectorPane = new WorkbenchPane();
	private inspectorWorkerTargets: (OrchestrationPanelWorkerTarget | undefined)[] = [];
	private executionWorkerTargets: (OrchestrationPanelWorkerTarget | undefined)[] = [];
	private readonly executionPane = new WorkbenchPane(() =>
		this.displayedShell ? undefined : this.execution?.entries?.(),
	);
	private readonly graphPane = new DecisionGraphPane();
	/** The left pane's Chats & Teams roster; drawn in the same place as the Decision graph, one of the two at a time. */
	private readonly chatRosterPane = new WorkbenchPane();
	private leftPaneMode: WorkbenchLeftPaneMode = "chats";
	/** The roster row index → the chat target it selects; aligned with the rows the roster drew this frame. */
	private chatTargetsByRow: readonly (ActiveChatTarget | undefined)[] = [];
	/** What the left pane drew this frame; undefined while folded or hidden. */
	private leftPaneKind?: WorkbenchLeftPaneMode;
	private graphSource?: (visible: boolean) => DecisionGraphModel | undefined;
	/** The published graph snapshot selected for this frame's layout. */
	private frameGraphModel?: DecisionGraphModel;
	/** This frame's chat roster: composed at most once per frame, and only when the left pane asks for it. */
	private frameChatRoster?: WorkbenchChatRosterSnapshot;
	private frameChatRosterComposed = false;
	/** Told after every frame whether the drawn graph carries a running clock (the lane's ticker). */
	private graphClock?: (running: boolean) => void;
	/** The one timer that moves the flow views' carriers; present while the graph has a render trigger. */
	private graphAnimator?: FlowAnimator;
	/** The conversation zone of the last frame; the graph gutter drag resolves against it. */
	private zoneLeft = 0;
	private zoneWidth = 0;
	private inspectorFraction = DEFAULT_INSPECTOR_FRACTION;
	private conversationFraction = DEFAULT_CONVERSATION_FRACTION;
	/** The operator hid the whole left pane (alt+g, the Chats list's chevron): neither mode draws. */
	private leftPaneHidden = false;
	private chatRosterShownExplicitly = false;
	/** The operator hid the Decision graph (its chevron): the Chats list keeps the left pane. */
	private graphHidden = false;
	private graphFraction = DEFAULT_GRAPH_FRACTION;
	private graphView: WorkbenchGraphView = "diagram";
	private columns = false;
	private lastColumns = 0;
	private workLeft = 0;
	private secondaryUpperHeader = -1;
	private workWidth = 0;
	private dismissedShell?: BashExecutionComponent;
	private readonly frameExecutionLines = new Map<string, string[]>();
	private headerButtons: { action: WorkbenchHeaderButtonAction; start: number; end: number }[] = [];
	private transcriptKey?: () => string;
	conversationTop = 0;
	conversationLeft = 1;
	conversationWidth = 0;
	conversationHeight = 0;
	/** First row of the work area; the row above it is the title strip. */
	upperTop = 0;
	upperHeight = 0;
	/** Row of the divider that collapses or expands the work area; -1 in the native fallback. */
	dividerRow = -1;
	/** Inclusive start of the inspector/execution drag handle; -1 when the panes are not side by side. */
	splitStart = -1;
	/** Exclusive end of the inspector/execution drag handle. */
	splitEnd = -1;
	/** Inclusive start of the conversation/execution column gutter; -1 in stacked layout. */
	columnSplitStart = -1;
	/** Exclusive end of the conversation/execution column gutter. */
	columnSplitEnd = -1;
	/** Column of the inspector | Execution rule; -1 when the panes are not side by side. */
	private paneRuleColumn = -1;
	/** Column of the Decision graph | chat rule; -1 while the graph is folded or hidden. */
	private graphRuleColumn = -1;
	/** Key labels resolve once; the keybinding manager is static after startup. */
	setMouseMode(enabled: boolean): void {
		this.mouseMode = enabled;
		this.localRevision++;
	}
	setTranscriptKey(readKey: () => string): void {
		this.transcriptKey = readKey;
	}
	constructor(options: WorkbenchOptions) {
		super();
		this.options = options;
		this.operatorStatus = options.operatorStatus;
		for (const child of [
			options.header,
			options.operatorStatus,
			options.conversation,
			options.nativeStatus,
			...options.dock,
			options.editor,
			...(options.dockBelow ?? []),
		]) {
			if (child) this.addChild(child);
		}
		this.conversation = createRootConversationWindow(options, getSelectionStyle);
	}
	get isCollapsed(): boolean {
		return this.collapsed;
	}
	replaceDockComponent(current: Component, next: Component): void {
		if (current === next) return;
		const dockIndex = this.options.dock.indexOf(current);
		if (dockIndex === -1) return;
		this.options.dock[dockIndex] = next;
		const childIndex = this.children.indexOf(current);
		if (childIndex !== -1) this.children[childIndex] = next;
		else this.addChild(next);
		this.localRevision++;
	}
	setInspector(sections: WorkbenchSection[]): void {
		// Work starting opens the plan even for an operator who hid it during earlier work; hiding holds until the next start.
		if (!this.sections.some((section) => !section.quiet) && sections.some((section) => !section.quiet)) {
			this.inspectorHidden = false;
		}
		this.sections = sections;
		if (!sections.length) this.inspectorPane.reset();
		this.localRevision++;
	}
	setHeadline(headline: WorkbenchHeadline): void {
		this.headlineState = headline;
		this.localRevision++;
	}
	setOperatorStatus(component: Component | undefined): void {
		if (this.operatorStatus === component) return;
		if (this.operatorStatus) this.removeChild(this.operatorStatus);
		this.operatorStatus = component;
		if (component) this.addChild(component);
		this.localRevision++;
	}
	getOperatorStatus(): Component | undefined {
		return this.operatorStatus;
	}
	get executionPinned(): boolean {
		return !this.displayedShell && this.executionPane.isPinned();
	}
	setExecution(component: WorkbenchPaneSource | undefined): void {
		this.frameExecutionLines.clear();
		if ((component?.cycle ?? component) !== (this.execution?.cycle ?? this.execution)) this.executionPane.reset();
		this.execution = component;
		this.localRevision++;
	}
	/** The Execution content row under a pointer, or undefined outside the pane's content. */
	executionRowAt(column: number, row: number): number | undefined {
		return this.displayedShell ? undefined : this.executionPane.rowAt(column, row);
	}
	/** The worker attempt painted at this point, including a folded inspector inside Execution. */
	workerTargetAt(column: number, row: number): OrchestrationPanelWorkerTarget | undefined {
		const inspector = this.inspectorPane.rowAt(column, row, true);
		if (inspector !== undefined) return this.inspectorWorkerTargets[inspector];
		const execution = this.executionPane.rowAt(column, row, true);
		return execution === undefined ? undefined : this.executionWorkerTargets[execution];
	}
	scrollUpper(column: number, row: number, delta: number): boolean {
		return this.inspectorPane.scrollAt(column, row, delta) || this.executionPane.scrollAt(column, row, delta);
	}
	/** The Decision graph's model source; the pane draws whatever it returns each frame. */
	setDecisionGraph(
		source: ((visible: boolean) => DecisionGraphModel | undefined) | undefined,
		clock?: (running: boolean) => void,
		requestRender?: () => void,
	): void {
		this.graphSource = source;
		this.graphClock = clock;
		this.graphAnimator?.dispose();
		this.graphAnimator = source && requestRender ? new FlowAnimator({ requestRender }) : undefined;
		if (!source) {
			this.graphPane.reset();
			clock?.(false);
		}
		this.localRevision++;
	}
	/** Stops the carrier timer; the controller calls it when the workbench is disposed. */
	disposeGraphMotion(): void {
		this.graphAnimator?.dispose();
	}
	/** Whether the Decision graph is shown (drawn in the current/last frame, or active at the current zone width with content). */
	get graphShown(): boolean {
		if (this.graphRuleColumn >= 0) return this.leftPaneKind === "graph";
		const zoneWidth = this.zoneWidth > 0 ? this.zoneWidth : this.lastColumns > 0 ? this.lastColumns : 120;
		return this.effectiveLeftPaneMode(zoneWidth) === "graph";
	}
	/** Whether the Chats & Teams roster is the left pane at the current zone width (it already lists every bot and team). */
	get chatsShown(): boolean {
		const zoneWidth = this.zoneWidth > 0 ? this.zoneWidth : this.lastColumns > 0 ? this.lastColumns : 120;
		return this.effectiveLeftPaneMode(zoneWidth) === "chats";
	}
	scrollGraph(column: number, row: number, delta: number): boolean {
		return this.graphPane.scrollAt(column, row, delta) || this.chatRosterPane.scrollAt(column, row, delta);
	}
	/** The stage under a pointer on the Decision graph, for click-to-expand. */
	graphStageAt(column: number, row: number): DecisionStage | undefined {
		return this.graphPane.stageAtPoint(column, row);
	}
	/** The chat target under a pointer on the Chats & Teams roster; undefined while the last frame drew no roster. */
	chatTargetAt(column: number, row: number): ActiveChatTarget | undefined {
		if (this.leftPaneKind !== "chats") return undefined;
		const index = this.chatRosterPane.rowAt(column, row);
		return index !== undefined ? this.chatTargetsByRow[index] : undefined;
	}
	/** Open or close a stage's detail; the detail is drawn by the List view, so a click switches to it. */
	toggleGraphStage(stage: DecisionStage): void {
		this.graphPane.toggleStage(stage);
		if (this.graphPane.getSelectedStage() !== undefined) this.graphView = "list";
		this.localRevision++;
	}
	/** Pointer column on the graph | chat gutter: the graph's share of the conversation zone. */
	resizeGraphFromPointer(column: number): void {
		if (this.zoneWidth <= 0) return;
		this.resizeGraph((column - this.zoneLeft) / this.zoneWidth);
	}
	/** Page the Execution pane from the keyboard; paging to the end resumes following new evidence. */
	pageExecution(direction: number): boolean {
		return this.executionPane.pageBy(direction);
	}
	dismissUserShell(): void {
		this.frameExecutionLines.clear();
		this.dismissedShell = lastUserShell(this.options.conversation);
		this.localRevision++;
	}
	toggleUpper(): void {
		this.collapsed = !this.collapsed;
		this.localRevision++;
	}
	/** Hide the Work plan / Team inspector so Execution takes the full width, or show it again. */
	toggleInspector(): void {
		this.inspectorHidden = !this.inspectorHidden;
		this.localRevision++;
	}
	/** Give Execution every row the conversation minimum leaves (inspector hidden meanwhile), or return to the operator's rows. */
	toggleExecutionMaximized(): void {
		this.executionMaximized = !this.executionMaximized;
		if (this.executionMaximized) this.collapsed = false;
		this.localRevision++;
	}
	/** Stacked (work above conversation) stays the default; columns puts conversation left and execution right. */
	toggleLayout(): void {
		this.columns = !this.columns;
		if (this.columns) this.collapsed = false;
		this.localRevision++;
	}
	geometry(): WorkbenchGeometry {
		return {
			rows: this.upperLimit,
			collapsed: this.collapsed,
			inspector: this.inspectorHidden ? "hidden" : "shown",
			executionMaximized: this.executionMaximized,
			inspectorFraction: this.inspectorFraction,
			layout: this.columns ? "columns" : "stacked",
			conversationFraction: this.conversationFraction,
			leftPane: this.leftPaneHidden ? "hidden" : "shown",
			graph: this.graphHidden ? "hidden" : "shown",
			graphFraction: this.graphFraction,
			graphView: this.graphView,
		};
	}
	applyGeometry(geometry: WorkbenchGeometry): void {
		this.upperLimit = geometry.rows === "auto" ? "auto" : clampUpperRows(geometry.rows);
		this.collapsed = geometry.collapsed;
		this.inspectorHidden = geometry.inspector === "hidden";
		this.executionMaximized = geometry.executionMaximized;
		if (geometry.inspectorFraction !== undefined) this.resizeInspector(geometry.inspectorFraction);
		if (geometry.layout !== undefined) this.columns = geometry.layout === "columns";
		if (geometry.conversationFraction !== undefined) this.resizeConversation(geometry.conversationFraction);
		if (geometry.leftPane !== undefined) this.leftPaneHidden = geometry.leftPane === "hidden";
		if (geometry.graph !== undefined) this.graphHidden = geometry.graph === "hidden";
		if (geometry.graphFraction !== undefined) this.resizeGraph(geometry.graphFraction);
		if (geometry.graphView !== undefined) this.graphView = geometry.graphView;
		this.localRevision++;
	}
	/** Hide the whole left pane, or show it again (alt+g). */
	toggleLeftPane(): void {
		if (this.leftPaneHidden) this.showLeftPane();
		else this.leftPaneHidden = true;
		this.localRevision++;
	}
	/** Hide the whole left pane, regardless of which view it draws. */
	hideLeftPane(): void {
		this.leftPaneHidden = true;
		this.localRevision++;
	}
	/** Show the left pane; a hidden graph returns only when nothing else fits. */
	showLeftPane(): void {
		const opens = this.leftPaneToOpen(this.zoneWidth);
		this.leftPaneHidden = false;
		this.chatRosterShownExplicitly = true;
		if (opens === "graph") this.graphHidden = false;
		this.localRevision++;
	}
	cycleGraphView(): void {
		// The view list's order, wrapping: List → Diagram → Lanes → List.
		this.graphView =
			WORKBENCH_GRAPH_VIEWS[(WORKBENCH_GRAPH_VIEWS.indexOf(this.graphView) + 1) % WORKBENCH_GRAPH_VIEWS.length]!;
		this.localRevision++;
	}
	followCurrentGraph(): void {
		this.graphPane.unpin();
		this.localRevision++;
	}
	resizeGraph(fraction: number): void {
		this.graphFraction = Math.max(MIN_GRAPH_FRACTION, Math.min(MAX_GRAPH_FRACTION, fraction));
		this.localRevision++;
	}
	stepLeftPaneWidth(direction: -1 | 1): boolean {
		const width = this.resolvedGraphWidth(this.zoneWidth);
		if (!width) return false;
		const previous = this.graphFraction;
		this.resizeGraph((width + direction * 4) / this.zoneWidth);
		if (this.resolvedGraphWidth(this.zoneWidth) !== width) return true;
		this.graphFraction = previous;
		return false;
	}
	resizeUpper(rows: number): void {
		this.upperLimit = clampUpperRows(rows);
		this.localRevision++;
	}
	/** The rows the work area has now: the operator's number, or the even split of the last frame. */
	private currentUpperRows(): number {
		return this.upperLimit === "auto" ? autoWorkAreaRows(this.lastAvailable) : this.upperLimit;
	}
	growUpper(): void {
		this.resizeUpper(this.currentUpperRows() + 1);
	}
	shrinkUpper(): void {
		this.resizeUpper(this.currentUpperRows() - 1);
	}
	resizeInspector(fraction: number): void {
		this.inspectorFraction = Math.max(MIN_INSPECTOR_FRACTION, Math.min(MAX_INSPECTOR_FRACTION, fraction));
		this.localRevision++;
	}
	/** Pointer row on the horizontal divider: grow or shrink the work area, or collapse below two rows. */
	resizeUpperFromPointer(row: number): void {
		this.executionMaximized = false;
		const rows = row - this.upperTop;
		if (rows < 2) {
			this.collapsed = true;
			return;
		}
		this.collapsed = false;
		this.resizeUpper(rows);
	}
	/** Pointer column on the vertical split: the inspector's share of the work column. */
	resizeInspectorFromPointer(column: number): void {
		const width = this.workWidth > 0 ? this.workWidth : this.lastColumns;
		if (width <= 0) return;
		this.resizeInspector((column - this.workLeft) / width);
	}
	resizeConversation(fraction: number): void {
		this.conversationFraction = Math.max(MIN_CONVERSATION_FRACTION, Math.min(MAX_CONVERSATION_FRACTION, fraction));
		this.localRevision++;
	}
	/** Pointer column on the conversation/execution gutter. */
	resizeConversationFromPointer(column: number): void {
		if (this.lastColumns <= 0) return;
		this.resizeConversation(column / this.lastColumns);
	}
	paneTitleAction(column: number, row?: number): WorkbenchPaneTitleButton["action"] | undefined {
		if (row !== undefined) {
			if (this.inspectorPane.containsTitle(column, row)) return this.inspectorPane.titleAction(column);
			if (this.executionPane.containsTitle(column, row)) return this.executionPane.titleAction(column);
			if (this.graphPane.containsTitle(column, row)) return this.graphPane.titleAction(column);
			if (this.chatRosterPane.containsTitle(column, row)) return this.chatRosterPane.titleAction(column);
			return undefined;
		}
		return (
			this.inspectorPane.titleAction(column) ??
			this.executionPane.titleAction(column) ??
			this.graphPane.titleAction(column)
		);
	}
	inspectorHasTitleActions(): boolean {
		return this.inspectorPane.hasTitleActions();
	}
	executionHasTitleActions(): boolean {
		return this.executionPane.hasTitleActions();
	}
	private inspectorTitleButtons(): WorkbenchPaneTitleButton[] {
		return [{ action: "hideInspector", label: interfaceText().panes.hide }];
	}
	private executionTitleButtons(): WorkbenchPaneTitleButton[] {
		const text = interfaceText().panes;
		const buttons: WorkbenchPaneTitleButton[] = [];
		if (this.inspectorHidden && !this.executionMaximized) {
			buttons.push({ action: "showInspector", label: text.showPlan });
		}
		// One chip: the columns layout lives on its key and on the conversation header's Stacked chip.
		if (!this.columns) {
			buttons.push({ action: "maximize", label: this.executionMaximized ? text.restore : text.maximize });
		}
		return buttons;
	}
	/**
	 * The graph pane's title controls: a chevron that folds the pane, and one pill naming the current view
	 * that steps List → Diagram → Lanes on click (as alt+l does). Only the active view is drawn.
	 */
	private graphTitleButtons(): WorkbenchPaneTitleButton[] {
		const text = interfaceText().panes;
		// One fixed width for every view, so the pill never moves under the pointer as it steps.
		const label = (view: WorkbenchGraphView): string => text.graphView(view);
		const width = Math.max(...WORKBENCH_GRAPH_VIEWS.map((view) => visibleWidth(label(view))));
		const name = label(this.graphView);
		const cells = visibleWidth(name);
		const left = Math.floor((width - cells) / 2);
		const pill = `${" ".repeat(left)}${name}${" ".repeat(width - cells - left)}`;
		const buttons: WorkbenchPaneTitleButton[] = [{ action: "hideLeftPane", label: "▾", leading: true }];
		if (this.graphPane.isPinned() || this.graphPane.hasNewerProgress()) {
			buttons.push({ action: "followCurrent", label: text.followCurrent });
		}
		// The way back to the roster depends on the host offering one, not on this frame having composed it:
		// a frame on the graph skips composing the roster, and the chip must still be there to return to it.
		if (this.options.chatRoster !== undefined) {
			buttons.push({ action: "toggleLeftPaneMode", label: text.chats });
		}
		buttons.push({ action: "graphCycle", label: pill });
		return buttons;
	}
	headerAction(column: number): WorkbenchHeaderButtonAction | undefined {
		return this.headerButtons.find((button) => column >= button.start && column < button.end)?.action;
	}
	hitTest(column: number, row: number): WorkbenchHit {
		if (
			row >= this.conversationTop &&
			row < this.conversationTop + this.conversationHeight &&
			column >= this.conversationLeft &&
			column < this.conversationLeft + this.conversationWidth
		) {
			return "conversation";
		}
		if (this.graphPane.containsTitle(column, row) || this.chatRosterPane.containsTitle(column, row)) {
			return "graphTitle";
		}
		if (
			this.graphRuleColumn >= 0 &&
			row >= this.conversationTop - 1 &&
			row < this.conversationTop + this.conversationHeight &&
			Math.abs(column - this.graphRuleColumn) <= 1
		) {
			return "graphSplit";
		}
		if (this.graphPane.rowAt(column, row) !== undefined || this.chatRosterPane.rowAt(column, row) !== undefined) {
			return "graph";
		}
		if (
			row === this.conversationTop - 1 &&
			column >= this.conversationLeft - 1 &&
			(this.columnSplitStart < 0 || column < this.columnSplitStart)
		) {
			return "conversationHeader";
		}
		if (row === this.dividerRow) {
			return "divider";
		}
		if (
			this.columnSplitStart >= 0 &&
			row >= this.upperTop &&
			row < this.upperTop + this.upperHeight &&
			column >= this.columnSplitStart &&
			column < this.columnSplitEnd
		) {
			return "columnSplit";
		}
		if (
			this.splitStart >= 0 &&
			row >= this.upperTop &&
			row < this.upperTop + this.upperHeight &&
			column >= this.splitStart &&
			column < this.splitEnd
		) {
			// The gesture keeps the owner it hit, including when dragged back to its starting column.
			return this.workLeft === 0 && this.graphRuleColumn >= 0 ? "graphSplit" : "split";
		}
		if (this.inspectorPane.containsTitle(column, row)) return "inspectorTitle";
		if (this.executionPane.containsTitle(column, row)) return "executionTitle";
		if (row >= this.upperTop && row < this.upperTop + this.upperHeight) {
			return "upper";
		}
		return "other";
	}
	toConversationPoint(column: number, row: number): { row: number; column: number } {
		return {
			row: Math.max(0, Math.min(this.conversationHeight - 1, row - this.conversationTop)),
			column: Math.max(0, Math.min(this.conversationWidth, column - this.conversationLeft)),
		};
	}
	override get renderRevision(): number | undefined {
		return readWorkbenchRenderRevision(this.revTracker, {
			options: this.options,
			localRevision: this.localRevision,
			conversationRevision: this.conversation.frameRevision,
			children: this.children,
			execution: this.execution,
			sectionBodies: this.sections.map((section) => section.body),
			transcriptKey: this.transcriptKey,
			selectionFrozen: this.viewportSelection.isFrozen(),
			dynamicGraphOrRoster:
				this.graphPane.motionUntil !== undefined ||
				this.displayedShell !== undefined ||
				this.graphSource !== undefined ||
				this.options.chatRoster !== undefined,
		});
	}
	override invalidate(): void {
		super.invalidate();
		this.localRevision++;
		this.statusLineCache.invalidate();
		this.conversationRowCache.invalidate();
		this.inspectorPane.invalidate();
		this.executionPane.invalidate();
		this.chatRosterPane.invalidate();
		this.graphPane.invalidate();
		this.frameExecutionLines.clear();
		this.conversation.invalidate();
		this.options.onInvalidateCachedConversations?.();
		this.execution?.invalidate();
		for (const section of this.sections) if (!Array.isArray(section.body)) section.body.invalidate();
	}
	/** The work's name; the application and location are on the terminal title and the status line. */
	private headline(columns: number): string[] {
		const fallback = this.options.title?.() ?? "";
		const title = this.headlineState.title?.trim() || (fallback === this.options.brand ? "" : fallback.trim());
		if (!title) return [];
		return [surfaceRow(` ${labelRow(title, "", Math.max(0, columns - 2))} `, columns)];
	}
	private conversationHeader(columns: number, originX = 0): string {
		const text = interfaceText().panes;
		const header = this.options.conversationHeader?.();
		const buttons: WorkbenchPaneTitleButton<WorkbenchHeaderButtonAction>[] = [];
		const reading = !this.conversation.following;
		if (reading) buttons.push({ action: "latest", label: text.latest, selected: true });
		if ((this.leftPaneHidden || this.graphHidden) && !this.leftPaneKind) {
			const opens = this.leftPaneToOpen(this.zoneWidth);
			if (opens)
				buttons.push({ action: "showLeftPane", label: opens === "chats" ? text.showChats : text.showGraph });
		}
		if (this.leftPaneKind !== "chats" && header?.switchLabel)
			buttons.push({ action: "switchChat", label: header.switchLabel });
		const open = this.transcriptKey?.();
		if (open || (open === "" && this.mouseMode)) {
			const name = interfaceText().conversation.transcriptTitle;
			buttons.push({ action: "transcript", label: open ? `${name} ${open}` : name });
		}
		if (this.columns) buttons.push({ action: "layout", label: text.stacked });
		const state = this.options.history?.loading ? text.loadingHistory : reading ? text.reading : "";
		const key = reading ? primaryKeyText("app.conversation.latest") : "";
		return composePaneTitle(
			Math.max(0, columns - 2),
			originX,
			header?.title || text.conversation,
			key ? `${state} · ${key}` : state,
			state,
			buttons,
			this.mouseMode,
			this.headerButtons,
		);
	}
	/** What a collapsed work area holds: its section titles, and Execution only when it has evidence. Empty when it holds nothing. */
	private collapsedSummary(columns: number): string {
		const text = interfaceText().panes;
		const blocks = [
			...this.sections.map((section) => {
				const title = text.sections[section.id];
				return section.meta ? `${title} ${section.meta}` : title;
			}),
			this.hasExecutionEvidence(columns) ? text.execution : "",
		].filter(Boolean);
		if (!blocks.length) return "";
		const toggle = keyText("app.execution.toggle");
		return [`▸ ${blocks.join(" · ")}`, toggle && `${toggle} ${text.expand}`].filter(Boolean).join(" · ");
	}
	/** Expanded: a drag handle and nothing else; the editor's placeholder and `?` carry the keys. Collapsed: the summary, or a bare rule when there is nothing to name. */
	private divider(columns: number, expanded: boolean, junctions: readonly WorkbenchDividerJunction[]): string {
		return renderWorkbenchDivider(
			columns,
			expanded,
			expanded ? "↕" : this.collapsedSummary(columns),
			junctions,
			this.mouseMode,
		);
	}
	private statusLine(columns: number): string {
		const options = this.options;
		return this.statusLineCache.render(
			{
				branch: options.branch?.(),
				pullRequest: options.pullRequest?.(),
				model: options.model?.(),
				contextView: options.contextView?.(),
				quota: options.quotaWindows?.(),
				cacheHitPercent: options.cacheHitPercent?.(),
				cacheRemainingMs: options.cacheRemainingMs?.(),
				mouseMode: this.mouseMode,
			},
			columns,
		);
	}
	private inspectorContent(width: number): {
		title: string;
		meta: string;
		lines: string[];
		workerTargets: (OrchestrationPanelWorkerTarget | undefined)[];
	} {
		const text = interfaceText().panes;
		const lines: string[] = [];
		const workerTargets: (OrchestrationPanelWorkerTarget | undefined)[] = [];
		const append = (section: WorkbenchSection | undefined, placeholder: string): void => {
			const start = lines.length;
			const body = section
				? Array.isArray(section.body)
					? section.body
					: section.body.render(width)
				: [`  ${theme.fg("dim", placeholder)}`];
			lines.push(...body);
			for (const [row, target] of section?.workerTargets ?? []) {
				if (row >= 0 && row < body.length) workerTargets[start + row] = { ...target };
			}
		};
		const label = (section: WorkbenchSection): string => text.sections[section.id];
		const plan = this.sections.find((section) => section.id === "plan");
		const team = this.sections.find((section) => section.id === "orchestration");
		const others = this.sections.filter((section) => section !== plan && section !== team);
		// A plan with nothing in it is not a panel: the team heads the inspector instead of a row saying there is nothing.
		if ((!plan || plan.empty) && team) {
			append(team, text.noAgents);
			for (const section of others) {
				lines.push("", labelRow(label(section), section.meta ?? "", width));
				append(section, "");
			}
			return { title: label(team), meta: team.meta ?? "", lines, workerTargets };
		}
		append(plan, text.noOpenSteps);
		if (team || !this.graphShown) {
			lines.push("", labelRow(text.sections.orchestration, team?.meta ?? "", width));
			append(team, text.noAgents);
		}
		for (const section of others) {
			lines.push("", labelRow(label(section), section.meta ?? "", width));
			append(section, "");
		}
		return { title: text.sections.plan, meta: plan?.meta ?? "", lines, workerTargets };
	}
	/** The plan and team beside the evidence: shown when there is work or standing members to list, unless the operator hid them or Execution is maximized. */
	private showsInspector(): boolean {
		return (
			!this.inspectorHidden &&
			!this.executionMaximized &&
			this.sections.some((section) => !section.quiet || section.standing)
		);
	}
	private renderSourceLines(source: Component | undefined, kind: "shell" | "exec", width: number): string[] {
		if (!source) return [];
		const clamped = Math.max(1, width);
		const key = `${kind}:${clamped}`;
		const cached = this.frameExecutionLines.get(key);
		if (cached) return cached;
		const lines = source.render(clamped);
		this.frameExecutionLines.set(key, lines);
		return lines;
	}
	/** A user shell on show, or a command or file effect that renders rows: what Execution would draw. */
	private hasExecutionEvidence(columns: number): boolean {
		const shell = lastUserShell(this.options.conversation);
		if (shell && shell !== this.dismissedShell) return true;
		if (!this.execution) return false;
		if (this.execution.hasContent) return this.execution.hasContent();
		return this.renderSourceLines(this.execution, "exec", columns - 2).length > 0;
	}
	/** The last `!` command in the Root transcript, resolved once per conversation revision. */
	private userShell(): BashExecutionComponent | undefined {
		return lastUserShell(this.options.conversation);
	}
	/** Neither a command or file effect nor a plan to show: the work area takes no rows and has no divider. */
	private workAreaIsEmpty(columns: number): boolean {
		return !this.showsInspector() && !this.hasExecutionEvidence(columns);
	}
	private renderUpper(columns: number, height: number, top: number, originX = 0): string[] {
		this.secondaryUpperHeader = -1;
		const executionTitle = interfaceText().panes.execution;
		this.inspectorPane.hide();
		this.executionPane.hide();
		this.inspectorWorkerTargets = [];
		this.executionWorkerTargets = [];
		this.splitStart = -1;
		this.splitEnd = -1;
		const shell = this.userShell();
		const visibleShell = shell && shell !== this.dismissedShell ? shell : undefined;
		if (visibleShell !== this.displayedShell) this.executionPane.reset();
		this.displayedShell = visibleShell;
		const executionSource = visibleShell ? visibleShell.getWorkbenchPreview() : this.execution;
		const sourceKind = visibleShell ? "shell" : "exec";
		const executionLines = (width: number): string[] => this.renderSourceLines(executionSource, sourceKind, width);
		const executionMeta = visibleShell ? "" : (this.execution?.meta ?? "");
		const follow = Boolean(executionSource);
		const drawExec = (lines: string[], x: number, w: number, h: number, autoFollow: boolean) =>
			this.executionPane.render(
				executionTitle,
				executionMeta,
				lines,
				x,
				top,
				w,
				h,
				autoFollow,
				this.executionTitleButtons(),
				this.mouseMode,
			);
		const drawInsp = (w: number, y: number, h: number, iw = Math.max(1, w - 2)) => {
			const i = this.inspectorContent(iw);
			this.inspectorWorkerTargets = i.workerTargets;
			return this.inspectorPane.render(
				i.title,
				i.meta,
				i.lines,
				originX,
				y,
				w,
				h,
				false,
				this.inspectorTitleButtons(),
				this.mouseMode,
			);
		};
		if (!this.showsInspector())
			return drawExec(executionLines(Math.max(1, columns - 2)), originX, columns, height, follow);
		if (!visibleShell && (!this.execution || this.execution.hasContent?.() === false))
			return drawInsp(columns, top, height);
		if (columns >= SIDE_BY_SIDE_MIN_COLUMNS) {
			const alignedWidth = originX === 0 ? this.resolvedGraphWidth(columns) : 0;
			const leftWidth = alignedWidth || Math.max(MIN_INSPECTOR_WIDTH, Math.floor(columns * this.inspectorFraction));
			const rightX = leftWidth + 2;
			const rightWidth = columns - rightX;
			const rightLines = executionLines(rightWidth - 2);
			if (rightLines.length === 0) return drawInsp(columns, top, height);
			this.splitStart = originX + Math.max(0, leftWidth - 1);
			this.splitEnd = originX + Math.min(columns, rightX + 1);
			const left = drawInsp(leftWidth, top, height, leftWidth - 2);
			const right = drawExec(rightLines, originX + rightX, rightWidth, height, follow);
			// One-column rule between the panes, on every row including the titles; then one space.
			this.paneRuleColumn = originX + leftWidth;
			return joinPaneRows(left, right, true);
		}
		const width = Math.max(1, columns - 2);
		const lines = executionLines(width);
		if (lines.length === 0) return drawInsp(columns, top, height);
		if (height < 5) {
			const i = this.inspectorContent(width);
			// Too short for two surfaces: evidence leads and the inspector follows inside the same viewport.
			this.executionWorkerTargets.length = lines.length + 2;
			this.executionWorkerTargets.push(...i.workerTargets);
			return drawExec([...lines, "", labelRow(i.title, i.meta, width), ...i.lines], originX, columns, height, false);
		}
		const executionHeight = Math.ceil((height - 1) / 2);
		this.secondaryUpperHeader = executionHeight + 1;
		return [
			...drawExec(lines, originX, columns, executionHeight, follow),
			" ".repeat(columns),
			...drawInsp(columns, top + executionHeight + 1, height - 1 - executionHeight, width),
		];
	}
	/**
	 * The graph's width inside a conversation zone, or 0 when it folds: hidden, no source, a zone too
	 * narrow for side-by-side, or one that cannot give the graph its minimum beside a readable chat.
	 * A fold never writes the setting; the operator's fraction returns with the width.
	 */
	resolvedGraphWidth(zoneWidth: number): number {
		const mode = this.effectiveLeftPaneMode(zoneWidth);
		if (!mode) return 0;
		const minWidth = mode === "chats" ? MIN_CHAT_ROSTER_WIDTH : MIN_GRAPH_WIDTH;
		return Math.max(
			minWidth,
			Math.min(zoneWidth - 2 - MIN_CHAT_WIDTH, Math.floor(zoneWidth * (this.graphFraction + Number.EPSILON))),
		);
	}
	/** This frame's roster, composed on first use so a frame that draws no roster never asks the host for one. */
	private chatRosterForFrame(): WorkbenchChatRosterSnapshot | undefined {
		if (!this.frameChatRosterComposed) {
			this.frameChatRosterComposed = true;
			this.frameChatRoster = this.options.chatRoster?.();
		}
		return this.frameChatRoster;
	}
	/**
	 * The one fit rule of the left pane: the operator's mode first, then the other, each only when it has
	 * something to draw and fits beside a readable chat at `zoneWidth`. A mode that cannot fit falls back to
	 * the one that can, so a shown pane never draws empty while the other side would fit.
	 */
	private resolveLeftPaneMode(
		zoneWidth: number,
		hasGraph: () => boolean,
		hasChats: () => boolean,
	): WorkbenchLeftPaneMode | undefined {
		const order: readonly WorkbenchLeftPaneMode[] =
			this.leftPaneMode === "graph" ? ["graph", "chats"] : ["chats", "graph"];
		return order.find(
			(mode) => zoneWidth >= leftPaneZoneMinimum(mode) && (mode === "graph" ? hasGraph() : hasChats()),
		);
	}
	/**
	 * Whether the roster offers the way to the graph: only where the graph fits. A graph the operator hid composes no
	 * model this frame, so its source stands in, and the chip shows it again.
	 */
	private graphChipReachable(): boolean {
		return (
			this.zoneWidth >= leftPaneZoneMinimum("graph") &&
			(this.frameGraphModel !== undefined || (this.graphHidden && this.graphSource !== undefined))
		);
	}
	/** What the left pane draws now at `zoneWidth`: the Decision graph or the Chats & Teams roster, or nothing. */
	private effectiveLeftPaneMode(zoneWidth: number): WorkbenchLeftPaneMode | undefined {
		if (this.leftPaneHidden) return undefined;
		return this.resolveLeftPaneMode(
			zoneWidth,
			() => !this.graphHidden && this.frameGraphModel !== undefined,
			() => {
				const roster = this.chatRosterForFrame();
				if (!roster) return false;
				return (
					!this.options.autoFoldEmptyChats ||
					this.chatRosterShownExplicitly ||
					roster.bots.length > 0 ||
					roster.teams.length > 0 ||
					roster.lanes.length > 0
				);
			},
		);
	}
	/** What showing the left pane would draw at `zoneWidth`, whatever hides it now. */
	private leftPaneToOpen(zoneWidth: number): WorkbenchLeftPaneMode | undefined {
		const hasGraph = () => this.graphSource !== undefined;
		const hasChats = () => this.options.chatRoster !== undefined;
		return (
			this.resolveLeftPaneMode(zoneWidth, () => !this.graphHidden && hasGraph(), hasChats) ??
			this.resolveLeftPaneMode(zoneWidth, hasGraph, () => false)
		);
	}
	/** The left pane's mode: the Decision graph or the Chats & Teams roster. */
	get leftSidebarMode(): WorkbenchLeftPaneMode {
		return this.leftPaneMode;
	}
	/** Switch the left pane to the side it is not drawing; choosing the graph shows it again if the operator hid it. */
	toggleLeftPaneMode(): void {
		const next = (this.leftPaneKind ?? this.leftPaneMode) === "chats" ? "graph" : "chats";
		this.leftPaneMode = next;
		if (next === "graph") this.graphHidden = false;
		else this.chatRosterShownExplicitly = true;
		this.leftPaneHidden = false;
		this.invalidate();
	}
	private conversationRows(width: number, originX: number, height: number): string[] {
		const inner = Math.max(1, width - 2);
		this.conversationLeft = originX + 1;
		this.conversationWidth = inner;
		const raw = this.conversation.render(inner, height);
		const body = this.conversationRowCache.fit(raw, inner, width, height, this.conversation.frameRevision);
		return [paneHeaderRow(this.conversationHeader(width, originX), width), ...body];
	}
	/**
	 * The conversation zone: its header row and `height` rows below it. With the graph shown, the
	 * Decision graph pane takes the left of every row (its title beside the conversation header) and
	 * the one-column rule between them runs from the header down; folded, the zone is the chat alone
	 * and its rows are exactly what they were before the graph existed.
	 */
	private renderZone(originX: number, zoneWidth: number, top: number, height: number): string[] {
		this.zoneLeft = originX;
		this.zoneWidth = zoneWidth;
		this.conversationTop = top + 1;
		this.conversationHeight = height;
		const mode = this.effectiveLeftPaneMode(zoneWidth);
		const graphWidth = this.resolvedGraphWidth(zoneWidth);
		const model = mode === "graph" ? this.frameGraphModel : undefined;
		this.graphClock?.(model?.hasRunningClock === true);
		if (!mode) {
			this.leftPaneKind = undefined;
			this.graphAnimator?.settled();
			this.graphPane.hide();
			this.chatRosterPane.hide();
			this.chatTargetsByRow = [];
			return this.conversationRows(zoneWidth, originX, height);
		}
		const rightX = graphWidth + 2;
		const rightWidth = Math.max(1, zoneWidth - rightX);
		this.graphRuleColumn = originX + graphWidth;
		this.leftPaneKind = mode;
		let left: string[];
		if (model) {
			this.chatRosterPane.hide();
			this.chatTargetsByRow = [];
			left = this.graphPane.draw(
				model,
				this.graphView,
				originX,
				top,
				graphWidth,
				height + 1,
				this.graphTitleButtons(),
				this.graphAnimator?.enabled ?? false,
				this.mouseMode,
				Date.now(),
			);
			const motionUntil = this.graphPane.motionUntil;
			if (motionUntil === undefined) this.graphAnimator?.settled();
			else this.graphAnimator?.request(motionUntil);
		} else {
			this.graphAnimator?.settled();
			this.graphPane.hide();
			const roster = this.chatRosterForFrame();
			if (roster) {
				const drawn = drawChatRosterPane({
					pane: this.chatRosterPane,
					roster,
					originX,
					top,
					width: graphWidth,
					height: height + 1,
					graphReachable: this.graphChipReachable(),
					graphView: this.graphView,
					mouseMode: this.mouseMode,
				});
				this.chatTargetsByRow = drawn.targets;
				left = drawn.lines;
			} else {
				this.chatRosterPane.hide();
				this.chatTargetsByRow = [];
				left = [paneHeaderRow("", graphWidth), ...Array<string>(height).fill(surfaceRow("", graphWidth))];
			}
		}
		const right = this.conversationRows(rightWidth, originX + rightX, height);
		return joinPaneRows(left, right, false);
	}
	private renderColumns(columns: number, leftWidth: number, available: number, top: number): string[] {
		const rightX = leftWidth + 2;
		const rightWidth = Math.max(1, columns - rightX);
		this.workLeft = rightX;
		this.workWidth = rightWidth;
		this.columnSplitStart = Math.max(0, leftWidth - 1);
		this.columnSplitEnd = Math.min(columns, rightX + 1);
		this.upperTop = top;
		this.upperHeight = available;
		this.dividerRow = -1;
		const left = this.renderZone(0, leftWidth, top, Math.max(0, available - 1));
		const right = this.renderUpper(rightWidth, available, top, rightX);
		return joinPaneRows(left, right, true, false, this.secondaryUpperHeader);
	}
	override render(width: number): string[] {
		const columns = Math.max(1, width);
		this.lastFrameLines = this.renderFrame(columns);
		this.viewportSelection.reconcile((column, row) => this.paneBoundsAt(column, row));
		return this.viewportSelection.highlight(this.lastFrameLines, columns, getSelectionStyle());
	}
	private renderFrame(columns: number): string[] {
		// Publish composition changes; mounted children retain their focus/lifecycle owners.
		this.inspectorPane.hide();
		this.executionPane.hide();
		this.graphPane.hide();
		this.chatRosterPane.hide();
		this.dividerRow = this.splitStart = this.splitEnd = -1;
		this.columnSplitStart = this.columnSplitEnd = -1;
		this.paneRuleColumn = this.graphRuleColumn = -1;
		this.leftPaneKind = undefined;
		this.frameGraphModel = undefined;
		this.frameChatRoster = undefined;
		this.frameChatRosterComposed = false;
		this.frameExecutionLines.clear();
		this.headerButtons = [];
		this.lastColumns = columns;
		const inner = Math.max(1, columns - 2);
		const total = Math.max(1, this.options.viewportRows());
		let editor = this.options.editor.render(inner);
		const compact = columns < 4 || editor.length >= total - 5;
		if (compact) editor = compactEditorRows(this.options.editor, columns, total);
		const width = compact ? columns : inner;
		const head = compact ? [] : this.headline(columns);
		const split = this.columns && columns >= SIDE_BY_SIDE_MIN_COLUMNS && !this.collapsed;
		const leftWidth = split
			? Math.max(30, Math.min(Math.floor(columns * this.conversationFraction), columns - MIN_INSPECTOR_WIDTH - 4))
			: columns;
		const empty = compact || this.workAreaIsEmpty(split ? columns - leftWidth - 2 : columns);
		const sideBySide = split && !empty;
		const stacked = !empty && !sideBySide;
		const zoneHeaders = 1 + Number(stacked);
		const fixedRows = compact ? 0 : head.length + 1 + zoneHeaders;
		const remaining = Math.max(0, total - editor.length - fixedRows);
		const status = this.operatorStatus ?? (compact ? this.options.nativeStatus : undefined);
		const above = remaining ? (status?.render(width).slice(0, remaining) ?? []) : [];
		// Optional widgets yield to the conversation and an expanded work pane's title and first row.
		const minBodyRows = MIN_CONVERSATION_ROWS + (stacked && !this.collapsed ? 2 : 0);
		const dockBudget = remaining - (compact ? 0 : minBodyRows);
		// Pending shell output precedes optional widgets. Keep the newest rows of each component.
		for (const component of this.options.dock) {
			const room = dockBudget - above.length;
			if (room <= 0) break;
			above.push(...component.render(width).slice(-room));
		}
		if (compact) {
			this.graphSource?.(false);
			this.graphClock?.(false);
			this.graphAnimator?.settled();
			this.conversationTop = this.conversationHeight = this.conversationWidth = this.upperTop = this.upperHeight = 0;
			return [...Array<string>(remaining - above.length).fill(""), ...above, ...editor].map((line, i) =>
				fitRow(line, columns, i >= remaining),
			);
		}
		const below = (dockBudget > above.length ? (this.options.dockBelow ?? []) : [])
			.flatMap((component) => component.render(inner))
			.slice(0, Math.max(0, dockBudget - above.length));
		const dockRows = [
			...renderDockSurfaceRows(above, editor, below, inner, columns),
			surfaceRow(this.statusLine(columns), columns),
		];
		const available = total - head.length - dockRows.length;
		const hasDockSeparator = available > zoneHeaders + minBodyRows;
		const zoneAvailable = available - Number(hasDockSeparator);
		this.lastAvailable = zoneAvailable;
		this.workLeft = 0;
		this.workWidth = columns;
		const zoneWidth = sideBySide ? leftWidth : columns;
		const graphFits = zoneWidth >= leftPaneZoneMinimum("graph");
		const model = this.graphSource?.(graphFits && !this.leftPaneHidden && !this.graphHidden);
		if (model && graphHasContent(model)) this.frameGraphModel = model;
		let main: string[];
		if (sideBySide) {
			main = this.renderColumns(columns, zoneWidth, zoneAvailable, head.length);
		} else if (empty) {
			this.upperTop = head.length;
			this.upperHeight = 0;
			main = this.renderZone(0, columns, head.length, Math.max(0, zoneAvailable - 1));
		} else {
			const upperRows = workAreaRows(zoneAvailable, this.geometry());
			const upper = upperRows >= 2 ? this.renderUpper(columns, upperRows, head.length) : [];
			this.upperTop = head.length;
			this.upperHeight = upper.length;
			this.dividerRow = head.length + upper.length;
			const zone = this.renderZone(0, columns, this.dividerRow + 1, Math.max(0, zoneAvailable - upper.length - 2));
			const divider = this.divider(
				columns,
				upper.length > 0,
				dividerJunctions(this.paneRuleColumn, this.graphRuleColumn),
			);
			main = [...upper, divider, ...zone];
		}
		if (hasDockSeparator) {
			const joins = sideBySide ? [this.graphRuleColumn, zoneWidth, this.paneRuleColumn] : this.graphRuleColumn;
			main.push(dockSeparator(columns, joins));
		}
		return [...head, ...main, ...dockRows];
	}
}
