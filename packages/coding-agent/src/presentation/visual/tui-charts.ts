/**
 * Pure Unicode and ANSI terminal chart renderers with zero external dependencies.
 * Every renderer validates numeric inputs and respects the requested display width.
 */

import { truncateToWidth, visibleWidth } from "@caupulican/pi-tui";

const SPARK_BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
const HEAT_SHADES = [" ", "░", "▒", "▓", "█"];
const ANSI_PALETTE = ["\x1b[36m", "\x1b[32m", "\x1b[33m", "\x1b[35m", "\x1b[34m", "\x1b[31m"];
const ANSI_RESET = "\x1b[0m";
const ANSI_DIM = "\x1b[2m";

export interface BarChartDatum {
	readonly label: string;
	readonly value: number;
	readonly note?: string;
}

export interface GroupedBarSeries {
	readonly name: string;
	readonly values: readonly number[];
}

export interface ChartCommonOptions {
	readonly title?: string;
	readonly width?: number;
	readonly unit?: string;
	readonly color?: boolean;
}

export interface SparklineOptions {
	readonly label?: string;
	readonly width?: number;
	readonly color?: boolean;
	readonly showRange?: boolean;
}

export interface LineChartOptions extends ChartCommonOptions {
	readonly height?: number;
	readonly labels?: readonly string[];
}

export interface HeatmapOptions extends ChartCommonOptions {
	readonly showValues?: boolean;
}

export interface ComparisonTableOptions extends ChartCommonOptions {
	readonly alignRight?: readonly boolean[];
}

function clampWidth(width?: number, fallback = 80): number {
	return Math.max(24, Math.floor(Number.isFinite(width) && width ? width : fallback));
}

function finite(value: number): number {
	return Number.isFinite(value) ? value : 0;
}

function fmtNum(value: number, unit = ""): string {
	const v = finite(value);
	const formatted = Number.isInteger(v)
		? String(v)
		: Math.abs(v) >= 100
			? v.toFixed(1)
			: Math.abs(v) >= 1
				? v.toFixed(2).replace(/\.?0+$/, "")
				: v.toFixed(3).replace(/\.?0+$/, "");
	return unit ? `${formatted}${unit}` : formatted;
}

function fitText(text: string, maxCols: number): string {
	if (maxCols <= 0) return "";
	return visibleWidth(text) <= maxCols ? text : truncateToWidth(text, maxCols, "…");
}

function padRight(text: string, cols: number): string {
	const clipped = fitText(text, cols);
	return clipped + " ".repeat(Math.max(0, cols - visibleWidth(clipped)));
}

function padLeft(text: string, cols: number): string {
	const clipped = fitText(text, cols);
	return " ".repeat(Math.max(0, cols - visibleWidth(clipped))) + clipped;
}

function paint(text: string, colorIndex: number, enabled?: boolean): string {
	if (!enabled) return text;
	return `${ANSI_PALETTE[colorIndex % ANSI_PALETTE.length]}${text}${ANSI_RESET}`;
}

function dim(text: string, enabled?: boolean): string {
	return enabled ? `${ANSI_DIM}${text}${ANSI_RESET}` : text;
}

function barFill(ratio: number, maxCols: number): string {
	const clamped = Math.max(0, Math.min(1, ratio));
	const eighths = Math.round(clamped * maxCols * 8);
	const full = Math.floor(eighths / 8);
	const rem = eighths % 8;
	const partials = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];
	return "█".repeat(full) + (full < maxCols ? partials[rem]! : "");
}

