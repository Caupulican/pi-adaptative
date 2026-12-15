import { MODELS } from "./models.generated.ts";
import type { Api, KnownProvider, Model } from "./types.ts";

export {
	clampThinkingLevel,
	getSupportedThinkingLevels,
	getThinkingCapabilities,
	isModelServiceTierAdvertised,
	resolveModelThinkingLevel,
	retiredDaybreakModelError,
	stepThinkingLevel,
	type ThinkingCapabilities,
} from "./model-capabilities.ts";
export { calculateCost } from "./usage.ts";

/** Resolve a provider-declared alias only after checking for a canonical ID in the caller's scope. */
export function findCatalogAlias(models: readonly Model<Api>[], provider: string, id: string): Model<Api> | undefined {
	let match: Model<Api> | undefined;
	for (const model of models) {
		if (model.provider !== provider || !model.catalogAliases?.includes(id)) continue;
		if (match) return undefined;
		match = model;
	}
	return match;
}

/** The canonical catalog model, or undefined when the provider does not list that ID or alias. */
export function getModel(provider: KnownProvider, modelId: string): Model<Api> | undefined {
	const providerModels = Object.hasOwn(MODELS, provider) ? MODELS[provider] : undefined;
	if (!providerModels) return undefined;
	if (Object.hasOwn(providerModels, modelId)) return providerModels[modelId];
	return findCatalogAlias(Object.values(providerModels), provider, modelId);
}

export function getProviders(): KnownProvider[] {
	return Object.keys(MODELS) as KnownProvider[];
}

export function getModels(provider: KnownProvider): Model<Api>[] {
	const providerModels = Object.hasOwn(MODELS, provider) ? MODELS[provider] : undefined;
	return providerModels ? Object.values(providerModels) : [];
}

/** Resolve a catalog price without inventing rates for an unknown model or an aggregate report. */
export function resolveCatalogPricing(provider: string, modelId: string): Model<Api> | undefined {
	if (provider === "google-antigravity") {
		const upstream = modelId.startsWith("gemini-")
			? "google"
			: modelId.startsWith("claude-")
				? "anthropic"
				: "openai";
		return getModel(upstream, modelId) ?? getModel(upstream, modelId.replace(/-(?:xhigh|low|medium|high)$/, ""));
	}
	if (!Object.hasOwn(MODELS, provider)) return undefined;
	return getModel(provider as KnownProvider, modelId);
}

/**
 * Check if two models are equal by comparing both their id and provider.
 * Returns false if either model is null or undefined.
 */
export function modelsAreEqual<TApi extends Api>(
	a: Pick<Model<TApi>, "provider" | "id"> | null | undefined,
	b: Pick<Model<TApi>, "provider" | "id"> | null | undefined,
): boolean {
	if (!a || !b) return false;
	return a.id === b.id && a.provider === b.provider;
}
