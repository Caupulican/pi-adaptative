import { type GoalOwnerCorrection, isGoalOwnerCorrection } from "./goal-correction-contract.ts";
import { goalOwnerActivationAt, isOptionalOwnerActivation, recordOwnerActivation } from "./goal-owner-activation.ts";
import { applyOwnerCorrection, reviseRequirement } from "./goal-owner-correction.ts";
import {
	canReopenTerminalGoal,
	type GoalStatus,
	isGoalExecutionActive,
	isGoalStatus,
	isHeldGoalStopReason,
	isRunawayStopReason,
	isValidConsumedRunawaySignatures,
	MAX_CONSUMED_RUNAWAY_SIGNATURES,
} from "./goal-status.ts";

export {
	type GoalStatus,
	type GoalStoppedStatus,
	HELD_GOAL_STOP_PREFIXES,
	isGoalExecutionActive,
	isGoalResumableStatus,
	isGoalStoppedStatus,
	isGoalTerminalStatus,
	isGoalUnfinishedStatus,
	isHeldGoalStopReason,
	isRunawayStopReason,
	MAX_CONSUMED_RUNAWAY_SIGNATURES,
} from "./goal-status.ts";

import { isDeepStrictEqual } from "node:util";
import { isNonNegativeSafeInteger, isPlainRecord, isStringArray } from "../util/value-guards.ts";
import {
	copyCompletionFindings,
	type GoalCompletionEvidence,
	type GoalCompletionFinding,
	hasCompletionEvidence,
	isCompletionFindings,
	isGateSet,
	MAX_COMPLETION_FINDINGS,
	sameGateSet,
} from "./goal-completion-record.ts";
import { compactGoalCheckEvidence, isGoalEvidenceFields } from "./goal-evidence-ledger.ts";
import {
	applyExecutorRefusal,
	applyGoalExecutorRefusal,
	clearExecutorRefusal,
	type ExecutorRefusedEvent,
	isExecutorRefusedEvent,
	isRequirementExecutorRefusal,
	type RequirementExecutorRefusal,
} from "./goal-executor-refusal.ts";
import {
	inheritCurrentWorkerEvidence,
	isPreviouslyTrustedReceiptReplay,
	isTrustedGoalEvidence,
	reconcileGoalEvidenceChange,
	reopenedRequirement,
} from "./requirement-proof.ts";

export { isTrustedGoalEvidence } from "./requirement-proof.ts";

export type RequirementStatus = "open" | "satisfied" | "blocked";
/**
 * What an owner clarification asked for. Mirrors `HumanInputCategory`; clarification is INFORMATION
 * and never authority, so no category here widens what the execution charter allows.
 */
export type GoalClarificationCategory = "information" | "ambiguous_requirement" | "blocked_by_user_decision";
export type GoalClarificationStatus = "pending" | "answered" | "cancelled";
/** `check` is host-only: the result of the harness rerunning a requirement's check at completion. */
export type GoalEvidenceKind = "file" | "test" | "tool" | "user" | "finding" | "worker" | "check";
export type GoalEvidenceOutcome = "succeeded" | "failed" | "canceled";
export type GoalBlockOrigin = "system" | "agent";

export const MAX_GOAL_OBJECTIVE_LENGTH = 4_000;
export const MAX_GOAL_EVENT_HISTORY = 128;
/** Durable bound on the objective's owner-clarification ledger. */
export const MAX_GOAL_CLARIFICATIONS = 16;
/** Bound on one clarification's recorded answer text; the exact answer stays in the human-input snapshot. */
export const MAX_GOAL_CLARIFICATION_ANSWER_LENGTH = 240;
export interface GoalState {
	executorRefusal?: RequirementExecutorRefusal;
	goalId: string;
	userGoal: string;
	/** The owner source (`session/entry`) of the owner input the goal was started from; absent when none started it. */
	ownerSourceId?: string;
	/** Latest owner start, edit, correction or resume; accounting and system resumes never advance it. */
	ownerActivatedAt?: string;
	/** Exact owner input accepted by the most recent model-facing amendment. */
	amendmentOwnerEntryId?: string;
	ownerCorrection?: GoalOwnerCorrection;
	ownerCorrectionProof?: string;
	ownerCorrectionEvidenceIds?: string[];
	status: GoalStatus;
	/** Monotonic state revision used by compare-and-append persistence. Legacy snapshots start at 0. */
	revision?: number;
	/** Counts resumes and reopens across bounded event history. Legacy snapshots start at zero. */
	readonly lifecycleEpoch?: number;
	/** Monotonic meaningful-progress revision used by the continuation stall gate. */
	progressRevision?: number;
	/** Changes when the active execution or its goal definition is replaced. */
	executionEpoch?: number;
	/** Optional owner-requested ceiling using the shared cache-discounted token-budget accounting. */
	tokenBudget?: number;
	/** Budget-counted usage attributed to all goal-owned foreground execution. */
	tokensUsed?: number;
	requirements: readonly Requirement[];
	evidence: readonly GoalEvidenceRef[];
	events: readonly GoalEvent[];
	createdAt: string;
	updatedAt: string;
	lastProgressAt: string;
	stallTurns: number;
	blockedReason?: string;
	/**
	 * Who blocked the goal: `system` for a `system_stop_goal` block, `agent` for the goal tool's
	 * `block_goal`. The reducer sets it on every block and drops it on every other status, so it is
	 * durable across any number of later ledger events, which the bounded event history is not. Only a
	 * blocked snapshot written before the field existed lacks it; readers fall back to the event scan.
	 */
	blockedBy?: GoalBlockOrigin;
	/**
	 * Cumulative continuation turns submitted for this goal across EVERY `continueGoalLoop`
	 * invocation for its lifetime (idle-driven auto-continues and manual continues alike) —
	 * durable via goal-state persistence, so it survives process restarts and idle cycles.
	 * Optional because snapshots persisted before this field existed carry no value; treat
	 * `undefined` as `0` everywhere it is read.
	 */
	continuationTurnsUsed?: number;
	/**
	 * Observed cumulative active milliseconds owned by foreground execution leases, including
	 * continuation passes and work after mid-run goal creation. Idle gaps and unrelated work are
	 * excluded. Same undefined-as-0 note as `continuationTurnsUsed`.
	 */
	continuationWallClockMs?: number;
	/**
	 * Observed cumulative USD attributed to this goal's own foreground provider responses. Deliberately
	 * excludes worker/subagent spend, which is reported separately. Same backward-compat note.
	 */
	continuationSpendUsd?: number;
	/**
	 * Observed cumulative USD attributed to WORKER/SUBAGENT spend for this goal's lanes (in-process worker
	 * usage via `addSpawnedUsage`, out-of-process managed-worker usage via the advisory
	 * usage claim of the lane's terminal report) — the counterpart this goal's OWN model spend excludes (see
	 * {@link continuationSpendUsd}). Populated by the runtime that sums lane spend by goalId; this
	 * field is only the durable slot. Same backward-compat/undefined-as-0 note as the other
	 * continuation accounting fields. This is advisory telemetry, not an implicit execution limit.
	 */
	continuationWorkerSpendUsd?: number;
	/** Durable acceptance override; avoids depending on an unbounded historical event scan. */
	acceptanceOverride?: boolean;
	/**
	 * Consecutive unrecovered system failure count. Reset only on trusted actual progress
	 * or explicit owner resume. Unverified progress, adding/reopening requirements, and alternating
	 * error strings do not reset this counter.
	 */
	systemFailureStreak?: number;
	/**
	 * Runaway/stagnant stop reasons that already received their one automatic recovery since the last
	 * owner intervention. Bounded by {@link MAX_CONSUMED_RUNAWAY_SIGNATURES}; only an owner resume
	 * clears it (automatic resumes, provider successes and evidence never do), so a signature that
	 * stops the run again stays blocked until the owner prompts, and alternating signatures cannot
	 * re-earn recovery.
	 */
	consumedRunawaySignatures?: readonly string[];
	/**
	 * Owner clarifications correlated to this objective, newest last and bounded by
	 * {@link MAX_GOAL_CLARIFICATIONS}. Durable so a clarification asked before a compaction or a
	 * restart is still known to the continuation that runs after it. Optional: snapshots persisted
	 * before clarification correlation existed carry none.
	 */
	clarifications?: readonly GoalClarification[];
	/**
	 * The last refusal of this goal's completion: the fingerprint of what was judged, the failed gates and
	 * `count`, how many refusals in a row failed the same set of gates. Every completion request reruns the
	 * code checks on current state; System One is asked again only when what it reads changed (an
	 * unchanged resubmission replays its last judgment), and a repeat never latches an owner question.
	 */
	lastCompletionRejection?: GoalCompletionRejection;
}

