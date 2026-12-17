import {
	Box,
	type Component,
	Container,
	componentTerminalRows,
	isMouseSequence,
	parseMouseSequence,
	type TerminalMouseEvent,
	type TerminalRows,
	visibleWidth,
} from "@caupulican/pi-tui";
import type { KeybindingsManager } from "../../../core/keybindings.ts";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { primaryKeyText } from "../../../presentation/keybinding-hints.ts";
import { getSelectionStyle, theme } from "../../../presentation/theme-model.ts";
import { stripAnsi } from "../../../utils/ansi.ts";
import type { HistoryViewport } from "../workbench-history-pager.ts";
import { ActionTranscriptComponent, expandedActionRevision } from "./action-transcript.ts";
import type { ConversationHistoryNavigation } from "./conversation-window.ts";
import { ViewportSelection, wheelScrollDelta } from "./viewport-selection.ts";
import { metaRow, paneHeaderRow, surfaceRow } from "./workbench-pane.ts";

export interface TranscriptHistoryNavigation extends ConversationHistoryNavigation {
	segments(): readonly Container[];
	top(): void;
	dispose(): void;
}

export interface TranscriptPagerOptions {
	source: Component;
	viewportRows: () => number;
	keybindings: KeybindingsManager;
	copy: (text: string) => Promise<void>;
	requestRender: () => void;
	history?: (viewport: HistoryViewport) => TranscriptHistoryNavigation | undefined;
	onClose: () => void;
}

/** Aggregate revisions move during render. The conversation frame also skips aggregate Box revisions. */
export function transcriptRowRevision(
	component: Component,
	boxes: "aggregate" | "explicit" = "aggregate",
): number | undefined {
	if (component instanceof Container || (boxes === "explicit" && component instanceof Box)) {
		const prototype = Object.getPrototypeOf(component);
		if (
			prototype === Container.prototype ||
			prototype === Box.prototype ||
			!Object.hasOwn(prototype, "renderRevision")
		)
			return undefined;
	}
	return component.renderRevision;
}

function anchorText(line: string): string {
	return stripAnsi(line)
		.replace(/[\s\u2500-\u257f]+/gu, " ")
		.trim();
}

/** On resize, look near the previous row for the text the reader saw before wrapping changed. */
export function reflowAnchorRow(rows: TerminalRows, oldRow: number, oldLine: string): number {
	const fallback = Math.max(0, Math.min(oldRow, rows.length - 1));
	const text = anchorText(oldLine);
	if (!/[\p{L}\p{N}]/u.test(text)) return fallback;
	let partial: number | undefined;
	// A lazy tool result can span thousands of rows. Never materialize it to relocate one line.
	for (let distance = 0; distance <= 64; distance++) {
		for (const row of distance === 0 ? [fallback] : [fallback - distance, fallback + distance]) {
			if (row < 0 || row >= rows.length) continue;
			const candidate = anchorText(rows.at(row) ?? "");
			if (candidate === text) return row;
			if (
				partial === undefined &&
				Math.min(candidate.length, text.length) >= 6 &&
				(candidate.includes(text.slice(0, 16)) || text.startsWith(candidate))
			)
				partial = row;
		}
	}
	return partial ?? fallback;
}

interface MeasuredChild {
	child: Component;
	root?: Component;
	start: number;
	rows: TerminalRows;
}

