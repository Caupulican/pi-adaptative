import { expect, it } from "vitest";
import {
	hostMetacognitionSettings,
	resolveMetacognitionSettings,
} from "../src/core/settings/metacognition-settings.ts";
import {
	acceptMetacognitiveDecision,
	computeTrajectoryReward,
	evaluateMetacognitiveSteering,
	METACOGNITIVE_OPERATORS,
	RollingTrajectoryWindow,
	replayMetacognitiveTrajectory,
	type TrajectorySnapshot,
} from "../src/core/steering/metacognitive-steering.ts";
import { estimateStringTokens } from "../src/kernel/compaction/token-budget.ts";

const defaults = resolveMetacognitionSettings();

it("resolves the deterministic policy without enabling online learning", () => {
	expect(defaults).toEqual({
		enabled: true,
		deterministic: true,
		baselineNoOp: false,
		steering: {
			maxOperators: 3,
			tokenBudget: 60,
			cooldownIterations: 3,
			rollingWindow: 6,
			minimumScore: 70,
			suppressWhenProgressing: true,
			resolveConflicts: true,
		},
		detection: {
			consecutiveFailures: 3,
			repeatedAttempts: 2,
			strategyReversals: 2,
			stagnationIterations: 3,
			complexityGrowth: 0.25,
			lowInformationGain: 0.1,
		},
		learning: { enabled: false, recordInterventions: true, recordOutcomes: true, baselineComparison: true },
	});
});

it("bounds thresholds and budgets while preserving explicit opt-outs", () => {
	const settings = resolveMetacognitionSettings({
		metacognition: {
			enabled: false,
			steering: { maxOperators: 12, tokenBudget: 99, cooldownIterations: -1, rollingWindow: 0, minimumScore: 82.5 },
			detection: { repeatedAttempts: Number.NaN, complexityGrowth: 3, lowInformationGain: -1 },
			learning: { enabled: true, recordOutcomes: false },
		},
	});
	expect(settings).toMatchObject({
		enabled: false,
		steering: { maxOperators: 3, tokenBudget: 60, cooldownIterations: 0, rollingWindow: 1, minimumScore: 82 },
		detection: { repeatedAttempts: 2, complexityGrowth: 1, lowInformationGain: 0 },
		learning: { enabled: false, recordInterventions: true, recordOutcomes: false },
	});
});

it("forgets old failures and counts only observed validation results in the rolling window", () => {
	const window = new RollingTrajectoryWindow(2);
	expect(window.snapshot()).toBeUndefined();
	window.observe({ evidenceRevision: 1, failure: true, validationAttempts: 2, validationFailures: 1 });
	expect(
		window.observe({ evidenceRevision: 2, failure: true, validationAttempts: 1, validationFailures: 1 }),
	).toMatchObject({
		consecutiveFailures: 2,
		validationAttempts: 3,
		validationFailures: 2,
	});
	const prior = window.snapshot();
	expect(window.observe({ evidenceRevision: 2, validationFailures: 9 })).toEqual(prior);
	expect(window.observe({ evidenceRevision: 1, failure: false })).toEqual(prior);
	expect(window.observe({ evidenceRevision: 3, failure: false })).toMatchObject({
		consecutiveFailures: 0,
		validationAttempts: 1,
		validationFailures: 1,
	});
	expect(window.observe({ evidenceRevision: 4 }).validationFailures).toBeUndefined();
});

it("keeps absent ratios and unknown acceptance distinct from measured shortfalls", () => {
	const window = new RollingTrajectoryWindow(6);
	for (let evidenceRevision = 1; evidenceRevision <= 6; evidenceRevision++) {
		window.observe({ evidenceRevision });
	}
	const snapshot = window.snapshot()!;
	expect(snapshot.evidenceCoverage).toBeUndefined();
	expect(snapshot.budgetRemaining).toBeUndefined();
	expect(snapshot.informationGain).toBeUndefined();
	expect(evaluateMetacognitiveSteering({ ...snapshot, completionRequested: true })).toMatchObject({
		selectedOperators: [],
		tokenOverhead: 0,
	});
	expect(
		window.observe({
			evidenceRevision: 7,
			explorationRatio: 5,
			informationGain: -1,
			evidenceCoverage: Number.NaN,
		}),
	).toMatchObject({ explorationRatio: 1, informationGain: 0 });
	expect(window.snapshot()?.evidenceCoverage).toBeUndefined();
});

