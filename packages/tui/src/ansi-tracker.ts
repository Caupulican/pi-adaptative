/** Zero-allocation ANSI sequence scanner, ASCII-ANSI width check, and SGR/OSC8 state tracker. */

/**
 * Return the byte/code-unit length of an ANSI CSI, OSC, or APC sequence starting at `pos`,
 * or `0` if `str` does not start a supported terminated escape sequence there.
 */
export function scanAnsiLength(str: string, pos: number): number {
	if (pos >= str.length || str.charCodeAt(pos) !== 0x1b) return 0;

	const next = str.charCodeAt(pos + 1);
	if (next === 0x5b /* '[' */) {
		let j = pos + 2;
		while (j < str.length) {
			const code = str.charCodeAt(j);
			if (code >= 0x40 && code <= 0x7e) return j + 1 - pos;
			j++;
		}
		return 0;
	}

	if (next === 0x5d /* ']' */ || next === 0x5f /* '_' */) {
		let end = pos + 2;
		while (end < str.length) {
			const code = str.charCodeAt(end);
			if (code === 0x07) return end + 1 - pos;
			if (code === 0x1b) {
				return str.charCodeAt(end + 1) === 0x5c /* '\\' */ ? end + 2 - pos : 0;
			}
			end++;
		}
		return 0;
	}

	return 0;
}

/**
 * Compute visible column width in one allocation-free scan when `str` contains only printable
 * ASCII (`0x20..0x7e`), tabs (`+3`), and valid ANSI sequences. Returns `-1` if slow grapheme
 * segmentation is required.
 */
export function tryAnsiAsciiWidth(str: string): number {
	let width = 0;
	let i = 0;
	while (i < str.length) {
		const code = str.charCodeAt(i);
		if (code >= 0x20 && code <= 0x7e) {
			width++;
			i++;
			continue;
		}
		if (code === 0x1b) {
			const ansiLen = scanAnsiLength(str, i);
			if (ansiLen === 0) return -1;
			i += ansiLen;
			continue;
		}
		if (code === 0x09) {
			width += 3;
			i++;
			continue;
		}
		return -1;
	}
	return width;
}

type Osc8Terminator = "\x07" | "\x1b\\";

interface ActiveHyperlink {
	params: string;
	url: string;
	terminator: Osc8Terminator;
}

function parseOsc8Hyperlink(ansiCode: string): ActiveHyperlink | null | undefined {
	if (!ansiCode.startsWith("\x1b]8;")) {
		return undefined;
	}

	const terminator: Osc8Terminator = ansiCode.endsWith("\x07") ? "\x07" : "\x1b\\";
	const body = ansiCode.slice(4, terminator === "\x07" ? -1 : -2);
	const separatorIndex = body.indexOf(";");
	if (separatorIndex === -1) {
		return undefined;
	}

	const params = body.slice(0, separatorIndex);
	const url = body.slice(separatorIndex + 1);
	if (!url) {
		return null;
	}
	return { params, url, terminator };
}

function formatOsc8Hyperlink(hyperlink: ActiveHyperlink): string {
	return `\x1b]8;${hyperlink.params};${hyperlink.url}${hyperlink.terminator}`;
}

function formatOsc8Close(terminator: Osc8Terminator): string {
	return `\x1b]8;;${terminator}`;
}

function isSgrParameterSpan(source: string, start: number, end: number): boolean {
	for (let i = start; i < end; i++) {
		const code = source.charCodeAt(i);
		if (code !== 0x3b && (code < 0x30 || code > 0x39)) return false;
	}
	return true;
}

function findSgrParamEnd(source: string, pos: number, limit: number): number {
	for (let i = pos; i < limit; i++) {
		if (source.charCodeAt(i) === 0x3b /* ';' */) return i;
	}
	return limit;
}

function parseSgrUint(source: string, start: number, end: number): number {
	if (start >= end) return Number.NaN;
	let value = 0;
	for (let i = start; i < end; i++) {
		value = value * 10 + (source.charCodeAt(i) - 0x30);
	}
	return value;
}

/**
 * Track active ANSI SGR and OSC 8 hyperlink codes to preserve styling across line breaks.
 */
export class AnsiCodeTracker {
	private bold = false;
	private dim = false;
	private italic = false;
	private underline = false;
	private blink = false;
	private inverse = false;
	private hidden = false;
	private strikethrough = false;
	private fgColor: string | null = null;
	private bgColor: string | null = null;
	private activeHyperlink: ActiveHyperlink | null = null;

	process(ansiCode: string): void {
		this.processSlice(ansiCode, 0, ansiCode.length);
	}

