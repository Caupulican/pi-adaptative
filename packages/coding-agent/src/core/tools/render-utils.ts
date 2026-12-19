import * as os from "node:os";
import { relative } from "node:path";
import { pathToFileURL } from "node:url";
import { getCapabilities, getImageDimensions, hyperlink, imageFallback, Text } from "@caupulican/pi-tui";
import type { LsToolDetails } from "../../kernel/tool-contracts/ls.ts";
import { toPosixPath } from "../../kernel/utils/paths.ts";
import { sanitizeBinaryOutput } from "../../kernel/utils/shell-output.ts";
import { DEFAULT_MAX_BYTES, formatSize } from "../../kernel/utils/truncate.ts";
import { keyHint } from "../../presentation/keybinding-hints.ts";
import type { Theme } from "../../presentation/theme-model.ts";
import { stripAnsi } from "../../utils/ansi.ts";
import { resolvePath } from "../../utils/paths.ts";
import type { ToolRenderResultOptions } from "../extensions/types.ts";
import { interfaceText } from "../language/interface-text.ts";
import type { FindToolDetails } from "./schemas/find.ts";
import type { GrepToolDetails } from "./schemas/grep.ts";

function looksLikeWindowsAbsolutePath(path: string): boolean {
	return /^[a-zA-Z]:[\\/]/.test(path);
}

function addCandidate(candidates: string[], value: string | undefined): void {
	if (!value || candidates.includes(value)) return;
	candidates.push(value);
}

export function shortenPath(path: unknown, cwd?: string): string {
	if (typeof path !== "string") return "";
	const candidates: string[] = [];
	addCandidate(candidates, toPosixPath(path));

	const home = os.homedir();
	if (path.startsWith(home)) {
		addCandidate(candidates, `~${toPosixPath(path.slice(home.length))}`);
	}

	if (cwd && (process.platform === "win32" || !looksLikeWindowsAbsolutePath(path))) {
		try {
			const absolutePath = resolvePath(path, cwd);
			const resolvedCwd = resolvePath(cwd);
			const relativePath = relative(resolvedCwd, absolutePath) || ".";
			addCandidate(candidates, toPosixPath(relativePath));
		} catch {
			// Keep the raw/home-shortened candidates when a path cannot be resolved for display.
		}
	}

	return candidates.reduce((shortest, candidate) => (candidate.length < shortest.length ? candidate : shortest));
}

export function linkPath(styledText: string, rawPath: string, cwd: string): string {
	if (!getCapabilities().hyperlinks) return styledText;
	const absolutePath = resolvePath(rawPath, cwd);
	return hyperlink(styledText, pathToFileURL(absolutePath).href);
}

export function str(value: unknown): string | null {
	if (typeof value === "string") return value;
	if (value == null) return "";
	return null;
}

export function replaceTabs(text: string): string {
	return text.replace(/\t/g, "   ");
}

export function normalizeDisplayText(text: string): string {
	return text.replace(/\r/g, "");
}

export function getTextOutput(
	result: { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> } | undefined,
	showImages: boolean,
): string {
	if (!result) return "";

	const textBlocks = result.content.filter((c) => c.type === "text");
	const imageBlocks = result.content.filter((c) => c.type === "image");

	let output = textBlocks.map((c) => sanitizeBinaryOutput(stripAnsi(c.text || "")).replace(/\r/g, "")).join("\n");

	const caps = getCapabilities();
	if (imageBlocks.length > 0 && (!caps.images || !showImages)) {
		const imageIndicators = imageBlocks
			.map((img) => {
				const mimeType = img.mimeType ?? "image/unknown";
				const dims =
					img.data && img.mimeType ? (getImageDimensions(img.data, img.mimeType) ?? undefined) : undefined;
				return imageFallback(mimeType, dims);
			})
			.join("\n");
		output = output ? `${output}\n${imageIndicators}` : imageIndicators;
	}

	return output;
}

export function formatCollapsedToolOutputHint(currentTheme: Theme): string {
	return `\n${currentTheme.fg("muted", "...")} ${keyHint("app.tools.expand", interfaceText().conversation.toExpand)}`;
}

export function toolTextResult<TDetails extends object>(formatted: {
	text: string;
	details: TDetails;
}): {
	content: [{ type: "text"; text: string }];
	details: TDetails | undefined;
} {
	return {
		content: [{ type: "text", text: formatted.text }],
		details: Object.keys(formatted.details).length > 0 ? formatted.details : undefined,
	};
}

