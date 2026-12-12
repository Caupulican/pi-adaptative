/**
 * Pi Harness Mixture of Experts (H-MoE) — Expert Routing Contracts.
 * Canonical schemas and their TypeScript views for expert routing records.
 */

import { StringEnum } from "@caupulican/pi-ai/typebox-helpers";
import { type Static, type TObject, Type } from "typebox";
import type { ModelCapabilityCard } from "./capability-card.ts";
import { expertIndependenceSchema, hmoePresetSchema, hmoeTeamStrategySchema, hmoeWeightsSchema } from "./vocabulary.ts";

export const EXPERT_ROUTING_SCHEMA_VERSION = "1.0" as const;

export type ExpertSelectionMode = NonNullable<Static<typeof expertSelectionTraceSchema.properties.selection_mode>>;
export type ExpertRuntimeKind = Static<typeof expertDescriptorSchema.properties.runtime_kind>;
export type ExpertPrivacyClass = NonNullable<Static<typeof expertDescriptorSchema.properties.privacy_class>>;
export type ExpertWorkClass = Static<typeof workerCapabilityRequestSchema.properties.work_class>;
export type ExpertConsequence = Static<typeof workerCapabilityRequestSchema.properties.consequence>;
export type ExpertSuccessClass = Static<typeof outcomeFields.success_class>;

export type EstimateProvenance =
	| "measured_host"
	| "provider_pricing"
	| "historical_outcome"
	| "request_estimate"
	| "unknown";

const schemaOptions = { $schema: "https://json-schema.org/draft/2020-12/schema", additionalProperties: false };
// JSON arrays have no mutability; retain the public contracts' readonly views without duplicating their item schemas.
const strings = Type.Unsafe<readonly string[]>(Type.Array(Type.String()));
const object = Type.Record(Type.String(), Type.Unknown());
const nullableNumber = Type.Union([Type.Number(), Type.Null()]);
const nullableString = Type.Union([Type.String(), Type.Null()]);
const nonNegativeNumber = Type.Union([Type.Number({ minimum: 0 }), Type.Null()]);
const nonNegativeInteger = Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]);
const modelFields = {
	schema_version: Type.Literal(EXPERT_ROUTING_SCHEMA_VERSION),
	expert_id: Type.String(),
	provider: Type.String(),
	model_id: Type.String(),
	thinking_level: Type.String(),
};

export const workerCapabilityRequestSchema = Type.Object(
	{
		schema_version: modelFields.schema_version,
		request_id: Type.String(),
		objective_id: Type.String(),
		task_id: Type.String(),
		work_class: StringEnum([
			"retrieve",
			"investigate",
			"implement",
			"deterministic_test",
			"verify",
			"review",
			"replan",
		] as const),
		worker_role: Type.String(),
		consequence: StringEnum(["low", "medium", "high", "critical"] as const),
		routing_band: Type.Optional(StringEnum(["cheap", "medium", "expensive"] as const)),
		task_signature: Type.Optional(object),
		required_capabilities: Type.Optional(strings),
		required_tools: Type.Optional(strings),
		minimum_context_window: Type.Optional(nonNegativeInteger),
		fresh_context_required: Type.Optional(Type.Boolean()),
		independence_level: Type.Optional(expertIndependenceSchema),
		excluded_expert_ids: Type.Optional(strings),
		excluded_model_refs: Type.Optional(strings),
		/** Exact IDs excluded across providers for independent review. IDs may contain slashes. */
		excluded_model_ids: Type.Optional(strings),
		excluded_providers: Type.Optional(strings),
		local_only: Type.Optional(Type.Boolean()),
		remote_allowed: Type.Optional(Type.Boolean()),
		/** Metered API cost ceiling; subscriptions remain governed by their usage windows. */
		max_cost_usd: Type.Optional(nonNegativeNumber),
		target_latency_ms: Type.Optional(nonNegativeNumber),
		capability_escalation_requested: Type.Optional(Type.Boolean()),
		failure_signatures: Type.Optional(strings),
		/** The operator's hard provider/model allowlist; automatic routes cannot leave it. */
		allowed_model_refs: Type.Optional(strings),
		/** Preferences rank adequate candidates only after hard admission. */
		prefer_subscription: Type.Optional(Type.Boolean()),
		prefer_local: Type.Optional(Type.Boolean()),
		hmoe_preset: Type.Optional(hmoePresetSchema),
		hmoe_weights: Type.Optional(hmoeWeightsSchema),
		team_strategy: Type.Optional(hmoeTeamStrategySchema),
	},
	{ ...schemaOptions, $id: "urn:pi:hmoe:worker-capability-request:1.0" },
);
export interface WorkerCapabilityRequest extends Static<typeof workerCapabilityRequestSchema> {}

