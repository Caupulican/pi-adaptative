/** Pure POSIX shell variable lattice, ANSI-C/IFS expansion, wrapper peeling, and env-hook helpers. */
import { homedir, tmpdir } from "node:os";
import nodePath from "node:path";
import { physicalPathSync } from "../../kernel/path-scope.ts";
import {
	extractNestedExpansionScripts,
	hasWindowsPathPrefix,
	type ShellToken,
	tokenizeShellCommand,
} from "../../kernel/tool-contracts/shell-command-parser.ts";
import { pathContains } from "../../kernel/utils/paths.ts";
import { expandPath } from "../util/path-utils.ts";
import { commandBasename, type EdgeOperation } from "./edge-policy.ts";

export const SHELL_PREFIX_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=(.*)$/s;
const SHELL_VAR_REF_RE = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}|([A-Za-z_][A-Za-z0-9_]*))/g;
const GIT_CONFIG_KEY_INDEX_RE = /^GIT_CONFIG_KEY_(0|[1-9]\d*)$/;
const GIT_CONFIG_VALUE_INDEX_RE = /^GIT_CONFIG_VALUE_(0|[1-9]\d*)$/;
const GIT_HOOKS_KEY_RE = /^core\.hookspath$/i;
export const GIT_GLOBAL_SKIP_OPTS = new Set(
	"-C --git-dir --work-tree --namespace --exec-path --attr-source".split(" "),
);
const FIND_SAFE_VALUE_PREDS = new Set(
	"-name -iname -path -ipath -wholename -iwholename -regex -iregex -type -maxdepth -mindepth -mtime -mmin -size -user -group -perm -newer".split(
		" ",
	),
);
const PUBLISH_TOOLS = new Set(["npm", "pnpm", "yarn", "cargo", "twine", "docker"]);
const DEPLOY_TOOLS = new Set(["wrangler", "fly", "flyctl", "terraform", "kubectl", "helm", "vercel", "netlify"]);
const SIMPLE_ANSI_C: Record<string, string> = {
	...{ a: "\x07", b: "\x08", e: "\x1b", E: "\x1b", f: "\x0c", n: "\n", r: "\r", t: "\t", v: "\x0b" },
	...{ "\\": "\\", "'": "'", '"': '"', "?": "?" },
};

export const UNRESOLVED_SHELL_VALUE = "$?";
export const UNKNOWN_CWD = "\0__unknown_cwd__";

export type ShellVarExport = boolean | "unknown";
export type ShellVarBinding =
	| { readonly kind: "set"; readonly value: string; readonly exported: ShellVarExport }
	| { readonly kind: "unset"; readonly exported: ShellVarExport }
	| { readonly kind: "unknown"; readonly exported: ShellVarExport; readonly numeric?: true };
export type ShellVarMap = Map<string, ShellVarBinding>;
export type ReadonlyShellVarMap = ReadonlyMap<string, ShellVarBinding>;
export interface ExpandedPosixWord {
	value: string;
	expanded: boolean;
	unresolved: boolean;
	parts?: ExpansionPart[];
}
export interface ExpandedShellArg {
	readonly value: string;
	readonly unresolved: boolean;
	readonly expanded: boolean;
	readonly maySplit: boolean;
	readonly raw?: string;
}
export interface ShellPrefixAssignment {
	readonly name: string;
	readonly subscript?: string;
	readonly rawValue?: string;
	readonly rawToken?: ShellToken;
	readonly value: string;
	readonly quotedValue: boolean;
	readonly append?: boolean;
}
export interface ParsedPrefixAssign {
	readonly name: string;
	readonly subscript?: string;
	readonly append: boolean;
	readonly value: string;
}
interface ExpansionPart {
	text: string;
	split: boolean;
	unresolved: boolean;
	explicitQuote: boolean;
}

export const toExpandedArg = (value: string): ExpandedShellArg => ({
	value,
	unresolved: false,
	expanded: false,
	maySplit: false,
});
export const setBinding = (value: string, exported: ShellVarExport = "unknown"): ShellVarBinding => ({
	kind: "set",
	value,
	exported,
});
export const unsetBinding = (exported: ShellVarExport = false): ShellVarBinding => ({ kind: "unset", exported });
export const unknownBinding = (exported: ShellVarExport = "unknown", numeric = false): ShellVarBinding =>
	numeric ? { kind: "unknown", exported, numeric: true } : { kind: "unknown", exported };

export function resolveNamerefTarget(
	namerefs: ReadonlyMap<string, string | "unknown"> | undefined,
	name: string,
): { poisonAll: true } | { poisonAll: false; target: string; isRef: boolean } {
	if (!namerefs || namerefs.size === 0) return { poisonAll: false, target: name, isRef: false };
	let [cur, isRef] = [name, false];
	const seen = new Set<string>();
	while (true) {
		const ref = namerefs.get(cur);
		if (ref === undefined) return namerefs.has("*") ? { poisonAll: true } : { poisonAll: false, target: cur, isRef };
		if (ref === "unknown" || seen.has(cur)) return { poisonAll: true };
		seen.add(cur);
		[cur, isRef] = [ref, true];
	}
}

export function poisonVarMap(vars: ShellVarMap, touched?: Set<string>): void {
	for (const k of vars.keys()) {
		vars.set(k, unknownBinding("unknown"));
		touched?.add(k);
	}
	vars.set("*", unknownBinding("unknown"));
	touched?.add("*");
}

export function lookupShellVarBinding(
	vars: ReadonlyShellVarMap,
	key: string,
	envCleared = false,
): ShellVarBinding | undefined {
	const bound = vars.get(key);
	if (bound !== undefined) return bound;
	if (vars.has("*")) return unknownBinding("unknown");
	return envCleared ? unsetBinding(false) : undefined;
}

