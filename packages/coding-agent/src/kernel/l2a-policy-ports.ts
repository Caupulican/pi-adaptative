/** Pure L0 policy, reporting-admission, trace, and completion ports consumed by L2A without L2B/L3/L4 edges. */

import type { TSchema } from "typebox";
import type { CapabilityEnvelope } from "./autonomy-contracts.ts";
import type { DecisionOptions, SemanticDecisionEngine } from "./decision/engine.ts";
import type { DecisionEvaluation } from "./decision/evaluation.ts";
import { isDecisivelyFalse, isDecisivelyTrue, type NoulDirection, noulProbability } from "./decision/noul.ts";
import type { YesNoFamily } from "./decision/thresholds.ts";
import type { ExecutionPathAuthority } from "./execution-context.ts";
import type { TimerPort } from "./timer-port.ts";

export type RepoTier = "personal" | "shared" | "client";

export interface RepoTierRule {
	readonly tier: RepoTier;
	readonly matchPaths?: readonly string[];
	readonly matchRemotes?: readonly string[];
}

export interface RepoTierOverride {
	readonly path: string;
	readonly tier: RepoTier;
}

export interface RepoTiersManifest {
	readonly schemaVersion: 1;
	readonly defaultTier: RepoTier;
	readonly precedence: readonly ("overrides" | "client" | "shared" | "personal" | "defaultTier")[];
	readonly rules: readonly RepoTierRule[];
	readonly overrides: readonly RepoTierOverride[];
}

export const OWNER_RULE_SCHEMA_VERSION = "1.0" as const;
export type OwnerRulePhase = "build" | "adapt" | "verify" | "deliver";
export type OwnerForbiddenPractice =
	| "tdd_workflow"
	| "full_suite_per_edit"
	| "full_repo_gate_per_edit"
	| "repeated_expensive_green_validation"
	| "local_test_execution_without_request";

export type OwnerPreferredPractice =
	| "targeted_compile_or_typecheck"
	| "smallest_factual_probe"
	| "batched_implementation"
	| "milestone_validation";

export interface OwnerRulePolicy {
	readonly schema_version: typeof OWNER_RULE_SCHEMA_VERSION;
	readonly id: string;
	readonly source_message_id?: string;
	readonly original_text: string;
	readonly normalized_rule: string;
	readonly phases: readonly OwnerRulePhase[];
	readonly consequence: "low" | "medium" | "high" | "critical";
	readonly forbid: readonly OwnerForbiddenPractice[];
	readonly prefer: readonly OwnerPreferredPractice[];
	readonly allow: readonly string[];
	readonly broad_verification_phases: readonly OwnerRulePhase[];
	readonly revision: number;
	readonly created_at: string;
	readonly updated_at: string;
}

export const REPORTING_REQUIREMENT_INSTRUCTION =
	"Does the stated preference specify how an answer to the owner should be written or presented? Include conditional requirements, answers in a named language and units on estimates.";

export const REPORTING_REQUIREMENT_CRITERIA = {
	true: "The owner specifies the language, wording, units, evidence or format that must appear in a reply, possibly only for a particular subject.",
	false: "The owner gives a personal fact, implementation instruction, scheduling preference, or requirement about code, documents or another artifact without prescribing how the assistant reports to the owner.",
};

export type ReportingRequirementClassification = "yes" | "no" | "ambiguous" | "unavailable";

export interface ReportingRequirementAdmission {
	readonly preference: string;
	readonly assessment?: ReportingRequirementClassification;
	assertCurrent?(): void;
}

export type ReportingRequirementClassifier = (
	input: ReportingRequirementAdmission,
	signal?: AbortSignal,
) => Promise<boolean | undefined>;

/** Classify a raw noul answer as decisively yes, decisively no, ambiguous, or unavailable. */
export function reportingRequirementClassification(answer: unknown): ReportingRequirementClassification {
	const probability = noulProbability(answer);
	if (probability === undefined) return "unavailable";
	const value = { noul: probability };
	return isDecisivelyTrue(value) ? "yes" : isDecisivelyFalse(value) ? "no" : "ambiguous";
}

export const RULE_CONFLICT_NOTE =
	"RULE CONFLICT: this request differs from AGENTS.md or a standing user rule. Ask the user which holds. The user is above AGENTS.md once they choose.";

