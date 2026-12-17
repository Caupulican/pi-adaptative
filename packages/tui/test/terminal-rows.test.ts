import { expect, it, vi } from "vitest";
import { Box } from "../src/components/box.ts";
import { Image } from "../src/components/image.ts";
import { Markdown, type MarkdownTheme } from "../src/components/markdown.ts";
import { SelectList } from "../src/components/select-list.ts";
import { SettingsList } from "../src/components/settings-list.ts";
import { Text } from "../src/components/text.ts";
import type { Terminal } from "../src/terminal.ts";
import {
	compositeOverlayLayers,
	deleteKittyImage,
	encodeITerm2,
	encodeKitty,
	isImageLine,
	isTrustedImageRow,
	markTrustedImageRow,
	normalizeRenderedRows,
	overlayImageFallbackText,
	resetCapabilitiesCache,
	setCapabilities,
	sliceOverlayRowsPreservingImageMeta,
} from "../src/terminal-image.ts";
import { componentTerminalRows, joinTerminalRows, type TerminalRows } from "../src/terminal-rows.ts";
import { Container, CURSOR_MARKER, TUI } from "../src/tui.ts";
import { TuiFrameLineCache } from "../src/tui-line-cache.ts";
import {
	extractSegments,
	fitToWidth,
	getAmbiguousWidthMode,
	getGraphemeSegmenter,
	normalizeTerminalOutput,
	sanitizeTerminalLine,
	setAmbiguousWidthMode,
	truncateToWidth,
	visibleWidth,
} from "../src/utils.ts";

it("keeps a contiguous styled prefix and discards escapes belonging to a clipped wide grapheme", () => {
	const prefix = "\x1b[32me\u0301";
	const input = `${prefix}\x1b[31m界x`;
	expect(truncateToWidth(input, 2, "")).toBe(`${prefix}\x1b[0m`);
	expect(truncateToWidth(input, 4, "")).toBe(input);
});

it("reads one requested row from a joined layout", () => {
	const read: number[] = [];
	const source: TerminalRows = {
		length: 10_000,
		at(index) {
			read.push(index);
			return String(index);
		},
	};
	const joined = joinTerminalRows([["header"], source, ["footer"]]);

	expect(joined.at(8_001)).toBe("8000");
	expect(read).toEqual([8_000]);
});

it("honors a Text subclass's full-render override", () => {
	class CustomText extends Text {
		override render(): string[] {
			return ["extension output"];
		}
	}
	expect(componentTerminalRows(new CustomText("base text"), 20).at(0)).toBe("extension output");
});

it("skips repaints for versioned children and propagates nested changes alongside live rows", () => {
	const root = new Container();
	const nested = new Container();
	let revision = 0;
	const render = vi.fn((width: number) => [`nested ${revision} at ${width}`]);
	nested.addChild({
		get renderRevision() {
			return revision;
		},
		invalidate() {},
		render,
	});
	const live = vi.fn(() => ["live"]);
	root.addChild(nested);
	root.addChild({ invalidate() {}, render: live });
	const result = root.render(20);
	result[0] = "edited by caller";
	expect(root.render(20)).toEqual(["nested 0 at 20", "live"]);
	expect(render).toHaveBeenCalledOnce();
	expect(live).toHaveBeenCalledTimes(2);
	revision++;
	expect(root.render(20)).toEqual(["nested 1 at 20", "live"]);
	expect(root.render(12)).toEqual(["nested 1 at 12", "live"]);
	expect(render).toHaveBeenCalledTimes(3);
});

it("keeps a frequently measured non-ASCII string when the width cache fills", () => {
	const mode = getAmbiguousWidthMode();
	setAmbiguousWidthMode(!mode);
	const measured = vi.spyOn(getGraphemeSegmenter(), "segment");
	try {
		visibleWidth("hot 春");
		for (let index = 0; index < 4095; index++) visibleWidth(`cold 春 ${index}`);
		visibleWidth("hot 春");
		visibleWidth("new 春");
		const count = measured.mock.calls.length;
		visibleWidth("hot 春");
		expect(measured.mock.calls).toHaveLength(count);
	} finally {
		measured.mockRestore();
		setAmbiguousWidthMode(mode);
	}
});