export function mergeShellVarMaps(a: ReadonlyShellVarMap, b: ReadonlyShellVarMap, touched?: Set<string>): ShellVarMap {
	const out: ShellVarMap = new Map();
	const isNum = (x: ShellVarBinding | undefined) =>
		x?.kind === "unset" ||
		(x?.kind === "set" && /^-?\d+$/.test(x.value)) ||
		(x?.kind === "unknown" && x.numeric === true);
	for (const k of new Set([...a.keys(), ...b.keys()])) {
		if (k === "*") {
			out.set("*", unknownBinding("unknown"));
			touched?.add("*");
			continue;
		}
		const [av, bv] = [a.get(k), b.get(k)];
		if (av?.exported !== bv?.exported) touched?.add(k);
		const exp: ShellVarExport =
			av !== undefined && bv !== undefined && av.exported === bv.exported ? av.exported : "unknown";
		if (av?.kind === "set" && bv?.kind === "set" && av.value === bv.value) out.set(k, setBinding(av.value, exp));
		else if (av?.kind === "unset" && bv?.kind === "unset") out.set(k, unsetBinding(exp));
		else {
			out.set(k, unknownBinding(exp, isNum(av) && isNum(bv)));
			touched?.add(k);
		}
	}
	return out;
}

export function stripPosixLineContinuations(raw: string): string {
	if (!raw.includes("\\")) return raw;
	let [out, quote, inDollarSingle, dollar] = ["", "" as "" | "'" | '"', false, false];
	for (let i = 0; i < raw.length; i++) {
		const [ch, next] = [raw[i]!, raw[i + 1]];
		if (quote === "'") {
			if (inDollarSingle && ch === "\\" && next !== undefined) [out, i] = [out + ch + next, i + 1];
			else {
				out += ch;
				if (ch === "'") [quote, inDollarSingle] = ["", false];
			}
			continue;
		}
		if (ch === "\\") {
			dollar = false;
			if (next === "\n") i++;
			else if (next === "\r" && raw[i + 2] === "\n") i += 2;
			else if (quote === '"') {
				if (next !== undefined && '"\\$`'.includes(next)) [out, i] = [out + ch + next, i + 1];
				else out += ch;
			} else if (hasWindowsPathPrefix(out) || next === undefined) out += ch;
			else [out, i] = [out + ch + next, i + 1];
			continue;
		}
		if (ch === '"' || (ch === "'" && !quote)) {
			inDollarSingle = !quote && ch === "'" && dollar;
			quote = quote === ch ? "" : ch;
			dollar = false;
		} else dollar = !quote && ch === "$";
		out += ch;
	}
	return out;
}

function closeDelim(src: string, start: number, open: string, close: string): number {
	if (open === "'" || open === '"' || open === "`") {
		for (let i = start; i < src.length; i++) {
			if (src[i] === "\\" && i + 1 < src.length) i++;
			else if (src[i] === close) return i;
		}
		return src.length;
	}
	let [depth, q] = [1, "" as "" | "'" | '"'];
	for (let i = start; i < src.length; i++) {
		const c = src[i]!;
		if (q === "'") {
			if (c === "'") q = "";
		} else if (c === "\\" && i + 1 < src.length) i++;
		else if (c === "'" && q !== '"') q = "'";
		else if (c === '"') q = q === '"' ? "" : '"';
		else if (!q && c === open) depth++;
		else if (!q && c === close && --depth === 0) return i;
	}
	return src.length;
}

/** Decode Bash/POSIX ANSI-C `$'...'` starting at `openQuoteIdx`; undefined on NUL, bad escape, or unclosed quote. */
export function decodeAnsiCQuote(src: string, openQuoteIdx: number): { value: string; end: number } | undefined {
	let out = "";
	for (let i = openQuoteIdx + 1; i < src.length; i++) {
		const ch = src[i]!;
		if (ch === "'") return { value: out, end: i };
		if (ch !== "\\") {
			if (ch === "\0") return undefined;
			out += ch;
			continue;
		}
		const esc = src[++i];
		if (esc === undefined) return undefined;
		if (Object.hasOwn(SIMPLE_ANSI_C, esc)) out += SIMPLE_ANSI_C[esc]!;
		else if (esc >= "0" && esc <= "7") {
			let digits = esc;
			for (let k = 0; k < 2 && src[i + 1] !== undefined && src[i + 1]! >= "0" && src[i + 1]! <= "7"; k++)
				digits += src[++i]!;
			const code = Number.parseInt(digits, 8);
			if (code === 0 || code > 0x7f) return undefined;
			out += String.fromCharCode(code);
		} else if (esc === "x" || esc === "u" || esc === "U") {
			const maxLen = esc === "x" ? 2 : esc === "u" ? 4 : 8;
			let digits = "";
			for (let k = 0; k < maxLen && /[0-9A-Fa-f]/.test(src[i + 1] ?? ""); k++) digits += src[++i]!;
			if (!digits) return undefined;
			const code = Number.parseInt(digits, 16);
			if (code === 0 || code > (esc === "x" ? 0x7f : 0x10ffff) || (esc !== "x" && code >= 0xd800 && code <= 0xdfff))
				return undefined;
			out += String.fromCodePoint(code);
		} else if (esc === "c") {
			const ctrl = src[++i];
			if (!ctrl || ctrl === "\\" || ctrl === "'" || ctrl.charCodeAt(0) > 0x7f) return undefined;
			const code = ctrl === "?" ? 0x7f : ctrl.toUpperCase().charCodeAt(0) ^ 0x40;
			if (code === 0 || code > 0x7f) return undefined;
			out += String.fromCharCode(code);
		} else return undefined;
	}
	return undefined;
}

export function expandShellVars(raw: string, vars: ReadonlyShellVarMap, envCleared = false, depth = 0): string {
	if (depth > 4) return raw;
	return raw.replace(SHELL_VAR_REF_RE, (full, braced?: string, fallback?: string, plain?: string) => {
		const key = braced ?? plain ?? "";
		const bound = lookupShellVarBinding(vars, key, envCleared);
		if (bound?.kind === "unknown") return UNRESOLVED_SHELL_VALUE;
		if (bound?.kind === "set") {
			if (fallback === undefined || bound.value !== "") return bound.value;
			return expandShellVars(fallback, vars, envCleared, depth + 1);
		}
		if (bound?.kind === "unset")
			return fallback !== undefined ? expandShellVars(fallback, vars, envCleared, depth + 1) : "";
		if (!envCleared && (key === "TMPDIR" || key === "TMP" || key === "TEMP")) {
			const envVal = process.env[key];
			if (envVal) return envVal;
			return fallback !== undefined ? expandShellVars(fallback, vars, envCleared, depth + 1) : tmpdir();
		}
		return full;
	});
}

