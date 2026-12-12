/**
 * Goal State Migration to DurableTaskRuntime and SystemOne.
 * Implements idempotent, backup-preserving dry-run and apply migration.
 */

import { sha256Json } from "../../kernel/utils/sha256.ts";
import type { GoalState } from "../goals/goal-state.ts";
import type { DurableTaskRuntime } from "../orchestration/task-runtime.ts";
import { projectCanonicalTruth } from "../system-one/canonical-truth.ts";
import type { SystemOneController } from "../system-one/controller.ts";
import { ensureLegacyGoalObjective, legacyGoalTask } from "./goal-compatibility-adapter.ts";

export const GOAL_MIGRATION_SCHEMA_VERSION = "1.0" as const;
export const CURRENT_GOAL_MIGRATION_VERSION = "1.0.0" as const;

export interface GoalMigrationRecord {
	readonly schema_version: typeof GOAL_MIGRATION_SCHEMA_VERSION;
	readonly legacy_goal_id: string;
	readonly objective_id: string;
	readonly migration_version: string;
	readonly source_digest: string;
	readonly status: "dry_run" | "migrated" | "verified" | "failed";
	readonly mapped_requirement_ids?: readonly string[];
	readonly mapped_evidence_ids?: readonly string[];
	readonly warnings?: readonly string[];
	readonly backupSnapshot?: Readonly<GoalState>;
}

export class GoalMigrationError extends Error {
	constructor(message: string) {
		super(`GoalMigrationError: ${message}`);
		this.name = "GoalMigrationError";
	}
}

/**
 * Computes a deterministic SHA-256 digest of a GoalState snapshot.
 */
export function computeGoalStateDigest(state: GoalState): string {
	const canonical = {
		goalId: state.goalId,
		userGoal: state.userGoal,
		status: state.status,
		tokenBudget: state.tokenBudget,
		tokensUsed: state.tokensUsed,
		requirements: state.requirements?.map((r) => ({ id: r.id, desc: r.text, status: r.status })),
		evidence: state.evidence?.map((e) => ({ id: e.id, kind: e.kind, summary: e.summary })),
	};
	return sha256Json(canonical);
}

/**
 * Migrates a legacy GoalState into DurableTaskRuntime and SystemOneController.
 * Supports dry-run, preserves backup, preserves budgets, requirements, evidence, and blockers.
 * Strictly idempotent (Rule 54).
 *
 * @deprecated Migrates a legacy GoalState into the durable task runtime; remove when no legacy GoalState can be read.
 */
export async function migrateGoalState(
	legacyState: GoalState,
	deps: {
		runtime?: DurableTaskRuntime;
		systemOne?: SystemOneController;
	},
	options?: { dryRun?: boolean },
): Promise<GoalMigrationRecord> {
	if (!legacyState || typeof legacyState !== "object" || !legacyState.goalId) {
		throw new GoalMigrationError("Invalid legacy GoalState provided for migration.");
	}

	const objectiveId = legacyState.goalId;
	const identity = {
		schema_version: GOAL_MIGRATION_SCHEMA_VERSION,
		legacy_goal_id: objectiveId,
		objective_id: objectiveId,
		migration_version: CURRENT_GOAL_MIGRATION_VERSION,
		source_digest: computeGoalStateDigest(legacyState),
	} as const;
	const mapped = {
		mapped_requirement_ids: Array.from(legacyState.requirements ?? [], (req) => req.id),
		mapped_evidence_ids: Array.from(legacyState.evidence ?? [], (ev) => ev.id),
		warnings: undefined,
		// Preserve an independent pre-migration backup even if applying the mapping fails (Rule 55, OEL-041).
		backupSnapshot: JSON.parse(JSON.stringify(legacyState)) as GoalState,
	};
	if (options?.dryRun) return { ...identity, status: "dry_run", ...mapped };

	// Apply migration to DurableTaskRuntime and SystemOneController
	try {
		if (deps.runtime) {
			const projection = deps.runtime.getSnapshot();
			await ensureLegacyGoalObjective(deps.runtime, legacyState, projection);
			for (const req of legacyState.requirements ?? []) {
				const task = legacyGoalTask(objectiveId, req.id, req.text);
				if (!projection.tasks[task.taskId]) await deps.runtime.createTask(task);
			}
		}

		if (deps.systemOne && legacyState.evidence?.length) {
			const { store } = deps.systemOne;
			// Migration has no live tool reader. Preserve those reports without certifying the saved summary.
			const { observations } = projectCanonicalTruth({
				goal: legacyState,
				currentRevision: store.getRepo().current_revision,
			});
			store.importObservations(observations);
		}

		return { ...identity, status: "migrated", ...mapped };
	} catch (error) {
		return {
			...identity,
			status: "failed",
			warnings: [error instanceof Error ? error.message : String(error)],
			backupSnapshot: mapped.backupSnapshot,
		};
	}
}
