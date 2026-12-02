import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { constructSqliteDatabase } from "../src/core/context/sqlite-database.ts";
import {
	maybePruneDecisionLedger,
	pruneDecisionLedger,
} from "../src/core/operator-projection/decision-ledger-retention.ts";
import { DecisionLedgerStore } from "../src/core/operator-projection/decision-ledger-store.ts";
import { initializeVerificationCalibrationSchema } from "../src/core/operator-projection/verification-calibration-store.ts";
import {
	MAX_TOOL_PERFORMANCE_HOSTS,
	pruneToolPerformanceHosts,
	TOOL_PERFORMANCE_TOTAL_BYTES_BUDGET,
	ToolPerformanceStore,
} from "../src/core/tool-selection/tool-performance-store.ts";

it("bounds verification probability observations and calibration history by age and capacity", () => {
	using database = constructSqliteDatabase({ databasePath: ":memory:" }, (db) => {
		initializeVerificationCalibrationSchema(db);
		return db;
	});
	const now = 1_800_000_000_000;
	const day = 86_400_000;
	database
		.prepare(`
		WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM seq WHERE i < 5001)
		INSERT INTO verification_operation_observations
		(id, session_id, candidate_id, tool, local_recovery, bounded_local_read, baseline_admitted, primary_noul, decision, observed_at)
		SELECT 'fixture-' || i, 'fixture', 'fixture', 'bash', 1, 1, 1, 0.9, 'provisional',
			CASE WHEN i = 0 THEN ? ELSE ? + i END FROM seq
	`)
		.run(now - 46 * day, now - 10000);
	database
		.prepare(`
		WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM seq WHERE i < 101)
		INSERT INTO verification_operation_calibrations
		(id, active, provenance, training_rows, heldout_rows, accuracy, false_allow_rate, false_reject_rate, weights_json, created_at)
		SELECT 'fixture-' || i, 0, 'fixture', 8, 4, 1, 0, 0, '{}',
			CASE WHEN i = 0 THEN ? ELSE ? + i END FROM seq
	`)
		.run(now - 181 * day, now - 10000);
	expect(pruneDecisionLedger(database, now).perTable).toMatchObject({
		verification_operation_observations: 2,
		verification_operation_calibrations: 2,
	});
	expect(database.prepare("SELECT COUNT(*) AS count FROM verification_operation_observations").get()?.count).toBe(
		5000,
	);
	expect(database.prepare("SELECT COUNT(*) AS count FROM verification_operation_calibrations").get()?.count).toBe(100);
});

it("prunes expired and over-cap decision ledger rows while preserving recent evidence", () => {
	const db = constructSqliteDatabase({ databasePath: ":memory:" }, (sqlite) => {
		sqlite.exec(`
			CREATE TABLE ledger_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			CREATE TABLE cache_observations (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				session_id TEXT NOT NULL,
				cwd TEXT NOT NULL,
				lane TEXT NOT NULL,
				observed_at INTEGER NOT NULL,
				prompt_tokens INTEGER NOT NULL,
				cache_read_tokens INTEGER NOT NULL,
				prefix_intact TEXT NOT NULL
			);
			CREATE TABLE compaction_outcomes (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				session_id TEXT NOT NULL,
				lane TEXT NOT NULL,
				observed_at INTEGER NOT NULL,
				tokens_before INTEGER NOT NULL,
				tokens_after INTEGER NOT NULL,
				output_tokens INTEGER NOT NULL
			);
		`);
		return sqlite;
	});
	try {
		const now = 1_800_000_000_000;
		const oldMs = now - 60 * 24 * 60 * 60 * 1_000;
		const insertObs = db.prepare(
			"INSERT INTO cache_observations (session_id, cwd, lane, observed_at, prompt_tokens, cache_read_tokens, prefix_intact) VALUES (?, ?, ?, ?, ?, ?, ?)",
		);
		insertObs.run("s-old", "/tmp", "openai/gpt-5", oldMs, 100, 50, "true");
		for (let index = 1; index <= 5; index++) {
			insertObs.run(`s-${index}`, "/tmp", "openai/gpt-5", now - (10 - index) * 1_000, 100, 90, "true");
		}
		db.prepare(
			"INSERT INTO compaction_outcomes (session_id, lane, observed_at, tokens_before, tokens_after, output_tokens) VALUES (?, ?, ?, ?, ?, ?)",
		).run("s-keep", "openai/gpt-5", now - 10_000, 50_000, 5_000, 400);

		const report = pruneDecisionLedger(db, now, {
			defaultMaxAgeMs: 45 * 24 * 60 * 60 * 1_000,
			pruneIntervalMs: 6 * 60 * 60 * 1_000,
			tables: [
				{
					table: "cache_observations",
					timestampColumn: "observed_at",
					maxAgeMs: 45 * 24 * 60 * 60 * 1_000,
					maxRows: 3,
				},
				{
					table: "compaction_outcomes",
					timestampColumn: "observed_at",
					maxAgeMs: 90 * 24 * 60 * 60 * 1_000,
					maxRows: 10,
				},
			],
		});

		expect(report.deletedRows).toBe(3); // 1 aged out + 2 oldest over maxRows=3
		expect(report.perTable.cache_observations).toBe(3);
		const remaining = db
			.prepare("SELECT session_id FROM cache_observations ORDER BY observed_at ASC")
			.all() as Array<{ session_id: string }>;
		expect(remaining.map((row) => row.session_id)).toEqual(["s-3", "s-4", "s-5"]);
		const outcomes = db.prepare("SELECT COUNT(*) AS count FROM compaction_outcomes").get() as { count: number };
		expect(outcomes.count).toBe(1);

		// Subsequent maybePruneDecisionLedger within interval is throttled as a fast no-op.
		expect(maybePruneDecisionLedger(db, now + 60_000)).toBeUndefined();
	} finally {
		db[Symbol.dispose]();
	}
});

