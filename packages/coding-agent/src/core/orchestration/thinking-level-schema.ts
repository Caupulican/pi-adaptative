import { Type } from "typebox";
import { RANKED_THINKING_LEVELS, VALID_THINKING_LEVELS } from "../../kernel/thinking-level.ts";

/** Shared provider-facing thinking-level vocabulary for schemas at the orchestration boundary. */
export function orchestrationThinkingLevelSchema(description?: string) {
	return Type.Enum(VALID_THINKING_LEVELS, { type: "string", ...(description === undefined ? {} : { description }) });
}

export const ORCHESTRATION_THINKING_LEVEL_SCHEMA = orchestrationThinkingLevelSchema();

/** A model can advertise a default effort but cannot opt the session into Persistent. */
export const MODEL_DEFAULT_THINKING_LEVEL_SCHEMA = Type.Enum(RANKED_THINKING_LEVELS.filter((level) => level !== "off"));
