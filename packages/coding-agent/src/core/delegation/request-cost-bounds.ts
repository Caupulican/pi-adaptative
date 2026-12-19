/**
 * The budget an attempt's provider requests are checked and priced against: its task tree's, and the dollar bounds over
 * it, its tree's (`costCeilingUsd` of the tree budget), its run's (`runCostBound`) and each budgeted delegation's on its
 * ancestry (`charter.envelope.budgetUsd`). This owner composes them and decides which of an attempt's spend is metered.
 * By the owner's cost rule every dollar bound counts metered spend alone and holds a metered attempt only: a subscription
 * model has no dollar bound, its spend is bounded by the plan's usage windows.
 */

import type { Api, Model } from "@caupulican/pi-ai";
import type { WorkerRequest } from "../../kernel/autonomy-contracts.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import { EMPTY_ATTEMPT_USAGE } from "../orchestration/attempt-usage.ts";
import type { SharedCapabilityBudget } from "../orchestration/capability-gateway.ts";
import type {
	AttemptUsageSnapshot,
	OrchestrationDispatchRequest,
	OrchestrationModelBinding,
	RiskBudget,
} from "../orchestration/contracts.ts";
import { costCeilingUsd, isMeteredSpend, type ModelBilling } from "../orchestration/risk-budget.ts";
import type { AttemptRuntimeState, TaskRuntimeProjection } from "../orchestration/task-runtime.ts";
import { attemptModelBinding } from "../orchestration/task-runtime-state.ts";
import { DELEGATION_BUDGET_REFUSAL_REASONS } from "./budget-reason-codes.ts";
import {
	delegationAncestry,
	delegationAttempts,
	delegationBudgetTreeKey,
	delegationCostBounds,
	delegationMailSpentUsd,
	delegationSubtree,
	type GoalMailSpend,
	meteredAttemptCostUsd,
} from "./delegation-spend.ts";
import { type DelegationRecord, readDelegations } from "./leader-delegation-ledger.ts";
import type { ParentExecutionPolicy } from "./parent-execution-context.ts";
import {
	boundedByRunBudget,
	collectWorkerTreeBudgetSeeds,
	cumulativeWorkerTreeBudget,
	WorkerTreeBudgetCoordinator,
	type WorkerTreeBudgetDefinition,
	type WorkerTreeBudgetSeed,
	workerTreeBudgetKey,
	workerTreeTaskId,
} from "./worker-tree-budget-coordinator.ts";

/**
 * Whether an attempt's spend is metered (`isMeteredSpend`): its running model, else the model its contract binds, is not
 * a subscription model. A model `findModel` does not know counts as metered, which is never laxer.
 */
export function isMeteredAttemptSpend(
	attempt: AttemptRuntimeState,
	findModel: (binding: OrchestrationModelBinding) => Model<Api> | undefined,
	billing: ModelBilling,
): boolean {
	const binding = attemptModelBinding(attempt);
	return isMeteredSpend(binding && findModel(binding), billing);
}

/** One attempt about to run: what its budget is composed from. */
export interface AttemptBudgetInput {
	readonly attemptId: string;
	readonly initialUsage: AttemptUsageSnapshot;
	readonly snapshot: TaskRuntimeProjection;
	/** The model admitted on this run. A retry composes its own budget on the replacement model. */
	readonly model: Model<Api>;
	readonly agent: { readonly agentId: string; readonly rootAgentId: string };
	readonly attemptTaskId: string;
	/** The root agent's current turn, whose contract's authority budget the tree shares. */
	readonly rootTurn: OrchestrationDispatchRequest | undefined;
	readonly grantBudget: RiskBudget;
	readonly profileBudget: RiskBudget;
}

/** A linked turn's durable liability survives local cancellation until the executor's charge is settled. */
export interface LinkedTurnLiability {
	readonly idempotencyKey: string;
	readonly objectiveId: string;
	readonly budgetUsd?: number;
	/** Amount already included in the owning projection's delegation spend. */
	readonly spentUsd: number;
	readonly settled: boolean;
}

function linkedReservationId(key: string): string {
	return `linked-turn:${key}`;
}