export interface GoalCompletionRejection {
	fingerprint: string;
	reasons: readonly string[];
	/** Host-recorded judgment identities and checks, independent of tool-result retention. */
	findings?: readonly GoalCompletionFinding[];
	findingsOmitted?: number;
	evidence?: GoalCompletionEvidence;
	evidenceUnavailable?: string;
	/**
	 * The failed gate ids, sorted and unique ({@link completionGateSet}). Optional: refusals persisted before the
	 * repeat count was keyed by gates carry none.
	 */
	gateSet?: readonly string[];
	/** Refusals in a row that failed this same set of gates. */
	count: number;
}

/** One owner question correlated to this objective, and the owner's own answer to it. */
export interface GoalClarification {
	requestId: string;
	category: GoalClarificationCategory;
	/** Display text of what was asked (header + question), bounded at write time. */
	question: string;
	status: GoalClarificationStatus;
	requestedAt: string;
	answeredAt?: string;
	/** Bounded summary of the owner's answer; the exact answer lives in the human-input snapshot. */
	answerSummary?: string;
}

/**
 * An observational command whose result proves a requirement, rerun by the harness at completion.
 * It must pass the read-only shell line (it observes, never changes), so running it is safe.
 */
export interface RequirementCheck {
	command: string;
	/** Exit code that means the requirement holds. Default 0. */
	expectExitCode?: number;
	/** Text the command's output must contain. */
	outputContains?: string;
	/** Text the command's output must not contain. */
	outputExcludes?: string;
}

export interface Requirement {
	executorRefusal?: RequirementExecutorRefusal;
	/** Accepted citations bound to this definition of the requirement. */
	proofKey?: string;
	definitionAt?: string;
	definitionRevision?: number;
	id: string;
	text: string;
	/** How the harness proves this requirement at completion; absent means it is judged on evidence. */
	check?: RequirementCheck;
	status: RequirementStatus;
	evidenceIds: readonly string[];
	blockedReason?: string;
	createdAt: string;
	updatedAt: string;
	/**
	 * LaneId of a worker dispatched against this requirement (set by the `dispatch_worker` event).
	 * Recording a binding never satisfies the requirement by itself -- the worker's own completion
	 * later populates `"worker"`-kind evidence and prompts an explicit `satisfy_requirement` pass.
	 */
	boundLaneId?: string;
	/** IDs of requirements that must be satisfied before dispatch. */
	dependencies?: readonly string[];
	/**
	 * ISO timestamp of the moment `boundLaneId` was most recently bound to a REAL lane -- the clock
	 * the never-hang wait-timeout (`evaluateGoalContinuation`'s `worker_wait_timeout` reasonCode)
	 * reads to detect a worker that has hung past `maxWorkerWaitMs`. Stamped ONLY when a
	 * `dispatch_worker` event carries a lane id; a declined dispatch (no lane) leaves this field
	 * untouched, so no clock starts for a worker that never actually launched.
	 */
	boundAt?: string;
}

export interface GoalEvidenceRef {
	id: string;
	kind: GoalEvidenceKind;
	summary: string;
	uri?: string;
	/**
	 * Whether the host checked the evidence's origin and kind-specific proof at add_evidence time.
	 * A model-selected kind never grants trust, including "user". Undefined denotes an unchecked ref.
	 */
	verified?: boolean;
	/** Host-observed operation outcome; verifying a failure receipt does not turn it into a success. */
	outcome?: GoalEvidenceOutcome;
	/** A direct host check measured outside a worker generation. Older receipts omit this provenance. */
	directHostCheck?: true;
	/** Worker generation whose host measurement produced this receipt, when applicable. */
	sourceAttemptId?: string;
	/** Host-only scope of a requirement check or accepted worker result. */
	requirementKey?: string;
	createdAt: string;
}