export const expertDescriptorSchema = Type.Object(
	{
		...modelFields,
		role: Type.String(),
		runtime_kind: StringEnum(["remote", "local", "managed-local"] as const),
		model_family: Type.Optional(nullableString),
		capability_class: Type.Optional(nullableString),
		capability_tier: Type.Optional(nullableString),
		tool_names: Type.Optional(strings),
		resource_profiles: Type.Optional(strings),
		context_window: Type.Optional(nonNegativeInteger),
		privacy_class: Type.Optional(StringEnum(["remote_allowed", "local_preferred", "local_only"] as const)),
		host_key: Type.Optional(nullableString),
		identity_digest: Type.Optional(Type.String()),
	},
	{ ...schemaOptions, $id: "urn:pi:hmoe:expert-descriptor:1.0" },
);
export interface ExpertDescriptor extends Static<typeof expertDescriptorSchema> {}

export const expertBindingSchema = Type.Object(
	{
		...modelFields,
		selection_id: Type.String(),
		request_id: Type.String(),
		role: Type.Optional(Type.String()),
		profile_id: Type.Optional(Type.String()),
		family: Type.Optional(nullableString),
		selection_trace_id: Type.String(),
		exploration: Type.Optional(Type.Boolean()),
		expected_cost_usd: Type.Optional(nullableNumber),
		expected_latency_ms: Type.Optional(nullableNumber),
	},
	{ ...schemaOptions, $id: "urn:pi:hmoe:expert-binding:1.0" },
);
export interface ExpertBinding extends Static<typeof expertBindingSchema> {}

export interface CandidateAdmissionEvaluation {
	allowed: boolean;
	reasonCodes: readonly string[];
	/** The candidate matched an owner pin for the requested worker role. */
	ownerPinApplied?: true;
}

export interface ExpertCandidateState {
	authenticated: boolean;
	quotaExhausted: boolean;
	providerHealthy: boolean;
	hostLoad?: number;
	localRuntimeWarm?: boolean;
	localResourcesInsufficient?: boolean;
	estimatedLatencyMs?: number;
	estimatedCostUsd?: number;
	costProvenance?: EstimateProvenance;
	latencyProvenance?: EstimateProvenance;
	concurrencySlotsAvailable?: number;
	/** Auth for this model is a real provider subscription: its spend is not metered (`isMeteredSpend`). */
	subscriptionBacked?: boolean;
}

export interface ExpertCandidate {
	descriptor: ExpertDescriptor;
	state: ExpertCandidateState;
	/** The model's capability facts, which System One reads when it chooses; host-side only. */
	card?: ModelCapabilityCard;
}

/** What the probe record says about this candidate on the request's lane. */
export type ExpertAdequacyClass = "known_fit" | "unprobed" | "known_unfit";

export interface ExpertFeatureVector {
	// Ability
	capabilityFit: number;
	roleProbeFitness: number;
	taskOutcomeFitness: number;
	toolReliability: number;
	reasoningFit: number;
	contextFit: number;

	// Operational
	costUtility: number;
	latencyUtility: number;
	availability: number;
	quotaHeadroom: number;
	localResourceFit: number;

	// Reliability
	recentSuccessLowerBound: number;
	failurePenalty: number;
	repetitionPenalty: number;
	verifierRejectionPenalty: number;

	// Strategic
	diversityBonus: number;
	privacyBonus: number;
	explorationBonus: number;
	/**
	 * 1 when the request prefers subscription-backed candidates and this one is; recorded for the
	 * trace. It is a class ordering applied by the ranking policy, not a term of `totalScore`.
	 */
	subscriptionPreferred: number;
	/**
	 * 1 when the request prefers local candidates and this candidate is local/managed-local;
	 * recorded for the trace.
	 */
	localPreferred?: number;
	/**
	 * Probe evidence on the lane this request uses, read from the same FitnessStore lane as
	 * `roleProbeFitness`. The ranking policy orders by this class ABOVE the subscription
	 * preference: a known-unfit expert is never preferred for being subscription-backed.
	 */
	adequacyClass: ExpertAdequacyClass;

	// Composite
	totalScore: number;
}

export interface ScoredExpertCandidate {
	candidate: ExpertCandidate;
	features: ExpertFeatureVector;
}

export interface ExpertCandidateRejection {
	candidate: ExpertCandidate;
	reasonCodes: readonly string[];
}

