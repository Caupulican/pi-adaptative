/** Pure project-rule lexical/credential checks, unified-diff parsing, frontmatter splitting, and scoped evidence filtering. */
import { isAbsolute, posix, relative, resolve } from "node:path";
import { minimatch } from "minimatch";
import { normalizeSlashes, pathContains } from "../../kernel/utils/paths.ts";
import { parseFrontmatter } from "../../utils/frontmatter.ts";
import { hasCredentialLiteral } from "../security/secret-text.ts";
import type { RuleFileScanResult, SemanticRule } from "./types.ts";

const MAX_RULE_CHANGE_CHARS = 24 * 1024;
const GLOB_CHAR_RE = /[*?[{]/;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const PROOF_FIELDS = [
	"objectiveId",
	"evidenceRevision",
	"sourceRevision",
	"acceptanceCriteria",
	"limitations",
	"ownerCorrection",
] as const;
const fmtPath = (p: string): string => (process.platform === "win32" ? normalizeSlashes(p) : p);
export function boundedChange(patch: string | undefined, fileContents: Record<string, string>, created: boolean) {
	if (patch !== undefined)
		return { patch: patch.slice(0, MAX_RULE_CHANGE_CHARS), truncated: patch.length > MAX_RULE_CHANGE_CHARS };
	const entries = Object.entries(fileContents),
		files: { path: string; content: string }[] = [];
	let rem = MAX_RULE_CHANGE_CHARS,
		truncated = false;
	for (let i = 0; i < entries.length; i++) {
		const [path, content] = entries[i]!,
			kept = content.slice(0, Math.floor(rem / (entries.length - i)));
		if (kept.length < content.length) truncated = true;
		rem -= kept.length;
		files.push({ path, content: kept });
	}
	return { [created ? "createdFiles" : "filesAfterChange"]: files, truncated };
}
const isId = (c: string) => /[\w$]/.test(c);
function skipWsAndComments(s: string, i: number): number {
	while (i < s.length) {
		if (/\s/.test(s[i]!)) i++;
		else if (s[i] === "/" && s[i + 1] === "/") i = s.indexOf("\n", i + 2) + 1 || s.length;
		else if (s[i] === "/" && s[i + 1] === "*") {
			const e = s.indexOf("*/", i + 2);
			i = e === -1 ? s.length : e + 2;
		} else break;
	}
	return i;
}
const COND_WORDS = new Set(["if", "while", "for", "with"]);
const REGEX_PREFIX_WORDS = new Set(
	"return throw case typeof void in of instanceof new delete await yield else do default export".split(" "),
);
const METHOD_MODIFIER_WORDS = new Set(
	"static get set public private protected abstract override declare async function".split(" "),
);
function skipQuoted(s: string, i: number, q: string): number {
	while (++i < s.length && s[i] !== q) if (s[i] === "\\") i++;
	return i + 1;
}
function skipRegexLiteral(s: string, i: number): { next: number; unterminated: boolean } {
	for (let inClass = false; ++i < s.length; ) {
		const rc = s[i]!;
		if (rc === "\\") i++;
		else if (rc === "\n" || rc === "\r") return { next: i, unterminated: true };
		else if (rc === "[") inClass = true;
		else if (rc === "]") inClass = false;
		else if (rc === "/" && !inClass) {
			while (++i < s.length && /[a-z]/i.test(s[i]!)) {}
			return { next: i, unterminated: false };
		}
	}
	return { next: i, unterminated: true };
}
function skipBalancedParens(s: string, open: number): number {
	for (let i = open + 1, depth = 1; i < s.length; ) {
		i = skipWsAndComments(s, i);
		if (i >= s.length) break;
		const c = s[i]!;
		if (c === "'" || c === '"' || c === "`") i = skipQuoted(s, i, c);
		else if (c === "(") [depth, i] = [depth + 1, i + 1];
		else if (c === ")") {
			if (--depth === 0) return i;
			i++;
		} else i++;
	}
	return -1;
}
export function detectDynamicImportCall(src: string): RuleFileScanResult {
	if (!src.includes("import")) return "clean";
	const tpl: number[] = [],
		condParens: boolean[] = [];
	let regexAllowed = true,
		prevWord = "",
		prevPunct = "",
		ambiguous = false;
	for (let i = 0, inTpl = false, prevDot = false; i < src.length; ) {
		if (inTpl) {
			const c = src[i]!;
			prevDot = false;
			if (c === "\\") i += 2;
			else if (c === "`") [inTpl, regexAllowed, prevWord, i] = [false, false, "", i + 1];
			else if (c === "$" && src[i + 1] === "{") {
				tpl.push(0);
				[inTpl, regexAllowed, prevWord, prevPunct, i] = [false, true, "", "{", i + 2];
			} else i++;
			continue;
		}
		const wsStart = i;
		i = skipWsAndComments(src, i);
		const sawNewline = i > wsStart && src.slice(wsStart, i).includes("\n");
		if (i >= src.length) break;
		const c = src[i]!,
			wasDot = prevDot;
		prevDot = false;
		if (c === "'" || c === '"') [i, regexAllowed, prevWord] = [skipQuoted(src, i, c), false, ""];
		else if (c === "`") [inTpl, i] = [true, i + 1];
		else if (c === "/") {
			if (regexAllowed) {
				const re = skipRegexLiteral(src, i);
				if (re.unterminated) ambiguous = true;
				[i, regexAllowed, prevWord, prevPunct] = [re.next, false, "", "/"];
			} else {
				if (sawNewline) ambiguous = true;
				[regexAllowed, prevWord, prevPunct, i] = [true, "", "/", i + 1];
			}
		} else if (c === "{" && tpl.length) {
			tpl[tpl.length - 1]!++;
			[regexAllowed, prevWord, prevPunct, i] = [true, "", "{", i + 1];
		} else if (c === "}" && tpl.length) {
			if (!tpl[tpl.length - 1]) {
				tpl.pop();
				inTpl = true;
			} else {
				tpl[tpl.length - 1]!--;
				[regexAllowed, prevPunct] = [true, "}"];
			}
			[prevWord, i] = ["", i + 1];
		} else if (c === "(") {
			condParens.push(COND_WORDS.has(prevWord));
			[regexAllowed, prevWord, prevPunct, i] = [true, "", "(", i + 1];
		} else if (c === ")") [regexAllowed, prevWord, prevPunct, i] = [condParens.pop() ?? false, "", ")", i + 1];
		else if (/[a-zA-Z_$]/.test(c)) {
			let e = i + 1;
			while (e < src.length && isId(src[e]!)) e++;
			const word = src.slice(i, e);
			const openIdx = skipWsAndComments(src, e);
			if (!wasDot && word === "import" && src[openIdx] === "(" && !METHOD_MODIFIER_WORDS.has(prevWord)) {
				const closeIdx = skipBalancedParens(src, openIdx);
				if (closeIdx === -1) {
					[ambiguous, i, prevWord, regexAllowed] = [true, e, word, false];
					continue;
				}
				const firstArg = src[skipWsAndComments(src, openIdx + 1)];
				if (firstArg === "'" || firstArg === '"' || firstArg === "`") return "match";
				const afterIdx = skipWsAndComments(src, closeIdx + 1);
				const after = src[afterIdx];
				const nlAfter = src.slice(closeIdx + 1, afterIdx).includes("\n");
				const isMemberPrefix = prevPunct.length === 1 && "{,;}".includes(prevPunct);
				if (after === "{" && isMemberPrefix) {
					if (nlAfter) ambiguous = true;
				} else if (!(after === ":" && isMemberPrefix)) return "match";
			}
			[prevWord, regexAllowed, i] = [word, REGEX_PREFIX_WORDS.has(word), e];
		} else {
			prevDot = c === ".";
			if ("=,;:!&|?{}~+-*%^".includes(c)) regexAllowed = true;
			else if (/\d/.test(c)) regexAllowed = false;
			[prevWord, prevPunct, i] = ["", c, i + 1];
		}
	}
	return ambiguous ? "unavailable" : "clean";
}
const PEM_MARKER_RE = /-----(BEGIN|END) ([A-Z ]*PRIVATE KEY)-----/g;
export function hasCompletePemBlock(src: string): boolean {
	PEM_MARKER_RE.lastIndex = 0;
	const openEnd = new Map<string, number>();
	for (let m = PEM_MARKER_RE.exec(src); m !== null; m = PEM_MARKER_RE.exec(src)) {
		const [, action, kind] = m;
		if (action === "BEGIN") {
			if (!openEnd.has(kind!)) openEnd.set(kind!, m.index + m[0].length);
		} else if (openEnd.has(kind!)) {
			if (src.slice(openEnd.get(kind!)!, m.index).trim()) return true;
			openEnd.delete(kind!);
		}
	}
	return false;
}
function skipTemplateLiteralRaw(src: string, openBacktick: number): number {
	let i = openBacktick + 1;
	while (i < src.length) {
		const c = src[i]!;
		if (c === "\\") i += 2;
		else if (c === "`") return i + 1;
		else if (c === "$" && src[i + 1] === "{") {
			const end = findTemplateExprEnd(src, i + 2);
			i = end < src.length ? end + 1 : src.length;
		} else i++;
	}
	return src.length;
}

function findTemplateExprEnd(src: string, start: number): number {
	for (let i = start, depth = 1; i < src.length; ) {
		const c = src[i]!;
		if (c === "/" && src[i + 1] === "/") i = src.indexOf("\n", i + 2) + 1 || src.length;
		else if (c === "/" && src[i + 1] === "*") {
			const end = src.indexOf("*/", i + 2);
			i = end === -1 ? src.length : end + 2;
		} else if (c === "'" || c === '"') i = skipQuoted(src, i, c);
		else if (c === "`") i = skipTemplateLiteralRaw(src, i);
		else if (c === "{") [depth, i] = [depth + 1, i + 1];
		else if (c === "}") {
			if (--depth === 0) return i;
			i++;
		} else i++;
	}
	return src.length;
}
function normalizeTemplateUrls(src: string): { text: string; exprs: string[] } {
	let out = "",
		i = 0;
	const exprs: string[] = [];
	const copy = (end: number) => {
		out += src.slice(i, end);
		i = end;
	};
	while (i < src.length) {
		const c = src[i]!;
		if (c === "/" && src[i + 1] === "/") copy(src.indexOf("\n", i + 2) + 1 || src.length);
		else if (c === "/" && src[i + 1] === "*") {
			const close = src.indexOf("*/", i + 2);
			copy(close === -1 ? src.length : close + 2);
		} else if (c === "'" || c === '"') copy(skipQuoted(src, i, c));
		else if (c === "`") {
			out += "`";
			i++;
			while (i < src.length) {
				const tc = src[i]!;
				if (tc === "\\") copy(i + 2);
				else if (tc === "`") {
					copy(i + 1);
					break;
				} else if (tc === "$" && src[i + 1] === "{") {
					const end = findTemplateExprEnd(src, i + 2);
					exprs.push(src.slice(i + 2, end));
					out += "\u0001";
					i = end < src.length ? end + 1 : src.length;
				} else copy(i + 1);
			}
		} else copy(i + 1);
	}
	return { text: out, exprs };
}
export function hasHardcodedCredentialLiteral(src: string): boolean {
	const pending = [src];
	while (pending.length > 0) {
		const cur = pending.pop()!;
		if (hasCompletePemBlock(cur)) return true;
		const { text, exprs } = normalizeTemplateUrls(cur);
		const scrubbed = text
			.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, "")
			.replace(/https?:\/\/([^\s/:@]+):([^\s/@]+)@/gi, (m, u: string, p: string) =>
				p.includes("\u0001") ? `${u} ${p}` : m,
			);
		if (hasCredentialLiteral(scrubbed)) return true;
		pending.push(...exprs);
	}
	return false;
}

export type BuiltinCheck = readonly [string, (f: string, c: string) => boolean | RuleFileScanResult, string, string];
export const BUILTIN_FILE_CHECKS: readonly BuiltinCheck[] = [
	[
		"inline import",
		(_f, c) => detectDynamicImportCall(c),
		"Inline dynamic import detected",
		"Move import to top-level import statement",
	],
	[
		"hardcode key",
		(_f, c) => hasHardcodedCredentialLiteral(c),
		"Potential hardcoded secret detected",
		"Move credentials to environment variables or a secret store",
	],
];

export function splitScopeGlobs(raw: string): string[] | undefined {
	let brace = 0,
		bracket = 0,
		start = 0;
	const out: string[] = [];
	const push = (seg: string) => Boolean(seg.trim() && out.push(normalizeSlashes(seg.trim())));
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (ch === "{") brace++;
		else if (ch === "}" && --brace < 0) return undefined;
		else if (ch === "[") bracket++;
		else if (ch === "]" && --bracket < 0) return undefined;
		else if (ch === "," && !brace && !bracket) {
			if (!push(raw.slice(start, i))) return undefined;
			start = i + 1;
		}
	}
	return brace || bracket || !push(raw.slice(start)) || !out.length ? undefined : out;
}

