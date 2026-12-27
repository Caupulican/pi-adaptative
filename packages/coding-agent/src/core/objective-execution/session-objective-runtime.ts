/**
 * The objective execution controller's `runtime` port over a live session.
 *
 * Production hands the controller the durable task runtime, which holds objectives, tasks and
 * attempts but knows nothing of goals, budgets, repositories or verification. Every route
 * evaluation starts with `reconcileObjective`, so without this adapter the objective loop threw on
 * its first line and the shadow hook swallowed it: the route machine never evaluated a real
 * objective. This adapter is the one place that translates between the goal the owner started and
 * the objective System One routes.
 */

import { fileURLToPath } from "node:url";
import type { VerificationObligationView } from "../../kernel/verification-obligations.ts";
import type { ArtifactStore } from "../context/context-artifacts.ts";
import { executorAdmissionExhausted, goalExecutorScopeKey } from "../goals/goal-executor-refusal.ts";
import {
	type GoalStateRevision,
	getGoalStateRevision,
	reopenUnsupportedGoalCompletion,
} from "../goals/goal-lifecycle.ts";
import { applyGoalEvent, type GoalState } from "../goals/goal-state.ts";
import { currentGoalRequirements, requirementKey } from "../goals/requirement-proof.ts";
import type { EvidenceContract } from "../orchestration/contracts.ts";
import type { DurableTaskRuntime } from "../orchestration/task-runtime.ts";
import type { TaskRuntimeProjection } from "../orchestration/task-runtime-state.ts";
import { goalObjectiveId } from "../orchestration/work-state-projection.ts";
import { readGitHead } from "../system-one/candidate-snapshot.ts";
import { assertCurrentGoalObjective } from "./current-objective-execution.ts";
import type { DeliveryArtifact } from "./delivery-bundle.ts";
import type { RepairWork } from "./objective-repair-work.ts";
import type { ObjectiveRoute, ObjectiveTerminalResult } from "./objective-route.ts";
import type { StallEvaluation } from "./objective-stall-fingerprint.ts";

export function artifactUriToPath(uri: string): string | undefined {
	if (!uri) return undefined;
	if (uri.startsWith("file:")) {
		try {
			return fileURLToPath(uri);
		} catch {
			return undefined;
		}
	}
	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(uri) && !/^[a-zA-Z]:[\\/]/.test(uri)) return undefined;
	return uri;
}

export interface SessionObjectiveRuntimeDeps {
	readonly runtime: DurableTaskRuntime;
	readonly cwd: string;
	getCwd?(): string;
	getGoalState(): GoalState | undefined;
	assertGoalIdentity?(goal: GoalState): void;
	/** Projects the goal into its durable objective (requirements, evidence, status). */
	synchronizeGoalState(goal: GoalState): void;
	/** Persists a goal the objective side reopened, such as a completion its trusted evidence does not support. */
	saveGoalState(state: GoalState, expected: GoalStateRevision): void;
	/** Operator-visible warning; it never changes the run by itself. */
	emitWarning(message: string): void;
	getArtifactStore?(): ArtifactStore | undefined;
	getVerificationObligations?(): readonly VerificationObligationView[];
	/** Operator-visible note of a repair or replan System One asked for. */
	noteDecision?(kind: "repair" | "replan", detail: string): void;
}

/** The repair task id for a repair-work record; stable so a repeated request never duplicates it. */
export function repairTaskId(repair: RepairWork): string {
	return `repair:${repair.repair_id}`;
}

export class SessionObjectiveRuntime {
	private readonly deps: SessionObjectiveRuntimeDeps;

	constructor(deps: SessionObjectiveRuntimeDeps) {
		this.deps = deps;
	}

	/** The goal owning `objectiveId`, when the live goal is that objective. */
	private goalFor(objectiveId: string): GoalState | undefined {
		const goal = this.deps.getGoalState();
		if (!goal || goalObjectiveId(goal.goalId) !== objectiveId) return undefined;
		this.deps.assertGoalIdentity?.(goal);
		return goal;
	}

	/** Fold the live goal into the durable objective, then hand back the snapshot the routes read. */
	async reconcileObjective(objectiveId: string): Promise<TaskRuntimeProjection> {
		const goal = this.goalFor(objectiveId);
		if (goal) {
			reopenUnsupportedGoalCompletion(
				goal,
				this.deps.runtime.getSnapshot().objectives[objectiveId]?.objective.status,
				this.deps,
			);
			// A save or warning listener can replace the goal before projection.
			const current = this.assertExecutionCurrent(objectiveId);
			if (current) this.deps.synchronizeGoalState(current);
		}
		return this.deps.runtime.getSnapshot();
	}

	getSnapshot(): TaskRuntimeProjection {
		return this.deps.runtime.getSnapshot();
	}

