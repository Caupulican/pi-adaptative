import type { ThinkingLevel } from "../kernel/index.ts";

export const VALID_THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"ultra",
	"persistent",
] as const;

// Persistent changes task duration and must never be selected as a stronger reasoning effort.
export const RANKED_THINKING_LEVELS: readonly ThinkingLevel[] = VALID_THINKING_LEVELS.filter(
	(level) => level !== "persistent",
);

export function isValidThinkingLevel(level: unknown): level is ThinkingLevel {
	return typeof level === "string" && (VALID_THINKING_LEVELS as readonly string[]).includes(level);
}

export function normalizeProfileThinking(value: unknown, key: string): ThinkingLevel | undefined {
	const level = typeof value === "string" ? value.trim() : undefined;
	if (!level) return undefined;
	if (!isValidThinkingLevel(level)) throw new Error(`${key} must be one of ${VALID_THINKING_LEVELS.join(", ")}`);
	return level;
}
