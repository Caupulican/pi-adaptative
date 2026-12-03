/** Bounded, sanitized SQLite observations and versioned weights for verification calibration. */
import { createHash, randomUUID } from "node:crypto";
import { type SqliteDatabase, withSqliteTransaction } from "../context/sqlite-database.ts";
import { isNoulProbability } from "../decision/noul.ts";
import type {
	DeterministicVerificationHold,
	GroundedVerificationObservation,
	VerificationCalibration,
	VerificationCalibrationRepository,
	VerificationLabel,
	VerificationObservation,
	VerificationRollbackReason,
} from "../system-one/verification-calibration-loop.ts";
import {
	captureVerificationOperationWeights,
	type VerificationOperationDecision,
} from "../system-one/verification-operation-policy.ts";
import {
	pruneDecisionLedgerTable,
	VERIFICATION_CALIBRATION_RETENTION,
	VERIFICATION_OBSERVATION_RETENTION,
} from "./decision-ledger-retention.ts";

export function initializeVerificationCalibrationSchema(database: SqliteDatabase): void {
	database.exec(`
		CREATE TABLE IF NOT EXISTS verification_operation_observations (
			id TEXT PRIMARY KEY, session_id TEXT NOT NULL, candidate_id TEXT NOT NULL, tool TEXT NOT NULL,
			local_recovery INTEGER NOT NULL, bounded_local_read INTEGER NOT NULL, baseline_admitted INTEGER NOT NULL,
			primary_noul REAL NOT NULL, mixed_noul REAL, effects_missing_noul REAL, independence_noul REAL,
			decision TEXT NOT NULL, receipt_id TEXT, expected_allow INTEGER, label_provenance TEXT, calibration_id TEXT,
			observed_at INTEGER NOT NULL, labeled_at INTEGER
		);
		CREATE INDEX IF NOT EXISTS verification_observation_time ON verification_operation_observations(observed_at);
		CREATE INDEX IF NOT EXISTS verification_observation_receipt ON verification_operation_observations(session_id, receipt_id);
		CREATE TABLE IF NOT EXISTS verification_operation_calibrations (
			id TEXT PRIMARY KEY, active INTEGER NOT NULL, provenance TEXT NOT NULL,
			training_rows INTEGER NOT NULL, heldout_rows INTEGER NOT NULL,
			accuracy REAL NOT NULL, false_allow_rate REAL NOT NULL, false_reject_rate REAL NOT NULL, deadlock_rate REAL,
			weights_json TEXT NOT NULL, rolled_back_reason TEXT, created_at INTEGER NOT NULL
		);
		CREATE UNIQUE INDEX IF NOT EXISTS verification_single_active ON verification_operation_calibrations(active) WHERE active = 1;
		CREATE INDEX IF NOT EXISTS verification_calibration_time ON verification_operation_calibrations(created_at);
	`);
}

const TOOL_CATEGORIES = new Set(["bash", "shell", "powershell", "run_process", "python", "read", "write", "edit"]);
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
// Existing ledgers require a primary value. An out-of-domain marker encodes no model observation.
const UNOBSERVED_NOUL = -1;

function opaqueId(domain: "session" | "candidate", value: string): string {
	return createHash("sha256").update(`${domain}\0`).update(value).digest("hex");
}

function calibrationFromRow(row: Record<string, unknown>): VerificationCalibration {
	return {
		id: String(row.id),
		weights: captureVerificationOperationWeights(JSON.parse(String(row.weights_json))),
		trainingRows: Number(row.training_rows),
		heldoutRows: Number(row.heldout_rows),
		accuracy: Number(row.accuracy),
		falseAllowRate: Number(row.false_allow_rate),
		falseRejectRate: Number(row.false_reject_rate),
		deadlockRate: row.deadlock_rate === null ? null : Number(row.deadlock_rate),
		createdAt: Number(row.created_at),
		rolledBack: row.rolled_back_reason !== null,
	};
}

export class VerificationCalibrationStore implements VerificationCalibrationRepository {
	private readonly database: SqliteDatabase;

	constructor(database: SqliteDatabase) {
		this.database = database;
	}

	recordObservation(observation: VerificationObservation): string {
		return this.insertObservation(observation);
	}