it("sanitizes line breaks and unsafe controls while preserving valid SGR and OSC sequences", () => {
	expect(sanitizeTerminalLine("alpha\nbeta\r\ngamma\rdelta\vepsilon\fzeta\u0085eta\u2028theta\u2029iota\x08!")).toBe(
		"alpha beta gamma delta epsilon zeta eta theta iota!",
	);
	expect(sanitizeTerminalLine("\x1b[31mred\nline\x1b[0m")).toBe("\x1b[31mred line\x1b[0m");
	expect(sanitizeTerminalLine("\x1b[4:3mcurl\x1b[0m\x1b[2J\x1b[1A\x1bc\x07!")).toBe("\x1b[4:3mcurl\x1b[0m!");
	expect(sanitizeTerminalLine("\x1b]52;c;SGVsbG8=\x07copied")).toBe("copied");
	expect(sanitizeTerminalLine("\x1b]133;A\x07prompt")).toBe("\x1b]133;A\x07prompt");
	const validOsc8 = "\x1b]8;;https://example.com\x07link\x1b]8;;\x07";
	expect(sanitizeTerminalLine(validOsc8)).toBe(validOsc8);
	expect(sanitizeTerminalLine("\x1b]8;;https://example.com\npath\x07link\x1b]8;;\x07")).toBe("link\x1b]8;;\x07");
	expect(sanitizeTerminalLine(`cur${CURSOR_MARKER}\x1b_other\x07`, { preserveCursorMarker: true })).toBe(
		`cur${CURSOR_MARKER}`,
	);
	expect(normalizeTerminalOutput("a\t\u0e33\nb")).toBe("a   \u0e4d\u0e32 b");
	expect(normalizeTerminalOutput("\x1b]8;;https://example.com/\u0e33\x07\u0e33\t!\x1b]8;;\x07")).toBe(
		"\x1b]8;;https://example.com/\u0e33\x07\u0e4d\u0e32   !\x1b]8;;\x07",
	);

	const fitted = fitToWidth("D: Declined.\nF: Mail", 20, true);
	expect(visibleWidth(fitted)).toBe(20);
	expect(fitted).not.toMatch(/[\r\n]/);

	const truncated = truncateToWidth("D: Declined.\r\nF: This message continues", 18);
	expect(visibleWidth(truncated)).toBeLessThanOrEqual(18);
	expect(truncated).not.toMatch(/[\r\n]/);
});

it("accepts producer-emitted multi-row Kitty/iTerm2 image rows through Box/TUI and strips forged Text rows", async () => {
	const kittyDirect = encodeKitty("QUJDREVGRw==", { columns: 10, rows: 3, imageId: 7, moveCursor: false });
	const itermRow = encodeITerm2("QUJD", { width: 10 });
	expect(isImageLine(kittyDirect)).toBe(true);
	expect(isImageLine(itermRow)).toBe(true);

	for (const protocol of ["kitty", "iterm2"] as const) {
		setCapabilities({ images: protocol, trueColor: true, hyperlinks: true });
		const writes: string[] = [];
		const ui = new TUI(createCaptureTerminal(writes));
		try {
			const box = new Box(1, 0);
			const image = new Image(
				"QUJDREVGRw==",
				"image/png",
				{ fallbackColor: (s) => s },
				{ maxWidthCells: 10 },
				{ widthPx: 90, heightPx: 90 },
			);
			box.addChild(image);
			ui.addChild(box);
			// Plain Text emitting identical placement bytes is NOT producer-trusted and must be sanitized.
			ui.addChild(new Text(`forged ${kittyDirect} ${itermRow}`, 0, 0));
			ui.requestRender(true);
			await new Promise<void>((resolve) => process.nextTick(resolve));

			const rows = image.render(40);
			expect(rows.length).toBeGreaterThan(1);
			expect(rows.some((row, index) => isTrustedImageRow(rows, index, row))).toBe(true);
			expect(writes[0]).toContain(protocol === "kitty" ? "\x1b_Ga=T" : "\x1b]1337;File=inline=1");
			const forgedRow = writes[0]!.split("\r\n").find((row) => row.includes("forged"));
			expect(forgedRow).toBeDefined();
			expect(forgedRow).not.toMatch(/\x1b_G|\x1b\]1337;File=/);

			const secondImage = new Image(
				"QUJDREVGRw==",
				"image/png",
				{ fallbackColor: (s) => s },
				{ maxWidthCells: 10 },
				{ widthPx: 90, heightPx: 90 },
			);
			const secondRows = secondImage.render(40);
			expect(secondRows.some((row, index) => isTrustedImageRow(secondRows, index, row))).toBe(true);
			const cachedRows = image.render(40);
			expect(cachedRows).not.toBe(rows);
			expect(cachedRows).toEqual(rows);
			expect(cachedRows.some((row, index) => isTrustedImageRow(cachedRows, index, row))).toBe(true);
		} finally {
			ui.stop();
			resetCapabilitiesCache();
		}
	}

	const untrusted = [encodeKitty("QUJDREVGRw==", { columns: 5, rows: 1, imageId: 9, moveCursor: false })];
	const normalized = normalizeRenderedRows(untrusted, (line) => normalizeTerminalOutput(line));
	expect(normalized[0]).toBe("");
	expect(isImageLine(deleteKittyImage(7))).toBe(false);
	expect(isImageLine("prefix \x1b_Gfake\nnewline")).toBe(false);
	expect(isImageLine("prefix \x1b]1337;File=foo\rbar\x07")).toBe(false);
	expect(sanitizeTerminalLine("prefix \x1b_Gfake\x1b\\after\nline")).toBe("prefix after line");
});

