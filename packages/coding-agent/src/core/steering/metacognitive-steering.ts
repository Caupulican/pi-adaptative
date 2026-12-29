/**
 * Score settled observations and render at most one request's worth of advisory steering.
 * Planning and replay share a pure policy. Only accepted responses advance intervention history.
 */
import {
	estimateCalibratedTokens,
	estimateStringTokens,
	type TokenBudget,
} from "../../kernel/compaction/token-budget.ts";

export const METACOGNITIVE_STEERING_CUSTOM_TYPE = "metacognitive_steering";
export const METACOGNITIVE_STEERING_POLICY_VERSION = "2.0";
export const MAX_METACOGNITIVE_OPERATORS = 3;
export const MAX_METACOGNITIVE_TOKENS = 60;
export const MAX_TRAJECTORY_WINDOW = 64;

export interface ResolvedMetacognitionSettings {
	readonly enabled: boolean;
	readonly deterministic: boolean;
	readonly baselineNoOp: boolean;
	readonly steering: {
		readonly maxOperators: number;
		readonly tokenBudget: number;
		readonly cooldownIterations: number;
		readonly rollingWindow: number;
		readonly minimumScore: number;
		readonly suppressWhenProgressing: boolean;
		readonly resolveConflicts: boolean;
	};
	readonly detection: {
		readonly consecutiveFailures: number;
		readonly repeatedAttempts: number;
		readonly strategyReversals: number;
		readonly stagnationIterations: number;
		readonly complexityGrowth: number;
		readonly lowInformationGain: number;
	};
	readonly learning: {
		readonly enabled: false;
		readonly recordInterventions: boolean;
		readonly recordOutcomes: boolean;
		readonly baselineComparison: boolean;
	};
}

export const DEFAULT_METACOGNITION_SETTINGS: ResolvedMetacognitionSettings = Object.freeze({
	enabled: true,
	deterministic: true,
	baselineNoOp: false,
	steering: Object.freeze({
		maxOperators: MAX_METACOGNITIVE_OPERATORS,
		tokenBudget: MAX_METACOGNITIVE_TOKENS,
		cooldownIterations: 3,
		rollingWindow: 6,
		minimumScore: 70,
		suppressWhenProgressing: true,
		resolveConflicts: true,
	}),
	detection: Object.freeze({
		consecutiveFailures: 3,
		repeatedAttempts: 2,
		strategyReversals: 2,
		stagnationIterations: 3,
		complexityGrowth: 0.25,
		lowInformationGain: 0.1,
	}),
	learning: Object.freeze({
		enabled: false as const,
		recordInterventions: true,
		recordOutcomes: true,
		baselineComparison: true,
	}),
});

/** Declaration order breaks ties. Vocabulary alone does not establish evidence for an operator. */
export const METACOGNITIVE_OPERATORS = {
	ESCAPE: "Basin hopping. Reparameterize from first principles.",
	DIVERSIFY: "Multi-start search. Generate independent hypotheses.",
	EXPLORE: "Expand trust region. Explore alternatives.",
	EXPLOIT: "Exploit validated evidence. Narrow search.",
	DAMP: "Apply damping and hysteresis. Require new evidence.",
	FALSIFY: "Seek counterexamples. Challenge assumptions.",
	REMODEL: "Test model misspecification. Rebuild causal model.",
	CALIBRATE: "Recalibrate confidence against evidence.",
	DEBIAS: "Resist sycophancy and anchoring.",
	SIMPLIFY: "Regularize complexity. Apply minimum description length.",
	LOCALIZE: "Contract trust region. Minimize intervention surface.",
	GLOBALIZE: "Reevaluate global objectives and binding constraints.",
	PRESERVE: "Preserve invariants and observable semantics.",
	VERIFY: "Verify end-to-end and test boundaries.",
	REPRODUCE: "Establish reproducibility. Isolate confounders.",
	CAUSAL: "Identify minimal causal mechanisms.",
	STOP: "Evaluate marginal utility. Stop low-value exploration.",
	REFOCUS: "Reassert original objectives and constraints.",
	ROBUST: "Evaluate adverse conditions and failure modes.",
	REFLECT: "Reevaluate strategy effectiveness.",
} as const;

