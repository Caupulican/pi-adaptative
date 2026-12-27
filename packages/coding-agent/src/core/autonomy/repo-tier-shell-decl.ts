/** POSIX shell walk state, nameref/transform lattice, env/inline-shell peelers, assign mutations, and decl builtins. */
import type { ShellToken } from "../../kernel/tool-contracts/shell-command-parser.ts";
import { commandBasename, type EdgeOperation } from "./edge-policy.ts";
import {
	applyShellAssignment,
	type ExpandedShellArg,
	lookupShellVarBinding,
	mergeShellVarMaps,
	parseShellPrefixAssign,
	poisonVarMap,
	type ReadonlyShellVarMap,
	resolveEnvDir,
	resolveNamerefTarget,
	SHELL_PREFIX_ASSIGN_RE,
	type ShellPrefixAssignment,
	type ShellVarExport,
	type ShellVarMap,
	setBinding,
	stripPosixLineContinuations,
	toExpandedArg,
	UNKNOWN_CWD,
	unknownBinding,
	unsetBinding,
} from "./repo-tier-shell-vars.ts";

const ARITH_HAS_ASSIGN_RE = /(?:<<=|>>=|[+\-*/%&^|]=|\+\+|--|(?<![=!<>])=(?!=))/;
const ARITH_LHS_ASSIGN_RE =
	/(?<![A-Za-z0-9_$])([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[([^\]]*)\]\s*)?(<<=|>>=|[+\-*/%&^|]=|=(?!=)|\+\+|--)/g;
