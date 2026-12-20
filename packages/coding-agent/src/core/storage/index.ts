/**
 * Layer 1 storage barrel: unified SQLite store setup and append-only usage ledger.
 */

export {
	ensureSessionUsageLedgerSchema,
	formatLedgerModelKey,
	formatUtcDay,
	isSqliteStoreBusy,
	openSqliteStore,
	parseLedgerModelKey,
	readSqliteUserVersion,
	SESSION_USAGE_LEDGER_SCHEMA_SQL,
	SESSION_USAGE_LEDGER_SCHEMA_VERSION,
	SessionUsageLedger,
	type SessionUsageLedgerDeltaRow,
	type SessionUsageLedgerKind,
	type SessionUsageLedgerProactivitySpend,
	type SessionUsageLedgerSourceRow,
	type SessionUsageLedgerTotals,
	type SqliteStoreDatabase,
	type SqliteStoreHandle,
	type SqliteStoreOptions,
	type SqliteStoreStatement,
	withStoreTransaction,
} from "./sqlite-store.ts";