export interface RequestCostBoundsDeps {
	readonly snapshot?: () => TaskRuntimeProjection;
	readonly linkedLiabilities?: (snapshot: TaskRuntimeProjection) => readonly LinkedTurnLiability[];
	/** The host's run bound; absent, no run is bounded. */
	readonly runCostBound?: ParentExecutionPolicy["runCostBound"];
	readonly isSubscription: (model: Model<Api>) => boolean;
	readonly findModel: (binding: OrchestrationModelBinding) => Model<Api> | undefined;
	/** The spend bots answering in sessions of their own made for a goal's mail, kept beside the session's store. */
	readonly goalMailSpentUsd: GoalMailSpend;
	/** Cache proof from an owning ledger; absent for another process's live file reader. */
	readonly goalMailSpendRevision?: () => object | undefined;
}

/** The request with the attempt's own dollar ceiling (`RequestCostBounds.costCeilingUsd`) on it and on its envelope. */
export function withAttemptCostCeiling(request: WorkerRequest, maxUsd: number | undefined): WorkerRequest {
	const { maxEstimatedUsd: _request, ...rest } = request;
	const { maxEstimatedUsd: _envelope, ...envelope } = request.envelope;
	const ceiling = maxUsd === undefined ? {} : { maxEstimatedUsd: maxUsd };
	return { ...rest, envelope: { ...envelope, ...ceiling }, ...ceiling };
}

export class RequestCostBounds {
	private readonly deps: RequestCostBoundsDeps;
	/** Budgets shared by the metered attempts of one bounded run over their spend, keyed by run. */
	private readonly runBudgets = new WorkerTreeBudgetCoordinator();
	/** Budgets shared by every attempt under one budgeted delegation, keyed by `delegation:<objectiveId>`. */
	private readonly delegationBudgets = new WorkerTreeBudgetCoordinator();
	/** Each task tree's cumulative budget, keyed by `workerTreeBudgetKey`. */
	private readonly treeBudgets = new WorkerTreeBudgetCoordinator();
	/** Each task tree's metered spend under its dollar ceiling, keyed as the tree's. */
	private readonly meteredTreeBudgets = new WorkerTreeBudgetCoordinator();

	/** The billing kind of a model's credential, as `isMeteredSpend` reads it. */
	private readonly billing: ModelBilling;
	private delegationCostsActive = false;
	private synchronized:
		| {
				snapshot: TaskRuntimeProjection;
				records: readonly DelegationRecord[];
				bounded: readonly DelegationRecord[];
				liabilities: readonly LinkedTurnLiability[];
				mailRevision: object | undefined;
		  }
		| undefined;

	constructor(deps: RequestCostBoundsDeps) {
		this.deps = deps;
		this.billing = { isUsingSubscription: (model) => deps.isSubscription(model) };
	}

	/** Refresh both settled usage and still-live linked liabilities before any waiting native request resumes. */
	refreshLinkedTurnBudgets(): void {
		if (!this.delegationCostsActive) return;
		const snapshot = this.deps.snapshot?.();
		if (snapshot) this.synchronizeDelegations(snapshot);
	}