const ARITH_PREFIX_INC_RE = /(?:\+\+|--)\s*([A-Za-z_][A-Za-z0-9_]*)(?:\s*\[([^\]]*)\])?(?![A-Za-z0-9_])/g;
const ARITH_IDENT_RE = /(?<![A-Za-z0-9_#])([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_])/g;
const PRINTF_PCT_N_RE = /(?:^|[^%])(?:%%)*%[0-9$# +\-'.*]*(?:hh?|ll?|[jtzL]|\([^)]*\))?n/;

export type ShellWalkState = {
	cwd: string;
	readonly vars: ShellVarMap;
	readonly namerefs: Map<string, string | "unknown">;
	readonly transformed: Set<string>;
	readonly integerVars: Set<string>;
	physical?: boolean | "unknown";
	envCleared?: boolean;
	allexport?: boolean | "unknown";
};

export const cloneShellWalkState = (c: ShellWalkState): ShellWalkState => ({
	cwd: c.cwd,
	vars: new Map(c.vars),
	namerefs: new Map(c.namerefs),
	transformed: new Set(c.transformed),
	integerVars: new Set(c.integerVars),
	physical: c.physical,
	envCleared: c.envCleared,
	allexport: c.allexport,
});

export function mergeNamerefs(
	a: ReadonlyMap<string, string | "unknown">,
	b: ReadonlyMap<string, string | "unknown">,
): Map<string, string | "unknown"> {
	const out = new Map<string, string | "unknown">();
	for (const k of new Set([...a.keys(), ...b.keys()])) {
		if (k === "*") out.set("*", "unknown");
		else {
			const av = a.get(k);
			out.set(k, av !== undefined && av === b.get(k) ? av : "unknown");
		}
	}
	return out;
}

export function mergeShellWalkStates(a: ShellWalkState, b: ShellWalkState, touched?: Set<string>): ShellWalkState {
	const transformed = new Set([...a.transformed, ...b.transformed]);
	const integerVars = new Set([...a.integerVars, ...b.integerVars]);
	return {
		cwd: a.cwd === b.cwd ? a.cwd : UNKNOWN_CWD,
		physical: a.physical === b.physical ? a.physical : "unknown",
		envCleared: a.envCleared === b.envCleared ? a.envCleared : false,
		allexport: a.allexport === b.allexport ? a.allexport : "unknown",
		vars: mergeShellVarMaps(a.vars, b.vars, touched),
		namerefs: mergeNamerefs(a.namerefs, b.namerefs),
		transformed,
		integerVars,
	};
}

export function assignShellWalkState(dst: ShellWalkState, src: ShellWalkState): void {
	if (dst === src) return;
	[dst.cwd, dst.physical, dst.envCleared, dst.allexport] = [src.cwd, src.physical, src.envCleared, src.allexport];
	dst.vars.clear();
	for (const [k, v] of src.vars) dst.vars.set(k, v);
	dst.namerefs.clear();
	for (const [k, v] of src.namerefs) dst.namerefs.set(k, v);
	dst.transformed.clear();
	for (const k of src.transformed) dst.transformed.add(k);
	dst.integerVars.clear();
	for (const k of src.integerVars) dst.integerVars.add(k);
}

export function poisonShellWalkState(ts: ShellWalkState, touched?: Set<string>): void {
	poisonVarMap(ts.vars, touched);
	ts.namerefs.set("*", "unknown");
	ts.transformed.add("*");
	ts.integerVars.add("*");
}

export const shellWalkSetsChanged = (
	cur: ShellWalkState,
	namerefs: ReadonlyMap<string, string | "unknown">,
	transformed: ReadonlySet<string>,
	integerVars: ReadonlySet<string>,
): boolean =>
	namerefs.size !== cur.namerefs.size ||
	[...namerefs].some(([k, v]) => cur.namerefs.get(k) !== v) ||
	transformed.size !== cur.transformed.size ||
	[...transformed].some((k) => !cur.transformed.has(k)) ||
	integerVars.size !== cur.integerVars.size ||
	[...integerVars].some((k) => !cur.integerVars.has(k));

export function copyShellWalkSetsInto(
	cur: ShellWalkState,
	namerefs: ReadonlyMap<string, string | "unknown">,
	transformed: ReadonlySet<string>,
	integerVars: ReadonlySet<string>,
): void {
	cur.namerefs.clear();
	for (const [k, v] of namerefs) cur.namerefs.set(k, v);
	for (const k of transformed) cur.transformed.add(k);
	for (const k of integerVars) cur.integerVars.add(k);
}

export function applyPwdChange(ts: ShellWalkState, nextCwd: string, touched?: Set<string>): void {
	const oldPwd = lookupShellVarBinding(ts.vars, "PWD", ts.envCleared);
	ts.cwd = nextCwd;
	const setVar = (name: string, nextVal: string | undefined) => {
		const ref = resolveNamerefTarget(ts.namerefs, name);
		if (ref.poisonAll) {
			poisonShellWalkState(ts, touched);
			ts.vars.set(name, unknownBinding("unknown"));
			touched?.add(name);
			return;
		}
		if (ref.isRef) {
			ts.vars.set(name, unknownBinding("unknown"));
			ts.vars.set(ref.target, unknownBinding("unknown"));
			touched?.add(name);
			touched?.add(ref.target);
			return;
		}
		const prev = ts.vars.get(name);
		const exp: ShellVarExport = prev?.exported === true || ts.allexport === true ? true : "unknown";
		const tainted = ts.transformed.has(name) || ts.transformed.has("*");
		ts.vars.set(name, nextVal === undefined || tainted ? unknownBinding(exp) : setBinding(nextVal, exp));
		touched?.add(name);
	};
	setVar("OLDPWD", oldPwd?.kind === "set" && oldPwd.value !== UNKNOWN_CWD ? oldPwd.value : undefined);
	setVar("PWD", nextCwd !== UNKNOWN_CWD ? nextCwd : undefined);
}

export function shellWalkStatesEqual(a: ShellWalkState, b: ShellWalkState): boolean {
	if (
		a.cwd !== b.cwd ||
		a.physical !== b.physical ||
		a.envCleared !== b.envCleared ||
		a.allexport !== b.allexport ||
		a.vars.size !== b.vars.size ||
		a.namerefs.size !== b.namerefs.size ||
		a.transformed.size !== b.transformed.size ||
		a.integerVars.size !== b.integerVars.size
	)
		return false;
	for (const [k, av] of a.vars) {
		const bv = b.vars.get(k);
		if (!bv || av.kind !== bv.kind || av.exported !== bv.exported) return false;
		if (av.kind === "set" && bv.kind === "set" && av.value !== bv.value) return false;
		if (av.kind === "unknown" && bv.kind === "unknown" && av.numeric !== bv.numeric) return false;
	}
	for (const [k, av] of a.namerefs) if (b.namerefs.get(k) !== av) return false;
	for (const k of a.transformed) if (!b.transformed.has(k)) return false;
	for (const k of a.integerVars) if (!b.integerVars.has(k)) return false;
	return true;
}

export function initInlineShellState(
	cwd: string,
	inlineVars: ReadonlyShellVarMap,
	envCleared = false,
	shell = "sh",
	shellOpts?: { readonly allexport?: boolean | "unknown"; readonly physical?: boolean | "unknown" },
): ShellWalkState {
	const vars: ShellVarMap = new Map(inlineVars);
	if (shell === "bash") vars.set("IFS", setBinding(" \t\n", false));
	else {
		const ifs = lookupShellVarBinding(inlineVars, "IFS", envCleared);
		if (ifs?.kind === "unknown" || (ifs?.kind === "set" && ifs.value !== " \t\n"))
			vars.set("IFS", unknownBinding("unknown"));
	}
	let [allexport, physical] = [
		undefined as boolean | "unknown" | undefined,
		undefined as boolean | "unknown" | undefined,
	];
	if (shell === "bash") {
		const so = inlineVars.get("SHELLOPTS");
		if (so?.kind === "unknown" || (so === undefined && inlineVars.has("*")))
			[allexport, physical] = ["unknown", "unknown"];
		else if (so?.kind === "set") {
			for (const opt of so.value.split(":")) {
				if (opt === "allexport") allexport = true;
				else if (opt === "physical") physical = true;
			}
		}
	}
	if (shellOpts?.allexport !== undefined) allexport = shellOpts.allexport;
	if (shellOpts?.physical !== undefined) physical = shellOpts.physical;
	const effCwd = physical === true && cwd !== UNKNOWN_CWD ? resolveEnvDir(cwd, ".") : cwd;
	const prevPwd = inlineVars.get("PWD");
	if (
		effCwd === UNKNOWN_CWD ||
		physical === "unknown" ||
		inlineVars.has("*") ||
		prevPwd?.kind === "unknown" ||
		(prevPwd?.kind === "set" && prevPwd.value !== effCwd)
	)
		vars.set("PWD", unknownBinding(true));
	else vars.set("PWD", setBinding(effCwd, true));
	return {
		cwd: effCwd,
		vars,
		namerefs: new Map(),
		transformed: new Set(),
		integerVars: new Set(),
		envCleared,
		allexport,
		physical,
	};
}

function splitEnvSplitString(raw: string): string[] | undefined {
	const words: string[] = [];
	let [word, hasWord, quote] = ["", false, "" as "" | "'" | '"'];
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (quote === "'") {
			if (ch === "'") quote = "";
			else if (ch === "\\" && (raw[i + 1] === "'" || raw[i + 1] === "\\")) word += raw[++i]!;
			else if (ch === "\\") return undefined;
			else word += ch;
		} else if (quote === '"') {
			if (ch === '"') quote = "";
			else if (ch === "$") return undefined;
			else if (ch === "\\") {
				const n = raw[++i];
				if (n === "_") word += " ";
				else if (n === '"' || n === "\\" || n === "#" || n === " ") word += n;
				else return undefined;
			} else word += ch;
		} else if (/\s/.test(ch)) {
			if (hasWord) words.push(word);
			[word, hasWord] = ["", false];
		} else if (ch === "'" || ch === '"') [quote, hasWord] = [ch, true];
		else if (ch === "$" || ch === "#") return undefined;
		else if (ch === "\\") {
			const n = raw[++i];
			if (n === "_") {
				if (hasWord) words.push(word);
				[word, hasWord] = ["", false];
			} else if (n === "'" || n === '"' || n === "\\" || n === "#" || n === " ") [word, hasWord] = [word + n, true];
			else return undefined;
		} else [word, hasWord] = [word + ch, true];
	}
	return quote ? undefined : hasWord ? [...words, word] : words;
}

export type PeeledEnv =
	| { argv: ExpandedShellArg[]; vars: ShellVarMap; cwd: string; envCleared: boolean }
	| { unreadable: true };

export function peelEnvPrefix(
	args: readonly ExpandedShellArg[],
	baseVars: ReadonlyShellVarMap,
	baseCwd: string,
	baseCleared = false,
): PeeledEnv | undefined {
	let [cur, vars, cwd, cleared, splitCount] = [
		[...args],
		undefined as ShellVarMap | undefined,
		baseCwd,
		baseCleared,
		0,
	];
	while (cur.length > 0 && !cur[0]!.unresolved && commandBasename(cur[0]!.value) === "env") {
		const next: ShellVarMap = new Map(vars ?? baseVars);
		let [nextCwd, nextCleared, i, optsDone] = [cwd, cleared, 1, false];
		for (; i < cur.length; i++) {
			const arg = cur[i]!;
			const a = arg.value;
			if (!optsDone) {
				if (arg.unresolved) return { unreadable: true };
				if (a === "--") optsDone = true;
				else if (a === "-" || a === "-i" || a === "--ignore-environment") [nextCleared] = [true, next.clear()];
				else if (a === "-C" || a === "--chdir" || a.startsWith("--chdir=")) {
					const valArg = a.startsWith("--chdir=") ? { ...arg, value: a.slice(8) } : cur[++i];
					if (valArg?.maySplit) return { unreadable: true };
					nextCwd = !valArg || valArg.unresolved ? UNKNOWN_CWD : resolveEnvDir(nextCwd, valArg.value);
				} else if (a === "-u" || a === "--unset" || a.startsWith("--unset=")) {
					const valArg = a.startsWith("--unset=") ? { ...arg, value: a.slice(8) } : cur[++i];
					if (valArg?.maySplit) return { unreadable: true };
					if (!valArg || valArg.unresolved) poisonVarMap(next);
					else next.set(valArg.value, unsetBinding(false));
				} else if (a === "-S" || a === "--split-string" || a.startsWith("-S") || a.startsWith("--split-string=")) {
					if (++splitCount > 4) return { unreadable: true };
					const separate = a === "-S" || a === "--split-string";
					const valArg = separate ? cur[i + 1] : { ...arg, value: a.startsWith("-S") ? a.slice(2) : a.slice(15) };
					const splitWords = !valArg || valArg.unresolved ? undefined : splitEnvSplitString(valArg.value);
					if (!splitWords) return { unreadable: true };
					cur = [...cur.slice(0, i), ...splitWords.map(toExpandedArg), ...cur.slice(i + (separate ? 2 : 1))];
					i--;
				} else if (a.startsWith("-")) return { unreadable: true };
				else optsDone = true;
				if (!optsDone || a === "--") continue;
			}
			const rawAssign =
				arg.raw !== undefined ? SHELL_PREFIX_ASSIGN_RE.exec(stripPosixLineContinuations(arg.raw)) : null;
			if (arg.unresolved) {
				if (rawAssign && !arg.maySplit) next.set(rawAssign[1]!, unknownBinding(true));
				else return { unreadable: true };
				continue;
			}
			const eq = a.indexOf("=");
			if (eq <= 0) break;
			next.set(a.slice(0, eq), setBinding(a.slice(eq + 1), true));
		}
		if (i >= cur.length) return undefined;
		[cur, vars, cwd, cleared] = [cur.slice(i), next, nextCwd, nextCleared];
	}
	return vars ? { argv: cur, vars, cwd, envCleared: cleared } : undefined;
}

export type InlineScriptResult =
	| {
			script: string;
			shell: string;
			unresolved: boolean;
			allexport?: boolean | "unknown";
			physical?: boolean | "unknown";
	  }
	| { unresolved: true }
	| undefined;

export function posixShellInlineScript(args: readonly ExpandedShellArg[]): InlineScriptResult {
	const shell = commandBasename(args[0]?.value ?? "");
	if (args[0]?.unresolved || !/^(?:sh|bash|dash|ash|zsh|ksh|mksh)$/.test(shell)) return undefined;
	let [sawC, optUnresolved, i] = [false, false, 1];
	let [allexport, physical] = [
		undefined as boolean | "unknown" | undefined,
		undefined as boolean | "unknown" | undefined,
	];
	for (; i < args.length; i++) {
		const a = args[i]!;
		if (a.unresolved) {
			optUnresolved = true;
			if (sawC) break;
			[allexport, physical] = ["unknown", "unknown"];
			continue;
		}
		const v = a.value;
		if (v === "--" || v === "-") {
			i++;
			break;
		}
		if (v === "--rcfile" || v === "--init-file") {
			if (args[++i]?.unresolved) optUnresolved = true;
		} else if (/^[-+][A-Za-z]+$/.test(v)) {
			if (v === "-s" && !sawC) return optUnresolved ? { unresolved: true } : undefined;
			const on = v[0] === "-";
			for (let k = 1; k < v.length; k++) {
				const ch = v[k]!;
				if (on && ch === "c") sawC = true;
				else if (ch === "a") allexport = on;
				else if (ch === "P") physical = on;
				else if (ch === "o" || ch === "O") {
					const inline = v.slice(k + 1);
					const optArg = inline ? undefined : args[++i];
					if (optArg?.unresolved) {
						optUnresolved = true;
						if (ch === "o") [allexport, physical] = ["unknown", "unknown"];
					} else if (ch === "o") {
						const opt = inline || optArg?.value;
						if (opt === "allexport") allexport = on;
						else if (opt === "physical") physical = on;
					}
					break;
				}
			}
		} else if (!v.startsWith("--")) break;
	}
	if (!sawC) return optUnresolved ? { unresolved: true } : undefined;
	return {
		script: args[i]?.value ?? "",
		shell,
		unresolved: optUnresolved || Boolean(args[i]?.unresolved),
		...(allexport !== undefined ? { allexport } : {}),
		...(physical !== undefined ? { physical } : {}),
	};
}

export type WordExpansionHooks = {
	readonly onNestedScript?: (script: string) => void;
	readonly onUnresolved?: (reason: string) => void;
	readonly mutate?: boolean;
};

interface WordScanCtx {
	readonly vars: ReadonlyShellVarMap;
	readonly envCleared?: boolean;
	readonly onAssignTarget: (target: string, numeric?: boolean) => void;
	readonly onNestedScript?: (script: string) => void;
	readonly onUnresolved?: (reason: string) => void;
	readonly seenArithVars: Set<string>;
}

const unescapeBacktick = (body: string, inDouble: boolean): string =>
	body.replace(/\\(.)/gs, (m, ch: string) =>
		ch === "\\" || ch === "$" || ch === "`" || (inDouble && ch === '"') ? ch : m,
	);

function findBalancedClose(
	src: string,
	start: number,
	open: string,
	close: string,
	allowSingle: boolean,
	allowComments = false,
): number {
	let [depth, q, inDS, dollar] = [1, "" as "" | "'" | '"', false, false];
	for (let i = start; i < src.length; i++) {
		const ch = src[i]!;
		if (q === "'") {
			if (inDS && ch === "\\" && i + 1 < src.length) i++;
			else if (ch === "'") [q, inDS] = ["", false];
			continue;
		}
		if (ch === "\\" && i + 1 < src.length) {
			dollar = false;
			i++;
			continue;
		}
		if (ch === "$" && src[i + 1] === "(") {
			const subEnd = findBalancedClose(src, i + 2, "(", ")", true, true);
			if (subEnd < 0) return -1;
			dollar = false;
			i = subEnd;
			continue;
		}
		if (q === '"') {
			if (ch === '"') q = "";
			continue;
		}
		if (allowComments && ch === "#" && (i === start || /[\s;|&()]/u.test(src[i - 1]!))) {
			const nl = src.indexOf("\n", i + 1);
			if (nl < 0) return -1;
			dollar = false;
			i = nl;
			continue;
		}
		if (allowSingle && ch === "'") {
			inDS = dollar;
			q = "'";
			dollar = false;
		} else if (ch === '"') {
			q = '"';
			dollar = false;
		} else if (ch === open) {
			dollar = false;
			depth++;
		} else if (ch === close) {
			dollar = false;
			if (--depth === 0) return i;
		} else dollar = ch === "$";
	}
	return -1;
}

function findBacktickClose(src: string, start: number): number {
	for (let i = start; i < src.length; i++) {
		if (src[i] === "\\" && i + 1 < src.length) i++;
		else if (src[i] === "`") return i;
	}
	return -1;
}

function scanWordInOrder(
	src: string,
	ctx: WordScanCtx,
	depth: number,
	initInDouble: boolean,
	suppressSingle: boolean,
	allowProcess: boolean,
	collectStripped: boolean,
): string {
	if (depth > 32) {
		ctx.onAssignTarget("*");
		return " $ ";
	}
	let [quote, inDS, dollar, stripped] = [initInDouble ? '"' : "", false, false, ""] as [
		"" | "'" | '"',
		boolean,
		boolean,
		string,
	];
	const failUnclosed = (reason: string): string => {
		ctx.onAssignTarget("*");
		ctx.onUnresolved?.(reason);
		return collectStripped ? `${stripped} $ ` : "";
	};
	const scanInner = (sub: string, inDbl: boolean) =>
		scanWordInOrder(sub, ctx, depth + 1, inDbl, suppressSingle || inDbl, false, false);
	const isAdjoined = (before: number, after: number) => {
		const [l, r] = [src[before] ?? "", src[after] ?? ""];
		return /[\w$}\])'"\\]/.test(l) || /[\w$'"\\]/.test(r) || (l === "+" && r === "+") || (l === "-" && r === "-");
	};
	for (let i = 0; i < src.length; i++) {
		const ch = src[i]!;
		if (quote === "'") {
			if (inDS && ch === "\\" && i + 1 < src.length) {
				if (collectStripped) stripped += ch + src[i + 1]!;
				i++;
			} else {
				if (collectStripped) stripped += ch;
				if (ch === "'") [quote, inDS] = ["", false];
			}
			continue;
		}
		if (ch === "\\" && i + 1 < src.length) {
			dollar = false;
			if (collectStripped) stripped += ch + src[i + 1]!;
			i++;
			continue;
		}
		if (ch === "`") {
			dollar = false;
			const close = findBacktickClose(src, i + 1);
			if (close < 0) return failUnclosed("unclosed backtick command substitution");
			ctx.onNestedScript?.(unescapeBacktick(src.slice(i + 1, close), quote === '"'));
			if (collectStripped) {
				ctx.onAssignTarget("*");
				stripped += " $ ";
			}
			i = close;
			continue;
		}
		if (ch === "$" && src[i + 1] === "{") {
			dollar = false;
			const curInDouble = quote === '"';
			const close = findBalancedClose(src, i + 2, "{", "}", !curInDouble && !suppressSingle);
			if (close < 0) return failUnclosed("unclosed parameter expansion");
			const body = src.slice(i + 2, close);
			let [emitName, safeArithSubst] = [undefined as string | undefined, false];
			if (/^[ \t\n|]/u.test(body)) {
				ctx.onAssignTarget("*");
				ctx.onUnresolved?.("no-fork command substitution");
			} else {
				const hasPrefix = body[0] === "#" || body[0] === "!";
				const rest = hasPrefix ? body.slice(1) : body;
				const nm = /^[A-Za-z_][A-Za-z0-9_]*/u.exec(rest);
				if (nm) {
					const name = nm[0];
					let pos = name.length;
					let hasSub = false;
					if (rest[pos] === "[") {
						hasSub = true;
						const subEnd = findBalancedClose(rest, pos + 1, "[", "]", !curInDouble && !suppressSingle);
						if (subEnd < 0) ctx.onAssignTarget("*");
						else {
							scanArithInOrder(rest.slice(pos + 1, subEnd), ctx, depth + 1, curInDouble);
							pos = subEnd + 1;
						}
					}
					const [op, op2] = [rest[pos], rest[pos + 1]];
					const isDefOp =
						!hasPrefix &&
						op !== undefined &&
						("-+=?".includes(op) || (op === ":" && op2 !== undefined && "-+=?".includes(op2)));
					const isAssignOp = !hasPrefix && (op === "=" || (op === ":" && op2 === "="));
					if (isDefOp && collectStripped && !hasSub) {
						const rhs = rest.slice(op === ":" ? pos + 2 : pos + 1);
						const preBound = lookupShellVarBinding(ctx.vars, name, ctx.envCleared);
						const hasColon = op === ":";
						const baseOp = hasColon ? op2! : op;
						const knownSet = preBound?.kind === "set" && (!hasColon || preBound.value !== "");
						const knownEmpty =
							preBound?.kind === "unset" || (hasColon && preBound?.kind === "set" && preBound.value === "");
						let arithRhs = false;
						if (baseOp === "+") {
							if (!knownEmpty) {
								arithRhs = true;
								scanArithInOrder(rhs, ctx, depth + 1, curInDouble);
							}
						} else {
							if (!knownEmpty) scanArithVarValue(name, ctx, depth, preBound);
							if (!knownSet) {
								arithRhs = true;
								scanArithInOrder(rhs, ctx, depth + 1, curInDouble);
							}
						}
						if (!arithRhs) scanInner(rhs, curInDouble);
						if (isAssignOp) ctx.onAssignTarget(name);
						safeArithSubst = true;
					} else if (isAssignOp) {
						scanInner(rest.slice(op === "=" ? pos + 1 : pos + 2), curInDouble);
						ctx.onAssignTarget(name);
					} else if (op === ":" && (op2 === undefined || !"-+?=".includes(op2))) {
						scanArithInOrder(rest.slice(pos + 1), ctx, depth + 1, curInDouble);
					} else if (op !== undefined) {
						scanInner(rest.slice(pos + 1), curInDouble);
					} else if (!hasPrefix && !hasSub) emitName = name;
					else if (!collectStripped && body[0] === "!") emitName = name;
					else if (body[0] === "#") safeArithSubst = true;
				} else if (/^(?:[?$#!]|#[0-9])$/u.test(body)) safeArithSubst = true;
				else scanInner(rest, curInDouble);
			}
			if (collectStripped) {
				if (isAdjoined(i - 1, close + 1) || (!emitName && !safeArithSubst)) ctx.onAssignTarget("*");
				stripped += emitName ? ` $${emitName} ` : " $ ";
			}
			i = close;
			continue;
		}
		if (ch === "$" && src[i + 1] === "(") {
			dollar = false;
			if (src[i + 2] === "(") {
				const innerClose = findBalancedClose(src, i + 3, "(", ")", true, false);
				if (innerClose >= 0 && src[innerClose + 1] === ")") {
					scanArithInOrder(src.slice(i + 3, innerClose), ctx, depth + 1, quote === '"');
					if (collectStripped) {
						if (isAdjoined(i - 1, innerClose + 2)) ctx.onAssignTarget("*");
						stripped += " $ ";
					}
					i = innerClose + 1;
					continue;
				}
			}
			const close = findBalancedClose(src, i + 2, "(", ")", true, true);
			if (close < 0) return failUnclosed("unclosed command substitution");
			ctx.onNestedScript?.(src.slice(i + 2, close));
			if (collectStripped) {
				ctx.onAssignTarget("*");
				stripped += " $ ";
			}
			i = close;
			continue;
		}
		if (ch === "$" && src[i + 1] === "[") {
			dollar = false;
			const close = findBalancedClose(src, i + 2, "[", "]", true, false);
			if (close < 0) return failUnclosed("unclosed arithmetic expansion");
			scanArithInOrder(src.slice(i + 2, close), ctx, depth + 1, quote === '"');
			if (collectStripped) {
				if (isAdjoined(i - 1, close + 1)) ctx.onAssignTarget("*");
				stripped += " $ ";
			}
			i = close;
			continue;
		}
		if (allowProcess && quote === "" && (ch === "<" || ch === ">") && src[i + 1] === "(") {
			dollar = false;
			const close = findBalancedClose(src, i + 2, "(", ")", true, true);
			if (close < 0) return failUnclosed("unclosed process substitution");
			ctx.onNestedScript?.(src.slice(i + 2, close));
			if (collectStripped) stripped += " $ ";
			i = close;
			continue;
		}
		if (collectStripped && ch === "$") {
			const nxt = src[i + 1] ?? "";
			const nm = /^[A-Za-z_]\w*/u.exec(src.slice(i + 1));
			if (/[0-9@*\-'"]/.test(nxt)) ctx.onAssignTarget("*");
			else if (nm) {
				if (isAdjoined(i - 1, i + 1 + nm[0].length)) ctx.onAssignTarget("*");
			} else if (/[?$#!]/.test(nxt)) {
				if (isAdjoined(i - 1, i + 2)) ctx.onAssignTarget("*");
				stripped += ch + nxt;
				i++;
				continue;
			}
		}
		if (quote === '"') {
			if (ch === '"') quote = "";
			if (collectStripped) stripped += ch;
			continue;
		}
		if (ch === '"') {
			quote = '"';
			dollar = false;
		} else if (!suppressSingle && ch === "'") {
			inDS = dollar;
			quote = "'";
			dollar = false;
		} else dollar = ch === "$";
		if (collectStripped) stripped += ch;
	}
	return stripped;
}

function scanArithVarValue(
	ident: string,
	ctx: WordScanCtx,
	depth: number,
	bound = lookupShellVarBinding(ctx.vars, ident, ctx.envCleared),
): void {
	if (ctx.seenArithVars.has(ident)) return;
	if (bound?.kind === "unknown") {
		if (!bound.numeric) ctx.onAssignTarget("*");
	} else if (bound?.kind === "set" && !/^\s*(?:[+-]?\d+)?\s*$/.test(bound.value)) {
		if (/^[+-]|[+-]$/.test(bound.value.trim())) ctx.onAssignTarget("*");
		ctx.seenArithVars.add(ident);
		scanArithInOrder(bound.value, ctx, depth + 1, false);
	}
}

function scanArithInOrder(expr: string, ctx: WordScanCtx, depth = 0, inDouble = false): void {
	if (depth > 32) {
		ctx.onAssignTarget("*");
		return;
	}
	const stripped = scanWordInOrder(expr, ctx, depth + 1, inDouble, inDouble, false, true);
	const assignedNames: string[] = [];
	const readIdents: string[] = [];
	let after = stripped.replace(ARITH_LHS_ASSIGN_RE, (_m, name: string, sub: string | undefined, op: string) => {
		assignedNames.push(name);
		if (op !== "=") readIdents.push(name);
		if (sub) scanArithInOrder(sub, ctx, depth + 1, inDouble);
		return " ";
	});
	after = after.replace(ARITH_PREFIX_INC_RE, (_m, name: string, sub?: string) => {
		assignedNames.push(name);
		readIdents.push(name);
		if (sub) scanArithInOrder(sub, ctx, depth + 1, inDouble);
		return " ";
	});
	const hasResidualAssign = ARITH_HAS_ASSIGN_RE.test(after) || /\$\w+\$|\w\$\w/.test(after);
	for (const m of after.matchAll(ARITH_IDENT_RE)) readIdents.push(m[1]!);
	for (const ident of readIdents) scanArithVarValue(ident, ctx, depth);
	for (const name of assignedNames) ctx.onAssignTarget(name, true);
	if (hasResidualAssign) ctx.onAssignTarget("*");
}

export function dropTouchedVars(s: ShellWalkState, bt: Set<string>): void {
	if (bt.has("*")) poisonShellWalkState(s);
	else for (const n of [...bt]) invalidateAssignTarget(n, s, bt);
}

function invalidateAssignTarget(target: string, ts: ShellWalkState, touched?: Set<string>, numeric = false): void {
	if (target === "*") {
		poisonShellWalkState(ts, touched);
		return;
	}
	const ref = resolveNamerefTarget(ts.namerefs, target);
	if (ref.poisonAll) {
		poisonShellWalkState(ts, touched);
		ts.vars.set(target, unknownBinding("unknown"));
		touched?.add(target);
		return;
	}
	const keepNum = numeric && !ref.isRef && !ts.transformed.has(target) && !ts.transformed.has("*");
	ts.vars.set(target, unknownBinding("unknown", keepNum));
	touched?.add(target);
	if (ref.isRef) {
		ts.vars.set(ref.target, unknownBinding("unknown"));
		touched?.add(ref.target);
	}
}

function makeWordScanCtx(ts: ShellWalkState, touched?: Set<string>, hooks?: WordExpansionHooks): WordScanCtx {
	const mutate = hooks?.mutate !== false;
	return {
		vars: ts.vars,
		envCleared: ts.envCleared,
		onAssignTarget: mutate ? (t, numeric) => invalidateAssignTarget(t, ts, touched, numeric) : () => {},
		onNestedScript: hooks?.onNestedScript,
		onUnresolved: hooks?.onUnresolved,
		seenArithVars: new Set(),
	};
}

function runTrackedScan(
	ts: ShellWalkState,
	touched: Set<string> | undefined,
	hooks: WordExpansionHooks | undefined,
	scan: (ctx: WordScanCtx) => void,
): boolean {
	let mutated = false;
	const baseCtx = makeWordScanCtx(ts, touched, hooks);
	scan({
		...baseCtx,
		onAssignTarget: (t, numeric) => {
			mutated = true;
			baseCtx.onAssignTarget(t, numeric);
		},
	});
	return mutated;
}

export function applyWordExpansionsInOrder(
	word: ShellToken | string,
	ts: ShellWalkState,
	touched?: Set<string>,
	hooks?: WordExpansionHooks,
): boolean {
	const raw = typeof word === "string" ? word : (word.raw ?? word.value);
	if (!/[$`]|<\(|>\(/.test(raw)) return false;
	return runTrackedScan(ts, touched, hooks, (ctx) =>
		scanWordInOrder(stripPosixLineContinuations(raw), ctx, 0, false, false, true, false),
	);
}

export function applyArithAssignMutations(
	expr: string,
	ts: ShellWalkState,
	touched?: Set<string>,
	hooks?: WordExpansionHooks,
): boolean {
	return runTrackedScan(ts, touched, hooks, (ctx) =>
		scanArithInOrder(stripPosixLineContinuations(expr), ctx, 0, false),
	);
}

export function applyShellPrefixes(
	prefix: readonly ShellPrefixAssignment[],
	ts: ShellWalkState,
	scratchDirs: readonly string[],
	touched: Set<string> | undefined,
	commitVars: boolean,
	hooks?: WordExpansionHooks,
): void {
	for (const p of prefix) {
		if (p.subscript) applyArithAssignMutations(p.subscript, ts, touched, hooks);
		applyWordExpansionsInOrder(p.rawValue ?? p.value, ts, touched, hooks);
		const ref = resolveNamerefTarget(ts.namerefs, p.name);
		const target = ref.poisonAll ? "*" : ref.isRef ? ref.target : p.name;
		if (ts.integerVars.has(target) || ts.integerVars.has("*")) applyArithAssignMutations(p.value, ts, touched, hooks);
		if (commitVars)
			applyShellAssignment(
				p.name,
				p.value,
				ts,
				scratchDirs,
				touched,
				p.rawValue,
				p.append,
				ts.vars,
				undefined,
				Boolean(p.subscript),
			);
	}
}

const MAX_MAPFILE_CALLBACK_PASSES = 8;

export function runMapfileCallback(
	cb: ExpandedShellArg | undefined,
	ts: ShellWalkState,
	t: Set<string> | undefined,
	why: string | undefined,
	classify: (cmd: string, state: ShellWalkState) => EdgeOperation[] | undefined,
	ops: EdgeOperation[],
	canContinue: () => boolean,
): void {
	const fail = (op: string, msg: string) => {
		poisonShellWalkState(ts, t);
		[ts.cwd, ts.physical, ts.allexport] = [UNKNOWN_CWD, "unknown", "unknown"];
		ops.push({ class: "settings.authority", operation: op, reason: `${msg} (Tier 1)` });
	};
	if (!cb || cb.unresolved || why) {
		fail(cb?.value ?? "mapfile", why ?? "mapfile callback is unresolved");
		return;
	}
	const cbCmd = `${cb.value} "$?" "$?"`;
	for (let pass = 0; pass < MAX_MAPFILE_CALLBACK_PASSES; pass++) {
		if (!canContinue()) {
			fail(cbCmd, "mapfile callback budget exceeded");
			return;
		}
		const next = cloneShellWalkState(ts);
		const cbOps = classify(cbCmd, next);
		if (cbOps === undefined) {
			fail(cbCmd, "mapfile callback could not be classified");
			return;
		}
		ops.push(...cbOps);
		if (!canContinue()) {
			fail(cbCmd, "mapfile callback budget exceeded");
			return;
		}
		const merged = mergeShellWalkStates(ts, next, t);
		if (shellWalkStatesEqual(ts, merged)) return;
		assignShellWalkState(ts, merged);
	}
	fail(cbCmd, "mapfile callback did not converge");
}

export function applyShellDeclBuiltin(
	cmdName: string,
	args: readonly ExpandedShellArg[],
	ts: ShellWalkState,
	scratchDirs: readonly string[],
	touched: Set<string> | undefined,
	allowUnset: boolean,
	hooks?: WordExpansionHooks & {
		readonly onMapfileCallback?: (cb: ExpandedShellArg | undefined, reason?: string) => void;
	},
): void {
	const poisonAll = () => poisonShellWalkState(ts, touched);
	const redecl = /^(?:declare|local|typeset)$/u.test(cmdName);
	const isDecl = cmdName === "export" || cmdName === "readonly" || redecl;
	let [sawF, sawV, sawN, readVar, declTransform] = [false, false, false, false, false];
	let [declExport, declNameref, declInt] = [cmdName === "export" ? true : undefined, undefined, undefined] as [
		boolean | undefined,
		boolean | undefined,
		boolean | undefined,
	];
	const isProtected = (name: string) => ts.transformed.has(name) || ts.transformed.has("*");
	const targetOf = (lhs: string) => {
		const ref = resolveNamerefTarget(ts.namerefs, lhs);
		return ref.poisonAll ? "*" : ref.isRef ? ref.target : lhs;
	};
	const isIntLhs = (lhs: string) => {
		if (declInt !== undefined) return declInt;
		const target = targetOf(lhs);
		return target === "*" || ts.integerVars.has(target) || ts.integerVars.has("*");
	};
	const updateIntAttr = (lhs: string) => {
		if (!redecl || declInt === undefined) return;
		const target = targetOf(lhs);
		if (declInt) ts.integerVars.add(target);
		else if (!ts.integerVars.has("*")) ts.integerVars.delete(target);
	};
	const markUnknown = (name: string, exp?: ShellVarExport) => {
		ts.vars.set(name, unknownBinding(exp ?? ts.vars.get(name)?.exported ?? "unknown"));
		touched?.add(name);
	};
	const drop = (arg: ExpandedShellArg, flagLen = 0, expOverride?: ShellVarExport) => {
		if (cmdName === "read") readVar = true;
		if (arg.unresolved) return poisonAll();
		const resolved = flagLen > 0 ? arg.value.slice(flagLen) : arg.value;
		if (!/^[A-Za-z_]\w*(?:\[[^\]]*\])?$/u.test(resolved)) {
			if (arg.expanded) poisonAll();
			return;
		}
		if (resolved.includes("[")) {
			const open = resolved.indexOf("[");
			const close = resolved.lastIndexOf("]");
			if (close > open) applyArithAssignMutations(resolved.slice(open + 1, close), ts, touched, hooks);
		}
		const name = resolved.replace(/\[.*$/u, "");
		if (cmdName === "unset" && sawN) {
			if (resolved.includes("[")) return poisonAll();
			if (!isProtected(name)) ts.namerefs.delete(name);
			markUnknown(name, expOverride);
			return;
		}
		const ref = resolveNamerefTarget(ts.namerefs, name);
		if (ref.poisonAll) {
			poisonAll();
			markUnknown(name, "unknown");
			return;
		}
		if (cmdName === "unset" && !resolved.includes("[")) {
			const target = ref.isRef ? ref.target : name;
			if (isProtected(target)) markUnknown(target, expOverride);
			else ts.vars.set(target, unsetBinding(false));
			if (!ts.integerVars.has("*")) ts.integerVars.delete(target);
			touched?.add(target);
			return;
		}
		markUnknown(name, ref.isRef ? "unknown" : expOverride);
		if (ref.isRef) {
			markUnknown(ref.target, "unknown");
			if (declTransform) ts.transformed.add(ref.target);
		}
	};
	const markExport = (name: string, exported: boolean) => {
		const ref = resolveNamerefTarget(ts.namerefs, name);
		if (ref.poisonAll) {
			poisonAll();
			markUnknown(name, "unknown");
			return;
		}
		if (ref.isRef) {
			markUnknown(name, "unknown");
			markUnknown(ref.target, "unknown");
			return;
		}
		const prev = ts.vars.get(name);
		if (prev?.kind === "set") ts.vars.set(name, setBinding(prev.value, exported));
		else if (prev?.kind === "unset") ts.vars.set(name, unsetBinding(exported));
		else ts.vars.set(name, unknownBinding(exported));
		touched?.add(name);
	};
	const assignDecl = (name: string, val: string, raw: string | undefined, append: boolean, exp?: boolean) =>
		applyShellAssignment(name, val, ts, scratchDirs, touched, raw, append, ts.vars, exp);
	if (cmdName === "let") {
		for (let j = 1, end = false; j < args.length; j++) {
			const arg = args[j]!;
			if (!end && arg.value === "--") end = true;
			else if (arg.unresolved) {
				poisonAll();
				return;
			} else applyArithAssignMutations(arg.value, ts, touched, hooks);
		}
		return;
	}
	if (cmdName === "mapfile" || cmdName === "readarray") {
		let sawTarget = false;
		const callbacks: ExpandedShellArg[] = [];
		for (let j = 1, end = false; j < args.length; j++) {
			const arg = args[j]!;
			const a = arg.value;
			if (!end && a === "--") end = true;
			else if (!end && arg.unresolved) {
				poisonAll();
				hooks?.onMapfileCallback?.(undefined, "mapfile option is unresolved");
				return;
			} else if (!end && a.startsWith("-") && a.length > 1) {
				for (let k = 1; k < a.length; k++) {
					const opt = a[k]!;
					if ("dnOsuCc".includes(opt)) {
						const attached = a.slice(k + 1);
						const valArg = attached ? { ...arg, value: attached } : args[++j];
						if (valArg?.maySplit) {
							poisonAll();
							hooks?.onMapfileCallback?.(undefined, `mapfile -${opt} argument may split`);
							return;
						}
						if (opt === "C" && valArg && (valArg.unresolved || valArg.value !== "")) callbacks.push(valArg);
						break;
					}
				}
			} else {
				drop(arg);
				sawTarget = true;
			}
		}
		if (!sawTarget) drop(toExpandedArg("MAPFILE"));
		for (const cb of callbacks) hooks?.onMapfileCallback?.(cb);
		return;
	}
	if (cmdName === "getopts") {
		const idx = args[1]?.value === "--" ? 2 : 1;
		if (args[idx]?.unresolved || !args[idx + 1]) {
			poisonAll();
			return;
		}
		drop(args[idx + 1]!);
		drop(toExpandedArg("OPTIND"));
		drop(toExpandedArg("OPTARG"));
		return;
	}
	for (let j = 1, end = false; j < args.length; j++) {
		const arg = args[j]!;
		const a = arg.value;
		const pv = cmdName === "printf" && !end && a.startsWith("-v");
		if (!end && a === "--") end = true;
		else if (pv && a.length === 2 && args[j + 1]) drop(args[++j]!);
		else if (pv && a.length > 2) drop(arg, 2);
		else if (cmdName === "printf") {
			if ((!end || arg.maySplit) && arg.unresolved) poisonAll();
			else if (arg.unresolved || PRINTF_PCT_N_RE.test(a)) for (let k = j + 1; k < args.length; k++) drop(args[k]!);
			break;
		} else if (!end && cmdName === "read" && a.startsWith("-") && a.length > 1) {
			if (arg.unresolved) poisonAll();
			for (let k = 1; k < a.length; k++) {
				const ch = a[k]!;
				if (ch === "a" || "dinNptu".includes(ch)) {
					if (ch === "a" && a.slice(k + 1)) drop(arg, k + 1);
					else if (ch === "a" && args[j + 1]) drop(args[++j]!);
					else if (ch !== "a" && k + 1 === a.length) j++;
					break;
				}
			}
		} else if (!end && isDecl && /^[+-][A-Za-z]+$/.test(a) && !arg.unresolved) {
			if (cmdName === "export") [sawN, sawF] = [sawN || a.includes("n"), sawF || a.includes("f")];
			else if (cmdName === "readonly") {
				sawF ||= a.includes("f");
				if (a[0] === "-" && /[Aa]/.test(a)) declTransform = true;
			} else {
				if (a.includes("x")) declExport = a[0] === "-";
				if (a.includes("n")) declNameref = a[0] === "-";
				if (a.includes("i")) declInt = a[0] === "-";
				if (a[0] === "-" && /[iluAar]/.test(a)) declTransform = true;
				if (a.includes("f") || a.includes("F")) sawF = true;
			}
		} else if (!end && a.startsWith("-")) {
			if (arg.unresolved) poisonAll();
			else if (cmdName === "unset")
				[sawF, sawV, sawN] = [sawF || a.includes("f"), sawV || a.includes("v"), sawN || a.includes("n")];
		} else if (isDecl) {
			if ((cmdName === "export" || cmdName === "readonly" || redecl) && sawF) continue;
			const effExport = cmdName === "export" ? !sawN : declExport;
			const rawAssign =
				arg.raw !== undefined ? parseShellPrefixAssign(stripPosixLineContinuations(arg.raw)) : undefined;
			if (arg.unresolved) {
				if (rawAssign && !arg.maySplit && allowUnset) {
					if (rawAssign.subscript) applyArithAssignMutations(rawAssign.subscript, ts, touched, hooks);
					const lhs = rawAssign.name;
					const intLhs = !(redecl && declNameref === true) && isIntLhs(lhs);
					if (redecl && declNameref === true) {
						ts.namerefs.set(lhs, "unknown");
						markUnknown(lhs, effExport);
						if (declTransform) ts.transformed.add(lhs);
					} else if (rawAssign.append || declTransform || rawAssign.subscript !== undefined || intLhs) {
						if (intLhs) applyArithAssignMutations(rawAssign.value, ts, touched, hooks);
						updateIntAttr(lhs);
						drop({ ...arg, value: lhs, unresolved: false }, 0, effExport);
						if (declTransform || cmdName === "readonly") ts.transformed.add(lhs);
					} else {
						if (redecl && declNameref === false && !isProtected(lhs)) ts.namerefs.delete(lhs);
						updateIntAttr(lhs);
						assignDecl(lhs, rawAssign.value, rawAssign.value, false, effExport);
						if (cmdName === "readonly") ts.transformed.add(lhs);
					}
				} else poisonAll();
				continue;
			}
			const m = SHELL_PREFIX_ASSIGN_RE.exec(a);
			const subAssign = !m ? parseShellPrefixAssign(a) : undefined;
			if (redecl && declNameref === true) {
				const lhs = m ? m[1]! : /^[A-Za-z_]\w*$/u.test(a) ? a : undefined;
				if (!lhs) {
					if (arg.expanded) poisonAll();
					continue;
				}
				const rhs = m && m[2] !== "+" ? m[3]! : undefined;
				const target = rhs && /^[A-Za-z_]\w*$/u.test(rhs) && rhs !== lhs ? rhs : "unknown";
				ts.namerefs.set(lhs, target);
				markUnknown(lhs, effExport);
				if (effExport !== undefined) {
					if (target !== "unknown") markUnknown(target, "unknown");
					else poisonAll();
				}
				if (declTransform) ts.transformed.add(target !== "unknown" ? target : "*");
				continue;
			}
			if (redecl && declNameref === false) {
				const lhs = m ? m[1]! : /^[A-Za-z_]\w*(?:\[[^\]]*\])?$/u.test(a) ? a.replace(/\[.*$/u, "") : undefined;
				if (lhs && !isProtected(lhs)) ts.namerefs.delete(lhs);
			}
			const assignLhs = m ? m[1]! : subAssign?.name;
			const intLhs = assignLhs !== undefined && isIntLhs(assignLhs);
			if (
				m &&
				allowUnset &&
				!declTransform &&
				!intLhs &&
				(!arg.expanded || (rawAssign && rawAssign.subscript === undefined))
			) {
				const isAppend = m[2] === "+";
				updateIntAttr(m[1]!);
				if (arg.raw !== undefined && !rawAssign) drop({ ...arg, value: m[1]! }, 0, effExport);
				else assignDecl(m[1]!, m[3]!, rawAssign?.value, isAppend, effExport);
				if (cmdName === "readonly") ts.transformed.add(m[1]!);
			} else if (m || subAssign || /^[A-Za-z_]\w*\+=/u.test(a)) {
				if (intLhs && (m || subAssign)) applyArithAssignMutations(m ? m[3]! : subAssign!.value, ts, touched, hooks);
				if (subAssign?.subscript) applyArithAssignMutations(subAssign.subscript, ts, touched, hooks);
				const target = subAssign ? subAssign.name : a.replace(/\+?=.*/su, "");
				if (/^[A-Za-z_]\w*(?:\[[^\]]*\])?$/u.test(target)) {
					updateIntAttr(target.replace(/\[.*$/u, ""));
					drop({ ...arg, value: target }, 0, effExport);
					if (declTransform || cmdName === "readonly") ts.transformed.add(target.replace(/\[.*$/u, ""));
				} else if (arg.expanded) poisonAll();
			} else if (/^[A-Za-z_]\w*$/u.test(a)) {
				updateIntAttr(a);
				if (effExport !== undefined && !declTransform) markExport(a, effExport);
				else if (redecl || declTransform || (cmdName === "export" && a === "CDPATH")) drop(arg, 0, effExport);
				if (declTransform || cmdName === "readonly") ts.transformed.add(a);
			}
		} else if (cmdName !== "unset" || (!(sawF && sawV) && !sawF)) drop(arg);
	}
	if (cmdName === "read" && !readVar) drop(toExpandedArg("REPLY"));
}
