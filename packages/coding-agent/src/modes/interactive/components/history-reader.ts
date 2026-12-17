/** The reading position of one projection, independent of pending page reads and frozen selections. */
import type { Component, TerminalRows } from "@caupulican/pi-tui";
import { stripAnsi } from "../../../utils/ansi.ts";

export interface HistoryAnchor {
	readonly component: Component;
	readonly row: number;
	readonly width?: number;
	readonly line?: string;
}

type ReaderPosition =
	| { kind: "following"; top?: HistoryAnchor }
	| { kind: "seeking"; top?: undefined }
	| { kind: "anchored"; top: HistoryAnchor };

export class HistoryReader {
	private position: ReaderPosition = { kind: "following" };

	get following(): boolean {
		return this.position.kind === "following";
	}

	get top(): HistoryAnchor | undefined {
		return this.position.top;
	}

	follow(): void {
		this.position = { kind: "following" };
	}

	/** An empty projection can begin reading before a saved page supplies the first visible row. */
	read(top: HistoryAnchor | undefined): void {
		this.position = top ? { kind: "anchored", top } : { kind: "seeking" };
	}

	/** While following, remember the top of the last frame for the first scroll away from live output. */
	paint(top: HistoryAnchor | undefined): void {
		if (this.position.kind === "following") this.position.top = top;
		else this.read(top);
	}

	rowAt(component: Component, rows: TerminalRows, width: number): number {
		const anchor = this.position.top;
		if (this.position.kind !== "anchored" || component !== anchor?.component) return 0;
		return anchor.line && anchor.width !== width
			? reflowAnchorRow(rows, anchor.row, anchor.line)
			: Math.min(anchor.row, Math.max(0, rows.length - 1));
	}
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
