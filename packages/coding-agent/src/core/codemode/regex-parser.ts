/**
 * Bounded regular-expression AST parser and static linearity analyzer preventing catastrophic backtracking in CodeMode.
 */

import { CodeModeLimitError, CodeModeSecurityError, CodeModeSyntaxError } from "./limits.ts";

export const MAX_REGEX_PATTERN = 1024;
export const MAX_REGEX_GROUPS = 64;
export const MAX_NFA_STATES = 1024;

export type ShorthandKind = "d" | "D" | "w" | "W" | "s" | "S";
export type AnchorKind = "start" | "end" | "word" | "nonword";

export type RegexNode =
	| { readonly kind: "empty" }
	| { readonly kind: "literal"; readonly codePoint: number }
	| { readonly kind: "dot" }
	| { readonly kind: "anchor"; readonly anchor: AnchorKind }
	| {
			readonly kind: "charClass";
			readonly negated: boolean;
			readonly ranges: readonly (readonly [number, number])[];
			readonly shorthands: readonly ShorthandKind[];
	  }
	| {
			readonly kind: "group";
			readonly captureIndex: number | null;
			readonly name?: string;
			readonly child: RegexNode;
	  }
	| {
			readonly kind: "lookaround";
			readonly direction: "ahead" | "behind";
			readonly positive: boolean;
			readonly child: RegexNode;
	  }
	| { readonly kind: "seq"; readonly parts: readonly RegexNode[] }
	| { readonly kind: "alt"; readonly branches: readonly RegexNode[] }
	| {
			readonly kind: "repeat";
			readonly child: RegexNode;
			readonly min: number;
			readonly max: number | null;
			readonly greedy: boolean;
	  };

export interface ParsedRegExp {
	readonly ast: RegexNode;
	readonly flags: string;
	readonly captureCount: number;
	readonly groupNames: Readonly<Record<string, number>>;
	readonly hasLookaround: boolean;
	readonly unitCount: number;
}

const VALID_FLAGS_RE = /^[gimsuy]*$/;

