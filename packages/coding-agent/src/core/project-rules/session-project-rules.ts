/** Root semantic project-rule wiring for a live session (GOVERNANCE_LIVE_PATHS.md, RCG-041..043, RCG-046). */
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { RULE_CONFLICT_NOTE } from "../../kernel/goal-policy-contracts.ts";
import { pathContains } from "../../kernel/utils/paths.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import { scanContextFileThreats, stripInvisibleUnicode } from "../security/context-threat-scanner.ts";
import type { OwnerRulePolicy } from "./durable-owner-rules.ts";
import { OWNER_RULE_JUDGED_PHASES, ownerRuleToSemanticRule } from "./durable-owner-rules.ts";
import {
	compileRulesFromText,
	type ProjectRuleEngine,
	SemanticProjectRuleController,
} from "./semantic-project-rule-controller.ts";
import {
	blocksRuleTransition,
	type CompletionRuleInput,
	type MutationRuleInput,
	type RulePhase,
	type RuleRepairWork,
	type RuleValidationResult,
	type SemanticRule,
	type TaskPostflightRuleInput,
} from "./types.ts";

export interface TrustedRuleSource {
	readonly path: string;
	readonly content: string;
}

export interface SessionProjectRulesDeps extends ProjectRuleEngine {
	readonly cwd: string;
	getTrustedRuleSources(): readonly TrustedRuleSource[];
	getOwnerRulePolicies(): readonly OwnerRulePolicy[];
	recordRepairWork(repair: RuleRepairWork): void;
	emitViolation?(result: RuleValidationResult): void;
}

const MAX_SCOPED_RULE_FILES = 32;
const MAX_RULE_FILE_EVIDENCE_BYTES = 32 * 1024;
const MAX_RULE_CHANGE_CHARS = 24 * 1024;

export const PROJECT_RULE_REPAIR_CUSTOM_TYPE = "project-rule-repair-work";

function tryRealpath(target: string, fallback: string): string {
	try {
		return realpathSync(target);
	} catch {
		return fallback;
	}
}

function loadScopedProjectRuleSources(cwd: string, trustedSources: readonly TrustedRuleSource[]): TrustedRuleSource[] {
	const resolvedCwd = tryRealpath(cwd, resolve(cwd));
	const trusted = trustedSources.some((s) => {
		const candidate = resolve(cwd, s.path);
		return pathContains(resolvedCwd, tryRealpath(candidate, candidate));
	});
	if (!trusted) return [];
	const out: TrustedRuleSource[] = [];
	const rulesDir = join(cwd, ".pi", "rules");
	try {
		const dirStat = lstatSync(rulesDir);
		const realRulesDir = !dirStat.isSymbolicLink() && dirStat.isDirectory() ? realpathSync(rulesDir) : "";
		if (!realRulesDir || !pathContains(resolvedCwd, realRulesDir)) return [];
		const entries = readdirSync(rulesDir)
			.filter((n) => n.endsWith(".md"))
			.sort()
			.slice(0, MAX_SCOPED_RULE_FILES);
		for (const name of entries) {
			const filePath = join(rulesDir, name);
			try {
				const stat = lstatSync(filePath);
				if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_RULE_FILE_EVIDENCE_BYTES) continue;
				const realFile = realpathSync(filePath);
				if (!pathContains(realRulesDir, realFile)) continue;
				const { cleaned } = stripInvisibleUnicode(readFileSync(realFile, "utf-8"));
				if (scanContextFileThreats(cleaned, "strict").length === 0) out.push({ path: filePath, content: cleaned });
			} catch {}
		}
	} catch {}
	return out;
}

/** Owns the live rule controller and transition hooks, recompiling lazily on source/policy changes. */
export class SessionProjectRules {
	private readonly deps: SessionProjectRulesDeps;
	private controller?: SemanticProjectRuleController;
	private compiledSignature?: string;
	private readonly queuedRepairs: RuleRepairWork[] = [];

	constructor(deps: SessionProjectRulesDeps) {
		this.deps = deps;
	}

	getRules(): readonly SemanticRule[] {
		return this.getController().rules;
	}

	getQueuedRepairWork(): readonly RuleRepairWork[] {
		return [...this.queuedRepairs];
	}