/** A provider model by its provider and id, as the model registry finds it. */
export interface GoalStopModel {
	readonly provider: string;
	readonly id: string;
}

export type GoalEvent =
	| { type: "correct_completed_goal"; correction: GoalOwnerCorrection; tokenBudget?: number; now: string }
	| { type: "accept_corrected_outcome"; proofKey: string; evidenceIds: readonly string[]; now: string }
	| { type: "edit_goal"; userGoal: string; tokenBudget?: number; admittedOwnerEntryId?: string; now: string }
	| {
			type: "add_requirement";
			id: string;
			text: string;
			dependencies?: readonly string[];
			check?: RequirementCheck;
			now: string;
	  }
	/** Attach, replace, or (without `check`) remove a requirement's check. */
	| { type: "set_requirement_check"; id: string; check?: RequirementCheck; now: string }
	| { type: "satisfy_requirement"; id: string; evidenceIds: readonly string[]; proofKey?: string; now: string }
	| { type: "block_requirement"; id: string; blockedReason: string; now: string }
	| { type: "reopen_requirement"; id: string; now: string }
	| ExecutorRefusedEvent
	| {
			type: "dispatch_worker";
			/** Requirement id the worker is bound to. */
			id: string;
			/** Instructions the worker was (or will be) dispatched with. */
			instructions: string;
			/**
			 * LaneId returned by the tool-layer dispatch side effect. Undefined when that side effect
			 * is unwired/stubbed -- the binding is then recorded with no lane target yet.
			 */
			laneId?: string;
			now: string;
	  }
	| {
			type: "add_evidence";
			id: string;
			kind: GoalEvidenceKind;
			summary: string;
			uri?: string;
			/** See {@link GoalEvidenceRef.verified}; computed by the tool layer before the event is applied. */
			verified?: boolean;
			outcome?: GoalEvidenceOutcome;
			requirementKey?: string;
			sourceAttemptId?: string;
			directHostCheck?: true;
			now: string;
	  }
	| { type: "progress"; now: string }
	/** Completion was refused over what this fingerprint names, failing the gates in `gateSet`. */
	| {
			type: "completion_rejected";
			fingerprint: string;
			reasons: readonly string[];
			gateSet?: readonly string[];
			findings?: readonly GoalCompletionFinding[];
			findingsOmitted?: number;
			evidence?: GoalCompletionEvidence;
			evidenceUnavailable?: string;
			now: string;
	  }
	| { type: "no_progress"; now: string }
	| {
			type: "clarification_requested";
			/** Human-input request id; the correlation key between the ledger and the durable question. */
			requestId: string;
			category: GoalClarificationCategory;
			question: string;
			/** Why the arbitration let this ask through (a System One reason code), never a verdict. */
			detail?: string;
			now: string;
	  }
	| {
			type: "clarification_answered";
			requestId: string;
			answerSummary: string;
			cancelled?: boolean;
			now: string;
	  }
	| {
			type: "record_continuation_budget";
			/** Turns submitted in this pass (currently always 1 — the loop calls once per submitted pass). */
			turns: number;
			/** This pass's own active wall-clock duration, in milliseconds. */
			wallClockMs: number;
			/** Budget-counted provider usage; cache reads use the shared lean-budget weight. */
			tokens: number;
			/** Exact model spend attributed to the goal-owned execution. */
			spendUsd: number;
			/** Host-observed outcome of the submitted continuation turn. */
			outcome?: "completed" | "interrupted" | "errored";
			/** Authoritative turn ordinal captured before pass submission to prevent replay. */
			completionTurn?: number;
			now: string;
	  }
	| { type: "complete_goal"; acceptanceOverride?: boolean; now: string }
	| { type: "complete_goal_manually"; now: string }
	| { type: "reopen_unproven_completion"; reason: string; now: string }
	| { type: "block_goal"; reason: string; now: string }
	| { type: "pause_goal"; now: string }
	| { type: "resume_goal"; source?: "owner" | "system"; now: string }
	| {
			type: "system_stop_goal";
			status: "blocked" | "usage_limited" | "budget_limited";
			reason: string;
			/** The model whose refusal stopped the goal, when a provider refused its turn. */
			refusedBy?: GoalStopModel;
			now: string;
	  }
	| { type: "cancel_goal"; now: string };

function hasOptionalStringArray(record: Record<string, unknown>, key: string): boolean {
	return record[key] === undefined || isStringArray(record[key]);
}

function isRequirementStatus(value: unknown): value is RequirementStatus {
	return value === "open" || value === "satisfied" || value === "blocked";
}

function isGoalClarificationCategory(value: unknown): value is GoalClarificationCategory {
	return value === "information" || value === "ambiguous_requirement" || value === "blocked_by_user_decision";
}

function isGoalClarificationStatus(value: unknown): value is GoalClarificationStatus {
	return value === "pending" || value === "answered" || value === "cancelled";
}

function isGoalClarification(value: unknown): value is GoalClarification {
	if (!isPlainRecord(value)) return false;
	return (
		typeof value.requestId === "string" &&
		isGoalClarificationCategory(value.category) &&
		typeof value.question === "string" &&
		isGoalClarificationStatus(value.status) &&
		typeof value.requestedAt === "string" &&
		hasOptionalString(value, "answeredAt") &&
		hasOptionalString(value, "answerSummary")
	);
}

function isValidGoalClarifications(value: unknown): boolean {
	if (value === undefined) return true;
	return Array.isArray(value) && value.length <= MAX_GOAL_CLARIFICATIONS && value.every(isGoalClarification);
}

function hasOptionalString(record: Record<string, unknown>, key: string): boolean {
	return record[key] === undefined || typeof record[key] === "string";
}

function hasOptionalBoolean(record: Record<string, unknown>, key: string): boolean {
	return record[key] === undefined || typeof record[key] === "boolean";
}

