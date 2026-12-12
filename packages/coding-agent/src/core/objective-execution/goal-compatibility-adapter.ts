/**
 * Goal Compatibility Adapter.
 * Bridges legacy goal actions to canonical DurableTaskRuntime and SystemOneController operations.
 * Implements reference/goal-compatibility-adapter.ts and STRICT_RULES.md.
 */

import { refuseGoalAction } from "../goals/goal-refusal.ts";
import type { GoalEvidenceKind, GoalEvidenceOutcome } from "../goals/goal-state.ts";
import type { DurableTaskRuntime } from "../orchestration/task-runtime.ts";
import type { SystemOneController } from "../system-one/controller.ts";
import { isPositiveSafeInteger } from "../util/value-guards.ts";

/**
 * @deprecated Shape of the legacy goal action API; replaced by the objective-execution types. Remove with GoalCompatibilityAdapter when no caller sends legacy goal actions.
 */
export interface LegacyGoalStart {
	goalId: string;
	userGoal: string;
	tokenBudget?: number;
}

/**
 * @deprecated Shape of the legacy goal action API; replaced by the objective-execution types. Remove with GoalCompatibilityAdapter when no caller sends legacy goal actions.
 */
export interface LegacyRequirement {
	id: string;
	description: string;
}

/**
 * @deprecated Shape of the legacy goal action API; replaced by the objective-execution types. Remove with GoalCompatibilityAdapter when no caller sends legacy goal actions.
 */
export interface LegacyEvidence {
	id: string;
	kind: GoalEvidenceKind;
	summary: string;
	path?: string;
	outcome?: GoalEvidenceOutcome;
}

/**
 * @deprecated Shape of the legacy goal action API; replaced by the objective-execution types. Remove with GoalCompatibilityAdapter when no caller sends legacy goal actions.
 */
export interface LegacySatisfyRequirement {
	requirementId: string;
	evidenceIds: readonly string[];
}

export interface GoalCompatibilityAdapterDeps {
	runtime: DurableTaskRuntime;
	systemOne: SystemOneController;
	getActiveGoalId?(): string | undefined;
}

/** @deprecated Use DurableTaskRuntime directly once both goal actions and saved goals have migrated. */
export function ensureLegacyGoalObjective(
	runtime: DurableTaskRuntime,
	{ goalId, userGoal, tokenBudget }: LegacyGoalStart,
	projection = runtime.getSnapshot(),
) {
	const existing = projection.objectives[goalId];
	if (existing) return existing.objective;
	if (tokenBudget !== undefined && !isPositiveSafeInteger(tokenBudget)) {
		throw new RangeError(refuseGoalAction({ kind: "start_token_budget_invalid" }).error);
	}
	return runtime.createObjective({
		objectiveId: goalId,
		title: userGoal,
		description: userGoal,
		riskBudget: { maxCostUsd: 10, ...(tokenBudget !== undefined ? { maxTokens: tokenBudget } : {}) },
	});
}

/** @deprecated Use CreateTaskInput once both goal actions and saved goals have migrated. */
export function legacyGoalTask(objectiveId: string, id: string, description: string) {
	const taskId = id.startsWith("task_") ? id : `task_${id}`;
	return { taskId, objectiveId, title: description, description, role: "implementer" as const };
}

export class GoalCompatibilityAdapter {
	private readonly runtime: DurableTaskRuntime;
	private readonly systemOne: SystemOneController;
	private readonly getActiveGoalId?: () => string | undefined;

	constructor(deps: GoalCompatibilityAdapterDeps) {
		this.runtime = deps.runtime;
		this.systemOne = deps.systemOne;
		this.getActiveGoalId = deps.getActiveGoalId;
	}

	/**
	 * Translates goal start into DurableTaskRuntime objective creation.
	 */
	async start(input: LegacyGoalStart): Promise<{ objectiveId: string; status: string }> {
		const { objectiveId, status } = ensureLegacyGoalObjective(this.runtime, input);
		return { objectiveId, status };
	}

	/**
	 * Translates legacy requirement into a task or acceptance criteria on the objective.
	 */
	async addRequirement(input: LegacyRequirement): Promise<{ taskId: string }> {
		const objectiveId = this.getActiveGoalId?.() ?? Object.keys(this.runtime.getSnapshot().objectives)[0];
		if (!objectiveId) {
			throw new Error("Cannot add requirement without an active objective.");
		}

		const task = legacyGoalTask(objectiveId, input.id, input.description);
		await this.runtime.createTask(task);
		return { taskId: task.taskId };
	}

	/** Legacy reports carry no host receipt for the claimed kind or outcome. */
	async addEvidence(input: LegacyEvidence): Promise<{ observationId: string; verified: boolean }> {
		const observation = this.systemOne.store.recordObservation({
			text: `[${input.kind}] ${input.summary}${input.path ? ` (${input.path})` : ""}`,
			source: {
				kind: input.kind === "test" ? "test" : "tool_output",
				locator: input.path ?? `evidence://${input.id}`,
				trust: "repository_untrusted_text",
			},
		});
		return { observationId: observation.id, verified: false };
	}

	/** Only the live goal host can bind the proposed citations to the current requirement. */
	async satisfyRequirement(_input: LegacySatisfyRequirement): Promise<{
		accepted: boolean;
		authoritativeSatisfied: boolean;
		reason: string;
	}> {
		return {
			accepted: true,
			authoritativeSatisfied: false,
			reason: "The goal host must verify that the cited evidence proves this requirement.",
		};
	}

	/**
	 * Non-authoritative progress telemetry (Rule 16). Does not advance canonical progress revision.
	 */
	async progress(): Promise<{ accepted: true; authoritativeProgressChanged: false }> {
		return { accepted: true, authoritativeProgressChanged: false };
	}

	/**
	 * Non-authoritative stall hint (Rule 17). Does not set authoritative stall state.
	 */
	async noProgress(): Promise<{ accepted: true; authoritativeStallChanged: false }> {
		return { accepted: true, authoritativeStallChanged: false };
	}

	/**
	 * Requests the next route evaluation cycle from the controller.
	 */
	async increment(): Promise<{ requestNextRoute: true }> {
		return { requestNextRoute: true };
	}

	/**
	 * Maps legacy complete call to completion_candidate proposal (Rule 19).
	 * Does not commit terminal success directly.
	 */
	async complete(): Promise<{ requestedCandidate: true; candidateCommitted: boolean }> {
		// Worker proposing completion; transitions to completion_candidate stage
		return { requestedCandidate: true, candidateCommitted: false };
	}
}
