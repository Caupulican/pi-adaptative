import { minimatch } from "minimatch";
import { readNoul } from "../../kernel/decision/noul.ts";
import { normalizeSlashes } from "../../kernel/utils/paths.ts";
import { sha256Hex, sha256Json } from "../../kernel/utils/sha256.ts";
import { parseFrontmatter } from "../../utils/frontmatter.ts";
import { hasSecretLikeText } from "../security/secret-text.ts";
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
	type RuleOwner,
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
const INLINE_SCOPE_RE = /\bscope\s*=\s*([a-zA-Z0-9_./*,-]+)/i;
const GLOB_CHAR_RE = /[*?[{]/;
const TS_FILE_RE = /\.(?:ts|tsx|mts|cts)$/i;
const EXPLICIT_ANY_RE = /(?::\s*any\b|\bas\s+any\b)/;
const RULE_PHASES: readonly RulePhase[] = ["mutation", "task_postflight", "completion"];
const RULE_CONSEQUENCES: readonly RuleConsequence[] = ["low", "medium", "high", "critical"];
const DETERMINISTIC_KEYWORDS = ["inline import", "any unless", "commit unless", "hardcode key", "models.generated.ts"];
const BUILTIN_FILE_CHECKS: readonly (readonly [string, (file: string, content: string) => boolean, string, string])[] =
	[
		[
			"inline import",
			(_f, c) => /\bimport\s*\(/.test(c),
			"Inline dynamic import detected",
			"Move import to top-level import statement",
		],
		[
			"any unless",
			(f, c) => TS_FILE_RE.test(f) && EXPLICIT_ANY_RE.test(c),
			"Explicit 'any' type detected",
			"Replace 'any' with a concrete type or 'unknown'",
		],
		[
			"hardcode key",
			(_f, c) => hasSecretLikeText(c),
			"Potential hardcoded secret detected",
			"Move credentials to environment variables or a secret store",
		],
	];

function markerField<T extends string>(fields: string, name: string, allowed: readonly T[]): T | undefined {
	const value = new RegExp(`\\b${name}\\s*=\\s*([a-z_]+)`, "i").exec(fields)?.[1]?.toLowerCase();
	return allowed.find((candidate) => candidate === value);
}

function parseScopeList(raw: unknown): string[] {
	const items = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
	return items.flatMap((v) => (typeof v === "string" && v.trim() ? [normalizeSlashes(v.trim())] : []));
}

function splitRuleFrontmatter(text: string): { fileScope: string[]; scanText: string; lineOffset: number } {
	const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
	let fileScope: string[] = ["**/*"];
	if (!normalized.startsWith("---\n")) return { fileScope, scanText: normalized, lineOffset: 0 };
	const endIdx = normalized.indexOf("\n---", 3);
	const afterEnd = endIdx === -1 ? -1 : normalized.indexOf("\n", endIdx + 4);
	if (endIdx === -1 || normalized.slice(endIdx + 4, afterEnd === -1 ? normalized.length : afterEnd).trim())
		return { fileScope, scanText: normalized, lineOffset: 0 };
	try {
		const { frontmatter } = parseFrontmatter(normalized);
		if (frontmatter && typeof frontmatter === "object" && !Array.isArray(frontmatter)) {
			const paths = parseScopeList(frontmatter.paths);
			const fmScope = paths.length ? paths : parseScopeList(frontmatter.globs);
			if (fmScope.length) fileScope = fmScope;
		}
	} catch {}
	if (afterEnd === -1) return { fileScope, scanText: "", lineOffset: 0 };
	return {
		fileScope,
		scanText: normalized.slice(afterEnd + 1),
		lineOffset: normalized.slice(0, afterEnd + 1).split("\n").length - 1,
	};
}

function matchesScope({ scope }: SemanticRule, changedFiles: readonly string[]): boolean {
	if (!scope?.length || scope.includes("*") || scope.includes("**/*")) return true;
	if (changedFiles.length === 0) return false;
	const normFiles = changedFiles.map(normalizeSlashes);
	return scope.some((raw) => {
		const pattern = normalizeSlashes(raw);
		const isDirGlob = pattern.endsWith("/**");
		const hasGlob = GLOB_CHAR_RE.test(pattern);
		return normFiles.some(
			(file) =>
				minimatch(file, pattern, { dot: true }) ||
				(isDirGlob && (file.startsWith(pattern.slice(0, -2)) || file === pattern.slice(0, -3))) ||
				(!hasGlob && file.includes(pattern)),
		);
	});
}

/** Compiles SemanticRule entries from Markdown source text (e.g. AGENTS.md, .pi/rules/*.md). FR-041, FR-042. */
export function compileRulesFromText(text: string, sourcePath: string): SemanticRule[] {
	const digest = sha256Hex(text);
	const { fileScope, scanText, lineOffset } = splitRuleFrontmatter(text);
	const lines = scanText.split("\n");
	const rules: SemanticRule[] = [];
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
		const ruleText = ruleMatch[1]!.trim();
		const lower = ruleText.toLowerCase();
		const ruleSlug = lower
			.replace(/[^a-z0-9]+/g, "-")
			.slice(0, 40)
			.replace(/^-|-$/g, "");
		const ruleId = `rule-${ruleSlug || sha256Hex(ruleText).slice(0, 16)}`;
		const isDeterministic = DETERMINISTIC_KEYWORDS.some((kw) => lower.includes(kw));
		const consequence = lower.includes("never") || lower.includes("mandatory") ? "critical" : "medium";
		const owner: RuleOwner = marker ? "semantic" : isDeterministic ? "deterministic" : "guidance";
		const inlineScope = marker ? parseScopeList(INLINE_SCOPE_RE.exec(marker[1] ?? "")?.[1]) : [];
		rules.push({
			schema_version: "1.0",
			rule_id: ruleId,
			source: { path: sourcePath, line: lineOffset + i + 1, digest },
			text: ruleText,
			scope: inlineScope.length ? inlineScope : fileScope,
			phase: marker ? (markerField(marker[1] ?? "", "phase", RULE_PHASES) ?? "mutation") : currentPhase,
			consequence: marker
				? (markerField(marker[1] ?? "", "consequence", RULE_CONSEQUENCES) ?? "medium")
				: consequence,
			owner,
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
	const findings: RuleViolation[] = [];
	const doubts: RuleDoubt[] = [];
	for (const rule of rules) {
		const reading = readNoul(answers?.[`violate::${rule.rule_id}`], "required_false", "gating");
		if (reading === "hard_pass" || reading === "soft_pass") continue;
		if (reading === "ambiguous" || reading === "unasked") {
			doubts.push({ ruleId: rule.rule_id, text: rule.text, cause: "undecided" });
			continue;
		}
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
		// A readable slug can coincide for different instructions or for different phases of the same rule.
		const unique = new Map<string, SemanticRule>();
		for (const rule of rules) {
			const prior = unique.get(rule.rule_id);
			const key = [rule.text, rule.phase, rule.owner, rule.consequence] as const;
			const differs =
				prior &&
				(prior.text !== key[0] || prior.phase !== key[1] || prior.owner !== key[2] || prior.consequence !== key[3]);
			const id = differs ? `${rule.rule_id}:${sha256Json(key).slice(0, 16)}` : rule.rule_id;
			unique.set(id, differs ? { ...rule, rule_id: id } : rule);
		}
		this.rules = Object.freeze([...unique.values()]);
	}

	async validate(
		phase: RulePhase,
		input: MutationRuleInput & Pick<TaskPostflightRuleInput, "artifacts"> & Pick<CompletionRuleInput, "evidence">,
	): Promise<RuleValidationResult> {
		input.signal?.throwIfAborted();
		const applicable = this.rules.filter(
			(rule) => rule.enabled && rule.phase === phase && matchesScope(rule, input.changedFiles),
		);
		if (applicable.length === 0) return { passed: true, violations: [], checkedRules: 0 };

		const deterministic = applicable.filter((r) => r.owner === "deterministic");
		const semantic = applicable.filter((r) => r.owner === "semantic");
		const violations: RuleViolation[] = [];
		const fileEntries = Object.entries(input.fileContents ?? {});
		const evidence =
			input.boundedDiffEvidence ??
			input.diffContent ??
			input.evidence ??
			input.artifacts ??
			input.fileContents ??
			null;
		const pushViolation = (rule: SemanticRule, targetFile: string, explanation: string, suggestedFix: string) =>
			violations.push({
				ruleId: rule.rule_id,
				phase,
				consequence: rule.consequence,
				targetFile,
				explanation,
				suggestedFix,
			});

		for (const rule of deterministic) {
			if (rule.check) {
				const checkResult = await rule.check(input);
				input.signal?.throwIfAborted();
				if (checkResult) violations.push(checkResult);
			} else if (rule.deterministic_check?.pattern) {
				const pattern = rule.deterministic_check.pattern;
				const regex = new RegExp(pattern);
				const fix = "Remove or replace forbidden pattern";
				if (input.diffContent && regex.test(input.diffContent))
					pushViolation(
						rule,
						input.changedFiles[0] ?? "unknown",
						`Forbidden pattern '${pattern}' matched, violating rule: ${rule.text}`,
						fix,
					);
				for (const [filePath, content] of fileEntries)
					if (regex.test(content))
						pushViolation(
							rule,
							filePath,
							`Forbidden pattern '${pattern}' matched in ${filePath}, violating rule: ${rule.text}`,
							fix,
						);
			} else {
				const textLower = rule.text.toLowerCase();
				for (const [kw, test, label, fix] of BUILTIN_FILE_CHECKS) {
					if (!textLower.includes(kw)) continue;
					for (const [filePath, content] of fileEntries)
						if (test(filePath, content))
							pushViolation(rule, filePath, `${label} in ${filePath}, violating rule: ${rule.text}`, fix);
				}
				if (textLower.includes("models.generated.ts")) {
					for (const filePath of input.changedFiles) {
						const norm = normalizeSlashes(filePath);
						if (norm === "models.generated.ts" || norm.endsWith("/models.generated.ts"))
							pushViolation(
								rule,
								filePath,
								`Direct change to generated file ${filePath} violates rule: ${rule.text}`,
								"Regenerate models.generated.ts via its generator instead of editing directly",
							);
					}
				}
			}
		}

		if (violations.length > 0) {
			const blocking = violations.findIndex(isBlockingViolation);
			if (blocking > 0) violations.unshift(...violations.splice(blocking, 1));
			return this.toValidationResult(violations, applicable.length, input.objectiveId, input.taskId);
		}
		if (semantic.length === 0) return this.toValidationResult([], applicable.length);

		// 2. System One judgment of rules marked checkable by their source.
		const judged = await this.judgeSemanticRules(semantic, phase, input.changedFiles, evidence, input.signal);
		const consequenceOf = new Map(semantic.map((rule) => [rule.rule_id, rule.consequence]));
		const obligations = judged.doubts.map((doubt) =>
			doubtObligation(doubt, phase, consequenceOf.get(doubt.ruleId) ?? "medium"),
		);
		const unavailable = judged.unavailable
			? `Project rule diagnostic: System One could not judge ${semantic.length} project rule(s): ${judged.unavailable}`
			: undefined;
		if (phase === "mutation" && judged.findings.length === 0 && judged.doubts.length > 0) {
			return {
				passed: true,
				violations: [],
				checkedRules: applicable.length,
				doubts: judged.doubts,
				...(unavailable ? { advisory: true, summaryEvent: unavailable } : {}),
			};
		}
		const result = this.toValidationResult(
			phase === "mutation" ? judged.findings : [...judged.findings, ...obligations],
			applicable.length,
			input.objectiveId,
			input.taskId,
			"verification",
		);
		return judged.doubts.length > 0 ? { ...result, doubts: judged.doubts } : result;
	}

	private async judgeSemanticRules(
		rules: readonly SemanticRule[],
		phase: RulePhase,
		changedFiles: readonly string[],
		change: unknown,
		signal: AbortSignal | undefined,
	): Promise<{ findings: RuleViolation[]; doubts: RuleDoubt[]; unavailable?: string }> {
		const unjudged = (reason: string) => ({
			findings: [],
			doubts: rules.map((rule) => ({ ruleId: rule.rule_id, text: rule.text, cause: "unavailable" as const })),
			unavailable: reason.slice(0, 500),
		});
		const engine = this.engine.getDecisionEngine();
		if (!engine) {
			return unjudged(
				this.engine.isSystemOneConfigured()
					? SYSTEM_ONE_NO_ENGINE_CAUSE
					: "no System One engine is configured for this session",
			);
		}
		let evaluation: Awaited<ReturnType<DecisionEngine["evaluate"]>>;
		try {
			evaluation = await engine.evaluate(
				semanticRuleProgram(rules, phase),
				{ phase, rules: rules.map((rule) => ({ id: rule.rule_id, text: rule.text })), changedFiles, change },
				{ consequence: maxConsequence(rules), signal },
			);
		} catch (error) {
			signal?.throwIfAborted();
			return unjudged(String(error instanceof Error ? error.message : error));
		}
		signal?.throwIfAborted();
		const read = readSemanticRules(rules, phase, evaluation.answers);
		noteDecisionTrace(engine, evaluation, {
			decision: `${phase}: ${read.findings.length} violated, ${read.doubts.length} undecided, ${rules.length - read.findings.length - read.doubts.length} held`,
			drove: [...read.findings, ...read.doubts].map((entry) => `violate::${entry.ruleId}`),
		});
		return read;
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
			return {
				passed: false,
				verificationRequired: true,
				violations,
				checkedRules,
				summaryEvent: `Verify project rule findings in this lane before continuing: ${violations
					.map((v) => v.explanation)
					.join("; ")
					.slice(0, 2000)}`,
			};
		}
		const first = violations[0]!;
		const effObjectiveId = objectiveId ?? "unknown";
		const repairWork: RuleRepairWork = {
			schema_version: "1.0",
			repair_id: `repair-${first.ruleId}-${Date.now()}`,
			objective_id: effObjectiveId,
			target_objective_id: effObjectiveId,
			target_task_id: taskId ?? `${effObjectiveId}-rule-repair`,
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