const regression = { evidenceRevision: 1, regressionDetected: true };
const repeated = { evidenceRevision: 1, repeatedAttempts: 2 };

it("suppresses healthy progress even on a depleted budget, while respecting explicit adverse evidence", () => {
	const healthy = { evidenceRevision: 1, progressing: true, budgetRemaining: 0.01 };
	expect(evaluateMetacognitiveSteering(healthy)).toMatchObject({
		selectedOperators: [],
		suppressionReason: "progressing",
		tokenOverhead: 0,
	});
	expect(evaluateMetacognitiveSteering({ ...healthy, ...regression }).selectedOperators[0]).toBe("PRESERVE");
	const disabled = resolveMetacognitionSettings({ metacognition: { enabled: false } });
	expect(evaluateMetacognitiveSteering(regression, {}, disabled).rendered).toBeUndefined();
});

// Isolate the policy from the tokenizer when comparing rankings and conflicts.
function selected(features: Omit<TrajectorySnapshot, "evidenceRevision">) {
	return evaluateMetacognitiveSteering({ evidenceRevision: 1, ...features }, {}, defaults, () => 1).selectedOperators;
}

it("selects interventions only when the evidence crosses the detection thresholds", () => {
	expect(selected({ consecutiveFailures: 2 })).toEqual(["FALSIFY", "CAUSAL"]);
	expect(selected({ failedReviewRounds: 2 })).toEqual(["FALSIFY", "CAUSAL"]);
	expect(selected({ failedReviewRounds: 1, consecutiveFailures: 1 })).toEqual([]);
	expect(selected({ consecutiveFailures: 3, repeatedAttempts: 2 })).toEqual(["ESCAPE", "REMODEL", "DIVERSIFY"]);
	expect(selected({ validationAttempts: 2, validationFailures: 2 })).toEqual(["REPRODUCE"]);
	expect(selected({ assumptionInvalidated: true })).toEqual(["REMODEL", "FALSIFY", "CALIBRATE"]);
	expect(selected({ unrelatedChanges: 1, complexityDelta: 0.3 })).toEqual(["REFOCUS", "LOCALIZE", "SIMPLIFY"]);
	expect(selected({ unverifiedChanges: 3 })).toEqual(["VERIFY"]);
	expect(selected({ completionRequested: true, acceptanceVerified: true })).toEqual([]);
	expect(selected({ unchangedProgress: 3 })).toEqual(["GLOBALIZE", "EXPLORE"]);
	expect(selected({ iterations: 5, evidenceCoverage: 0.2, informationGain: 0.05 })).toEqual(["CALIBRATE", "REFLECT"]);
	expect(selected({ iterations: 5, explorationRatio: 0.8 })).toEqual(["EXPLOIT", "STOP"]);
	expect(
		selected({
			iterations: 5,
			evidenceCoverage: 0.3,
			informationGain: 0.1,
			explorationRatio: 0.75,
			complexityDelta: 0.25,
		}),
	).toEqual([]);
});

it("resolves conflicts in both directions and breaks tied scores in canonical operator order", () => {
	expect(selected({ consecutiveFailures: 3, strategyReversals: 2 })).toEqual(["DAMP", "DIVERSIFY", "FALSIFY"]);
	expect(selected({ unrelatedChanges: 1, unchangedProgress: 3 })).toEqual(["REFOCUS", "LOCALIZE"]);
	expect(selected({ consecutiveFailures: 3, budgetRemaining: 0.05 })).toEqual(["ESCAPE", "DIVERSIFY", "FALSIFY"]);
	const tied = evaluateMetacognitiveSteering({ ...regression, contradictoryEvidence: true }, {}, defaults, () => 1);
	expect(tied.rankedScores.filter(({ score }) => score === 95)).toEqual([
		{ operator: "FALSIFY", score: 95 },
		{ operator: "REPRODUCE", score: 95 },
	]);
	expect(tied.selectedOperators).toEqual(["PRESERVE", "REMODEL", "FALSIFY"]);
});