export function expandPosixShellWord(
	token: ShellToken | string,
	vars: ReadonlyShellVarMap,
	opts?: { strictFallback?: boolean; substituteUnresolved?: boolean; envCleared?: boolean; collectParts?: boolean },
	depth = 0,
): ExpandedPosixWord {
	const [sub, strict, envCleared, collect] = [
		opts?.substituteUnresolved === true,
		opts?.strictFallback === true,
		opts?.envCleared === true,
		opts?.collectParts === true,
	];
	if (depth > 4) {
		const val = sub ? UNRESOLVED_SHELL_VALUE : "";
		return {
			value: val,
			expanded: true,
			unresolved: true,
			...(collect ? { parts: [{ text: val, split: false, unresolved: true, explicitQuote: false }] } : {}),
		};
	}
	const raw = typeof token === "string" ? undefined : token.raw;
	let [value, expanded, unresolved] = ["", false, false];
	const parts: ExpansionPart[] = [];
	const push = (text: string, split: boolean, isUnres = false, explicitQuote = false) => {
		if (text) value += text;
		if (!collect || (!text && !isUnres && !explicitQuote)) return;
		const last = parts[parts.length - 1];
		if (last && last.split === split && last.unresolved === isUnres) {
			last.text += text;
			last.explicitQuote ||= explicitQuote;
		} else parts.push({ text, split, unresolved: isUnres, explicitQuote });
	};
	const markUnresolved = (split = false) => {
		unresolved = true;
		if (sub) push(UNRESOLVED_SHELL_VALUE, split, true);
	};
	const expandParam = (src: string, start: number, inDouble: boolean, d: number, splitLiteral: boolean): number => {
		const [next, split] = [src[start + 1], !inDouble];
		if (!inDouble && next === "'") {
			expanded = true;
			const decoded = decodeAnsiCQuote(src, start + 1);
			if (decoded) {
				push(decoded.value, false, false, true);
				return decoded.end;
			}
			markUnresolved(false);
			return sub ? closeDelim(src, start + 2, "'", "'") : src.length;
		}
		if (next === "(" || next === "[" || (!inDouble && next === '"')) {
			expanded = true;
			markUnresolved(split);
			return sub ? closeDelim(src, start + 2, next, next === "(" ? ")" : next === "[" ? "]" : next) : src.length;
		}
		if (next === "{") {
			const close = findBalancedClose(src, start + 2, "{", "}", !inDouble);
			expanded = true;
			if (close < 0) {
				markUnresolved(split);
				return src.length;
			}
			const m = /^([A-Za-z_][A-Za-z0-9_]*)(?::-([\s\S]*))?$/.exec(src.slice(start + 2, close));
			if (!m) {
				markUnresolved(split);
				return close;
			}
			const [key, fallback] = [m[1]!, m[2]];
			const bound = lookupShellVarBinding(vars, key, envCleared);
			if (bound?.kind === "unknown") markUnresolved(split);
			else if (bound?.kind === "set") {
				if (fallback === undefined || bound.value !== "") push(bound.value, split);
				else walk(fallback, inDouble, d + 1, !inDouble);
			} else if (bound?.kind === "unset") {
				if (fallback !== undefined) walk(fallback, inDouble, d + 1, !inDouble);
			} else if (!strict && !envCleared && (key === "TMPDIR" || key === "TMP" || key === "TEMP")) {
				const envVal = process.env[key];
				if (envVal) push(envVal, split);
				else if (fallback !== undefined) walk(fallback, inDouble, d + 1, !inDouble);
				else push(tmpdir(), split);
			} else markUnresolved(split);
			return close;
		}
		if (next !== undefined && /[A-Za-z_]/.test(next)) {
			let end = start + 2;
			while (end < src.length && /[A-Za-z0-9_]/.test(src[end]!)) end++;
			const key = src.slice(start + 1, end);
			expanded = true;
			const bound = lookupShellVarBinding(vars, key, envCleared);
			if (bound?.kind === "unknown") markUnresolved(split);
			else if (bound?.kind === "set") push(bound.value, split);
			else if (bound?.kind !== "unset") {
				if (!strict && !envCleared && (key === "TMPDIR" || key === "TMP" || key === "TEMP"))
					push(process.env[key] || tmpdir(), split);
				else markUnresolved(split);
			}
			return end - 1;
		}
		if (next !== undefined && /[@*#?$!0-9-]/.test(next)) {
			expanded = true;
			markUnresolved(split);
			return start + 1;
		}
		push("$", !inDouble && splitLiteral);
		return start;
	};
	const consumeExpandable = (src: string, i: number, inDouble: boolean, d: number, splitLiteral: boolean): number => {
		const ch = src[i]!;
		if (ch === "`") {
			expanded = true;
			markUnresolved(!inDouble);
			return sub ? closeDelim(src, i + 1, "`", "`") : i;
		}
		if (ch === "$") return expandParam(src, i, inDouble, d, splitLiteral);
		push(ch, !inDouble && splitLiteral);
		return i;
	};
	const walk = (src: string, inDouble: boolean, d: number, splitLiteral = false): void => {
		if (d > 4) {
			expanded = true;
			markUnresolved(!inDouble);
			return;
		}
		let quote: "" | "'" | '"' = inDouble ? '"' : "";
		for (let i = 0; i < src.length && (sub || !unresolved); i++) {
			const [ch, next] = [src[i]!, src[i + 1]];
			if (quote === "'") {
				if (ch === "'") quote = "";
				else push(ch, false, false, true);
			} else if (ch === "\\") {
				if (quote === '"') {
					if (next !== undefined && '"\\$`'.includes(next)) {
						push(next, false, false, true);
						i++;
					} else push(ch, false, false, true);
				} else if (hasWindowsPathPrefix(value)) push(ch, false);
				else if (value === "" && next === "\\") {
					push("\\\\", false, false, true);
					i++;
				} else if (next !== undefined) {
					push(next, false, false, true);
					i++;
				} else push(ch, false);
			} else if (quote === '"') {
				if (ch === '"') quote = "";
				else {
					push("", false, false, true);
					i = consumeExpandable(src, i, true, d, splitLiteral);
				}
			} else if (ch === "'" || ch === '"') {
				quote = ch;
				push("", false, false, true);
			} else i = consumeExpandable(src, i, false, d, splitLiteral);
		}
	};
	if (raw !== undefined) walk(stripPosixLineContinuations(raw), false, depth, false);
	else {
		const src = typeof token === "string" ? token : token.value;
		for (let i = 0; i < src.length && (sub || !unresolved); i++) i = consumeExpandable(src, i, false, depth, false);
	}
	return { value, expanded, unresolved, ...(collect ? { parts } : {}) };
}

export function resolveIfsValue(vars: ReadonlyShellVarMap, envCleared = false): string | "unknown" {
	const bound = lookupShellVarBinding(vars, "IFS", envCleared);
	if (bound?.kind === "unknown") return "unknown";
	if (bound?.kind === "set") return bound.value;
	if (bound?.kind === "unset") return " \t\n";
	return envCleared ? " \t\n" : (process.env.IFS ?? " \t\n");
}

function splitWordPartsByIfs(
	parts: readonly ExpansionPart[],
	ifs: string | "unknown",
	expanded: boolean,
	raw: string | undefined,
): ExpandedShellArg[] {
	const withRaw = (f: ExpandedShellArg): ExpandedShellArg => (raw !== undefined ? { ...f, raw } : f);
	if (parts.length === 0) return [];
	if (ifs === "unknown" && parts.some((p) => p.split && (p.text.length > 0 || p.unresolved)))
		return [withRaw({ value: UNRESOLVED_SHELL_VALUE, unresolved: true, expanded: true, maySplit: true })];
	if (ifs === "" || ifs === "unknown") {
		return [
			withRaw({
				value: parts.map((p) => p.text).join(""),
				unresolved: parts.some((p) => p.unresolved),
				expanded,
				maySplit: parts.some((p) => p.split && p.unresolved),
			}),
		];
	}
	const [ifsWs, ifsNonWs] = [new Set<string>(), new Set<string>()];
	for (const ch of ifs) (ch === " " || ch === "\t" || ch === "\n" ? ifsWs : ifsNonWs).add(ch);
	const fields: ExpandedShellArg[] = [];
	let [cur, curUnres, curHas, curMaySplit, splitOccurred] = ["", false, false, false, false];
	let delimState: "none" | "ws" | "nonws" = "none";
	const flush = () => {
		fields.push({ value: cur, unresolved: curUnres, expanded, maySplit: curMaySplit });
		[cur, curUnres, curHas, curMaySplit] = ["", false, false, false];
	};
	for (const part of parts) {
		if (!part.split || part.unresolved) {
			cur += part.text;
			curUnres ||= part.unresolved;
			curMaySplit ||= part.split && part.unresolved;
			if (part.text.length > 0 || part.unresolved || part.explicitQuote) [curHas, delimState] = [true, "none"];
			continue;
		}
		for (const ch of part.text) {
			const isWs = ifsWs.has(ch);
			const isNonWs = !isWs && ifsNonWs.has(ch);
			if (isWs || isNonWs) {
				splitOccurred = true;
				if (curHas) {
					flush();
					delimState = isWs ? "ws" : "nonws";
				} else if (isNonWs) {
					if (delimState !== "ws") flush();
					delimState = "nonws";
				}
			} else [cur, curHas, delimState] = [cur + ch, true, "none"];
		}
	}
	if (curHas) flush();
	return fields.length === 1 && !splitOccurred && raw !== undefined ? [withRaw(fields[0]!)] : fields;
}

export function expandCallerPosixWords(
	tokens: readonly (ShellToken | string)[],
	vars: ReadonlyShellVarMap,
	envCleared = false,
	onTokenExpanded?: (token: ShellToken | string) => boolean | undefined,
): ExpandedShellArg[] {
	let ifs = resolveIfsValue(vars, envCleared);
	const out: ExpandedShellArg[] = [];
	for (const token of tokens) {
		const raw = typeof token === "string" ? undefined : token.raw;
		if (typeof token !== "string" && raw !== undefined && !/[$`]/.test(raw)) {
			out.push({ value: token.value, unresolved: false, expanded: false, maySplit: false, raw });
		} else {
			const exp = expandPosixShellWord(token, vars, { substituteUnresolved: true, envCleared, collectParts: true });
			out.push(...splitWordPartsByIfs(exp.parts ?? [], ifs, exp.expanded, raw));
		}
		if (onTokenExpanded?.(token)) ifs = resolveIfsValue(vars, envCleared);
	}
	return out;
}

export function findBacktickClose(src: string, start: number): number {
	for (let i = start; i < src.length; i++) {
		if (src[i] === "\\" && i + 1 < src.length) i++;
		else if (src[i] === "`") return i;
	}
	return -1;
}

export function findBalancedClose(
	src: string,
	start: number,
	open: string,
	close: string,
	allowSingle: boolean,
	allowComments = false,
	nestDepth = 0,
): number {
	if (nestDepth > 32) return -1;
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
		if (ch === "`") {
			const subEnd = findBacktickClose(src, i + 1);
			if (subEnd < 0) return -1;
			dollar = false;
			i = subEnd;
			continue;
		}
		if (ch === "$" && (src[i + 1] === "(" || src[i + 1] === "{")) {
			const isCmd = src[i + 1] === "(";
			const subEnd = findBalancedClose(
				src,
				i + 2,
				src[i + 1]!,
				isCmd ? ")" : "}",
				isCmd || (allowSingle && q !== '"'),
				isCmd,
				nestDepth + 1,
			);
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
		if (allowSingle && ch === "'") [q, inDS, dollar] = ["'", dollar, false];
		else if (ch === '"') [q, dollar] = ['"', false];
		else if (ch === open) {
			dollar = false;
			depth++;
		} else if (ch === close) {
			dollar = false;
			if (--depth === 0) return i;
		} else dollar = ch === "$";
	}
	return -1;
}

export function parseSubscriptTarget(src: string): { readonly name: string; readonly subscript?: string } | undefined {
	const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[|$)/u.exec(src);
	if (!m) return undefined;
	const name = m[1]!;
	if (name.length === src.length) return { name };
	const close = findBalancedClose(src, name.length + 1, "[", "]", true);
	return close === src.length - 1 ? { name, subscript: src.slice(name.length + 1, close) } : undefined;
}

export function parseShellPrefixAssign(src: string): ParsedPrefixAssign | undefined {
	const m = SHELL_PREFIX_ASSIGN_RE.exec(src);
	if (m) return { name: m[1]!, append: m[2] === "+", value: m[3]! };
	const subStart = /^([A-Za-z_][A-Za-z0-9_]*)\[/u.exec(src);
	if (!subStart) return undefined;
	const name = subStart[1]!;
	const close = findBalancedClose(src, name.length + 1, "[", "]", true);
	if (close < 0) return undefined;
	const subscript = src.slice(name.length + 1, close);
	const after = src[close + 1];
	if (after === "=") return { name, subscript, append: false, value: src.slice(close + 2) };
	if (after === "+" && src[close + 2] === "=") return { name, subscript, append: true, value: src.slice(close + 3) };
	return undefined;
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
		const assign = parseShellPrefixAssign(raw !== undefined ? stripPosixLineContinuations(raw) : val);
		if (!assign) break;
		const valAssign = parseShellPrefixAssign(val);
		const quotedValue =
			raw !== undefined
				? /['"\\]/.test(assign.value) && (typeof word === "string" || !word.expansions?.length)
				: false;
		prefix.push({
			name: assign.name,
			...(assign.subscript !== undefined ? { subscript: assign.subscript } : {}),
			...(raw !== undefined ? { rawValue: assign.value } : {}),
			...(typeof word !== "string" ? { rawToken: word } : {}),
			value: valAssign ? valAssign.value : assign.value,
			quotedValue,
			...(assign.append ? { append: true } : {}),
		});
	}
	return { prefix, seg: words.slice(i) };
}

export function applyShellAssignment(
	name: string,
	rawValue: string,
	state: {
		cwd: string;
		readonly vars: ShellVarMap;
		readonly namerefs?: ReadonlyMap<string, string | "unknown">;
		readonly transformed?: ReadonlySet<string>;
		envCleared?: boolean;
		allexport?: boolean | "unknown";
	},
	scratchDirs: readonly string[],
	touched?: Set<string>,
	rawSource?: string,
	append = false,
	readVars: ReadonlyShellVarMap = state.vars,
	explicitExport?: boolean,
	isSubscript = false,
): void {
	const ref = resolveNamerefTarget(state.namerefs, name);
	if (ref.poisonAll) {
		poisonVarMap(state.vars, touched);
		state.vars.set(name, unknownBinding(explicitExport ?? "unknown"));
		touched?.add(name);
		return;
	}
	if (ref.isRef) {
		state.vars.set(name, unknownBinding("unknown"));
		state.vars.set(ref.target, unknownBinding("unknown"));
		touched?.add(name);
		touched?.add(ref.target);
		return;
	}
	touched?.add(name);
	const prev = state.vars.get(name);
	const nextExported: ShellVarExport =
		explicitExport !== undefined
			? explicitExport
			: state.allexport === true || prev?.exported === true
				? true
				: state.allexport === "unknown"
					? "unknown"
					: prev?.exported === false || state.envCleared
						? false
						: "unknown";
	if (isSubscript || state.transformed?.has(name) || state.transformed?.has("*"))
		return void state.vars.set(name, unknownBinding(nextExported));
	const commit = (val: string) => {
		if (!append) return void state.vars.set(name, setBinding(val, nextExported));
		const prevRead = lookupShellVarBinding(readVars, name, state.envCleared);
		if (prevRead?.kind === "set") state.vars.set(name, setBinding(prevRead.value + val, nextExported));
		else if (prevRead?.kind === "unset") state.vars.set(name, setBinding(val, nextExported));
		else state.vars.set(name, unknownBinding(nextExported));
	};
	if (rawSource !== undefined) {
		const exp = expandPosixShellWord({ kind: "arg", value: rawValue, raw: rawSource }, readVars, {
			envCleared: state.envCleared,
		});
		if (!exp.unresolved) {
			commit(exp.value);
			return;
		}
	}
	if (/\$\(|`/.test(rawValue)) {
		const resolved = resolveMktempTarget(rawValue, state.cwd, readVars, scratchDirs, state.envCleared);
		if (resolved) commit(resolved);
		else state.vars.set(name, unknownBinding(nextExported));
		return;
	}
	const expanded = expandShellVars(rawValue, readVars, state.envCleared);
	if (/[$`\0]/.test(expanded)) state.vars.set(name, unknownBinding(nextExported));
	else commit(expanded);
}

export function buildCommandEnvVars(
	prefix: readonly ShellPrefixAssignment[],
	cwd: string,
	callerVars: ReadonlyShellVarMap,
	scratchDirs: readonly string[],
	opts: {
		exportedOnly: boolean;
		envCleared?: boolean;
		namerefs?: ReadonlyMap<string, string | "unknown">;
		transformed?: ReadonlySet<string>;
		readVars?: ReadonlyShellVarMap;
	},
): ShellVarMap {
	const cmdVars: ShellVarMap = new Map();
	if (!opts.exportedOnly) for (const [k, v] of callerVars) cmdVars.set(k, v);
	else {
		for (const [k, b] of callerVars) {
			if (k === "*") cmdVars.set("*", unknownBinding("unknown"));
			else if (b.kind === "set" && b.exported === true) cmdVars.set(k, setBinding(b.value, true));
			else if (b.kind === "unset" || b.exported === false) cmdVars.set(k, unsetBinding(false));
			else cmdVars.set(k, unknownBinding("unknown"));
		}
	}
	if (prefix.length === 0) return cmdVars;
	const readVars: ShellVarMap = new Map(opts.readVars ?? callerVars);
	for (const p of prefix) {
		const prevRead = readVars.get(p.name);
		const ref = resolveNamerefTarget(opts.namerefs, p.name);
		applyShellAssignment(
			p.name,
			p.value,
			{ cwd, vars: cmdVars, namerefs: opts.namerefs, transformed: opts.transformed, envCleared: opts.envCleared },
			scratchDirs,
			undefined,
			p.rawValue,
			p.append,
			readVars,
			true,
			Boolean(p.subscript),
		);
		const nextVal = cmdVars.get(p.name);
		if (ref.poisonAll) poisonVarMap(readVars);
		else if (ref.isRef) readVars.set(ref.target, unknownBinding("unknown"));
		readVars.set(
			p.name,
			prevRead?.kind === "set" && nextVal?.kind === "set" && prevRead.value === nextVal.value
				? prevRead
				: unknownBinding("unknown"),
		);
	}
	return cmdVars;
}

function hasHooksPathConfigParam(raw: string): boolean {
	for (let i = 0; i < raw.length; ) {
		while (i < raw.length && /\s/.test(raw[i]!)) i++;
		let entry = "";
		while (i < raw.length && !/\s/.test(raw[i]!)) {
			if (raw[i] === "'") {
				const end = raw.indexOf("'", i + 1);
				entry += raw.slice(i + 1, end === -1 ? raw.length : end);
				i = end === -1 ? raw.length : end + 1;
			} else if (raw[i] === "\\" && i + 1 < raw.length) {
				entry += raw[i + 1]!;
				i += 2;
			} else entry += raw[i++]!;
		}
		if (entry.split("=", 1)[0]!.trim().toLowerCase() === "core.hookspath") return true;
	}
	return false;
}

export function detectGitEnvHookBypass(shellVars: ReadonlyShellVarMap, envCleared = false): string | undefined {
	const params = shellVars.get("GIT_CONFIG_PARAMETERS");
	if (params?.kind === "unknown") return "overrides core.hooksPath via unresolved GIT_CONFIG_PARAMETERS";
	if (params?.kind === "set" && hasHooksPathConfigParam(params.value))
		return "overrides core.hooksPath via GIT_CONFIG_PARAMETERS";
	const hasVal = (idx: string) => {
		const vb = shellVars.get(`GIT_CONFIG_VALUE_${idx}`);
		return (vb !== undefined && vb.kind !== "unset") || shellVars.has("*");
	};
	const countB = lookupShellVarBinding(shellVars, "GIT_CONFIG_COUNT", envCleared);
	const isSet = countB?.kind === "set";
	if (isSet && (!/^\s*\+?\d+$/.test(countB.value) || Number(countB.value) <= 0)) return undefined;
	if (!isSet && countB?.kind !== "unknown" && !(countB === undefined && !envCleared)) return undefined;
	const count = isSet ? Number(countB.value) : Number.POSITIVE_INFINITY;
	for (const [k, kb] of shellVars) {
		const m = GIT_CONFIG_KEY_INDEX_RE.exec(k);
		if (!m || Number(m[1]) >= count || !hasVal(m[1]!)) continue;
		if (kb.kind === "unknown" || (kb.kind === "set" && GIT_HOOKS_KEY_RE.test(kb.value)))
			return `overrides core.hooksPath via ${k}`;
	}
	if (isSet || countB?.kind === "unknown") {
		for (const [k, vb] of shellVars) {
			const m = GIT_CONFIG_VALUE_INDEX_RE.exec(k);
			if (!m || Number(m[1]) >= count || vb.kind === "unset") continue;
			const keyB = shellVars.get(`GIT_CONFIG_KEY_${m[1]!}`);
			const safeKey =
				(keyB?.kind === "set" && !GIT_HOOKS_KEY_RE.test(keyB.value)) ||
				(keyB?.kind === "unset" && (!isSet || !shellVars.has("*")));
			if (!safeKey && (!isSet || shellVars.has("*") || keyB?.kind !== "unset"))
				return `overrides core.hooksPath via ${k}`;
		}
	}
	return undefined;
}

export type PeeledBuiltinWrapper =
	| { kind: "run"; args: ExpandedShellArg[] }
	| { kind: "noop" }
	| { kind: "unresolved"; reason: string };

export function peelInProcessBuiltinWrappers(args: readonly ExpandedShellArg[]): PeeledBuiltinWrapper {
	let cur = [...args];
	for (let hop = 0; hop < 16 && cur.length > 0; hop++) {
		const head = cur[0]!;
		if (head.unresolved || (head.value !== "command" && head.value !== "builtin")) return { kind: "run", args: cur };
		if (head.value === "command") {
			let [i, isQuery] = [1, false];
			for (; i < cur.length; i++) {
				const a = cur[i]!;
				if (a.unresolved) return { kind: "unresolved", reason: "command wrapper has unresolved option" };
				if (a.value === "--") {
					i++;
					break;
				}
				if (/^-[pVv]+$/.test(a.value)) isQuery ||= /[vV]/.test(a.value);
				else if (a.value.startsWith("-") && a.value !== "-")
					return { kind: "unresolved", reason: "unrecognized command option" };
				else break;
			}
			if (isQuery || i >= cur.length) return { kind: "noop" };
			cur = cur.slice(i);
		} else {
			let i = 1;
			const a = cur[i];
			if (a?.unresolved) return { kind: "unresolved", reason: "builtin wrapper has unresolved option" };
			if (a?.value === "--") i++;
			else if (a?.value.startsWith("-") && a.value !== "-")
				return { kind: "unresolved", reason: "unrecognized builtin option" };
			if (i >= cur.length) return { kind: "noop" };
			cur = cur.slice(i);
		}
	}
	return { kind: "unresolved", reason: "nested in-process wrapper depth exceeded" };
}

export function resolveEnvDir(curCwd: string, raw: string | undefined): string {
	if (!raw || /[$`\0]/.test(raw)) return UNKNOWN_CWD;
	const rawExp = expandTildeRaw(raw);
	if (isDriveRelativePath(rawExp) || (curCwd === UNKNOWN_CWD && !isFullyAbsolutePath(rawExp))) return UNKNOWN_CWD;
	try {
		return physicalPathSync(curCwd === UNKNOWN_CWD ? "/" : curCwd, rawExp);
	} catch {
		return UNKNOWN_CWD;
	}
}

export function applySetOptions(
	seg: readonly ExpandedShellArg[],
	state: { physical?: boolean | "unknown"; allexport?: boolean | "unknown" },
): boolean {
	if (commandBasename(seg[0]!.value) !== "set") return false;
	for (let j = 1; j < seg.length; j++) {
		const arg = seg[j]!;
		if (arg.unresolved) {
			[state.physical, state.allexport] = ["unknown", "unknown"];
			return true;
		}
		const a = arg.value;
		if (a === "--" || a === "-" || !/^[+-][A-Za-z]+$/.test(a)) break;
		const on = a[0] === "-";
		for (let k = 1; k < a.length; k++) {
			if (a[k] === "P") state.physical = on;
			else if (a[k] === "a") state.allexport = on;
			else if (a[k] === "o") {
				const optArg = a.slice(k + 1) ? undefined : seg[++j];
				if (optArg?.unresolved) {
					[state.physical, state.allexport] = ["unknown", "unknown"];
					return true;
				}
				const opt = a.slice(k + 1) || optArg?.value;
				if (opt === "physical") state.physical = on;
				else if (opt === "allexport") state.allexport = on;
				break;
			}
		}
	}
	return true;
}

export function applyDirectoryChange(
	seg: readonly ExpandedShellArg[],
	curCwd: string,
	envVars: ReadonlyShellVarMap,
	defaultPhysical: boolean | "unknown" = false,
	envCleared = false,
) {
	const cmd = commandBasename(seg[0]!.value);
	if (cmd === "popd") return UNKNOWN_CWD;
	if (cmd !== "cd" && cmd !== "pushd" && cmd !== "chdir") return undefined;
	if (seg.slice(1).some((a) => a.unresolved)) return UNKNOWN_CWD;
	let [j, physical] = [1, defaultPhysical];
	for (; j < seg.length; j++) {
		const a = seg[j]!.value;
		if (a === "--" && ++j) break;
		if (cmd === "pushd" ? /^[+-]/.test(a) : a.startsWith("-") && a !== "-" && !/^-[LPpe@]+$/.test(a))
			return UNKNOWN_CWD;
		if (cmd === "pushd" || !/^-[LPpe@]+$/.test(a)) break;
		for (const ch of a.slice(1)) if (ch === "L" || ch === "P") physical = ch === "P";
	}
	if ((j === seg.length && cmd === "pushd") || (j < seg.length && (seg.length - j > 1 || seg[j]!.value === "-")))
		return UNKNOWN_CWD;
	const homeB = lookupShellVarBinding(envVars, "HOME", envCleared);
	const cdpathB = lookupShellVarBinding(envVars, "CDPATH", envCleared);
	if (homeB?.kind === "unknown" && (j === seg.length || /^~(?:[\\/]|$)/.test(seg[j]!.value))) return UNKNOWN_CWD;
	const homeVal = homeB?.kind === "set" ? homeB.value : homeB?.kind === "unset" ? "" : undefined;
	const raw = j === seg.length ? (homeVal !== undefined ? homeVal || "$UNSET_HOME" : homedir()) : seg[j]!.value;
	const cdpathVal = cdpathB?.kind === "set" ? cdpathB.value : cdpathB?.kind === "unset" ? "" : undefined;
	const cdpath =
		cmd === "pushd" || j === seg.length
			? ""
			: cdpathB?.kind === "unknown"
				? "\0"
				: (cdpathVal ?? (envCleared ? "" : process.env.CDPATH));
	if ((cdpath && !/^(?:[\\/]|~(?:[\\/]|$)|\.\.?(?:[\\/]|$)|[a-zA-Z]:)/.test(raw)) || physical === "unknown")
		return UNKNOWN_CWD;
	if (physical) return resolveEnvDir(curCwd, raw);
	const rawTarget = expandTildeRaw(raw);
	return /[$`\0]/.test(raw) ||
		isDriveRelativePath(rawTarget) ||
		(curCwd === UNKNOWN_CWD && !isFullyAbsolutePath(rawTarget))
		? UNKNOWN_CWD
		: nodePath.resolve(curCwd === UNKNOWN_CWD ? "/" : curCwd, rawTarget);
}

const isSafeUnresolvedGitConfig = (arg: ExpandedShellArg, inlinePrefixLen: number): boolean => {
	if (arg.maySplit) return false;
	const eq = arg.value.indexOf("=", inlinePrefixLen);
	if (eq <= inlinePrefixLen) return false;
	const key = arg.value.slice(inlinePrefixLen, eq).trim().toLowerCase();
	return !key.includes(UNRESOLVED_SHELL_VALUE) && key !== "core.hookspath" && !key.startsWith("alias.");
};

export function classifyUnresolvedSecurityArgs(
	tool: string,
	args: readonly ExpandedShellArg[],
	repoTier: string,
	deleteTools: ReadonlySet<string>,
	gitWorktreeDiscardSubcmds: ReadonlySet<string>,
): Array<{ class: EdgeOperation["class"]; reason: string }> {
	const out: Array<{ class: EdgeOperation["class"]; reason: string }> = [];
	const push = (cls: EdgeOperation["class"], reason: string) => out.push({ class: cls, reason });
	const rest = args.slice(1);
	if (tool === "git") {
		let subIdx = -1;
		for (let i = 0; i < rest.length; i++) {
			const a = rest[i]!;
			if (a.unresolved) {
				push("settings.authority", "executes git with unresolved global option or subcommand");
				return out;
			}
			if (a.value === "-c" || a.value === "--config-env") {
				const cfg = rest[++i];
				if (cfg?.unresolved && !isSafeUnresolvedGitConfig(cfg, 0))
					push("settings.authority", "overrides git config with unresolved value");
			} else if (GIT_GLOBAL_SKIP_OPTS.has(a.value)) {
				if (rest[++i]?.maySplit) push("settings.authority", `passes splitting argument to ${a.value}`);
			} else if (!a.value.startsWith("-")) {
				subIdx = i;
				break;
			}
		}
		if (subIdx < 0) return out;
		const [sub, gitRest] = [rest[subIdx]!.value, rest.slice(subIdx + 1)];
		if (sub === "push" && gitRest.some((a) => a.unresolved))
			push("git.publish", "runs git push with unresolved argument");
		else if (sub === "tag") {
			let [isList, pastDash] = [false, false];
			for (const a of gitRest) {
				if (!pastDash && a.value === "--") pastDash = true;
				else if (!pastDash && /^-(?:l|-list)$/.test(a.value)) isList = true;
				else if (a.unresolved && !(isList && pastDash && !a.maySplit)) {
					push("git.publish", "runs git tag with unresolved argument");
					break;
				}
			}
		} else if (repoTier !== "personal" && gitWorktreeDiscardSubcmds.has(sub) && gitRest.some((a) => a.unresolved))
			push("destructive.fs", `runs git ${sub} with unresolved argument in a ${repoTier} repository`);
		return out;
	}
	if (deleteTools.has(tool) && rest.some((a) => a.unresolved)) {
		push("destructive.fs", `runs ${tool} with unresolved argument`);
		return out;
	}
	if (tool === "find") {
		const hasDelete = rest.some((a) => a.value === "-delete");
		for (let i = 0; i < rest.length; i++) {
			const a = rest[i]!;
			if (!a.unresolved) {
				if (!hasDelete && FIND_SAFE_VALUE_PREDS.has(a.value) && rest[i + 1] && !rest[i + 1]!.maySplit) i++;
				continue;
			}
			push(
				"destructive.fs",
				hasDelete ? "deletes via find with unresolved argument" : "runs find with unresolved argument",
			);
			break;
		}
		return out;
	}
	if (tool === "gh") {
		const [topic, verb] = rest.filter((a) => !a.value.startsWith("-") || a.unresolved);
		if (!topic || topic.unresolved) push("package.publish", "runs gh with unresolved topic");
		else if (topic.value === "release" && (!verb || verb.unresolved || rest.some((a) => a.maySplit)))
			push("package.publish", "runs gh release with unresolved argument");
		else if (
			repoTier !== "personal" &&
			(verb?.unresolved || (topic.value === "api" && rest.some((a) => a.unresolved)))
		)
			push("forge.write", `runs gh with unresolved argument in a ${repoTier} repository`);
		return out;
	}
	if (tool === "chmod" && rest.some((a) => a.maySplit || (a.unresolved && a !== rest[rest.length - 1]))) {
		push("settings.authority", "runs chmod with unresolved mode or splitting argument");
		return out;
	}
	if (PUBLISH_TOOLS.has(tool)) {
		const first = rest.find((a) => !a.value.startsWith("-") || a.unresolved);
		if (
			first?.unresolved ||
			rest.some((a, idx) => a.maySplit && (!first || idx <= rest.indexOf(first))) ||
			(tool === "docker" && first?.value === "buildx" && rest.some((a) => a.unresolved && a.value.startsWith("-")))
		)
			push("package.publish", `runs ${tool} with unresolved subcommand or flag`);
		return out;
	}
	if (DEPLOY_TOOLS.has(tool)) {
		const first = rest.find((a) => !a.value.startsWith("-") || a.unresolved);
		if (
			first?.unresolved ||
			((tool === "vercel" || tool === "netlify") && rest.some((a) => a.unresolved && a.value.startsWith("-")))
		)
			push("operation.irreversible", `runs ${tool} with unresolved subcommand or flag`);
	}
	return out;
}

export const hasParentTraversal = (value: string): boolean => /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value);

/** Strictly resolve `$(mktemp ...)` under GNU semantics; fails closed on unknown flags, unresolved vars, or `..`. */
export function resolveMktempTarget(
	rawValue: string,
	cwd: string,
	vars: ReadonlyShellVarMap,
	_scratchDirs: readonly string[],
	envCleared = false,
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
	const expTpl = templates[0] !== undefined ? expandShellVars(templates[0], vars, envCleared) : undefined;
	const expBase = baseDir !== undefined ? expandShellVars(baseDir, vars, envCleared) : undefined;
	if ((expTpl !== undefined && bad(expTpl)) || (expBase !== undefined && bad(expBase))) return undefined;
	const fileName = `${expTpl ?? "tmp.XXXXXX"}${suffix ?? ""}`;
	if (expBase !== undefined || hasT || hasTmpdirFlag || expTpl === undefined) {
		if (expTpl !== undefined && hasSlash(expTpl)) return undefined;
		const boundTmp = lookupShellVarBinding(vars, "TMPDIR", envCleared);
		if (boundTmp?.kind === "unknown") return undefined;
		const envTmp =
			boundTmp?.kind === "set"
				? boundTmp.value
				: boundTmp?.kind === "unset"
					? tmpdir()
					: (process.env.TMPDIR ?? tmpdir());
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

export function reconstructSimplePrintf(fmt: ExpandedShellArg, vals: readonly ExpandedShellArg[]): string | undefined {
	if (fmt.unresolved || fmt.value.includes("\\") || vals.some((v) => v.unresolved || v.maySplit)) return undefined;
	let [out, idx] = ["", 0];
	do {
		const startIdx = idx;
		for (let i = 0; i < fmt.value.length; i++) {
			if (fmt.value[i] !== "%") out += fmt.value[i];
			else {
				const sp = fmt.value[++i];
				if (sp === "%") out += "%";
				else if (sp === "s") out += vals[idx++]?.value ?? "";
				else if (sp === "d" || sp === "i" || sp === "u") {
					const v = vals[idx++]?.value ?? "0";
					if (!(sp === "u" ? /^\+?\d+$/ : /^[+-]?\d+$/).test(v)) return undefined;
					out += v;
				} else return undefined;
			}
		}
		if (idx === startIdx) break;
	} while (idx < vals.length);
	return out;
}
