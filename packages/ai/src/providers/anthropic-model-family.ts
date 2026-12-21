import type { Api, Model, SimpleStreamOptions } from "../types.ts";

export type AnthropicEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type AnthropicThinkingDisplay = "summarized" | "omitted";

/** Recognize native IDs, gateway IDs and display names for Claude Haiku 5.5. */
export function isAnthropicHaiku55(value: string): boolean {
	const normalized = normalizeAnthropicModelName(value);
	return /haiku-5-5(?:[-/]|$)/.test(normalized);
}

/** Claude Opus 5.5 always reasons, including when the thinking field is omitted. */
export function isAnthropicOpus55(value: string): boolean {
	return /opus-5-5(?:[-/]|$)/.test(normalizeAnthropicModelName(value));
}

/** Recognize native IDs, gateway IDs and display names for Claude Opus 5.6. */
export function isAnthropicOpus56(value: string): boolean {
	return /opus-5-6(?:[-/]|$)/.test(normalizeAnthropicModelName(value));
}

/** Recognize native IDs, gateway IDs and display names for Claude Sonnet 5.6. */
export function isAnthropicSonnet56(value: string): boolean {
	return /sonnet-5-6(?:[-/]|$)/.test(normalizeAnthropicModelName(value));
}

/** Claude Opus 4.7+, Sonnet 5.5/5.6, and Haiku 5.5 reject explicit temperature values. */
export function isAnthropicTemperatureUnsupportedModel(id: string, name?: string): boolean {
	const matches = (value: string) =>
		/opus-4-[78]|opus-5|sonnet-5-[56]/.test(normalizeAnthropicModelName(value)) || isAnthropicHaiku55(value);
	return matches(id) || (!!name && matches(name));
}

function normalizeAnthropicModelName(value: string): string {
	return value.toLowerCase().replace(/[\s_.:]+/g, "-");
}

/** Mandatory reasoning follows model identity even when a custom catalog omits compatibility metadata. */
export function requiresAnthropicThinking(model: Model<"anthropic-messages">): boolean {
	const needs = (value: string) => isAnthropicOpus55(value) || isAnthropicOpus56(value) || isAnthropicSonnet56(value);
	return needs(model.id) || needs(model.name);
}

export function usesAdaptiveAnthropicThinking(model: Model<"anthropic-messages">): boolean {
	return model.compat?.forceAdaptiveThinking === true || requiresAnthropicThinking(model);
}

/** Application inference profile IDs can be opaque. Check the display name as well. */
export function isAnthropicClaudeModel(model: Pick<Model<Api>, "id" | "name">): boolean {
	const id = model.id.toLowerCase();
	const name = model.name?.toLowerCase() ?? "";
	return (
		id.includes("anthropic.claude") ||
		id.includes("anthropic/claude") ||
		name.includes("anthropic.claude") ||
		name.includes("anthropic/claude") ||
		name.includes("claude")
	);
}

/** Used by the catalog and by Bedrock profiles whose display name carries the family. */
export function isAnthropicAdaptiveThinkingModel(id: string, name?: string): boolean {
	const matches = (value: string) =>
		/opus-4-[678]|opus-5|sonnet-4-6|sonnet-5|fable-5/.test(normalizeAnthropicModelName(value)) ||
		isAnthropicHaiku55(value);
	return matches(id) || (!!name && matches(name));
}

/**
 * Map ThinkingLevel to Anthropic effort levels for adaptive thinking.
 * The catalog defines which effort levels each model supports.
 */
export function mapAnthropicThinkingEffort(
	model: Pick<Model<Api>, "thinkingLevelMap">,
	level: SimpleStreamOptions["reasoning"],
): AnthropicEffort {
	const mapped = level && level !== "persistent" ? model.thinkingLevelMap?.[level] : undefined;
	if (typeof mapped === "string") return mapped as AnthropicEffort;
	if (level === "minimal" || level === "low") return "low";
	return level === "medium" ? "medium" : "high";
}
