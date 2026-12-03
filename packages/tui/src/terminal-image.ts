import { execSync } from "node:child_process";
import { libraryText } from "./library-text.ts";

export type ImageProtocol = "kitty" | "iterm2" | null;

export interface TerminalCapabilities {
	images: ImageProtocol;
	trueColor: boolean;
	hyperlinks: boolean;
}

export interface CellDimensions {
	widthPx: number;
	heightPx: number;
}

export interface ImageDimensions {
	widthPx: number;
	heightPx: number;
}

export interface ImageRenderOptions {
	maxWidthCells?: number;
	maxHeightCells?: number;
	preserveAspectRatio?: boolean;
	/** Kitty image ID. If provided, reuses/replaces existing image with this ID. */
	imageId?: number;
	/** Whether Kitty should apply its default cursor movement after placement. */
	moveCursor?: boolean;
}

let cachedCapabilities: TerminalCapabilities | null = null;

// Default cell dimensions - updated by TUI when terminal responds to query
let cellDimensions: CellDimensions = { widthPx: 9, heightPx: 18 };

export function getCellDimensions(): CellDimensions {
	return cellDimensions;
}

export function setCellDimensions(dims: CellDimensions): void {
	cellDimensions = dims;
}

/**
 * Checks whether the attached tmux client forwards OSC 8 hyperlinks to the
 * outer terminal. tmux only re-emits them when its `client_termfeatures` lists
 * `hyperlinks`, and strips them otherwise. On any error fallbacks `false`.
 */
function probeTmuxHyperlinks(): boolean {
	try {
		const termfeatures = execSync("tmux display-message -p '#{client_termfeatures}'", {
			encoding: "utf8",
			timeout: 250,
			stdio: ["ignore", "pipe", "ignore"],
		});
		return termfeatures
			.split(",")
			.map((feature) => feature.trim())
			.includes("hyperlinks");
	} catch {
		return false;
	}
}

export interface TerminalCapabilityOverrides {
	images?: ImageProtocol | "none";
	trueColor?: boolean;
	hyperlinks?: boolean;
}

function parseBooleanEnv(val: string | undefined): boolean | undefined {
	if (val === undefined) return undefined;
	const lower = val.trim().toLowerCase();
	if (lower === "true" || lower === "1") return true;
	if (lower === "false" || lower === "0") return false;
	return undefined;
}

function parseImageProtocolEnv(val: string | undefined): ImageProtocol | undefined {
	if (val === undefined) return undefined;
	const lower = val.trim().toLowerCase();
	if (lower === "kitty") return "kitty";
	if (lower === "iterm2" || lower === "iterm") return "iterm2";
	if (lower === "none" || lower === "false" || lower === "0" || lower === "null") return null;
	return undefined;
}

