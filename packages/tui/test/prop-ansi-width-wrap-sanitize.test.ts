import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CURSOR_MARKER_SEQUENCE, extractAnsiCode, sanitizeTerminalLine } from "../src/terminal-line-sanitize.ts";
import {
	fitToWidth,
	getAmbiguousWidthMode,
	setAmbiguousWidthMode,
	sliceByColumn,
	sliceWithWidth,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "../src/utils.ts";

const NUM_RUNS = 150;

const SGR_SAMPLES = ["\x1b[0m", "\x1b[1m", "\x1b[31m", "\x1b[38;2;120;180;240m", "\x1b[4;36m"];
const OSC8_OPEN = "\x1b]8;;https://example.com\x07";
const OSC8_CLOSE = "\x1b]8;;\x07";
const WIDE_SAMPLES = ["界", "語", "😀", "👨‍👩‍👧‍👦", "한", "全"];
const COMBINING_SAMPLES = ["e\u0301", "a\u0300", "\u0e01\u0e33", "\u0ea1\u0eb3"];
const BAD_SEQUENCES = [
	"\r",
	"\n",
	"\x00",
	"\x07",
	"\x1b[2J",
	"\x1b[10;20H",
	"\x1b]0;title\x07",
	"\x1b_evil_apc\x07",
	"\x1bP1;2|dcs\x1b\\",
	"\x1bc",
	"\x9b31m",
];

const styledFragmentArb = fc.oneof(
	fc.string({ minLength: 1, maxLength: 10 }).map((s) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, "a")),
	fc.constantFrom(...WIDE_SAMPLES),
	fc.constantFrom(...COMBINING_SAMPLES),
	fc.constantFrom(...SGR_SAMPLES),
	fc.constant(`${OSC8_OPEN}link${OSC8_CLOSE}`),
	fc.constant("   "),
);

const ansiTextArb = fc.array(styledFragmentArb, { minLength: 0, maxLength: 16 }).map((parts) => parts.join(""));

const hostileLineArb = fc
	.array(
		fc.oneof(
			styledFragmentArb,
			fc.constantFrom(...BAD_SEQUENCES),
			fc.constant(CURSOR_MARKER_SEQUENCE),
			fc.constant("\x1b]133;A\x07"),
		),
		{ minLength: 0, maxLength: 18 },
	)
	.map((parts) => parts.join(""));

function stripAllowedEscapes(text: string): string {
	const out: string[] = [];
	let i = 0;
	while (i < text.length) {
		const ansi = extractAnsiCode(text, i);
		if (ansi) {
			i += ansi.length;
			continue;
		}
		out.push(text[i]!);
		i++;
	}
	return out.join("");
}

function hasLoneSurrogate(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
			if (next < 0xdc00 || next > 0xdfff) return true;
			i++;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return true;
		}
	}
	return false;
}

