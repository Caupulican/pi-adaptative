import { readNoul } from "../../kernel/decision/noul.ts";
import { sha256Hex, sha256Json } from "../../kernel/utils/sha256.ts";
import {
	noteDecisionTrace,
	type SemanticDecisionTrace,
	type SemanticTraceJudgment,
} from "../system-one/semantic-evaluation-ledger.ts";
import { SYSTEM_ONE_NO_ENGINE_CAUSE } from "../system-one/semantic-plane-health.ts";
import {
	addedLinesForFile,
	BUILTIN_FILE_CHECKS,
	canonicalizeScope,
	filterDiffForScope,
	hasSyntaxIndependentCredential,
	hasSyntaxIndependentCredentialInPrefix,
	matchesFileScope,
	matchesScope,
	mergeScopes,
	type ScopeEvidenceCtx,
	scopeChangeEvidence,
	splitRuleFrontmatter,
	splitScopeGlobs,
	splitUnifiedDiffSections,
	toProjectRelativePath,
} from "./rule-evidence-helpers.ts";
import {
	type CompletionRuleInput,
	isBlockingViolation,
	type MutationRuleInput,
	type RuleConsequence,
	type RuleDoubt,
	type RuleFileScanResult,
	type RulePhase,
	type RuleRepairWork,
	type RuleValidationResult,
	type RuleViolation,
	type SemanticRule,
	type TaskPostflightRuleInput,
} from "./types.ts";

export { boundedChange } from "./rule-evidence-helpers.ts";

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
// Marker: `<!-- system-one: phase=mutation consequence=high scope=src/**/*.ts -->`.
const SEMANTIC_RULE_MARKER = /<!--\s*system-one:?([^>]*?)-->/i;
const INLINE_SCOPE_RE = /\bscope\s*=\s*([^\s>]*)/i;
const RULE_PHASES: readonly RulePhase[] = ["mutation", "task_postflight", "completion"];
const RULE_CONSEQUENCES: readonly RuleConsequence[] = ["low", "medium", "high", "critical"];
const DETERMINISTIC_KEYWORDS = ["inline import", "hardcode key"];

function markerField<T extends string>(fields: string, name: string, allowed: readonly T[]): T | undefined {
	const value = new RegExp(`\\b${name}\\s*=\\s*([a-z_]+)`, "i").exec(fields)?.[1]?.toLowerCase();
	return allowed.find((candidate) => candidate === value);
}

/** Measure indentation width in columns using CommonMark 4-column tab stops. */
function advanceIndentCols(str: string, startCol = 0): number {
	let col = startCol;
	for (let k = 0; k < str.length; k++) col += str[k] === "\t" ? 4 - (col % 4) : 1;
	return col;
}
function leadingIndentCols(line: string): number {
	return advanceIndentCols(/^[ \t]*/.exec(line)![0]);
}

