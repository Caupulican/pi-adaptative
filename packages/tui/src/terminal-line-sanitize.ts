/** Single-line terminal sanitization and ANSI/width run helpers for rendered terminal rows. */

const THAI_LAO_AM_REGEX = /[\u0e33\u0eb3]/;
const THAI_LAO_AM_GLOBAL_REGEX = /[\u0e33\u0eb3]/g;

// Includes BEL (\x07) and ESC (\x1b) so malformed/disallowed escape sequences never skip validation.
const ROW_NEEDS_SANITIZE_REGEX = /[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029]/;
const ROW_LINE_BREAK_REGEX = /[\r\n\v\f\u0085\u2028\u2029]+/g;
const ROW_STRIP_CONTROL_REGEX = /[\x00-\x08\x0e-\x1f\x7f-\x9f]/g;
const OSC_DISALLOWED_CONTROL_REGEX = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const VALID_OSC133_REGEX = /^133;[A-Za-z0-9;=_-]+$/;
const VALID_SGR_PARAM_REGEX = /^[\d;:]*$/;
export const CURSOR_MARKER_SEQUENCE = "\x1b_pi:c\x07";

/** Controls, line breaks, tabs, or precomposed Thai/Lao AM vowels needing output normalization. */
export const TERMINAL_OUTPUT_NORMALIZE_REGEX = /[\x00-\x08\x09\x0a-\x1f\x7f-\x9f\u0e33\u0eb3\u2028\u2029]/;

export interface SanitizeTerminalLineOptions {
	/** Keep the internal `CURSOR_MARKER` APC token while stripping all other APC payloads. */
	readonly preserveCursorMarker?: boolean;
}

export function findTextRunEnd(text: string, start: number): number {
	let pos = start;
	let csiTerminatorMissing = false;
	while (pos < text.length) {
		const esc = text.indexOf("\x1b", pos);
		if (esc === -1) return text.length;
		const next = text[esc + 1];
		if (next === "[" && csiTerminatorMissing) {
			pos = esc + 2;
			continue;
		}
		if (extractAnsiCode(text, esc)) return esc;
		if (next === "[") csiTerminatorMissing = true;
		pos = esc + 1;
	}
	return text.length;
}

/**
 * Extract ANSI escape sequences from a string at the given position.
 */
export function extractAnsiCode(str: string, pos: number): { code: string; length: number } | null {
	if (pos >= str.length || str[pos] !== "\x1b") return null;

	const next = str[pos + 1];

	// CSI sequence: ESC [ ... final-byte (0x40-0x7E). Non-SGR CSI sequences are zero-width too.
	if (next === "[") {
		let j = pos + 2;
		while (j < str.length) {
			const code = str.charCodeAt(j);
			if (code >= 0x40 && code <= 0x7e) return { code: str.substring(pos, j + 1), length: j + 1 - pos };
			j++;
		}
		return null;
	}

	// OSC and APC strings both terminate with BEL or ST (ESC \).
	if (next === "]" || next === "_") return extractTerminatedAnsiString(str, pos);

	return null;
}

function extractTerminatedAnsiString(str: string, pos: number): { code: string; length: number } | null {
	let end = pos + 2;
	while (end < str.length) {
		if (str[end] === "\x07") return { code: str.substring(pos, end + 1), length: end + 1 - pos };
		if (str[end] === "\x1b") {
			if (str[end + 1] === "\\") return { code: str.substring(pos, end + 2), length: end + 2 - pos };
			return null;
		}
		end++;
	}
	return null;
}

function sanitizePlainSegment(segment: string): string {
	return segment.replace(ROW_LINE_BREAK_REGEX, " ").replace(ROW_STRIP_CONTROL_REGEX, "");
}

function isLineBreakCode(code: number): boolean {
	return (
		code === 0x0a || // LF
		code === 0x0b || // VT
		code === 0x0c || // FF
		code === 0x0d || // CR
		code === 0x85 || // NEL
		code === 0x2028 || // LS
		code === 0x2029 // PS
	);
}