it("respects configurable detection, score and count thresholds", () => {
	const config = resolveMetacognitionSettings({
		metacognition: { detection: { repeatedAttempts: 3 }, steering: { minimumScore: 85, maxOperators: 1 } },
	});
	expect(evaluateMetacognitiveSteering(repeated, {}, config).rendered).toBeUndefined();
	expect(evaluateMetacognitiveSteering({ ...repeated, repeatedAttempts: 3 }, {}, config).selectedOperators).toEqual([
		"REMODEL",
	]);
	expect(
		evaluateMetacognitiveSteering({ evidenceRevision: 1, complexityDelta: 0.4 }, {}, config).suppressionReason,
	).toBe("below_minimum");
	expect(evaluateMetacognitiveSteering(regression, {}, config).selectedOperators).toEqual(["PRESERVE"]);
});

function framed(rendered: string | undefined) {
	return `,${JSON.stringify({ role: "user", content: [{ type: "text", text: rendered }] })}`;
}

it("measures the framed request, dropping the lowest priority operator first and abstaining if none fit", () => {
	const frames: string[] = [];
	const measured = evaluateMetacognitiveSteering(regression, {}, defaults, (wire) => {
		frames.push(wire);
		return wire.includes(METACOGNITIVE_OPERATORS.CAUSAL) ? 61 : 60;
	});
	expect(measured).toMatchObject({
		selectedOperators: ["PRESERVE", "REPRODUCE"],
		tokenMeasurement: "actual",
		tokenOverhead: 60,
	});
	expect(frames).toContain(framed(measured.rendered));
	expect(measured.rendered).not.toContain(METACOGNITIVE_OPERATORS.CAUSAL);
	const denied = evaluateMetacognitiveSteering(regression, {}, defaults, () => 61);
	expect(denied).toMatchObject({ selectedOperators: [], suppressionReason: "token_budget", tokenOverhead: 0 });
	expect(denied.rendered).toBeUndefined();
	const broken = evaluateMetacognitiveSteering(regression, {}, defaults, () => {
		throw new Error("Tokenizer unavailable");
	});
	expect(broken).toMatchObject({ suppressionReason: "token_measurement_failed", tokenOverhead: 0 });
});

it("accounts for the same envelope in the estimated budget and honors lower configured caps", () => {
	const estimated = evaluateMetacognitiveSteering(regression);
	expect(estimated.rendered).toContain(METACOGNITIVE_OPERATORS.PRESERVE);
	expect(estimated.tokenMeasurement).toBe("estimated");
	expect(estimated.tokenOverhead).toBeLessThanOrEqual(60);
	expect(estimated.tokenOverhead).toBe(estimateStringTokens(framed(estimated.rendered)));
	const tiny = resolveMetacognitionSettings({ metacognition: { steering: { tokenBudget: 1 } } });
	expect(evaluateMetacognitiveSteering(regression, {}, tiny).rendered).toBeUndefined();
});

it("advances a per-operator cooldown for exactly three accepted cycles and leaves previews pure", () => {
	const first = evaluateMetacognitiveSteering(repeated);
	expect(first.selectedOperators).toEqual(["REMODEL", "REFLECT"]);
	let state = acceptMetacognitiveDecision({}, repeated, first);
	expect(
		evaluateMetacognitiveSteering({ evidenceRevision: 2, complexityDelta: 0.3 }, state).selectedOperators,
	).toEqual(["SIMPLIFY"]);
	for (let evidenceRevision = 2; evidenceRevision <= 4; evidenceRevision++) {
		const snapshot = { ...repeated, evidenceRevision };
		const preview = evaluateMetacognitiveSteering(snapshot, state);
		expect(preview.suppressionReason).toBe("cooldown");
		expect(evaluateMetacognitiveSteering(snapshot, state)).toEqual(preview);
		state = acceptMetacognitiveDecision(state, snapshot, preview);
	}
	expect(evaluateMetacognitiveSteering({ ...repeated, evidenceRevision: 5 }, state).selectedOperators).toEqual(
		first.selectedOperators,
	);
});