export function detectCapabilities(
	tmuxForwardsHyperlink: () => boolean = probeTmuxHyperlinks,
	overrides?: TerminalCapabilityOverrides,
): TerminalCapabilities {
	const termProgram = process.env.TERM_PROGRAM?.toLowerCase() || "";
	const terminalEmulator = process.env.TERMINAL_EMULATOR?.toLowerCase() || "";
	const term = process.env.TERM?.toLowerCase() || "";
	const colorTerm = process.env.COLORTERM?.toLowerCase() || "";
	const hasTrueColorHint = colorTerm === "truecolor" || colorTerm === "24bit";

	let detected: TerminalCapabilities;

	// Emit OSC 8 hyperlinks only when tmux confirms it forwards.
	// Image protocols are unreliable under tmux, so leave `images: null`.
	if (process.env.TMUX || term.startsWith("tmux")) {
		detected = { images: null, trueColor: hasTrueColorHint, hyperlinks: tmuxForwardsHyperlink() };
	} else if (term.startsWith("screen")) {
		// screen does not forward OSC 8 hyperlinks, so keep them off there.
		detected = { images: null, trueColor: hasTrueColorHint, hyperlinks: false };
	} else if (process.env.KITTY_WINDOW_ID || termProgram === "kitty") {
		detected = { images: "kitty", trueColor: true, hyperlinks: true };
	} else if (termProgram === "ghostty" || term.includes("ghostty") || process.env.GHOSTTY_RESOURCES_DIR) {
		detected = { images: "kitty", trueColor: true, hyperlinks: true };
	} else if (process.env.WEZTERM_PANE || termProgram === "wezterm") {
		detected = { images: "kitty", trueColor: true, hyperlinks: true };
	} else if (process.env.ITERM_SESSION_ID || termProgram === "iterm.app") {
		detected = { images: "iterm2", trueColor: true, hyperlinks: true };
	} else if (process.env.WT_SESSION) {
		detected = { images: null, trueColor: true, hyperlinks: true };
	} else if (termProgram === "vscode") {
		detected = { images: null, trueColor: true, hyperlinks: true };
	} else if (termProgram === "alacritty") {
		detected = { images: null, trueColor: true, hyperlinks: true };
	} else if (terminalEmulator === "jetbrains-jediterm") {
		detected = { images: null, trueColor: true, hyperlinks: false };
	} else {
		// Unknown terminal: be conservative. OSC 8 is rendered invisibly as "just
		// text" on terminals that swallow it, which means the URL disappears from
		// the rendered output. Default to the legacy `text (url)` behavior unless we
		// have positively identified a hyperlink-capable terminal above.
		detected = { images: null, trueColor: hasTrueColorHint, hyperlinks: false };
	}

	// Settings overrides (highest precedence -- terminal.hyperlinks/images/trueColor, P1g)
	const settingsHyperlinks = overrides?.hyperlinks;
	const settingsImages = overrides?.images === "none" ? null : overrides?.images;
	const settingsTrueColor = overrides?.trueColor;

	// Environment overrides (second precedence: PI_HYPERLINKS, PI_IMAGE_PROTOCOL, PI_TRUE_COLOR).
	// Below settings so a persisted user choice cannot be silently shadowed by an inherited/ambient
	// env var, e.g. one set by a wrapper script or a parent pi process.
	const envHyperlinks = parseBooleanEnv(process.env.PI_HYPERLINKS);
	const envImages = parseImageProtocolEnv(process.env.PI_IMAGE_PROTOCOL);
	const envTrueColor = parseBooleanEnv(process.env.PI_TRUE_COLOR);

	return {
		images: settingsImages !== undefined ? settingsImages : envImages !== undefined ? envImages : detected.images,
		trueColor:
			settingsTrueColor !== undefined
				? settingsTrueColor
				: envTrueColor !== undefined
					? envTrueColor
					: detected.trueColor,
		hyperlinks:
			settingsHyperlinks !== undefined
				? settingsHyperlinks
				: envHyperlinks !== undefined
					? envHyperlinks
					: detected.hyperlinks,
	};
}

export function applyTerminalSettings(settings?: TerminalCapabilityOverrides): TerminalCapabilities {
	const caps = detectCapabilities(undefined, settings);
	setCapabilities(caps);
	return caps;
}

export function getCapabilities(): TerminalCapabilities {
	if (!cachedCapabilities) {
		cachedCapabilities = detectCapabilities();
	}
	return cachedCapabilities;
}

export function resetCapabilitiesCache(): void {
	cachedCapabilities = null;
}

/** Override the cached capabilities. Useful in tests to exercise both code paths. */
export function setCapabilities(caps: TerminalCapabilities): void {
	cachedCapabilities = caps;
}

