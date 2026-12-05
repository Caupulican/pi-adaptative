/** Incremental per-row frame caches for TUI normalization, line resets, widths, and Kitty IDs. */

import { isTrustedImageRow, markTrustedImageRow, normalizeRenderedRows } from "./terminal-image.ts";
import { paintChangedTerminalRows } from "./terminal-render-diff.ts";
import { CURSOR_MARKER } from "./tui.ts";
import { normalizeTerminalOutput } from "./utils.ts";

const KITTY_SEQUENCE_PREFIX = "\x1b_G";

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
	private prevRawLines: readonly string[] = [];
	private prevRawTrusted: boolean[] = [];
	private prevNormalizedLines: string[] = [];
	private prevNormalizedForReset: string[] = [];
	private prevCursorMarkerRow = -1;
	private rowKittyIds: number[] = [];
	private kittyRowCount = 0;
	public rowWidths: number[] = [];

	/** Normalize rendered rows while reusing normalized strings for reference-identical unchanged rows. */
	normalizeRows(rawLines: readonly string[], overlayActive: boolean): string[] {
		if (overlayActive) {
			this.prevRawLines = [];
			this.prevRawTrusted = [];
			this.prevNormalizedLines = [];
			return normalizeRenderedRows(rawLines, (l) => normalizeTerminalOutput(l, { preserveCursorMarker: true }));
		}

		const normalized = new Array<string>(rawLines.length);
		const rawTrusted = new Array<boolean>(rawLines.length);
		const prevRaw = this.prevRawLines;
		const prevTrusted = this.prevRawTrusted;
		const prevNormalized = this.prevNormalizedLines;

		for (let i = 0; i < rawLines.length; i++) {
			const line = rawLines[i]!;
			const trusted = isTrustedImageRow(rawLines, i, line);
			rawTrusted[i] = trusted;
			if (trusted) {
				normalized[i] = line;
				markTrustedImageRow(normalized, i, line);
			} else if (i < prevRaw.length && !prevTrusted[i] && line === prevRaw[i]) {
				normalized[i] = prevNormalized[i]!;
			} else {
				normalized[i] = normalizeTerminalOutput(line, { preserveCursorMarker: true });
			}
		}

		this.prevRawLines = rawLines;
		this.prevRawTrusted = rawTrusted;
		this.prevNormalizedLines = normalized;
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

	/** Expand `lastChanged` to cover any previously rendered Kitty image rows below `firstChanged`. */
	expandLastChangedForKittyImages(firstChanged: number, lastChanged: number, previousLength: number): number {
		if (this.kittyRowCount === 0) return lastChanged;
		let expanded = lastChanged;
		for (let i = firstChanged; i < previousLength; i++) {
			if ((this.rowKittyIds[i] ?? 0) > 0) {
				expanded = Math.max(expanded, i);
			}
		}
		return expanded;
	}

	/** Collect unique Kitty image IDs across `[firstChanged .. maxLine]` using cached row IDs. */
	collectChangedKittyImageIds(firstChanged: number, lastChanged: number, previousLength: number): number[] {
		if (this.kittyRowCount === 0 || firstChanged < 0 || lastChanged < firstChanged) return [];
		const ids: number[] = [];
		const maxLine = Math.min(lastChanged, previousLength - 1);
		for (let i = firstChanged; i <= maxLine; i++) {
			const id = this.rowKittyIds[i] ?? 0;
			if (id > 0 && !ids.includes(id)) {
				ids.push(id);
			}
		}
		return ids;
	}

	/** Update cached Kitty image IDs from `startRow` onward and return the active ID set. */
	commitKittyImageIds(lines: readonly string[], startRow: number): Set<number> {
		const prevLen = this.rowKittyIds.length;
		if (lines.length < prevLen) {
			for (let i = lines.length; i < prevLen; i++) {
				if ((this.rowKittyIds[i] ?? 0) > 0) this.kittyRowCount--;
			}
		}
		this.rowKittyIds.length = lines.length;

		const from = Math.max(0, startRow);
		for (let i = from; i < lines.length; i++) {
			const prevId = i < prevLen ? (this.rowKittyIds[i] ?? 0) : 0;
			const nextId = extractKittyImageId(lines[i]!);
			if (prevId === 0 && nextId > 0) this.kittyRowCount++;
			else if (prevId > 0 && nextId === 0) this.kittyRowCount--;
			this.rowKittyIds[i] = nextId;
		}

		const ids = new Set<number>();
		if (this.kittyRowCount > 0) {
			for (let i = 0; i < this.rowKittyIds.length; i++) {
				const id = this.rowKittyIds[i]!;
				if (id > 0) ids.add(id);
			}
		}
		return ids;
	}
}
