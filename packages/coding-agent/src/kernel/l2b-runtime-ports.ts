/** Pure L0 structural contracts and runtime port registry replacing L2B -> L2A/L3/L4/L5 edges. */

import type { StopReason, Usage } from "@caupulican/pi-ai";
import type { WorkerCommandReceipt, WorkerReportCheck, WorkerSubmittedReport } from "./autonomy-contracts.ts";
import type { NoulReading } from "./decision/noul.ts";
import type {
	DeliveryAdmission,
	DeliveryInitialGitGrant,
	DeliveryInitialReleaseGrant,
	DeliveryIntent,
} from "./delivery-intent.ts";
import type { GoalEvidenceRef, GoalStateRef } from "./goal-policy-contracts.ts";
import type { ArtifactStore } from "./l2b-context-ports.ts";
import type { OrdinaryReportingRequirements, OrdinaryReportingVerdict, OwnerDraftViewRef } from "./l2b-tool-ports.ts";
import type { TaskRuntimeProjectionRef, ToolCapabilityManifest } from "./orchestration-contracts.ts";
import type { SessionEntry } from "./session/session-entries.ts";
import type { LiveRunOrigin } from "./turn-origin.ts";
import type { TurnOriginRecord } from "./turn-origin-stamp.ts";
import type { Outcome, OutcomeAssurance, OutcomeStatus } from "./worker-outcome-contract.ts";

/* ── Pure L0 constants shared across L2B and L3/L4 ── */
export const OUTWARD_DRAFT_CUSTOM_TYPE = "pi_outward_draft";
/** A kept draft's later state (`OutwardDraftStateRecord`), apart from the drafts themselves. */
export const OUTWARD_DRAFT_STATE_CUSTOM_TYPE = "pi_outward_draft_state";
export const MAX_OPTIONAL_TOOL_INTENT_TOOLS = 32;
export const MAX_OPTIONAL_TOOL_REQUEST_CHARACTERS = 4_000;
/** Most candidates a vote judges; a vote with more reads all. */
export const VOTE_CANDIDATE_LIMIT = 8;
export const WORKER_TASK_FIT_ADEQUATE_ID = "worker_task_fit_adequate";
export const WORKER_TASK_FIT_SUFFICIENT_ID = "worker_task_fit_sufficient";
export const EMPTY_ATTEMPT_USAGE: BilledUsageRef = {
	inputTokens: 0,
	outputTokens: 0,
	cacheReadTokens: 0,
	cacheWriteTokens: 0,
	totalTokens: 0,
	costUsd: 0,
};

/* ── Narrow structural types ── */
export type ObjectiveInterruptionReason =
	| "session_disposed"
	| "session_replaced"
	| "goal_replaced"
	| "goal_changed"
	| "continuation_changed";

/** Who decided on a draft from an owner channel: the channel, the sender's digest, the delivery ref, the event's digest. */
export interface OwnerDecisionByRecord {
	readonly channel: string;
	readonly senderDigest: string;
	readonly ref: string;
	readonly eventDigest: string;
}

/** A kept draft's recorded state. `released` is written at the start of the matching terminal or approved call; `approved` and `denied` are the owner's answers from an owner channel. Dismissal and expiry are not written: they follow from the branch and the clock. */
export type OutwardDraftStateRecord =
	| {
			readonly version: 1;
			readonly id: string;
			readonly state: "released";
			readonly at: string;
			readonly alsoReleased?: readonly string[];
	  }
	| {
			readonly version: 1;
			readonly id: string;
			readonly state: "approved";
			readonly at: string;
			readonly callDigest: string;
			readonly by: OwnerDecisionByRecord;
	  }
	| {
			readonly version: 1;
			readonly id: string;
			readonly state: "denied";
			readonly at: string;
			readonly by: OwnerDecisionByRecord;
	  };

