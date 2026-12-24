/**
 * Layer 1 SQLite store foundation: unified WAL, busy_timeout, schema-version pragma setup,
 * safe PASSIVE checkpointing on close (never TRUNCATE under concurrent readers), and the
 * append-only `session_usage_ledger` schema for O(delta) cost/usage aggregation.
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
	isSqliteBusy,
	openSqliteDatabase,
	type SqliteDatabase,
	type SqliteStatement,
	withSqliteTransaction,
} from "./sqlite-database.ts";

const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const MAX_SQL_PARAMS = 900;

export const SESSION_USAGE_LEDGER_SCHEMA_VERSION = 2;

export const SESSION_USAGE_LEDGER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_usage_ledger (
	event_id TEXT PRIMARY KEY NOT NULL,
	session_id TEXT NOT NULL,
	day_utc TEXT NOT NULL,
	occurred_at INTEGER NOT NULL,
	model_key TEXT NOT NULL,
	kind TEXT NOT NULL,
	own_cost REAL NOT NULL DEFAULT 0,
	spawned_cost REAL NOT NULL DEFAULT 0,
	history_summary_cost REAL NOT NULL DEFAULT 0,
	proactivity_cost REAL NOT NULL DEFAULT 0,
	reported_total_cost REAL NOT NULL DEFAULT 0,
	input_tokens INTEGER NOT NULL DEFAULT 0,
	output_tokens INTEGER NOT NULL DEFAULT 0,
	cache_read_tokens INTEGER NOT NULL DEFAULT 0,
	cache_write_tokens INTEGER NOT NULL DEFAULT 0,
	total_tokens INTEGER NOT NULL DEFAULT 0,
	reports INTEGER NOT NULL DEFAULT 0,
	model_unknown_tokens INTEGER NOT NULL DEFAULT 0,
	model_unknown_operations INTEGER NOT NULL DEFAULT 0,
	api_equivalent_partial INTEGER NOT NULL DEFAULT 0,
	cost_estimate_base_rates INTEGER NOT NULL DEFAULT 0,
	proactive_turn_wakes INTEGER NOT NULL DEFAULT 0,
	host_event_turn_wakes INTEGER NOT NULL DEFAULT 0,
	routine_result_turn_wakes INTEGER NOT NULL DEFAULT 0,
	act_ahead_attempts INTEGER NOT NULL DEFAULT 0,
	act_ahead_usd REAL NOT NULL DEFAULT 0,
	source_fragment INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE INDEX IF NOT EXISTS session_usage_ledger_day ON session_usage_ledger (day_utc, session_id);
CREATE INDEX IF NOT EXISTS session_usage_ledger_session_model ON session_usage_ledger (session_id, day_utc, model_key);
CREATE INDEX IF NOT EXISTS session_usage_ledger_occurred ON session_usage_ledger (occurred_at, session_id);

-- Running v1 clients still write session_usage_ledger_sessions. Only v2 may certify a source.
CREATE TABLE IF NOT EXISTS session_usage_ledger_sources_v2 (
	source_file TEXT PRIMARY KEY NOT NULL,
	session_id TEXT NOT NULL,
	source_size INTEGER NOT NULL,
	source_mtime_ms REAL NOT NULL,
	complete INTEGER NOT NULL DEFAULT 0,
	has_fragment INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS session_usage_ledger_certified_v2
	ON session_usage_ledger_sources_v2 (session_id) WHERE complete = 1;

-- Receipts are shared with v1 writers. An ignored replay never fires this trigger.
CREATE TRIGGER IF NOT EXISTS session_usage_ledger_invalidate_v2 AFTER INSERT ON session_usage_ledger
BEGIN
	UPDATE session_usage_ledger_sources_v2 SET complete = 0, updated_at = 0
	WHERE session_id = NEW.session_id AND complete = 1;
END;
`;

export type SqliteStoreStatement = SqliteStatement;

export type SqliteStoreDatabase = SqliteDatabase;

export interface SqliteStoreOptions {
	readonly databasePath: string;
	readonly busyTimeoutMs?: number;
	readonly readOnly?: boolean;
	readonly synchronous?: "OFF" | "NORMAL" | "FULL" | "EXTRA";
	readonly cacheSizeKb?: number;
	readonly schemaVersion?: number;
	readonly maxSchemaVersion?: number;
	readonly createDir?: boolean;
	readonly migrate?: (database: SqliteStoreDatabase, currentVersion: number) => void;
}

export interface SqliteStoreHandle {
	readonly database: SqliteStoreDatabase;
	readonly schemaVersion: number;
	close(): void;
}

export const isSqliteStoreBusy = isSqliteBusy;

export function readSqliteUserVersion(database: SqliteStoreDatabase): number {
	const value = database.prepare("PRAGMA user_version").get()?.user_version;
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export const withStoreTransaction = withSqliteTransaction;

function assertSupportedVersion(version: number, maxVersion: number): void {
	if (version > maxVersion)
		throw new Error(`Unsupported SQLite schema version ${version}; current runtime supports up to ${maxVersion}`);
}

/**
 * Opens a SQLite store with unified WAL, busy_timeout, optional cache_size, and schema-version
 * pragma setup. Closing always disposes the handle after a best-effort `PASSIVE` checkpoint
 * (never `TRUNCATE`, which can block or disrupt concurrent readers).
 */
