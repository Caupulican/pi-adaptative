import { Marked, type Token, Tokenizer, type Tokens } from "marked";
import { type AlertKind, libraryText } from "../library-text.ts";
import { getCapabilities, hyperlink, isImageLine } from "../terminal-image.ts";
import type { TerminalRows } from "../terminal-rows.ts";
import type { Component } from "../tui.ts";
import { visibleWidth, wrapTextWithAnsi } from "../utils.ts";
import { StreamingMarkdown } from "./streaming-markdown.ts";
import { CachedTextComponent, frameTextRows, type PreparedTextBlock } from "./text-layout.ts";

const STRICT_STRIKETHROUGH_REGEX = /^(~~)(?=[^\s~])((?:\\.|[^\\])*?(?:\\.|[^\s~\\]))\1(?=[^~]|$)/;

class StrictStrikethroughTokenizer extends Tokenizer {
	override del(src: string): Tokens.Del | undefined {
		const match = STRICT_STRIKETHROUGH_REGEX.exec(src);
		if (!match) {
			return undefined;
		}

		const text = match[2];
		return {
			type: "del",
			raw: match[0],
			text,
			tokens: this.lexer.inlineTokens(text),
		};
	}
}

/**
 * Candidates for reference styling in plain text: a path with a slash (`src/a.ts:12`, `~/x`, `../y/z`), a bare
 * `file.ext:line[:col]`, and an issue or pull request number (`#42`). `isReference` then drops the look-alikes.
 */
