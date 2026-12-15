import type { Model, ThinkingLevel, ThinkingLevelMap } from "../src/types.ts";
import { isRecord } from "../src/utils/value-guards.ts";
import { perMillionTokenRate } from "./model-catalog-pricing.ts";

// OpenRouter's wire effort vocabulary; "off" is represented by "none", and
// "ultra" is a harness orchestration level rather than a provider effort.
const OPENROUTER_REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export interface OpenRouterCatalogMetadata {
	/** Used only to select compatibility rules; never replaces the requested model ID. */
	targetId?: string;
	thinkingLevelMap?: ThinkingLevelMap;
	defaultThinkingLevel?: ThinkingLevel;
}

function readRate(pricing: Record<string, unknown>, field: string): number | undefined {
	return perMillionTokenRate(pricing[field], "OpenRouter " + field);
}

/** Preserve known zero prices. Missing base rates, unavailable rates and unrepresentable image fees are estimates. */
export function parseOpenRouterCatalogCost(
	value: unknown,
	kind: "text" | "image",
): Pick<Model<"openai-completions">, "cost" | "costDefaulted"> {
	if (value != null && !isRecord(value)) throw new Error("Invalid OpenRouter price object");
	const pricing = isRecord(value) ? value : {};
	let incomplete = false;
	const tokenRates = (record: Record<string, unknown>) => {
		const rate = (key: string, optional = false): number => {
			const amount = readRate(record, key);
			if (amount === undefined ? !optional : amount < 0) incomplete = true;
			return Math.max(0, amount ?? 0);
		};
		if (kind === "image") {
			for (const key of ["image", "image_output", "image_token"]) {
				if (readRate(record, key)) incomplete = true;
			}
		}
		return {
			input: rate("prompt"),
			output: rate("completion"),
			cacheRead: rate("input_cache_read", true),
			cacheWrite: rate("input_cache_write", true),
		};
	};
	const cost = tokenRates(pricing);
	const overridesValue = pricing.overrides ?? [];
	if (!Array.isArray(overridesValue)) throw new Error("Invalid OpenRouter price overrides");
	const overrides = overridesValue.flatMap((override: unknown) => {
		if (!isRecord(override)) throw new Error("Invalid OpenRouter price override");
		// Time-dependent discounts cannot be represented as context-window tiers.
		if (
			override.min_prompt_tokens === undefined ||
			override.utc_start !== undefined || override.utc_end !== undefined || override.utc_days !== undefined ||
			override.max_prompt_tokens !== undefined
		) return [];
		if (
			typeof override.min_prompt_tokens !== "number" ||
			!Number.isSafeInteger(override.min_prompt_tokens) ||
			override.min_prompt_tokens < 0
		) throw new Error("Invalid OpenRouter prompt-token price threshold");
		return [{ threshold: override.min_prompt_tokens, pricing: override }];
	});
	const thresholds = [...new Set(overrides.map((override) => override.threshold))].sort((left, right) => left - right);
	const tiers = thresholds.map((threshold) => {
		let effective = pricing;
		// Later applicable overrides win per price key, irrespective of threshold ordering.
		for (const override of overrides) {
			if (override.threshold <= threshold) effective = { ...effective, ...override.pricing };
		}
		return { inputTokensAbove: threshold, ...tokenRates(effective) };
	});
	return {
		cost: { ...cost, ...(tiers.length > 0 ? { tiers } : {}) },
		...(incomplete ? { costDefaulted: true } : {}),
	};
}

export function parseOpenRouterCatalogMetadata(value: unknown): OpenRouterCatalogMetadata {
	const metadata: OpenRouterCatalogMetadata = {};
	if (!isRecord(value)) return metadata;
	if (isRecord(value.alias_target) && typeof value.alias_target.slug === "string" && value.alias_target.slug.trim()) {
		metadata.targetId = value.alias_target.slug;
	}
	if (!isRecord(value.reasoning)) return metadata;
	const reasoning = value.reasoning;
	const efforts = reasoning.supported_efforts;
	if (
		Array.isArray(efforts) &&
		efforts.every((effort): effort is string => typeof effort === "string") &&
		OPENROUTER_REASONING_EFFORTS.some((effort) => efforts.includes(effort))
	) {
		const thinkingLevelMap: ThinkingLevelMap = {};
		for (const effort of OPENROUTER_REASONING_EFFORTS) {
			thinkingLevelMap[effort] = efforts.includes(effort) ? effort : null;
		}
		metadata.thinkingLevelMap = thinkingLevelMap;
		metadata.defaultThinkingLevel = OPENROUTER_REASONING_EFFORTS.find(
			(effort) => effort === reasoning.default_effort && efforts.includes(effort),
		);
	}
	if (reasoning.mandatory === true) {
		metadata.thinkingLevelMap = { ...metadata.thinkingLevelMap, off: null };
	}
	return metadata;
}
