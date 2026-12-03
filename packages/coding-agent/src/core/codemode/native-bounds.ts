/** Bounds string, array, and regular-expression work using static linearity analysis and a linear-time PikeVM fallback. */

import type { BuiltinsBudget } from "./builtins-methods.ts";
import { utf8ByteLength } from "./lexer.ts";
import { CodeModeLimitError, CodeModeRuntimeError, CodeModeSecurityError, CodeModeSyntaxError } from "./limits.ts";
import { isProvablyLinearAst, parseRegExp } from "./regex-parser.ts";
import { type CompiledPikeProgram, compilePikeProgram, execPikeVM, type SafeRegExpMatch } from "./regex-vm.ts";
import { scriptScalar } from "./tool-result-value.ts";

export type BoundedRegExpMatch = RegExpExecArray | SafeRegExpMatch;

const MAX_REGEX_INPUT = 512 * 1024;

type CompiledSafeRegExp =
	| { readonly mode: "native" }
	| { readonly mode: "pikevm"; readonly program: CompiledPikeProgram };

const compiledRegExps = new WeakMap<RegExp, CompiledSafeRegExp>();

function chargeLinearRegExp(patternLength: number, inputLength: number, budget: BuiltinsBudget): void {
	const prefixWork = (Math.min(inputLength, 64) + 1) * Math.min(patternLength + 1, 8);
	const tailWork = Math.ceil(Math.max(0, inputLength - 64) / 8);
	budget.trackWork(prefixWork + tailWork);
}

function advanceIndex(input: string, index: number, unicode: boolean): number {
	if (!unicode || index + 1 >= input.length) return index + 1;
	const code = input.codePointAt(index)!;
	return index + (code > 0xffff ? 2 : 1);
}

/**
 * Compile and register a RegExp validated against CodeMode limits and backtracking hazards.
 * Provably linear patterns use V8 native execution; potentially ambiguous patterns compile to PikeVM.
 */
export function safeRegExp(pattern: string, flags: string): RegExp {
	const parsed = parseRegExp(pattern, flags);
	const linear = isProvablyLinearAst(parsed);
	if (!linear && parsed.hasLookaround) {
		throw new CodeModeSecurityError(
			"Lookarounds cannot be combined with backtracking repetition in Code Mode RegExp",
		);
	}
	let rx: RegExp;
	try {
		rx = new RegExp(pattern, flags);
	} catch (err) {
		throw new CodeModeSyntaxError(err instanceof Error ? err.message : "Invalid RegExp");
	}
	compiledRegExps.set(rx, linear ? { mode: "native" } : { mode: "pikevm", program: compilePikeProgram(parsed) });
	return rx;
}

function getCompiledRegExp(rx: RegExp): CompiledSafeRegExp {
	const compiled = compiledRegExps.get(rx);
	if (!compiled) throw new CodeModeSecurityError("Unvalidated RegExp");
	return compiled;
}

function assertRegExpInputLimit(input: string): void {
	if (input.length > MAX_REGEX_INPUT) throw new CodeModeLimitError("RegExp input limit exceeded");
}

function runCompiledOnce(
	rx: RegExp,
	compiled: CompiledSafeRegExp,
	input: string,
	startIndex: number,
	budget: BuiltinsBudget,
): BoundedRegExpMatch | null {
	if (compiled.mode === "native") {
		chargeLinearRegExp(rx.source.length, input.length, budget);
		rx.lastIndex = startIndex;
		return rx.exec(input);
	}
	return execPikeVM(compiled.program, input, startIndex, budget);
}

export function chargeRegExp(rx: RegExp, input: string, budget: BuiltinsBudget): void {
	getCompiledRegExp(rx);
	assertRegExpInputLimit(input);
	chargeLinearRegExp(rx.source.length, input.length, budget);
}