export type Operator = keyof typeof METACOGNITIVE_OPERATORS;
const canonicalOrder = Object.keys(METACOGNITIVE_OPERATORS) as Operator[];
export const METACOGNITIVE_CONFLICTS: readonly (readonly [Operator, Operator])[] = [
	["EXPLORE", "EXPLOIT"],
	["EXPLORE", "LOCALIZE"],
	["DIVERSIFY", "EXPLOIT"],
	["ESCAPE", "EXPLOIT"],
	["ESCAPE", "DAMP"],
	["GLOBALIZE", "LOCALIZE"],
	["STOP", "EXPLORE"],
	["STOP", "DIVERSIFY"],
	["STOP", "ESCAPE"],
];

/** One scope's measured facts. A ratio requires a known positive denominator at its source. */
export interface TrajectorySnapshot {
	readonly evidenceRevision: number;
	readonly iterations?: number;
	readonly failure?: boolean;
	readonly consecutiveFailures?: number;
	readonly failedReviewRounds?: number;
	readonly repeatedAttempts?: number;
	readonly strategyReversals?: number;
	readonly unchangedProgress?: number;
	readonly progressing?: boolean;
	readonly validationFailed?: boolean;
	readonly validationResolved?: boolean;
	readonly validationAttempts?: number;
	readonly validationFailures?: number;
	/** Remaining failures in this window after an independent passing check. */
	readonly unresolvedValidationFailures?: number;
	readonly postMutationValidationFailures?: number;
	readonly completedCalls?: number;
	readonly investigativeCalls?: number;
	readonly novelCalls?: number;
	readonly implementationScope?: boolean;
	/** The provider-anchored ratio at planning time, for deterministic replay. */
	readonly charsPerToken?: number;
	/** A temporary correction suppressed by prefix custody never advanced the live clock. */
	readonly preservesCorrection?: boolean;
	readonly unverifiedChanges?: number;
	readonly filesChanged?: number;
	readonly unrelatedChanges?: number;
	readonly complexityDelta?: number;
	readonly explorationRatio?: number;
	readonly evidenceCoverage?: number;
	readonly informationGain?: number;
	readonly budgetRemaining?: number;
	readonly contradictoryEvidence?: boolean;
	readonly assumptionInvalidated?: boolean;
	readonly regressionDetected?: boolean;
	readonly completionRequested?: boolean;
	readonly acceptanceVerified?: boolean;
}

function ratio(value: number | undefined): number | undefined {
	return value !== undefined && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : undefined;
}

function count(value: number | undefined, limit = Number.MAX_SAFE_INTEGER): number | undefined {
	return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? Math.min(value, limit) : undefined;
}

function flag(value: boolean | undefined): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

/** Explicit projection keeps tool payloads out of the rolling window and its replay records. */
function normalized(input: TrajectorySnapshot, limit: number): TrajectorySnapshot {
	return {
		evidenceRevision: input.evidenceRevision,
		iterations: count(input.iterations, limit),
		failure: flag(input.failure),
		consecutiveFailures: count(input.consecutiveFailures, limit),
		failedReviewRounds: count(input.failedReviewRounds, limit),
		repeatedAttempts: count(input.repeatedAttempts, limit),
		strategyReversals: count(input.strategyReversals),
		unchangedProgress: count(input.unchangedProgress, limit),
		progressing: flag(input.progressing),
		validationFailed: flag(input.validationFailed),
		validationResolved: flag(input.validationResolved),
		validationAttempts: count(input.validationAttempts),
		validationFailures: count(input.validationFailures),
		unresolvedValidationFailures: count(input.unresolvedValidationFailures),
		postMutationValidationFailures: count(input.postMutationValidationFailures),
		completedCalls: count(input.completedCalls),
		investigativeCalls: count(input.investigativeCalls),
		novelCalls: count(input.novelCalls),
		implementationScope: flag(input.implementationScope),
		unverifiedChanges: count(input.unverifiedChanges),
		filesChanged: count(input.filesChanged),
		unrelatedChanges: count(input.unrelatedChanges),
		complexityDelta: Number.isFinite(input.complexityDelta) ? input.complexityDelta : undefined,
		explorationRatio: ratio(input.explorationRatio),
		evidenceCoverage: ratio(input.evidenceCoverage),
		informationGain: ratio(input.informationGain),
		budgetRemaining: ratio(input.budgetRemaining),
		contradictoryEvidence: flag(input.contradictoryEvidence),
		assumptionInvalidated: flag(input.assumptionInvalidated),
		regressionDetected: flag(input.regressionDetected),
		completionRequested: flag(input.completionRequested),
		acceptanceVerified: flag(input.acceptanceVerified),
	};
}