export function parseScopeList(raw: unknown): string[] | undefined {
	if (typeof raw === "string") return splitScopeGlobs(raw);
	if (!Array.isArray(raw) || !raw.length) return undefined;
	const out: string[] = [];
	for (const item of raw) {
		const parsed = typeof item === "string" ? splitScopeGlobs(item) : undefined;
		if (!parsed) return undefined;
		out.push(...parsed);
	}
	return out.length ? out : undefined;
}

export const normalizeScopePattern = (raw: string): string =>
	normalizeSlashes(raw.trim())
		.replace(/^(?:\.\/)+/, "")
		.replace(/\/+$/, "") || ".";

export const isAllScope = (s: readonly string[] | undefined) =>
	!s?.length || s.some((x) => ["*", "**/*"].includes(normalizeScopePattern(x)));

export const canonicalizeScope = (s: readonly string[] | undefined) =>
	isAllScope(s) ? ["**/*"] : [...new Set(s!.map(normalizeScopePattern))].sort();

export function mergeScopes(a: readonly string[] | undefined, b: readonly string[] | undefined): string[] {
	const ca = canonicalizeScope(a),
		cb = canonicalizeScope(b);
	return ca[0] === "**/*" || cb[0] === "**/*" ? ["**/*"] : [...new Set([...ca, ...cb])].sort();
}