	recordDeterministicHold(hold: DeterministicVerificationHold): void {
		this.insertObservation({
			...hold,
			decision: "deterministic_hold",
			local: { scopeEligible: false, boundedRead: false },
			probabilities: [],
			baselineAdmitted: false,
		});
	}

	private insertObservation(
		observation: Omit<VerificationObservation, "decision"> & {
			decision: VerificationOperationDecision | "deterministic_hold";
		},
	): string {
		const [observedPrimary, mixed, missing, independence] = observation.probabilities;
		const deterministic = observation.decision === "deterministic_hold";
		const primary = deterministic ? UNOBSERVED_NOUL : observedPrimary;
		if (!deterministic && !isNoulProbability(primary)) throw new Error("Invalid primary observation probability");
		const id = randomUUID();
		const now = Date.now();
		withSqliteTransaction(
			this.database,
			() => {
				this.database
					.prepare(`
				INSERT INTO verification_operation_observations
				(id, session_id, candidate_id, tool, local_recovery, bounded_local_read, baseline_admitted,
				 primary_noul, mixed_noul, effects_missing_noul, independence_noul, decision, calibration_id, observed_at,
				 expected_allow, label_provenance, labeled_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`)
					.run(
						id,
						opaqueId("session", observation.sessionId),
						opaqueId("candidate", observation.candidateId),
						TOOL_CATEGORIES.has(observation.tool) ? observation.tool : "other",
						Number(observation.local.scopeEligible),
						Number(observation.local.boundedRead),
						Number(observation.baselineAdmitted),
						primary ?? UNOBSERVED_NOUL,
						isNoulProbability(mixed) ? mixed : null,
						isNoulProbability(missing) ? missing : null,
						isNoulProbability(independence) ? independence : null,
						observation.decision,
						observation.calibrationId && DIGEST.test(observation.calibrationId)
							? observation.calibrationId
							: null,
						now,
						deterministic ? 0 : null,
						deterministic ? "host_deterministic_hold" : null,
						deterministic ? now : null,
					);
				pruneDecisionLedgerTable(this.database, VERIFICATION_OBSERVATION_RETENTION, now);
			},
			"verification operation observation",
		);
		return id;
	}

	attachReceipt(observationId: string, receiptId: string): void {
		if (!UUID.test(receiptId)) return;
		this.database
			.prepare(`
			UPDATE verification_operation_observations SET receipt_id = ?
			WHERE id = ? AND receipt_id IS NULL AND decision IN ('allow', 'provisional')
		`)
			.run(receiptId, observationId);
	}

	labelObservationById(observationId: string, label: VerificationLabel): boolean {
		if (label !== "host_verified_hold") return false;
		const result = this.database
			.prepare(`
			UPDATE verification_operation_observations SET expected_allow = 0, label_provenance = ?, labeled_at = ?
			WHERE id = ? AND expected_allow IS NULL AND decision IN ('primary_hard_fail', 'adverse_side_question')
		`)
			.run(label, Date.now(), observationId) as { changes: number | bigint };
		return Number(result.changes) > 0;
	}

	labelObservationsByReceipts(sessionId: string, receiptIds: readonly string[], label: VerificationLabel): number {
		if (!receiptIds.length || (label !== "host_verified_resolution" && label !== "host_verified_resolution_rejected"))
			return 0;
		const accepted = label === "host_verified_resolution";
		return withSqliteTransaction(
			this.database,
			() => {
				const stmt = this.database.prepare(`
				UPDATE verification_operation_observations SET expected_allow = ?, label_provenance = ?, labeled_at = ?
				WHERE session_id = ? AND receipt_id = ? AND expected_allow IS NULL
				  AND decision IN ('allow', 'provisional')
			`);
				const owner = opaqueId("session", sessionId);
				const now = Date.now();
				let changed = 0;
				for (const receiptId of new Set(receiptIds)) {
					if (!UUID.test(receiptId)) continue;
					const result = stmt.run(Number(accepted), label, now, owner, receiptId) as {
						changes: number | bigint;
					};
					changed += Number(result.changes);
				}
				return changed;
			},
			"verification receipt labels",
		);
	}