function pagerFooter(width: number, bindings: KeybindingsManager): string {
	const words = interfaceText().conversation.pagerFooter;
	const key = (action: Parameters<KeybindingsManager["getKeys"]>[0]) =>
		primaryKeyText(action, bindings, { capitalize: true });
	const hint = (keys: string, label: string) =>
		keys ? theme.fg("accent", keys) + theme.fg("muted", ` ${label}`) : "";
	const close = key("app.transcript.close");
	const bottom = key("app.transcript.bottom");
	const primary = (exit: string, latest: string) =>
		[hint(close, exit), hint(bottom, latest)].filter(Boolean).join("  ");
	let line = primary(words.close, words.latest);
	if (visibleWidth(line) > width) line = primary("×", "↓");
	if (visibleWidth(line) > width) line = [close, bottom].filter(Boolean).join(" ");
	const pair = (a: string, b: string) => [a, b].filter(Boolean).join("/");
	for (const action of [
		hint(pair(key("app.transcript.scrollUp"), key("app.transcript.scrollDown")), words.scroll),
		hint(pair(key("app.transcript.pageUp"), key("app.transcript.pageDown")), words.page),
		hint(key("app.transcript.top"), words.top),
	]) {
		if (action && visibleWidth(line) + visibleWidth(action) + 3 <= width) line += `  ${action}`;
	}
	return paneHeaderRow(visibleWidth(line) < width ? ` ${line}` : line, width);
}

/** A live transcript viewport that stops following output as soon as the user scrolls away. */
export class TranscriptPager implements Component, HistoryViewport {
	private readonly options: TranscriptPagerOptions;
	private readonly history?: TranscriptHistoryNavigation;
	private readonly selection = new ViewportSelection();
	private content: string[] = [];
	private selecting = false;
	private copyStatus?: "success" | "error";
	private active = true;
	private scrollTop = 0;
	private followTail = true;
	private lastPageRows = 1;
	private lastMaxScroll = 0;
	private width = 1;
	/** Where a non-tail viewport starts: a child identity plus a row inside it, so a prepended prefix never moves it. */
	private anchor?: { child: Component; row: number; line: string };
	private layout: MeasuredChild[] = [];
	private childCache = new WeakMap<Component, { width: number; revision: number; rows: TerminalRows }>();

	constructor(options: TranscriptPagerOptions) {
		this.options = options;
		this.history = options.history?.(this);
	}

	get focused(): boolean {
		return this.active;
	}

	set focused(value: boolean) {
		this.active = value;
		if (!value) {
			this.clearSelection();
			this.history?.cancel();
		}
	}

	dispose(): void {
		this.active = false;
		this.clearSelection();
		this.history?.dispose();
	}

	get pageHeight(): number {
		return this.lastPageRows;
	}

	get following(): boolean {
		return this.followTail && !this.selection.frame;
	}

	pageRows(segment: Container, limit: number): number {
		if (limit <= 0) return 0;
		let count = 0;
		this.visitRows(segment, this.width, (_child, rows) => {
			count += rows.length;
			return count >= limit;
		});
		return Math.min(count, limit);
	}

	*retainedComponents(container: Container): IterableIterator<Component> {
		if (this.following || container !== this.options.source) return;
		for (const { child, root, start, rows } of this.layout) {
			if (!root) continue;
			const visible = start < this.scrollTop + this.lastPageRows && start + rows.length > this.scrollTop;
			if (visible || child === this.anchor?.child) yield root;
		}
	}

	render(width: number): string[] {
		width = Math.max(1, width);
		const height = Math.max(1, this.options.viewportRows());
		const contentRows = Math.max(1, height - 2);
		if (this.width !== width || this.lastPageRows !== contentRows) this.clearSelection();
		if (!this.selection.frame) {
			this.lastPageRows = contentRows;
			const total = this.measure(width);
			if (this.active && this.followTail && total < contentRows) this.history?.move(-1, 0);
			this.content = [];
			for (const { start, rows } of this.layout) {
				if (start >= this.scrollTop + contentRows) break;
				for (
					let index = Math.max(0, this.scrollTop - start);
					index < rows.length && this.content.length < contentRows;
					index++
				) {
					this.content.push(surfaceRow(rows.at(index) ?? "", width));
				}
			}
			while (this.content.length < contentRows) this.content.push(surfaceRow("", width));
		}
		const content = this.selection.highlight(this.content, width, getSelectionStyle());
		if (height === 1) return content;
		const footer = pagerFooter(width, this.options.keybindings);
		if (height === 2) return [...content, footer];
		const { conversation: text, panes } = interfaceText();
		let status = this.followTail ? theme.fg("success", text.liveTail) : theme.fg("accent", panes.reading);
		if (this.history?.loading) status = theme.fg("accent", panes.loadingHistory);
		if (this.copyStatus === "error") status = theme.fg("error", text.pagerCopyFailed);
		if (this.copyStatus === "success") status = theme.fg("success", panes.executionPane.copySelection);
		const title = theme.bold(theme.fg("text", ` ${text.transcriptTitle}`));
		return [paneHeaderRow(metaRow(title, `${status} `, width), width), ...content, footer];
	}

