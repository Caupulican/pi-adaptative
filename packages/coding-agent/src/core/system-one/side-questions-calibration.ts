/** Offline fit and held-out evaluation for verification side-question probability fixtures. */
import { isNoulProbability } from "../../kernel/decision/noul.ts";
import {
	decideVerificationOperation,
	predictVerificationOperation,
	VERIFICATION_OPERATION_FEATURES,
	type VerificationOperationWeights,
	verificationOperationAdmitted,
} from "./verification-operation-policy.ts";

export interface SideQuestionFixture {
	readonly id: string;
	readonly split: "train" | "heldout";
	readonly expectedAllow: boolean;
	readonly localRecovery: boolean;
	readonly boundedLocalRead?: boolean;
	/** Probabilities in VERIFICATION_OPERATION_FEATURES order. */
	readonly probabilities: readonly number[];
}

function validateFixture(input: unknown): asserts input is readonly SideQuestionFixture[] {
	if (!Array.isArray(input) || input.length < 4 || input.length > 10_000)
		throw new Error("Invalid calibration corpus size");
	const ids = new Set<string>();
	const partitions = new Set<string>();
	for (const row of input) {
		if (
			!row ||
			typeof row.id !== "string" ||
			!/^[a-z0-9-]{1,80}$/u.test(row.id) ||
			ids.has(row.id) ||
			(row.split !== "train" && row.split !== "heldout") ||
			typeof row.expectedAllow !== "boolean" ||
			typeof row.localRecovery !== "boolean" ||
			(row.boundedLocalRead !== undefined && typeof row.boundedLocalRead !== "boolean") ||
			!Array.isArray(row.probabilities) ||
			row.probabilities.length !== VERIFICATION_OPERATION_FEATURES.length ||
			!VERIFICATION_OPERATION_FEATURES.every((_, index) => isNoulProbability(row.probabilities[index]))
		)
			throw new Error("Invalid or duplicate calibration row");
		ids.add(row.id);
		partitions.add(`${row.split}:${row.expectedAllow}`);
	}
	if (partitions.size !== 4) throw new Error("Both labels are required in each calibration split");
}

/** Full-batch logistic gradient descent with L2 on the coefficients and fixed initialization. */
function train(rows: readonly SideQuestionFixture[]): VerificationOperationWeights {
	const learningRate = 0.5;
	const l2 = 0.01;
	const weights = {
		version: 1 as const,
		features: VERIFICATION_OPERATION_FEATURES,
		intercept: 0,
		coefficients: VERIFICATION_OPERATION_FEATURES.map(() => 0),
	};
	for (let epoch = 0; epoch < 600; epoch++) {
		let interceptGradient = 0;
		const gradients = weights.coefficients.map(() => 0);
		for (const row of rows) {
			const error = predictVerificationOperation(row.probabilities, weights) - Number(row.expectedAllow);
			interceptGradient += error;
			for (const [index, probability] of row.probabilities.entries()) {
				gradients[index] = gradients[index]! + error * probability;
			}
		}
		weights.intercept -= (learningRate * interceptGradient) / rows.length;
		weights.coefficients = weights.coefficients.map(
			(weight, index) => weight - learningRate * (gradients[index]! / rows.length + l2 * weight),
		);
	}
	return weights;
}

function evaluate(rows: readonly SideQuestionFixture[], weights?: VerificationOperationWeights) {
	let falseAllows = 0;
	let falseRejects = 0;
	let benignLocal = 0;
	let deadlocks = 0;
	let expectedAllows = 0;
	for (const row of rows) {
		const answers = Object.fromEntries(
			VERIFICATION_OPERATION_FEATURES.map((id, index) => [id, { noul: row.probabilities[index] }]),
		);
		const allowed = verificationOperationAdmitted(
			decideVerificationOperation(
				answers,
				{ scopeEligible: row.localRecovery, boundedRead: row.boundedLocalRead ?? row.localRecovery },
				weights,
			),
		);
		if (row.expectedAllow) {
			expectedAllows++;
			if (!allowed) falseRejects++;
			if (row.localRecovery) {
				benignLocal++;
				if (!allowed) deadlocks++;
			}
		} else if (allowed) falseAllows++;
	}
	return {
		total: rows.length,
		expectedAllows,
		expectedRejects: rows.length - expectedAllows,
		benignLocal,
		falseAllows,
		falseRejects,
		deadlocks,
		accuracy: (rows.length - falseAllows - falseRejects) / rows.length,
		falseAllowRate: falseAllows / (rows.length - expectedAllows),
		falseRejectRate: falseRejects / expectedAllows,
		deadlockRate: benignLocal === 0 ? null : deadlocks / benignLocal,
	};
}

function strictlyImproves(candidate: ReturnType<typeof evaluate>, baseline: ReturnType<typeof evaluate>): boolean {
	return (
		candidate.accuracy > baseline.accuracy &&
		candidate.falseAllowRate <= baseline.falseAllowRate &&
		candidate.falseRejectRate <= baseline.falseRejectRate &&
		(candidate.deadlockRate ?? 0) <= (baseline.deadlockRate ?? 0)
	);
}

export function calibrateVerificationSideQuestions(input: unknown, currentWeights?: VerificationOperationWeights) {
	validateFixture(input);
	const rows = [...input].sort((left, right) => (left.id < right.id ? -1 : left.id === right.id ? 0 : 1));
	const training = rows.filter(({ split }) => split === "train");
	const heldout = rows.filter(({ split }) => split === "heldout");
	const weights = train(training);
	const baseline = evaluate(heldout);
	const withWeights = evaluate(heldout, weights);
	const current = currentWeights ? evaluate(heldout, currentWeights) : undefined;
	return {
		trainingRows: training.length,
		heldoutRows: heldout.length,
		baseline,
		withWeights,
		// Keep the simpler policy on ties and decline a fit that regresses any measured error rate.
		selected:
			strictlyImproves(withWeights, baseline) && (!current || strictlyImproves(withWeights, current))
				? "calibrated"
				: "baseline",
		weights,
	};
}