/**
 * A text tool result as a bounded block: every line in the output tone, cut at `maxLines` unless
 * expanded, with the hidden count named. Shared by the read-only tools whose result is plain text.
 */
export function renderBoundedTextResult(
	result: { content: readonly { type: string; text?: string }[] },
	expanded: boolean,
	theme: Theme,
	lastComponent: unknown,
	maxLines: number,
): Text {
	const content = result.content.find((part) => part.type === "text");
	const body = content && "text" in content ? (content.text ?? "") : "";
	const lines = body.split("\n");
	const shown = expanded ? lines.length : maxLines;
	let rendered = lines
		.slice(0, shown)
		.map((line) => theme.fg("toolOutput", line))
		.join("\n");
	if (lines.length > shown) rendered += `\n${theme.fg("muted", `... (${lines.length - shown} more lines)`)}`;
	return renderTextComponent(lastComponent, rendered);
}

export function renderTextComponent(lastComponent: unknown, content: string): Text {
	const text = lastComponent instanceof Text ? lastComponent : new Text("", 0, 0);
	text.setText(content);
	return text;
}

export function invalidArgText(theme: Theme): string {
	return theme.fg("error", "[invalid arg]");
}

export function renderToolPath(
	rawPath: string | null,
	theme: Theme,
	cwd: string,
	options?: { emptyFallback?: string },
): string {
	if (rawPath === null) return invalidArgText(theme);
	const value = rawPath || options?.emptyFallback;
	if (!value) return theme.fg("toolOutput", "...");
	return linkPath(theme.fg("accent", shortenPath(value, cwd)), value, cwd);
}

/** Collapsed results show only the expansion hint. Expanded results keep all lines and tool-specific warnings. */
export function renderCollapsedTextResult<TDetails>(warningsFor: (details: TDetails | undefined) => string[]) {
	return (
		result: { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; details?: TDetails },
		options: ToolRenderResultOptions,
		theme: Theme,
		context: { lastComponent: unknown; showImages: boolean },
	): Text => {
		const output = getTextOutput(result, context.showImages).trim();
		const warnings = warningsFor(result.details);
		let text = "";
		if (!options.expanded) {
			if (output || warnings.length) text = formatCollapsedToolOutputHint(theme);
		} else {
			if (output)
				text = `\n${output
					.split("\n")
					.map((line) => theme.fg("toolOutput", line))
					.join("\n")}`;
			if (warnings.length) text += `\n${theme.fg("warning", `[Truncated: ${warnings.join(", ")}]`)}`;
		}
		return renderTextComponent(context.lastComponent, text);
	};
}

export function renderSearchCall(tool: "find" | "grep") {
	return (
		args: { pattern: string; path?: string; glob?: string; limit?: number } | undefined,
		theme: Theme,
		context: { cwd: string; lastComponent: unknown },
	): Text => {
		const pattern = str(args?.pattern);
		const rawPath = str(args?.path);
		const invalid = invalidArgText(theme);
		const path = rawPath === null ? invalid : shortenPath(rawPath || ".", context.cwd);
		const glob = tool === "grep" && str(args?.glob);
		const limit = args?.limit;
		let text =
			theme.fg("toolTitle", theme.bold(tool)) +
			" " +
			(pattern === null ? invalid : theme.fg("accent", tool === "grep" ? `/${pattern}/` : pattern)) +
			theme.fg("toolOutput", ` in ${path}`);
		if (glob) text += theme.fg("toolOutput", ` (${glob})`);
		if (limit !== undefined)
			text += theme.fg("toolOutput", tool === "grep" ? ` limit ${limit}` : ` (limit ${limit})`);
		return renderTextComponent(context.lastComponent, text);
	};
}

export const renderSearchResult = renderCollapsedTextResult<FindToolDetails | GrepToolDetails | LsToolDetails>(
	(details) => {
		const warnings: string[] = [];
		if (!details) return warnings;
		if ("resultLimitReached" in details && details.resultLimitReached)
			warnings.push(`${details.resultLimitReached} results limit`);
		if ("matchLimitReached" in details && details.matchLimitReached)
			warnings.push(`${details.matchLimitReached} matches limit`);
		if ("entryLimitReached" in details && details.entryLimitReached)
			warnings.push(`${details.entryLimitReached} entries limit`);
		if (details.truncation?.truncated)
			warnings.push(`${formatSize(details.truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit`);
		if ("linesTruncated" in details && details.linesTruncated) warnings.push("some lines truncated");
		return warnings;
	},
);