	handleInput(data: string): void {
		if (!this.active) return;
		if (isMouseSequence(data)) {
			const mouse = parseMouseSequence(data);
			if (mouse) this.handleMouse(mouse);
			return;
		}
		const { keybindings } = this.options;
		if (keybindings.matches(data, "app.transcript.close")) {
			this.options.onClose();
			return;
		}
		if (keybindings.matches(data, "app.transcript.top")) {
			this.clearSelection();
			this.followTail = false;
			this.scrollTop = 0;
			this.captureAnchor();
			this.history?.top();
			return;
		}
		if (keybindings.matches(data, "app.transcript.bottom")) {
			this.follow();
			return;
		}
		if (keybindings.matches(data, "app.transcript.scrollUp")) {
			this.scrollBy(-1);
			return;
		}
		if (keybindings.matches(data, "app.transcript.scrollDown")) {
			this.scrollBy(1);
			return;
		}
		if (keybindings.matches(data, "app.transcript.pageUp")) {
			this.scrollBy(-this.lastPageRows);
			return;
		}
		if (keybindings.matches(data, "app.transcript.pageDown")) {
			this.scrollBy(this.lastPageRows);
		}
	}

	invalidate(): void {
		this.childCache = new WeakMap();
	}

	clearSelection(): void {
		this.selecting = false;
		this.selection.clear();
		this.copyStatus = undefined;
	}

	private handleMouse(mouse: TerminalMouseEvent): void {
		if (mouse.action === "scroll") {
			this.scrollBy(wheelScrollDelta(mouse.button));
			return;
		}
		if (mouse.button !== "left") return;
		const point = { row: mouse.row - (this.options.viewportRows() >= 3 ? 1 : 0), column: mouse.column };
		if (mouse.action === "down") {
			this.clearSelection();
			if (point.row < 0 || point.row >= this.content.length) return;
			this.history?.cancel();
			this.selecting = true;
			this.selection.select(point, true, this.content, this.width);
			return;
		}
		if (!this.selecting) return;
		this.selection.select(point, false, this.content, this.width);
		if (mouse.action !== "up") return;
		this.selecting = false;
		const text = this.selection.selectionText();
		if (!text) {
			this.clearSelection();
			return;
		}
		this.followTail = false;
		this.captureAnchor();
		void this.copySelection(text);
	}

	private async copySelection(text: string): Promise<void> {
		const frame = this.selection.frame;
		let result: "success" | "error";
		try {
			await this.options.copy(text);
			result = "success";
		} catch {
			result = "error";
		}
		if (this.selection.frame !== frame) return;
		this.copyStatus = result;
		this.options.requestRender();
	}

	private childRows<T extends Component>(
		child: T,
		width: number,
		revisionOf: (component: T) => number | undefined = transcriptRowRevision,
	): TerminalRows {
		const revision = revisionOf(child);
		const cached = this.childCache.get(child);
		if (revision !== undefined && cached?.width === width && cached.revision === revision) return cached.rows;
		const rows = componentTerminalRows(child, width);
		if (revision !== undefined && revisionOf(child) === revision) {
			this.childCache.set(child, { width, revision, rows });
		} else {
			this.childCache.delete(child);
		}
		return rows;
	}

