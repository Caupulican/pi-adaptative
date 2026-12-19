/** Shared thinking level module relocated into its owning architectural layer. */

import { type ModelThinkingLevel as ThinkingLevel, VALID_THINKING_LEVELS } from "@caupulican/pi-ai/types";

export { RANKED_THINKING_LEVELS, VALID_THINKING_LEVELS } from "@caupulican/pi-ai/types";

export function isValidThinkingLevel(level: unknown): level is ThinkingLevel {
	return typeof level === "string" && (VALID_THINKING_LEVELS as readonly string[]).includes(level);
}

export function normalizeProfileThinking(value: unknown, key: string): ThinkingLevel | undefined {
	const level = typeof value === "string" ? value.trim() : undefined;
	if (!level) return undefined;
	if (!isValidThinkingLevel(level)) throw new Error(`${key} must be one of ${VALID_THINKING_LEVELS.join(", ")}`);
	return level;
}
