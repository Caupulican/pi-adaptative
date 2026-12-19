/**
 * Steering types and interfaces.
 * SteeringCertificate defines the stored record for urn:pi:steering:certificate:1.0.
 * Worker missions use urn:pi:steering:worker-mission:1.0.
 */

import type { SemanticEvaluationOccupancy } from "../../kernel/decision/engine.ts";
import type { Consequence } from "../../kernel/decision/primitives.ts";
import type { AuthorityKind } from "../system-one/authority-line.ts";

export class SystemOneSteeringUnavailableError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "SystemOneSteeringUnavailableError";
	}
}

/**
 * The engine gave no judgment for a checkpoint. Carries what the judgment would have decided, so the
 * caller applies the authority line: reversible work proceeds with the outage visible, an objective
 * transition holds.
 */
export class SteeringJudgmentUnavailableError extends SystemOneSteeringUnavailableError {
	readonly checkpointId: string;
	readonly authority: AuthorityKind;

	constructor(checkpointId: string, authority: AuthorityKind, cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause));
		this.name = "SteeringJudgmentUnavailableError";
		this.checkpointId = checkpointId;
		this.authority = authority;
	}
}

export class SteeringProtocolError extends Error {
	readonly checkpointId: string;
	readonly details?: unknown;

	constructor(message: string, checkpointId: string, details?: unknown) {
		super(`[${checkpointId}] Steering protocol error: ${message}`);
		this.name = "SteeringProtocolError";
		this.checkpointId = checkpointId;
		this.details = details;
	}
}

/** All judgment paths look up the same fully bound request. */
export interface CertificateLookupQuery {
	readonly request: SteeringCheckpointRequest;
	readonly objectiveId: string;
	readonly stateDigest: string;
	readonly evidenceRevision: number;
	readonly consequence: Consequence;
	readonly policyDigest: string;
	readonly programDigest: string;
	readonly provider: string;
	readonly model: string;
}

export type SteeringCheckpointId =
	| "JEV-001"
	| "JEV-002"
	| "JEV-003"
	| "JEV-004"
	| "JEV-006"
	| "JEV-007"
	| "JEV-008"
	| "JEV-009"
	| "JEV-010"
	| "JEV-011"
	| "JEV-012"
	| "JEV-013"
	| "JEV-014"
	| "JEV-015"
	| "JEV-016"
	| "JEV-024"
	| "JEV-025"
	| "JEV-026"
	| "JEV-027"
	| "JEV-028"
	| "JEV-031"
	| "JEV-032"
	| "JEV-033"
	| "JEV-034"
	| "JEV-035"
	| "JEV-036"
	| "JEV-040"
	| "JEV-041"
	| "JEV-042"
	| "JEV-043"
	| "JEV-044"
	| "JEV-045"
	| "JEV-WORKER-SUPERVISION";

export type SteeringDirectiveAction =
	| "continue_current_work"
	| "retrieve_more"
	| "investigate"
	| "implement"
	| "deterministic_verify"
	| "independent_review"
	| "replan"
	| "reroute_expert"
	| "resolve_capability"
	| "synthesize_capability"
	| "repair_capability"
	| "activate_capability"
	| "rollback_capability"
	| "completion_candidate"
	| "blocked_by_charter"
	| "blocked_external";

export interface SteeringDirective {
	readonly action: SteeringDirectiveAction;
	readonly reasonCodes: readonly string[];
	readonly metadata?: Record<string, unknown>;
}

export interface SteeringCheckpointRequest {
	readonly checkpointId: SteeringCheckpointId | string;
	readonly objectiveId?: string;
	readonly taskId?: string | null;
	readonly workUnitId?: string | null;
	readonly state: unknown;
	readonly evidenceRevision?: number;
	readonly consequence?: Consequence;
	readonly parentCertificateIds?: readonly string[];
	readonly signal?: AbortSignal;
	readonly occupancy?: SemanticEvaluationOccupancy;
}

export interface SteeringCertificatePolicyRef {
	readonly id: string;
	readonly version: string;
	readonly digest: string;
}

export interface SteeringCertificateQuestionPackRef {
	readonly id: string;
	readonly version: string;
	readonly digest: string;
}

export interface SteeringCertificateEngineRef {
	readonly provider: string;
	readonly model: string;
}

export type SteeringSemanticOutcome = "pass" | "fail" | "gather_more" | "repair" | "replan" | "block";

export class SteeringSemanticFailedError extends Error {
	readonly checkpointId: string;
	readonly outcome: SteeringSemanticOutcome;
	readonly failedPredicates: readonly string[];

	constructor(checkpointId: string, outcome: SteeringSemanticOutcome, failedPredicates: readonly string[]) {
		super(
			`[${checkpointId}] Checkpoint semantic gate failed with outcome '${outcome}': ${failedPredicates.join(", ")}`,
		);
		this.name = "SteeringSemanticFailedError";
		this.checkpointId = checkpointId;
		this.outcome = outcome;
		this.failedPredicates = failedPredicates;
	}
}

export interface SteeringCertificate {
	readonly schema_version: "1.0";
	readonly certificate_id: string;
	/** Durable observer row for the original judgment, including when this certificate is later reused. */
	readonly evaluation_id?: string;
	readonly objective_id: string;
	readonly task_id?: string | null;
	readonly work_unit_id?: string | null;
	readonly checkpoint_id: string;
	readonly state_digest: string;
	readonly evidence_revision: number;
	/** Legacy records without a confidence floor remain readable, but cannot authorize reuse. */
	readonly consequence?: Consequence;
	readonly policy: SteeringCertificatePolicyRef;
	readonly question_pack: SteeringCertificateQuestionPackRef;
	readonly engine: SteeringCertificateEngineRef;
	readonly answers: Record<string, unknown>;
	readonly directive: string;
	readonly action_confidence?: number;
	readonly policy_result?: string | null;
	readonly semantic_outcome?: SteeringSemanticOutcome;
	readonly failed_semantic_predicates?: readonly string[];
	/** Predicates the model could not settle either way. Open doubts, not rejections. */
	readonly unsure_semantic_predicates?: readonly string[];
	readonly parent_certificate_ids?: readonly string[];
	readonly usage?: Record<string, unknown>;
	readonly created_at: string;
}

export interface SteeringResult {
	readonly certificate: SteeringCertificate;
	readonly directive: SteeringDirective;
}