export function toProjectRelativePath(filePath: string, cwd?: string): string {
	const norm = fmtPath(filePath);
	if (!cwd) return isAbsolute(norm) ? norm : posix.normalize(norm);
	const absCwd = resolve(cwd),
		absFile = resolve(absCwd, filePath);
	return pathContains(absCwd, absFile)
		? fmtPath(relative(absCwd, absFile)) || "."
		: isAbsolute(norm)
			? norm
			: posix.normalize(norm);
}

export type DiffSection = {
	path: string;
	gitOldPath?: string;
	gitNewPath?: string;
	oldPath?: string;
	lines: string[];
	isGit: boolean;
	sawOldHeader: boolean;
	sawNewHeader: boolean;
	hasHunk: boolean;
	invalid: boolean;
	remOld: number;
	remNew: number;
	added: string[];
	complete: boolean;
};

export function splitUnifiedDiffSections(diff: string, cwd?: string): DiffSection[] {
	const lines = diff.split(/\r?\n/),
		sections: DiffSection[] = [];
	let cur: DiffSection | undefined;
	const mk = (path: string, isGit: boolean, ls: string[], sawOldHeader = false): DiffSection => ({
		path,
		lines: ls,
		isGit,
		sawOldHeader,
		sawNewHeader: false,
		hasHunk: false,
		invalid: false,
		remOld: 0,
		remNew: 0,
		added: [],
		complete: false,
	});
	const flush = () =>
		cur &&
		sections.push({
			...cur,
			invalid: cur.invalid || cur.sawOldHeader,
			complete: !cur.invalid && !cur.sawOldHeader && cur.hasHunk && cur.remOld === 0 && cur.remNew === 0,
		});
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (cur && (cur.remOld > 0 || cur.remNew > 0)) {
			cur.lines.push(line);
			if (line.startsWith("\\")) continue;
			if (line.startsWith("+")) {
				if (cur.remNew === 0) cur.invalid = true;
				cur.added.push(line.slice(1));
				cur.remNew--;
			} else if (line.startsWith("-")) {
				if (cur.remOld === 0) cur.invalid = true;
				cur.remOld--;
			} else if (line.startsWith(" ")) {
				if (cur.remOld === 0 || cur.remNew === 0) cur.invalid = true;
				cur.remOld--;
				cur.remNew--;
			} else cur.invalid = true;
			continue;
		}
		if (line.startsWith("diff --git ")) {
			flush();
			const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
			cur = mk(m ? toProjectRelativePath(m[2]!, cwd) : "", true, [line]);
			if (m)
				[cur.gitOldPath, cur.gitNewPath] = [toProjectRelativePath(m[1]!, cwd), toProjectRelativePath(m[2]!, cwd)];
			else cur.invalid = true;
		} else if (!cur?.isGit && line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
			flush();
			const rawOld = line.slice(4).split("\t")[0]!.trim();
			cur = mk("", false, [line], true);
			if (rawOld !== "/dev/null") cur.oldPath = toProjectRelativePath(rawOld, cwd);
		} else if (line.startsWith("+++ ") && !cur?.hasHunk && !cur?.sawNewHeader && cur?.sawOldHeader === true) {
			const rawNew = line.slice(4).split("\t")[0]!.trim();
			if (cur.isGit) {
				if (rawNew === "/dev/null") cur.path = cur.gitOldPath ?? cur.path;
				else if (rawNew.startsWith("b/") && toProjectRelativePath(rawNew.slice(2), cwd) === cur.gitNewPath)
					cur.path = cur.gitNewPath!;
				else cur.invalid = true;
			} else if (rawNew !== "/dev/null") cur.path = toProjectRelativePath(rawNew, cwd);
			else if (cur.oldPath) cur.path = cur.oldPath;
			cur.sawOldHeader = false;
			cur.sawNewHeader = true;
			cur.lines.push(line);
		} else {
			const h = HUNK_HEADER_RE.exec(line);
			if (h) {
				if (!cur) cur = mk("", false, []);
				if (cur.sawOldHeader) cur.invalid = true;
				cur.hasHunk = true;
				cur.remOld = h[2] === undefined ? 1 : Number(h[2]);
				cur.remNew = h[4] === undefined ? 1 : Number(h[4]);
				cur.lines.push(line);
			} else if (cur) {
				if (line === "" && i === lines.length - 1) continue;
				cur.lines.push(line);
				if (cur.hasHunk && line.startsWith("\\")) continue;
				if (cur.isGit && !cur.hasHunk && !cur.sawOldHeader && !cur.sawNewHeader && line.startsWith("--- ")) {
					const rawOld = line.slice(4).split("\t")[0]!.trim();
					if (
						rawOld !== "/dev/null" &&
						!(rawOld.startsWith("a/") && toProjectRelativePath(rawOld.slice(2), cwd) === cur.gitOldPath)
					)
						cur.invalid = true;
					cur.sawOldHeader = true;
					continue;
				}
				if (line.startsWith("@@ ") || line.startsWith("+++ ") || line.startsWith("--- ") || cur.hasHunk)
					cur.invalid = true;
			} else if (line.startsWith("@@ ") || line.startsWith("+++ ") || line.startsWith("--- ")) {
				cur = mk("", false, [line]);
				cur.invalid = true;
			}
		}
	}
	flush();
	return sections;
}