function hasOptionalFiniteNumber(record: Record<string, unknown>, key: string): boolean {
	return record[key] === undefined || (typeof record[key] === "number" && Number.isFinite(record[key]));
}

export function isRequirementCheck(value: unknown): value is RequirementCheck {
	if (!isPlainRecord(value)) return false;
	return (
		typeof value.command === "string" &&
		value.command.trim().length > 0 &&
		(value.expectExitCode === undefined || Number.isSafeInteger(value.expectExitCode)) &&
		hasOptionalString(value, "outputContains") &&
		hasOptionalString(value, "outputExcludes")
	);
}

function hasOptionalRequirementCheck(record: Record<string, unknown>): boolean {
	return record.check === undefined || isRequirementCheck(record.check);
}

function isRequirement(value: unknown): value is Requirement {
	if (!isPlainRecord(value)) return false;
	return (
		typeof value.id === "string" &&
		typeof value.text === "string" &&
		hasOptionalRequirementCheck(value) &&
		isRequirementStatus(value.status) &&
		isStringArray(value.evidenceIds) &&
		hasOptionalStringArray(value, "dependencies") &&
		typeof value.createdAt === "string" &&
		typeof value.updatedAt === "string" &&
		hasOptionalString(value, "blockedReason") &&
		hasOptionalString(value, "boundLaneId") &&
		hasOptionalString(value, "proofKey") &&
		hasOptionalString(value, "definitionAt") &&
		(value.definitionRevision === undefined ||
			(typeof value.definitionRevision === "number" &&
				Number.isSafeInteger(value.definitionRevision) &&
				value.definitionRevision > 0)) &&
		hasOptionalString(value, "boundAt") &&
		(value.executorRefusal === undefined || isRequirementExecutorRefusal(value.executorRefusal))
	);
}

function isGoalStopModel(value: unknown): value is GoalStopModel {
	return isPlainRecord(value) && typeof value.provider === "string" && typeof value.id === "string";
}

function isGoalEvidenceRef(value: unknown): value is GoalEvidenceRef {
	return isPlainRecord(value) && typeof value.createdAt === "string" && isGoalEvidenceFields(value);
}

export function isGoalEvent(value: unknown): value is GoalEvent {
	if (!isPlainRecord(value) || typeof value.type !== "string" || typeof value.now !== "string") return false;
	switch (value.type) {
		case "correct_completed_goal":
			return isGoalOwnerCorrection(value.correction) && hasOptionalFiniteNumber(value, "tokenBudget");
		case "accept_corrected_outcome":
			return (
				typeof value.proofKey === "string" &&
				Array.isArray(value.evidenceIds) &&
				value.evidenceIds.length <= 12 &&
				value.evidenceIds.every((id) => typeof id === "string")
			);
		case "edit_goal":
			return (
				typeof value.userGoal === "string" &&
				hasOptionalFiniteNumber(value, "tokenBudget") &&
				hasOptionalString(value, "admittedOwnerEntryId")
			);
		case "add_requirement":
			return (
				typeof value.id === "string" &&
				typeof value.text === "string" &&
				hasOptionalStringArray(value, "dependencies") &&
				hasOptionalRequirementCheck(value)
			);
		case "set_requirement_check":
			return typeof value.id === "string" && hasOptionalRequirementCheck(value);
		case "satisfy_requirement":
			return (
				typeof value.id === "string" && isStringArray(value.evidenceIds) && hasOptionalString(value, "proofKey")
			);
		case "block_requirement":
			return typeof value.id === "string" && typeof value.blockedReason === "string";
		case "reopen_requirement":
			return typeof value.id === "string";
		case "executor_refused":
			return isExecutorRefusedEvent(value);
		case "dispatch_worker":
			return (
				typeof value.id === "string" && typeof value.instructions === "string" && hasOptionalString(value, "laneId")
			);
		case "add_evidence":
			return isGoalEvidenceFields(value);
		case "progress":
		case "no_progress":
			return true;
		case "clarification_requested":
			return (
				typeof value.requestId === "string" &&
				isGoalClarificationCategory(value.category) &&
				typeof value.question === "string" &&
				hasOptionalString(value, "detail")
			);
		case "clarification_answered":
			return (
				typeof value.requestId === "string" &&
				typeof value.answerSummary === "string" &&
				hasOptionalBoolean(value, "cancelled")
			);
		case "complete_goal":
			return hasOptionalBoolean(value, "acceptanceOverride");
		case "complete_goal_manually":
		case "pause_goal":
		case "cancel_goal":
			return true;
		case "resume_goal":
			return value.source === undefined || value.source === "owner" || value.source === "system";
		case "block_goal":
		case "reopen_unproven_completion":
			return typeof value.reason === "string";
		case "system_stop_goal":
			return (
				(value.status === "blocked" || value.status === "usage_limited" || value.status === "budget_limited") &&
				typeof value.reason === "string" &&
				(value.refusedBy === undefined || isGoalStopModel(value.refusedBy))
			);
		case "completion_rejected":
			return hasCompletionRejectionFields(value);
		case "record_continuation_budget":
			return (
				typeof value.turns === "number" &&
				Number.isFinite(value.turns) &&
				typeof value.wallClockMs === "number" &&
				Number.isFinite(value.wallClockMs) &&
				typeof value.tokens === "number" &&
				Number.isFinite(value.tokens) &&
				typeof value.spendUsd === "number" &&
				Number.isFinite(value.spendUsd) &&
				(value.outcome === undefined ||
					value.outcome === "completed" ||
					value.outcome === "interrupted" ||
					value.outcome === "errored") &&
				hasOptionalFiniteNumber(value, "completionTurn")
			);
		default:
			return false;
	}
}