	/** Reserve one immutable whole-turn allowance through every bounded ancestor's shared request pool. */
	reserveLinkedTurn(input: {
		objectiveId: string;
		idempotencyKey: string;
	}): { budgetUsd: number | undefined; current: () => boolean; release: () => void } | "busy" | "exhausted" {
		const snapshot = this.deps.snapshot?.();
		if (!snapshot) return "busy";
		const { records, liabilities } = this.synchronizeDelegations(snapshot);
		if (!records.some((goal) => goal.objectiveId === input.objectiveId && goal.state !== "closed")) return "busy";
		const bounds = delegationAncestry(records, input.objectiveId).filter(
			(goal) => goal.charter.envelope.budgetUsd !== undefined,
		);
		if (!bounds.length) return { budgetUsd: undefined, current: () => true, release: () => undefined };
		const prior = liabilities.find(
			(item) =>
				!item.settled && item.idempotencyKey === input.idempotencyKey && item.objectiveId === input.objectiveId,
		);
		if (prior) {
			if (prior.budgetUsd === undefined || !Number.isFinite(prior.budgetUsd) || prior.budgetUsd <= 0) return "busy";
			const budgetUsd = prior.budgetUsd;
			let released = false;
			return {
				budgetUsd,
				release: () => {
					released = true;
				},
				current: () => {
					if (released) return false;
					const latest = this.synchronizeDelegations(this.deps.snapshot!());
					const liability = latest.liabilities.find(
						(item) =>
							!item.settled &&
							item.idempotencyKey === input.idempotencyKey &&
							item.objectiveId === input.objectiveId,
					);
					return (
						liability?.budgetUsd === budgetUsd &&
						this.hasCostRoom(
							bounds,
							linkedReservationId(input.idempotencyKey),
							Math.max(0, budgetUsd - liability.spentUsd),
						)
					);
				},
			};
		}
		const reservationId = linkedReservationId(input.idempotencyKey);
		let budgetUsd = Infinity;
		for (const bound of bounds) {
			const room = this.delegationBudgets.costRoom(delegationBudgetTreeKey(bound.objectiveId), reservationId);
			if (room.unspentUsd <= 0) return "exhausted";
			budgetUsd = Math.min(budgetUsd, room.availableUsd);
		}
		if (budgetUsd <= 0) return "busy";
		const releases: (() => void)[] = [];
		try {
			for (const bound of bounds)
				releases.push(
					this.delegationBudgets.reserveCost(delegationBudgetTreeKey(bound.objectiveId), reservationId, budgetUsd),
				);
		} catch (error) {
			for (const release of releases.reverse()) release();
			throw error;
		}
		let released = false;
		return {
			budgetUsd,
			current: () => {
				if (released) return false;
				this.refreshLinkedTurnBudgets();
				return this.hasCostRoom(bounds, reservationId, budgetUsd);
			},
			release: () => {
				if (released) return;
				// A publication makes the cap durable before this preparation gives its copy up.
				this.refreshLinkedTurnBudgets();
				released = true;
				for (const release of releases.reverse()) release();
			},
		};
	}

	private hasCostRoom(bounds: readonly DelegationRecord[], reservationId: string, usd: number): boolean {
		return bounds.every(
			(bound) =>
				this.delegationBudgets.costRoom(delegationBudgetTreeKey(bound.objectiveId), reservationId).availableUsd >=
				usd,
		);
	}

	/** Only dollars enter the run and delegation pools. The task tree accounts for other counters separately. */
	private costSeed(attempt: AttemptRuntimeState, snapshot: TaskRuntimeProjection): WorkerTreeBudgetSeed {
		return {
			attemptId: attempt.attemptId,
			usage: {
				...EMPTY_ATTEMPT_USAGE,
				costUsd: meteredAttemptCostUsd(attempt, this.isMeteredAttempt, snapshot.checkpoints),
			},
		};
	}

	private mailSeed(
		records: readonly DelegationRecord[],
		objectiveId: string,
		subtree?: ReadonlySet<string>,
	): WorkerTreeBudgetSeed {
		return {
			attemptId: `goal-mail:${objectiveId}`,
			usage: {
				...EMPTY_ATTEMPT_USAGE,
				costUsd: delegationMailSpentUsd(records, objectiveId, this.deps.goalMailSpentUsd, subtree),
			},
		};
	}

	private synchronizeDelegations(snapshot: TaskRuntimeProjection) {
		if (this.synchronized?.snapshot === snapshot) {
			if (!this.synchronized.bounded.length) return this.synchronized;
			const mailRevision = this.deps.goalMailSpendRevision?.();
			if (mailRevision !== undefined && mailRevision === this.synchronized.mailRevision) return this.synchronized;
			for (const goal of this.synchronized.bounded)
				this.delegationBudgets.synchronizeCostBudget({
					treeKey: delegationBudgetTreeKey(goal.objectiveId),
					budget: { maxCostUsd: goal.charter.envelope.budgetUsd! },
					seeds: [this.mailSeed(this.synchronized.records, goal.objectiveId)],
				});
			this.synchronized.mailRevision = mailRevision;
			return this.synchronized;
		}
		const records = Object.freeze(readDelegations(snapshot));
		const bounded = records.filter(
			(goal) => goal.state !== "closed" && goal.charter.envelope.budgetUsd !== undefined,
		);
		this.delegationCostsActive = bounded.length > 0;
		const mailRevision = bounded.length ? this.deps.goalMailSpendRevision?.() : undefined;
		const liabilities = bounded.length ? (this.deps.linkedLiabilities?.(snapshot) ?? []) : [];
		for (const record of bounded)
			this.delegationBudgets.synchronizeCostBudget(
				this.delegationDefinition(record, snapshot, records, liabilities),
			);
		this.synchronized = { snapshot, records, bounded, liabilities, mailRevision };
		return this.synchronized;
	}