export const RULE_SETTLED_USER_NOTE =
	"RULE SETTLEMENT: the user handed this off. System One settled it on the user's request, above the written rule.";

export const RULE_SETTLED_WRITTEN_NOTE =
	"RULE SETTLEMENT: the user handed this off. System One settled it on the written rule.";

/** A code gate on the way to a decision: what it read, and whether it was the one that decided. */
export interface SemanticTraceGate {
	readonly id: string;
	readonly result: string;
	readonly decided: boolean;
}

/** One System One judgment as code read it. */
export interface SemanticTraceJudgment {
	readonly id: string;
	readonly kind: "yes_no" | "choice" | "score" | "set";
	/** Yes/no: P(true). Choice: P(chosen option). Score: the boundary mass the decision read. */
	readonly p?: number;
	/** What the reading settled: a noul band, a Choice act reading, a Score reading, or `unasked`. */
	readonly band?: string;
	readonly selected?: string;
	readonly runnerUp?: { readonly option: string; readonly p: number };
	/** This judgment drove the result. */
	readonly drove?: boolean;
	/**
	 * Yes/no: the family whose cuts the consumer read it under, and the end it required. With `p` they let a
	 * changed cut re-decide the row offline; `band` is then the consumer's band, not the engine's default.
	 */
	readonly family?: YesNoFamily;
	readonly direction?: NoulDirection;
}

/** How a consumer reads one yes/no judgment: the family's cuts and the end it requires. */
export interface SemanticTraceReading {
	readonly family: YesNoFamily;
	readonly direction: NoulDirection;
}

/**
 * One decision, diagnosable: the gates code applied, the judgments with their probabilities (which one
 * drove it), and the code-computed facts. With it "was the judgment wrong, or the rule?" has an answer.
 */
export interface SemanticDecisionTrace {
	readonly decision: string;
	readonly gates?: readonly SemanticTraceGate[];
	readonly judgments?: readonly SemanticTraceJudgment[];
	readonly facts?: readonly string[];
	/** The ordered decision exit that fired (for example `steer`, `doubt`, `sound`, `proceed`, `confirm`). */
	readonly exit?: string;
	/** The judgments were reused (a certificate or answer cache), not asked again. */
	readonly cached?: boolean;
}

export interface BoundedCompletion {
	text: string;
	costUsd: number;
	stopReason: string;
}

export type BoundedCompletionFailureStatus = "canceled" | "timeout" | "failed" | "budget_exhausted";

export interface BoundedCompletionOutcome {
	/** Present when the executor settled; may coexist with `failure` when an abort raced the result. */
	completion?: BoundedCompletion;
	failure?: { status: BoundedCompletionFailureStatus; reasonCode: string; detail?: string };
}

export interface BoundedCompletionRequest {
	/** Wall-clock budget in milliseconds; 0 disables. */
	maxWallClockMs: number;
	timers?: TimerPort;
	/** External cancellation (e.g. session disposal). */
	signal?: AbortSignal;
	execute: (signal: AbortSignal) => Promise<BoundedCompletion>;
}

/**
 * One structured judgment: the instructions, the program and the state as data. The program is the stable
 * part of a judgment of its kind and comes first, so the request prefix through it can be cached.
 */
export interface StructuredJudgmentRequest {
	readonly systemPrompt: string;
	readonly program: string;
	readonly state: string;
}

/** A language-model transport that returns the submitted arguments, or throws; it never invents them. */
export interface LlmCompletionRunner {
	readonly requestLifecycle?: true;
	readonly requestBudget?: true;
	/** Estimated state tokens one judgment can carry beside its instructions and answer. */
	readonly maxStateTokens: number;
	judge(
		request: StructuredJudgmentRequest,
		options?: Pick<DecisionOptions, "budget" | "origin" | "onRequestAdmitted" | "signal">,
	): Promise<unknown>;
}

export interface PlanRequestBoundOptions {
	/** The caller's signal: its abort ends the request and propagates as a throw. */
	readonly caller?: AbortSignal;
	/** A wider bound (a whole review) that ends the request as expired. */
	readonly deadline?: AbortSignal;
	readonly timeoutMs?: number;
	readonly timers?: TimerPort;
}

export interface CompactionLifecycleSnapshot {
	readonly latestCompactionEntryId?: string;
	readonly committedOutcome?: "success" | "fallback";
	readonly committedCause?: unknown;
}