export function isGoalState(value: unknown): value is GoalState {
	if (!isPlainRecord(value)) return false;
	return (
		(value.executorRefusal === undefined || isRequirementExecutorRefusal(value.executorRefusal)) &&
		typeof value.goalId === "string" &&
		typeof value.userGoal === "string" &&
		hasOptionalString(value, "ownerSourceId") &&
		isOptionalOwnerActivation(value.ownerActivatedAt) &&
		hasOptionalString(value, "amendmentOwnerEntryId") &&
		(value.ownerCorrection === undefined ||
			(isGoalOwnerCorrection(value.ownerCorrection) &&
				value.ownerCorrection.revision <= Number(value.revision ?? 0))) &&
		hasOptionalString(value, "ownerCorrectionProof") &&
		hasOptionalStringArray(value, "ownerCorrectionEvidenceIds") &&
		(value.ownerCorrectionEvidenceIds === undefined ||
			(Array.isArray(value.ownerCorrectionEvidenceIds) && value.ownerCorrectionEvidenceIds.length <= 12)) &&
		isGoalStatus(value.status) &&
		hasOptionalFiniteNumber(value, "revision") &&
		(value.lifecycleEpoch === undefined || isNonNegativeSafeInteger(value.lifecycleEpoch)) &&
		hasOptionalFiniteNumber(value, "progressRevision") &&
		hasOptionalFiniteNumber(value, "executionEpoch") &&
		hasOptionalFiniteNumber(value, "tokenBudget") &&
		hasOptionalFiniteNumber(value, "tokensUsed") &&
		Array.isArray(value.requirements) &&
		value.requirements.every(isRequirement) &&
		Array.isArray(value.evidence) &&
		value.evidence.every(isGoalEvidenceRef) &&
		Array.isArray(value.events) &&
		value.events.every(isGoalEvent) &&
		typeof value.createdAt === "string" &&
		typeof value.updatedAt === "string" &&
		typeof value.lastProgressAt === "string" &&
		typeof value.stallTurns === "number" &&
		Number.isFinite(value.stallTurns) &&
		hasOptionalString(value, "blockedReason") &&
		(value.blockedBy === undefined || value.blockedBy === "system" || value.blockedBy === "agent") &&
		hasOptionalFiniteNumber(value, "continuationTurnsUsed") &&
		hasOptionalFiniteNumber(value, "continuationWallClockMs") &&
		hasOptionalFiniteNumber(value, "continuationSpendUsd") &&
		hasOptionalFiniteNumber(value, "continuationWorkerSpendUsd") &&
		hasOptionalBoolean(value, "acceptanceOverride") &&
		(value.systemFailureStreak === undefined || isNonNegativeSafeInteger(value.systemFailureStreak)) &&
		isValidConsumedRunawaySignatures(value.consumedRunawaySignatures) &&
		isValidGoalClarifications(value.clarifications) &&
		(value.lastCompletionRejection === undefined || isGoalCompletionRejection(value.lastCompletionRejection))
	);
}

function hasCompletionRejectionFields(value: Record<string, unknown>): boolean {
	return (
		typeof value.fingerprint === "string" &&
		isStringArray(value.reasons) &&
		(value.findings === undefined || isCompletionFindings(value.findings)) &&
		hasCompletionEvidence(value) &&
		(value.evidenceUnavailable === undefined ||
			(typeof value.evidenceUnavailable === "string" && value.evidenceUnavailable.length <= 500)) &&
		(value.findingsOmitted === undefined ||
			(Number.isSafeInteger(value.findingsOmitted) && Number(value.findingsOmitted) >= 0)) &&
		(value.gateSet === undefined || isGateSet(value.gateSet))
	);
}

function isGoalCompletionRejection(value: unknown): value is GoalCompletionRejection {
	return (
		isPlainRecord(value) &&
		hasCompletionRejectionFields(value) &&
		typeof value.count === "number" &&
		Number.isSafeInteger(value.count)
	);
}

function cloneRequirement(requirement: Requirement): Requirement {
	return {
		...requirement,
		evidenceIds: [...requirement.evidenceIds],
		...(requirement.dependencies ? { dependencies: [...requirement.dependencies] } : {}),
		...(requirement.check ? { check: { ...requirement.check } } : {}),
		...(requirement.executorRefusal ? { executorRefusal: { ...requirement.executorRefusal } } : {}),
	};
}

function cloneGoalEvidenceRef(evidence: GoalEvidenceRef): GoalEvidenceRef {
	return { ...evidence };
}

export function cloneGoalEventForStorage(event: GoalEvent): GoalEvent {
	if (event.type === "correct_completed_goal") return { ...event, correction: { ...event.correction } };
	if (event.type === "executor_refused") return { ...event, ids: [...event.ids], definitions: [...event.definitions] };
	if (event.type === "satisfy_requirement" || event.type === "accept_corrected_outcome") {
		return { ...event, evidenceIds: [...event.evidenceIds] };
	}
	if ((event.type === "add_requirement" || event.type === "set_requirement_check") && event.check) {
		return { ...event, check: { ...event.check } };
	}
	if (event.type === "completion_rejected")
		return {
			...event,
			reasons: [...event.reasons],
			...(event.gateSet ? { gateSet: [...event.gateSet] } : {}),
			...(event.findings
				? {
						findings: copyCompletionFindings(event.findings),
						findingsOmitted:
							(event.findingsOmitted ?? 0) + Math.max(0, event.findings.length - MAX_COMPLETION_FINDINGS),
					}
				: {}),
			...(event.evidence ? { evidence: { ...event.evidence } } : {}),
		};
	if (event.type === "system_stop_goal" && event.refusedBy) return { ...event, refusedBy: { ...event.refusedBy } };
	return { ...event };
}

export function cloneGoalStateForStorage(state: GoalState): GoalState {
	return {
		...state,
		...(state.ownerCorrection ? { ownerCorrection: { ...state.ownerCorrection } } : {}),
		...(state.ownerCorrectionEvidenceIds
			? { ownerCorrectionEvidenceIds: [...state.ownerCorrectionEvidenceIds] }
			: {}),
		requirements: state.requirements.map(cloneRequirement),
		evidence: state.evidence.map(cloneGoalEvidenceRef),
		events: state.events.map(cloneGoalEventForStorage),
		...(state.executorRefusal ? { executorRefusal: { ...state.executorRefusal } } : {}),
		...(state.consumedRunawaySignatures ? { consumedRunawaySignatures: [...state.consumedRunawaySignatures] } : {}),
		...(state.clarifications
			? { clarifications: state.clarifications.map((clarification) => ({ ...clarification })) }
			: {}),
		...(state.lastCompletionRejection
			? {
					lastCompletionRejection: {
						...state.lastCompletionRejection,
						reasons: [...state.lastCompletionRejection.reasons],
						...(state.lastCompletionRejection.gateSet
							? { gateSet: [...state.lastCompletionRejection.gateSet] }
							: {}),
						...(state.lastCompletionRejection.findings
							? { findings: copyCompletionFindings(state.lastCompletionRejection.findings) }
							: {}),
						...(state.lastCompletionRejection.evidence
							? { evidence: { ...state.lastCompletionRejection.evidence } }
							: {}),
					},
				}
			: {}),
	};
}