	/** The saved-page counter and the live frame project exactly the same entries. */
	private visitRows(
		child: Component,
		width: number,
		append: (entry: Component, rows: TerminalRows, root?: Component) => boolean,
		root?: Component,
	): boolean {
		if (child instanceof Container && child.render === Container.prototype.render && !("renderRows" in child)) {
			for (const entry of child.children) {
				if (this.visitRows(entry, width, append, root ?? entry)) return true;
			}
		} else if (
			child instanceof ActionTranscriptComponent &&
			child.render === ActionTranscriptComponent.prototype.render &&
			child.expanded
		) {
			// A sibling tool can still be growing above the action being read.
			for (const action of child.actionComponents()) {
				if (append(action, this.childRows(action, width, expandedActionRevision), root)) return true;
			}
		} else {
			return append(child, this.childRows(child, width), root);
		}
		return false;
	}

	private measure(width: number): number {
		const layout: MeasuredChild[] = [];
		let start = 0;
		const anchor = this.anchor;
		this.anchor = undefined;
		const append = (child: Component, rows: TerminalRows, root?: Component) => {
			if (!rows.length) return false;
			layout.push({ child, root, start, rows });
			if (child === anchor?.child && !this.anchor) {
				anchor.row =
					this.width === width
						? Math.min(anchor.row, rows.length - 1)
						: reflowAnchorRow(rows, anchor.row, anchor.line);
				this.scrollTop = start + anchor.row;
				this.anchor = anchor;
			}
			start += rows.length;
			return false;
		};
		for (const segment of this.history?.segments() ?? [this.options.source]) this.visitRows(segment, width, append);
		this.layout = layout;
		this.width = width;
		this.lastMaxScroll = Math.max(0, start - this.lastPageRows);
		if (!this.followTail && !this.anchor) {
			this.scrollTop = Math.min(this.scrollTop, this.lastMaxScroll);
			this.captureAnchor();
		}
		if (
			this.active &&
			!this.followTail &&
			this.anchor &&
			start - this.scrollTop < this.lastPageRows &&
			this.history?.fillNewer()
		) {
			// The current page ends here, but the transcript continues. Hold the anchor until those rows arrive.
			this.lastMaxScroll = Math.max(this.lastMaxScroll, this.scrollTop);
		}
		this.scrollTop = this.followTail ? this.lastMaxScroll : Math.min(this.scrollTop, this.lastMaxScroll);
		return start;
	}

	/** Scroll input belongs to the last painted frame, even if live output has since invalidated its cache. */
	private captureAnchor(): void {
		const entry = this.layout.findLast(({ start }) => start <= this.scrollTop);
		if (!entry) {
			this.anchor = undefined;
			return;
		}
		const row = this.scrollTop - entry.start;
		this.anchor = { child: entry.child, row, line: entry.rows.at(row) ?? "" };
	}

	private follow(): void {
		this.clearSelection();
		this.history?.follow();
		this.followTail = true;
		this.anchor = undefined;
		this.scrollTop = this.lastMaxScroll;
	}

	/** A newly mounted page changes the offsets before the pending scroll can continue. */
	scroll(delta: number): void {
		if (!this.active || this.selection.frame) return;
		const hadAnchor = this.anchor !== undefined;
		this.measure(this.width);
		// A live source with no visible rows enters the first saved page from its newest end.
		if (delta < 0 && !hadAnchor && this.layout.length) {
			this.scrollTop = this.lastMaxScroll;
			this.captureAnchor();
			return;
		}
		if (delta) this.scrollBy(delta);
	}

	private scrollBy(delta: number): void {
		this.clearSelection();
		this.history?.scrolling(delta);
		if (this.followTail && delta > 0) return;
		this.followTail = false;
		const next = this.scrollTop + delta;
		this.scrollTop = Math.max(0, Math.min(this.lastMaxScroll, next));
		this.captureAnchor();
		if (next < 0) this.history?.move(-1, next);
		else if (delta < 0 && next < this.lastPageRows) this.history?.prepareOlder();
		else if (delta > 0 && next >= this.lastMaxScroll && !this.history?.move(1, next - this.lastMaxScroll))
			this.follow();
	}
}
