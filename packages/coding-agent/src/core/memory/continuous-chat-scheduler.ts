import { existsSync } from "node:fs";
import { harnessLog } from "../../kernel/harness-log.ts";
import { constructSqliteDatabase, type SqliteDatabase, withSqliteTransaction } from "../context/sqlite-database.ts";
import { hasOnlyKeys, isNonNegativeSafeInteger, isPlainRecord } from "../util/value-guards.ts";
import { ContinuousChatCorruptError } from "./continuous-chat-index.ts";
import type { LegacyQueueEntry, LegacyQueueHeader } from "./continuous-chat-queue-import.ts";
import {
	continuousChatNodeContextEnd,
	continuousChatNodeEnd,
	parseContinuousChatNodeCoordinate,
} from "./continuous-chat-tree.ts";
import {
	CONTINUOUS_CHAT_MAX_CONCURRENT_COMPACTIONS,
	CONTINUOUS_CHAT_MAX_FAILURE_REASON_CHARACTERS,
	type ContinuousChatClaimScope,
	type ContinuousChatWorkAbandonment,
	type ContinuousChatWorkItem,
	endsInCurrentRange,
} from "./continuous-chat-work-queue.ts";

export interface ContinuousChatClaim extends ContinuousChatWorkItem {
	claimId: number;
	projectionRevision?: number;
}

interface SchedulerMeta {
	revision: number;
	generation: number;
	totalMessages: number;
	nextLeaf: number;
	sequence: number;
	leafRetryNext: boolean;
	parentRetryNext: boolean;
	origin: "fresh" | "legacy-replay-v1";
	sourceDigest: string;
}

export interface ContinuousChatSchedulerSnapshot extends SchedulerMeta {
	running: ContinuousChatClaim[];
	builtLeafPrefix: number;
}

interface WorkRow {
	level: number;
	ordinal: number;
	status: "ready" | "running" | "blocked";
	sequence: number;
	claimId: number;
	attempts: number;
	retryAfter: number;
	reason: string | null;
	lastAction: "release" | "fail" | null;
}

/** Schema 2 orders deferred work by context endpoint (see `continuousChatNodeContextEnd`); schema 1 ordered it by arrival. */
const SCHEDULER_SCHEMA_VERSION = 4;
/**
 * A failed node is eligible again only after this many more arrivals (messages and turn starts), doubling with each
 * failure up to the cap, and only for a bounded number of attempts: past it the node waits for a configuration change or
 * an explicit retry. Retrying on every single arrival bought thousands of unpaid claims and unbounded paid retries.
 */
const RETRY_BACKOFF_ARRIVALS = 8;
const RETRY_BACKOFF_CAP_ARRIVALS = 2048;
const MAX_RETRY_ATTEMPTS = 6;

function retryBackoff(attempts: number): number {
	return Math.min(RETRY_BACKOFF_ARRIVALS * 2 ** Math.max(0, attempts - 1), RETRY_BACKOFF_CAP_ARRIVALS);
}

/** Successful claims between coarse progress lines. */
const CLAIM_LOG_INTERVAL = 64;

const RECOVERY_SCHEMA_SQL = `
	CREATE TABLE IF NOT EXISTS recovery_only (level INTEGER NOT NULL, ordinal INTEGER NOT NULL, PRIMARY KEY(level,ordinal)) STRICT, WITHOUT ROWID;
	CREATE TABLE IF NOT EXISTS recovery_configuration (id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL) STRICT;
`;

/**
 * Version of the length rule that decides whether a node fails. Rule 1 (no marker stored) failed a node whose shortest
 * reply stayed over the node maximum and parked it; rule 2 cuts that reply to fit, so nothing fails for length.
 * Rule 3 lets adjacent tool leaves merge locally. Keep the original marker column so older builds can read the queue.
 */
const COMPACTION_RULE_VERSION = 3;
const COMPACTION_RULE_SCHEMA_SQL =
	"CREATE TABLE IF NOT EXISTS scheduler_rules (id INTEGER PRIMARY KEY CHECK(id=1), length_rule INTEGER NOT NULL) STRICT;";
/** Start of the failure reason that rule 1 recorded for an overflowing node. */
const LEGACY_OVERFLOW_REASON_PATTERN = "Shortest compaction reply was %";

/** SQL form of `continuousChatNodeContextEnd`. The claim indexes and every claim ORDER BY spell it identically. */
const CONTEXT_END_SQL = "(CASE WHEN level=0 THEN ordinal ELSE (ordinal+1)<<level END)";

/**
 * Every claim reads at most one row per class from one of these indexes: fresh and released work in context order,
 * failed work in order of the generation it failed in. Nothing sorts or scans the backlog.
 */