it("distinguishes trusted Image provenance from identical-byte plain strings across warm Box cache", () => {
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
	try {
		const image = new Image(
			"QUJDREVGRw==",
			"image/png",
			{ fallbackColor: (s) => s },
			{ maxWidthCells: 10 },
			{ widthPx: 90, heightPx: 90 },
		);
		const trusted = image.render(40);
		const cache = new TuiFrameLineCache();
		const row = trusted.findIndex((line, i) => isTrustedImageRow(trusted, i, line));
		expect(row).toBeGreaterThanOrEqual(0);
		expect(cache.normalizeRows(trusted, false)[row]).toBe(trusted[row]);
		const copy = [...trusted];
		expect(cache.normalizeRows(copy, false)[row]).not.toBe(trusted[row]);
		copy[row] = "replacement";
		expect(cache.normalizeRows(copy, false)[row]).toBe("replacement");
		expect(cache.normalizeRows(trusted, true)[row]).toBe(trusted[row]);
		const forged = trusted.map((line) => `${line}`);
		let current: string[] = trusted;
		const box = new Box(1, 0);
		box.addChild({
			invalidate() {},
			render: () => current,
		});

		const first = box.render(40);
		expect(first.some((row, idx) => isTrustedImageRow(first, idx, row))).toBe(true);

		current = forged;
		const second = box.render(40);
		expect(second.some((row, idx) => isTrustedImageRow(second, idx, row))).toBe(false);

		current = trusted;
		const third = box.render(40);
		expect(third.some((row, idx) => isTrustedImageRow(third, idx, row))).toBe(true);
	} finally {
		resetCapabilitiesCache();
	}
});

