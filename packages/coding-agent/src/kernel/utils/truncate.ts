/**
 * Shared truncation utilities for tool outputs.
 *
 * Truncation is based on two independent limits - whichever is hit first wins:
 * - Line limit (default: 2000 lines)
 * - Byte limit (default: 50KB)
 *
 * Never returns partial lines (except bash tail truncation edge case).
 */

export const DEFAULT_MAX_LINES = 2000;
export const DEFAULT_MAX_BYTES = 50 * 1024; // 50KB
export const GREP_MAX_LINE_LENGTH = 500; // Max chars per grep match line

export interface TruncationResult {
	/** The truncated content */
	content: string;
	/** Whether truncation occurred */
	truncated: boolean;
	/** Which limit was hit: "lines", "bytes", or null if not truncated */
	truncatedBy: "lines" | "bytes" | null;
	/** Total number of lines in the original content */
	totalLines: number;
	/** Total number of bytes in the original content */
	totalBytes: number;
	/** Number of complete lines in the truncated output */
	outputLines: number;
	/** Number of bytes in the truncated output */
	outputBytes: number;
	/** Whether the last line was partially truncated (only for tail truncation edge case) */
	lastLinePartial: boolean;
	/** Whether the first line exceeded the byte limit (for head truncation) */
	firstLineExceedsLimit: boolean;
	/** The max lines limit that was applied */
	maxLines: number;
	/** The max bytes limit that was applied */
	maxBytes: number;
}

export interface TruncationOptions {
	/** Maximum number of lines (default: 2000) */
	maxLines?: number;
	/** Maximum number of bytes (default: 50KB) */
	maxBytes?: number;
}

function countLinesInContent(content: string): number {
	if (content.length === 0) return 0;
	const end = effectiveContentEnd(content);
	let count = 1;
	let pos = 0;
	while (pos < end) {
		const nl = content.indexOf("\n", pos);
		if (nl === -1 || nl >= end) break;
		count++;
		pos = nl + 1;
	}
	return count;
}

function effectiveContentEnd(content: string): number {
	return content.endsWith("\n") ? content.length - 1 : content.length;
}

interface TruncationMeasurement {
	maxLines: number;
	maxBytes: number;
	totalLines: number;
	totalBytes: number;
}

interface TruncationOutcome {
	content: string;
	truncated: boolean;
	truncatedBy: "lines" | "bytes" | null;
	outputLines: number;
	lastLinePartial?: boolean;
	firstLineExceedsLimit?: boolean;
}

function buildTruncationResult(measurement: TruncationMeasurement, outcome: TruncationOutcome): TruncationResult {
	return {
		...outcome,
		totalLines: measurement.totalLines,
		totalBytes: measurement.totalBytes,
		outputBytes: Buffer.byteLength(outcome.content, "utf-8"),
		lastLinePartial: outcome.lastLinePartial ?? false,
		firstLineExceedsLimit: outcome.firstLineExceedsLimit ?? false,
		maxLines: measurement.maxLines,
		maxBytes: measurement.maxBytes,
	};
}

function truncateContent(
	content: string,
	options: TruncationOptions,
	mode: "head" | "tail" | "middle",
): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const totalLines = countLinesInContent(content);
	const totalBytes = Buffer.byteLength(content);
	const measurement = { maxLines, maxBytes, totalLines, totalBytes };
	if (totalLines <= maxLines && totalBytes <= maxBytes)
		return buildTruncationResult(measurement, {
			content,
			truncated: false,
			truncatedBy: null,
			outputLines: totalLines,
		});
	if (mode !== "tail" && firstLineExceeds(content, maxBytes)) return firstLineExceedsResult(measurement);
	if (mode === "middle") {
		const preview = composeHeadTailResult(measurement, content);
		if (preview) return preview;
	}
	const window = takeBudgetedLines(content, mode === "tail" ? "tail" : "head", maxLines, maxBytes);
	return completedTruncationResult(measurement, window.lines, window.truncatedBy, window.partial);
}

function completedTruncationResult(
	measurement: TruncationMeasurement,
	outputLines: string[],
	truncatedBy: "lines" | "bytes",
	lastLinePartial = false,
): TruncationResult {
	return buildTruncationResult(measurement, {
		content: outputLines.join("\n"),
		truncated: true,
		truncatedBy,
		outputLines: outputLines.length,
		lastLinePartial,
	});
}

/**
 * Format bytes as human-readable size.
 */
export function formatSize(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes}B`;
	} else if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(1)}KB`;
	} else {
		return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
	}
}

