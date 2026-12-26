import type { RepairWorkRef as RepairWork } from "../../kernel/goal-policy-contracts.ts";

export type RulePhase = "mutation" | "task_postflight" | "completion";
export type RuleConsequence = "low" | "medium" | "high" | "critical";
/**
 * Who checks a rule: code (`deterministic`), System One on the evidence of its phase (`semantic`, only a rule its source
 * marks as checkable), or nobody (`guidance`: standing text the model already reads, which no change can be judged against).
 */
export type RuleOwner = "deterministic" | "semantic" | "guidance";

export interface RuleSource {
	readonly path: string;
	readonly line?: number | null;
	readonly digest?: string | null;
}

export interface SemanticRule {
	readonly schema_version: "1.0";
	readonly rule_id: string;
	readonly source: RuleSource;
	readonly text: string;
	readonly scope?: readonly string[];
	readonly phase: RulePhase;
	readonly consequence: RuleConsequence;
	readonly owner: RuleOwner;
	readonly enabled: boolean;
	readonly deterministic_check?: {
		readonly type?: string;
		readonly pattern?: string;
		readonly file_glob?: string;
	};
	readonly check?: (input: MutationRuleInput) => Promise<RuleViolation | undefined> | RuleViolation | undefined;
}

export interface RuleViolation {
	readonly ruleId: string;
	readonly phase: RulePhase;
	readonly consequence: RuleConsequence;
	readonly explanation: string;
	readonly targetFile?: string;
	readonly line?: number;
	readonly suggestedFix?: string;
}

export interface RuleRepairWork extends RepairWork {
	readonly target_objective_id?: string;
	readonly target_task_id?: string;
	readonly kind?: string;
	readonly instructions?: string;
	readonly blocking?: boolean;
	readonly required_verifications?: readonly string[];
	readonly suggested_expert?: {
		readonly role: string;
		readonly routing_band: string;
	};
}

/** A semantic rule System One did not settle either way (an undecided answer, no answer, or no evaluation). */
export interface RuleDoubt {
	readonly ruleId: string;
	readonly text: string;
	readonly cause: "undecided" | "unavailable";
}

export interface RuleTransitionResult {
	readonly passed: boolean;
	/** Evaluator unavailability is diagnostic and cannot manufacture repair work. */
	readonly advisory?: boolean;
	/** An answered concern must be verified in the receiving lane before affected work continues. */
	readonly verificationRequired?: boolean;
	readonly violations: readonly { consequence: string; explanation: string }[];
}

export interface RuleValidationResult extends RuleTransitionResult {
	/** Rules a mutation stands against unsettled: the change is kept and the receiving agent checks them. */
	readonly doubts?: readonly RuleDoubt[];
	readonly violations: readonly RuleViolation[];
	readonly checkedRules: number;
	readonly repairWork?: RuleRepairWork;
	readonly summaryEvent?: string;
}

export function isBlockingViolation(violation: { consequence: string }): boolean {
	return violation.consequence === "critical" || violation.consequence === "high";
}

/** A candidate pauses affected work for verification. Established violations require repair. */
export function blocksRuleTransition(result: RuleTransitionResult): boolean {
	return (
		!result.passed &&
		!result.advisory &&
		(result.verificationRequired === true || result.violations.some(isBlockingViolation))
	);
}

export type RuleFileScanResult = "match" | "clean" | "unavailable";
export type RuleFileScanFn = (
	filePath: string,
	test: (chunk: string) => boolean | RuleFileScanResult,
) => RuleFileScanResult;

export interface MutationRuleInput {
	readonly objectiveId?: string;
	readonly taskId?: string;
	readonly cwd?: string;
	readonly toolName?: string;
	readonly changedFiles: readonly string[];
	readonly missingFiles?: readonly string[];
	readonly truncatedFiles?: readonly string[];
	readonly diffContent?: string;
	readonly boundedDiffEvidence?: string | Record<string, unknown>;
	readonly fileContents?: Record<string, string>;
	readonly scanFile?: RuleFileScanFn;
	readonly signal?: AbortSignal;
}

export interface TaskPostflightRuleInput {
	readonly objectiveId: string;
	readonly taskId: string;
	readonly cwd?: string;
	readonly changedFiles: readonly string[];
	readonly fileContents?: Record<string, string>;
	readonly missingFiles?: readonly string[];
	readonly truncatedFiles?: readonly string[];
	readonly deletedFiles?: readonly string[];
	readonly artifacts?: readonly unknown[];
	readonly boundedDiffEvidence?: string | Record<string, unknown>;
	readonly coverageIncomplete?: boolean;
	readonly scanFile?: RuleFileScanFn;
	readonly signal?: AbortSignal;
}

export interface CompletionRuleInput {
	readonly objectiveId: string;
	readonly cwd?: string;
	readonly changedFiles: readonly string[];
	readonly fileContents?: Record<string, string>;
	readonly missingFiles?: readonly string[];
	readonly truncatedFiles?: readonly string[];
	readonly deletedFiles?: readonly string[];
	readonly evidence?: readonly unknown[];
	readonly boundedDiffEvidence?: string | Record<string, unknown>;
	readonly coverageIncomplete?: boolean;
	readonly scanFile?: RuleFileScanFn;
	readonly signal?: AbortSignal;
}