export function parseRegExp(pattern: string, flags: string): ParsedRegExp {
	if (pattern.length > MAX_REGEX_PATTERN) {
		throw new CodeModeLimitError("RegExp pattern limit exceeded");
	}
	if (!VALID_FLAGS_RE.test(flags) || new Set(flags).size !== flags.length) {
		throw new CodeModeSyntaxError("Unsupported or duplicate RegExp flags");
	}

	const unicode = flags.includes("u");
	let pos = 0;
	let captureCount = 0;
	const groupNames: Record<string, number> = Object.create(null);
	let hasLookaround = false;

	const nodeUnits = (node: RegexNode): number => {
		switch (node.kind) {
			case "empty":
				return 0;
			case "anchor":
			case "literal":
			case "dot":
			case "charClass":
				return 1;
			case "group":
				return 2 + nodeUnits(node.child);
			case "lookaround":
				return 1 + nodeUnits(node.child);
			case "seq":
				return node.parts.reduce((sum, part) => sum + nodeUnits(part), 0);
			case "alt":
				return (
					Math.max(0, node.branches.length - 1) * 2 +
					node.branches.reduce((sum, branch) => sum + nodeUnits(branch), 0)
				);
			case "repeat": {
				const child = Math.max(1, nodeUnits(node.child));
				const copies = node.max !== null ? Math.max(1, node.max) : Math.max(1, node.min) + 1;
				return child * copies + 3;
			}
		}
	};

	const assertComplexity = (units: number): void => {
		if (units > MAX_NFA_STATES) {
			throw new CodeModeLimitError("RegExp complexity limit exceeded");
		}
	};

	const readCodePoint = (): number => {
		if (unicode) {
			const cp = pattern.codePointAt(pos)!;
			pos += cp > 0xffff ? 2 : 1;
			return cp;
		}
		return pattern.charCodeAt(pos++);
	};

	const readHex = (digits: number): number => {
		if (pos + digits > pattern.length) {
			throw new CodeModeSyntaxError("Incomplete RegExp hex escape");
		}
		const slice = pattern.slice(pos, pos + digits);
		if (!/^[0-9a-fA-F]+$/.test(slice)) {
			throw new CodeModeSyntaxError(`Invalid RegExp hex escape '\\${slice}'`);
		}
		pos += digits;
		return Number.parseInt(slice, 16);
	};

	const readBracedHex = (): number => {
		const close = pattern.indexOf("}", pos);
		if (close === -1) throw new CodeModeSyntaxError("Unterminated RegExp Unicode escape");
		const slice = pattern.slice(pos, close);
		if (!/^[0-9a-fA-F]+$/.test(slice)) {
			throw new CodeModeSyntaxError("Invalid RegExp Unicode escape");
		}
		const value = Number.parseInt(slice, 16);
		if (value > 0x10ffff) throw new CodeModeSyntaxError("Unicode code point out of range");
		pos = close + 1;
		return value;
	};

	const parseClassEscape = (): { shorthand?: ShorthandKind; codePoint?: number } => {
		if (pos >= pattern.length) throw new CodeModeSyntaxError("Trailing backslash in RegExp");
		const esc = pattern[pos++];
		switch (esc) {
			case "d":
			case "D":
			case "w":
			case "W":
			case "s":
			case "S":
				return { shorthand: esc };
			case "n":
				return { codePoint: 0x0a };
			case "r":
				return { codePoint: 0x0d };
			case "t":
				return { codePoint: 0x09 };
			case "f":
				return { codePoint: 0x0c };
			case "v":
				return { codePoint: 0x0b };
			case "b":
				return { codePoint: 0x08 };
			case "0":
				if (pos < pattern.length && /[0-9]/.test(pattern[pos]!)) {
					throw new CodeModeSecurityError("Unsupported octal escape in RegExp character class");
				}
				return { codePoint: 0 };
			case "x":
				return { codePoint: readHex(2) };
			case "u":
				if (unicode && pattern[pos] === "{") {
					pos++;
					return { codePoint: readBracedHex() };
				}
				return { codePoint: readHex(4) };
			case "c": {
				const ctrl = pattern[pos++];
				if (!ctrl || !/[A-Za-z]/.test(ctrl)) throw new CodeModeSyntaxError("Invalid RegExp control escape");
				return { codePoint: ctrl.charCodeAt(0) % 32 };
			}
			case "p":
			case "P":
				throw new CodeModeSecurityError("Unicode property escapes are not supported in Code Mode RegExp");
			default:
				if (/[1-9k]/.test(esc)) {
					throw new CodeModeSecurityError("Unsupported RegExp escape in character class");
				}
				pos--;
				return { codePoint: readCodePoint() };
		}
	};

	const parseCharClass = (): RegexNode => {
		pos++; // skip '['
		let negated = false;
		if (pattern[pos] === "^") {
			negated = true;
			pos++;
		}
		const ranges: [number, number][] = [];
		const shorthands: ShorthandKind[] = [];
		let closed = false;
		while (pos < pattern.length) {
			const ch = pattern[pos];
			if (ch === "]") {
				pos++;
				closed = true;
				break;
			}
			const startAtom =
				ch === "\\"
					? (() => {
							pos++;
							return parseClassEscape();
						})()
					: { codePoint: readCodePoint() };
			if (pattern[pos] === "-" && pos + 1 < pattern.length && pattern[pos + 1] !== "]") {
				if (startAtom.shorthand !== undefined) {
					throw new CodeModeSyntaxError("Character class shorthand cannot be a range endpoint");
				}
				pos++; // skip '-'
				const endAtom =
					pattern[pos] === "\\"
						? (() => {
								pos++;
								return parseClassEscape();
							})()
						: { codePoint: readCodePoint() };
				if (endAtom.shorthand !== undefined) {
					throw new CodeModeSyntaxError("Character class shorthand cannot be a range endpoint");
				}
				if (startAtom.codePoint! > endAtom.codePoint!) {
					throw new CodeModeSyntaxError("Range out of order in character class");
				}
				ranges.push([startAtom.codePoint!, endAtom.codePoint!]);
			} else if (startAtom.shorthand) {
				shorthands.push(startAtom.shorthand);
			} else {
				ranges.push([startAtom.codePoint!, startAtom.codePoint!]);
			}
		}
		if (!closed) throw new CodeModeSyntaxError("Unterminated character class");
		return { kind: "charClass", negated, ranges, shorthands };
	};

	const parseGroupName = (): string => {
		const end = pattern.indexOf(">", pos);
		if (end === -1 || end === pos) throw new CodeModeSyntaxError("Invalid named capturing group");
		const name = pattern.slice(pos, end);
		if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) {
			throw new CodeModeSyntaxError(`Invalid RegExp group name '${name}'`);
		}
		pos = end + 1;
		return name;
	};

	const containsRepeat = (node: RegexNode): boolean => {
		switch (node.kind) {
			case "repeat":
				return true;
			case "group":
			case "lookaround":
				return containsRepeat(node.child);
			case "seq":
				return node.parts.some(containsRepeat);
			case "alt":
				return node.branches.some(containsRepeat);
			default:
				return false;
		}
	};

	const parseAtom = (): RegexNode => {
		const ch = pattern[pos];
		if (ch === undefined || ch === "|" || ch === ")") {
			return { kind: "empty" };
		}
		if (ch === "^") {
			pos++;
			return { kind: "anchor", anchor: "start" };
		}
		if (ch === "$") {
			pos++;
			return { kind: "anchor", anchor: "end" };
		}
		if (ch === ".") {
			pos++;
			return { kind: "dot" };
		}
		if (ch === "[") {
			return parseCharClass();
		}
		if (ch === "(") {
			pos++;
			if (pattern[pos] === "?") {
				pos++;
				const mod = pattern[pos];
				if (mod === ":") {
					pos++;
					const child = parseAlternation();
					if (pattern[pos] !== ")") throw new CodeModeSyntaxError("Unterminated group");
					pos++;
					return { kind: "group", captureIndex: null, child };
				}
				if (mod === "=" || mod === "!") {
					pos++;
					const child = parseAlternation();
					if (pattern[pos] !== ")") throw new CodeModeSyntaxError("Unterminated lookahead");
					pos++;
					if (containsRepeat(child)) {
						throw new CodeModeSecurityError("Quantified lookarounds are not supported in Code Mode RegExp");
					}
					hasLookaround = true;
					return { kind: "lookaround", direction: "ahead", positive: mod === "=", child };
				}
				if (mod === "<") {
					pos++;
					const next = pattern[pos];
					if (next === "=" || next === "!") {
						pos++;
						const child = parseAlternation();
						if (pattern[pos] !== ")") throw new CodeModeSyntaxError("Unterminated lookbehind");
						pos++;
						if (containsRepeat(child)) {
							throw new CodeModeSecurityError("Quantified lookarounds are not supported in Code Mode RegExp");
						}
						hasLookaround = true;
						return { kind: "lookaround", direction: "behind", positive: next === "=", child };
					}
					const name = parseGroupName();
					if (captureCount >= MAX_REGEX_GROUPS) {
						throw new CodeModeLimitError("RegExp group limit exceeded");
					}
					if (name in groupNames) {
						throw new CodeModeSyntaxError(`Duplicate RegExp capture group name '${name}'`);
					}
					const index = ++captureCount;
					groupNames[name] = index;
					const child = parseAlternation();
					if (pattern[pos] !== ")") throw new CodeModeSyntaxError("Unterminated named group");
					pos++;
					return { kind: "group", captureIndex: index, name, child };
				}
				throw new CodeModeSyntaxError("Unsupported RegExp group syntax");
			}
			if (captureCount >= MAX_REGEX_GROUPS) {
				throw new CodeModeLimitError("RegExp group limit exceeded");
			}
			const index = ++captureCount;
			const child = parseAlternation();
			if (pattern[pos] !== ")") throw new CodeModeSyntaxError("Unterminated group");
			pos++;
			return { kind: "group", captureIndex: index, child };
		}
		if (ch === "*" || ch === "+" || ch === "?") {
			throw new CodeModeSyntaxError("Nothing to repeat in RegExp");
		}
		if (ch === "{") {
			const maybe = /^\{\d+(?:,\d*)?\}/.exec(pattern.slice(pos));
			if (maybe) throw new CodeModeSyntaxError("Nothing to repeat in RegExp");
			pos++;
			return { kind: "literal", codePoint: 0x7b };
		}
		if (ch === "\\") {
			pos++;
			if (pos >= pattern.length) throw new CodeModeSyntaxError("Trailing backslash in RegExp");
			const esc = pattern[pos++];
			if (esc === "b") return { kind: "anchor", anchor: "word" };
			if (esc === "B") return { kind: "anchor", anchor: "nonword" };
			if (esc === "k") {
				throw new CodeModeSecurityError("Named backreferences are not supported in Code Mode RegExp");
			}
			if (/[1-9]/.test(esc)) {
				throw new CodeModeSecurityError("Backreferences are not supported in Code Mode RegExp");
			}
			if (esc === "p" || esc === "P") {
				throw new CodeModeSecurityError("Unicode property escapes are not supported in Code Mode RegExp");
			}
			pos--;
			const parsed = parseClassEscape();
			if (parsed.shorthand) {
				return { kind: "charClass", negated: false, ranges: [], shorthands: [parsed.shorthand] };
			}
			return { kind: "literal", codePoint: parsed.codePoint! };
		}
		return { kind: "literal", codePoint: readCodePoint() };
	};

	const parseQuantifierSuffix = (atom: RegexNode): RegexNode => {
		let min: number;
		let max: number | null;
		const ch = pattern[pos];
		if (ch === "*") {
			pos++;
			min = 0;
			max = null;
		} else if (ch === "+") {
			pos++;
			min = 1;
			max = null;
		} else if (ch === "?") {
			pos++;
			min = 0;
			max = 1;
		} else if (ch === "{") {
			const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(pos));
			if (!match) return atom;
			pos += match[0].length;
			min = Number(match[1]);
			max = match[2] === undefined ? min : match[2] === "" ? null : Number(match[2]);
			if (max !== null && max < min) {
				throw new CodeModeSyntaxError("RegExp quantifier numbers out of order");
			}
		} else {
			return atom;
		}
		if (atom.kind === "anchor" || atom.kind === "lookaround" || atom.kind === "empty") {
			throw new CodeModeSecurityError("Quantified assertions are not supported in Code Mode RegExp");
		}
		let greedy = true;
		if (pattern[pos] === "?") {
			greedy = false;
			pos++;
		}
		const repeated: RegexNode = { kind: "repeat", child: atom, min, max, greedy };
		assertComplexity(nodeUnits(repeated));
		return repeated;
	};

	const parseSequence = (): RegexNode => {
		const parts: RegexNode[] = [];
		while (pos < pattern.length && pattern[pos] !== "|" && pattern[pos] !== ")") {
			const atom = parseAtom();
			const node = parseQuantifierSuffix(atom);
			if (node.kind !== "empty") parts.push(node);
		}
		if (parts.length === 0) return { kind: "empty" };
		if (parts.length === 1) return parts[0]!;
		return { kind: "seq", parts };
	};

	const parseAlternation = (): RegexNode => {
		const branches: RegexNode[] = [parseSequence()];
		while (pattern[pos] === "|") {
			pos++;
			branches.push(parseSequence());
		}
		if (branches.length === 1) return branches[0]!;
		return { kind: "alt", branches };
	};

	const ast = parseAlternation();
	if (pos !== pattern.length) {
		throw new CodeModeSyntaxError("Unmatched closing parenthesis in RegExp");
	}
	const unitCount = nodeUnits(ast);
	assertComplexity(unitCount);

	return {
		ast,
		flags,
		captureCount,
		groupNames,
		hasLookaround,
		unitCount,
	};
}

