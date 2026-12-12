import type { CandidateSnapshot } from "../system-one/candidate-snapshot.ts";
import { buildCompletionProof } from "../system-one/completion-proof.ts";
/**
 * Completion Coordinator.
 * Single owner for objective completion gating, assurance profiles, and delivery bundle creation.
 * Conforms to COMPLETION_COORDINATOR.md, DELIVERY_CONTRACT.md, and FINAL_PATCH_SPEC v2.1.
 */

import type { CompletionAssuranceProfile } from "../decision/policy.ts";
import { objectiveNeedsCorrectedOutcome, provenObjectiveCriterionIds } from "../orchestration/objective-criteria.ts";
import type { ObjectiveRuntimeState } from "../orchestration/task-runtime.ts";
import {
	buildDeliveryBundle,
	type DeliveryArtifact,
	type DeliveryBundle,
	type DeliveryVerificationRecord,
} from "./delivery-bundle.ts";

export type CompletionVerdict = "complete" | "not_complete" | "semantic_gate_unavailable";

export type SemanticEnhancedFallbackPolicy = "mechanical" | "mechanical_plus_reviewer" | "hold_semantic_gate";

export interface IndependentReviewerVerdict {
	readonly passed: boolean;
	readonly reviewerRef: string;
	readonly reasoning?: string;
	readonly blockingIssues?: readonly string[];
}

export interface CompletionEvaluationContext {
	readonly objective: ObjectiveRuntimeState;
	readonly executionState?: import("../system-one/types.ts").ExecutionState;
	readonly sourceRevision: string;
	readonly isCandidateCurrent: () => Promise<boolean>;
	readonly artifacts: readonly DeliveryArtifact[];
	readonly limitations: readonly string[];
	readonly repoRoot?: string;
	readonly candidateSnapshot?: CandidateSnapshot;
	readonly reviewer?: {
		review(input: {
			objectiveId: string;
			sourceRevision: string;
			acceptanceMatrix: Record<string, unknown>;
		}): Promise<IndependentReviewerVerdict> | IndependentReviewerVerdict;
	};
	readonly semanticEvaluator?: {
		evaluateCompletion(
			objectiveId: string,
			options?: { signal?: AbortSignal },
		): Promise<{
			passed: boolean;
			decisionRef?: string;
			failedGates?: readonly string[];
		}>;
	};
	readonly hasCalibratedEngine?: boolean;
	readonly fallbackPolicy?: SemanticEnhancedFallbackPolicy;
}

export type CompletionEvaluationResult = {
	readonly assuranceProfileRequested: CompletionAssuranceProfile;
	readonly assuranceProfileUsed?: CompletionAssuranceProfile;
	readonly deterministicGateRecords: readonly DeliveryVerificationRecord[];
	readonly reviewerRefs?: readonly string[];
	readonly semanticRefs?: readonly string[];
	readonly failedGates: readonly string[];
	readonly requiredNextProof: readonly string[];
	readonly fallbackChain: readonly string[];
	readonly candidateSnapshot?: CandidateSnapshot;
} & (
	| { readonly verdict: "complete"; readonly deliveryBundle: DeliveryBundle }
	| { readonly verdict: Exclude<CompletionVerdict, "complete">; readonly deliveryBundle?: never }
);

