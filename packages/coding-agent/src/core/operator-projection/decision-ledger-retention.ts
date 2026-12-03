/** Bounded age and row-count retention for `decision-ledger.sqlite`. */
import type { SqliteDatabase } from "../context/sqlite-database.ts";

export interface DecisionLedgerTablePolicy {
	readonly table: string;
	readonly timestampColumn: string;
	readonly maxAgeMs: number;
	readonly maxRows: number;
}

export interface DecisionLedgerRetentionPolicy {
	readonly defaultMaxAgeMs: number;
	readonly pruneIntervalMs: number;
	readonly tables: readonly DecisionLedgerTablePolicy[];
}

export interface DecisionLedgerPruneReport {
	readonly deletedRows: number;
	readonly perTable: Readonly<Record<string, number>>;
}

const DAY_MS = 24 * 60 * 60 * 1_000;
export const DEFAULT_DECISION_LEDGER_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1_000;

export const VERIFICATION_OBSERVATION_RETENTION = Object.freeze({
	table: "verification_operation_observations",
	timestampColumn: "observed_at",
	maxAgeMs: 45 * DAY_MS,
	maxRows: 5_000,
});
export const VERIFICATION_CALIBRATION_RETENTION = Object.freeze({
	table: "verification_operation_calibrations",
	timestampColumn: "created_at",
	maxAgeMs: 180 * DAY_MS,
	maxRows: 100,
});

export const DEFAULT_DECISION_LEDGER_RETENTION: DecisionLedgerRetentionPolicy = Object.freeze({
	defaultMaxAgeMs: 45 * DAY_MS,
	pruneIntervalMs: DEFAULT_DECISION_LEDGER_PRUNE_INTERVAL_MS,
	tables: Object.freeze([
		{ table: "stage_entries", timestampColumn: "entered_at", maxAgeMs: 45 * DAY_MS, maxRows: 5_000 },
		{ table: "semantic_evaluations", timestampColumn: "started_at", maxAgeMs: 45 * DAY_MS, maxRows: 5_000 },
		{ table: "semantic_doubt_decisions", timestampColumn: "decided_at", maxAgeMs: 45 * DAY_MS, maxRows: 5_000 },
		{ table: "route_decisions", timestampColumn: "decided_at", maxAgeMs: 45 * DAY_MS, maxRows: 5_000 },
		{ table: "cache_observations", timestampColumn: "observed_at", maxAgeMs: 45 * DAY_MS, maxRows: 8_000 },
		{ table: "cache_decisions", timestampColumn: "decided_at", maxAgeMs: 45 * DAY_MS, maxRows: 5_000 },
		{ table: "compaction_outcomes", timestampColumn: "observed_at", maxAgeMs: 90 * DAY_MS, maxRows: 2_000 },
		{ table: "worker_prefixes", timestampColumn: "observed_at", maxAgeMs: 60 * DAY_MS, maxRows: 2_000 },
		{ table: "operation_effects", timestampColumn: "updated_at", maxAgeMs: 45 * DAY_MS, maxRows: 5_000 },
		{ table: "operation_gate_decisions", timestampColumn: "decided_at", maxAgeMs: 45 * DAY_MS, maxRows: 5_000 },
		VERIFICATION_OBSERVATION_RETENTION,
		VERIFICATION_CALIBRATION_RETENTION,
		{ table: "supervision_actions", timestampColumn: "decided_at", maxAgeMs: 45 * DAY_MS, maxRows: 5_000 },
		{ table: "account_claim_passes", timestampColumn: "updated_at", maxAgeMs: 45 * DAY_MS, maxRows: 2_000 },
		{ table: "session_attribution", timestampColumn: "first_seen_at", maxAgeMs: 90 * DAY_MS, maxRows: 2_000 },
	]),
});