/**
 * Truncate content from the head (keep first N lines/bytes).
 * Suitable for file reads where you want to see the beginning.
 *
 * Never returns partial lines. If first line exceeds byte limit,
 * returns empty content with firstLineExceedsLimit=true.
 */
export function truncateHead(content: string, options: TruncationOptions = {}): TruncationResult {
	return truncateContent(content, options, "head");
}

/**
 * Truncate content from the tail (keep last N lines/bytes).
 * Suitable for bash output where you want to see the end (errors, final results).
 *
 * May return partial first line if the last line of original content exceeds byte limit.
 */
export function truncateTail(content: string, options: TruncationOptions = {}): TruncationResult {
	return truncateContent(content, options, "tail");
}

/** Marker line used by {@link truncateMiddle} when the omitted span is known. */
export function formatMiddleOmissionMarker(omittedLines: number, omittedBytes: number): string {
	return `...[middle omitted: ${omittedLines} lines, ${formatSize(omittedBytes)}]`;
}

interface HeadTailBudgets {
	headLineBudget: number;
	tailLineBudget: number;
	headByteBudget: number;
	tailByteBudget: number;
}

function allocateHeadTailBudgets(
	maxLines: number,
	maxBytes: number,
	totalLines: number,
	totalBytes: number,
): HeadTailBudgets {
	const probeMarker = formatMiddleOmissionMarker(totalLines, totalBytes);
	const markerBudget = Buffer.byteLength(probeMarker, "utf-8") + 1;
	const usableBytes = Math.max(1, maxBytes - markerBudget);
	const headLineBudget = Math.max(1, Math.floor((maxLines - 1) * 0.75));
	const tailLineBudget = Math.max(1, maxLines - 1 - headLineBudget);
	return {
		headLineBudget,
		tailLineBudget,
		headByteBudget: Math.max(1, Math.floor(usableBytes * 0.75)),
		tailByteBudget: Math.max(1, usableBytes - Math.max(1, Math.floor(usableBytes * 0.75))),
	};
}

function firstLineExceeds(content: string, maxBytes: number): boolean {
	const newline = content.indexOf("\n");
	return Buffer.byteLength(newline < 0 ? content : content.slice(0, newline)) > maxBytes;
}

/** Scan only the retained window. In a full transcript the head cursor fences the tail against overlap. */
function takeBudgetedLines(
	source: string | readonly string[],
	side: "head" | "tail",
	lineBudget: number,
	byteBudget: number,
	start = 0,
) {
	const tail = side === "tail";
	const end = typeof source === "string" ? effectiveContentEnd(source) : source.length - 1;
	const lines: string[] = [];
	let bytes = 0;
	let cursor = tail ? end : start;
	let partial = false;
	let truncatedBy: "lines" | "bytes" = "lines";
	while (cursor >= start && cursor <= end && lines.length < lineBudget) {
		let line: string;
		let next: number;
		if (typeof source !== "string") {
			line = source[cursor]!;
			next = cursor + (tail ? -1 : 1);
		} else if (tail) {
			next = cursor > 0 ? source.lastIndexOf("\n", cursor - 1) : -1;
			if (next + 1 < start) break;
			line = source.slice(next + 1, cursor);
		} else {
			const newline = source.indexOf("\n", cursor);
			const stop = newline < 0 ? end : newline;
			line = source.slice(cursor, stop);
			next = stop + 1;
		}
		const cost = Buffer.byteLength(line) + Number(lines.length > 0);
		if (bytes + cost > byteBudget) {
			truncatedBy = "bytes";
			if (tail && !lines.length) {
				const suffix = tailUtf8String(line, byteBudget);
				lines.push(suffix.text);
				bytes = suffix.bytes;
				partial = true;
			}
			break;
		}
		lines.push(line);
		bytes += cost;
		cursor = next;
	}
	if (tail) lines.reverse();
	return { lines, bytes, cursor, truncatedBy, partial };
}

function firstLineExceedsResult(measurement: TruncationMeasurement): TruncationResult {
	return buildTruncationResult(measurement, {
		content: "",
		truncated: true,
		truncatedBy: "bytes",
		outputLines: 0,
		firstLineExceedsLimit: true,
	});
}