/** Bounded RegExp.prototype.exec implementation honoring lastIndex, flags, captures, and linear work budgets. */
export function execSafeRegExp(rx: RegExp, input: string, budget: BuiltinsBudget): BoundedRegExpMatch | null {
	const compiled = getCompiledRegExp(rx);
	assertRegExpInputLimit(input);
	const stateful = rx.global || rx.sticky;
	const rawLast = stateful ? Math.trunc(Number(rx.lastIndex) || 0) : 0;
	const startIndex = rawLast > 0 ? rawLast : 0;
	if (stateful && startIndex > input.length) {
		rx.lastIndex = 0;
		return null;
	}
	const match = runCompiledOnce(rx, compiled, input, startIndex, budget);
	const matchText = match?.[0] ?? "";
	if (stateful) {
		rx.lastIndex = match ? match.index + matchText.length : 0;
	}
	return match;
}

/** Bounded RegExp.prototype.test implementation using linear execution semantics. */
export function testSafeRegExp(rx: RegExp, input: string, budget: BuiltinsBudget): boolean {
	return execSafeRegExp(rx, input, budget) !== null;
}

function coerceSearchRegExp(arg: unknown, budget: BuiltinsBudget, forceGlobal = false): RegExp {
	if (arg instanceof RegExp) return arg;
	return safeRegExp(arg === undefined ? "" : scriptString(arg, budget), forceGlobal ? "g" : "");
}

export function searchSafeString(str: string, arg: unknown, budget: BuiltinsBudget): number {
	const rx = coerceSearchRegExp(arg, budget, false);
	const compiled = getCompiledRegExp(rx);
	assertRegExpInputLimit(str);
	const savedLastIndex = rx.lastIndex;
	try {
		const match = runCompiledOnce(rx, compiled, str, 0, budget);
		return match ? match.index : -1;
	} finally {
		rx.lastIndex = savedLastIndex;
	}
}

export function matchSafeString(
	str: string,
	arg: unknown,
	budget: BuiltinsBudget,
): BoundedRegExpMatch | string[] | null {
	const rx = coerceSearchRegExp(arg, budget, false);
	if (!rx.global) {
		return execSafeRegExp(rx, str, budget);
	}
	const compiled = getCompiledRegExp(rx);
	assertRegExpInputLimit(str);
	rx.lastIndex = 0;
	if (compiled.mode === "native") {
		chargeLinearRegExp(rx.source.length, str.length, budget);
		const matches = str.match(rx);
		if (matches) budget.trackAlloc(matches.length + 1);
		rx.lastIndex = 0;
		return matches;
	}
	const out: string[] = [];
	let pos = 0;
	while (pos <= str.length) {
		const match = execPikeVM(compiled.program, str, pos, budget);
		if (!match) break;
		const matchText = match[0] ?? "";
		budget.trackAlloc(1);
		out.push(matchText);
		pos =
			matchText.length === 0
				? advanceIndex(str, match.index, compiled.program.unicode)
				: match.index + matchText.length;
	}
	rx.lastIndex = 0;
	return out.length > 0 ? out : null;
}

export function matchAllSafeString(
	str: string,
	arg: unknown,
	budget: BuiltinsBudget,
): IterableIterator<BoundedRegExpMatch> {
	if (arg instanceof RegExp && !arg.global) {
		throw new CodeModeRuntimeError("String.prototype.matchAll called with a non-global RegExp argument");
	}
	const rx = coerceSearchRegExp(arg, budget, true);
	const compiled = getCompiledRegExp(rx);
	assertRegExpInputLimit(str);
	const startPos = Math.max(0, Math.trunc(Number(rx.lastIndex) || 0));
	const source = rx.source;
	const flags = rx.flags;
	const unicode = rx.unicode;
	return (function* () {
		let pos = startPos;
		if (compiled.mode === "native") {
			chargeLinearRegExp(source.length, str.length, budget);
			const clone = new RegExp(source, flags);
			while (pos <= str.length) {
				clone.lastIndex = pos;
				const match = clone.exec(str);
				if (!match) break;
				budget.trackAlloc(match.length + 1);
				yield match;
				pos = match[0].length === 0 ? advanceIndex(str, match.index, unicode) : match.index + match[0].length;
			}
			return;
		}
		while (pos <= str.length) {
			const match = execPikeVM(compiled.program, str, pos, budget);
			if (!match) break;
			const matchText = match[0] ?? "";
			budget.trackAlloc(match.length + 1);
			yield match;
			pos =
				matchText.length === 0
					? advanceIndex(str, match.index, compiled.program.unicode)
					: match.index + matchText.length;
		}
	})();
}

