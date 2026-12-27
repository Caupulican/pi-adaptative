/** POSIX shell walk state, nameref/transform lattice, env/inline-shell peelers, assign mutations, and decl builtins. */
import type { ShellToken } from "../../kernel/tool-contracts/shell-command-parser.ts";
import { commandBasename } from "./edge-policy.ts";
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
	/(?<![A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[([^\]]*)\]\s*)?(?:<<=|>>=|[+\-*/%&^|]=|=(?!=)|\+\+|--)/g;
const ARITH_PREFIX_INC_RE = /(?:\+\+|--)\s*([A-Za-z_][A-Za-z0-9_]*)(?:\s*\[([^\]]*)\])?(?![A-Za-z0-9_])/g;

export type ShellWalkState = {
	cwd: string;
	readonly vars: ShellVarMap;
	readonly namerefs: Map<string, string | "unknown">;
	readonly transformed: Set<string>;
	physical?: boolean | "unknown";
	envCleared?: boolean;
	allexport?: boolean | "unknown";
};

export const cloneShellWalkState = (c: ShellWalkState): ShellWalkState => ({
	cwd: c.cwd,
	vars: new Map(c.vars),
	namerefs: new Map(c.namerefs),
	transformed: new Set(c.transformed),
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
	return {
		cwd: a.cwd === b.cwd ? a.cwd : UNKNOWN_CWD,
		physical: a.physical === b.physical ? a.physical : "unknown",
		envCleared: a.envCleared === b.envCleared ? a.envCleared : false,
		allexport: a.allexport === b.allexport ? a.allexport : "unknown",
		vars: mergeShellVarMaps(a.vars, b.vars, touched),
		namerefs: mergeNamerefs(a.namerefs, b.namerefs),
		transformed,
	};
}

export function assignShellWalkState(dst: ShellWalkState, src: ShellWalkState): void {
	[dst.cwd, dst.physical, dst.envCleared, dst.allexport] = [src.cwd, src.physical, src.envCleared, src.allexport];
	dst.vars.clear();
	for (const [k, v] of src.vars) dst.vars.set(k, v);
	dst.namerefs.clear();
	for (const [k, v] of src.namerefs) dst.namerefs.set(k, v);
	dst.transformed.clear();
	for (const k of src.transformed) dst.transformed.add(k);
}

export function poisonShellWalkState(ts: ShellWalkState, touched?: Set<string>): void {
	poisonVarMap(ts.vars, touched);
	ts.namerefs.set("*", "unknown");
	ts.transformed.add("*");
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
	return { cwd, vars, namerefs: new Map(), transformed: new Set(), envCleared, allexport, physical };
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

function findBalancedClose(src: string, start: number, open: string, close: string, allowSingle: boolean): number {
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
		if (q === '"') {
			if (ch === '"') q = "";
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

function scanWordMutations(
	src: string,
	targets: Set<string>,
	depth: number,
	initInDouble: boolean,
	suppressSingle: boolean,
	collectStripped: boolean,
): string {
	if (depth > 32) {
		targets.add("*");
		return " $ ";
	}
	let [quote, inDS, dollar, stripped] = [initInDouble ? '"' : "", false, false, ""] as [
		"" | "'" | '"',
		boolean,
		boolean,
		string,
	];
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
			if (collectStripped) stripped += " $ ";
			i = close < 0 ? src.length : close;
			continue;
		}
		if (ch === "$" && src[i + 1] === "{") {
			dollar = false;
			const curInDouble = quote === '"';
			const close = findBalancedClose(src, i + 2, "{", "}", !curInDouble && !suppressSingle);
			if (close < 0) {
				targets.add("*");
				return collectStripped ? `${stripped} $ ` : "";
			}
			const body = src.slice(i + 2, close);
			if (/^[ \t\n|]/u.test(body)) targets.add("*");
			else {
				const hasPrefix = body[0] === "#" || body[0] === "!";
				const rest = hasPrefix ? body.slice(1) : body;
				const nm = /^[A-Za-z_][A-Za-z0-9_]*/u.exec(rest);
				if (nm) {
					const name = nm[0];
					let pos = name.length;
					if (rest[pos] === "[") {
						const subEnd = findBalancedClose(rest, pos + 1, "[", "]", !curInDouble && !suppressSingle);
						if (subEnd < 0) targets.add("*");
						else {
							collectArithAssignTargets(rest.slice(pos + 1, subEnd), targets, depth + 1, curInDouble);
							pos = subEnd + 1;
						}
					}
					const [op, op2] = [rest[pos], rest[pos + 1]];
					if (!hasPrefix && (op === "=" || (op === ":" && op2 === "="))) {
						targets.add(name);
						const rhsStart = op === "=" ? pos + 1 : pos + 2;
						scanWordMutations(
							rest.slice(rhsStart),
							targets,
							depth + 1,
							curInDouble,
							suppressSingle || curInDouble,
							false,
						);
					} else if (op === ":" && !"-+?=".includes(op2 ?? "")) {
						collectArithAssignTargets(rest.slice(pos + 1), targets, depth + 1, curInDouble);
					} else if (op !== undefined) {
						scanWordMutations(
							rest.slice(pos + 1),
							targets,
							depth + 1,
							curInDouble,
							suppressSingle || curInDouble,
							false,
						);
					}
				} else {
					scanWordMutations(rest, targets, depth + 1, curInDouble, suppressSingle || curInDouble, false);
				}
			}
			if (collectStripped) stripped += " $ ";
			i = close;
			continue;
		}
		if (ch === "$" && src[i + 1] === "(") {
			dollar = false;
			if (src[i + 2] === "(") {
				const innerClose = findBalancedClose(src, i + 3, "(", ")", true);
				if (innerClose >= 0 && src[innerClose + 1] === ")") {
					collectArithAssignTargets(src.slice(i + 3, innerClose), targets, depth + 1, quote === '"');
					if (collectStripped) stripped += " $ ";
					i = innerClose + 1;
					continue;
				}
			}
			const close = findBalancedClose(src, i + 2, "(", ")", true);
			if (collectStripped) stripped += " $ ";
			i = close < 0 ? src.length : close;
			continue;
		}
		if (ch === "$" && src[i + 1] === "[") {
			dollar = false;
			const close = findBalancedClose(src, i + 2, "[", "]", true);
			if (close < 0) {
				targets.add("*");
				return collectStripped ? `${stripped} $ ` : "";
			}
			collectArithAssignTargets(src.slice(i + 2, close), targets, depth + 1, quote === '"');
			if (collectStripped) stripped += " $ ";
			i = close;
			continue;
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

export function collectArithAssignTargets(expr: string, targets: Set<string>, depth = 0, inDouble = false): void {
	if (depth > 32) {
		targets.add("*");
		return;
	}
	const stripped = scanWordMutations(expr, targets, depth + 1, inDouble, inDouble, true);
	if (!ARITH_HAS_ASSIGN_RE.test(stripped)) return;
	let after = stripped.replace(ARITH_LHS_ASSIGN_RE, (_m, name: string, sub?: string) => {
		targets.add(name);
		if (sub) collectArithAssignTargets(sub, targets, depth + 1, inDouble);
		return " ";
	});
	after = after.replace(ARITH_PREFIX_INC_RE, (_m, name: string, sub?: string) => {
		targets.add(name);
		if (sub) collectArithAssignTargets(sub, targets, depth + 1, inDouble);
		return " ";
	});
	if (ARITH_HAS_ASSIGN_RE.test(after)) targets.add("*");
}

export function collectWordAssignTargets(raw: string): string[] {
	if (!/[$`]/.test(raw)) return [];
	const targets = new Set<string>();
	scanWordMutations(stripPosixLineContinuations(raw), targets, 0, false, false, false);
	return [...targets];
}

function invalidateAssignTarget(target: string, ts: ShellWalkState, touched?: Set<string>): void {
	if (target === "*") {
		poisonShellWalkState(ts, touched);
		return;
	}
	const ref = resolveNamerefTarget(ts.namerefs, target);
	if (ref.poisonAll) {
		poisonShellWalkState(ts, touched);
		return;
	}
	ts.vars.set(target, unknownBinding("unknown"));
	touched?.add(target);
	if (ref.isRef) {
		ts.vars.set(ref.target, unknownBinding("unknown"));
		touched?.add(ref.target);
	}
}

export function applyRawAssignMutations(raw: string, ts: ShellWalkState, touched?: Set<string>): boolean {
	const targets = collectWordAssignTargets(raw);
	for (const t of targets) invalidateAssignTarget(t, ts, touched);
	return targets.length > 0;
}

export function applyArithAssignMutations(expr: string, ts: ShellWalkState, touched?: Set<string>): boolean {
	const targets = new Set<string>();
	collectArithAssignTargets(stripPosixLineContinuations(expr), targets);
	for (const t of targets) invalidateAssignTarget(t, ts, touched);
	return targets.size > 0;
}

export function applyShellPrefixes(
	prefix: readonly ShellPrefixAssignment[],
	ts: ShellWalkState,
	scratchDirs: readonly string[],
	touched: Set<string> | undefined,
	commitVars: boolean,
	onToken?: (token: ShellToken) => void,
): void {
	for (const p of prefix) {
		if (p.rawToken) onToken?.(p.rawToken);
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
		applyRawAssignMutations(p.rawValue ?? p.value, ts, touched);
		if (p.subscript) applyArithAssignMutations(p.subscript, ts, touched);
	}
}

export function applyWordAssignMutations(
	words: readonly (ShellToken | string)[],
	ts: ShellWalkState,
	touched?: Set<string>,
): boolean {
	let mutated = false;
	for (const w of words) {
		const raw = typeof w === "string" ? w : (w.raw ?? w.value);
		if (applyRawAssignMutations(raw, ts, touched)) mutated = true;
	}
	return mutated;
}

export function applyShellDeclBuiltin(
	cmdName: string,
	args: readonly ExpandedShellArg[],
	ts: ShellWalkState,
	scratchDirs: readonly string[],
	touched: Set<string> | undefined,
	allowUnset: boolean,
): void {
	const poisonAll = () => poisonShellWalkState(ts, touched);
	const redecl = /^(?:declare|local|typeset)$/u.test(cmdName);
	const isDecl = cmdName === "export" || cmdName === "readonly" || redecl;
	let [sawF, sawV, sawN, readVar, declTransform] = [false, false, false, false, false];
	let [declExport, declNameref] = [cmdName === "export" ? true : undefined, undefined] as [
		boolean | undefined,
		boolean | undefined,
	];
	const isProtected = (name: string) => ts.transformed.has(name) || ts.transformed.has("*");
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
			if (close > open) applyArithAssignMutations(resolved.slice(open + 1, close), ts, touched);
		}
		const name = resolved.replace(/\[.*$/u, "");
		if (cmdName === "unset" && sawN) {
			if (resolved.includes("[")) return poisonAll();
			if (!isProtected(name)) ts.namerefs.delete(name);
			markUnknown(name, expOverride);
			return;
		}
		const ref = resolveNamerefTarget(ts.namerefs, name);
		if (ref.poisonAll) return poisonAll();
		if (cmdName === "unset" && !resolved.includes("[")) {
			const target = ref.isRef ? ref.target : name;
			if (isProtected(target)) markUnknown(target, expOverride);
			else ts.vars.set(target, unsetBinding(false));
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
		if (ref.poisonAll) return poisonAll();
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
			} else applyArithAssignMutations(arg.value, ts, touched);
		}
		return;
	}
	if (cmdName === "mapfile" || cmdName === "readarray") {
		let sawTarget = false;
		for (let j = 1, end = false; j < args.length; j++) {
			const arg = args[j]!;
			const a = arg.value;
			if (!end && a === "--") end = true;
			else if (!end && a.startsWith("-") && a.length > 1) {
				if (arg.unresolved) {
					poisonAll();
					return;
				}
				for (let k = 1; k < a.length; k++) {
					if ("dnOsuCc".includes(a[k]!)) {
						if (k + 1 === a.length) j++;
						break;
					}
				}
			} else {
				drop(arg);
				sawTarget = true;
			}
		}
		if (!sawTarget) drop(toExpandedArg("MAPFILE"));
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
			if (end) break;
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
					if (rawAssign.subscript) applyArithAssignMutations(rawAssign.subscript, ts, touched);
					const lhs = rawAssign.name;
					if (redecl && declNameref === true) {
						ts.namerefs.set(lhs, "unknown");
						markUnknown(lhs, effExport);
						if (declTransform) ts.transformed.add(lhs);
					} else if (rawAssign.append || declTransform || rawAssign.subscript !== undefined) {
						drop({ ...arg, value: lhs, unresolved: false }, 0, effExport);
						if (declTransform || cmdName === "readonly") ts.transformed.add(lhs);
					} else {
						if (redecl && declNameref === false && !isProtected(lhs)) ts.namerefs.delete(lhs);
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
			if (m && allowUnset && !declTransform && (!arg.expanded || (rawAssign && rawAssign.subscript === undefined))) {
				const isAppend = m[2] === "+";
				if (arg.raw !== undefined && !rawAssign) drop({ ...arg, value: m[1]! }, 0, effExport);
				else assignDecl(m[1]!, m[3]!, rawAssign?.value, isAppend, effExport);
				if (cmdName === "readonly") ts.transformed.add(m[1]!);
			} else if (m || subAssign || /^[A-Za-z_]\w*\+=/u.test(a)) {
				if (subAssign?.subscript) applyArithAssignMutations(subAssign.subscript, ts, touched);
				const target = subAssign ? subAssign.name : a.replace(/\+?=.*/su, "");
				if (/^[A-Za-z_]\w*(?:\[[^\]]*\])?$/u.test(target)) {
					drop({ ...arg, value: target }, 0, effExport);
					if (declTransform || cmdName === "readonly") ts.transformed.add(target.replace(/\[.*$/u, ""));
				} else if (arg.expanded) poisonAll();
			} else if (/^[A-Za-z_]\w*$/u.test(a)) {
				if (effExport !== undefined && !declTransform) markExport(a, effExport);
				else if (redecl || declTransform || (cmdName === "export" && a === "CDPATH")) drop(arg, 0, effExport);
				if (declTransform || cmdName === "readonly") ts.transformed.add(a);
			}
		} else if (cmdName !== "unset" || (!(sawF && sawV) && !sawF)) drop(arg);
	}
	if (cmdName === "read" && !readVar) drop(toExpandedArg("REPLY"));
}
