import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

/** Both base and extended SQLite BUSY (5) and LOCKED (6) errors are retryable. */
export function isSqliteBusy(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const { code, errcode } = error as { code?: unknown; errcode?: unknown };
	if (typeof code === "string" && /^SQLITE_(?:BUSY|LOCKED)(?:_|$)/.test(code)) return true;
	if (typeof errcode !== "number") return false;
	const primary = errcode & 0xff;
	return primary === 5 || primary === 6;
}

export interface SqliteStatement {
	get(...params: unknown[]): Record<string, unknown> | undefined;
	all(...params: unknown[]): Record<string, unknown>[];
	run(...params: unknown[]): unknown;
}

export interface SqliteDatabase {
	exec(sql: string): void;
	prepare(sql: string): SqliteStatement;
	/** Reuse only a fixed query on this connection. Every get/all/run still reads current data. */
	statement(sql: string): SqliteStatement;
	readonly isTransaction: boolean;
	[Symbol.dispose](): void;
}

export interface OpenSqliteDatabaseOptions {
	databasePath: string;
	busyTimeoutMs?: number;
	readOnly?: boolean;
}

type EngineStatement = {
	get: (...params: unknown[]) => unknown;
	all: (...params: unknown[]) => unknown;
	run: (...params: unknown[]) => unknown;
};

type EngineDatabase = {
	exec(sql: string): void;
	prepare(sql: string): EngineStatement;
};

/** Native Bun statement with an optional explicit finalizer. */
export type BunEngineStatement = EngineStatement & { finalize?(): void };

/** Bun connection operations needed to configure and synchronously close the database. */
export type BunEngineDatabase = EngineDatabase & {
	prepare(sql: string): BunEngineStatement;
	close(throwOnError?: boolean): void;
	inTransaction: boolean;
};

function asRow(value: unknown): Record<string, unknown> | undefined {
	if (value === null || value === undefined) return undefined;
	if (typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
	return undefined;
}

function wrapStatement(statement: EngineStatement): SqliteStatement {
	return {
		get(...params: unknown[]) {
			return asRow(statement.get(...params));
		},
		all(...params: unknown[]) {
			const rows = statement.all(...params);
			if (!Array.isArray(rows)) return [];
			return rows.flatMap((row) => {
				const record = asRow(row);
				return record === undefined ? [] : [record];
			});
		},
		run(...params: unknown[]) {
			return statement.run(...params);
		},
	};
}

function wrapDatabase(database: EngineDatabase, isTransaction: () => boolean, dispose: () => void): SqliteDatabase {
	let closed = false;
	let statements: Map<string, SqliteStatement> | undefined;
	return {
		exec(sql: string) {
			database.exec(sql);
		},
		prepare(sql: string) {
			return wrapStatement(database.prepare(sql));
		},
		statement(sql) {
			statements ??= new Map();
			let statement = statements.get(sql);
			if (!statement) {
				statement = this.prepare(sql);
				statements.set(sql, statement);
			}
			return statement;
		},
		get isTransaction() {
			return isTransaction();
		},
		[Symbol.dispose]() {
			if (closed) return;
			dispose();
			statements = undefined;
			closed = true;
		},
	};
}

function isBunRuntime(): boolean {
	return typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
}

/** Configures a Bun connection and finalizes its live statements before releasing the SQLite file handle. */
export function wrapBunDatabase(
	database: BunEngineDatabase,
	options?: Pick<OpenSqliteDatabaseOptions, "busyTimeoutMs">,
): SqliteDatabase {
	const busyTimeoutMs = options?.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
	try {
		if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0)
			throw new RangeError("SQLite busyTimeoutMs must be a non-negative integer");
		database.exec(`PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${busyTimeoutMs};`);
	} catch (error) {
		try {
			database.close(true);
		} catch (cleanup) {
			throw new AggregateError([error, cleanup], "Bun SQLite configuration and cleanup failed");
		}
		throw error;
	}
	const liveStatements = new Set<WeakRef<BunEngineStatement>>();
	const statementCleanup = new FinalizationRegistry<WeakRef<BunEngineStatement>>((ref) => liveStatements.delete(ref));
	return wrapDatabase(
		{
			exec: (sql) => database.exec(sql),
			prepare(sql) {
				const statement = database.prepare(sql);
				const ref = new WeakRef(statement);
				liveStatements.add(ref);
				statementCleanup.register(statement, ref, ref);
				return statement;
			},
		},
		() => database.inTransaction,
		() => {
			for (const ref of [...liveStatements]) {
				try {
					ref.deref()?.finalize?.();
				} catch {
					// Retain this statement in case strict close also fails and disposal is retried.
					continue;
				}
				statementCleanup.unregister(ref);
				liveStatements.delete(ref);
			}
			database.close(true);
			for (const ref of liveStatements) statementCleanup.unregister(ref);
			liveStatements.clear();
		},
	);
}

function openBunDatabase(options: OpenSqliteDatabaseOptions): SqliteDatabase {
	const bunSqlite = require("bun:sqlite") as {
		Database: new (filename: string, config?: { readonly?: boolean }) => BunEngineDatabase;
	};
	return wrapBunDatabase(
		new bunSqlite.Database(options.databasePath, options.readOnly ? { readonly: true } : undefined),
		options,
	);
}

function openNodeDatabase(options: OpenSqliteDatabaseOptions): SqliteDatabase {
	const specifier = ["node", "sqlite"].join(":");
	const nodeSqlite = require(specifier) as {
		DatabaseSync: new (
			filename: string,
			sqliteOptions?: { enableForeignKeyConstraints?: boolean; timeout?: number; readOnly?: boolean },
		) => EngineDatabase & { readonly isTransaction: boolean; [Symbol.dispose](): void };
	};
	const database = new nodeSqlite.DatabaseSync(options.databasePath, {
		enableForeignKeyConstraints: true,
		...(options.readOnly ? { readOnly: true } : {}),
		timeout: options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS,
	});
	return wrapDatabase(
		database,
		() => database.isTransaction,
		() => {
			database[Symbol.dispose]();
		},
	);
}

export function openSqliteDatabase(options: OpenSqliteDatabaseOptions): SqliteDatabase {
	return isBunRuntime() ? openBunDatabase(options) : openNodeDatabase(options);
}

/** One synchronous transaction; read snapshots defer locking, and a failed rollback retains both errors. */
export function withSqliteTransaction<T>(
	database: SqliteDatabase,
	run: () => T,
	label: string,
	mode: "read" | "write" = "write",
): T {
	database.exec(mode === "read" ? "BEGIN" : "BEGIN IMMEDIATE");
	try {
		const result = run();
		database.exec("COMMIT");
		return result;
	} catch (error) {
		if (database.isTransaction) {
			try {
				database.exec("ROLLBACK");
			} catch (rollback) {
				throw new AggregateError([error, rollback], `${label} transaction and rollback failed`);
			}
		}
		throw error;
	}
}

/** Retain a connection only after its owner's entire construction, including statement preparation, succeeds. */
export function constructSqliteDatabase<T>(
	options: OpenSqliteDatabaseOptions,
	build: (database: SqliteDatabase) => T,
): T {
	const database = openSqliteDatabase(options);
	try {
		return build(database);
	} catch (error) {
		try {
			database[Symbol.dispose]();
		} catch (cleanup) {
			throw new AggregateError([error, cleanup], "SQLite construction and cleanup failed");
		}
		throw error;
	}
}