export function splitSafeString(
	str: string,
	delimiter: unknown,
	limitArg: number | undefined,
	budget: BuiltinsBudget,
): string[] {
	const limit = limitArg === undefined ? Infinity : limitArg >>> 0;
	if (limit === 0) {
		budget.trackAlloc(1);
		return [];
	}
	if (!(delimiter instanceof RegExp)) {
		budget.trackWork(str.length + 1);
		const parts =
			delimiter === undefined
				? [str]
				: str.split(scriptString(delimiter, budget), Math.min(limit, budget.maxAllocations + 1));
		budget.trackAlloc(parts.length + 1);
		return parts;
	}
	const compiled = getCompiledRegExp(delimiter);
	assertRegExpInputLimit(str);
	if (compiled.mode === "native") {
		chargeLinearRegExp(delimiter.source.length, str.length, budget);
		const parts = str.split(delimiter, Math.min(limit, budget.maxAllocations + 1));
		budget.trackAlloc(parts.length + 1);
		return parts;
	}
	const program = compiled.program;
	const maxItems = Math.min(limit, budget.maxAllocations);
	const out: string[] = [];
	const pushPart = (value: string | undefined): boolean => {
		budget.trackAlloc(1);
		out.push(value as string);
		return out.length >= maxItems;
	};
	if (str.length === 0) {
		const match = execPikeVM(program, str, 0, budget);
		if (!match) pushPart("");
		return out;
	}
	let lastEnd = 0;
	let searchPos = 0;
	while (searchPos < str.length) {
		const match = execPikeVM(program, str, searchPos, budget);
		if (!match) {
			if (program.sticky) {
				searchPos = advanceIndex(str, searchPos, program.unicode);
				continue;
			}
			break;
		}
		const matchText = match[0] ?? "";
		const matchStart = match.index;
		const matchEnd = matchStart + matchText.length;
		if (matchStart === str.length) break;
		if (matchEnd === lastEnd && matchText.length === 0) {
			searchPos = advanceIndex(str, searchPos, program.unicode);
			continue;
		}
		if (pushPart(str.slice(lastEnd, matchStart))) return out;
		for (let i = 1; i < match.length; i++) {
			if (pushPart(match[i])) return out;
		}
		lastEnd = matchEnd;
		searchPos = matchEnd;
	}
	pushPart(str.slice(lastEnd));
	return out;
}

function appendExpandedTemplate(
	out: BoundedText,
	template: string,
	matched: string,
	str: string,
	offset: number,
	captures: readonly (string | undefined)[],
	groups: Readonly<Record<string, string | undefined>> | undefined,
): void {
	let last = 0;
	let allowNamed = groups !== undefined;
	for (let i = 0; i < template.length; i++) {
		if (template.charCodeAt(i) !== 0x24 /* '$' */ || i + 1 >= template.length) continue;
		const next = template[i + 1]!;
		if (next === "$" || next === "&" || next === "`" || next === "'") {
			out.append(template.slice(last, i));
			out.append(
				next === "$"
					? "$"
					: next === "&"
						? matched
						: next === "`"
							? str.slice(0, offset)
							: str.slice(offset + matched.length),
			);
			i++;
			last = i + 1;
			continue;
		}
		if (next >= "0" && next <= "9" && captures.length > 0) {
			const two = i + 2 < template.length ? template.slice(i + 1, i + 3) : "";
			const twoIdx = /^[0-9]{2}$/.test(two) ? Number(two) : 0;
			const oneIdx = Number(next);
			if (twoIdx >= 1 && twoIdx <= captures.length) {
				out.append(template.slice(last, i));
				out.append(captures[twoIdx - 1] ?? "");
				i += 2;
				last = i + 1;
			} else if (oneIdx >= 1 && oneIdx <= captures.length) {
				out.append(template.slice(last, i));
				out.append(captures[oneIdx - 1] ?? "");
				i += 1;
				last = i + 1;
			}
			continue;
		}
		if (next === "<" && allowNamed && groups !== undefined) {
			const close = template.indexOf(">", i + 2);
			if (close === -1) {
				allowNamed = false;
				continue;
			}
			const name = template.slice(i + 2, close);
			out.append(template.slice(last, i));
			out.append(Object.hasOwn(groups, name) ? (groups[name] ?? "") : "");
			i = close;
			last = close + 1;
		}
	}
	if (last === 0) out.append(template);
	else out.append(template.slice(last));
}