export interface OutwardDraftStateViewRef {
	readonly record: {
		readonly version: 1;
		readonly id: string;
		readonly operationsDigest: string;
		readonly requestEntryId?: string;
		readonly toolName: string;
		readonly operations: readonly { readonly class: string; readonly operation: string; readonly reason: string }[];
		readonly origin: TurnOriginRecord;
		readonly preparedAt: string;
		readonly callDigest?: string;
		readonly rendering?: string;
		readonly ownerSender?: string;
		readonly purpose?: unknown;
	};
	readonly state: OwnerDraftViewRef["state"];
	readonly unexpiredState: Exclude<OwnerDraftViewRef["state"], "expired">;
	readonly approval?: { readonly callDigest: string; readonly by: OwnerDecisionByRecord };
}
export interface CapabilityGatewayRef {
	checkToolCallEligibility(manifest: ToolCapabilityManifest, toolName: string, args: unknown, facts?: unknown): void;
	assertBudgetAvailable(toolName: string): void;
	authorizeToolCall(manifest: ToolCapabilityManifest, toolName: string, args: unknown, facts?: unknown): void;
}
export interface BilledUsageRef {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	costUsd: number;
	meteredCostUsd?: number;
	inputCostUsd?: number;
	outputCostUsd?: number;
	cacheReadCostUsd?: number;
	cacheWriteCostUsd?: number;
}
export interface SessionCostSummaryRef {
	ownCost: number;
	subagentCost: number;
	subagentReports: number;
	historySummaryCost: number;
	historySummaryReports: number;
	currentCost: number;
	todayCost: number;
	todayOwnCost: number;
	todaySubagentCost: number;
	todayHistorySummaryCost: number;
}
export interface JoinResultRef {
	readonly v: 1;
	readonly kind: string;
	readonly outcome: Outcome;
	readonly members: readonly {
		readonly nodeId: string;
		readonly status: OutcomeStatus;
		readonly outcomeId: string;
		readonly report?: string;
	}[];
	readonly coverage: Readonly<Record<string, boolean>>;
	readonly winner?: string;
	readonly conflicts: readonly {
		readonly kind: "finding" | "file";
		readonly between: readonly string[];
		readonly detail: string;
	}[];
	readonly changedFiles: readonly string[];
	readonly gaps: readonly string[];
	readonly artifact: string;
	readonly stakes?: "low" | "elevated" | "high";
}
export interface OptionalToolIdentity {
	readonly toolName: string;
	readonly sourcePath: string;
}

export interface OptionalToolCandidate extends OptionalToolIdentity {
	readonly aliases: readonly string[];
}

export interface OptionalToolIntent {
	readonly version: 1;
	/**
	 * `paused`: the owner's latest words are still being classified. `unresolved`: the host asked and got
	 * no usable answer (outage, no evaluator, uncertain or sub-threshold judgment). `classified`: the
	 * owner's intent for each optional tool is known.
	 */
	readonly status: "paused" | "unresolved" | "classified";
	readonly taskRequest: string;
	/** The tools the owner asked for by name or by what they provide; a record, not a permission. */
	readonly allowedTools: readonly OptionalToolIdentity[];
	/**
	 * Classified intents only: tools the owner forbade or withdrew. The only tools the gate blocks: the
	 * owner cannot list the tools a task will need, so a tool they neither asked for nor forbade runs.
	 */
	readonly revokedTools?: readonly OptionalToolIdentity[];
	readonly pendingRequests?: readonly string[];
	readonly resumeIntent?: OptionalToolIntent;
}

export interface OptionalToolRequestContext {
	readonly candidates: readonly OptionalToolCandidate[];
	readonly previous: OptionalToolIntent | undefined;
	readonly pendingRequests?: readonly string[];
}

export interface EditRef {
	oldText: string;
	newText: string;
	range?: { startLine: number; endLine: number };
}
export interface FffSearchBackendRef {
	peekFinder?(root: string):
		| {
				isDestroyed: boolean;
				glob(
					pattern: string,
					options: { pageSize: number },
				): { ok: true; value: { items: readonly { relativePath: string }[] } } | { ok: false };
		  }
		| undefined;
}
export interface QuestionDefRef {
	type: "boolean" | "choice" | "score";
	instructions: string;
	criteria?: Readonly<Record<string, string>> | readonly string[];
	true?: string;
	false?: string;
}
export type OrdinaryWorkJudgmentRef =
	| "fulfilled"
	| "actionable"
	| "report_ready"
	| "report_review_needed"
	| "waiting"
	| "owner_needed"
	| "unverified";