function validationCleared(batch: TrajectorySnapshot): boolean {
	// A live observation distinguishes independent checks from a green sibling or a blocked completion.
	if (batch.validationFailed === true) return false;
	return batch.validationResolved ?? (batch.validationFailed === false && !batch.unverifiedChanges);
}

/**
 * Observe each settled batch once. Sum only measured validation and file-change events.
 * Positive unverifiedChanges are newly observed edits. Only a proven later check supplies zero.
 * Repetition and stagnation are already streaks from the harness. Obligations, verdicts and
 * budget readings describe the current revision and never carry over from an earlier batch.
 */
export class RollingTrajectoryWindow {
	private readonly size: number;
	private readonly observations: TrajectorySnapshot[] = [];
	private current?: TrajectorySnapshot;
	private unverifiedChanges?: number;

	constructor(size: number) {
		this.size = Number.isFinite(size) ? Math.min(MAX_TRAJECTORY_WINDOW, Math.max(1, Math.trunc(size))) : 1;
	}

	observe(input: TrajectorySnapshot): TrajectorySnapshot {
		if (count(input.evidenceRevision) === undefined) throw new RangeError("Invalid evidence revision");
		if (this.current && input.evidenceRevision <= this.current.evidenceRevision) return this.current;
		const latest = normalized(input, this.size);
		this.observations.push(latest);
		if (this.observations.length > this.size) this.observations.shift();
		let consecutiveFailures: number | undefined;
		let validationAttempts: number | undefined;
		let validationFailures: number | undefined;
		let filesChanged: number | undefined;
		let unresolvedValidationFailures: number | undefined;
		let postMutationValidationFailures: number | undefined;
		let strategyReversals: number | undefined;
		let completedCalls = 0;
		let investigativeCalls = 0;
		let novelCalls = 0;
		if (latest.unverifiedChanges !== undefined)
			this.unverifiedChanges =
				latest.unverifiedChanges === 0 ? 0 : (this.unverifiedChanges ?? 0) + latest.unverifiedChanges;
		for (const batch of this.observations) {
			if (batch.failure === true) consecutiveFailures = (consecutiveFailures ?? 0) + 1;
			else if (batch.failure === false) consecutiveFailures = 0;
			else if (batch.consecutiveFailures !== undefined) consecutiveFailures = batch.consecutiveFailures;
			const attempts = batch.validationAttempts ?? (batch.validationFailed === undefined ? undefined : 1);
			const failures =
				batch.validationFailures ??
				(batch.validationFailed === undefined ? undefined : Number(batch.validationFailed));
			if (attempts !== undefined) validationAttempts = (validationAttempts ?? 0) + attempts;
			if (failures !== undefined) validationFailures = (validationFailures ?? 0) + failures;
			if (batch.filesChanged !== undefined) filesChanged = (filesChanged ?? 0) + batch.filesChanged;
			if (validationCleared(batch)) {
				unresolvedValidationFailures = 0;
				postMutationValidationFailures = 0;
			}
			if (failures !== undefined) unresolvedValidationFailures = (unresolvedValidationFailures ?? 0) + failures;
			if (batch.postMutationValidationFailures !== undefined)
				postMutationValidationFailures =
					(postMutationValidationFailures ?? 0) + batch.postMutationValidationFailures;
			if (batch.strategyReversals !== undefined)
				strategyReversals = (strategyReversals ?? 0) + batch.strategyReversals;
			if (batch.completedCalls && batch.novelCalls !== undefined && batch.investigativeCalls !== undefined) {
				completedCalls += batch.completedCalls;
				investigativeCalls += batch.investigativeCalls;
				novelCalls += batch.novelCalls;
			}
		}
		this.current = {
			...latest,
			iterations: this.observations.length,
			consecutiveFailures: count(consecutiveFailures, this.size),
			validationAttempts,
			validationFailures,
			filesChanged,
			unverifiedChanges: this.unverifiedChanges,
			unresolvedValidationFailures,
			postMutationValidationFailures,
			strategyReversals,
			completedCalls: completedCalls || undefined,
			novelCalls: completedCalls ? novelCalls : undefined,
			investigativeCalls: completedCalls ? investigativeCalls : undefined,
			informationGain: completedCalls ? ratio(novelCalls / completedCalls) : latest.informationGain,
			explorationRatio: completedCalls
				? latest.implementationScope
					? ratio(investigativeCalls / completedCalls)
					: undefined
				: latest.explorationRatio,
		};
		return this.current;
	}

	snapshot(): TrajectorySnapshot | undefined {
		return this.current;
	}
}

