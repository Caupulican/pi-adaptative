import { expect, it } from "vitest";
import {
	analyzeMetacognitiveInterventions,
	evaluateMetacognitivePolicyCandidates,
	type MetacognitiveInterventionRow,
} from "../src/core/steering/metacognitive-calibration.ts";
import { DEFAULT_METACOGNITION_SETTINGS as defaults } from "../src/core/steering/metacognitive-steering.ts";

function row(requestId: string, fields: Partial<MetacognitiveInterventionRow> = {}): MetacognitiveInterventionRow {
	return {
		sessionId: "s",
		scopeKind: "root",
		attemptId: "a",
		cwd: ".",
		decidedAt: 100,
		requestId,
		evidenceRevision: 1,
		policyVersion: "1",
		baselineNoOp: false,
		features: { unverifiedChanges: 3 },
		rankedScores: [{ operator: "VERIFY", score: 90 }],
		selectedOperators: ["VERIFY"],
		deliveryState: "accepted",
		tokenMeasurement: "calibrated",
		tokenOverhead: 30,
		...fields,
	};
}

const baseline = {
	baselineNoOp: true,
	deliveryState: "suppressed",
	suppressionReason: "baseline_no_op",
	tokenOverhead: 0,
} as const;

it("matches only the eligible silent combination and keeps intervention reward coverage explicit", () => {
	const operators = Object.freeze(["REPRODUCE", "FALSIFY"]);
	const observations = [
		row("a", {
			selectedOperators: operators,
			outcome: {
				progressing: true,
				failure: false,
				validationFailed: false,
				unverifiedChanges: 0,
				regressionDetected: false,
			},
		}),
		row("b", {
			...baseline,
			selectedOperators: ["FALSIFY", "REPRODUCE"],
			tokenMeasurement: "estimated",
			outcome: {
				progressing: false,
				failure: false,
				validationFailed: false,
				unverifiedChanges: 0,
				regressionDetected: false,
			},
		}),
		...["progressing", "unchanged_evidence", "preserve_prefix", "cooldown"].map((reason) =>
			row(reason, {
				...baseline,
				suppressionReason: reason,
				selectedOperators: operators,
				outcome: { progressing: true },
			}),
		),
		row("discard", { ...baseline, deliveryState: "discarded", selectedOperators: operators }),
		row("reject", { deliveryState: "rejected", selectedOperators: operators, tokenMeasurement: "actual" }),
	];
	const summary = analyzeMetacognitiveInterventions(observations, 1);
	expect(summary).toMatchObject({
		total: 8,
		deliveryStates: { accepted: 1, suppressed: 5, discarded: 1, rejected: 1 },
		suppressionReasons: { progressing: 1, cooldown: 1, preserve_prefix: 1, unchanged_evidence: 1 },
		tokenMeasurements: { estimated: 1, calibrated: 6, actual: 1 },
	});
	expect(summary.arms).toHaveLength(1);
	expect(summary.arms[0]).toMatchObject({
		arm: "FALSIFY+REPRODUCE",
		active: {
			exposures: 1,
			outcomesObserved: 1,
			progressRate: 1,
			failureRate: 0,
			validationPassRate: 1,
			regressionRate: 0,
			meanTokenOverhead: 30,
			tokenMeasurements: { calibrated: 1, estimated: 0, actual: 0 },
		},
		baseline: { exposures: 1, meanTokenOverhead: 0, progressRate: 0 },
		comparison: { status: "comparable", progressRateDelta: 1, failureRateDelta: 0 },
	});
	expect(summary.arms[0]!.active.reward.coverage).toEqual({
		verifiedProgress: 1,
		tokenConsumption: 1,
		regressions: 1,
	});
	expect(summary.arms[0]!.comparison.rewardDelta).toBeCloseTo(0.2 - 0.05 / 2);
	expect(summary.operators.map(({ arm }) => arm)).toEqual(["FALSIFY", "REPRODUCE"]);
});

it("guards each delta by matched measurements on both sides, even with abundant healthy controls", () => {
	const observations = Array.from({ length: 20 }, (_, index) =>
		row(String(index), { outcome: { progressing: true, failure: false } }),
	);
	const controls = observations.map(({ requestId }, index) =>
		row(`control-${requestId}`, { ...baseline, outcome: index === 0 ? undefined : { progressing: false } }),
	);
	const insufficient = analyzeMetacognitiveInterventions([...observations, ...controls]).arms[0]!;
	expect(insufficient.baseline.exposures).toBe(20);
	expect(insufficient.baseline.outcomesObserved).toBe(19);
	expect(insufficient.baseline.reward.mean).toBeUndefined();
	expect(insufficient.active.validationPassRate).toBeUndefined();
	expect(insufficient.comparison).toMatchObject({ status: "insufficient_samples", matchedSamples: { progress: 19 } });
	expect(insufficient.comparison.progressRateDelta).toBeUndefined();
	const enough = analyzeMetacognitiveInterventions([
		...observations,
		...controls,
		row("last", { ...baseline, outcome: { progressing: false } }),
	]).arms[0]!;
	expect(enough.comparison.progressRateDelta).toBe(1);
	expect(enough.comparison.failureRateDelta).toBeUndefined();
	expect(enough.comparison.rewardDelta).toBeUndefined();
	expect(() => analyzeMetacognitiveInterventions([], 0)).toThrow(RangeError);
});

