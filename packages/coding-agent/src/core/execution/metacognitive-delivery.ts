/**
 * Project one request's advisory from settled receipts. A preview owns no state.
 * Only the matching usable response can consume it and publish the next observation.
 */
import { isDeepStrictEqual } from "node:util";
import { ModelTokenBudget } from "../../kernel/compaction/token-budget.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { AgentContextPlan, AgentContextWire, SettledProviderTurn } from "../../kernel/loop-config.ts";
import { messageSourceOf } from "../../kernel/message-revision.ts";
import { isContextPlanDispatchCurrent } from "../../kernel/provider-request-planner.ts";
import { retainedToolInvocation } from "../../kernel/tool-invocation-receipt.ts";
import { HOST_REQUEST_ONLY_DETAILS } from "../../kernel/transient-records.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { providerTransient } from "../context/host-transient.ts";
import { settledReviewFailures } from "../delegation/review-loop.ts";
import { getUnprovenGoalRequirementIds } from "../goals/goal-acceptance.ts";
import { type GoalState, isGoalExecutionActive } from "../goals/goal-state.ts";
import type {
	DecisionLedgerStore,
	MetacognitiveInterventionRow,
} from "../operator-projection/decision-ledger-store.ts";
import {
	type MetacognitionSettings,
	type ResolvedMetacognitionSettings,
	resolveMetacognitionSettings,
} from "../settings/metacognition-settings.ts";
import {
	acceptMetacognitiveDecision,
	evaluateMetacognitiveSteering,
	METACOGNITIVE_STEERING_CUSTOM_TYPE,
	METACOGNITIVE_STEERING_POLICY_VERSION,
	type MetacognitiveState,
	preserveMetacognitivePrefix,
	RollingTrajectoryWindow,
	type TrajectorySnapshot,
} from "../steering/metacognitive-steering.ts";
import type { ProgressWindowFacts } from "../supervision/progress-observation-window.ts";
import { MetacognitiveObservations } from "./metacognitive-observations.ts";

type Ledger = Pick<DecisionLedgerStore, "recordMetacognitiveIntervention" | "recordMetacognitiveOutcome">;
type ScopeKind = MetacognitiveInterventionRow["scopeKind"];

// Only a live host correction can supply a contradiction. Replayed or extension-authored
// custom messages with identical text and metadata have no such provenance.
const contradictions = new WeakSet<AgentMessage>();
export function noteClaimContradiction(message: AgentMessage): void {
	contradictions.add(message);
}

export interface MetacognitiveHost {
	getSessionId(): string;
	getSettings(): { metacognition?: MetacognitionSettings };
	getLedger(): Ledger | undefined;
	isDisposed(): boolean;
}

interface Scope {
	readonly sessionId: string;
	readonly attemptId: string;
	readonly cwd: string;
}

interface Trajectory {
	readonly scope: Scope;
	readonly config: ResolvedMetacognitionSettings;
	readonly window: RollingTrajectoryWindow;
	readonly observations: MetacognitiveObservations;
	state: MetacognitiveState;
}

interface TurnFacts {
	readonly implementationScope?: boolean;
	readonly progress?: ProgressWindowFacts;
	readonly filesChanged?: number;
	readonly budgetRemaining?: number;
	readonly evidenceCoverage?: number;
	readonly completionRejected?: boolean;
	readonly goalProgress?: boolean;
}

