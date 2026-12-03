/** Projects heading navigation, query-focused passage extraction, and UTF-8 bounded pages. */
import { utf8PrefixByBytes } from "../util/bounded-value.ts";

interface Heading {
	level: number;
	title: string;
	normalized: string;
	offset: number;
	titleTruncated: boolean;
}

interface PageChunk {
	title?: string;
	headingOffset?: number;
	offset: number;
	text: string;
}

export class SectionNotFoundError extends Error {
	readonly availableHeadings: readonly string[];
	readonly indexTruncated: boolean;

	constructor(availableHeadings: readonly string[], indexTruncated = false) {
		super("Section heading not found");
		this.name = "SectionNotFoundError";
		this.availableHeadings = availableHeadings;
		this.indexTruncated = indexTruncated;
	}
}

const MAX_INDEXED_HEADINGS = 16_384;
const TARGET_CHUNK_CHARS = 1600;
const STOP_WORDS = new Set([
	"the",
	"and",
	"for",
	"with",
	"that",
	"this",
	"from",
	"into",
	"what",
	"when",
	"where",
	"how",
	"why",
	"are",
	"was",
	"were",
	"have",
	"has",
	"not",
	"can",
	"use",
	"using",
]);

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}

function safeFloorIndex(text: string, index: number): number {
	if (index <= 0 || index >= text.length) return Math.max(0, Math.min(text.length, index));
	return isHighSurrogate(text.charCodeAt(index - 1)) && isLowSurrogate(text.charCodeAt(index)) ? index - 1 : index;
}

function safeCeilIndex(text: string, index: number): number {
	if (index <= 0 || index >= text.length) return Math.max(0, Math.min(text.length, index));
	return isHighSurrogate(text.charCodeAt(index - 1)) && isLowSurrogate(text.charCodeAt(index)) ? index + 1 : index;
}

export function safeSlicePrefix(text: string, maxUnits: number): string {
	return text.length <= maxUnits ? text : text.slice(0, safeFloorIndex(text, maxUnits));
}

function stripMarkdownLinks(raw: string): string {
	let result = "";
	let pos = 0;
	while (pos < raw.length) {
		const openBracket = raw.indexOf("[", pos);
		if (openBracket < 0) {
			result += raw.slice(pos);
			break;
		}
		const mid = raw.indexOf("](", openBracket + 1);
		if (mid < 0) {
			result += raw.slice(pos);
			break;
		}
		const closeParen = raw.indexOf(")", mid + 2);
		if (closeParen < 0) {
			result += raw.slice(pos);
			break;
		}
		result += raw.slice(pos, openBracket) + raw.slice(openBracket + 1, mid);
		pos = closeParen + 1;
	}
	return result;
}

function stripTrailingHeadingMarker(text: string): string {
	let end = text.length;
	while (end > 0 && (text[end - 1] === " " || text[end - 1] === "\t")) end--;
	if (end === 0) return "";
	let markerStart = end;
	const tail = text[end - 1];
	if (tail === "¶" || tail === "§") {
		markerStart = end - 1;
	} else if (tail === "#") {
		while (markerStart > 0 && text[markerStart - 1] === "#") markerStart--;
	}
	if (markerStart < end && markerStart > 0 && (text[markerStart - 1] === " " || text[markerStart - 1] === "\t")) {
		end = markerStart;
		while (end > 0 && (text[end - 1] === " " || text[end - 1] === "\t")) end--;
	}
	return text.slice(0, end);
}

