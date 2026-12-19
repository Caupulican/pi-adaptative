import type { Api, Model } from "@caupulican/pi-ai";
import type { Outcome } from "../../kernel/worker-outcome-contract.ts";
import { FitnessStore } from "../models/fitness-store.ts";
import {
	type InitiativeDecision,
	type InitiativeKey,
	type InitiativeOpportunity,
	type InitiativeSample,
	initiativeScope,
	unavailableInitiative,
} from "../models/initiative.ts";
import { formatModelBinding, formatModelRef } from "../models/model-identity.ts";
import {
	type OutcomeLedgerPolicy,
	OutcomeLedgerStore,
	type OutcomeRankQuery,
	outcomeTaskClass,
	outcomeToolSurface,
} from "../models/outcome-ledger-store.ts";
import { conversationTurnOrigin, workerIdForAttempt } from "../orchestration/attempt-agent-identity.ts";
import {
	type AttemptRuntimeState,
	attemptModelBinding,
	type TaskRuntimeProjection,
} from "../orchestration/task-runtime-state.ts";
import type { LaneFitnessScore } from "../research/model-fitness.ts";
import type { ResolvedWorkerOutcomeSettings } from "../settings/worker-outcome-settings.ts";
import type { RevisionEvidence } from "../system-one/claim-delivery.ts";

/** Pseudo-observations a stored fitness score contributes to a new key's prior. */
const FITNESS_PRIOR_WEIGHT = 2;

/**
 * Teaches model choice from outcomes: records model-attributed and successful attempts into the outcome ledger, and
 * orders the resolver's routed candidates by that evidence. Provider, environment, harness, owner, task, open-fit and
 * cancelled outcomes never move a model's evidence; neither does any System One answer.
 */
export class WorkerOutcomeLearning {
	private readonly agentDir: string;
	private readonly sessionId: string;
	private readonly settings: () => ResolvedWorkerOutcomeSettings;
	private readonly now: () => number;
	private ledgerStore: OutcomeLedgerStore | undefined;

	constructor(options: {
		agentDir: string;
		sessionId: string;
		settings: () => ResolvedWorkerOutcomeSettings;
		now?: () => number;
	}) {
		this.agentDir = options.agentDir;
		this.sessionId = options.sessionId;
		this.settings = options.settings;
		this.now = options.now ?? Date.now;
	}

	private ledger(): OutcomeLedgerStore {
		this.ledgerStore ??= OutcomeLedgerStore.forAgentDir(this.agentDir);
		return this.ledgerStore;
	}

	private policy(): OutcomeLedgerPolicy | undefined {
		const learning = this.settings().learning;
		return learning.enabled ? learning : undefined;
	}

	/** A new key's prior: the model's stored worker fitness score as at most two observations, else one each way. */
	private prior(worker: LaneFitnessScore | undefined): { alpha: number; beta: number } {
		if (!worker || worker.total <= 0) return { alpha: 1, beta: 1 };
		const weight = Math.min(FITNESS_PRIOR_WEIGHT, worker.total);
		const rate = Math.min(1, Math.max(0, worker.succeeded / worker.total));
		const alpha = weight * rate;
		const beta = weight * (1 - rate);
		return alpha + beta > 0 ? { alpha, beta } : { alpha: 1, beta: 1 };
	}

	/** The resolver's ranking port: the same candidates, ordered by evidence for the worker's role and write class. */
	rankRoutedModels(models: readonly Model<Api>[], query: OutcomeRankQuery): Model<Api>[] {
		const policy = this.policy();
		if (!policy) return [...models];
		const fitness = FitnessStore.forAgentDir(this.agentDir).createReportLookup();
		return this.ledger().rank(
			models,
			formatModelRef,
			query,
			(modelRef) => this.prior(fitness(modelRef)?.worker),
			policy,
			this.now(),
		);
	}

	/** Losing this bounded cache withholds credit; earlier aggregate checks cannot prove the final revision. */
	private readonly reports = new Map<string, { checked: boolean; corrected: boolean; voluntary: boolean }>();

	report(attemptId: string, revision: RevisionEvidence, voluntary: boolean): void {
		this.reports.set(attemptId, { checked: revision.verified, corrected: revision.failedCheck, voluntary });
		if (this.reports.size > 128) this.reports.delete(this.reports.keys().next().value!);
	}

