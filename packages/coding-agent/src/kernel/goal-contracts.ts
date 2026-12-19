/** Pure L0 goal-state contracts shared by context, compaction, and goals without upward edges. */

export type GoalStatus =
	| "active"
	| "paused"
	| "blocked"
	| "usage_limited"
	| "budget_limited"
	| "completed"
	| "cancelled";

export type RequirementStatus = "open" | "satisfied" | "blocked";

/** Narrow structural view of a goal requirement read by context and memory layers. */
export interface RequirementContract {
	readonly status: RequirementStatus;
	readonly text: string;
}

/** Narrow structural view of a goal state read by context, memory, and compaction layers. */
export interface GoalStateContract {
	readonly goalId: string;
	readonly userGoal: string;
	readonly status: GoalStatus;
	readonly requirements: readonly RequirementContract[];
}

/** One shared lifecycle classification for tools, runtime, persistence, and UI. */
export function isGoalExecutionActive(status: GoalStatus): status is "active" {
	return status === "active";
}