export function createGoalState(
	args: Pick<GoalState, "goalId" | "userGoal" | "tokenBudget" | "ownerSourceId"> & { now: string },
): GoalState {
	return {
		goalId: args.goalId,
		userGoal: args.userGoal,
		...(args.ownerSourceId !== undefined ? { ownerSourceId: args.ownerSourceId } : {}),
		status: "active",
		revision: 0,
		lifecycleEpoch: 0,
		progressRevision: 0,
		tokensUsed: 0,
		...(args.tokenBudget !== undefined ? { tokenBudget: args.tokenBudget } : {}),
		requirements: [],
		evidence: [],
		events: [],
		createdAt: args.now,
		ownerActivatedAt: goalOwnerActivationAt({ createdAt: args.now, events: [] }),
		updatedAt: args.now,
		lastProgressAt: args.now,
		stallTurns: 0,
		continuationTurnsUsed: 0,
		continuationWallClockMs: 0,
		continuationSpendUsd: 0,
		continuationWorkerSpendUsd: 0,
		systemFailureStreak: 0,
		consumedRunawaySignatures: [],
	};
}

function updateRequirement(state: GoalState, id: string, update: (requirement: Requirement) => Requirement): void {
	const index = state.requirements.findIndex((requirement) => requirement.id === id);
	if (index < 0) return;
	const requirements = [...state.requirements];
	requirements[index] = update(requirements[index]);
	state.requirements = requirements;
}

/**
 * Keeps the clarification ledger within {@link MAX_GOAL_CLARIFICATIONS}. Settled entries are dropped
 * oldest-first so a question still waiting on the owner survives. A ledger that is entirely pending
 * cannot occur while an unanswered question holds control, but the bound is durable and has to hold
 * regardless; the oldest entry then goes, and its exact text is still in the human-input snapshot.
 */
function boundGoalClarifications(clarifications: readonly GoalClarification[]): readonly GoalClarification[] {
	if (clarifications.length <= MAX_GOAL_CLARIFICATIONS) return clarifications;
	const kept = [...clarifications];
	while (kept.length > MAX_GOAL_CLARIFICATIONS) {
		const settledIndex = kept.findIndex((clarification) => clarification.status !== "pending");
		kept.splice(settledIndex >= 0 ? settledIndex : 0, 1);
	}
	return kept;
}