const CLAIM_INDEX_SQL = `
	CREATE INDEX IF NOT EXISTS candidate ON work(kind,status,retry_after,sequence);
	CREATE INDEX IF NOT EXISTS fresh_by_context ON work(kind,status,attempts,${CONTEXT_END_SQL},level DESC);
	CREATE INDEX IF NOT EXISTS active_claim ON work(status,sequence);
	CREATE INDEX IF NOT EXISTS ready_retry_by_context ON work(kind,${CONTEXT_END_SQL},level DESC) WHERE status='ready' AND attempts>0;
`;

// Unclassified and deterministic work share lane 0. A held dispatch can skip lane 1 using the index,
// without repeatedly scanning a prefix of deferred model work.
const LOCAL_CLAIM_INDEX_SQL = `
	CREATE INDEX IF NOT EXISTS local_ready ON work(lane,kind,${CONTEXT_END_SQL},level DESC)
		WHERE status='ready' AND attempts=0;
	CREATE INDEX IF NOT EXISTS local_retry ON work(lane,kind,${CONTEXT_END_SQL},level DESC)
		WHERE status='ready' AND attempts>0;
	CREATE INDEX IF NOT EXISTS local_blocked ON work(lane,kind,retry_after,sequence)
		WHERE status='blocked' AND attempts<${MAX_RETRY_ATTEMPTS};
`;

/** Rows changed by the statement that `run` executed (the SQLite changes count). */
function changesOf(result: unknown): number {
	return typeof result === "object" && result !== null && "changes" in result && typeof result.changes === "number"
		? result.changes
		: 0;
}

/** Whether `a` is built before `b`: earlier context endpoint first, and at a tie the merge (higher level) first. */
function precedes(a: ContinuousChatWorkItem, b: ContinuousChatWorkItem): boolean {
	const left = continuousChatNodeContextEnd(a);
	const right = continuousChatNodeContextEnd(b);
	return left < right || (left === right && a.level > b.level);
}

function decodeWork(row: Record<string, unknown> | undefined): WorkRow | undefined {
	if (!row) return undefined;
	const coordinate = parseContinuousChatNodeCoordinate({ level: row.level, ordinal: row.ordinal });
	if (
		!coordinate ||
		row.kind !== (coordinate.level === 0 ? 0 : 1) ||
		!isNonNegativeSafeInteger(row.sequence) ||
		!isNonNegativeSafeInteger(row.claim_id) ||
		!isNonNegativeSafeInteger(row.attempts) ||
		typeof row.retry_after !== "number" ||
		!Number.isSafeInteger(row.retry_after) ||
		row.retry_after < -1 ||
		!["ready", "running", "blocked"].includes(String(row.status)) ||
		(row.reason !== null && typeof row.reason !== "string") ||
		(typeof row.reason === "string" &&
			(!row.reason || Array.from(row.reason).length > CONTINUOUS_CHAT_MAX_FAILURE_REASON_CHARACTERS)) ||
		(row.status === "running" && (row.claim_id === 0 || row.attempts === 0)) ||
		(row.status === "blocked" && (row.last_action !== "fail" || row.reason === null || row.retry_after < 0)) ||
		(row.last_action !== null && row.last_action !== "release" && row.last_action !== "fail")
	)
		throw new Error("Invalid ICM scheduler row");
	return {
		...coordinate,
		status: row.status as WorkRow["status"],
		sequence: row.sequence,
		claimId: row.claim_id,
		attempts: row.attempts,
		retryAfter: row.retry_after,
		reason: row.reason as string | null,
		lastAction: row.last_action as WorkRow["lastAction"],
	};
}

/** SQLite owns deferred work; ordinary queries are bounded independently of backlog size. */
export class ContinuousChatScheduler {
	private readonly db: SqliteDatabase;
	private readonly path: string;
	private readonly sql: SqliteDatabase["statement"];
	private claimCount = 0;

	private constructor(db: SqliteDatabase, path: string) {
		this.db = db;
		this.sql = db.statement.bind(db);
		this.path = path;
	}

