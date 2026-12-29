/** Read-only comparisons and counterfactual replay on settled, already windowed steering observations. */
import {
	computeTrajectoryReward,
	DEFAULT_TRAJECTORY_REWARD_WEIGHTS,
	MAX_METACOGNITIVE_TOKENS,
	type MetacognitiveDecision,
	type ResolvedMetacognitionSettings,
	replayMetacognitiveTrajectory,
	type TokenMeasurement,
	type TrajectoryOutcome,
	type TrajectorySnapshot,
} from "./metacognitive-steering.ts";

export type MetacognitiveMetrics = Readonly<Record<string, number | boolean | undefined>>;

/** A discarded preview can lack a provider request ID. */
export interface MetacognitiveInterventionRow {
	readonly sessionId: string;
	readonly cwd: string;
	readonly decidedAt: number;
	readonly scopeKind: "root" | "worker";
	readonly attemptId: string;
	readonly requestId?: string;
	readonly evidenceRevision: number;
	readonly policyVersion: string;
	readonly baselineNoOp: boolean;
	readonly features: MetacognitiveMetrics;
	readonly rankedScores: readonly { readonly operator: string; readonly score: number }[];
	readonly selectedOperators: readonly string[];
	readonly suppressionReason?: string;
	readonly deliveryState: "accepted" | "suppressed" | "discarded" | "rejected";
	readonly tokenOverhead: number;
	readonly tokenMeasurement: TokenMeasurement;
	readonly outcome?: MetacognitiveMetrics;
}

type RewardMetric = keyof TrajectoryOutcome;
const rewardMetrics = Object.keys(DEFAULT_TRAJECTORY_REWARD_WEIGHTS) as RewardMetric[];

function indicator(value: unknown): number | undefined {
	return typeof value === "boolean" ? Number(value) : undefined;
}

/** Only a measured outcome can earn a reward. Charge advice as a fraction of its hard ceiling.
 * A fresh tool result alone proves neither correctness nor verified progress. */
function rewardObservation({ outcome, tokenOverhead }: MetacognitiveInterventionRow) {
	if (!outcome) return;
	const values: Partial<Record<RewardMetric, number>> = {};
	for (const key of rewardMetrics) {
		const value = outcome[key];
		if (typeof value === "number" && value >= 0 && value <= 1) values[key] = value;
	}
	if (outcome.validationFailed === true) {
		values.verifiedProgress ??= 0;
	} else if (
		typeof outcome.progressing === "boolean" &&
		outcome.validationFailed === false &&
		outcome.unverifiedChanges === 0
	) {
		values.verifiedProgress ??= Number(outcome.progressing);
	}
	if (typeof outcome.regressionDetected === "boolean") values.regressions ??= Number(outcome.regressionDetected);
	if (typeof outcome.complexityDelta === "number" && Number.isFinite(outcome.complexityDelta))
		values.incidentalComplexity ??= outcome.complexityDelta;
	if (typeof outcome.unrelatedChanges === "number" && Number.isFinite(outcome.unrelatedChanges))
		values.scopeViolations ??= Number(outcome.unrelatedChanges > 0);
	if (Object.keys(values).length === 0) return;
	if (Number.isFinite(tokenOverhead) && tokenOverhead >= 0)
		values.tokenConsumption ??= tokenOverhead / MAX_METACOGNITIVE_TOKENS;
	return {
		score: computeTrajectoryReward(values, DEFAULT_TRAJECTORY_REWARD_WEIGHTS, "observed"),
		coverage: rewardMetrics.filter((key) => values[key] !== undefined),
	};
}

function exposure(row: MetacognitiveInterventionRow) {
	const { selectedOperators, deliveryState, baselineNoOp, suppressionReason, outcome } = row;
	if (
		!(deliveryState === "accepted" && !baselineNoOp && !suppressionReason) &&
		!(deliveryState === "suppressed" && baselineNoOp && suppressionReason === "baseline_no_op")
	)
		return;
	if (!selectedOperators.length || new Set(selectedOperators).size !== selectedOperators.length) return;
	const combination = [...selectedOperators].sort().join("+");
	const reward = rewardObservation(row);
	return {
		row,
		combination,
		stratum: JSON.stringify([row.scopeKind, row.policyVersion, combination]),
		reward: reward?.score,
		coverage: reward?.coverage,
		progress: indicator(outcome?.progressing),
		failure: indicator(outcome?.failure),
		validationPass: typeof outcome?.validationFailed === "boolean" ? Number(!outcome.validationFailed) : undefined,
		regression: indicator(outcome?.regressionDetected),
	};
}

