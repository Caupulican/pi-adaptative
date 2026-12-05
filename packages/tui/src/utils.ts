import { eastAsianWidth } from "get-east-asian-width";
import { AnsiCodeTracker, scanAnsiLength, tryAnsiAsciiWidth, updateTrackerFromText } from "./ansi-tracker.ts";
import {
	CURSOR_MARKER_SEQUENCE,
	extractAnsiCode,
	findTextRunEnd,
	normalizeTerminalOutput,
	sanitizeTerminalLine,
} from "./terminal-line-sanitize.ts";

export { extractAnsiCode, normalizeTerminalOutput, sanitizeTerminalLine };

// segmenters (shared instance)
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

/**
 * Get the shared grapheme segmenter instance.
 */
export function getGraphemeSegmenter(): Intl.Segmenter {
	return graphemeSegmenter;
}

/**
 * Get the shared word segmenter instance.
 */
export function getWordSegmenter(): Intl.Segmenter {
	return wordSegmenter;
}

/**
 * Check if a grapheme cluster (after segmentation) could possibly be an RGI emoji.
 * This is a fast heuristic to avoid the expensive rgiEmojiRegex test.
 * The tested Unicode blocks are deliberately broad to account for future
 * Unicode additions.
 */
function couldBeEmoji(segment: string): boolean {
	const cp = segment.codePointAt(0)!;
	return (
		(cp >= 0x1f000 && cp <= 0x1fbff) || // Emoji and Pictograph
		(cp >= 0x2300 && cp <= 0x23ff) || // Misc technical
		(cp >= 0x2600 && cp <= 0x27bf) || // Misc symbols, dingbats
		(cp >= 0x2b50 && cp <= 0x2b55) || // Specific stars/circles
		segment.includes("\uFE0F") || // Contains VS16 (emoji presentation selector)
		segment.length > 2 // Multi-codepoint sequences (ZWJ, skin tones, etc.)
	);
}

// Regexes for character classification (same as string-width library)
const zeroWidthRegex = /^(?:\p{Default_Ignorable_Code_Point}|\p{Control}|\p{Mark}|\p{Surrogate})+$/v;
const leadingNonPrintingRegex = /^[\p{Default_Ignorable_Code_Point}\p{Control}\p{Format}\p{Mark}\p{Surrogate}]+/v;
const rgiEmojiRegex = /^\p{RGI_Emoji}$/v;

// Cache for non-ASCII strings
const WIDTH_CACHE_SIZE = 4096;
const widthCache = new Map<string, number>();

// East Asian ambiguous characters (·, …, ●, box drawing, ...) occupy one column on most
// terminals but two columns on CJK-context terminals (e.g. a Windows console with a CJK
// codepage/font). The mode must match the terminal's actual rendering: differential
// rendering assumes one physical row per logical line, so an under-counted line auto-wraps
// and every cursor move after it lands one row short, leaving stale frames on screen.
// Detected at runtime via a cursor-position probe (see TUI.queryAmbiguousWidth).
let ambiguousAsWide = false;

/** Set how East Asian ambiguous characters are counted. Invalidates cached widths. */
export function setAmbiguousWidthMode(wide: boolean): void {
	if (ambiguousAsWide === wide) return;
	ambiguousAsWide = wide;
	widthCache.clear();
}

export function getAmbiguousWidthMode(): boolean {
	return ambiguousAsWide;
}

function isPrintableAscii(str: string): boolean {
	for (let i = 0; i < str.length; i++) {
		const code = str.charCodeAt(i);
		if (code < 0x20 || code > 0x7e) {
			return false;
		}
	}
	return true;
}

function movePendingParts(target: string[], pending: string[]): void {
	for (const part of pending) target.push(part);
	pending.length = 0;
}

interface PrefixScanResult {
	text: string;
	width: number;
	totalWidth: number;
	overflowed: boolean;
}