/** Renders a horizontal Unicode bar chart bounded to `options.width`. */
export function renderBarChart(items: readonly BarChartDatum[], options: ChartCommonOptions = {}): string {
	if (items.length === 0) return options.title ? `${options.title}\n(no data)` : "(no data)";
	const width = clampWidth(options.width);
	const lines: string[] = [];
	if (options.title) lines.push(fitText(options.title, width));
	const values = items.map((d) => finite(d.value));
	const maxVal = Math.max(0, ...values.map((v) => Math.abs(v))) || 1;
	const formattedValues = values.map((v, i) => {
		const base = fmtNum(v, options.unit);
		return items[i]!.note ? `${base} ${items[i]!.note}` : base;
	});
	const labelCol = Math.min(
		Math.max(6, Math.floor(width * 0.3)),
		Math.max(...items.map((d) => visibleWidth(d.label))),
	);
	const valCol = Math.min(
		Math.max(4, Math.floor(width * 0.25)),
		Math.max(...formattedValues.map((v) => visibleWidth(v))),
	);
	const barWidth = Math.max(6, width - labelCol - valCol - 4);
	for (let i = 0; i < items.length; i++) {
		const ratio = Math.abs(values[i]!) / maxVal;
		const bar = barFill(ratio, barWidth);
		const label = padRight(items[i]!.label, labelCol);
		const valueText = fitText(formattedValues[i]!, valCol);
		lines.push(`${label} ${dim("│", options.color)}${paint(padRight(bar, barWidth), i, options.color)} ${valueText}`);
	}
	return lines.join("\n");
}

/** Renders grouped horizontal bars comparing multiple named series across shared labels. */
export function renderGroupedBarChart(
	labels: readonly string[],
	series: readonly GroupedBarSeries[],
	options: ChartCommonOptions = {},
): string {
	if (labels.length === 0 || series.length === 0) return options.title ? `${options.title}\n(no data)` : "(no data)";
	const width = clampWidth(options.width);
	const lines: string[] = [];
	if (options.title) lines.push(fitText(options.title, width));
	const legend = series.map((s, idx) => `${paint("■", idx, options.color)} ${s.name}`).join("  ");
	lines.push(fitText(legend, width));
	const maxVal = Math.max(0, ...series.flatMap((s) => s.values.map((v) => Math.abs(finite(v))))) || 1;
	const labelCol = Math.min(Math.max(6, Math.floor(width * 0.28)), Math.max(...labels.map((l) => visibleWidth(l))));
	const seriesCol = Math.min(12, Math.max(...series.map((s) => visibleWidth(s.name))));
	const prefixCol = labelCol + 1 + seriesCol;
	const valCol = 10;
	const barWidth = Math.max(6, width - prefixCol - valCol - 3);
	for (let r = 0; r < labels.length; r++) {
		for (let s = 0; s < series.length; s++) {
			const val = finite(series[s]!.values[r] ?? 0);
			const groupLabel = s === 0 ? padRight(labels[r]!, labelCol) : " ".repeat(labelCol);
			const sLabel = padRight(series[s]!.name, seriesCol);
			const bar = barFill(Math.abs(val) / maxVal, barWidth);
			lines.push(
				`${groupLabel} ${dim(sLabel, options.color)}${dim("│", options.color)}${paint(padRight(bar, barWidth), s, options.color)} ${fmtNum(val, options.unit)}`,
			);
		}
		if (r < labels.length - 1) lines.push("");
	}
	return lines.join("\n");
}

/** Renders a compact single-line Unicode sparkline using eighth-height block characters. */
export function renderSparkline(values: readonly number[], options: SparklineOptions = {}): string {
	if (values.length === 0) return options.label ? `${options.label}: (no data)` : "(no data)";
	const width = clampWidth(options.width);
	const clean = values.map(finite);
	const min = Math.min(...clean);
	const max = Math.max(...clean);
	const span = max - min;
	const prefix = options.label ? `${options.label} ` : "";
	const suffix = options.showRange ? ` [${fmtNum(min)}..${fmtNum(max)}]` : "";
	const avail = Math.max(1, width - visibleWidth(prefix) - visibleWidth(suffix));
	const sampled =
		clean.length <= avail
			? clean
			: Array.from({ length: avail }, (_, i) => {
					const idx = Math.round((i / Math.max(1, avail - 1)) * (clean.length - 1));
					return clean[idx]!;
				});
	const chars = sampled
		.map((v) => {
			if (span <= 0) return SPARK_BLOCKS[3]!;
			const bucket = Math.max(
				0,
				Math.min(SPARK_BLOCKS.length - 1, Math.round(((v - min) / span) * (SPARK_BLOCKS.length - 1))),
			);
			return SPARK_BLOCKS[bucket]!;
		})
		.join("");
	return `${prefix}${paint(chars, 0, options.color)}${dim(suffix, options.color)}`;
}