export interface CompactionEndFields {
	readonly terminalOutcome: "success" | "fallback" | "failure" | "cancelled";
	readonly terminalError: string | undefined;
	readonly invalidSuccess: boolean;
	readonly extra: { readonly compactionEntryId?: string; readonly error?: string } | undefined;
}

export interface GatedWriteOutcomeContract {
	proposalId: string;
	kind: string;
	layer: string;
	action: string;
	reasonCode: string;
	summary: string;
	partial?: boolean;
	detail?: string;
}

export interface L2aPolicyRuntimePort {
	runBoundedCompletion(args: BoundedCompletionRequest): Promise<BoundedCompletionOutcome>;
	isPathWithinEnvelope(
		envelope: CapabilityEnvelope,
		rawPath: string,
		cwd: string,
		scopeCwd?: string,
		pathAuthority?: ExecutionPathAuthority,
	): boolean;
	loadRepoTiersManifest(agentDir: string): RepoTiersManifest | undefined;
	isLocalTestOnDemandActive(input: {
		ownerRules: readonly OwnerRulePolicy[];
		agentDir?: string;
		globalAgentsText?: string;
		setting?: boolean;
	}): boolean;
	normalizeOwnerRule(text: string, sourceMessageId?: string): OwnerRulePolicy | undefined;
	redactSecrets(text: string, userKeys?: readonly string[]): string;
	withinPlanRequestBound<T>(
		ask: (signal: AbortSignal) => Promise<T>,
		options?: PlanRequestBoundOptions,
	): Promise<T | undefined>;
	traceJudgmentsFromEvaluation(evaluation: DecisionEvaluation, drove?: readonly string[]): SemanticTraceJudgment[];
	noteDecisionTrace(
		engine: { noteTrace?(evaluationId: string, trace: SemanticDecisionTrace): void } | undefined,
		evaluation: { readonly evaluationId?: string; readonly judgments?: readonly SemanticTraceJudgment[] },
		trace: {
			readonly decision: string;
			readonly drove?: readonly string[];
			readonly facts?: readonly string[];
			readonly exit?: string;
			readonly read?: (judgmentId: string) => SemanticTraceReading | undefined;
		},
	): void;
	createStructuredLlmDecisionEngine(modelRef: string, runner: LlmCompletionRunner): SemanticDecisionEngine;
	structuredJudgmentSubmissionSchema: TSchema;
	resolveCompactionEndFields(
		lifecycle: CompactionLifecycleSnapshot,
		outcome: "success" | "fallback" | "failure" | "cancelled",
		error: unknown,
		boundError: (err: unknown) => string,
	): CompactionEndFields;
}

let registeredPolicyPort: L2aPolicyRuntimePort | undefined;

/** Register the L2B/L4 policy runtime adapter implementing {@link L2aPolicyRuntimePort}. */
export function registerL2aPolicyRuntimePort(port: L2aPolicyRuntimePort): void {
	registeredPolicyPort = port;
}

export function getL2aPolicyRuntimePort(): L2aPolicyRuntimePort {
	if (!registeredPolicyPort) {
		throw new Error(
			"L2A policy runtime port is not registered (bind L2B/L4 adapters via registerL2aPolicyRuntimePort).",
		);
	}
	return registeredPolicyPort;
}

const KEYWORD_STOPWORDS = new Set(
	"the a an and or of for to with when use using from into this that skill task work working project agent agents code files file in on by as is are be do not should about".split(
		" ",
	),
);

/** Tokenize text into unique lowercased keywords excluding short tokens and stopwords. */
export function tokenizeKeywords(text: string): string[] {
	return [
		...new Set(
			text
				.toLowerCase()
				.replace(/[^a-z0-9:-]+/g, " ")
				.split(/\s+/)
				.filter((token) => token.length >= 3 && !KEYWORD_STOPWORDS.has(token)),
		),
	];
}

/** Jaccard similarity between two keyword arrays. */
export function jaccardKeywords(a: string[], b: string[]): number {
	if (a.length === 0 || b.length === 0) return 0;
	const setA = new Set(a);
	const setB = new Set(b);
	let intersection = 0;
	for (const item of setA) if (setB.has(item)) intersection++;
	const union = new Set([...a, ...b]).size;
	return union === 0 ? 0 : intersection / union;
}