function tryScanAnsiAsciiPrefix(text: string, keepWidth: number, stopAfterWidth: number): PrefixScanResult | null {
	let width = 0;
	let totalWidth = 0;
	let keepEnd = 0;
	let keeping = true;
	let i = 0;

	while (i < text.length) {
		const code = text.charCodeAt(i);
		if (code >= 0x20 && code <= 0x7e) {
			if (keeping && width + 1 <= keepWidth) {
				width++;
				keepEnd = i + 1;
			} else {
				keeping = false;
			}
			totalWidth++;
			i++;
			if (totalWidth > stopAfterWidth) {
				return { text: text.slice(0, keepEnd), width, totalWidth, overflowed: true };
			}
			continue;
		}
		if (code === 0x1b) {
			const ansiLen = scanAnsiLength(text, i);
			if (ansiLen === 0) return null;
			i += ansiLen;
			continue;
		}
		if (code === 0x09) {
			if (keeping && width + 3 <= keepWidth) {
				width += 3;
				keepEnd = i + 1;
			} else {
				keeping = false;
			}
			totalWidth += 3;
			i++;
			if (totalWidth > stopAfterWidth) {
				return { text: text.slice(0, keepEnd), width, totalWidth, overflowed: true };
			}
			continue;
		}
		return null;
	}

	return { text: text.slice(0, keepEnd), width, totalWidth, overflowed: false };
}

function scanTerminalPrefix(text: string, keepWidth: number, stopAfterWidth: number): PrefixScanResult {
	const asciiFast = tryScanAnsiAsciiPrefix(text, keepWidth, stopAfterWidth);
	if (asciiFast) return asciiFast;

	const parts: string[] = [];
	let width = 0;
	let totalWidth = 0;
	let keepContiguousPrefix = true;
	let overflowed = false;

	if (!text.includes("\x1b") && !text.includes("\t")) {
		for (const { segment } of graphemeSegmenter.segment(text)) {
			const segmentWidth = graphemeWidth(segment);
			if (keepContiguousPrefix && width + segmentWidth <= keepWidth) {
				parts.push(segment);
				width += segmentWidth;
			} else {
				keepContiguousPrefix = false;
			}
			totalWidth += segmentWidth;
			if (totalWidth > stopAfterWidth) {
				overflowed = true;
				break;
			}
		}
		return { text: parts.join(""), width, totalWidth, overflowed };
	}

	const pendingAnsi: string[] = [];
	let index = 0;

	while (index < text.length) {
		const ansi = extractAnsiCode(text, index);
		if (ansi) {
			pendingAnsi.push(ansi.code);
			index += ansi.length;
			continue;
		}

		if (text[index] === "\t") {
			if (keepContiguousPrefix && width + 3 <= keepWidth) {
				movePendingParts(parts, pendingAnsi);
				parts.push("\t");
				width += 3;
			} else {
				keepContiguousPrefix = false;
				pendingAnsi.length = 0;
			}
			totalWidth += 3;
			index++;
			if (totalWidth > stopAfterWidth) {
				overflowed = true;
				break;
			}
			continue;
		}

		const end = findTextRunEnd(text, index);
		for (const { segment } of graphemeSegmenter.segment(text.slice(index, end))) {
			const segmentWidth = graphemeWidth(segment);
			if (keepContiguousPrefix && width + segmentWidth <= keepWidth) {
				movePendingParts(parts, pendingAnsi);
				parts.push(segment);
				width += segmentWidth;
			} else {
				keepContiguousPrefix = false;
				pendingAnsi.length = 0;
			}

			totalWidth += segmentWidth;
			if (totalWidth > stopAfterWidth) {
				overflowed = true;
				break;
			}
		}
		if (overflowed) break;
		index = end;
	}

	return { text: parts.join(""), width, totalWidth, overflowed };
}

function truncateFragmentToWidth(text: string, maxWidth: number): { text: string; width: number } {
	if (maxWidth <= 0 || text.length === 0) {
		return { text: "", width: 0 };
	}

	if (isPrintableAscii(text)) {
		const clipped = text.slice(0, maxWidth);
		return { text: clipped, width: clipped.length };
	}

	const result = scanTerminalPrefix(text, maxWidth, maxWidth);
	return { text: result.text, width: result.width };
}

function finalizeTruncatedResult(
	prefix: string,
	prefixWidth: number,
	ellipsis: string,
	ellipsisWidth: number,
	maxWidth: number,
	pad: boolean,
): string {
	const reset = "\x1b[0m";
	const visibleWidth = prefixWidth + ellipsisWidth;
	let result: string;

	if (ellipsis.length > 0) {
		result = `${prefix}${reset}${ellipsis}${reset}`;
	} else {
		result = `${prefix}${reset}`;
	}

	return pad ? result + " ".repeat(Math.max(0, maxWidth - visibleWidth)) : result;
}

/**
 * Calculate the terminal width of a single grapheme cluster.
 * Based on code from the string-width library, but includes a possible-emoji
 * check to avoid running the RGI_Emoji regex unnecessarily.
 */
