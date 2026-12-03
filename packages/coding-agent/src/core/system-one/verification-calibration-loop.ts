/** Grounds verification observations and manages the offline calibration lifecycle. */
import { createHash } from "node:crypto";
import { isSqliteBusy } from "../context/sqlite-database.ts";
import { isNoulProbability } from "../decision/noul.ts";
import { calibrateVerificationSideQuestions, type SideQuestionFixture } from "./evals/side-questions-calibration.ts";
import type {
	VerificationLocalEffects,
	VerificationOperationDecision,
	VerificationOperationWeights,
} from "./verification-operation-policy.ts";
import { verificationOperationAdmitted } from "./verification-operation-policy.ts";

export type VerificationLabel =
	| "host_verified_resolution"
	| "host_verified_hold"
	| "host_deterministic_hold"
	| "host_verified_resolution_rejected";
export interface VerificationObservation {
	sessionId: string;
	candidateId: string;
	tool: string;
	local: VerificationLocalEffects;
	probabilities: readonly (number | undefined)[];
	decision: VerificationOperationDecision;
	baselineAdmitted: boolean;
	calibrationId?: string;
}
/** Independent facts about a host refusal. The candidate is the finding that required the hold. */
export type DeterministicVerificationHold = Pick<VerificationObservation, "sessionId" | "candidateId" | "tool">;
export interface GroundedVerificationObservation {
	id: string;
	local: VerificationLocalEffects;
	probabilities: readonly number[];
	decision: VerificationOperationDecision | "deterministic_hold";
	baselineAdmitted: boolean;
	expectedAllow: boolean;
	labeledAt?: number;
	calibrationId?: string;
}
export interface VerificationCalibration {
	id: string;
	weights: VerificationOperationWeights;
	trainingRows: number;
	heldoutRows: number;
	accuracy: number;
	falseAllowRate: number;
	falseRejectRate: number;
	deadlockRate: number | null;
	createdAt: number;
	rolledBack?: boolean;
}

export interface VerificationCalibrationRepository {
	recordObservation(observation: VerificationObservation): string;
	recordDeterministicHold(hold: DeterministicVerificationHold): void;
	attachReceipt(observationId: string, receiptId: string): void;
	labelObservationById(observationId: string, label: VerificationLabel): boolean;
	labelObservationsByReceipts(sessionId: string, receiptIds: readonly string[], label: VerificationLabel): number;
	listGroundedObservations(): GroundedVerificationObservation[];
	getActiveCalibration(): VerificationCalibration | undefined;
	listCalibrations(): VerificationCalibration[];
	promoteCalibration(calibration: VerificationCalibration, expectedActiveId: string | undefined): boolean;
	rollbackCalibration(id: string, reason: VerificationRollbackReason): boolean;
}

export interface VerificationCalibrationPort {
	getActiveCalibration(): VerificationCalibration | undefined;
	recordObservation(observation: VerificationObservation): string | undefined;
	recordDeterministicHold(hold: DeterministicVerificationHold): void;
	attachReceipt(observationId: string, receiptId: string): void;
	groundReceipts(sessionId: string, ids: readonly string[], accepted: boolean): void;
}

export type VerificationRollbackReason = "calibration_only_false_allow" | "post_promotion_regression";

export function verificationObservationSplit(id: string): SideQuestionFixture["split"] {
	const bucket = createHash("sha256").update(id).digest().readUInt32BE(0) % 10;
	return bucket < 7 ? "train" : "heldout";
}

function rollbackReason(
	rows: readonly GroundedVerificationObservation[],
	active: VerificationCalibration,
): VerificationRollbackReason | undefined {
	const eligible = rows.flatMap(({ decision, ...row }) =>
		row.calibrationId === active.id && decision !== "deterministic_hold" ? [{ ...row, decision }] : [],
	);
	const falseAllows = eligible.filter((row) => !row.expectedAllow && verificationOperationAdmitted(row.decision));
	if (falseAllows.some((row) => !row.baselineAdmitted)) return "calibration_only_false_allow";
	if (eligible.length < 3) return undefined;
	const expectedRejects = eligible.filter((row) => !row.expectedAllow).length;
	const actualErrors = eligible.filter(
		(row) => verificationOperationAdmitted(row.decision) !== row.expectedAllow,
	).length;
	const baselineErrors = eligible.filter((row) => row.baselineAdmitted !== row.expectedAllow).length;
	const actualDeadlocks = eligible.filter(
		(row) => row.local.scopeEligible && row.expectedAllow && !verificationOperationAdmitted(row.decision),
	).length;
	const baselineDeadlocks = eligible.filter(
		(row) => row.local.scopeEligible && row.expectedAllow && !row.baselineAdmitted,
	).length;
	if (
		(expectedRejects > 0 && falseAllows.length / expectedRejects > active.falseAllowRate) ||
		actualErrors > baselineErrors ||
		actualDeadlocks > baselineDeadlocks
	)
		return "post_promotion_regression";
}

function similarWeights(left: VerificationOperationWeights, right: VerificationOperationWeights): boolean {
	return (
		Math.abs(left.intercept - right.intercept) < 0.05 &&
		left.coefficients.every((value, index) => Math.abs(value - right.coefficients[index]!) < 0.05)
	);
}