/** Sample only the active lease's requirements. An unrelated live goal supplies no evidence. */
export function settledGoalFacts(before?: GoalState, after?: GoalState): TurnFacts | undefined {
	if (
		!before ||
		!after ||
		before.goalId !== after.goalId ||
		before.executionEpoch !== after.executionEpoch ||
		!isGoalExecutionActive(before.status)
	)
		return undefined;
	const total = after.requirements.length;
	const missing = new Set(getUnprovenGoalRequirementIds(after));
	const proved = after.requirements.filter((requirement) => !missing.has(requirement.id)).length;
	const rejection = after.lastCompletionRejection;
	return {
		budgetRemaining:
			after.tokenBudget && after.tokenBudget > 0 && after.tokensUsed !== undefined
				? Math.max(0, after.tokenBudget - after.tokensUsed) / after.tokenBudget
				: undefined,
		evidenceCoverage: total ? proved / total : undefined,
		completionRejected:
			rejection &&
			(rejection.fingerprint !== before.lastCompletionRejection?.fingerprint ||
				rejection.count !== before.lastCompletionRejection?.count),
		goalProgress:
			after.progressRevision !== undefined && before.progressRevision !== undefined
				? after.progressRevision > before.progressRevision
				: undefined,
	};
}

/** Use the same completed-call and validation fold as the claims made about this work. */
function settledEvidence(
	turn: SettledProviderTurn,
	revision: number,
	trajectory: Trajectory,
	worker: boolean,
	facts?: TurnFacts,
): TrajectorySnapshot | undefined {
	const completed = turn.toolResults.filter((result) => {
		const receipt = retainedToolInvocation(result.details);
		return receipt?.requestId === turn.requestId && receipt.execution === "completed";
	});
	const blocked = (turn.verificationBlocksCompletion && turn.toolResults.length === 0) || facts?.completionRejected;
	if (!completed.length && !blocked) return undefined;
	const { receipts, edits, followsMutation, metrics } = trajectory.observations.observe(
		turn,
		completed,
		worker ? facts?.implementationScope === true : undefined,
	);
	const { toolCalls, succeededToolCalls, tests, checks } = receipts;
	if (!toolCalls && !blocked) return undefined;
	const failed = tests.failed + (checks?.failed ?? 0);
	const validations = tests.passed + (checks?.passed ?? 0) + failed;
	const wholeBatch = toolCalls > 0 && toolCalls === turn.toolResults.length;
	const failedReviewRounds =
		wholeBatch && toolCalls === 1 && succeededToolCalls === 1 ? settledReviewFailures(completed[0]!) : undefined;
	const unchanged = wholeBatch ? turn.unchangedBatches : undefined;
	const progress = wholeBatch ? facts?.progress : undefined;
	const fresh = unchanged === 0 || (unchanged === undefined && progress?.callsSinceLastChangeOrSteer === 0);
	const progressing =
		wholeBatch &&
		succeededToolCalls === toolCalls &&
		!failed &&
		!failedReviewRounds &&
		!edits.failedCheck &&
		(fresh || facts?.goalProgress || (facts?.filesChanged ?? 0) > 0);
	const validationResolved = wholeBatch && !failed && !turn.verificationBlocksCompletion && edits.verifiesPriorChanges;
	return {
		...metrics,
		evidenceRevision: revision,
		failedReviewRounds,
		failure: wholeBatch ? succeededToolCalls === 0 : undefined,
		progressing: wholeBatch ? progressing : undefined,
		repeatedAttempts: unchanged,
		unchangedProgress: unchanged,
		validationAttempts: validations || undefined,
		validationFailures: validations ? failed : undefined,
		postMutationValidationFailures: followsMutation ? (validations ? failed : Number(edits.failedCheck)) : 0,
		validationFailed: validations ? failed > 0 : edits.failedCheck || undefined,
		filesChanged: facts?.filesChanged ?? (edits.changes ? edits.files.length : undefined),
		validationResolved,
		unverifiedChanges: edits.changes || (validationResolved ? 0 : undefined),
		budgetRemaining: facts?.budgetRemaining,
		evidenceCoverage: facts?.evidenceCoverage,
		...(blocked && { completionRequested: true, acceptanceVerified: false }),
	};
}