/** Bounded String.prototype.replace / replaceAll supporting both string and RegExp needles with full capture templates. */
export function replaceSafeString(
	str: string,
	searchArg: unknown,
	replacer: unknown,
	all: boolean,
	budget: BuiltinsBudget,
	invokeReplacer?: (args: readonly unknown[]) => unknown,
): string {
	if (all && searchArg instanceof RegExp && !searchArg.global) {
		throw new CodeModeRuntimeError("String.prototype.replaceAll called with a non-global RegExp argument");
	}
	const out = new BoundedText(budget.maxStringBytes);

	const emitReplacement = (
		match: string,
		captures: readonly (string | undefined)[],
		offset: number,
		groups: Readonly<Record<string, string | undefined>> | undefined,
	): void => {
		if (invokeReplacer) {
			const cbArgs: unknown[] = [match, ...captures, offset, str];
			if (groups !== undefined) cbArgs.push(groups);
			out.append(scriptString(invokeReplacer(cbArgs), budget));
		} else {
			const template = scriptString(replacer, budget);
			budget.trackWork(template.length + 1);
			appendExpandedTemplate(out, template, match, str, offset, captures, groups);
		}
	};

	if (!(searchArg instanceof RegExp)) {
		const needle = scriptString(searchArg, budget);
		budget.trackWork(str.length + 1);
		if (needle.length === 0) {
			if (!all) {
				emitReplacement("", [], 0, undefined);
				out.append(str);
				return out.finish();
			}
			for (let i = 0; i <= str.length; i++) {
				emitReplacement("", [], i, undefined);
				if (i < str.length) out.append(str[i]!);
			}
			return out.finish();
		}
		let from = 0;
		while (from <= str.length) {
			const idx = str.indexOf(needle, from);
			if (idx === -1) break;
			out.append(str.slice(from, idx));
			emitReplacement(needle, [], idx, undefined);
			from = idx + needle.length;
			if (!all) break;
		}
		out.append(str.slice(from));
		return out.finish();
	}

	const compiled = getCompiledRegExp(searchArg);
	assertRegExpInputLimit(str);
	const globalReplace = all || searchArg.global;
	let from = 0;
	let searchPos = 0;
	const unicode = searchArg.unicode;

	if (!globalReplace) {
		const match = execSafeRegExp(searchArg, str, budget);
		if (match) {
			const matched = match[0] ?? "";
			out.append(str.slice(0, match.index));
			emitReplacement(matched, match.slice(1), match.index, match.groups);
			from = match.index + matched.length;
		}
		out.append(str.slice(from));
		return out.finish();
	}

	if (searchArg.global) searchArg.lastIndex = 0;

	const emitMatches = (nextMatch: (pos: number) => BoundedRegExpMatch | null): void => {
		while (searchPos <= str.length) {
			const match = nextMatch(searchPos);
			if (!match) break;
			const matched = match[0] ?? "";
			out.append(str.slice(from, match.index));
			emitReplacement(matched, match.slice(1), match.index, match.groups);
			from = match.index + matched.length;
			searchPos = matched.length === 0 ? advanceIndex(str, match.index, unicode) : from;
		}
	};

	if (compiled.mode === "native") {
		chargeLinearRegExp(searchArg.source.length, str.length, budget);
		const gClone = new RegExp(
			searchArg.source,
			searchArg.flags.includes("g") ? searchArg.flags : `${searchArg.flags}g`,
		);
		emitMatches((pos) => {
			gClone.lastIndex = pos;
			return gClone.exec(str);
		});
	} else {
		emitMatches((pos) => execPikeVM(compiled.program, str, pos, budget));
	}

	out.append(str.slice(from));
	return out.finish();
}