function composeHeadTailResult(
	measurement: TruncationMeasurement,
	source: string | { headLines: readonly string[]; tailLines: readonly string[] },
): TruncationResult | undefined {
	const { totalLines, totalBytes, maxLines, maxBytes } = measurement;
	const budgets = allocateHeadTailBudgets(maxLines, maxBytes, totalLines, totalBytes);
	const full = typeof source === "string";
	const head = takeBudgetedLines(
		full ? source : source.headLines,
		"head",
		budgets.headLineBudget,
		budgets.headByteBudget,
	);
	if (!head.lines.length) return undefined;
	const tail = takeBudgetedLines(
		full ? source : source.tailLines,
		"tail",
		budgets.tailLineBudget,
		budgets.tailByteBudget,
		full ? head.cursor : 0,
	);
	if (!tail.lines.length || (tail.partial && !tail.bytes)) return undefined;
	const omittedLines = totalLines - head.lines.length - tail.lines.length;
	if (omittedLines <= 0 && !tail.partial) return undefined;
	// Full text includes both window separators and any trailing newline. Stream totals account for their own delimiters.
	const separators = full ? 2 + Number(source.endsWith("\n")) : 0;
	const omittedBytes = Math.max(0, totalBytes - head.bytes - tail.bytes - separators);
	return completedTruncationResult(
		measurement,
		[...head.lines, formatMiddleOmissionMarker(omittedLines, omittedBytes), ...tail.lines],
		totalBytes > maxBytes ? "bytes" : "lines",
		tail.partial,
	);
}

/**
 * Truncate the middle (keep a head and a tail). Suitable for packed tool output where the
 * start (invocation, first hits) and the end (errors, last hits, summaries) both matter.
 *
 * The tail may contain a UTF-8 suffix of an oversized last line. If the first line exceeds the full byte limit, matches
 * {@link truncateHead}: empty content with firstLineExceedsLimit.
 */
export function truncateMiddle(content: string, options: TruncationOptions = {}): TruncationResult {
	return truncateContent(content, options, "middle");
}

/**
 * Head+tail preview when only the first and last retained windows are known (streaming
 * accumulators that have already dropped the middle). If the two windows cover the whole
 * payload, reconstructs and delegates to {@link truncateMiddle}.
 */
export function truncateKnownHeadTail(
	headLines: readonly string[],
	tailLines: readonly string[],
	totals: { totalLines: number; totalBytes: number },
	options: TruncationOptions = {},
): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const measurement: TruncationMeasurement = {
		maxLines,
		maxBytes,
		totalLines: totals.totalLines,
		totalBytes: totals.totalBytes,
	};

	if (totals.totalLines <= maxLines && totals.totalBytes <= maxBytes) {
		const content = (headLines.length >= totals.totalLines ? headLines : tailLines).join("\n");
		return buildTruncationResult(measurement, {
			content,
			truncated: false,
			truncatedBy: null,
			outputLines: totals.totalLines,
		});
	}

	if (headLines.length > 0 && Buffer.byteLength(headLines[0], "utf-8") > maxBytes) {
		return firstLineExceedsResult(measurement);
	}

	if (headLines.length + tailLines.length >= totals.totalLines && totals.totalLines > 0) {
		const overlap = Math.max(0, headLines.length + tailLines.length - totals.totalLines);
		const unique = [...headLines, ...tailLines.slice(overlap)];
		return truncateMiddle(unique.join("\n"), options);
	}

	return (
		composeHeadTailResult(measurement, { headLines, tailLines }) ??
		truncateHead([...headLines, ...tailLines].join("\n"), options)
	);
}

/**
 * Truncate a string to fit within a byte limit (from the end).
 * Handles multi-byte UTF-8 characters correctly.
 */
export function tailUtf8String(text: string, maxBytes: number): { text: string; bytes: number } {
	if (maxBytes <= 0 || !text.length) return { text: "", bytes: 0 };
	// Keep one extra code unit so a surrogate pair at the cut is measured whole.
	const buffer = Buffer.from(text.slice(-Math.trunc(maxBytes) - 1));
	if (buffer.length <= maxBytes) return { text, bytes: buffer.length };
	let start = buffer.length - Math.trunc(maxBytes);
	while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++;
	return { text: buffer.subarray(start).toString(), bytes: buffer.length - start };
}

/**
 * Truncate a single line to max characters, adding [truncated] suffix.
 * Used for grep match lines.
 */
export function truncateLine(
	line: string,
	maxChars: number = GREP_MAX_LINE_LENGTH,
): { text: string; wasTruncated: boolean } {
	if (line.length <= maxChars) {
		return { text: line, wasTruncated: false };
	}
	return { text: `${line.slice(0, maxChars)}... [truncated]`, wasTruncated: true };
}
