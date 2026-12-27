/** Pure POSIX shell variable expansion, scratch-path resolution, and find-delete root helpers. */
import { homedir, tmpdir } from "node:os";
import nodePath from "node:path";
import {
	extractNestedExpansionScripts,
	type ShellToken,
	tokenizeShellCommand,
} from "../../kernel/tool-contracts/shell-command-parser.ts";
import { pathContains } from "../../kernel/utils/paths.ts";
import { expandPath } from "../util/path-utils.ts";
import { commandBasename } from "./edge-policy.ts";

export const SHELL_VAR_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const SHELL_VAR_REF_RE = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}|([A-Za-z_][A-Za-z0-9_]*))/g;
export const [UNRESOLVED_SHELL_VALUE, UNKNOWN_VAR] = ["$__unresolved__", "\0unknown"];
export const UNKNOWN_CWD = "\0__unknown_cwd__";

export function lookupShellVar(vars: ReadonlyMap<string, string>, key: string): string | undefined {
	const bound = vars.get(key);
	return bound === UNKNOWN_VAR || (bound === undefined && vars.has("*")) ? UNKNOWN_VAR : bound;
}

export function expandShellVars(raw: string, vars: ReadonlyMap<string, string>, depth = 0): string {
	if (depth > 4) return raw;
	return raw.replace(SHELL_VAR_REF_RE, (full, braced?: string, fallback?: string, plain?: string) => {
		const key = braced ?? plain ?? "";
		const bound = lookupShellVar(vars, key);
		if (bound === UNKNOWN_VAR) return UNRESOLVED_SHELL_VALUE;
		if (bound !== undefined && (fallback === undefined || bound !== "")) return bound;
		if (key === "TMPDIR" || key === "TMP" || key === "TEMP") {
			const envVal = process.env[key];
			if (envVal) return envVal;
			return fallback !== undefined ? expandShellVars(fallback, vars, depth + 1) : tmpdir();
		}
		return fallback !== undefined ? expandShellVars(fallback, vars, depth + 1) : full;
	});
}

export interface ExpandedPosixWord {
	value: string;
	expanded: boolean;
	unresolved: boolean;
}

export interface ShellPrefixAssignment {
	readonly name: string;
	readonly rawValue: string;
	readonly value: string;
	readonly quotedValue: boolean;
}