	static open(path: string, create: boolean): ContinuousChatScheduler {
		if (!create && !existsSync(path))
			throw new ContinuousChatCorruptError(path, "Committed scheduler database is missing");
		try {
			return constructSqliteDatabase({ databasePath: path }, (db) => {
				db.exec(
					"PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-2048; PRAGMA mmap_size=0;",
				);
				const version = db.prepare("PRAGMA user_version").get()?.user_version;
				// Older schemas migrate atomically; an empty file is valid only when creating.
				if (
					version !== SCHEDULER_SCHEMA_VERSION &&
					version !== 3 &&
					version !== 2 &&
					version !== 1 &&
					!(version === 0 && create)
				)
					throw new ContinuousChatCorruptError(path, "Unsupported ICM scheduler schema");
				if (version === 0)
					withSqliteTransaction(
						db,
						() => {
							// Another process may have created the scheduler between the unlocked version read and this lock.
							if (db.prepare("PRAGMA user_version").get()?.user_version !== 0) return;
							db.exec(`
				CREATE TABLE IF NOT EXISTS meta (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL) STRICT;
				CREATE TABLE IF NOT EXISTS work (
				 level INTEGER NOT NULL, ordinal INTEGER NOT NULL, kind INTEGER NOT NULL CHECK(kind IN(0,1)),
				 status TEXT NOT NULL CHECK(status IN('ready','running','blocked')), sequence INTEGER NOT NULL,
				 claim_id INTEGER NOT NULL, attempts INTEGER NOT NULL, retry_after INTEGER NOT NULL,
				 lane INTEGER NOT NULL DEFAULT 0 CHECK(lane IN(0,1)),
				 reason TEXT, last_action TEXT CHECK(last_action IS NULL OR last_action IN('release','fail')),
				 PRIMARY KEY(level,ordinal), CHECK(level>=0 AND level<=52 AND ordinal>=0),
				 CHECK(sequence>=0 AND claim_id>=0 AND attempts>=0 AND retry_after>=-1), CHECK(reason IS NULL OR length(reason)<=512)
				) STRICT, WITHOUT ROWID;
				${CLAIM_INDEX_SQL}
				${LOCAL_CLAIM_INDEX_SQL}
				${RECOVERY_SCHEMA_SQL}
				CREATE TABLE IF NOT EXISTS legacy_half (level INTEGER NOT NULL, ordinal INTEGER NOT NULL, PRIMARY KEY(level,ordinal)) STRICT, WITHOUT ROWID;
				PRAGMA user_version=${SCHEDULER_SCHEMA_VERSION};
			`);
						},
						"ICM scheduler initialization",
					);
				const scheduler = new ContinuousChatScheduler(db, path);
				if (version === 1 || version === 2 || version === 3)
					scheduler.transaction(() => {
						// Another process may have migrated the file between the unlocked version read and this lock.
						const locked = db.prepare("PRAGMA user_version").get()?.user_version;
						if (locked === SCHEDULER_SCHEMA_VERSION) return;
						if (locked === 1) scheduler.migrateFromSchema1();
						db.exec(RECOVERY_SCHEMA_SQL);
						db.exec("ALTER TABLE work ADD COLUMN lane INTEGER NOT NULL DEFAULT 0 CHECK(lane IN(0,1));");
						db.exec(LOCAL_CLAIM_INDEX_SQL);
						db.exec(`PRAGMA user_version=${SCHEDULER_SCHEMA_VERSION}`);
					});
				scheduler.applyCompactionRules();
				if (version !== SCHEDULER_SCHEMA_VERSION)
					harnessLog.info("memory", version === 0 ? "chat scheduler created" : "chat scheduler migrated", {
						from: version,
						to: SCHEDULER_SCHEMA_VERSION,
					});
				return scheduler;
			});
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			harnessLog.warn("memory", "chat scheduler could not open", () => ({
				busy: /locked|busy/i.test(reason),
				reason,
			}));
			throw error;
		}
	}