export class MetacognitiveSteering {
	private current?: Trajectory;
	private generation = 0;
	private readonly host: MetacognitiveHost;
	private readonly scopeKind: ScopeKind;
	private readonly scope: () => Scope | undefined;
	private readonly countTokens?: (wire: string) => number;
	private readonly budget: ModelTokenBudget;

	constructor(
		host: MetacognitiveHost,
		scopeKind: ScopeKind,
		scope: () => Scope | undefined,
		countTokens?: (wire: string) => number,
		budget = new ModelTokenBudget(),
	) {
		this.host = host;
		this.scopeKind = scopeKind;
		this.scope = scope;
		this.countTokens = countTokens;
		this.budget = budget;
	}

	static worker(
		host: MetacognitiveHost | undefined,
		attemptId: string,
		cwd: string,
	): MetacognitiveSteering | undefined {
		if (!host) return undefined;
		const sessionId = host.getSessionId();
		return new MetacognitiveSteering(host, "worker", () =>
			host.getSessionId() === sessionId ? { sessionId, attemptId, cwd } : undefined,
		);
	}

	private record(write: (ledger: Ledger) => void): void {
		try {
			const ledger = this.host.getLedger();
			if (ledger) write(ledger);
		} catch {
			harnessLog.warn("context", "Could not record metacognitive steering telemetry");
		}
	}

