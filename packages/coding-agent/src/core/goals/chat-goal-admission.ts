/**
 * Plans the start of a chat goal (an owner's words asked for one) against the session's current goal, read without saving
 * anything: the one place that decides whether a chat goal starts and with which identity.
 */

import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { type GoalState, isGoalUnfinishedStatus } from "./goal-state.ts";
import { applyGoalAction } from "./goal-tool-core.ts";
import type { ExplicitChatGoal } from "./natural-language-goal.ts";

export type ChatGoalAdmission =
	| { status: "not_explicit" }
	| { status: "started"; state: GoalState }
	| { status: "unfinished_goal_exists"; state: GoalState };

/**
 * What starting `parsed` as a chat goal does against `current`. An unfinished goal is never replaced implicitly. The goal
 * records `ownerSourceId`, the owner source of the message that asked for it, when the owner evidence holds one.
 */
export function planExplicitChatGoal(
	current: GoalState | undefined,
	parsed: ExplicitChatGoal | undefined,
	admittedAt: string,
	ownerSourceId?: string,
): ChatGoalAdmission {
	if (!parsed) return { status: "not_explicit" };
	if (current && isGoalUnfinishedStatus(current.status)) {
		return { status: "unfinished_goal_exists", state: current };
	}
	const digest = sha256Hex(`${admittedAt}\0${current?.goalId ?? "none"}\0${parsed.objective}`).slice(0, 20);
	const result = applyGoalAction(
		current,
		{
			action: "start",
			goalId: `chat-${digest}`,
			userGoal: parsed.objective,
			tokenBudget: parsed.tokenBudget,
			...(ownerSourceId === undefined ? {} : { ownerSourceId }),
		},
		admittedAt,
	);
	if (!result.ok) throw new Error(result.error);
	return { status: "started", state: result.state };
}