	private delegationDefinition(
		record: DelegationRecord,
		snapshot: TaskRuntimeProjection,
		records: readonly DelegationRecord[],
		liabilities: readonly LinkedTurnLiability[],
	): WorkerTreeBudgetDefinition {
		const subtree = delegationSubtree(records, record.objectiveId);
		const externalReservations = new Map<string, number>();
		for (const liability of liabilities) {
			if (liability.settled || !subtree.has(liability.objectiveId)) continue;
			const cap = liability.budgetUsd;
			const remaining =
				cap !== undefined &&
				Number.isFinite(cap) &&
				cap >= 0 &&
				Number.isFinite(liability.spentUsd) &&
				liability.spentUsd >= 0
					? Math.max(0, cap - liability.spentUsd)
					: Infinity;
			const key = linkedReservationId(liability.idempotencyKey);
			externalReservations.set(key, Math.max(externalReservations.get(key) ?? 0, remaining));
		}
		return {
			treeKey: delegationBudgetTreeKey(record.objectiveId),
			budget: { maxCostUsd: record.charter.envelope.budgetUsd! },
			pricesRequests: true,
			refusalReasons: DELEGATION_BUDGET_REFUSAL_REASONS,
			externalReservations,
			seeds: [
				...delegationAttempts(snapshot, records, record.objectiveId, subtree).map((candidate) =>
					this.costSeed(candidate, snapshot),
				),
				this.mailSeed(records, record.objectiveId, subtree),
			],
		};
	}

	/** Whether an attempt's spend is metered (`isMeteredAttemptSpend`). */
	readonly isMeteredAttempt = (attempt: AttemptRuntimeState): boolean => {
		return isMeteredAttemptSpend(attempt, this.deps.findModel, this.billing);
	};

	/** Whether spend on `model` is metered (`isMeteredSpend`). */
	isMeteredModel(model: Model<Api>): boolean {
		return isMeteredSpend(model, this.billing);
	}

	/** The dollar ceiling one attempt's own spend on `model` is held to (`costCeilingUsd`). */
	costCeilingUsd(budget: RiskBudget, model: Model<Api>): number | undefined {
		return costCeilingUsd(budget, this.isMeteredModel(model));
	}

	/**
	 * The budget one attempt's provider requests are checked and recorded against: its tree's (its limits other than
	 * dollars), bounded by its run's, by its tree's dollar ceiling and by each budgeted delegation on its ancestry, self
	 * first. A subscription model gets no dollar port. Every port is seeded from the projection, so spend made before this
	 * start is already counted.
	 */
	compose(input: AttemptBudgetInput): SharedCapabilityBudget {
		const { attemptId, initialUsage, snapshot, model } = input;
		const treeBudget = cumulativeWorkerTreeBudget(
			input.rootTurn?.executionContract?.worker.authority.budget ?? input.grantBudget,
			input.rootTurn?.executionContract?.worker.profile.budget ?? input.profileBudget,
		);
		const treeTaskId = workerTreeTaskId({
			agentId: input.agent.agentId,
			rootAgentId: input.agent.rootAgentId,
			attemptTaskId: input.attemptTaskId,
			rootAttempt: input.rootTurn,
		});
		const treeKey = workerTreeBudgetKey(treeTaskId);
		const treeSeeds = collectWorkerTreeBudgetSeeds(snapshot, input.agent.rootAgentId, treeTaskId);
		harnessLog.debug("delegation", "a worker tree budget was seeded from its own task", {
			taskId: treeTaskId,
			attemptId,
			seeds: treeSeeds.length,
		});
		// The tree's dollar ceilings hold its metered spend alone (`meteredTreePort`), never its whole spend.
		const { maxCostUsd: _treeCostUsd, maxMeteredCostUsd: _treeMeteredCostUsd, ...treeLimits } = treeBudget;
		const tree = this.treeBudgets.createPort({
			treeKey,
			attemptId,
			budget: treeLimits,
			seeds: treeSeeds,
			initialUsage,
		});
		const attempt = snapshot.attempts[attemptId];
		const metered = this.isMeteredModel(model);
		const ports: SharedCapabilityBudget[] = this.runBudgetPorts(attempt, attemptId, initialUsage, snapshot, metered);
		const meteredTree = metered && this.meteredTreePort(treeKey, costCeilingUsd(treeBudget, true), treeSeeds, input);
		if (meteredTree) ports.push(meteredTree);
		if (attempt && metered) {
			const { records, liabilities } = this.synchronizeDelegations(snapshot);
			for (const bound of delegationCostBounds(attempt, snapshot)) {
				const record = records.find((goal) => goal.objectiveId === bound.objectiveId)!;
				const port = this.delegationBudgets.createPort({
					...this.delegationDefinition(record, snapshot, records, liabilities),
					attemptId,
					initialUsage,
				});
				ports.push({
					...port,
					assertBudgetAvailable: (subject) => {
						this.refreshLinkedTurnBudgets();
						port.assertBudgetAvailable(subject);
					},
					reserveProviderBudget: (...args) => {
						this.refreshLinkedTurnBudgets();
						return port.reserveProviderBudget(...args);
					},
				});
			}
		}
		return { ...ports.reduce((folded, port) => boundedByRunBudget(folded, port), tree), admittedMetered: metered };
	}