	processSlice(source: string, start: number, end: number): void {
		if (end - start >= 4 && source.charCodeAt(start + 1) === 0x5d /* ']' */) {
			if (source.startsWith("\x1b]8;", start)) {
				const hyperlink = parseOsc8Hyperlink(source.slice(start, end));
				if (hyperlink !== undefined) {
					this.activeHyperlink = hyperlink;
				}
			}
			return;
		}

		if (end - start < 3 || source.charCodeAt(start + 1) !== 0x5b /* '[' */ || source.charCodeAt(end - 1) !== 0x6d) {
			return;
		}

		const paramStart = start + 2;
		const paramEnd = end - 1;
		if (paramStart === paramEnd || (paramEnd - paramStart === 1 && source.charCodeAt(paramStart) === 0x30)) {
			this.reset();
			return;
		}
		if (!isSgrParameterSpan(source, paramStart, paramEnd)) {
			return;
		}

		let pos = paramStart;
		while (pos <= paramEnd) {
			const tokenEnd = findSgrParamEnd(source, pos, paramEnd);
			const code = parseSgrUint(source, pos, tokenEnd);

			if ((code === 38 || code === 48) && tokenEnd < paramEnd) {
				const p2Start = tokenEnd + 1;
				const p2End = findSgrParamEnd(source, p2Start, paramEnd);
				if (p2End - p2Start === 1 && source.charCodeAt(p2Start) === 0x35 /* '5' */ && p2End < paramEnd) {
					const p3End = findSgrParamEnd(source, p2End + 1, paramEnd);
					const colorCode = source.slice(pos, p3End);
					if (code === 38) this.fgColor = colorCode;
					else this.bgColor = colorCode;
					pos = p3End + 1;
					continue;
				}
				if (p2End - p2Start === 1 && source.charCodeAt(p2Start) === 0x32 /* '2' */ && p2End < paramEnd) {
					const p3End = findSgrParamEnd(source, p2End + 1, paramEnd);
					const p4End = p3End < paramEnd ? findSgrParamEnd(source, p3End + 1, paramEnd) : -1;
					const p5End = p4End !== -1 && p4End < paramEnd ? findSgrParamEnd(source, p4End + 1, paramEnd) : -1;
					if (p5End !== -1) {
						const colorCode = source.slice(pos, p5End);
						if (code === 38) this.fgColor = colorCode;
						else this.bgColor = colorCode;
						pos = p5End + 1;
						continue;
					}
				}
			}

			switch (code) {
				case 0:
					this.reset();
					break;
				case 1:
					this.bold = true;
					break;
				case 2:
					this.dim = true;
					break;
				case 3:
					this.italic = true;
					break;
				case 4:
					this.underline = true;
					break;
				case 5:
					this.blink = true;
					break;
				case 7:
					this.inverse = true;
					break;
				case 8:
					this.hidden = true;
					break;
				case 9:
					this.strikethrough = true;
					break;
				case 21:
					this.bold = false;
					break;
				case 22:
					this.bold = false;
					this.dim = false;
					break;
				case 23:
					this.italic = false;
					break;
				case 24:
					this.underline = false;
					break;
				case 25:
					this.blink = false;
					break;
				case 27:
					this.inverse = false;
					break;
				case 28:
					this.hidden = false;
					break;
				case 29:
					this.strikethrough = false;
					break;
				case 39:
					this.fgColor = null;
					break;
				case 49:
					this.bgColor = null;
					break;
				default:
					if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
						this.fgColor = String(code);
					} else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
						this.bgColor = String(code);
					}
					break;
			}

			pos = tokenEnd + 1;
		}
	}

	private reset(): void {
		this.bold = false;
		this.dim = false;
		this.italic = false;
		this.underline = false;
		this.blink = false;
		this.inverse = false;
		this.hidden = false;
		this.strikethrough = false;
		this.fgColor = null;
		this.bgColor = null;
	}

	/** Clear all state for reuse. */
	clear(): void {
		this.reset();
		this.activeHyperlink = null;
	}

	getActiveCodes(): string {
		let result = this.getActiveSgr();
		if (this.activeHyperlink) {
			result += formatOsc8Hyperlink(this.activeHyperlink);
		}
		return result;
	}

	/** The SGR attributes currently active, without any hyperlink state. */
	getActiveSgr(): string {
		const codes: string[] = [];
		if (this.bold) codes.push("1");
		if (this.dim) codes.push("2");
		if (this.italic) codes.push("3");
		if (this.underline) codes.push("4");
		if (this.blink) codes.push("5");
		if (this.inverse) codes.push("7");
		if (this.hidden) codes.push("8");
		if (this.strikethrough) codes.push("9");
		if (this.fgColor) codes.push(this.fgColor);
		if (this.bgColor) codes.push(this.bgColor);

		return codes.length > 0 ? `\x1b[${codes.join(";")}m` : "";
	}

	hasActiveCodes(): boolean {
		return (
			this.bold ||
			this.dim ||
			this.italic ||
			this.underline ||
			this.blink ||
			this.inverse ||
			this.hidden ||
			this.strikethrough ||
			this.fgColor !== null ||
			this.bgColor !== null ||
			this.activeHyperlink !== null
		);
	}

	/**
	 * Get reset codes for attributes that need to be turned off at line end.
	 */
	getLineEndReset(): string {
		let result = "";
		if (this.underline) {
			result += "\x1b[24m";
		}
		if (this.activeHyperlink) {
			result += formatOsc8Close(this.activeHyperlink.terminator);
		}
		return result;
	}
}

/** Update `tracker` across every valid ANSI escape sequence in `text` using `indexOf` skips. */
export function updateTrackerFromText(text: string, tracker: AnsiCodeTracker): void {
	let i = text.indexOf("\x1b");
	while (i !== -1) {
		const ansiLen = scanAnsiLength(text, i);
		if (ansiLen > 0) {
			tracker.processSlice(text, i, i + ansiLen);
			i = text.indexOf("\x1b", i + ansiLen);
		} else {
			i = text.indexOf("\x1b", i + 1);
		}
	}
}