export interface MetacognitiveState {
	readonly acceptedCycles?: number;
	readonly lastEvidenceRevision?: number;
	readonly selectedAt?: Readonly<Partial<Record<Operator, number>>>;
}

export interface OperatorScore {
	readonly operator: Operator;
	readonly score: number;
}

export type TokenMeasurement = "actual" | "calibrated" | "estimated";
type SteeringTokenCounter = ((wire: string) => number) | Pick<TokenBudget, "calibrated" | "ratio">;

export interface MetacognitiveDecision {
	readonly rankedScores: readonly OperatorScore[];
	readonly selectedOperators: readonly Operator[];
	readonly suppressionReason?: string;
	readonly rendered?: string;
	readonly tokenOverhead: number;
	readonly tokenMeasurement: TokenMeasurement;
}

/** A future contextual policy can rank candidates here. Eligibility and delivery remain external. */
export interface OperatorSelector {
	rank(
		snapshot: TrajectorySnapshot,
		thresholds: ResolvedMetacognitionSettings["detection"],
		suppressImpatience: boolean,
	): readonly OperatorScore[];
}

function unverifiedCompletion(snapshot: TrajectorySnapshot): boolean {
	return snapshot.completionRequested === true && snapshot.acceptanceVerified === false;
}

function healthyProgress(snapshot: TrajectorySnapshot): boolean {
	return (
		snapshot.progressing === true &&
		!snapshot.failure &&
		!snapshot.validationFailed &&
		!snapshot.regressionDetected &&
		!snapshot.contradictoryEvidence &&
		!snapshot.assumptionInvalidated &&
		!snapshot.unrelatedChanges &&
		!unverifiedCompletion(snapshot)
	);
}

const deterministicSelector: OperatorSelector = {
	rank(t, thresholds, suppressImpatience) {
		const scores = new Map<Operator, number>();
		function score(operator: Operator, value: number) {
			scores.set(operator, Math.max(scores.get(operator) ?? 0, value));
		}

		// Review rounds are already scoped by the review journal. Never add them to tool failures.
		for (const streak of [t.consecutiveFailures, t.failedReviewRounds]) {
			if (streak === undefined) continue;
			if (streak >= 2) {
				score("FALSIFY", 80);
				score("CAUSAL", 75);
			}
			if (streak >= thresholds.consecutiveFailures) {
				score("ESCAPE", 95);
				score("DIVERSIFY", 85);
			}
		}
		if (t.repeatedAttempts !== undefined && t.repeatedAttempts >= thresholds.repeatedAttempts) {
			if ((t.consecutiveFailures ?? 0) >= 2 || (t.failedReviewRounds ?? 0) >= 2) score("DEBIAS", 81);
			score("REMODEL", 90);
			score("REFLECT", 70);
		}
		if (t.strategyReversals !== undefined && t.strategyReversals >= thresholds.strategyReversals) score("DAMP", 96);
		if (t.unchangedProgress !== undefined && t.unchangedProgress >= thresholds.stagnationIterations) {
			score("GLOBALIZE", 80);
			score("EXPLORE", 75);
		}
		if (t.contradictoryEvidence || t.assumptionInvalidated) {
			score("DEBIAS", 82);
			score("REMODEL", 98);
			score("FALSIFY", 95);
			score("CALIBRATE", 85);
		}
		if (t.complexityDelta !== undefined && t.complexityDelta > thresholds.complexityGrowth) score("SIMPLIFY", 80);
		if (t.unrelatedChanges !== undefined && t.unrelatedChanges > 0) {
			score("REFOCUS", 97);
			score("LOCALIZE", 90);
		}
		if (t.regressionDetected) {
			score("PRESERVE", 100);
			score("REPRODUCE", 95);
			score("CAUSAL", 90);
			score("ROBUST", 85);
		}
		const unresolved = t.unresolvedValidationFailures ?? (validationCleared(t) ? 0 : (t.validationFailures ?? 0));
		if (unresolved >= 2) {
			score("REPRODUCE", 85);
			if ((t.postMutationValidationFailures ?? ((t.filesChanged ?? 0) > 0 ? unresolved : 0)) >= 2)
				score("ROBUST", 80);
		}
		if (t.unverifiedChanges !== undefined && t.unverifiedChanges >= 3) score("VERIFY", 90);
		// Clean forward work suppresses only impatience cues. Concrete triggers retain their own scores.
		if (!suppressImpatience) {
			if (
				t.explorationRatio !== undefined &&
				t.explorationRatio > 0.75 &&
				t.iterations !== undefined &&
				t.iterations >= 5
			) {
				score("EXPLOIT", 85);
				score("STOP", 75);
			}
			if (
				t.evidenceCoverage !== undefined &&
				t.evidenceCoverage < 0.3 &&
				t.iterations !== undefined &&
				t.iterations >= 3
			)
				score("CALIBRATE", 85);
			if (
				t.informationGain !== undefined &&
				t.informationGain < thresholds.lowInformationGain &&
				t.iterations !== undefined &&
				t.iterations >= 5
			)
				score("REFLECT", 80);
			if (t.budgetRemaining !== undefined && t.budgetRemaining < 0.15) {
				score("STOP", 92);
				score("EXPLOIT", 85);
			}
		}
		if (unverifiedCompletion(t)) score("VERIFY", 110);

		const ranked: OperatorScore[] = [];
		for (const operator of canonicalOrder) {
			const value = scores.get(operator);
			if (value !== undefined) ranked.push({ operator, score: value });
		}
		return ranked.sort((left, right) => right.score - left.score);
	},
};