/** Renders a multi-row Unicode line plot sampled to fit `options.width` and `options.height`. */
export function renderLineChart(values: readonly number[], options: LineChartOptions = {}): string {
	if (values.length === 0) return options.title ? `${options.title}\n(no data)` : "(no data)";
	const width = clampWidth(options.width);
	const height = Math.max(4, Math.min(20, Math.floor(options.height ?? 8)));
	const clean = values.map(finite);
	const min = Math.min(...clean);
	const max = Math.max(...clean);
	const span = max - min || 1;
	const yLabelW = Math.max(visibleWidth(fmtNum(max, options.unit)), visibleWidth(fmtNum(min, options.unit)), 4);
	const plotW = Math.max(8, width - yLabelW - 2);
	const sampled = Array.from({ length: plotW }, (_, x) => {
		const pos = clean.length === 1 ? 0 : (x / Math.max(1, plotW - 1)) * (clean.length - 1);
		const lo = Math.floor(pos);
		const hi = Math.min(clean.length - 1, Math.ceil(pos));
		const t = pos - lo;
		return clean[lo]! * (1 - t) + clean[hi]! * t;
	});
	const grid: string[][] = Array.from({ length: height }, () => Array(plotW).fill(" "));
	let prevRow: number | undefined;
	for (let x = 0; x < plotW; x++) {
		const row = Math.max(0, Math.min(height - 1, Math.round(((max - sampled[x]!) / span) * (height - 1))));
		if (prevRow !== undefined && prevRow !== row) {
			const step = prevRow < row ? 1 : -1;
			for (let r = prevRow + step; r !== row; r += step) {
				if (grid[r]![x] === " ") grid[r]![x] = "│";
			}
			grid[row]![x] = step > 0 ? "╲" : "╱";
		} else {
			grid[row]![x] = "●";
		}
		prevRow = row;
	}
	const lines: string[] = [];
	if (options.title) lines.push(fitText(options.title, width));
	for (let r = 0; r < height; r++) {
		const yVal =
			r === 0
				? fmtNum(max, options.unit)
				: r === height - 1
					? fmtNum(min, options.unit)
					: r === Math.floor(height / 2)
						? fmtNum((max + min) / 2, options.unit)
						: "";
		lines.push(`${padLeft(yVal, yLabelW)} ${dim("│", options.color)}${paint(grid[r]!.join(""), 0, options.color)}`);
	}
	lines.push(`${" ".repeat(yLabelW)} ${dim(`└${"─".repeat(plotW)}`, options.color)}`);
	if (options.labels && options.labels.length >= 2) {
		const first = fitText(options.labels[0]!, Math.floor(plotW / 2));
		const last = fitText(options.labels[options.labels.length - 1]!, Math.floor(plotW / 2));
		const gap = Math.max(1, plotW - visibleWidth(first) - visibleWidth(last));
		lines.push(`${" ".repeat(yLabelW + 2)}${first}${" ".repeat(gap)}${last}`);
	}
	return lines.join("\n");
}

