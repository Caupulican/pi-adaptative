import {
	type Component,
	type Container,
	CURSOR_MARKER,
	fitToWidth,
	type RenderRevision,
	sanitizeTerminalLine,
	truncateToWidth,
	visibleWidth,
} from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { theme } from "../../../presentation/theme-model.ts";
import type { ViewportSelectionBounds } from "./viewport-selection.ts";
/** Pointer targets in a rendered workbench frame. */
export type WorkbenchHit =
	| "conversation"
	| "conversationHeader"
	| "divider"
	| "split"
	| "columnSplit"
	| "graph"
	| "graphTitle"
	| "graphSplit"
	| "inspectorTitle"
	| "executionTitle"
	| "upper"
	| "other";
/** One-cell left gutter; rows that already fit skip the grapheme scan (the width lookup is cached per string). */
export function gutter(line: string, inner: number, preserveCursorMarker = false): string {
	const safe = line
		? sanitizeTerminalLine(line, preserveCursorMarker ? { preserveCursorMarker: true } : undefined)
		: "";
	return safe
		? ` ${visibleWidth(safe) <= inner ? safe : truncateToWidth(safe, inner, "", false, preserveCursorMarker)}`
		: "";
}
/** Where a vertical rule meets the divider: the glyph is composed into the rule run, never typed. */
export interface WorkbenchDividerJunction {
	readonly column: number;
	readonly glyph: "┴" | "┬" | "┼";
}
/** Where the pane rule above ends (┴) and the graph rule below starts (┬); both at one column is ┼. */
export function dividerJunctions(above: number, below: number): WorkbenchDividerJunction[] {
	if (above >= 0 && above === below) return [{ column: above, glyph: "┼" }];
	return [
		...(above >= 0 ? [{ column: above, glyph: "┴" as const }] : []),
		...(below >= 0 ? [{ column: below, glyph: "┬" as const }] : []),
	];
}
const FULL_RESET = "\x1b[0m";
const BG_RESET = "\x1b[49m";
/**
 * Pad or clip one row to exactly `width` cells. Rows that already fit skip the grapheme scan, which
 * is the per-frame hot path: the width lookup is cached per string, the scan is not.
 */