/**
 * Sound conservative linearity proof for V8 native fast-path:
 * - No nested quantifiers anywhere
 * - Unbounded/counted repetitions (`max === null || max > 1`) wrap only a single char-consuming atom (no `alt`, multi-char `seq`, `dot`, or `lookaround`), AND
 * - Any sequence continuation after an unbounded repeat must start with an ASCII character class/literal strictly disjoint from the repeated atom (or end anchors only).
 * Any pattern returning `false` routes safely to the linear-time PikeVM instead of failing.
 */
export function isProvablyLinearAst(parsed: ParsedRegExp): boolean {
	const ignoreCase = parsed.flags.includes("i");

	type AsciiMask = { known: boolean; bits: Uint32Array };
	const fullMask = (): AsciiMask => ({ known: false, bits: new Uint32Array(4) });
	const emptyMask = (): AsciiMask => ({ known: true, bits: new Uint32Array(4) });
	const setBit = (bits: Uint32Array, cp: number) => {
		if (cp >= 0 && cp < 128) bits[cp >>> 5] |= 1 << (cp & 31);
	};
	const addCodePoint = (mask: AsciiMask, cp: number): boolean => {
		if (cp >= 128) return false;
		setBit(mask.bits, cp);
		if (ignoreCase) {
			if (cp >= 65 && cp <= 90) setBit(mask.bits, cp + 32);
			else if (cp >= 97 && cp <= 122) setBit(mask.bits, cp - 32);
		}
		return true;
	};
	const mergeMasks = (a: AsciiMask, b: AsciiMask): AsciiMask => {
		if (!a.known || !b.known) return fullMask();
		const bits = new Uint32Array(4);
		for (let i = 0; i < 4; i++) bits[i] = a.bits[i]! | b.bits[i]!;
		return { known: true, bits };
	};
	const masksDisjoint = (a: AsciiMask, b: AsciiMask): boolean => {
		if (!a.known || !b.known) return false;
		for (let i = 0; i < 4; i++) {
			if ((a.bits[i]! & b.bits[i]!) !== 0) return false;
		}
		return true;
	};

	const atomAsciiMask = (node: RegexNode): AsciiMask => {
		if (node.kind === "literal") {
			const mask = emptyMask();
			return addCodePoint(mask, node.codePoint) ? mask : fullMask();
		}
		if (node.kind === "charClass") {
			if (node.negated) return fullMask();
			const mask = emptyMask();
			for (const sh of node.shorthands) {
				if (sh === "d") {
					for (let c = 48; c <= 57; c++) setBit(mask.bits, c);
				} else if (sh === "w") {
					for (let c = 48; c <= 57; c++) setBit(mask.bits, c);
					for (let c = 65; c <= 90; c++) setBit(mask.bits, c);
					for (let c = 97; c <= 122; c++) setBit(mask.bits, c);
					setBit(mask.bits, 95);
				} else if (sh === "s") {
					for (const c of [9, 10, 11, 12, 13, 32]) setBit(mask.bits, c);
				} else {
					return fullMask();
				}
			}
			for (const [lo, hi] of node.ranges) {
				if (hi >= 128) return fullMask();
				for (let c = lo; c <= hi; c++) addCodePoint(mask, c);
			}
			return mask;
		}
		if (node.kind === "group") {
			return node.child.kind === "literal" || node.child.kind === "charClass"
				? atomAsciiMask(node.child)
				: fullMask();
		}
		return fullMask();
	};

	const firstChars = (node: RegexNode): { nullable: boolean; mask: AsciiMask } => {
		switch (node.kind) {
			case "empty":
			case "anchor":
			case "lookaround":
				return { nullable: true, mask: emptyMask() };
			case "literal":
			case "charClass":
				return { nullable: false, mask: atomAsciiMask(node) };
			case "dot":
				return { nullable: false, mask: fullMask() };
			case "group":
				return firstChars(node.child);
			case "alt": {
				let nullable = false;
				let mask = emptyMask();
				for (const b of node.branches) {
					const sub = firstChars(b);
					if (sub.nullable) nullable = true;
					mask = mergeMasks(mask, sub.mask);
				}
				return { nullable, mask };
			}
			case "seq": {
				let nullable = true;
				let mask = emptyMask();
				for (const part of node.parts) {
					const sub = firstChars(part);
					mask = mergeMasks(mask, sub.mask);
					if (!sub.nullable) {
						nullable = false;
						break;
					}
				}
				return { nullable, mask };
			}
			case "repeat": {
				const sub = firstChars(node.child);
				return { nullable: node.min === 0 || sub.nullable, mask: sub.mask };
			}
		}
	};

	const unwrapSingleCharAtom = (node: RegexNode): RegexNode | undefined => {
		if (node.kind === "literal" || node.kind === "charClass") return node;
		if (node.kind === "group") return unwrapSingleCharAtom(node.child);
		return undefined;
	};

	const startsWithUnmultilineAnchor = (node: RegexNode): boolean => {
		if (parsed.flags.includes("m")) return false;
		if (node.kind === "anchor") return node.anchor === "start";
		if (node.kind === "group") return startsWithUnmultilineAnchor(node.child);
		if (node.kind === "seq" && node.parts.length > 0) return startsWithUnmultilineAnchor(node.parts[0]!);
		return false;
	};
	const anchoredStart = startsWithUnmultilineAnchor(parsed.ast);

	const checkNode = (
		node: RegexNode,
		inRepeat: boolean,
		followMask: AsciiMask,
		followOnlyEnd: boolean,
		atStart: boolean,
	): boolean => {
		switch (node.kind) {
			case "empty":
			case "literal":
			case "dot":
			case "anchor":
			case "charClass":
				return true;
			case "lookaround":
				return !inRepeat && checkNode(node.child, false, emptyMask(), false, false);
			case "group":
				return checkNode(node.child, inRepeat, followMask, followOnlyEnd, atStart);
			case "alt":
				// Route all alternations to linear-time PikeVM so chained/ambiguous alternatives never enter V8.
				return false;
			case "repeat": {
				if (inRepeat) return false;
				const multi = node.max === null || node.max > 1;
				if (!multi) {
					// `?` over a simple non-overlapping atom cannot branch exponentially when disjoint.
					const fc = firstChars(node.child);
					if (!checkNode(node.child, true, emptyMask(), false, atStart)) return false;
					return followOnlyEnd || masksDisjoint(fc.mask, followMask);
				}
				const atom = unwrapSingleCharAtom(node.child);
				if (!atom) return false;
				const mask = atomAsciiMask(atom);
				// Variable-length repeats in unanchored searches only stay strictly linear in V8 when anchored at `^`
				// (without `m`) or when the repeat sits standalone at the start with no suffix to force quadratic restarts.
				if (!anchoredStart && !(atStart && followOnlyEnd)) return false;
				return followOnlyEnd || masksDisjoint(mask, followMask);
			}
			case "seq": {
				let sawNonAnchor = false;
				for (let i = 0; i < node.parts.length; i++) {
					let nextMask = followMask;
					let nextEnd = followOnlyEnd;
					let nullableTail = true;
					let combined = emptyMask();
					for (let j = i + 1; j < node.parts.length; j++) {
						const part = node.parts[j]!;
						if (part.kind !== "anchor") nextEnd = false;
						const fc = firstChars(part);
						combined = mergeMasks(combined, fc.mask);
						if (!fc.nullable) {
							nullableTail = false;
							break;
						}
					}
					if (!nullableTail) {
						nextMask = combined;
						nextEnd = false;
					} else if (followOnlyEnd && i + 1 < node.parts.length) {
						nextMask = combined;
					} else {
						nextMask = mergeMasks(combined, followMask);
						nextEnd = nextEnd && followOnlyEnd;
					}
					const part = node.parts[i]!;
					if (!checkNode(part, inRepeat, nextMask, nextEnd, atStart && !sawNonAnchor)) return false;
					if (part.kind !== "anchor") sawNonAnchor = true;
				}
				return true;
			}
		}
	};

	const atRootEnd = true;
	return checkNode(parsed.ast, false, emptyMask(), atRootEnd, true);
}
