import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { expect, it, vi } from "vitest";
import { runDecisionsEntry } from "../src/cli/decisions-command.ts";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { createWorkerRunEnvironment } from "../src/core/autonomy/worker-run-environment.ts";
import { CoworkBridge } from "../src/core/cowork/bridge.ts";
import { writeLazygitOverlay } from "../src/core/cowork/lazygit-overlay.ts";
import { CONTINUOUS_CHAT_SCHEMA_VERSION } from "../src/core/memory/continuous-chat-contracts.ts";
import { pruneOrphanedChatImagesLocked } from "../src/core/memory/continuous-chat-image-retention.ts";
import { openDecisionLedgerAnalysis } from "../src/core/operator-projection/decision-ledger-analysis.ts";
import {
	maybePruneDecisionLedger,
	pruneDecisionLedger,
} from "../src/core/operator-projection/decision-ledger-retention.ts";
import {
	DecisionLedgerStore,
	type MetacognitiveInterventionRow,
} from "../src/core/operator-projection/decision-ledger-store.ts";
import { initializeVerificationCalibrationSchema } from "../src/core/operator-projection/verification-calibration-store.ts";
import {
	SESSION_BUNDLE_MAX_REMOVALS_PER_RUN,
	SESSION_BUNDLE_RESUMABLE_MAX_AGE_MS,
} from "../src/core/session-bundle-retention.ts";
import { evaluateMetacognitivePolicyCandidates } from "../src/core/steering/metacognitive-calibration.ts";
import { DEFAULT_METACOGNITION_SETTINGS } from "../src/core/steering/metacognitive-steering.ts";
import {
	pruneExpiredAgentWork,
	pruneInactiveRuntimeGenerations,
	scheduleTransformCacheRetention,
} from "../src/core/storage/agent-disk-retention.ts";
import { coworkRunDir, decisionLedgerFile } from "../src/core/storage/agent-paths.ts";
import { constructSqliteDatabase } from "../src/core/storage/sqlite-database.ts";
import {
	MAX_TOOL_PERFORMANCE_HOSTS,
	pruneToolPerformanceHosts,
	TOOL_PERFORMANCE_TOTAL_BYTES_BUDGET,
	ToolPerformanceStore,
} from "../src/core/tool-selection/tool-performance-store.ts";
import { ToolSelectionController } from "../src/core/tool-selection/tool-selection-controller.ts";
import {
	acquireWorkRun,
	assertPortablePathSegment,
	getProcessWorkRun,
	hasActiveWorkRunLease,
	isPortablePathSegment,
} from "../src/utils/work-directory.ts";

it("fits Chromium's Linux socket path under isolated worker scratch and sweeps old process runs", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-worker-scratch-"));
	try {
		vi.stubEnv(ENV_AGENT_DIR, root);
		const old = acquireWorkRun({ agentDir: root, category: "scratch", tenant: "process", runId: "run-legacy" });
		old.release();
		const expired = new Date(Date.now() - 60_000);
		utimesSync(old.path, expired, expired);

		const first = createWorkerRunEnvironment("first");
		const second = createWorkerRunEnvironment("second");
		const run = dirname(first.scratchDirectory);
		expect(existsSync(old.path)).toBe(false);
		expect(hasActiveWorkRunLease(run)).toBe(true);
		expect(basename(run)).toHaveLength(13);
		expect(isPortablePathSegment(basename(run))).toBe(true);
		expect(dirname(second.scratchDirectory)).toBe(run);
		expect(second.scratchDirectory).not.toBe(first.scratchDirectory);
		expect(first.commandEnvironment({}).TMPDIR).toBe(first.scratchDirectory);
		// Model a 22-byte agent root and a 24-byte browser directory independently of the CI temp root.
		const socket = join(
			"/home/worker/.pi/agent",
			relative(root, first.scratchDirectory),
			"chromium-profile-0123456",
			"SingletonSocket",
		);
		expect(Buffer.byteLength(socket)).toBeLessThanOrEqual(107);
		first.dispose();
		expect(existsSync(first.scratchDirectory)).toBe(false);
		expect(existsSync(second.scratchDirectory)).toBe(true);
		second.dispose();
		expect(existsSync(second.scratchDirectory)).toBe(false);
	} finally {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	}
});