/** Additional serialized semantic user row including its separator, as charged by provider-request-estimator. */
function measureSteering(rendered: string, countTokens: (wire: string) => number): number | undefined {
	const row = { role: "user", content: [{ type: "text", text: rendered }] };
	try {
		const tokens = countTokens(`,${JSON.stringify(row)}`);
		if (Number.isSafeInteger(tokens) && tokens > 0) return tokens;
	} catch {
		// A broken tokenizer cannot turn optional advice into an admission failure.
	}
	return undefined;
}

/** Preview only. A NO_OP arm observes the same eligibility, conflicts, budget and cooldown as delivery. */
export function evaluateMetacognitiveSteering(
	snapshot: TrajectorySnapshot,
	state: MetacognitiveState = {},
	config: ResolvedMetacognitionSettings = DEFAULT_METACOGNITION_SETTINGS,
	tokenCounter?: SteeringTokenCounter,
): MetacognitiveDecision {
	const { steering } = config;
	const exact = typeof tokenCounter === "function" ? tokenCounter : undefined;
	const rawRatio =
		tokenCounter && typeof tokenCounter === "object"
			? tokenCounter.calibrated
				? tokenCounter.ratio
				: undefined
			: snapshot.charsPerToken;
	const ratio = typeof rawRatio === "number" && Number.isFinite(rawRatio) && rawRatio > 0 ? rawRatio : undefined;
	const tokenMeasurement = exact ? "actual" : ratio !== undefined ? "calibrated" : "estimated";
	const measure =
		exact ??
		(ratio === undefined ? estimateStringTokens : (wire: string) => estimateCalibratedTokens(wire.length, ratio));
	const facts = normalized(snapshot, steering.rollingWindow);
	const suppressImpatience = steering.suppressWhenProgressing && healthyProgress(facts);
	const rankedScores = config.enabled ? deterministicSelector.rank(facts, config.detection, suppressImpatience) : [];
	function suppress(suppressionReason: string, selectedOperators: readonly Operator[] = []): MetacognitiveDecision {
		return { rankedScores, selectedOperators, suppressionReason, tokenOverhead: 0, tokenMeasurement };
	}
	if (!config.enabled || !config.deterministic) return suppress("disabled");
	if (count(facts.evidenceRevision) === undefined) return suppress("insufficient_evidence");
	if (state.lastEvidenceRevision !== undefined && facts.evidenceRevision <= state.lastEvidenceRevision)
		return suppress("unchanged_evidence");
	if (rankedScores.length === 0) return suppress(suppressImpatience ? "progressing" : "insufficient_evidence");
	if (rankedScores[0]!.score < steering.minimumScore) return suppress("below_minimum");

	const selectedOperators: Operator[] = [];
	for (const { operator, score } of rankedScores) {
		if (
			selectedOperators.length >= Math.min(steering.maxOperators, MAX_METACOGNITIVE_OPERATORS) ||
			score < steering.minimumScore
		)
			break;
		const last = state.selectedAt?.[operator];
		if (score < 100 && last !== undefined && (state.acceptedCycles ?? 0) - last < steering.cooldownIterations)
			continue;
		const conflict = METACOGNITIVE_CONFLICTS.some(
			([a, b]) =>
				(operator === a && selectedOperators.includes(b)) || (operator === b && selectedOperators.includes(a)),
		);
		if (conflict) {
			if (!steering.resolveConflicts) return suppress("conflict");
			continue;
		}
		selectedOperators.push(operator);
	}
	if (!selectedOperators.length) return suppress("cooldown");
	while (selectedOperators.length) {
		const directives = selectedOperators.map((operator) => METACOGNITIVE_OPERATORS[operator]);
		const advisory = selectedOperators.includes("VERIFY")
			? "Advisory only. Grants no test permission. Require evidence."
			: "Advisory only. Keep constraints.";
		const rendered = [advisory, ...directives].join("\n");
		const tokenOverhead = measureSteering(rendered, measure);
		if (tokenOverhead === undefined) return suppress("token_measurement_failed");
		if (tokenOverhead <= Math.min(steering.tokenBudget, MAX_METACOGNITIVE_TOKENS)) {
			if (config.baselineNoOp) return suppress("baseline_no_op", selectedOperators);
			return { rankedScores, selectedOperators, rendered, tokenOverhead, tokenMeasurement };
		}
		selectedOperators.pop();
	}
	return suppress("token_budget");
}