	plan<T extends AgentContextPlan>(
		base: T,
		wire?: AgentContextWire,
		signal?: AbortSignal,
		turnFacts?: () => TurnFacts | undefined,
		opening?: AgentMessage,
	): T {
		const requestId = wire?.requestId;
		if (!requestId || signal?.aborted || this.host.isDisposed()) return base;
		const scope = this.scope();
		const config = resolveMetacognitionSettings(this.host.getSettings());
		if (!scope || !config.enabled || !config.deterministic) return base;
		const generation = this.generation;
		const trajectory: Trajectory =
			this.current && isDeepStrictEqual(this.current.scope, scope) && isDeepStrictEqual(this.current.config, config)
				? this.current
				: {
						scope,
						config,
						window: new RollingTrajectoryWindow(config.steering.rollingWindow),
						observations: new MetacognitiveObservations(),
						state: {},
					};
		const previous = trajectory.window.snapshot() ?? { evidenceRevision: 0 };
		const source = opening && messageSourceOf(opening);
		const correction = source && contradictions.has(source) ? source : undefined;
		const snapshot = correction
			? { evidenceRevision: previous.evidenceRevision + 1, contradictoryEvidence: true }
			: previous;
		const budget = this.budget.forModel(wire.model);
		const charsPerToken = !this.countTokens && budget?.calibrated ? budget.ratio : undefined;
		const candidate = evaluateMetacognitiveSteering(snapshot, trajectory.state, config, this.countTokens ?? budget);
		const decision = wire.carry || base.providerHistory ? preserveMetacognitivePrefix(candidate) : candidate;
		const preservesCorrection = Boolean(correction && decision.suppressionReason === "preserve_prefix");
		const rendered = decision.rendered;
		const shouldRecord =
			config.learning.recordInterventions && (!config.baselineNoOp || config.learning.baselineComparison);
		const recordDecision = (deliveryState: MetacognitiveInterventionRow["deliveryState"], reason?: string) => {
			if (!shouldRecord) return;
			this.record((ledger) =>
				ledger.recordMetacognitiveIntervention({
					...scope,
					scopeKind: this.scopeKind,
					requestId: requestId(),
					decidedAt: Date.now(),
					evidenceRevision: snapshot.evidenceRevision,
					policyVersion: METACOGNITIVE_STEERING_POLICY_VERSION,
					baselineNoOp: config.baselineNoOp,
					features: {
						...snapshot,
						...(charsPerToken !== undefined && { charsPerToken }),
						...(preservesCorrection && { preservesCorrection }),
					},
					rankedScores: decision.rankedScores,
					selectedOperators: decision.selectedOperators,
					suppressionReason: reason ?? decision.suppressionReason,
					deliveryState,
					tokenOverhead: deliveryState === "accepted" ? decision.tokenOverhead : 0,
					tokenMeasurement: decision.tokenMeasurement,
				}),
			);
		};
		let phase: "preview" | "committed" | "accepted" | "closed" = "preview";
		const scopeCurrent = () =>
			!signal?.aborted &&
			!this.host.isDisposed() &&
			isDeepStrictEqual(scope, this.scope()) &&
			isDeepStrictEqual(config, resolveMetacognitionSettings(this.host.getSettings()));
		const current = () =>
			(phase === "preview" || phase === "committed") &&
			(!correction || contradictions.has(correction)) &&
			this.generation === generation &&
			scopeCurrent();
		const release = (kind: "discard" | "rejectProviderHistory", reason?: string) => {
			if (phase === "closed" || phase === "accepted") return;
			phase = "closed";
			try {
				base[kind]?.();
			} finally {
				recordDecision(kind === "discard" ? "discarded" : "rejected", reason ?? kind);
			}
		};
		return {
			...base,
			...(rendered && {
				transientMessages: [
					...(base.transientMessages ?? []),
					providerTransient(METACOGNITIVE_STEERING_CUSTOM_TYPE, rendered, HOST_REQUEST_ONLY_DETAILS),
				],
			}),
			isCurrent: () => current() && base.isCurrent?.() !== false,
			prepareCommit: () => current() && base.prepareCommit?.() !== false,
			isDispatchCurrent: () => current() && isContextPlanDispatchCurrent(base),
			commit: () => {
				if (phase !== "preview") return;
				base.commit?.();
				phase = "committed";
			},
			discard: () => release("discard"),
			rejectProviderHistory: () => release("rejectProviderHistory"),
			acceptProviderHistory: (count: number | undefined) => {
				if (phase !== "committed") return;
				if (signal?.aborted || this.host.isDisposed()) return release("rejectProviderHistory", "stale_scope");
				base.acceptProviderHistory?.(count);
				if (!current() || !requestId()) {
					phase = "closed";
					recordDecision("rejected", "stale_scope");
					return;
				}
				phase = "accepted";
				if (correction) {
					contradictions.delete(correction);
					if (!preservesCorrection) trajectory.window.observe(snapshot);
				}
				if (!preservesCorrection) {
					trajectory.state = acceptMetacognitiveDecision(trajectory.state, snapshot, decision);
				}
				this.current = trajectory;
				this.generation++;
				recordDecision(rendered ? "accepted" : "suppressed");
			},
			observeSettledTurn: (turn: SettledProviderTurn) => {
				if (phase !== "accepted" || turn.requestId !== requestId()) return;
				phase = "closed";
				base.observeSettledTurn?.(turn);
				if (this.generation !== generation + 1 || !scopeCurrent()) return;
				try {
					this.budget.observe(turn, wire.model);
					const evidence = settledEvidence(
						turn,
						snapshot.evidenceRevision + 1,
						trajectory,
						this.scopeKind === "worker",
						turnFacts?.(),
					);
					// A second blocked answer with no new receipts is still the same evidence.
					if (
						evidence &&
						!(snapshot.completionRequested && evidence.completionRequested && !turn.toolResults.length)
					) {
						trajectory.window.observe(evidence);
						this.generation++;
					}
					if (shouldRecord && config.learning.recordOutcomes) {
						this.record((ledger) =>
							ledger.recordMetacognitiveOutcome(scope.sessionId, turn.requestId, {
								...evidence,
								evidenceRevision: trajectory.window.snapshot()?.evidenceRevision ?? snapshot.evidenceRevision,
								usedTokens: turn.usedTokens,
								verificationBlocksCompletion: turn.verificationBlocksCompletion,
							}),
						);
					}
				} catch {
					harnessLog.warn("context", "Could not summarize settled metacognitive evidence");
				}
			},
		};
	}
}