it("reacquires a released process lease even if the work directory still exists", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-reacquire-"));
	try {
		const lease = getProcessWorkRun(root, "outputs", "shell", "fixed");
		lease.release();
		const next = getProcessWorkRun(root, "outputs", "shell", "fixed");
		expect(next).not.toBe(lease);
		lease.release();
		expect(getProcessWorkRun(root, "outputs", "shell", "fixed")).toBe(next);
		expect(hasActiveWorkRunLease(next.path)).toBe(true);
		next.release();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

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

it("persists only summarized steering observations and binds outcomes once per settled request", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-steering-ledger-"));
	const databasePath = join(dir, "decision-ledger.sqlite");
	const now = Date.now();
	const features = {
		consecutiveFailures: 3,
		progressing: false,
		informationGain: undefined,
		ratio: Number.NaN,
		"/tmp/example": 1,
		prompt: "discard this text",
	};
	const decision: MetacognitiveInterventionRow = {
		sessionId: "s",
		cwd: dir,
		decidedAt: now,
		scopeKind: "root",
		attemptId: "attempt",
		requestId: "r",
		evidenceRevision: 4,
		policyVersion: "v1",
		baselineNoOp: false,
		features: features as unknown as MetacognitiveInterventionRow["features"],
		rankedScores: [{ operator: "ESCAPE", score: 95 }],
		selectedOperators: ["ESCAPE"],
		deliveryState: "accepted",
		tokenOverhead: 18,
		tokenMeasurement: "actual",
	};
	let store: DecisionLedgerStore | undefined;
	try {
		store = new DecisionLedgerStore({ databasePath });
		store.recordMetacognitiveIntervention({
			...decision,
			deliveryState: "discarded",
			requestId: undefined,
			selectedOperators: [],
			tokenOverhead: 0,
		});
		store.recordMetacognitiveIntervention({ ...decision, deliveryState: "rejected" });
		store.recordMetacognitiveIntervention(decision);
		store.recordMetacognitiveIntervention(decision);
		store.recordMetacognitiveIntervention({
			...decision,
			sessionId: "worker:s",
			scopeKind: "worker",
			baselineNoOp: true,
			selectedOperators: [],
			suppressionReason: "baseline_no_op",
			deliveryState: "suppressed",
			tokenOverhead: 0,
			tokenMeasurement: "estimated",
		});
		store.close();
		store = new DecisionLedgerStore({ databasePath });
		store.recordMetacognitiveOutcome("s", "r", { progress: true, validationFailures: 0 });
		store.recordMetacognitiveOutcome("s", "r", { progress: false });
		store.recordMetacognitiveOutcome("worker:s", "r", { progress: false });
		using database = constructSqliteDatabase({ databasePath }, (db) => db);
		const rows = database.prepare("SELECT * FROM metacognitive_interventions ORDER BY id").all();
		expect(rows).toHaveLength(4);
		expect(rows[0]).toMatchObject({ delivery_state: "discarded", request_id: null, outcome_json: null });
		expect(rows[1]).toMatchObject({ delivery_state: "rejected", outcome_json: null });
		expect(rows[2]).toMatchObject({
			session_id: "s",
			cwd: dir,
			decided_at: now,
			scope_kind: "root",
			attempt_id: "attempt",
			request_id: "r",
			evidence_revision: 4,
			policy_version: "v1",
			baseline_no_op: 0,
			features_json: JSON.stringify({ consecutiveFailures: 3, progressing: false }),
			ranked_scores_json: JSON.stringify(decision.rankedScores),
			selected_operators_json: '["ESCAPE"]',
			suppression_reason: null,
			delivery_state: "accepted",
			token_overhead: 18,
			token_measurement: "actual",
			outcome_json: JSON.stringify({ progress: true, validationFailures: 0 }),
		});
		expect(rows[3]).toMatchObject({
			session_id: "worker:s",
			scope_kind: "worker",
			request_id: "r",
			baseline_no_op: 1,
			ranked_scores_json: JSON.stringify(decision.rankedScores),
			selected_operators_json: "[]",
			suppression_reason: "baseline_no_op",
			delivery_state: "suppressed",
			token_overhead: 0,
			token_measurement: "estimated",
			outcome_json: JSON.stringify({ progress: false }),
		});
	} finally {
		store?.close();
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});

it("reads scoped steering episodes and matched controls without changing the ledger", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-steering-report-"));
	const databasePath = decisionLedgerFile(dir);
	const now = Date.now();
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	try {
		vi.stubEnv(ENV_AGENT_DIR, dir);
		const decision: MetacognitiveInterventionRow = {
			sessionId: "session",
			cwd: dir,
			decidedAt: now,
			scopeKind: "worker",
			attemptId: "a",
			requestId: "1",
			evidenceRevision: 1,
			policyVersion: "1",
			baselineNoOp: false,
			features: { evidenceRevision: 1, regressionDetected: true },
			rankedScores: [{ operator: "PRESERVE", score: 100 }],
			selectedOperators: ["PRESERVE"],
			deliveryState: "accepted",
			tokenOverhead: 38,
			tokenMeasurement: "calibrated",
			outcome: { progressing: true, failure: false },
		};
		const store = new DecisionLedgerStore({ databasePath });
		try {
			store.recordMetacognitiveIntervention(decision);
			store.recordMetacognitiveIntervention({
				...decision,
				requestId: "2",
				sessionId: "control",
				baselineNoOp: true,
				suppressionReason: "baseline_no_op",
				deliveryState: "suppressed",
				tokenOverhead: 0,
				outcome: { progressing: false, failure: true },
			});
			store.recordMetacognitiveIntervention({ ...decision, requestId: "3", decidedAt: now - 1 });
			store.recordMetacognitiveIntervention({ ...decision, requestId: "4", cwd: join(dir, "other") });
			store.recordMetacognitiveIntervention({ ...decision, requestId: "5" });
		} finally {
			store.close();
		}
		using database = constructSqliteDatabase({ databasePath }, (db) => db);
		database.exec("UPDATE metacognitive_interventions SET outcome_json = '{' WHERE request_id = '5'");
		const version = () => database.prepare("PRAGMA data_version").get()?.data_version;
		const before = version();
		const analysis = openDecisionLedgerAnalysis(databasePath)!;
		try {
			const scope = { cwd: dir, since: now };
			const rows = analysis.metacognitiveInterventions(scope);
			expect(rows.map((row) => row.requestId)).toEqual(["1", "2"]);
			expect(rows[0]).toMatchObject(decision);
			expect(
				evaluateMetacognitivePolicyCandidates(rows, { current: DEFAULT_METACOGNITION_SETTINGS }, "current"),
			).toMatchObject({
				episodes: 2,
				cycles: 2,
				candidates: [{ name: "current", triggers: 2, decisionDivergenceRate: 0 }],
			});
			expect(analysis.report(scope)).toMatchObject({
				sessions: 2,
				unreadable: 1,
				metacognition: {
					total: 3,
					deliveryStates: { accepted: 2, suppressed: 1 },
					tokenMeasurements: { calibrated: 3 },
					suppressionReasons: { baseline_no_op: 1 },
					arms: [
						{
							arm: "PRESERVE",
							active: { exposures: 1 },
							baseline: { exposures: 1 },
							comparison: { status: "insufficient_samples" },
						},
					],
				},
			});
			expect(analysis.metacognitiveInterventions({ since: now + 1 })).toEqual([]);
		} finally {
			analysis.close();
		}
		const args = ["report", "--cwd", dir, "--days", "0"];
		expect(await runDecisionsEntry(args)).toBe(0);
		expect(log.mock.lastCall?.[0]).toContain("Metacognition");
		expect(log.mock.lastCall?.[0]).toContain("PRESERVE  active 2, NO_OP 1, insufficient_samples");
		expect(await runDecisionsEntry([...args, "--json"])).toBe(0);
		expect(JSON.parse(String(log.mock.lastCall?.[0]))).toMatchObject({
			unreadable: 1,
			metacognition: { total: 4, tokenMeasurements: { calibrated: 4 } },
		});
		expect(version()).toBe(before);
	} finally {
		log.mockRestore();
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});

it("reads a pre-steering ledger as empty without adding its missing table", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-ledger-legacy-"));
	const databasePath = join(dir, "legacy.sqlite");
	try {
		using database = constructSqliteDatabase({ databasePath }, (db) => db);
		database.exec(
			"CREATE TABLE ledger_meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO ledger_meta VALUES ('schema_version', '1')",
		);
		const analysis = openDecisionLedgerAnalysis(databasePath)!;
		try {
			expect(analysis.report({}).metacognition.total).toBe(0);
			expect(analysis.metacognitiveInterventions({})).toEqual([]);
			expect(database.prepare("PRAGMA table_info(metacognitive_interventions)").all()).toEqual([]);
		} finally {
			analysis.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});

it("prunes steering decisions older than 45 days and retains the newest 5,000 with stable ties", () => {
	const now = 1_800_000_000_000;
	using database = constructSqliteDatabase({ databasePath: ":memory:" }, (db) => {
		db.exec("CREATE TABLE metacognitive_interventions (id INTEGER PRIMARY KEY, decided_at INTEGER NOT NULL)");
		return db;
	});
	database
		.prepare(`
		WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < 5002)
		INSERT INTO metacognitive_interventions (id, decided_at)
		SELECT i, CASE WHEN i = 5002 THEN ? ELSE ? END FROM seq
	`)
		.run(now - 45 * 86_400_000 - 1, now - 45 * 86_400_000);
	expect(pruneDecisionLedger(database, now).perTable.metacognitive_interventions).toBe(2);
	expect(
		database
			.prepare("SELECT MIN(id) AS first, MAX(id) AS last, COUNT(*) AS count FROM metacognitive_interventions")
			.get(),
	).toEqual({ first: 2, last: 5001, count: 5000 });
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

		const policy = {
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
		};
		db.exec("BEGIN IMMEDIATE");
		expect(pruneDecisionLedger(db, now, policy).deletedRows).toBe(3);
		expect(db.isTransaction).toBe(true);
		db.exec("ROLLBACK");
		const report = pruneDecisionLedger(db, now, policy);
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
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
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

		const two = { "host-1": hosts["host-1"]!, "host-6": hosts["host-6"]! };
		const size = Buffer.byteLength(`${JSON.stringify({ version: 1, hosts: two })}\n`);
		expect(pruneToolPerformanceHosts(two, "host-1", 2, size)).toEqual(two);
		expect(Object.keys(pruneToolPerformanceHosts(two, "host-1", 2, size - 1))).toEqual(["host-1"]);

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

it("folds replayed tool history once and persists only the bounded ranking", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-tool-history-"));
	const file = join(dir, "tool-performance.json");
	const open = (id: string) =>
		new ToolPerformanceStore(file, {
			fingerprint: () => ({ id, cpu: "cpu", cores: 8, totalMemGb: 32 }),
			readOnly: false,
			writeBehind: {},
		});
	try {
		const store = open("cpu-8c-32g");
		const controller = new ToolSelectionController({
			store,
			getModelRef: () => "m",
			getActiveTools: () => Array.from({ length: 10 }, (_, i) => ({ name: `read_${i}` })),
			env: {},
		});
		try {
			controller.begin("call", "read_0", {}, { modelRef: "m" });
			controller.complete("call", true);
			controller.complete("call", true);
		} finally {
			store.close();
		}
		const saved = JSON.parse(readFileSync(file, "utf8")).hosts["cpu-8c-32g"];
		expect(saved.observations).toHaveLength(1);
		const [record] = saved.observations;
		expect(record.ranked).toHaveLength(6);
		expect(Object.keys(record.ranked[0]).sort()).toEqual(["probability", "tool", "utility"]);
		const peer = {
			...saved,
			host: { ...saved.host, id: "cpu-4c-32g" },
			observations: [record, { ...record, recommendation: 42 }],
		};
		writeFileSync(file, JSON.stringify({ version: 1, hosts: { [saved.host.id]: saved, [peer.host.id]: peer } }));
		const current = open("current");
		try {
			expect(current.getStatsForModel("m", "read")).toMatchObject([{ sampleCount: 1, tool: "read_0" }]);
			expect(current.getAllIntentAgreements("m")).toMatchObject([{ sampleCount: 1 }]);
			current.recordValidation({ modelRef: "m", intentClass: "read", tool: "read_0" }, "repaired");
		} finally {
			current.close();
		}
		expect(JSON.parse(readFileSync(file, "utf8")).hosts.current.observations).toEqual([record]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("shrinks the on-disk decision ledger and truncates its WAL after pruning", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-ledger-vacuum-"));
	const databasePath = join(dir, "decision-ledger.sqlite");
	const walPath = `${databasePath}-wal`;
	try {
		using database = constructSqliteDatabase({ databasePath }, (db) => {
			db.exec(`
				PRAGMA journal_mode=WAL;
				PRAGMA wal_autocheckpoint=0;
				CREATE TABLE audit_fixture (observed_at INTEGER, evidence BLOB);
				WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < 256)
				INSERT INTO audit_fixture SELECT 1, zeroblob(8192) FROM seq;
				PRAGMA wal_checkpoint(TRUNCATE);
				INSERT INTO audit_fixture VALUES (9000, zeroblob(8192));
			`);
			return db;
		});
		const bytesBefore = statSync(databasePath).size;
		expect(statSync(walPath).size).toBeGreaterThan(0);
		expect(
			pruneDecisionLedger(database, 9000, {
				defaultMaxAgeMs: 5000,
				pruneIntervalMs: 1,
				tables: [{ table: "audit_fixture", timestampColumn: "observed_at", maxAgeMs: 5000, maxRows: 400 }],
			}).deletedRows,
		).toBe(256);
		expect(statSync(databasePath).size).toBeLessThan(bytesBefore);
		expect(statSync(walPath).size).toBe(0);
		expect(Number(database.prepare("PRAGMA freelist_count").get()?.freelist_count)).toBe(0);
		expect(database.prepare("SELECT observed_at FROM audit_fixture").all()).toEqual([{ observed_at: 9000 }]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("removes an old continuous-chat image only after a complete journal proves it is unreferenced", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-chat-image-retention-"));
	try {
		const images = join(dir, "images");
		const main = join(dir, "main");
		mkdirSync(images);
		mkdirSync(main);
		const referenced = "a".repeat(64);
		const orphan = "b".repeat(64);
		const recent = "c".repeat(64);
		for (const digest of [referenced, orphan, recent]) writeFileSync(join(images, digest), "x");
		const old = new Date(Date.now() - 31 * 86_400_000);
		for (const digest of [referenced, orphan]) utimesSync(join(images, digest), old, old);
		const segment = join(main, "2000-01-01.jsonl");
		const record = {
			schemaVersion: CONTINUOUS_CHAT_SCHEMA_VERSION,
			id: 0,
			kind: "user",
			date: "2000-01-01T00:00:00.000Z",
			text: "fixture",
			textBytes: 7,
			sourceKey: "fixture",
			images: [{ digest: referenced, mimeType: "image/png", bytes: 1 }],
		};
		const line = `${JSON.stringify(record)}\n`;
		writeFileSync(segment, line);
		// The durable journal is one record short of the reconciled frontier.
		await pruneOrphanedChatImagesLocked(images, main, 2);
		expect(existsSync(join(images, orphan))).toBe(true);
		writeFileSync(segment, `${line}${JSON.stringify({ ...record, id: 1, sourceKey: "second" })}\n`);
		await pruneOrphanedChatImagesLocked(images, main, 2);
		expect(existsSync(join(images, orphan))).toBe(false);
		expect(existsSync(join(images, referenced))).toBe(true);
		expect(existsSync(join(images, recent))).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("distinguishes malformed work names from reserved device names", () => {
	expect(isPortablePathSegment("build.1")).toBe(true);
	expect(isPortablePathSegment("con.txt")).toBe(false);
	expect(() => assertPortablePathSegment("Run", "con.txt")).toThrow("Run uses a Windows-reserved path name: con.txt");
	expect(() => assertPortablePathSegment("Run", "con.")).toThrow("Run must be a lowercase portable path segment");
});

it("preserves live work leases while expiring builds and bounding runtime generations", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-work-retention-"));
	const day = 86_400_000;
	const now = Date.now();
	const builds = { agentDir: dir, category: "builds", tenant: "fixture", retention: false as const, now };
	const generations = { ...builds, category: "runtime", tenant: "generations" };
	const build = acquireWorkRun({ ...builds, runId: "live" });
	const runtime = acquireWorkRun({ ...generations, runId: "live" });
	try {
		const expired = acquireWorkRun({ ...builds, runId: "expired" });
		const idle = acquireWorkRun({ ...generations, runId: "young-idle" });
		expired.release();
		idle.release();
		const old = new Date(now - 15 * day);
		for (const run of [build, runtime, expired]) utimesSync(run.path, old, old);
		await pruneExpiredAgentWork(dir, now);
		expect(existsSync(expired.path)).toBe(false);
		expect(existsSync(idle.path)).toBe(false);
		expect(existsSync(build.path)).toBe(true);
		expect(existsSync(runtime.path)).toBe(true);

		const next = acquireWorkRun({ ...generations, runId: "next" });
		next.release();
		pruneInactiveRuntimeGenerations(dir, { maxRuns: 0, now });
		expect(existsSync(next.path)).toBe(false);
		expect(existsSync(runtime.path)).toBe(true);
	} finally {
		build.release();
		runtime.release();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("preserves active cowork overlays and reclaims only orphaned generated files", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "cw-"));
	const sessionId = basename(agentDir);
	const sessionCoworkDir = coworkRunDir(agentDir, sessionId);
	const unrelated = coworkRunDir(agentDir, "other");
	let bridge: CoworkBridge | undefined;
	try {
		bridge = await CoworkBridge.start({ agentDir, sessionId, onVerdict: () => {} });
		const overlay = await writeLazygitOverlay({
			sessionCoworkDir,
			repoPath: agentDir,
			piExecutable: process.execPath,
		});
		mkdirSync(unrelated, { recursive: true });
		const note = join(unrelated, "notes.txt");
		writeFileSync(note, "preserve");
		const now = Date.now() + 2 * 86_400_000;
		await pruneExpiredAgentWork(agentDir, now);
		expect(existsSync(overlay)).toBe(true);
		await bridge.close();
		await pruneExpiredAgentWork(agentDir, now);
		expect(existsSync(sessionCoworkDir)).toBe(false);
		expect(readFileSync(note, "utf8")).toBe("preserve");
	} finally {
		await bridge?.close();
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("keeps a resumable session's bundle for a year and keeps a per-start removal cap", () => {
	expect(SESSION_BUNDLE_RESUMABLE_MAX_AGE_MS).toBe(365 * 24 * 60 * 60 * 1000);
	expect(SESSION_BUNDLE_MAX_REMOVALS_PER_RUN).toBe(24);
});

it("sweeps a newly created transform cache after an earlier missing-directory check", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-transform-retention-"));
	const cache = join(root, "jiti-transforms");
	const now = Date.now();
	try {
		await scheduleTransformCacheRetention(cache, now);
		mkdirSync(cache);
		const fixture = (name: string, ageMs: number) => {
			const path = join(cache, name);
			writeFileSync(path, "fixture");
			const modified = new Date(now - ageMs);
			utimesSync(path, modified, modified);
		};
		fixture("expired", 15 * 86_400_000);
		for (let index = 0; index < 513; index++) fixture(`transform-${index}`, (513 - index) * 1_000);
		await scheduleTransformCacheRetention(cache, now);

		expect(readdirSync(cache)).toHaveLength(512);
		expect(existsSync(join(cache, "expired"))).toBe(false);
		expect(existsSync(join(cache, "transform-0"))).toBe(false);
		expect(existsSync(join(cache, "transform-512"))).toBe(true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