export function applyGoalEvent(
	state: GoalState,
	event: GoalEvent,
	proofLifecycle: "current" | "legacy" = "current",
): GoalState {
	let newState: GoalState = {
		...state,
		revision: (state.revision ?? 0) + 1,
		requirements: state.requirements.map(cloneRequirement),
		evidence: state.evidence.map(cloneGoalEvidenceRef),
		events: [...state.events.map(cloneGoalEventForStorage), cloneGoalEventForStorage(event)].slice(
			-MAX_GOAL_EVENT_HISTORY,
		),
		updatedAt: event.now,
		ownerActivatedAt: recordOwnerActivation(goalOwnerActivationAt(state), event),
	};

	switch (event.type) {
		case "correct_completed_goal":
			applyOwnerCorrection(state, newState, event);
			break;
		case "accept_corrected_outcome":
			newState.ownerCorrectionProof = event.proofKey;
			newState.ownerCorrectionEvidenceIds = [...event.evidenceIds];
			break;
		case "edit_goal": {
			newState.userGoal = event.userGoal;
			newState.amendmentOwnerEntryId = event.admittedOwnerEntryId;
			if (event.tokenBudget !== undefined) newState.tokenBudget = event.tokenBudget;
			if (state.status === "completed") newState.status = "active";
			if (
				state.status === "budget_limited" &&
				event.tokenBudget !== undefined &&
				event.tokenBudget > (state.tokensUsed ?? 0)
			) {
				newState.status = "active";
			}
			if (isGoalExecutionActive(newState.status)) newState.blockedReason = undefined;
			newState.progressRevision = (state.progressRevision ?? 0) + 1;
			break;
		}

		case "add_requirement": {
			const existingIndex = newState.requirements.findIndex((requirement) => requirement.id === event.id);
			const newRequirement: Requirement = {
				id: event.id,
				text: event.text,
				...(event.check ? { check: { ...event.check } } : {}),
				status: "open",
				evidenceIds: [],
				dependencies: event.dependencies,
				createdAt: existingIndex >= 0 ? newState.requirements[existingIndex].createdAt : event.now,
				...(existingIndex >= 0
					? {
							definitionAt: event.now,
							definitionRevision: proofLifecycle === "current" ? newState.revision : undefined,
						}
					: {}),
				updatedAt: event.now,
			};
			if (existingIndex >= 0) {
				const updatedRequirements = [...newState.requirements];
				updatedRequirements[existingIndex] = newRequirement;
				newState.requirements = updatedRequirements;
			} else {
				newState.requirements = [...newState.requirements, newRequirement];
			}
			newState.progressRevision = (state.progressRevision ?? 0) + 1;
			break;
		}

		case "set_requirement_check": {
			updateRequirement(newState, event.id, (requirement) => {
				if (isDeepStrictEqual(requirement.check, event.check)) return requirement;
				const { check: _previous, ...rest } = reviseRequirement(
					requirement,
					event.now,
					proofLifecycle === "current" ? newState.revision : undefined,
				);
				return { ...rest, ...(event.check ? { check: { ...event.check } } : {}) };
			});
			break;
		}

		case "satisfy_requirement": {
			updateRequirement(newState, event.id, (requirement) => ({
				...requirement,
				status: "satisfied",
				evidenceIds: [...event.evidenceIds],
				proofKey: event.proofKey,
				updatedAt: event.now,
				blockedReason: undefined,
			}));
			newState.lastProgressAt = event.now;
			newState.stallTurns = 0;
			newState.progressRevision = (state.progressRevision ?? 0) + 1;
			break;
		}

		case "block_requirement": {
			updateRequirement(newState, event.id, (requirement) => ({
				...requirement,
				status: "blocked",
				blockedReason: event.blockedReason,
				updatedAt: event.now,
			}));
			break;
		}

		case "reopen_requirement": {
			updateRequirement(newState, event.id, (requirement) => reopenedRequirement(requirement, event.now));
			newState.lastProgressAt = event.now;
			newState.stallTurns = 0;
			newState.progressRevision = (state.progressRevision ?? 0) + 1;
			break;
		}

		case "executor_refused":
			newState.requirements = applyExecutorRefusal(newState.requirements, event);
			applyGoalExecutorRefusal(newState, event);
			break;

		case "dispatch_worker": {
			// Records the requirement<->lane binding ONLY -- never satisfies the requirement and never
			// touches lastProgressAt/stallTurns. The worker's own completion later populates "worker"
			// evidence and prompts an explicit satisfy_requirement pass through the existing gate.
			updateRequirement(newState, event.id, (requirement) => ({
				...requirement,
				boundLaneId: event.laneId,
				...(event.laneId ? { executorRefusal: undefined } : {}),
				// Start (or keep) the wait-timeout clock ONLY when this dispatch actually bound a real
				// lane -- a declined dispatch (no laneId) preserves whatever boundAt was already there.
				boundAt: event.laneId ? event.now : requirement.boundAt,
				updatedAt: event.now,
			}));
			break;
		}

		case "add_evidence": {
			const existingIndex = newState.evidence.findIndex((evidence) => evidence.id === event.id);
			const existing = existingIndex >= 0 ? newState.evidence[existingIndex] : undefined;
			const newEvidence: GoalEvidenceRef = {
				id: event.id,
				kind: event.kind,
				summary: event.summary,
				uri: event.uri,
				verified: event.verified,
				outcome: event.outcome,
				requirementKey: event.requirementKey,
				sourceAttemptId: event.sourceAttemptId,
				...(event.directHostCheck === true ||
				(proofLifecycle === "current" && event.kind === "check" && event.sourceAttemptId === undefined)
					? { directHostCheck: true as const }
					: {}),
				createdAt: existing !== undefined ? existing.createdAt : event.now,
			};
			if (existingIndex >= 0) {
				const updatedEvidence = [...newState.evidence];
				updatedEvidence[existingIndex] = newEvidence;
				newState.evidence = updatedEvidence;
			} else {
				newState.evidence = [...newState.evidence, newEvidence];
			}
			// Trusted progress resets the provider-failure streak only. Consumed runaway signatures
			// are cleared by an owner resume alone: a loop that already burned its recovery must not
			// re-earn one from the model's own progress.
			if (isTrustedGoalEvidence(newEvidence) && !isPreviouslyTrustedReceiptReplay(state.evidence, newEvidence)) {
				newState.progressRevision = (state.progressRevision ?? 0) + 1;
				newState.systemFailureStreak = 0;
			}
			break;
		}

		case "progress": {
			newState.lastProgressAt = event.now;
			newState.stallTurns = 0;
			newState.progressRevision = (state.progressRevision ?? 0) + 1;
			break;
		}

		case "no_progress": {
			newState.stallTurns = state.stallTurns + 1;
			break;
		}

		case "clarification_requested": {
			const existing = (state.clarifications ?? []).map((clarification) => ({ ...clarification }));
			const record: GoalClarification = {
				requestId: event.requestId,
				category: event.category,
				question: event.question,
				status: "pending",
				requestedAt: event.now,
			};
			const replacedIndex = existing.findIndex((clarification) => clarification.requestId === event.requestId);
			if (replacedIndex >= 0) existing[replacedIndex] = record;
			else existing.push(record);
			// Asking is not progress: progressRevision is deliberately untouched, so a question cannot
			// reset the continuation stall gate on its own.
			newState.clarifications = boundGoalClarifications(existing);
			break;
		}

		case "clarification_answered": {
			const existing = state.clarifications ?? [];
			const settledStatus: GoalClarificationStatus = event.cancelled ? "cancelled" : "answered";
			const recorded = existing.find((clarification) => clarification.requestId === event.requestId);
			// A restart can resume a question the in-turn path already settled. Replaying the identical
			// settlement is not a second owner reply, so it must not count as progress twice.
			if (recorded?.status === settledStatus && recorded.answerSummary === event.answerSummary) break;
			newState.clarifications = existing.map((clarification) =>
				clarification.requestId === event.requestId
					? {
							...clarification,
							status: settledStatus,
							answeredAt: event.now,
							answerSummary: event.answerSummary,
						}
					: { ...clarification },
			);
			// The owner's own reply (an answer, or an explicit decline) is new information the next
			// continuation has to re-evaluate against, so it counts as progress.
			newState.progressRevision = (state.progressRevision ?? 0) + 1;
			break;
		}

		case "completion_rejected": {
			const previous = state.lastCompletionRejection;
			const same = previous?.fingerprint === event.fingerprint;
			newState.lastCompletionRejection = {
				fingerprint: event.fingerprint,
				reasons: [...event.reasons],
				...(event.gateSet ? { gateSet: [...event.gateSet] } : {}),
				...(event.findings
					? { findings: copyCompletionFindings(event.findings) }
					: same && previous?.findings
						? { findings: copyCompletionFindings(previous.findings) }
						: {}),
				...(event.findings
					? {
							findingsOmitted:
								(event.findingsOmitted ?? 0) + Math.max(0, event.findings.length - MAX_COMPLETION_FINDINGS),
						}
					: same && previous?.findingsOmitted
						? { findingsOmitted: previous.findingsOmitted }
						: {}),
				...(event.evidenceUnavailable ? { evidenceUnavailable: event.evidenceUnavailable.slice(0, 500) } : {}),
				...(event.evidence
					? { evidence: { ...event.evidence } }
					: same && previous?.evidence
						? { evidence: { ...previous.evidence } }
						: {}),
				count: previous && sameGateSet(previous.gateSet, event.gateSet) ? previous.count + 1 : 1,
			};
			break;
		}

		case "record_continuation_budget": {
			const expectedTurn = (state.continuationTurnsUsed ?? 0) + 1;
			newState.continuationTurnsUsed = (state.continuationTurnsUsed ?? 0) + event.turns;
			newState.continuationWallClockMs = (state.continuationWallClockMs ?? 0) + event.wallClockMs;
			newState.continuationSpendUsd = (state.continuationSpendUsd ?? 0) + Math.max(0, event.spendUsd);
			newState.tokensUsed = (state.tokensUsed ?? 0) + Math.max(0, event.tokens);
			if (
				isGoalExecutionActive(state.status) &&
				event.outcome === "completed" &&
				typeof event.completionTurn === "number" &&
				Number.isSafeInteger(event.completionTurn) &&
				event.completionTurn > 0 &&
				event.completionTurn === expectedTurn
			) {
				newState.systemFailureStreak = 0;
			}
			break;
		}

		case "complete_goal": {
			const hasUnsatisfied = newState.requirements.some((requirement) => requirement.status !== "satisfied");
			if (!hasUnsatisfied) {
				newState.status = "completed";
				newState.blockedReason = undefined;
				newState.acceptanceOverride = event.acceptanceOverride === true;
			}
			break;
		}

		case "complete_goal_manually": {
			newState.status = "completed";
			newState.blockedReason = undefined;
			newState.lastProgressAt = event.now;
			newState.stallTurns = 0;
			newState.acceptanceOverride = true;
			break;
		}

		case "block_goal": {
			newState.status = "blocked";
			newState.blockedReason = event.reason;
			newState.blockedBy = "agent";
			break;
		}

		case "reopen_unproven_completion": {
			// A completion the trusted evidence does not support is never kept: the goal is active again, and its
			// unproven requirements drive the continuation until evidence is produced.
			newState.status = "active";
			newState.blockedReason = undefined;
			newState.acceptanceOverride = false;
			break;
		}

		case "pause_goal": {
			newState.status = "paused";
			newState.blockedReason = undefined;
			break;
		}

		case "resume_goal": {
			newState.status = "active";
			newState.blockedReason = undefined;
			newState.lastProgressAt = event.now;
			newState.stallTurns = 0;
			if (event.source === "owner") newState.executorRefusal = undefined;
			if (event.source === "owner") newState.requirements = newState.requirements.map(clearExecutorRefusal);
			if (event.source === "system") {
				// An automatic resume consumes the stop's runaway signature. The collection is bounded
				// and never evicts: at capacity the reducer records nothing more and the controller
				// refuses further automatic recovery until the owner intervenes.
				const consumed = state.consumedRunawaySignatures ?? [];
				if (
					isRunawayStopReason(state.blockedReason) &&
					!consumed.includes(state.blockedReason!) &&
					consumed.length < MAX_CONSUMED_RUNAWAY_SIGNATURES
				) {
					newState.consumedRunawaySignatures = [...consumed, state.blockedReason!];
				}
			} else {
				// Owner intent: the recovery allowance starts over.
				newState.systemFailureStreak = 0;
				newState.consumedRunawaySignatures = [];
			}
			break;
		}

		case "system_stop_goal": {
			newState.status = event.status;
			newState.blockedReason = event.reason;
			if (event.status === "blocked") {
				newState.blockedBy = "system";
				const isNonProviderSystemStop =
					event.reason.startsWith("goal_tool_unavailable:") ||
					event.reason.startsWith("provider_turn_limit:") ||
					isRunawayStopReason(event.reason) ||
					isHeldGoalStopReason(event.reason);
				if (!isNonProviderSystemStop) {
					newState.systemFailureStreak = (state.systemFailureStreak ?? 0) + 1;
				}
			}
			break;
		}

		case "cancel_goal": {
			newState.status = "cancelled";
			newState.blockedReason = undefined;
			break;
		}
	}

	inheritCurrentWorkerEvidence(state, newState);

	if (
		proofLifecycle === "current" &&
		(event.type === "add_evidence" || event.type === "add_requirement" || event.type === "set_requirement_check")
	) {
		reconcileGoalEvidenceChange(state, newState, event);
		if (event.type !== "add_evidence" || event.kind === "check") compactGoalCheckEvidence(newState);
	}

	const goalChanged =
		state.status !== newState.status ||
		state.userGoal !== newState.userGoal ||
		state.tokenBudget !== newState.tokenBudget;
	if (
		goalChanged ||
		event.type === "add_requirement" ||
		(event.type === "set_requirement_check" &&
			!isDeepStrictEqual(state.requirements.find((item) => item.id === event.id)?.check, event.check))
	)
		newState.executionEpoch = newState.revision;

	if (event.type === "resume_goal" || (canReopenTerminalGoal(event) && goalChanged))
		newState = { ...newState, lifecycleEpoch: (state.lifecycleEpoch ?? 0) + 1 };

	// The block origin lives exactly as long as the block: one rule for every transition out of it.
	if (newState.status === "blocked" || newState.blockedBy === undefined) return newState;
	const { blockedBy: _endedBlock, ...unblocked } = newState;
	return unblocked;
}

export function shouldContinueGoalLoop(args: { state: GoalState; maxStallTurns: number; now: string }): boolean {
	return isGoalExecutionActive(args.state.status);
}

export function serializeGoalState(state: GoalState): string {
	return JSON.stringify(cloneGoalStateForStorage(state), null, 2);
}

export function parseGoalState(text: string): GoalState | undefined {
	try {
		const parsed: unknown = JSON.parse(text);
		if (!isGoalState(parsed)) return undefined;
		return cloneGoalStateForStorage(parsed);
	} catch {
		return undefined;
	}
}