type Exposure = NonNullable<ReturnType<typeof exposure>>;
type Metric = "reward" | "progress" | "failure" | "validationPass" | "regression";

function measured(rows: readonly Exposure[], metric: Metric) {
	let count = 0;
	let total = 0;
	for (const observation of rows) {
		const value = observation[metric];
		if (value === undefined) continue;
		count++;
		total += value;
	}
	return { count, mean: count ? total / count : undefined };
}

function tokenMeasurements(rows: readonly MetacognitiveInterventionRow[]) {
	const counts = { actual: 0, calibrated: 0, estimated: 0 };
	for (const row of rows) counts[row.tokenMeasurement]++;
	return counts;
}

function describe(rows: Exposure[]) {
	const progress = measured(rows, "progress");
	const failure = measured(rows, "failure");
	const validationPass = measured(rows, "validationPass");
	const regression = measured(rows, "regression");
	const reward = measured(rows, "reward");
	const coverage: Partial<Record<RewardMetric, number>> = {};
	for (const observation of rows) {
		for (const key of observation.coverage ?? []) coverage[key] = (coverage[key] ?? 0) + 1;
	}
	const overheads = rows.filter(({ row }) => Number.isFinite(row.tokenOverhead) && row.tokenOverhead >= 0);
	return {
		exposures: rows.length,
		outcomesObserved: rows.filter(({ row }) => row.outcome !== undefined).length,
		meanTokenOverhead: overheads.length
			? overheads.reduce((sum, { row }) => sum + row.tokenOverhead, 0) / overheads.length
			: undefined,
		tokenMeasurements: tokenMeasurements(rows.map(({ row }) => row)),
		progressRate: progress.mean,
		failureRate: failure.mean,
		validationPassRate: validationPass.mean,
		regressionRate: regression.mean,
		observations: {
			progress: progress.count,
			failure: failure.count,
			validationPass: validationPass.count,
			regression: regression.count,
		},
		reward: { mean: reward.mean, observations: reward.count, coverage },
	};
}

/** Weight each shared stratum by its smaller sample. Match exact operator combinations even in
 * single-operator reports, and compare partial rewards only on the same measured dimensions. */
function matchedDelta(rows: Exposure[], metric: "progress" | "failure" | "reward", minSamples: number) {
	const strata = Map.groupBy(rows, (item) =>
		metric === "reward" ? JSON.stringify([item.stratum, item.coverage]) : item.stratum,
	);
	let samples = 0;
	let total = 0;
	for (const stratum of strata.values()) {
		const arms = Map.groupBy(stratum, ({ row }) => row.baselineNoOp);
		const active = measured(arms.get(false) ?? [], metric);
		const baseline = measured(arms.get(true) ?? [], metric);
		if (active.mean === undefined || baseline.mean === undefined) continue;
		const weight = Math.min(active.count, baseline.count);
		total += weight * (active.mean - baseline.mean);
		samples += weight;
	}
	return { samples, delta: samples >= minSamples ? total / samples : undefined };
}

function compare(arm: string, rows: Exposure[], minSamples: number) {
	const groups = Map.groupBy(rows, ({ row }) => row.baselineNoOp);
	const progress = matchedDelta(rows, "progress", minSamples);
	const failure = matchedDelta(rows, "failure", minSamples);
	const reward = matchedDelta(rows, "reward", minSamples);
	const sufficient = [progress, failure, reward].some((metric) => metric.delta !== undefined);
	return {
		arm,
		active: describe(groups.get(false) ?? []),
		baseline: describe(groups.get(true) ?? []),
		comparison: {
			status: sufficient ? ("comparable" as const) : ("insufficient_samples" as const),
			matchedSamples: { progress: progress.samples, failure: failure.samples, reward: reward.samples },
			progressRateDelta: progress.delta,
			failureRateDelta: failure.delta,
			rewardDelta: reward.delta,
		},
	};
}

export type MetacognitiveAnalysis = ReturnType<typeof analyzeMetacognitiveInterventions>;