const KITTY_PREFIX = "\x1b_G";
const ITERM2_PREFIX = "\x1b]1337;File=";
const IMAGE_LINE_UNSAFE_REGEX = /[\x00-\x06\x08-\x1a\x1c-\x1f\x7f-\x9f\u2028\u2029]/;
const OUTER_PADDING_OR_SGR_PREFIX = /^(?:[ ]|\x1b\[[\d;:]*m)*/;
const OUTER_PADDING_OR_SGR_SUFFIX = /(?:[ ]|\x1b\[[\d;:]*m)*$/;
const VALID_KITTY_TRANSMIT_REGEX =
	/^(?:\x1b\[\d+A)?\x1b_Ga=T,f=100,q=2(?:,[A-Za-z0-9=_-]+)*;[A-Za-z0-9+/=]*\x1b\\(?:\x1b_Gm=[01];[A-Za-z0-9+/=]*\x1b\\)*(?:\x1b\[\d+B)?$/;
const VALID_ITERM2_INLINE_REGEX =
	/^(?:\x1b\[\d+A)?\x1b\]1337;File=inline=[01](?:;[A-Za-z0-9=._+/;-]+)*:[A-Za-z0-9+/=]*\x07$/;
const trustedRowTables = new WeakMap<readonly string[], Map<number, string>>();
const clippedFallbackSpans = new WeakMap<readonly string[], { readonly top: number; readonly bottom: number }[]>();

function imagePlacementCore(line: string): string | undefined {
	if (!line.includes(KITTY_PREFIX) && !line.includes(ITERM2_PREFIX)) return undefined;
	if (IMAGE_LINE_UNSAFE_REGEX.test(line)) return undefined;
	const core = line.replace(OUTER_PADDING_OR_SGR_PREFIX, "").replace(OUTER_PADDING_OR_SGR_SUFFIX, "");
	return VALID_KITTY_TRANSMIT_REGEX.test(core) || VALID_ITERM2_INLINE_REGEX.test(core) ? core : undefined;
}

/** Validates image placement syntax (transmit Kitty or inline iTerm2, with optional outer spaces/SGR). */
export function isImageLine(line: string): boolean {
	return imagePlacementCore(line) !== undefined;
}

/** Records a producer-owned image row on `rows` at `index`. */
export function markTrustedImageRow(rows: readonly string[], index: number, line: string): void {
	if (!isImageLine(line)) return;
	let table = trustedRowTables.get(rows);
	if (!table) {
		table = new Map();
		trustedRowTables.set(rows, table);
	}
	table.set(index, line);
}

/** Copies producer image row metadata when cloning `source` into `target`. */
export function copyTrustedImageRows(source: readonly string[], target: readonly string[]): void {
	const table = trustedRowTables.get(source);
	if (!table || table.size === 0) return;
	trustedRowTables.set(target, new Map(table));
}

/** Propagates producer trust across frame transforms (`Box` padding, `ContainerRenderCache` flattening). */
export function propagateTrustedImageRow(
	source: readonly string[],
	sourceIndex: number,
	target: readonly string[],
	targetIndex: number,
	targetLine: string,
): void {
	const srcLine = trustedRowTables.get(source)?.get(sourceIndex);
	if (srcLine === undefined || srcLine !== source[sourceIndex]) return;
	const srcCore = imagePlacementCore(srcLine);
	const dstCore = imagePlacementCore(targetLine);
	if (srcCore !== undefined && srcCore === dstCore) markTrustedImageRow(target, targetIndex, targetLine);
}

/** Whether `(rows, index)` carries valid producer-owned image placement metadata for `line`. */
export function isTrustedImageRow(rows: readonly string[], index: number, line = rows[index]): boolean {
	return (
		typeof line === "string" &&
		trustedRowTables.get(rows)?.get(index) === line &&
		imagePlacementCore(line) !== undefined
	);
}

/** Upward cursor row offset for a trusted multi-row placement, or undefined if not a trusted image row. */
export function trustedImageRowOffset(rows: readonly string[], index: number, line = rows[index]): number | undefined {
	if (!isTrustedImageRow(rows, index, line)) return undefined;
	const core = imagePlacementCore(line!);
	if (!core) return undefined;
	const match = /^\x1b\[(\d+)A/.exec(core);
	return match ? Number.parseInt(match[1]!, 10) : 0;
}

/** Vertical row span (`top <= bottom`) occupied by a trusted multi-row image placement anchored at `anchor`. */
export interface TrustedImageSpan {
	readonly anchor: number;
	readonly top: number;
	readonly bottom: number;
}

function unmarkTrustedImageRow(rows: readonly string[], index: number): void {
	const table = trustedRowTables.get(rows);
	if (!table) return;
	table.delete(index);
	if (table.size === 0) trustedRowTables.delete(rows);
}

/** Collects vertical footprints for all trusted image placements in `lines`. */
export function collectTrustedImageSpans(lines: readonly string[]): TrustedImageSpan[] {
	const table = trustedRowTables.get(lines);
	if (!table) return [];
	const spans: TrustedImageSpan[] = [];
	for (const [anchor, line] of table.entries()) {
		if (lines[anchor] !== line) continue;
		const rowOffset = trustedImageRowOffset(lines, anchor, line);
		if (rowOffset !== undefined) spans.push({ anchor, top: Math.max(0, anchor - rowOffset), bottom: anchor });
	}
	return spans;
}

/** Explicit fallback label when an overlay or eclipsed image cannot safely be placed at its coordinates. */
export function overlayImageFallbackText(): string {
	return libraryText().imageFallback("overlay");
}

/**
 * Slices overlay rows to `[topCropRows .. topCropRows + maxVisibleRows)` while preserving unclipped image metadata
 * and placing an explicit fallback on a surviving row whenever any image span is top- or bottom-clipped.
 */
export function sliceOverlayRowsPreservingImageMeta(
	rawLines: readonly string[],
	maxVisibleRows: number | undefined,
	topCropRows = 0,
): string[] {
	const start = Math.max(0, topCropRows);
	const end =
		maxVisibleRows === undefined ? rawLines.length : Math.min(rawLines.length, start + Math.max(0, maxVisibleRows));
	if (start === 0 && end >= rawLines.length) return rawLines as string[];
	if (end <= start) return [];
	const sliced = rawLines.slice(start, end);
	const clipped: { top: number; bottom: number }[] = [];
	for (const span of clippedFallbackSpans.get(rawLines) ?? []) {
		const visTop = Math.max(start, span.top);
		const visBottom = Math.min(end - 1, span.bottom);
		if (visTop > visBottom) continue;
		if (span.top >= start && span.top < end && visTop !== span.top) sliced[span.top - start] = "";
		sliced[visTop - start] = overlayImageFallbackText();
		clipped.push({ top: visTop - start, bottom: visBottom - start });
	}
	const table = trustedRowTables.get(rawLines);
	if (table) {
		for (const [anchor, line] of table.entries()) {
			if (rawLines[anchor] !== line) continue;
			const rowOffset = trustedImageRowOffset(rawLines, anchor, line);
			if (rowOffset === undefined) continue;
			const top = anchor - rowOffset;
			if (top >= start && anchor < end) {
				markTrustedImageRow(sliced, anchor - start, line);
				continue;
			}
			const visTop = Math.max(start, top);
			const visBottom = Math.min(end - 1, anchor);
			if (visTop <= visBottom) {
				if (anchor < end) sliced[anchor - start] = "";
				sliced[visTop - start] = overlayImageFallbackText();
				clipped.push({ top: visTop - start, bottom: visBottom - start });
			}
		}
	}
	if (clipped.length > 0) clippedFallbackSpans.set(sliced, clipped);
	return sliced;
}

function popIntersectingSpans<T extends TrustedImageSpan>(
	result: string[],
	activeSpans: T[],
	overlayTop: number,
	overlayBottom: number,
): T[] {
	if (overlayBottom < overlayTop) return [];
	const removed: T[] = [];
	for (let i = activeSpans.length - 1; i >= 0; i--) {
		const span = activeSpans[i]!;
		if (span.top > overlayBottom || span.bottom < overlayTop) continue;
		activeSpans.splice(i, 1);
		unmarkTrustedImageRow(result, span.anchor);
		if (span.anchor >= 0 && span.anchor < result.length) result[span.anchor] = "";
		removed.push(span);
	}
	return removed;
}

/**
 * Whether an overlay image placement at `(idx, col, w)` fits inside viewport bounds without horizontal clipping or
 * overlapping any surviving lower-layer image span.
 */
export function canCompositeOverlayImage(
	activeSpans: readonly TrustedImageSpan[],
	idx: number,
	overlayRowIndex: number,
	rowOffset: number,
	col: number,
	overlayWidth: number,
	termWidth: number,
	viewportStart: number,
	resultLength: number,
): boolean {
	if (col !== 0 || overlayWidth < termWidth || overlayRowIndex < rowOffset) return false;
	const top = idx - rowOffset;
	if (top < viewportStart || idx >= resultLength) return false;
	return !activeSpans.some((span) => span.top <= idx && span.bottom >= top);
}

/**
 * Composites pre-sliced overlay layers into `result`, tracking all demoted lower-layer image spans across stacked
 * overlays and placing each demoted span's fallback on its first still-visible, uncovered row.
 */
export function compositeOverlayLayers(
	result: string[],
	layers: readonly {
		readonly overlayLines: readonly string[];
		readonly row: number;
		readonly col: number;
		readonly w: number;
	}[],
	viewportStart: number,
	termWidth: number,
	compositeTextRow: (baseLine: string, rowText: string, col: number, width: number) => string,
): void {
	const activeSpans: { anchor: number; top: number; bottom: number; coveredFromLayer: number }[] =
		collectTrustedImageSpans(result).map((span) => ({ ...span, coveredFromLayer: 0 }));
	const demotedSpans: {
		top: number;
		bottom: number;
		coveredFromLayer: number;
		placement?: { readonly col: number; readonly w: number };
	}[] = [];
	const overlayRanges: { top: number; bottom: number; col: number; w: number }[] = [];

	for (let layerIndex = 0; layerIndex < layers.length; layerIndex++) {
		const { overlayLines, row, col, w } = layers[layerIndex]!;
		const overlayTop = viewportStart + row;
		const overlayBottom = overlayTop + overlayLines.length - 1;
		overlayRanges.push({ top: overlayTop, bottom: overlayBottom, col, w });

		for (const span of popIntersectingSpans(result, activeSpans, overlayTop, overlayBottom)) {
			demotedSpans.push({ top: span.top, bottom: span.bottom, coveredFromLayer: span.coveredFromLayer });
		}
		const clippedTopRows = new Set<number>();
		for (const cSpan of clippedFallbackSpans.get(overlayLines) ?? []) {
			clippedTopRows.add(cSpan.top);
			demotedSpans.push({
				top: overlayTop + cSpan.top,
				bottom: overlayTop + cSpan.bottom,
				coveredFromLayer: layerIndex + 1,
				placement: { col, w },
			});
		}

		for (let i = 0; i < overlayLines.length; i++) {
			const idx = overlayTop + i;
			if (idx < 0 || idx >= result.length) continue;
			const rowOffset = trustedImageRowOffset(overlayLines, i);
			if (rowOffset !== undefined) {
				if (
					canCompositeOverlayImage(activeSpans, idx, i, rowOffset, col, w, termWidth, viewportStart, result.length)
				) {
					result[idx] = overlayLines[i]!;
					markTrustedImageRow(result, idx, result[idx]!);
					activeSpans.push({ anchor: idx, top: idx - rowOffset, bottom: idx, coveredFromLayer: layerIndex + 1 });
					continue;
				}
				demotedSpans.push({
					top: overlayTop + Math.max(0, i - rowOffset),
					bottom: overlayTop + i,
					coveredFromLayer: layerIndex + 1,
					placement: { col, w },
				});
			}
			const rowText =
				rowOffset !== undefined || (clippedTopRows.has(i) && overlayLines[i] === overlayImageFallbackText())
					? ""
					: overlayLines[i]!;
			result[idx] = compositeTextRow(result[idx]!, rowText, col, w);
		}
	}

	for (const span of demotedSpans) {
		const visibleStart = Math.max(viewportStart, span.top);
		const visibleEnd = Math.min(result.length - 1, span.bottom);
		for (let r = visibleStart; r <= visibleEnd; r++) {
			let covered = false;
			for (let k = span.coveredFromLayer; k < overlayRanges.length; k++) {
				const range = overlayRanges[k]!;
				const horizontalOverlap =
					span.placement === undefined ||
					(range.col < span.placement.col + span.placement.w && range.col + range.w > span.placement.col);
				if (range.top <= range.bottom && r >= range.top && r <= range.bottom && horizontalOverlap) {
					covered = true;
					break;
				}
			}
			if (!covered) {
				result[r] = span.placement
					? compositeTextRow(result[r]!, overlayImageFallbackText(), span.placement.col, span.placement.w)
					: overlayImageFallbackText();
				break;
			}
		}
	}
}

/** Normalizes non-image rendered rows while preserving trusted image placement rows and their metadata. */
export function normalizeRenderedRows(lines: readonly string[], normalizeLine: (line: string) => string): string[] {
	const result = new Array<string>(lines.length);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (isTrustedImageRow(lines, i, line)) {
			result[i] = line;
			markTrustedImageRow(result, i, line);
		} else {
			result[i] = normalizeLine(line);
		}
	}
	return result;
}

/**
 * Generate a random image ID for Kitty graphics protocol.
 * Uses random IDs to avoid collisions between different module instances
 * (e.g., main app vs extensions).
 */
export function allocateImageId(): number {
	// Use random ID in range [1, 0xffffffff] to avoid collisions
	return Math.floor(Math.random() * 0xfffffffe) + 1;
}

export function encodeKitty(
	base64Data: string,
	options: {
		columns?: number;
		rows?: number;
		imageId?: number;
		/** Whether Kitty should apply its default cursor movement after placement. Default: true. */
		moveCursor?: boolean;
	} = {},
): string {
	const CHUNK_SIZE = 4096;

	const params: string[] = ["a=T", "f=100", "q=2"];

	if (options.moveCursor === false) params.push("C=1");
	if (options.columns) params.push(`c=${options.columns}`);
	if (options.rows) params.push(`r=${options.rows}`);
	if (options.imageId) params.push(`i=${options.imageId}`);

	if (base64Data.length <= CHUNK_SIZE) {
		return `\x1b_G${params.join(",")};${base64Data}\x1b\\`;
	}

	const chunks: string[] = [];
	let offset = 0;
	let isFirst = true;

	while (offset < base64Data.length) {
		const chunk = base64Data.slice(offset, offset + CHUNK_SIZE);
		const isLast = offset + CHUNK_SIZE >= base64Data.length;

		if (isFirst) {
			chunks.push(`\x1b_G${params.join(",")},m=1;${chunk}\x1b\\`);
			isFirst = false;
		} else if (isLast) {
			chunks.push(`\x1b_Gm=0;${chunk}\x1b\\`);
		} else {
			chunks.push(`\x1b_Gm=1;${chunk}\x1b\\`);
		}

		offset += CHUNK_SIZE;
	}

	return chunks.join("");
}

/**
 * Delete a Kitty graphics image by ID.
 * Uses uppercase 'I' to also free the image data.
 */
export function deleteKittyImage(imageId: number): string {
	return `\x1b_Ga=d,d=I,i=${imageId},q=2\x1b\\`;
}

/**
 * Delete all visible Kitty graphics images.
 * Uses uppercase 'A' to also free the image data.
 */
export function deleteAllKittyImages(): string {
	return "\x1b_Ga=d,d=A,q=2\x1b\\";
}

export function encodeITerm2(
	base64Data: string,
	options: {
		width?: number | string;
		height?: number | string;
		name?: string;
		preserveAspectRatio?: boolean;
		inline?: boolean;
	} = {},
): string {
	const params: string[] = [`inline=${options.inline !== false ? 1 : 0}`];

	if (options.width !== undefined) params.push(`width=${options.width}`);
	if (options.height !== undefined) params.push(`height=${options.height}`);
	if (options.name) {
		const nameBase64 = Buffer.from(options.name).toString("base64");
		params.push(`name=${nameBase64}`);
	}
	if (options.preserveAspectRatio === false) {
		params.push("preserveAspectRatio=0");
	}

	return `\x1b]1337;File=${params.join(";")}:${base64Data}\x07`;
}

export interface ImageCellSize {
	columns: number;
	rows: number;
}

export function calculateImageCellSize(
	imageDimensions: ImageDimensions,
	maxWidthCells: number,
	maxHeightCells?: number,
	cellDimensions: CellDimensions = { widthPx: 9, heightPx: 18 },
): ImageCellSize {
	const maxWidth = Math.max(1, Math.floor(maxWidthCells));
	const maxHeight = maxHeightCells === undefined ? undefined : Math.max(1, Math.floor(maxHeightCells));
	const imageWidth = Math.max(1, imageDimensions.widthPx);
	const imageHeight = Math.max(1, imageDimensions.heightPx);

	const widthScale = (maxWidth * cellDimensions.widthPx) / imageWidth;
	const heightScale = maxHeight === undefined ? widthScale : (maxHeight * cellDimensions.heightPx) / imageHeight;
	const scale = Math.min(widthScale, heightScale);

	const scaledWidthPx = imageWidth * scale;
	const scaledHeightPx = imageHeight * scale;
	const columns = Math.ceil(scaledWidthPx / cellDimensions.widthPx);
	const rows = Math.ceil(scaledHeightPx / cellDimensions.heightPx);

	return {
		columns: Math.max(1, Math.min(maxWidth, columns)),
		rows: Math.max(1, maxHeight === undefined ? rows : Math.min(maxHeight, rows)),
	};
}

export function calculateImageRows(
	imageDimensions: ImageDimensions,
	targetWidthCells: number,
	cellDimensions: CellDimensions = { widthPx: 9, heightPx: 18 },
): number {
	return calculateImageCellSize(imageDimensions, targetWidthCells, undefined, cellDimensions).rows;
}

export function getPngDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = Buffer.from(base64Data, "base64");

		if (buffer.length < 24) {
			return null;
		}

		if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) {
			return null;
		}

		const width = buffer.readUInt32BE(16);
		const height = buffer.readUInt32BE(20);

		return { widthPx: width, heightPx: height };
	} catch {
		return null;
	}
}

export function getJpegDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = Buffer.from(base64Data, "base64");

		if (buffer.length < 2) {
			return null;
		}

		if (buffer[0] !== 0xff || buffer[1] !== 0xd8) {
			return null;
		}

		let offset = 2;
		while (offset < buffer.length - 9) {
			if (buffer[offset] !== 0xff) {
				offset++;
				continue;
			}

			const marker = buffer[offset + 1];

			if (marker >= 0xc0 && marker <= 0xc2) {
				const height = buffer.readUInt16BE(offset + 5);
				const width = buffer.readUInt16BE(offset + 7);
				return { widthPx: width, heightPx: height };
			}

			if (offset + 3 >= buffer.length) {
				return null;
			}
			const length = buffer.readUInt16BE(offset + 2);
			if (length < 2) {
				return null;
			}
			offset += 2 + length;
		}

		return null;
	} catch {
		return null;
	}
}