export class BoundedText {
	private readonly parts: string[] = [];
	private bytes = 0;
	private readonly limit: number;
	constructor(limit: number) {
		this.limit = limit;
	}
	append(text: string): void {
		if (!text.length) return;
		const remaining = this.limit - this.bytes;
		const bytes = text.length > remaining ? text.length : utf8ByteLength(text);
		if (bytes > remaining) {
			throw new CodeModeLimitError(`String exceeds maximum size of ${this.limit} bytes`);
		}
		this.bytes += bytes;
		this.parts.push(text);
	}
	finish(): string {
		return this.parts.join("");
	}
}

/** A stack frame is charged on entry, so even repeated references to the same empty array consume work. */
export function walkArray(
	array: unknown[],
	depth: number,
	budget: BuiltinsBudget,
	visit: (value: unknown, level: number, index: number) => void,
	join = false,
): void {
	const stack = [{ array, index: 0 }];
	const ancestors = new Set([array]);
	while (stack.length) {
		const frame = stack[stack.length - 1];
		if (frame.index >= frame.array.length) {
			ancestors.delete(frame.array);
			stack.pop();
			continue;
		}
		budget.trackWork(1);
		const index = frame.index++;
		if (!join && !Object.hasOwn(frame.array, index)) continue;
		const value = frame.array[index];
		const level = stack.length - 1;
		if (join) visit(Array.isArray(value) ? undefined : value, level, index);
		if (Array.isArray(value) && level < depth) {
			if (ancestors.has(value)) {
				if (join) continue;
				throw new CodeModeLimitError("Cannot flatten a cyclic array");
			}
			ancestors.add(value);
			stack.push({ array: value, index: 0 });
		} else if (!join) visit(value, level, index);
	}
}

export function boundedJoin(array: unknown[], separator: string, budget: BuiltinsBudget): string {
	const out = new BoundedText(budget.maxStringBytes);
	walkArray(
		array,
		Infinity,
		budget,
		(value, level, index) => {
			if (index) out.append(level ? "," : separator);
			if (value != null) out.append(String(scriptScalar(value)));
		},
		true,
	);
	return out.finish();
}

export function scriptString(value: unknown, budget: BuiltinsBudget): string {
	return Array.isArray(value) ? boundedJoin(value, ",", budget) : String(scriptScalar(value));
}

export function scriptNumber(value: unknown, budget: BuiltinsBudget): number {
	return Number(Array.isArray(value) ? boundedJoin(value, ",", budget) : scriptScalar(value));
}

const SAFE_TRANSFORM_CHUNK = 64 * 1024;

/** Applies an expanding Unicode string transformation in bounded segments so total UTF-8 output never exceeds the limit. */
export function transformBoundedString(
	str: string,
	budget: BuiltinsBudget,
	transform: (chunk: string) => string,
): string {
	budget.trackWork(str.length + 1);
	const chunkSize = Math.min(SAFE_TRANSFORM_CHUNK, Math.max(256, budget.maxStringBytes));
	if (str.length <= chunkSize) return budget.trackString(transform(str));
	const out = new BoundedText(budget.maxStringBytes);
	let start = 0;
	while (start < str.length) {
		let end = Math.min(str.length, start + chunkSize);
		while (end < str.length) {
			const code = str.charCodeAt(end);
			const prev = str.charCodeAt(end - 1);
			// Split only after whitespace/ASCII punctuation (outside surrogate pairs) so word-level Greek sigma and Hangul Jamo normalization stay intact.
			if ((prev < 0xd800 || prev > 0xdbff) && (code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09)) {
				break;
			}
			end++;
			if (end - start >= chunkSize * 2) break;
		}
		out.append(transform(str.slice(start, end)));
		start = end;
	}
	return out.finish();
}