export function addedLinesForFile(
	sections: readonly DiffSection[],
	file: string,
	files: readonly string[],
): string | undefined {
	if (sections.some((s) => s.invalid)) return undefined;
	const picked = sections.some((s) => s.path)
		? sections.filter((s) => s.path === file)
		: files.length === 1
			? sections
			: [];
	if (!picked.length || picked.some((s) => !s.complete)) return undefined;
	return picked.flatMap((s) => s.added).join("\n");
}

export const filterDiffForScope = (
	sections: readonly DiffSection[],
	scope: readonly string[] | undefined,
	all: readonly string[],
) => {
	if (!sections.length || sections.some((s) => s.invalid)) return undefined;
	const matching = sections.some((s) => s.path)
		? sections.filter((s) => s.path && matchesFileScope(scope, s.path))
		: all.length === 1 && matchesFileScope(scope, all[0]!)
			? sections
			: [];
	if (!matching.length || matching.some((s) => !s.complete)) return undefined;
	return matching.map((s) => s.lines.join("\n")).join("\n");
};

function countUnquotedFlowDelta(line: string): number {
	let delta = 0;
	for (let i = 0; i < line.length; i++) {
		const c = line[i]!;
		if (c === "'") {
			while (++i < line.length) {
				if (line[i] === "'") {
					if (line[i + 1] === "'") i++;
					else break;
				}
			}
		} else if (c === '"') {
			while (++i < line.length && line[i] !== '"') {
				if (line[i] === "\\") i++;
			}
		} else if (c === "#") {
			if (i === 0 || /\s/.test(line[i - 1]!)) break;
		} else if (c === "[" || c === "{") {
			delta++;
		} else if (c === "]" || c === "}") {
			delta--;
		}
	}
	return delta;
}

