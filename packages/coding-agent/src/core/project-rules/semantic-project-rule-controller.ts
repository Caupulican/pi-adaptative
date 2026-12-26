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
// Marker enabling System One judgment: `<!-- system-one: phase=mutation consequence=high scope=src/**/*.ts -->`.
const SEMANTIC_RULE_MARKER = /<!--\s*system-one:?([^>]*?)-->/i;
const INLINE_SCOPE_RE = /\bscope\s*=\s*([^\s>]*)/i;
const GLOB_CHAR_RE = /[*?[{]/;
const TS_FILE_RE = /\.(?:ts|tsx|mts|cts)$/i;
const EXPLICIT_ANY_RE = /(?:[:=,<]\s*any\b|(?<!\|)\|\s*any\b|(?<!&)&\s*any\b|\bas\s+any\b)/;
const TS_LEX_RE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|(\/\/[^\n]*|\/\*[\s\S]*?\*\/)/g;
const HARDCODED_ASSIGNMENT_RE =
	/\b(?:api[_-]?key|client[_-]?secret|private[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*["']([A-Za-z0-9_/+=-]{16,})["'](?=\s*(?:$|[;,})]))/gim;
const PLACEHOLDER_SECRET_RE = /example|dummy|placeholder|changeme|your_|xxxx|test/i;
const GENERATED_PROHIBITION_RE =
	/\b(?:(?:never|do not|don't|forbid|avoid)\s+(?:manually\s+|directly\s+)?(?:edit|modify|touch|write|change)|no\s+(?:manual|direct)\s+(?:edit|change|modif))\w*\b/i;
const DIRECT_EDIT_TOOLS = new Set(["write", "edit", "edit-diff"]);
const RULE_PHASES: readonly RulePhase[] = ["mutation", "task_postflight", "completion"];
const RULE_CONSEQUENCES: readonly RuleConsequence[] = ["low", "medium", "high", "critical"];
const DETERMINISTIC_KEYWORDS = ["inline import", "any unless", "commit unless", "hardcode key", "models.generated.ts"];
function stripTsSyntax(src: string, keepStrings = false): string {
	return src.replace(TS_LEX_RE, (m, comment) => (keepStrings && !comment ? m : m.replace(/[^\n]/g, " ")));
}
function hasHardcodedKeyLiteral(content: string): boolean {
	const code = stripTsSyntax(content, true);
	if (hasCredentialLiteral(code)) return true;
	for (const m of code.matchAll(HARDCODED_ASSIGNMENT_RE)) if (!PLACEHOLDER_SECRET_RE.test(m[1] ?? "")) return true;
	return false;
}
type BuiltinCheck = readonly [string, (f: string, c: string) => boolean, string, string];
const BUILTIN_FILE_CHECKS: readonly BuiltinCheck[] = [
	[
		"inline import",
		(_f, c) => /\bimport\s*\(/.test(c),
		"Inline dynamic import detected",
		"Move import to top-level import statement",
	],
	[
		"any unless",
		(f, c) => TS_FILE_RE.test(f) && EXPLICIT_ANY_RE.test(stripTsSyntax(c)),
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
const isAllScope = (scope: readonly string[] | undefined): boolean =>
	!scope?.length || scope.includes("*") || scope.includes("**/*");
function canonicalizeScope(scope: readonly string[] | undefined): string[] {
	return isAllScope(scope) ? ["**/*"] : [...new Set(scope!.map((s) => normalizeSlashes(s.trim())))].sort();
}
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
function splitUnifiedDiffSections(diff: string, cwd?: string): { path: string; text: string }[] | undefined {
	if (!/^\+\+\+ /m.test(diff) && !/^diff --git /m.test(diff)) return undefined;
	const lines = diff.split(/\r?\n/),
		sections: { path: string; text: string }[] = [];
	let cur: { path: string; lines: string[]; isGit: boolean } | undefined;
	const flush = () => cur?.path && sections.push({ path: cur.path, text: cur.lines.join("\n") });
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (line.startsWith("diff --git ")) {
			flush();
			const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
			cur = { path: match ? toProjectRelativePath(match[2]!, cwd) : "", lines: [line], isGit: true };
		} else if (!cur?.isGit && line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
			flush();
			cur = { path: "", lines: [line], isGit: false };
		} else if (line.startsWith("+++ ") && (!cur?.isGit || !cur.lines.some((l) => l.startsWith("@@ ")))) {
			if (!cur || (!cur.isGit && cur.path)) {
				flush();
				cur = { path: "", lines: [], isGit: false };
			}
			const raw = line.slice(4).split("\t")[0]!.trim();
			const parsed = cur.isGit ? raw.replace(/^b\//, "") : raw;
			if (parsed !== "/dev/null") cur.path = toProjectRelativePath(parsed, cwd);
			cur.lines.push(line);
		} else if (cur) cur.lines.push(line);
	}
	flush();
	return sections;
}
const extractAddedLines = (text: string): string => {
	const lines = text.split(/\r?\n/);
	const start = lines.findIndex((l) => l.startsWith("@@ "));
	return start === -1
		? ""
		: lines
				.slice(start + 1)
				.filter((l) => l.startsWith("+"))
				.map((l) => l.slice(1))
				.join("\n");
};
const addedLinesForFile = (diff: string, normFile: string, changedFiles: readonly string[], cwd?: string) => {
	const sections = splitUnifiedDiffSections(diff, cwd);
	if (sections) {
		const m = sections.filter((s) => s.path === normFile);
		return m.length ? m.map((s) => extractAddedLines(s.text)).join("\n") : undefined;
	}
	return changedFiles.length === 1 && /^@@ /m.test(diff) ? extractAddedLines(diff) : undefined;
};
const filterDiffForScope = (
	diff: string,
	scope: readonly string[] | undefined,
	allFiles: readonly string[],
	cwd?: string,
) => {
	const sections = splitUnifiedDiffSections(diff, cwd);
	if (!sections) return allFiles.length === 1 && matchesFileScope(scope, allFiles[0]!) ? diff : undefined;
	const kept = sections.filter((s) => matchesFileScope(scope, s.path)).map((s) => s.text);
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
	const invalid = { invalidScope: true, fileScope: [], scanText: "", lineOffset: 0 };
	const endIdx = normalized.indexOf("\n---", 3);
	const afterEnd = endIdx === -1 ? -1 : normalized.indexOf("\n", endIdx + 4);
	if (endIdx === -1 || normalized.slice(endIdx + 4, afterEnd === -1 ? normalized.length : afterEnd).trim()) {
		if (/^(?:paths|globs)\s*:/im.test(normalized.slice(4).split(/\n\s*\n/, 1)[0] ?? "")) return invalid;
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
	return scope!.some((raw) => {
		const pattern = normalizeSlashes(raw).replace(/\/+$/, "");
		if (pattern.endsWith("/**")) {
			const base = pattern.slice(0, -3);
			if (!GLOB_CHAR_RE.test(base)) return normFile === base || normFile.startsWith(`${base}/`);
		}
		return !GLOB_CHAR_RE.test(pattern)
			? normFile === pattern || normFile.startsWith(`${pattern}/`)
			: minimatch(normFile, pattern, { dot: true });
	});
}
function matchesScope({ scope }: SemanticRule, normFiles: readonly string[]): boolean {
	return isAllScope(scope) || normFiles.some((f) => matchesFileScope(scope, f));
}
function scopeChangeEvidence(
	change: unknown,
	scope: readonly string[] | undefined,
	scopedFiles: readonly string[],
	allChangedFiles: readonly string[],
	cwd?: string,
): unknown {
	if (canonicalizeScope(scope)[0] === "**/*") return change;
	const out: Record<string, unknown> = { scope, changedFiles: scopedFiles };
	if (typeof change === "string") {
		const patch = filterDiffForScope(change, scope, allChangedFiles, cwd);
		return patch !== undefined ? { ...out, patch } : out;
	}
	if (change && typeof change === "object" && !Array.isArray(change)) {
		const rec = change as Record<string, unknown>;
		const inScope = (p: string) => matchesFileScope(scope, toProjectRelativePath(p, cwd));
		const filterEntries = (list: unknown) =>
			Array.isArray(list) ? list.filter((e) => typeof e?.path === "string" && inScope(e.path)) : undefined;
		const after = filterEntries(rec.filesAfterChange),
			created = filterEntries(rec.createdFiles);
		if (after !== undefined) out.filesAfterChange = after;
		if (created !== undefined) out.createdFiles = created;
		if (typeof rec.patch === "string") {
			const patch = filterDiffForScope(rec.patch, scope, allChangedFiles, cwd);
			if (patch !== undefined) out.patch = patch;
		}
		if (rec.fileContents && typeof rec.fileContents === "object" && !Array.isArray(rec.fileContents))
			out.fileContents = Object.fromEntries(
				Object.entries(rec.fileContents as Record<string, unknown>).filter(([k]) => inScope(k)),
			);
		if (Array.isArray(rec.paths)) out.paths = rec.paths.filter((p) => typeof p === "string" && inScope(p));
		if (typeof rec.truncated === "boolean") out.truncated = rec.truncated;
	}
	return out;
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
		// Strip marker first so marker fields (e.g. `phase=completion`) never move the section heuristic.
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
			kw === "models.generated.ts" ? lower.includes(kw) && GENERATED_PROHIBITION_RE.test(lower) : lower.includes(kw),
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
function maxConsequence(rules: readonly SemanticRule[]): RuleConsequence {
	return (["critical", "high", "medium"] as const).find((c) => rules.some((r) => r.consequence === c)) ?? "low";
}
function semanticRuleProgram(rules: readonly SemanticRule[], phase: RulePhase): DecisionEngineProgram {
	return {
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
	};
}
function readSemanticRules(
	rules: readonly SemanticRule[],
	phase: RulePhase,
	answers: Record<string, unknown> | undefined,
): { findings: RuleViolation[]; doubts: RuleDoubt[] } {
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
function doubtObligation(doubt: RuleDoubt, phase: RulePhase, consequence: RuleConsequence): RuleViolation {
	return {
		ruleId: doubt.ruleId,
		phase,
		consequence,
		explanation: `Verify project rule ${doubt.ruleId}, which System One ${doubt.cause === "unavailable" ? "could not judge" : "did not settle"}: ${doubt.text}`,
		suggestedFix: `Check the change against the rule, revise what does not comply, and recheck: ${doubt.text}`,
	};
}
/** Evaluates repository rules across mutation, task_postflight, and completion phases (FR-040..FR-050). */
export class SemanticProjectRuleController {
	readonly rules: readonly SemanticRule[];
	private readonly engine: ProjectRuleEngine;
	constructor(rules: readonly SemanticRule[], engine: ProjectRuleEngine) {
		this.engine = engine;
		// Readable slugs can collide across distinct instructions or phases.
		const unique = new Map<string, SemanticRule>();
		for (const rule of rules) {
			const prior = unique.get(rule.rule_id);
			const key = [rule.text, rule.phase, rule.owner, rule.consequence] as const;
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
		const violations: RuleViolation[] = [];
		const detDoubts: RuleDoubt[] = [];
		const fileEntries = Object.entries(input.fileContents ?? {}).map(([f, c]) => [normRel(f), c] as const);
		const fileMap = new Map(fileEntries);
		const missingSet = new Set((input.missingFiles ?? []).map(normRel));
		const truncatedSet = new Set((input.truncatedFiles ?? []).map(normRel));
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
		const addedCache = new Map<string, string | undefined>();
		const addedOf = (f: string) => {
			if (!input.diffContent) return undefined;
			if (!addedCache.has(f)) addedCache.set(f, addedLinesForFile(input.diffContent, f, normChanged, input.cwd));
			return addedCache.get(f);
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
				const scopedEvidence =
					input.boundedDiffEvidence === undefined || allScope
						? input.boundedDiffEvidence
						: (scopeChangeEvidence(
								input.boundedDiffEvidence,
								rule.scope,
								ruleChanged,
								normChanged,
								input.cwd,
							) as MutationRuleInput["boundedDiffEvidence"]);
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
					boundedDiffEvidence: scopedEvidence,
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
								.map(addedOf)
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
							added = addedOf(f);
						const hit =
							kw === "any unless" && added !== undefined
								? test(f, added)
								: (full !== undefined && test(f, full)) ||
									(kw !== "any unless" && added !== undefined && test(f, added));
						if (hit) push(rule, f, `${label} in ${f}, violating rule: ${rule.text}`, fix);
					}
				if (textLower.includes("models.generated.ts") && GENERATED_PROHIBITION_RE.test(textLower)) {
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
				? await this.judgeSemanticRules(semantic, phase, normChanged, evidence, input.signal, input.cwd)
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
			const state = {
				phase,
				rules: group.map((r) => ({ id: r.rule_id, text: r.text })),
				changedFiles: scopedFiles,
				change: scopeChangeEvidence(change, scope, scopedFiles, changedFiles, cwd),
			};
			let ev: Awaited<ReturnType<DecisionEngine["evaluate"]>>;
			try {
				ev = await engine.evaluate(semanticRuleProgram(group, phase), state, {
					consequence: maxConsequence(group),
					signal,
				});
			} catch (error) {
				signal?.throwIfAborted();
				const failed = unjudged(group, String(error instanceof Error ? error.message : error));
				doubts.push(...failed.doubts);
				errors.push(failed.unavailable);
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
