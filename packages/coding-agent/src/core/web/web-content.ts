/**
 * Converts fetched web content to Markdown, text or HTML, degrading Markdown to a linear text extract when the conversion work budget is exceeded.
 */
import { Parser } from "htmlparser2";
import TurndownService from "turndown";
import { eachMarkdownLine } from "./web-page.ts";
import { isHiddenWebElement, OMIT_WEB_ELEMENTS, pruneHiddenWebHtml, readableWebHtml } from "./web-readability.ts";

export type WebContentFormat = "markdown" | "text" | "html";

/** The Markdown conversion budget was exceeded. The body itself is fine, and so is its text extract. */
export class HtmlComplexityError extends Error {
	constructor() {
		super("HTML complexity limit exceeded");
		this.name = "HtmlComplexityError";
	}
}

export interface WebContentConversion {
	content: string;
	/** True when Markdown was requested but the budget forced the linear text extract of the same body. */
	degraded: boolean;
}

const BLOCK = /^(h[1-6]|p|div|section|article|li|ul|ol|pre|blockquote|br|hr|tr)$/;
// Work budget for recursive Turndown conversion (children * subtree chars); refuses pathological fan-out only.
const MAX_HTML_DEPTH = 128;
const MAX_MARKDOWN_NODES = 100_000;
const MAX_MARKDOWN_OUTPUT_CHARS = 8 * 1024 * 1024;
const MAX_MARKDOWN_CONVERSION_WORK = 1_000_000_000;
const MAX_JSON_FORMAT_BYTES = 512 * 1024;
const MAX_JSON_DEPTH = 64;

function isJsonMime(mime: string): boolean {
	return mime === "application/json" || mime.endsWith("+json");
}

function isMarkdownMime(mime: string): boolean {
	return mime === "text/markdown" || mime === "text/x-markdown";
}

function isDataDest(lower: string, start: number): boolean {
	while (start < lower.length && (lower[start] === " " || lower[start] === "\t")) start++;
	return lower.startsWith("data:", lower[start] === "<" ? start + 1 : start);
}

function isDataRefDefinitionLine(line: string): boolean {
	let i = 0;
	while (i < line.length && i < 3 && line[i] === " ") i++;
	if (line[i] !== "[") return false;
	let close = i + 1;
	while (close < line.length && line[close] !== "]") close += line[close] === "\\" ? 2 : 1;
	return close > i + 1 && line[close] === "]" && line[close + 1] === ":" && isDataDest(line.toLowerCase(), close + 2);
}

function htmlTagHasDataSrc(attrs: string): boolean {
	for (let i = 0; i < attrs.length; ) {
		while (i < attrs.length && /\s/u.test(attrs[i]!)) i++;
		const nameStart = i;
		while (i < attrs.length && /[^\s=/>]/u.test(attrs[i]!)) i++;
		const name = attrs.slice(nameStart, i).toLowerCase();
		while (i < attrs.length && /\s/u.test(attrs[i]!)) i++;
		if (attrs[i] !== "=") {
			if (nameStart === i) i++;
			continue;
		}
		i++;
		while (i < attrs.length && /\s/u.test(attrs[i]!)) i++;
		let valueStart = i;
		if (attrs[i] === '"' || attrs[i] === "'") {
			const quote = attrs[i++]!;
			valueStart = i;
			while (i < attrs.length && attrs[i] !== quote) i++;
		} else {
			while (i < attrs.length && /[^\s>]/u.test(attrs[i]!)) i++;
		}
		const value = attrs.slice(valueStart, i);
		if (attrs[i] === '"' || attrs[i] === "'") i++;
		if (name === "src" && value.trimStart().toLowerCase().startsWith("data:")) return true;
	}
	return false;
}

/** Find closing `>` starting at `lt`, respecting quoted attributes; -1 if unclosed. */
function findHtmlTagEnd(line: string, lt: number): number {
	let quote = "";
	for (let i = lt + 1; i < line.length; i++) {
		const ch = line[i]!;
		if (quote) {
			if (ch === quote) quote = "";
		} else if (ch === '"' || ch === "'") quote = ch;
		else if (ch === ">") return i;
	}
	return -1;
}