it.each([
	{ snapshot: regression, operator: "PRESERVE", score: 100 },
	{
		snapshot: { evidenceRevision: 1, completionRequested: true, acceptanceVerified: false },
		operator: "VERIFY",
		score: 110,
	},
])("requires new evidence even when $operator bypasses cooldown", ({ snapshot, operator, score }) => {
	const first = evaluateMetacognitiveSteering(snapshot);
	expect(first.rankedScores[0]).toEqual({ operator, score });
	const accepted = acceptMetacognitiveDecision({}, snapshot, first);
	expect(evaluateMetacognitiveSteering(snapshot, accepted)).toMatchObject({
		suppressionReason: "unchanged_evidence",
		selectedOperators: [],
	});
	expect(evaluateMetacognitiveSteering({ ...snapshot, evidenceRevision: 2 }, accepted).selectedOperators[0]).toBe(
		operator,
	);
});

it("replays accepted snapshots deterministically with a matching, silent NO_OP baseline", () => {
	const inputs = [repeated, repeated, { ...repeated, evidenceRevision: 2 }, { ...regression, evidenceRevision: 3 }];
	const live = replayMetacognitiveTrajectory(inputs, defaults);
	expect(live).toEqual(replayMetacognitiveTrajectory(inputs, defaults));
	expect(live.map((decision) => decision.suppressionReason)).toEqual([
		undefined,
		"unchanged_evidence",
		"cooldown",
		undefined,
	]);
	const baseline = replayMetacognitiveTrajectory(
		inputs,
		resolveMetacognitionSettings({ metacognition: { baselineNoOp: true } }),
	);
	for (const [index, decision] of baseline.entries()) {
		expect(decision).toMatchObject({
			rankedScores: live[index]!.rankedScores,
			selectedOperators: live[index]!.selectedOperators,
			suppressionReason: live[index]!.suppressionReason ?? "baseline_no_op",
			tokenOverhead: 0,
		});
		expect(decision.rendered).toBeUndefined();
	}
});

it("weights measured progress, regressions, costs and scope violations separately", () => {
	const outcome = {
		correctness: 1,
		verifiedProgress: 0.9,
		validationCoverage: 0.8,
		regressions: 0.7,
		tokenConsumption: 0.6,
		incidentalComplexity: 0.5,
		scopeViolations: 0.4,
	};
	expect(computeTrajectoryReward(outcome)).toBeCloseTo(0.35 + 0.18 + 0.12 - 0.21 - 0.03 - 0.05 - 0.08);
	expect(() => computeTrajectoryReward({ ...outcome, correctness: Number.NaN })).toThrow(RangeError);
});

it("preserves consecutiveFailures across intermediate snapshots with failure undefined", () => {
	const window = new RollingTrajectoryWindow(6);
	window.observe({ evidenceRevision: 1, failure: true });
	window.observe({ evidenceRevision: 2, failure: true });
	const afterIntermediate = window.observe({ evidenceRevision: 3, contradictoryEvidence: true });
	expect(afterIntermediate.consecutiveFailures).toBe(2);
	const afterThirdFailure = window.observe({ evidenceRevision: 4, failure: true });
	expect(afterThirdFailure.consecutiveFailures).toBe(3);
	const afterSuccess = window.observe({ evidenceRevision: 5, failure: false });
	expect(afterSuccess.consecutiveFailures).toBe(0);
});

it("reads metacognition settings exclusively from host-owned global and directoryProfile layers", () => {
	const resolved = hostMetacognitionSettings({
		getGlobalSettings: () => ({
			metacognition: { enabled: true, steering: { tokenBudget: 50, cooldownIterations: 4 } },
		}),
		getDirectoryResourceProfileSettings: () => ({
			metacognition: { baselineNoOp: true, steering: { tokenBudget: 40 } },
		}),
	});
	expect(resolved).toEqual({
		metacognition: {
			enabled: true,
			baselineNoOp: true,
			steering: { tokenBudget: 40, cooldownIterations: 4 },
		},
	});
});