it("retains bounded DecisionLedgerStore data across store reopens", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-ledger-retention-"));
	const databasePath = join(dir, "decision-ledger.sqlite");
	let store: DecisionLedgerStore | undefined;
	try {
		store = new DecisionLedgerStore({ databasePath });
		store.recordCompactionOutcome({
			sessionId: "s-1",
			lane: "openai/gpt-5",
			observedAt: Date.now(),
			tokensBefore: 10_000,
			tokensAfter: 2_000,
			outputTokens: 300,
		});
		expect(store.compactionOutcomesSince(0)).toHaveLength(1);
	} finally {
		store?.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("caps stale hosts and total bytes in ToolPerformanceStore", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-tool-perf-retention-"));
	try {
		const hosts: Record<string, Parameters<typeof pruneToolPerformanceHosts>[0][string]> = {};
		for (let index = 1; index <= 6; index++) {
			const id = `host-${index}`;
			hosts[id] = {
				host: { id, cpu: "cpu", cores: 8, totalMemGb: 32 },
				stats: {
					"m|read|read": {
						modelRef: "m",
						intentClass: "read",
						tool: "read",
						alpha: 2,
						beta: 1,
						sampleCount: 1,
						repairCount: 0,
						bounceCount: 0,
						failureCount: 0,
						lastUsedAt: new Date(1_700_000_000_000 + index * 10_000).toISOString(),
					},
				},
				statsBytes: 120,
				observations: [],
				observationBytes: 2,
				intentAgreement: {},
				intentAgreementBytes: 2,
			};
		}
		const pruned = pruneToolPerformanceHosts(hosts, "host-1", MAX_TOOL_PERFORMANCE_HOSTS);
		expect(Object.keys(pruned)).toHaveLength(MAX_TOOL_PERFORMANCE_HOSTS);
		expect(pruned["host-1"]).toBeDefined();
		expect(pruned["host-6"]).toBeDefined();
		expect(pruned["host-2"]).toBeUndefined();

		const storePath = join(dir, "tool-performance.json");
		const store = new ToolPerformanceStore(storePath, {
			fingerprint: () => ({ id: "active-host", cpu: "cpu", cores: 8, totalMemGb: 32 }),
		});
		store.recordValidation({ modelRef: "openai/gpt-5", intentClass: "read", tool: "read" }, "repaired");
		store.close();
		const parsed = JSON.parse(readFileSync(storePath, "utf8")) as { hosts: Record<string, unknown> };
		expect(parsed.hosts["active-host"]).toBeDefined();
		expect(statSync(storePath).size).toBeLessThanOrEqual(TOOL_PERFORMANCE_TOTAL_BYTES_BUDGET);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