const REFERENCE_PATTERN =
	/(?<![\w/.~:@-])(?:~|\.{1,2})?\/?(?:[\w@.-]+\/)+[\w@.-]*[\w@](?::\d+(?::\d+)?)?(?![\w/])|(?<![\w/.@-])[\w-]+\.[A-Za-z]\w{0,7}:\d+(?::\d+)?|(?<![\w&#])#\d{1,6}\b/g;

/** Whether a candidate reads as a file or issue reference: not `and/or`, not a date, not a ratio. */
function isReference(candidate: string): boolean {
	if (candidate.startsWith("#")) return true;
	const path = candidate.replace(/:\d+(?::\d+)?$/, "");
	if (path !== candidate) return true;
	if (/^[\d/]+$/.test(path)) return false;
	if (/^(?:~|\.{1,2})?\//.test(path)) return true;
	if (/\.[A-Za-z]\w{0,7}$/.test(path)) return true;
	return path.split("/").length > 2;
}

function trimPartialClosingFences(tokens: readonly Token[]): void {
	const token = tokens[tokens.length - 1];
	if (token?.type === "list") {
		trimPartialClosingFences(token.items[token.items.length - 1]?.tokens ?? []);
		return;
	}
	if (token?.type === "blockquote") {
		trimPartialClosingFences(token.tokens ?? []);
		return;
	}

	if (token?.type !== "code") {
		return;
	}

	// Markdown fenced code blocks can use either backticks or tildes, with length 3 or more.
	// Capture the opening fence marker so a streamed partial closing fence shorter than
	// the opener can be removed from code content below. This prevents content from
	// shrinking when the closing fence completes during streaming.
	const opener = /^(?<marker>`{3,}|~{3,})[^\n]*(?:\n|$)/.exec(token.raw);
	const marker = opener?.groups?.marker;
	if (!marker) {
		return;
	}

	const fenceChar = marker[0];
	const partialClosingFence = new RegExp(`\\n${fenceChar}{1,${marker.length - 1}}$`);
	if (partialClosingFence.test(token.raw)) {
		token.text = token.text.replace(partialClosingFence, "");
	}
}

const markdownParser = new Marked();
markdownParser.setOptions({
	tokenizer: new StrictStrikethroughTokenizer(),
});

function lexMarkdown(source: string): readonly Token[] {
	const tokens = markdownParser.lexer(source);
	trimPartialClosingFences(tokens);
	return tokens;
}

/**
 * Default text styling for markdown content.
 * Applied to all text unless overridden by markdown formatting.
 */
export interface DefaultTextStyle {
	/** Foreground color function */
	color?: (text: string) => string;
	/** Background color function */
	bgColor?: (text: string) => string;
	/** Bold text */
	bold?: boolean;
	/** Italic text */
	italic?: boolean;
	/** Strikethrough text */
	strikethrough?: boolean;
	/** Underline text */
	underline?: boolean;
}

export type MarkdownAlertKind = AlertKind;

const ALERT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*\n?/i;

/**
 * Theme functions for markdown elements.
 * Each function takes text and returns styled text with ANSI codes.
 */
export interface MarkdownTheme {
	/** Heading text; `level` is 1 to 6 so a theme can tell the levels apart. */
	heading: (text: string, level?: number) => string;
	link: (text: string) => string;
	linkUrl: (text: string) => string;
	code: (text: string) => string;
	codeBlock: (text: string) => string;
	codeBlockBorder: (text: string) => string;
	quote: (text: string) => string;
	quoteBorder: (text: string) => string;
	hr: (text: string) => string;
	listBullet: (text: string) => string;
	bold: (text: string) => string;
	italic: (text: string) => string;
	strikethrough: (text: string) => string;
	underline: (text: string) => string;
	/** Inline `**strong**` text; defaults to `bold`. Headings and table headers keep plain `bold`. */
	strong?: (text: string) => string;
	/** Inline `*emphasis*` text; defaults to `italic`. */
	emphasis?: (text: string) => string;
	/** File paths (`src/a.ts:12`) and issue numbers (`#42`) found in plain text; unstyled when absent. */
	reference?: (text: string) => string;
	/** A code line's own surface (an added or removed diff row), painted instead of the block surface; undefined keeps it. */
	codeLineSurface?: (line: string, language?: string) => ((text: string) => string) | undefined;
	/** Tone of a `> [!NOTE]` style callout's bar and label; such quotes render as plain quotes when absent. */
	alert?: (kind: MarkdownAlertKind, text: string) => string;
	highlightCode?: (code: string, lang?: string) => string[];
	/** Prefix applied to each rendered code block line (default: "  ") */
	codeBlockIndent?: string;
	/** Surface tone painted behind every row of a code block, fence rows included. */
	codeBlockSurface?: (text: string) => string;
	/** Style for the language tag above a code block (default: styled with codeBlockBorder). */
	codeBlockLabel?: (text: string) => string;
}

export interface MarkdownOptions {
	/** Preserve source ordered-list markers instead of normalizing them from the list start. */
	preserveOrderedListMarkers?: boolean;
}

interface InlineStyleContext {
	applyText: (text: string) => string;
	stylePrefix: string;
}

export class Markdown extends CachedTextComponent implements Component {
	private defaultTextStyle?: DefaultTextStyle;
	private theme: MarkdownTheme;
	private options: MarkdownOptions;
	private defaultStylePrefix?: string;
	private streaming?: StreamingMarkdown;
	private streamingActive = false;

	constructor(
		text: string,
		paddingX: number,
		paddingY: number,
		theme: MarkdownTheme,
		defaultTextStyle?: DefaultTextStyle,
		options?: MarkdownOptions,
	) {
		super(text, paddingX, paddingY);
		this.theme = theme;
		this.defaultTextStyle = defaultTextStyle;
		this.options = options ? { ...options } : {};
	}

	/** The live preview can defer work until the authoritative final Markdown render. */
	setStreaming(streaming: boolean): void {
		if (this.streamingActive === streaming) return;
		this.streamingActive = streaming;
		if (streaming) this.streaming = new StreamingMarkdown();
		this.renderState.invalidate();
	}

	override invalidate(): void {
		super.invalidate();
		this.streaming?.clear();
		this.defaultStylePrefix = undefined;
	}

	protected layoutRows({ normalizedText, contentWidth }: PreparedTextBlock, width: number): TerminalRows {
		const wrapped = this.streaming
			? this.streaming.render(
					normalizedText.replace(/\r\n?/g, "\n"),
					contentWidth,
					{
						lex: lexMarkdown,
						render: (tokens, columns, first, end) => this.renderTokenRows(tokens, columns, first, end),
						preview: (text, columns) => this.renderPlainPreview(text, columns),
					},
					!this.streamingActive,
				)
			: this.renderTokenRows(lexMarkdown(normalizedText), contentWidth);
		if (!this.streamingActive) this.streaming = undefined;
		return frameTextRows(wrapped, {
			width,
			paddingX: this.paddingX,
			paddingY: this.paddingY,
			background: this.defaultTextStyle?.bgColor,
			isPassthrough: isImageLine,
		});
	}

	private getBlockquotePrefix(token: Tokens.Blockquote): { alertKind?: AlertKind; prefix: string; width: number } {
		const alertKind = this.theme.alert ? this.alertKindOf(token) : undefined;
		const barStyle = alertKind
			? (text: string) => this.theme.alert!(alertKind, text)
			: (text: string) => this.theme.quoteBorder(text);
		const prefix = barStyle("│ ");
		return { alertKind, prefix, width: visibleWidth(prefix) };
	}

	private renderTokenRows(tokens: readonly Token[], width: number, start = 0, end = tokens.length): string[] {
		const wrapped: string[] = [];
		for (let i = start; i < end; i++) {
			const token = tokens[i]!;
			const nextToken = tokens[i + 1];
			const prewrapped =
				(token.type === "code" && Boolean(this.theme.codeBlockSurface)) ||
				(token.type === "blockquote" && width > this.getBlockquotePrefix(token as Tokens.Blockquote).width);
			for (const line of this.renderToken(token, width, nextToken?.type)) {
				if (line === "" || isImageLine(line) || (prewrapped && visibleWidth(line) <= width)) {
					wrapped.push(line);
					continue;
				}
				for (const row of wrapTextWithAnsi(line, width)) wrapped.push(row);
			}
		}
		return wrapped;
	}

	private renderPlainPreview(text: string, width: number): string[] {
		// The cut can start inside terminal control data. Only printable source reaches this preview.
		const plain = Array.from(text, (char) => {
			const code = char.charCodeAt(0);
			return char === "\n" || (code >= 32 && (code < 127 || code > 159)) ? char : "";
		}).join("");
		return ["…", ...wrapTextWithAnsi(this.applyDefaultStyle(plain), width)];
	}

	/**
	 * Apply default text style to a string.
	 * This is the base styling applied to all text content.
	 * NOTE: Background color is NOT applied here - it's applied at the padding stage
	 * to ensure it extends to the full line width.
	 */
	private applyDefaultStyle(text: string): string {
		if (!this.defaultTextStyle) {
			return text;
		}
		return this.applyConfiguredDefaultStyle(text);
	}

	private applyConfiguredDefaultStyle(text: string): string {
		const style = this.defaultTextStyle;
		if (!style) return text;
		let styled = text;

		// Apply foreground color (NOT background - that's applied at padding stage)
		if (style.color) {
			styled = style.color(styled);
		}

		// Apply text decorations using this.theme
		if (style.bold) {
			styled = this.theme.bold(styled);
		}
		if (style.italic) {
			styled = this.theme.italic(styled);
		}
		if (style.strikethrough) {
			styled = this.theme.strikethrough(styled);
		}
		if (style.underline) {
			styled = this.theme.underline(styled);
		}

		return styled;
	}

	private getDefaultStylePrefix(): string {
		if (!this.defaultTextStyle) {
			return "";
		}

		if (this.defaultStylePrefix !== undefined) {
			return this.defaultStylePrefix;
		}

		const sentinel = "\u0000";
		const styled = this.applyConfiguredDefaultStyle(sentinel);

		const sentinelIndex = styled.indexOf(sentinel);
		this.defaultStylePrefix = sentinelIndex >= 0 ? styled.slice(0, sentinelIndex) : "";
		return this.defaultStylePrefix;
	}

	private getStylePrefix(styleFn: (text: string) => string): string {
		const sentinel = "\u0000";
		const styled = styleFn(sentinel);
		const sentinelIndex = styled.indexOf(sentinel);
		return sentinelIndex >= 0 ? styled.slice(0, sentinelIndex) : "";
	}

	private getDefaultInlineStyleContext(): InlineStyleContext {
		return {
			applyText: (text: string) => this.applyDefaultStyle(text),
			stylePrefix: this.getDefaultStylePrefix(),
		};
	}

	private renderToken(
		token: Token,
		width: number,
		nextTokenType?: string,
		styleContext?: InlineStyleContext,
	): string[] {
		const lines: string[] = [];

		switch (token.type) {
			case "heading": {
				const headingLevel = token.depth;
				const headingPrefix = `${"#".repeat(headingLevel)} `;

				// Build a heading-specific style context so inline tokens (codespan, bold, etc.)
				// restore heading styling after their own ANSI resets instead of falling back to
				// the default text style.
				let headingStyleFn: (text: string) => string;
				if (headingLevel === 1) {
					headingStyleFn = (text: string) => this.theme.heading(this.theme.bold(this.theme.underline(text)), 1);
				} else {
					headingStyleFn = (text: string) => this.theme.heading(this.theme.bold(text), headingLevel);
				}

				const headingStyleContext: InlineStyleContext = {
					applyText: headingStyleFn,
					stylePrefix: this.getStylePrefix(headingStyleFn),
				};

				const headingText = this.renderInlineTokens(token.tokens || [], headingStyleContext);
				const styledHeading = headingLevel >= 2 ? headingStyleFn(headingPrefix) + headingText : headingText;
				lines.push(styledHeading);
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after headings (unless space token follows)
				}
				break;
			}

			case "paragraph": {
				const paragraphText = this.renderInlineTokens(token.tokens || [], styleContext);
				lines.push(paragraphText);
				// Don't add spacing if next token is space or list
				if (nextTokenType && nextTokenType !== "list" && nextTokenType !== "space") {
					lines.push("");
				}
				break;
			}

			case "text":
				lines.push(this.renderInlineTokens([token], styleContext));
				break;

			case "code": {
				const indent = this.theme.codeBlockIndent ?? "  ";
				const label = this.theme.codeBlockLabel;
				// The language is a quiet tag above the code, not a fence; the surface (or the indent) frames the block.
				const language = token.lang?.trim().split(/\s+/)[0] || undefined;
				const surface = this.theme.codeBlockSurface;
				const rows: string[] = [];
				const rowSurfaces: Array<((text: string) => string) | undefined> = [];
				if (language) rows.push(indent + (label ?? this.theme.codeBlockBorder)(language));
				else if (surface) rows.push("");
				const sourceLines = token.text.split("\n");
				const highlighted = this.theme.highlightCode?.(token.text, language);
				for (const [lineIndex, sourceLine] of sourceLines.entries()) {
					rowSurfaces[rows.length] = this.theme.codeLineSurface?.(sourceLine, language);
					rows.push(`${indent}${highlighted ? (highlighted[lineIndex] ?? "") : this.theme.codeBlock(sourceLine)}`);
				}
				if (surface) {
					rows.push("");
					// Wrap first so every wrapped row carries the surface out to the content edge.
					for (const [rowIndex, row] of rows.entries()) {
						const paint = rowSurfaces[rowIndex] ?? surface;
						for (const wrapped of row === "" ? [""] : wrapTextWithAnsi(row, width)) {
							const padded = wrapped + " ".repeat(Math.max(0, width - visibleWidth(wrapped)));
							const painted = paint(padded);
							// A surface that paints nothing (theme without one, NO_COLOR) leaves the row unpadded.
							lines.push(painted === padded ? wrapped : painted);
						}
					}
				} else {
					lines.push(...rows);
				}
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after code blocks (unless space token follows)
				}
				break;
			}

			case "list": {
				const listLines = this.renderList(token as Tokens.List, 0, width, styleContext);
				lines.push(...listLines);
				// Don't add spacing after lists if a space token follows
				// (the space token will handle it)
				break;
			}

			case "table": {
				const tableLines = this.renderTable(token as Tokens.Table, width, nextTokenType, styleContext);
				lines.push(...tableLines);
				break;
			}

			case "blockquote": {
				const {
					alertKind,
					prefix: quotePrefix,
					width: quotePrefixWidth,
				} = this.getBlockquotePrefix(token as Tokens.Blockquote);
				const quoteStyle = alertKind
					? (text: string) => text
					: (text: string) => this.theme.quote(this.theme.italic(text));
				const quoteStylePrefix = this.getStylePrefix(quoteStyle);
				const applyQuoteStyle = (line: string): string => {
					if (!quoteStylePrefix) {
						return quoteStyle(line);
					}
					const lineWithReappliedStyle = line.replace(/\x1b\[0m/g, `\x1b[0m${quoteStylePrefix}`);
					return quoteStyle(lineWithReappliedStyle);
				};

				// Calculate available width for quote content using actual measured border width (supports ambiguous-wide mode)
				const quoteContentWidth = Math.max(1, width - quotePrefixWidth);

				// Blockquotes contain block-level tokens (paragraph, list, code, etc.), so render
				// children with renderToken() instead of renderInlineTokens().
				// Default message style should not apply inside blockquotes.
				const quoteInlineStyleContext: InlineStyleContext = {
					applyText: (text: string) => text,
					stylePrefix: quoteStylePrefix,
				};
				const quoteTokens = alertKind ? this.withoutAlertMarker(token as Tokens.Blockquote) : token.tokens || [];
				const renderedQuoteLines: string[] = [];
				if (alertKind)
					renderedQuoteLines.push(this.theme.alert!(alertKind, this.theme.bold(libraryText().alert[alertKind])));
				for (let i = 0; i < quoteTokens.length; i++) {
					const quoteToken = quoteTokens[i];
					const nextQuoteToken = quoteTokens[i + 1];
					renderedQuoteLines.push(
						...this.renderToken(quoteToken, quoteContentWidth, nextQuoteToken?.type, quoteInlineStyleContext),
					);
				}

				// Avoid rendering an extra empty quote line before the outer blockquote spacing.
				while (renderedQuoteLines.length > 0 && renderedQuoteLines[renderedQuoteLines.length - 1] === "") {
					renderedQuoteLines.pop();
				}

				for (const quoteLine of renderedQuoteLines) {
					const styledLine = applyQuoteStyle(quoteLine);
					const wrappedLines = wrapTextWithAnsi(styledLine, quoteContentWidth);
					for (const wrappedLine of wrappedLines) {
						lines.push(quotePrefix + wrappedLine);
					}
				}
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after blockquotes (unless space token follows)
				}
				break;
			}

			case "hr":
				lines.push(this.theme.hr("─".repeat(Math.min(width, 80))));
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after horizontal rules (unless space token follows)
				}
				break;

			case "html":
				// Render HTML as plain text (escaped for terminal)
				if ("raw" in token && typeof token.raw === "string") {
					lines.push(this.applyDefaultStyle(token.raw.trim()));
				}
				break;

			case "space":
				// Space tokens represent blank lines in markdown
				lines.push("");
				break;

			default:
				// Handle any other token types as plain text
				if ("text" in token && typeof token.text === "string") {
					lines.push(token.text);
				}
		}

		return lines;
	}

	/** The callout kind of a `> [!NOTE]` style quote, when its first line is the marker. */
	private alertKindOf(token: Tokens.Blockquote): MarkdownAlertKind | undefined {
		const first = token.tokens?.[0];
		if (first?.type !== "paragraph") return undefined;
		const match = ALERT_MARKER.exec(first.text);
		return match ? (match[1].toLowerCase() as MarkdownAlertKind) : undefined;
	}

	/** The quote's tokens with the `[!KIND]` marker taken off the first paragraph. */
	private withoutAlertMarker(token: Tokens.Blockquote): Token[] {
		const [first, ...rest] = token.tokens ?? [];
		if (first?.type !== "paragraph") return token.tokens ?? [];
		const marker = ALERT_MARKER.exec(first.text)?.[0] ?? "";
		const inline = [...(first.tokens ?? [])];
		const head = inline[0];
		if (head && "text" in head) inline[0] = { ...head, text: head.text.slice(marker.length) } as Token;
		return [{ ...first, text: first.text.slice(marker.length), tokens: inline } as Token, ...rest].filter(
			(entry) => !(entry.type === "paragraph" && entry.text === ""),
		);
	}

	/** Plain text with its references (paths, `#42`) in the theme's reference style; the rest keeps the surrounding style. */
	private renderTextWithReferences(text: string, applyText: (text: string) => string, stylePrefix: string): string {
		const reference = this.theme.reference;
		if (!reference) return applyText(text);
		const parts: string[] = [];
		let last = 0;
		for (const match of text.matchAll(REFERENCE_PATTERN)) {
			const found = match[0];
			if (!isReference(found)) continue;
			if (match.index > last) parts.push(applyText(text.slice(last, match.index)));
			parts.push(reference(found), stylePrefix);
			last = match.index + found.length;
		}
		if (last === 0) return applyText(text);
		if (last < text.length) parts.push(applyText(text.slice(last)));
		return parts.join("");
	}

	private renderInlineTokens(tokens: Token[], styleContext?: InlineStyleContext): string {
		const parts: string[] = [];
		const resolvedStyleContext = styleContext ?? this.getDefaultInlineStyleContext();
		const { applyText, stylePrefix } = resolvedStyleContext;
		const applyTextWithNewlines = (text: string): string => {
			const segments: string[] = text.split("\n");
			return segments.map((segment: string) => applyText(segment)).join("\n");
		};

		for (const token of tokens) {
			switch (token.type) {
				case "text":
					// Text tokens in list items can have nested tokens for inline formatting
					if (token.tokens && token.tokens.length > 0) {
						parts.push(this.renderInlineTokens(token.tokens, resolvedStyleContext));
					} else {
						parts.push(this.renderTextWithReferences(token.text, applyTextWithNewlines, stylePrefix));
					}
					break;

				case "paragraph":
					// Paragraph tokens contain nested inline tokens
					parts.push(this.renderInlineTokens(token.tokens || [], resolvedStyleContext));
					break;

				case "strong": {
					const boldContent = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					parts.push((this.theme.strong ?? this.theme.bold)(boldContent), stylePrefix);
					break;
				}

				case "em": {
					const italicContent = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					parts.push((this.theme.emphasis ?? this.theme.italic)(italicContent), stylePrefix);
					break;
				}

				case "codespan":
					parts.push(this.theme.code(token.text), stylePrefix);
					break;

				case "link": {
					const linkText = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					const styledLink = this.theme.link(this.theme.underline(linkText));
					if (getCapabilities().hyperlinks) {
						// OSC 8: render as a clickable hyperlink. The URL is not printed inline,
						// so we always show only the link text regardless of whether it matches href.
						parts.push(hyperlink(styledLink, token.href), stylePrefix);
					} else {
						// Fallback: print URL in parentheses when text differs from href.
						// Compare raw token.text (not styled) against href for the equality check.
						// For mailto: links strip the prefix (autolinked emails use text="foo@bar.com"
						// but href="mailto:foo@bar.com").
						const hrefForComparison = token.href.startsWith("mailto:") ? token.href.slice(7) : token.href;
						if (token.text === token.href || token.text === hrefForComparison) {
							parts.push(styledLink, stylePrefix);
						} else {
							parts.push(styledLink, this.theme.linkUrl(` (${token.href})`), stylePrefix);
						}
					}
					break;
				}

				case "br":
					parts.push("\n");
					break;

				case "del": {
					const delContent = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					parts.push(this.theme.strikethrough(delContent), stylePrefix);
					break;
				}

				case "html":
					// Render inline HTML as plain text
					if ("raw" in token && typeof token.raw === "string") {
						parts.push(applyTextWithNewlines(token.raw));
					}
					break;

				default:
					// Handle any other inline token types as plain text
					if ("text" in token && typeof token.text === "string") {
						parts.push(applyTextWithNewlines(token.text));
					}
			}
		}

		while (stylePrefix && parts[parts.length - 1] === stylePrefix) {
			parts.pop();
		}

		return parts.join("");
	}

	private getOrderedListMarker(item: Tokens.ListItem): string | undefined {
		const match = /^(?: {0,3})(\d{1,9}[.)])[ \t]+/.exec(item.raw);
		return match ? `${match[1]} ` : undefined;
	}

	/**
	 * Render a list with proper nesting support
	 */
	private renderList(token: Tokens.List, depth: number, width: number, styleContext?: InlineStyleContext): string[] {
		const lines: string[] = [];
		const indent = "    ".repeat(depth);
		// Use the list's start property (defaults to 1 for ordered lists)
		const startNumber = typeof token.start === "number" ? token.start : 1;

		for (let i = 0; i < token.items.length; i++) {
			const item = token.items[i];
			const bullet = token.ordered
				? this.options.preserveOrderedListMarkers
					? (this.getOrderedListMarker(item) ?? `${startNumber + i}. `)
					: `${startNumber + i}. `
				: item.task
					? ""
					: "• ";
			const taskMarker = item.task ? `[${item.checked ? "✓" : " "}] ` : "";
			const marker = bullet + taskMarker;
			const firstPrefix = indent + this.theme.listBullet(marker);
			const continuationPrefix = indent + " ".repeat(visibleWidth(marker));
			const itemWidth = Math.max(1, width - visibleWidth(firstPrefix));
			let renderedAnyLine = false;

			for (const itemToken of item.tokens) {
				if (itemToken.type === "list") {
					lines.push(...this.renderList(itemToken as Tokens.List, depth + 1, width, styleContext));
					renderedAnyLine = true;
					continue;
				}

				const itemLines = this.renderToken(itemToken, itemWidth, undefined, styleContext);
				for (const line of itemLines) {
					for (const wrappedLine of wrapTextWithAnsi(line, itemWidth)) {
						const linePrefix = renderedAnyLine ? continuationPrefix : firstPrefix;
						lines.push(linePrefix + wrappedLine);
						renderedAnyLine = true;
					}
				}
			}

			if (!renderedAnyLine) {
				lines.push(firstPrefix);
			}
		}

		return lines;
	}

	/**
	 * Get the visible width of the longest word in a string.
	 */
	private getLongestWordWidth(text: string, maxWidth?: number): number {
		const words = text.split(/\s+/).filter((word) => word.length > 0);
		let longest = 0;
		for (const word of words) {
			longest = Math.max(longest, visibleWidth(word));
		}
		if (maxWidth === undefined) {
			return longest;
		}
		return Math.min(longest, maxWidth);
	}

	/**
	 * Wrap a table cell to fit into a column.
	 *
	 * Delegates to wrapTextWithAnsi() so ANSI codes + long tokens are handled
	 * consistently with the rest of the renderer.
	 */
	private wrapCellText(text: string, maxWidth: number): string[] {
		return wrapTextWithAnsi(text, Math.max(1, maxWidth));
	}

	/**
	 * Render a table with width-aware cell wrapping.
	 * Cells that don't fit are wrapped to multiple lines.
	 */
	private renderTable(
		token: Tokens.Table,
		availableWidth: number,
		nextTokenType?: string,
		styleContext?: InlineStyleContext,
	): string[] {
		const lines: string[] = [];
		const numCols = token.header.length;

		if (numCols === 0) {
			return lines;
		}

		// Calculate border overhead: "│ " + (n-1) * " │ " + " │"
		// = 2 + (n-1) * 3 + 2 = 3n + 1
		const borderOverhead = 3 * numCols + 1;
		const availableForCells = availableWidth - borderOverhead;
		if (availableForCells < numCols) {
			// Too narrow to render a stable table. Fall back to raw markdown.
			const fallbackLines = token.raw ? wrapTextWithAnsi(token.raw, availableWidth) : [];
			if (nextTokenType && nextTokenType !== "space") {
				fallbackLines.push("");
			}
			return fallbackLines;
		}

		const maxUnbrokenWordWidth = 30;

		// Calculate natural column widths (what each column needs without constraints)
		const renderedHeaders: string[] = new Array(numCols);
		const renderedRows: string[][] = new Array(token.rows.length);
		const naturalWidths: number[] = [];
		const minWordWidths: number[] = [];
		for (let i = 0; i < numCols; i++) {
			const headerText = this.renderInlineTokens(token.header[i].tokens || [], styleContext);
			renderedHeaders[i] = headerText;
			naturalWidths[i] = visibleWidth(headerText);
			minWordWidths[i] = Math.max(1, this.getLongestWordWidth(headerText, maxUnbrokenWordWidth));
		}
		for (let rowIndex = 0; rowIndex < token.rows.length; rowIndex++) {
			const row = token.rows[rowIndex]!;
			const renderedRow: string[] = new Array(row.length);
			for (let i = 0; i < row.length; i++) {
				const cellText = this.renderInlineTokens(row[i].tokens || [], styleContext);
				renderedRow[i] = cellText;
				naturalWidths[i] = Math.max(naturalWidths[i] || 0, visibleWidth(cellText));
				minWordWidths[i] = Math.max(
					minWordWidths[i] || 1,
					this.getLongestWordWidth(cellText, maxUnbrokenWordWidth),
				);
			}
			renderedRows[rowIndex] = renderedRow;
		}

		let minColumnWidths = minWordWidths;
		let minCellsWidth = minColumnWidths.reduce((a, b) => a + b, 0);

		if (minCellsWidth > availableForCells) {
			minColumnWidths = new Array(numCols).fill(1);
			const remaining = availableForCells - numCols;

			if (remaining > 0) {
				const totalWeight = minWordWidths.reduce((total, width) => total + Math.max(0, width - 1), 0);
				const growth = minWordWidths.map((width) => {
					const weight = Math.max(0, width - 1);
					return totalWeight > 0 ? Math.floor((weight / totalWeight) * remaining) : 0;
				});

				for (let i = 0; i < numCols; i++) {
					minColumnWidths[i] += growth[i] ?? 0;
				}

				const allocated = growth.reduce((total, width) => total + width, 0);
				let leftover = remaining - allocated;
				for (let i = 0; leftover > 0 && i < numCols; i++) {
					minColumnWidths[i]++;
					leftover--;
				}
			}

			minCellsWidth = minColumnWidths.reduce((a, b) => a + b, 0);
		}

		// Calculate column widths that fit within available width
		const totalNaturalWidth = naturalWidths.reduce((a, b) => a + b, 0) + borderOverhead;
		let columnWidths: number[];

		if (totalNaturalWidth <= availableWidth) {
			// Everything fits naturally
			columnWidths = naturalWidths.map((width, index) => Math.max(width, minColumnWidths[index]));
		} else {
			// Need to shrink columns to fit
			const totalGrowPotential = naturalWidths.reduce((total, width, index) => {
				return total + Math.max(0, width - minColumnWidths[index]);
			}, 0);
			const extraWidth = Math.max(0, availableForCells - minCellsWidth);
			columnWidths = minColumnWidths.map((minWidth, index) => {
				const naturalWidth = naturalWidths[index];
				const minWidthDelta = Math.max(0, naturalWidth - minWidth);
				let grow = 0;
				if (totalGrowPotential > 0) {
					grow = Math.floor((minWidthDelta / totalGrowPotential) * extraWidth);
				}
				return minWidth + grow;
			});

			// Adjust for rounding errors - distribute remaining space
			const allocated = columnWidths.reduce((a, b) => a + b, 0);
			let remaining = availableForCells - allocated;
			while (remaining > 0) {
				let grew = false;
				for (let i = 0; i < numCols && remaining > 0; i++) {
					if (columnWidths[i] < naturalWidths[i]) {
						columnWidths[i]++;
						remaining--;
						grew = true;
					}
				}
				if (!grew) {
					break;
				}
			}
		}

		// Borders take the rule tone, so the cells carry the eye; columns follow the markdown alignment row.
		const border = (text: string) => this.theme.hr(text);
		const bar = border("│");
		const alignCell = (text: string, colIdx: number): string => {
			const gap = Math.max(0, columnWidths[colIdx] - visibleWidth(text));
			const align = token.align?.[colIdx];
			if (align === "right") return " ".repeat(gap) + text;
			if (align === "center") return " ".repeat(Math.floor(gap / 2)) + text + " ".repeat(gap - Math.floor(gap / 2));
			return text + " ".repeat(gap);
		};
		const joinRow = (cells: string[]) => `${bar} ${cells.join(` ${bar} `)} ${bar}`;

		// Render top border
		const topBorderCells = columnWidths.map((w) => "─".repeat(w));
		lines.push(border(`┌─${topBorderCells.join("─┬─")}─┐`));

		// Render header with wrapping
		const headerCellLines: string[][] = renderedHeaders.map((text, i) => this.wrapCellText(text, columnWidths[i]));
		const headerLineCount = Math.max(...headerCellLines.map((c) => c.length));

		for (let lineIdx = 0; lineIdx < headerLineCount; lineIdx++) {
			const rowParts = headerCellLines.map((cellLines, colIdx) => {
				return this.theme.bold(alignCell(cellLines[lineIdx] || "", colIdx));
			});
			lines.push(joinRow(rowParts));
		}

		// Render separator
		const separatorCells = columnWidths.map((w) => "─".repeat(w));
		const separatorLine = border(`├─${separatorCells.join("─┼─")}─┤`);
		lines.push(separatorLine);

		// Render rows with wrapping; a row rule appears only when some cell wraps, so rows stay tellable apart.
		const wrappedRows = renderedRows.map((row) => row.map((text, i) => this.wrapCellText(text, columnWidths[i])));
		const anyWrapped = wrappedRows.some((cells) => cells.some((cell) => cell.length > 1));
		for (let rowIndex = 0; rowIndex < wrappedRows.length; rowIndex++) {
			const rowCellLines = wrappedRows[rowIndex];
			const rowLineCount = Math.max(...rowCellLines.map((c) => c.length));

			for (let lineIdx = 0; lineIdx < rowLineCount; lineIdx++) {
				const rowParts = rowCellLines.map((cellLines, colIdx) => alignCell(cellLines[lineIdx] || "", colIdx));
				lines.push(joinRow(rowParts));
			}

			if (anyWrapped && rowIndex < wrappedRows.length - 1) {
				lines.push(separatorLine);
			}
		}

		// Render bottom border
		const bottomBorderCells = columnWidths.map((w) => "─".repeat(w));
		lines.push(border(`└─${bottomBorderCells.join("─┴─")}─┘`));

		if (nextTokenType && nextTokenType !== "space") {
			lines.push(""); // Add spacing after table
		}
		return lines;
	}
}
