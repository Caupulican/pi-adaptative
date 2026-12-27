/** Shared POSIX and fish shell invocation option classifier (pure L0). */
import type { ShellToken } from "./shell-command-parser.ts";

export type ShellOptFlag = boolean | "unknown";
export interface ShellInvocationArg {
	readonly value: string;
	readonly unresolved?: boolean;
	readonly wordCountUncertain?: boolean;
}
export type ShellInvocationMode =
	| {
			readonly kind: "inline";
			readonly shell: string;
			readonly scriptIndex: number | undefined;
			readonly script: string;
			readonly unresolved: boolean;
			readonly optionsOpen?: true;
			readonly wordCountUncertain?: true;
			readonly scriptIndexEnd?: number;
			readonly allexport?: ShellOptFlag;
			readonly physical?: ShellOptFlag;
			readonly readsStdin?: true;
	  }
	| {
			readonly kind: "file";
			readonly shell: string;
			readonly fileIndex: number;
			readonly unresolved: boolean;
			readonly optionsOpen?: true;
	  }
	| { readonly kind: "stdin"; readonly shell: string; readonly unresolved: boolean; readonly optionsOpen?: true }
	| { readonly kind: "query"; readonly shell: string };
const POSIX_SHELLS = new Set(["sh", "bash", "dash", "ash", "zsh", "ksh", "mksh"]);
const PROC_TARGET_RE = /^(?:self|thread-self|\d+)$/u;
const STDIN_DEVICE_RE = /^\/(?:dev\/(?:stdin|fd\/\d+)|proc\/(?:self|thread-self|\d+)\/fd\/\d+)$/u;
const PROC_PATH_RE = /^\/proc(?:\/|$)/u;
const BRACE_SEQ_RE = /^(?:[+-]?\d+\.\.[+-]?\d+|[A-Za-z]\.\.[A-Za-z])(?:\.\.[+-]?\d+)?$/u;
const POSIX_EXPANSION_HEAD_RE = /[A-Za-z0-9_@*#?$!{([-]/u;
const POSIX_O_OPTS = new Set(
	"allexport errexit ignoreeof monitor noclobber noglob noexec nolog notify nounset verbose vi xtrace emacs physical pipefail posix".split(
		" ",
	),
);
const FISH_LONG = new Map([
	["--command", "c"],
	["--init-command", "C"],
	["--debug", "d"],
	["--debug-output", "o"],
	["--features", "f"],
	["--profile", "p"],
	["--profile-startup", "P"],
]);
const FISH_SHORT = new Set(["c", "C", "d", "o", "f", "p", "P"]);
const baseName = (t: string): string =>
	(t.replace(/\\/gu, "/").split("/").at(-1) ?? t).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/u, "");