/** Compiles SemanticRule entries from Markdown source text (e.g. AGENTS.md, .pi/rules/*.md). FR-041, FR-042. */
export function compileRulesFromText(text: string, sourcePath: string): SemanticRule[] {
	const digest = sha256Hex(text);
	const { fileScope, scanText, lineOffset, invalidScope } = splitRuleFrontmatter(text);
	if (invalidScope) return [];
	const lines = scanText.split("\n"),
		rules: SemanticRule[] = [];
	let currentPhase: RulePhase = "mutation";
	let openFence: { char: string; len: number; maxIndent: number; minContainerIndent: number } | undefined;
	const containerIndents: number[] = [];
	const containerIndent = () => containerIndents.at(-1) ?? 0;
	const popContainersAbove = (cols: number) => {
		while (containerIndents.length > 0 && containerIndents.at(-1)! > cols) containerIndents.pop();
	};
	for (let i = 0; i < lines.length; i++) {
		const raw = lines[i]!;
		if (openFence) {
			if (
				openFence.minContainerIndent > 0 &&
				raw.trim().length > 0 &&
				leadingIndentCols(raw) < openFence.minContainerIndent
			) {
				openFence = undefined;
				popContainersAbove(leadingIndentCols(raw));
			} else {
				const closeMatch = /^([ \t]*)(`{3,}|~{3,})[ \t]*$/.exec(raw);
				if (
					closeMatch &&
					advanceIndentCols(closeMatch[1]!) <= openFence.maxIndent &&
					closeMatch[2]![0] === openFence.char &&
					closeMatch[2]!.length >= openFence.len
				) {
					openFence = undefined;
				}
				continue;
			}
		}
		if (raw.trim().length > 0) popContainersAbove(leadingIndentCols(raw));
		let col = 0;
		let rest = raw;
		for (;;) {
			const listMatch = /^([ \t]*)([-*+]|\d{1,9}[.)])(?:([ \t]+)|$)/.exec(rest);
			if (!listMatch) break;
			const markerStartCol = advanceIndentCols(listMatch[1]!, col);
			if (markerStartCol > containerIndent() + 3) break;
			const markerEndCol = advanceIndentCols(listMatch[2]!, markerStartCol);
			const afterWsCol = advanceIndentCols(listMatch[3] ?? "", markerEndCol);
			const wsCols = afterWsCol - markerEndCol;
			const afterAll = rest.slice(listMatch[0].length);
			const itemIndent = afterAll.trim().length === 0 || wsCols >= 5 ? markerEndCol + 1 : afterWsCol;
			containerIndents.push(itemIndent);
			col = afterWsCol;
			rest = afterAll;
			if (wsCols >= 5) break;
		}
		const openMatch = /^([ \t]*)(`{3,}|~{3,})/.exec(rest);
		if (openMatch && advanceIndentCols(openMatch[1]!, col) <= containerIndent() + 3) {
			const markerText = openMatch[2]!;
			const info = rest.slice(openMatch[0].length);
			if (markerText[0] !== "`" || !info.includes("`")) {
				openFence = {
					char: markerText[0]!,
					len: markerText.length,
					maxIndent: containerIndent() + 3,
					minContainerIndent: containerIndent(),
				};
				continue;
			}
		}
		const marker = SEMANTIC_RULE_MARKER.exec(raw);
		const line = raw.replace(SEMANTIC_RULE_MARKER, "").trim();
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
			Pick<TaskPostflightRuleInput, "artifacts" | "deletedFiles"> &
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
			truncatedSet = new Set((input.truncatedFiles ?? []).map(normRel)),
			deletedSet = new Set(
				(input.deletedFiles ?? []).map(normRel).filter((f) => !missingSet.has(f) && !fileMap.has(f)),
			);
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
			deletedFiles: deletedSet,
		};
		const checkFile = (
			rule: SemanticRule,
			f: string,
			test: (file: string, content: string) => boolean | RuleFileScanResult,
			label: string,
			fix: string,
			contextFree = false,
		): RuleFileScanResult => {
			if (deletedSet.has(f) && !fileMap.has(f) && !missingSet.has(f)) return "clean";
			const full = fileMap.get(f);
			if (full !== undefined && !missingSet.has(f) && !truncatedSet.has(f)) {
				const result = test(f, full);
				if (result === true || result === "match") {
					push(rule, f, `${label} in ${f}, violating rule: ${rule.text}`, fix);
					return "match";
				}
				if (result === false || result === "clean") return "clean";
				return "unavailable";
			}
			const scanned = input.scanFile?.(f, (chunk) => test(f, chunk)) ?? "unavailable";
			if (scanned === "match") {
				push(rule, f, `${label} in ${f}, violating rule: ${rule.text}`, fix);
				return "match";
			}
			if (scanned === "clean") return "clean";
			if (contextFree) {
				const added = parsedDiff ? addedLinesForFile(parsedDiff, f, normChanged) : undefined;
				if (added !== undefined && hasSyntaxIndependentCredential(added)) {
					push(rule, f, `${label} in ${f}, violating rule: ${rule.text}`, fix);
					return "match";
				}
				if (full !== undefined && hasSyntaxIndependentCredentialInPrefix(full, truncatedSet.has(f))) {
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
		const reportedChecked = coverageIncomplete ? deterministic.length : evaluatedCount;
		const cOf = new Map(applicable.map((r) => [r.rule_id, r.consequence]));
		const allDoubts = [...detDoubts, ...judged.doubts];
		const obligations =
			phase === "mutation" ? [] : allDoubts.map((d) => doubtObligation(d, phase, cOf.get(d.ruleId) ?? "medium"));
		const allViolations = [...violations, ...judged.findings, ...obligations];
		const bIdx = allViolations.findIndex(isBlockingViolation);
		if (bIdx > 0) allViolations.unshift(...allViolations.splice(bIdx, 1));
		if (allViolations.length === 0) {
			if (allDoubts.length === 0) return this.toValidationResult([], reportedChecked);
			const summaryEvent = judged.unavailable
				? `Project rule diagnostic: System One could not judge ${semantic.length} project rule(s): ${judged.unavailable}`
				: undefined;
			return {
				passed: true,
				violations: [],
				checkedRules: reportedChecked,
				doubts: allDoubts,
				...(summaryEvent && { advisory: true, summaryEvent }),
			};
		}
		const mode = judged.findings.length > 0 || obligations.length > 0 ? "verification" : "deterministic";
		const res = this.toValidationResult(allViolations, reportedChecked, input.objectiveId, input.taskId, mode);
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