function isDisallowedControlCode(code: number): boolean {
	return (code >= 0x00 && code <= 0x08) || (code >= 0x0e && code <= 0x1f) || (code >= 0x7f && code <= 0x9f);
}

function findStringTerminator(
	text: string,
	start: number,
	allowBel: boolean,
): { payloadEnd: number; sequenceEnd: number } | "eof" | "esc" {
	for (let j = start; j < text.length; j++) {
		const ch = text[j];
		if (allowBel && ch === "\x07") return { payloadEnd: j, sequenceEnd: j + 1 };
		if (ch === "\x1b") {
			if (text[j + 1] === "\\") return { payloadEnd: j, sequenceEnd: j + 2 };
			return "esc";
		}
	}
	return "eof";
}

function isAllowedOscPayload(payload: string): boolean {
	if (OSC_DISALLOWED_CONTROL_REGEX.test(payload)) return false;
	if (payload.startsWith("8;") && payload.indexOf(";", 2) !== -1) return true;
	return VALID_OSC133_REGEX.test(payload);
}

/**
 * Single-pass O(N) sanitizer for logical terminal rows: flattens line breaks, strips unsafe
 * controls, and strictly allowlists well-formed SGR (`ESC[...m`), OSC 8 hyperlinks, OSC 133
 * prompt zones, and (when requested) the internal `CURSOR_MARKER`. Any disallowed or malformed
 * escape sequence is dropped cleanly so broken controls cannot leak or mutate into valid commands.
 */
