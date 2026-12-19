import { goalObjectiveId } from "./goal-objective-id.ts";

export { goalObjectiveId, isGoalObjectiveId } from "./goal-objective-id.ts";

import type { BackgroundToolTaskRef } from "../execution/background-tool-task-controller.ts";
import { collectGoalToolTasks } from "../execution/background-tool-task-views.ts";
import { getTrustedRequirementEvidence } from "../goals/goal-acceptance.ts";
import type { GoalState } from "../goals/goal-state.ts";
import {
	type OpenTaskStepProjection,
	projectOpenTaskSteps,
	resolveTaskStepRequirementIds,
} from "../tasks/task-projection.ts";
import type { TaskStepsState } from "../tasks/task-state.ts";
import type { AcceptanceCriterion, EvidenceContract } from "./contracts.ts";
import { isGoalEvidenceMirror, projectGoalCoverageRecord } from "./goal-evidence-mirror.ts";
import { goalObjectiveRequirementDescription } from "./goal-objective-description.ts";
import type { CreateObjectiveInput, TaskRuntimeProjection } from "./task-runtime.ts";

export interface GoalObjectiveProjection extends CreateObjectiveInput {
	objectiveId: string;
	acceptanceCriteria: readonly AcceptanceCriterion[];
}

export interface RequirementExecutionProjection {
	requirementId: string;
	foregroundStepIds: readonly string[];
	delegatedTaskIds: readonly string[];
}

export interface SessionWorkStateProjection {
	objectiveId?: string;
	openTaskSteps: readonly OpenTaskStepProjection[];
	requirements: readonly RequirementExecutionProjection[];
	unlinkedOpenTaskStepIds: readonly string[];
	unknownRequirementIds: readonly string[];
	unboundDelegatedTaskIds: readonly string[];
	/** Running tool tasks owned by the goal or cited by the goal or an open step. */
	runningToolTaskIds: readonly string[];
}

export function projectGoalObjective(goal: GoalState): GoalObjectiveProjection {
	return {
		objectiveId: goalObjectiveId(goal.goalId),
		title: `Goal ${goal.goalId}`,
		description: goal.userGoal,
		constraints: [],
		acceptanceCriteria: goal.requirements.map((requirement) => ({
			id: requirement.id,
			description: goalObjectiveRequirementDescription(requirement),
			required: true,
		})),
		riskBudget: goal.tokenBudget !== undefined ? { maxTokens: goal.tokenBudget } : {},
	};
}

export function projectGoalAcceptanceEvidence(
	goal: GoalState,
	retained: readonly EvidenceContract[] = [],
): EvidenceContract[] {
	const occupied = new Set(
		retained.filter((item) => !isGoalEvidenceMirror(item, goal.goalId)).map((item) => item.evidenceId),
	);
	return goal.requirements.flatMap((requirement) => {
		const citations = getTrustedRequirementEvidence(goal, requirement);
		return citations.length === 0 ? [] : [projectGoalCoverageRecord(goal, requirement, citations, occupied)];
	});
}

function collectRelatedDelegatedTaskIds(
	runtime: TaskRuntimeProjection | undefined,
	objectiveId: string,
	boundLaneId: string | undefined,
): string[] {
	if (!runtime || !boundLaneId) return [];
	const direct = runtime.tasks[boundLaneId];
	if (!direct || direct.task.objectiveId !== objectiveId) return [];
	const related = new Set([boundLaneId]);
	let changed = true;
	while (changed) {
		changed = false;
		for (const task of Object.values(runtime.tasks)) {
			if (task.task.objectiveId !== objectiveId || !task.task.verificationOfTaskId) continue;
			if (!related.has(task.task.verificationOfTaskId) || related.has(task.task.taskId)) continue;
			related.add(task.task.taskId);
			changed = true;
		}
	}
	return [...related];
}

/** One read model joining outcome criteria, foreground planning, and delegated execution by stable ids. */
export function projectSessionWorkState(args: {
	goalState: GoalState | undefined;
	taskStepsState: TaskStepsState | undefined;
	taskRuntime?: TaskRuntimeProjection;
	backgroundToolTasks?: readonly BackgroundToolTaskRef[];
}): SessionWorkStateProjection {
	const openTaskSteps = projectOpenTaskSteps(args.taskStepsState);
	const citedUris = [
		...(args.goalState?.evidence.map((evidence) => evidence.uri).filter((uri): uri is string => Boolean(uri)) ?? []),
		...openTaskSteps.flatMap((step) => step.evidence ?? []),
	];
	const runningToolTaskIds = [
		...collectGoalToolTasks(args.backgroundToolTasks ?? [], args.goalState?.goalId, citedUris),
	]
		.filter((task) => task.status === "running")
		.map((task) => task.taskId);
	const goal = args.goalState;
	if (!goal) {
		return {
			openTaskSteps,
			requirements: [],
			unlinkedOpenTaskStepIds: openTaskSteps.map((step) => step.id),
			unknownRequirementIds: [...new Set(openTaskSteps.flatMap((step) => step.requirementIds ?? []))],
			unboundDelegatedTaskIds: [],
			runningToolTaskIds,
		};
	}

	const objectiveId = goalObjectiveId(goal.goalId);
	const foregroundByRequirement = new Map(goal.requirements.map((requirement) => [requirement.id, [] as string[]]));
	const unknownRequirementIds = new Set<string>();
	const unlinkedOpenTaskStepIds: string[] = [];
	for (const step of openTaskSteps) {
		const resolved = resolveTaskStepRequirementIds(step, goal.requirements);
		for (const unknownId of resolved.unknownIds) unknownRequirementIds.add(unknownId);
		if (resolved.matchedIds.length === 0) unlinkedOpenTaskStepIds.push(step.id);
		for (const requirementId of resolved.matchedIds) foregroundByRequirement.get(requirementId)?.push(step.id);
	}

	const requirements = goal.requirements.map((requirement) => ({
		requirementId: requirement.id,
		foregroundStepIds: foregroundByRequirement.get(requirement.id) ?? [],
		delegatedTaskIds: collectRelatedDelegatedTaskIds(args.taskRuntime, objectiveId, requirement.boundLaneId),
	}));
	const linkedDelegatedTaskIds = new Set(requirements.flatMap((requirement) => requirement.delegatedTaskIds));
	const unboundDelegatedTaskIds = Object.values(args.taskRuntime?.tasks ?? {})
		.filter((task) => task.task.objectiveId === objectiveId && !linkedDelegatedTaskIds.has(task.task.taskId))
		.map((task) => task.task.taskId);
	return {
		objectiveId,
		openTaskSteps,
		requirements,
		unlinkedOpenTaskStepIds,
		unknownRequirementIds: [...unknownRequirementIds],
		unboundDelegatedTaskIds,
		runningToolTaskIds,
	};
}
