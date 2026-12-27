/** POSIX shell walk state, nameref/transform lattice helpers, and declaration builtin handlers. */
import {
	applyShellAssignment,
	type ExpandedShellArg,
	lookupShellVarBinding,
	mergeShellVarMaps,
	type ReadonlyShellVarMap,
	resolveNamerefTarget,
	SHELL_PREFIX_ASSIGN_RE,
	type ShellVarExport,
	type ShellVarMap,
	setBinding,
	stripPosixLineContinuations,
	toExpandedArg,
	UNKNOWN_CWD,
	unknownBinding,
	unsetBinding,
} from "./repo-tier-shell-vars.ts";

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
	ts.vars.set("*", unknownBinding("unknown"));
	for (const k of ts.vars.keys()) {
		ts.vars.set(k, unknownBinding("unknown"));
		touched?.add(k);
	}
	ts.namerefs.set("*", "unknown");
	ts.transformed.add("*");
	touched?.add("*");
}

export function initInlineShellState(
	cwd: string,
	inlineVars: ReadonlyShellVarMap,
	envCleared = false,
	shell = "sh",
): ShellWalkState {
	const vars: ShellVarMap = new Map(inlineVars);
	if (shell === "bash") vars.set("IFS", setBinding(" \t\n", false));
	else {
		const ifs = lookupShellVarBinding(inlineVars, "IFS", envCleared);
		if (ifs?.kind === "unknown" || (ifs?.kind === "set" && ifs.value !== " \t\n"))
			vars.set("IFS", unknownBinding("unknown"));
	}
	return { cwd, vars, namerefs: new Map(), transformed: new Set(), envCleared };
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
				arg.raw !== undefined ? SHELL_PREFIX_ASSIGN_RE.exec(stripPosixLineContinuations(arg.raw)) : null;
			if (arg.unresolved) {
				if (rawAssign && !arg.maySplit && allowUnset) {
					const lhs = rawAssign[1]!;
					if (redecl && declNameref === true) {
						ts.namerefs.set(lhs, "unknown");
						markUnknown(lhs, effExport);
						if (declTransform) ts.transformed.add(lhs);
					} else if (rawAssign[2] === "+" || declTransform) {
						drop({ ...arg, value: lhs, unresolved: false }, 0, effExport);
						if (declTransform || cmdName === "readonly") ts.transformed.add(lhs);
					} else {
						if (redecl && declNameref === false && !isProtected(lhs)) ts.namerefs.delete(lhs);
						assignDecl(lhs, rawAssign[3]!, rawAssign[3], false, effExport);
						if (cmdName === "readonly") ts.transformed.add(lhs);
					}
				} else poisonAll();
				continue;
			}
			const m = SHELL_PREFIX_ASSIGN_RE.exec(a);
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
			if (m && allowUnset && !declTransform && (!arg.expanded || rawAssign)) {
				const isAppend = m[2] === "+";
				if (arg.raw !== undefined && !rawAssign) drop({ ...arg, value: m[1]! }, 0, effExport);
				else assignDecl(m[1]!, m[3]!, rawAssign?.[3], isAppend, effExport);
				if (cmdName === "readonly") ts.transformed.add(m[1]!);
			} else if (m || /^[A-Za-z_]\w*\+=/u.test(a)) {
				const target = a.replace(/\+?=.*/su, "");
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