/** Single-pass O(N) ReDoS-safe stripper for inline `![alt](data:...)` and `<img src="data:...">` on one line. */
function stripDataImagesFromLine(line: string): string {
	const lower = line.toLowerCase();
	if (!lower.includes("data:")) return line;
	const out: string[] = [];
	const imageAltStarts: number[] = [];
	const tickRuns = new Map<number, { list: number[]; cur: number }>();
	let ticksBuilt = false;
	let parenEnds: Map<number, number> | undefined;
	let unclosedTag = false;
	const findTickEnd = (start: number, ticks: number): number => {
		if (!ticksBuilt) {
			ticksBuilt = true;
			for (let p = line.indexOf("`"); p >= 0; p = line.indexOf("`", p)) {
				let r = 0;
				while (line[p + r] === "`") r++;
				const entry = tickRuns.get(r);
				if (entry) entry.list.push(p);
				else tickRuns.set(r, { list: [p], cur: 0 });
				p += r;
			}
		}
		const e = tickRuns.get(ticks);
		if (!e) return -1;
		while (e.cur < e.list.length && e.list[e.cur]! < start + ticks) e.cur++;
		return e.cur < e.list.length ? e.list[e.cur]! + ticks : -1;
	};
	const getParenEnd = (open: number): number => {
		if (!parenEnds) {
			parenEnds = new Map();
			const stack: number[] = [];
			for (let p = 0; p < line.length; p++) {
				if (line[p] === "\\") p++;
				else if (line[p] === "(") stack.push(p);
				else if (line[p] === ")" && stack.length > 0) parenEnds.set(stack.pop()!, p + 1);
			}
		}
		return parenEnds.get(open) ?? -1;
	};
	for (let i = 0; i < line.length; ) {
		const ch = line[i]!;
		if (ch === "\\") {
			out.push(line.slice(i, i + 2));
			i += 2;
		} else if (ch === "`") {
			let ticks = 0;
			while (line[i + ticks] === "`") ticks++;
			const end = findTickEnd(i, ticks);
			const next = end > i ? end : i + ticks;
			out.push(line.slice(i, next));
			i = next;
		} else if (ch === "!" && line[i + 1] === "[") {
			imageAltStarts.push(out.length);
			out.push("![");
			i += 2;
		} else if (ch === "[" && imageAltStarts.length > 0) {
			imageAltStarts.push(-1);
			out.push("[");
			i++;
		} else if (ch === "]" && imageAltStarts.length > 0) {
			const marker = imageAltStarts.pop()!;
			const closeEnd = marker >= 0 && line[i + 1] === "(" && isDataDest(lower, i + 2) ? getParenEnd(i + 1) : -1;
			if (closeEnd > 0) {
				out.length = marker;
				i = closeEnd;
			} else {
				out.push("]");
				i++;
			}
		} else if (!unclosedTag && ch === "<" && lower.startsWith("<img", i) && /[\s/>]/u.test(line[i + 4] ?? "")) {
			const tagEnd = findHtmlTagEnd(line, i);
			if (tagEnd < 0) {
				unclosedTag = true;
				out.push(ch);
				i++;
			} else {
				if (!htmlTagHasDataSrc(line.slice(i + 4, tagEnd))) out.push(line.slice(i, tagEnd + 1));
				i = tagEnd + 1;
			}
		} else {
			out.push(ch);
			i++;
		}
	}
	return out.join("");
}

/** Strip inline `data:` images, `<img src="data:...">` tags, and `[ref]: data:...` lines outside code fences. */
export function stripMarkdownDataImages(markdown: string): string {
	if (!markdown.toLowerCase().includes("data:")) return markdown;
	const lines: string[] = [];
	eachMarkdownLine(markdown, (rawLine, _offset, inFence) => {
		if (inFence) lines.push(rawLine);
		else if (!isDataRefDefinitionLine(rawLine)) lines.push(stripDataImagesFromLine(rawLine));
	});
	return lines.join("\n");
}

function markdownLink(href: string | null | undefined, baseUrl: string): string | undefined {
	if (!href) return undefined;
	try {
		const target = new URL(href, baseUrl);
		if (!["https:", "http:"].includes(target.protocol) || target.username || target.password) return undefined;
		return target.href.replaceAll("(", "%28").replaceAll(")", "%29");
	} catch {
		return undefined;
	}
}