export type OrdinaryWorkReviewGateRef =
	| Exclude<OrdinaryWorkJudgmentRef, "actionable" | "report_ready" | "report_review_needed">
	| "review"
	| "limited";
export interface OrdinaryWorkStopEvidenceRef {
	readonly reporting?: OrdinaryReportingRequirements;
	readonly latestOwnerRequest?: string;
	readonly isCurrentOwnerQuote?: (quote: string) => boolean;
	readonly request: string;
	readonly answer: string;
	/** Earlier replies after the last owner input, oldest first. Context only, never receipts or grants. */
	readonly earlierAnswers?: readonly string[];
	readonly receipts: string;
	readonly hasCompleteReceipt: boolean;
	readonly hostFacts: {
		readonly interrupted: boolean;
		readonly terminalStopReason: StopReason | "missing";
		readonly finalAnswerPresent: boolean;
		readonly foregroundCallsSettled: true;
		readonly foregroundReceipts: { readonly recorded: number; readonly included: number };
		readonly backgroundReports: { readonly recorded: number; readonly included: number };
		/** workers_reported covers every worker this request launched. not_checked means no task runtime.
		 * Detached tools are never inventoried here. */
		readonly pendingBackgroundWork: "workers_reported" | "not_checked";
	};
	readonly receiptSources?: readonly {
		readonly callId: string;
		readonly receiptStart: number;
		readonly resultStart: number;
		readonly resultEnd: number;
	}[];
}
/** One criterion's reading: met (the Score mass at level 2 or above reaches the meet cut), failed, or open. */
export type RubricReading = "meets" | "fails" | "open";

/** One candidate's readings: its evidence sufficiency, and one reading per criterion in the vote's criterion order. */
export interface CandidateReading {
	readonly memberId: string;
	readonly sufficient: NoulReading;
	readonly criteria: readonly RubricReading[];
}

export type VoteExit =
	| { readonly kind: "too_many" }
	| { readonly kind: "V0_unjudged" }
	| { readonly kind: "V1_divergent" }
	| { readonly kind: "V2_evidence_open"; readonly members: readonly string[]; readonly gaps: readonly string[] }
	| { readonly kind: "V4_winner"; readonly memberId: string }
	| { readonly kind: "V5_choose"; readonly eligible: readonly string[] }
	| { readonly kind: "V6_none_eligible"; readonly gaps: readonly string[] };

/** A supported winner or the reasons the root must decide from the candidate reports. */
export type VoteStep =
	| { readonly kind: "winner"; readonly memberId: string }
	| { readonly kind: "read_all"; readonly gaps: readonly string[] };