/** Renders a shaded Unicode matrix heatmap with row and column labels. */
export function renderHeatmap(
	rows: readonly string[],
	cols: readonly string[],
	matrix: readonly (readonly number[])[],
	options: HeatmapOptions = {},
): string {
	if (rows.length === 0 || cols.length === 0) return options.title ? `${options.title}\n(no data)` : "(no data)";
	const width = clampWidth(options.width);
	const flat = matrix.flat().map(finite);
	const min = flat.length ? Math.min(...flat) : 0;
	const max = flat.length ? Math.max(...flat) : 1;
	const span = max - min || 1;
	const rowLabelW = Math.min(Math.max(4, Math.floor(width * 0.25)), Math.max(...rows.map((r) => visibleWidth(r))));
	const cellW = Math.max(3, Math.min(options.showValues ? 7 : 4, Math.floor((width - rowLabelW - 2) / cols.length)));
	const lines: string[] = [];
	if (options.title) lines.push(fitText(options.title, width));
	const header = `${" ".repeat(rowLabelW)} ${cols.map((c) => padLeft(c, cellW)).join(" ")}`;
	lines.push(fitText(header, width));
	for (let r = 0; r < rows.length; r++) {
		const cells: string[] = [];
		for (let c = 0; c < cols.length; c++) {
			const val = finite(matrix[r]?.[c] ?? 0);
			const norm = Math.max(0, Math.min(1, (val - min) / span));
			const shade = HEAT_SHADES[Math.min(HEAT_SHADES.length - 1, Math.round(norm * (HEAT_SHADES.length - 1)))]!;
			const text = options.showValues ? padLeft(fmtNum(val), cellW) : shade.repeat(cellW);
			const colorIdx = norm > 0.75 ? 5 : norm > 0.45 ? 2 : 0;
			cells.push(paint(text, colorIdx, options.color));
		}
		lines.push(`${padRight(rows[r]!, rowLabelW)} ${cells.join(" ")}`);
	}
	lines.push(dim(`scale: ${fmtNum(min, options.unit)} (low) → ${fmtNum(max, options.unit)} (high)`, options.color));
	return lines.join("\n");
}

/** Renders a bordered Unicode comparison table scaled cleanly to `options.width`. */
export function renderComparisonTable(
	headers: readonly string[],
	rows: readonly (readonly (string | number)[])[],
	options: ComparisonTableOptions = {},
): string {
	if (headers.length === 0) return options.title ? `${options.title}\n(no data)` : "(no data)";
	const width = clampWidth(options.width);
	const colCount = headers.length;
	const strRows = rows.map((row) =>
		Array.from({ length: colCount }, (_, c) => {
			const cell = row[c];
			return cell === undefined ? "" : typeof cell === "number" ? fmtNum(cell) : cell;
		}),
	);
	const widths = headers.map((h, c) => Math.max(visibleWidth(h), ...strRows.map((r) => visibleWidth(r[c]!)), 2));
	const overhead = colCount * 3 + 1;
	let total = widths.reduce((a, b) => a + b, 0) + overhead;
	while (total > width) {
		let maxIdx = 0;
		for (let i = 1; i < widths.length; i++) if (widths[i]! > widths[maxIdx]!) maxIdx = i;
		if (widths[maxIdx]! <= 3) break;
		widths[maxIdx] = widths[maxIdx]! - 1;
		total--;
	}
	const isRight = (c: number) =>
		options.alignRight?.[c] ?? (strRows.length > 0 && rows.every((r) => typeof r[c] === "number"));
	const border = (left: string, mid: string, right: string) =>
		`${left}${widths.map((w) => "─".repeat(w + 2)).join(mid)}${right}`;
	const renderRow = (cells: readonly string[]) =>
		`│ ${cells.map((cell, c) => (isRight(c) ? padLeft(cell, widths[c]!) : padRight(cell, widths[c]!))).join(" │ ")} │`;
	const out: string[] = [];
	if (options.title) out.push(fitText(options.title, width));
	out.push(dim(border("┌", "┬", "┐"), options.color));
	out.push(renderRow(headers));
	out.push(dim(border("├", "┼", "┤"), options.color));
	for (const row of strRows) out.push(renderRow(row));
	out.push(dim(border("└", "┴", "┘"), options.color));
	return out.join("\n");
}
