import { describe, expect, it, vi } from "vitest";
import { parseMouseSequence } from "../src/mouse.ts";
import { ProcessTerminal, type Terminal } from "../src/terminal.ts";
import {
	deleteKittyImage,
	encodeKitty,
	getCellDimensions,
	markTrustedImageRow,
	resetCapabilitiesCache,
	setCapabilities,
	setCellDimensions,
} from "../src/terminal-image.ts";
import { paintChangedTerminalRows } from "../src/terminal-render-diff.ts";
import { CURSOR_MARKER, TUI } from "../src/tui.ts";
import { MAX_SAVED_KITTY_IDS, TuiFrameLineCache } from "../src/tui-line-cache.ts";
import { getAmbiguousWidthMode, setAmbiguousWidthMode } from "../src/utils.ts";
import { TerminalViewportMode } from "../src/viewport-mode.ts";
import { simulateTerminalPaint } from "./terminal-buffer.ts";

function frameTerminal(write: Terminal["write"]): Terminal {
	return {
		columns: 40,
		rows: 10,
		kittyProtocolActive: false,
		start() {},
		stop() {},
		async drainInput() {},
		write,
		moveBy() {},
		hideCursor() {},
		showCursor() {},
		clearLine() {},
		clearFromCursor() {},
		clearScreen() {},
		setTitle() {},
		setProgress() {},
	};
}