export function fitRow(content: string, width: number, preserveCursorMarker = false): string {
	return fitToWidth(content, width, true, preserveCursorMarker);
}
function toneFittedRow(background: Parameters<typeof theme.getBgAnsi>[0], fitted: string, width: number): string {
	if (width <= 0) return "";
	const tone = theme.getBgAnsi(background);
	let result = fitted;
	if (result.includes(FULL_RESET)) result = result.split(FULL_RESET).join(FULL_RESET + tone);
	if (result.includes(BG_RESET)) result = result.split(BG_RESET).join(BG_RESET + tone);
	return `${tone}${result}${BG_RESET}`;
}
/** Paint a themed background under one row. Inner resets re-open it; rows never exceed `width`. */
export function toneRow(background: Parameters<typeof theme.getBgAnsi>[0], content: string, width: number): string {
	if (width <= 0) return "";
	return toneFittedRow(background, fitRow(content, width), width);
}
/** One-cell left gutter fitted to `width` cells in a single width lookup. */
export function gutterFitRow(line: string, inner: number, width: number, preserveCursorMarker = false): string {
	if (!line) return width > 0 ? " ".repeat(width) : "";
	const safe = sanitizeTerminalLine(line, preserveCursorMarker ? { preserveCursorMarker: true } : undefined);
	if (!safe) return width > 0 ? " ".repeat(width) : "";
	if (width <= 1 || inner < 1) return fitRow(gutter(safe, inner, preserveCursorMarker), width, preserveCursorMarker);
	const lineWidth = visibleWidth(safe);
	if (lineWidth <= inner) {
		const row = ` ${safe}`;
		return 1 + lineWidth > width
			? fitRow(row, width, preserveCursorMarker)
			: `${row}${" ".repeat(width - 1 - lineWidth)}`;
	}
	if (1 + inner > width) return fitRow(gutter(safe, inner, preserveCursorMarker), width, preserveCursorMarker);
	const clipped = truncateToWidth(safe, inner, "", true, preserveCursorMarker);
	return ` ${clipped}${" ".repeat(width - 1 - inner)}`;
}
/** Paint the pane surface under a gutter-fitted row. */
export function surfaceGutteredRow(line: string, inner: number, width: number, preserveCursorMarker = false): string {
	return toneFittedRow("workbenchSurface", gutterFitRow(line, inner, width, preserveCursorMarker), width);
}
/** Render the dock bands with trusted cursor-marker preservation reserved strictly for the focused editor rows. */
export function renderDockSurfaceRows(
	before: readonly string[],
	editor: readonly string[],
	after: readonly string[],
	inner: number,
	width: number,
): string[] {
	return [
		...before.map((line) => surfaceGutteredRow(line, inner, width)),
		...editor.map((line) => surfaceGutteredRow(line, inner, width, true)),
		...after.map((line) => surfaceGutteredRow(line, inner, width)),
	];
}
/** Only the mounted picker knows which choice will receive Enter or Delete. Other dialogs follow the cursor. */
export function compactEditorRows(editor: Container, width: number, height: number): string[] {
	const mounted = editor.children.length === 1 ? editor.children[0] : undefined;
	const lines = mounted?.renderInViewport?.(width, height) ?? editor.render(width);
	if (lines.length <= height) return lines;
	const cursor = lines.findLastIndex((line) => line.includes(CURSOR_MARKER));
	const bottom = lines.length - height;
	const start = cursor < 0 ? bottom : Math.min(bottom, Math.max(0, cursor - Math.floor(height / 2)));
	return lines.slice(start, start + height);
}
/** Paint the pane surface under one row. */
export function surfaceRow(content: string, width: number): string {
	return toneRow("workbenchSurface", content, width);
}
/** Paint the subtle tonal header band under one pane title row. */
export function paneHeaderRow(content: string, width: number): string {
	return toneRow(theme.hasBg("codeBlockBg") ? "codeBlockBg" : "workbenchSurface", content, width);
}
/**
 * Pre-toned left content, pre-toned right content, exactly `width` cells; the right yields first.
 * `leftWidth` may be supplied by callers that already know it, since measuring is the per-frame cost.
 */
export function metaRow(left: string, right: string, width: number, leftWidth?: number): string {
	if (width <= 0) return "";
	const safeLeft = sanitizeTerminalLine(left);
	const safeRight = right ? sanitizeTerminalLine(right) : "";
	const measuredLeftWidth = safeLeft === left && leftWidth !== undefined ? leftWidth : visibleWidth(safeLeft);
	const rightWidth = visibleWidth(safeRight);
	if (safeRight && measuredLeftWidth + 2 + rightWidth <= width) {
		return `${safeLeft}${" ".repeat(width - measuredLeftWidth - rightWidth)}${safeRight}`;
	}
	return truncateToWidth(safeLeft, width, "…", true);
}
/** Bold title on the left, muted meta right-aligned, exactly `width` cells. Meta yields before the title. */
export function labelRow(title: string, meta: string, width: number): string {
	return metaRow(theme.bold(theme.fg("text", title)), theme.fg("muted", meta), width, visibleWidth(title));
}
export type WorkbenchPaneTitleAction =
	| "showInspector"
	| "hideInspector"
	| "maximize"
	| "layout"
	| "graphCycle"
	| "hideLeftPane"
	| "followCurrent"
	| "toggleLeftPaneMode"
	| "switchChat";
export interface WorkbenchPaneTitleButton<Action extends string = WorkbenchPaneTitleAction> {
	action: Action;
	label: string;
	/** A two-state choice (List | Diagram) marks the active one; plain chips leave it unset. */
	selected?: boolean;
	/** A chevron at the start of the title that folds the pane; drawn bare, the title follows it. */
	leading?: boolean;
}
/**
 * `true` follows the newest rows until the operator scrolls away. `{ row, key }` centres that row
 * when the row or key changes and otherwise leaves the operator's scroll alone. Wheel and page pin
 * a `{ row, key }` viewport even on the last page, so a later focusKey change cannot yank it.
 */
