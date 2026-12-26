import { isAbsolute, posix, relative, resolve } from "node:path";
import { minimatch } from "minimatch";
import { readNoul } from "../../kernel/decision/noul.ts";
import { normalizeSlashes, pathContains } from "../../kernel/utils/paths.ts";
import { sha256Hex, sha256Json } from "../../kernel/utils/sha256.ts";
import { parseFrontmatter } from "../../utils/frontmatter.ts";
import { hasCredentialLiteral } from "../security/secret-text.ts";
import {
	noteDecisionTrace,
	type SemanticDecisionTrace,
	type SemanticTraceJudgment,
} from "../system-one/semantic-evaluation-ledger.ts";
import { SYSTEM_ONE_NO_ENGINE_CAUSE } from "../system-one/semantic-plane-health.ts";
import {
	type CompletionRuleInput,
	isBlockingViolation,
	type MutationRuleInput,
	type RuleConsequence,
	type RuleDoubt,
	type RulePhase,
	type RuleRepairWork,
	type RuleValidationResult,
	type RuleViolation,
	type SemanticRule,
	type TaskPostflightRuleInput,
} from "./types.ts";

export interface ProjectRuleEngine {
	getDecisionEngine(): DecisionEngine | undefined;
	isSystemOneConfigured(): boolean;
}
export interface DecisionEngineProgram {
	readonly schema_version: "2.0";
	readonly program_id: string;
	readonly description: string;
	readonly decisions: readonly unknown[];
}
export interface DecisionEngine {
	evaluate(
		program: DecisionEngineProgram,
		state?: Record<string, unknown>,
		options?: { consequence?: string; signal?: AbortSignal },
	): Promise<{
		answers?: Record<string, unknown>;
		evaluationId?: string;
		judgments?: readonly SemanticTraceJudgment[];
	}>;
	noteTrace?(evaluationId: string, trace: SemanticDecisionTrace): void;
}
export const PROJECT_RULE_PROGRAM_ID = "rule_program_v2";
const MAX_RULE_CHANGE_CHARS = 24 * 1024;
// Marker: `<!-- system-one: phase=mutation consequence=high scope=src/**/*.ts -->`.
const SEMANTIC_RULE_MARKER = /<!--\s*system-one:?([^>]*?)-->/i;
const INLINE_SCOPE_RE = /\bscope\s*=\s*([^\s>]*)/i;
const GLOB_CHAR_RE = /[*?[{]/;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const RULE_PHASES: readonly RulePhase[] = ["mutation", "task_postflight", "completion"];
const RULE_CONSEQUENCES: readonly RuleConsequence[] = ["low", "medium", "high", "critical"];
const DETERMINISTIC_KEYWORDS = ["inline import", "hardcode key"];
const PROOF_FIELDS = [
	"objectiveId",
	"evidenceRevision",
	"sourceRevision",
	"acceptanceCriteria",
	"limitations",
	"ownerCorrection",
] as const;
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
	"return throw case typeof void in of instanceof new delete await yield else do".split(" "),
);
const METHOD_MODIFIER_WORDS = new Set(
	"static get set public private protected abstract override declare async function".split(" "),
);
function skipQuoted(s: string, i: number, q: string): number {
	while (++i < s.length && s[i] !== q) if (s[i] === "\\") i++;
	return i + 1;
}
function skipRegexLiteral(s: string, i: number): number {
	for (let inClass = false; ++i < s.length; ) {
		const rc = s[i]!;
		if (rc === "\\") i++;
		else if (rc === "\n" || rc === "\r") return i;
		else if (rc === "[") inClass = true;
		else if (rc === "]") inClass = false;
		else if (rc === "/" && !inClass) {
			while (++i < s.length && /[a-z]/i.test(s[i]!)) {}
			return i;
		}
	}
	return i;
}
function skipBalancedParens(s: string, open: number): number {
	for (let i = open + 1, depth = 1; i < s.length; ) {
		i = skipWsAndComments(s, i);
		if (i >= s.length) break;
		const c = s[i]!;
		if (c === "'" || c === '"' || c === "`") i = skipQuoted(s, i, c);
		else if (c === "(") {
			depth++;
			i++;
		} else if (c === ")") {
			if (--depth === 0) return i;
			i++;
		} else i++;
	}
	return -1;
}
function hasDynamicImportCall(src: string): boolean {
	if (!src.includes("import")) return false;
	const tpl: number[] = [],
		condParens: boolean[] = [];
	let regexAllowed = true,
		prevWord = "",
		prevPunct = "";
	for (let i = 0, inTpl = false, prevDot = false; i < src.length; ) {
		if (inTpl) {
			const c = src[i]!;
			prevDot = false;
			if (c === "\\") i += 2;
			else if (c === "`") {
				inTpl = false;
				regexAllowed = false;
				prevWord = "";
				i++;
			} else if (c === "$" && src[i + 1] === "{") {
				tpl.push(0);
				inTpl = false;
				regexAllowed = true;
				prevWord = "";
				prevPunct = "{";
				i += 2;
			} else i++;
			continue;
		}
		i = skipWsAndComments(src, i);
		if (i >= src.length) break;
		const c = src[i]!,
			wasDot = prevDot;
		prevDot = false;
		if (c === "'" || c === '"') {
			i = skipQuoted(src, i, c);
			regexAllowed = false;
			prevWord = "";
		} else if (c === "`") {
			inTpl = true;
			i++;
		} else if (c === "/" && regexAllowed) {
			i = skipRegexLiteral(src, i);
			regexAllowed = false;
			prevWord = "";
			prevPunct = "/";
		} else if (c === "{" && tpl.length) {
			tpl[tpl.length - 1]!++;
			regexAllowed = true;
			prevWord = "";
			prevPunct = "{";
			i++;
		} else if (c === "}" && tpl.length) {
			if (!tpl[tpl.length - 1]) {
				tpl.pop();
				inTpl = true;
			} else {
				tpl[tpl.length - 1]!--;
				regexAllowed = true;
				prevPunct = "}";
			}
			prevWord = "";
			i++;
		} else if (c === "(") {
			condParens.push(COND_WORDS.has(prevWord));
			regexAllowed = true;
			prevWord = "";
			prevPunct = "(";
			i++;
		} else if (c === ")") {
			regexAllowed = condParens.pop() ?? false;
			prevWord = "";
			prevPunct = ")";
			i++;
		} else if (/[a-zA-Z_$]/.test(c)) {
			let e = i + 1;
			while (e < src.length && isId(src[e]!)) e++;
			const word = src.slice(i, e);
			if (
				!wasDot &&
				word === "import" &&
				src[skipWsAndComments(src, e)] === "(" &&
				!METHOD_MODIFIER_WORDS.has(prevWord)
			) {
				const closeIdx = skipBalancedParens(src, skipWsAndComments(src, e));
				const after = closeIdx !== -1 ? src[skipWsAndComments(src, closeIdx + 1)] : undefined;
				if (after !== "{" && !(after === ":" && "{,;".includes(prevPunct))) return true;
			}
			prevWord = word;
			regexAllowed = REGEX_PREFIX_WORDS.has(word);
			i = e;
		} else {
			prevDot = c === ".";
			if ("=,;:!&|?{}~+-*%^".includes(c)) regexAllowed = true;
			else if (/\d/.test(c)) regexAllowed = false;
			prevWord = "";
			prevPunct = c;
			i++;
		}
	}
	return false;
}
const PEM_BEGIN_RE = /-----BEGIN ([A-Z ]*PRIVATE KEY)-----/g;
function hasHardcodedCredentialLiteral(src: string): boolean {
	PEM_BEGIN_RE.lastIndex = 0;
	const pemNextEnd = new Map<string, number>();
	for (let m = PEM_BEGIN_RE.exec(src); m; m = PEM_BEGIN_RE.exec(src)) {
		const tag = m[1]!;
		const start = Math.max(m.index + m[0].length, pemNextEnd.get(tag) ?? 0);
		const end = src.indexOf(`-----END ${tag}-----`, start);
		if (end === -1) {
			pemNextEnd.set(tag, src.length);
			continue;
		}
		pemNextEnd.set(tag, end + 1);
		if (src.slice(m.index + m[0].length, end).trim()) return true;
	}
	return hasCredentialLiteral(
		src
			.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, "")
			.replace(/https?:\/\/([^\s/:@]+):([^\s/@]+)@/gi, (m, user: string, pass: string) =>
				pass.includes("${") ? `${user} ${pass}` : m,
			),
	);
}
type BuiltinCheck = readonly [string, (f: string, c: string) => boolean, string, string];
const BUILTIN_FILE_CHECKS: readonly BuiltinCheck[] = [
	[
		"inline import",
		(_f, c) => hasDynamicImportCall(c),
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
function markerField<T extends string>(fields: string, name: string, allowed: readonly T[]): T | undefined {
	const value = new RegExp(`\\b${name}\\s*=\\s*([a-z_]+)`, "i").exec(fields)?.[1]?.toLowerCase();
	return allowed.find((candidate) => candidate === value);
}
function splitScopeGlobs(raw: string): string[] | undefined {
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
function parseScopeList(raw: unknown): string[] | undefined {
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
const normalizeScopePattern = (raw: string): string =>
	normalizeSlashes(raw.trim())
		.replace(/^(?:\.\/)+/, "")
		.replace(/\/+$/, "") || ".";
const isAllScope = (s: readonly string[] | undefined) =>
	!s?.length || s.some((x) => ["*", "**/*"].includes(normalizeScopePattern(x)));
const canonicalizeScope = (s: readonly string[] | undefined) =>
	isAllScope(s) ? ["**/*"] : [...new Set(s!.map(normalizeScopePattern))].sort();
function mergeScopes(a: readonly string[] | undefined, b: readonly string[] | undefined): string[] {
	const ca = canonicalizeScope(a),
		cb = canonicalizeScope(b);
	return ca[0] === "**/*" || cb[0] === "**/*" ? ["**/*"] : [...new Set([...ca, ...cb])].sort();
}
function toProjectRelativePath(filePath: string, cwd?: string): string {
	const norm = normalizeSlashes(filePath);
	if (!cwd) return isAbsolute(norm) ? norm : posix.normalize(norm);
	const absCwd = resolve(cwd),
		absFile = resolve(absCwd, filePath);
	return pathContains(absCwd, absFile)
		? normalizeSlashes(relative(absCwd, absFile)) || "."
		: isAbsolute(norm)
			? norm
			: posix.normalize(norm);
}
type DiffSection = {
	path: string;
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
function splitUnifiedDiffSections(diff: string, cwd?: string): DiffSection[] {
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
		cur && sections.push({ ...cur, complete: !cur.invalid && cur.hasHunk && cur.remOld === 0 && cur.remNew === 0 });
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
			} else {
				cur.invalid = true;
			}
			continue;
		}
		if (line.startsWith("diff --git ")) {
			flush();
			const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
			cur = mk(m ? toProjectRelativePath(m[2]!, cwd) : "", true, [line]);
		} else if (!cur?.isGit && line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
			flush();
			cur = mk("", false, [line], true);
		} else if (line.startsWith("+++ ") && !cur?.hasHunk && !cur?.sawNewHeader && (cur?.isGit || cur?.sawOldHeader)) {
			const raw = line.slice(4).split("\t")[0]!.trim();
			const parsed = cur.isGit ? raw.replace(/^b\//, "") : raw;
			if (parsed !== "/dev/null") cur.path = toProjectRelativePath(parsed, cwd);
			cur.sawOldHeader = false;
			cur.sawNewHeader = true;
			cur.lines.push(line);
		} else {
			const h = HUNK_HEADER_RE.exec(line);
			if (h) {
				if (!cur) cur = mk("", false, []);
				cur.hasHunk = true;
				cur.remOld = h[2] === undefined ? 1 : Number(h[2]);
				cur.remNew = h[4] === undefined ? 1 : Number(h[4]);
				cur.lines.push(line);
			} else if (cur) {
				if (line === "" && i === lines.length - 1) continue;
				cur.lines.push(line);
				if (cur.hasHunk && line.startsWith("\\")) continue;
				if (cur.isGit && !cur.hasHunk && !cur.sawOldHeader && !cur.sawNewHeader && line.startsWith("--- ")) {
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
function addedLinesForFile(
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
const filterDiffForScope = (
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
function splitRuleFrontmatter(text: string): {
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
		for (const line of normalized.slice(4).split("\n")) {
			if (/^\s*["']?(?:paths|globs)["']?\s*:/i.test(line)) return invalid;
			if (!line.trim() || /^\s*#/.test(line) || /^\s+/.test(line)) continue;
			if (/^-\s+/.test(line)) {
				if (expectSeq) continue;
				break;
			}
			if (/^\*\s+/.test(line)) break;
			if (/^[A-Za-z0-9_"'./-]+\s*:/.test(line)) {
				expectSeq = /:\s*(?:#.*)?$/.test(line);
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
function matchesFileScope(scope: readonly string[] | undefined, normFile: string): boolean {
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
const matchesScope = ({ scope }: SemanticRule, files: readonly string[]) =>
	isAllScope(scope) || files.some((f) => matchesFileScope(scope, f));
type ScopeEvidenceCtx = {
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
		if (typeof item.path === "string") {
			if (inScope(item.path)) kept.push(item);
		} else if (Array.isArray(item.paths)) {
			const paths = item.paths.filter((p): p is string => typeof p === "string");
			if (paths.length > 0 && paths.length === item.paths.length && paths.every(inScope)) kept.push(item);
		} else if (Array.isArray(item.artifactIds)) {
			const ids = item.artifactIds.filter((id): id is string => typeof id === "string");
			if (ids.length > 0 && ids.length === item.artifactIds.length && ids.every((id) => inScopeIds.has(id)))
				kept.push(item);
		}
	}
	return kept.length ? kept : undefined;
};
const nonEmpty = (v: unknown): boolean =>
	Array.isArray(v) ? v.length > 0 : !!v && typeof v === "object" && Object.keys(v).length > 0;
function scopeChangeEvidence(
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
		const covered = new Set<string>();
		coverDiff(covered, secs);
		return missingBlocked(secs) || !hasAllScoped(covered)
			? unpart
			: { value: { ...out, ...boundedChange(patch, {}, false) } };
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
			const ok = p !== undefined && inScope(p);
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
	if (hasPatch || (ctx?.diffContent !== undefined && !hasAfter && !hasCreated)) {
		patchSecs = parseDiff(ctx?.diffContent ?? (rec.patch as string));
		const patch = filterDiffForScope(patchSecs, scope, allFiles);
		if (patch !== undefined) Object.assign(out, boundedChange(patch, {}, false));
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
	const hasFileContent = nonEmpty(out.filesAfterChange) || nonEmpty(out.createdFiles) || nonEmpty(out.fileContents);
	if (hasFileContent && ctx?.truncatedFiles?.some(inScope)) out.truncated = true;
	if (out.truncated === undefined && typeof rec.truncated === "boolean") out.truncated = rec.truncated;
	if (missingBlocked(typeof out.patch === "string" ? patchSecs : undefined)) return unpart;
	const markCovered = (list: unknown, covered: Set<string>) => {
		if (!Array.isArray(list)) return;
		for (const e of list) {
			if (!e || typeof e !== "object") continue;
			const item = e as Record<string, unknown>;
			if (typeof item.path === "string") covered.add(rel(item.path));
			else if (Array.isArray(item.paths))
				for (const p of item.paths)
					if (typeof p === "string") covered.add(rel(p));
					else if (Array.isArray(item.artifactIds))
						for (const id of item.artifactIds) {
							const ap = typeof id === "string" ? inScopeIdPaths.get(id) : undefined;
							if (ap) covered.add(ap);
						}
		}
	};
	const covered = new Set<string>();
	markCovered(out.filesAfterChange, covered);
	markCovered(out.createdFiles, covered);
	if (out.fileContents && typeof out.fileContents === "object")
		for (const k of Object.keys(out.fileContents as Record<string, unknown>)) covered.add(rel(k));
	if (typeof out.patch === "string") coverDiff(covered, patchSecs);
	markCovered(out.acceptanceEvidence, covered);
	if (Array.isArray(out.verificationMatrix)) markCovered(out.verificationMatrix, covered);
	const hasConcrete =
		typeof out.patch === "string" ||
		["filesAfterChange", "createdFiles", "fileContents", "acceptanceEvidence", "verificationMatrix"].some((k) =>
			nonEmpty(out[k]),
		);
	return hasConcrete && hasAllScoped(covered) ? { value: out } : unpart;
}
/** Compiles SemanticRule entries from Markdown source text (e.g. AGENTS.md, .pi/rules/*.md). FR-041, FR-042. */
export function compileRulesFromText(text: string, sourcePath: string): SemanticRule[] {
	const digest = sha256Hex(text);
	const { fileScope, scanText, lineOffset, invalidScope } = splitRuleFrontmatter(text);
	if (invalidScope) return [];
	const lines = scanText.split("\n"),
		rules: SemanticRule[] = [];
	let currentPhase: RulePhase = "mutation";
	for (let i = 0; i < lines.length; i++) {
		const marker = SEMANTIC_RULE_MARKER.exec(lines[i]!);
		const line = lines[i]!.replace(SEMANTIC_RULE_MARKER, "").trim();
		if (!line) continue;
		const lineLower = line.toLowerCase();
		if (lineLower.includes("postflight")) currentPhase = "task_postflight";
		else if (lineLower.includes("completion") || lineLower.includes("release")) currentPhase = "completion";
		else if (lineLower.includes("mutation") || lineLower.includes("code quality")) currentPhase = "mutation";
		const ruleMatch = line.match(/^[-*]\s+(.+)$/);
		if (!ruleMatch) continue;
		const ruleText = ruleMatch[1]!.trim(),
			lower = ruleText.toLowerCase();
		const slug = lower
			.replace(/[^a-z0-9]+/g, "-")
			.slice(0, 40)
			.replace(/^-|-$/g, "");
		const isDet = DETERMINISTIC_KEYWORDS.some((kw) => lower.includes(kw));
		const rawInlineScope = marker ? INLINE_SCOPE_RE.exec(marker[1] ?? "")?.[1] : undefined;
		const inlineScope = rawInlineScope === undefined ? [] : splitScopeGlobs(rawInlineScope);
		if (inlineScope === undefined) continue;
		rules.push({
			schema_version: "1.0",
			rule_id: `rule-${slug || sha256Hex(ruleText).slice(0, 16)}`,
			source: { path: sourcePath, line: lineOffset + i + 1, digest },
			text: ruleText,
			scope: inlineScope.length ? inlineScope : fileScope,
			phase: marker ? (markerField(marker[1] ?? "", "phase", RULE_PHASES) ?? "mutation") : currentPhase,
			consequence: marker
				? (markerField(marker[1] ?? "", "consequence", RULE_CONSEQUENCES) ?? "medium")
				: lower.includes("never") || lower.includes("mandatory")
					? "critical"
					: "medium",
			owner: marker ? "semantic" : isDet ? "deterministic" : "guidance",
			enabled: true,
		});
	}
	return rules;
}
const maxConsequence = (rules: readonly SemanticRule[]): RuleConsequence =>
	(["critical", "high", "medium"] as const).find((c) => rules.some((r) => r.consequence === c)) ?? "low";
const semanticRuleProgram = (rules: readonly SemanticRule[], phase: RulePhase): DecisionEngineProgram => ({
	schema_version: "2.0",
	program_id: PROJECT_RULE_PROGRAM_ID,
	description: `Whether the ${phase} change violates each judged project rule.`,
	decisions: rules.map((rule, index) => ({
		id: `violate::${rule.rule_id}`,
		kind: "boolean",
		type: "noul",
		instruction: `Does \`change\` violate the project rule in \`rules[${index}].text\`?`,
		criteria: {
			true: "Something the change does is forbidden by the rule, or the change leaves out something the rule requires of it.",
			false: "Nothing in the change goes against the rule, or the rule does not apply to what the change does.",
		},
	})),
});
function readSemanticRules(
	rules: readonly SemanticRule[],
	phase: RulePhase,
	answers: Record<string, unknown> | undefined,
) {
	const findings: RuleViolation[] = [],
		doubts: RuleDoubt[] = [];
	for (const rule of rules) {
		const reading = readNoul(answers?.[`violate::${rule.rule_id}`], "required_false", "gating");
		if (reading === "hard_pass" || reading === "soft_pass") continue;
		if (reading === "ambiguous" || reading === "unasked")
			doubts.push({ ruleId: rule.rule_id, text: rule.text, cause: "undecided" });
		else
			findings.push({
				ruleId: rule.rule_id,
				phase,
				consequence: rule.consequence,
				explanation: `Verify project rule finding ${rule.rule_id}: ${rule.text}`,
				suggestedFix: `Reproduce the finding, revise confirmed failures, and recheck compliance with: ${rule.text}`,
			});
	}
	return { findings, doubts };
}
const doubtObligation = (d: RuleDoubt, phase: RulePhase, consequence: RuleConsequence): RuleViolation => ({
	ruleId: d.ruleId,
	phase,
	consequence,
	explanation: `Verify project rule ${d.ruleId}, which System One ${d.cause === "unavailable" ? "could not judge" : "did not settle"}: ${d.text}`,
	suggestedFix: `Check the change against the rule, revise what does not comply, and recheck: ${d.text}`,
});
/** Evaluates repository rules across mutation, task_postflight, and completion phases (FR-040..FR-050). */
export class SemanticProjectRuleController {
	readonly rules: readonly SemanticRule[];
	private readonly engine: ProjectRuleEngine;
	constructor(rules: readonly SemanticRule[], engine: ProjectRuleEngine) {
		this.engine = engine;
		const unique = new Map<string, SemanticRule>();
		for (const rule of rules) {
			const prior = unique.get(rule.rule_id),
				key = [rule.text, rule.phase, rule.owner, rule.consequence] as const;
			const differs =
				prior &&
				(prior.text !== key[0] || prior.phase !== key[1] || prior.owner !== key[2] || prior.consequence !== key[3]);
			const id = differs ? `${rule.rule_id}:${sha256Json(key).slice(0, 16)}` : rule.rule_id;
			const existing = unique.get(id);
			const scope = existing ? mergeScopes(existing.scope, rule.scope) : canonicalizeScope(rule.scope);
			const base =
				existing && canonicalizeScope(existing.scope)[0] !== "**/*" && canonicalizeScope(rule.scope)[0] === "**/*"
					? rule
					: (existing ?? rule);
			unique.set(id, { ...base, rule_id: id, scope });
		}
		this.rules = Object.freeze([...unique.values()]);
	}

	async validate(
		phase: RulePhase,
		input: MutationRuleInput &
			Pick<TaskPostflightRuleInput, "artifacts"> &
			Pick<CompletionRuleInput, "evidence" | "coverageIncomplete">,
	): Promise<RuleValidationResult> {
		input.signal?.throwIfAborted();
		const normRel = (f: string) => toProjectRelativePath(f, input.cwd);
		const normChanged = input.changedFiles.map(normRel);
		const coverageIncomplete = input.coverageIncomplete === true;
		const applicable = this.rules.filter(
			(r) => r.enabled && r.phase === phase && (coverageIncomplete || matchesScope(r, normChanged)),
		);
		if (applicable.length === 0) return { passed: true, violations: [], checkedRules: 0 };
		const deterministic = applicable.filter((r) => r.owner === "deterministic");
		const semantic = applicable.filter((r) => r.owner === "semantic");
		const evaluatedCount = deterministic.length + semantic.length;
		const violations: RuleViolation[] = [],
			detDoubts: RuleDoubt[] = [];
		const fileEntries = Object.entries(input.fileContents ?? {}).map(([f, c]) => [normRel(f), c] as const);
		const fileMap = new Map(fileEntries),
			missingSet = new Set((input.missingFiles ?? []).map(normRel)),
			truncatedSet = new Set((input.truncatedFiles ?? []).map(normRel));
		const parsedDiff = input.diffContent ? splitUnifiedDiffSections(input.diffContent, input.cwd) : undefined;
		const evidence =
			input.boundedDiffEvidence ??
			input.diffContent ??
			input.evidence ??
			input.artifacts ??
			input.fileContents ??
			null;
		const push = (r: SemanticRule, targetFile: string, explanation: string, suggestedFix: string) =>
			violations.push({
				ruleId: r.rule_id,
				phase,
				consequence: r.consequence,
				targetFile,
				explanation,
				suggestedFix,
			});
		const scopeCtx: ScopeEvidenceCtx = {
			fileContents: Object.fromEntries(fileEntries),
			diffContent: input.diffContent,
			parsedDiff,
			toolName: input.toolName,
			truncatedFiles: [...truncatedSet],
			missingFiles: missingSet,
		};
		const checkFile = (
			rule: SemanticRule,
			f: string,
			test: (file: string, content: string) => boolean,
			label: string,
			fix: string,
			contextFree = false,
		): "match" | "clean" | "unavailable" => {
			const full = fileMap.get(f);
			if (full !== undefined && !missingSet.has(f) && !truncatedSet.has(f)) {
				if (test(f, full)) {
					push(rule, f, `${label} in ${f}, violating rule: ${rule.text}`, fix);
					return "match";
				}
				return "clean";
			}
			const scanned = input.scanFile?.(f, (chunk) => test(f, chunk)) ?? "unavailable";
			if (scanned === "match") {
				push(rule, f, `${label} in ${f}, violating rule: ${rule.text}`, fix);
				return "match";
			}
			if (scanned === "clean") return "clean";
			if (contextFree) {
				const added = parsedDiff ? addedLinesForFile(parsedDiff, f, normChanged) : undefined;
				if (added !== undefined && test(f, added)) {
					push(rule, f, `${label} in ${f}, violating rule: ${rule.text}`, fix);
					return "match";
				}
				if (full !== undefined && test(f, full)) {
					push(rule, f, `${label} in ${f}, violating rule: ${rule.text}`, fix);
					return "match";
				}
			}
			return "unavailable";
		};
		for (const rule of deterministic) {
			const allScope = canonicalizeScope(rule.scope)[0] === "**/*";
			const ruleChanged = normChanged.filter((f) => matchesFileScope(rule.scope, f));
			const ruleChangedSet = new Set(ruleChanged);
			const ruleFiles = fileEntries.filter(([f]) => matchesFileScope(rule.scope, f));
			const evalFiles = new Set([...ruleChanged, ...ruleFiles.map(([f]) => f)]);
			const before = violations.length;
			let sawUnavailable = false;
			if (rule.check) {
				const scopedList = (list?: readonly string[]) =>
					allScope ? list : list?.filter((f) => matchesFileScope(rule.scope, normRel(f)));
				const scopedDiff =
					input.diffContent === undefined || allScope
						? input.diffContent
						: parsedDiff
							? filterDiffForScope(parsedDiff, rule.scope, normChanged)
							: undefined;
				const scopedEv =
					input.boundedDiffEvidence === undefined || allScope
						? { value: input.boundedDiffEvidence }
						: scopeChangeEvidence(
								input.boundedDiffEvidence,
								rule.scope,
								ruleChanged,
								normChanged,
								input.cwd,
								scopeCtx,
							);
				const { objectiveId, taskId, cwd, toolName, signal } = input;
				const res = await rule.check({
					objectiveId,
					taskId,
					cwd,
					toolName,
					signal,
					missingFiles: scopedList(input.missingFiles),
					truncatedFiles: scopedList(input.truncatedFiles),
					changedFiles: ruleChanged,
					fileContents: Object.fromEntries(ruleFiles),
					diffContent: scopedDiff,
					boundedDiffEvidence: (scopedEv.unpartitionable
						? { scope: rule.scope, changedFiles: ruleChanged }
						: scopedEv.value) as MutationRuleInput["boundedDiffEvidence"],
				});
				input.signal?.throwIfAborted();
				if (res) violations.push(res);
			} else if (rule.deterministic_check?.pattern) {
				const { pattern } = rule.deterministic_check,
					regex = new RegExp(pattern),
					test = (_f: string, c: string) => regex.test(c),
					label = `Forbidden pattern '${pattern}' matched`,
					fix = "Remove or replace forbidden pattern";
				if (allScope && ruleChanged.length === 0 && input.diffContent && regex.test(input.diffContent)) {
					push(rule, "unknown", `${label}, violating rule: ${rule.text}`, fix);
				}
				for (const f of evalFiles) {
					if (checkFile(rule, f, test, label, fix) === "unavailable" && ruleChangedSet.has(f)) {
						sawUnavailable = true;
					}
				}
			} else {
				const textLower = rule.text.toLowerCase();
				const matched = BUILTIN_FILE_CHECKS.filter(([kw]) => textLower.includes(kw));
				for (const [kw, test, label, fix] of matched) {
					for (const f of evalFiles) {
						if (
							checkFile(rule, f, test, label, fix, kw === "hardcode key") === "unavailable" &&
							ruleChangedSet.has(f)
						) {
							sawUnavailable = true;
						}
					}
				}
			}
			if ((sawUnavailable || coverageIncomplete) && violations.length === before) {
				detDoubts.push({ ruleId: rule.rule_id, text: rule.text, cause: "unavailable" });
			}
		}
		if (violations.some(isBlockingViolation)) {
			const idx = violations.findIndex(isBlockingViolation);
			if (idx > 0) violations.unshift(...violations.splice(idx, 1));
			return this.toValidationResult(violations, deterministic.length, input.objectiveId, input.taskId);
		}
		const judged =
			semantic.length > 0
				? coverageIncomplete
					? {
							findings: [] as RuleViolation[],
							doubts: semantic.map((r) => ({ ruleId: r.rule_id, text: r.text, cause: "unavailable" as const })),
							unavailable: "observed mutation coverage is incomplete",
						}
					: await this.judgeSemanticRules(
							semantic,
							phase,
							normChanged,
							evidence,
							input.signal,
							input.cwd,
							scopeCtx,
						)
				: { findings: [], doubts: [] as RuleDoubt[], unavailable: undefined };
		const cOf = new Map(applicable.map((r) => [r.rule_id, r.consequence]));
		const allDoubts = [...detDoubts, ...judged.doubts];
		const obligations =
			phase === "mutation" ? [] : allDoubts.map((d) => doubtObligation(d, phase, cOf.get(d.ruleId) ?? "medium"));
		const allViolations = [...violations, ...judged.findings, ...obligations];
		const bIdx = allViolations.findIndex(isBlockingViolation);
		if (bIdx > 0) allViolations.unshift(...allViolations.splice(bIdx, 1));
		if (allViolations.length === 0) {
			if (allDoubts.length === 0) return this.toValidationResult([], evaluatedCount);
			const summaryEvent = judged.unavailable
				? `Project rule diagnostic: System One could not judge ${semantic.length} project rule(s): ${judged.unavailable}`
				: undefined;
			return {
				passed: true,
				violations: [],
				checkedRules: evaluatedCount,
				doubts: allDoubts,
				...(summaryEvent && { advisory: true, summaryEvent }),
			};
		}
		const mode = judged.findings.length > 0 || obligations.length > 0 ? "verification" : "deterministic";
		const res = this.toValidationResult(allViolations, evaluatedCount, input.objectiveId, input.taskId, mode);
		return allDoubts.length > 0 ? { ...res, doubts: allDoubts } : res;
	}
	private async judgeSemanticRules(
		rules: readonly SemanticRule[],
		phase: RulePhase,
		changedFiles: readonly string[],
		change: unknown,
		signal: AbortSignal | undefined,
		cwd?: string,
		scopeCtx?: ScopeEvidenceCtx,
	): Promise<{ findings: RuleViolation[]; doubts: RuleDoubt[]; unavailable?: string }> {
		const unjudged = (group: readonly SemanticRule[], reason: string) => ({
			findings: [],
			doubts: group.map((r) => ({ ruleId: r.rule_id, text: r.text, cause: "unavailable" as const })),
			unavailable: reason.slice(0, 500),
		});
		const engine = this.engine.getDecisionEngine();
		if (!engine)
			return unjudged(
				rules,
				this.engine.isSystemOneConfigured()
					? SYSTEM_ONE_NO_ENGINE_CAUSE
					: "no System One engine is configured for this session",
			);
		const groups = new Map<string, SemanticRule[]>();
		for (const r of rules) {
			const k = JSON.stringify(canonicalizeScope(r.scope));
			groups.set(k, [...(groups.get(k) ?? []), r]);
		}
		const findings: RuleViolation[] = [],
			doubts: RuleDoubt[] = [],
			errors: string[] = [];
		for (const group of groups.values()) {
			const scope = group[0]!.scope,
				scopedFiles = changedFiles.filter((f) => matchesFileScope(scope, f));
			const addFail = (reason: string) => {
				const failed = unjudged(group, reason);
				doubts.push(...failed.doubts);
				errors.push(failed.unavailable);
			};
			const scoped = scopeChangeEvidence(change, scope, scopedFiles, changedFiles, cwd, scopeCtx);
			if (scoped.unpartitionable) {
				addFail("change evidence cannot be partitioned for scoped rules");
				continue;
			}
			const state = {
				phase,
				rules: group.map((r) => ({ id: r.rule_id, text: r.text })),
				changedFiles: scopedFiles,
				change: scoped.value,
			};
			let ev: Awaited<ReturnType<DecisionEngine["evaluate"]>>;
			try {
				ev = await engine.evaluate(semanticRuleProgram(group, phase), state, {
					consequence: maxConsequence(group),
					signal,
				});
			} catch (error) {
				signal?.throwIfAborted();
				addFail(String(error instanceof Error ? error.message : error));
				continue;
			}
			signal?.throwIfAborted();
			const read = readSemanticRules(group, phase, ev.answers);
			findings.push(...read.findings);
			doubts.push(...read.doubts);
			const held = group.length - read.findings.length - read.doubts.length;
			noteDecisionTrace(engine, ev, {
				decision: `${phase}: ${read.findings.length} violated, ${read.doubts.length} undecided, ${held} held`,
				drove: [...read.findings, ...read.doubts].map((e) => `violate::${e.ruleId}`),
			});
		}
		return { findings, doubts, ...(errors.length ? { unavailable: errors.join("; ").slice(0, 500) } : {}) };
	}
	private toValidationResult(
		violations: readonly RuleViolation[],
		checkedRules: number,
		objectiveId?: string,
		taskId?: string,
		mode: "deterministic" | "verification" = "deterministic",
	): RuleValidationResult {
		if (violations.length === 0) return { passed: true, violations: [], checkedRules };
		if (mode === "verification") {
			const text = violations
				.map((v) => v.explanation)
				.join("; ")
				.slice(0, 2000);
			return {
				passed: false,
				verificationRequired: true,
				violations,
				checkedRules,
				summaryEvent: `Verify project rule findings in this lane before continuing: ${text}`,
			};
		}
		const first = violations[0]!,
			effObj = objectiveId ?? "unknown";
		const repairWork: RuleRepairWork = {
			schema_version: "1.0",
			repair_id: `repair-${first.ruleId}-${Date.now()}`,
			objective_id: effObj,
			target_objective_id: effObj,
			target_task_id: taskId ?? `${effObj}-rule-repair`,
			failed_gate_id: `rule_violation_${first.ruleId}`,
			reason: `Project rule violation: ${first.explanation}`,
			required_next_proof: "Pass rule evaluation without violations",
			recommended_work_class: "implement",
			kind: "remediate_rule_violation",
			instructions: first.suggestedFix ?? `Fix violation of rule '${first.ruleId}': ${first.explanation}`,
			required_verifications: ["project_rule_recheck"],
			suggested_expert: { role: "implementer", routing_band: "fast_code" },
			blocking: isBlockingViolation(first),
		};
		return {
			passed: false,
			violations,
			checkedRules,
			repairWork,
			summaryEvent: `Rule violation detected · ${first.ruleId} · RepairWork queued`,
		};
	}
}
