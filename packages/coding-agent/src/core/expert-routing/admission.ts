/**
 * Expert Hard Admission Policy.
 * Implements ADMISSION_AND_SELECTION.md, STRICT_RULES.md (Rules 9-18), and HMOE-029.
 */

import { formatModelRef } from "../models/model-identity.ts";
import { WORKER_ROLES } from "../orchestration/contracts.ts";
import { resolveWorkerModelPin, type WorkerModelPinPolicy } from "../orchestration/worker-model-pins.ts";
import type { CandidateAdmissionEvaluation, ExpertCandidate, WorkerCapabilityRequest } from "./contracts.ts";

export interface ExpertAdmissionPolicyDeps {
	modelPinPolicy?: WorkerModelPinPolicy;
}

export class ExpertAdmissionPolicy {
	private readonly deps: ExpertAdmissionPolicyDeps;

	constructor(deps: ExpertAdmissionPolicyDeps = {}) {
		this.deps = deps;
	}

	/**
	 * Evaluates hard admission filters for a candidate expert against the capability request.
	 * Returns allowed: boolean and list of rejection reason codes.
	 */
	evaluate(request: WorkerCapabilityRequest, candidate: ExpertCandidate): CandidateAdmissionEvaluation {
		const reasons: string[] = [];
		const desc = candidate.descriptor;
		const state = candidate.state;

		// 1. Authentication
		if (!state.authenticated) {
			reasons.push("auth_missing");
		}

		// 2. Quota & Provider Exhaustion
		if (state.quotaExhausted || !state.providerHealthy) {
			reasons.push("quota_exhausted");
		}

		// 3. Excluded Experts / Models / Providers
		const expertExcluded = request.excluded_expert_ids?.includes(desc.expert_id);
		if (expertExcluded) {
			reasons.push("expert_excluded");
		}

		const modelRef = formatModelRef({ provider: desc.provider, id: desc.model_id });
		const modelExcluded =
			request.excluded_model_ids?.includes(desc.model_id) ||
			request.excluded_model_refs?.includes(desc.model_id) ||
			request.excluded_model_refs?.includes(modelRef);
		if (modelExcluded) {
			reasons.push("model_excluded");
		}

		const providerExcluded = request.excluded_providers?.includes(desc.provider);
		if (providerExcluded) {
			reasons.push("provider_denied");
		}

		// 3b. Operator pool boundary (hard): an automatic route may never leave the customized pool.
		if (request.allowed_model_refs && !request.allowed_model_refs.includes(modelRef)) {
			reasons.push("model_not_in_pool");
		}

		// 4. Privacy and Locality Constraints
		if (request.local_only && desc.runtime_kind === "remote") {
			reasons.push("privacy_violation");
		}
		if (request.remote_allowed === false && desc.runtime_kind === "remote") {
			reasons.push("privacy_violation");
		}

		// 5. Context Window Capacity
		if (
			request.minimum_context_window !== undefined &&
			request.minimum_context_window !== null &&
			request.minimum_context_window > 0
		) {
			if (!desc.context_window || desc.context_window < request.minimum_context_window) {
				reasons.push("context_insufficient");
			}
		}

		// 6. Cost Hard Ceiling
		// A dollar ceiling holds metered (API) spend only; a subscription-backed candidate is held by its plan's usage windows.
		if (
			!state.subscriptionBacked &&
			request.max_cost_usd !== undefined &&
			request.max_cost_usd !== null &&
			state.estimatedCostUsd !== undefined
		) {
			if (state.estimatedCostUsd > request.max_cost_usd) {
				reasons.push("cost_hard_limit");
			}
		}

		// 7. Required Capabilities & Tools
		if (request.required_capabilities && request.required_capabilities.length > 0) {
			for (const cap of request.required_capabilities) {
				if (cap === "reasoning" && desc.thinking_level === "off") {
					reasons.push("thinking_unsupported");
				} else if (cap === "image_input" && candidate.card?.image !== true) {
					reasons.push("image_input_unsupported");
				} else if (cap.startsWith("tier:")) {
					const requiredTier = cap.slice("tier:".length);
					if (desc.capability_tier && desc.capability_tier !== requiredTier) {
						reasons.push("tier_unsupported");
					}
				}
			}
		}

		if (request.required_tools && request.required_tools.length > 0) {
			const availableTools = new Set(desc.tool_names ?? []);
			const missing = request.required_tools.some((t) => !availableTools.has(t));
			if (missing) {
				reasons.push("tools_insufficient");
			}
		}

		// 8. Local Resource Constraints
		if (desc.runtime_kind !== "remote" && state.localResourcesInsufficient) {
			reasons.push("local_resource_insufficient");
		}

		// 9. Owner Model Pins (Hard constraint)
		const policy = this.deps.modelPinPolicy;
		const role = policy && WORKER_ROLES.find((workerRole) => workerRole === desc.role);
		if (role && policy?.status === "invalid") reasons.push("worker_model_pins_invalid");
		const pin = policy && role && resolveWorkerModelPin(policy, role)?.binding;
		if (
			pin &&
			(pin.modelId !== desc.model_id || pin.provider !== desc.provider || pin.thinkingLevel !== desc.thinking_level)
		) {
			reasons.push("owner_pin_mismatch");
		}

		const level = request.independence_level;
		if (
			(level === "distinct_provider" && providerExcluded) ||
			((level === "distinct_model" || level === "distinct_family") && modelExcluded) ||
			(level === "distinct_profile" && expertExcluded)
		)
			reasons.push("independence_violation");

		return {
			allowed: reasons.length === 0,
			reasonCodes: reasons,
			...(pin && reasons.length === 0 ? { ownerPinApplied: true } : {}),
		};
	}
}