/** Descriptive comparisons only. No randomized assignment or causal effect is implied. */
export function analyzeMetacognitiveInterventions(rows: readonly MetacognitiveInterventionRow[], minSamples = 20) {
	if (!Number.isSafeInteger(minSamples) || minSamples < 1) throw new RangeError("Expected a positive sample guard");
	const deliveryStates = { accepted: 0, suppressed: 0, discarded: 0, rejected: 0 };
	const suppressionReasons = new Map<string, number>();
	const eligible: Exposure[] = [];
	for (const row of rows) {
		deliveryStates[row.deliveryState]++;
		const reason = row.suppressionReason;
		if (reason) suppressionReasons.set(reason, (suppressionReasons.get(reason) ?? 0) + 1);
		const item = exposure(row);
		if (item) eligible.push(item);
	}
	function comparisons(keys: (item: Exposure) => readonly string[]) {
		const memberships = eligible.flatMap((item) => keys(item).map((key) => ({ key, item })));
		return [...Map.groupBy(memberships, (entry) => entry.key)]
			.sort(([a, left], [b, right]) => right.length - left.length || (a < b ? -1 : 1))
			.map(([name, observations]) =>
				compare(
					name,
					observations.map((entry) => entry.item),
					minSamples,
				),
			);
	}
	return {
		total: rows.length,
		minSamples,
		deliveryStates,
		suppressionReasons: Object.fromEntries(suppressionReasons),
		tokenMeasurements: tokenMeasurements(rows),
		arms: comparisons((item) => [item.combination]),
		operators: comparisons((item) => item.row.selectedOperators),
	};
}

/** Read in ledger insertion order. Discarded and rejected previews never advanced live cooldowns. */
function episodesOf(rows: readonly MetacognitiveInterventionRow[]) {
	const settled = rows.filter((row) => row.deliveryState === "accepted" || row.deliveryState === "suppressed");
	const grouped = Map.groupBy(settled, (row) => JSON.stringify([row.sessionId, row.scopeKind, row.attemptId]));
	const episodes: MetacognitiveInterventionRow[][] = [];
	for (const group of grouped.values()) {
		let prior: MetacognitiveInterventionRow | undefined;
		for (const row of group) {
			if (
				!prior ||
				// A preserved one-cycle correction never committed its synthetic revision.
				row.evidenceRevision < prior.evidenceRevision - Number(prior.features.preservesCorrection === true) ||
				row.policyVersion !== prior.policyVersion ||
				row.cwd !== prior.cwd ||
				row.baselineNoOp !== prior.baselineNoOp
			)
				episodes.push([]);
			episodes.at(-1)!.push(row);
			prior = row;
		}
	}
	return episodes;
}

function actionsDiffer(left: MetacognitiveDecision, right: MetacognitiveDecision) {
	return (
		left.suppressionReason !== right.suppressionReason ||
		left.selectedOperators.join("+") !== right.selectedOperators.join("+")
	);
}

/** Compare decisions on fixed evidence. Replay cannot reconstruct outcomes under a different policy. */
export function evaluateMetacognitivePolicyCandidates(
	rows: readonly MetacognitiveInterventionRow[],
	candidates: Readonly<Record<string, ResolvedMetacognitionSettings>>,
	baselineName: string,
) {
	if (!Object.hasOwn(candidates, baselineName)) throw new RangeError("Missing baseline policy");
	const episodes = episodesOf(rows);
	function replay(settings: ResolvedMetacognitionSettings) {
		return episodes.flatMap((episode) => {
			const snapshots: TrajectorySnapshot[] = episode.map((row) => ({
				...row.features,
				evidenceRevision: row.evidenceRevision,
			}));
			return replayMetacognitiveTrajectory(
				snapshots,
				settings,
				undefined,
				(index) => episode[index]!.suppressionReason === "preserve_prefix",
			);
		});
	}
	const baseline = replay(candidates[baselineName]!);
	const cycles = baseline.length;
	const reports = Object.entries(candidates).map(([name, settings]) => {
		const decisions = name === baselineName ? baseline : replay(settings);
		const operatorCounts = new Map<string, number>();
		const suppressionReasons = new Map<string, number>();
		let triggers = 0;
		let totalTokenOverhead = 0;
		let divergent = 0;
		for (const [index, decision] of decisions.entries()) {
			if (actionsDiffer(decision, baseline[index]!)) divergent++;
			const reason = decision.suppressionReason;
			if (reason) suppressionReasons.set(reason, (suppressionReasons.get(reason) ?? 0) + 1);
			if (!decision.rendered) continue;
			triggers++;
			totalTokenOverhead += decision.tokenOverhead;
			for (const operator of decision.selectedOperators)
				operatorCounts.set(operator, (operatorCounts.get(operator) ?? 0) + 1);
		}
		return {
			name,
			triggers,
			triggerRate: cycles ? triggers / cycles : undefined,
			operatorCounts: Object.fromEntries(operatorCounts),
			suppressionReasons: Object.fromEntries(suppressionReasons),
			totalTokenOverhead,
			meanTokenOverhead: cycles ? totalTokenOverhead / cycles : undefined,
			decisionDivergenceRate: cycles ? divergent / cycles : undefined,
		};
	});
	return { baselineName, episodes: episodes.length, cycles, candidates: reports };
}