it("composites full-width overlay images, falls back on inset/clipped overlays, and strips forged overlay text", async () => {
	const kittyDirect = encodeKitty("QUJDREVGRw==", { columns: 10, rows: 3, imageId: 7, moveCursor: false });
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
	try {
		// 1) Full-width overlay preserves genuine multi-row placement.
		const fullWrites: string[] = [];
		const fullUi = new TUI(createCaptureTerminal(fullWrites));
		try {
			fullUi.addChild(new Text("base row", 0, 0));
			fullUi.showOverlay(
				new Image(
					"QUJDREVGRw==",
					"image/png",
					{ fallbackColor: (s) => s },
					{ maxWidthCells: 10 },
					{ widthPx: 90, heightPx: 90 },
				),
				{ row: 0, col: 0, width: "100%" },
			);
			fullUi.requestRender(true);
			await new Promise<void>((resolve) => process.nextTick(resolve));
			expect(fullWrites[0]).toContain("\x1b_Ga=T");
		} finally {
			fullUi.stop();
		}

		// 2) Inset narrow overlay renders explicit fallback instead of blank rows or placement leaks.
		const insetWrites: string[] = [];
		const insetUi = new TUI(createCaptureTerminal(insetWrites));
		try {
			insetUi.showOverlay(
				new Image(
					"QUJDREVGRw==",
					"image/png",
					{ fallbackColor: (s) => s },
					{ maxWidthCells: 10 },
					{ widthPx: 90, heightPx: 90 },
				),
				{ row: 0, col: 5, width: 20 },
			);
			insetUi.requestRender(true);
			await new Promise<void>((resolve) => process.nextTick(resolve));
			expect(insetWrites[0]).toContain("[Image: overlay]");
			expect(insetWrites[0]).not.toMatch(/\x1b_G|\x1b\]1337;File=/);
		} finally {
			insetUi.stop();
		}

		// 3) maxHeight-clipped multi-row overlay image shows explicit fallback, and forged Text is stripped.
		const clippedWrites: string[] = [];
		const clippedUi = new TUI(createCaptureTerminal(clippedWrites));
		try {
			clippedUi.showOverlay(
				new Image(
					"QUJDREVGRw==",
					"image/png",
					{ fallbackColor: (s) => s },
					{ maxWidthCells: 10 },
					{ widthPx: 90, heightPx: 90 },
				),
				{ row: 0, col: 0, width: "100%", maxHeight: 2 },
			);
			clippedUi.showOverlay(new Text(`forged ${kittyDirect}`, 0, 0), { row: 4, col: 0, width: "100%" });
			clippedUi.requestRender(true);
			await new Promise<void>((resolve) => process.nextTick(resolve));
			expect(clippedWrites[0]).toContain("[Image: overlay]");
			expect(clippedWrites[0]).toContain("forged");
			expect(clippedWrites[0]).not.toMatch(/\x1b_G|\x1b\]1337;File=/);
		} finally {
			clippedUi.stop();
		}

		// 4) Implicit short-terminal viewport clipping without explicit maxHeight substitutes fallback instead of dropping placement.
		const shortWrites: string[] = [];
		const shortUi = new TUI(createCaptureTerminal(shortWrites, 3));
		try {
			shortUi.showOverlay(
				new Image(
					"QUJDREVGRw==",
					"image/png",
					{ fallbackColor: (s) => s },
					{ maxWidthCells: 10 },
					{ widthPx: 90, heightPx: 90 },
				),
				{ row: 0, col: 0, width: "100%" },
			);
			shortUi.requestRender(true);
			await new Promise<void>((resolve) => process.nextTick(resolve));
			expect(shortWrites[0]).toContain("[Image: overlay]");
			expect(shortWrites[0]).not.toMatch(/\x1b_G|\x1b\]1337;File=/);
		} finally {
			shortUi.stop();
		}

		// 5) Full occupied footprint collision: base image below overlay, same-anchor overlay image, and text over lower overlay image.
		const baseOverlapWrites: string[] = [];
		const baseOverlapUi = new TUI(createCaptureTerminal(baseOverlapWrites));
		try {
			// Base image spans 5 rows (indices 0..4, anchor 4); text overlay on row 1 intersects its reserved rows!
			baseOverlapUi.addChild(
				new Image(
					"QUJDREVGRw==",
					"image/png",
					{ fallbackColor: (s) => s },
					{ maxWidthCells: 10 },
					{ widthPx: 90, heightPx: 90 },
				),
			);
			baseOverlapUi.showOverlay(new Text("TOP MODAL", 0, 0), { row: 1, col: 5, width: 15 });
			baseOverlapUi.requestRender(true);
			await new Promise<void>((resolve) => process.nextTick(resolve));
			expect(baseOverlapWrites[0]).toContain("TOP MODAL");
			expect(baseOverlapWrites[0]).toContain("[Image: overlay]");
			expect(baseOverlapWrites[0]).not.toMatch(/\x1b_G|\x1b\]1337;File=/);
		} finally {
			baseOverlapUi.stop();
		}

		const sameAnchorWrites: string[] = [];
		const sameAnchorUi = new TUI(createCaptureTerminal(sameAnchorWrites));
		try {
			sameAnchorUi.addChild(
				new Image(
					"QUJDREVGRw==",
					"image/png",
					{ fallbackColor: (s) => s },
					{ maxWidthCells: 10 },
					{ widthPx: 90, heightPx: 90 },
				),
			);
			sameAnchorUi.showOverlay(
				new Image(
					"QUJDREVGRw==",
					"image/png",
					{ fallbackColor: (s) => s },
					{ maxWidthCells: 10 },
					{ widthPx: 90, heightPx: 90 },
				),
				{ row: 0, col: 0, width: "100%" },
			);
			sameAnchorUi.requestRender(true);
			await new Promise<void>((resolve) => process.nextTick(resolve));
			// Same-row overlay image demotes the base image instead of being skipped, leaving one placement.
			expect(sameAnchorWrites[0]!.match(/\x1b_Ga=T/g)).toHaveLength(1);

			// Adding a higher text overlay on row 1 intersects overlay image's reserved row: demotes it to fallback.
			sameAnchorUi.showOverlay(new Text("ABOVE", 0, 0), { row: 1, col: 10, width: 12 });
			sameAnchorUi.requestRender(true);
			await new Promise<void>((resolve) => process.nextTick(resolve));
			const combined = sameAnchorWrites.slice(1).join("");
			expect(combined).toContain("ABOVE");
			expect(combined).toContain("[Image: overlay]");
			expect(combined).not.toMatch(/\x1b_Ga=T/);
		} finally {
			sameAnchorUi.stop();
		}

		// 6a) Demoted base image straddling viewportStart places its fallback on a visible on-screen row (never in scrollback).
		const straddleWrites: string[] = [];
		const straddleUi = new TUI(createCaptureTerminal(straddleWrites, 6));
		try {
			// 3 text lines (0..2) + 5-row Image (rows 3..7, anchor 7) + 2 text lines (8..9) = 10 rows; viewportStart = 4.
			straddleUi.addChild(new Text("scroll-0\nscroll-1\nscroll-2", 0, 0));
			straddleUi.addChild(
				new Image(
					"QUJDREVGRw==",
					"image/png",
					{ fallbackColor: (s) => s },
					{ maxWidthCells: 10 },
					{ widthPx: 90, heightPx: 90 },
				),
			);
			straddleUi.addChild(new Text("tail-8\ntail-9", 0, 0));
			// Text overlay on viewport row 1 (buffer row 5) intersects image [3..7]; fallback must land at buffer row 4 (visible).
			straddleUi.showOverlay(new Text("COVER-5", 0, 0), { row: 1, col: 5, width: 12 });
			straddleUi.requestRender(true);
			await new Promise<void>((resolve) => process.nextTick(resolve));
			const renderedRows = straddleWrites[0]!.split("\r\n");
			const onScreenText = renderedRows.slice(4).join("\n");
			expect(renderedRows[3]).not.toContain("[Image: overlay]");
			expect(onScreenText).toContain("[Image: overlay]");
			expect(onScreenText).toContain("COVER-5");
			expect(onScreenText).not.toMatch(/\x1b_Ga=T/);
		} finally {
			straddleUi.stop();
		}

		// 6b) Bottom margin without explicit maxHeight clips overlay image cleanly to explicit fallback.
		const marginWrites: string[] = [];
		const marginUi = new TUI(createCaptureTerminal(marginWrites, 6));
		try {
			marginUi.showOverlay(
				new Image(
					"QUJDREVGRw==",
					"image/png",
					{ fallbackColor: (s) => s },
					{ maxWidthCells: 10 },
					{ widthPx: 90, heightPx: 90 },
				),
				{ row: 0, col: 0, width: "100%", margin: { bottom: 2 } },
			);
			marginUi.requestRender(true);
			await new Promise<void>((resolve) => process.nextTick(resolve));
			expect(marginWrites[0]).toContain("[Image: overlay]");
			expect(marginWrites[0]).not.toMatch(/\x1b_G|\x1b\]1337;File=/);
		} finally {
			marginUi.stop();
		}

		// 6c) Stacked overlays keep the demoted span fallback on a still-visible uncovered row when a higher overlay
		// overwrites the row that would otherwise host the fallback.
		const stackedWrites: string[] = [];
		const stackedUi = new TUI(createCaptureTerminal(stackedWrites, 6));
		try {
			// Base image spans rows 0..4 (anchor row 4). Overlay 1 covers row 2; overlay 2 covers row 0.
			stackedUi.addChild(
				new Image(
					"QUJDREVGRw==",
					"image/png",
					{ fallbackColor: (s) => s },
					{ maxWidthCells: 10 },
					{ widthPx: 90, heightPx: 90 },
				),
			);
			stackedUi.showOverlay(new Text("OVER-MID", 0, 0), { row: 2, col: 0, width: 40 });
			stackedUi.showOverlay(new Text("OVER-TOP", 0, 0), { row: 0, col: 0, width: 40 });
			stackedUi.requestRender(true);
			await new Promise<void>((resolve) => process.nextTick(resolve));
			const stackedRows = stackedWrites[0]!.split("\r\n");
			expect(stackedRows[0]).toContain("OVER-TOP");
			expect(stackedRows[1]).toContain("[Image: overlay]");
			expect(stackedRows[2]).toContain("OVER-MID");
			expect(stackedWrites[0]).not.toMatch(/\x1b_Ga=T/);
		} finally {
			stackedUi.stop();
		}

		// 6d) Pre-clipped lower overlay image keeps its fallback across remaining visible rows when covered by a higher overlay.
		const clippedStackWrites: string[] = [];
		const clippedStackUi = new TUI(createCaptureTerminal(clippedStackWrites, 6));
		try {
			clippedStackUi.showOverlay(
				new Image(
					"QUJDREVGRw==",
					"image/png",
					{ fallbackColor: (s) => s },
					{ maxWidthCells: 10 },
					{ widthPx: 90, heightPx: 90 },
				),
				{ row: 0, col: 0, width: "100%", maxHeight: 4 },
			);
			clippedStackUi.showOverlay(new Text("TOP-MASK", 0, 0), { row: 0, col: 0, width: 40 });
			clippedStackUi.requestRender(true);
			await new Promise<void>((resolve) => process.nextTick(resolve));
			const clippedRows = clippedStackWrites[0]!.split("\r\n");
			expect(clippedRows[0]).toContain("TOP-MASK");
			expect(clippedRows[1]).toContain("[Image: overlay]");
			expect(clippedStackWrites[0]).not.toMatch(/\x1b_G|\x1b\]1337;File=/);
		} finally {
			clippedStackUi.stop();
		}

		// 6e) Horizontally inset overlay image rejected by canCompositeOverlayImage still defers its fallback across
		// remaining visible rows when an upper full-width overlay covers the anchor row.
		const insetStackWrites: string[] = [];
		const insetStackUi = new TUI(createCaptureTerminal(insetStackWrites, 6));
		try {
			insetStackUi.showOverlay(
				new Image(
					"QUJDREVGRw==",
					"image/png",
					{ fallbackColor: (s) => s },
					{ maxWidthCells: 10 },
					{ widthPx: 90, heightPx: 90 },
				),
				{ row: 0, col: 5, width: 20 },
			);
			insetStackUi.showOverlay(new Text("COVER-ROW-4", 0, 0), { row: 4, col: 0, width: 40 });
			insetStackUi.requestRender(true);
			await new Promise<void>((resolve) => process.nextTick(resolve));
			const insetRows = insetStackWrites[0]!.split("\r\n");
			expect(insetRows[0]).toContain("[Image: overlay]");
			expect(insetRows[4]).toContain("COVER-ROW-4");
			expect(insetStackWrites[0]).not.toMatch(/\x1b_G|\x1b\]1337;File=/);
		} finally {
			insetStackUi.stop();
		}

		// 6f) Horizontally disjoint higher overlay never hides a bounded inset overlay image's fallback.
		const disjointWrites: string[] = [];
		const disjointUi = new TUI(createCaptureTerminal(disjointWrites, 6));
		try {
			disjointUi.showOverlay(
				new Image(
					"QUJDREVGRw==",
					"image/png",
					{ fallbackColor: (s) => s },
					{ maxWidthCells: 10 },
					{ widthPx: 90, heightPx: 90 },
				),
				{ row: 0, col: 5, width: 20 },
			);
			disjointUi.showOverlay(new Text("A\nB\nC\nD\nE", 0, 0), { row: 0, col: 30, width: 10 });
			disjointUi.requestRender(true);
			await new Promise<void>((resolve) => process.nextTick(resolve));
			const disjointRows = disjointWrites[0]!.split("\r\n");
			expect(disjointRows[0]).toContain("[Image: overlay]");
			expect(disjointRows[0]).toContain("A");
			expect(disjointWrites[0]).not.toMatch(/\x1b_G|\x1b\]1337;File=/);
		} finally {
			disjointUi.stop();
		}
	} finally {
		resetCapabilitiesCache();
	}
});