	listGroundedObservations(): GroundedVerificationObservation[] {
		return this.database
			.prepare(`
			SELECT id, local_recovery, bounded_local_read, baseline_admitted, primary_noul, mixed_noul,
				effects_missing_noul, independence_noul, decision, expected_allow, calibration_id, labeled_at
			FROM verification_operation_observations
			WHERE observed_at >= ? AND (
				(receipt_id IS NOT NULL AND expected_allow IN (0, 1)
					AND label_provenance IN ('host_verified_resolution', 'host_verified_resolution_rejected'))
				OR (expected_allow = 0 AND label_provenance = 'host_deterministic_hold')
			)
			ORDER BY observed_at DESC, id LIMIT ?
		`)
			.all(Date.now() - VERIFICATION_OBSERVATION_RETENTION.maxAgeMs, VERIFICATION_OBSERVATION_RETENTION.maxRows)
			.flatMap((row) => {
				const probabilities =
					row.decision === "deterministic_hold"
						? []
						: [row.primary_noul, row.mixed_noul, row.effects_missing_noul, row.independence_noul];
				if (!probabilities.every(isNoulProbability)) return [];
				return [
					{
						id: String(row.id),
						local: { scopeEligible: row.local_recovery === 1, boundedRead: row.bounded_local_read === 1 },
						baselineAdmitted: row.baseline_admitted === 1,
						probabilities,
						decision: row.decision as GroundedVerificationObservation["decision"],
						expectedAllow: row.expected_allow === 1,
						...(typeof row.labeled_at === "number" ? { labeledAt: row.labeled_at } : {}),
						...(typeof row.calibration_id === "string" ? { calibrationId: row.calibration_id } : {}),
					},
				];
			});
	}

	getActiveCalibration(): VerificationCalibration | undefined {
		const row = this.database
			.prepare(`
			SELECT * FROM verification_operation_calibrations WHERE active = 1 AND provenance = 'host_receipt_verified' AND created_at >= ?
		`)
			.get(Date.now() - VERIFICATION_CALIBRATION_RETENTION.maxAgeMs);
		return row ? calibrationFromRow(row) : undefined;
	}

	listCalibrations(): VerificationCalibration[] {
		return this.database
			.prepare(`
			SELECT * FROM verification_operation_calibrations WHERE provenance = 'host_receipt_verified'
			ORDER BY created_at DESC, id LIMIT ?
		`)
			.all(VERIFICATION_CALIBRATION_RETENTION.maxRows)
			.map(calibrationFromRow);
	}

	promoteCalibration(calibration: VerificationCalibration, expectedActiveId: string | undefined): boolean {
		if (!DIGEST.test(calibration.id)) throw new Error("Invalid verification calibration identity");
		const weights = captureVerificationOperationWeights(calibration.weights);
		return withSqliteTransaction(
			this.database,
			() => {
				if (this.getActiveCalibration()?.id !== expectedActiveId) return false;
				if (
					this.database
						.prepare("SELECT id FROM verification_operation_calibrations WHERE id = ?")
						.get(calibration.id)
				)
					return false;
				this.database.exec("UPDATE verification_operation_calibrations SET active = 0 WHERE active = 1");
				this.database
					.prepare(`
				INSERT INTO verification_operation_calibrations
				(id, active, provenance, training_rows, heldout_rows, accuracy, false_allow_rate,
				 false_reject_rate, deadlock_rate, weights_json, created_at)
				VALUES (?, 1, 'host_receipt_verified', ?, ?, ?, ?, ?, ?, ?, ?)
			`)
					.run(
						calibration.id,
						calibration.trainingRows,
						calibration.heldoutRows,
						calibration.accuracy,
						calibration.falseAllowRate,
						calibration.falseRejectRate,
						calibration.deadlockRate,
						JSON.stringify(weights),
						calibration.createdAt,
					);
				pruneDecisionLedgerTable(this.database, VERIFICATION_CALIBRATION_RETENTION, Date.now());
				return true;
			},
			"verification calibration promotion",
		);
	}

	rollbackCalibration(id: string, reason: VerificationRollbackReason): boolean {
		const result = this.database
			.prepare(`
			UPDATE verification_operation_calibrations SET active = 0, rolled_back_reason = ? WHERE id = ? AND active = 1
		`)
			.run(reason, id) as { changes: number | bigint };
		return Number(result.changes) > 0;
	}
}
