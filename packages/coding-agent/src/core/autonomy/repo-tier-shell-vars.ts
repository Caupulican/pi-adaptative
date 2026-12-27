/** Pure POSIX shell variable expansion, scratch-path resolution, and find-delete root helpers. */
import { homedir, tmpdir } from "node:os";
import nodePath from "node:path";
import {
	extractNestedExpansionScripts,
	tokenizeShellCommand,
} from "../../kernel/tool-contracts/shell-command-parser.ts";
import { pathContains } from "../../kernel/utils/paths.ts";
import { expandPath } from "../util/path-utils.ts";
import { commandBasename } from "./edge-policy.ts";

export const SHELL_VAR_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const SHELL_VAR_REF_RE = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}|([A-Za-z_][A-Za-z0-9_]*))/g;
export const [UNRESOLVED_SHELL_VALUE, UNKNOWN_VAR] = ["$__unresolved__", "\0unknown"];
export const UNKNOWN_CWD = "\0__unknown_cwd__";

export function expandShellVars(raw: string, vars: ReadonlyMap<string, string>, depth = 0): string {
	if (depth > 4) return raw;
	return raw.replace(SHELL_VAR_REF_RE, (full, braced?: string, fallback?: string, plain?: string) => {
		const key = braced ?? plain ?? "";
		const bound = vars.get(key);
		if (bound === UNKNOWN_VAR || (bound === undefined && vars.has("*"))) return UNRESOLVED_SHELL_VALUE;
		if (bound !== undefined && (fallback === undefined || bound !== "")) return bound;
		if (key === "TMPDIR" || key === "TMP" || key === "TEMP") {
			const envVal = process.env[key];
			if (envVal) return envVal;
			return fallback !== undefined ? expandShellVars(fallback, vars, depth + 1) : tmpdir();
		}
		return fallback !== undefined ? expandShellVars(fallback, vars, depth + 1) : full;
	});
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
		const envTmp = vars.has("TMPDIR") ? vars.get("TMPDIR") : (process.env.TMPDIR ?? tmpdir());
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