export function expandPosixShellWord(
	token: ShellToken | string,
	vars: ReadonlyMap<string, string>,
	opts?: { strictFallback?: boolean },
	depth = 0,
): ExpandedPosixWord {
	if (depth > 4) return { value: "", expanded: true, unresolved: true };
	const strict = opts?.strictFallback === true;
	const raw = typeof token === "string" ? undefined : token.raw;
	let [value, expanded, unresolved] = ["", false, false];
	const expandParam = (src: string, start: number, inDouble: boolean): number => {
		const next = src[start + 1];
		if (next === "(" || next === "[" || next === "`" || (!inDouble && (next === "'" || next === '"'))) {
			expanded = true;
			unresolved = true;
			return src.length;
		}
		if (next === "{") {
			let [close, braceDepth] = [-1, 1];
			let q: "" | "'" | '"' = "";
			for (let j = start + 2; j < src.length; j++) {
				const c = src[j]!;
				if (q === "'") {
					if (c === "'") q = "";
					continue;
				}
				if (c === "\\" && j + 1 < src.length) {
					j++;
					continue;
				}
				if (c === "'" && !inDouble && q !== '"') q = "'";
				else if (c === '"') q = q === '"' ? "" : q || '"';
				else if (!q && c === "{") braceDepth++;
				else if (!q && c === "}" && --braceDepth === 0) {
					close = j;
					break;
				}
			}
			expanded = true;
			if (close < 0) {
				unresolved = true;
				return src.length;
			}
			const m = /^([A-Za-z_][A-Za-z0-9_]*)(?::-([\s\S]*))?$/.exec(src.slice(start + 2, close));
			if (!m) {
				unresolved = true;
				return close;
			}
			const [key, fallback] = [m[1]!, m[2]];
			const bound = lookupShellVar(vars, key);
			if (bound === UNKNOWN_VAR) unresolved = true;
			else if (bound !== undefined && (fallback === undefined || bound !== "")) value += bound;
			else if (!strict && (key === "TMPDIR" || key === "TMP" || key === "TEMP")) {
				const envVal = process.env[key];
				if (envVal) value += envVal;
				else if (fallback !== undefined) walk(fallback, inDouble, depth + 1);
				else value += tmpdir();
			} else if (fallback !== undefined) {
				if (bound === undefined && strict) unresolved = true;
				else walk(fallback, inDouble, depth + 1);
			} else unresolved = true;
			return close;
		}
		if (next !== undefined && /[A-Za-z_]/.test(next)) {
			let end = start + 2;
			while (end < src.length && /[A-Za-z0-9_]/.test(src[end]!)) end++;
			const key = src.slice(start + 1, end);
			expanded = true;
			const bound = lookupShellVar(vars, key);
			if (bound === UNKNOWN_VAR) unresolved = true;
			else if (bound !== undefined) value += bound;
			else if (!strict && (key === "TMPDIR" || key === "TMP" || key === "TEMP"))
				value += process.env[key] || tmpdir();
			else unresolved = true;
			return end - 1;
		}
		if (next !== undefined && /[@*#?$!0-9-]/.test(next)) {
			expanded = true;
			unresolved = true;
			return start + 1;
		}
		value += "$";
		return start;
	};
	const walk = (src: string, inDouble: boolean, d: number): void => {
		if (d > 4) {
			expanded = true;
			unresolved = true;
			return;
		}
		let quote: "" | "'" | '"' = inDouble ? '"' : "";
		for (let i = 0; i < src.length && !unresolved; i++) {
			const ch = src[i]!;
			const next = src[i + 1];
			if (quote === "'") {
				if (ch === "'") quote = "";
				else value += ch;
				continue;
			}
			if (ch === "\\") {
				if (next === "\n") {
					i++;
					continue;
				}
				if (next === "\r" && src[i + 2] === "\n") {
					i += 2;
					continue;
				}
				if (quote === '"') {
					if (next !== undefined && '"\\$`'.includes(next)) {
						value += next;
						i++;
					} else value += ch;
				} else if (next !== undefined) {
					value += next;
					i++;
				} else value += ch;
				continue;
			}
			if (quote === '"') {
				if (ch === '"') quote = "";
				else if (ch === "`") {
					expanded = true;
					unresolved = true;
				} else if (ch === "$") i = expandParam(src, i, true);
				else value += ch;
				continue;
			}
			if (ch === "'" || ch === '"') quote = ch;
			else if (ch === "`") {
				expanded = true;
				unresolved = true;
			} else if (ch === "$") i = expandParam(src, i, false);
			else value += ch;
		}
	};
	if (raw !== undefined) walk(raw, false, depth);
	else {
		const src = typeof token === "string" ? token : token.value;
		for (let i = 0; i < src.length && !unresolved; i++) {
			const ch = src[i]!;
			if (ch === "`") {
				expanded = true;
				unresolved = true;
			} else if (ch === "$") i = expandParam(src, i, false);
			else value += ch;
		}
	}
	return { value, expanded, unresolved };
}

export function splitShellPrefixTokens(words: readonly (ShellToken | string)[]): {
	prefix: ShellPrefixAssignment[];
	seg: (ShellToken | string)[];
} {
	const prefix: ShellPrefixAssignment[] = [];
	let i = 0;
	for (; i < words.length; i++) {
		const word = words[i]!;
		const val = typeof word === "string" ? word : word.value;
		const raw = typeof word === "string" ? undefined : word.raw;
		const assign = SHELL_VAR_ASSIGN_RE.exec(raw ?? val);
		if (!assign) break;
		const valAssign = SHELL_VAR_ASSIGN_RE.exec(val);
		const [name, rawValue] = [assign[1]!, assign[2]!];
		const value = valAssign ? valAssign[2]! : rawValue;
		const quotedValue =
			raw !== undefined ? /['"\\]/.test(rawValue) && (typeof word === "string" || !word.expansions?.length) : false;
		prefix.push({ name, rawValue, value, quotedValue });
	}
	return { prefix, seg: words.slice(i) };
}

export function applyShellAssignment(
	name: string,
	rawValue: string,
	state: { cwd: string; readonly vars: Map<string, string> },
	scratchDirs: readonly string[],
	touched?: Set<string>,
	rawSource?: string,
): void {
	touched?.add(name);
	const unresolved = () =>
		state.vars.set(name, name === "TMPDIR" || name === "CDPATH" ? UNKNOWN_VAR : UNRESOLVED_SHELL_VALUE);
	if (rawSource !== undefined) {
		const exp = expandPosixShellWord({ kind: "arg", value: rawValue, raw: rawSource }, state.vars);
		if (!exp.unresolved) {
			state.vars.set(name, exp.value);
			return;
		}
	}
	if (/\$\(|`/.test(rawValue)) {
		const resolved = resolveMktempTarget(rawValue, state.cwd, state.vars, scratchDirs);
		if (resolved) state.vars.set(name, resolved);
		else unresolved();
		return;
	}
	const expanded = expandShellVars(rawValue, state.vars);
	if (/[$`\0]/.test(expanded)) unresolved();
	else state.vars.set(name, expanded);
}

export function hasParentTraversal(value: string): boolean {
	return /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value);
}

/** Strictly resolve `$(mktemp ...)` under GNU semantics; fails closed on unknown flags, unresolved vars, or `..`. */
export function resolveMktempTarget(
	rawValue: string,
	cwd: string,
	vars: ReadonlyMap<string, string>,
	_scratchDirs: readonly string[],
): string | undefined {
	const trimmed = rawValue.trim();
	const outer = tokenizeShellCommand(trimmed, "posix", { compound: true });
	const exps = outer?.length === 1 && outer[0]?.kind === "arg" ? outer[0].expansions : undefined;
	if (exps?.length !== 1 || exps[0]?.kind !== "command") return undefined;
	const body = exps[0].body;
	if (trimmed !== `$(${body})` && trimmed !== `\`${body}\``) return undefined;
	const innerTokens = tokenizeShellCommand(body.trim(), "posix", { compound: true });
	if (!innerTokens?.length) return undefined;
	const argv: string[] = [];
	for (const token of innerTokens) {
		if (token.kind !== "arg") return undefined;
		const nested = extractNestedExpansionScripts(token.expansions);
		if (nested.scripts.length > 0 || nested.unresolved.length > 0) return undefined;
		argv.push(token.value);
	}
	if (commandBasename(argv[0]!) !== "mktemp") return undefined;
	let [hasT, hasTmpdirFlag, endOfOpts] = [false, false, false];
	let [baseDir, suffix] = [undefined as string | undefined, undefined as string | undefined];
	const templates: string[] = [];
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i]!;
		if (endOfOpts || !arg.startsWith("-") || arg === "-") templates.push(arg);
		else if (arg === "--") endOfOpts = true;
		else if (/^(?:-[duqt]+|--(?:directory|dry-run|quiet))$/.test(arg))
			hasT ||= arg.startsWith("-") && !arg.startsWith("--") && arg.includes("t");
		else if (arg === "-p") {
			baseDir = argv[++i];
			if (!baseDir) return undefined;
		} else if (arg.startsWith("-p")) baseDir = arg.slice(2);
		else if (arg === "--tmpdir" || arg === "--tmpdir=") hasTmpdirFlag = true;
		else if (arg.startsWith("--tmpdir=")) baseDir = arg.slice(9);
		else if (arg === "--suffix") {
			suffix = argv[++i];
			if (suffix === undefined) return undefined;
		} else if (arg.startsWith("--suffix=")) suffix = arg.slice(9);
		else return undefined;
	}
	const bad = (s: string) => /[$`\0]/.test(s) || hasParentTraversal(s);
	const hasSlash = (s: string) => s.includes("/") || s.includes("\\");
	if (templates.length > 1 || (suffix !== undefined && (hasSlash(suffix) || bad(suffix)))) return undefined;
	const expTpl = templates[0] !== undefined ? expandShellVars(templates[0], vars) : undefined;
	const expBase = baseDir !== undefined ? expandShellVars(baseDir, vars) : undefined;
	if ((expTpl !== undefined && bad(expTpl)) || (expBase !== undefined && bad(expBase))) return undefined;
	const fileName = `${expTpl ?? "tmp.XXXXXX"}${suffix ?? ""}`;
	if (expBase !== undefined || hasT || hasTmpdirFlag || expTpl === undefined) {
		if (expTpl !== undefined && hasSlash(expTpl)) return undefined;
		const boundTmp = lookupShellVar(vars, "TMPDIR");
		if (boundTmp === UNKNOWN_VAR) return undefined;
		const envTmp = boundTmp !== undefined ? boundTmp : (process.env.TMPDIR ?? tmpdir());
		if (expBase === undefined && (!envTmp || bad(envTmp) || !nodePath.isAbsolute(envTmp))) return undefined;
		return nodePath.resolve(expBase !== undefined ? nodePath.resolve(cwd, expandPath(expBase)) : envTmp!, fileName);
	}
	return nodePath.resolve(cwd, expandPath(fileName));
}

export function isTempOrScratchPath(resolved: string, extraScratchDirs: readonly string[]): boolean {
	if (nodePath.basename(resolved) === ".git") return false;
	const parsedRoot = nodePath.parse(resolved).root;
	const roots = ["/tmp", parsedRoot ? nodePath.join(parsedRoot, "tmp") : "/tmp", tmpdir(), ...extraScratchDirs];
	if (process.env.TMPDIR) roots.push(process.env.TMPDIR);
	return roots.some((root) => {
		const abs = nodePath.resolve(root);
		return resolved !== abs && pathContains(abs, resolved);
	});
}

export const isFullyAbsolutePath = (p: string): boolean =>
	nodePath.isAbsolute(p) && (process.platform !== "win32" || /^[a-zA-Z]:[\\/]|^\\\\/.test(p));
export const expandTildeRaw = (p: string): string =>
	p === "~" ? homedir() : /^~[\\/]/.test(p) ? homedir() + p.slice(1) : p;
export const isDriveRelativePath = (p: string): boolean => /^[a-zA-Z]:(?![\\/])/.test(p);
export const quotePosixArg = (arg: string): string => `'${arg.replace(/'/g, `'\\''`)}'`;

export function findDeleteRoots(rest: readonly string[]): string[] | undefined {
	if (rest.some((a) => /^-files0-from(?:=|$)/.test(a))) return undefined;
	const roots: string[] = [];
	let i = 0;
	for (; i < rest.length; i++) {
		const a = rest[i]!;
		if (a === "-f" && i + 1 < rest.length) roots.push(rest[++i]!);
		else if (a === "-f") return undefined;
		else if (a === "-D") i++;
		else if (!/^(?:-[HLPEdsxX]|-O\d?)$/.test(a)) break;
	}
	for (; i < rest.length && !/^(?:-|[()!,]$)/.test(rest[i]!); i++) roots.push(rest[i]!);
	return roots.length > 0 ? roots : ["."];
}