function graphemeWidth(segment: string): number {
	if (segment === "\t") {
		return 3;
	}

	// Zero-width clusters
	if (zeroWidthRegex.test(segment)) {
		return 0;
	}

	// Emoji check with pre-filter
	if (couldBeEmoji(segment) && rgiEmojiRegex.test(segment)) {
		return 2;
	}

	// Get base visible codepoint
	const base = segment.replace(leadingNonPrintingRegex, "");
	const cp = base.codePointAt(0);
	if (cp === undefined) {
		return 0;
	}

	// Regional indicator symbols (U+1F1E6..U+1F1FF) are often rendered as
	// full-width emoji in terminals, even when isolated during streaming.
	// Keep width conservative (2) to avoid terminal auto-wrap drift artifacts.
	if (cp >= 0x1f1e6 && cp <= 0x1f1ff) {
		return 2;
	}

	let width = eastAsianWidth(cp, { ambiguousAsWide });

	// Trailing halfwidth/fullwidth forms and AM vowels that segment with a base.
	if (segment.length > 1) {
		for (const char of segment.slice(1)) {
			const c = char.codePointAt(0)!;
			if (c >= 0xff00 && c <= 0xffef) {
				width += eastAsianWidth(c, { ambiguousAsWide });
			} else if (c === 0x0e33 || c === 0x0eb3) {
				width += 1;
			}
		}
	}

	return width;
}

/**
 * Calculate the visible width of a string in terminal columns.
 */
export function visibleWidth(str: string): number {
	if (str.length === 0) {
		return 0;
	}

	const asciiWidth = tryAnsiAsciiWidth(str);
	if (asciiWidth !== -1) {
		return asciiWidth;
	}

	const cached = widthCache.get(str);
	if (cached !== undefined) {
		widthCache.delete(str);
		widthCache.set(str, cached);
		return cached;
	}
	// Normalize: tabs to 3 spaces, strip ANSI escape codes
	let clean = str;
	if (str.includes("\t")) {
		clean = clean.replace(/\t/g, "   ");
	}
	if (clean.includes("\x1b")) {
		// Strip supported ANSI/OSC/APC escape sequences in one pass.
		// This covers CSI styling/cursor codes, OSC hyperlinks and prompt markers,
		// and APC sequences like CURSOR_MARKER.
		const strippedParts: string[] = [];
		let index = 0;
		while (index < clean.length) {
			const ansi = extractAnsiCode(clean, index);
			if (ansi) {
				index += ansi.length;
				continue;
			}
			const end = findTextRunEnd(clean, index);
			strippedParts.push(clean.slice(index, end));
			index = end;
		}
		clean = strippedParts.join("");
	}

	// Calculate width
	let width = 0;
	for (const { segment } of graphemeSegmenter.segment(clean)) {
		width += graphemeWidth(segment);
	}

	// Cache result
	if (widthCache.size >= WIDTH_CACHE_SIZE) {
		const firstKey = widthCache.keys().next().value;
		if (firstKey !== undefined) {
			widthCache.delete(firstKey);
		}
	}
	widthCache.set(str, width);

	return width;
}

/**
 * Split text into words while keeping ANSI codes attached.
 */
function splitIntoTokensWithAnsi(text: string): string[] {
	const tokens: string[] = [];
	let currentParts: string[] = [];
	const pendingAnsi: string[] = []; // ANSI codes waiting to be attached to next visible content
	let inWhitespace = false;
	let i = 0;

	while (i < text.length) {
		const ansiResult = extractAnsiCode(text, i);
		if (ansiResult) {
			// Hold ANSI codes separately - they'll be attached to the next visible char
			pendingAnsi.push(ansiResult.code);
			i += ansiResult.length;
			continue;
		}

		const char = text[i];
		const charIsSpace = char === " ";

		if (charIsSpace !== inWhitespace && currentParts.length > 0) {
			// Switching between whitespace and non-whitespace, push current token
			tokens.push(currentParts.join(""));
			currentParts = [];
		}

		// Attach any pending ANSI codes to this visible character
		movePendingParts(currentParts, pendingAnsi);

		inWhitespace = charIsSpace;
		let runEnd = i + 1;
		while (runEnd < text.length && text[runEnd] !== "\x1b" && (text[runEnd] === " ") === charIsSpace) {
			runEnd++;
		}
		currentParts.push(text.slice(i, runEnd));
		i = runEnd;
	}

	// Handle any remaining pending ANSI codes (attach to last token)
	movePendingParts(currentParts, pendingAnsi);
	if (currentParts.length > 0) tokens.push(currentParts.join(""));

	return tokens;
}