/** The request owner calls this once per accepted, usable response for the matching scope and revision. */
export function acceptMetacognitiveDecision(
	state: MetacognitiveState,
	snapshot: TrajectorySnapshot,
	decision: MetacognitiveDecision,
): MetacognitiveState {
	const lastEvidenceRevision = snapshot.evidenceRevision;
	if (
		count(lastEvidenceRevision) === undefined ||
		(state.lastEvidenceRevision !== undefined && lastEvidenceRevision < state.lastEvidenceRevision)
	)
		return state;
	const acceptedCycles = (state.acceptedCycles ?? 0) + 1;
	const selectedAt = { ...state.selectedAt };
	if (
		state.lastEvidenceRevision !== lastEvidenceRevision &&
		(decision.rendered || decision.suppressionReason === "baseline_no_op")
	) {
		for (const operator of decision.selectedOperators) selectedAt[operator] = acceptedCycles;
	}
	return { acceptedCycles, lastEvidenceRevision, selectedAt };
}

/** Continuous chat retains the exact prefix even when a policy would otherwise intervene. */
export function preserveMetacognitivePrefix(candidate: MetacognitiveDecision): MetacognitiveDecision {
	return {
		...candidate,
		rendered: undefined,
		selectedOperators: [],
		suppressionReason: "preserve_prefix",
		tokenOverhead: 0,
	};
}

/** Each input is a recorded, already windowed snapshot at an accepted cycle. */
export function replayMetacognitiveTrajectory(
	inputs: readonly TrajectorySnapshot[],
	config: ResolvedMetacognitionSettings = DEFAULT_METACOGNITION_SETTINGS,
	tokenCounter?: SteeringTokenCounter,
	preservePrefix?: (index: number) => boolean,
): MetacognitiveDecision[] {
	let state: MetacognitiveState = {};
	return inputs.map((snapshot, index) => {
		const candidate = evaluateMetacognitiveSteering(snapshot, state, config, tokenCounter);
		const decision = preservePrefix?.(index) ? preserveMetacognitivePrefix(candidate) : candidate;
		if (!(decision.suppressionReason === "preserve_prefix" && snapshot.preservesCorrection))
			state = acceptMetacognitiveDecision(state, snapshot, decision);
		return decision;
	});
}

export const DEFAULT_TRAJECTORY_REWARD_WEIGHTS = {
	correctness: 0.35,
	verifiedProgress: 0.2,
	validationCoverage: 0.15,
	regressions: -0.3,
	tokenConsumption: -0.05,
	incidentalComplexity: -0.1,
	scopeViolations: -0.2,
} as const;
export type TrajectoryOutcome = Readonly<Record<keyof typeof DEFAULT_TRAJECTORY_REWARD_WEIGHTS, number>>;

/** Offline comparison only. Neither authorization nor acceptance may be decided by a reward. */
export function computeTrajectoryReward(
	outcome: Partial<TrajectoryOutcome>,
	weights: TrajectoryOutcome = DEFAULT_TRAJECTORY_REWARD_WEIGHTS,
	coverage: "complete" | "observed" = "complete",
): number {
	let reward = 0;
	for (const key of Object.keys(DEFAULT_TRAJECTORY_REWARD_WEIGHTS) as (keyof TrajectoryOutcome)[]) {
		if (coverage === "observed" && outcome[key] === undefined) continue;
		const metric = ratio(outcome[key]);
		const weight = weights[key];
		if (metric === undefined || !Number.isFinite(weight))
			throw new RangeError(`Missing or invalid reward input: ${key}`);
		reward += metric * weight;
	}
	return reward;
}
