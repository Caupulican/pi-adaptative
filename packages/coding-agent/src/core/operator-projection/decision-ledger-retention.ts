/** Bounded age and row-count retention for `decision-ledger.sqlite`. */
import { type SqliteDatabase, withSqliteTransaction } from "../storage/sqlite-database.ts";
import { pruneDoubtDecisions } from "./semantic-doubt-store.ts";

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

export type DecisionLedgerReclaimMode = "vacuum" | "threshold-vacuum" | "checkpoint-passive" | "none";

export interface DecisionLedgerPruneOptions {
	readonly reclaim?: DecisionLedgerReclaimMode;
}

export interface DecisionLedgerPruneReport {
	readonly deletedRows: number;
	readonly perTable: Readonly<Record<string, number>>;
}

/** Secondary indexes covering hot gap, session, route, compaction, and retired-doubt queries. */
export const DECISION_LEDGER_EXTRA_INDEXES_SQL = `
	CREATE INDEX IF NOT EXISTS cache_observations_holder_gap ON cache_observations (holder, observed_at, gap_ms) WHERE holder IS NOT NULL AND gap_ms IS NOT NULL;
	CREATE INDEX IF NOT EXISTS cache_observations_session_observed ON cache_observations (session_id, observed_at);
	CREATE INDEX IF NOT EXISTS route_decisions_session_decided ON route_decisions (session_id, decided_at, id);
	CREATE INDEX IF NOT EXISTS compaction_outcomes_observed ON compaction_outcomes (observed_at, id);
	CREATE INDEX IF NOT EXISTS semantic_evaluations_retired_doubts ON semantic_evaluations (session_id, evaluation_id) WHERE retired_doubt_keys IS NOT NULL;
`;

const DAY_MS = 24 * 60 * 60 * 1_000;
const MIN_VACUUM_PAGES = 256;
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
export const METACOGNITIVE_INTERVENTION_RETENTION = Object.freeze({
	table: "metacognitive_interventions",
	timestampColumn: "decided_at",
	maxAgeMs: 45 * DAY_MS,
	maxRows: 5_000,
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
		METACOGNITIVE_INTERVENTION_RETENTION,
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
	const remove = (predicate: string, value: number): number => {
		const sql = `DELETE FROM ${entry.table} WHERE ${predicate}`;
		if (entry.table === "semantic_doubt_decisions") return pruneDoubtDecisions(database, sql, value);
		const result = database.prepare(sql).run(value) as { changes?: number | bigint } | undefined;
		return Number(result?.changes ?? 0);
	};
	let tableDeleted = 0;
	const cutoff = nowMs - entry.maxAgeMs;
	if (Number.isFinite(cutoff)) tableDeleted += remove(`${entry.timestampColumn} < ?`, cutoff);
	if (entry.maxRows > 0) {
		const countRow = database.prepare(`SELECT COUNT(*) AS count FROM ${entry.table}`).get() as
			| { count?: number | bigint }
			| undefined;
		const total = Number(countRow?.count ?? 0);
		const excess = total - entry.maxRows;
		if (excess > 0) {
			tableDeleted += remove(
				`rowid IN (SELECT rowid FROM ${entry.table} ORDER BY ${entry.timestampColumn} ASC, rowid ASC LIMIT ?)`,
				excess,
			);
		}
	}
	return tableDeleted;
}

/** Prunes expired and overflowing rows across `decision-ledger.sqlite` tables inside a single transaction. */
export function pruneDecisionLedger(
	database: SqliteDatabase,
	nowMs = Date.now(),
	policy: DecisionLedgerRetentionPolicy = DEFAULT_DECISION_LEDGER_RETENTION,
	options?: DecisionLedgerPruneOptions,
): DecisionLedgerPruneReport {
	const existingTables = new Set(
		database
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
			.all()
			.map((row: Record<string, unknown>) => String(row.name)),
	);
	const perTable: Record<string, number> = {};
	let deletedRows = 0;
	const prune = () => {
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
	};
	if (database.isTransaction) prune();
	else withSqliteTransaction(database, prune, "Decision ledger retention");
	const reclaim = options?.reclaim ?? "vacuum";
	if (!database.isTransaction && reclaim !== "none") {
		try {
			if (reclaim === "checkpoint-passive") {
				database.exec("PRAGMA wal_checkpoint(PASSIVE)");
			} else {
				const free = Number(database.prepare("PRAGMA freelist_count").get()?.freelist_count);
				const pages = Number(database.prepare("PRAGMA page_count").get()?.page_count);
				const shouldVacuum =
					reclaim === "vacuum"
						? deletedRows > 0 || free > pages * 0.25
						: free > pages * 0.25 && pages >= MIN_VACUUM_PAGES;
				if (shouldVacuum) {
					database.exec("VACUUM");
					database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
				} else if (reclaim === "threshold-vacuum") {
					database.exec("PRAGMA wal_checkpoint(PASSIVE)");
				}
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
	options?: DecisionLedgerPruneOptions,
): DecisionLedgerPruneReport | undefined {
	try {
		const row = database.prepare("SELECT value FROM ledger_meta WHERE key = 'last_pruned_at'").get() as
			| { value?: unknown }
			| undefined;
		const lastPrunedAt = row?.value !== undefined ? Number(row.value) : Number.NaN;
		if (Number.isFinite(lastPrunedAt) && nowMs - lastPrunedAt < policy.pruneIntervalMs) {
			return undefined;
		}
		return pruneDecisionLedger(database, nowMs, policy, { reclaim: options?.reclaim ?? "threshold-vacuum" });
	} catch {
		// Concurrent lock or transient SQLite busy state must never fail store initialization.
		return undefined;
	}
}

/** Schedules non-blocking deferred retention off the constructor critical path. */
export function scheduleDecisionLedgerMaintenance(database: SqliteDatabase, delayMs = 5_000): () => void {
	let cancelled = false;
	const timer = setTimeout(() => {
		if (!cancelled) {
			maybePruneDecisionLedger(database, Date.now(), DEFAULT_DECISION_LEDGER_RETENTION, {
				reclaim: "threshold-vacuum",
			});
		}
	}, delayMs);
	timer.unref?.();
	return () => {
		cancelled = true;
		clearTimeout(timer);
	};
}