async function captureFrame(writes: string[], request: () => void): Promise<string> {
	writes.length = 0;
	request();
	const frames = () => writes.filter((write) => write.startsWith("\x1b[?2026h"));
	await vi.waitFor(() => expect(frames()).toHaveLength(1));
	const frame = frames()[0]!;
	expect(frame.endsWith("\x1b[?2026l")).toBe(true);
	expect(writes.join("")).not.toMatch(/\x1b\[\d*J/);
	return frame;
}

it("preserves the shell and a rewrapped inline frame when the editing cursor is above the last row", async () => {
	const writes: string[] = [];
	const terminal = Object.assign(
		frameTerminal((data) => writes.push(data)),
		{ rows: 4, columns: 10 },
	);
	const ui = new TUI(terminal);
	ui.addChild({
		invalidate() {},
		render: (width) => [width === 4 ? "new" : "abcdefgh", `in${CURSOR_MARKER}`, "end"],
	});
	const paint = (previous: string[], output: string, cursor: number) =>
		simulateTerminalPaint(previous, output, cursor, terminal.columns, terminal.rows).map((row) => row.join(""));
	try {
		const initial = await captureFrame(writes, () => ui.requestRender(true));
		const original = paint(["KEEP", "bash", ""], initial, 2);
		expect(original).toEqual(["KEEP", "bash", "abcdefgh", "in", "end"]);
		// On shrink the emulator splits one old row, with the cursor still on "in".
		terminal.columns = 4;
		const rewrapped = ["KEEP", "bash", "abcd", "efgh", "in", "end"];
		const narrow = await captureFrame(writes, () => ui.requestRender());
		const resized = paint(rewrapped, narrow, 4);
		expect(resized).toEqual([...rewrapped, "new", "in", "end"]);
		// The older soft-wrapped row rejoins on expansion. The new frame has explicit row boundaries.
		terminal.columns = 10;
		const wide = await captureFrame(writes, () => ui.requestRender());
		const expanded = [...original, ...resized.slice(-3)];
		expect(paint(expanded, wide, expanded.length - 2)).toEqual([...original, "abcdefgh", "in", "end"]);
	} finally {
		ui.stop();
	}
});

function kitty(imageId: number, rows = 1): string {
	return encodeKitty("QUJD", { imageId, rows, moveCursor: false });
}

function markPlacements(rows: string[]): string[] {
	for (const [index, row] of rows.entries()) markTrustedImageRow(rows, index, row);
	return rows;
}

it("withholds destructive Kitty cleanup once saved-image tracking fills", () => {
	const cache = new TuiFrameLineCache();
	const active = markPlacements([kitty(1)]);
	cache.commitKittyImageIds(active, 0);
	expect(cache.kittyRepaint(0, 0, 0).cleanup).toBe(deleteKittyImage(1));
	const saved = markPlacements(Array.from({ length: MAX_SAVED_KITTY_IDS + 1 }, (_, index) => kitty(index + 2)));
	cache.commitKittyImageIds(saved, 0);
	cache.preserveKittyImages(saved.length);
	cache.commitKittyImageIds(active, 0);
	expect(cache.kittyRepaint(0, 0, 0).cleanup).toBe("");
});

it("retains inline graphics left above the restart cursor when their IDs reappear", async () => {
	const writes: string[] = [];
	const ui = new TUI(frameTerminal((data) => writes.push(data)));
	let rows = markPlacements([kitty(1)]);
	ui.addChild({ invalidate() {}, render: () => rows });
	try {
		const first = await captureFrame(writes, () => ui.start());
		expect(first).toContain(kitty(1));
		ui.stop();
		const restored = await captureFrame(writes, () => ui.start());
		expect(restored).toContain(kitty(1));
		expect(restored).not.toContain(deleteKittyImage(1));
		rows = ["removed"];
		const removed = await captureFrame(writes, () => ui.requestRender());
		expect(removed).not.toContain(deleteKittyImage(1));
	} finally {
		ui.stop();
	}
});

it("only deletes Kitty IDs whose entire placement set is being repainted", async () => {
	const writes: string[] = [];
	const terminal = Object.assign(
		frameTerminal((data) => writes.push(data)),
		{ rows: 3, columns: 40 },
	);
	const ui = new TUI(terminal);
	const partial = `\x1b[1A${kitty(3, 2)}\x1b[1B`;
	let rows = markPlacements([kitty(1), kitty(2), "", partial, kitty(2), kitty(4)]);
	ui.addChild({ invalidate() {}, render: () => rows });
	try {
		const first = await captureFrame(writes, () => ui.requestRender(true));
		expect(first).toContain(partial);
		rows = markPlacements([kitty(2), "middle", kitty(6)]);
		const replacement = await captureFrame(writes, () => ui.requestRender(true));
		// 1 lives in scrollback, 2 is shared, and 3 straddles the viewport's upper edge.
		for (const id of [1, 2, 3]) expect(replacement).not.toContain(deleteKittyImage(id));
		expect(replacement).toContain(deleteKittyImage(4));
		rows[1] = "changed";
		const below = await captureFrame(writes, () => ui.requestRender());
		expect(below).not.toContain(deleteKittyImage(2));
		expect(below).not.toContain(deleteKittyImage(6));
		rows = markPlacements(["gone", "changed", kitty(6)]);
		const removed = await captureFrame(writes, () => ui.requestRender());
		expect(removed).not.toContain(deleteKittyImage(2));
		expect(removed).not.toContain(deleteKittyImage(6));
		terminal.columns = 20;
		const reflow = await captureFrame(writes, () => ui.requestRender());
		expect(reflow).toContain(kitty(6));
		rows = ["gone", "changed", "end"];
		const afterReflow = await captureFrame(writes, () => ui.requestRender());
		expect(afterReflow).not.toContain(deleteKittyImage(6));
	} finally {
		ui.stop();
	}
});

it("keeps shell rows and saved history outside inline force, resize and overflow repaints", async () => {
	const writes: string[] = [];
	const terminal = Object.assign(
		frameTerminal((data) => writes.push(data)),
		{ rows: 3, columns: 8 },
	);
	const ui = new TUI(terminal);
	const rows = ["history", "old", "one", "two", "three"];
	ui.addChild({ invalidate() {}, render: () => rows });
	try {
		const initial = await captureFrame(writes, () => ui.requestRender(true));
		expect(initial).toContain("history");
		expect(initial.split("\r\n")).toHaveLength(5);
		for (const change of ["force", "offscreen", "width", "height", "shrink"]) {
			if (change === "offscreen") rows[0] = "edited";
			if (change === "width") terminal.columns = 5;
			if (change === "height") terminal.rows = 2;
			if (change === "shrink") rows.pop();
			const frame = await captureFrame(writes, () => ui.requestRender(change === "force"));
			expect(frame).not.toContain("\x1b[H");
			expect(frame).not.toMatch(/history|edited|old/);
			expect(frame.split("\r\n")).toHaveLength(terminal.rows);
			expect(frame).toContain(rows.at(-1)!);
			expect(frame).toContain("\x1b[K");
			if (terminal.columns === 5) expect(frame).not.toContain("three\x1b[0m\x1b]8;;\x07\x1b[K");
		}
	} finally {
		ui.stop();
	}
});

it.each([false, true])("erases only vacated rows, including the last one (clear on shrink %s)", async (clear) => {
	const writes: string[] = [];
	const ui = new TUI(frameTerminal((data) => writes.push(data)));
	ui.setClearOnShrink(clear);
	let rows = ["one", "two", "three"];
	ui.addChild({ invalidate() {}, render: () => rows });
	try {
		await captureFrame(writes, () => ui.requestRender(true));
		rows = ["changed", "two"];
		const shortened = await captureFrame(writes, () => ui.requestRender());
		expect(shortened).toContain("changed");
		expect(shortened).toContain("\x1b[1B\r\x1b[2K\x1b[1A");
		expect(shortened.split("\r\n")).toHaveLength(2);
		rows = [];
		const empty = await captureFrame(writes, () => ui.requestRender());
		expect(empty).not.toContain("\n");
		expect(empty.match(/\x1b\[2K/g)).toHaveLength(2);
	} finally {
		ui.stop();
	}
});

it("passes the real height to standalone and floating pickers before cropping their choices", async () => {
	const writes: string[] = [];
	const terminal = Object.assign(
		frameTerminal((data) => writes.push(data)),
		{ rows: 4, columns: 30 },
	);
	const ui = new TUI(terminal);
	const natural = () => ["top", "filter", "choice", "more", "end"];
	const renderInViewport = vi.fn((width: number, height: number) => [`picked ${width} by ${height}`]);
	ui.addChild({ invalidate() {}, render: natural, renderInViewport });
	try {
		const compact = await captureFrame(writes, () => ui.requestRender(true));
		expect(compact).toContain("picked 30 by 4");
		expect(compact).not.toContain("end");
		terminal.rows = 10;
		const normal = await captureFrame(writes, () => ui.requestRender(true));
		expect(normal).toContain("choice");
		expect(renderInViewport).toHaveBeenCalledTimes(1);
		const floating = await captureFrame(writes, () => {
			ui.showOverlay({ invalidate() {}, render: natural, renderInViewport }, { width: 20, maxHeight: 2 });
		});
		expect(floating).toContain("picked 20 by 2");
		const marginOnly = await captureFrame(writes, () => {
			ui.showOverlay(
				{ invalidate() {}, render: natural, renderInViewport },
				{ width: 22, margin: { top: 3, bottom: 4 } },
			);
		});
		expect(marginOnly).toContain("picked 22 by 3");
	} finally {
		ui.stop();
	}
});

it("keeps wheel, resize and restart paints inside the alternate screen with a tall dialog", async () => {
	const writes: string[] = [];
	const write = (data: string) => writes.push(data);
	const terminal = Object.assign(frameTerminal(write), {
		rows: 3,
		alternateScreen: new ProcessTerminal({ workbench: true }).alternateScreen,
	});
	const screen = new TerminalViewportMode(write, { mouse: true });
	let input!: (data: string) => void;
	terminal.start = (receive) => {
		input = receive;
		screen.enter();
	};
	terminal.stop = () => screen.leave();
	const ui = new TUI(terminal);
	const cursorRow = `two${CURSOR_MARKER}`;
	let rows = ["offscreen", "one", cursorRow, "three"];
	const component = {
		invalidate() {},
		render: () => rows,
		handleInput(data: string) {
			if (parseMouseSequence(data)?.button === "wheelUp") rows = ["offscreen", "zero", "one", cursorRow];
		},
	};
	ui.addChild(component);
	ui.setFocus(component);
	try {
		const first = await captureFrame(writes, () => ui.start());
		expect(first).not.toContain("offscreen");
		expect(first.split("\r\n")).toHaveLength(3);
		expect(writes).toContain("\x1b[1A\x1b[4G");
		const initial = simulateTerminalPaint(["", "", ""], first, 0, 40, 3).map((row) => row.join(""));
		expect(initial).toEqual(["one", "two", "three"]);
		const wheel = await captureFrame(writes, () => input("\x1b[<64;2;2M"));
		expect(wheel).toContain("zero");
		expect(wheel).not.toContain("\x1b[H");
		expect(wheel).not.toContain("offscreen");
		expect(simulateTerminalPaint(initial, wheel, 1, 40, 3).map((row) => row.join(""))).toEqual([
			"zero",
			"one",
			"two",
		]);
		expect(ui.fullRedraws).toBe(1);
		terminal.rows = 2;
		const resized = await captureFrame(writes, () => ui.requestRender());
		expect(resized).toContain("\x1b[Hone");
		expect(resized.split("\r\n")).toHaveLength(2);
		expect(simulateTerminalPaint(["stale", "stale"], resized, 1, 40, 2).map((row) => row.join(""))).toEqual([
			"one",
			"two",
		]);
		ui.stop();
		expect(writes.at(-1)).toBe("\x1b[?1049l");
		const restarted = await captureFrame(writes, () => {
			ui.start();
			ui.requestRender(true);
		});
		expect(writes).toContain("\x1b[?1049h\x1b[H");
		expect(restarted).toContain("\x1b[Hone");
		expect(restarted).not.toContain("offscreen");
	} finally {
		ui.stop();
	}
});

it.each(["batched", "expired", "invalid"])("consumes only active terminal replies (%s cursor response)", (scenario) => {
	const originalCell = getCellDimensions();
	const originalWide = getAmbiguousWidthMode();
	setAmbiguousWidthMode(false);
	vi.useFakeTimers();
	vi.stubEnv("PI_AMBIGUOUS_WIDTH", undefined);
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
	let input!: (data: string) => void;
	const cell = scenario === "invalid" ? "\x1b[6;0;0t" : "\x1b[6;22;11t";
	const cursor = "\x1b[1;3R";
	const terminal = frameTerminal((data) => {
		if (scenario !== "batched" && data === "\x1b[16t") input(`${cell}a`);
		if (scenario === "batched" && data.includes("\x1b[6n")) input(`${cursor}a${cell}`);
	});
	terminal.start = (receive) => {
		input = receive;
	};
	const ui = new TUI(terminal);
	const received: string[] = [];
	ui.addInputListener((data) => {
		received.push(data);
		return { consume: true };
	});
	try {
		ui.start();
		expect(getCellDimensions()).toEqual(scenario === "invalid" ? originalCell : { widthPx: 11, heightPx: 22 });
		expect(getAmbiguousWidthMode()).toBe(scenario === "batched");
		input(cell);
		vi.advanceTimersByTime(2000);
		input(cursor);
		expect(received).toEqual(["a", cell, cursor]);
	} finally {
		ui.stop();
		setCellDimensions(originalCell);
		setAmbiguousWidthMode(originalWide);
		resetCapabilitiesCache();
		vi.unstubAllEnvs();
		vi.useRealTimers();
	}
});

describe("differential terminal row output", () => {
	it("skips a stable text row within the previous viewport", () => {
		const previous = ["a", "stable middle row", "b"];
		const next = ["x", previous[1]!, "y"];
		expect(paintChangedTerminalRows(previous, next, 0, 2, 40, true)).toBe("x\r\x1b[2By");
	});

	it("keeps sequential writes for a viewport shift or a cheap empty gap", () => {
		const previous = ["a", "stable middle row", "b"];
		const next = ["x", previous[1]!, "y"];
		expect(paintChangedTerminalRows(previous, next, 0, 2, 40, false)).toBe("x\r\nstable middle row\r\ny");
		expect(paintChangedTerminalRows(["a", "", "b"], ["x", "", "y"], 0, 2, 40, true)).toBe("x\r\n\r\ny");
	});

	it("clears the tail of a shortened row before jumping over an unchanged row", () => {
		const previous = ["old text", "stable middle row", "b"];
		const next = ["x", previous[1]!, "y"];
		expect(paintChangedTerminalRows(previous, next, 0, 2, 40, true)).toBe("x\x1b[K\r\x1b[2By");
	});

	it("erases the stale tail via TUI differential render when an updated row shrinks", async () => {
		const writes: string[] = [];
		const terminal = frameTerminal((data) => writes.push(data));
		let rows = ["abcdef", "stable middle", "tail"];
		const ui = new TUI(terminal);
		try {
			ui.addChild({
				invalidate() {},
				render: () => rows,
			});
			ui.requestRender(true);
			await new Promise<void>((resolve) => process.nextTick(resolve));

			writes.length = 0;
			rows = ["ab", "stable middle", "tail"];
			ui.requestRender();
			await vi.waitFor(() => {
				expect(writes).toHaveLength(1);
			});

			expect(writes[0]).toContain("ab\x1b[0m\x1b]8;;\x07\x1b[K");
		} finally {
			ui.stop();
		}
	});
});