export function getGifDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = Buffer.from(base64Data, "base64");

		if (buffer.length < 10) {
			return null;
		}

		const sig = buffer.slice(0, 6).toString("ascii");
		if (sig !== "GIF87a" && sig !== "GIF89a") {
			return null;
		}

		const width = buffer.readUInt16LE(6);
		const height = buffer.readUInt16LE(8);

		return { widthPx: width, heightPx: height };
	} catch {
		return null;
	}
}

export function getWebpDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = Buffer.from(base64Data, "base64");

		if (buffer.length < 30) {
			return null;
		}

		const riff = buffer.slice(0, 4).toString("ascii");
		const webp = buffer.slice(8, 12).toString("ascii");
		if (riff !== "RIFF" || webp !== "WEBP") {
			return null;
		}

		const chunk = buffer.slice(12, 16).toString("ascii");
		if (chunk === "VP8 ") {
			if (buffer.length < 30) return null;
			const width = buffer.readUInt16LE(26) & 0x3fff;
			const height = buffer.readUInt16LE(28) & 0x3fff;
			return { widthPx: width, heightPx: height };
		} else if (chunk === "VP8L") {
			if (buffer.length < 25) return null;
			const bits = buffer.readUInt32LE(21);
			const width = (bits & 0x3fff) + 1;
			const height = ((bits >> 14) & 0x3fff) + 1;
			return { widthPx: width, heightPx: height };
		} else if (chunk === "VP8X") {
			if (buffer.length < 30) return null;
			const width = (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16)) + 1;
			const height = (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16)) + 1;
			return { widthPx: width, heightPx: height };
		}

		return null;
	} catch {
		return null;
	}
}