describe("ANSI width, wrapping, slicing, and terminal line sanitization properties", () => {
	let savedAmbiguousMode = false;

	beforeEach(() => {
		savedAmbiguousMode = getAmbiguousWidthMode();
	});

	afterEach(() => {
		setAmbiguousWidthMode(savedAmbiguousMode);
	});

	it("enforces width bounds for truncateToWidth, fitToWidth, and strict sliceByColumn", () => {
		fc.assert(
			fc.property(
				ansiTextArb,
				fc.integer({ min: 1, max: 100 }),
				fc.integer({ min: 0, max: 40 }),
				fc.boolean(),
				(raw, width, startCol, ambiguousWide) => {
					setAmbiguousWidthMode(ambiguousWide);
					const clean = sanitizeTerminalLine(raw);

					const truncated = truncateToWidth(clean, width, "");
					expect(visibleWidth(truncated)).toBeLessThanOrEqual(width);

					const fitted = fitToWidth(clean, width);
					expect(visibleWidth(fitted)).toBeLessThanOrEqual(width);

					const padded = fitToWidth(clean, width, true);
					expect(visibleWidth(padded)).toBe(width);

					const sliced = sliceByColumn(clean, startCol, width, true);
					const sliceResult = sliceWithWidth(clean, startCol, width, true);
					expect(sliceResult.text).toBe(sliced);
					expect(sliceResult.width).toBe(visibleWidth(sliced));
					expect(sliceResult.width).toBeLessThanOrEqual(width);
					if (!hasLoneSurrogate(clean)) {
						expect(hasLoneSurrogate(sliced)).toBe(false);
					}
				},
			),
			{ numRuns: NUM_RUNS },
		);
	});

	it("wraps ANSI text within width bounds without dropping visible non-whitespace content", () => {
		fc.assert(
			fc.property(ansiTextArb, fc.integer({ min: 1, max: 80 }), (raw, width) => {
				const clean = sanitizeTerminalLine(raw);
				const lines = wrapTextWithAnsi(clean, width);
				expect(lines.length).toBeGreaterThanOrEqual(1);

				for (const line of lines) {
					expect(line).not.toMatch(/[\r\n]/);
					// A single indivisible wide grapheme has width 2 even when width === 1.
					expect(visibleWidth(line)).toBeLessThanOrEqual(Math.max(width, 2));
				}

				const inputNonWs = stripAllowedEscapes(clean).replace(/\s+/g, "");
				const wrappedNonWs = stripAllowedEscapes(lines.join("")).replace(/\s+/g, "");
				expect(wrappedNonWs).toBe(inputNonWs);
			}),
			{ numRuns: NUM_RUNS },
		);
	});

	it("strips disallowed controls/escapes idempotently while gating CURSOR_MARKER_SEQUENCE", () => {
		fc.assert(
			fc.property(hostileLineArb, fc.boolean(), (raw, preserveCursorMarker) => {
				const opts = { preserveCursorMarker };
				const once = sanitizeTerminalLine(raw, opts);
				const twice = sanitizeTerminalLine(once, opts);
				expect(twice).toBe(once);

				expect(once).not.toMatch(/[\r\n\v\f\u0085\u2028\u2029]/);
				if (!preserveCursorMarker) {
					expect(once).not.toContain(CURSOR_MARKER_SEQUENCE);
				}

				const plainRemainder = stripAllowedEscapes(once);
				expect(plainRemainder).not.toMatch(/[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029]/);
			}),
			{ numRuns: NUM_RUNS },
		);
	});

	it("wraps long tokens with thousands of semicolon-free SGR codes linearly and preserves color continuity", () => {
		const token = "\x1b[31ma\x1b[39mb".repeat(2500);
		const start = performance.now();
		const wrapped = wrapTextWithAnsi(token, 20);
		const elapsedMs = performance.now() - start;

		expect(elapsedMs).toBeLessThan(500);
		expect(wrapped.length).toBeGreaterThan(100);
		for (const row of wrapped) {
			expect(visibleWidth(row)).toBeLessThanOrEqual(20);
		}
		expect(wrapped.map(stripAllowedEscapes).join("")).toBe("ab".repeat(2500));
		// Broken mid-span inside "\x1b[31mac" -> next line reopens active \x1b[31m before "c"
		const oddWrap = wrapTextWithAnsi("\x1b[31mac\x1b[39mb".repeat(10), 4);
		expect(oddWrap[1]?.startsWith("\x1b[31m")).toBe(true);
	});
});

it("carries ANSI state once through literal breaks and soft wraps inside a Unicode word", () => {
	const prefix = `\x1b[4m${OSC8_OPEN}`;
	const close = `\x1b[24m${OSC8_CLOSE}`;
	const text = `${prefix}x\ne\u0301界👨‍👩‍👧‍👦${close}\nplain`;
	expect(wrapTextWithAnsi(text, 2)).toEqual([
		`${prefix}x`,
		`${prefix}e\u0301${close}`,
		`${prefix}界${close}`,
		`${prefix}👨‍👩‍👧‍👦${close}`,
		"pl",
		"ai",
		"n",
	]);
});
