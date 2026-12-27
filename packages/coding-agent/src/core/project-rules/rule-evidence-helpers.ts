/** Pure project-rule lexical/credential checks, unified-diff parsing, frontmatter splitting, and scoped evidence filtering. */
import { isAbsolute, posix, relative, resolve } from "node:path";
import { minimatch } from "minimatch";
import { parse as parseYaml } from "yaml";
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
const PROOF_FIELDS = "objectiveId evidenceRevision sourceRevision acceptanceCriteria limitations ownerCorrection".split(
	" ",
);
const CONCRETE_EVIDENCE_KEYS =
	"filesAfterChange createdFiles fileContents acceptanceEvidence verificationMatrix deletedFiles".split(" ");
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
function skipComment(s: string, i: number): number {
	if (s[i] === "/" && s[i + 1] === "/") return s.indexOf("\n", i + 2) + 1 || s.length;
	if (s[i] === "/" && s[i + 1] === "*") {
		const e = s.indexOf("*/", i + 2);
		return e === -1 ? s.length : e + 2;
	}
	return i;
}
function skipWsAndComments(s: string, i: number): number {
	while (i < s.length) {
		const next = /\s/.test(s[i]!) ? i + 1 : skipComment(s, i);
		if (next === i) break;
		i = next;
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
	const [tpl, condParens] = [[] as number[], [] as boolean[]];
	let [regexAllowed, prevWord, prevPunct, ambiguous] = [true, "", "", false];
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
		const wasDot = prevDot;
		const c = src[i]!;
		prevDot = false;
		if (c === "'" || c === '"') [i, regexAllowed, prevWord] = [skipQuoted(src, i, c), false, ""];
		else if (c === "`") [inTpl, i] = [true, i + 1];
		else if (c === "/") {
			if (regexAllowed) {
				const re = skipRegexLiteral(src, i);
				ambiguous ||= re.unterminated;
				[i, regexAllowed, prevWord, prevPunct] = [re.next, false, "", "/"];
			} else {
				ambiguous ||= sawNewline;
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
			const [word, openIdx] = [src.slice(i, e), skipWsAndComments(src, e)];
			if (!wasDot && word === "import" && src[openIdx] === "(" && !METHOD_MODIFIER_WORDS.has(prevWord)) {
				const closeIdx = skipBalancedParens(src, openIdx);
				if (closeIdx === -1) {
					[ambiguous, i, prevWord, regexAllowed] = [true, e, word, false];
					continue;
				}
				const firstArg = src[skipWsAndComments(src, openIdx + 1)];
				if ("'\"`".includes(firstArg!)) return "match";
				const afterIdx = skipWsAndComments(src, closeIdx + 1);
				const [after, isMem] = [src[afterIdx], prevPunct.length === 1 && "{,;}".includes(prevPunct)];
				if (after === "{" && isMem) ambiguous ||= src.slice(closeIdx + 1, afterIdx).includes("\n");
				else if (!(after === ":" && isMem)) return "match";
			}
			[prevWord, regexAllowed, i] = [wasDot ? "" : word, !wasDot && REGEX_PREFIX_WORDS.has(word), e];
		} else if (c === "." && src[i + 1] === "." && src[i + 2] === ".")
			[prevDot, regexAllowed, prevWord, prevPunct, i] = [false, true, "", "...", i + 3];
		else if ((c === "+" || c === "-") && src[i + 1] === c) [prevWord, prevPunct, i] = ["", c + c, i + 2];
		else {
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
		} else if (openEnd.has(kind!) && src.slice(openEnd.get(kind!)!, m.index).trim()) return true;
		else openEnd.delete(kind!);
	}
	return false;
}
function pickUnusedChar(text: string, preferred: string): string {
	if (!text.includes(preferred)) return preferred;
	for (let cp = 0xe000; cp <= 0xf8ff; cp++)
		if (!text.includes(String.fromCharCode(cp))) return String.fromCharCode(cp);
	return "\u{10FFFE}";
}
function checkTemplateFragment(text: string, tplSlot?: string): boolean {
	if (!text) return false;
	if (hasCompletePemBlock(text)) return true;
	return hasCredentialLiteral(
		text
			.replace(PEM_BEGIN_RE, "")
			.replace(URL_CRED_RE, (m, u: string, p: string) => (tplSlot && p.includes(tplSlot) ? `${u} ${p}` : m)),
	);
}
const toGlobalRegExp = (d: { readonly source: string; readonly flags: string }): RegExp =>
	new RegExp(d.source, d.flags.includes("g") ? d.flags : `${d.flags}g`);
const scrubSyntaxIndependent = (fragment: string, preserveLength = false): string =>
	fragment
		.replace(PEM_BEGIN_RE, (m) => (preserveLength ? " ".repeat(m.length) : ""))
		.replace(URL_CRED_RE, (m, u: string, p: string) =>
			!p.includes("${")
				? m
				: preserveLength
					? `${" ".repeat(m.startsWith("https") ? 8 : 7)}${u} ${p.replace(/\$\{/g, "  ")} `
					: `${u} ${p.replace(/\$\{/g, " ")}`,
		);
/** Checks an isolated fragment (e.g. an added diff line or complete file) without JS quote context. */
export const hasSyntaxIndependentCredential = (fragment: string): boolean =>
	!!fragment && (hasCompletePemBlock(fragment) || hasCredentialLiteral(scrubSyntaxIndependent(fragment)));
/** Checks a possibly truncated prefix without altering trailing lookaheads; non-self-terminating hits must end before EOF. */
export function hasSyntaxIndependentCredentialInPrefix(fragment: string, isTruncated: boolean): boolean {
	if (!isTruncated) return hasSyntaxIndependentCredential(fragment);
	if (!fragment) return false;
	if (hasCompletePemBlock(fragment)) return true;
	const scrubbed = scrubSyntaxIndependent(fragment, true);
	for (const [sources, minLen] of [
		[CONCRETE_CREDENTIAL_PATTERN_SOURCES, 0],
		[PROSE_CREDENTIAL_PATTERN_SOURCES, 32],
	] as const)
		for (const d of sources)
			for (const m of scrubbed.matchAll(toGlobalRegExp(d)))
				if (m[0].length >= minLen && m.index + m[0].length <= scrubbed.length - (d.selfTerminating ? 0 : 1))
					return true;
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
	const stack: TemplateScanFrame[] = [mkFrame("code", [], true)];
	let [tplDepth, i, segStart] = [0, 0, 0];
	const reset = (f: TemplateScanFrame, r: boolean, n = 0) => {
		[f.regexAllowed, f.prevWord, f.prevDot] = [r, "", false];
		i += n;
	};
	const flush = (frame: TemplateScanFrame, end: number) => {
		if (end > segStart) frame.chunks.push(src.slice(segStart, end));
	};
	while (i < src.length) {
		const [frame, c] = [stack[stack.length - 1]!, src[i]!];
		if (frame.mode === "tpl") {
			if (c === "\\") i = Math.min(i + 2, src.length);
			else if (c === "`") {
				flush(frame, i + 1);
				stack.pop();
				if (checkTemplateFragment(frame.chunks.join(""), tplSlot)) return "match";
				reset(stack[stack.length - 1]!, false, 1);
				segStart = i;
			} else if (c === "$" && src[i + 1] === "{") {
				if (++tplDepth > MAX_TEMPLATE_DEPTH) return "unavailable";
				flush(frame, i);
				stack.push(mkFrame("expr", [], true));
				segStart = i += 2;
			} else i++;
			continue;
		}
		const afterComment = skipComment(src, i);
		if (afterComment !== i) i = afterComment;
		else if (c === "'" || c === '"') {
			i = skipQuoted(src, i, c);
			reset(frame, false);
		} else if (c === "`") {
			flush(frame, i);
			frame.chunks.push("`");
			frame.prevDot = false;
			stack.push(mkFrame("tpl", ["`"], false));
			segStart = ++i;
		} else if (c === "/") {
			const wasRe = frame.regexAllowed;
			i = wasRe ? skipRegexLiteral(src, i).next : i + 1;
			reset(frame, !wasRe);
		} else if (c === "{" && frame.mode === "expr") {
			frame.braces++;
			reset(frame, true, 1);
		} else if (c === "}" && frame.mode === "expr") {
			if (frame.braces === 0) {
				flush(frame, i);
				stack.pop();
				tplDepth--;
				if (checkTemplateFragment(frame.chunks.join(""), tplSlot)) return "match";
				const parent = stack[stack.length - 1]!;
				parent.chunks.push(tplSlot);
				parent.prevDot = false;
				segStart = ++i;
			} else {
				frame.braces--;
				reset(frame, true, 1);
			}
		} else if (c === "(") {
			frame.condParens.push(COND_WORDS.has(frame.prevWord));
			reset(frame, true, 1);
		} else if (c === ")") reset(frame, frame.condParens.pop() ?? false, 1);
		else if (/[a-zA-Z_$]/.test(c)) {
			let e = i + 1;
			while (e < src.length && isId(src[e]!)) e++;
			const [w, d] = [src.slice(i, e), frame.prevDot];
			[frame.prevDot, frame.prevWord, frame.regexAllowed, i] = [
				false,
				d ? "" : w,
				!d && REGEX_PREFIX_WORDS.has(w),
				e,
			];
		} else {
			if (c === "." && src[i + 1] === "." && src[i + 2] === ".") reset(frame, true, 3);
			else if ((c === "+" || c === "-") && src[i + 1] === c) [frame.prevWord, frame.prevDot, i] = ["", false, i + 2];
			else {
				if (REGEX_PREFIX_PUNCT.includes(c)) frame.regexAllowed = true;
				else if (/\d/.test(c)) frame.regexAllowed = false;
				if (!/\s/.test(c)) [frame.prevWord, frame.prevDot] = ["", c === "."];
				i++;
			}
		}
	}
	flush(stack[stack.length - 1]!, src.length);
	for (const frame of stack) if (checkTemplateFragment(frame.chunks.join(""), tplSlot)) return "match";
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
const stripDotSlash = (s: string) => s.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "") || ".";
export const normalizeScopePattern = (raw: string): string => stripDotSlash(fmtPath(raw.trim()));
export const normalizeFileForMatch = (raw: string): string =>
	stripDotSlash(process.platform === "win32" ? normalizeSlashes(raw.trim()) : raw);
export const isAllScope = (s: readonly string[] | undefined) =>
	!s?.length || s.some((x) => ["*", "**/*"].includes(normalizeScopePattern(x)));
export const canonicalizeScope = (s: readonly string[] | undefined) =>
	isAllScope(s) ? ["**/*"] : [...new Set(s!.map(normalizeScopePattern))].sort();
export function mergeScopes(a: readonly string[] | undefined, b: readonly string[] | undefined): string[] {
	const [ca, cb] = [canonicalizeScope(a), canonicalizeScope(b)];
	return ca[0] === "**/*" || cb[0] === "**/*" ? ["**/*"] : [...new Set([...ca, ...cb])].sort();
}
export function toProjectRelativePath(filePath: string, cwd?: string): string {
	const norm = fmtPath(filePath);
	const fallback = isAbsolute(norm) ? norm : posix.normalize(norm);
	if (!cwd) return fallback;
	const [absCwd, absFile] = [resolve(cwd), resolve(cwd, filePath)];
	return pathContains(absCwd, absFile) ? fmtPath(relative(absCwd, absFile)) || "." : fallback;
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
const trimHdr = (line: string) => line.slice(4).split("\t")[0]!.trim();
export function splitUnifiedDiffSections(diff: string, cwd?: string): DiffSection[] {
	const [lines, sections] = [diff.split(/\r?\n/), [] as DiffSection[]];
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
			complete: !cur.invalid && !cur.sawOldHeader && cur.hasHunk && !cur.remOld && !cur.remNew,
		});
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (cur && (cur.remOld > 0 || cur.remNew > 0)) {
			cur.lines.push(line);
			const [isAdd, isDel, isCtx] = [line[0] === "+", line[0] === "-", line[0] === " "];
			if (line[0] === "\\") continue;
			if (!isAdd && !isDel && !isCtx) cur.invalid = true;
			else {
				if ((isAdd || isCtx) && !cur.remNew) cur.invalid = true;
				if ((isDel || isCtx) && !cur.remOld) cur.invalid = true;
				if (isAdd) cur.added.push(line.slice(1));
				if (isAdd || isCtx) cur.remNew--;
				if (isDel || isCtx) cur.remOld--;
			}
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
			const rawOld = trimHdr(line);
			cur = mk("", false, [line], true);
			if (rawOld !== "/dev/null") cur.oldPath = toProjectRelativePath(rawOld, cwd);
		} else if (line.startsWith("+++ ") && !cur?.hasHunk && !cur?.sawNewHeader && cur?.sawOldHeader === true) {
			const rawNew = trimHdr(line);
			if (cur.isGit) {
				if (rawNew === "/dev/null") cur.path = cur.gitOldPath ?? cur.path;
				else if (rawNew.startsWith("b/") && toProjectRelativePath(rawNew.slice(2), cwd) === cur.gitNewPath)
					cur.path = cur.gitNewPath!;
				else cur.invalid = true;
			} else if (rawNew !== "/dev/null") cur.path = toProjectRelativePath(rawNew, cwd);
			else if (cur.oldPath) cur.path = cur.oldPath;
			[cur.sawOldHeader, cur.sawNewHeader] = [false, true];
			cur.lines.push(line);
		} else {
			const h = HUNK_HEADER_RE.exec(line);
			if (h) {
				cur ??= mk("", false, []);
				if (cur.sawOldHeader) cur.invalid = true;
				[cur.hasHunk, cur.remOld, cur.remNew] = [true, Number(h[2] ?? 1), Number(h[4] ?? 1)];
				cur.lines.push(line);
			} else if (cur) {
				if (!line && i === lines.length - 1) continue;
				cur.lines.push(line);
				if (cur.hasHunk && line[0] === "\\") continue;
				if (cur.isGit && !cur.hasHunk && !cur.sawOldHeader && !cur.sawNewHeader && line.startsWith("--- ")) {
					const rawOld = trimHdr(line);
					if (
						rawOld !== "/dev/null" &&
						!(rawOld.startsWith("a/") && toProjectRelativePath(rawOld.slice(2), cwd) === cur.gitOldPath)
					)
						cur.invalid = true;
					cur.sawOldHeader = true;
					continue;
				}
				if (/^(?:@@ |\+\+\+ |--- )/.test(line) || cur.hasHunk) cur.invalid = true;
			} else if (/^(?:@@ |\+\+\+ |--- )/.test(line)) {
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
const YAML_BLOCK_SCALAR_HEAD = "[|>](?:[+-]?([1-9])|([1-9])[+-]?|[+-])?(?:[ \\t]+#.*|[ \\t]*)$";
const YAML_SKIP_PREFIX_RE = new RegExp(`^[ \\t]*(?:${YAML_PROP}[ \\t]+)*`);
const YAML_BLOCK_SCALAR_TAIL_RE = new RegExp(`^[ \\t]*(?:${YAML_PROP}[ \\t]+)*${YAML_BLOCK_SCALAR_HEAD}`);
const YAML_PENDING_TAIL_RE = new RegExp(
	`^(?:([ \\t]*${YAML_PROP}(?:[ \\t]+${YAML_PROP})*)(?:[ \\t]+#.*|[ \\t]*)|[ \\t]+#.*|[ \\t]*)$`,
);
const UNTERMINATED_FENCE_RE = /^ {0,3}(?:```|~~~)/;
const SCOPE_NAME_RE = /^(?:paths|globs)$/i;
const YAML_ALIAS_RE = /^\*[^\s,[\]{}]+$/;
const YAML_END_RE = /^(?:[ \t]+#.*|[ \t]*)$/;
type YamlFlow = {
	depth: number;
	quote?: '"' | "'";
	nodeStart: boolean;
	close?: number;
	hasScope?: boolean;
	afterScope?: boolean;
	afterQ?: boolean;
	quoteBuf?: string;
};
type YamlTailKind = "block" | "pending" | "value" | '"' | "'" | YamlFlow;
type YamlKind = YamlTailKind | `${"k" | "q"}${'"' | "'"}` | "qscope" | "qpending" | "qblock";
const asQKind = (q: boolean, k: YamlTailKind): YamlKind =>
	q && (k === "pending" || k === "block" || k === '"' || k === "'") ? (`q${k}` as YamlKind) : k;
const isYamlEnd = (c: string | undefined) => !c || c === " " || c === "\t";
const isYamlColon = (s: string, i: number) => s[i] === ":" && isYamlEnd(s[i + 1]);
const skipYamlWs = (s: string, i: number) => i + /^[ \t]*/.exec(s.slice(i))![0].length;
const addYamlAnchors = (props: string | undefined, anchors?: Set<string>) => {
	if (anchors && props) for (const m of props.matchAll(/(?:^|[ \t])&([^\s,[\]{}]+)/g)) anchors.add(m[1]!);
};
const skipYamlProps = (s: string, i: number, anchors?: Set<string>) => {
	const m = YAML_SKIP_PREFIX_RE.exec(s.slice(i))![0];
	addYamlAnchors(m, anchors);
	return i + m.length;
};
const yamlBlockIndent = (tail: string) => {
	const m = YAML_BLOCK_SCALAR_TAIL_RE.exec(tail);
	return m ? Number(m[1] ?? m[2]) || undefined : undefined;
};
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
function isYamlScopeName(raw: string): boolean {
	const s = raw.trimStart();
	if (s[0] !== '"' && s[0] !== "'") return /^(?:paths|globs|\*[^\s,[\]{}]+)(?:[ \t]+#.*|[ \t]*)$/i.test(s);
	const close = scanYamlQuoted(s, 1, s[0]);
	if (close === -1 || !YAML_END_RE.test(s.slice(close))) return false;
	try {
		const v = parseYaml(s.slice(0, close));
		return typeof v === "string" && SCOPE_NAME_RE.test(v);
	} catch {
		return false;
	}
}
function scanYamlFlow(s: string, i: number, d: number, ns: boolean, aq = false, ps = false, a?: Set<string>): YamlFlow {
	let [hasScope, afterScope, depth, nodeStart, afterQ] = [false, ps, d, ns, aq];
	while (i < s.length) {
		i = nodeStart ? skipYamlProps(s, i, a) : skipYamlWs(s, i);
		if (i >= s.length) break;
		const c = s[i]!;
		if (c === "#" && (!i || s[i - 1] === " " || s[i - 1] === "\t")) break;
		if (c === "[" || c === "{") [depth, nodeStart, afterQ, afterScope, i] = [depth + 1, true, false, false, i + 1];
		else if (c === "]" || c === "}") {
			[depth, nodeStart, afterQ, afterScope, i] = [Math.max(0, depth - 1), false, false, false, i + 1];
			if (!depth) return { depth: 0, nodeStart: false, close: i, hasScope };
		} else if (c === "," || (c === "?" && isYamlEnd(s[i + 1])))
			[nodeStart, afterQ, afterScope, i] = [true, false, false, i + 1];
		else if (c === ":" && (afterQ || isYamlEnd(s[i + 1]) || "[]{},".includes(s[i + 1]!))) {
			hasScope ||= afterScope;
			[nodeStart, afterQ, afterScope, i] = [true, false, false, i + 1];
		} else if (nodeStart && (c === '"' || c === "'")) {
			const close = scanYamlQuoted(s, i + 1, c);
			if (close === -1) return { depth, quote: c, nodeStart: false, hasScope, quoteBuf: s.slice(i) };
			[i, nodeStart, afterQ, afterScope] = [close, false, true, isYamlScopeName(s.slice(i, close))];
		} else {
			const pending = nodeStart && depth > 0 ? YAML_PENDING_TAIL_RE.exec(s.slice(i)) : null;
			if (pending) {
				addYamlAnchors(pending[1], a);
				break;
			}
			let end = i + 1;
			while (
				end < s.length &&
				!/[ \t,[\]{}]/.test(s[end]!) &&
				!(s[end] === ":" && (isYamlEnd(s[end + 1]) || "[]{},".includes(s[end + 1]!)))
			)
				end++;
			const tok = s.slice(i, end);
			const isAlias = nodeStart && YAML_ALIAS_RE.test(tok);
			[nodeStart, afterQ, afterScope, i] = [false, isAlias, isAlias || (nodeStart && SCOPE_NAME_RE.test(tok)), end];
		}
	}
	return { depth, nodeStart, hasScope, afterScope, afterQ };
}
function yamlTailKind(tail: string, anchors?: Set<string>): YamlTailKind {
	const i = skipYamlProps(tail, 0, anchors);
	if (YAML_BLOCK_SCALAR_TAIL_RE.test(tail)) return "block";
	const pending = YAML_PENDING_TAIL_RE.exec(tail);
	if (pending) {
		addYamlAnchors(pending[1], anchors);
		return "pending";
	}
	const ch = tail[i];
	if (ch === "[" || ch === "{") {
		const flow = scanYamlFlow(tail, i, 0, true, false, false, anchors);
		return flow.depth > 0 || flow.hasScope ? flow : "value";
	}
	return ch === '"' || ch === "'" ? (scanYamlQuoted(tail, i + 1, ch) === -1 ? ch : "value") : "value";
}
function closesYamlQuotedKey(lines: readonly string[], from: number, limit: number, quote: '"' | "'"): boolean {
	for (let j = from; j < limit; j++) {
		const c = scanYamlQuoted(lines[j]!, 0, quote);
		if (c !== -1) return lines[j]![skipYamlWs(lines[j]!, c)] === ":";
	}
	return false;
}
function yamlHeaderValueKind(lines: readonly string[], idx: number, end: number, anchors: Set<string>, root: boolean) {
	const line = lines[idx]!;
	let i = skipYamlWs(line, 0);
	if (i >= line.length || line[i] === "#") return undefined;
	let [indent, tailStart, qIndent] = [i, -1, -1];
	while ((line[i] === "-" || line[i] === "?" || line[i] === ":") && isYamlEnd(line[i + 1])) {
		qIndent = line[i] === "?" ? i : -1;
		[indent, tailStart, i] = [i, i + 1, skipYamlWs(line, i + 1)];
	}
	const isSeq = tailStart !== -1;
	const st = isSeq ? line.slice(tailStart) : "";
	if (isSeq && (YAML_BLOCK_SCALAR_TAIL_RE.test(st) || YAML_PENDING_TAIL_RE.test(st)))
		return { kind: asQKind(qIndent !== -1, yamlTailKind(st, anchors)), indent, blockIndent: yamlBlockIndent(st) };
	const nodeStart = i;
	i = skipYamlProps(line, i, anchors);
	if (i >= line.length || line[i] === "#") return undefined;
	const ch = line[i];
	if (qIndent !== -1) {
		if ((ch === '"' || ch === "'") && scanYamlQuoted(line, i + 1, ch) === -1)
			return { kind: `q${ch}` as const, indent: qIndent, quoteBuf: line.slice(i) };
		if (isYamlScopeName(line.slice(i))) return { kind: "qscope" as const, indent: qIndent };
	}
	const at = (k: YamlKind | undefined, bi?: number, hs?: boolean, qb?: string, ind = nodeStart) =>
		k || hs ? { kind: k, indent: ind, blockIndent: bi, hasScope: hs, quoteBuf: qb } : undefined;
	const atTail = (from: number, hasScope?: boolean) => {
		const tail = line.slice(from);
		return at(yamlTailKind(tail, anchors), yamlBlockIndent(tail), hasScope);
	};
	if (isYamlColon(line, i)) return atTail(i + 1);
	if (ch === "[" || ch === "{") {
		const flow = scanYamlFlow(line, i, 0, true, false, false, anchors);
		if (flow.depth > 0) return { kind: flow, indent: nodeStart, parent: isSeq ? indent : root ? -1 : nodeStart };
		const after = flow.close !== undefined ? skipYamlWs(line, flow.close) : -1;
		if (after !== -1 && isYamlColon(line, after)) return atTail(after + 1, flow.hasScope);
		return isSeq || flow.hasScope ? at("value", undefined, flow.hasScope) : undefined;
	}
	if (ch === '"' || ch === "'") {
		const c = scanYamlQuoted(line, i + 1, ch);
		if (c === -1) {
			const isKey = closesYamlQuotedKey(lines, idx + 1, end, ch);
			const k: YamlKind | undefined = isKey ? `k${ch}` : isSeq ? ch : undefined;
			return at(k, undefined, false, isKey ? line.slice(i) : undefined, isKey ? nodeStart : indent);
		}
		const after = skipYamlWs(line, c);
		if (line[after] === ":") return atTail(after + 1, isYamlScopeName(line.slice(i, c)));
		return isSeq ? at("value") : undefined;
	}
	const keyStart = i;
	for (; i < line.length; i++) {
		if (isYamlColon(line, i)) {
			const key = line.slice(keyStart, i).trimEnd();
			return atTail(i + 1, SCOPE_NAME_RE.test(key) || (YAML_ALIAS_RE.test(key) && anchors.has(key.slice(1))));
		}
		if (line[i] === "#" && (line[i - 1] === " " || line[i - 1] === "\t")) break;
	}
	return undefined;
}
function unterminatedHeaderSlice(body: string): { hasScope: boolean; exhausted: boolean } {
	const [charTruncated, lines] = [body.length > 8192, body.slice(0, 8192).split("\n")];
	const limit = Math.min(lines.length, 256);
	let [sawBlank, bounded, hasScope, flowDepth, idx, noFenceUntil, rewLine] = [false, false, false, 0, 0, -1, -1];
	let uStart: number | undefined,
		flowKeyIndent = 0,
		scopeKeyIndent: number | undefined;
	const rewind = (fallback = limit) => {
		noFenceUntil = Math.max(noFenceUntil, rewLine >= 0 ? rewLine : fallback);
		[idx, q, flowDepth, uStart, sawBlank, rewLine] = [uStart!, undefined, 0, undefined, false, -1];
		return false as const;
	};
	const anchors = new Set<string>();
	const scanFlow = (s: string, i: number, d: number, ns: boolean, aq = false, ps = false) =>
		scanYamlFlow(s, i, d, ns, aq, ps, anchors);
	let [flowNodeStart, flowAfterScope, flowAfterQ, pendingQ] = [false, false, false, false];
	let [flowParent, sawHeader, qBlock] = [0, false, 0 as 0 | 1 | 2];
	let blockScalarIndent: number | undefined, blockContentIndent: number | undefined, pendingIndent: number | undefined;
	let q: { ch: '"' | "'"; indent: number; mode?: "k" | "q"; buf: string } | undefined;
	const applyFlow = (flow: YamlFlow, line: string, keyIndent: number, fromDedent = false, parent = flowParent) => {
		if (flow.hasScope) rewLine = -1;
		else if (rewLine >= 0 && !flow.depth) return rewind();
		else if (fromDedent) rewLine = idx;
		hasScope ||= !!flow.hasScope;
		if (flow.depth > 0) {
			uStart ??= idx;
			// Quotes continue relative to the parent, but a block value after a flow key uses the opener's column.
			[flowDepth, flowNodeStart, flowKeyIndent, flowParent] = [flow.depth, flow.nodeStart, keyIndent, parent];
			[flowAfterScope, flowAfterQ] = [flow.afterScope ?? false, flow.afterQ ?? false];
			q = flow.quote ? { ch: flow.quote, indent: parent, buf: flow.quoteBuf ?? "" } : undefined;
			return;
		}
		[flowDepth, flowNodeStart, flowAfterScope, flowAfterQ, flowKeyIndent] = [0, false, false, false, 0];
		uStart = undefined;
		if (flow.close !== undefined) {
			const after = skipYamlWs(line, flow.close);
			if (isYamlColon(line, after)) applyTail(line.slice(after + 1), line, keyIndent);
		}
	};
	const applyTail = (tail: string, line: string, keyIndent: number) =>
		applyKind(yamlTailKind(tail, anchors), line, keyIndent, yamlBlockIndent(tail));
	const applyKind = (k: YamlKind | undefined, line: string, ki: number, bi?: number, buf = "", parent = ki) => {
		if (k === "block" || k === "qblock") {
			[blockScalarIndent, qBlock] = [ki, k === "qblock" ? 1 : 0];
			blockContentIndent = bi !== undefined ? ki + bi : undefined;
		} else if (k === "pending" || k === "qpending") [pendingIndent, pendingQ] = [ki, k === "qpending"];
		else if (k === "qscope") scopeKeyIndent = ki;
		else if (typeof k === "string" && (k.endsWith('"') || k.endsWith("'"))) {
			const mode = k.length === 2 ? (k[0] as "k" | "q") : undefined;
			q = { ch: k.at(-1) as '"' | "'", indent: ki, mode, buf };
			uStart = idx;
		} else if (k && typeof k === "object") applyFlow(k, line, ki, false, parent);
	};
	for (; idx < limit; idx++) {
		const [line, isBlank, leadingSpaces] = [lines[idx]!, !lines[idx]!.trim(), /^ */.exec(lines[idx]!)![0].length];
		const clipped = charTruncated && idx === lines.length - 1;
		const prose = sawBlank && !isBlank && !YAML_HEADER_LINE_RE.test(line);
		const fence = UNTERMINATED_FENCE_RE.test(line);
		if (q) {
			const dedented = !isBlank && leadingSpaces <= q.indent;
			const close = dedented && !q.buf ? -1 : scanYamlQuoted(line, 0, q.ch);
			if (dedented || close !== -1) {
				const [prev, isFlow, isKey] = [q, flowDepth > 0, q.mode === "k"];
				const [rest, rew] = [close === -1 ? "" : line.slice(close), dedented && !isFlow];
				const isScope = close !== -1 && !!q.buf && isYamlScopeName(`${q.buf}\n${line.slice(0, close)}`);
				const after = isKey && close !== -1 ? skipYamlWs(line, close) : -1;
				const closedRe = isFlow ? /^(?:[ \t]*(?:[,\]}:]|$)|[ \t]+#)/ : YAML_END_RE;
				const closed = close !== -1 && (isKey ? line[after] === ":" : closedRe.test(rest));
				const rf = closed && isFlow ? scanFlow(line, close, flowDepth, false, true, isScope) : undefined;
				const flowOk = !dedented || !!(rf && (rf.hasScope || rf.depth));
				const ok =
					closed && (isFlow ? flowOk : !rew || (isKey ? hasScope || isScope : prev.mode === "q" && isScope));
				if (!ok) {
					if (hasScope) break;
					rewind(closed ? idx : limit);
					continue;
				}
				q = undefined;
				if (rf) applyFlow(rf, line, flowKeyIndent, dedented);
				else {
					if (!rew) uStart = undefined;
					if (prev.mode === "q" && isScope) [scopeKeyIndent, rewLine] = [prev.indent, rew ? idx : -1];
					else if (prev.mode === "k" && line[after] === ":") {
						hasScope ||= isScope;
						if (!rew) applyTail(line.slice(after + 1), line, prev.indent);
					}
				}
			} else if (flowDepth > 0 || q.mode) q.buf = `${q.buf}\n${line}`;
		} else if (flowDepth > 0) {
			if (rewLine >= 0 && (fence || (prose && !flowNodeStart && !flowAfterScope))) {
				rewind();
				continue;
			}
			const f = scanFlow(line, 0, flowDepth, flowNodeStart, flowAfterQ, flowAfterScope);
			if (applyFlow(f, line, flowKeyIndent) === false) continue;
		} else if (
			(blockScalarIndent !== undefined &&
				(isBlank || leadingSpaces >= (blockContentIndent ?? blockScalarIndent + 1))) ||
			(pendingIndent !== undefined && (isBlank || line.trimStart().startsWith("#")))
		) {
			if (blockScalarIndent !== undefined && !isBlank) {
				blockContentIndent ??= leadingSpaces;
				if (qBlock > 0) qBlock = qBlock === 1 && SCOPE_NAME_RE.test(line.trim()) ? 2 : 0;
			}
		} else {
			if (qBlock === 2) scopeKeyIndent = blockScalarIndent;
			[blockScalarIndent, blockContentIndent, qBlock] = [undefined, undefined, 0];
			if (pendingIndent !== undefined) {
				const [pvIndent, pvQ, ok] = [pendingIndent, pendingQ, !clipped && leadingSpaces > pendingIndent];
				const pk = ok ? yamlTailKind(line, anchors) : "value";
				if (pk !== "pending") [pendingIndent, pendingQ] = [undefined, false];
				const propStart = skipYamlProps(line, 0);
				if (ok && (pk !== "value" || (pvQ && isYamlScopeName(line.slice(propStart))))) {
					const buf = pk === '"' || pk === "'" ? line.slice(propStart) : "";
					if (pk === "value") scopeKeyIndent = pvIndent;
					else if (typeof pk === "object") applyFlow(pk, line, leadingSpaces, false, pvIndent);
					else applyKind(asQKind(pvQ, pk), line, pvIndent, yamlBlockIndent(line), buf);
					sawBlank = false;
					continue;
				}
			}
			if (scopeKeyIndent !== undefined && !isBlank && !line.trimStart().startsWith("#")) {
				hasScope ||= leadingSpaces === scopeKeyIndent && isYamlColon(line, leadingSpaces);
				scopeKeyIndent = undefined;
				if (rewLine >= 0 && !hasScope) {
					rewind();
					continue;
				}
				rewLine = -1;
			}
			const props = !sawHeader && YAML_PENDING_TAIL_RE.exec(line)?.[1];
			if (props) {
				addYamlAnchors(props, anchors);
				continue;
			}
			const kind = !clipped && !isBlank ? yamlHeaderValueKind(lines, idx, limit, anchors, !sawHeader) : undefined;
			if (idx > noFenceUntil && !clipped && (fence || (prose && !kind))) {
				bounded = true;
				break;
			}
			hasScope ||= Boolean(kind && "hasScope" in kind && kind.hasScope);
			const parent = kind && "parent" in kind ? kind.parent : undefined;
			applyKind(kind?.kind, line, kind?.indent ?? leadingSpaces, kind?.blockIndent, kind?.quoteBuf, parent);
			if (!isBlank && !line.trimStart().startsWith("#")) sawHeader = true;
		}
		sawBlank = isBlank;
		if (idx + 1 === limit && !hasScope && uStart !== undefined && uStart < idx) rewind();
	}
	return { hasScope, exhausted: !bounded && (lines.length > 256 || charTruncated) };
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
	const endIdx = normalized.indexOf("\n---", 3);
	const afterEnd = endIdx === -1 ? -1 : normalized.indexOf("\n", endIdx + 4);
	if (endIdx === -1 || normalized.slice(endIdx + 4, afterEnd === -1 ? normalized.length : afterEnd).trim()) {
		const header = unterminatedHeaderSlice(normalized.slice(4));
		return header.exhausted || header.hasScope ? invalid : { fileScope, scanText: normalized, lineOffset: 0 };
	}
	try {
		const { frontmatter } = parseFrontmatter(normalized);
		if (isRec(frontmatter) && ("paths" in frontmatter || "globs" in frontmatter)) {
			const fmScope = parseScopeList("paths" in frontmatter ? frontmatter.paths : frontmatter.globs);
			if (!fmScope) return invalid;
			fileScope = fmScope;
		}
	} catch {
		return invalid;
	}
	return afterEnd === -1
		? { fileScope, scanText: "", lineOffset: 0 }
		: {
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
		const list = s.complete ? origByKey.get(s.path) : undefined;
		const idx =
			list?.findIndex((o) => o.len === s.lines.length && o.last === (s.lines[s.lines.length - 1] ?? "")) ?? -1;
		if (idx === -1) return false;
		list!.splice(idx, 1);
		return true;
	});
}
const artifactPath = (r: Record<string, unknown>) =>
	typeof r.path === "string" ? r.path : typeof r.uri === "string" ? r.uri : undefined;
const allStr = (v: unknown, ok: (s: string) => boolean) =>
	Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && ok(x));
const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const nonEmpty = (v: unknown): boolean => (Array.isArray(v) ? v.length > 0 : isRec(v) && Object.keys(v).length > 0);
const filterScopedRecords = (
	list: unknown,
	inScope: (p: string) => boolean,
	inScopeIds: ReadonlySet<string>,
): unknown[] | undefined => {
	if (!Array.isArray(list)) return undefined;
	const kept = list.filter(
		(e) =>
			isRec(e) &&
			("path" in e || "paths" in e || "artifactIds" in e) &&
			(!("path" in e) || (typeof e.path === "string" && inScope(e.path))) &&
			(!("paths" in e) || allStr(e.paths, inScope)) &&
			(!("artifactIds" in e) || allStr(e.artifactIds, (id) => inScopeIds.has(id))),
	);
	return kept.length ? kept : undefined;
};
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
	if (canonicalizeScope(scope)[0] === "**/*")
		return deletedScoped.length
			? {
					value: isRec(change)
						? { ...change, deletedFiles: deletedScoped }
						: { patch: change, deletedFiles: deletedScoped },
				}
			: { value: change };
	const out: Record<string, unknown> = { scope, changedFiles: scopedFiles };
	if (deletedScoped.length) out.deletedFiles = deletedScoped;
	const unpart = { value: undefined, unpartitionable: true };
	const rel = (p: string) => toProjectRelativePath(p, cwd);
	const inScope = (p: string) => matchesFileScope(scope, rel(p));
	const hasAllScoped = (c: ReadonlySet<string>) => scopedFiles.every((f) => c.has(f));
	const filterMap = (obj: unknown) =>
		Object.fromEntries(
			Object.entries(obj as Record<string, unknown>).filter(([k, v]) => inScope(k) && typeof v === "string"),
		) as Record<string, string>;
	const filterContentEntries = (list: unknown) =>
		Array.isArray(list)
			? list.filter((e) => typeof e?.path === "string" && typeof e?.content === "string" && inScope(e.path))
			: undefined;
	const scopedContents = ctx?.fileContents ? filterMap(ctx.fileContents) : undefined;
	const applyContents = (created: boolean, contents = scopedContents!, trunc = false) => {
		Object.assign(out, boundedChange(undefined, contents, created));
		if (trunc || ctx?.truncatedFiles?.some(inScope)) out.truncated = true;
	};
	const parseDiff = (raw: string) =>
		raw === ctx?.diffContent && ctx?.parsedDiff ? ctx.parsedDiff : splitUnifiedDiffSections(raw, cwd);
	const missingScoped = ctx?.missingFiles ? scopedFiles.filter((f) => ctx.missingFiles!.has(f)) : [];
	const coverDiff = (covered: Set<string>, secs?: readonly DiffSection[], orig = secs) => {
		if (!secs?.length || secs.some((s) => s.invalid)) return;
		if (secs.some((s) => s.path)) {
			const [oc, dc] = [new Map<string, number>(), new Map<string, number>()];
			for (const s of orig ?? secs) if (s.path) oc.set(s.path, (oc.get(s.path) ?? 0) + 1);
			for (const s of secs) if (s.path && s.complete) dc.set(s.path, (dc.get(s.path) ?? 0) + 1);
			for (const [p, n] of dc) if (n > 0 && n === oc.get(p)) covered.add(p);
		} else if (allFiles.length === 1 && secs.every((s) => s.complete) && (!orig || secs.length === orig.length))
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
	const fallback = (markTrunc = false) => {
		if (missingScoped.length) return unpart;
		const cov = new Set<string>(deletedScoped);
		if (nonEmpty(scopedContents)) {
			for (const k of Object.keys(scopedContents!)) cov.add(rel(k));
			applyContents(ctx?.toolName === "write", scopedContents!, markTrunc);
		}
		return (nonEmpty(scopedContents) || deletedScoped.length > 0) && hasAllScoped(cov) ? { value: out } : unpart;
	};
	if (typeof change === "string") {
		const secs = parseDiff(ctx?.diffContent ?? change);
		const patch = filterDiffForScope(secs, scope, allFiles);
		if (patch === undefined) return fallback();
		const bp = boundedChange(patch, {}, false);
		const delSecs = bp.truncated ? deliveredCompleteSections(secs, bp.patch ?? "", cwd) : secs;
		const cov = new Set<string>(deletedScoped);
		coverDiff(cov, delSecs, secs);
		if (bp.truncated && !hasAllScoped(cov)) return fallback(true);
		return missingBlocked(delSecs) || !hasAllScoped(cov) ? unpart : { value: { ...out, ...bp } };
	}
	if (!isRec(change)) return fallback();
	const recEntries = Object.entries(change);
	const allRel = new Set(allFiles.map(rel));
	if (
		recEntries.length &&
		recEntries.every(([, v]) => typeof v === "string") &&
		recEntries.some(([k]) => allRel.has(rel(k)))
	) {
		if (missingScoped.length) return unpart;
		const sm = filterMap(change);
		const cov = new Set<string>([...deletedScoped, ...Object.keys(sm).map(rel)]);
		if ((!nonEmpty(sm) && !deletedScoped.length) || !hasAllScoped(cov)) return unpart;
		if (nonEmpty(sm)) applyContents(ctx?.toolName === "write", sm);
		return { value: out };
	}
	for (const k of PROOF_FIELDS) if (k in change && change[k] !== undefined) out[k] = change[k];
	const [inScopeIds, inScopeIdPaths] = [new Set<string>(), new Map<string, string>()];
	if (Array.isArray(change.artifacts))
		out.artifacts = change.artifacts.filter((a) => {
			if (!isRec(a)) return false;
			const [id, p] = [typeof a.artifactId === "string" ? a.artifactId : a.id, artifactPath(a)];
			const ok = a.unresolved !== true && p !== undefined && inScope(p);
			if (ok && typeof id === "string") {
				inScopeIds.add(id);
				inScopeIdPaths.set(id, rel(p));
			}
			return ok;
		});
	const keptAcc = filterScopedRecords(change.acceptanceEvidence, inScope, inScopeIds);
	if (keptAcc) out.acceptanceEvidence = keptAcc;
	if (Array.isArray(change.verificationMatrix)) {
		const kept = filterScopedRecords(change.verificationMatrix, inScope, inScopeIds);
		if (kept) out.verificationMatrix = kept;
	} else if (isRec(change.verificationMatrix)) {
		const ids = new Set(
			keptAcc?.map((e) => (e as Record<string, unknown>).evidenceId).filter((v) => typeof v === "string"),
		);
		const entries = Object.entries(change.verificationMatrix).filter(([id]) => ids.has(id));
		if (entries.length) out.verificationMatrix = Object.fromEntries(entries);
	}
	if (isRec(change.deliveryCandidate))
		out.deliveryCandidate = Object.fromEntries(
			Object.entries(change.deliveryCandidate).map(([k, v]) => [
				k,
				k === "ownedPaths" && Array.isArray(v)
					? v.filter((p) => typeof p === "string" && inScope(p))
					: k === "ownedDigests" && Array.isArray(v)
						? v.filter((e) => typeof e?.path === "string" && inScope(e.path))
						: v,
			]),
		);
	const [hasAfter, hasCreated, hasPatch] = [
		Array.isArray(change.filesAfterChange),
		Array.isArray(change.createdFiles),
		typeof change.patch === "string",
	];
	let patchSecs: readonly DiffSection[] | undefined,
		delSecs: readonly DiffSection[] | undefined,
		patchClipped = false;
	if (hasPatch || (ctx?.diffContent !== undefined && !hasAfter && !hasCreated)) {
		patchSecs = parseDiff(ctx?.diffContent ?? (change.patch as string));
		const patch = filterDiffForScope(patchSecs, scope, allFiles);
		if (patch !== undefined) {
			const bp = boundedChange(patch, {}, false);
			Object.assign(out, bp);
			patchClipped = bp.truncated;
			delSecs = bp.truncated ? deliveredCompleteSections(patchSecs, bp.patch ?? "", cwd) : patchSecs;
		}
	} else if (hasAfter || hasCreated) {
		if (nonEmpty(scopedContents)) applyContents(hasCreated || ctx?.toolName === "write");
		else {
			if (hasAfter) out.filesAfterChange = filterContentEntries(change.filesAfterChange);
			if (hasCreated) out.createdFiles = filterContentEntries(change.createdFiles);
		}
	}
	if (isRec(change.fileContents)) {
		const filtered = filterMap(change.fileContents);
		if (nonEmpty(filtered)) out.fileContents = filtered;
	}
	if (Array.isArray(change.paths)) out.paths = change.paths.filter((p) => typeof p === "string" && inScope(p));
	if (
		!nonEmpty(out.filesAfterChange) &&
		!nonEmpty(out.createdFiles) &&
		typeof out.patch !== "string" &&
		nonEmpty(scopedContents)
	)
		applyContents(ctx?.toolName === "write");
	const markCov = (list: unknown, cov: Set<string>) => {
		if (!Array.isArray(list)) return;
		for (const e of list) {
			if (!e || typeof e !== "object") continue;
			const { path, paths, artifactIds } = e as Record<string, unknown>;
			if (typeof path === "string") cov.add(rel(path));
			if (Array.isArray(paths)) for (const p of paths) if (typeof p === "string") cov.add(rel(p));
			if (Array.isArray(artifactIds))
				for (const id of artifactIds)
					if (typeof id === "string" && inScopeIdPaths.has(id)) cov.add(inScopeIdPaths.get(id)!);
		}
	};
	const cov = new Set<string>(deletedScoped);
	for (const k of ["filesAfterChange", "createdFiles", "acceptanceEvidence", "verificationMatrix"] as const)
		markCov(out[k], cov);
	if (isRec(out.fileContents)) for (const k of Object.keys(out.fileContents)) cov.add(rel(k));
	if (typeof out.patch === "string") coverDiff(cov, delSecs, patchSecs);
	if (
		patchClipped &&
		!hasAllScoped(cov) &&
		nonEmpty(scopedContents) &&
		!missingScoped.length &&
		hasAllScoped(new Set([...deletedScoped, ...Object.keys(scopedContents!).map(rel)]))
	) {
		delete out.patch;
		applyContents(ctx?.toolName === "write", scopedContents!, true);
		markCov(out.filesAfterChange, cov);
		markCov(out.createdFiles, cov);
	}
	const hasContent = nonEmpty(out.filesAfterChange) || nonEmpty(out.createdFiles) || nonEmpty(out.fileContents);
	if (change.truncated === true || (hasContent && ctx?.truncatedFiles?.some(inScope))) out.truncated = true;
	else if (out.truncated === undefined && typeof change.truncated === "boolean") out.truncated = change.truncated;
	if (missingBlocked(typeof out.patch === "string" ? delSecs : undefined)) return unpart;
	return hasAllScoped(cov) && (typeof out.patch === "string" || CONCRETE_EVIDENCE_KEYS.some((k) => nonEmpty(out[k])))
		? { value: out }
		: unpart;
}