export interface ExpertSelectionPlan {
	primary: ExpertBinding;
	team: readonly ExpertBinding[];
	bindings: readonly ExpertBinding[];
	mode: ExpertSelectionMode;
	traceId: string;
	exploration: boolean;
	ownerPinApplied: boolean;
	/** Who chose the primary: System One's judgment, or the deterministic ranking (with why). */
	decidedBy?: {
		readonly kind: "system_one" | "ranking";
		readonly confidence?: number;
		readonly reasons: readonly string[];
	};
}

export const expertSelectionTraceSchema = Type.Object(
	{
		schema_version: modelFields.schema_version,
		trace_id: Type.String(),
		request_digest: Type.String(),
		policy_version: Type.String(),
		candidates: Type.Unsafe<readonly Record<string, unknown>[]>(Type.Array(object)),
		selected_expert_ids: Type.Unsafe<readonly string[]>(Type.Array(Type.String(), { minItems: 1 })),
		selection_mode: Type.Optional(
			StringEnum(["single", "primary_critic", "parallel_scouts", "independent_verifier", "committee"] as const),
		),
		owner_pin_applied: Type.Optional(Type.Boolean()),
		exploration: Type.Optional(Type.Boolean()),
		created_at: Type.Optional(Type.String()),
		effective_policy: Type.Optional(object),
	},
	{ ...schemaOptions, $id: "urn:pi:hmoe:selection-trace:1.0" },
);
export interface ExpertSelectionTrace extends Static<typeof expertSelectionTraceSchema> {}

export const expertCapacityLeaseSchema = Type.Object(
	{
		schema_version: modelFields.schema_version,
		lease_id: Type.String({ minLength: 1 }),
		selection_id: Type.String(),
		attempt_id: Type.String(),
		expert_id: Type.String(),
		model_ref: Type.String(),
		provider: Type.String(),
		runtime_key: Type.Optional(nullableString),
		fencing_token: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
		expires_at: Type.String(),
	},
	{ ...schemaOptions, $id: "urn:pi:hmoe:capacity-lease:1.0" },
);
export interface ExpertCapacityLease extends Readonly<Static<typeof expertCapacityLeaseSchema>> {}

const outcomeFields = {
	schema_version: StringEnum(["1.0", "1.1"] as const),
	outcome_id: Type.String(),
	expert_id: Type.String(),
	selection_id: Type.Optional(Type.String()),
	selection_trace_id: Type.Optional(Type.String()),
	attempt_id: Type.Optional(Type.String()),
	request_digest: Type.String(),
	task_id: Type.String(),
	work_class: Type.String(),
	role: Type.Optional(nullableString),
	task_signature_digest: Type.Optional(nullableString),
	success_class: StringEnum([
		"accepted",
		"partial_useful",
		"rejected",
		"blocked_external",
		"environment_failure",
		"routing_failure",
		"worker_contract_failure",
		"cancelled",
	] as const),
	failure_cause: nullableString,
	external_failure: Type.Optional(Type.Boolean()),
	semantic_progress: Type.Optional(nullableNumber),
	repair_rounds_caused: Type.Optional(Type.Integer({ minimum: 0 })),
	verification_passed: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
	verifier_rejected: Type.Optional(Type.Boolean()),
	cost_usd: Type.Optional(nonNegativeNumber),
	latency_ms: Type.Optional(nonNegativeNumber),
	input_tokens: Type.Optional(nonNegativeInteger),
	output_tokens: Type.Optional(nonNegativeInteger),
	recorded_at: Type.Optional(Type.String()),
};
export interface ExpertOutcomeRecord extends Static<TObject<typeof outcomeFields>> {}

export const expertOutcomeSchema = Type.Object(
	{
		...outcomeFields,
		schema_version: Type.Literal("1.0"),
		evidence_refs: Type.Optional(strings),
	},
	{ ...schemaOptions, $id: "urn:pi:hmoe:expert-outcome:1.0" },
);
export const expertOutcomeV11Schema = Type.Object(
	{
		...outcomeFields,
		schema_version: Type.Literal("1.1"),
	},
	{ ...schemaOptions, additionalProperties: true, $id: "urn:pi:hmoe:expert-outcome:1.1" },
);

export class NoEligibleExpertError extends Error {
	readonly request: WorkerCapabilityRequest;
	readonly rejectedCandidates: readonly ExpertCandidateRejection[];

	constructor(request: WorkerCapabilityRequest, rejectedCandidates: readonly ExpertCandidateRejection[]) {
		const reasons = Array.from(new Set(rejectedCandidates.flatMap((r) => r.reasonCodes))).join(", ");
		super(
			`No eligible expert for request '${request.request_id}' (workClass: ${request.work_class}, role: ${request.worker_role}). Reasons: [${reasons}]`,
		);
		this.name = "NoEligibleExpertError";
		this.request = request;
		this.rejectedCandidates = rejectedCandidates;
	}
}
