import type { Api, Model } from "@caupulican/pi-ai";
import { getSupportedThinkingLevels } from "@caupulican/pi-ai/models";
import type { CapabilityEnvelope } from "../../kernel/autonomy-contracts.ts";
import { configuredModelCapabilityProfile, type ModelCapabilityProfile } from "../models/model-capability.ts";
import { isLocalExecutionModel } from "../models/model-endpoint.ts";
import type { ModelRegistry } from "../models/model-registry.ts";
import { resolveConfiguredModel } from "../models/model-resolver.ts";
import { envelopeCeilingUsd, isMeteredSpend } from "../orchestration/risk-budget.ts";
import type { NormalizedProfile, ProfileRegistry } from "../settings/profile-registry.ts";
import type { ModelCapabilitySettings } from "../settings/settings-schema.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface LaneModelResolverSettingsSource {
	getModelCapabilitySettings(): Required<ModelCapabilitySettings>;
	getProfileRegistry(): ProfileRegistry;
}

export interface LaneModelResolverDeps {
	getCwd(): string;
	getModel(): Model<Api> | undefined;
	getModelRegistry(): ModelRegistry;
	getSettingsManager(): LaneModelResolverSettingsSource;
	isModelExhausted(model: Model<Api>): boolean;
	/** The owner's live model policy; a lane model it disallows is reallocated. */
	isModelAllowed?(model: Model<Api>): boolean;
	allocateAllowedModel?(): Model<Api> | undefined;
}

export type LaneShipment =
	| { ok: true; model: Model<Api>; laneProfile?: NormalizedProfile }
	| { ok: false; skipReason: string };

export function clampLaneMaxUsd(settingsMaxUsd: number, foregroundMaxEstimatedUsd?: number): number {
	return Math.min(settingsMaxUsd, foregroundMaxEstimatedUsd ?? Number.POSITIVE_INFINITY);
}

/** Shared provider-neutral model/profile resolution for research and fitness lanes. */
export class LaneModelResolver {
	private readonly deps: LaneModelResolverDeps;

	constructor(deps: LaneModelResolverDeps) {
		this.deps = deps;
	}

	/** Whether spend on `model` is metered, read from the billing kind of its credential (`isMeteredSpend`). */
	isMeteredSpend(model: Model<Api> | undefined): boolean {
		return isMeteredSpend(model, this.deps.getModelRegistry());
	}

	/** The session envelope's dollar ceiling on spend made on `model`, by the billing of its credential (`envelopeCeilingUsd`). */
	envelopeCeilingUsd(envelope: CapabilityEnvelope | undefined, model: Model<Api> | undefined): number | undefined {
		return envelopeCeilingUsd(envelope, model, this.deps.getModelRegistry());
	}

	capabilityProfile(model: Model<Api>): ModelCapabilityProfile {
		return configuredModelCapabilityProfile(model, this.deps.getSettingsManager());
	}

	resolveModel(configuredPattern: string | undefined): Model<Api> | undefined {
		const model = this.resolveLaneModel(configuredPattern);
		if (!model || !this.deps.isModelAllowed || this.deps.isModelAllowed(model)) return model;
		return this.deps.allocateAllowedModel?.();
	}

	private resolveLaneModel(configuredPattern: string | undefined): Model<Api> | undefined {
		if (!configuredPattern) return this.deps.getModel() ?? undefined;
		const registry = this.deps.getModelRegistry();
		const selected = resolveConfiguredModel(configuredPattern, registry);
		if (selected.cause === "unresolved") return undefined;
		if (selected.model && !this.deps.isModelExhausted(selected.model)) return selected.model;

		// Only recover a real catalog model whose stored credential failed or reached quota.
		const unusable = selected.cause === "unauthed" ? selected.candidate : selected.model;
		const isCatalogModel = registry.find(unusable.provider, unusable.id) !== undefined;
		const hadStoredCredential =
			registry.authStorage.get(unusable.provider) !== undefined || registry.hasConfiguredAuth(unusable);
		return isCatalogModel && hadStoredCredential ? this.resolveHealthyFallback(unusable) : undefined;
	}

	private resolveHealthyFallback(unusableModel: Model<Api>): Model<Api> | undefined {
		const registry = this.deps.getModelRegistry();
		const needsXhigh = getSupportedThinkingLevels(unusableModel).includes("xhigh");
		const localOnly = isLocalExecutionModel(unusableModel);
		const candidates: Array<Model<Api> | undefined> = [
			this.deps.getModel(),
			this.deps.allocateAllowedModel?.(),
			...registry.getAvailable(),
		];
		for (const candidate of candidates) {
			if (!candidate) continue;
			if (candidate.provider === unusableModel.provider && candidate.id === unusableModel.id) continue;
			if (!registry.hasConfiguredAuth(candidate) || this.deps.isModelExhausted(candidate)) continue;
			if (localOnly && !isLocalExecutionModel(candidate)) continue;
			if (needsXhigh && !getSupportedThinkingLevels(candidate).includes("xhigh")) continue;
			return candidate;
		}
		return undefined;
	}

	resolveShipment(laneSettings: { model?: string; profile?: string }, missingModelReason: string): LaneShipment {
		let laneProfile: NormalizedProfile | undefined;
		if (laneSettings.profile) {
			laneProfile = this.deps
				.getSettingsManager()
				.getProfileRegistry()
				.resolveProfileRef(laneSettings.profile, this.deps.getCwd());
			if (!laneProfile) return { ok: false, skipReason: "lane_profile_not_found" };
		}

		let model: Model<Api> | undefined;
		if (laneSettings.model) {
			model = this.resolveModel(laneSettings.model);
			if (!model) return { ok: false, skipReason: missingModelReason };
		} else if (laneProfile?.model) {
			model = this.resolveModel(laneProfile.model);
			if (!model) return { ok: false, skipReason: "no_lane_profile_model" };
		} else {
			model = this.deps.getModel() ?? undefined;
			if (!model) return { ok: false, skipReason: missingModelReason };
		}
		if (this.deps.isModelExhausted(model)) {
			return { ok: false, skipReason: `${model.provider}/${model.id} model exhausted: quota` };
		}
		return { ok: true, model, laneProfile };
	}
}