	close(): void {
		try {
			this.db.exec("PRAGMA wal_checkpoint(PASSIVE);");
		} catch {}
		this.db[Symbol.dispose]();
	}
	private storedCompactionRule(): number {
		if (!this.sql("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='scheduler_rules'").get())
			return 1;
		const stored = this.sql("SELECT length_rule FROM scheduler_rules WHERE id=1").get()?.length_rule;
		return isNonNegativeSafeInteger(stored) ? stored : 1;
	}
	/**
	 * Apply each changed compaction rule once. A previous build could defer even a pair of tool leaves to the model
	 * lane. Return those candidates to local classification without changing claims, attempts or failure eligibility.
	 */
	private applyCompactionRules(): void {
		if (this.storedCompactionRule() >= COMPACTION_RULE_VERSION) return;
		let released = 0;
		this.transaction(() => {
			this.db.exec(COMPACTION_RULE_SCHEMA_SQL);
			const previous = this.storedCompactionRule();
			if (previous >= COMPACTION_RULE_VERSION) return;
			if (previous < 2) {
				this.sql(
					"DELETE FROM recovery_only WHERE (level,ordinal) IN (SELECT level,ordinal FROM work WHERE status='blocked' AND reason LIKE ?)",
				).run(LEGACY_OVERFLOW_REASON_PATTERN);
				released = changesOf(
					this.sql(
						"UPDATE work SET status='ready',attempts=1,retry_after=-1,last_action='release',reason=NULL WHERE status='blocked' AND reason LIKE ?",
					).run(LEGACY_OVERFLOW_REASON_PATTERN),
				);
			}
			const reclassified = changesOf(this.sql("UPDATE work SET lane=0 WHERE level=1 AND lane=1").run());
			if (released || reclassified) this.advance(this.meta());
			this.sql(
				"INSERT INTO scheduler_rules VALUES(1,?) ON CONFLICT(id) DO UPDATE SET length_rule=excluded.length_rule",
			).run(COMPACTION_RULE_VERSION);
		});
		if (released > 0)
			harnessLog.info("memory", "chat work parked by an earlier length rule released for retry", {
				count: released,
			});
	}
	prepareMigrationMove(): void {
		if (this.db.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete")
			throw new Error("Cannot checkpoint provisional scheduler");
	}
	/**
	 * Schema 1 claimed leaves before parents by arrival order and kept a leaf-preference counter in its metadata. Inside the
	 * caller's write transaction this replaces its claim indexes with the context-ordered ones and drops the counter. Rows, claims, retry
	 * state and the authority marker are untouched.
	 */
	private migrateFromSchema1(): void {
		this.db.exec("DROP INDEX IF EXISTS fresh_candidate; DROP INDEX IF EXISTS ready_retry;");
		this.db.exec(CLAIM_INDEX_SQL);
		const body = this.sql("SELECT body FROM meta WHERE id=1").get()?.body;
		if (typeof body === "string") {
			const value: unknown = JSON.parse(body);
			if (!isPlainRecord(value)) throw new ContinuousChatCorruptError(this.path, "Invalid scheduler metadata");
			const { leafStreak: _leafStreak, ...meta } = value;
			this.sql("UPDATE meta SET body=? WHERE id=1").run(JSON.stringify(meta));
		}
	}
	private transaction<T>(run: () => T): T {
		return withSqliteTransaction(this.db, run, "ICM scheduler");
	}
	private revise<T>(change: (meta: SchedulerMeta) => T): T {
		return this.transaction(() => {
			const meta = this.meta();
			const result = change(meta);
			this.advance(meta);
			return result;
		});
	}
	private meta(): SchedulerMeta {
		const body = this.sql("SELECT body FROM meta WHERE id=1").get()?.body;
		if (typeof body !== "string") throw new ContinuousChatCorruptError(this.path, "ICM scheduler is not initialized");
		const value: unknown = JSON.parse(body);
		if (
			!isPlainRecord(value) ||
			!hasOnlyKeys(value, [
				"revision",
				"generation",
				"totalMessages",
				"nextLeaf",
				"sequence",
				"leafRetryNext",
				"parentRetryNext",
				"origin",
				"sourceDigest",
			]) ||
			!["revision", "generation", "totalMessages", "nextLeaf", "sequence"].every((key) =>
				isNonNegativeSafeInteger(value[key]),
			) ||
			typeof value.leafRetryNext !== "boolean" ||
			typeof value.parentRetryNext !== "boolean" ||
			(value.origin !== "fresh" && value.origin !== "legacy-replay-v1") ||
			typeof value.sourceDigest !== "string" ||
			!/^(fresh|[a-f0-9]{64})$/.test(value.sourceDigest) ||
			(value.nextLeaf as number) > (value.totalMessages as number)
		)
			throw new ContinuousChatCorruptError(this.path, "Invalid scheduler metadata");
		return value as unknown as SchedulerMeta;
	}
	private advance(meta: SchedulerMeta): void {
		meta.revision++;
		this.save(meta);
	}
	private save(meta: SchedulerMeta): void {
		if (![meta.revision, meta.generation, meta.sequence].every(isNonNegativeSafeInteger))
			throw new RangeError("ICM scheduler counters overflowed");
		this.sql("INSERT INTO meta(id,body) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body").run(
			JSON.stringify(meta),
		);
	}
	private row(item: ContinuousChatWorkItem): WorkRow | undefined {
		return decodeWork(this.sql("SELECT * FROM work WHERE level=? AND ordinal=?").get(item.level, item.ordinal));
	}
	/** Publication cannot complete a replacement claim at the same coordinate. */
	ownsClaim(claim: ContinuousChatClaim): boolean {
		const row = this.row(claim);
		return row?.status === "running" && row.claimId === claim.claimId;
	}
	private insert(item: ContinuousChatWorkItem, sequence: number): void {
		this.sql(
			"INSERT INTO work(level,ordinal,kind,status,sequence,claim_id,attempts,retry_after,reason,last_action) VALUES(?,?,?,'ready',?,0,0,-1,NULL,NULL) ON CONFLICT(level,ordinal) DO NOTHING",
		).run(item.level, item.ordinal, item.level === 0 ? 0 : 1, sequence);
	}

	/**
	 * Only an unpublished database may be reset; caller holds legacy authority until finishImport commits. The length-rule
	 * marker is cleared too, so the published database applies the rule to the failures it imported.
	 */
	beginImport(): void {
		this.transaction(() => {
			this.db.exec(
				"DELETE FROM recovery_only; DELETE FROM recovery_configuration; DELETE FROM scheduler_rules; DELETE FROM work; DELETE FROM legacy_half; DELETE FROM meta;",
			);
		});
	}
	importBatch(entries: readonly LegacyQueueEntry[], firstSequence: number): void {
		this.transaction(() => {
			for (const [index, entry] of entries.entries()) {
				if (entry.list === "halfBuilt") {
					this.sql("INSERT INTO legacy_half VALUES(?,?)").run(entry.item.level, entry.item.ordinal);
					continue;
				}
				this.sql(
					"INSERT INTO work(level,ordinal,kind,status,sequence,claim_id,attempts,retry_after,reason,last_action) VALUES(?,?,?,?,?,?,?,?,?,?)",
				).run(
					entry.item.level,
					entry.item.ordinal,
					entry.item.level === 0 ? 0 : 1,
					entry.list === "blocked" ? "blocked" : "ready",
					firstSequence + index,
					0,
					entry.list === "blocked" ? 1 : 0,
					entry.blocked?.retryAfterGeneration ?? -1,
					entry.blocked?.reason ?? null,
					entry.list === "blocked" ? "fail" : null,
				);
			}
		});
	}

	/** Migration scans pages only; no normal scheduler operation enumerates the backlog. */
	*importCoordinates(half: boolean): Generator<ContinuousChatWorkItem> {
		let level = -1,
			ordinal = -1;
		for (;;) {
			const rows = half
				? this.sql(
						"SELECT level,ordinal FROM legacy_half WHERE (level,ordinal)>(?,?) ORDER BY level,ordinal LIMIT 256",
					).all(level, ordinal)
				: this.sql(
						"SELECT level,ordinal FROM work WHERE (level,ordinal)>(?,?) ORDER BY level,ordinal LIMIT 256",
					).all(level, ordinal);
			if (!rows.length) return;
			for (const row of rows) {
				const item = parseContinuousChatNodeCoordinate(row);
				if (!item) throw new ContinuousChatCorruptError(this.path, "Invalid imported coordinate");
				level = item.level;
				ordinal = item.ordinal;
				yield item;
			}
		}
	}
	finishImport(header: LegacyQueueHeader, sequence: number, sourceDigest: string): void {
		const invalid =
			this.sql(`SELECT 1 FROM legacy_half h WHERE EXISTS(SELECT 1 FROM work w WHERE w.level=h.level AND w.ordinal=h.ordinal)
		 OR EXISTS(SELECT 1 FROM legacy_half s WHERE s.level=h.level AND s.ordinal=h.ordinal+CASE WHEN h.ordinal%2=0 THEN 1 ELSE -1 END)
		 OR EXISTS(SELECT 1 FROM work p WHERE p.level=h.level+1 AND p.ordinal=h.ordinal/2)
		 OR EXISTS(SELECT 1 FROM legacy_half p WHERE p.level=h.level+1 AND p.ordinal=h.ordinal/2) LIMIT 1`).get();
		if (invalid) throw new ContinuousChatCorruptError(this.path, "Contradictory legacy half-built ownership");
		if (
			this.sql(
				"SELECT 1 FROM work p JOIN work c ON c.level=p.level-1 AND c.ordinal IN(p.ordinal*2,p.ordinal*2+1) LIMIT 1",
			).get() ||
			this.sql(
				"SELECT 1 FROM work p JOIN legacy_half c ON c.level=p.level-1 AND c.ordinal IN(p.ordinal*2,p.ordinal*2+1) LIMIT 1",
			).get()
		)
			throw new ContinuousChatCorruptError(this.path, "Legacy parent overlaps its child");
		const leaves = this.sql("SELECT count(*) AS n FROM work WHERE level=0").get()?.n;
		if (
			typeof leaves !== "number" ||
			leaves > CONTINUOUS_CHAT_MAX_CONCURRENT_COMPACTIONS ||
			(header.nextLeaf !== header.totalMessages && leaves !== CONTINUOUS_CHAT_MAX_CONCURRENT_COMPACTIONS)
		)
			throw new ContinuousChatCorruptError(this.path, "Invalid legacy leaf window");
		if (this.sql("SELECT 1 FROM work WHERE status='blocked' AND retry_after<>? LIMIT 1").get(header.generation))
			throw new ContinuousChatCorruptError(this.path, "Invalid legacy failure generation");
		for (const half of [false, true])
			for (const item of this.importCoordinates(half))
				if (continuousChatNodeEnd(item) > header.nextLeaf)
					throw new ContinuousChatCorruptError(this.path, "Legacy work exceeds admitted messages");
		this.transaction(() => {
			this.save({ ...header, sequence, leafRetryNext: false, parentRetryNext: false, sourceDigest });
			this.db.exec("DELETE FROM legacy_half");
		});
	}
	initialize(totalMessages = 0): void {
		this.transaction(() =>
			this.save({
				revision: 0,
				generation: 0,
				totalMessages,
				nextLeaf: totalMessages,
				sequence: 0,
				leafRetryNext: false,
				parentRetryNext: false,
				origin: totalMessages === 0 ? "fresh" : "legacy-replay-v1",
				sourceDigest: "fresh",
			}),
		);
	}
	enqueue(items: readonly ContinuousChatWorkItem[]): void {
		this.revise((meta) => {
			for (const item of items) this.insert(item, ++meta.sequence);
		});
	}

	snapshot(): ContinuousChatSchedulerSnapshot {
		const meta = this.meta();
		const running = this.sql("SELECT * FROM work WHERE status='running' ORDER BY sequence LIMIT 9")
			.all()
			.map((row) => {
				const work = decodeWork(row)!;
				return { level: work.level, ordinal: work.ordinal, claimId: work.claimId };
			});
		if (running.length > CONTINUOUS_CHAT_MAX_CONCURRENT_COMPACTIONS)
			throw new ContinuousChatCorruptError(this.path, "Too many active scheduler claims");
		const minimum = this.sql("SELECT ordinal FROM work WHERE level=0 ORDER BY ordinal LIMIT 1").get()?.ordinal;
		if (minimum !== undefined && !isNonNegativeSafeInteger(minimum))
			throw new ContinuousChatCorruptError(this.path, "Invalid pending leaf");
		return { ...meta, running, builtLeafPrefix: Math.min(meta.nextLeaf, minimum ?? meta.nextLeaf) };
	}
	arrival(totalMessages?: number, recoveryKey?: string, forceRecovery = false): void {
		let unparked = 0;
		this.transaction(() => {
			const meta = this.meta();
			const previous = this.sql("SELECT identity FROM recovery_configuration WHERE id=1").get()?.identity;
			if (forceRecovery || (recoveryKey !== undefined && recoveryKey !== previous)) {
				unparked = changesOf(
					this.sql(
						"UPDATE work SET retry_after=? WHERE (level,ordinal) IN (SELECT level,ordinal FROM recovery_only)",
					).run(meta.generation),
				);
				this.sql("DELETE FROM recovery_only").run();
				// A configuration change or an explicit retry gives nodes that used up their attempts one more.
				this.sql("UPDATE work SET attempts=1,retry_after=? WHERE status='blocked' AND attempts>=?").run(
					meta.generation,
					MAX_RETRY_ATTEMPTS,
				);
				if (recoveryKey !== undefined)
					this.sql(
						"INSERT INTO recovery_configuration VALUES(1,?) ON CONFLICT(id) DO UPDATE SET identity=excluded.identity",
					).run(recoveryKey);
			}
			const count = totalMessages ?? meta.totalMessages;
			if (!isNonNegativeSafeInteger(count) || count < meta.totalMessages)
				throw new RangeError("Message count must not decrease");
			if (totalMessages !== undefined && count === meta.totalMessages) return;
			meta.generation += totalMessages === undefined ? 1 : count - meta.totalMessages;
			meta.totalMessages = count;
			this.advance(meta);
		});
		if (unparked > 0)
			harnessLog.info("memory", "parked chat work released for retry", {
				count: unparked,
				reason: forceRecovery ? "retry" : "configuration changed",
			});
	}
	/**
	 * The head of one class of one kind, from an index. Never-attempted work and released work come in context order
	 * (earliest endpoint, a merge first at a tie). Failed work, once a later generation makes it eligible, comes oldest
	 * failure first, behind released work.
	 */
	private candidate(
		kind: number,
		retry: boolean,
		generation: number,
		scope: ContinuousChatClaimScope,
	): WorkRow | undefined {
		const localOnly = scope === "local";
		const current = typeof scope === "object";
		// The indexed endpoint of a leaf is its id. A merge ends one past its last id.
		const filter = localOnly ? "AND lane=0" : current ? `AND ${CONTEXT_END_SQL}>=? AND ${CONTEXT_END_SQL}<?` : "";
		const parameters = current ? [kind, scope.firstMessage + kind, scope.end + kind] : [kind];
		const freshIndex = localOnly ? "local_ready" : "fresh_by_context";
		const retryIndex = localOnly ? "local_retry" : "ready_retry_by_context";
		const blockedIndex = localOnly ? "local_blocked" : "candidate";
		const order = `ORDER BY ${CONTEXT_END_SQL},level DESC LIMIT 1`;
		if (!retry)
			return decodeWork(
				this.sql(
					`SELECT * FROM work INDEXED BY ${freshIndex} WHERE kind=? AND status='ready' AND attempts=0 ${filter} ${order}`,
				).get(...parameters),
			);
		const ready = decodeWork(
			this.sql(
				`SELECT * FROM work INDEXED BY ${retryIndex} WHERE kind=? AND status='ready' AND attempts>0 ${filter} ${order}`,
			).get(...parameters),
		);
		if (ready) return ready;
		// Failed rows are indexed by generation, not endpoint. Inspect only the head and preserve retry order.
		const blocked = decodeWork(
			this.sql(
				`SELECT * FROM work INDEXED BY ${blockedIndex} WHERE kind=? AND status='blocked' AND retry_after<? AND attempts<${MAX_RETRY_ATTEMPTS} ${localOnly ? filter : ""} ORDER BY retry_after,sequence LIMIT 1`,
			).get(kind, generation),
		);
		return blocked && current && !endsInCurrentRange(blocked, scope) ? undefined : blocked;
	}
	/**
	 * Claims the selected kind candidate whose context endpoint is earliest, a merge before a leaf at a tie. Each kind
	 * first names its candidate: fresh and retry work alternate within the kind. The two kinds' candidates
	 * are then compared by endpoint, so the selected parent candidate precedes a selected leaf with a later or equal
	 * endpoint. Retry-class selection is not a global chronological order over every eligible row.
	 */
	claim(scope: ContinuousChatClaimScope = "all"): ContinuousChatClaim | undefined {
		return this.select(scope, "claim");
	}

	peekLocal(): ContinuousChatWorkItem | undefined {
		return this.select("local", "peek");
	}

	deferModelWork(): void {
		this.select("local", "defer");
	}

	private select(scope: ContinuousChatClaimScope, mode: "claim"): ContinuousChatClaim | undefined;
	private select(scope: "local", mode: "peek" | "defer"): ContinuousChatWorkItem | undefined;
	private select(
		scope: ContinuousChatClaimScope,
		mode: "claim" | "peek" | "defer",
	): ContinuousChatWorkItem | undefined {
		const claim = this.transaction((): ContinuousChatWorkItem | ContinuousChatClaim | undefined => {
			const snapshot = this.snapshot();
			const { running: _running, builtLeafPrefix: _built, ...meta } = snapshot;
			if (snapshot.running.length >= CONTINUOUS_CHAT_MAX_CONCURRENT_COMPACTIONS) return undefined;
			const retryLeaf = this.candidate(0, true, meta.generation, scope);
			const storedLeaf = this.candidate(0, false, meta.generation, scope);
			const next = { level: 0, ordinal: meta.nextLeaf };
			const admit =
				meta.nextLeaf < meta.totalMessages && (typeof scope !== "object" || endsInCurrentRange(next, scope));
			const freshLeaf = storedLeaf ?? (admit ? next : undefined);
			const leaf = retryLeaf && (!freshLeaf || meta.leafRetryNext) ? retryLeaf : freshLeaf;
			const freshParent = this.candidate(1, false, meta.generation, scope);
			const retryParent = this.candidate(1, true, meta.generation, scope);
			const parent = meta.parentRetryNext ? (retryParent ?? freshParent) : (freshParent ?? retryParent);
			let selected: ContinuousChatWorkItem;
			let row: WorkRow | undefined;
			if (parent && (!leaf || precedes(parent, leaf))) {
				row = parent;
				selected = parent;
				meta.parentRetryNext = parent === freshParent;
			} else if (leaf === retryLeaf && retryLeaf) {
				row = retryLeaf;
				selected = retryLeaf;
				meta.leafRetryNext = false;
			} else if (leaf) {
				if (storedLeaf) {
					selected = storedLeaf;
					row = storedLeaf;
				} else {
					selected = next;
				}
				meta.leafRetryNext = true;
			} else return undefined;
			if (mode === "peek") return { level: selected.level, ordinal: selected.ordinal };
			if (mode === "defer") {
				if (!row) {
					meta.nextLeaf++;
					this.insert(selected, ++meta.sequence);
					meta.leafRetryNext = snapshot.leafRetryNext;
					this.save(meta);
				}
				this.sql("UPDATE work SET lane=1 WHERE level=? AND ordinal=?").run(selected.level, selected.ordinal);
				return undefined;
			}
			if (!row) {
				meta.nextLeaf++;
				if (this.row(selected)) throw new ContinuousChatCorruptError(this.path, "Unadmitted leaf already has work");
				this.insert(selected, ++meta.sequence);
			}
			if (continuousChatNodeEnd(selected) > meta.nextLeaf)
				throw new ContinuousChatCorruptError(this.path, "Claim exceeds admitted messages");
			const claimId = ++meta.revision;
			this.sql(
				"UPDATE work SET status='running',claim_id=?,attempts=?,last_action=NULL WHERE level=? AND ordinal=?",
			).run(claimId, (row?.attempts ?? 0) + 1, selected.level, selected.ordinal);
			this.save(meta);
			if (++this.claimCount % CLAIM_LOG_INTERVAL === 0)
				harnessLog.debug("memory", "chat work claim progress", () => ({
					claims: this.claimCount,
					generation: meta.generation,
					totalMessages: meta.totalMessages,
					nextLeaf: meta.nextLeaf,
					builtLeafPrefix: snapshot.builtLeafPrefix,
					running: snapshot.running.length,
				}));
			return { level: selected.level, ordinal: selected.ordinal, claimId };
		});
		if (claim && "claimId" in claim)
			harnessLog.debug("memory", "chat work claimed", () => ({
				level: claim.level,
				ordinal: claim.ordinal,
				claimId: claim.claimId,
			}));
		return claim;
	}
	abandon(claim: ContinuousChatClaim, action: ContinuousChatWorkAbandonment): void {
		const reason =
			action.kind === "fail"
				? Array.from(action.reason).slice(0, CONTINUOUS_CHAT_MAX_FAILURE_REASON_CHARACTERS).join("")
				: null;
		if (reason === "") throw new RangeError("Failure needs a reason");
		const settled = this.revise((meta) => {
			const row = this.row(claim);
			if (!row || row.claimId !== claim.claimId) throw new Error("ICM work claim was superseded");
			if (row.status !== "running" && (row.lastAction !== action.kind || row.reason !== reason))
				throw new Error("ICM work disposition does not match retry");
			if (row.status === "running") {
				const recoveryIdentity = this.sql("SELECT identity FROM recovery_configuration WHERE id=1").get()?.identity;
				const waitForRecovery =
					action.kind === "fail" &&
					action.recoveryOnly === true &&
					action.recoveryKey !== undefined &&
					action.recoveryKey.trim().length > 0 &&
					action.recoveryKey === recoveryIdentity;
				if (waitForRecovery)
					this.sql("INSERT INTO recovery_only VALUES(?,?) ON CONFLICT DO NOTHING").run(claim.level, claim.ordinal);
				// A claim reserves one attempt; only a failed disposition spends it. Idempotent replays skip this branch.
				const attempts = action.kind === "release" ? row.attempts - 1 : row.attempts;
				this.sql(
					"UPDATE work SET status=?,sequence=?,retry_after=?,reason=?,last_action=?,attempts=? WHERE level=? AND ordinal=?",
				).run(
					action.kind === "fail" ? "blocked" : "ready",
					++meta.sequence,
					waitForRecovery
						? Number.MAX_SAFE_INTEGER
						: action.kind === "fail"
							? meta.generation + retryBackoff(row.attempts)
							: -1,
					reason,
					action.kind,
					attempts,
					claim.level,
					claim.ordinal,
				);
				return { attempts, waitsForRecovery: waitForRecovery };
			}
			return undefined;
		});
		if (settled !== undefined && action.kind === "fail")
			harnessLog.warn("memory", "chat work parked", () => ({
				level: claim.level,
				ordinal: claim.ordinal,
				attempts: settled.attempts,
				waitsForRecovery: settled.waitsForRecovery,
				reason,
			}));
		else if (settled !== undefined)
			harnessLog.debug("memory", "chat work released", () => ({
				level: claim.level,
				ordinal: claim.ordinal,
				attempts: settled.attempts,
			}));
	}
	complete(item: ContinuousChatWorkItem, parent?: ContinuousChatWorkItem): void {
		this.revise((meta) => {
			this.sql("DELETE FROM work WHERE level=? AND ordinal=?").run(item.level, item.ordinal);
			this.sql("DELETE FROM recovery_only WHERE level=? AND ordinal=?").run(item.level, item.ordinal);
			if (parent) this.insert(parent, ++meta.sequence);
		});
	}
	/** Invalidate all work whose source or causal context may include the changed suffix. Claim counters never rewind. */
	invalidateSuffix(cutoff: number): void {
		if (!isNonNegativeSafeInteger(cutoff)) throw new RangeError("Invalid projection cutoff.");
		const removed = this.revise((meta) => {
			this.sql("DELETE FROM recovery_only WHERE (ordinal+1)*(1<<level)>?").run(cutoff);
			const count = changesOf(this.sql("DELETE FROM work WHERE (ordinal+1)*(1<<level)>?").run(cutoff));
			meta.nextLeaf = Math.min(meta.nextLeaf, cutoff);
			meta.generation++;
			return count;
		});
		harnessLog.info("memory", "chat work after a source change was invalidated", { cutoff, removed });
	}
	recover(): void {
		const requeued = this.revise(() => {
			// Interrupted claims never recorded a failure disposition, so release their reserved attempts once.
			return changesOf(
				this.sql(
					"UPDATE work SET status='ready',attempts=attempts-1,retry_after=-1,last_action='release',reason=NULL WHERE status='running'",
				).run(),
			);
		});
		if (requeued > 0) harnessLog.info("memory", "claimed chat work requeued after a restart", { count: requeued });
	}
}
