/**
 * Lexical scanner for the confined JavaScript subset with regex/division disambiguation and template brace tracking.
 */

import { CodeModeLimitError, CodeModeSyntaxError, MAX_SCRIPT_BYTES, MAX_STRING_BYTES } from "./limits.ts";

export type TokenType =
	| "eof"
	| "id"
	| "kw"
	| "number"
	| "string"
	| "regex"
	| "templateHead"
	| "templateMiddle"
	| "templateTail"
	| "templateNoSub"
	| "punc"
	| "op"
	| "assign";

export interface Token {
	readonly type: TokenType;
	readonly value: string;
	readonly numValue?: number;
	readonly raw?: string;
	readonly flags?: string;
	readonly line: number;
	readonly column: number;
	readonly lineTerminatorBefore: boolean;
}

const KEYWORDS = new Set([
	"await",
	"break",
	"case",
	"catch",
	"class",
	"const",
	"continue",
	"debugger",
	"default",
	"delete",
	"do",
	"else",
	"export",
	"extends",
	"false",
	"finally",
	"for",
	"function",
	"if",
	"import",
	"in",
	"instanceof",
	"let",
	"new",
	"null",
	"return",
	"super",
	"switch",
	"this",
	"throw",
	"true",
	"try",
	"typeof",
	"var",
	"void",
	"while",
	"with",
	"yield",
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
	"await",
	"case",
	"delete",
	"do",
	"else",
	"in",
	"instanceof",
	"new",
	"return",
	"throw",
	"typeof",
	"void",
	"yield",
]);

const REGEX_PRECEDING_PUNCS = new Set(["(", "[", "{", "}", ",", ";", ":", "?", "=>"]);

const MULTI_CHAR_OPS: readonly { text: string; type: TokenType }[] = [
	{ text: "===", type: "op" },
	{ text: "!==", type: "op" },
	{ text: ">>>=", type: "assign" },
	{ text: ">>>", type: "op" },
	{ text: "<<=", type: "assign" },
	{ text: ">>=", type: "assign" },
	{ text: "**=", type: "assign" },
	{ text: "&&=", type: "assign" },
	{ text: "||=", type: "assign" },
	{ text: "??=", type: "assign" },
	{ text: "...", type: "punc" },
	{ text: "=>", type: "punc" },
	{ text: "++", type: "op" },
	{ text: "--", type: "op" },
	{ text: "**", type: "op" },
	{ text: "<<", type: "op" },
	{ text: ">>", type: "op" },
	{ text: "<=", type: "op" },
	{ text: ">=", type: "op" },
	{ text: "==", type: "op" },
	{ text: "!=", type: "op" },
	{ text: "&&", type: "op" },
	{ text: "||", type: "op" },
	{ text: "??", type: "op" },
	{ text: "+=", type: "assign" },
	{ text: "-=", type: "assign" },
	{ text: "*=", type: "assign" },
	{ text: "/=", type: "assign" },
	{ text: "%=", type: "assign" },
	{ text: "&=", type: "assign" },
	{ text: "^=", type: "assign" },
	{ text: "|=", type: "assign" },
];

const SINGLE_CHAR_PUNCS = new Set(["(", ")", "{", "}", "[", "]", ".", ",", ";", ":", "?"]);
const SINGLE_CHAR_OPS = new Set(["+", "-", "*", "/", "%", "<", ">", "!", "~", "&", "^", "|"]);
const ID_START_NON_ASCII = /^[\p{ID_Start}$_]/u;
const ID_CONT_NON_ASCII = /^[\p{ID_Continue}$\u200c\u200d]/u;

export function utf8ByteLength(text: string): number {
	let bytes = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x80) {
			bytes += 1;
		} else if (code < 0x800) {
			bytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
			const next = text.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				bytes += 4;
				i++;
				continue;
			}
			bytes += 3;
		} else {
			bytes += 3;
		}
	}
	return bytes;
}

export function exceedsUtf8Limit(text: string, maxBytes: number): boolean {
	if (text.length * 3 <= maxBytes) return false;
	return utf8ByteLength(text) > maxBytes;
}

