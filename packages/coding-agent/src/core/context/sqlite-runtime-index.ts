/** Persist path aliases and their scan cursor. Opening older session indexes preserves all existing tables. */
import { existsSync } from "node:fs";
import type { SqliteDatabase } from "../storage/sqlite-database.ts";
import { openSqliteStore, type SqliteStoreDatabase, withStoreTransaction } from "../storage/sqlite-store.ts";

export const SQLITE_RUNTIME_INDEX_SCHEMA_VERSION = 2;

export interface SqliteRuntimeIndexOptions {
	databasePath: string;
	busyTimeoutMs?: number;
}

function currentSchemaVersion(database: SqliteDatabase | SqliteStoreDatabase): number {
	const row = database.prepare("PRAGMA user_version").get();
	const value = row?.user_version;
	return typeof value === "number" ? value : 0;
}

export function migrateSqliteRuntimeIndex(database: SqliteDatabase | SqliteStoreDatabase): void {
	const version = currentSchemaVersion(database);
	if (version > SQLITE_RUNTIME_INDEX_SCHEMA_VERSION) {
		throw new Error(
			`Unsupported Pi context runtime-index schema version ${version}; current runtime supports ${SQLITE_RUNTIME_INDEX_SCHEMA_VERSION}`,
		);
	}

	withStoreTransaction(
		database,
		() => {
			database.exec(`
			CREATE TABLE IF NOT EXISTS path_aliases (
				full_path TEXT PRIMARY KEY NOT NULL,
				alias_id TEXT NOT NULL UNIQUE,
				created_at_turn INTEGER NOT NULL
			) STRICT;

			CREATE TABLE IF NOT EXISTS path_alias_meta (
				key TEXT PRIMARY KEY NOT NULL,
				value TEXT NOT NULL
			) STRICT;

			CREATE TABLE IF NOT EXISTS path_alias_scanned (
				fingerprint TEXT PRIMARY KEY NOT NULL
			) STRICT, WITHOUT ROWID;

			PRAGMA user_version = ${SQLITE_RUNTIME_INDEX_SCHEMA_VERSION};
		`);
		},
		"Path alias schema",
	);
}

export interface SqlitePathAliasRow {
	fullPath: string;
	aliasId: string;
	createdAtTurn: number;
}

export interface SqlitePathAliasReadOnlyStore {
	list(): SqlitePathAliasRow[];
	getMeta(key: string): string | undefined;
	close(): void;
}

export interface SqlitePathAliasStore extends SqlitePathAliasReadOnlyStore {
	upsert(row: SqlitePathAliasRow): void;
	/**
	 * One transaction for the whole batch: a large sync can insert thousands of rows,
	 * and one implicit transaction per row means one WAL commit each — seconds of
	 * blocking on slow filesystems (WSL /mnt drives).
	 */
	upsertMany(rows: readonly SqlitePathAliasRow[]): void;
	setMeta(key: string, value: string): void;
	listScanned(): string[];
	insertScanned(fingerprints: readonly string[]): void;
}

/** These statements are shared by the writer and export's read-only connection. */
function preparePathAliasReads(database: SqliteStoreDatabase): Pick<SqlitePathAliasReadOnlyStore, "list" | "getMeta"> {
	const listAll = database.prepare(
		"SELECT full_path, alias_id, created_at_turn FROM path_aliases ORDER BY created_at_turn, alias_id",
	);
	const getMetaStmt = database.prepare("SELECT value FROM path_alias_meta WHERE key = ?");
	return {
		list(): SqlitePathAliasRow[] {
			return listAll.all().map((row) => ({
				fullPath: String(row.full_path),
				aliasId: String(row.alias_id),
				createdAtTurn: Number(row.created_at_turn),
			}));
		},
		getMeta(key: string): string | undefined {
			const record = getMetaStmt.get(key);
			return typeof record?.value === "string" ? record.value : undefined;
		},
	};
}

export function createSqlitePathAliasStore(options: SqliteRuntimeIndexOptions): SqlitePathAliasStore {
	const store = openSqliteStore({
		databasePath: options.databasePath,
		...(options.busyTimeoutMs !== undefined ? { busyTimeoutMs: options.busyTimeoutMs } : {}),
		schemaVersion: SQLITE_RUNTIME_INDEX_SCHEMA_VERSION,
		migrate: (database) => {
			migrateSqliteRuntimeIndex(database);
		},
	});
	const { database } = store;
	try {
		const { list, getMeta } = preparePathAliasReads(database);
		const insert = database.prepare(
			"INSERT INTO path_aliases(full_path, alias_id, created_at_turn) VALUES(?, ?, ?) ON CONFLICT(full_path) DO NOTHING",
		);
		const upsert = (row: SqlitePathAliasRow) => {
			insert.run(row.fullPath, row.aliasId, row.createdAtTurn);
		};
		const setMeta = database.prepare(
			"INSERT INTO path_alias_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
		);
		const listScanned = database.prepare("SELECT fingerprint FROM path_alias_scanned");
		const insertScanned = database.prepare(
			"INSERT INTO path_alias_scanned(fingerprint) VALUES(?) ON CONFLICT DO NOTHING",
		);
		return {
			list,
			upsert,
			upsertMany(rows: readonly SqlitePathAliasRow[]): void {
				if (rows.length === 0) return;
				withStoreTransaction(
					database,
					() => {
						for (const row of rows) upsert(row);
					},
					"Path aliases",
				);
			},
			getMeta,
			setMeta(key: string, value: string): void {
				setMeta.run(key, value);
			},
			listScanned(): string[] {
				return listScanned.all().map((row) => String(row.fingerprint));
			},
			insertScanned(fingerprints: readonly string[]): void {
				if (fingerprints.length === 0) return;
				withStoreTransaction(
					database,
					() => {
						for (const fingerprint of fingerprints) insertScanned.run(fingerprint);
					},
					"Path alias scan",
				);
			},
			close(): void {
				// openSqliteStore performs a best-effort PASSIVE checkpoint (never TRUNCATE) and always disposes.
				store.close();
			},
		};
	} catch (error) {
		try {
			store.close();
		} catch (cleanup) {
			throw new AggregateError([error, cleanup], "SQLite runtime-index construction and cleanup failed");
		}
		throw error;
	}
}

/** An export may inspect another session. It must not create, migrate or checkpoint its index. */
export function openPathAliasStoreReadOnly(
	options: SqliteRuntimeIndexOptions,
): SqlitePathAliasReadOnlyStore | undefined {
	if (!existsSync(options.databasePath)) return undefined;
	const store = openSqliteStore({ ...options, readOnly: true });
	try {
		return {
			...preparePathAliasReads(store.database),
			close: () => store.close(),
		};
	} catch (error) {
		try {
			store.close();
		} catch (cleanup) {
			throw new AggregateError([error, cleanup], "SQLite runtime-index read-only open and cleanup failed");
		}
		throw error;
	}
}