	private getController(): SemanticProjectRuleController {
		const sources = this.deps.getTrustedRuleSources();
		const allSources = [...sources, ...loadScopedProjectRuleSources(this.deps.cwd, sources)];
		const policies = this.deps.getOwnerRulePolicies();
		const signature = sha256Json({
			sources: allSources.map((source) => [source.path, source.content]),
			policies: policies.map((policy) => [policy.id, policy.revision]),
		});
		if (this.controller && this.compiledSignature === signature) return this.controller;

		const rules = [
			...allSources.flatMap((source) => compileRulesFromText(source.content, source.path)),
			...policies.flatMap((policy) =>
				OWNER_RULE_JUDGED_PHASES.map((phase) => ownerRuleToSemanticRule(policy, phase)),
			),
		];
		this.controller = new SemanticProjectRuleController(rules, this.deps);
		this.compiledSignature = signature;
		return this.controller;
	}

	private async evaluate(
		phase: RulePhase,
		input: MutationRuleInput | TaskPostflightRuleInput | CompletionRuleInput,
		record = true,
	): Promise<RuleValidationResult> {
		const result = await this.getController().validate(phase, input);
		input.signal?.throwIfAborted();
		if (!record || (result.passed && !result.advisory)) return result;
		if (result.repairWork) {
			this.queuedRepairs.push(result.repairWork);
			this.deps.recordRepairWork(result.repairWork);
		}
		if (result.advisory || blocksRuleTransition(result)) this.deps.emitViolation?.(result);
		return result;
	}

	/** Tool-gate verdict on a mutation under the owner's rule authority. Unsettled semantic rules never block. */
	async acceptMutation(
		input: { toolName: string; changedFiles: readonly string[]; patch?: string },
		authority: "unset" | "ask" | "user" | "written",
	): Promise<{ blocked: boolean; explanation?: string; repairId?: string; note?: string }> {
		if (authority === "user") return { blocked: false };
		const result = await this.validateMutation(input, { record: authority !== "ask" });
		if (!blocksRuleTransition(result)) {
			const doubts = result.doubts ?? [];
			if (doubts.length === 0) return { blocked: false };
			return {
				blocked: false,
				note: `[project rules] System One did not settle whether this change follows ${doubts.length === 1 ? "this rule" : "these rules"}; check the change against ${doubts.length === 1 ? "it" : "them"} before relying on it:\n${doubts.map((doubt) => `- ${doubt.text}`).join("\n")}`,
			};
		}
		if (authority === "ask") return { blocked: true, explanation: RULE_CONFLICT_NOTE };
		return { blocked: true, explanation: result.violations[0]?.explanation, repairId: result.repairWork?.repair_id };
	}

	/** RCG-041: mutation acceptance. */
	async validateMutation(
		input: Omit<MutationRuleInput, "fileContents" | "boundedDiffEvidence"> & { toolName?: string; patch?: string },
		options?: { record?: boolean },
	): Promise<RuleValidationResult> {
		const { toolName, patch, ...ruleInput } = input;
		const fileContents = this.readChangedFiles(input.changedFiles);
		return this.evaluate(
			"mutation",
			{
				...ruleInput,
				fileContents,
				boundedDiffEvidence: boundedChange(patch ?? input.diffContent, fileContents, toolName === "write"),
			},
			options?.record,
		);
	}

	validateTaskPostflight(input: TaskPostflightRuleInput): Promise<RuleValidationResult> {
		return this.evaluate("task_postflight", input);
	}

	validateCompletion(input: CompletionRuleInput, options?: { record?: boolean }): Promise<RuleValidationResult> {
		return this.evaluate("completion", input, options?.record);
	}

	private readChangedFiles(changedFiles: readonly string[]): Record<string, string> {
		const contents: Record<string, string> = {};
		for (const file of changedFiles) {
			const absolute = isAbsolute(file) ? file : join(this.deps.cwd, file);
			try {
				const text = readFileSync(absolute, "utf-8");
				contents[relative(this.deps.cwd, absolute) || file] = text.slice(0, MAX_RULE_FILE_EVIDENCE_BYTES);
			} catch {
				// Absent from deterministic pass when unreadable; semantic pass still sees its path.
			}
		}
		return contents;
	}
}

function boundedChange(
	patch: string | undefined,
	fileContents: Record<string, string>,
	created: boolean,
): Record<string, unknown> {
	if (patch !== undefined) {
		return { patch: patch.slice(0, MAX_RULE_CHANGE_CHARS), truncated: patch.length > MAX_RULE_CHANGE_CHARS };
	}
	let remaining = MAX_RULE_CHANGE_CHARS;
	let truncated = false;
	const files: { path: string; content: string }[] = [];
	for (const [path, content] of Object.entries(fileContents)) {
		const kept = content.slice(0, Math.max(0, remaining));
		if (kept.length < content.length) truncated = true;
		remaining -= kept.length;
		files.push({ path, content: kept });
	}
	return { [created ? "createdFiles" : "filesAfterChange"]: files, truncated };
}