	/**
	 * The tree's metered spend held to its dollar ceiling (`costCeilingUsd`): only metered attempts seed it, and each request
	 * of a metered attempt is priced against it before it is sent. Undefined when the tree sets no dollar ceiling.
	 */
	private meteredTreePort(
		treeKey: string,
		maxCostUsd: number | undefined,
		seeds: readonly WorkerTreeBudgetSeed[],
		input: AttemptBudgetInput,
	): SharedCapabilityBudget | undefined {
		if (maxCostUsd === undefined) return undefined;
		return this.meteredTreeBudgets.createPort({
			treeKey,
			attemptId: input.attemptId,
			budget: { maxCostUsd },
			pricesRequests: true,
			seeds: seeds.map((seed) => {
				const attempt = input.snapshot.attempts[seed.attemptId];
				return {
					...seed,
					usage: {
						...seed.usage,
						meteredCostUsd: attempt
							? meteredAttemptCostUsd(attempt, this.isMeteredAttempt, input.snapshot.checkpoints)
							: (seed.usage.meteredCostUsd ?? seed.usage.costUsd),
					},
				};
			}),
			initialUsage: input.initialUsage,
		});
	}

	/**
	 * The budget a metered attempt's run shares with the run's other metered attempts (`runCostBound`): the run's metered
	 * spend, seeded from every durable metered attempt of the run, each request priced against it (one on a model with no
	 * price is refused). None when the host bounds no run or sets it no dollar bound, or when the attempt is not metered
	 * (`metered`): its plan's usage windows hold it.
	 */
	private runBudgetPorts(
		attempt: AttemptRuntimeState | undefined,
		attemptId: string,
		initialUsage: AttemptUsageSnapshot,
		snapshot: TaskRuntimeProjection,
		metered: boolean,
	): SharedCapabilityBudget[] {
		// Asked for every attempt: the host counts the attempt to its run as it answers (`BotSpendWindows.runCostBound`), and
		// reserves a metered attempt's run on a wider bound of its own (a run away's day bound).
		const bound = attempt ? this.deps.runCostBound?.(attempt, snapshot, metered) : undefined;
		if (!metered || bound?.maxCostUsd === undefined) return [];
		const seeds = Object.values(snapshot.attempts)
			.filter((candidate) => bound.includes(candidate))
			.map((candidate) => this.costSeed(candidate, snapshot));
		return [
			this.runBudgets.createPort({
				treeKey: bound.runId,
				attemptId,
				budget: { maxCostUsd: bound.maxCostUsd },
				pricesRequests: true,
				...(bound.refusalReasons ? { refusalReasons: bound.refusalReasons } : {}),
				seeds,
				initialUsage,
			}),
		];
	}
}