	decide(attempt: AttemptRuntimeState, opportunity: InitiativeOpportunity): InitiativeDecision {
		const policy = this.policy();
		const key = workerInitiativeKey(attempt, this.sessionId);
		if (!policy || !key)
			return unavailableInitiative(opportunity === "required" ? opportunity : "disabled", key?.taskClass);
		return this.ledger().initiative(key, opportunity, policy, this.now());
	}

	/** Never count an accepted report or full coverage of a failed task as a verified result. */
	observe(outcome: Outcome, snapshot: TaskRuntimeProjection): void {
		const policy = this.policy();
		if (
			!policy ||
			outcome.scope !== "lane" ||
			outcome.nextAction.kind === "host_check" ||
			outcome.blocker === "verification_pending"
		)
			return;
		const last = outcome.attempts.at(-1);
		const attempt = last ? snapshot.attempts[last.attemptId] : undefined;
		if (!last || !attempt || attempt.taskId !== outcome.taskId || last.modelRef === "unknown") return;
		const key = workerInitiativeKey(attempt, this.sessionId);
		if (!key || key.modelRef !== last.modelRef) return;
		const origin = conversationTurnOrigin(snapshot, attempt);
		if (origin?.thirdParty) return;
		const report = this.reports.get(last.attemptId);
		const result = workerLearningResult(outcome, report);
		if (!result) return;
		const required = outcome.coverage.required.length;
		const covered = outcome.coverage.covered.length;
		const coverage =
			result === "verified"
				? 1
				: outcome.blocker === "requirement_uncovered" && covered < required
					? covered / required
					: 0;
		const fitness = FitnessStore.forAgentDir(this.agentDir).createReportLookup();
		this.ledger().observe(
			{
				...key,
				attemptId: last.attemptId,
				sessionId: this.sessionId,
				coverage,
				// Legacy unlabelled attempts can still inform model ranking, but never earn optional work.
				...(origin?.k === "owner-typed"
					? {
							initiative: {
								scope: key.scope,
								at: Date.parse(last.endedAt ?? last.startedAt),
								result,
								voluntary: report?.voluntary === true,
							},
						}
					: {}),
				prior: this.prior(fitness(last.modelRef)?.worker),
			},
			policy,
			this.now(),
		);
	}
}

export function workerLearningResult(
	outcome: Outcome,
	report?: { readonly checked: boolean; readonly corrected: boolean },
): InitiativeSample["result"] | undefined {
	if (outcome.status === "cancelled") return;
	if (outcome.status !== "succeeded")
		return outcome.attribution !== "model"
			? undefined
			: outcome.blocker === "evidence_contradicts_claim" || outcome.blocker === "verification_failed"
				? "corrected"
				: "failed";
	if (outcome.assurance === "unverified" || outcome.coverage.uncovered.length || outcome.nextAction.kind !== "accept")
		return;
	if (report?.corrected) return "corrected";
	const { required, covered } = outcome.coverage;
	const checked =
		required.length > 0 &&
		required.every((id) => covered.some((row) => row.id === id && row.by === "requirement_check"));
	if (
		outcome.assurance === "independently_verified" ||
		checked ||
		(outcome.assurance === "host_verified" && report?.checked)
	)
		return "verified";
}

/** A numbered worker belongs to its session, not to every new worker with the same number. */
export function workerInitiativeKey(attempt: AttemptRuntimeState, sessionId: string): InitiativeKey | undefined {
	const contract = attempt.dispatch.executionContract?.worker;
	const binding = attemptModelBinding(attempt);
	if (!contract || !binding) return;
	const { authority, profile } = contract;
	const write = authority.writePaths.length > 0 && !profile.readOnly;
	const actor = workerIdForAttempt(attempt);
	return {
		modelRef: formatModelBinding(binding),
		taskClass: outcomeTaskClass(profile.role, write, attempt.dispatch.requirementIds?.length ?? 0),
		toolSurface: outcomeToolSurface(authority.capabilities),
		scope: initiativeScope([
			sessionId,
			actor ?? attempt.attemptId,
			profile.profileId,
			contract.soul,
			contract.botSoul,
			binding.thinkingLevel,
			authority.cwd,
			...[
				authority.toolNames,
				authority.capabilities,
				authority.readPaths,
				authority.writePaths,
				authority.deniedPaths,
			].map((paths) => [...paths].sort()),
		]),
	};
}
