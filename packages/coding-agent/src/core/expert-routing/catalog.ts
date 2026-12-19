/**
 * Expert Catalog Materialization.
 * Implements EXPERT_CATALOG.md and HMOE-020 through HMOE-028.
 */

import type { Api, Model } from "@caupulican/pi-ai";
import { getSupportedThinkingLevels } from "@caupulican/pi-ai/models";
import { resolveCapabilityTier } from "../../kernel/capability-tier.ts";
import type { ModelAdaptationStore } from "../models/adaptation-store.ts";
import type { FitnessStore } from "../models/fitness-store.ts";
import { deriveModelCapabilityProfile } from "../models/model-capability.ts";
import type { ModelPerfProfile } from "../models/perf-profile.ts";
import { isMeteredSpend } from "../orchestration/risk-budget.ts";
import type { WorkerModelPinPolicy } from "../orchestration/worker-model-pins.ts";
import { buildCapabilityCard } from "./capability-card.ts";
import type {
	ExpertCandidate,
	ExpertCandidateState,
	ExpertPrivacyClass,
	ExpertRuntimeKind,
	WorkerCapabilityRequest,
} from "./contracts.ts";
import { materializeExpertDescriptor } from "./expert-identity.ts";
import { defaultModelFamilyResolver } from "./independence.ts";

/** The model registry members this module uses, declared by the module itself; the composition root passes the ModelRegistry. */
export interface CatalogModelSource {
	hasConfiguredAuth(model: Model<Api>): boolean;
	isUsingSubscription(model: Model<Api>): boolean;
}

export interface ExpertCatalogDeps {
	modelRegistry?: CatalogModelSource;
	/** Live router eligibility, already intersected with the owner's favorites and configured scopes. */
	getCandidateModels?: () => readonly Model<Api>[];
	fitnessStore?: FitnessStore;
	adaptationStore?: ModelAdaptationStore;
	modelPinPolicy?: WorkerModelPinPolicy;
	isModelExhausted?: (model: Model<Api>) => boolean;
	localRuntimeKeys?: readonly string[];
}

/** The reply size a measured decode speed is converted at to compare candidates' latency. */
const LATENCY_REFERENCE_OUTPUT_TOKENS = 1_000;

export class ExpertCatalog {
	private readonly deps: ExpertCatalogDeps;

	constructor(deps: ExpertCatalogDeps = {}) {
		this.deps = deps;
	}

	/**
	 * Materializes candidate experts for a given WorkerCapabilityRequest.
	 * Dynamically generates candidates without Cartesian explosion.
	 */
	async materializeCandidates(request: WorkerCapabilityRequest): Promise<readonly ExpertCandidate[]> {
		const allModels = this.deps.getCandidateModels?.() ?? [];
		const candidates: ExpertCandidate[] = [];
		// The operator's pool is a hard boundary applied at generation, so ranking is bounded early
		// rather than picking broadly and rejecting afterwards.
		const allowed = request.allowed_model_refs ? new Set(request.allowed_model_refs) : undefined;

		for (const model of allModels) {
			if (allowed && !allowed.has(`${model.provider}/${model.id}`)) {
				continue;
			}
			const runtimeKind = this._classifyRuntimeKind(model);
			const privacyClass = this._classifyPrivacyClass(runtimeKind);

			// Fast-path filter on local/remote constraints
			if (request.local_only && runtimeKind === "remote") {
				continue;
			}
			if (request.remote_allowed === false && runtimeKind === "remote") {
				continue;
			}

			// Determine candidate thinking levels for this model & work class
			const thinkingLevels = this._resolveCandidateThinkingLevels(model, request);

			const profile = deriveModelCapabilityProfile(model);
			const tier = resolveCapabilityTier({ capabilityClass: profile.class });
			const realToolSurface = this._resolveCandidateToolSurface(model, request.worker_role, profile);
			const modelFamily = defaultModelFamilyResolver(model.id, model.provider) ?? null;

			for (const thinkingLevel of thinkingLevels) {
				const descriptor = materializeExpertDescriptor({
					provider: model.provider,
					modelId: model.id,
					role: request.worker_role,
					thinkingLevel,
					runtimeKind,
					modelFamily,
					capabilityClass: profile.class,
					capabilityTier: tier,
					toolNames: realToolSurface,
					resourceProfiles: [],
					contextWindow: model.contextWindow ?? null,
					privacyClass,
					hostKey: runtimeKind !== "remote" ? (this.deps.localRuntimeKeys?.[0] ?? "local_host") : null,
				});

				const candidateState = this._resolveCandidateState(model);

				candidates.push({
					descriptor,
					state: candidateState,
					card: buildCapabilityCard(model, {
						subscription: candidateState.subscriptionBacked === true,
						// The probe evidence is read per request lane by the feature builder, which sets it.
						evidence: "unprobed",
						...(this._perf(model) ? { perf: this._perf(model) } : {}),
					}),
				});
			}
		}

		return candidates;
	}