it("preserves trailing in-bounds CURSOR_MARKER in extractSegments during overlay compositing", () => {
	const extracted = extractSegments(`abc${CURSOR_MARKER}`, 5, 10, 5, true);
	expect(extracted.before).toBe(`abc${CURSOR_MARKER}`);
	expect(extracted.beforeWidth).toBe(3);
});

function createCaptureTerminal(writes: string[], rows = 10): Terminal {
	return {
		columns: 40,
		rows,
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
}

it("prioritizes matching items while preserving relevance for ties and the original list on clear", () => {
	const items = ["first match", "match", "absent"].map((value) => ({ value, label: value }));
	const list = new SelectList(items, 3, {
		selectedPrefix: String,
		selectedText: String,
		description: String,
		scrollInfo: String,
		noMatch: String,
	});
	list.setFilter("match");
	expect(list.getSelectedItem()).toBe(items[1]);
	list.compareMatches = (a, b) => a.value.localeCompare(b.value);
	list.setFilter("match");
	expect(list.getSelectedItem()).toBe(items[0]);
	expect(list.render(50)).toHaveLength(2);
	list.compareMatches = () => 0;
	list.setFilter("match");
	expect(list.getSelectedItem()).toBe(items[1]);
	list.setFilter("");
	expect(list.getSelectedItem()).toBe(items[0]);
});

it("pads selected commands once with or without a description column", () => {
	const selectedText = vi.fn((text: string) => text);
	const list = new SelectList([{ value: "x", label: "界", description: "details" }], 1, {
		selectedPrefix: String,
		selectedText,
		description: () => "unselected",
		scrollInfo: String,
		noMatch: String,
	});
	const narrow = list.render(16)[0]!;
	const wide = list.render(64)[0]!;
	expect(narrow.trimEnd()).toBe("→ 界");
	expect(wide.trimEnd()).toMatch(/^→ 界 +details$/);
	expect([visibleWidth(narrow), visibleWidth(wide)]).toEqual([16, 64]);
	expect(selectedText.mock.calls).toEqual([[narrow], [wide]]);
});

it("keeps labels and descriptions aligned, pages without wrapping and lets arrows wrap", () => {
	const items = Array.from({ length: 8 }, (_, index) => ({
		value: String(index),
		label: index === 0 ? "界" : `item ${index}`,
		description: "available",
	}));
	const list = new SelectList(
		items,
		3,
		{
			selectedPrefix: () => ">> ",
			selectedText: String,
			description: String,
			scrollInfo: String,
			noMatch: String,
		},
		{ minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 32 },
	);
	const [first, second] = list.render(28);
	expect(first).toContain(">> 界");
	for (const line of [first!, second!]) {
		expect(line).toContain("available");
		expect(visibleWidth(line.split("available")[0]!)).toBe(15);
	}
	list.handleInput("\x1b[6~");
	expect(list.getSelectedItem()).toBe(items[3]);
	expect(list.render(4).at(-1)).toBe("4/8");
	for (const key of ["\x1b[6~", "\x1b[6~", "\x1b[6~"]) list.handleInput(key);
	expect(list.getSelectedItem()).toBe(items[7]);
	list.handleInput("\x1b[B");
	expect(list.getSelectedItem()).toBe(items[0]);
	list.handleInput("\x1b[5~");
	expect(list.getSelectedItem()).toBe(items[0]);
	list.setFilter("missing");
	list.handleInput("\x1b[A");
	expect(list.getSelectedItem()).toBeNull();
	for (const width of [1, 2, 4, 12]) expect(list.render(width).every((row) => visibleWidth(row) <= width)).toBe(true);
});

it("reserves a settings value column and pages by the choices left after wrapped instructions", () => {
	const change = vi.fn();
	const items = Array.from({ length: 9 }, (_, index) => ({
		id: String(index),
		label: index === 0 ? "A very long setting label beyond the column" : "界",
		currentValue: "off",
		values: ["off", "on"],
		valueLabels: { off: "Não", on: "Sim" },
		description: "First\nSecond\nThird\nFourth",
	}));
	const list = new SettingsList(
		items,
		5,
		{
			label: String,
			value: String,
			selectedRow: String,
			cursor: ">>> ",
			hint: String,
			description: String,
		},
		change,
		vi.fn(),
	);
	const rows = list.render(23);
	expect(rows[0]).toContain("…");
	expect(rows[0]).toContain("Não");
	expect(rows[1]).toContain("Não");
	expect(visibleWidth(rows[0]!.split("Não")[0]!)).toBe(visibleWidth(rows[1]!.split("Não")[0]!));
	expect(rows.join("\n")).toContain("Fourth");
	expect(rows[3]).toContain("(1/9)");
	list.handleInput("\x1b[6~");
	list.handleInput("\r");
	expect(change).toHaveBeenCalledExactlyOnceWith("3", "on");
	expect(list.render(23).join("\n")).toContain("Sim");
	for (const width of [1, 3, 6, 12, 23])
		expect(list.render(width).every((row) => visibleWidth(row) <= width)).toBe(true);
});

it("positions overlays in the remaining space and centers invalid percentages regardless of anchor", async () => {
	const writes: string[] = [];
	const ui = new TUI(createCaptureTerminal(writes));
	try {
		const options = {
			width: "25%",
			margin: { top: 1, bottom: 1, left: 2, right: 2 },
			anchor: "bottom-right",
		} as const;
		ui.showOverlay(new Text("valid", 0, 0), { ...options, row: "100%", col: "12.5%" });
		ui.showOverlay(new Text("fallback", 0, 0), { ...options, row: "-1%", col: "-1%" });
		ui.requestRender(true);
		await new Promise<void>((resolve) => process.nextTick(resolve));
		const rows = writes[0]!.split("\r\n");
		expect(rows[8]).toContain("valid");
		expect(visibleWidth(rows[8]!.split("valid")[0]!)).toBe(5);
		expect(rows[4]).toContain("fallback");
		expect(visibleWidth(rows[4]!.split("fallback")[0]!)).toBe(15);
	} finally {
		ui.stop();
	}
});

it("prevents components returning embedded newlines from splitting logical TUI rows", async () => {
	const writes: string[] = [];
	const ui = new TUI(createCaptureTerminal(writes));
	try {
		ui.addChild({
			invalidate() {},
			render: () => ["first\nsecond", "ok"],
		});
		ui.requestRender(true);
		await new Promise<void>((resolve) => process.nextTick(resolve));

		expect(writes).toHaveLength(1);
		expect(writes[0]?.split("\r\n")).toHaveLength(2);
		expect(writes[0]).toContain("first second");
	} finally {
		ui.stop();
	}
});

it("normalizes base rows before cursor marker calculation and overlay compositing", async () => {
	const writes: string[] = [];
	const ui = new TUI(createCaptureTerminal(writes));
	try {
		ui.addChild({
			invalidate() {},
			render: () => [`ab\nc${CURSOR_MARKER}`],
		});
		ui.showOverlay(
			{
				invalidate() {},
				render: () => ["OVR\nLINE"],
			},
			{ row: 0, col: 10, width: 12 },
		);
		ui.requestRender(true);
		await new Promise<void>((resolve) => process.nextTick(resolve));

		const rows = writes[0]!.split("\r\n");
		expect(rows).toHaveLength(10);
		expect(rows[0]).toContain("ab c");
		expect(rows[0]).toContain("OVR LINE");
		expect(rows.every((row) => !row.includes("\n") && !row.includes(CURSOR_MARKER))).toBe(true);
		expect(writes[1]).toContain("\x1b[5G");
	} finally {
		ui.stop();
	}
});

it("measures blockquote prefix width under ambiguous-wide mode so content wraps instead of clipping", () => {
	const previousWide = getAmbiguousWidthMode();
	const identity = (text: string) => text;
	const theme: MarkdownTheme = {
		heading: identity,
		link: identity,
		linkUrl: identity,
		code: identity,
		codeBlock: identity,
		codeBlockBorder: identity,
		quote: identity,
		quoteBorder: identity,
		hr: identity,
		listBullet: identity,
		bold: identity,
		italic: identity,
		strikethrough: identity,
		underline: identity,
	};
	setAmbiguousWidthMode(true);
	try {
		const width = 12;
		const md = new Markdown("> alpha beta", 0, 0, theme);
		const rows = md.render(width);
		for (const row of rows) {
			expect(visibleWidth(row)).toBeLessThanOrEqual(width);
		}
		expect(rows.join(" ")).toContain("alpha");
		expect(rows.join(" ")).toContain("beta");
		expect(rows.length).toBeGreaterThanOrEqual(2);

		const narrowWidth = 4;
		const narrowQuote = new Markdown("> 漢", 0, 0, theme);
		const narrowRows = narrowQuote.render(narrowWidth);
		for (const row of narrowRows) {
			expect(visibleWidth(row)).toBeLessThanOrEqual(narrowWidth);
		}
		expect(narrowRows.join("")).toContain("漢");
	} finally {
		setAmbiguousWidthMode(previousWide);
	}
});

it("moves a twice-clipped image fallback past an opaque layer without restoring image trust", () => {
	const image = `\x1b[3A${encodeKitty("QUJDREVGRw==", { columns: 10, rows: 4, imageId: 7, moveCursor: false })}`;
	const source = ["", "", "", image];
	markTrustedImageRow(source, 3, image);
	const first = sliceOverlayRowsPreservingImageMeta(source, 3);
	const cropped = sliceOverlayRowsPreservingImageMeta(first, 2, 1);
	expect(cropped).toEqual([overlayImageFallbackText(), ""]);
	const result = ["", ""];
	compositeOverlayLayers(
		result,
		[
			{ overlayLines: cropped, row: 0, col: 0, w: 20 },
			{ overlayLines: ["top layer"], row: 0, col: 0, w: 20 },
		],
		0,
		20,
		(_, row) => row,
	);
	expect(result).toEqual(["top layer", overlayImageFallbackText()]);
	expect(isTrustedImageRow(result, 1)).toBe(false);
});
