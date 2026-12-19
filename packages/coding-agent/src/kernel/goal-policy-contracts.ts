/** Structural Layer 0 contracts replacing L2B -> L3 `core/goals/*` and `core/objective-execution/*` type/constant edges without pulling goal/objective runtimes into L0 or L2B. */

import { type GoalStatus, isGoalExecutionActive, type RequirementStatus } from "./goal-contracts.ts";

export { RULE_CONFLICT_NOTE } from "./l2a-policy-ports.ts";
export { type GoalStatus, isGoalExecutionActive, type RequirementStatus };
export type GoalClarificationCategory = "information" | "ambiguous_requirement" | "blocked_by_user_decision";
export type GoalClarificationStatus = "pending" | "answered" | "cancelled";
export type GoalEvidenceKind = "file" | "test" | "tool" | "user" | "finding" | "worker" | "check";
export type GoalEvidenceOutcome = "succeeded" | "failed" | "canceled";
export type GoalBlockOrigin = "system" | "agent";

export interface GoalClarification {
	requestId: string;
	category: GoalClarificationCategory;
	question: string;
	status: GoalClarificationStatus;
	requestedAt: string;
	answeredAt?: string;
	answerSummary?: string;
}

export interface GoalEvidenceRef {
	id: string;
	kind: GoalEvidenceKind;
	summary: string;
	uri?: string;
	verified?: boolean;
	outcome?: GoalEvidenceOutcome;
	directHostCheck?: true;
	sourceAttemptId?: string;
	requirementKey?: string;
	createdAt: string;
}

export interface GoalRequirementRef {
	id: string;
	text: string;
	status: RequirementStatus;
	evidenceIds: readonly string[];
	proofKey?: string;
	definitionAt?: string;
	definitionRevision?: number;
	blockedReason?: string;
	createdAt: string;
	updatedAt: string;
	check?: {
		command: string;
		expectExitCode?: number;
	};
}

/** Narrow structural view of `GoalState` for L2B consumers that do not mutate goal reducer state. */
export interface GoalStateRef {
	goalId: string;
	userGoal: string;
	ownerSourceId?: string;
	ownerActivatedAt?: string;
	status: GoalStatus;
	revision?: number;
	readonly lifecycleEpoch?: number;
	progressRevision?: number;
	executionEpoch?: number;
	tokenBudget?: number;
	tokensUsed?: number;
	requirements: readonly GoalRequirementRef[];
	evidence: readonly GoalEvidenceRef[];
	createdAt: string;
	updatedAt: string;
	lastProgressAt: string;
	blockedReason?: string;
	blockedBy?: GoalBlockOrigin;
	clarifications?: readonly GoalClarification[];
	continuationTurnsUsed?: number;
	continuationWallClockMs?: number;
	continuationSpendUsd?: number;
	continuationWorkerSpendUsd?: number;
}

export type ObjectiveRouteName =
	| "retrieve"
	| "investigate"
	| "implement"
	| "deterministic_test"
	| "verify"
	| "review"
	| "replan"
	| "continue_current_worker"
	| "wait_for_worker"
	| "wait_for_tool"
	| "escalate_capability"
	| "completion_candidate"
	| "blocked_external"
	| "owner_required"
	| "cancel"
	| "unrecoverable";

export interface ObjectiveRouteRef {
	readonly schema_version: "1.0";
	readonly cycle_id: string;
	readonly objective_id: string;
	readonly route: ObjectiveRouteName;
	readonly reason_codes: readonly string[];
	readonly task_id?: string | null;
	readonly attempt_id?: string | null;
	readonly target_requirement_ids?: readonly string[];
	readonly target_hypothesis_ids?: readonly string[];
	readonly validation_decision_ids?: readonly string[];
}

export type RepairWorkClass =
	| "retrieve"
	| "investigate"
	| "implement"
	| "deterministic_test"
	| "verify"
	| "review"
	| "replan";

export interface RepairWorkRef {
	readonly schema_version: "1.0";
	readonly repair_id: string;
	readonly objective_id: string;
	readonly failed_gate_id: string;
	readonly reason: string;
	readonly required_next_proof: string;
	readonly recommended_work_class: RepairWorkClass;
	readonly acceptance_criterion_ids?: readonly string[];
	readonly prior_failed_strategy_fingerprints?: readonly string[];
	readonly independent_worker_required?: boolean;
}

export interface RepositoryWorkBaselineRef {
	readonly root: string;
	readonly revision: string;
}

export type RepositoryEffectRef = "typed_owned_write" | "observe" | "none";

export interface RepositoryWorkEvidenceScopeRef<TBaseline = unknown> {
	readonly repositoryRoot: string;
	readonly pathScope?: "repository";
	readonly pendingObservationIds?: readonly string[];
	readonly baseline?: TBaseline;
	readonly changedPaths: readonly string[];
	readonly observedMutation?: true;
	readonly diagnostic?: string;
}

export interface RepositoryWorkEvidenceJournalRef<TScope = RepositoryWorkEvidenceScopeRef, TOptions = unknown> {
	isCurrentBranchAnchor(branchAnchor: string | undefined): boolean;
	ensureBaseline(
		objectiveId: string,
		cwd: string,
		options?: TOptions,
	): Promise<{
		readonly repositoryRoot: string;
		readonly created: boolean;
		readonly branchAnchor?: string;
		readonly baselineStatus: "captured" | "unversioned" | "unavailable";
	}>;
	recordBaselineDiagnostic(
		objectiveId: string,
		repositoryRoot: string,
		reason: string,
		branchAnchor?: string,
	): Promise<void>;
	openObservation(
		objectiveId: string,
		repositoryRoot: string,
		observationId: string,
		input: { readonly effect: RepositoryEffectRef; readonly branchAnchor?: string },
	): Promise<void>;
	closeObservation(
		objectiveId: string,
		repositoryRoot: string,
		observationId: string,
		branchAnchor?: string,
	): Promise<void>;
	recordObservedChange(
		objectiveId: string,
		repositoryRoot: string,
		changedPaths: readonly string[],
		input: {
			readonly operationSucceeded: boolean;
			readonly effect: RepositoryEffectRef;
			readonly observedMutation: true;
			readonly observationId?: string;
			readonly pathScope?: "repository";
			readonly diagnostic?: string;
			readonly branchAnchor?: string;
		},
	): Promise<void>;
	recoverObservations(objectiveId: string, activeObservationIds: readonly string[], options?: TOptions): Promise<void>;
	getWorkEvidence(objectiveId: string): readonly TScope[];
}
