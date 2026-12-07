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
	const end = content.endsWith("\n") ? content.length - 1 : content.length;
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

function measureTruncation(content: string, options: TruncationOptions): TruncationMeasurement {
	return {
		maxLines: options.maxLines ?? DEFAULT_MAX_LINES,
		maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
		totalLines: countLinesInContent(content),
		totalBytes: Buffer.byteLength(content, "utf-8"),
	};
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

function unchangedTruncationResult(content: string, measurement: TruncationMeasurement): TruncationResult | undefined {
	if (measurement.totalLines > measurement.maxLines || measurement.totalBytes > measurement.maxBytes) return undefined;
	return buildTruncationResult(measurement, {
		content,
		truncated: false,
		truncatedBy: null,
		outputLines: measurement.totalLines,
	});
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
	const measurement = measureTruncation(content, options);
	const { maxBytes, maxLines } = measurement;

	const unchanged = unchangedTruncationResult(content, measurement);
	if (unchanged) return unchanged;

	const end = effectiveContentEnd(content);
	const firstNewline = content.indexOf("\n");
	const firstLineEnd = firstNewline === -1 || firstNewline > end ? end : firstNewline;
	const firstLine = content.slice(0, firstLineEnd);
	if (Buffer.byteLength(firstLine, "utf-8") > maxBytes) {
		return buildTruncationResult(measurement, {
			content: "",
			truncated: true,
			truncatedBy: "bytes",
			outputLines: 0,
			firstLineExceedsLimit: true,
		});
	}

	const outputLinesArr: string[] = [];
	let outputBytesCount = 0;
	let truncatedBy: "lines" | "bytes" = "lines";
	let pos = 0;

	while (pos <= end && outputLinesArr.length < maxLines) {
		const nl = content.indexOf("\n", pos);
		const lineEnd = nl === -1 || nl > end ? end : nl;
		const line = content.slice(pos, lineEnd);
		const lineBytes = Buffer.byteLength(line, "utf-8") + (outputLinesArr.length > 0 ? 1 : 0);

		if (outputBytesCount + lineBytes > maxBytes) {
			truncatedBy = "bytes";
			break;
		}

		outputLinesArr.push(line);
		outputBytesCount += lineBytes;
		if (nl === -1 || nl >= end) break;
		pos = nl + 1;
	}

	if (outputLinesArr.length >= maxLines && outputBytesCount <= maxBytes) {
		truncatedBy = "lines";
	}

	return completedTruncationResult(measurement, outputLinesArr, truncatedBy);
}

/**
 * Truncate content from the tail (keep last N lines/bytes).
 * Suitable for bash output where you want to see the end (errors, final results).
 *
 * May return partial first line if the last line of original content exceeds byte limit.
 */
export function truncateTail(content: string, options: TruncationOptions = {}): TruncationResult {
	const measurement = measureTruncation(content, options);
	const { maxBytes, maxLines } = measurement;

	const unchanged = unchangedTruncationResult(content, measurement);
	if (unchanged) return unchanged;

	const outputLinesArr: string[] = [];
	let outputBytesCount = 0;
	let truncatedBy: "lines" | "bytes" = "lines";
	let lastLinePartial = false;
	let cursor = effectiveContentEnd(content);

	while (cursor >= 0 && outputLinesArr.length < maxLines) {
		const nl = cursor > 0 ? content.lastIndexOf("\n", cursor - 1) : -1;
		const lineStart = nl + 1;
		const line = content.slice(lineStart, cursor);
		const lineBytes = Buffer.byteLength(line, "utf-8") + (outputLinesArr.length > 0 ? 1 : 0);

		if (outputBytesCount + lineBytes > maxBytes) {
			truncatedBy = "bytes";
			if (outputLinesArr.length === 0) {
				const truncatedLine = truncateStringToBytesFromEnd(line, maxBytes);
				outputLinesArr.push(truncatedLine);
				outputBytesCount = Buffer.byteLength(truncatedLine, "utf-8");
				lastLinePartial = true;
			}
			break;
		}

		outputLinesArr.push(line);
		outputBytesCount += lineBytes;
		if (nl === -1) break;
		cursor = nl;
	}

	if (outputLinesArr.length >= maxLines && outputBytesCount <= maxBytes) {
		truncatedBy = "lines";
	}

	outputLinesArr.reverse();
	return completedTruncationResult(measurement, outputLinesArr, truncatedBy, lastLinePartial);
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

function takeBudgetedLines(
	lines: readonly string[],
	startIndex: number,
	endIndex: number,
	step: 1 | -1,
	lineBudget: number,
	byteBudget: number,
): string[] {
	const output: string[] = [];
	let bytes = 0;
	for (
		let index = startIndex;
		(step > 0 ? index <= endIndex : index >= endIndex) && output.length < lineBudget;
		index += step
	) {
		const line = lines[index]!;
		const lineBytes = Buffer.byteLength(line, "utf-8") + (output.length > 0 ? 1 : 0);
		if (bytes + lineBytes > byteBudget) break;
		output.push(line);
		bytes += lineBytes;
	}
	return step < 0 ? output.reverse() : output;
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
	head: string[],
	tail: string[],
	omittedLines: number,
	omittedBytes: number,
	lastLinePartial = false,
): TruncationResult | undefined {
	if ((omittedLines <= 0 && !lastLinePartial) || head.length === 0 || tail.length === 0) return undefined;
	const truncatedBy = measurement.totalBytes > measurement.maxBytes ? "bytes" : "lines";
	return completedTruncationResult(
		measurement,
		[...head, formatMiddleOmissionMarker(omittedLines, omittedBytes), ...tail],
		truncatedBy,
		lastLinePartial,
	);
}

/**
 * Truncate the middle (keep a head and a tail). Suitable for packed tool output where the
 * start (invocation, first hits) and the end (errors, last hits, summaries) both matter.
 *
 * Never returns partial lines. If the first line exceeds the full byte limit, matches
 * {@link truncateHead}: empty content with firstLineExceedsLimit.
 */
export function truncateMiddle(content: string, options: TruncationOptions = {}): TruncationResult {
	const measurement = measureTruncation(content, options);
	const unchanged = unchangedTruncationResult(content, measurement);
	if (unchanged) return unchanged;

	const { maxBytes, maxLines } = measurement;
	const end = effectiveContentEnd(content);
	const firstNl = content.indexOf("\n");
	const firstLineEnd = firstNl === -1 || firstNl > end ? end : firstNl;
	if (measurement.totalLines > 0 && Buffer.byteLength(content.slice(0, firstLineEnd), "utf-8") > maxBytes) {
		return firstLineExceedsResult(measurement);
	}

	const budgets = allocateHeadTailBudgets(maxLines, maxBytes, measurement.totalLines, measurement.totalBytes);
	const head: string[] = [];
	let headBytes = 0;
	let headCursor = 0;
	while (headCursor <= end && head.length < budgets.headLineBudget) {
		const nl = content.indexOf("\n", headCursor);
		const lineEnd = nl === -1 || nl > end ? end : nl;
		const line = content.slice(headCursor, lineEnd);
		const lineBytes = Buffer.byteLength(line, "utf-8") + (head.length > 0 ? 1 : 0);
		if (headBytes + lineBytes > budgets.headByteBudget) break;
		head.push(line);
		headBytes += lineBytes;
		if (nl === -1 || nl >= end) {
			headCursor = end + 1;
			break;
		}
		headCursor = nl + 1;
	}

	const tail: string[] = [];
	let tailBytes = 0;
	let tailCursor = end;
	while (tailCursor >= headCursor && tail.length < budgets.tailLineBudget) {
		const nl = tailCursor > 0 ? content.lastIndexOf("\n", tailCursor - 1) : -1;
		const lineStart = nl + 1;
		if (lineStart < headCursor) break;
		const line = content.slice(lineStart, tailCursor);
		const lineBytes = Buffer.byteLength(line, "utf-8") + (tail.length > 0 ? 1 : 0);
		if (tailBytes + lineBytes > budgets.tailByteBudget) break;
		tail.push(line);
		tailBytes += lineBytes;
		if (nl === -1 || nl < headCursor) {
			tailCursor = Math.max(headCursor - 1, 0);
			break;
		}
		tailCursor = nl;
	}
	tail.reverse();
	let lastLinePartial = false;
	if (tail.length === 0 && end >= headCursor && budgets.tailByteBudget > 0) {
		const nl = end > headCursor ? content.lastIndexOf("\n", end - 1) : -1;
		const lastLineStart = nl >= headCursor ? nl + 1 : headCursor;
		const slicedTail = truncateStringToBytesFromEnd(content.slice(lastLineStart, end), budgets.tailByteBudget);
		if (slicedTail.length > 0) {
			tail.push(slicedTail);
			tailBytes = Buffer.byteLength(slicedTail, "utf-8");
			lastLinePartial = true;
		}
	}

	const omittedLines = measurement.totalLines - head.length - tail.length;
	if (omittedLines <= 0 && !lastLinePartial) {
		return truncateHead(content, options);
	}

	const trailingNewlineBytes = content.endsWith("\n") ? 1 : 0;
	const separatorBytes = (head.length > 0 ? 1 : 0) + (tail.length > 0 ? 1 : 0);
	const omittedBytes = Math.max(
		0,
		measurement.totalBytes - headBytes - tailBytes - trailingNewlineBytes - separatorBytes,
	);
	return (
		composeHeadTailResult(measurement, head, tail, omittedLines, omittedBytes, lastLinePartial) ??
		truncateHead(content, options)
	);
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

	const budgets = allocateHeadTailBudgets(maxLines, maxBytes, totals.totalLines, totals.totalBytes);
	const head = takeBudgetedLines(
		headLines,
		0,
		headLines.length - 1,
		1,
		budgets.headLineBudget,
		budgets.headByteBudget,
	);
	const tail = takeBudgetedLines(
		tailLines,
		tailLines.length - 1,
		0,
		-1,
		budgets.tailLineBudget,
		budgets.tailByteBudget,
	);
	let lastLinePartial = false;
	if (tail.length === 0 && tailLines.length > 0 && budgets.tailByteBudget > 0) {
		const slicedTail = truncateStringToBytesFromEnd(tailLines.at(-1)!, budgets.tailByteBudget);
		if (slicedTail.length > 0) {
			tail.push(slicedTail);
			lastLinePartial = true;
		}
	}
	const omittedLines = Math.max(0, totals.totalLines - head.length - tail.length);
	const omittedBytes = Math.max(
		0,
		totals.totalBytes - Buffer.byteLength(head.join("\n"), "utf-8") - Buffer.byteLength(tail.join("\n"), "utf-8"),
	);
	return (
		composeHeadTailResult(measurement, head, tail, omittedLines, omittedBytes, lastLinePartial) ??
		truncateHead([...headLines, ...tailLines].join("\n"), options)
	);
}

/**
 * Truncate a string to fit within a byte limit (from the end).
 * Handles multi-byte UTF-8 characters correctly.
 */
function truncateStringToBytesFromEnd(str: string, maxBytes: number): string {
	const buf = Buffer.from(str, "utf-8");
	if (buf.length <= maxBytes) {
		return str;
	}

	// Start from the end, skip maxBytes back
	let start = buf.length - maxBytes;

	// Find a valid UTF-8 boundary (start of a character)
	while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
		start++;
	}

	return buf.slice(start).toString("utf-8");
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
