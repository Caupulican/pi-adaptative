/** Reads bounded text operators from unencrypted PDF page streams without running an external parser. */
import { inflateSync } from "node:zlib";

const MAX_STREAMS = 256;
const MAX_EXPANDED_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_CHARS = 512 * 1024;
const ESCAPES: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" };

function literalString(source: string, start: number): { next: number; data: string } {
	let depth = 1;
	const parts: string[] = [];
	let index = start + 1;
	while (index < source.length && depth > 0) {
		const char = source[index++];
		if (char === "\\") {
			const escaped = source[index++];
			if (!escaped) break;
			if (escaped === "\n") continue;
			if (escaped === "\r") {
				if (source[index] === "\n") index++;
				continue;
			}
			if (/[0-7]/u.test(escaped)) {
				let octal = escaped;
				while (octal.length < 3 && /[0-7]/u.test(source[index] ?? "")) octal += source[index++];
				parts.push(String.fromCharCode(Number.parseInt(octal, 8) & 255));
			} else parts.push(ESCAPES[escaped] ?? escaped);
			continue;
		}
		if (char === "(") depth++;
		if (char === ")") depth--;
		if (depth > 0) parts.push(char);
	}
	return { next: index, data: depth === 0 ? parts.join("") : "" };
}

function pdfText(bytes: string): string {
	if (bytes.startsWith("\xfe\xff")) return new TextDecoder("utf-16be").decode(Buffer.from(bytes.slice(2), "latin1"));
	// shortcut: decode standard ASCII escapes and Latin-1 bytes; custom font encodings require a font-aware parser.
	return bytes.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

function scanText(source: string, append: (value: string) => boolean): boolean {
	const tokens = /[\s\x00]+|%[^\r\n]*|<<|>>|[()[\]<>]|[^()[\]<>\s%\x00]+/gy;
	let inText = false;
	let group: string[] | undefined;
	let operand = "";
	while (tokens.lastIndex < source.length) {
		const token = tokens.exec(source)?.[0];
		if (!token) break;
		if (token === "(") {
			const parsed = literalString(source, tokens.lastIndex - 1);
			tokens.lastIndex = parsed.next;
			if (!inText) continue;
			operand = pdfText(parsed.data);
		} else if (token === "<") {
			const end = source.indexOf(">", tokens.lastIndex);
			if (end === -1) break;
			const hex = source.slice(tokens.lastIndex, end).replace(/\s/gu, "");
			tokens.lastIndex = end + 1;
			if (!inText || !/^[0-9a-f]*$/iu.test(hex)) continue;
			operand = pdfText(Buffer.from(hex.length % 2 ? `${hex}0` : hex, "hex").toString("latin1"));
		} else {
			if (token === "BT") {
				inText = true;
				group = undefined;
				operand = "";
			} else if (token === "ET" && inText) {
				inText = false;
				if (!append("\n")) return false;
			} else if (inText && token === "[") {
				group = [];
			} else if (inText && token === "]" && group) {
				operand = group.join("");
				group = undefined;
			} else if (inText && group && Number(token) <= -120) {
				group.push(" ");
			} else if (inText && ["Tj", "TJ", "'", '"'].includes(token)) {
				if ((token === "'" || token === '"') && !append("\n")) return false;
				if (!append(operand)) return false;
				operand = "";
			} else if (inText && ["Td", "TD", "T*"].includes(token) && !append("\n")) return false;
			continue;
		}
		if (group && operand) group.push(operand);
	}
	return true;
}

export function extractWebPdf(bytes: Uint8Array): { content: string; limited: boolean } {
	const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const source = input.toString("latin1");
	if (!source.startsWith("%PDF-")) throw new Error("Response is not a PDF");
	if (/\/Encrypt\b/u.test(source)) throw new Error("Encrypted PDFs are unsupported");
	const out: string[] = [];
	let characters = 0;
	let expanded = 0;
	let streams = 0;
	let limited = false;
	const pattern = /\bstream[\t ]*(?:\r\n|\r|\n)/gu;
	for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
		const start = pattern.lastIndex;
		const closing = source.indexOf("endstream", start);
		if (closing < 0) break;
		pattern.lastIndex = closing + 9;
		const before = source.slice(Math.max(0, match.index - 4096), match.index);
		const dict = before.slice(Math.max(0, before.lastIndexOf("obj") + 3));
		if (!dict.trimEnd().endsWith(">>")) continue;
		if (++streams > MAX_STREAMS || expanded >= MAX_EXPANDED_BYTES) {
			limited = true;
			break;
		}
		const length = /\/Length\s+(\d+)(?!\d)(?!\s+\d+\s+R\b)/u.exec(dict);
		const end = length && start + Number(length[1]) <= input.length ? start + Number(length[1]) : closing;
		if (end >= closing) pattern.lastIndex = Math.max(pattern.lastIndex, end);
		const filter = /\/Filter\s*(\[[^\]]+\]|\/\w+)/u.exec(dict)?.[1];
		let stream = input.subarray(start, end);
		if (filter) {
			// shortcut: only plain and single Flate streams are supported; scanned pages and other filters need a PDF engine.
			if (!/^(?:\/(?:FlateDecode|Fl)|\[\s*\/(?:FlateDecode|Fl)\s*\])$/u.test(filter)) continue;
			try {
				stream = inflateSync(stream, { maxOutputLength: MAX_EXPANDED_BYTES - expanded });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
					limited = true;
					break;
				}
				continue;
			}
		}
		expanded += stream.length;
		if (expanded > MAX_EXPANDED_BYTES) {
			limited = true;
			break;
		}
		const complete = scanText(stream.toString("latin1"), (chunk) => {
			if (!chunk) return true;
			out.push(chunk.slice(0, MAX_TEXT_CHARS - characters));
			characters += chunk.length;
			return characters < MAX_TEXT_CHARS;
		});
		if (!complete) {
			limited = true;
			break;
		}
	}
	return {
		content: out
			.join("")
			.replace(/[ \t]+\n/gu, "\n")
			.replace(/\n{3,}/gu, "\n\n")
			.trim(),
		limited,
	};
}
