/** Bounds string, array, and regular-expression work before it enters synchronous native operations. */
import type { BuiltinsBudget } from "./builtins-methods.ts";
import { utf8ByteLength } from "./lexer.ts";
import { CodeModeLimitError, CodeModeSecurityError, CodeModeSyntaxError } from "./limits.ts";

const MAX_REGEX_PATTERN = 256;
const MAX_REGEX_INPUT = 16_384;
const checkedExpressions = new WeakSet<RegExp>();

/** Accept fixed-width atoms with at most a terminal repetition. Grouping, branching, Unicode sets and backreferences are outside this subset. */
export function safeRegExp(pattern: string, flags: string): RegExp {
	if (pattern.length > MAX_REGEX_PATTERN) throw new CodeModeLimitError("RegExp pattern limit exceeded");
	if (!/^[gimsuy]*$/.test(flags)) throw new CodeModeSyntaxError("Unsupported RegExp flags");
	let inClass = false;
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i];
		if (ch === "\\") {
			const escaped = pattern[++i] ?? "";
			if (/[0-9kpP]/.test(escaped)) throw new CodeModeSecurityError("Unsupported RegExp escape");
			continue;
		}
		if (inClass) {
			if (ch === "]") inClass = false;
			continue;
		}
		if (ch === "[") {
			inClass = true;
			continue;
		}
		if ("(){}|".includes(ch))
			throw new CodeModeSecurityError("Unsupported RegExp group, alternation, or counted repetition");
		if ("*+?".includes(ch)) {
			const atEnd = i === pattern.length - 1;
			const atAnchoredEnd =
				pattern.startsWith("^") && !flags.includes("m") && i === pattern.length - 2 && pattern.endsWith("$");
			if (!atEnd && !atAnchoredEnd) throw new CodeModeSecurityError("RegExp repetition must end the pattern");
		}
	}
	try {
		const rx = new RegExp(pattern, flags);
		checkedExpressions.add(rx);
		return rx;
	} catch (err) {
		throw new CodeModeSyntaxError(err instanceof Error ? err.message : "Invalid RegExp");
	}
}

export function chargeRegExp(rx: RegExp, input: string, budget: BuiltinsBudget): void {
	if (!checkedExpressions.has(rx)) throw new CodeModeSecurityError("Unvalidated RegExp");
	if (input.length > MAX_REGEX_INPUT) throw new CodeModeLimitError("RegExp input limit exceeded");
	budget.trackWork((input.length + 1) * (rx.source.length + 1));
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
			if (value != null) out.append(String(value));
		},
		true,
	);
	return out.finish();
}

export function scriptString(value: unknown, budget: BuiltinsBudget): string {
	return Array.isArray(value) ? boundedJoin(value, ",", budget) : String(value);
}

export function scriptNumber(value: unknown, budget: BuiltinsBudget): number {
	return Number(Array.isArray(value) ? boundedJoin(value, ",", budget) : value);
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
