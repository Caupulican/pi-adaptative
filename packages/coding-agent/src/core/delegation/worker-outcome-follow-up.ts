import type { Api, Model } from "@caupulican/pi-ai";
import { getThinkingCapabilities } from "@caupulican/pi-ai/models";
import { harnessLog } from "../../kernel/harness-log.ts";
import { notifyActivity } from "../../kernel/observer-dispatch.ts";
import type { FleetScheduler } from "../fleet/fleet-types.ts";
import type { GoalState } from "../goals/goal-state.ts";
import type { HostRequirementChecks } from "../goals/session-requirement-check.ts";
import {
	type InitiativeDecision,
	type InitiativeOpportunity,
	initiativeEnabled,
	unavailableInitiative,
} from "../models/initiative.ts";
import type { ModelRegistry } from "../models/model-registry.ts";
import type { OutcomeRankQuery } from "../models/outcome-ledger-store.ts";
import type { WorkerToolManifest } from "../operator-projection/tool-manifest.ts";
import { conversationTurnOrigin } from "../orchestration/attempt-agent-identity.ts";
import type { AttemptLease } from "../orchestration/contracts.ts";
import type { DurableTaskRuntime } from "../orchestration/task-runtime.ts";
import { type AttemptRuntimeState, terminalAttemptStatus } from "../orchestration/task-runtime-state.ts";
import type { ResolvedProactivitySettings } from "../settings/settings-schema.ts";
import type { ResolvedWorkerOutcomeSettings } from "../settings/worker-outcome-settings.ts";
import type { RevisionEvidence } from "../system-one/claim-delivery.ts";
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
	readonly fleet: Pick<FleetScheduler, "prepare" | "admit" | "releasePrepared">;
	settings(): ResolvedWorkerOutcomeSettings;
	/** The model registry supplies thinking capabilities and billing kind. */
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
 * settings, model thinking capabilities and host requirement checks; the outcome teaches the ledger; the next action is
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
			thinkingLevels: (modelRef) => {
				const [provider, ...rest] = modelRef.split("/");
				const model = provider && rest.length > 0 ? deps.models.find(provider, rest.join("/")) : undefined;
				return model && getThinkingCapabilities(model);
			},
			requirementCheckIds: () =>
				new Set((deps.goalState()?.requirements ?? []).filter((entry) => entry.check).map((entry) => entry.id)),
			attemptMetered: (attempt) => this.metered(attempt),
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

	/** The current durable lease, not the report's prose, determines who can take an extra turn. */
	forAttempt(
		handle: Pick<AttemptLease, "attemptId" | "leaseId" | "fencingToken">,
		manifest: WorkerToolManifest | undefined,
		settings: () => ResolvedProactivitySettings | undefined,
		reserve?: (attempt: AttemptRuntimeState) => boolean,
	) {
		let volunteered = false;
		const decide = (opportunity: InitiativeOpportunity): InitiativeDecision => {
			let decision = unavailableInitiative(opportunity);
			try {
				const snapshot = this.deps.runtime.getSnapshot();
				const attempt = snapshot.attempts[handle.attemptId];
				if (
					attempt &&
					!this.closed &&
					!this.deps.signal.aborted &&
					attempt.status === "running" &&
					attempt.lease?.leaseId === handle.leaseId &&
					attempt.lease.fencingToken === handle.fencingToken
				) {
					const origin = conversationTurnOrigin(snapshot, attempt);
					const task = snapshot.tasks[attempt.taskId];
					let gate = opportunity;
					if (opportunity === "optional") {
						if (
							!initiativeEnabled(settings()) ||
							origin?.thirdParty ||
							origin?.k !== "owner-typed" ||
							!this.deps.settings().escalation.enabled
						)
							gate = "disabled";
						else if (
							volunteered ||
							attempt.retry ||
							attempt.modelTransferSourceAttemptId ||
							task?.attemptIds.length !== 1 ||
							task.attemptIds[0] !== attempt.attemptId ||
							this.metered(attempt)
						)
							gate = "limited";
						else if (
							Object.values(snapshot.attempts).some(
								(other) =>
									other.attemptId !== attempt.attemptId &&
									!terminalAttemptStatus(other.status) &&
									(other.taskId === attempt.taskId ||
										other.dispatch.requirementIds?.some((id) =>
											attempt.dispatch.requirementIds?.includes(id),
										)),
							)
						)
							gate = "busy";
					}
					decision = this.learning.decide(attempt, gate);
					if (opportunity === "optional" && decision.action !== "observe") {
						if (reserve?.(attempt)) volunteered = true;
						else decision = unavailableInitiative("limited", decision.taskClass);
					}
				}
			} catch (error) {
				decision = unavailableInitiative("unavailable");
				harnessLog.warn("router", "worker initiative unavailable", { error: String(error) });
			}
			manifest?.initiative(decision);
			return decision;
		};
		return {
			decide,
			report: (revision: RevisionEvidence) => this.learning.report(handle.attemptId, revision, volunteered),
		};
	}

	private metered(attempt: AttemptRuntimeState): boolean {
		const { models } = this.deps;
		return isMeteredAttemptSpend(attempt, (binding) => models.find(binding.provider, binding.modelId), models);
	}

	private follow(outcome: Outcome, action: (() => Promise<void>) | undefined): Promise<void> | undefined {
		if (this.closed || this.deps.signal.aborted || !outcome.taskId) return;
		const snapshot = this.deps.runtime.getSnapshot();
		// Subscribers are process-wide: act only on this runtime's current outcome of the task.
		if (snapshot.tasks[outcome.taskId]?.outcome?.outcomeId !== outcome.outcomeId) return;
		try {
			this.learning.observe(outcome, snapshot);
		} catch (error) {
			harnessLog.warn("router", "worker outcome learning unavailable", { error: String(error) });
		}
		if (!this.closed && !this.deps.signal.aborted) return action?.();
		return undefined;
	}
}