function isDigit(code: number): boolean {
	return code >= 48 && code <= 57;
}

function isHexDigit(code: number): boolean {
	return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isIdStart(source: string, index: number): boolean {
	const code = source.charCodeAt(index);
	if (code < 128) {
		return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
	}
	return ID_START_NON_ASCII.test(source.slice(index, index + 2));
}

function isIdPart(source: string, index: number): boolean {
	const code = source.charCodeAt(index);
	if (code < 128) {
		return (
			(code >= 65 && code <= 90) ||
			(code >= 97 && code <= 122) ||
			(code >= 48 && code <= 57) ||
			code === 95 ||
			code === 36
		);
	}
	return ID_CONT_NON_ASCII.test(source.slice(index, index + 2));
}

export function tokenize(source: string): Token[] {
	if (exceedsUtf8Limit(source, MAX_SCRIPT_BYTES)) {
		throw new CodeModeLimitError(`Script exceeds maximum size of ${MAX_SCRIPT_BYTES} bytes`);
	}

	const tokens: Token[] = [];
	const templateBraceStack: number[] = [];
	const parenHeaderStack: boolean[] = [];
	const len = source.length;
	let pos = 0;
	let line = 1;
	let lineStart = 0;
	let sawNewline = false;

	const col = () => pos - lineStart + 1;

	function advanceChar(): string {
		const ch = source[pos++];
		if (ch === "\n") {
			line++;
			lineStart = pos;
			sawNewline = true;
		} else if (ch === "\r") {
			if (source[pos] === "\n") pos++;
			line++;
			lineStart = pos;
			sawNewline = true;
		}
		return ch;
	}

	function canPrecedeRegex(): boolean {
		if (tokens.length === 0) return true;
		const prev = tokens[tokens.length - 1];
		if (prev.type === "templateHead" || prev.type === "templateMiddle" || prev.type === "assign") {
			return true;
		}
		if (prev.type === "punc") {
			if (prev.value === ")") {
				return parenHeaderStack.length > 0 && parenHeaderStack[parenHeaderStack.length - 1];
			}
			return REGEX_PRECEDING_PUNCS.has(prev.value);
		}
		if (prev.type === "op") {
			return prev.value !== "++" && prev.value !== "--";
		}
		if (prev.type === "kw") {
			return REGEX_PRECEDING_KEYWORDS.has(prev.value);
		}
		if (prev.type === "id" && prev.value === "of" && parenHeaderStack[parenHeaderStack.length - 1] === true) {
			return true;
		}
		return false;
	}

	function pushToken(
		type: TokenType,
		value: string,
		startLine: number,
		startCol: number,
		extra?: { numValue?: number; raw?: string; flags?: string },
	): void {
		if (type === "punc" && value === "(") {
			const prev = tokens[tokens.length - 1];
			const prev2 = tokens[tokens.length - 2];
			const isMemberProp = prev2?.type === "punc" && (prev2.value === "." || prev2.value === "?.");
			const isHeader =
				!isMemberProp &&
				prev?.type === "kw" &&
				(prev.value === "if" || prev.value === "while" || prev.value === "for" || prev.value === "with");
			parenHeaderStack.push(isHeader);
		}
		tokens.push({
			type,
			value,
			line: startLine,
			column: startCol,
			lineTerminatorBefore: sawNewline,
			...extra,
		});
		if (type === "punc" && value === ")" && parenHeaderStack.length > 0) {
			parenHeaderStack.pop();
		}
		sawNewline = false;
	}

	function readEscape(inTemplate: boolean, startLine: number, startCol: number): string {
		if (pos >= len) throw new CodeModeSyntaxError("Unterminated escape sequence", startLine, startCol);
		const ch = source[pos];
		if (ch === "\r" || ch === "\n") {
			advanceChar();
			return "";
		}
		pos++;
		switch (ch) {
			case "n":
				return "\n";
			case "r":
				return "\r";
			case "t":
				return "\t";
			case "b":
				return "\b";
			case "f":
				return "\f";
			case "v":
				return "\v";
			case "\\":
				return "\\";
			case "'":
				return "'";
			case '"':
				return '"';
			case "`":
				return "`";
			case "$":
				return "$";
			case "0":
				if (pos < len && isDigit(source.charCodeAt(pos))) {
					throw new CodeModeSyntaxError("Octal escapes are not allowed", startLine, startCol);
				}
				return "\0";
			case "x": {
				const hex = source.slice(pos, pos + 2);
				if (hex.length < 2 || !isHexDigit(hex.charCodeAt(0)) || !isHexDigit(hex.charCodeAt(1))) {
					throw new CodeModeSyntaxError("Invalid hexadecimal escape sequence", startLine, startCol);
				}
				pos += 2;
				return String.fromCharCode(Number.parseInt(hex, 16));
			}
			case "u": {
				if (source[pos] === "{") {
					pos++;
					const endBrace = source.indexOf("}", pos);
					if (endBrace === -1) {
						throw new CodeModeSyntaxError("Unterminated unicode escape sequence", startLine, startCol);
					}
					const hex = source.slice(pos, endBrace);
					if (hex.length === 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
						throw new CodeModeSyntaxError("Invalid unicode code point escape", startLine, startCol);
					}
					const codePoint = Number.parseInt(hex, 16);
					if (codePoint > 0x10ffff) {
						throw new CodeModeSyntaxError("Unicode code point out of range", startLine, startCol);
					}
					pos = endBrace + 1;
					return String.fromCodePoint(codePoint);
				}
				const hex = source.slice(pos, pos + 4);
				if (hex.length < 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) {
					throw new CodeModeSyntaxError("Invalid unicode escape sequence", startLine, startCol);
				}
				pos += 4;
				return String.fromCharCode(Number.parseInt(hex, 16));
			}
			default:
				if (!inTemplate && isDigit(ch.charCodeAt(0))) {
					throw new CodeModeSyntaxError("Octal escapes are not allowed", startLine, startCol);
				}
				return ch;
		}
	}

	function scanString(quote: string, startLine: number, startCol: number): void {
		pos++; // skip opening quote
		let out = "";
		while (pos < len) {
			const ch = source[pos];
			if (ch === quote) {
				pos++;
				if (exceedsUtf8Limit(out, MAX_STRING_BYTES)) {
					throw new CodeModeLimitError("String literal exceeds maximum string size");
				}
				pushToken("string", out, startLine, startCol);
				return;
			}
			if (ch === "\n" || ch === "\r") {
				throw new CodeModeSyntaxError("Unterminated string literal", startLine, startCol);
			}
			if (ch === "\\") {
				pos++;
				out += readEscape(false, line, col());
			} else {
				out += ch;
				pos++;
			}
		}
		throw new CodeModeSyntaxError("Unterminated string literal", startLine, startCol);
	}

	function scanTemplate(isHead: boolean, startLine: number, startCol: number): void {
		if (isHead) pos++; // skip opening `
		let cooked = "";
		const rawStart = pos;
		while (pos < len) {
			const ch = source[pos];
			if (ch === "`") {
				const raw = source.slice(rawStart, pos).replace(/\r\n?/g, "\n");
				pos++;
				if (exceedsUtf8Limit(cooked, MAX_STRING_BYTES)) {
					throw new CodeModeLimitError("Template literal exceeds maximum string size");
				}
				pushToken(isHead ? "templateNoSub" : "templateTail", cooked, startLine, startCol, { raw });
				return;
			}
			if (ch === "$" && source[pos + 1] === "{") {
				const raw = source.slice(rawStart, pos).replace(/\r\n?/g, "\n");
				pos += 2;
				if (exceedsUtf8Limit(cooked, MAX_STRING_BYTES)) {
					throw new CodeModeLimitError("Template literal exceeds maximum string size");
				}
				templateBraceStack.push(0);
				pushToken(isHead ? "templateHead" : "templateMiddle", cooked, startLine, startCol, { raw });
				return;
			}
			if (ch === "\\") {
				pos++;
				cooked += readEscape(true, line, col());
			} else if (ch === "\r") {
				advanceChar();
				cooked += "\n";
			} else {
				cooked += advanceChar();
			}
		}
		throw new CodeModeSyntaxError("Unterminated template literal", startLine, startCol);
	}

	function scanRegex(startLine: number, startCol: number): void {
		pos++; // skip opening /
		const patStart = pos;
		let inClass = false;
		while (pos < len) {
			const ch = source[pos];
			if (ch === "\n" || ch === "\r") {
				throw new CodeModeSyntaxError("Unterminated regular expression literal", startLine, startCol);
			}
			if (ch === "\\") {
				pos++;
				if (pos >= len || source[pos] === "\n" || source[pos] === "\r") {
					throw new CodeModeSyntaxError("Unterminated regular expression literal", startLine, startCol);
				}
				pos++;
				continue;
			}
			if (ch === "[") {
				inClass = true;
				pos++;
				continue;
			}
			if (ch === "]" && inClass) {
				inClass = false;
				pos++;
				continue;
			}
			if (ch === "/" && !inClass) {
				const pattern = source.slice(patStart, pos);
				pos++;
				const flagStart = pos;
				while (pos < len && isIdPart(source, pos)) pos++;
				const flags = source.slice(flagStart, pos);
				if (flags.length > 0) {
					const seen = new Set<string>();
					for (const f of flags) {
						if (!"dgimsuvy".includes(f) || seen.has(f)) {
							throw new CodeModeSyntaxError(`Invalid regular expression flag '${f}'`, startLine, startCol);
						}
						seen.add(f);
					}
				}
				pushToken("regex", pattern, startLine, startCol, { flags });
				return;
			}
			pos++;
		}
		throw new CodeModeSyntaxError("Unterminated regular expression literal", startLine, startCol);
	}

	function readDigits(
		checkDigit: (code: number) => boolean,
		allowEmpty: boolean,
		startLine: number,
		startCol: number,
	): string {
		let digits = "";
		let prevUnderscore = false;
		while (pos < len) {
			const code = source.charCodeAt(pos);
			if (code === 95) {
				if (digits.length === 0 || prevUnderscore) {
					throw new CodeModeSyntaxError("Invalid numeric separator", startLine, startCol);
				}
				prevUnderscore = true;
				pos++;
				continue;
			}
			if (!checkDigit(code)) break;
			prevUnderscore = false;
			digits += source[pos++];
		}
		if (prevUnderscore) {
			throw new CodeModeSyntaxError("Trailing numeric separator", startLine, startCol);
		}
		if (!allowEmpty && digits.length === 0) {
			throw new CodeModeSyntaxError("Expected digits in numeric literal", startLine, startCol);
		}
		return digits;
	}

	function scanNumber(startLine: number, startCol: number): void {
		let numValue: number;
		const start = pos;
		if (source[pos] === "0" && pos + 1 < len) {
			const next = source[pos + 1];
			if (next === "x" || next === "X") {
				pos += 2;
				numValue = Number.parseInt(readDigits(isHexDigit, false, startLine, startCol), 16);
			} else if (next === "b" || next === "B") {
				pos += 2;
				numValue = Number.parseInt(
					readDigits((c) => c === 48 || c === 49, false, startLine, startCol),
					2,
				);
			} else if (next === "o" || next === "O") {
				pos += 2;
				numValue = Number.parseInt(
					readDigits((c) => c >= 48 && c <= 55, false, startLine, startCol),
					8,
				);
			} else {
				numValue = scanDecimal(startLine, startCol);
			}
		} else {
			numValue = scanDecimal(startLine, startCol);
		}
		if (pos < len && (source[pos] === "n" || isIdStart(source, pos))) {
			throw new CodeModeSyntaxError("Invalid suffix on numeric literal", startLine, startCol);
		}
		pushToken("number", source.slice(start, pos), startLine, startCol, { numValue });
	}

	function scanDecimal(startLine: number, startCol: number): number {
		let repr = "";
		if (source[pos] !== ".") {
			repr += readDigits(isDigit, false, startLine, startCol);
		}
		if (source[pos] === ".") {
			pos++;
			repr += ".";
			repr += readDigits(isDigit, repr.length > 1, startLine, startCol);
		}
		if (source[pos] === "e" || source[pos] === "E") {
			pos++;
			repr += "e";
			if (source[pos] === "+" || source[pos] === "-") {
				repr += source[pos++];
			}
			repr += readDigits(isDigit, false, startLine, startCol);
		}
		return Number(repr);
	}

	while (pos < len) {
		const ch = source[pos];
		// Whitespace
		if (ch === " " || ch === "\t" || ch === "\v" || ch === "\f" || ch === "\u00a0" || ch === "\ufeff") {
			pos++;
			continue;
		}
		if (ch === "\n" || ch === "\r") {
			advanceChar();
			continue;
		}
		// Comments (and optional shebang on line 1)
		if (ch === "/" && source[pos + 1] === "/") {
			pos += 2;
			while (pos < len && source[pos] !== "\n" && source[pos] !== "\r") pos++;
			continue;
		}
		if (ch === "/" && source[pos + 1] === "*") {
			const cLine = line;
			const cCol = col();
			pos += 2;
			while (pos < len && !(source[pos] === "*" && source[pos + 1] === "/")) {
				advanceChar();
			}
			if (pos >= len) throw new CodeModeSyntaxError("Unterminated block comment", cLine, cCol);
			pos += 2;
			continue;
		}
		if (pos === 0 && ch === "#" && source[1] === "!") {
			while (pos < len && source[pos] !== "\n" && source[pos] !== "\r") pos++;
			continue;
		}

		const startLine = line;
		const startCol = col();

		// Template brace tracking
		if (ch === "{" && templateBraceStack.length > 0) {
			templateBraceStack[templateBraceStack.length - 1]++;
			pos++;
			pushToken("punc", "{", startLine, startCol);
			continue;
		}
		if (ch === "}" && templateBraceStack.length > 0) {
			const depth = templateBraceStack[templateBraceStack.length - 1];
			if (depth === 0) {
				templateBraceStack.pop();
				pos++;
				sawNewline = false;
				scanTemplate(false, startLine, startCol);
				continue;
			}
			templateBraceStack[templateBraceStack.length - 1] = depth - 1;
			pos++;
			pushToken("punc", "}", startLine, startCol);
			continue;
		}

		if (ch === "'" || ch === '"') {
			scanString(ch, startLine, startCol);
			continue;
		}
		if (ch === "`") {
			scanTemplate(true, startLine, startCol);
			continue;
		}
		if (ch === "/" && canPrecedeRegex()) {
			scanRegex(startLine, startCol);
			continue;
		}
		if (isDigit(ch.charCodeAt(0)) || (ch === "." && pos + 1 < len && isDigit(source.charCodeAt(pos + 1)))) {
			scanNumber(startLine, startCol);
			continue;
		}
		if (isIdStart(source, pos)) {
			const idStart = pos;
			pos++;
			while (pos < len && isIdPart(source, pos)) pos++;
			const word = source.slice(idStart, pos);
			pushToken(KEYWORDS.has(word) ? "kw" : "id", word, startLine, startCol);
			continue;
		}

		// Optional chaining `?.` (not `?.5`)
		if (ch === "?" && source[pos + 1] === "." && !(pos + 2 < len && isDigit(source.charCodeAt(pos + 2)))) {
			pos += 2;
			pushToken("punc", "?.", startLine, startCol);
			continue;
		}

		// Multi-character operators
		let matchedMulti = false;
		for (const entry of MULTI_CHAR_OPS) {
			if (source.startsWith(entry.text, pos)) {
				pos += entry.text.length;
				pushToken(entry.type, entry.text, startLine, startCol);
				matchedMulti = true;
				break;
			}
		}
		if (matchedMulti) continue;

		if (ch === "=") {
			pos++;
			pushToken("assign", "=", startLine, startCol);
			continue;
		}
		if (SINGLE_CHAR_PUNCS.has(ch)) {
			pos++;
			pushToken("punc", ch, startLine, startCol);
			continue;
		}
		if (SINGLE_CHAR_OPS.has(ch)) {
			pos++;
			pushToken("op", ch, startLine, startCol);
			continue;
		}

		throw new CodeModeSyntaxError(`Unexpected character '${ch}'`, startLine, startCol);
	}

	pushToken("eof", "", line, col());
	return tokens;
}