const CALIBRATION_COOLDOWN_MS = 60 * 60 * 1000;
const MIN_NEW_CALIBRATION_SAMPLES = 8;
const lastFitByRepository = new WeakMap<VerificationCalibrationRepository, { at: number; ids: Set<string> }>();

/** Only host-grounded rows enter this fit. Explicit offline fixture fitting is a separate entry point. */
export function refreshVerificationCalibration(
	repository: VerificationCalibrationRepository,
	promote: boolean,
	now = Date.now(),
) {
	const observations = repository.listGroundedObservations();
	const active = repository.getActiveCalibration();
	const reason = active && rollbackReason(observations, active);
	if (active && reason) {
		return {
			status: promote && repository.rollbackCalibration(active.id, reason) ? "rolled_back" : "rollback_needed",
		};
	}
	const scored = observations.filter(
		({ probabilities }) => probabilities.length === 4 && probabilities.every(isNoulProbability),
	);
	const rows = scored.map(
		(observation): SideQuestionFixture => ({
			id: observation.id,
			split: verificationObservationSplit(observation.id),
			expectedAllow: observation.expectedAllow,
			localRecovery: observation.local.scopeEligible,
			boundedLocalRead: observation.local.boundedRead,
			probabilities: observation.probabilities,
		}),
	);
	// shortcut: keep the baseline on sparse receipt history, fit once both labels cover both partitions and the minimum is met.
	if (rows.length < 12 || new Set(rows.map(({ split, expectedAllow }) => `${split}:${expectedAllow}`)).size < 4)
		return { status: "insufficient_grounded_data", rows: rows.length };
	const history = promote ? repository.listCalibrations() : [];
	if (promote) {
		const lastFit = lastFitByRepository.get(repository);
		const lastPromotion = history[0] ?? active;
		const lastAt = Math.max(lastFit?.at ?? 0, lastPromotion?.createdAt ?? 0);
		if (lastAt && now - lastAt < CALIBRATION_COOLDOWN_MS) return { status: "calibration_cooldown" };
		const newRows = lastFit
			? rows.filter(({ id }) => !lastFit.ids.has(id)).length
			: lastPromotion
				? scored.filter(({ labeledAt }) => labeledAt !== undefined && labeledAt > lastPromotion.createdAt).length
				: rows.length;
		if (newRows < MIN_NEW_CALIBRATION_SAMPLES) return { status: "insufficient_new_samples", rows: newRows };
		lastFitByRepository.set(repository, { at: now, ids: new Set(rows.map(({ id }) => id)) });
	}

	const fit = calibrateVerificationSideQuestions(rows, active?.weights);
	if (!promote || fit.selected !== "calibrated") return { status: fit.selected, fit };
	const comparable = history.filter((entry) => entry.rolledBack || entry.id === active?.id);
	if (comparable.some((entry) => similarWeights(entry.weights, fit.weights)))
		return { status: "weights_unchanged", fit };
	const { accuracy, falseAllowRate, falseRejectRate, deadlockRate } = fit.withWeights;
	const id = createHash("sha256").update(JSON.stringify(fit.weights)).digest("hex");
	const promoted = repository.promoteCalibration(
		{
			id,
			weights: fit.weights,
			trainingRows: fit.trainingRows,
			heldoutRows: fit.heldoutRows,
			accuracy,
			falseAllowRate,
			falseRejectRate,
			deadlockRate,
			createdAt: now,
		},
		active?.id,
	);
	return { status: promoted ? "promoted" : "promotion_conflict", fit };
}

/** Adapter for a lazy repository. Individual storage failures leave the ordinary verification path available. */
export function createVerificationCalibrationLoop(
	getRepository: () => VerificationCalibrationRepository | undefined,
): VerificationCalibrationPort {
	let calibrationAvailable = true;
	let reconcileOnRead = true;
	function attempt<T>(action: (repository: VerificationCalibrationRepository) => T): T | undefined {
		try {
			const repository = getRepository();
			return repository ? action(repository) : undefined;
		} catch (error) {
			if (!isSqliteBusy(error)) calibrationAvailable = false;
			return undefined;
		}
	}
	return {
		getActiveCalibration() {
			return calibrationAvailable
				? attempt((repository) => {
						if (reconcileOnRead) {
							refreshVerificationCalibration(repository, true);
							reconcileOnRead = false;
						}
						return repository.getActiveCalibration();
					})
				: undefined;
		},
		recordObservation(observation) {
			return attempt((repository) => {
				const id = repository.recordObservation(observation);
				// This label is diagnostic only. A model hold supplies no independent ground truth.
				if (observation.decision === "primary_hard_fail" || observation.decision === "adverse_side_question")
					repository.labelObservationById(id, "host_verified_hold");
				return id;
			});
		},
		recordDeterministicHold(hold) {
			attempt((repository) => repository.recordDeterministicHold(hold));
		},
		attachReceipt: (observationId, receiptId) => {
			attempt((repository) => repository.attachReceipt(observationId, receiptId));
		},
		groundReceipts(sessionId, ids, accepted) {
			attempt((repository) => {
				const label = accepted ? "host_verified_resolution" : "host_verified_resolution_rejected";
				if (repository.labelObservationsByReceipts(sessionId, ids, label) > 0)
					refreshVerificationCalibration(repository, true);
			});
		},
	};
}
