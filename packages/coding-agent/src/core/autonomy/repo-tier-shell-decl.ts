/** POSIX shell walk state, nameref/transform lattice, assign mutations, and decl builtins. */
import type { ShellCompoundNode, ShellToken } from "../../kernel/tool-contracts/shell-command-parser.ts";
import { type OptFlag, reconstructSimplePrintf } from "./repo-tier-shell-env.ts";
import {
	ARITH_PURE_INT_RE,
	applyShellAssignment,
	collectBindingCandidates,
	type ExpandedShellArg,
	expandCallerPosixWords,
	findBacktickClose,
	findBalancedClose,
	hasUnquotedGlob,
	isNumericBinding,
	lookupShellVarBinding,
	mergeShellVarMaps,
	parseShellPrefixAssign,
	parseSubscriptTarget,
	poisonVarMap,
	type ReadonlyShellVarMap,
	resolveEnvDir,
	resolveNamerefTarget,
	SHELL_PREFIX_ASSIGN_RE,
	type ShellPrefixAssignment,
	type ShellVarBinding,
	type ShellVarExport,
	type ShellVarMap,
	setBinding,
	shellVarBindingsEqual,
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
const VALUE_ASSIGN_BUILTINS_RE = /^(?:printf|read|mapfile|readarray|getopts)$/u;
const EARLY_EXIT_CMD_RE = /^(?:break|continue|return|eval|\.|source|exec|trap|mapfile|readarray)$/u;
const [MAX_LOOP_PASSES, MAX_FOR_ITEM_PROBES] = [6, 16];

export type ShellWalkState = {
	cwd: string;
	readonly vars: ShellVarMap;
	readonly namerefs: Map<string, string | "unknown">;
	readonly transformed: Set<string>;
	readonly integerVars: Set<string>;
	physical?: OptFlag;
	envCleared?: boolean;
	allexport?: OptFlag;
};

export const cloneShellWalkState = (c: ShellWalkState): ShellWalkState => ({
	...c,
	vars: new Map(c.vars),
	namerefs: new Map(c.namerefs),
	transformed: new Set(c.transformed),
	integerVars: new Set(c.integerVars),
});

export function mergeNamerefs(
	a: ReadonlyMap<string, string | "unknown">,
	b: ReadonlyMap<string, string | "unknown">,
): Map<string, string | "unknown"> {
	const out = new Map<string, string | "unknown">();
	for (const k of new Set([...a.keys(), ...b.keys()]))
		out.set(k, k !== "*" && a.has(k) && a.get(k) === b.get(k) ? a.get(k)! : "unknown");
	return out;
}

export function mergeShellWalkStates(a: ShellWalkState, b: ShellWalkState, touched?: Set<string>): ShellWalkState {
	return {
		cwd: a.cwd === b.cwd ? a.cwd : UNKNOWN_CWD,
		physical: a.physical === b.physical ? a.physical : "unknown",
		envCleared: a.envCleared === b.envCleared ? a.envCleared : false,
		allexport: a.allexport === b.allexport ? a.allexport : "unknown",
		vars: mergeShellVarMaps(a.vars, b.vars, touched),
		namerefs: mergeNamerefs(a.namerefs, b.namerefs),
		transformed: new Set([...a.transformed, ...b.transformed]),
		integerVars: new Set([...a.integerVars, ...b.integerVars]),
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
		if (ref.poisonAll) poisonShellWalkState(ts, touched);
		if (ref.poisonAll || ref.isRef) {
			ts.vars.set(name, unknownBinding("unknown"));
			if (!ref.poisonAll && ref.isRef) {
				ts.vars.set(ref.target, unknownBinding("unknown"));
				touched?.add(ref.target);
			}
			touched?.add(name);
			return;
		}
		const prev = ts.vars.get(name);
		const exp: ShellVarExport = prev?.exported === true || ts.allexport === true ? true : "unknown";
		const tainted =
			ts.transformed.has(name) || ts.transformed.has("*") || ts.integerVars.has(name) || ts.integerVars.has("*");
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
	for (const [k, av] of a.vars) if (!shellVarBindingsEqual(av, b.vars.get(k))) return false;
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
	shellOpts?: { readonly allexport?: OptFlag; readonly physical?: OptFlag },
): ShellWalkState {
	const vars: ShellVarMap = new Map(inlineVars);
	if (shell === "bash") vars.set("IFS", setBinding(" \t\n", false));
	else {
		const ifs = lookupShellVarBinding(inlineVars, "IFS", envCleared);
		if (ifs?.kind === "unknown" || (ifs?.kind === "set" && ifs.value !== " \t\n"))
			vars.set("IFS", unknownBinding("unknown"));
	}
	let allexport: OptFlag | undefined;
	let physical: OptFlag | undefined;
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

export type WordExpansionHooks = {
	readonly onNestedScript?: (script: string) => void;
	readonly onUnresolved?: (reason: string) => void;
	readonly mutate?: boolean;
};

interface WordScanCtx {
	readonly vars: ReadonlyShellVarMap;
	readonly namerefs: ReadonlyMap<string, string | "unknown">;
	readonly integerVars: ReadonlySet<string>;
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

const isArithSpliceRisk = (val: string, l: string, r: string): boolean => {
	const [lOp, rOp] = [/[+\-<>]/.test(l), /[+\-<>]/.test(r)];
	if (!lOp && !rOp) return false;
	if (/[$`\\'"]/.test(val)) return true;
	if (val === "") return l === r;
	return (lOp && val.startsWith(l)) || (rOp && val.endsWith(r));
};

function scanWordInOrder(
	src: string,
	ctx: WordScanCtx,
	depth: number,
	initInDouble: boolean,
	suppressSingle: boolean,
	allowProcess: boolean,
	collectStripped: boolean,
	inHereDoc = false,
): string {
	if (depth > 32) {
		ctx.onAssignTarget("*");
		return " $ ";
	}
	let quote: "" | "'" | '"' = initInDouble ? '"' : "";
	let [inDS, dollar, stripped] = [false, false, ""];
	const failUnclosed = (reason: string): string => {
		ctx.onAssignTarget("*");
		ctx.onUnresolved?.(reason);
		return collectStripped ? `${stripped} $ ` : "";
	};
	const scanInner = (sub: string, inDbl: boolean) =>
		scanWordInOrder(sub, ctx, depth + 1, inDbl, suppressSingle || inDbl, false, false);
	const isAdjoined = (before: number, after: number) => {
		const [l, r] = [src[before] ?? "", src[after] ?? ""];
		return /[\w$}\])'"\\]/.test(l) || /[\w$'"\\]/.test(r) || (l !== "" && l === r && "+-<>".includes(l));
	};
	for (let i = 0; i < src.length; i++) {
		const ch = src[i]!;
		const curInDouble = quote === '"' || inHereDoc;
		if (quote === "'") {
			if (inDS && ch === "\\" && i + 1 < src.length) {
				if (collectStripped) stripped += ch + src[i + 1]!;
				i++;
			} else {
				if (collectStripped && ch !== "'") stripped += ch;
				if (ch === "'") [quote, inDS] = ["", false];
			}
			continue;
		}
		if (ch === "\\" && i + 1 < src.length && (!inHereDoc || "\\$`".includes(src[i + 1]!))) {
			dollar = false;
			if (collectStripped)
				stripped += quote === '"' && !'"\\$`'.includes(src[i + 1]!) ? ch + src[i + 1]! : src[i + 1]!;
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
					const nameRef = resolveNamerefTarget(ctx.namerefs, name);
					if (!nameRef.poisonAll)
						for (const sub of nameRef.subscripts) scanArithInOrder(sub, ctx, depth + 1, curInDouble);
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
						if (baseOp !== "+" && !knownEmpty) scanArithVarValue(name, ctx, depth, preBound);
						if (baseOp === "+" ? !knownEmpty : !knownSet) {
							arithRhs = true;
							scanArithInOrder(rhs, ctx, depth + 1, curInDouble);
						}
						if (arithRhs && isArithSpliceRisk(rhs, src[i - 1] ?? "", src[close + 1] ?? ""))
							ctx.onAssignTarget("*");
						if (!arithRhs) scanInner(rhs, curInDouble);
						if (isAssignOp) ctx.onAssignTarget(name);
						safeArithSubst = true;
					} else if (isAssignOp) {
						const rhs = rest.slice(op === "=" ? pos + 1 : pos + 2);
						const ref = resolveNamerefTarget(ctx.namerefs, name);
						const target = ref.poisonAll ? "*" : ref.isRef ? ref.target : name;
						if (target === "*" || ctx.integerVars.has(target) || ctx.integerVars.has("*"))
							scanArithInOrder(rhs, ctx, depth + 1, curInDouble);
						else scanInner(rhs, curInDouble);
						ctx.onAssignTarget(name, target !== "*" && ctx.integerVars.has(target));
					} else if (op === "@" && op2 === "P") {
						ctx.onAssignTarget("*");
						ctx.onUnresolved?.("prompt expansion");
					} else if (op === ":" && (op2 === undefined || !"-+?=".includes(op2))) {
						scanArithInOrder(rest.slice(pos + 1), ctx, depth + 1, curInDouble);
					} else if (op !== undefined) {
						scanInner(rest.slice(pos + 1), curInDouble);
					} else if (!hasPrefix && !hasSub) emitName = name;
					else if (!collectStripped && body[0] === "!") emitName = name;
					else if (body[0] === "#") safeArithSubst = true;
				} else if (/^(?:[?$#!]|#[0-9])$/u.test(body)) safeArithSubst = true;
				else if (/^(?:[0-9]+|[@*])@P/u.test(rest)) {
					ctx.onAssignTarget("*");
					ctx.onUnresolved?.("prompt expansion");
				} else if (/^(?:[0-9]+|[@*]):(?![-+?=])/u.test(rest))
					scanArithInOrder(rest.slice(rest.indexOf(":") + 1), ctx, depth + 1, curInDouble);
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
				const innerClose = findBalancedClose(src, i + 3, "(", ")", !inHereDoc, false);
				if (innerClose >= 0 && src[innerClose + 1] === ")") {
					scanArithInOrder(src.slice(i + 3, innerClose), ctx, depth + 1, curInDouble);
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
			const close = findBalancedClose(src, i + 2, "[", "]", !inHereDoc, false);
			if (close < 0) return failUnclosed("unclosed arithmetic expansion");
			scanArithInOrder(src.slice(i + 2, close), ctx, depth + 1, curInDouble);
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
		if (ch === "$") {
			const nm = /^[A-Za-z_]\w*/u.exec(src.slice(i + 1));
			if (nm) {
				const r = resolveNamerefTarget(ctx.namerefs, nm[0]);
				if (!r.poisonAll) for (const sub of r.subscripts) scanArithInOrder(sub, ctx, depth + 1, curInDouble);
			}
			if (collectStripped) {
				const nxt = src[i + 1] ?? "";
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
		}
		if (quote === '"') {
			if (ch === '"') quote = "";
			else if (collectStripped) stripped += ch;
			continue;
		}
		if (!inHereDoc && ch === '"') [quote, dollar] = ['"', false];
		else if (!suppressSingle && ch === "'") [inDS, quote, dollar] = [dollar, "'", false];
		else {
			dollar = ch === "$";
			if (collectStripped) stripped += ch;
		}
	}
	return stripped;
}

function scanArithVarValue(ident: string, ctx: WordScanCtx, depth: number, explicitBound?: ShellVarBinding): void {
	const ref = resolveNamerefTarget(ctx.namerefs, ident);
	if (ref.poisonAll) {
		ctx.onAssignTarget("*");
		ctx.onUnresolved?.("arithmetic reads variable with unresolved nameref");
		return;
	}
	for (const sub of ref.subscripts) scanArithInOrder(sub, ctx, depth + 1, false);
	const key = ref.isRef ? ref.target : ident;
	if (ctx.seenArithVars.has(key)) return;
	const bound = (!ref.isRef && explicitBound) || lookupShellVarBinding(ctx.vars, key, ctx.envCleared);
	const scanVal = (v: string) => {
		if (/^[+\-<>]|[+\-<>]=?$/.test(v.trim())) ctx.onAssignTarget("*");
		scanArithInOrder(v, ctx, depth + 1, false);
	};
	if (bound?.kind === "unknown") {
		if (!bound.numeric) {
			if (bound.candidates?.length) {
				ctx.seenArithVars.add(key);
				for (const c of bound.candidates) scanVal(c);
			}
			ctx.onAssignTarget("*");
			ctx.onUnresolved?.(`arithmetic reads unknown non-numeric variable ${key}`);
		}
	} else if (bound?.kind === "set" && !ARITH_PURE_INT_RE.test(bound.value)) {
		ctx.seenArithVars.add(key);
		scanVal(bound.value);
	}
}

function scanArithInOrder(expr: string, ctx: WordScanCtx, depth = 0, inDouble = false): void {
	if (depth > 32) {
		ctx.onAssignTarget("*");
		ctx.onUnresolved?.("arithmetic expression depth exceeded");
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
	for (const name of assignedNames) {
		const ref = resolveNamerefTarget(ctx.namerefs, name);
		if (!ref.poisonAll) for (const sub of ref.subscripts) scanArithInOrder(sub, ctx, depth + 1, inDouble);
		ctx.onAssignTarget(name, true);
	}
	if (hasResidualAssign) ctx.onAssignTarget("*");
}

export function dropTouchedVars(s: ShellWalkState, bt: Set<string>, merged?: ReadonlyShellVarMap, allowNum = false) {
	if (bt.has("*")) return void poisonShellWalkState(s);
	for (const n of [...bt]) {
		const mv = merged?.get(n);
		invalidateAssignTarget(n, s, bt, allowNum && isNumericBinding(s.vars.get(n)) && isNumericBinding(mv), mv);
	}
}

function invalidateAssignTarget(
	target: string,
	ts: ShellWalkState,
	touched?: Set<string>,
	numeric = false,
	extra?: ShellVarBinding,
): void {
	if (target === "*") return void poisonShellWalkState(ts, touched);
	const ref = resolveNamerefTarget(ts.namerefs, target);
	if (ref.poisonAll) {
		poisonShellWalkState(ts, touched);
		ts.vars.set(target, unknownBinding("unknown", false, collectBindingCandidates(ts.vars.get(target), extra)));
		return void touched?.add(target);
	}
	const keepNum = numeric && !ref.isRef && !ts.transformed.has(target) && !ts.transformed.has("*");
	const cands = keepNum ? undefined : collectBindingCandidates(ts.vars.get(target), extra);
	ts.vars.set(target, unknownBinding("unknown", keepNum, cands));
	touched?.add(target);
	if (ref.isRef) {
		ts.vars.set(ref.target, unknownBinding("unknown", false, collectBindingCandidates(ts.vars.get(ref.target))));
		touched?.add(ref.target);
	}
}

function runTrackedScan(
	ts: ShellWalkState,
	touched: Set<string> | undefined,
	hooks: WordExpansionHooks | undefined,
	scan: (ctx: WordScanCtx) => void,
): boolean {
	let mutated = false;
	const mutate = hooks?.mutate !== false;
	scan({
		vars: ts.vars,
		namerefs: ts.namerefs,
		integerVars: ts.integerVars,
		envCleared: ts.envCleared,
		onAssignTarget: (t, numeric) => {
			mutated = true;
			if (mutate) invalidateAssignTarget(t, ts, touched, numeric);
		},
		onNestedScript: hooks?.onNestedScript,
		onUnresolved: hooks?.onUnresolved,
		seenArithVars: new Set(),
	});
	return mutated;
}

export function applyWordExpansionsInOrder(
	word: ShellToken | string,
	ts: ShellWalkState,
	touched?: Set<string>,
	hooks?: WordExpansionHooks,
	inHereDoc = false,
): boolean {
	const raw = typeof word === "string" ? word : (word.raw ?? word.value);
	if (!(inHereDoc ? /[$`]/ : /[$`]|<\(|>\(/).test(raw)) return false;
	const src = inHereDoc ? raw : stripPosixLineContinuations(raw);
	return runTrackedScan(ts, touched, hooks, (ctx) =>
		scanWordInOrder(src, ctx, 0, false, inHereDoc, !inHereDoc, false, inHereDoc),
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
		if (!ref.poisonAll) for (const sub of ref.subscripts) applyArithAssignMutations(sub, ts, touched, hooks);
		const target = ref.poisonAll ? "*" : ref.isRef ? ref.target : p.name;
		if (ts.integerVars.has(target) || ts.integerVars.has("*") || (ref.poisonAll && ts.integerVars.size > 0))
			applyArithAssignMutations(p.value, ts, touched, hooks);
		if (commitVars) {
			const [raw, app, sub] = [p.rawValue, p.append, Boolean(p.subscript)];
			applyShellAssignment(p.name, p.value, ts, scratchDirs, touched, raw, app, ts.vars, undefined, sub);
		}
	}
}
type AccKey = "cwd" | "physical" | "allexport" | "vars" | "namerefs" | "transformed" | "integerVars";
type ShellBranchAcc = { -readonly [K in AccKey]: ShellWalkState[K] };
export const initShellBranchAcc = (cur: ShellWalkState): ShellBranchAcc => ({
	cwd: cur.cwd,
	physical: cur.physical,
	allexport: cur.allexport,
	vars: new Map(cur.vars),
	namerefs: new Map(cur.namerefs),
	transformed: new Set(cur.transformed),
	integerVars: new Set(cur.integerVars),
});
export function mergeShellBranchInto(acc: ShellBranchAcc, cur: ShellWalkState, st: ShellWalkState): void {
	if (st.cwd !== cur.cwd) acc.cwd = UNKNOWN_CWD;
	if (st.physical !== cur.physical) acc.physical = "unknown";
	if (st.allexport !== cur.allexport) acc.allexport = "unknown";
	acc.vars = mergeShellVarMaps(acc.vars, st.vars);
	acc.namerefs = mergeNamerefs(acc.namerefs, st.namerefs);
	for (const k of st.transformed) acc.transformed.add(k);
	for (const k of st.integerVars) acc.integerVars.add(k);
}
export function bodyMayEarlyExit(nodes: readonly ShellCompoundNode[]): boolean {
	for (const n of nodes) {
		if (n.kind === "simple") {
			let i = 0;
			while (i < n.words.length) {
				const w = n.words[i]!;
				if (!parseShellPrefixAssign(stripPosixLineContinuations(w.raw ?? w.value))) break;
				i++;
			}
			while (i < n.words.length) {
				const w = n.words[i]!;
				if (w.expansions?.length || /[$`]/.test(w.raw ?? w.value)) return true;
				if (w.value === "command" || w.value === "builtin") {
					i++;
					while (i < n.words.length) {
						const opt = n.words[i]!;
						if (opt.expansions?.length || /[$`]/.test(opt.raw ?? opt.value)) return true;
						if (opt.value === "--") {
							i++;
							break;
						}
						if (opt.value.startsWith("-") && opt.value !== "-") i++;
						else break;
					}
					continue;
				}
				if (EARLY_EXIT_CMD_RE.test(w.value)) return true;
				break;
			}
		} else if (n.kind === "if" || n.kind === "case") {
			if (n.lists.some(bodyMayEarlyExit)) return true;
		} else if (n.kind === "group") {
			if (!n.subshell && bodyMayEarlyExit(n.body)) return true;
		} else if (n.kind === "loop" && (bodyMayEarlyExit(n.condition) || bodyMayEarlyExit(n.body))) return true;
	}
	return false;
}
export function walkShellLoop(
	node: Extract<ShellCompoundNode, { kind: "loop" }>,
	cur: ShellWalkState,
	t: Set<string> | undefined,
	hooks: {
		visitWord: (w: ShellToken | string, s: ShellWalkState, touched?: Set<string>) => boolean;
		wordHooks: (s: ShellWalkState) => WordExpansionHooks;
		runNodes: (
			l: readonly ShellCompoundNode[],
			b: ShellWalkState,
			t: Set<string>,
		) => { ok: ShellWalkState; fail: ShellWalkState };
		canContinue: () => boolean;
	},
): void {
	const [vn, bt, btBody] = [node.variable?.value, new Set<string>(), new Set<string>()];
	const concrete = Boolean(vn && !node.positional);
	const forItems = concrete
		? expandCallerPosixWords(node.words, cur.vars, cur.envCleared, (w) => hooks.visitWord(w, cur, bt))
		: [];
	const finish = () => {
		for (const n of btBody) bt.add(n);
		for (const n of bt) t?.add(n);
	};
	if (concrete && forItems.length === 0) return void finish();
	if (vn) bt.add(vn);
	const poisonOut = (msg?: string) => {
		if (msg) hooks.wordHooks(cur).onUnresolved?.(msg);
		poisonShellWalkState(cur, bt);
		[cur.cwd, cur.physical, cur.allexport] = [UNKNOWN_CWD, "unknown", "unknown"];
		finish();
	};
	if (concrete && forItems.length > MAX_FOR_ITEM_PROBES)
		return void poisonOut("for-loop item list exceeds analysis limit");
	const vnRef = concrete ? resolveNamerefTarget(cur.namerefs, vn!) : undefined;
	const vnProtected =
		!vnRef || vnRef.poisonAll || cur.transformed.has(vnRef.isRef ? vnRef.target : vn!) || cur.transformed.has("*");
	const exactItems =
		concrete &&
		node.redirections.length === 0 &&
		forItems.every((it) => !it.maySplit) &&
		!node.words.some(hasUnquotedGlob);
	const bodyEarly = bodyMayEarlyExit(node.body);
	const allowNum = !bodyEarly && !bodyMayEarlyExit(node.condition);
	const exactFor = exactItems && !vnProtected && !bodyEarly;
	const allNum = concrete && forItems.every((it) => !it.unresolved && /^-?\d+$/.test(it.value));
	const acc = initShellBranchAcc(cur);
	const mergeIntoNext = (st: ShellWalkState) => mergeShellBranchInto(acc, cur, st);
	const join = (a: ShellWalkState, b: ShellWalkState) => (a === b ? a : mergeShellWalkStates(a, b, bt));
	const isIntVar = (base: ShellWalkState) => {
		const r = resolveNamerefTarget(base.namerefs, vn!);
		return r.poisonAll || base.integerVars.has(r.isRef ? r.target : vn!) || base.integerVars.has("*");
	};
	const bindForItem = (base: ShellWalkState, item: ExpandedShellArg | undefined) => {
		const ref = resolveNamerefTarget(base.namerefs, vn!);
		if (!ref.poisonAll)
			for (const sub of ref.subscripts) applyArithAssignMutations(sub, base, bt, hooks.wordHooks(base));
		const target = ref.poisonAll ? vn! : ref.isRef ? ref.target : vn!;
		if (!ref.poisonAll && ref.isRef) bt.add(target);
		const hadInt = base.integerVars.size > 0;
		if (ref.poisonAll) poisonShellWalkState(base, bt);
		if (ref.poisonAll ? hadInt : isIntVar(base)) {
			if (!item || item.unresolved) {
				poisonShellWalkState(base, bt);
				hooks.wordHooks(base).onUnresolved?.("for-loop assigns unresolved value to integer variable");
			} else {
				applyArithAssignMutations(item.value, base, bt, hooks.wordHooks(base));
				if (!ref.poisonAll) invalidateAssignTarget(vn!, base, bt, ref.subscripts.length === 0);
			}
		} else if (!ref.poisonAll) {
			if (
				!item ||
				item.unresolved ||
				ref.subscripts.length > 0 ||
				base.transformed.has(target) ||
				base.transformed.has("*")
			)
				invalidateAssignTarget(vn!, base, bt);
			else {
				const [pe, ax] = [base.vars.get(target)?.exported, base.allexport];
				const exp: ShellVarExport =
					ax === true || pe === true
						? true
						: ax !== "unknown" && (pe === false || base.envCleared)
							? false
							: "unknown";
				base.vars.set(target, setBinding(item.value, exp));
			}
		}
	};
	const bindMany = (s: ShellWalkState, items?: readonly ExpandedShellArg[]) => {
		if (items) for (const it of items) bindForItem(s, it);
		else bindForItem(s, undefined);
		if (items && items.length > 1 && !isIntVar(s)) invalidateAssignTarget(vn!, s, bt, allNum);
		mergeIntoNext(s);
	};
	const run = (list: readonly ShellCompoundNode[], base: ShellWalkState, bodyTouched?: Set<string>) => {
		const st = cloneShellWalkState(base);
		const out = hooks.runNodes(list, st, bodyTouched ?? bt);
		mergeIntoNext(st);
		return out;
	};
	const writeAcc = (s: ShellWalkState) => {
		[s.cwd, s.physical, s.allexport] = [acc.cwd, acc.physical, acc.allexport];
		copyShellWalkSetsInto(s, acc.namerefs, acc.transformed, acc.integerVars);
		for (const n of btBody) bt.add(n);
		dropTouchedVars(s, bt, acc.vars, allowNum);
	};
	const mkIter = () => {
		const s = cloneShellWalkState(cur);
		writeAcc(s);
		return s;
	};
	if (concrete) {
		if (isIntVar(cur)) bindMany(cloneShellWalkState(cur), forItems);
		let seq = cloneShellWalkState(cur);
		for (let i = 0; i < forItems.length && hooks.canContinue(); i++) {
			bindMany(seq, [forItems[i]!]);
			const b = run(node.body, seq, btBody);
			if (!hooks.canContinue()) break;
			seq = join(b.ok, b.fail);
		}
		if (exactFor) {
			if (!hooks.canContinue()) return void poisonOut();
			assignShellWalkState(cur, seq);
			return void finish();
		}
	}
	let [iter, converged] = [concrete ? mkIter() : cloneShellWalkState(cur), false];
	for (let pass = 0; pass < MAX_LOOP_PASSES && hooks.canContinue(); pass++) {
		const step = cloneShellWalkState(iter);
		if (vn) bindMany(step, node.positional ? undefined : forItems);
		const c = run(node.condition, step);
		if (!hooks.canContinue()) break;
		const b = run(node.body, join(c.ok, c.fail), btBody);
		if (!hooks.canContinue()) break;
		if (vn && node.positional && isIntVar(join(b.ok, b.fail))) bindMany(join(b.ok, b.fail));
		const nextIter = mkIter();
		if (shellWalkStatesEqual(iter, nextIter)) {
			converged = true;
			break;
		}
		iter = nextIter;
	}
	if (!converged) return void poisonOut();
	writeAcc(cur);
	if (exactItems && allNum && !btBody.has(vn!) && !btBody.has("*")) invalidateAssignTarget(vn!, cur, bt, true);
	finish();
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
	const isValBuiltin = VALUE_ASSIGN_BUILTINS_RE.test(cmdName);
	const failIntValue = () => {
		poisonAll();
		hooks?.onUnresolved?.(`${cmdName} assigns unresolved expression to integer variable`);
	};
	const poisonOrFailInt = () => (isValBuiltin && ts.integerVars.size > 0 ? failIntValue() : poisonAll());
	const redecl = /^(?:declare|local|typeset)$/u.test(cmdName);
	const isDecl = cmdName === "export" || cmdName === "readonly" || redecl;
	let [sawF, sawV, sawN, readVar, declTransform] = [false, false, false, false, false];
	const markRo = (n: string) => (declTransform || cmdName === "readonly") && ts.transformed.add(n);
	let declExport: boolean | undefined = cmdName === "export" ? true : undefined;
	let declNameref: boolean | undefined;
	let declInt: boolean | undefined;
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
	const updateIntAttr = (lhs: string, hasSub = false) => {
		if (!redecl || declInt === undefined) return;
		const ref = resolveNamerefTarget(ts.namerefs, lhs);
		if (ref.poisonAll) return void (declInt && ts.integerVars.add("*"));
		const target = ref.isRef ? ref.target : lhs;
		if (declInt) ts.integerVars.add(target);
		else if (!hasSub && ref.subscripts.length === 0 && !ts.integerVars.has("*")) ts.integerVars.delete(target);
	};
	const markUnknown = (name: string, exp?: ShellVarExport, numeric = false) => {
		const prev = ts.vars.get(name);
		const num = numeric && !isProtected(name);
		const cands = num ? undefined : collectBindingCandidates(prev);
		ts.vars.set(name, unknownBinding(exp ?? prev?.exported ?? "unknown", num, cands));
		touched?.add(name);
	};
	const resolveRef = (name: string) => {
		const ref = resolveNamerefTarget(ts.namerefs, name);
		if (!ref.poisonAll) return ref;
		poisonAll();
		markUnknown(name, "unknown");
		return undefined;
	};
	const drop = (arg: ExpandedShellArg, flagLen = 0, expOverride?: ShellVarExport, numeric = false) => {
		if (cmdName === "read") readVar = true;
		if (arg.unresolved) return poisonOrFailInt();
		const resolved = flagLen > 0 ? arg.value.slice(flagLen) : arg.value;
		const parsed = parseSubscriptTarget(resolved);
		if (!parsed) return arg.expanded || resolved.includes("[") ? poisonOrFailInt() : undefined;
		const { name, subscript } = parsed;
		const hadInt = ts.integerVars.size > 0;
		if (subscript !== undefined) applyArithAssignMutations(subscript, ts, touched, hooks);
		if (cmdName === "unset" && sawN) {
			if (subscript !== undefined) return poisonOrFailInt();
			if (!isProtected(name)) ts.namerefs.delete(name);
			return markUnknown(name, expOverride);
		}
		const ref = resolveNamerefTarget(ts.namerefs, name);
		if (ref.poisonAll) {
			if (isValBuiltin && hadInt) return failIntValue();
			poisonAll();
			return markUnknown(name, "unknown");
		}
		for (const sub of ref.subscripts) applyArithAssignMutations(sub, ts, touched, hooks);
		const target = ref.isRef ? ref.target : name;
		const effSub = subscript !== undefined || ref.subscripts.length > 0;
		if (cmdName === "unset" && !effSub) {
			if (isProtected(target)) markUnknown(target, expOverride);
			else ts.vars.set(target, unsetBinding(false));
			if (!ts.integerVars.has("*")) ts.integerVars.delete(target);
			return void touched?.add(target);
		}
		if (isValBuiltin && (ts.integerVars.has(target) || ts.integerVars.has("*"))) return failIntValue();
		markUnknown(name, ref.isRef ? "unknown" : expOverride, numeric && !ref.isRef && !isProtected(target));
		if (ref.isRef) {
			markUnknown(ref.target, "unknown");
			if (declTransform) ts.transformed.add(ref.target);
		}
	};
	const markExport = (name: string, exported: boolean) => {
		const ref = resolveRef(name);
		if (!ref) return;
		if (ref.isRef) {
			markUnknown(name, "unknown");
			return void markUnknown(ref.target, "unknown");
		}
		const prev = ts.vars.get(name);
		ts.vars.set(
			name,
			prev?.kind === "set"
				? setBinding(prev.value, exported)
				: prev?.kind === "unset"
					? unsetBinding(exported)
					: unknownBinding(exported, prev?.numeric === true, prev?.candidates),
		);
		touched?.add(name);
	};
	const assignDecl = (name: string, val: string, raw: string | undefined, append: boolean, exp?: boolean) => {
		const ref = resolveNamerefTarget(ts.namerefs, name);
		if (!ref.poisonAll) for (const sub of ref.subscripts) applyArithAssignMutations(sub, ts, touched, hooks);
		applyShellAssignment(name, val, ts, scratchDirs, touched, raw, append, ts.vars, exp);
	};
	if (cmdName === "let") {
		for (let j = 1, end = false; j < args.length; j++) {
			if (!end && args[j]!.value === "--") end = true;
			else if (args[j]!.unresolved) return void failIntValue();
			else applyArithAssignMutations(args[j]!.value, ts, touched, hooks);
		}
		return;
	}
	if (cmdName === "mapfile" || cmdName === "readarray") {
		let [sawTarget, err] = [false, undefined as string | undefined];
		const callbacks: ExpandedShellArg[] = [];
		for (let j = 1, end = false; j < args.length && !err; j++) {
			const [arg, a] = [args[j]!, args[j]!.value];
			if (!end && a === "--") end = true;
			else if (!end && arg.unresolved) err = "mapfile option is unresolved";
			else if (!end && a.startsWith("-") && a.length > 1) {
				for (let k = 1; k < a.length; k++) {
					const opt = a[k]!;
					if ("dnOsuCc".includes(opt)) {
						const attached = a.slice(k + 1);
						const valArg = attached ? { ...arg, value: attached } : args[++j];
						if (valArg?.maySplit) err = `mapfile -${opt} argument may split`;
						else if (opt === "C" && valArg && (valArg.unresolved || valArg.value !== "")) callbacks.push(valArg);
						break;
					}
				}
			} else {
				drop(arg);
				sawTarget = true;
			}
		}
		if (err) {
			poisonAll();
			return void hooks?.onMapfileCallback?.(undefined, err);
		}
		if (!sawTarget) drop(toExpandedArg("MAPFILE"));
		for (const cb of callbacks) hooks?.onMapfileCallback?.(cb);
		return;
	}
	if (cmdName === "getopts") {
		const idx = args[1]?.value === "--" ? 2 : 1;
		if (args[idx]?.unresolved || !args[idx + 1]) poisonOrFailInt();
		else for (const a of [args[idx + 1]!, toExpandedArg("OPTIND"), toExpandedArg("OPTARG")]) drop(a);
		return;
	}
	if (cmdName === "printf") {
		const targets: ExpandedShellArg[] = [];
		let [j, end] = [1, false];
		for (; j < args.length; j++) {
			const [arg, a] = [args[j]!, args[j]!.value];
			if (!end && a === "--") end = true;
			else if (!end && a.startsWith("-v")) {
				if (a.length === 2 && args[j + 1]) targets.push(args[++j]!);
				else if (a.length > 2) targets.push({ ...arg, value: a.slice(2) });
			} else break;
		}
		const [fmt, vals] = [args[j], args.slice(j + 1)];
		if (fmt && (!end || fmt.maySplit) && fmt.unresolved) poisonOrFailInt();
		else if (fmt && (fmt.unresolved || PRINTF_PCT_N_RE.test(fmt.value))) for (const v of vals) drop(v);
		for (const tgt of targets) {
			const parsed = tgt.unresolved ? undefined : parseSubscriptTarget(tgt.value);
			if (!parsed) {
				(tgt.unresolved || tgt.expanded || tgt.value.includes("[")) && poisonOrFailInt();
				continue;
			}
			const hadInt = ts.integerVars.size > 0;
			const ref = resolveNamerefTarget(ts.namerefs, parsed.name);
			if (parsed.subscript !== undefined) applyArithAssignMutations(parsed.subscript, ts, touched, hooks);
			if (!ref.poisonAll) for (const sub of ref.subscripts) applyArithAssignMutations(sub, ts, touched, hooks);
			const target = ref.poisonAll ? "*" : ref.isRef ? ref.target : parsed.name;
			const isIntTarget = ref.poisonAll ? hadInt : ts.integerVars.has(target) || ts.integerVars.has("*");
			if (isIntTarget) {
				const formatted = fmt ? reconstructSimplePrintf(fmt, vals) : undefined;
				if (formatted !== undefined) {
					applyArithAssignMutations(formatted, ts, touched, hooks);
					if (ref.poisonAll) failIntValue();
					else
						invalidateAssignTarget(
							parsed.name,
							ts,
							touched,
							parsed.subscript === undefined && ref.subscripts.length === 0,
						);
				} else failIntValue();
			} else if (ref.poisonAll) {
				poisonAll();
				markUnknown(parsed.name, "unknown");
			} else {
				markUnknown(parsed.name, ref.isRef ? "unknown" : undefined);
				if (ref.isRef) markUnknown(ref.target, "unknown");
			}
		}
		return;
	}
	for (let j = 1, end = false; j < args.length; j++) {
		const arg = args[j]!;
		const a = arg.value;
		if (!end && a === "--") end = true;
		else if (!end && cmdName === "read" && a.startsWith("-") && a.length > 1) {
			if (arg.unresolved) poisonOrFailInt();
			for (let k = 1; k < a.length; k++) {
				const ch = a[k]!;
				if (ch === "a" || "dinNptu".includes(ch)) {
					if (ch === "a" && a.slice(k + 1)) drop(arg, k + 1);
					else if (ch === "a" && args[j + 1]) drop(args[++j]!);
					else if (ch !== "a" && k + 1 === a.length && args[++j]?.maySplit) poisonOrFailInt();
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
				if (a[0] === "-" && /[luAar]/.test(a)) declTransform = true;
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
						if (effExport !== undefined) poisonAll();
						if (declTransform) ts.transformed.add("*");
						if (declInt === true) ts.integerVars.add("*");
					} else if (rawAssign.append || declTransform || rawAssign.subscript !== undefined || intLhs) {
						if (intLhs) applyArithAssignMutations(rawAssign.value, ts, touched, hooks);
						updateIntAttr(lhs, rawAssign.subscript !== undefined);
						const keepNum = intLhs && !declTransform && rawAssign.subscript === undefined;
						drop({ ...arg, value: lhs, unresolved: false }, 0, effExport, keepNum);
						markRo(lhs);
					} else {
						if (redecl && declNameref === false && !isProtected(lhs)) ts.namerefs.delete(lhs);
						updateIntAttr(lhs);
						assignDecl(lhs, rawAssign.value, rawAssign.value, false, effExport);
						markRo(lhs);
					}
				} else if (declInt === true || (rawAssign ? isIntLhs(rawAssign.name) : ts.integerVars.size > 0))
					failIntValue();
				else poisonAll();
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
				let [target, targetBase] = ["unknown", "unknown"];
				const setFromCand = (cand: string) => {
					const rp = parseSubscriptTarget(cand);
					if (rp?.subscript !== undefined) applyArithAssignMutations(rp.subscript, ts, touched, hooks);
					if (rp && rp.name !== lhs) [target, targetBase] = [cand, rp.name];
					else if (!rp && cand.includes("[")) poisonAll();
				};
				if (rhs) setFromCand(rhs);
				else if (!m) {
					const ex = ts.namerefs.get(lhs);
					const b = ts.vars.get(lhs);
					const cand = ex !== undefined ? ex : b?.kind === "set" ? b.value : undefined;
					if (cand && cand !== "unknown") setFromCand(cand);
				}
				ts.namerefs.set(lhs, target);
				markUnknown(lhs, effExport);
				if (effExport !== undefined) {
					if (targetBase !== "unknown") markUnknown(targetBase, "unknown");
					else poisonAll();
				}
				if (declTransform) ts.transformed.add(targetBase !== "unknown" ? targetBase : "*");
				if (declInt === true) ts.integerVars.add(targetBase !== "unknown" ? targetBase : "*");
				continue;
			}
			if (redecl && declNameref === false) {
				const lhs = m ? m[1]! : (subAssign ?? parseSubscriptTarget(a))?.name;
				if (lhs && !isProtected(lhs)) ts.namerefs.delete(lhs);
			}
			const intLhs = (m?.[1] ?? subAssign?.name) !== undefined && isIntLhs((m?.[1] ?? subAssign?.name)!);
			const rawSimple = !arg.expanded || (rawAssign && rawAssign.subscript === undefined);
			if (m && allowUnset && !declTransform && !intLhs && rawSimple) {
				updateIntAttr(m[1]!);
				if (arg.raw !== undefined && !rawAssign) drop({ ...arg, value: m[1]! }, 0, effExport);
				else assignDecl(m[1]!, m[3]!, rawAssign?.value, m[2] === "+", effExport);
				if (cmdName === "readonly") ts.transformed.add(m[1]!);
			} else if (m || subAssign || /^[A-Za-z_]\w*\+=/u.test(a)) {
				if (intLhs && (m || subAssign)) applyArithAssignMutations(m ? m[3]! : subAssign!.value, ts, touched, hooks);
				if (subAssign?.subscript) applyArithAssignMutations(subAssign.subscript, ts, touched, hooks);
				const target = subAssign ? subAssign.name : a.replace(/\+?=.*/su, "");
				const tp = parseSubscriptTarget(target);
				if (tp) {
					updateIntAttr(tp.name, tp.subscript !== undefined);
					drop({ ...arg, value: target }, 0, effExport, intLhs && !declTransform && tp.subscript === undefined);
					markRo(tp.name);
				} else if (arg.expanded || target.includes("[")) poisonAll();
			} else {
				const bare = parseSubscriptTarget(a);
				if (!bare) {
					if (arg.expanded || a.includes("[")) poisonAll();
					continue;
				}
				if (bare.subscript !== undefined) applyArithAssignMutations(bare.subscript, ts, touched, hooks);
				updateIntAttr(bare.name, bare.subscript !== undefined);
				if (bare.subscript === undefined && effExport !== undefined && !declTransform)
					markExport(bare.name, effExport);
				else if (
					redecl ||
					declTransform ||
					bare.subscript !== undefined ||
					(cmdName === "export" && bare.name === "CDPATH")
				)
					drop({ ...arg, value: bare.name }, 0, effExport);
				markRo(bare.name);
			}
		} else if (cmdName !== "unset" || (!(sawF && sawV) && !sawF)) drop(arg);
	}
	if (cmdName === "read" && !readVar) drop(toExpandedArg("REPLY"));
}