/**
 * Wrap text with ANSI codes preserved.
 *
 * ONLY does word wrapping - NO padding, NO background colors.
 * Returns lines where each line is <= width visible chars.
 * Active ANSI codes are preserved across line breaks.
 *
 * @param text - Text to wrap (may contain ANSI codes and newlines)
 * @param width - Maximum visible width per line
 * @returns Array of wrapped lines (NOT padded to width)
 */
const pooledWrapTracker = new AnsiCodeTracker();
let pooledWrapTrackerBusy = false;
const pooledWrapLineTracker = new AnsiCodeTracker();
let pooledWrapLineTrackerBusy = false;

export function wrapTextWithAnsi(text: string, width: number): string[] {
	if (!text) {
		return [""];
	}

	// Handle newlines by processing each line separately
	// Track ANSI state across lines so styles carry over after literal newlines
	const inputLines = text.split(/\r\n|\r|\n/);
	const result: string[] = [];
	const ownTracker = pooledWrapTrackerBusy;
	const tracker = ownTracker ? new AnsiCodeTracker() : pooledWrapTracker;
	if (!ownTracker) {
		pooledWrapTrackerBusy = true;
		tracker.clear();
	}

	try {
		for (const inputLine of inputLines) {
			// Prepend active ANSI codes from previous lines (except for first line)
			const prefix = result.length > 0 ? tracker.getActiveCodes() : "";
			const wrappedLines = wrapSingleLine(prefix + inputLine, width);
			for (const wrappedLine of wrappedLines) {
				result.push(wrappedLine);
			}
			// Update tracker with codes from this line for next iteration
			updateTrackerFromText(inputLine, tracker);
		}
	} finally {
		if (!ownTracker) {
			tracker.clear();
			pooledWrapTrackerBusy = false;
		}
	}

	return result.length > 0 ? result : [""];
}

function breakPlainAsciiWord(word: string, width: number): string[] {
	const lines: string[] = [];
	for (let start = 0; start < word.length; start += width) {
		lines.push(word.slice(start, start + width));
	}
	return lines;
}

function wrapSingleLine(line: string, width: number): string[] {
	if (!line) {
		return [""];
	}

	if (width > 0 && line.length > width * 4 && !line.includes(" ") && isPrintableAscii(line)) {
		return breakPlainAsciiWord(line, width);
	}

	const visibleLength = visibleWidth(line);
	if (visibleLength <= width) {
		return [line];
	}

	const wrapped: string[] = [];
	const ownTracker = pooledWrapLineTrackerBusy;
	const tracker = ownTracker ? new AnsiCodeTracker() : pooledWrapLineTracker;
	if (!ownTracker) {
		pooledWrapLineTrackerBusy = true;
		tracker.clear();
	}
	try {
		const tokens = splitIntoTokensWithAnsi(line);

		const currentParts: string[] = [];
		let currentVisibleLength = 0;

		for (const token of tokens) {
			const tokenVisibleLength = visibleWidth(token);
			const isWhitespace = token.trim() === "";

			// Token itself is too long - break it character by character
			if (tokenVisibleLength > width && !isWhitespace) {
				if (currentParts.length > 0) {
					// Add specific reset for underline only (preserves background)
					const lineEndReset = tracker.getLineEndReset();
					if (lineEndReset) currentParts.push(lineEndReset);
					wrapped.push(currentParts.join(""));
					currentParts.length = 0;
					currentVisibleLength = 0;
				}

				// Break long token - breakLongWord handles its own resets
				const broken = breakLongWord(token, width, tracker);
				for (let i = 0; i < broken.length - 1; i++) {
					wrapped.push(broken[i]!);
				}
				const finalBrokenLine = broken[broken.length - 1] ?? "";
				currentParts.push(finalBrokenLine);
				currentVisibleLength = visibleWidth(finalBrokenLine);
				continue;
			}

			// Check if adding this token would exceed width
			const totalNeeded = currentVisibleLength + tokenVisibleLength;

			if (totalNeeded > width && currentVisibleLength > 0) {
				// Trim trailing whitespace, then add underline reset (not full reset, to preserve background)
				let lineToWrap = currentParts.join("").trimEnd();
				const lineEndReset = tracker.getLineEndReset();
				if (lineEndReset) {
					lineToWrap += lineEndReset;
				}
				wrapped.push(lineToWrap);
				currentParts.length = 0;
				if (isWhitespace) {
					// Don't start new line with whitespace
					const activeCodes = tracker.getActiveCodes();
					if (activeCodes) currentParts.push(activeCodes);
					currentVisibleLength = 0;
				} else {
					const activeCodes = tracker.getActiveCodes();
					if (activeCodes) currentParts.push(activeCodes);
					currentParts.push(token);
					currentVisibleLength = tokenVisibleLength;
				}
			} else {
				// Add to current line
				currentParts.push(token);
				currentVisibleLength += tokenVisibleLength;
			}

			updateTrackerFromText(token, tracker);
		}

		const currentLine = currentParts.join("");
		if (currentLine) {
			// No reset at end of final line - let caller handle it
			wrapped.push(currentLine);
		}

		// Trailing whitespace can cause lines to exceed the requested width
		return wrapped.length > 0 ? wrapped.map((line) => line.trimEnd()) : [""];
	} finally {
		if (!ownTracker) {
			tracker.clear();
			pooledWrapLineTrackerBusy = false;
		}
	}
}