export type WorkbenchPaneFollow = boolean | { row: number; key?: string; newerProgress?: boolean };
/** An entry's half-open range in the most recent layout, with its stable identity across updates. */
export interface WorkbenchPaneEntry {
	readonly key: object;
	readonly start: number;
	readonly end: number;
	/** The first row is the call bar and the last row is a decorative box edge. */
	readonly boxed: boolean;
}
export interface WorkbenchPaneSource extends Component {
	readonly cycle?: object;
	readonly meta?: string;
	readonly entries?: () => readonly WorkbenchPaneEntry[] | undefined;
	readonly hasContent?: () => boolean;
	readonly renderRevision?: number;
}
/** 1-entry cache for gutter-fitted conversation body rows keyed by width, height, and frame revision. */
export class ConversationRowsCache {
	private cached?: { inner: number; width: number; height: number; revision: number; body: string[] };
	invalidate(): void {
		this.cached = undefined;
	}
	fit(lines: readonly string[], inner: number, width: number, height: number, revision: number): string[] {
		const cached = this.cached;
		if (
			cached &&
			cached.inner === inner &&
			cached.width === width &&
			cached.height === height &&
			cached.revision === revision
		) {
			return cached.body;
		}
		const body = lines.map((line) => gutterFitRow(line, inner, width));
		while (body.length < height) body.push(" ".repeat(width));
		this.cached = { inner, width, height, revision, body };
		return body;
	}
}
/** Expanded: a drag handle and nothing else. Collapsed: the summary, or a bare rule when empty. */
export function renderWorkbenchDivider(
	columns: number,
	expanded: boolean,
	summary: string,
	junctions: readonly WorkbenchDividerJunction[],
	mouseMode: boolean,
): string {
	const label = summary ? truncateToWidth(` ${summary} `, Math.max(0, columns - 2), "…") : "";
	const labelWidth = visibleWidth(label);
	const center = Math.max(1, Math.floor((columns - labelWidth) / 2));
	const fits = (start: number) =>
		start >= 0 &&
		start + labelWidth <= columns &&
		junctions.every(({ column }) => column < start || column >= start + labelWidth);
	const starts = [center, ...junctions.flatMap(({ column }) => [column + 1, column - labelWidth])];
	const left = starts.filter(fits).sort((a, b) => Math.abs(a - center) - Math.abs(b - center))[0] ?? center;
	const right = Math.max(0, columns - labelWidth - left);
	const paint = (start: number, length: number): string => {
		const cells = Array.from({ length }, () => "─");
		for (const junction of junctions) {
			const index = junction.column - start;
			if (index >= 0 && index < length) cells[index] = junction.glyph;
		}
		return theme.fg("borderMuted", cells.join(""));
	};
	const labelTone = expanded && !mouseMode ? "dim" : "muted";
	return truncateToWidth(paint(0, left) + theme.fg(labelTone, label) + paint(left + labelWidth, right), columns, "");
}
/** Computes a sound render revision for WorkbenchComponent, or undefined when any input is unversioned/animating. */
export function readWorkbenchRenderRevision(
	tracker: RenderRevision,
	parts: {
		options: {
			viewportRows: () => number;
			conversation: Component;
			activeConversation?: () => Component;
			title?: () => string;
			branch?: () => string | null;
			pullRequest?: () => { number: number; state: string; url: string } | undefined;
			model?: () => { name: string; thinking?: string; fast?: boolean } | undefined;
			conversationHeader?: () => { title: string; switchLabel?: string };
			history?: { readonly loading?: boolean };
			contextView?: () =>
				| { usedTokens?: number | null; usedPercent?: number | null; phase?: string; cycles?: number }
				| undefined;
			quotaWindows?: () => unknown;
		};
		localRevision: number;
		conversationRevision: number;
		children: readonly Component[];
		execution?: WorkbenchPaneSource;
		sectionBodies: readonly (Component | string[])[];
		transcriptKey?: () => string;
		selectionFrozen: boolean;
		dynamicGraphOrRoster: boolean;
	},
): number | undefined {
	if (parts.dynamicGraphOrRoster) return undefined;
	const o = parts.options;
	const pr = o.pullRequest?.();
	const m = o.model?.();
	const h = o.conversationHeader?.();
	const cv = o.contextView?.();
	const keys: unknown[] = [
		o.viewportRows(),
		parts.localRevision,
		parts.conversationRevision,
		o.title?.(),
		o.branch?.(),
		pr?.number,
		pr?.state,
		pr?.url,
		m?.name,
		m?.thinking,
		m?.fast,
		h?.title,
		h?.switchLabel,
		o.history?.loading,
		parts.transcriptKey?.(),
		cv?.usedTokens,
		cv?.usedPercent,
		cv?.phase,
		cv?.cycles,
		o.quotaWindows?.(),
		parts.selectionFrozen,
	];
	for (const child of parts.children) {
		const rev = child.renderRevision;
		if (rev === undefined) return undefined;
		keys.push(child, rev);
	}
	const activeConversation = o.activeConversation?.();
	if (activeConversation && activeConversation !== o.conversation) {
		const rev = activeConversation.renderRevision;
		if (rev === undefined) return undefined;
		keys.push(activeConversation, rev);
	}
	if (parts.execution) {
		const rev = parts.execution.renderRevision;
		if (rev === undefined) return undefined;
		keys.push(parts.execution, rev);
	}
	for (const body of parts.sectionBodies) {
		if (Array.isArray(body)) {
			keys.push(body);
		} else {
			const rev = body.renderRevision;
			if (rev === undefined) return undefined;
			keys.push(body, rev);
		}
	}
	return tracker.read(keys);
}
/** Cells between a pane's meta text and its first title chip. */
const CHIP_GAP = 2;
function titleChip(label: string, selected = false, interactive = true): string {
	if (selected) return theme.bold(theme.fg("accent", ` ${label} `));
	return theme.fg(interactive ? "accent" : "muted", ` ${label} `);
}
/** Admit whole actions in priority order. Paint and pointer targets share the same measured cells. */
export function composePaneTitle<Action extends string>(
	width: number,
	x: number,
	title: string,
	meta: string,
	fallbackMeta: string,
	actions: readonly WorkbenchPaneTitleButton<Action>[],
	interactive: boolean,
	targets: { action: Action; start: number; end: number }[],
): string {
	const name = sanitizeTerminalLine(title);
	const titleWidth = visibleWidth(name);
	const leading = actions.find((action) => action.leading);
	let lead = "";
	if (leading && visibleWidth(leading.label) + 1 <= width) {
		lead = `${theme.fg(interactive ? "accent" : "muted", leading.label)} `;
		targets.push({ action: leading.action, start: x + 1, end: x + 1 + visibleWidth(lead) });
	}
	let room = width - visibleWidth(lead);
	const chips: { action: Action; text: string; cells: number }[] = [];
	for (const button of actions) {
		if (button.leading) continue;
		const text = titleChip(sanitizeTerminalLine(button.label), button.selected, interactive);
		const cells = visibleWidth(text);
		const recovery = button.action === "latest" || button.action === "followCurrent";
		const minimum = recovery ? 0 : Math.min(titleWidth, 16);
		if (room < minimum + cells + CHIP_GAP) continue;
		room -= cells + CHIP_GAP;
		chips.push({ action: button.action, text, cells });
	}
	const fits = titleWidth + 2 + visibleWidth(meta) <= room;
	const label = labelRow(name, fits ? meta : fallbackMeta, room);
	let column = x + 1 + visibleWidth(lead) + room;
	let heading = ` ${lead}${label}`;
	for (const chip of chips) {
		column += CHIP_GAP;
		targets.push({ action: chip.action, start: column, end: column + chip.cells });
		heading += " ".repeat(CHIP_GAP) + chip.text;
		column += chip.cells;
	}
	return `${heading} `;
}
/** Two cells at a pane boundary. Each cell continues the background of its adjoining pane. */
export function paneJoinRule(surfaceRight: boolean, surfaceLeft = true, header = false): string {
	const paint = header ? paneHeaderRow : surfaceRow;
	const rule = theme.fg("borderMuted", "│");
	if (surfaceLeft && surfaceRight) return paint(`${rule} `, 2);
	return (surfaceLeft ? paint(rule, 1) : rule) + (surfaceRight ? paint(" ", 1) : " ");
}
/** Join two rectangular panes, continuing the header band through both cells of their seam. */
export function joinPaneRows(
	left: string[],
	right: string[],
	surfaceRight: boolean,
	surfaceLeft = true,
	rightHeader = -1,
): string[] {
	const header = paneJoinRule(true, true, true);
	const body = paneJoinRule(surfaceRight, surfaceLeft);
	const secondary = rightHeader > 0 ? paneJoinRule(true, surfaceLeft, true) : body;
	return left.map((line, row) => line + (row === 0 ? header : row === rightHeader ? secondary : body) + right[row]);
}
/** Dock rule with a junction for every visible vertical divider that reaches it. */
export function dockSeparator(columns: number, sidebarRuleColumn: number | readonly number[] = -1): string {
	if (columns <= 0) return "";
	const cells = Array<string>(columns).fill("─");
	for (const column of typeof sidebarRuleColumn === "number" ? [sidebarRuleColumn] : sidebarRuleColumn) {
		if (column >= 0 && column < columns) cells[column] = "┴";
	}
	return theme.fg("borderMuted", cells.join(""));
}
interface PaneFrameCache {
	title: string;
	meta: string;
	lineCount: number;
	x: number;
	y: number;
	width: number;
	height: number;
	offset: number;
	pinnedCount: number;
	stickyBar?: number;
	newerProgress: boolean;
	interactive: boolean;
	surfaceBg: string;
	headerBg: string;
	fgSignature: string;
	newRowsText: string;
	boundary: "top" | "end" | undefined;
	boundaryText: string;
	actions: readonly WorkbenchPaneTitleButton[];
	visibleLines: readonly string[];
	titleActions: readonly { action: WorkbenchPaneTitleAction; start: number; end: number }[];
	rows: string[];
}
function samePaneActions(a: readonly WorkbenchPaneTitleButton[], b: readonly WorkbenchPaneTitleButton[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const left = a[i]!;
		const right = b[i]!;
		if (
			left.action !== right.action ||
			left.label !== right.label ||
			Boolean(left.selected) !== Boolean(right.selected) ||
			Boolean(left.leading) !== Boolean(right.leading)
		) {
			return false;
		}
	}
	return true;
}
/** Small current-evidence viewport on a surface tone. It owns scroll position, not task/history state. */
export class WorkbenchPane {
	private offset = 0;
	/** Scrollable rows: the content after the pinned header. `offset` indexes into them. */
	private count = 0;
	/** Header rows drawn first on every frame; they never scroll. */
	private pinnedCount = 0;
	/** Content rows left for the scrollable part once the pinned rows are drawn. */
	private viewport = 0;
	private x = 0;
	private y = 0;
	private width = 0;
	private height = 0;
	/** The operator scrolled away from the newest rows; a following pane stops following. */
	private pinned = false;
	/** The row a `{ row }` follow last centred; the pane re-anchors only when it changes. */
	private followedRow?: number;
	/** Semantic focus last followed; a new key re-anchors even when the row number is unchanged. */
	private followedKey?: string;
	/** Pinned viewport has newer progress off-screen. */
	private newerProgress = false;
	/** Last render used `{ row, key }` follow; wheel/page then pin even at the last page. */
	private followByKey = false;
	private boundary?: "top" | "end";
	private previousEntries?: readonly WorkbenchPaneEntry[];
	private readonly entries?: WorkbenchPaneSource["entries"];
	private stickyBar?: number;
	private titleActions: { action: WorkbenchPaneTitleAction; start: number; end: number }[] = [];
	private frameCache?: PaneFrameCache;
	/** Kept across cache invalidation until a replacement frame is drawn. */
	private paintedSource?: Pick<PaneFrameCache, "offset" | "pinnedCount" | "stickyBar">;
	constructor(entries?: WorkbenchPaneSource["entries"]) {
		this.entries = entries;
	}
	/**
	 * Resume following. The followed row and key are forgotten so the next `{ row, key }` render sees
	 * a change and re-centres on the current row instead of leaving the operator's scroll in place.
	 */
	unpin(): void {
		this.pinned = false;
		this.newerProgress = false;
		this.boundary = undefined;
		this.followedRow = undefined;
		this.followedKey = undefined;
	}
	isPinned(): boolean {
		return this.pinned;
	}
	hasNewerProgress(): boolean {
		return this.newerProgress;
	}
	reset(): void {
		this.offset = 0;
		this.unpin();
		this.followByKey = false;
		this.previousEntries = undefined;
		this.stickyBar = undefined;
		this.invalidate();
		this.hide();
	}
	/** Clear the cached frame so the next render rebuilds all rows. */
	invalidate(): void {
		this.frameCache = undefined;
	}
	hide(): void {
		this.width = 0;
		this.height = 0;
		this.pinnedCount = 0;
		this.viewport = 0;
		this.titleActions = [];
		this.paintedSource = undefined;
	}
	selectionBoundsAt(column: number, row: number): ViewportSelectionBounds | undefined {
		if (this.rowAt(column, row) === undefined) return undefined;
		return { pane: this, left: this.x, right: this.x + this.width, top: this.y, bottom: this.y + this.height - 1 };
	}
	containsTitle(column: number, row: number): boolean {
		return this.height > 0 && row === this.y - 1 && column >= this.x - 1 && column < this.x + this.width + 1;
	}
	titleAction(column: number): WorkbenchPaneTitleAction | undefined {
		return this.titleActions.find((button) => column >= button.start && column < button.end)?.action;
	}
	hasTitleActions(): boolean {
		return this.titleActions.length > 0;
	}
	/** A pointer column relative to the content's left edge (the pane's gutter is not content). */
	contentColumn(column: number): number {
		return column - this.x;
	}
	/** Content index under a pointer; `painted` holds the displayed row through scrolls awaiting a repaint. */
	rowAt(column: number, row: number, painted = false): number | undefined {
		if (column < this.x || column >= this.x + this.width || row < this.y || row >= this.y + this.height) {
			return undefined;
		}
		if (painted && !this.paintedSource) return undefined;
		return this.sourceRow(row - this.y, painted ? this.paintedSource : undefined);
	}
	private sourceRow(relative: number, frame?: Pick<PaneFrameCache, "offset" | "pinnedCount" | "stickyBar">): number {
		const offset = frame ? frame.offset : this.offset;
		const pinnedCount = frame ? frame.pinnedCount : this.pinnedCount;
		const stickyBar = frame ? frame.stickyBar : this.stickyBar;
		if (relative === 0 && stickyBar !== undefined) return stickyBar;
		return relative < pinnedCount ? relative : offset + relative;
	}
	private sameVisibleLines(cached: readonly string[], lines: readonly string[]): boolean {
		if (cached.length !== this.height) return false;
		for (let row = 0; row < this.height; row++) {
			if (cached[row] !== (lines[this.sourceRow(row)] ?? "")) return false;
		}
		return true;
	}
	/** Anchor the top row inside its receipt even when older previews grow, fold or expire. */
	private readingOffset(entries: readonly WorkbenchPaneEntry[]): number {
		const previous = this.previousEntries;
		if (!previous || entries === previous) return this.offset;
		const anchor = previous.findLast((entry) => entry.start <= this.offset);
		if (!anchor) return this.offset;
		const current = entries.find((entry) => entry.key === anchor.key);
		if (!current) return 0;
		if (this.offset >= anchor.end) return current.end + (this.offset - anchor.end);
		return Math.min(current.start + this.offset - anchor.start, current.end - 1);
	}
	scrollAt(column: number, row: number, delta: number): boolean {
		return this.rowAt(column, row) === undefined ? false : this.scrollBy(delta);
	}
	/** Scroll without a pointer: the keyboard path for a terminal that keeps its mouse. */
	scrollBy(delta: number): boolean {
		if (this.viewport <= 0 || delta === 0) return false;
		// When following a long entry its bar takes one row. Keep that displaced row reachable.
		const limit = this.previousEntries?.at(-1)?.boxed ? Math.max(1, this.viewport - 1) : this.viewport;
		const step = Math.sign(delta) * Math.min(Math.abs(delta), limit);
		const end = Math.max(0, this.count - this.viewport);
		const nextOffset = Math.max(0, Math.min(end, this.offset + step));
		this.boundary =
			end > 0 && nextOffset === this.offset
				? delta < 0 && nextOffset === 0
					? "top"
					: delta > 0 && nextOffset === end
						? "end"
						: undefined
				: undefined;
		if (this.offset !== nextOffset) this.stickyBar = undefined;
		this.offset = nextOffset;
		// Tail-follow (`true`) unpins at the newest page so new rows keep landing in view.
		// `{ row, key }` follow pins on any operator scroll, including landing on the last page:
		// offset === end is not "resume auto-follow" when the followed node is not the tail.
		this.pinned = this.followByKey ? true : this.offset < end;
		return true;
	}
	/** One page is the content rows the pane shows; the direction is the sign. */
	pageBy(direction: number): boolean {
		return this.scrollBy(Math.sign(direction) * Math.max(1, this.viewport - 1));
	}
	/**
	 * One title row followed by `height - 1` content rows, all `width` cells wide with one-cell gutters.
	 * The visible row range joins the meta when content overflows; only content rows accept wheel input.
	 * A following pane keeps its newest rows visible until the operator scrolls up. The first `pinnedRows`
	 * lines are a header drawn on every frame; the rest scroll beneath it, and a pane too short for the
	 * header shows header rows only. `follow` rows and `rowAt` still index the whole `lines` array.
	 */
	render(
		title: string,
		meta: string,
		lines: string[],
		x: number,
		y: number,
		width: number,
		height: number,
		follow: WorkbenchPaneFollow = false,
		actions: readonly WorkbenchPaneTitleButton[] = [],
		interactive = true,
		pinnedRows = 0,
	): string[] {
		if (height <= 0 || width <= 0) {
			this.hide();
			return [];
		}
		this.x = x + 1;
		this.y = y + 1;
		this.width = Math.max(0, width - 2);
		this.height = Math.max(0, height - 1);
		this.pinnedCount = Math.min(Math.max(0, Math.floor(pinnedRows)), lines.length, this.height);
		this.viewport = this.height - this.pinnedCount;
		this.count = lines.length - this.pinnedCount;
		const entries = this.entries?.();
		const latest = entries?.at(-1);
		// In a one- or two-row viewport, spend the last row on output instead of the box edge.
		if (follow === true && latest?.boxed && latest.end === lines.length && this.viewport <= 2) this.count--;
		this.titleActions = [];
		this.followByKey = typeof follow === "object";
		const end = this.viewport > 0 ? Math.max(0, this.count - this.viewport) : 0;
		let target = entries && this.pinned ? this.readingOffset(entries) : this.offset;
		if (typeof follow === "object") {
			const keyChanged = follow.key !== undefined && follow.key !== this.followedKey;
			const rowChanged = follow.row !== this.followedRow;
			if (keyChanged) this.followedKey = follow.key;
			if (rowChanged) this.followedRow = follow.row;
			if (!this.pinned && (keyChanged || rowChanged)) {
				target = follow.row - this.pinnedCount - Math.floor(this.viewport * 0.55);
			} else if (this.pinned && (keyChanged || rowChanged || follow.newerProgress === true)) {
				this.newerProgress = true;
			}
		} else if (follow && !this.pinned) {
			target = end;
		}
		this.offset = Math.max(0, Math.min(end, target));
		// Keep the call bar with its output when the entry is taller than the viewport.
		// Leave room for output, and never cover a trailing problem summary.
		this.stickyBar =
			follow === true && !this.pinned && latest?.boxed && latest.start < this.offset && latest.end > this.offset + 2
				? latest.start
				: undefined;
		if (
			this.pinned &&
			latest &&
			entries !== this.previousEntries &&
			latest.start >= this.offset + this.height &&
			!this.previousEntries?.some((entry) => entry.key === latest.key)
		)
			this.newerProgress = true;
		this.previousEntries = entries;
		if (!end || (this.boundary === "top" && this.offset > 0) || (this.boundary === "end" && this.offset < end))
			this.boundary = undefined;
		if (!this.pinned || (entries && this.offset === end)) this.newerProgress = false;
		const surfaceBg = theme.getBgAnsi("workbenchSurface");
		const headerBg = theme.hasBg("codeBlockBg") ? theme.getBgAnsi("codeBlockBg") : surfaceBg;
		const fgSignature = `${theme.fg("text", "t")}${theme.fg("accent", "a")}${theme.fg("muted", "m")}${theme.bold("b")}`;
		const panesText = interfaceText().panes;
		const newRowsText = this.newerProgress ? panesText.newRows : "";
		const boundaryText =
			this.boundary === "top" ? panesText.boundaryTop : this.boundary === "end" ? panesText.boundaryEnd : "";
		this.paintedSource = { offset: this.offset, pinnedCount: this.pinnedCount, stickyBar: this.stickyBar };
		const cached = this.frameCache;
		if (
			cached &&
			cached.title === title &&
			cached.meta === meta &&
			cached.lineCount === this.count &&
			cached.x === x &&
			cached.y === y &&
			cached.width === width &&
			cached.height === height &&
			cached.offset === this.offset &&
			cached.pinnedCount === this.pinnedCount &&
			cached.stickyBar === this.stickyBar &&
			cached.newerProgress === this.newerProgress &&
			cached.interactive === interactive &&
			cached.surfaceBg === surfaceBg &&
			cached.headerBg === headerBg &&
			cached.fgSignature === fgSignature &&
			cached.newRowsText === newRowsText &&
			cached.boundary === this.boundary &&
			cached.boundaryText === boundaryText &&
			samePaneActions(cached.actions, actions) &&
			this.sameVisibleLines(cached.visibleLines, lines)
		) {
			this.titleActions = cached.titleActions.map((button) => ({ ...button }));
			return cached.rows;
		}
		const firstRow = this.pinnedCount + this.offset + (this.stickyBar === undefined ? 1 : 2);
		const lastRow = this.pinnedCount + Math.min(this.count, this.offset + this.viewport);
		const range =
			this.count > this.viewport && this.viewport > 0
				? `${firstRow}-${lastRow}/${this.count + this.pinnedCount} ↕`
				: "";
		const combinedMeta = [meta, range, boundaryText, newRowsText].filter(Boolean).join(" · ");
		const heading = composePaneTitle(
			this.width,
			x,
			title,
			combinedMeta,
			boundaryText || newRowsText || range,
			actions,
			interactive,
			this.titleActions,
		);
		const rows: string[] = [paneHeaderRow(heading, width)];
		const visibleLines: string[] = new Array(this.height);
		for (let row = 0; row < this.height; row++) {
			const line = lines[this.sourceRow(row)] ?? "";
			visibleLines[row] = line;
			rows.push(surfaceRow(` ${fitRow(line, this.width)} `, width));
		}
		this.frameCache = {
			title,
			meta,
			lineCount: this.count,
			x,
			y,
			width,
			height,
			offset: this.offset,
			pinnedCount: this.pinnedCount,
			stickyBar: this.stickyBar,
			newerProgress: this.newerProgress,
			interactive,
			surfaceBg,
			headerBg,
			fgSignature,
			newRowsText,
			boundary: this.boundary,
			boundaryText,
			actions: actions.map((action) => ({ ...action })),
			visibleLines,
			titleActions: this.titleActions.map((button) => ({ ...button })),
			rows,
		};
		return rows;
	}
}
