/** Cell-based selection and copy from a frozen terminal frame, optionally confined to one pane. */
import { type MouseButton, sliceByColumn, styleColumnRange, truncateToWidth, visibleWidth } from "@caupulican/pi-tui";
import { stripAnsi } from "../../../utils/ansi.ts";

/** Each wheel detent moves the same number of rows in the workbench and transcript. */
export function wheelScrollDelta(button: MouseButton): number {
	return button === "wheelUp" ? -3 : button === "wheelDown" ? 3 : 0;
}

export interface ViewportSelectionPoint {
	row: number;
	column: number;
}

export interface ViewportSelectionFrame {
	readonly frameLines: readonly string[];
	readonly frameWidth: number;
}

/** Cell columns are half-open. Top and bottom are both selectable rows. */
export interface ViewportSelectionBounds {
	left: number;
	right: number;
	top: number;
	bottom: number;
	readonly pane?: object;
}

export class ViewportSelection {
	private start?: ViewportSelectionPoint;
	private end?: ViewportSelectionPoint;
	private bounds?: ViewportSelectionBounds;
	private frozenWidth = 0;
	private frozenLines?: string[];
	private pendingPaint = false;
	private paintedPane?: { bounds: ViewportSelectionBounds; lines: readonly string[] };

	get frame(): readonly string[] | undefined {
		return this.frozenLines;
	}

	select(
		point: ViewportSelectionPoint,
		start: boolean,
		lines: readonly string[],
		width: number,
		bounds?: ViewportSelectionBounds,
	): void {
		if (start) {
			if (!bounds || !this.samePane(this.bounds, bounds)) this.frozenLines = [...lines];
			this.frozenWidth = width;
			this.bounds = bounds;
		}
		if (!this.frozenLines) return;
		const { left = 0, right = this.frozenWidth, top = 0, bottom = this.frozenLines.length - 1 } = this.bounds ?? {};
		this.end = {
			row: Math.max(top, Math.min(bottom, point.row)),
			column: Math.max(left, Math.min(right, point.column)),
		};
		if (start) this.start = this.end;
	}

	clear(): void {
		if (this.frozenLines) this.markPendingPaint();
		this.start = undefined;
		this.end = undefined;
		this.bounds = undefined;
		this.frozenLines = undefined;
	}

	private range(row: number): [number, number] | undefined {
		let start = this.start;
		let end = this.end;
		if (!start || !end) return undefined;
		if (start.row > end.row || (start.row === end.row && start.column > end.column)) [start, end] = [end, start];
		if (row < start.row || row > end.row) return undefined;
		return [
			row === start.row ? start.column : (this.bounds?.left ?? 0),
			row === end.row ? end.column : (this.bounds?.right ?? this.frozenWidth),
		];
	}

	selectionText(): string | undefined {
		if (!this.frozenLines) return undefined;
		const selected: string[] = [];
		const left = this.bounds?.left ?? 0;
		const right = this.bounds?.right ?? this.frozenWidth;
		for (const [row, line] of this.frozenLines.entries()) {
			const range = this.range(row);
			if (!range) continue;
			const trimmedEndCol = left + visibleWidth(stripAnsi(sliceByColumn(line, left, right - left)).trimEnd());
			const sliceEnd = Math.min(range[1], trimmedEndCol);
			selected.push(sliceEnd > range[0] ? stripAnsi(sliceByColumn(line, range[0], sliceEnd - range[0])) : "");
		}
		return selected.join("\n") || undefined;
	}

	private samePane(bounds?: ViewportSelectionBounds, now?: ViewportSelectionBounds): boolean {
		return Boolean(
			now &&
				bounds &&
				bounds.pane === now.pane &&
				bounds.left === now.left &&
				bounds.right === now.right &&
				bounds.top === now.top &&
				bounds.bottom === now.bottom,
		);
	}

	markPendingPaint(): void {
		this.pendingPaint = true;
	}

	isFrozen(): boolean {
		return Boolean(this.frozenLines) || this.pendingPaint;
	}

	displayedLines(lines: readonly string[], bounds?: ViewportSelectionBounds): readonly string[] {
		const painted = this.paintedPane;
		return painted && this.samePane(painted.bounds, bounds) ? painted.lines : lines;
	}

	/** Discard a pane selection after reflow so it cannot cover a different surface. */
	reconcile(boundsAt: (column: number, row: number) => ViewportSelectionBounds | undefined): void {
		if (this.bounds && !this.samePane(this.bounds, boundsAt(this.bounds.left, this.bounds.top))) this.clear();
	}

	highlight(lines: string[], width: number, style: string): string[] {
		const frozen = this.frozenLines;
		const bounds = this.bounds;
		this.pendingPaint = false;
		this.paintedPane = bounds && frozen ? { bounds, lines: frozen } : undefined;
		if (!frozen) return lines;
		return lines.map((line, row) => {
			if (bounds && (row < bounds.top || row > bounds.bottom)) return line;
			const original = frozen[row] ?? "";
			if (bounds && original !== line) {
				const { left, right } = bounds;
				line =
					sliceByColumn(line, 0, left) +
					"\x1b[0m" +
					sliceByColumn(original, left, right - left) +
					"\x1b[0m" +
					sliceByColumn(line, right, width - right);
			}
			const range = this.range(row);
			return range && range[1] > range[0]
				? styleColumnRange(line, range[0], range[1], style, width)
				: truncateToWidth(line, width, "");
		});
	}
}