export function openSqliteStore(options: SqliteStoreOptions): SqliteStoreHandle {
	const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
	if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
		throw new RangeError("SQLite busyTimeoutMs must be a non-negative integer");
	}
	if (
		options.schemaVersion !== undefined &&
		(!Number.isSafeInteger(options.schemaVersion) || options.schemaVersion < 0)
	) {
		throw new RangeError("SQLite schemaVersion must be a non-negative integer");
	}
	if (!options.readOnly && options.databasePath !== ":memory:" && options.createDir !== false) {
		mkdirSync(dirname(options.databasePath), { recursive: true });
	}
	const database = openSqliteDatabase({
		databasePath: options.databasePath,
		busyTimeoutMs,
		...(options.readOnly ? { readOnly: true } : {}),
	});
	let schemaVersion = 0;
	try {
		if (!options.readOnly)
			database.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = ${options.synchronous ?? "NORMAL"};`);
		if (options.cacheSizeKb !== undefined && Number.isFinite(options.cacheSizeKb) && options.cacheSizeKb > 0) {
			database.exec(`PRAGMA cache_size = -${Math.trunc(options.cacheSizeKb)};`);
		}
		const currentVersion = readSqliteUserVersion(database);
		const maxVersion = options.maxSchemaVersion ?? options.schemaVersion;
		if (maxVersion !== undefined && !options.migrate) assertSupportedVersion(currentVersion, maxVersion);
		if (!options.readOnly && options.migrate) {
			options.migrate(database, currentVersion);
		} else if (!options.readOnly && options.schemaVersion !== undefined && currentVersion < options.schemaVersion) {
			database.exec(`PRAGMA user_version = ${options.schemaVersion};`);
		}
		schemaVersion = readSqliteUserVersion(database);
	} catch (error) {
		try {
			database[Symbol.dispose]();
		} catch (cleanup) {
			throw new AggregateError([error, cleanup], "SQLite store open and cleanup failed");
		}
		throw error;
	}
	let closed = false;
	return {
		database,
		schemaVersion,
		close(): void {
			if (closed) return;
			closed = true;
			try {
				if (!options.readOnly) database.exec("PRAGMA wal_checkpoint(PASSIVE);");
			} catch {
				// Concurrent readers may delay checkpointing; always release the handle below.
			} finally {
				database[Symbol.dispose]();
			}
		},
	};
}

export type SessionUsageLedgerKind = "own" | "spawned" | "semantic" | "wake" | "act_ahead";

export interface SessionUsageLedgerDeltaRow {
	readonly eventId: string;
	readonly sessionId: string;
	readonly dayUtc: string;
	readonly occurredAt: number;
	readonly modelKey: string;
	readonly kind: SessionUsageLedgerKind;
	readonly ownCost: number;
	readonly spawnedCost: number;
	readonly historySummaryCost: number;
	readonly proactivityCost: number;
	readonly reportedTotalCost: number;
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens: number;
	readonly cacheWriteTokens: number;
	readonly totalTokens: number;
	readonly reports: number;
	readonly modelUnknownTokens: number;
	readonly modelUnknownOperations: number;
	readonly apiEquivalentPartial: boolean;
	readonly costEstimateBaseRates: boolean;
	readonly proactiveTurnWakes: number;
	readonly hostEventTurnWakes: number;
	readonly routineResultTurnWakes: number;
	readonly actAheadAttempts: number;
	readonly actAheadUsd: number;
	readonly sourceFragment: boolean;
}

export interface SessionUsageLedgerSourceRow {
	readonly sourceFile: string;
	readonly sessionId: string;
	readonly sourceSize: number;
	readonly sourceMtimeMs: number;
	readonly complete: boolean;
	readonly hasFragment: boolean;
	readonly updatedAt?: number;
}

export interface SessionUsageLedgerProactivitySpend {
	readonly modelKey: string;
	readonly usd: number;
}

export interface SessionUsageLedgerTotals {
	readonly rowCount: number;
	readonly ownCost: number;
	readonly spawnedCost: number;
	readonly historySummaryCost: number;
	readonly proactivityCost: number;
	readonly proactivitySpend: readonly SessionUsageLedgerProactivitySpend[];
	readonly reportedTotalCost: number;
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly totalTokens: number;
	readonly reports: number;
	readonly sessions: number;
	readonly fragments: number;
	readonly modelUnknownTokens: number;
	readonly modelUnknownOperations: number;
	readonly apiEquivalentPartial: boolean;
	readonly costEstimateBaseRates: boolean;
	readonly proactiveTurnWakes: number;
	readonly hostEventTurnWakes: number;
	readonly routineResultTurnWakes: number;
	readonly actAheadAttempts: number;
	readonly actAheadUsd: number;
	/** Only incoming report IDs whose charges are already in these totals. */
	readonly includedEventIds: ReadonlySet<string>;
}

export function formatUtcDay(timestampMs: number): string {
	const date = new Date(timestampMs);
	if (!Number.isFinite(date.getTime())) return "1970-01-01";
	return date.toISOString().slice(0, 10);
}

export function formatLedgerModelKey(provider?: string, model?: string): string {
	if (provider === undefined && model === undefined) return "";
	return `${provider ?? ""}\u0000${model ?? ""}`;
}

export function parseLedgerModelKey(modelKey: string): { provider?: string; model?: string } {
	if (!modelKey) return {};
	const sep = modelKey.indexOf("\u0000");
	if (sep < 0) return { model: modelKey };
	const provider = modelKey.slice(0, sep);
	const model = modelKey.slice(sep + 1);
	return {
		...(provider ? { provider } : {}),
		...(model ? { model } : {}),
	};
}

export function ensureSessionUsageLedgerSchema(database: SqliteStoreDatabase): void {
	withStoreTransaction(
		database,
		() => {
			const version = readSqliteUserVersion(database);
			assertSupportedVersion(version, SESSION_USAGE_LEDGER_SCHEMA_VERSION);
			database.exec(SESSION_USAGE_LEDGER_SCHEMA_SQL);
			if (version < SESSION_USAGE_LEDGER_SCHEMA_VERSION)
				database.exec(`PRAGMA user_version = ${SESSION_USAGE_LEDGER_SCHEMA_VERSION}`);
		},
		"Session usage ledger schema",
	);
}

const INSERT_DELTA_SQL = `INSERT OR IGNORE INTO session_usage_ledger (
	event_id, session_id, day_utc, occurred_at, model_key, kind,
	own_cost, spawned_cost, history_summary_cost, proactivity_cost, reported_total_cost,
	input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens,
	reports, model_unknown_tokens, model_unknown_operations,
	api_equivalent_partial, cost_estimate_base_rates,
	proactive_turn_wakes, host_event_turn_wakes, routine_result_turn_wakes,
	act_ahead_attempts, act_ahead_usd, source_fragment
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const UPSERT_SOURCE_SQL = `INSERT INTO session_usage_ledger_sources_v2 (
	source_file, session_id, source_size, source_mtime_ms, complete, has_fragment, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(source_file) DO UPDATE SET
	session_id = excluded.session_id,
	source_size = excluded.source_size,
	source_mtime_ms = excluded.source_mtime_ms,
	complete = excluded.complete,
	has_fragment = excluded.has_fragment,
	updated_at = excluded.updated_at`;

/**
 * Append-only SQLite usage ledger for O(delta) session/day cost aggregation.
 */
export class SessionUsageLedger {
	private readonly database: SqliteStoreDatabase;

	constructor(database: SqliteStoreDatabase) {
		this.database = database;
		ensureSessionUsageLedgerSchema(database);
	}

	appendDeltas(rows: readonly SessionUsageLedgerDeltaRow[], source?: SessionUsageLedgerSourceRow): number {
		if (rows.length === 0 && !source) return 0;
		return withStoreTransaction(
			this.database,
			() => {
				const fresh = source?.complete && !this.hasSessionRows(source.sessionId);
				let inserted = 0;
				const insert = this.database.statement(INSERT_DELTA_SQL);
				for (const row of rows) {
					const result = insert.run(
						row.eventId,
						row.sessionId,
						row.dayUtc,
						Math.trunc(row.occurredAt),
						row.modelKey,
						row.kind,
						row.ownCost,
						row.spawnedCost,
						row.historySummaryCost,
						row.proactivityCost,
						row.reportedTotalCost,
						Math.trunc(row.inputTokens),
						Math.trunc(row.outputTokens),
						Math.trunc(row.cacheReadTokens),
						Math.trunc(row.cacheWriteTokens),
						Math.trunc(row.totalTokens),
						Math.trunc(row.reports),
						Math.trunc(row.modelUnknownTokens),
						Math.trunc(row.modelUnknownOperations),
						row.apiEquivalentPartial ? 1 : 0,
						row.costEstimateBaseRates ? 1 : 0,
						Math.trunc(row.proactiveTurnWakes),
						Math.trunc(row.hostEventTurnWakes),
						Math.trunc(row.routineResultTurnWakes),
						Math.trunc(row.actAheadAttempts),
						row.actAheadUsd,
						row.sourceFragment ? 1 : 0,
					) as { changes?: unknown } | undefined;
					if (typeof result?.changes === "number" && result.changes > 0) inserted += result.changes;
				}
				if (source) {
					const complete =
						source.complete &&
						((fresh && inserted === rows.length) || this.matchesSource(source.sessionId, rows));
					this.writeSourceRow({ ...source, complete });
				}
				return inserted;
			},
			"Session usage ledger append",
		);
	}

	/** Only a full reconciliation supplies a source. Superseded receipts stay in the append-only
	 * ledger, so a projection with different event IDs must use its authoritative file instead. */
	private matchesSource(sessionId: string, rows: readonly SessionUsageLedgerDeltaRow[]): boolean {
		const expected = new Set(rows.map((row) => row.eventId));
		const stored = this.database
			.statement("SELECT event_id FROM session_usage_ledger WHERE session_id = ? LIMIT ?")
			.all(sessionId, expected.size + 1);
		return (
			stored.length === expected.size &&
			stored.every(({ event_id }) => typeof event_id === "string" && expected.has(event_id))
		);
	}

	getSessionSource(sourceFile: string): SessionUsageLedgerSourceRow | undefined {
		const row = this.database
			.statement(
				"SELECT source_file, session_id, source_size, source_mtime_ms, complete, has_fragment, updated_at FROM session_usage_ledger_sources_v2 WHERE source_file = ?",
			)
			.get(sourceFile);
		if (!row || typeof row.source_file !== "string" || typeof row.session_id !== "string") return undefined;
		return {
			sourceFile: row.source_file,
			sessionId: row.session_id,
			sourceSize: Number(row.source_size ?? 0),
			sourceMtimeMs: Number(row.source_mtime_ms ?? 0),
			complete: Number(row.complete ?? 0) === 1,
			hasFragment: Number(row.has_fragment ?? 0) === 1,
			updatedAt: Number(row.updated_at ?? 0),
		};
	}

	/** A pending journal can appear without changing the transcript. Recheck the source when it clears. */
	invalidateSessionSource(sourceFile: string): void {
		this.database
			.statement(
				"UPDATE session_usage_ledger_sources_v2 SET complete = 0, updated_at = 0 WHERE source_file = ? AND (complete = 1 OR updated_at <> 0)",
			)
			.run(sourceFile);
	}

	private hasSessionRows(sessionId: string): boolean {
		return (
			this.database
				.statement("SELECT 1 AS present FROM session_usage_ledger WHERE session_id = ? LIMIT 1")
				.get(sessionId) !== undefined
		);
	}

	private includedEventIds(
		window: { readonly startMs: number; readonly endMs: number },
		sessionIds: ReadonlySet<string>,
		eventIds: readonly string[],
	): Set<string> {
		const found = new Set<string>();
		const unique = [...new Set(eventIds)];
		for (let offset = 0; offset < unique.length; offset += MAX_SQL_PARAMS) {
			const chunk = unique.slice(offset, offset + MAX_SQL_PARAMS);
			const placeholders = chunk.map(() => "?").join(", ");
			const rows = this.database
				.prepare(
					`SELECT event_id, session_id FROM session_usage_ledger
					WHERE occurred_at >= ? AND occurred_at < ? AND event_id IN (${placeholders})`,
				)
				.all(Math.trunc(window.startMs), Math.trunc(window.endMs), ...chunk);
			for (const row of rows) {
				if (
					typeof row.event_id === "string" &&
					typeof row.session_id === "string" &&
					sessionIds.has(row.session_id)
				)
					found.add(row.event_id);
			}
		}
		return found;
	}

	readWindowTotals(
		window: { readonly startMs: number; readonly endMs: number },
		selectSessions: (getSource: SessionUsageLedger["getSessionSource"]) => readonly string[] | undefined,
		reportEventIds: readonly string[] = [],
	): SessionUsageLedgerTotals | undefined {
		// Source certifications, deduplication and charges must all describe the same snapshot.
		return withStoreTransaction(
			this.database,
			() => {
				const sessionIds = selectSessions((path) => this.getSessionSource(path));
				if (!sessionIds?.length) return undefined;
				const covered = new Set(sessionIds);
				return this.aggregateWindow(window, [...covered], this.includedEventIds(window, covered, reportEventIds));
			},
			"Session usage ledger totals",
			"read",
		);
	}

	private aggregateWindow(
		window: { readonly startMs: number; readonly endMs: number },
		uniqueIds: readonly string[],
		includedEventIds: ReadonlySet<string>,
	): SessionUsageLedgerTotals {
		let rowCount = 0;
		let ownCost = 0;
		let spawnedCost = 0;
		let historySummaryCost = 0;
		let proactivityCost = 0;
		let reportedTotalCost = 0;
		let input = 0;
		let output = 0;
		let cacheRead = 0;
		let cacheWrite = 0;
		let totalTokens = 0;
		let reports = 0;
		let modelUnknownTokens = 0;
		let modelUnknownOperations = 0;
		let apiEquivalentPartial = false;
		let costEstimateBaseRates = false;
		let proactiveTurnWakes = 0;
		let hostEventTurnWakes = 0;
		let routineResultTurnWakes = 0;
		let actAheadAttempts = 0;
		let actAheadUsd = 0;
		const spendSessions = new Set<string>();
		const spendFragments = new Set<string>();
		const proactivityByModel = new Map<string, number>();

		for (let offset = 0; offset < uniqueIds.length; offset += MAX_SQL_PARAMS) {
			const chunk = uniqueIds.slice(offset, offset + MAX_SQL_PARAMS);
			const placeholders = chunk.map(() => "?").join(", ");
			const params = [Math.trunc(window.startMs), Math.trunc(window.endMs), ...chunk];
			const agg = this.database
				.prepare(
					`SELECT
						COUNT(*) AS row_count,
						COALESCE(SUM(own_cost), 0) AS own_cost,
						COALESCE(SUM(spawned_cost), 0) AS spawned_cost,
						COALESCE(SUM(history_summary_cost), 0) AS history_summary_cost,
						COALESCE(SUM(proactivity_cost), 0) AS proactivity_cost,
						COALESCE(SUM(reported_total_cost), 0) AS reported_total_cost,
						COALESCE(SUM(input_tokens), 0) AS input_tokens,
						COALESCE(SUM(output_tokens), 0) AS output_tokens,
						COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
						COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
						COALESCE(SUM(total_tokens), 0) AS total_tokens,
						COALESCE(SUM(reports), 0) AS reports,
						COALESCE(SUM(model_unknown_tokens), 0) AS model_unknown_tokens,
						COALESCE(SUM(model_unknown_operations), 0) AS model_unknown_operations,
						COALESCE(MAX(api_equivalent_partial), 0) AS api_equivalent_partial,
						COALESCE(MAX(cost_estimate_base_rates), 0) AS cost_estimate_base_rates,
						COALESCE(SUM(proactive_turn_wakes), 0) AS proactive_turn_wakes,
						COALESCE(SUM(host_event_turn_wakes), 0) AS host_event_turn_wakes,
						COALESCE(SUM(routine_result_turn_wakes), 0) AS routine_result_turn_wakes,
						COALESCE(SUM(act_ahead_attempts), 0) AS act_ahead_attempts,
						COALESCE(SUM(act_ahead_usd), 0) AS act_ahead_usd
					FROM session_usage_ledger
					WHERE occurred_at >= ? AND occurred_at < ? AND session_id IN (${placeholders})`,
				)
				.get(...params);
			if (agg) {
				rowCount += Number(agg.row_count ?? 0);
				ownCost += Number(agg.own_cost ?? 0);
				spawnedCost += Number(agg.spawned_cost ?? 0);
				historySummaryCost += Number(agg.history_summary_cost ?? 0);
				proactivityCost += Number(agg.proactivity_cost ?? 0);
				reportedTotalCost += Number(agg.reported_total_cost ?? 0);
				input += Number(agg.input_tokens ?? 0);
				output += Number(agg.output_tokens ?? 0);
				cacheRead += Number(agg.cache_read_tokens ?? 0);
				cacheWrite += Number(agg.cache_write_tokens ?? 0);
				totalTokens += Number(agg.total_tokens ?? 0);
				reports += Number(agg.reports ?? 0);
				modelUnknownTokens += Number(agg.model_unknown_tokens ?? 0);
				modelUnknownOperations += Number(agg.model_unknown_operations ?? 0);
				if (Number(agg.api_equivalent_partial ?? 0) === 1) apiEquivalentPartial = true;
				if (Number(agg.cost_estimate_base_rates ?? 0) === 1) costEstimateBaseRates = true;
				proactiveTurnWakes += Number(agg.proactive_turn_wakes ?? 0);
				hostEventTurnWakes += Number(agg.host_event_turn_wakes ?? 0);
				routineResultTurnWakes += Number(agg.routine_result_turn_wakes ?? 0);
				actAheadAttempts += Number(agg.act_ahead_attempts ?? 0);
				actAheadUsd += Number(agg.act_ahead_usd ?? 0);
			}
			const sessionRows = this.database
				.prepare(
					`SELECT session_id, MAX(source_fragment) AS is_fragment
					FROM session_usage_ledger
					WHERE occurred_at >= ? AND occurred_at < ? AND session_id IN (${placeholders})
						AND kind IN ('own', 'spawned', 'semantic')
					GROUP BY session_id`,
				)
				.all(...params);
			for (const row of sessionRows) {
				if (typeof row.session_id !== "string") continue;
				if (Number(row.is_fragment ?? 0) === 1) spendFragments.add(row.session_id);
				else spendSessions.add(row.session_id);
			}
			const proactivityRows = this.database
				.prepare(
					`SELECT model_key, SUM(proactivity_cost) AS usd
					FROM session_usage_ledger
					WHERE occurred_at >= ? AND occurred_at < ? AND session_id IN (${placeholders})
						AND proactivity_cost > 0
					GROUP BY model_key`,
				)
				.all(...params);
			for (const row of proactivityRows) {
				if (typeof row.model_key !== "string") continue;
				proactivityByModel.set(row.model_key, (proactivityByModel.get(row.model_key) ?? 0) + Number(row.usd ?? 0));
			}
		}

		return {
			rowCount,
			ownCost,
			spawnedCost,
			historySummaryCost,
			proactivityCost,
			proactivitySpend: [...proactivityByModel.entries()].map(([modelKey, usd]) => ({ modelKey, usd })),
			reportedTotalCost,
			input,
			output,
			cacheRead,
			cacheWrite,
			totalTokens,
			reports,
			sessions: spendSessions.size,
			fragments: spendFragments.size,
			modelUnknownTokens,
			modelUnknownOperations,
			apiEquivalentPartial,
			costEstimateBaseRates,
			proactiveTurnWakes,
			hostEventTurnWakes,
			routineResultTurnWakes,
			actAheadAttempts,
			actAheadUsd,
			includedEventIds,
		};
	}

	private writeSourceRow(source: SessionUsageLedgerSourceRow): void {
		this.database
			.statement(UPSERT_SOURCE_SQL)
			.run(
				source.sourceFile,
				source.sessionId,
				Math.trunc(source.sourceSize),
				source.sourceMtimeMs,
				source.complete ? 1 : 0,
				source.hasFragment ? 1 : 0,
				Math.trunc(source.updatedAt ?? Date.now()),
			);
	}
}