function normalizeHeadingTitle(raw: string): string {
	return stripMarkdownLinks(safeSlicePrefix(raw, 1024))
		.replace(/[`*_#¶§]/gu, "")
		.replace(/\s+/gu, " ")
		.trim()
		.toLowerCase();
}

export interface MarkdownContainerState {
	fence?: { char: string; count: number; quoteDepth: number; minIndent: number };
	listIndents: { indent: number; quoteDepth: number }[];
}

function parseQuotePrefix(line: string): { quoteDepth: number; contentStart: number } {
	let pos = 0;
	let quoteDepth = 0;
	while (pos < line.length) {
		let spaces = 0;
		let probe = pos;
		while (probe < line.length && spaces < 4 && line[probe] === " ") {
			spaces++;
			probe++;
		}
		if (spaces < 4 && line[probe] === ">") {
			quoteDepth++;
			pos = probe + 1;
			if (line[pos] === " ") pos++;
			continue;
		}
		break;
	}
	return { quoteDepth, contentStart: pos };
}

function leadingColumnWidth(line: string, start: number): { columns: number; nextPos: number } {
	let pos = start;
	let columns = 0;
	while (pos < line.length) {
		const ch = line[pos];
		if (ch === " ") columns++;
		else if (ch === "\t") columns += 4;
		else break;
		pos++;
	}
	return { columns, nextPos: pos };
}

function detectListContinuationIndent(
	line: string,
	pos: number,
	baseColumns: number,
): { indent: number; contentPos: number } | undefined {
	if (pos >= line.length) return undefined;
	const ch = line[pos]!;
	let markerLen = 0;
	if (ch === "-" || ch === "*" || ch === "+") {
		markerLen = 1;
	} else {
		let digits = 0;
		while (digits < 9 && pos + digits < line.length && line[pos + digits]! >= "0" && line[pos + digits]! <= "9") {
			digits++;
		}
		if (digits > 0 && (line[pos + digits] === "." || line[pos + digits] === ")")) {
			markerLen = digits + 1;
		}
	}
	if (markerLen === 0) return undefined;
	const after = line[pos + markerLen];
	if (after !== " " && after !== "\t") return undefined;
	const { columns, nextPos } = leadingColumnWidth(line, pos + markerLen);
	if (columns <= 4) return { indent: baseColumns + markerLen + columns, contentPos: nextPos };
	return { indent: baseColumns + markerLen + 1, contentPos: pos + markerLen + 1 };
}

function tryParseFenceOpen(
	line: string,
	pos: number,
	quoteDepth: number,
	minIndent: number,
): MarkdownContainerState["fence"] | undefined {
	const ch = line[pos];
	if (ch !== "`" && ch !== "~") return undefined;
	let count = 0;
	while (pos + count < line.length && line[pos + count] === ch) count++;
	if (count < 3) return undefined;
	if (ch === "`" && line.indexOf("`", pos + count) >= 0) return undefined;
	return { char: ch, count, quoteDepth, minIndent };
}

/** Container-aware fenced code tracker supporting blockquotes and list continuations in O(1) amortized space. */
export function stepMarkdownContainer(line: string, state: MarkdownContainerState): boolean {
	const { quoteDepth, contentStart } = parseQuotePrefix(line);
	const { columns, nextPos } = leadingColumnWidth(line, contentStart);
	const isBlank = nextPos >= line.length;
	const { listIndents } = state;
	if (state.fence && (quoteDepth < state.fence.quoteDepth || (!isBlank && columns < state.fence.minIndent))) {
		state.fence = undefined;
	}
	if (state.fence) {
		if (quoteDepth === state.fence.quoteDepth && columns <= state.fence.minIndent + 3) {
			const ch = line[nextPos];
			if (ch === state.fence.char) {
				let count = 0;
				while (nextPos + count < line.length && line[nextPos + count] === ch) count++;
				if (count >= state.fence.count && !line.slice(nextPos + count).trim()) {
					state.fence = undefined;
					return true;
				}
			}
		}
		return false;
	}
	while (listIndents.length > 0) {
		const top = listIndents[listIndents.length - 1]!;
		if (top.quoteDepth > quoteDepth || (!isBlank && top.quoteDepth === quoteDepth && columns < top.indent)) {
			listIndents.pop();
		} else {
			break;
		}
	}
	const top = listIndents[listIndents.length - 1];
	let baseIndent = top && top.quoteDepth === quoteDepth ? top.indent : 0;
	let curColumns = columns;
	let curPos = nextPos;
	while (!isBlank && curColumns <= baseIndent + 3) {
		const opened = tryParseFenceOpen(line, curPos, quoteDepth, baseIndent);
		if (opened) {
			state.fence = opened;
			return true;
		}
		const detected = detectListContinuationIndent(line, curPos, curColumns);
		if (!detected) break;
		listIndents.push({ indent: detected.indent, quoteDepth });
		baseIndent = detected.indent;
		const inner = leadingColumnWidth(line, detected.contentPos);
		curColumns = baseIndent + inner.columns;
		curPos = inner.nextPos;
	}
	return false;
}

function parseHeadingLine(line: string): { level: number; rawTitle: string } | undefined {
	let level = 0;
	while (level < line.length && level < 7 && line[level] === "#") level++;
	if (level < 1 || level > 6) return undefined;
	const sep = line[level];
	if (sep !== " " && sep !== "\t") return undefined;
	const rawTitle = stripTrailingHeadingMarker(line.slice(level + 1)).trim();
	return rawTitle ? { level, rawTitle } : undefined;
}

/** Iterate physical Markdown lines (CR, LF, or CRLF) in a single O(N) pass with container fence tracking. */
export function eachMarkdownLine(
	content: string,
	visitor: (line: string, offset: number, inFence: boolean, isFenceLine: boolean) => boolean | undefined,
): void {
	const containerState: MarkdownContainerState = { listIndents: [] };
	let pos = 0;
	while (pos <= content.length) {
		let end = pos;
		while (end < content.length) {
			const code = content.charCodeAt(end);
			if (code === 10 || code === 13) break;
			end++;
		}
		let nextPos = content.length + 1;
		if (end < content.length) {
			nextPos = content.charCodeAt(end) === 13 && content.charCodeAt(end + 1) === 10 ? end + 2 : end + 1;
		}
		const line = content.slice(pos, end);
		const isFenceLine = stepMarkdownContainer(line, containerState);
		const keepGoing = visitor(line, pos, isFenceLine || containerState.fence !== undefined, isFenceLine);
		if (keepGoing === false) break;
		pos = nextPos;
	}
}

export function validateWebPageOptions(options: {
	outline?: boolean;
	section?: string;
	cursor?: number;
	query?: string;
}): void {
	const { outline, section, cursor, query } = options;
	if (query !== undefined && !query.trim()) throw new Error("Query must be non-empty");
	if (query !== undefined && (outline || cursor !== undefined)) {
		throw new Error("Use query without outline or cursor");
	}
	if (outline && cursor !== undefined) {
		throw new Error("Use outline without cursor");
	}
	if (section !== undefined && !normalizeHeadingTitle(section)) {
		throw new Error("Section must name a heading");
	}
}

function collectHeadingsAndOptionalPeer(
	content: string,
	maxHeadings: number,
	targetPeerSection?: { startOffset: number; level: number },
): { headings: Heading[]; truncatedByCap: boolean; resolvedEndAfterCap?: number } {
	const headings: Heading[] = [];
	let truncatedByCap = false;
	let resolvedEndAfterCap: number | undefined;
	eachMarkdownLine(content, (line, offset, inFence) => {
		if (!line || inFence) return;
		const parsed = parseHeadingLine(line);
		if (!parsed) return;
		if (headings.length < maxHeadings) {
			const title = safeSlicePrefix(parsed.rawTitle, 256);
			headings.push({
				level: parsed.level,
				title,
				normalized: normalizeHeadingTitle(parsed.rawTitle),
				offset,
				titleTruncated: parsed.rawTitle.length > title.length,
			});
			return;
		}
		truncatedByCap = true;
		if (maxHeadings <= 101 && !targetPeerSection) return false;
		if (targetPeerSection && offset > targetPeerSection.startOffset && parsed.level <= targetPeerSection.level) {
			resolvedEndAfterCap = offset;
			return false;
		}
		if (!targetPeerSection) return false;
	});
	return { headings, truncatedByCap, resolvedEndAfterCap };
}

function resolveSection(
	content: string,
	headings: readonly Heading[],
	section: string,
	indexTruncated: boolean,
): { matched: Heading; start: number; end: number; otherFuzzyMatches: string[] } {
	const name = normalizeHeadingTitle(section);
	if (!name) throw new Error("Section must name a heading");
	let index = headings.findIndex((heading) => heading.normalized === name);
	let otherFuzzyMatches: string[] = [];
	if (index < 0) {
		const prefixMatches: number[] = [];
		const substringMatches: number[] = [];
		for (let i = 0; i < headings.length; i++) {
			const normalized = headings[i]!.normalized;
			if (normalized.startsWith(name)) prefixMatches.push(i);
			else if (normalized.includes(name)) substringMatches.push(i);
		}
		const matches = prefixMatches.length ? prefixMatches : substringMatches;
		index = matches[0] ?? -1;
		if (matches.length > 1) {
			otherFuzzyMatches = [
				...new Set(
					matches
						.slice(1)
						.map((i) => safeSlicePrefix(headings[i]!.title, 48))
						.filter((title) => title !== safeSlicePrefix(headings[index]?.title ?? "", 48)),
				),
			].slice(0, 3);
		}
	}
	if (index < 0) {
		const available = [...new Set(headings.map((heading) => heading.title))].slice(0, 15);
		throw new SectionNotFoundError(available, indexTruncated);
	}
	const matched = headings[index]!;
	let end = content.length;
	let foundPeer = false;
	for (let i = index + 1; i < headings.length; i++) {
		if (headings[i]!.level <= matched.level) {
			end = headings[i]!.offset;
			foundPeer = true;
			break;
		}
	}
	if (!foundPeer && indexTruncated) {
		const lastIndexedOffset = headings[headings.length - 1]?.offset ?? matched.offset;
		const { resolvedEndAfterCap } = collectHeadingsAndOptionalPeer(content, 0, {
			startOffset: lastIndexedOffset,
			level: matched.level,
		});
		if (resolvedEndAfterCap !== undefined) end = resolvedEndAfterCap;
	}
	return { matched, start: matched.offset, end, otherFuzzyMatches };
}

function crlfSafePrefix(text: string, maxBytes: number): string {
	const rawPrefix = utf8PrefixByBytes(text, maxBytes);
	const splitCrLf =
		rawPrefix.length < text.length &&
		rawPrefix.endsWith("\r") &&
		text[rawPrefix.length] === "\n" &&
		rawPrefix.length > 1;
	return splitCrLf ? rawPrefix.slice(0, -1) : rawPrefix;
}

function snapPrefixToLine(text: string, maxBytes: number): string {
	const prefix = crlfSafePrefix(text, maxBytes);
	if (prefix.length >= text.length || maxBytes < 256) return prefix;
	const cutoff = Math.floor(prefix.length * 0.75);
	const newline = Math.max(prefix.lastIndexOf("\n"), prefix.lastIndexOf("\r"));
	return newline >= cutoff ? prefix.slice(0, newline + 1) : prefix;
}

function pushPassages(
	chunks: PageChunk[],
	content: string,
	start: number,
	end: number,
	title?: string,
	headingOffset?: number,
): void {
	let pos = start;
	while (pos < end) {
		let cut = Math.min(end, pos + TARGET_CHUNK_CHARS);
		if (cut < end) {
			const minCut = Math.floor(pos + TARGET_CHUNK_CHARS * 0.4);
			const window = content.slice(minCut, cut);
			const paraLf = window.lastIndexOf("\n\n");
			const paraCrLf = window.lastIndexOf("\r\n\r\n");
			const paraCr = window.lastIndexOf("\r\r");
			const para = Math.max(paraLf, paraCrLf, paraCr);
			const nl = Math.max(window.lastIndexOf("\n"), window.lastIndexOf("\r"));
			if (para >= 0) cut = minCut + para + (para === paraCrLf ? 4 : 2);
			else if (nl >= 0) cut = minCut + nl + 1;
			cut = safeFloorIndex(content, cut);
			if (cut < end && cut > pos && content[cut - 1] === "\r" && content[cut] === "\n") {
				cut = cut + 1 <= end && cut - pos < TARGET_CHUNK_CHARS ? cut + 1 : cut - 1;
			}
			if (cut <= pos) cut = Math.min(end, safeFloorIndex(content, pos + TARGET_CHUNK_CHARS));
			if (cut <= pos) cut = Math.min(end, pos + 2);
		}
		let sliceStart = pos;
		while (sliceStart < cut && /\s/u.test(content[sliceStart]!)) sliceStart++;
		let sliceEnd = cut;
		while (sliceEnd > sliceStart && /\s/u.test(content[sliceEnd - 1]!)) sliceEnd--;
		if (sliceEnd > sliceStart) {
			chunks.push({
				...(title !== undefined ? { title } : {}),
				...(headingOffset !== undefined ? { headingOffset } : {}),
				offset: sliceStart,
				text: content.slice(sliceStart, sliceEnd),
			});
		}
		pos = cut;
	}
}

function buildChunks(content: string, headings: readonly Heading[], start: number, end: number): PageChunk[] {
	const scoped = headings.filter((heading) => heading.offset >= start && heading.offset < end);
	const chunks: PageChunk[] = [];
	if (scoped.length > 0) {
		if (scoped[0]!.offset > start) pushPassages(chunks, content, start, scoped[0]!.offset);
		for (let i = 0; i < scoped.length; i++) {
			const current = scoped[i]!;
			const nextOffset = i + 1 < scoped.length ? scoped[i + 1]!.offset : end;
			pushPassages(chunks, content, current.offset, nextOffset, current.title, current.offset);
		}
		return chunks;
	}
	pushPassages(chunks, content, start, end);
	return chunks;
}

function queryTerms(rawQuery: string): { phrase: string; terms: string[]; hasWordToken: boolean } {
	const phrase = rawQuery.trim().replace(/\s+/gu, " ");
	const rawTokens = phrase.match(/[\p{L}\p{N}][\p{L}\p{N}._/-]*/gu) ?? [];
	const seen = new Set<string>();
	const nonStop: string[] = [];
	const allTokens: string[] = [];
	for (const token of rawTokens) {
		const key = token.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		allTokens.push(token);
		if (!STOP_WORDS.has(key) && (token.length >= 2 || /[^\x00-\x7f]/u.test(token))) {
			nonStop.push(token);
		}
	}
	const terms = (nonStop.length ? nonStop : allTokens).slice(0, 16);
	return { phrase, terms, hasWordToken: allTokens.length > 0 };
}

function earliestLineBreak(text: string, from = 0): number {
	const lf = text.indexOf("\n", from);
	const cr = text.indexOf("\r", from);
	return lf >= 0 && cr >= 0 ? Math.min(lf, cr) : Math.max(lf, cr);
}

function locateHeadingMatch(chunkText: string, needle: string): { start: number; end: number } {
	const headLineEnd = earliestLineBreak(chunkText);
	const headLine = headLineEnd >= 0 ? chunkText.slice(0, headLineEnd) : chunkText;
	const inSource = findMatchesInSource(headLine, needle, 1);
	return {
		start: inSource?.firstStart ?? 0,
		end: inSource?.firstEnd ?? Math.min(chunkText.length, headLine.length),
	};
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function findMatchesInSource(
	haystack: string,
	needle: string,
	cap = 8,
): { count: number; firstStart: number; firstEnd: number } | undefined {
	if (!haystack || !needle) return undefined;
	const re = new RegExp(escapeRegExp(needle), "giu");
	let count = 0;
	let firstStart = -1;
	let firstEnd = -1;
	while (count < cap) {
		const match = re.exec(haystack);
		if (!match) break;
		if (firstStart < 0) {
			firstStart = match.index;
			firstEnd = match.index + match[0].length;
		}
		count++;
		if (match[0].length === 0) re.lastIndex++;
	}
	return count > 0 ? { count, firstStart, firstEnd } : undefined;
}

function stepBackByUtf8Bytes(text: string, fromIndex: number, targetBytes: number): number {
	let pos = safeFloorIndex(text, fromIndex);
	let used = 0;
	while (pos > 0 && used < targetBytes) {
		let next = pos - 1;
		if (next > 0 && isLowSurrogate(text.charCodeAt(next)) && isHighSurrogate(text.charCodeAt(next - 1))) {
			next--;
		}
		const charBytes = Buffer.byteLength(text.slice(next, pos));
		if (used + charBytes > targetBytes && pos < fromIndex) break;
		used += charBytes;
		pos = next;
	}
	return pos;
}

function renderChunkBlock(
	chunk: PageChunk,
	matchStart: number,
	matchEnd: number,
	maxBytes: number,
	leadingBlankLine: boolean,
): { block: string; clipped: boolean } {
	if (maxBytes <= 0) return { block: "", clipped: true };
	const prefix = leadingBlankLine ? "\n\n" : "";
	const fullHeader = `${prefix}[Match · offset ${chunk.offset}]\n`;
	const fullBlock = `${fullHeader}${chunk.text}`;
	if (Buffer.byteLength(fullBlock) <= maxBytes) return { block: fullBlock, clipped: false };

	const headerOverhead = Buffer.byteLength(`${prefix}[Match · offset ${chunk.offset + chunk.text.length}]\n... `);
	const bodyBudget = Math.max(16, maxBytes - headerOverhead);
	const safeStart = Math.max(0, Math.min(chunk.text.length, matchStart));
	const safeEnd = Math.max(safeStart, Math.min(chunk.text.length, matchEnd));
	let excerptStart = 0;
	if (Buffer.byteLength(chunk.text.slice(0, safeEnd)) > bodyBudget) {
		const matchBytes = Buffer.byteLength(chunk.text.slice(safeStart, safeEnd));
		const leadBytes = Math.max(8, Math.floor(Math.max(0, bodyBudget - matchBytes) * 0.45));
		let candidate = stepBackByUtf8Bytes(chunk.text, safeStart, leadBytes);
		const nextNewline = earliestLineBreak(chunk.text, candidate);
		const nextSpace = chunk.text.indexOf(" ", candidate);
		if (nextNewline >= 0 && nextNewline < safeStart) candidate = nextNewline + 1;
		else if (nextSpace >= 0 && nextSpace < safeStart) candidate = nextSpace + 1;
		while (candidate < safeStart && /\s/u.test(chunk.text[candidate]!)) candidate++;
		excerptStart = safeCeilIndex(chunk.text, Math.min(candidate, safeStart));
		while (excerptStart < safeStart && Buffer.byteLength(chunk.text.slice(excerptStart, safeEnd)) > bodyBudget) {
			excerptStart = safeCeilIndex(chunk.text, excerptStart + 1);
		}
	}
	const marker = excerptStart > 0 ? "... " : "";
	const blockHeader = `${prefix}[Match · offset ${chunk.offset + excerptStart}]\n${marker}`;
	const rawCandidate = `${blockHeader}${chunk.text.slice(excerptStart)}`;
	const snapped = snapPrefixToLine(rawCandidate, maxBytes);
	const expectedMatchText = chunk.text.slice(safeStart, safeEnd);
	if (
		expectedMatchText &&
		!snapped.includes(expectedMatchText) &&
		Buffer.byteLength(blockHeader + chunk.text.slice(excerptStart, safeEnd)) <= maxBytes
	) {
		return { block: crlfSafePrefix(rawCandidate, maxBytes), clipped: true };
	}
	return { block: snapped, clipped: true };
}

function extractByQuery(
	content: string,
	headings: readonly Heading[],
	rawQuery: string,
	start: number,
	end: number,
	maxBytes: number,
): { content: string; totalChars: number; truncated: boolean } {
	if (maxBytes <= 0) {
		return { content: "", totalChars: content.length, truncated: content.slice(start, end).trim().length > 0 };
	}
	const chunks = buildChunks(content, headings, start, end);
	const { phrase, terms, hasWordToken } = queryTerms(rawQuery);
	const scored: { chunk: PageChunk; score: number; matchStart: number; matchEnd: number }[] = [];
	for (const chunk of chunks) {
		const isFirstPassage = chunk.headingOffset === undefined || chunk.offset === chunk.headingOffset;
		const titleText = isFirstPassage ? (chunk.title ?? "") : "";
		let phraseScore = 0;
		let matchStart = Number.POSITIVE_INFINITY;
		let matchEnd = 0;
		if (hasWordToken && phrase.length >= 3) {
			if (titleText && findMatchesInSource(titleText, phrase, 1)) {
				phraseScore = 5;
				({ start: matchStart, end: matchEnd } = locateHeadingMatch(chunk.text, phrase));
			} else {
				const range = findMatchesInSource(chunk.text, phrase, 1);
				if (range) {
					phraseScore = 2.5;
					matchStart = range.firstStart;
					matchEnd = range.firstEnd;
				}
			}
		}
		let distinct = 0;
		let titleHits = 0;
		let bodyHits = 0;
		for (const term of terms) {
			const tMatch = titleText ? findMatchesInSource(titleText, term, 2) : undefined;
			const bMatch = findMatchesInSource(chunk.text, term, 8);
			const tHits = tMatch?.count ?? 0;
			const bHits = bMatch?.count ?? 0;
			if (tHits > 0 || bHits > 0) {
				distinct++;
				if (bMatch && bMatch.firstStart < matchStart) {
					matchStart = bMatch.firstStart;
					matchEnd = bMatch.firstEnd;
				} else if (tHits > 0 && !Number.isFinite(matchStart)) {
					({ start: matchStart, end: matchEnd } = locateHeadingMatch(chunk.text, term));
				}
			}
			titleHits += tHits;
			bodyHits += bHits;
		}
		if (distinct === 0 && phraseScore === 0) continue;
		const coverage = terms.length > 0 ? (distinct / terms.length) * 4 : 0;
		scored.push({
			chunk,
			score: phraseScore + coverage + titleHits * 3 + Math.log1p(bodyHits),
			matchStart: Number.isFinite(matchStart) ? matchStart : 0,
			matchEnd: Number.isFinite(matchStart) ? matchEnd : 0,
		});
	}
	scored.sort((a, b) => b.score - a.score || a.chunk.offset - b.chunk.offset);

	if (scored.length === 0) {
		const scopedHeadings = headings.filter((heading) => heading.offset >= start && heading.offset < end);
		const maxOutlineBytes = Math.max(128, Math.floor(maxBytes * 0.4));
		const outlineLines: string[] = [];
		let outlineBytes = 0;
		for (const heading of scopedHeadings.slice(0, 15)) {
			const line = `${"#".repeat(heading.level)} ${heading.title} (offset ${heading.offset})`;
			const lineBytes = Buffer.byteLength(line) + 1;
			if (outlineBytes + lineBytes > maxOutlineBytes) break;
			outlineLines.push(line);
			outlineBytes += lineBytes;
		}
		const header = "[No direct match for query; showing outline and lead]\n\n";
		const outlineBlock = outlineLines.length ? `Headings:\n${outlineLines.join("\n")}\n\n` : "";
		const combined = `${header}${outlineBlock}${content.slice(start, end).trim()}`;
		const clipped = snapPrefixToLine(combined, maxBytes);
		const bounded = Buffer.byteLength(clipped) > maxBytes ? utf8PrefixByBytes(clipped, maxBytes) : clipped;
		return { content: bounded, totalChars: content.length, truncated: bounded.length < combined.length };
	}

	const reserveFooterBytes = scored.length > 1 ? Math.min(320, Math.floor(maxBytes * 0.15)) : 0;
	const parts: string[] = [];
	const includedHeadings = new Set<number>();
	let usedBytes = 0;
	let picked = 0;
	let partiallyClipped = false;
	for (const { chunk, matchStart, matchEnd } of scored) {
		const limit = picked === 0 ? maxBytes : maxBytes - reserveFooterBytes;
		const remaining = limit - usedBytes;
		if (picked > 0 && remaining < 48) break;
		const rendered = renderChunkBlock(chunk, matchStart, matchEnd, remaining, picked > 0);
		if (!rendered.clipped) {
			parts.push(rendered.block);
			usedBytes += Buffer.byteLength(rendered.block);
			picked++;
			if (chunk.headingOffset !== undefined) includedHeadings.add(chunk.headingOffset);
			continue;
		}
		if (picked === 0) {
			const firstLimit = Math.max(1, maxBytes - reserveFooterBytes);
			const clippedFirst = renderChunkBlock(chunk, matchStart, matchEnd, firstLimit, false);
			parts.push(clippedFirst.block);
			usedBytes += Buffer.byteLength(clippedFirst.block);
			picked++;
			partiallyClipped = true;
			if (chunk.headingOffset !== undefined) includedHeadings.add(chunk.headingOffset);
		}
		break;
	}
	const skippedHeadings: { title: string; offset: number }[] = [];
	const seenSkipped = new Set<number>(includedHeadings);
	for (const { chunk } of scored.slice(picked)) {
		if (chunk.title === undefined) continue;
		const key = chunk.headingOffset ?? chunk.offset;
		if (seenSkipped.has(key)) continue;
		seenSkipped.add(key);
		skippedHeadings.push({ title: chunk.title, offset: key });
		if (skippedHeadings.length >= 12) break;
	}
	if (skippedHeadings.length > 0 && usedBytes < maxBytes - 40) {
		const summary = `\n\nOther matching headings: ${skippedHeadings
			.map((heading) => `${heading.title} (offset ${heading.offset})`)
			.join("; ")}`;
		const clippedFooter = utf8PrefixByBytes(summary, maxBytes - usedBytes);
		if (clippedFooter.trim()) parts.push(clippedFooter);
	}
	let text = parts.join("");
	if (Buffer.byteLength(text) > maxBytes) text = utf8PrefixByBytes(text, maxBytes);
	return {
		content: text,
		totalChars: content.length,
		truncated: partiallyClipped || picked < chunks.length,
	};
}

export function projectWebPage(
	content: string,
	options: { outline?: boolean; section?: string; cursor?: number; query?: string },
	maxBytes: number,
): {
	content: string;
	nextCursor?: number;
	totalChars: number;
	truncated: boolean;
	ambiguityNote?: string;
	indexTruncated?: boolean;
} {
	const { outline, section, cursor, query } = options;
	validateWebPageOptions({ outline, section, cursor, query });
	const needAllHeadings = section !== undefined || query !== undefined;
	const needHeadings = outline || needAllHeadings;
	const { headings, truncatedByCap } = needHeadings
		? collectHeadingsAndOptionalPeer(content, needAllHeadings ? MAX_INDEXED_HEADINGS : 101)
		: { headings: [], truncatedByCap: false };
	let start = 0;
	let end = content.length;
	let ambiguityNote: string | undefined;
	if (section !== undefined) {
		const resolved = resolveSection(content, headings, section, truncatedByCap);
		({ start, end } = resolved);
		if (resolved.otherFuzzyMatches.length > 0) {
			ambiguityNote = utf8PrefixByBytes(
				`[Matched "${safeSlicePrefix(resolved.matched.title, 48)}"; other matches: ${resolved.otherFuzzyMatches.join(", ")}]`,
				220,
			);
		}
	}
	if (outline) {
		const scoped = headings.filter(({ offset }) => offset >= start && offset < end);
		const capped = scoped.slice(0, 100);
		const outlineTruncated =
			truncatedByCap || scoped.length > 100 || capped.some((heading) => heading.titleTruncated);
		const text = capped
			.map(({ level, title, offset }) => `${"#".repeat(level)} ${title} (offset ${offset})`)
			.join("\n");
		const bounded = text ? utf8PrefixByBytes(text, maxBytes) : "No headings found.";
		return {
			content: bounded,
			totalChars: content.length,
			truncated: outlineTruncated || (text !== "" && bounded !== text),
			...(ambiguityNote ? { ambiguityNote } : {}),
			...(truncatedByCap ? { indexTruncated: true } : {}),
		};
	}
	if (query !== undefined) {
		const focused = extractByQuery(content, headings, query, start, end, maxBytes);
		return {
			...focused,
			...(ambiguityNote ? { ambiguityNote } : {}),
			...(truncatedByCap ? { indexTruncated: true } : {}),
		};
	}
	const offset = cursor ?? start;
	if (
		!Number.isSafeInteger(offset) ||
		offset < start ||
		offset > end ||
		(offset > 0 && /[\uD800-\uDBFF]/u.test(content[offset - 1]) && /[\uDC00-\uDFFF]/u.test(content[offset] ?? ""))
	)
		throw new Error("Cursor must be a character boundary within the selected page or section");
	const page = snapPrefixToLine(content.slice(offset, end), maxBytes);
	const next = offset + page.length;
	return {
		content: page,
		totalChars: content.length,
		truncated: next < end,
		...(next < end ? { nextCursor: next } : {}),
		...(ambiguityNote ? { ambiguityNote } : {}),
		...(truncatedByCap ? { indexTruncated: true } : {}),
	};
}