export function getImageDimensions(base64Data: string, mimeType: string): ImageDimensions | null {
	if (mimeType === "image/png") {
		return getPngDimensions(base64Data);
	}
	if (mimeType === "image/jpeg") {
		return getJpegDimensions(base64Data);
	}
	if (mimeType === "image/gif") {
		return getGifDimensions(base64Data);
	}
	if (mimeType === "image/webp") {
		return getWebpDimensions(base64Data);
	}
	return null;
}

export function renderImage(
	base64Data: string,
	imageDimensions: ImageDimensions,
	options: ImageRenderOptions = {},
): { sequence: string; rows: number; imageId?: number } | null {
	const caps = getCapabilities();

	if (!caps.images) {
		return null;
	}

	const maxWidth = options.maxWidthCells ?? 80;
	const size = calculateImageCellSize(imageDimensions, maxWidth, options.maxHeightCells, getCellDimensions());

	if (caps.images === "kitty") {
		const sequence = encodeKitty(base64Data, {
			columns: size.columns,
			rows: size.rows,
			imageId: options.imageId,
			moveCursor: options.moveCursor,
		});
		return { sequence, rows: size.rows, imageId: options.imageId };
	}

	if (caps.images === "iterm2") {
		const sequence = encodeITerm2(base64Data, {
			width: size.columns,
			height: "auto",
			preserveAspectRatio: options.preserveAspectRatio ?? true,
		});
		return { sequence, rows: size.rows };
	}

	return null;
}

/**
 * Wrap text in an OSC 8 hyperlink sequence.
 * The text is rendered as a clickable hyperlink in terminals that support OSC 8
 * (Ghostty, Kitty, WezTerm, iTerm2, VSCode, and others).
 * In terminals that do not support OSC 8, the escape sequences are ignored
 * and only the plain text is displayed.
 *
 * @param text - The visible text to display
 * @param url - The URL to link to
 */
export function hyperlink(text: string, url: string): string {
	return `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
}

export function imageFallback(mimeType: string, dimensions?: ImageDimensions, filename?: string): string {
	const parts: string[] = [];
	if (filename) parts.push(filename);
	parts.push(`[${mimeType}]`);
	if (dimensions) parts.push(`${dimensions.widthPx}x${dimensions.heightPx}`);
	return libraryText().imageFallback(parts.join(" "));
}