/** Enforce a single registered table's limits inside the writer's transaction. */
export function pruneDecisionLedgerTable(
	database: SqliteDatabase,
	entry: DecisionLedgerTablePolicy,
	nowMs: number,
): number {
	let tableDeleted = 0;
	const cutoff = nowMs - entry.maxAgeMs;
	if (Number.isFinite(cutoff)) {
		const ageResult = database.prepare(`DELETE FROM ${entry.table} WHERE ${entry.timestampColumn} < ?`).run(cutoff) as
			| { changes?: number | bigint }
			| undefined;
		tableDeleted += Number(ageResult?.changes ?? 0);
	}
	if (entry.maxRows > 0) {
		const countRow = database.prepare(`SELECT COUNT(*) AS count FROM ${entry.table}`).get() as
			| { count?: number | bigint }
			| undefined;
		const total = Number(countRow?.count ?? 0);
		const excess = total - entry.maxRows;
		if (excess > 0) {
			const capResult = database
				.prepare(
					`DELETE FROM ${entry.table}
					 WHERE rowid IN (
					   SELECT rowid FROM ${entry.table}
					   ORDER BY ${entry.timestampColumn} ASC, rowid ASC
					   LIMIT ?
					 )`,
				)
				.run(excess) as { changes?: number | bigint } | undefined;
			tableDeleted += Number(capResult?.changes ?? 0);
		}
	}
	return tableDeleted;
}

/** Prunes expired and overflowing rows across `decision-ledger.sqlite` tables inside a single transaction. */
export function pruneDecisionLedger(
	database: SqliteDatabase,
	nowMs = Date.now(),
	policy: DecisionLedgerRetentionPolicy = DEFAULT_DECISION_LEDGER_RETENTION,
): DecisionLedgerPruneReport {
	const existingTables = new Set(
		database
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
			.all()
			.map((row: Record<string, unknown>) => String(row.name)),
	);
	const perTable: Record<string, number> = {};
	let deletedRows = 0;
	const ownTransaction = !database.isTransaction;
	if (ownTransaction) database.exec("BEGIN IMMEDIATE");
	try {
		for (const entry of policy.tables) {
			if (!existingTables.has(entry.table)) continue;
			const tableDeleted = pruneDecisionLedgerTable(database, entry, nowMs);
			if (tableDeleted > 0) {
				perTable[entry.table] = tableDeleted;
				deletedRows += tableDeleted;
			}
		}
		if (existingTables.has("ledger_meta")) {
			database
				.prepare("INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('last_pruned_at', ?)")
				.run(String(Math.trunc(nowMs)));
		}
		if (ownTransaction) database.exec("COMMIT");
	} catch (error) {
		if (ownTransaction && database.isTransaction) database.exec("ROLLBACK");
		throw error;
	}
	if (!database.isTransaction) {
		try {
			const free = database.prepare("PRAGMA freelist_count").get()?.freelist_count;
			const pages = database.prepare("PRAGMA page_count").get()?.page_count;
			if (deletedRows > 0 || Number(free) > Number(pages) * 0.25) {
				database.exec("VACUUM");
				database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
			}
		} catch {
			// Busy readers may delay disk reclamation. The committed deletes still stand.
		}
	}
	return { deletedRows, perTable };
}

/** Runs `pruneDecisionLedger` when the elapsed interval since `last_pruned_at` exceeds `policy.pruneIntervalMs`. */
export function maybePruneDecisionLedger(
	database: SqliteDatabase,
	nowMs = Date.now(),
	policy: DecisionLedgerRetentionPolicy = DEFAULT_DECISION_LEDGER_RETENTION,
): DecisionLedgerPruneReport | undefined {
	try {
		const row = database.prepare("SELECT value FROM ledger_meta WHERE key = 'last_pruned_at'").get() as
			| { value?: unknown }
			| undefined;
		const lastPrunedAt = row?.value !== undefined ? Number(row.value) : Number.NaN;
		if (Number.isFinite(lastPrunedAt) && nowMs - lastPrunedAt < policy.pruneIntervalMs) {
			return undefined;
		}
		return pruneDecisionLedger(database, nowMs, policy);
	} catch {
		// Concurrent lock or transient SQLite busy state must never fail store initialization.
		return undefined;
	}
}