	assertExecutionCurrent(objectiveId: string): GoalState | undefined {
		return assertCurrentGoalObjective(objectiveId, this.goalFor(objectiveId));
	}

	/** Persist the exact requested scope before returning a nonterminal admission disposition. */
	recordExecutorRefusal(
		objectiveId: string,
		route: ObjectiveRoute,
		reasons: readonly string[],
	): ObjectiveTerminalResult | undefined {
		const goal = this.assertExecutionCurrent(objectiveId);
		if (!goal) return undefined;
		const requested = route.target_requirement_ids;
		const open = currentGoalRequirements(goal).filter((item) => item.status === "open");
		const scoped = requested?.length && requested.every((id) => open.some((item) => item.id === id));
		const requirements = scoped ? open.filter((item) => requested.includes(item.id)) : [];
		const ids = requirements.map((item) => item.id);
		const observedAt = new Date();
		const now = observedAt.toISOString();
		const retryAt = new Date(observedAt.getTime() + 60_000).toISOString();
		let basis = goal;
		for (const item of requirements) {
			if (goal.requirements.find((requirement) => requirement.id === item.id)?.status === "satisfied") {
				basis = applyGoalEvent(basis, { type: "reopen_requirement", id: item.id, now });
			}
		}
		const next = applyGoalEvent(basis, {
			type: "executor_refused",
			...(requirements.length === 0 ? { scopeKey: goalExecutorScopeKey(goal) } : {}),
			ids,
			definitions: requirements.map(requirementKey),
			reason: reasons.join(", ").slice(0, 500),
			retryAt,
			now,
		});
		this.deps.saveGoalState(next, getGoalStateRevision(goal));
		const exhausted =
			next.status === "blocked" ||
			next.requirements.some((item) => ids.includes(item.id) && executorAdmissionExhausted(item));
		this.deps.emitWarning(
			`The requested executor declined ${ids.join(", ") || objectiveId}. ${exhausted ? "Three admissions were refused. This scope now needs an executor or requirement change." : `This scope is eligible for another admission after ${retryAt}.`}`,
		);
		return {
			status: "executor_unavailable",
			reasonCodes: [
				...reasons,
				...(requirements.length === 0 && next.executorRefusal?.attempts === 1
					? ["executor_scope_replan_required"]
					: []),
			],
		};
	}

	isCancelled(objectiveId: string): boolean {
		if (this.goalFor(objectiveId)?.status === "cancelled") return true;
		return this.deps.runtime.getSnapshot().objectives[objectiveId]?.objective.status === "cancelled";
	}

	/** The goal's execution lease marks the goal `budget_limited` the moment a charged response crosses its ceiling. */
	isBudgetExhausted(objectiveId: string): boolean {
		const status = this.goalFor(objectiveId)?.status;
		return status === "budget_limited" || status === "usage_limited";
	}

	/** One durable implementer task per repair record; a repeated request is idempotent. */
	async ensureRepairTasks(objectiveId: string, repairs: readonly RepairWork[]): Promise<void> {
		this.assertExecutionCurrent(objectiveId);
		const snapshot = this.deps.runtime.getSnapshot();
		for (const repair of repairs) {
			const taskId = repairTaskId(repair);
			if (snapshot.tasks[taskId]) continue;
			this.deps.runtime.createTask({
				taskId,
				objectiveId,
				title: `Repair ${repair.failed_gate_id}`,
				description: `${repair.reason}\nRequired next proof: ${repair.required_next_proof}`,
				role: "implementer",
				...(repair.acceptance_criterion_ids?.length
					? { acceptanceCriterionIds: repair.acceptance_criterion_ids }
					: {}),
			});
			this.deps.noteDecision?.("repair", `${repair.failed_gate_id}: ${repair.reason}`);
		}
	}

	async requestReplan(objectiveId: string, stall: StallEvaluation): Promise<void> {
		this.assertExecutionCurrent(objectiveId);
		this.deps.noteDecision?.(
			"replan",
			`${objectiveId}: ${stall.reason ?? "strategy repeated without new evidence"} (stall turns ${stall.stallTurns})`,
		);
	}

	getSourceRevision(): string {
		return readGitHead(this.deps.getCwd?.() ?? this.deps.cwd) ?? "unversioned";
	}