export function splitRuleFrontmatter(text: string): {
	fileScope: string[];
	scanText: string;
	lineOffset: number;
	invalidScope?: boolean;
} {
	const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
	let fileScope: string[] = ["**/*"];
	if (!normalized.startsWith("---\n")) return { fileScope, scanText: normalized, lineOffset: 0 };
	const invalid = { invalidScope: true, fileScope: [] as string[], scanText: "", lineOffset: 0 };
	const endIdx = normalized.indexOf("\n---", 3),
		afterEnd = endIdx === -1 ? -1 : normalized.indexOf("\n", endIdx + 4);
	if (endIdx === -1 || normalized.slice(endIdx + 4, afterEnd === -1 ? normalized.length : afterEnd).trim()) {
		let expectSeq = false;
		let flowDepth = 0;
		for (const line of normalized.slice(4).split("\n")) {
			if (/^\s*["']?(?:paths|globs)["']?\s*:/i.test(line)) return invalid;
			if (!line.trim() || /^\s*#/.test(line)) continue;
			if (flowDepth > 0) {
				flowDepth = Math.max(0, flowDepth + countUnquotedFlowDelta(line));
				continue;
			}
			if (/^\s+/.test(line)) {
				flowDepth = Math.max(0, flowDepth + countUnquotedFlowDelta(line));
				continue;
			}
			if (/^-\s+/.test(line)) {
				if (expectSeq) {
					flowDepth = Math.max(0, flowDepth + countUnquotedFlowDelta(line));
					continue;
				}
				break;
			}
			if (/^\*\s+/.test(line)) break;
			if (/^\s*(?:"(?:\\.|[^"])*"|'(?:''|[^'])*'|[^:#\s][^:#]*?)\s*:/.test(line)) {
				expectSeq = /:\s*(?:#.*)?$/.test(line);
				flowDepth = Math.max(0, flowDepth + countUnquotedFlowDelta(line));
				continue;
			}
			break;
		}
		return { fileScope, scanText: normalized, lineOffset: 0 };
	}
	try {
		const { frontmatter } = parseFrontmatter(normalized);
		if (frontmatter && typeof frontmatter === "object" && !Array.isArray(frontmatter)) {
			const hasPaths = "paths" in frontmatter;
			if (hasPaths || "globs" in frontmatter) {
				const fmScope = parseScopeList(hasPaths ? frontmatter.paths : frontmatter.globs);
				if (!fmScope) return invalid;
				fileScope = fmScope;
			}
		}
	} catch {
		return invalid;
	}
	if (afterEnd === -1) return { fileScope, scanText: "", lineOffset: 0 };
	return {
		fileScope,
		scanText: normalized.slice(afterEnd + 1),
		lineOffset: normalized.slice(0, afterEnd + 1).split("\n").length - 1,
	};
}

export function matchesFileScope(scope: readonly string[] | undefined, normFile: string): boolean {
	if (isAllScope(scope)) return true;
	const file = normalizeScopePattern(normFile);
	return scope!.some((raw) => {
		const pattern = normalizeScopePattern(raw);
		if (pattern.endsWith("/**") && !GLOB_CHAR_RE.test(pattern.slice(0, -3))) {
			const base = pattern.slice(0, -3);
			return file === base || file.startsWith(`${base}/`);
		}
		return !GLOB_CHAR_RE.test(pattern)
			? file === pattern || file.startsWith(`${pattern}/`)
			: minimatch(file, pattern, { dot: true });
	});
}

export const matchesScope = ({ scope }: SemanticRule, files: readonly string[]) =>
	isAllScope(scope) || files.some((f) => matchesFileScope(scope, f));

export type ScopeEvidenceCtx = {
	fileContents?: Record<string, string>;
	diffContent?: string;
	parsedDiff?: readonly DiffSection[];
	toolName?: string;
	truncatedFiles?: readonly string[];
	missingFiles?: ReadonlySet<string>;
};

const artifactPath = (r: Record<string, unknown>) =>
	typeof r.path === "string" ? r.path : typeof r.uri === "string" ? r.uri : undefined;

const filterScopedRecords = (
	list: unknown,
	inScope: (p: string) => boolean,
	inScopeIds: ReadonlySet<string>,
): unknown[] | undefined => {
	if (!Array.isArray(list)) return undefined;
	const kept: unknown[] = [];
	for (const e of list) {
		if (!e || typeof e !== "object" || Array.isArray(e)) continue;
		const item = e as Record<string, unknown>;
		let hasAssoc = false;
		if ("path" in item) {
			hasAssoc = true;
			if (typeof item.path !== "string" || !inScope(item.path)) continue;
		}
		if ("paths" in item) {
			hasAssoc = true;
			if (
				!Array.isArray(item.paths) ||
				item.paths.length === 0 ||
				!item.paths.every((p) => typeof p === "string" && inScope(p))
			)
				continue;
		}
		if ("artifactIds" in item) {
			hasAssoc = true;
			if (
				!Array.isArray(item.artifactIds) ||
				item.artifactIds.length === 0 ||
				!item.artifactIds.every((id) => typeof id === "string" && inScopeIds.has(id))
			)
				continue;
		}
		if (hasAssoc) kept.push(item);
	}
	return kept.length ? kept : undefined;
};

const nonEmpty = (v: unknown): boolean =>
	Array.isArray(v) ? v.length > 0 : !!v && typeof v === "object" && Object.keys(v).length > 0;

export function scopeChangeEvidence(
	change: unknown,
	scope: readonly string[] | undefined,
	scopedFiles: readonly string[],
	allFiles: readonly string[],
	cwd?: string,
	ctx?: ScopeEvidenceCtx,
): { value: unknown; unpartitionable?: boolean } {
	if (canonicalizeScope(scope)[0] === "**/*") return { value: change };
	const out: Record<string, unknown> = { scope, changedFiles: scopedFiles };
	const unpart = { value: undefined, unpartitionable: true };
	const rel = (p: string) => toProjectRelativePath(p, cwd);
	const inScope = (p: string) => matchesFileScope(scope, rel(p));
	const hasAllScoped = (covered: ReadonlySet<string>) => scopedFiles.every((f) => covered.has(f));
	const filterEnt = (list: unknown) =>
		Array.isArray(list) ? list.filter((e) => typeof e?.path === "string" && inScope(e.path)) : undefined;
	const filterContentEntries = (list: unknown) =>
		Array.isArray(list)
			? list.filter((e) => typeof e?.path === "string" && typeof e?.content === "string" && inScope(e.path))
			: undefined;
	const filterMap = (obj: unknown, requireString = false) =>
		Object.fromEntries(
			Object.entries(obj as Record<string, unknown>).filter(
				([k, v]) => inScope(k) && (!requireString || typeof v === "string"),
			),
		);
	const scopedContents = ctx?.fileContents ? (filterMap(ctx.fileContents, true) as Record<string, string>) : undefined;
	const applyScopedContents = (target: Record<string, unknown>, created: boolean) => {
		Object.assign(target, boundedChange(undefined, scopedContents!, created));
		if (ctx?.truncatedFiles?.some(inScope)) target.truncated = true;
	};
	const parseDiff = (raw: string) =>
		raw === ctx?.diffContent && ctx?.parsedDiff ? ctx.parsedDiff : splitUnifiedDiffSections(raw, cwd);
	const missingScoped = ctx?.missingFiles ? scopedFiles.filter((f) => ctx.missingFiles!.has(f)) : [];
	const coverDiff = (covered: Set<string>, secs?: readonly DiffSection[]) => {
		if (!secs?.length || secs.some((s) => s.invalid)) return;
		if (secs.some((s) => s.path)) {
			for (const s of secs) if (s.path && s.complete) covered.add(s.path);
		} else if (allFiles.length === 1 && secs.every((s) => s.complete)) {
			covered.add(allFiles[0]!);
		}
	};
	const missingBlocked = (secs?: readonly DiffSection[]) =>
		missingScoped.length > 0 &&
		(!secs?.length ||
			secs.some((s) => s.invalid) ||
			missingScoped.some((f) =>
				secs.some((s) => s.path)
					? !secs.some((s) => s.path === f && s.complete)
					: !(allFiles.length === 1 && secs.every((s) => s.complete)),
			));
	const fallbackContents = () => {
		if (missingScoped.length || !nonEmpty(scopedContents)) return unpart;
		const covered = new Set(Object.keys(scopedContents!).map(rel));
		if (!hasAllScoped(covered)) return unpart;
		applyScopedContents(out, ctx?.toolName === "write");
		return { value: out };
	};
	if (typeof change === "string") {
		const secs = parseDiff(ctx?.diffContent ?? change);
		const patch = filterDiffForScope(secs, scope, allFiles);
		if (patch === undefined) return fallbackContents();
		const bPatch = boundedChange(patch, {}, false);
		const deliveredPatchSecs = bPatch.truncated ? splitUnifiedDiffSections(bPatch.patch ?? "", cwd) : secs;
		const covered = new Set<string>();
		coverDiff(covered, deliveredPatchSecs);
		return missingBlocked(deliveredPatchSecs) || !hasAllScoped(covered) ? unpart : { value: { ...out, ...bPatch } };
	}
	if (!change || typeof change !== "object" || Array.isArray(change)) return fallbackContents();
	const rec = change as Record<string, unknown>;
	const recEntries = Object.entries(rec);
	const allRelSet = new Set(allFiles.map(rel));
	if (
		recEntries.length > 0 &&
		recEntries.every(([, v]) => typeof v === "string") &&
		recEntries.some(([k]) => allRelSet.has(rel(k)))
	) {
		if (missingScoped.length) return unpart;
		const scopedMap = filterMap(rec, true) as Record<string, string>;
		if (!nonEmpty(scopedMap) || !hasAllScoped(new Set(Object.keys(scopedMap).map(rel)))) return unpart;
		Object.assign(out, boundedChange(undefined, scopedMap, ctx?.toolName === "write"));
		if (ctx?.truncatedFiles?.some(inScope)) out.truncated = true;
		return { value: out };
	}
	for (const k of PROOF_FIELDS) if (k in rec && rec[k] !== undefined) out[k] = rec[k];
	const inScopeIds = new Set<string>(),
		inScopeIdPaths = new Map<string, string>();
	if (Array.isArray(rec.artifacts)) {
		out.artifacts = rec.artifacts.filter((a) => {
			if (!a || typeof a !== "object" || Array.isArray(a)) return false;
			const art = a as Record<string, unknown>;
			const id = typeof art.artifactId === "string" ? art.artifactId : (art.id as string | undefined);
			const p = artifactPath(art);
			const ok = art.unresolved !== true && p !== undefined && inScope(p);
			if (ok && typeof id === "string") {
				inScopeIds.add(id);
				inScopeIdPaths.set(id, rel(p));
			}
			return ok;
		});
	}
	const keptAcceptance = filterScopedRecords(rec.acceptanceEvidence, inScope, inScopeIds);
	if (keptAcceptance) out.acceptanceEvidence = keptAcceptance;
	if (Array.isArray(rec.verificationMatrix)) {
		const kept = filterScopedRecords(rec.verificationMatrix, inScope, inScopeIds);
		if (kept) out.verificationMatrix = kept;
	} else if (rec.verificationMatrix && typeof rec.verificationMatrix === "object") {
		const ids = new Set(
			keptAcceptance?.map((e) => (e as Record<string, unknown>).evidenceId).filter((v) => typeof v === "string"),
		);
		const entries = Object.entries(rec.verificationMatrix as Record<string, unknown>).filter(([id]) => ids.has(id));
		if (entries.length) out.verificationMatrix = Object.fromEntries(entries);
	}
	if (rec.deliveryCandidate && typeof rec.deliveryCandidate === "object" && !Array.isArray(rec.deliveryCandidate)) {
		out.deliveryCandidate = Object.fromEntries(
			Object.entries(rec.deliveryCandidate as Record<string, unknown>).map(([k, v]) => [
				k,
				k === "ownedPaths" && Array.isArray(v)
					? v.filter((p) => typeof p === "string" && inScope(p))
					: k === "ownedDigests" && Array.isArray(v)
						? filterEnt(v)
						: v,
			]),
		);
	}
	const hasAfter = Array.isArray(rec.filesAfterChange),
		hasCreated = Array.isArray(rec.createdFiles),
		hasPatch = typeof rec.patch === "string";
	let patchSecs: readonly DiffSection[] | undefined;
	let deliveredPatchSecs: readonly DiffSection[] | undefined;
	let patchClipped = false;
	if (hasPatch || (ctx?.diffContent !== undefined && !hasAfter && !hasCreated)) {
		patchSecs = parseDiff(ctx?.diffContent ?? (rec.patch as string));
		const patch = filterDiffForScope(patchSecs, scope, allFiles);
		if (patch !== undefined) {
			const bPatch = boundedChange(patch, {}, false);
			Object.assign(out, bPatch);
			patchClipped = bPatch.truncated;
			deliveredPatchSecs = bPatch.truncated ? splitUnifiedDiffSections(bPatch.patch ?? "", cwd) : patchSecs;
		}
	} else if (hasAfter || hasCreated) {
		if (nonEmpty(scopedContents)) applyScopedContents(out, hasCreated || ctx?.toolName === "write");
		else {
			if (hasAfter) out.filesAfterChange = filterContentEntries(rec.filesAfterChange);
			if (hasCreated) out.createdFiles = filterContentEntries(rec.createdFiles);
		}
	}
	if (rec.fileContents && typeof rec.fileContents === "object" && !Array.isArray(rec.fileContents)) {
		const filtered = filterMap(rec.fileContents, true);
		if (nonEmpty(filtered)) out.fileContents = filtered;
	}
	if (Array.isArray(rec.paths)) out.paths = rec.paths.filter((p) => typeof p === "string" && inScope(p));
	if (
		!nonEmpty(out.filesAfterChange) &&
		!nonEmpty(out.createdFiles) &&
		typeof out.patch !== "string" &&
		nonEmpty(scopedContents)
	) {
		applyScopedContents(out, ctx?.toolName === "write");
	}
	const markCovered = (list: unknown, covered: Set<string>) => {
		if (!Array.isArray(list)) return;
		for (const e of list) {
			if (!e || typeof e !== "object") continue;
			const item = e as Record<string, unknown>;
			if (typeof item.path === "string") covered.add(rel(item.path));
			if (Array.isArray(item.paths)) {
				for (const p of item.paths) if (typeof p === "string") covered.add(rel(p));
			}
			if (Array.isArray(item.artifactIds)) {
				for (const id of item.artifactIds) {
					const ap = typeof id === "string" ? inScopeIdPaths.get(id) : undefined;
					if (ap) covered.add(ap);
				}
			}
		}
	};
	const covered = new Set<string>();
	markCovered(out.filesAfterChange, covered);
	markCovered(out.createdFiles, covered);
	if (out.fileContents && typeof out.fileContents === "object")
		for (const k of Object.keys(out.fileContents as Record<string, unknown>)) covered.add(rel(k));
	if (typeof out.patch === "string") coverDiff(covered, deliveredPatchSecs);
	markCovered(out.acceptanceEvidence, covered);
	if (Array.isArray(out.verificationMatrix)) markCovered(out.verificationMatrix, covered);
	if (patchClipped && !hasAllScoped(covered) && nonEmpty(scopedContents)) {
		applyScopedContents(out, ctx?.toolName === "write");
		out.truncated = true;
		markCovered(out.filesAfterChange, covered);
		markCovered(out.createdFiles, covered);
	}
	const hasFileContent = nonEmpty(out.filesAfterChange) || nonEmpty(out.createdFiles) || nonEmpty(out.fileContents);
	if (rec.truncated === true || (hasFileContent && ctx?.truncatedFiles?.some(inScope))) out.truncated = true;
	else if (out.truncated === undefined && typeof rec.truncated === "boolean") out.truncated = rec.truncated;
	if (missingBlocked(typeof out.patch === "string" ? deliveredPatchSecs : undefined)) return unpart;
	const hasConcrete =
		typeof out.patch === "string" ||
		["filesAfterChange", "createdFiles", "fileContents", "acceptanceEvidence", "verificationMatrix"].some((k) =>
			nonEmpty(out[k]),
		);
	return hasConcrete && hasAllScoped(covered) ? { value: out } : unpart;
}
