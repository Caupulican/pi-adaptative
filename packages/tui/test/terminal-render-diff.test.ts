import { describe, expect, it, vi } from "vitest";
import type { Terminal } from "../src/terminal.ts";
import { paintChangedTerminalRows } from "../src/terminal-render-diff.ts";
import { TUI } from "../src/tui.ts";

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
		const terminal: Terminal = {
			columns: 40,
			rows: 10,
			kittyProtocolActive: false,
			start() {},
			stop() {},
			async drainInput() {},
			write(data) {
				writes.push(data);
			},
			moveBy() {},
			hideCursor() {},
			showCursor() {},
			clearLine() {},
			clearFromCursor() {},
			clearScreen() {},
			setTitle() {},
			setProgress() {},
		};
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
