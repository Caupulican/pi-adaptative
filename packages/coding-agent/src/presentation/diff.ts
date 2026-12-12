import * as Diff from "diff";
import { theme } from "./theme-model.ts";

/**
 * Parse diff line to extract prefix, line number, and content.
 * Format: "+123 content" or "-123 content" or " 123 content" or "     ..."
 */
function parseDiffLine(line: string): { prefix: string; lineNum: string; content: string } | null {
	const match = line.match(/^([+-\s])(\s*\d*)\s(.*)$/);
	if (!match) return null;
	return { prefix: match[1], lineNum: match[2], content: match[3] };
}

/**
 * An added or removed row: its foreground token, and its surface tone when the theme defines one.
 * On palettes where added-green sits on a green-tinted panel, the foreground alone reads as grey;
 * the wash is what makes the change land.
 */
function paintDiffLine(kind: "added" | "removed", text: string, highlightedSuffix = ""): string {
	const painted = theme.fg(kind === "added" ? "toolDiffAdded" : "toolDiffRemoved", text) + highlightedSuffix;
	const surface = kind === "added" ? "toolDiffAddedBg" : "toolDiffRemovedBg";
	return theme.hasBg(surface) ? theme.bg(surface, painted) : painted;
}

/**
 * Replace tabs with spaces for consistent rendering.
 */
function replaceTabs(text: string): string {
	return text.replace(/\t/g, "   ");
}

/**
 * Compute word-level diff and render with inverse on changed parts.
 * Retains whitespace so the change offsets match the source and its syntax colors exactly.
 * Strips leading whitespace from inverse to avoid highlighting indentation.
 */
function renderIntraLineDiff(
	oldContent: string,
	newContent: string,
	painted = { removedLine: oldContent, addedLine: newContent },
): { removedLine: string; addedLine: string } {
	const wordDiff = Diff.diffWordsWithSpace(oldContent, newContent);
	const emphasize = (rendered: string, kind: "removed" | "added") => {
		const ranges: { start: number; end: number }[] = [];
		let offset = 0;
		let firstChanged = true;
		for (const part of wordDiff) {
			if (part[kind === "removed" ? "added" : "removed"]) continue;
			if (part[kind]) {
				const start = offset + (firstChanged ? (part.value.match(/^\s*/)?.[0].length ?? 0) : 0);
				firstChanged = false;
				if (start < offset + part.value.length) ranges.push({ start, end: offset + part.value.length });
			}
			offset += part.value.length;
		}
		offset = 0;
		let rangeIndex = 0;
		// Only the highlighter's SGR attributes pass through here; source was sanitized upstream.
		return rendered.replace(/\x1b\[[\d;]*m|[^\x1b]+/g, (run) => {
			if (run.startsWith("\x1b")) return run;
			let output = "";
			let index = 0;
			while (index < run.length) {
				while (ranges[rangeIndex]?.end <= offset) rangeIndex++;
				const range = ranges[rangeIndex];
				const changed = range && offset >= range.start;
				const length = Math.min(
					run.length - index,
					range ? (changed ? range.end : range.start) - offset : run.length,
				);
				const text = run.slice(index, index + length);
				output += changed ? theme.inverse(text) : text;
				index += length;
				offset += length;
			}
			return output;
		});
	};
	return { removedLine: emphasize(painted.removedLine, "removed"), addedLine: emphasize(painted.addedLine, "added") };
}

export interface RenderDiffOptions {
	/** File path (unused, kept for API compatibility) */
	filePath?: string;
	/** Paint multiline source separately from diff markers and changed-word emphasis. */
	highlightContent?: (content: string) => string;
}

/**
 * Render a diff string with colored lines and intra-line change highlighting.
 * - Context lines: dim/gray
 * - Removed lines: red, with inverse on changed tokens
 * - Added lines: green, with inverse on changed tokens
 */
export function renderDiff(diffText: string, options: RenderDiffOptions = {}): string {
	const paint = options.highlightContent;
	const rows = diffText.split("\n").map((line) => {
		const parsed = parseDiffLine(line);
		const content = replaceTabs(parsed?.content ?? "");
		return { line, parsed, content, rendered: content };
	});
	if (paint) {
		// Each version has independent lexer state. Context participates in both.
		const versions = ["+", "-"].map((excluded) =>
			paint(
				rows
					.filter(({ parsed }) => parsed?.prefix !== excluded)
					.map((row) => row.content)
					.join("\n"),
			).split("\n"),
		);
		let removedIndex = 0;
		let addedIndex = 0;
		for (const row of rows) {
			const removed = row.parsed?.prefix !== "+" ? versions[0][removedIndex++] : "";
			const added = row.parsed?.prefix !== "-" ? versions[1][addedIndex++] : "";
			row.rendered = row.parsed?.prefix === "-" ? removed : added;
		}
	}

	// Only a single removal followed by a single addition gets word-level emphasis.
	for (let index = 0; index < rows.length - 1; index++) {
		const removed = rows[index];
		const added = rows[index + 1];
		if (
			removed.parsed?.prefix !== "-" ||
			added.parsed?.prefix !== "+" ||
			rows[index - 1]?.parsed?.prefix === "-" ||
			rows[index + 2]?.parsed?.prefix === "+"
		)
			continue;
		const emphasized = renderIntraLineDiff(removed.content, added.content, {
			removedLine: removed.rendered,
			addedLine: added.rendered,
		});
		removed.rendered = emphasized.removedLine;
		added.rendered = emphasized.addedLine;
	}
	return rows
		.map(({ line, parsed, rendered }) => {
			if (!parsed) return theme.fg(paint ? "text" : "toolDiffContext", line);
			const { prefix, lineNum } = parsed;
			if (prefix === "+" || prefix === "-") {
				const kind = prefix === "+" ? "added" : "removed";
				return paint
					? paintDiffLine(kind, prefix, theme.fg("text", lineNum) + theme.fg("text", " ") + rendered)
					: paintDiffLine(kind, `${prefix}${lineNum} ${rendered}`);
			}
			return paint
				? theme.fg("text", ` ${lineNum} `) + rendered
				: theme.fg("toolDiffContext", ` ${lineNum} ${rendered}`);
		})
		.join("\n");
}
