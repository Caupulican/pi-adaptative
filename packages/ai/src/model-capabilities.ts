import {
	isAnthropicAdaptiveThinkingModel,
	isAnthropicClaudeModel,
	mapAnthropicThinkingEffort,
	usesAdaptiveAnthropicThinking,
} from "./providers/anthropic-model-family.ts";
import {
	type Api,
	type Model,
	type ModelServiceTier,
	type ModelThinkingLevel,
	RANKED_THINKING_LEVELS,
	type ThinkingLevelMap,
} from "./types.ts";

/** These retired OpenAI IDs can still appear in pricing feeds and saved model references. */
export function retiredDaybreakModelError(provider: string | undefined, id: string): string | undefined {
	if (provider && provider !== "openai-codex" && provider !== "openai" && provider !== "azure-openai-responses")
		return undefined;
	if (!/^gpt-daybreak-(?:blue|red)-latest$/i.test(id)) return undefined;
	return "Daybreak is no longer a model. Select a supported openai-codex model with --model or /model, then use /daybreak on.";
}

/** Scheduling entitlement comes from exact advertised metadata, not a model-name heuristic. */
export function isModelServiceTierAdvertised<TApi extends Api>(
	model: Model<TApi>,
	tier: string,
	serviceTiers: readonly ModelServiceTier[] | undefined = model.serviceTiers,
): boolean {
	return serviceTiers?.some((candidate) => candidate.id === tier) ?? false;
}

/** Persistent is an explicit Codex mode, outside the ranked effort fallback order. */
export function supportsPersistentThinking<TApi extends Api>(model: Model<TApi>): boolean {
	return (
		model.reasoning &&
		model.provider === "openai-codex" &&
		model.api === "openai-codex-responses" &&
		model.thinkingLevelMap?.persistent === "disabled"
	);
}

export function getSupportedThinkingLevels<TApi extends Api>(model: Model<TApi>): ModelThinkingLevel[] {
	if (!model.reasoning) return ["off"];

	const levels = RANKED_THINKING_LEVELS.filter((level) => {
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max" || level === "ultra") return mapped !== undefined;
		return true;
	});
	if (supportsPersistentThinking(model)) levels.push("persistent");
	return levels;
}

/** Adaptive Claude defaults minimal and low to the same wire effort on both routes. */
function getThinkingEffortMap(model: Model<Api>): ThinkingLevelMap | undefined {
	const map = model.thinkingLevelMap;
	if (map?.minimal !== undefined) return map;
	if (
		(model.api === "anthropic-messages" && usesAdaptiveAnthropicThinking(model as Model<"anthropic-messages">)) ||
		(model.api === "bedrock-converse-stream" &&
			isAnthropicClaudeModel(model) &&
			isAnthropicAdaptiveThinkingModel(model.id, model.name))
	)
		return { ...map, minimal: mapAnthropicThinkingEffort(model, "minimal") };
	return map;
}

export interface ThinkingCapabilities {
	readonly supportedLevels: readonly ModelThinkingLevel[];
	readonly effortMap?: ThinkingLevelMap;
}

/** A policy decision must see the supported labels and provider aliases from the same model. */
export function getThinkingCapabilities(model: Model<Api>): ThinkingCapabilities {
	return { supportedLevels: getSupportedThinkingLevels(model), effortMap: getThinkingEffortMap(model) };
}

/** Compare advertised effort, including aliases. An unrecognized provider value has no proven ordering. */
function effortRank(level: ModelThinkingLevel, map: ThinkingLevelMap | undefined): number {
	const mapped = map?.[level];
	if (mapped === undefined) return RANKED_THINKING_LEVELS.indexOf(level);
	if (typeof mapped !== "string") return -1;
	const effort = mapped.toLowerCase();
	const names: readonly string[] = RANKED_THINKING_LEVELS;
	return names.indexOf(effort === "none" ? "off" : effort);
}

/** Find the next supported label that moves both Pi's rank and the advertised provider effort in the same direction. */
export function stepThinkingLevel(
	level: ModelThinkingLevel,
	direction: "up" | "down",
	{ supportedLevels: supported, effortMap: map }: ThinkingCapabilities,
): ModelThinkingLevel | undefined {
	const start = RANKED_THINKING_LEVELS.indexOf(level);
	if (start < 0 || !supported.includes(level)) return undefined;
	const current = effortRank(level, map);
	if (current < 0) return undefined;
	const step = direction === "up" ? 1 : -1;
	for (let index = start + step; index >= 0 && index < RANKED_THINKING_LEVELS.length; index += step) {
		const candidate = RANKED_THINKING_LEVELS[index];
		if (!supported.includes(candidate)) continue;
		const rank = effortRank(candidate, map);
		if (rank >= 0 && (rank - current) * step > 0) return candidate;
	}
	return undefined;
}

export function clampThinkingLevel<TApi extends Api>(
	model: Model<TApi>,
	level: ModelThinkingLevel,
): ModelThinkingLevel {
	const availableLevels = getSupportedThinkingLevels(model);
	if (availableLevels.includes(level)) return level;

	if (level === "persistent") return resolveModelThinkingLevel(model, undefined);
	const requestedIndex = RANKED_THINKING_LEVELS.indexOf(level);
	if (requestedIndex === -1) return "off";

	for (let index = requestedIndex; index < RANKED_THINKING_LEVELS.length; index++) {
		const candidate = RANKED_THINKING_LEVELS[index];
		if (availableLevels.includes(candidate)) return candidate;
	}
	for (let index = requestedIndex - 1; index >= 0; index--) {
		const candidate = RANKED_THINKING_LEVELS[index];
		if (availableLevels.includes(candidate)) return candidate;
	}
	return "off";
}

/** Resolve caller intent and model metadata to one supported level. */
export function resolveModelThinkingLevel<TApi extends Api>(
	model: Model<TApi>,
	requestedLevel: ModelThinkingLevel | undefined,
	fallbackLevel: ModelThinkingLevel = "medium",
): ModelThinkingLevel {
	const implicit = model.defaultThinkingLevel ?? fallbackLevel;
	return clampThinkingLevel(model, requestedLevel ?? (implicit === "persistent" ? "medium" : implicit));
}
