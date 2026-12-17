/** Cell model shared by differential paint properties and finite terminal viewport regressions. */
import { extractAnsiCode } from "../src/terminal-line-sanitize.ts";
import { fitToWidth, getGraphemeSegmenter, visibleWidth } from "../src/utils.ts";

export function extractVisibleCells(row: string): string[] {
	const cells: string[] = [];
	const segmenter = getGraphemeSegmenter();
	let i = 0;
	while (i < row.length) {
		const ansi = extractAnsiCode(row, i);
		if (ansi) {
			i += ansi.length;
			continue;
		}
		let nextEsc = row.indexOf("\x1b", i);
		if (nextEsc === -1) nextEsc = row.length;
		for (const { segment } of segmenter.segment(row.slice(i, nextEsc))) {
			const w = visibleWidth(segment);
			if (w <= 0) continue;
			cells.push(segment);
			for (let k = 1; k < w; k++) cells.push("");
		}
		i = nextEsc;
	}
	return cells;
}

export function simulateTerminalPaint(
	previous: readonly string[],
	output: string,
	startRow: number,
	width: number,
	height = Number.POSITIVE_INFINITY,
): string[][] {
	const screen: string[][] = previous.map((line) => extractVisibleCells(fitToWidth(line, width)));
	const segmenter = getGraphemeSegmenter();
	const viewportTop = () => Math.max(0, screen.length - height);
	let row = startRow;
	let col = 0;
	const ensureRow = (r: number) => {
		while (screen.length <= r) screen.push([]);
	};
	ensureRow(row);

	const writeChar = (segment: string, w: number) => {
		ensureRow(row);
		const cells = screen[row]!;
		while (cells.length < col) cells.push(" ");
		// If overwriting the trailing half of a wide char, blank its leading cell.
		if (cells[col] === "" && col > 0) cells[col - 1] = " ";
		// If overwriting the leading cell of a wide char, blank its trailing cell.
		if (cells[col] !== undefined && cells[col] !== "" && cells[col + 1] === "") {
			cells[col + 1] = " ";
		}
		cells[col] = segment;
		if (w === 2) {
			if (cells[col + 1] !== undefined && cells[col + 1] !== "" && cells[col + 2] === "") {
				cells[col + 2] = " ";
			}
			cells[col + 1] = "";
		}
		col += w;
	};

	let i = 0;
	while (i < output.length) {
		const ch = output[i]!;
		if (ch === "\r") {
			col = 0;
			i++;
			continue;
		}
		if (ch === "\n") {
			row += 1;
			ensureRow(row);
			i++;
			continue;
		}
		if (ch === "\x1b") {
			const ansi = extractAnsiCode(output, i);
			if (!ansi) throw new Error("Incomplete terminal sequence in recorded frame");
			const code = ansi.code;
			if (code === "\x1b[K") {
				ensureRow(row);
				screen[row]!.length = Math.min(screen[row]!.length, col);
			} else if (code === "\x1b[2K") {
				ensureRow(row);
				screen[row]!.length = 0;
			} else if (code === "\x1b[H") {
				row = viewportTop();
				col = 0;
			} else if (code === "\x1b[3J") {
				const removed = viewportTop();
				screen.splice(0, removed);
				row -= removed;
			} else if (code === "\x1b[2J") {
				for (let r = viewportTop(); r < screen.length; r++) screen[r] = [];
			} else {
				const move = /^\x1b\[(\d+)([ABG])$/.exec(code);
				if (move) {
					const amount = Number(move[1]);
					if (move[2] === "A") row = Math.max(viewportTop(), row - amount);
					else if (move[2] === "B") row = Math.min(viewportTop() + height - 1, row + amount);
					else col = Math.max(0, amount - 1);
					ensureRow(row);
				}
			}
			i += ansi.length;
			continue;
		}
		let nextCtrl = i;
		while (
			nextCtrl < output.length &&
			output[nextCtrl] !== "\r" &&
			output[nextCtrl] !== "\n" &&
			output[nextCtrl] !== "\x1b"
		) {
			nextCtrl++;
		}
		for (const { segment } of segmenter.segment(output.slice(i, nextCtrl))) {
			const w = visibleWidth(segment);
			if (w > 0) writeChar(segment, w);
		}
		i = nextCtrl;
	}

	return screen;
}
