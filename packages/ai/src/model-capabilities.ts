import type { Api, Model, ModelServiceTier, ModelThinkingLevel } from "./types.ts";

/** Scheduling entitlement comes from exact advertised metadata, not a model-name heuristic. */
export function isModelServiceTierAdvertised<TApi extends Api>(
	model: Model<TApi>,
	tier: string,
	serviceTiers: readonly ModelServiceTier[] | undefined = model.serviceTiers,
): boolean {
	return serviceTiers?.some((candidate) => candidate.id === tier) ?? false;
}

const EXTENDED_THINKING_LEVELS: ModelThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"ultra",
];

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

	const levels = EXTENDED_THINKING_LEVELS.filter((level) => {
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max" || level === "ultra") return mapped !== undefined;
		return true;
	});
	if (supportsPersistentThinking(model)) levels.push("persistent");
	return levels;
}

export function clampThinkingLevel<TApi extends Api>(
	model: Model<TApi>,
	level: ModelThinkingLevel,
): ModelThinkingLevel {
	const availableLevels = getSupportedThinkingLevels(model);
	if (availableLevels.includes(level)) return level;

	if (level === "persistent") return resolveModelThinkingLevel(model, undefined);
	const requestedIndex = EXTENDED_THINKING_LEVELS.indexOf(level);
	if (requestedIndex === -1) return "off";

	for (let index = requestedIndex; index < EXTENDED_THINKING_LEVELS.length; index++) {
		const candidate = EXTENDED_THINKING_LEVELS[index];
		if (availableLevels.includes(candidate)) return candidate;
	}
	for (let index = requestedIndex - 1; index >= 0; index--) {
		const candidate = EXTENDED_THINKING_LEVELS[index];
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
