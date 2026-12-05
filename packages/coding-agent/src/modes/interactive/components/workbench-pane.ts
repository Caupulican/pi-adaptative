import { fitToWidth, sanitizeTerminalLine, truncateToWidth, visibleWidth } from "@caupulican/pi-tui";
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

export interface WorkbenchPaneTitleButton {
	action: WorkbenchPaneTitleAction;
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

/** Cells between a pane's meta text and its first title chip. */
const CHIP_GAP = 2;

export function titleChip(label: string, selected = false, interactive = true): string {
	if (selected) return theme.bold(theme.fg("accent", ` ${label} `));
	return theme.fg(interactive ? "accent" : "muted", ` ${label} `);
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

function sameVisibleLines(
	cached: readonly string[],
	lines: readonly string[],
	height: number,
	pinnedCount: number,
	offset: number,
): boolean {
	if (cached.length !== height) return false;
	for (let row = 0; row < height; row++) {
		const index = row < pinnedCount ? row : offset + row;
		if (cached[row] !== (lines[index] ?? "")) return false;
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
	private titleActions: { action: WorkbenchPaneTitleAction; start: number; end: number }[] = [];
	private frameCache?: PaneFrameCache;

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
		this.pinned = false;
		this.boundary = undefined;
		this.followedRow = undefined;
		this.followedKey = undefined;
		this.newerProgress = false;
		this.followByKey = false;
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
		this.boundary = undefined;
		this.titleActions = [];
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

	/** Index into the whole content array under a pointer (pinned rows included), or undefined outside the content rectangle. */
	rowAt(column: number, row: number): number | undefined {
		if (column < this.x || column >= this.x + this.width || row < this.y || row >= this.y + this.height) {
			return undefined;
		}
		const relative = row - this.y;
		return relative < this.pinnedCount ? relative : this.offset + relative;
	}

	scrollAt(column: number, row: number, delta: number): boolean {
		return this.rowAt(column, row) === undefined ? false : this.scrollBy(delta);
	}

	/** Scroll without a pointer: the keyboard path for a terminal that keeps its mouse. */
	scrollBy(delta: number): boolean {
		if (this.viewport <= 0 || delta === 0) return false;
		const step = Math.sign(delta) * Math.min(Math.abs(delta), this.viewport);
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
		this.titleActions = [];
		this.followByKey = typeof follow === "object";
		const end = this.viewport > 0 ? Math.max(0, this.count - this.viewport) : 0;
		let target = Math.min(this.offset, end);
		if (typeof follow === "object") {
			const keyChanged = follow.key !== undefined && follow.key !== this.followedKey;
			const rowChanged = follow.row !== this.followedRow;
			if (keyChanged) this.followedKey = follow.key;
			if (rowChanged) this.followedRow = follow.row;
			if (!this.pinned && (keyChanged || rowChanged)) {
				target = follow.row - this.pinnedCount - Math.floor(this.viewport * 0.55);
				this.newerProgress = false;
			} else if (this.pinned && (keyChanged || rowChanged || follow.newerProgress === true)) {
				this.newerProgress = true;
			}
		} else if (follow && !this.pinned) {
			target = end;
			this.newerProgress = false;
		}
		this.offset = Math.max(0, Math.min(end, target));
		if (!this.pinned) this.newerProgress = false;

		const surfaceBg = theme.getBgAnsi("workbenchSurface");
		const headerBg = theme.hasBg("codeBlockBg") ? theme.getBgAnsi("codeBlockBg") : surfaceBg;
		const fgSignature = `${theme.fg("text", "t")}${theme.fg("accent", "a")}${theme.fg("muted", "m")}${theme.bold("b")}`;
		const panesText = interfaceText().panes;
		const newRowsText = this.newerProgress ? panesText.newRows : "";
		const boundaryText =
			this.boundary === "top" ? panesText.boundaryTop : this.boundary === "end" ? panesText.boundaryEnd : "";
		const cached = this.frameCache;
		if (
			cached &&
			cached.title === title &&
			cached.meta === meta &&
			cached.lineCount === lines.length &&
			cached.x === x &&
			cached.y === y &&
			cached.width === width &&
			cached.height === height &&
			cached.offset === this.offset &&
			cached.pinnedCount === this.pinnedCount &&
			cached.newerProgress === this.newerProgress &&
			cached.interactive === interactive &&
			cached.surfaceBg === surfaceBg &&
			cached.headerBg === headerBg &&
			cached.fgSignature === fgSignature &&
			cached.newRowsText === newRowsText &&
			cached.boundary === this.boundary &&
			cached.boundaryText === boundaryText &&
			samePaneActions(cached.actions, actions) &&
			sameVisibleLines(cached.visibleLines, lines, this.height, this.pinnedCount, this.offset)
		) {
			this.titleActions = cached.titleActions.map((button) => ({ ...button }));
			return cached.rows;
		}

		const range =
			this.count > this.viewport && this.viewport > 0
				? `${this.pinnedCount + this.offset + 1}-${this.pinnedCount + Math.min(this.count, this.offset + this.viewport)}/${lines.length} ↕`
				: "";
		const combinedMeta = [meta, range, boundaryText, newRowsText].filter(Boolean).join(" · ");
		const leading = actions.find((action) => action.leading);
		// The chevron and the space after it; the title follows.
		const leadingWidth = leading ? visibleWidth(leading.label) + 1 : 0;
		const trailing = actions.filter((action) => !action.leading);
		const actionRowWidth = (row: readonly WorkbenchPaneTitleButton[]): number => {
			const widths = row.map((action) => visibleWidth(action.label) + 2);
			return widths.reduce((sum, actionWidth) => sum + actionWidth, 0) + Math.max(0, row.length - 1) * 2;
		};
		let fittedActions = trailing;
		if (
			fittedActions.some((action) => action.action === "followCurrent") &&
			leadingWidth + visibleWidth(title) + 1 + actionRowWidth(fittedActions) > this.width
		) {
			fittedActions = fittedActions.filter((action) => action.action !== "followCurrent");
		}
		const actionWidths = fittedActions.map((action) => visibleWidth(action.label) + 2);
		const actionTotal = actionRowWidth(fittedActions);
		const lead = leading ? `${theme.fg(interactive ? "accent" : "muted", leading.label)} ` : "";
		if (leading) this.titleActions.push({ action: leading.action, start: x + 1, end: x + 1 + leadingWidth });
		let heading: string;
		if (fittedActions.length && leadingWidth + visibleWidth(title) + 1 + actionTotal <= this.width) {
			const titleWidth = this.width - actionTotal - leadingWidth;
			const parts: string[] = [];
			let column = x + 1 + leadingWidth + titleWidth;
			fittedActions.forEach((action, index) => {
				this.titleActions.push({ action: action.action, start: column, end: column + actionWidths[index]! });
				parts.push(titleChip(action.label, action.selected ?? false, interactive));
				column += actionWidths[index]! + 2;
			});
			heading = ` ${lead}${labelRow(title, combinedMeta, titleWidth - CHIP_GAP)}${" ".repeat(CHIP_GAP)}${parts.join("  ")} `;
		} else {
			heading = ` ${lead}${labelRow(title, combinedMeta, this.width - leadingWidth)} `;
		}
		const rows: string[] = [paneHeaderRow(heading, width)];
		const visibleLines: string[] = new Array(this.height);
		for (let row = 0; row < this.height; row++) {
			const line = lines[row < this.pinnedCount ? row : this.offset + row] ?? "";
			visibleLines[row] = line;
			rows.push(surfaceRow(` ${fitRow(line, this.width)} `, width));
		}
		this.frameCache = {
			title,
			meta,
			lineCount: lines.length,
			x,
			y,
			width,
			height,
			offset: this.offset,
			pinnedCount: this.pinnedCount,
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