	/**
	 * Resolve trusted attempt evidence (`ev.trusted === true`) and artifacts local to the producing
	 * attempt, namespaced `${attemptId}:${id}` so equal IDs across attempts never collide.
	 */
	resolveAttemptEvidence(
		objectiveId: string,
		snapshot: TaskRuntimeProjection = this.deps.runtime.getSnapshot(),
	): {
		readonly artifacts: readonly DeliveryArtifact[];
		readonly evidence: readonly EvidenceContract[];
	} {
		const objective = snapshot.objectives[objectiveId];
		if (!objective) return { artifacts: [], evidence: [] };
		const artifacts: DeliveryArtifact[] = [];
		const evidence: EvidenceContract[] = [];
		const seenArtifactKeys = new Set<string>();
		for (const taskId of objective.taskIds ?? []) {
			const task = snapshot.tasks?.[taskId];
			if (!task) continue;
			for (const attemptId of task.attemptIds ?? []) {
				const result = snapshot.attempts?.[attemptId]?.result;
				if (!result || result.objectiveId !== objectiveId) continue;
				const localArtifacts = new Map(result.artifacts.map((artifact) => [artifact.artifactId, artifact]));
				for (const item of result.evidence) {
					if (item.trusted !== true) continue;
					const namespacedIds: string[] = [];
					for (const rawId of item.artifactIds) {
						const namespacedId = `${attemptId}:${rawId}`;
						namespacedIds.push(namespacedId);
						if (seenArtifactKeys.has(namespacedId)) continue;
						seenArtifactKeys.add(namespacedId);
						const local = localArtifacts.get(rawId);
						if (!local) {
							artifacts.push({
								artifactId: namespacedId,
								path: namespacedId,
								unresolved: true,
								kind: item.kind,
							});
							continue;
						}
						const resolvedPath = artifactUriToPath(local.uri);
						artifacts.push(
							resolvedPath
								? {
										artifactId: namespacedId,
										path: resolvedPath,
										kind: local.kind,
										...(local.digest ? { hash: local.digest } : {}),
										...(local.sizeBytes !== undefined ? { sizeBytes: local.sizeBytes } : {}),
									}
								: {
										artifactId: namespacedId,
										path: local.uri || namespacedId,
										kind: local.kind,
										unresolved: true,
									},
						);
					}
					evidence.push({
						...item,
						evidenceId: `${attemptId}:${item.evidenceId}`,
						artifactIds: namespacedIds,
					});
				}
			}
		}
		return { artifacts, evidence };
	}

	private collectCanonicalEvidence(
		objectiveId: string,
		snapshot: TaskRuntimeProjection,
	): {
		readonly artifacts: readonly DeliveryArtifact[];
		readonly evidence: readonly EvidenceContract[];
	} {
		const store = this.deps.getArtifactStore?.();
		const objectiveEvidence = (snapshot.objectives[objectiveId]?.evidence ?? []).filter(
			(item) => item.trusted === true,
		);
		const artifacts: DeliveryArtifact[] = [];
		const seen = new Set<string>();
		for (const item of objectiveEvidence) {
			for (const artifactId of item.artifactIds) {
				const ref = store?.readRef(artifactId);
				if (ref?.path) {
					artifacts.push({ artifactId, path: ref.path, kind: ref.kind ?? item.kind });
				} else {
					artifacts.push({ artifactId, path: artifactId, unresolved: true, kind: item.kind });
				}
				seen.add(artifactId);
			}
		}
		const attempt = this.resolveAttemptEvidence(objectiveId, snapshot);
		for (const artifact of attempt.artifacts) {
			if (artifact.artifactId && seen.has(artifact.artifactId)) continue;
			artifacts.push(artifact);
		}
		return {
			artifacts,
			evidence: [...objectiveEvidence, ...attempt.evidence],
		};
	}

	/** Read trusted objective and attempt evidence plus resolved artifacts from a single runtime snapshot. */
	getCanonicalEvidenceSnapshot(objectiveId: string): {
		readonly snapshot: TaskRuntimeProjection;
		readonly artifacts: readonly DeliveryArtifact[];
		readonly evidence: readonly EvidenceContract[];
	} {
		const snapshot = this.deps.runtime.getSnapshot();
		return { snapshot, ...this.collectCanonicalEvidence(objectiveId, snapshot) };
	}

	/** Trusted objective-level and attempt-level acceptance evidence with namespaced attempt IDs. */
	getAcceptanceEvidence(objectiveId: string): readonly EvidenceContract[] {
		const snapshot = this.deps.runtime.getSnapshot();
		const objectiveEvidence = (snapshot.objectives[objectiveId]?.evidence ?? []).filter(
			(item) => item.trusted === true,
		);
		return [...objectiveEvidence, ...this.resolveAttemptEvidence(objectiveId, snapshot).evidence];
	}

	/** Artifacts the objective's trusted evidence points at, via the artifact store or producing attempts. */
	getArtifacts(objectiveId: string): readonly DeliveryArtifact[] {
		return this.collectCanonicalEvidence(objectiveId, this.deps.runtime.getSnapshot()).artifacts;
	}

	/** What still stands between the objective and a clean completion: its open verifications. */
	getLimitations(_objectiveId: string): readonly string[] {
		return (this.deps.getVerificationObligations?.() ?? []).map(
			(obligation) => `unresolved verification: ${obligation.command ?? obligation.id}`,
		);
	}
}
