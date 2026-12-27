/** Pure project-rule lexical/credential checks, unified-diff parsing, frontmatter splitting, and scoped evidence filtering. */
import { isAbsolute, posix, relative, resolve } from "node:path";
import { minimatch } from "minimatch";
import { normalizeSlashes, pathContains } from "../../kernel/utils/paths.ts";
import { parseFrontmatter } from "../../utils/frontmatter.ts";
import {
	CONCRETE_CREDENTIAL_PATTERN_SOURCES,
	hasCredentialLiteral,
	PROSE_CREDENTIAL_PATTERN_SOURCES,
} from "../security/secret-text.ts";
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
const REGEX_PREFIX_PUNCT = "=,;:!&|?{}~+-*%^<>[";
const MAX_TEMPLATE_DEPTH = 32;
const URL_CRED_RE = /https?:\/\/([^\s/:@]+):([^\s/@]+)@/gi;
const PEM_BEGIN_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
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
			[prevWord, regexAllowed, i] = [wasDot ? "" : word, !wasDot && REGEX_PREFIX_WORDS.has(word), e];
		} else {
			if (c === "." && src[i + 1] === "." && src[i + 2] === ".") {
				[prevDot, regexAllowed, prevWord, prevPunct, i] = [false, true, "", "...", i + 3];
				continue;
			}
			if ((c === "+" || c === "-") && src[i + 1] === c) {
				[prevWord, prevPunct, i] = ["", c + c, i + 2];
				continue;
			}
			prevDot = c === ".";
			if (REGEX_PREFIX_PUNCT.includes(c)) regexAllowed = true;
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
function pickUnusedChar(text: string, preferred: string): string {
	if (!text.includes(preferred)) return preferred;
	for (let cp = 0xe000; cp <= 0xf8ff; cp++) {
		const ch = String.fromCharCode(cp);
		if (!text.includes(ch)) return ch;
	}
	return "\u{10FFFE}";
}

function checkTemplateFragment(text: string, tplSlot?: string): boolean {
	if (!text) return false;
	if (hasCompletePemBlock(text)) return true;
	const scrubbed = text
		.replace(PEM_BEGIN_RE, "")
		.replace(URL_CRED_RE, (m, u: string, p: string) => (tplSlot && p.includes(tplSlot) ? `${u} ${p}` : m));
	return hasCredentialLiteral(scrubbed);
}

const toGlobalRegExp = (d: { readonly source: string; readonly flags: string }): RegExp =>
	new RegExp(d.source, d.flags.includes("g") ? d.flags : `${d.flags}g`);

const scrubSyntaxIndependent = (fragment: string, preserveLength = false): string =>
	fragment
		.replace(PEM_BEGIN_RE, (m) => (preserveLength ? " ".repeat(m.length) : ""))
		.replace(URL_CRED_RE, (m, u: string, p: string) => {
			if (!p.includes("${")) return m;
			if (!preserveLength) return `${u} ${p.replace(/\$\{/g, " ")}`;
			const schemeLen = m.startsWith("https") ? 8 : 7;
			return `${" ".repeat(schemeLen)}${u} ${p.replace(/\$\{/g, "  ")} `;
		});

/** Checks an isolated fragment (e.g. an added diff line or complete file) without JS quote context. */
export function hasSyntaxIndependentCredential(fragment: string): boolean {
	if (!fragment) return false;
	if (hasCompletePemBlock(fragment)) return true;
	return hasCredentialLiteral(scrubSyntaxIndependent(fragment));
}

/**
 * Checks a possibly truncated prefix without modifying trailing characters, so regex lookaheads see
 * the real following characters. When truncated, self-terminating matches may end at EOF; all other
 * matches must end strictly before EOF.
 */
export function hasSyntaxIndependentCredentialInPrefix(fragment: string, isTruncated: boolean): boolean {
	if (!isTruncated) return hasSyntaxIndependentCredential(fragment);
	if (!fragment) return false;
	if (hasCompletePemBlock(fragment)) return true;
	const scrubbed = scrubSyntaxIndependent(fragment, true);
	for (const [sources, minLen] of [
		[CONCRETE_CREDENTIAL_PATTERN_SOURCES, 0],
		[PROSE_CREDENTIAL_PATTERN_SOURCES, 32],
	] as const) {
		for (const d of sources) {
			for (const m of scrubbed.matchAll(toGlobalRegExp(d))) {
				const end = m.index + m[0].length;
				if (m[0].length >= minLen && end <= scrubbed.length - (d.selfTerminating ? 0 : 1)) return true;
			}
		}
	}
	return false;
}

type TemplateScanFrame = {
	mode: "code" | "tpl" | "expr";
	chunks: string[];
	braces: number;
	regexAllowed: boolean;
	prevWord: string;
	prevDot: boolean;
	condParens: boolean[];
};

/** Single-pass iterative regex-aware template scanner for hardcoded credentials. */
export function scanTemplateCredentials(src: string): RuleFileScanResult {
	if (!src) return "clean";
	if (hasCompletePemBlock(src)) return "match";
	if (!src.includes("`")) return checkTemplateFragment(src) ? "match" : "clean";
	const tplSlot = pickUnusedChar(src, "\u0001");
	const mkFrame = (mode: TemplateScanFrame["mode"], chunks: string[], regexAllowed: boolean): TemplateScanFrame => ({
		mode,
		chunks,
		braces: 0,
		regexAllowed,
		prevWord: "",
		prevDot: false,
		condParens: [],
	});
	const resetToken = (f: TemplateScanFrame, regexAllowed: boolean) => {
		f.regexAllowed = regexAllowed;
		f.prevWord = "";
		f.prevDot = false;
	};
	const stack: TemplateScanFrame[] = [mkFrame("code", [], true)];
	let tplDepth = 0;
	let i = 0;
	let segStart = 0;
	const flush = (frame: TemplateScanFrame, end: number) => {
		if (end > segStart) frame.chunks.push(src.slice(segStart, end));
	};
	while (i < src.length) {
		const frame = stack[stack.length - 1]!;
		const c = src[i]!;
		if (frame.mode === "tpl") {
			if (c === "\\") {
				i = Math.min(i + 2, src.length);
			} else if (c === "`") {
				flush(frame, i + 1);
				stack.pop();
				if (checkTemplateFragment(frame.chunks.join(""), tplSlot)) return "match";
				resetToken(stack[stack.length - 1]!, false);
				i++;
				segStart = i;
			} else if (c === "$" && src[i + 1] === "{") {
				if (++tplDepth > MAX_TEMPLATE_DEPTH) return "unavailable";
				flush(frame, i);
				stack.push(mkFrame("expr", [], true));
				i += 2;
				segStart = i;
			} else {
				i++;
			}
			continue;
		}
		if (c === "/" && src[i + 1] === "/") {
			i = src.indexOf("\n", i + 2) + 1 || src.length;
		} else if (c === "/" && src[i + 1] === "*") {
			const close = src.indexOf("*/", i + 2);
			i = close === -1 ? src.length : close + 2;
		} else if (c === "'" || c === '"') {
			i = skipQuoted(src, i, c);
			resetToken(frame, false);
		} else if (c === "`") {
			flush(frame, i);
			frame.chunks.push("`");
			frame.prevDot = false;
			stack.push(mkFrame("tpl", ["`"], false));
			i++;
			segStart = i;
		} else if (c === "/") {
			if (frame.regexAllowed) {
				i = skipRegexLiteral(src, i).next;
				resetToken(frame, false);
			} else {
				i++;
				resetToken(frame, true);
			}
		} else if (c === "{" && frame.mode === "expr") {
			frame.braces++;
			resetToken(frame, true);
			i++;
		} else if (c === "}" && frame.mode === "expr") {
			if (frame.braces === 0) {
				flush(frame, i);
				stack.pop();
				tplDepth--;
				if (checkTemplateFragment(frame.chunks.join(""), tplSlot)) return "match";
				const parent = stack[stack.length - 1]!;
				parent.chunks.push(tplSlot);
				parent.prevDot = false;
				i++;
				segStart = i;
			} else {
				frame.braces--;
				resetToken(frame, true);
				i++;
			}
		} else if (c === "(") {
			frame.condParens.push(COND_WORDS.has(frame.prevWord));
			resetToken(frame, true);
			i++;
		} else if (c === ")") {
			resetToken(frame, frame.condParens.pop() ?? false);
			i++;
		} else if (/[a-zA-Z_$]/.test(c)) {
			let e = i + 1;
			while (e < src.length && isId(src[e]!)) e++;
			const word = src.slice(i, e);
			const wasDot = frame.prevDot;
			frame.prevDot = false;
			frame.prevWord = wasDot ? "" : word;
			frame.regexAllowed = !wasDot && REGEX_PREFIX_WORDS.has(word);
			i = e;
		} else {
			if (c === "." && src[i + 1] === "." && src[i + 2] === ".") {
				resetToken(frame, true);
				i += 3;
				continue;
			}
			if ((c === "+" || c === "-") && src[i + 1] === c) {
				frame.prevWord = "";
				frame.prevDot = false;
				i += 2;
				continue;
			}
			if (REGEX_PREFIX_PUNCT.includes(c)) frame.regexAllowed = true;
			else if (/\d/.test(c)) frame.regexAllowed = false;
			if (!/\s/.test(c)) {
				frame.prevWord = "";
				frame.prevDot = c === ".";
			}
			i++;
		}
	}
	const top = stack[stack.length - 1]!;
	flush(top, src.length);
	for (const frame of stack) {
		if (checkTemplateFragment(frame.chunks.join(""), tplSlot)) return "match";
	}
	return stack.length > 1 ? "unavailable" : "clean";
}

export type BuiltinCheck = readonly [string, (f: string, c: string) => boolean | RuleFileScanResult, string, string];
export const BUILTIN_FILE_CHECKS: readonly BuiltinCheck[] = Object.freeze(
	(
		[
			[
				"inline import",
				(_f, c) => detectDynamicImportCall(c),
				"Inline dynamic import detected",
				"Move import to top-level import statement",
			],
			[
				"hardcode key",
				(_f, c) => scanTemplateCredentials(c),
				"Potential hardcoded secret detected",
				"Move credentials to environment variables or a secret store",
			],
		] satisfies readonly BuiltinCheck[]
	).map((entry) => Object.freeze(entry)),
);

export function splitScopeGlobs(raw: string): string[] | undefined {
	let brace = 0,
		bracket = 0,
		start = 0;
	const out: string[] = [];
	const push = (seg: string) => Boolean(seg.trim() && out.push(fmtPath(seg.trim())));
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
	fmtPath(raw.trim())
		.replace(/^(?:\.\/)+/, "")
		.replace(/\/+$/, "") || ".";

export const normalizeFileForMatch = (raw: string): string =>
	(process.platform === "win32" ? normalizeSlashes(raw.trim()) : raw).replace(/^(?:\.\/)+/, "").replace(/\/+$/, "") ||
	".";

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

const pickCompleteDiff = (
	sections: readonly DiffSection[],
	match: (path: string) => boolean,
	singleOk: boolean,
): readonly DiffSection[] | undefined => {
	if (sections.some((s) => s.invalid)) return undefined;
	const picked = sections.some((s) => s.path)
		? sections.filter((s) => s.path && match(s.path))
		: singleOk
			? sections
			: [];
	return !picked.length || picked.some((s) => !s.complete) ? undefined : picked;
};

export const addedLinesForFile = (sections: readonly DiffSection[], file: string, files: readonly string[]) =>
	pickCompleteDiff(sections, (p) => p === file, files.length === 1)
		?.flatMap((s) => s.added)
		.join("\n");

export const filterDiffForScope = (
	sections: readonly DiffSection[],
	scope: readonly string[] | undefined,
	all: readonly string[],
) =>
	sections.length
		? pickCompleteDiff(
				sections,
				(p) => matchesFileScope(scope, p),
				all.length === 1 && matchesFileScope(scope, all[0]!),
			)
				?.map((s) => s.lines.join("\n"))
				.join("\n")
		: undefined;

const YAML_HEADER_LINE_RE = /^(?:[ \t]*(?:#|-|\?|[\]{},:])|[ \t]+|["']?[A-Za-z0-9_.-]+["']?[ \t]*:)/;
const YAML_PROP = "(?:&[^\\s,[\\]{}]+|!<[^>\\s]+>|![^<\\s,[\\]{}][^\\s,[\\]{}]*|!)";
const YAML_BLOCK_SCALAR_HEAD = "[|>](?:[+-]?\\d*|\\d+[+-]?)(?:[ \\t]+#.*|[ \\t]*)$";
const YAML_SKIP_PREFIX_RE = new RegExp(`^[ \\t]*(?:${YAML_PROP}[ \\t]+)*`);
const YAML_BLOCK_SCALAR_TAIL_RE = new RegExp(`^[ \\t]*(?:${YAML_PROP}[ \\t]+)*${YAML_BLOCK_SCALAR_HEAD}`);
const YAML_PENDING_TAIL_RE = new RegExp(
	`^(?:[ \\t]*${YAML_PROP}(?:[ \\t]+${YAML_PROP})*(?:[ \\t]+#.*|[ \\t]*)|[ \\t]+#.*|[ \\t]*)$`,
);
const UNTERMINATED_FENCE_RE = /^ {0,3}(?:```|~~~)/;
const UNTERMINATED_SCOPE_KEY_RE = /(?:^|[{,\s])["']?(?:paths|globs)["']?[ \t]*:/im;
const YAML_SCOPE_NAME_RE = /^(?:"(?:paths|globs)"|'(?:paths|globs)'|paths|globs)(?:[ \t]+#.*|[ \t]*)$/i;
type YamlFlow = { depth: number; quote?: '"' | "'"; nodeStart: boolean; close?: number };
type YamlTailKind = "block" | "pending" | "value" | '"' | "'" | YamlFlow;
type YamlKind = YamlTailKind | `k${'"' | "'"}` | "qscope" | "qpending" | "qblock";
const asQKind = (q: boolean, k: YamlTailKind): YamlKind => (q && (k === "pending" || k === "block") ? `q${k}` : k);
const isYamlEnd = (c: string | undefined) => !c || c === " " || c === "\t";
const isYamlColon = (s: string, i: number) => s[i] === ":" && isYamlEnd(s[i + 1]);
const skipYamlWs = (s: string, i: number) => i + /^[ \t]*/.exec(s.slice(i))![0].length;
const skipYamlProps = (s: string, i: number) => i + YAML_SKIP_PREFIX_RE.exec(s.slice(i))![0].length;
function scanYamlQuoted(line: string, start: number, quote: '"' | "'"): number {
	for (let i = start; i < line.length; i++) {
		const c = line[i];
		if (c === "\\" && quote === '"') i++;
		else if (c === quote) {
			if (quote === "'" && line[i + 1] === "'") i++;
			else return i + 1;
		}
	}
	return -1;
}
function scanYamlFlow(line: string, start: number, depth: number, nodeStart: boolean, afterQ = false): YamlFlow {
	let i = start;
	while (i < line.length) {
		i = nodeStart ? skipYamlProps(line, i) : skipYamlWs(line, i);
		if (i >= line.length) break;
		const c = line[i]!;
		if (c === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) break;
		if (c === "[" || c === "{") [depth, nodeStart, afterQ, i] = [depth + 1, true, false, i + 1];
		else if (c === "]" || c === "}") {
			[depth, nodeStart, afterQ, i] = [Math.max(0, depth - 1), false, false, i + 1];
			if (depth === 0) return { depth: 0, nodeStart: false, close: i };
		} else if (
			c === "," ||
			(c === "?" && isYamlEnd(line[i + 1])) ||
			(c === ":" && (afterQ || isYamlEnd(line[i + 1]) || "[]{},".includes(line[i + 1]!)))
		)
			[nodeStart, afterQ, i] = [true, false, i + 1];
		else if (nodeStart && (c === '"' || c === "'")) {
			const close = scanYamlQuoted(line, i + 1, c);
			if (close === -1) return { depth, quote: c, nodeStart: false };
			[i, nodeStart, afterQ] = [close, false, true];
		} else {
			if (nodeStart && depth > 0 && YAML_PENDING_TAIL_RE.test(line.slice(i))) break;
			[nodeStart, afterQ, i] = [false, false, i + 1];
		}
	}
	return { depth, nodeStart };
}
function yamlTailKind(tail: string): YamlTailKind {
	if (YAML_BLOCK_SCALAR_TAIL_RE.test(tail)) return "block";
	if (YAML_PENDING_TAIL_RE.test(tail)) return "pending";
	const i = skipYamlProps(tail, 0);
	const ch = tail[i];
	if (ch === "[" || ch === "{") {
		const flow = scanYamlFlow(tail, i, 0, true);
		return flow.depth > 0 ? flow : "value";
	}
	return ch === '"' || ch === "'" ? (scanYamlQuoted(tail, i + 1, ch) === -1 ? ch : "value") : "value";
}
function closesYamlQuotedKey(lines: readonly string[], from: number, limit: number, quote: '"' | "'"): boolean {
	for (let j = from; j < limit; j++) {
		const c = scanYamlQuoted(lines[j]!, 0, quote);
		if (c !== -1) return isYamlColon(lines[j]!, skipYamlWs(lines[j]!, c));
	}
	return false;
}
function yamlHeaderValueKind(lines: readonly string[], idx: number, limit: number) {
	const line = lines[idx]!;
	let i = skipYamlWs(line, 0);
	if (i >= line.length || line[i] === "#") return undefined;
	let [indent, tailStart, qIndent] = [i, -1, -1];
	while ((line[i] === "-" || line[i] === "?" || line[i] === ":") && isYamlEnd(line[i + 1])) {
		qIndent = line[i] === "?" ? i : -1;
		[indent, tailStart, i] = [i, i + 1, skipYamlWs(line, i + 1)];
	}
	const isSeq = tailStart !== -1;
	const seqTail = isSeq ? line.slice(tailStart) : "";
	if (isSeq && (YAML_BLOCK_SCALAR_TAIL_RE.test(seqTail) || YAML_PENDING_TAIL_RE.test(seqTail)))
		return { kind: asQKind(qIndent !== -1, yamlTailKind(seqTail)), indent };
	const nodeStart = i;
	i = skipYamlProps(line, i);
	if (i >= line.length || line[i] === "#") return undefined;
	if (qIndent !== -1 && YAML_SCOPE_NAME_RE.test(line.slice(i))) return { kind: "qscope" as const, indent: qIndent };
	const ch = line[i];
	const at = (k: YamlKind | undefined) => (k ? { kind: k, indent: nodeStart } : undefined);
	if (isYamlColon(line, i)) return at(yamlTailKind(line.slice(i + 1)));
	if (ch === "[" || ch === "{") {
		const flow = scanYamlFlow(line, i, 0, true);
		if (flow.depth > 0) return at(flow);
		if (flow.close !== undefined) {
			const after = skipYamlWs(line, flow.close);
			if (isYamlColon(line, after)) return at(yamlTailKind(line.slice(after + 1)));
		}
		return isSeq ? at("value") : undefined;
	}
	if (ch === '"' || ch === "'") {
		const c = scanYamlQuoted(line, i + 1, ch);
		if (c === -1) return at(closesYamlQuotedKey(lines, idx + 1, limit, ch) ? `k${ch}` : isSeq ? ch : undefined);
		const after = skipYamlWs(line, c);
		return at(isYamlColon(line, after) ? yamlTailKind(line.slice(after + 1)) : isSeq ? "value" : undefined);
	}
	for (; i < line.length; i++) {
		if (isYamlColon(line, i)) return at(yamlTailKind(line.slice(i + 1)));
		if (line[i] === "#" && (line[i - 1] === " " || line[i - 1] === "\t")) break;
	}
	return undefined;
}
function unterminatedHeaderSlice(body: string): { slice: string; hasScope: boolean; exhausted: boolean } {
	const charTruncated = body.length > 8192;
	const lines = body.slice(0, 8192).split("\n");
	const limit = Math.min(lines.length, 256);
	let [sawBlank, bounded, hasScope, flowDepth, flowNodeStart] = [false, false, false, 0, false];
	let [pendingQ, qBlock] = [false, 0 as 0 | 1 | 2];
	let blockScalarIndent: number | undefined, pendingIndent: number | undefined;
	let openQuote: '"' | "'" | undefined, openQuoteKeyIndent: number | undefined;
	let flowKeyIndent: number | undefined, scopeKeyIndent: number | undefined;
	const applyFlow = (flow: YamlFlow, line: string, keyIndent: number | undefined) => {
		if (flow.depth > 0) {
			[flowDepth, flowNodeStart, flowKeyIndent, openQuote] = [flow.depth, flow.nodeStart, keyIndent, flow.quote];
			if (flow.quote) openQuoteKeyIndent = undefined;
			return;
		}
		[flowDepth, flowNodeStart, flowKeyIndent] = [0, false, undefined];
		if (flow.close !== undefined) {
			const after = skipYamlWs(line, flow.close);
			if (isYamlColon(line, after)) applyKind(yamlTailKind(line.slice(after + 1)), line, keyIndent);
		}
	};
	const applyKind = (kind: YamlKind | undefined, line: string, keyIndent: number | undefined) => {
		if (kind === "block" || kind === "qblock") [blockScalarIndent, qBlock] = [keyIndent, kind === "qblock" ? 1 : 0];
		else if (kind === "pending" || kind === "qpending") [pendingIndent, pendingQ] = [keyIndent, kind === "qpending"];
		else if (kind === "qscope") scopeKeyIndent = keyIndent;
		else if (kind === '"' || kind === "'" || kind === 'k"' || kind === "k'") {
			openQuote = kind.at(-1) as '"' | "'";
			openQuoteKeyIndent = kind.startsWith("k") ? keyIndent : undefined;
		} else if (kind && typeof kind === "object") applyFlow(kind, line, keyIndent);
	};
	const kept: string[] = [];
	for (let i = 0; i < limit; i++) {
		const line = lines[i]!;
		const clipped = charTruncated && i === lines.length - 1;
		const isBlank = line.trim().length === 0;
		const leadingSpaces = /^ */.exec(line)![0].length;
		if (openQuote !== undefined) {
			const close = scanYamlQuoted(line, 0, openQuote);
			if (close !== -1) {
				const keyIndent = openQuoteKeyIndent;
				const after = keyIndent === undefined ? -1 : skipYamlWs(line, close);
				openQuote = openQuoteKeyIndent = undefined;
				if (flowDepth > 0) applyFlow(scanYamlFlow(line, close, flowDepth, false, true), line, flowKeyIndent);
				else if (keyIndent !== undefined && isYamlColon(line, after)) {
					applyKind(yamlTailKind(line.slice(after + 1)), line, keyIndent);
				}
			}
		} else if (flowDepth > 0) {
			applyFlow(scanYamlFlow(line, 0, flowDepth, flowNodeStart), line, flowKeyIndent);
		} else if (
			(blockScalarIndent !== undefined && (isBlank || leadingSpaces > blockScalarIndent)) ||
			(pendingIndent !== undefined && (isBlank || line.trimStart().startsWith("#")))
		) {
			if (blockScalarIndent !== undefined && qBlock > 0 && !isBlank)
				qBlock = qBlock === 1 && /^(?:paths|globs)$/i.test(line.trim()) ? 2 : 0;
		} else {
			if (qBlock === 2) scopeKeyIndent = blockScalarIndent;
			[blockScalarIndent, qBlock] = [undefined, 0];
			if (pendingIndent !== undefined) {
				const [pvIndent, pvQ] = [pendingIndent, pendingQ];
				const ok = !clipped && leadingSpaces > pvIndent;
				const pk = ok ? yamlTailKind(line) : "value";
				if (pk !== "pending") [pendingIndent, pendingQ] = [undefined, false];
				if (ok && (pk !== "value" || (pvQ && YAML_SCOPE_NAME_RE.test(line.slice(skipYamlProps(line, 0)))))) {
					if (pk === "value") scopeKeyIndent = pvIndent;
					else applyKind(asQKind(pvQ, pk), line, pvIndent);
					sawBlank = false;
					kept.push(line);
					continue;
				}
			}
			if (scopeKeyIndent !== undefined && !isBlank && !line.trimStart().startsWith("#")) {
				if (leadingSpaces === scopeKeyIndent && isYamlColon(line, leadingSpaces)) hasScope = true;
				scopeKeyIndent = undefined;
			}
			const kind = !clipped && !isBlank ? yamlHeaderValueKind(lines, i, limit) : undefined;
			const isProse = sawBlank && !isBlank && !/^[ \t]/.test(line) && !kind && !YAML_HEADER_LINE_RE.test(line);
			if (!clipped && (UNTERMINATED_FENCE_RE.test(line) || isProse)) {
				bounded = true;
				break;
			}
			applyKind(kind?.kind, line, kind?.indent ?? leadingSpaces);
		}
		sawBlank = isBlank;
		kept.push(line);
	}
	return { slice: kept.join("\n"), hasScope, exhausted: !bounded && (lines.length > 256 || charTruncated) };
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
		const header = unterminatedHeaderSlice(normalized.slice(4));
		if (header.exhausted || header.hasScope || UNTERMINATED_SCOPE_KEY_RE.test(header.slice)) return invalid;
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
	const file = normalizeFileForMatch(normFile);
	const isWin = process.platform === "win32";
	return scope!.some((raw) => {
		const pattern = normalizeScopePattern(raw);
		const sentinel = isWin ? "" : pickUnusedChar(`${file}${pattern}`, "\uE000");
		const f = isWin ? file : file.replaceAll("\\", sentinel);
		const p = isWin ? pattern : pattern.replaceAll("\\\\", sentinel);
		const base = p.endsWith("/**") ? p.slice(0, -3) : p;
		if (!GLOB_CHAR_RE.test(base)) {
			const lit = isWin || p !== base ? base : base.replace(/\\(.)/g, "$1");
			return f === lit || f.startsWith(`${lit}/`);
		}
		return minimatch(f, p, { dot: true });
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
	deletedFiles?: ReadonlySet<string>;
};

function deliveredCompleteSections(origSecs: readonly DiffSection[], bounded: string, cwd?: string): DiffSection[] {
	const lastNl = bounded.lastIndexOf("\n");
	if (lastNl === -1) return [];
	const delivered = splitUnifiedDiffSections(bounded.slice(0, lastNl + 1), cwd);
	if (delivered.some((s) => s.invalid)) return delivered;
	const origByKey = new Map<string, { len: number; last: string }[]>();
	for (const s of origSecs) {
		const list = origByKey.get(s.path) ?? [];
		list.push({ len: s.lines.length, last: s.lines[s.lines.length - 1] ?? "" });
		origByKey.set(s.path, list);
	}
	return delivered.filter((s) => {
		if (!s.complete) return false;
		const list = origByKey.get(s.path);
		if (!list?.length) return false;
		const lastLine = s.lines[s.lines.length - 1] ?? "";
		const idx = list.findIndex((o) => o.len === s.lines.length && o.last === lastLine);
		if (idx === -1) return false;
		list.splice(idx, 1);
		return true;
	});
}

const artifactPath = (r: Record<string, unknown>) =>
	typeof r.path === "string" ? r.path : typeof r.uri === "string" ? r.uri : undefined;

const allStr = (v: unknown, ok: (s: string) => boolean) =>
	Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && ok(x));

const filterScopedRecords = (
	list: unknown,
	inScope: (p: string) => boolean,
	inScopeIds: ReadonlySet<string>,
): unknown[] | undefined => {
	if (!Array.isArray(list)) return undefined;
	const kept = list.filter((e) => {
		if (!e || typeof e !== "object" || Array.isArray(e)) return false;
		const item = e as Record<string, unknown>;
		const okPath = !("path" in item) || (typeof item.path === "string" && inScope(item.path));
		const okPaths = !("paths" in item) || allStr(item.paths, inScope);
		const okIds = !("artifactIds" in item) || allStr(item.artifactIds, (id) => inScopeIds.has(id));
		return okPath && okPaths && okIds && ("path" in item || "paths" in item || "artifactIds" in item);
	});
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
	const deletedScoped = ctx?.deletedFiles
		? scopedFiles.filter((f) => ctx.deletedFiles!.has(f) && !ctx.missingFiles?.has(f))
		: [];
	if (canonicalizeScope(scope)[0] === "**/*") {
		if (deletedScoped.length === 0) return { value: change };
		return change && typeof change === "object" && !Array.isArray(change)
			? { value: { ...change, deletedFiles: deletedScoped } }
			: { value: { patch: change, deletedFiles: deletedScoped } };
	}
	const out: Record<string, unknown> = { scope, changedFiles: scopedFiles };
	const unpart = { value: undefined, unpartitionable: true };
	const rel = (p: string) => toProjectRelativePath(p, cwd);
	const inScope = (p: string) => matchesFileScope(scope, rel(p));
	const hasAllScoped = (covered: ReadonlySet<string>) => scopedFiles.every((f) => covered.has(f));
	const filterContentEntries = (list: unknown) =>
		Array.isArray(list)
			? list.filter((e) => typeof e?.path === "string" && typeof e?.content === "string" && inScope(e.path))
			: undefined;
	const filterMap = (obj: unknown) =>
		Object.fromEntries(
			Object.entries(obj as Record<string, unknown>).filter(([k, v]) => inScope(k) && typeof v === "string"),
		);
	const scopedContents = ctx?.fileContents ? (filterMap(ctx.fileContents) as Record<string, string>) : undefined;
	const applyScopedContents = (target: Record<string, unknown>, created: boolean) => {
		Object.assign(target, boundedChange(undefined, scopedContents!, created));
		if (ctx?.truncatedFiles?.some(inScope)) target.truncated = true;
	};
	const parseDiff = (raw: string) =>
		raw === ctx?.diffContent && ctx?.parsedDiff ? ctx.parsedDiff : splitUnifiedDiffSections(raw, cwd);
	const missingScoped = ctx?.missingFiles ? scopedFiles.filter((f) => ctx.missingFiles!.has(f)) : [];
	const coverDiff = (covered: Set<string>, secs?: readonly DiffSection[], origSecs = secs) => {
		if (!secs?.length || secs.some((s) => s.invalid)) return;
		if (secs.some((s) => s.path)) {
			const [origCount, deliveredCount] = [new Map<string, number>(), new Map<string, number>()];
			for (const s of origSecs ?? secs) if (s.path) origCount.set(s.path, (origCount.get(s.path) ?? 0) + 1);
			for (const s of secs)
				if (s.path && s.complete) deliveredCount.set(s.path, (deliveredCount.get(s.path) ?? 0) + 1);
			for (const [p, n] of deliveredCount) if (n > 0 && n === origCount.get(p)) covered.add(p);
		} else if (
			allFiles.length === 1 &&
			secs.every((s) => s.complete) &&
			(!origSecs || secs.length === origSecs.length)
		)
			covered.add(allFiles[0]!);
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
	const fallbackContents = (markTruncated = false) => {
		if (missingScoped.length) return unpart;
		const covered = new Set<string>(deletedScoped);
		if (nonEmpty(scopedContents)) {
			for (const k of Object.keys(scopedContents!)) covered.add(rel(k));
			applyScopedContents(out, ctx?.toolName === "write");
			if (markTruncated) out.truncated = true;
		}
		if (deletedScoped.length) out.deletedFiles = deletedScoped;
		return (nonEmpty(scopedContents) || deletedScoped.length > 0) && hasAllScoped(covered) ? { value: out } : unpart;
	};
	if (typeof change === "string") {
		const secs = parseDiff(ctx?.diffContent ?? change);
		const patch = filterDiffForScope(secs, scope, allFiles);
		if (patch === undefined) return fallbackContents();
		const bPatch = boundedChange(patch, {}, false);
		const deliveredPatchSecs = bPatch.truncated ? deliveredCompleteSections(secs, bPatch.patch ?? "", cwd) : secs;
		const covered = new Set<string>(deletedScoped);
		coverDiff(covered, deliveredPatchSecs, secs);
		if (deletedScoped.length) out.deletedFiles = deletedScoped;
		if (bPatch.truncated && !hasAllScoped(covered)) return fallbackContents(true);
		return missingBlocked(deliveredPatchSecs) || !hasAllScoped(covered) ? unpart : { value: { ...out, ...bPatch } };
	}
	if (!change || typeof change !== "object" || Array.isArray(change)) return fallbackContents();
	const rec = change as Record<string, unknown>;
	const scopedRecEntries = Object.entries(rec);
	const allRelSet = new Set(allFiles.map(rel));
	if (
		scopedRecEntries.length &&
		scopedRecEntries.every(([, v]) => typeof v === "string") &&
		scopedRecEntries.some(([k]) => allRelSet.has(rel(k)))
	) {
		if (missingScoped.length) return unpart;
		const scopedMap = filterMap(rec) as Record<string, string>;
		const mapCovered = new Set<string>([...deletedScoped, ...Object.keys(scopedMap).map(rel)]);
		if ((!nonEmpty(scopedMap) && !deletedScoped.length) || !hasAllScoped(mapCovered)) return unpart;
		if (nonEmpty(scopedMap)) Object.assign(out, boundedChange(undefined, scopedMap, ctx?.toolName === "write"));
		if (deletedScoped.length) out.deletedFiles = deletedScoped;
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
						? v.filter((e) => typeof e?.path === "string" && inScope(e.path))
						: v,
			]),
		);
	}
	const hasAfter = Array.isArray(rec.filesAfterChange),
		hasCreated = Array.isArray(rec.createdFiles),
		hasPatch = typeof rec.patch === "string";
	let patchSecs: readonly DiffSection[] | undefined, deliveredPatchSecs: readonly DiffSection[] | undefined;
	let patchClipped = false;
	if (hasPatch || (ctx?.diffContent !== undefined && !hasAfter && !hasCreated)) {
		patchSecs = parseDiff(ctx?.diffContent ?? (rec.patch as string));
		const patch = filterDiffForScope(patchSecs, scope, allFiles);
		if (patch !== undefined) {
			const bPatch = boundedChange(patch, {}, false);
			Object.assign(out, bPatch);
			patchClipped = bPatch.truncated;
			deliveredPatchSecs = bPatch.truncated
				? deliveredCompleteSections(patchSecs, bPatch.patch ?? "", cwd)
				: patchSecs;
		}
	} else if (hasAfter || hasCreated) {
		if (nonEmpty(scopedContents)) applyScopedContents(out, hasCreated || ctx?.toolName === "write");
		else {
			if (hasAfter) out.filesAfterChange = filterContentEntries(rec.filesAfterChange);
			if (hasCreated) out.createdFiles = filterContentEntries(rec.createdFiles);
		}
	}
	if (rec.fileContents && typeof rec.fileContents === "object" && !Array.isArray(rec.fileContents)) {
		const filtered = filterMap(rec.fileContents);
		if (nonEmpty(filtered)) out.fileContents = filtered;
	}
	if (Array.isArray(rec.paths)) out.paths = rec.paths.filter((p) => typeof p === "string" && inScope(p));
	if (
		!nonEmpty(out.filesAfterChange) &&
		!nonEmpty(out.createdFiles) &&
		typeof out.patch !== "string" &&
		nonEmpty(scopedContents)
	)
		applyScopedContents(out, ctx?.toolName === "write");
	const markCovered = (list: unknown, covered: Set<string>) => {
		if (!Array.isArray(list)) return;
		for (const e of list) {
			if (!e || typeof e !== "object") continue;
			const { path, paths, artifactIds } = e as Record<string, unknown>;
			if (typeof path === "string") covered.add(rel(path));
			if (Array.isArray(paths)) for (const p of paths) if (typeof p === "string") covered.add(rel(p));
			if (Array.isArray(artifactIds)) {
				for (const id of artifactIds) {
					const ap = typeof id === "string" ? inScopeIdPaths.get(id) : undefined;
					if (ap) covered.add(ap);
				}
			}
		}
	};
	const covered = new Set<string>(deletedScoped);
	if (deletedScoped.length) out.deletedFiles = deletedScoped;
	for (const k of ["filesAfterChange", "createdFiles", "acceptanceEvidence", "verificationMatrix"] as const)
		markCovered(out[k], covered);
	if (out.fileContents && typeof out.fileContents === "object")
		for (const k of Object.keys(out.fileContents as Record<string, unknown>)) covered.add(rel(k));
	if (typeof out.patch === "string") coverDiff(covered, deliveredPatchSecs, patchSecs);
	if (patchClipped && !hasAllScoped(covered) && nonEmpty(scopedContents)) {
		const contentCovered = new Set<string>([...deletedScoped, ...Object.keys(scopedContents!).map(rel)]);
		if (!missingScoped.length && hasAllScoped(contentCovered)) {
			delete out.patch;
			applyScopedContents(out, ctx?.toolName === "write");
			out.truncated = true;
			markCovered(out.filesAfterChange, covered);
			markCovered(out.createdFiles, covered);
		}
	}
	const hasFileContent = nonEmpty(out.filesAfterChange) || nonEmpty(out.createdFiles) || nonEmpty(out.fileContents);
	if (rec.truncated === true || (hasFileContent && ctx?.truncatedFiles?.some(inScope))) out.truncated = true;
	else if (out.truncated === undefined && typeof rec.truncated === "boolean") out.truncated = rec.truncated;
	if (missingBlocked(typeof out.patch === "string" ? deliveredPatchSecs : undefined)) return unpart;
	const hasConcrete =
		typeof out.patch === "string" ||
		["filesAfterChange", "createdFiles", "fileContents"].some((k) => nonEmpty(out[k])) ||
		["acceptanceEvidence", "verificationMatrix", "deletedFiles"].some((k) => nonEmpty(out[k]));
	return hasConcrete && hasAllScoped(covered) ? { value: out } : unpart;
}
