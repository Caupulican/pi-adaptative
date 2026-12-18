/** Browser-safe custom message type constants shared between parent-input wake custody and provider tool projection. */

import type { SessionEntry } from "./session-entries.ts";

export const PARENT_INPUT_WAKE_CUSTOM_TYPE = "parent_input_wake";
export const ROUTINE_SESSION_PROMPT_TYPE = "routine-session-prompt";
export const PROACTIVE_ANGLE_CUSTOM_TYPE = "proactive-angle";
export const NO_ADDITIONAL_ANGLE_MARKER = "no_additional_angle";
export const TASK_STEPS_CONTEXT_CUSTOM_TYPE = "task_steps_context";
export const GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE = "goal_continuation_trigger";
export const GOAL_CONTINUATION_EVENT = "Goal continuation.";

/** Internal instructions and their delivery manifest stay private even in sessions saved with display enabled. */
export function isInternalParentPrompt(input: SessionEntry | { readonly customType: string }): boolean {
	let message: { readonly customType: string };
	if (!("type" in input) || input.type === "custom_message") message = input;
	else if (input.type === "message" && input.message.role === "custom") message = input.message;
	else return false;
	return message.customType === PROACTIVE_ANGLE_CUSTOM_TYPE || message.customType === PARENT_INPUT_WAKE_CUSTOM_TYPE;
}