	private _resolveCandidateToolSurface(
		model: Model<Api>,
		role: string,
		profile: ReturnType<typeof deriveModelCapabilityProfile>,
	): readonly string[] {
		if (
			profile.class === "minimal" ||
			(model.textToolCallProtocol === false && !model.reasoning && model.input.length === 0)
		) {
			return [];
		}
		if (role === "investigate" || role === "research" || role === "retrieval") {
			return ["read", "grep", "find", "ls", "repo_read"];
		}
		if (role === "verifier" || role === "review") {
			return ["read", "grep", "find", "ls", "repo_read", "run_process", "bash"];
		}
		// implementer / generalist / worker
		return ["read", "grep", "find", "ls", "repo_read", "write", "edit", "bash", "run_process"];
	}

	private _classifyRuntimeKind(model: Model<Api>): ExpertRuntimeKind {
		const p = model.provider.toLowerCase();
		if (p === "ollama" || p === "llama.cpp" || p === "llamacpp") {
			return "local";
		}
		if (p === "vllm" || p === "local-managed" || p === "managed-local") {
			return "managed-local";
		}
		return "remote";
	}

	private _classifyPrivacyClass(kind: ExpertRuntimeKind): ExpertPrivacyClass {
		if (kind === "local" || kind === "managed-local") {
			return "local_only";
		}
		return "remote_allowed";
	}

	/**
	 * Every thinking level the model supports: which one fits the task is System One's judgment (a fast
	 * model at a higher level can beat a slower one at a lower level), not a table by work class.
	 */
	private _resolveCandidateThinkingLevels(model: Model<Api>, _request: WorkerCapabilityRequest): readonly string[] {
		return getSupportedThinkingLevels(model);
	}

	/** The host's measured speed for a model, when it has served requests here. */
	private _perf(model: Model<Api>): ModelPerfProfile | undefined {
		return this.deps.adaptationStore?.get(`${model.provider}/${model.id}`).perf;
	}

	private _resolveCandidateState(model: Model<Api>): ExpertCandidateState {
		const authenticated = this.deps.modelRegistry ? this.deps.modelRegistry.hasConfiguredAuth(model) : true;
		const quotaExhausted = this.deps.isModelExhausted ? this.deps.isModelExhausted(model) : false;
		// Subscription truth is the registry's canonical ownership, never a hand-written provider list: spend on the model
		// is not metered (`isMeteredSpend`), so no dollar ceiling (`max_cost_usd`) holds it.
		const registry = this.deps.modelRegistry;
		const subscriptionBacked =
			typeof registry?.isUsingSubscription === "function" && !isMeteredSpend(model, registry);

		// Calculate approximate cost per token or call with explicit provenance
		// Model prices are already quoted per million tokens.
		const costPerMillion = model.cost?.input ?? 0;
		const estimatedCostUsd = costPerMillion > 0 ? (costPerMillion / 1_000_000) * 2000 : 0;
		const costProvenance = model.cost?.input ? "provider_pricing" : "unknown";

		// Latency from the host's measured decode speed: the time to write a reference reply of
		// LATENCY_REFERENCE_OUTPUT_TOKENS. The perf profile records tokens per second, never a mean
		// duration, so reading a duration from it always fell back to a guess.
		const decode = this._perf(model)?.decodeTokensPerSecond;
		const measured = decode !== undefined && decode > 0;
		const estimatedLatencyMs = measured
			? (LATENCY_REFERENCE_OUTPUT_TOKENS / decode) * 1000
			: model.reasoning
				? 1500
				: 500;
		const latencyProvenance = measured ? "measured_host" : "unknown";

		return {
			authenticated,
			quotaExhausted,
			providerHealthy: !quotaExhausted,
			localRuntimeWarm: true,
			estimatedCostUsd,
			estimatedLatencyMs,
			costProvenance,
			latencyProvenance,
			concurrencySlotsAvailable: 5,
			subscriptionBacked,
		};
	}
}