export const PUNCTUATION_REGEX = /[(){}[\]<>.,;:'"!?+\-=*/\\|&%^$#@~`]/;

/**
 * Check if a character is whitespace.
 */
export function isWhitespaceChar(char: string): boolean {
	return /\s/.test(char);
}

function flushBrokenWordLine(lines: string[], currentParts: string[], tracker: AnsiCodeTracker): string[] {
	const lineEndReset = tracker.getLineEndReset();
	if (lineEndReset) currentParts.push(lineEndReset);
	lines.push(currentParts.join(""));
	const activeCodes = tracker.getActiveCodes();
	return activeCodes ? [activeCodes] : [];
}

function finishBrokenWordLines(lines: string[], currentParts: string[]): string[] {
	const finalLine = currentParts.join("");
	if (finalLine) lines.push(finalLine);
	return lines.length > 0 ? lines : [""];
}

function breakLongWord(word: string, width: number, tracker: AnsiCodeTracker): string[] {
	if (width > 0 && isPrintableAscii(word)) {
		const activeCodes = tracker.getActiveCodes();
		const lineEndReset = tracker.getLineEndReset();
		const lines: string[] = [];
		for (let start = 0; start < word.length; start += width) {
			const isFinal = start + width >= word.length;
			lines.push(`${activeCodes}${word.slice(start, start + width)}${isFinal ? "" : lineEndReset}`);
		}
		return lines.length > 0 ? lines : [activeCodes];
	}

	const initialCodes = tracker.getActiveCodes();
	const lines: string[] = [];
	let currentParts = initialCodes ? [initialCodes] : [];
	let currentWidth = 0;

	if (width > 0 && tryAnsiAsciiWidth(word) >= 0) {
		let i = 0;
		while (i < word.length) {
			const code = word.charCodeAt(i);
			if (code === 0x1b) {
				const ansiLen = scanAnsiLength(word, i);
				if (ansiLen > 0) {
					currentParts.push(word.slice(i, i + ansiLen));
					tracker.processSlice(word, i, i + ansiLen);
					i += ansiLen;
					continue;
				}
			}
			const charWidth = code === 0x09 ? 3 : 1;
			if (currentWidth + charWidth > width) {
				currentParts = flushBrokenWordLine(lines, currentParts, tracker);
				currentWidth = 0;
			}
			if (code === 0x09) {
				currentParts.push("\t");
				currentWidth += 3;
				i++;
				continue;
			}
			let runEnd = i;
			const maxRun = width - currentWidth;
			while (runEnd < word.length && runEnd - i < maxRun) {
				const c = word.charCodeAt(runEnd);
				if (c < 0x20 || c > 0x7e) break;
				runEnd++;
			}
			currentParts.push(word.slice(i, runEnd));
			currentWidth += runEnd - i;
			i = runEnd;
		}
		return finishBrokenWordLines(lines, currentParts);
	}

	// First, separate ANSI codes from visible content
	// We need to handle ANSI codes specially since they're not graphemes
	let i = 0;
	const segments: Array<{ type: "ansi" | "grapheme"; value: string }> = [];

	while (i < word.length) {
		const ansiResult = extractAnsiCode(word, i);
		if (ansiResult) {
			segments.push({ type: "ansi", value: ansiResult.code });
			i += ansiResult.length;
		} else {
			const end = findTextRunEnd(word, i);
			// Segment this non-ANSI portion into graphemes
			const textPortion = word.slice(i, end);
			for (const seg of graphemeSegmenter.segment(textPortion)) {
				segments.push({ type: "grapheme", value: seg.segment });
			}
			i = end;
		}
	}

	// Now process segments
	for (const seg of segments) {
		if (seg.type === "ansi") {
			currentParts.push(seg.value);
			tracker.process(seg.value);
			continue;
		}

		const grapheme = seg.value;
		// Skip empty graphemes to avoid issues with string-width calculation
		if (!grapheme) continue;

		const graphemeWidth = visibleWidth(grapheme);

		if (currentWidth + graphemeWidth > width) {
			currentParts = flushBrokenWordLine(lines, currentParts, tracker);
			currentWidth = 0;
		}

		currentParts.push(grapheme);
		currentWidth += graphemeWidth;
	}

	return finishBrokenWordLines(lines, currentParts);
}

/**
 * Apply background color to a line, padding to full width.
 *
 * @param line - Line of text (may contain ANSI codes)
 * @param width - Total width to pad to
 * @param bgFn - Background color function
 * @returns Line with background applied and padded to width
 */
export function applyBackgroundToLine(line: string, width: number, bgFn: (text: string) => string): string {
	// Calculate padding needed
	const visibleLen = visibleWidth(line);
	const paddingNeeded = Math.max(0, width - visibleLen);
	const padding = " ".repeat(paddingNeeded);

	// Apply background to content + padding
	const withPadding = line + padding;
	return bgFn(withPadding);
}

/**
 * Truncate text to fit within a maximum visible width, adding ellipsis if needed.
 * Optionally pad with spaces to reach exactly maxWidth.
 * Properly handles ANSI escape codes (they don't count toward width).
 *
 * @param text - Text to truncate (may contain ANSI codes)
 * @param maxWidth - Maximum visible width
 * @param ellipsis - Ellipsis string to append when truncating (default: "...")
 * @param pad - If true, pad result with spaces to exactly maxWidth (default: false)
 * @returns Truncated text, optionally padded to exactly maxWidth
 */
export function truncateToWidth(
	text: string,
	maxWidth: number,
	ellipsis: string = "...",
	pad: boolean = false,
	preserveCursorMarker: boolean = false,
): string {
	if (maxWidth <= 0) {
		return "";
	}

	if (text.length === 0) {
		return pad ? " ".repeat(maxWidth) : "";
	}

	text = preserveCursorMarker
		? sanitizeTerminalLine(text, { preserveCursorMarker: true })
		: sanitizeTerminalLine(text);

	const ellipsisWidth = visibleWidth(ellipsis);
	if (ellipsisWidth >= maxWidth) {
		const textWidth = visibleWidth(text);
		if (textWidth <= maxWidth) {
			return pad ? text + " ".repeat(maxWidth - textWidth) : text;
		}

		const clippedEllipsis = truncateFragmentToWidth(ellipsis, maxWidth);
		if (clippedEllipsis.width === 0) {
			return pad ? " ".repeat(maxWidth) : "";
		}
		return finalizeTruncatedResult("", 0, clippedEllipsis.text, clippedEllipsis.width, maxWidth, pad);
	}

	if (isPrintableAscii(text)) {
		if (text.length <= maxWidth) {
			return pad ? text + " ".repeat(maxWidth - text.length) : text;
		}
		const targetWidth = maxWidth - ellipsisWidth;
		return finalizeTruncatedResult(text.slice(0, targetWidth), targetWidth, ellipsis, ellipsisWidth, maxWidth, pad);
	}

	const targetWidth = maxWidth - ellipsisWidth;
	const scanned = scanTerminalPrefix(text, targetWidth, maxWidth);
	if (!scanned.overflowed) {
		return pad ? text + " ".repeat(Math.max(0, maxWidth - scanned.totalWidth)) : text;
	}

	return finalizeTruncatedResult(scanned.text, scanned.width, ellipsis, ellipsisWidth, maxWidth, pad);
}

/** Clip or pad one terminal row to `width` cells and return both text and visible width. */
export function fitToWidthWithWidth(
	text: string,
	width: number,
	pad: boolean = false,
	preserveCursorMarker: boolean = false,
): { text: string; width: number } {
	if (width <= 0) return { text: "", width: 0 };
	if (isPrintableAscii(text)) {
		if (text.length === width) return { text, width };
		if (text.length < width) {
			return pad ? { text: text + " ".repeat(width - text.length), width } : { text, width: text.length };
		}
		return { text: text.slice(0, width), width };
	}
	const safe = preserveCursorMarker
		? sanitizeTerminalLine(text, { preserveCursorMarker: true })
		: sanitizeTerminalLine(text);
	const visible = visibleWidth(safe);
	if (visible === width) return { text: safe, width };
	if (visible < width) {
		return pad ? { text: safe + " ".repeat(width - visible), width } : { text: safe, width: visible };
	}
	const sliced = sliceWithWidth(safe, 0, width, true);
	// The slice may omit closing SGR codes; contain styles before padding or the next pane.
	const clipped = sliced.text.includes("\x1b") ? `${sliced.text}\x1b[0m` : sliced.text;
	if (!pad || sliced.width >= width) return { text: clipped, width: sliced.width };
	return { text: clipped + " ".repeat(width - sliced.width), width };
}

/** Clip or pad one terminal row to `width` cells, closing clipped styles without an ellipsis. */
export function fitToWidth(
	text: string,
	width: number,
	pad: boolean = false,
	preserveCursorMarker: boolean = false,
): string {
	return fitToWidthWithWidth(text, width, pad, preserveCursorMarker).text;
}

/**
 * Extract a range of visible columns from a line. Handles ANSI codes and wide chars.
 * @param strict - If true, exclude wide chars at boundary that would extend past the range
 */
export function sliceByColumn(line: string, startCol: number, length: number, strict = false): string {
	return sliceWithWidth(line, startCol, length, strict).text;
}

/** Like sliceByColumn but also returns the actual visible width of the result. */
export function sliceWithWidth(
	line: string,
	startCol: number,
	length: number,
	strict = false,
): { text: string; width: number } {
	if (length <= 0) return { text: "", width: 0 };
	if (isPrintableAscii(line)) {
		const start = Math.max(0, startCol);
		const end = Math.max(start, startCol + length);
		const text = line.slice(start, end);
		return { text, width: text.length };
	}
	const endCol = startCol + length;
	const resultParts: string[] = [];
	const pendingAnsi: string[] = [];
	let resultWidth = 0,
		currentCol = 0;

	walkStyledLine(
		line,
		(code) => {
			if (currentCol >= startCol && currentCol < endCol) resultParts.push(code);
			else if (currentCol < startCol) pendingAnsi.push(code);
		},
		(segment, w) => {
			const inRange = currentCol >= startCol && currentCol < endCol;
			const fits = !strict || currentCol + w <= endCol;
			if (inRange && fits) {
				movePendingParts(resultParts, pendingAnsi);
				resultParts.push(segment);
				resultWidth += w;
			}
			currentCol += w;
			return currentCol >= endCol;
		},
	);
	return { text: resultParts.join(""), width: resultWidth };
}

/**
 * Walk a styled line in order, once: `onAnsi` for each escape sequence, `onGrapheme` for each grapheme with
 * its display width. `onGrapheme` returns true to stop the walk. One owner for the ANSI/grapheme scan that
 * slicing, overlay extraction and range styling all build on.
 */
function walkStyledLine(
	line: string,
	onAnsi: (code: string) => void,
	onGrapheme: (segment: string, width: number) => boolean,
): void {
	let i = 0;
	while (i < line.length) {
		const code = line.charCodeAt(i);
		if (code === 0x1b) {
			const ansiLen = scanAnsiLength(line, i);
			if (ansiLen > 0) {
				onAnsi(line.slice(i, i + ansiLen));
				i += ansiLen;
				continue;
			}
		}
		if (code >= 0x20 && code <= 0x7e) {
			let runEnd = i + 1;
			while (runEnd < line.length) {
				const c = line.charCodeAt(runEnd);
				if (c < 0x20 || c > 0x7e) break;
				runEnd++;
			}
			const nextAfter = runEnd < line.length ? line.charCodeAt(runEnd) : -1;
			const safeEnd = nextAfter === -1 || nextAfter === 0x1b || nextAfter === 0x09 ? runEnd : runEnd - 1;
			if (safeEnd > i) {
				for (let k = i; k < safeEnd; k++) {
					if (onGrapheme(line[k]!, 1)) return;
				}
				i = safeEnd;
				continue;
			}
		}
		const ansi = extractAnsiCode(line, i);
		if (ansi) {
			onAnsi(ansi.code);
			i += ansi.length;
			continue;
		}
		const textEnd = findTextRunEnd(line, i);
		for (const { segment } of graphemeSegmenter.segment(line.slice(i, textEnd))) {
			if (onGrapheme(segment, graphemeWidth(segment))) return;
		}
		i = textEnd;
	}
}

/**
 * Paint a column range of an ANSI-styled row with `on` (an SGR sequence such as a background wash or
 * reverse video) without dropping the row's own styles. Every style the row sets inside the range
 * is followed by `on` again, so a theme's background close or a full reset cannot cancel the
 * highlight, and the row's foreground, bold and italic stay visible. Leaving the range restores the
 * row's own active styles. Range membership is decided by each grapheme's starting column, the same
 * rule `sliceByColumn` uses, so the painted cells are exactly the cells a copy of the range returns.
 * The row is clipped to `maxWidth` columns (a wide character that would cross the edge is dropped).
 */
export function styleColumnRange(
	line: string,
	startCol: number,
	endCol: number,
	on: string,
	maxWidth: number = Number.POSITIVE_INFINITY,
): string {
	const tracker = new AnsiCodeTracker();
	let out = "";
	let col = 0;
	let inside = false as boolean;
	let clipped = false as boolean;
	const leave = () => {
		out += `\x1b[0m${tracker.getActiveSgr()}`;
		inside = false;
	};
	walkStyledLine(
		line,
		(code) => {
			out += code;
			tracker.process(code);
			if (inside && code.startsWith("\x1b[") && code.endsWith("m")) out += on;
		},
		(segment, w) => {
			if (col + w > maxWidth) {
				clipped = true;
				return true;
			}
			const selected = col >= startCol && col < endCol;
			if (selected && !inside) {
				out += on;
				inside = true;
			} else if (!selected && inside) leave();
			out += segment;
			col += w;
			return false;
		},
	);
	if (inside) leave();
	if (clipped) out += `\x1b[0m${tracker.getLineEndReset()}`;
	return out;
}

// Pooled tracker instance for extractSegments (avoids allocation per call)
const pooledStyleTracker = new AnsiCodeTracker();

/**
 * Extract "before" and "after" segments from a line in a single pass.
 * Used for overlay compositing where we need content before and after the overlay region.
 * Preserves styling from before the overlay that should affect content after it.
 */
export function extractSegments(
	line: string,
	beforeEnd: number,
	afterStart: number,
	afterLen: number,
	strictAfter = false,
): { before: string; beforeWidth: number; after: string; afterWidth: number } {
	const beforeParts: string[] = [];
	const afterParts: string[] = [];
	const pendingAnsiBefore: string[] = [];
	let beforeWidth = 0,
		afterWidth = 0;
	let currentCol = 0;
	let afterStarted = false;
	const afterEnd = afterStart + afterLen;

	// Track styling state so "after" inherits styling from before the overlay
	pooledStyleTracker.clear();

	walkStyledLine(
		line,
		(code) => {
			// Track all SGR codes to know styling state at afterStart
			pooledStyleTracker.process(code);
			// Preserve an in-bounds cursor marker directly in the retained before/after text even at boundaries.
			if (code === CURSOR_MARKER_SEQUENCE) {
				if (currentCol < beforeEnd) beforeParts.push(code);
				else if (currentCol >= afterStart && currentCol < afterEnd) afterParts.push(code);
				return;
			}
			// Include ANSI codes in their respective segments
			if (currentCol < beforeEnd) {
				pendingAnsiBefore.push(code);
			} else if (currentCol >= afterStart && currentCol < afterEnd && afterStarted) {
				// Only include after we've started "after" (styling already prepended)
				afterParts.push(code);
			}
		},
		(segment, w) => {
			if (currentCol < beforeEnd) {
				movePendingParts(beforeParts, pendingAnsiBefore);
				beforeParts.push(segment);
				beforeWidth += w;
			} else if (currentCol >= afterStart && currentCol < afterEnd) {
				const fits = !strictAfter || currentCol + w <= afterEnd;
				if (fits) {
					// On first "after" grapheme, prepend inherited styling from before overlay
					if (!afterStarted) {
						afterParts.push(pooledStyleTracker.getActiveCodes());
						afterStarted = true;
					}
					afterParts.push(segment);
					afterWidth += w;
				}
			}

			currentCol += w;
			// Early exit: done with "before" only, or done with both segments
			return afterLen <= 0 ? currentCol >= beforeEnd : currentCol >= afterEnd;
		},
	);

	return { before: beforeParts.join(""), beforeWidth, after: afterParts.join(""), afterWidth };
}
