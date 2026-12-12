import type { Api, Model } from "@caupulican/pi-ai";
import { getSupportedThinkingLevels } from "@caupulican/pi-ai/models";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { FleetScheduler } from "../fleet/fleet-types.ts";
import type { GoalState } from "../goals/goal-state.ts";
import type { HostRequirementChecks } from "../goals/session-requirement-check.ts";
import type { ModelRegistry } from "../model-registry.ts";
import type { OutcomeRankQuery } from "../models/outcome-ledger-store.ts";
import { notifyActivity } from "../observer-dispatch.ts";
import type { OrchestrationThinkingLevel } from "../orchestration/contracts.ts";
import type { DurableTaskRuntime } from "../orchestration/task-runtime.ts";
import type { ResolvedWorkerOutcomeSettings } from "../settings/worker-outcome-settings.ts";
import { RANKED_THINKING_LEVELS } from "../thinking-level.ts";
import { isMeteredAttemptSpend } from "./request-cost-bounds.ts";
import { WorkerEscalation } from "./worker-escalation.ts";
import { type Outcome, subscribeOutcomes } from "./worker-outcome.ts";
import { WorkerOutcomeLearning } from "./worker-outcome-learning.ts";
import type { WorkerOutcomeRecorder } from "./worker-outcome-recorder.ts";

export interface WorkerOutcomeFollowUpDeps {
	readonly agentDir: string;
	readonly sessionId: string;
	readonly runtime: DurableTaskRuntime;
	/** The two recorder members the follow-up uses: re-recording after host checks, and installing the ladder context. */
	readonly recorder: Pick<WorkerOutcomeRecorder, "record" | "useLadderContext">;
	readonly fleet: Pick<FleetScheduler, "prepare" | "admit">;
	settings(): ResolvedWorkerOutcomeSettings;
	/** The model registry: a model's thinking ceiling, and the billing kind `isMeteredAttemptSpend` reads. */
	readonly models: Pick<ModelRegistry, "find" | "isUsingSubscription">;
	goalState(): GoalState | undefined;
	cwd(): string;
	/** Aborting it detaches the follow-up: no subscription, ladder context or placement outlives the controller. */
	readonly signal: AbortSignal;
	/** Join admitted host checks and placements with the session's other worker ingress on shutdown. */
	retainCompletion(work: Promise<void>): void;
	onActivityChanged?(): void;
	/** Classify the lane and resolve its registered root. */
	laneAt(directory: string): Promise<{ isLane: boolean; root?: string }>;
	/** The goal's session's host requirement checks: run as its own commands are, a passing one recorded as proof. */
	readonly requirementChecks: HostRequirementChecks;
}

/**
 * What happens after a worker outcome is recorded, for one session's worker controller: the ladder reads the owner's
 * settings, model thinking ceilings and host requirement checks; the outcome teaches the ledger; the next action is
 * carried out (host checks, escalation rungs). Event-driven: it runs on each durably recorded outcome of this
 * session's runtime and never polls.
 */
export class WorkerOutcomeFollowUp {
	private readonly deps: WorkerOutcomeFollowUpDeps;
	private readonly learning: WorkerOutcomeLearning;
	private readonly escalation: WorkerEscalation;
	private readonly releaseLadder: () => void;
	private readonly unsubscribe: () => void;
	private closed = false;
	private pending = 0;

	constructor(deps: WorkerOutcomeFollowUpDeps) {
		this.deps = deps;
		this.learning = new WorkerOutcomeLearning({
			agentDir: deps.agentDir,
			sessionId: deps.sessionId,
			settings: deps.settings,
		});
		this.escalation = new WorkerEscalation({
			runtime: deps.runtime,
			fleet: deps.fleet,
			goalState: deps.goalState,
			cwd: deps.cwd,
			laneAt: (directory) => deps.laneAt(directory),
			recordChecks: (attemptId, checks) => {
				deps.recorder.record(attemptId, undefined, { requirementChecks: checks });
			},
			recordRefusal: (attemptId, detail) => {
				deps.recorder.record(attemptId, undefined, { rungRefusal: detail });
			},
			requirementChecks: deps.requirementChecks,
			signal: deps.signal,
		});
		this.releaseLadder = deps.recorder.useLadderContext({
			settings: () => deps.settings().escalation,
			thinkingCeiling: (modelRef) => this.thinkingCeiling(modelRef),
			requirementCheckIds: () =>
				new Set((deps.goalState()?.requirements ?? []).filter((entry) => entry.check).map((entry) => entry.id)),
			attemptMetered: (attempt) =>
				isMeteredAttemptSpend(
					attempt,
					(binding) => deps.models.find(binding.provider, binding.modelId),
					deps.models,
				),
		});
		this.unsubscribe = subscribeOutcomes((outcome, sessionId) => {
			if (this.closed || deps.signal.aborted || sessionId !== deps.sessionId || !outcome.taskId) return;
			const action = this.escalation.actionFor(outcome);
			// Outcomes are published inside the recorder's write; acting on them waits for that write to return.
			const work = Promise.resolve()
				.then(() => this.follow(outcome, action))
				.catch((error: unknown) => {
					harnessLog.warn("escalation", "following a recorded worker outcome failed", {
						outcomeId: outcome.outcomeId,
						error: error instanceof Error ? error.message : String(error),
					});
				});
			if (!action) return;
			this.pending++;
			deps.retainCompletion(
				work.finally(() => {
					if (--this.pending === 0) this.activityChanged();
				}),
			);
			if (this.pending === 1) this.activityChanged();
		});
		deps.signal.addEventListener("abort", () => this.close(), { once: true });
	}

	get hasActivity(): boolean {
		return this.pending > 0;
	}

	private activityChanged(): void {
		notifyActivity(this.deps.onActivityChanged, (message) => harnessLog.warn("escalation", message));
	}

	/** Detaches the follow-up: no subscription, ladder context or placement follows after this. Idempotent. */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.unsubscribe();
		this.releaseLadder();
	}

	/** The resolver's ranking port (see `WorkerAuthorityResolutionInput.rankRoutedModels`). */
	rankRoutedModels(models: readonly Model<Api>[], query: OutcomeRankQuery): Model<Api>[] {
		return this.learning.rankRoutedModels(models, query);
	}

	private thinkingCeiling(modelRef: string): OrchestrationThinkingLevel | undefined {
		const [provider, ...rest] = modelRef.split("/");
		const model = provider && rest.length > 0 ? this.deps.models.find(provider, rest.join("/")) : undefined;
		if (!model) return undefined;
		const supported = getSupportedThinkingLevels(model);
		return RANKED_THINKING_LEVELS.findLast((level) => supported.includes(level));
	}

	private follow(outcome: Outcome, action: (() => Promise<void>) | undefined): Promise<void> | undefined {
		if (this.closed || this.deps.signal.aborted || !outcome.taskId) return;
		const snapshot = this.deps.runtime.getSnapshot();
		// Subscribers are process-wide: act only on this runtime's current outcome of the task.
		if (snapshot.tasks[outcome.taskId]?.outcome?.outcomeId !== outcome.outcomeId) return;
		this.learning.observe(outcome, snapshot);
		if (!this.closed && !this.deps.signal.aborted) return action?.();
		return undefined;
	}
}
