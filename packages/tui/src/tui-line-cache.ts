/** Incremental per-row frame caches for TUI normalization, line resets, widths, and Kitty IDs. */

import {
	deleteKittyImage,
	isTrustedImageRow,
	markTrustedImageRow,
	normalizeRenderedRows,
	trustedImageRowOffset,
} from "./terminal-image.ts";
import { paintChangedTerminalRows } from "./terminal-render-diff.ts";
import { CURSOR_MARKER } from "./tui.ts";
import { normalizeTerminalOutput } from "./utils.ts";

const KITTY_SEQUENCE_PREFIX = "\x1b_G";
export const MAX_SAVED_KITTY_IDS = 4096;

/** Extract the first valid Kitty graphics image ID (`i=<uint32>`) from a rendered row, or `0` if none. */
export function extractKittyImageId(line: string): number {
	const sequenceStart = line.indexOf(KITTY_SEQUENCE_PREFIX);
	if (sequenceStart === -1) return 0;

	const paramsStart = sequenceStart + KITTY_SEQUENCE_PREFIX.length;
	const paramsEnd = line.indexOf(";", paramsStart);
	if (paramsEnd === -1) return 0;

	const params = line.slice(paramsStart, paramsEnd);
	for (const param of params.split(",")) {
		const eqIndex = param.indexOf("=");
		if (eqIndex !== 1 || param.charCodeAt(0) !== 0x69 /* 'i' */) continue;
		const id = Number(param.slice(2));
		if (Number.isInteger(id) && id > 0 && id <= 0xffffffff) {
			return id;
		}
	}
	return 0;
}

/**
 * Caches per-row normalization, reset-suffixed strings, rendered widths, and Kitty image IDs across frames
 * so unchanged scrollback rows are reused by reference without O(N) string scans per tick.
 */
export class TuiFrameLineCache {
	private prevRawLines: (string | undefined)[] = [];
	private prevNormalizedLines: string[] = [];
	private prevNormalizedForReset: string[] = [];
	private prevCursorMarkerRow = -1;
	private readonly kittyPlacements = new Map<number, { id: number; top: number }>();
	private savedKittyIds: Set<number> | undefined = new Set();
	public rowWidths: number[] = [];

	/** Normalize rendered rows while reusing normalized strings for reference-identical unchanged rows. */
	normalizeRows(rawLines: readonly string[], overlayActive: boolean): string[] {
		// Only ordinary rows reach the callback. Leave a hole for trusted placements so identical
		// untrusted bytes on the next frame cannot inherit a producer's terminal commands.
		const raw = overlayActive ? undefined : new Array<string | undefined>(rawLines.length);
		const normalized = normalizeRenderedRows(rawLines, (line, index) => {
			if (raw) {
				raw[index] = line;
				if (this.prevRawLines[index] === line) return this.prevNormalizedLines[index]!;
			}
			return normalizeTerminalOutput(line, { preserveCursorMarker: true });
		});
		this.prevRawLines = raw ?? [];
		this.prevNormalizedLines = raw ? normalized : [];
		return normalized;
	}

	/** Apply line-end resets, reusing `previousResetLines[i]` pointers for unchanged non-cursor rows. */
	applyLineResets(
		lines: string[],
		previousResetLines: readonly string[],
		cursorMarkerRow: number,
		cursorMarkerIndex: number,
		segmentReset: string,
		overlayActive: boolean,
	): string[] {
		const result = new Array<string>(lines.length);
		const canReuseReset = !overlayActive;
		const prevNorm = this.prevNormalizedForReset;
		const prevCursorRow = this.prevCursorMarkerRow;

		for (let i = 0; i < lines.length; i++) {
			const line = lines[i]!;
			const stripped =
				i === cursorMarkerRow
					? line.slice(0, cursorMarkerIndex) + line.slice(cursorMarkerIndex + CURSOR_MARKER.length)
					: line;
			const trusted = isTrustedImageRow(lines, i, stripped);
			if (trusted) {
				result[i] = stripped;
				markTrustedImageRow(result, i, stripped);
			} else if (
				canReuseReset &&
				i !== cursorMarkerRow &&
				i !== prevCursorRow &&
				i < prevNorm.length &&
				i < previousResetLines.length &&
				line === prevNorm[i] &&
				!isTrustedImageRow(previousResetLines, i)
			) {
				result[i] = previousResetLines[i]!;
			} else {
				result[i] = stripped + segmentReset;
			}
		}

		this.prevNormalizedForReset = overlayActive ? [] : lines;
		this.prevCursorMarkerRow = overlayActive ? -1 : cursorMarkerRow;
		return result;
	}

	/** Paint changed terminal rows using distinct previous/next row-width epochs and commit widths. */
	paintChangedRows(
		previous: readonly string[],
		next: readonly string[],
		start: number,
		end: number,
		width: number,
		insidePreviousViewport: boolean,
	): string {
		const nextWidths = this.rowWidths.slice(0, next.length);
		for (let i = nextWidths.length; i < next.length; i++) {
			nextWidths.push(-1);
		}
		const buffer = paintChangedTerminalRows(
			previous,
			next,
			start,
			end,
			width,
			insidePreviousViewport,
			this.rowWidths,
			nextWidths,
		);
		this.rowWidths = nextWidths;
		return buffer;
	}

	/** A Kitty deletion by ID affects every placement, even after its saved rows leave the frame cache. */
	preserveKittyImages(beforeRow: number): void {
		for (const [anchor, { id, top }] of this.kittyPlacements) {
			if (top >= beforeRow) continue;
			this.kittyPlacements.delete(anchor);
			if (!this.savedKittyIds) continue;
			this.savedKittyIds.add(id);
			// shortcut: stop by-ID reclamation once tracking fills, until a terminal exposes saved-placement lifetimes.
			if (this.savedKittyIds.size > MAX_SAVED_KITTY_IDS) this.savedKittyIds = undefined;
		}
	}

	kittyRepaint(first: number, last: number, viewportTop: number): { through: number; cleanup: string } {
		if (!this.kittyPlacements.size) return { through: last, cleanup: "" };
		if (viewportTop > 0) this.preserveKittyImages(viewportTop);
		const retained = new Set<number>();
		const replaced = new Set<number>();
		let through = last;
		for (const [anchor, { id, top }] of this.kittyPlacements) {
			if (anchor < first || top > through || top < viewportTop) {
				retained.add(id);
			} else {
				through = Math.max(through, anchor);
				replaced.add(id);
			}
		}
		let cleanup = "";
		for (const id of replaced) {
			if (this.savedKittyIds && !this.savedKittyIds.has(id) && !retained.has(id)) cleanup += deleteKittyImage(id);
		}
		return { through, cleanup };
	}

	/** Cache the trusted placement's whole footprint so partial images stay protected at the viewport seam. */
	commitKittyImageIds(lines: readonly string[], startRow: number): void {
		const start = Math.min(startRow, lines.length);
		for (const anchor of this.kittyPlacements.keys()) {
			if (anchor >= start) this.kittyPlacements.delete(anchor);
		}
		for (let anchor = start; anchor < lines.length; anchor++) {
			const id = extractKittyImageId(lines[anchor]!);
			if (!id) continue;
			const offset = trustedImageRowOffset(lines, anchor);
			if (offset !== undefined) this.kittyPlacements.set(anchor, { id, top: anchor - offset });
		}
	}
}
