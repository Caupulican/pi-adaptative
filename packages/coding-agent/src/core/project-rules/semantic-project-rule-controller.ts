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
const TS_FILE_RE = /\.(?:ts|tsx|mts|cts)$/i;
const EXPLICIT_ANY_RE = /(?:[:=,<]\s*any\b|(?<!\|)\|\s*any\b|(?<!&)&\s*any\b|\bas\s+any\b)/;
const EXPLICIT_ANY_GLOBAL_RE = new RegExp(EXPLICIT_ANY_RE.source, "g");
const TS_LEX_RE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|(\/\/[^\n]*|\/\*[\s\S]*?\*\/)/g;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const HARDCODED_ASSIGNMENT_RE =
	/\b(?:api[_-]?key|client[_-]?secret|private[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*["']([A-Za-z0-9_/+=-]{16,})["'](?=[ \t]*(?:[;,})]|$|\r?\n(?![ \t]*(?:in\b|[?+&|]))))/gi;
const PLACEHOLDER_SECRET_RE = /example|dummy|placeholder|changeme|your_|xxxx|test/i;
const GENERATED_PROHIBITION_RE =
	/\b(?:(?:never|do not|don't|forbid|avoid)\s+(?:manually\s+|directly\s+)?(?:hand-?edit|edit|modify|touch|write|change)|no\s+(?:manual|direct)\s+(?:edit|change|modif))\w*\b/i;
const DIRECT_EDIT_TOOLS = new Set(["write", "edit", "edit-diff"]);
const RULE_PHASES: readonly RulePhase[] = ["mutation", "task_postflight", "completion"];
const RULE_CONSEQUENCES: readonly RuleConsequence[] = ["low", "medium", "high", "critical"];
const DETERMINISTIC_KEYWORDS = ["inline import", "any unless", "commit unless", "hardcode key", "models.generated.ts"];
const PROOF_FIELDS = [
	"objectiveId",
	"evidenceRevision",
	"sourceRevision",
	"verificationMatrix",
	"acceptanceCriteria",
	"acceptanceEvidence",
	"limitations",
	"ownerCorrection",
] as const;
const hasGeneratedEditProhibition = (lower: string): boolean =>
	lower
		.split(/(?:[.!?](?=\s|$)|;)+/)
		.some((c) => c.includes("models.generated.ts") && GENERATED_PROHIBITION_RE.test(c));
const stripTsSyntax = (src: string, keepStrings = false): string =>
	src.replace(TS_LEX_RE, (m, comment) => (keepStrings && !comment ? m : m.replace(/[^\n]/g, " ")));
const stripValueObjAny = (code: string): string =>
	code.replace(/([^=;{}]*?)=\s*(\{[^{};]*\})/g, (full, lhs: string, brace: string) =>
		/\btype\s+[A-Za-z_$][\w$]*(?:\s*<[^>]*>)?\s*$/.test(lhs)
			? full
			: `${lhs}= ${brace.replace(/([{,]\s*[A-Za-z_$][\w$]*\s*:\s*)any\b/g, "$1___")}`,
	);
function hasExplicitAny(code: string, lineNos?: readonly number[]): boolean {
	const cleaned = stripValueObjAny(stripTsSyntax(code));
	if (!lineNos) return EXPLICIT_ANY_RE.test(cleaned);
	const lines = cleaned.split(/\r?\n/);
	return lineNos.some((lineNo) => {
		const idx = lineNo - 1;
		if (idx < 0 || idx >= lines.length) return false;
		let prev = idx - 1;
		while (prev >= 0 && !lines[prev]!.trim()) prev--;
		const prevLen = prev >= 0 ? lines[prev]!.length + 1 : 0;
		const snippet = prev >= 0 ? `${lines[prev]}\n${lines[idx]}` : lines[idx]!;
		for (const m of snippet.matchAll(EXPLICIT_ANY_GLOBAL_RE)) if (m.index! + m[0].length > prevLen) return true;
		return false;
	});
}
function hasHardcodedKeyLiteral(content: string): boolean {
	const code = stripTsSyntax(content, true);
	if (hasCredentialLiteral(code)) return true;
	for (const m of code.matchAll(HARDCODED_ASSIGNMENT_RE)) if (!PLACEHOLDER_SECRET_RE.test(m[1] ?? "")) return true;
	return false;
}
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
type BuiltinCheck = readonly [string, (f: string, c: string, lineNos?: readonly number[]) => boolean, string, string];
const BUILTIN_FILE_CHECKS: readonly BuiltinCheck[] = [
	[
		"inline import",
		(_f, c) => /\bimport\s*\(/.test(stripTsSyntax(c)),
		"Inline dynamic import detected",
		"Move import to top-level import statement",
	],
	[
		"any unless",
		(f, c, lineNos) => TS_FILE_RE.test(f) && hasExplicitAny(c, lineNos),
		"Explicit 'any' type detected",
		"Replace 'any' with a concrete type or 'unknown'",
	],
	[
		"hardcode key",
		(_f, c) => hasHardcodedKeyLiteral(c),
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
type AddedDiffInfo = { readonly text: string; readonly lineNos: number[] };
type DiffSection = {
	path: string;
	lines: string[];
	isGit: boolean;
	hasHunk: boolean;
	remOld: number;
	remNew: number;
	nextNewLine: number;
	added: { lineNo: number; text: string }[];
	complete: boolean;
};
function splitUnifiedDiffSections(diff: string, cwd?: string): DiffSection[] {
	const lines = diff.split(/\r?\n/),
		sections: DiffSection[] = [];
	let cur: DiffSection | undefined;
	const mk = (path: string, isGit: boolean, ls: string[]): DiffSection => ({
		path,
		lines: ls,
		isGit,
		hasHunk: false,
		remOld: 0,
		remNew: 0,
		nextNewLine: 1,
		added: [],
		complete: false,
	});
	const flush = () => cur && sections.push({ ...cur, complete: cur.hasHunk && cur.remOld === 0 && cur.remNew === 0 });
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (cur && (cur.remOld > 0 || cur.remNew > 0)) {
			cur.lines.push(line);
			if (line.startsWith("\\")) continue;
			if (line.startsWith("+")) {
				cur.added.push({ lineNo: cur.nextNewLine++, text: line.slice(1) });
				cur.remNew--;
			} else if (line.startsWith("-")) cur.remOld--;
			else if (line.startsWith(" ")) {
				cur.nextNewLine++;
				cur.remOld--;
				cur.remNew--;
			}
			continue;
		}
		if (line.startsWith("diff --git ")) {
			flush();
			const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
			cur = mk(m ? toProjectRelativePath(m[2]!, cwd) : "", true, [line]);
		} else if (!cur?.isGit && line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
			flush();
			cur = mk("", false, [line]);
		} else if (line.startsWith("+++ ") && (!cur?.isGit || !cur.hasHunk)) {
			if (!cur || (!cur.isGit && cur.path)) {
				flush();
				cur = mk("", false, []);
			}
			const raw = line.slice(4).split("\t")[0]!.trim();
			const parsed = cur.isGit ? raw.replace(/^b\//, "") : raw;
			if (parsed !== "/dev/null") cur.path = toProjectRelativePath(parsed, cwd);
			cur.lines.push(line);
		} else {
			const h = HUNK_HEADER_RE.exec(line);
			if (h) {
				if (!cur) cur = mk("", false, []);
				const remOld = h[2] === undefined ? 1 : Number(h[2]);
				const remNew = h[4] === undefined ? 1 : Number(h[4]);
				Object.assign(cur, { hasHunk: true, remOld, nextNewLine: Number(h[3]), remNew });
				cur.lines.push(line);
			} else if (cur) cur.lines.push(line);
		}
	}
	flush();
	return sections;
}
function addedLinesForFile(
	diff: string,
	file: string,
	files: readonly string[],
	cwd?: string,
): AddedDiffInfo | undefined {
	const sections = splitUnifiedDiffSections(diff, cwd);
	const picked = sections.some((s) => s.path)
		? sections.filter((s) => s.path === file)
		: files.length === 1
			? sections
			: [];
	if (!picked.length || picked.some((s) => !s.complete)) return undefined;
	const added = picked.flatMap((s) => s.added);
	return { text: added.map((a) => a.text).join("\n"), lineNos: added.map((a) => a.lineNo) };
}
const filterDiffForScope = (
	diff: string,
	scope: readonly string[] | undefined,
	all: readonly string[],
	cwd?: string,
) => {
	const sections = splitUnifiedDiffSections(diff, cwd);
	if (!sections.some((s) => s.path))
		return sections.length && all.length === 1 && matchesFileScope(scope, all[0]!) ? diff : undefined;
	const kept = sections.filter((s) => s.path && matchesFileScope(scope, s.path)).map((s) => s.lines.join("\n"));
	return kept.length ? kept.join("\n") : undefined;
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
		for (const line of normalized.slice(4).split("\n")) {
			if (/^(?:#{1,6}\s|[-*+]\s)/.test(line)) break;
			if (/^\s*["']?(?:paths|globs)["']?\s*:/i.test(line)) return invalid;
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
	toolName?: string;
	truncatedFiles?: readonly string[];
};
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
	if (typeof change === "string") {
		const patch = filterDiffForScope(ctx?.diffContent ?? change, scope, allFiles, cwd);
		return { value: patch !== undefined ? { ...out, ...boundedChange(patch, {}, false) } : out };
	}
	if (!change || typeof change !== "object" || Array.isArray(change)) return { value: out };
	const rec = change as Record<string, unknown>;
	const inScope = (p: string) => matchesFileScope(scope, toProjectRelativePath(p, cwd));
	const filterEnt = (list: unknown) =>
		Array.isArray(list) ? list.filter((e) => typeof e?.path === "string" && inScope(e.path)) : undefined;
	const filterMap = (obj: unknown) =>
		Object.fromEntries(Object.entries(obj as Record<string, unknown>).filter(([k]) => inScope(k)));
	let ok = false;
	const put = (k: string, v: unknown) => {
		out[k] = v;
		ok = true;
	};
	for (const k of PROOF_FIELDS) if (k in rec && rec[k] !== undefined) put(k, rec[k]);
	if (Array.isArray(rec.artifacts)) put("artifacts", filterEnt(rec.artifacts));
	if (rec.deliveryCandidate && typeof rec.deliveryCandidate === "object" && !Array.isArray(rec.deliveryCandidate)) {
		const nextDc: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(rec.deliveryCandidate as Record<string, unknown>))
			nextDc[k] =
				k === "ownedPaths" && Array.isArray(v)
					? v.filter((p) => typeof p === "string" && inScope(p))
					: k === "ownedDigests" && Array.isArray(v)
						? filterEnt(v)
						: v;
		put("deliveryCandidate", nextDc);
	}
	const hasAfter = Array.isArray(rec.filesAfterChange),
		hasCreated = Array.isArray(rec.createdFiles),
		hasPatch = typeof rec.patch === "string";
	const scopedContents = ctx?.fileContents ? (filterMap(ctx.fileContents) as Record<string, string>) : undefined;
	if (hasPatch || (ctx?.diffContent !== undefined && !hasAfter && !hasCreated)) {
		const patch = filterDiffForScope(ctx?.diffContent ?? (rec.patch as string), scope, allFiles, cwd);
		if (patch !== undefined) Object.assign(out, boundedChange(patch, {}, false));
		ok = true;
	} else if (hasAfter || hasCreated) {
		if (scopedContents && Object.keys(scopedContents).length > 0) {
			Object.assign(out, boundedChange(undefined, scopedContents, hasCreated || ctx?.toolName === "write"));
			if (ctx?.truncatedFiles?.some(inScope)) out.truncated = true;
		} else {
			if (hasAfter) out.filesAfterChange = filterEnt(rec.filesAfterChange);
			if (hasCreated) out.createdFiles = filterEnt(rec.createdFiles);
		}
		ok = true;
	}
	if (rec.fileContents && typeof rec.fileContents === "object" && !Array.isArray(rec.fileContents))
		put("fileContents", filterMap(rec.fileContents));
	if (Array.isArray(rec.paths))
		put(
			"paths",
			rec.paths.filter((p) => typeof p === "string" && inScope(p)),
		);
	if (out.truncated === undefined && typeof rec.truncated === "boolean") out.truncated = rec.truncated;
	return ok ? { value: out } : { value: undefined, unpartitionable: true };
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
		const isDet = DETERMINISTIC_KEYWORDS.some((kw) =>
			kw === "models.generated.ts" ? hasGeneratedEditProhibition(lower) : lower.includes(kw),
		);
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
		input: MutationRuleInput & Pick<TaskPostflightRuleInput, "artifacts"> & Pick<CompletionRuleInput, "evidence">,
	): Promise<RuleValidationResult> {
		input.signal?.throwIfAborted();
		const normRel = (f: string) => toProjectRelativePath(f, input.cwd);
		const normChanged = input.changedFiles.map(normRel);
		const applicable = this.rules.filter((r) => r.enabled && r.phase === phase && matchesScope(r, normChanged));
		if (applicable.length === 0) return { passed: true, violations: [], checkedRules: 0 };
		const deterministic = applicable.filter((r) => r.owner === "deterministic");
		const semantic = applicable.filter((r) => r.owner === "semantic");
		const violations: RuleViolation[] = [],
			detDoubts: RuleDoubt[] = [];
		const fileEntries = Object.entries(input.fileContents ?? {}).map(([f, c]) => [normRel(f), c] as const);
		const fileMap = new Map(fileEntries),
			missingSet = new Set((input.missingFiles ?? []).map(normRel)),
			truncatedSet = new Set((input.truncatedFiles ?? []).map(normRel));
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
		const addedCache = new Map<string, AddedDiffInfo | undefined>();
		const addedOf = (f: string) => {
			if (!input.diffContent) return undefined;
			if (!addedCache.has(f)) addedCache.set(f, addedLinesForFile(input.diffContent, f, normChanged, input.cwd));
			return addedCache.get(f);
		};
		const scopeCtx: ScopeEvidenceCtx = {
			fileContents: Object.fromEntries(fileEntries),
			diffContent: input.diffContent,
			toolName: input.toolName,
			truncatedFiles: [...truncatedSet],
		};
		for (const rule of deterministic) {
			const allScope = canonicalizeScope(rule.scope)[0] === "**/*";
			const ruleChanged = normChanged.filter((f) => matchesFileScope(rule.scope, f));
			const ruleFiles = fileEntries.filter(([f]) => matchesFileScope(rule.scope, f));
			const before = violations.length;
			let checks = false,
				anyOnly = false;
			if (rule.check) {
				const scopedList = (list?: readonly string[]) =>
					allScope ? list : list?.filter((f) => matchesFileScope(rule.scope, normRel(f)));
				const scopedDiff =
					input.diffContent === undefined || allScope
						? input.diffContent
						: filterDiffForScope(input.diffContent, rule.scope, normChanged, input.cwd);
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
				checks = true;
				const { pattern } = rule.deterministic_check,
					regex = new RegExp(pattern),
					fix = "Remove or replace forbidden pattern";
				if (input.diffContent && (allScope || ruleChanged.length > 0)) {
					const diffText = allScope
						? input.diffContent
						: ruleChanged
								.map((f) => addedOf(f)?.text)
								.filter((v): v is string => v !== undefined)
								.join("\n");
					if (diffText && regex.test(diffText))
						push(
							rule,
							ruleChanged[0] ?? "unknown",
							`Forbidden pattern '${pattern}' matched, violating rule: ${rule.text}`,
							fix,
						);
				}
				for (const [f, c] of ruleFiles)
					if (regex.test(c))
						push(rule, f, `Forbidden pattern '${pattern}' matched in ${f}, violating rule: ${rule.text}`, fix);
			} else {
				const textLower = rule.text.toLowerCase();
				const matched = BUILTIN_FILE_CHECKS.filter(([kw]) => textLower.includes(kw));
				checks = matched.length > 0;
				anyOnly = matched.length === 1 && matched[0]![0] === "any unless";
				const evalFiles = new Set([...ruleChanged, ...ruleFiles.map(([f]) => f)]);
				for (const [kw, test, label, fix] of matched)
					for (const f of evalFiles) {
						const full = fileMap.get(f),
							hasFull = full !== undefined && !truncatedSet.has(f),
							added = addedOf(f);
						const hit =
							kw === "any unless"
								? hasFull && added !== undefined
									? test(f, full, added.lineNos)
									: added !== undefined
										? test(f, added.text)
										: full !== undefined && test(f, full)
								: hasFull
									? test(f, full)
									: added !== undefined && test(f, added.text);
						if (hit) push(rule, f, `${label} in ${f}, violating rule: ${rule.text}`, fix);
					}
				if (hasGeneratedEditProhibition(textLower)) {
					const gen = ruleChanged.filter((n) => n === "models.generated.ts" || n.endsWith("/models.generated.ts"));
					if (gen.length > 0) {
						if (phase === "mutation" && input.toolName !== undefined && DIRECT_EDIT_TOOLS.has(input.toolName))
							for (const f of gen)
								push(
									rule,
									f,
									`Direct change to generated file ${f} violates rule: ${rule.text}`,
									"Regenerate models.generated.ts via its generator instead of editing directly",
								);
						else detDoubts.push({ ruleId: rule.rule_id, text: rule.text, cause: "undecided" });
					}
				}
			}
			if (checks && violations.length === before) {
				const needed = anyOnly ? ruleChanged.filter((f) => TS_FILE_RE.test(f)) : ruleChanged;
				const covered = (f: string) =>
					(fileMap.has(f) && !missingSet.has(f) && !truncatedSet.has(f)) || addedOf(f) !== undefined;
				if (needed.some((f) => !covered(f)))
					detDoubts.push({ ruleId: rule.rule_id, text: rule.text, cause: "unavailable" });
			}
		}
		if (violations.some(isBlockingViolation)) {
			const idx = violations.findIndex(isBlockingViolation);
			if (idx > 0) violations.unshift(...violations.splice(idx, 1));
			return this.toValidationResult(violations, applicable.length, input.objectiveId, input.taskId);
		}
		const judged =
			semantic.length > 0
				? await this.judgeSemanticRules(semantic, phase, normChanged, evidence, input.signal, input.cwd, scopeCtx)
				: { findings: [], doubts: [] as RuleDoubt[], unavailable: undefined };
		const cOf = new Map(applicable.map((r) => [r.rule_id, r.consequence]));
		const allDoubts = [...detDoubts, ...judged.doubts];
		const obligations =
			phase === "mutation" ? [] : allDoubts.map((d) => doubtObligation(d, phase, cOf.get(d.ruleId) ?? "medium"));
		const allViolations = [...violations, ...judged.findings, ...obligations];
		const bIdx = allViolations.findIndex(isBlockingViolation);
		if (bIdx > 0) allViolations.unshift(...allViolations.splice(bIdx, 1));
		if (allViolations.length === 0) {
			if (allDoubts.length === 0) return this.toValidationResult([], applicable.length);
			const summaryEvent = judged.unavailable
				? `Project rule diagnostic: System One could not judge ${semantic.length} project rule(s): ${judged.unavailable}`
				: undefined;
			return {
				passed: true,
				violations: [],
				checkedRules: applicable.length,
				doubts: allDoubts,
				...(summaryEvent && { advisory: true, summaryEvent }),
			};
		}
		const mode = judged.findings.length > 0 || obligations.length > 0 ? "verification" : "deterministic";
		const res = this.toValidationResult(allViolations, applicable.length, input.objectiveId, input.taskId, mode);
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