/** Streaming linear HTML pass: emits visible text in "text" mode or meters Turndown work in "markdown-budget" mode. */
function scanHtml(content: string, url: string, mode: "text" | "markdown-budget"): string {
	const fragments: string[] = [];
	const hidden: boolean[] = [];
	let heading: { depth: number; level: number; text: string[] } | undefined;
	// One frame per open element: how many child nodes it has and how many characters sit beneath it.
	const frames: { children: number; characters: number }[] = [{ children: 0, characters: 0 }];
	let work = 0;
	let nodes = 0;
	const child = (characters: number) => {
		if (++nodes > MAX_MARKDOWN_NODES) throw new HtmlComplexityError();
		const frame = frames[frames.length - 1];
		frame.children++;
		frame.characters += characters;
	};
	const close = () => {
		const frame = frames.pop();
		if (!frame) return;
		work += frame.children * frame.characters;
		if (work > MAX_MARKDOWN_CONVERSION_WORK || frame.characters > MAX_MARKDOWN_OUTPUT_CHARS)
			throw new HtmlComplexityError();
		const parent = frames[frames.length - 1];
		if (parent) parent.characters += frame.characters;
	};
	const parser = new Parser({
		onopentag(name, attributes) {
			if (mode === "markdown-budget") {
				if (hidden.length >= MAX_HTML_DEPTH) throw new HtmlComplexityError();
				let characters = 0;
				for (const value of Object.values(attributes)) characters += value.length;
				const link = name === "a" ? markdownLink(attributes.href, url) : undefined;
				child(0);
				frames.push({
					children: 0,
					characters: characters + (link ? Math.max(0, link.length - attributes.href.length) : 0),
				});
			}
			hidden.push(hidden.at(-1) === true || OMIT_WEB_ELEMENTS.has(name) || isHiddenWebElement(attributes));
			if (mode === "text" && !hidden.at(-1) && BLOCK.test(name)) {
				if (/^h[1-6]$/u.test(name)) heading = { depth: hidden.length, level: Number(name[1]), text: [] };
				else (heading?.text ?? fragments).push("\n");
			}
		},
		ontext(text) {
			if (mode === "markdown-budget") child(text.length);
			if (mode === "text" && !hidden.at(-1)) (heading?.text ?? fragments).push(text);
		},
		oncomment(comment) {
			if (mode === "markdown-budget") child(comment.length);
		},
		onclosetag(name) {
			if (heading?.depth === hidden.length) {
				const title = heading.text.join("").replace(/\s+/gu, " ").trim();
				if (title) fragments.push(`\n${"#".repeat(heading.level)} ${title}\n`);
				heading = undefined;
			} else if (mode === "text" && !heading && !hidden.at(-1) && BLOCK.test(name)) fragments.push("\n");
			hidden.pop();
			if (mode === "markdown-budget") close();
		},
	});
	parser.end(content);
	// Unclosed elements and the document root fold like any parent; top-level siblings are its children.
	if (mode === "markdown-budget") while (frames.length > 0) close();
	if (mode !== "text") return "";
	return fragments
		.join("")
		.replace(/\n[\t \r]*\n+/g, "\n")
		.trim();
}

function normalizeMarkdownWhitespace(markdown: string): string {
	const lines: string[] = [];
	let consecutiveBlank = 0;

	const trimLinePreservingHardBreak = (line: string): string => {
		let end = line.length;
		while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t" || line[end - 1] === "\r")) end--;
		if (end === 0) return "";
		const hadTwoSpaces = line.length - end >= 2 && line[end] === " " && line[end + 1] === " ";
		return hadTwoSpaces ? `${line.slice(0, end)}  ` : line.slice(0, end);
	};

	eachMarkdownLine(markdown, (rawLine, _offset, inFence) => {
		if (inFence) {
			consecutiveBlank = 0;
			lines.push(rawLine);
			return;
		}
		const normalized = trimLinePreservingHardBreak(rawLine);
		if (!normalized) {
			if (lines.length > 0 && consecutiveBlank === 0) {
				lines.push("");
				consecutiveBlank = 1;
			}
			return;
		}
		consecutiveBlank = 0;
		lines.push(normalized);
	});
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines.join("\n");
}

