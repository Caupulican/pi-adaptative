import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fuzzyFilter, fuzzyMatch } from "../src/fuzzy.ts";
import { KillRing } from "../src/kill-ring.ts";
import { extractAnsiCode } from "../src/terminal-line-sanitize.ts";
import { changedTerminalRows, paintChangedTerminalRows } from "../src/terminal-render-diff.ts";
import { UndoStack } from "../src/undo-stack.ts";
import { fitToWidth, getGraphemeSegmenter, visibleWidth } from "../src/utils.ts";

const NUM_RUNS = 120;
const MODEL_NUM_RUNS = 60;

const SGR_STYLES = ["", "\x1b[31m", "\x1b[32;1m", "\x1b[0m"];

const rowArb = fc
	.array(
		fc.oneof(
			fc.stringMatching(/^[a-zA-Z0-9 ._-]{0,12}$/),
			fc.constantFrom("界", "語", "😀"),
			fc.constantFrom(...SGR_STYLES),
		),
		{ minLength: 0, maxLength: 8 },
	)
	.map((parts) => parts.join(""));

function extractVisibleCells(row: string): string[] {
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

function trimTrailingSpaces(cells: readonly string[]): string[] {
	const out = [...cells];
	while (out.length > 0 && (out[out.length - 1] === " " || out[out.length - 1] === undefined)) {
		out.pop();
	}
	return out;
}

function simulateTerminalPaint(
	previous: readonly string[],
	output: string,
	startRow: number,
	width: number,
): string[][] {
	const screen: string[][] = previous.map((line) => extractVisibleCells(fitToWidth(line, width)));
	const segmenter = getGraphemeSegmenter();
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
			if (ansi) {
				const code = ansi.code;
				if (code === "\x1b[K") {
					ensureRow(row);
					screen[row]!.length = Math.min(screen[row]!.length, col);
				} else if (code === "\x1b[2K") {
					ensureRow(row);
					screen[row]!.length = 0;
				} else {
					const downMatch = /^\x1b\[(\d+)B$/.exec(code);
					if (downMatch) {
						row += Number(downMatch[1]);
						ensureRow(row);
					}
				}
				i += ansi.length;
				continue;
			}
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

describe("differential terminal rendering, editor stacks, and fuzzy search properties", () => {
	it("produces buffer-equivalent terminal rows in paintChangedTerminalRows", () => {
		fc.assert(
			fc.property(
				fc.array(rowArb, { minLength: 1, maxLength: 10 }),
				fc.array(rowArb, { minLength: 1, maxLength: 10 }),
				fc.integer({ min: 4, max: 60 }),
				fc.boolean(),
				(previous, next, width, insideViewport) => {
					expect(changedTerminalRows(previous, previous)).toEqual([-1, -1]);

					const [first, last] = changedTerminalRows(previous, next);
					if (first === -1 || first >= next.length) return;

					const renderEnd = Math.min(last, next.length - 1);
					const painted = paintChangedTerminalRows(previous, next, first, renderEnd, width, insideViewport);
					const buffer = simulateTerminalPaint(previous, painted, first, width);

					for (let row = 0; row <= renderEnd; row++) {
						const expectedCells = extractVisibleCells(fitToWidth(next[row]!, width));
						expect(trimTrailingSpaces(buffer[row] ?? [])).toEqual(trimTrailingSpaces(expectedCells));
					}
				},
			),
			{ numRuns: NUM_RUNS },
		);
	});

	it("preserves LIFO order and entry/byte bounds on UndoStack", () => {
		interface UndoModel {
			stack: Array<{ id: number; text: string }>;
			maxEntries: number;
		}
		type Cmd = fc.Command<UndoModel, UndoStack<{ id: number; text: string }>>;

		const pushCmd = (id: number, text: string): Cmd => ({
			check: () => true,
			run: (model, real) => {
				const snapshot = { id, text };
				real.push(snapshot);
				snapshot.text = "mutated-after-push";
				model.stack.push({ id, text });
				while (model.stack.length > model.maxEntries) {
					model.stack.shift();
				}
				expect(real.length).toBeLessThanOrEqual(model.maxEntries);
				expect(real.length).toBe(model.stack.length);
			},
			toString: () => `push(${id})`,
		});

		const popCmd: Cmd = {
			check: () => true,
			run: (model, real) => {
				expect(real.pop()).toEqual(model.stack.pop());
				expect(real.length).toBe(model.stack.length);
			},
			toString: () => "pop",
		};

		const clearCmd: Cmd = {
			check: () => true,
			run: (model, real) => {
				real.clear();
				model.stack.length = 0;
				expect(real.length).toBe(0);
			},
			toString: () => "clear",
		};

		const commandsArb = fc.commands(
			[
				fc
					.tuple(fc.integer({ min: 1, max: 1000 }), fc.string({ maxLength: 20 }))
					.map(([id, text]) => pushCmd(id, text)),
				fc.constant(popCmd),
				fc.constant(clearCmd),
			],
			{ maxCommands: 25 },
		);

		fc.assert(
			fc.property(fc.integer({ min: 1, max: 8 }), commandsArb, (maxEntries, cmds) => {
				const real = new UndoStack<{ id: number; text: string }>(maxEntries, 16_384);
				const model: UndoModel = { stack: [], maxEntries };
				fc.modelRun(() => ({ model, real }), cmds);
			}),
			{ numRuns: MODEL_NUM_RUNS },
		);
	});

	it("preserves cyclic rotation, UTF-8 clamping, and entry/byte bounds on KillRing", () => {
		interface KillModel {
			ring: string[];
			maxEntries: number;
			maxBytes: number;
		}
		type Cmd = fc.Command<KillModel, KillRing>;

		const pushCmd = (text: string, prepend: boolean, accumulate: boolean): Cmd => ({
			check: () => true,
			run: (model, real) => {
				real.push(text, { prepend, accumulate });
				if (text.length > 0) {
					if (accumulate && model.ring.length > 0) {
						const last = model.ring.pop()!;
						const combined = prepend ? text + last : last + text;
						model.ring.push(combined);
					} else {
						model.ring.push(text);
					}
					while (model.ring.length > model.maxEntries) {
						model.ring.shift();
					}
				}
				expect(real.length).toBeLessThanOrEqual(model.maxEntries);
				if (real.length === 0) {
					expect(real.peek()).toBeUndefined();
				} else {
					const top = real.peek()!;
					expect(Buffer.byteLength(top, "utf-8")).toBeLessThanOrEqual(model.maxBytes);
				}
			},
			toString: () => `push(${JSON.stringify(text)}, ${prepend}, ${accumulate})`,
		});

		const rotateCycleCmd: Cmd = {
			check: () => true,
			run: (model, real) => {
				const before = real.peek();
				const len = real.length;
				for (let i = 0; i < Math.max(1, len); i++) {
					real.rotate();
				}
				expect(real.length).toBe(len);
				expect(real.peek()).toBe(before);
				if (model.ring.length > 1) {
					// Full cycle leaves model unchanged.
					expect(real.peek()).toBe(before);
				}
			},
			toString: () => "rotateCycle",
		};

		const commandsArb = fc.commands(
			[
				fc
					.tuple(fc.string({ maxLength: 20 }), fc.boolean(), fc.boolean())
					.map(([text, prepend, accumulate]) => pushCmd(text, prepend, accumulate)),
				fc.constant(rotateCycleCmd),
			],
			{ maxCommands: 25 },
		);

		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 6 }),
				fc.integer({ min: 16, max: 64 }),
				commandsArb,
				(maxEntries, maxBytes, cmds) => {
					const real = new KillRing(maxEntries, maxBytes);
					const model: KillModel = { ring: [], maxEntries, maxBytes };
					fc.modelRun(() => ({ model, real }), cmds);
				},
			),
			{ numRuns: MODEL_NUM_RUNS },
		);
	});

	it("uses the requested order before fuzzy score without mutating the input", () => {
		const items = ["match", "other match", "match here", "absent"];
		const prioritized = (a: string, b: string) => Number(a === "match") - Number(b === "match");
		expect(fuzzyFilter(items, "match", String, prioritized)).toEqual(["match here", "other match", "match"]);
		expect(fuzzyFilter(items, "  ", String, prioritized)).toEqual(["other match", "match here", "absent", "match"]);
		expect(items).toEqual(["match", "other match", "match here", "absent"]);
	});

	it("preserves all items on empty fuzzyFilter queries and matches exact substrings", () => {
		fc.assert(
			fc.property(
				fc.array(fc.stringMatching(/^[a-zA-Z0-9_./-]{1,20}$/), { minLength: 1, maxLength: 15 }),
				fc.stringMatching(/^[a-zA-Z0-9_.-]{1,6}$/),
				(items, query) => {
					expect(fuzzyFilter(items, "", (x) => x)).toEqual(items);
					expect(fuzzyFilter(items, "   ", (x) => x)).toEqual(items);

					for (const item of items) {
						if (item.toLowerCase().includes(query.toLowerCase())) {
							expect(fuzzyMatch(query, item).matches).toBe(true);
						}
					}

					const exact = fuzzyMatch(query, query);
					const scattered = fuzzyMatch(query, `xx_${query.split("").join("_yy_")}_zz`);
					expect(exact.matches).toBe(true);
					expect(scattered.matches).toBe(true);
					expect(exact.score).toBeLessThanOrEqual(scattered.score);

					const filtered = fuzzyFilter(items, query, (x) => x);
					for (const hit of filtered) {
						expect(fuzzyMatch(query, hit).matches).toBe(true);
					}
				},
			),
			{ numRuns: NUM_RUNS },
		);
	});
});