export function sanitizeTerminalLine(text: string, options?: SanitizeTerminalLineOptions): string {
	if (!ROW_NEEDS_SANITIZE_REGEX.test(text)) return text;
	if (!text.includes("\x1b")) return sanitizePlainSegment(text);

	const preserveCursorMarker = options?.preserveCursorMarker === true;
	const parts: string[] = [];
	let plainStart = 0;
	let modified = false;
	let oscTerminatorMissing = false;
	let apcTerminatorMissing = false;
	let stTerminatorMissing = false;
	let i = 0;

	const flushPlain = (end: number): void => {
		if (end > plainStart) parts.push(text.slice(plainStart, end));
	};

	while (i < text.length) {
		const code = text.charCodeAt(i);

		if (code === 0x1b) {
			flushPlain(i);
			const next = text.charCodeAt(i + 1);

			if (next === 0x5b /* '[' */) {
				let j = i + 2;
				const paramStart = j;
				while (j < text.length) {
					const c = text.charCodeAt(j);
					if (c >= 0x30 && c <= 0x3f) j++;
					else break;
				}
				const interStart = j;
				while (j < text.length) {
					const c = text.charCodeAt(j);
					if (c >= 0x20 && c <= 0x2f) j++;
					else break;
				}
				const finalCode = j < text.length ? text.charCodeAt(j) : -1;
				if (finalCode >= 0x40 && finalCode <= 0x7e) {
					const end = j + 1;
					const validSgr =
						finalCode === 0x6d /* 'm' */ &&
						interStart === j &&
						VALID_SGR_PARAM_REGEX.test(text.slice(paramStart, interStart));
					if (validSgr) parts.push(text.slice(i, end));
					else modified = true;
					i = end;
					plainStart = i;
					continue;
				}
				// Incomplete CSI: drop just the partial prefix so following text/breaks sanitize normally.
				modified = true;
				i = j;
				plainStart = i;
				continue;
			}

			if (next === 0x5d /* ']' */) {
				if (oscTerminatorMissing) {
					modified = true;
					i += 2;
					plainStart = i;
					continue;
				}
				const term = findStringTerminator(text, i + 2, true);
				if (term === "eof") oscTerminatorMissing = true;
				if (term === "eof" || term === "esc") {
					modified = true;
					i += 2;
					plainStart = i;
					continue;
				}
				const payload = text.slice(i + 2, term.payloadEnd);
				if (isAllowedOscPayload(payload)) parts.push(text.slice(i, term.sequenceEnd));
				else modified = true;
				i = term.sequenceEnd;
				plainStart = i;
				continue;
			}

			if (next === 0x5f /* '_' */) {
				if (preserveCursorMarker && text.startsWith(CURSOR_MARKER_SEQUENCE, i)) {
					parts.push(CURSOR_MARKER_SEQUENCE);
					i += CURSOR_MARKER_SEQUENCE.length;
					plainStart = i;
					continue;
				}
				if (apcTerminatorMissing) {
					modified = true;
					i += 2;
					plainStart = i;
					continue;
				}
				const term = findStringTerminator(text, i + 2, true);
				if (term === "eof") apcTerminatorMissing = true;
				modified = true;
				i = term === "eof" || term === "esc" ? i + 2 : term.sequenceEnd;
				plainStart = i;
				continue;
			}

			if (next === 0x50 /* 'P' */ || next === 0x58 /* 'X' */ || next === 0x5e /* '^' */) {
				if (stTerminatorMissing) {
					modified = true;
					i += 2;
					plainStart = i;
					continue;
				}
				const term = findStringTerminator(text, i + 2, false);
				if (term === "eof") stTerminatorMissing = true;
				modified = true;
				i = term === "eof" || term === "esc" ? i + 2 : term.sequenceEnd;
				plainStart = i;
				continue;
			}

			// Other 2-byte or nF ESC sequences (e.g. RIS `\x1bc`, DECSC `\x1b7`, charset `\x1b(B`): strip.
			let j = i + 1;
			while (j < text.length) {
				const c = text.charCodeAt(j);
				if (c >= 0x20 && c <= 0x2f) j++;
				else break;
			}
			if (j < text.length) {
				const c = text.charCodeAt(j);
				if (c >= 0x30 && c <= 0x7e) j++;
			}
			modified = true;
			i = j;
			plainStart = i;
			continue;
		}

		if (isLineBreakCode(code)) {
			flushPlain(i);
			modified = true;
			while (i < text.length && isLineBreakCode(text.charCodeAt(i))) i++;
			parts.push(" ");
			plainStart = i;
			continue;
		}

		if (isDisallowedControlCode(code)) {
			flushPlain(i);
			modified = true;
			i++;
			plainStart = i;
			continue;
		}

		i++;
	}

	if (!modified) return text;
	flushPlain(text.length);
	return parts.join("");
}

/**
 * Normalize text for terminal output without changing logical editor content.
 * Flattens unsafe single-row line breaks/controls, decomposes Thai/Lao AM vowels for
 * consistent differential repaint, and expands visible tabs to layout width.
 */
export function normalizeTerminalOutput(str: string, options?: SanitizeTerminalLineOptions): string {
	if (!TERMINAL_OUTPUT_NORMALIZE_REGEX.test(str)) return str;

	const sanitized = sanitizeTerminalLine(str, options);
	const hasAm = THAI_LAO_AM_REGEX.test(sanitized);
	const hasTab = sanitized.includes("\t");
	if (!hasAm && !hasTab) return sanitized;

	const normalizePlain = (segment: string): string => {
		let out = hasAm
			? segment.replace(THAI_LAO_AM_GLOBAL_REGEX, (char) => (char === "\u0e33" ? "\u0e4d\u0e32" : "\u0ecd\u0eb2"))
			: segment;
		if (hasTab) out = out.replace(/\t/g, "   ");
		return out;
	};
	if (!sanitized.includes("\x1b")) return normalizePlain(sanitized);

	const parts: string[] = [];
	let index = 0;
	while (index < sanitized.length) {
		const ansi = extractAnsiCode(sanitized, index);
		if (ansi) {
			parts.push(ansi.code);
			index += ansi.length;
			continue;
		}
		const end = findTextRunEnd(sanitized, index);
		parts.push(normalizePlain(sanitized.slice(index, end)));
		index = end;
	}
	return parts.join("");
}