function markdownFromHtml(content: string, url: string): string {
	const converter = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
	converter.addRule("omit-active-content", {
		filter: (node) => OMIT_WEB_ELEMENTS.has(node.nodeName.toLowerCase()),
		replacement: () => "",
	});
	converter.addRule("clean-images", {
		filter: "img",
		replacement(_text, node) {
			const alt = (node.getAttribute("alt") ?? "").replace(/\s+/gu, " ").trim();
			const src = (node.getAttribute("src") ?? "").trim();
			const width = node.getAttribute("width");
			const height = node.getAttribute("height");
			if (!alt || width === "1" || height === "1" || /^data:/iu.test(src)) return "";
			const link = markdownLink(src, url);
			return link && link.length <= 240 ? `![${alt.replace(/[[\]]/gu, "")}](${link})` : `[image: ${alt}]`;
		},
	});
	converter.addRule("source-relative-links", {
		filter: "a",
		replacement(text, node) {
			const trimmed = text.trim();
			if (!trimmed) return "";
			const rawHref = node.getAttribute("href")?.trim() ?? "";
			const aria = node.getAttribute("aria-label") ?? "";
			if (rawHref.startsWith("#") && (/^(?:#|¶|§|🔗)$/u.test(trimmed) || /permalink/iu.test(aria))) {
				return "";
			}
			const link = markdownLink(rawHref || node.getAttribute("href"), url);
			return link ? `[${text}](${link})` : text;
		},
	});
	converter.addRule("gfm-cell", {
		filter: ["th", "td"],
		replacement: (text) =>
			` ${text
				.trim()
				.replace(/\r?\n/gu, "<br>")
				.replace(/(?<!\\)\|/gu, "\\|")} |`,
	});
	converter.addRule("gfm-row", {
		filter: "tr",
		replacement: (text) => `\n|${text.trimEnd()}\n`,
	});
	converter.addRule("gfm-table", {
		filter: "table",
		replacement(text, node) {
			const rows = text.split("\n").filter((row) => row.startsWith("|"));
			const first = node.querySelector("tr");
			if (!first || rows.length === 0) return text;
			const width = first.querySelectorAll("th,td").length;
			if (!width) return text;
			const header = first.querySelector("th") ? rows.shift()! : `|${"   |".repeat(width)}`;
			return `\n\n${[header, `|${" --- |".repeat(width)}`, ...rows].join("\n")}\n\n`;
		},
	});
	return normalizeMarkdownWhitespace(stripMarkdownDataImages(converter.turndown(content)));
}

function isHtml(mime: string): boolean {
	return mime === "text/html" || mime === "application/xhtml+xml";
}

/** Stream-format JSON preserving exact numeric literals and key order within depth/byte bounds. */
function formatJsonContent(content: string): string {
	if (Buffer.byteLength(content) > MAX_JSON_FORMAT_BYTES) return content;
	try {
		JSON.parse(content);
	} catch {
		return content;
	}
	const out: string[] = [];
	const stack: string[] = [];
	let emittedBytes = 0;
	const emit = (chunk: string): boolean => {
		emittedBytes += Buffer.byteLength(chunk);
		if (emittedBytes > MAX_JSON_FORMAT_BYTES) return false;
		out.push(chunk);
		return true;
	};
	let inString = false;
	let escaped = false;
	for (let i = 0; i < content.length; i++) {
		const code = content.charCodeAt(i);
		let ch = content[i]!;
		if (code >= 0xd800 && code <= 0xdbff && (content.charCodeAt(i + 1) & 0xfc00) === 0xdc00) ch += content[++i]!;
		if (inString) {
			if (!emit(ch)) return content;
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") continue;
		if (ch === '"') {
			inString = true;
			if (!emit(ch)) return content;
		} else if (ch === "{" || ch === "[") {
			if (stack.length >= MAX_JSON_DEPTH) return content;
			stack.push(ch);
			let next = i + 1;
			while (next < content.length && /\s/u.test(content[next]!)) next++;
			const closing = ch === "{" ? "}" : "]";
			if (content[next] === closing) {
				stack.pop();
				i = next;
				if (!emit(ch + closing)) return content;
			} else if (!emit(`${ch}\n${"  ".repeat(stack.length)}`)) return content;
		} else if (ch === "}" || ch === "]") {
			stack.pop();
			if (!emit(`\n${"  ".repeat(stack.length)}${ch}`)) return content;
		} else if (ch === ",") {
			if (!emit(`,\n${"  ".repeat(stack.length)}`)) return content;
		} else if (!emit(ch === ":" ? ": " : ch)) return content;
	}
	return out.join("");
}

/** Convert without executing scripts or loading resources; Markdown is metered first and refused past its budget. */
export function convertWebContent(
	content: string,
	mime: string,
	format: WebContentFormat,
	url: string,
	options: { extractMain?: boolean } = {},
): string {
	if (format === "html") return content;
	if (!isHtml(mime)) {
		if (isJsonMime(mime)) return formatJsonContent(content);
		if (isMarkdownMime(mime)) return stripMarkdownDataImages(content);
		return content;
	}
	if (format === "text" && options.extractMain === false) return scanHtml(content, url, "text");
	scanHtml(content, url, "markdown-budget");
	const readable = options.extractMain === false ? pruneHiddenWebHtml(content) : readableWebHtml(content);
	return format === "text" ? scanHtml(readable, url, "text") : markdownFromHtml(readable, url);
}

/** Tool-facing conversion: degrades Markdown past its budget to the linear text extract instead of throwing. */
export function convertWebContentDegrading(
	content: string,
	mime: string,
	format: WebContentFormat,
	url: string,
	options?: { extractMain?: boolean },
): WebContentConversion {
	try {
		return { content: convertWebContent(content, mime, format, url, options), degraded: false };
	} catch (error) {
		if (!(error instanceof HtmlComplexityError)) throw error;
		return { content: scanHtml(content, url, "text"), degraded: true };
	}
}