it("never pools unmatched co-operators, policy versions, lanes or reward dimensions into deltas", () => {
	const outcome = { progressing: true, regressionDetected: true };
	const rows = [
		row("a", { outcome }),
		row("b", { ...baseline, outcome, selectedOperators: ["VERIFY", "REPRODUCE"] }),
		row("c", { ...baseline, outcome, scopeKind: "worker" }),
		row("d", { ...baseline, outcome, policyVersion: "2" }),
	];
	const report = analyzeMetacognitiveInterventions(rows, 1);
	const verify = report.operators.find(({ arm }) => arm === "VERIFY")!;
	expect(verify.baseline.exposures).toBe(3);
	expect(verify.comparison).toMatchObject({
		status: "insufficient_samples",
		matchedSamples: { progress: 0, reward: 0, failure: 0 },
	});
	const partial = analyzeMetacognitiveInterventions(
		[
			...rows,
			row("e", { ...baseline, outcome: { progressing: false, validationFailed: false, unverifiedChanges: 0 } }),
		],
		1,
	).arms[0]!;
	expect(partial.comparison.progressRateDelta).toBe(1);
	expect(partial.comparison.rewardDelta).toBeUndefined();
});

it("replays retained cycles independently by episode, respecting calibrated costs and preserved prefixes", () => {
	const rows = Object.freeze([
		row("a"),
		row("preview", { deliveryState: "discarded" }),
		row("b", { deliveryState: "suppressed", suppressionReason: "cooldown", evidenceRevision: 2 }),
		row("worker", { scopeKind: "worker" }),
		row("failed", { deliveryState: "rejected" }),
		row("carry", { deliveryState: "suppressed", suppressionReason: "preserve_prefix", evidenceRevision: 3 }),
		row("expensive", {
			attemptId: "b",
			features: { unverifiedChanges: 3, charsPerToken: 2.2 },
			deliveryState: "suppressed",
			suppressionReason: "token_budget",
		}),
	]);
	const candidates = {
		defaults,
		eager: { ...defaults, steering: { ...defaults.steering, cooldownIterations: 0 } },
		silent: { ...defaults, baselineNoOp: true },
	};
	const report = evaluateMetacognitivePolicyCandidates(rows, candidates, "defaults");
	expect(report).toEqual(evaluateMetacognitivePolicyCandidates(rows, candidates, "defaults"));
	expect(report).toMatchObject({
		episodes: 3,
		cycles: 5,
		candidates: [
			{
				name: "defaults",
				triggerRate: 2 / 5,
				operatorCounts: { VERIFY: 2 },
				suppressionReasons: { cooldown: 1, preserve_prefix: 1, token_budget: 1 },
				decisionDivergenceRate: 0,
			},
			{ name: "eager", triggerRate: 3 / 5, decisionDivergenceRate: 1 / 5 },
			{ name: "silent", triggers: 0, totalTokenOverhead: 0, suppressionReasons: { baseline_no_op: 2 } },
		],
	});
	const current = report.candidates[0]!;
	expect(current.totalTokenOverhead).toBeGreaterThan(0);
	expect(current.meanTokenOverhead).toBe(current.totalTokenOverhead / report.cycles);
	expect(() => evaluateMetacognitivePolicyCandidates(rows, candidates, "unknown")).toThrow(RangeError);
});

it("keeps the same cooldown history when a preserved correction's synthetic revision disappears", () => {
	const report = evaluateMetacognitivePolicyCandidates(
		[
			row("a"),
			row("carry", {
				deliveryState: "suppressed",
				suppressionReason: "preserve_prefix",
				evidenceRevision: 2,
				features: { contradictoryEvidence: true, preservesCorrection: true },
			}),
			row("same", { deliveryState: "suppressed", suppressionReason: "unchanged_evidence" }),
			row("later", { deliveryState: "suppressed", suppressionReason: "cooldown", evidenceRevision: 2 }),
		],
		{ defaults },
		"defaults",
	);
	expect(report.episodes).toBe(1);
	expect(report.candidates[0]).toMatchObject({
		triggers: 1,
		suppressionReasons: { preserve_prefix: 1, unchanged_evidence: 1, cooldown: 1 },
	});
});

it("matches passing active outcomes against failing baseline outcomes on verifiedProgress and guards non-finite inputs", () => {
	const summary = analyzeMetacognitiveInterventions(
		[
			row("pass", { outcome: { progressing: true, validationFailed: false, unverifiedChanges: 0 } }),
			row("fail", { ...baseline, outcome: { progressing: false, validationFailed: true } }),
		],
		1,
	);
	expect(summary.arms[0]?.comparison).toMatchObject({
		status: "comparable",
		matchedSamples: { reward: 1 },
	});
	expect(summary.arms[0]!.comparison.rewardDelta).toBeCloseTo(0.2 - 0.05 / 2);

	const bad = analyzeMetacognitiveInterventions(
		[
			row("bad", {
				tokenOverhead: Number.POSITIVE_INFINITY,
				outcome: { complexityDelta: Number.NaN, unrelatedChanges: Number.NaN },
			}),
		],
		1,
	);
	expect(bad.arms[0]?.active.meanTokenOverhead).toBeUndefined();
	expect(bad.arms[0]?.active.reward.mean).toBeUndefined();
	expect(bad.arms[0]?.active.reward.coverage).toEqual({});
});
