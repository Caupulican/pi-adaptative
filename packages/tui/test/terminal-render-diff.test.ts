import { describe, expect, it, vi } from "vitest";
import type { Terminal } from "../src/terminal.ts";
import {
	getCellDimensions,
	resetCapabilitiesCache,
	setCapabilities,
	setCellDimensions,
} from "../src/terminal-image.ts";
import { paintChangedTerminalRows } from "../src/terminal-render-diff.ts";
import { TUI } from "../src/tui.ts";
import { getAmbiguousWidthMode, setAmbiguousWidthMode } from "../src/utils.ts";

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