export interface PlanNodeSpecRef {
	readonly id: string;
	readonly intent: string;
	readonly writeScope: readonly string[];
	readonly join?: { readonly criterion?: string; readonly criteria?: readonly string[] };
}
export interface PlanRecordRef {
	readonly planId: string;
	readonly nodes: readonly PlanNodeSpecRef[];
}
export interface PlanRuntimeStateRef {
	readonly record: unknown;
	readonly nodes: Readonly<Record<string, unknown>>;
	readonly retired: readonly unknown[];
}
export type PacketReportRef = (taskId: string, attemptId: string | undefined) => WorkerSubmittedReport | undefined;
export interface PlanStepEvidenceRef {
	readonly memberId: string;
	readonly packet: {
		readonly nodeId: string;
		readonly status: OutcomeStatus;
		readonly changedFiles: readonly string[];
		readonly uncovered: readonly string[];
		readonly remaining: readonly string[];
		readonly findings: readonly { readonly summary: string; readonly cites: readonly string[] }[];
		readonly receipts: readonly {
			readonly command: string;
			readonly exitCode?: number;
			readonly outcome: "passed" | "failed" | "unknown";
		}[];
		readonly assurance: OutcomeAssurance;
		readonly excerpt: string;
	};
	readonly changes: readonly { readonly file: string; readonly what: string }[];
}
export type GoalWithCorrectionRef = GoalStateRef & { readonly ownerCorrection?: { readonly ownerEntryId: string } };
export interface L2bRuntimePort {
	compileDeliveryIntent(input: {
		grantCommit: boolean;
		grantPush: boolean;
		grantTag: boolean;
		grantPublish: boolean;
		grantGithubRelease: boolean;
		deployTargets: readonly string[];
		git?: DeliveryInitialGitGrant;
		release?: DeliveryInitialReleaseGrant;
		admission?: DeliveryAdmission;
	}): DeliveryIntent;
	isCapabilityGatewayDeniedError(
		error: unknown,
	): error is Error & { readonly status: string; readonly reasonCode: string };
	usageDeltaFromProviderUsage(value: Usage): BilledUsageRef;
	deriveWorkerTaskLabel(instructions: string, fallback: string): string;
	isWorkerReceiptAnchorCurrent(manager: unknown, anchor: unknown): boolean;
	outwardDraftStates(
		branch: readonly SessionEntry[],
		liveOwnerTyped: boolean,
		context?: {
			readonly liveRun?: LiveRunOrigin;
			isApprovalDeliveryPending?(ref: string): boolean;
			readonly nowMs?: number;
		},
	): OutwardDraftStateViewRef[];
	outwardOperationsDigest(toolName: string, operations: readonly unknown[]): string;
	ownerDraftView(state: OutwardDraftStateViewRef): OwnerDraftViewRef;
	collectMutatedPaths(toolName: string, args: Record<string, unknown>): readonly string[];
	formatStatusCostSummary(summary: SessionCostSummaryRef): string;
	emergencyStopPath(agentDir: string): string;
	workerToolAdapterForbiddenNames(): ReadonlySet<string>;
	joinStepGaps(members: JoinResultRef["members"]): string[];
	producingCommand(call: { readonly name: string; readonly arguments?: Record<string, unknown> }): string | undefined;
	pythonCallLanguage(call: {
		readonly name: string;
		readonly arguments?: Record<string, unknown>;
	}): "python" | "python-file" | undefined;
	receiptAlias(receipt: WorkerCommandReceipt): string;
	workerCommandOutcome(receipt: WorkerCommandReceipt): "passed" | "failed" | undefined;
	workerCommandReceiptId(requestId: string, toolCallId: string): string;
	isWorkerStaticCheck(tool: string, args: unknown): boolean;
	commandReceiptFor(input: {
		requestId: string;
		toolCallId: string;
		toolName: string;
		args: unknown;
		isError: boolean;
		result: { content?: readonly { type: string; text?: string }[]; details?: unknown };
	}): WorkerCommandReceipt | undefined;
	resolvedCheckReceipt(
		check: WorkerReportCheck,
		receipts: readonly WorkerCommandReceipt[],
	): { readonly receipt: WorkerCommandReceipt; readonly outcome: "passed" | "failed" } | undefined;
	legacyBotSystemOneEvidenceDir(agentDir: string, orchestrationHome: unknown): string | undefined;
	botHomeOf(agentDir: string, agentId: string): { readonly dir: string };
	createFileArtifactStore(options: { baseDir: string }): ArtifactStore;
	withSessionBundleAdmission<T>(home: unknown, parentSessionId: string, operation: () => T): T;
	sessionStorageRootsOfDir(agentDir: string, dir: string): { readonly orchestrationHome: unknown };
	normalizeToLF(text: string): string;
	planEditsToNormalizedContent(content: string, edits: EditRef[], path: string): unknown;
	applyEditMatchPlanToSource(source: string, plan: unknown, path: string): { sourceContent: string };
	capabilityKindSupport(): readonly { readonly kind: string; readonly available: boolean; readonly reason: string }[];
	currentRequirementCheckEvidence(
		goal: GoalWithCorrectionRef,
		requirement: GoalStateRef["requirements"][number],
	): GoalEvidenceRef | undefined;
	getTrustedRequirementEvidence(
		goal: GoalWithCorrectionRef,
		requirement: GoalStateRef["requirements"][number],
	): readonly GoalEvidenceRef[];
	goalEvidenceObservation(evidence: GoalEvidenceRef, source: unknown): string | undefined;
	currentGoalRequirements(goal: GoalWithCorrectionRef): readonly GoalStateRef["requirements"][number][];
	hasCurrentCheckProvenance(goal: GoalWithCorrectionRef, evidence: GoalEvidenceRef): boolean;
	hasCurrentWorkerGeneration(goal: GoalWithCorrectionRef, evidence: GoalEvidenceRef): boolean;
	isGoalEvidenceMirror(
		item: { readonly evidenceId: string; readonly metadata?: Record<string, unknown> },
		goalId: string,
	): boolean;
	goalObjectiveId(goalId: string): string;
	optionalToolRelationAsked(context: OptionalToolRequestContext): boolean;
	optionalToolIntentFromAnswers(
		userRequest: string,
		context: OptionalToolRequestContext,
		answers: Readonly<Record<string, unknown>>,
		floor?: number,
	): OptionalToolIntent | undefined;
	traceOptionalToolJudgments(
		context: OptionalToolRequestContext,
		answers: Readonly<Record<string, unknown>>,
		floor?: number,
	): { question: string; uncertain: boolean; text: string }[];
	readCodeModeChangedPaths(details: unknown): readonly string[];
	defaultFffSearchBackend(): FffSearchBackendRef;
	resolveManagedSearchTool(tool: "rg", managedToolResolver?: unknown): Promise<string>;
	decideWorkerTaskFit(answers: Readonly<Record<string, unknown>>): {
		readonly verdict: "adequate" | "inadequate" | "open";
		readonly exit: "F1" | "F2" | "F3";
		readonly trace: string;
	};
	workerTaskFitQuestions(): Readonly<
		Record<typeof WORKER_TASK_FIT_ADEQUATE_ID | typeof WORKER_TASK_FIT_SUFFICIENT_ID, QuestionDefRef>
	>;
	createStageInterruptedError(
		stage: string,
		reason: ObjectiveInterruptionReason,
	): Error & { readonly stage: string; readonly reason: ObjectiveInterruptionReason };
	commandFromToolArgs(args: unknown): string | undefined;
	instructionFilePlaces(session: unknown, configDir: string): readonly string[];
	computeScriptFileHash(path: string, scopeCwd: string): string | undefined;
	ordinaryReportEligible(evidence: OrdinaryWorkStopEvidenceRef): boolean;
	ordinaryWorkReviewGate(judgment: OrdinaryWorkJudgmentRef, count: number): OrdinaryWorkReviewGateRef;
	requiresOrdinaryReportReview(judgment: OrdinaryWorkJudgmentRef): boolean;
	settleOrdinaryReporting(
		substantive: OrdinaryWorkJudgmentRef,
		presentation: OrdinaryReportingVerdict,
		count: number,
		restriction: NoulReading | undefined,
	): unknown;
	clipBytes(text: string, maxBytes: number): string;
	planStepEvidence(
		snapshot: TaskRuntimeProjectionRef,
		plan: PlanRuntimeStateRef,
		nodeId: string,
		outcome: Outcome,
		reportOf: PacketReportRef,
	): PlanStepEvidenceRef;
	voteFacts(
		record: PlanRecordRef,
		vote: PlanNodeSpecRef,
		candidates: readonly { readonly nodeId: string; readonly outcome: Outcome }[],
	): { readonly criteria: readonly string[]; readonly candidates: readonly unknown[] };
	decideVote(facts: unknown, readings: readonly CandidateReading[] | undefined): VoteExit;
	voteStep(exit: VoteExit, choice?: string): VoteStep;
	toolCallPushesGitAtCwd(toolName: string, args: unknown): boolean;
}
let registeredL2bPort: L2bRuntimePort | undefined;
/** Register the L2A/L3/L4/L5 runtime adapters implementing {@link L2bRuntimePort}. */
export function registerL2bRuntimePort(port: L2bRuntimePort): void {
	registeredL2bPort = port;
}
/** Return the registered L2B runtime port; throws explicitly when unbound. */
export function getL2bRuntimePort(): L2bRuntimePort {
	if (!registeredL2bPort) throw new Error("L2B runtime port is not registered (call registerL2bRuntimePort).");
	return registeredL2bPort;
}
