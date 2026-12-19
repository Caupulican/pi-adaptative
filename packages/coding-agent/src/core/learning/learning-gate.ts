import type { LearningDecision } from "../../kernel/autonomy-contracts.ts";
import { isOneOf, isPlainRecord } from "../util/value-guards.ts";

const CHANGE_LAYERS = ["memory", "skill", "prompt", "extension", "tool", "script", "settings", "source"] as const;
export type DurableChangeLayer = (typeof CHANGE_LAYERS)[number];

export function isDurableChangeLayer(value: unknown): value is DurableChangeLayer {
	return isOneOf(CHANGE_LAYERS, value);
}

export interface DurableChangeProposal {
	id: string;
	layer: DurableChangeLayer;
	summary: string;
	evidenceIds?: readonly string[];
	rollbackPlan?: string;
}

export interface LearningGateSettings {
	enabled: boolean;
	autoApplyEnabled: boolean;
	confidenceThreshold: number;
	minObservations: number;
	allowedAutoApplyLayers: readonly DurableChangeLayer[];
	requireRollbackPlan?: boolean;
	requireEvidence?: boolean;
	/** default: false — a memory_replace/memory_remove (supersedes/deletes an existing fact) stays an
	 * approval-gated proposal even when otherwise eligible, unless explicitly opted in. */
	autoApplySupersessions?: boolean;
}

const MAX_DECISION_SUMMARY_LENGTH = 240;

function isConfidence(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

function isObservationCount(value: number): boolean {
	return Number.isSafeInteger(value) && value >= 0;
}

function boundedDecisionSummary(summary: string): string {
	if (summary.length <= MAX_DECISION_SUMMARY_LENGTH) return summary;
	return `${summary.slice(0, MAX_DECISION_SUMMARY_LENGTH - 1)}…`;
}

export function learningDecision(args: LearningDecision): LearningDecision {
	return {
		kind: args.kind,
		reasonCode: args.reasonCode,
		confidence: isConfidence(args.confidence) ? args.confidence : 0,
		summary: boundedDecisionSummary(args.summary),
		requiresApproval: args.requiresApproval,
		createdAt: args.createdAt,
	};
}

export function evaluateLearningDecision(args: {
	proposal: DurableChangeProposal;
	confidence: number;
	observations: number;
	contradictions: number;
	settings: LearningGateSettings;
	now?: string;
}): LearningDecision {
	const { proposal, confidence, observations, contradictions, settings, now } = args;
	const decide = (kind: LearningDecision["kind"], reasonCode: string) =>
		learningDecision({
			kind,
			reasonCode,
			confidence,
			summary: proposal.summary,
			requiresApproval: kind === "proposal",
			createdAt: now,
		});

	if (!settings.enabled) return decide("no-op", "learning_disabled");

	// Comparisons with NaN are false: validate both evidence and policy before any eligibility
	// comparison. Invalid input remains visible for review but can never authorize a durable write.
	const invalidEvidence =
		!isConfidence(confidence) || !isObservationCount(observations) || !isObservationCount(contradictions);
	const invalidPolicy = !isConfidence(settings.confidenceThreshold) || !isObservationCount(settings.minObservations);
	if (invalidEvidence || invalidPolicy)
		return decide("proposal", invalidEvidence ? "invalid_learning_evidence" : "invalid_learning_policy");

	// A replace/remove supersedes or deletes an existing fact — the reflection engine's
	// confront-before-write conflict signal — so by default it routes through approval rather than
	// silently overwriting prior memory. With `autoApplySupersessions` opted in, that signal no longer
	// short-circuits the decision outright: it FALLS THROUGH to the standard eligibility chain below,
	// so a supersession auto-applies only when everything else (threshold/observations/evidence/
	// rollback/autoApplyEnabled/layer) also passes.
	if (contradictions > 0 && !settings.autoApplySupersessions) return decide("proposal", "contradictions_present");

	if (confidence < settings.confidenceThreshold) {
		// Below-threshold confidence degrades to an approval-gated proposal, never a silent no-op:
		// learning stays fail-closed (it can only auto-apply above the threshold) while remaining
		// VISIBLE and audited. A silent no-op here disabled learning entirely under stock settings
		// (reflectionSourceConfidence < confidenceThreshold, reflection writes carrying no evidenceIds).
		return decide("proposal", "below_confidence_threshold");
	}

	if (observations < settings.minObservations) return decide("proposal", "insufficient_observations");

	if (settings.requireEvidence) {
		const hasEvidence =
			proposal.evidenceIds !== undefined &&
			proposal.evidenceIds.length > 0 &&
			proposal.evidenceIds.every((id) => typeof id === "string" && id.trim().length > 0);
		if (!hasEvidence) return decide("proposal", "missing_evidence");
	}

	if (settings.requireRollbackPlan) {
		const hasRollback = proposal.rollbackPlan !== undefined && proposal.rollbackPlan.trim().length > 0;
		if (!hasRollback) return decide("proposal", "missing_rollback_plan");
	}

	if (!settings.autoApplyEnabled) return decide("proposal", "auto_apply_disabled");

	const isAllowed = settings.allowedAutoApplyLayers.includes(proposal.layer);
	if (!isAllowed) return decide("proposal", "layer_not_allowed_for_auto_apply");

	return decide("apply", "eligible_auto_apply");
}

export function isLearningDecision(value: unknown): value is LearningDecision {
	if (!isPlainRecord(value)) return false;

	if (typeof value.kind !== "string" || !["no-op", "proposal", "apply"].includes(value.kind)) {
		return false;
	}

	if (typeof value.reasonCode !== "string") return false;
	if (!isConfidence(value.confidence)) return false;
	if (typeof value.summary !== "string") return false;
	if (typeof value.requiresApproval !== "boolean") return false;
	if (value.kind === "apply" && value.requiresApproval) return false;
	if (value.kind === "no-op" && value.requiresApproval) return false;
	if (value.createdAt !== undefined && typeof value.createdAt !== "string") return false;

	return true;
}

export function cloneLearningDecisionForStorage(decision: LearningDecision): LearningDecision {
	return {
		kind: decision.kind,
		reasonCode: decision.reasonCode,
		confidence: decision.confidence,
		summary: decision.summary,
		requiresApproval: decision.requiresApproval,
		createdAt: decision.createdAt,
	};
}
