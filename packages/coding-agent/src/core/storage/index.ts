/**
 * Layer 1 storage barrel: unified SQLite store setup, append-only usage ledger, and bounded
 * in-process session projection pub-sub bus.
 */

export {
	type SessionLedgerUpdatedEvent,
	SessionProjectionBus,
	type SessionProjectionBusOptions,
	type SessionProjectionEventMap,
	type SessionProjectionListener,
	type SessionProjectionRecentEntry,
	type SessionUsageDeltaEvent,
	type SessionUsageReconciledEvent,
	sessionProjectionBus,
} from "./session-projection-bus.ts";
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