/** The sole producer of a successful completion verdict and its matching delivery bundle. */
export const CompletionCoordinator = {
	async evaluate(
		profile: CompletionAssuranceProfile,
		context: CompletionEvaluationContext,
		options?: { signal?: AbortSignal },
	): Promise<CompletionEvaluationResult> {
		options?.signal?.throwIfAborted();

		const required = profile === "system_one_required";
		const deterministicGateRecords: DeliveryVerificationRecord[] = [];
		const failedGates: string[] = [];
		const requiredNextProof: string[] = [];
		const fallbackChain: string[] = [];
		const unavailable = (gates: string[], proof: string): CompletionEvaluationResult => ({
			verdict: "semantic_gate_unavailable",
			assuranceProfileRequested: profile,
			deterministicGateRecords,
			failedGates: gates,
			requiredNextProof: [proof],
			fallbackChain,
		});
		const {
			objective,
			executionState: execState,
			candidateSnapshot: snapshot,
			repoRoot,
			artifacts,
			limitations,
		} = context;
		const { objectiveId, acceptanceCriteria } = objective.objective;
		const candidateRevision = snapshot?.candidateRevision ?? context.sourceRevision;
		if (required) {
			if (!context.hasCalibratedEngine || !context.semanticEvaluator)
				return unavailable(
					["system_one_required_but_unavailable", "semantic_gate_unavailable"],
					"provide_calibrated_decision_engine",
				);
			if (!execState)
				return unavailable(["execution_state_unavailable"], "supply_canonical_system_one_execution_state");
			if (repoRoot && !snapshot)
				return unavailable(["candidate_snapshot_unavailable"], "capture_candidate_snapshot_failed");
			if (["", "HEAD", "unversioned", "unresolved"].includes(candidateRevision.trim()))
				return unavailable(["candidate_revision_unavailable"], "resolve_exact_candidate_revision");
		}
		if (execState && snapshot) {
			const proof = buildCompletionProof(execState, snapshot);
			for (const gate of proof.gates) {
				deterministicGateRecords.push({
					gateId: gate.id,
					status: gate.status,
					required: gate.required,
					detail: gate.details,
				});
			}
			for (const reason of proof.failed_reasons) {
				failedGates.push(reason.id);
				if (reason.required_next_proof) {
					requiredNextProof.push(reason.required_next_proof);
				}
			}
		}

		const requiredCriteria = acceptanceCriteria
			.filter((criterion) => criterion.required)
			.map((criterion) => criterion.id);
		const acceptance = { criteria: requiredCriteria, evidence: objective.evidence };
		const proven = provenObjectiveCriterionIds(objective);
		if (objectiveNeedsCorrectedOutcome(objective)) {
			failedGates.push("corrected_outcome_unverified");
			deterministicGateRecords.push({
				gateId: "corrected_outcome",
				status: "failed",
				required: true,
				detail: "The amended objective still needs outcome proof.",
			});
		}
		for (const criterion of requiredCriteria) {
			if (!proven.has(criterion)) {
				failedGates.push(`criterion_unresolved:${criterion}`);
				deterministicGateRecords.push({
					gateId: `criterion:${criterion}`,
					status: "failed",
					required: true,
					detail: `No evidence for required criterion ${criterion}`,
				});
			}
		}

		if (objective.objective.status === "cancelled") {
			failedGates.push("objective_cancelled");
			deterministicGateRecords.push({
				gateId: "objective_status",
				status: "failed",
				required: true,
				detail: "Objective was cancelled.",
			});
		}

		if (failedGates.length) {
			return {
				verdict: "not_complete",
				assuranceProfileRequested: profile,
				deterministicGateRecords,
				failedGates,
				requiredNextProof,
				fallbackChain,
				candidateSnapshot: snapshot,
			};
		}

		const reject = (
			gates: readonly string[],
			proof: string,
			reviewerRefs?: string[],
		): CompletionEvaluationResult => ({
			verdict: "not_complete",
			assuranceProfileRequested: profile,
			deterministicGateRecords,
			...(reviewerRefs ? { reviewerRefs } : {}),
			failedGates: gates,
			requiredNextProof: [proof],
			fallbackChain,
		});
		const complete = async (
			used: CompletionAssuranceProfile,
			refs: Pick<CompletionEvaluationResult, "reviewerRefs" | "semanticRefs"> = {},
		): Promise<CompletionEvaluationResult> => {
			options?.signal?.throwIfAborted();
			const current = await context.isCandidateCurrent();
			options?.signal?.throwIfAborted();
			if (!current) return reject(["candidate_changed"], "review_current_candidate");
			// Only the mechanical and required profiles include the raw snapshot in the verdict.
			const includeSnapshot = profile === "mechanical" || required;
			const assurance = { assuranceProfileRequested: profile, assuranceProfileUsed: used };
			return {
				verdict: "complete",
				...assurance,
				deterministicGateRecords,
				...refs,
				failedGates: [],
				requiredNextProof: [],
				fallbackChain,
				deliveryBundle: buildDeliveryBundle({
					objectiveId,
					terminalStatus: "complete",
					sourceRevision: candidateRevision,
					acceptance,
					verification: deterministicGateRecords,
					artifacts,
					limitations,
					decisionRefs: refs.semanticRefs?.length ? refs.semanticRefs : undefined,
					reviewerRefs: refs.reviewerRefs,
					...assurance,
					diffDigest: includeSnapshot ? snapshot?.digest : undefined,
				}),
				...(includeSnapshot ? { candidateSnapshot: snapshot } : {}),
			};
		};

		if (profile === "mechanical") return complete(profile);
		if (required || profile === "semantic_enhanced") {
			if (!required) fallbackChain.push("semantic_enhanced");
			if (context.semanticEvaluator) {
				let result: Awaited<ReturnType<typeof context.semanticEvaluator.evaluateCompletion>> | undefined;
				try {
					result = await context.semanticEvaluator.evaluateCompletion(objectiveId, options);
					options?.signal?.throwIfAborted();
					if (typeof result?.passed !== "boolean")
						return reject(["semantic_evaluation_invalid"], "retry_semantic_evaluation");
				} catch (error) {
					options?.signal?.throwIfAborted();
					if (required) return reject(["semantic_evaluation_exception"], "retry_semantic_evaluation");
					fallbackChain.push(`semantic_exception:${String(error)}`);
				}
				if (result) {
					if (!result.passed)
						return required
							? reject(result.failedGates ?? ["semantic_verification_failed"], "resolve_semantic_gates")
							: reject(result.failedGates ?? ["semantic_check_failed"], "verify_finding_revise_and_recheck");
					return complete(profile, { semanticRefs: result.decisionRef ? [result.decisionRef] : [] });
				}
			}
			const fallback = context.fallbackPolicy ?? "mechanical";
			fallbackChain.push(`fallback_to:${fallback}`);
			if (fallback === "hold_semantic_gate") return reject(["semantic_gate_unmet"], "satisfy_semantic_gate");
			if (fallback === "mechanical") return complete(fallback);
			if (fallback !== "mechanical_plus_reviewer")
				return reject(["unknown_fallback_policy"], "configure_valid_fallback");
		}

		if (profile !== "mechanical_plus_reviewer" && profile !== "semantic_enhanced")
			return reject(["unknown_completion_profile"], "configure_valid_profile");
		if (!context.reviewer) return reject(["reviewer_unavailable"], "invoke_independent_reviewer");
		try {
			const review = await context.reviewer.review({
				objectiveId,
				sourceRevision: candidateRevision,
				acceptanceMatrix: acceptance,
			});
			options?.signal?.throwIfAborted();
			if (review.passed === true)
				return complete("mechanical_plus_reviewer", { reviewerRefs: [review.reviewerRef] });
			if (profile === "mechanical_plus_reviewer")
				return reject(["reviewer_rejected", ...(review.blockingIssues ?? [])], "address_reviewer_feedback", [
					review.reviewerRef,
				]);
		} catch {
			options?.signal?.throwIfAborted();
			if (profile === "mechanical_plus_reviewer") return reject(["reviewer_exception"], "retry_reviewer");
		}
		return reject(["reviewer_fallback_failed"], "resolve_reviewer_failures");
	},
};