function foldRawContinuations(src: string): string {
	if (!/\\\r?\n/.test(src)) return src;
	let [out, quote] = ["", "" as PosixQuote];
	for (let i = 0; i < src.length; i++) {
		const ch = src[i]!;
		if (
			quote !== "'" &&
			quote !== "$'" &&
			ch === "\\" &&
			(src[i + 1] === "\n" || (src[i + 1] === "\r" && src[i + 2] === "\n"))
		) {
			i += src[i + 1] === "\r" ? 2 : 1;
			continue;
		}
		const stepped = stepPosixQuote(src, i, quote);
		if (stepped) {
			out += src.slice(i, stepped[0] + 1);
			[i, quote] = stepped;
		} else out += ch;
	}
	return out;
}
type PosixQuote = "" | "'" | '"' | "$'";
function stepPosixQuote(src: string, i: number, quote: PosixQuote): [number, PosixQuote] | undefined {
	const ch = src[i]!;
	if (quote === "'") return [i, ch === "'" ? "" : quote];
	if (quote === "$'") return ch === "\\" ? [i + 1, quote] : [i, ch === "'" ? "" : quote];
	if (!quote && ch === "$" && src[i + 1] === "'") return [i + 1, "$'"];
	if (ch === "\\") return [src[i + 1] === "\r" && src[i + 2] === "\n" ? i + 2 : i + 1, quote];
	if (ch === quote) return [i, ""];
	if (!quote && (ch === "'" || ch === '"')) return [i, ch];
	return undefined;
}
function hasUnquotedClosingBracket(src: string, openIdx: number): boolean {
	let i = openIdx + 1;
	if (src[i] === "!" || src[i] === "^") i++;
	if (src[i] === "]") i++;
	for (let quote: PosixQuote = ""; i < src.length; i++) {
		const stepped = stepPosixQuote(src, i, quote);
		if (stepped) [i, quote] = stepped;
		else if (!quote && src[i] === "]") return true;
	}
	return false;
}
function skipDoubleBacktick(src: string, i: number): number {
	for (let p = i + 1; p < src.length; p++) {
		if (src[p] === "\\") p++;
		else if (src[p] === "`") return p;
	}
	return -1;
}
function findPosixDelimClose(src: string, open: number): number {
	const frames: { close: string; quote: PosixQuote }[] = [{ close: src[open] === "{" ? "}" : ")", quote: "" }];
	for (let i = open + 1; i < src.length; i++) {
		const frame = frames[frames.length - 1]!;
		const ch = src[i]!;
		if (frame.quote !== "'" && frame.quote !== "$'" && ch === "$" && (src[i + 1] === "(" || src[i + 1] === "{")) {
			frames.push({ close: src[++i] === "{" ? "}" : ")", quote: "" });
			continue;
		}
		if (frame.quote !== "'" && frame.quote !== "$'" && ch === "`") {
			i = skipDoubleBacktick(src, i);
			if (i < 0) return -1;
			continue;
		}
		const stepped = stepPosixQuote(src, i, frame.quote);
		if (stepped) [i, frame.quote] = stepped;
		else if (!frame.quote && ch === frame.close) {
			frames.pop();
			if (!frames.length) return i;
		} else if (!frame.quote && ch === (frame.close === "}" ? "{" : "("))
			frames.push({ close: frame.close, quote: "" });
	}
	return -1;
}
function paramBodyMayChangeWordCount(body: string): boolean {
	if (/^!(?:[A-Za-z_]\w*(?:\*|\[\*\]))?$/u.test(body) || /^#(?:[A-Za-z_]\w*(?:\[[^\]]*\])?|[@*])$/u.test(body))
		return false;
	return /^(?:@|!|[A-Za-z_][A-Za-z0-9_]*\[@\])|\$(?:@|\{(?:@|!|[A-Za-z_][A-Za-z0-9_]*\[@\]))/u.test(body);
}
/** Expansion and word-count uncertainty are separate because quoted scalars occupy one argument. */
export function tokenPosixExpansion(token: ShellToken): { unresolved: boolean; wordCountUncertain: boolean } {
	if (token.raw === undefined) {
		const unresolved = Boolean(token.expansions?.length || token.dollarQuoted || /[$`]/u.test(token.value));
		return { unresolved, wordCountUncertain: unresolved && !token.quoted };
	}
	const src = foldRawContinuations(token.raw);
	const braces: { start: number; hasComma: boolean }[] = [];
	const uncertain = { unresolved: true, wordCountUncertain: true };
	let [quote, noCloseBracket, unresolved] = ["" as PosixQuote, false, Boolean(token.dollarQuoted)];
	for (let i = 0; i < src.length; i++) {
		const ch = src[i]!,
			next = src[i + 1];
		if (!quote && ch === "$" && (next === "'" || next === '"')) unresolved = true;
		const stepped = stepPosixQuote(src, i, quote);
		if (stepped) {
			[i, quote] = stepped;
			continue;
		}
		const substitution = ch === "$" && (next === "(" || next === "{");
		const processSub = !quote && (ch === "<" || ch === ">") && next === "(";
		if (ch === "`" || substitution || processSub) {
			const close = ch === "`" ? skipDoubleBacktick(src, i) : findPosixDelimClose(src, i + 1);
			if (close < 0 || (!quote && !processSub)) return uncertain;
			if (substitution && next === "{" && paramBodyMayChangeWordCount(src.slice(i + 2, close))) return uncertain;
			unresolved = true;
			i = close;
		} else if (ch === "$" && next && POSIX_EXPANSION_HEAD_RE.test(next)) {
			if (!quote || next === "@") return uncertain;
			unresolved = true;
		} else if (!quote) {
			if (ch === "*" || ch === "?") return uncertain;
			if (ch === "[" && !noCloseBracket) {
				if (hasUnquotedClosingBracket(src, i)) return uncertain;
				noCloseBracket = true;
			} else if (ch === "{") braces.push({ start: i, hasComma: false });
			else if (ch === "," && braces.length) braces[braces.length - 1]!.hasComma = true;
			else if (ch === "}" && braces.length) {
				const f = braces.pop()!;
				if (f.hasComma || BRACE_SEQ_RE.test(src.slice(f.start + 1, i))) return uncertain;
			}
		}
	}
	return { unresolved, wordCountUncertain: false };
}
export const tokenHasPosixExpansion = (token: ShellToken): boolean => tokenPosixExpansion(token).unresolved;
function isStdinDevicePath(value: string): boolean {
	if (!value.startsWith("/")) return false;
	const parts: string[] = [];
	let crossPidRoot = false;
	for (const part of value.split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") parts.pop();
		else parts.push(part);
		if (parts.length === 2 && parts[0] === "dev" && parts[1] === "fd") parts.splice(0, 2, "proc", "self", "fd");
		if (parts.length === 2 && parts[0] === "proc" && parts[1] === "thread-self")
			parts.splice(1, 1, "self", "task", "thread-self");
		const root =
			parts[0] === "proc" &&
			PROC_TARGET_RE.test(parts[1] ?? "") &&
			((parts.length === 3 && parts[2] === "root") ||
				(parts.length === 5 && parts[2] === "task" && PROC_TARGET_RE.test(parts[3]!) && parts[4] === "root"));
		if (root) {
			if (parts[1] !== "self" || (parts.length === 5 && parts[3] !== "thread-self")) crossPidRoot = true;
			parts.length = 0;
		}
	}
	const normalized = `/${parts.join("/")}`;
	return crossPidRoot || STDIN_DEVICE_RE.test(normalized) || PROC_PATH_RE.test(normalized);
}
function finish(
	shell: string,
	args: readonly ShellInvocationArg[],
	i: number,
	sawS: boolean,
	bad: boolean,
	query: boolean,
	optionsOpen = false,
): ShellInvocationMode {
	if (query) return { kind: "query", shell };
	const extra = optionsOpen ? { optionsOpen: true as const } : {};
	const file = !sawS && i < args.length ? args[i] : undefined;
	if (file && !(file.unresolved !== true && isStdinDevicePath(file.value))) {
		return { kind: "file", shell, fileIndex: i, unresolved: bad || Boolean(file.unresolved), ...extra };
	}
	return { kind: "stdin", shell, unresolved: bad || Boolean(file?.unresolved), ...extra };
}
/** Inclusive bounds in the full argv, with the executable at index zero. */
export function possibleScriptRange(mode: ShellInvocationMode, firstUnresolved: number, length: number) {
	if (mode.kind === "query") return;
	if (mode.optionsOpen) return { start: Math.max(1, firstUnresolved), end: length - 1 };
	if (mode.kind === "inline" && mode.wordCountUncertain && mode.scriptIndex !== undefined)
		return { start: mode.scriptIndex, end: mode.scriptIndexEnd ?? length - 1 };
}
function scriptWordRange(args: readonly ShellInvocationArg[], start: number | undefined) {
	if (start === undefined || !args[start]?.wordCountUncertain) return {};
	let end = start;
	while (end + 1 < args.length && args[end]!.wordCountUncertain) end++;
	return { wordCountUncertain: true as const, scriptIndexEnd: end };
}
function classifyFish(args: readonly ShellInvocationArg[]): ShellInvocationMode {
	let [sawC, sawInit, sawOther, sawQuery, sawEnd, bad, i] = [false, false, false, false, false, false, 1];
	let scriptIndex: number | undefined;
	let optionsOpen = false;
	const scripts: string[] = [];
	const take = (kind: string, val: string | ShellInvocationArg | undefined, idx: number | undefined) => {
		if (typeof val === "object" && val.unresolved) {
			bad = true;
			if (val.wordCountUncertain) optionsOpen = true;
		}
		if (kind !== "c" && kind !== "C") {
			sawOther = true;
			return;
		}
		if (kind === "c") sawC = true;
		else sawInit = true;
		if (idx !== undefined) scriptIndex ??= idx;
		scripts.push(typeof val === "string" ? val : (val?.value ?? ""));
	};
	for (; i < args.length; i++) {
		const a = args[i]!;
		if (a.unresolved) [bad, sawOther, optionsOpen] = [true, true, true];
		else if (a.value === "--" || a.value === "-") {
			[sawEnd, i] = [true, i + 1];
			if (a.value === "-" && !sawC && !sawInit) return finish("fish", args, i, true, bad, false, optionsOpen);
			break;
		} else if (a.value === "--version" || a.value === "--help") sawQuery = true;
		else if (a.value.startsWith("--")) {
			const eq = a.value.indexOf("=");
			const kind = FISH_LONG.get(eq > 0 ? a.value.slice(0, eq) : a.value);
			if (kind) take(kind, eq > 0 ? a.value.slice(eq + 1) : args[++i], eq > 0 || i < args.length ? i : undefined);
			else sawOther = true;
		} else if (a.value.startsWith("-") && a.value.length > 1) {
			for (let k = 1; k < a.value.length; k++) {
				const ch = a.value[k]!;
				if (FISH_SHORT.has(ch)) {
					const tail = a.value.slice(k + 1);
					take(ch, tail || args[++i], tail || i < args.length ? i : undefined);
					break;
				}
				if (ch === "v" || ch === "h") sawQuery = true;
				else sawOther = true;
			}
		} else break;
	}
	if (sawC || sawInit) {
		const extra = !sawC ? { readsStdin: true as const } : {};
		return {
			kind: "inline",
			shell: "fish",
			scriptIndex,
			script: scripts.join("\n"),
			unresolved: bad,
			...extra,
			...scriptWordRange(args, scriptIndex),
			...(optionsOpen ? { optionsOpen: true as const } : {}),
		};
	}
	return finish(
		"fish",
		args,
		i,
		false,
		bad,
		sawQuery && !sawOther && !sawEnd && !bad && i >= args.length,
		optionsOpen,
	);
}
export function classifyPosixShellInvocation(args: readonly ShellInvocationArg[]): ShellInvocationMode | undefined {
	if (!args[0] || args[0].unresolved) return undefined;
	const shell = baseName(args[0].value);
	if (shell === "fish") return classifyFish(args);
	if (!POSIX_SHELLS.has(shell)) return undefined;
	let [sawC, sawS, sawShort, sawStart, sawQuery, sawEnd, bad] = [false, false, false, false, false, false, false];
	let optionsOpen = false;
	let [allexport, physical, i] = [undefined as ShellOptFlag | undefined, undefined as ShellOptFlag | undefined, 1];
	for (; i < args.length; i++) {
		const a = args[i]!;
		if (a.unresolved) {
			bad = true;
			if (sawC) {
				optionsOpen ||= i + 1 < args.length;
				break;
			}
			optionsOpen = true;
			[allexport, physical] = ["unknown", "unknown"];
		} else if (a.value === "--" || a.value === "-") {
			[sawEnd, i] = [true, i + 1];
			break;
		} else if (a.value === "--rcfile" || a.value === "--init-file") {
			sawStart = true;
			if (args[++i]?.unresolved) {
				bad = true;
				optionsOpen ||= Boolean(args[i]?.wordCountUncertain);
			}
		} else if (/^--(?:rcfile=|init-file=|debugger$)/u.test(a.value)) sawStart = true;
		else if (a.value === "--version" || a.value === "--help") sawQuery ||= !sawShort && !sawC && !sawS && !sawStart;
		else if ((a.value[0] === "-" || a.value[0] === "+") && a.value.length > 1 && !a.value.startsWith("--")) {
			sawShort = true;
			const on = a.value[0] === "-";
			for (let k = 1; k < a.value.length; k++) {
				const ch = a.value[k]!;
				if (on && ch === "c") sawC = true;
				else if (on && ch === "s") sawS = true;
				else if (ch === "a") allexport = on;
				else if (ch === "P") physical = on;
				else if (ch === "o" || (ch === "O" && (shell === "bash" || shell === "sh"))) {
					const tail = a.value.slice(k + 1);
					const att =
						ch === "o" && tail.length > 0 && shell !== "bash" && (shell !== "sh" || POSIX_O_OPTS.has(tail));
					const arg = att ? undefined : args[++i];
					if (arg?.unresolved) {
						bad = true;
						optionsOpen ||= Boolean(arg.wordCountUncertain);
						if (ch === "o") [allexport, physical] = ["unknown", "unknown"];
					} else if (ch === "o") {
						const opt = att ? tail : arg?.value;
						if (opt === "allexport") allexport = on;
						else if (opt === "physical") physical = on;
					}
					if (att) break;
				} else if (shell === "mksh" && ch === "T") {
					if (!a.value.slice(k + 1) && args[++i]?.unresolved) {
						bad = true;
						optionsOpen ||= Boolean(args[i]?.wordCountUncertain);
					}
					break;
				}
			}
		} else if (!a.value.startsWith("--")) break;
	}
	if (!sawC)
		return finish(
			shell,
			args,
			i,
			sawS,
			bad,
			sawQuery && !sawS && !sawShort && !sawStart && !sawEnd && !bad && i >= args.length,
			optionsOpen,
		);
	const idx = i < args.length ? i : undefined;
	const argUnresolved = idx !== undefined && Boolean(args[idx]!.unresolved);
	const open = optionsOpen || (!sawEnd && idx !== undefined && argUnresolved && idx + 1 < args.length);
	return {
		kind: "inline",
		shell,
		scriptIndex: idx,
		script: idx !== undefined ? args[idx]!.value : "",
		unresolved: bad || argUnresolved,
		...(allexport !== undefined ? { allexport } : {}),
		...(physical !== undefined ? { physical } : {}),
		...(sawS && idx === undefined ? { readsStdin: true as const } : {}),
		...(open ? { optionsOpen: true as const } : {}),
		...scriptWordRange(args, idx),
	};
}
