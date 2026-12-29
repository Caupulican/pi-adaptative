/** Shared SQLite decision ledger for session stages, semantic evaluations, routing and bounded intervention telemetry. */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { getSessionRole, type SessionRole } from "../../kernel/boundary-ports.ts";
import type { CacheDecisionRecord, CacheObservationRecord, CompactionOutcomeRecord } from "../../kernel/cache-lane.ts";
import type { OperationGateDecisionRow } from "../../kernel/orchestration-contracts.ts";
import { getParentPid } from "../../kernel/process-identity.ts";
import { readCacheExpiryPolicy } from "../context/cache-observation-recorder.ts";
import type { CacheExpiryPolicy, RecordedLineage } from "../context/cache-survival.ts";
import {
	initializeOwnerPreferenceAttestations,
	OwnerPreferenceAttestationStore,
} from "../memory/owner-preference-attestations.ts";
import { OBJECTIVE_WAIT_ROUTES } from "../objective-execution/objective-route.ts";
import type { ObjectiveRouteOrigin } from "../orchestration/dispatch-request-fields.ts";
import { initializeOrdinaryWorkSchema, OrdinaryWorkStore } from "../orchestration/ordinary-work-store.ts";
import { constructSqliteDatabase, type SqliteDatabase, withSqliteTransaction } from "../storage/sqlite-database.ts";
import type { SemanticDoubtDecision } from "../system-one/semantic-doubts.ts";
import type {
	SemanticDecisionTrace,
	SemanticEvaluationOutcome,
	SemanticEvaluationScope,
	SemanticQuestionState,
	SemanticUsageReference,
} from "../system-one/semantic-evaluation-ledger.ts";
import { getBoundWorktreeLaneKey } from "../worktree-sync/lane-binding.ts";
import { cacheObservationRows } from "./cache-observation-row.ts";
import {
	DECISION_LEDGER_EXTRA_INDEXES_SQL,
	METACOGNITIVE_INTERVENTION_RETENTION,
	pruneDecisionLedgerTable,
	scheduleDecisionLedgerMaintenance,
} from "./decision-ledger-retention.ts";
import type {
	DecisionStage,
	DecisionStageSink,
	DecisionStageSinkEntry,
	DecisionStageStoredEntry,
} from "./decision-stage-log.ts";
import { isLegacyIdleStageRow } from "./decision-stage-log.ts";
import { ledgerSamples, sortedMedian } from "./ledger-measurements.ts";
import type { RouteDecisionRow } from "./types.ts";
import * as verificationSqlite from "./verification-calibration-store.ts";
import { writeRecoveredWorkerRouteStarts } from "./worker-route-starts.ts";

export type { RouteDecisionRow } from "./types.ts";

import {
	readSemanticDoubtDecisions,
	readSettledDoubtKeys,
	writeSemanticDoubtDecisions,
} from "./semantic-doubt-store.ts";
import { asInteger, asText, semanticEvaluationRows, storedReasons } from "./semantic-evaluation-row.ts";
export const DECISION_LEDGER_SCHEMA_VERSION = 1;
function ledgerRowLimit(limit: number): number {
	return Math.max(1, Math.floor(limit));
}
function ledgerSince(sinceMs: number): number {
	return Number.isFinite(sinceMs) ? sinceMs : Number.MIN_SAFE_INTEGER;
}
/** A finished or in-flight semantic evaluation as the ledger stores it. */
export interface SemanticEvaluationLedgerRow {
	readonly evaluationId: string;
	readonly sessionId: string;
	readonly cwd: string;
	readonly programId: string;
	readonly label: string;
	readonly consequence?: string;
	readonly evaluationScope?: SemanticEvaluationScope;
	readonly questionNamespace?: string;
	readonly startedAt: number;
	readonly endedAt?: number;
	readonly outcome?: "ok" | "failed" | "cancelled";
	readonly verdict?: string;
	readonly reasons?: readonly string[];
	readonly questionStates?: readonly SemanticQuestionState[];
	readonly trace?: SemanticDecisionTrace;
	readonly model?: string;
	readonly provider?: string;
	readonly usageRefs?: readonly SemanticUsageReference[];
	readonly certificateId?: string;
}
/** One recorded session of a working directory, as the read tool lists it. */
export interface DecisionLedgerSessionRow {
	readonly sessionId: string;
	readonly firstAt: number;
	readonly lastAt: number;
	readonly stageEntries: number;
	readonly evaluations: number;
}
/** One cache observation together with the session and history that produced it. */
export type CacheObservationRow = CacheObservationRecord;
/** One priced decision to break (or keep) a provider cache: what was proposed (`kind`, e.g. `gc_pack`), whether it was admitted, why, and the priced saving and cost. `detail` carries the kind's own facts. */
export type CacheDecisionRow = CacheDecisionRecord;
/** One applied compaction's measured effect on a lane: the context before and after, and the tokens the summarizer generated. What a compaction on that lane is expected to leave and to cost is learned here. */
export type CompactionOutcomeRow = CompactionOutcomeRecord;
export type { OperationGateDecisionRow };
/** One worker-supervision verdict and what became of it: the action System One's answers (or the deterministic churn check) led to, whether the control surface accepted it, and the evidence size it rested on. The measurement for how often supervision intervenes and whether the interventions landed. */
export interface SupervisionActionRow {
	readonly sessionId: string;
	readonly cwd: string;
	readonly decidedAt: number;
	readonly attemptId: string;
	readonly role: string;
	readonly action: string;
	/** `applied`: the control surface took it (or nothing was needed). `failed`: it refused. `stale`: its attempt had moved on. */
	readonly outcome: "applied" | "failed" | "stale";
	readonly reasonCodes: readonly string[];
	readonly certificateId: string;
	readonly toolCalls: number;
	readonly elapsedMs: number;
}
type MetacognitiveMetrics = Readonly<Record<string, number | boolean | undefined>>;
/** A settled request decision. A discarded preview can lack a provider request ID. */
export interface MetacognitiveInterventionRow {
	readonly sessionId: string;
	readonly cwd: string;
	readonly decidedAt: number;
	readonly scopeKind: "root" | "worker";
	readonly attemptId: string;
	readonly requestId?: string;
	readonly evidenceRevision: number;
	readonly policyVersion: string;
	readonly baselineNoOp: boolean;
	readonly features: MetacognitiveMetrics;
	readonly rankedScores: readonly { readonly operator: string; readonly score: number }[];
	readonly selectedOperators: readonly string[];
	readonly suppressionReason?: string;
	readonly deliveryState: "accepted" | "suppressed" | "discarded" | "rejected";
	readonly tokenOverhead: number;
	readonly tokenMeasurement: "estimated" | "actual";
	readonly outcome?: MetacognitiveMetrics;
}

/** Admit only named scalar measurements, even if a caller spreads richer observations. */
function metacognitiveMetricsJson(metrics: MetacognitiveMetrics): string {
	const summary: Record<string, number | boolean> = {};
	let count = 0;
	for (const [key, value] of Object.entries(metrics)) {
		if (!/^[a-z][a-zA-Z0-9_]{0,63}$/.test(key)) continue;
		if (typeof value !== "boolean" && !(typeof value === "number" && Number.isFinite(value))) continue;
		summary[key] = value;
		if (++count === 64) break;
	}
	return JSON.stringify(summary);
}
const OPERATOR_CODE = /^[A-Z][A-Z_]{0,31}$/;

/** Who wrote a session's rows: the ledger is shared by every session, worker sessions included. */
export interface DecisionLedgerAttribution {
	readonly role: SessionRole;
	/** Worktree-sync lane the writing session is bound to, when it is one. */
	readonly laneKey?: string;
	/** Parent process of a managed child session. */
	readonly parentPid?: number;
}
export interface DecisionLedgerStoreOptions {
	readonly databasePath: string;
	readonly busyTimeoutMs?: number;
	/** Defaults to the writing process's own role, lane and parent (`session-role.ts`). */
	readonly attribution?: DecisionLedgerAttribution;
}
const STAGE_SET: ReadonlySet<string> = new Set([
	"understand",
	"plan",
	"build",
	"dispatch",
	"observe",
	"verify",
	"clarify",
	"repair",
	"deliver",
	"done",
]);
export class DecisionLedgerStore {
	private readonly database: SqliteDatabase;
	private readonly cancelMaintenance: () => void;
	private ordinaryWorkStore?: OrdinaryWorkStore;
	private ownerPreferenceStore?: OwnerPreferenceAttestationStore;
	private readonly attribution: DecisionLedgerAttribution;
	private readonly attributedSessions = new Set<string>();
	constructor(options: DecisionLedgerStoreOptions) {
		const laneKey = getBoundWorktreeLaneKey();
		const parentPid = getParentPid();
		this.attribution = options.attribution ?? {
			role: getSessionRole(),
			...(laneKey !== undefined ? { laneKey } : {}),
			...(parentPid !== undefined ? { parentPid } : {}),
		};
		// The driver opens files, not directories: the state dir is ours to create.
		mkdirSync(dirname(options.databasePath), { recursive: true });
		this.database = constructSqliteDatabase(
			{
				databasePath: options.databasePath,
				...(options.busyTimeoutMs !== undefined ? { busyTimeoutMs: options.busyTimeoutMs } : {}),
			},
			(database) => {
				database.exec(`
			PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -2048;
			CREATE TABLE IF NOT EXISTS ledger_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS stage_entries (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				session_id TEXT NOT NULL,
				cwd TEXT NOT NULL,
				objective_id TEXT NOT NULL,
				stage TEXT NOT NULL,
				entered_at INTEGER NOT NULL,
				ended_at INTEGER,
				loop INTEGER NOT NULL,
				reason_code TEXT,
				note TEXT
			);
			CREATE INDEX IF NOT EXISTS stage_entries_session ON stage_entries (session_id, id);
			CREATE INDEX IF NOT EXISTS stage_entries_cwd ON stage_entries (cwd, entered_at);
			CREATE TABLE IF NOT EXISTS semantic_evaluations (
				evaluation_id TEXT PRIMARY KEY,
				session_id TEXT NOT NULL,
				cwd TEXT NOT NULL,
				program_id TEXT NOT NULL,
				label TEXT NOT NULL,
				consequence TEXT,
				started_at INTEGER NOT NULL,
				ended_at INTEGER,
				outcome TEXT,
				verdict TEXT,
				reasons TEXT,
				question_states TEXT,
				retired_doubt_keys TEXT,
				model TEXT,
				scope_kind TEXT,
				scope_id TEXT,
				question_namespace TEXT,
				provider TEXT,
				usage_refs TEXT,
				certificate_id TEXT,
				trace TEXT
			);
			CREATE INDEX IF NOT EXISTS semantic_evaluations_session ON semantic_evaluations (session_id, started_at);
			CREATE INDEX IF NOT EXISTS semantic_evaluations_cwd ON semantic_evaluations (cwd, started_at);
			CREATE TABLE IF NOT EXISTS semantic_doubt_decisions (
				session_id TEXT NOT NULL,
				evaluation_id TEXT NOT NULL,
				question TEXT NOT NULL,
				disposition TEXT NOT NULL CHECK (disposition IN ('conservative_path', 'evidence_based_decision')),
				reason TEXT NOT NULL,
				evidence TEXT NOT NULL,
				worker_task_fit TEXT CHECK (worker_task_fit IN ('adequate', 'inadequate')),
				decided_at INTEGER NOT NULL,
				PRIMARY KEY (session_id, evaluation_id, question)
			);
			CREATE INDEX IF NOT EXISTS semantic_doubt_decisions_session ON semantic_doubt_decisions (session_id, decided_at);
			CREATE TABLE IF NOT EXISTS route_decisions (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				session_id TEXT NOT NULL,
				cwd TEXT NOT NULL,
				objective_id TEXT NOT NULL,
				cycle_id TEXT NOT NULL,
				route TEXT NOT NULL,
				reason_codes TEXT NOT NULL,
				decided_at INTEGER NOT NULL,
				evidence_marker INTEGER NOT NULL,
				executor TEXT,
				work_key TEXT
			);
			CREATE INDEX IF NOT EXISTS route_decisions_objective ON route_decisions (session_id, objective_id, id);
			CREATE INDEX IF NOT EXISTS route_decisions_cycle ON route_decisions (session_id, cycle_id);
			CREATE TABLE IF NOT EXISTS cache_observations (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				session_id TEXT NOT NULL,
				cwd TEXT NOT NULL,
				lane TEXT NOT NULL,
				observed_at INTEGER NOT NULL,
				gap_ms INTEGER,
				prompt_tokens INTEGER NOT NULL,
				cache_read_tokens INTEGER NOT NULL,
				retained REAL,
				prefix_intact TEXT NOT NULL,
				divergence_kind TEXT,
				lineage TEXT,
				holder TEXT
			);
			CREATE INDEX IF NOT EXISTS cache_observations_lane ON cache_observations (lane, observed_at);
			CREATE INDEX IF NOT EXISTS cache_observations_session_lane ON cache_observations (session_id, lane, observed_at);
			CREATE TABLE IF NOT EXISTS cache_decisions (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				session_id TEXT NOT NULL,
				cwd TEXT NOT NULL,
				kind TEXT NOT NULL,
				decided_at INTEGER NOT NULL,
				admit INTEGER NOT NULL,
				reason TEXT NOT NULL,
				saving_usd REAL,
				cost_usd REAL,
				detail TEXT
			);
			CREATE INDEX IF NOT EXISTS cache_decisions_session ON cache_decisions (session_id, decided_at);
			CREATE TABLE IF NOT EXISTS compaction_outcomes (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				session_id TEXT NOT NULL,
				lane TEXT NOT NULL,
				observed_at INTEGER NOT NULL,
				tokens_before INTEGER NOT NULL,
				tokens_after INTEGER NOT NULL,
				output_tokens INTEGER NOT NULL,
				basis TEXT NOT NULL DEFAULT 'legacy'
			);
			CREATE INDEX IF NOT EXISTS compaction_outcomes_lane ON compaction_outcomes (lane, observed_at);
			CREATE TABLE IF NOT EXISTS worker_prefixes (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				session_id TEXT NOT NULL,
				lane TEXT NOT NULL,
				observed_at INTEGER NOT NULL,
				prefix_tokens INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS worker_prefixes_observed ON worker_prefixes (observed_at);
			CREATE TABLE IF NOT EXISTS operation_effects (
				cache_key TEXT PRIMARY KEY,
				model TEXT NOT NULL,
				readings TEXT NOT NULL,
				updated_at INTEGER NOT NULL,
				session_id TEXT
			);
			CREATE TABLE IF NOT EXISTS operation_gate_decisions (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				session_id TEXT NOT NULL,
				cwd TEXT NOT NULL,
				decided_at INTEGER NOT NULL,
				tool TEXT NOT NULL,
				identity_hash TEXT NOT NULL,
				source TEXT NOT NULL,
				action TEXT NOT NULL,
				notable INTEGER NOT NULL,
				finding TEXT NOT NULL,
				duration_ms INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS operation_gate_decisions_session ON operation_gate_decisions (session_id, decided_at);
			CREATE TABLE IF NOT EXISTS supervision_actions (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				session_id TEXT NOT NULL,
				cwd TEXT NOT NULL,
				decided_at INTEGER NOT NULL,
				attempt_id TEXT NOT NULL,
				role TEXT NOT NULL,
				action TEXT NOT NULL,
				outcome TEXT NOT NULL,
				reason_codes TEXT NOT NULL,
				certificate_id TEXT NOT NULL,
				tool_calls INTEGER NOT NULL,
				elapsed_ms INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS supervision_actions_session ON supervision_actions (session_id, decided_at);
			CREATE TABLE IF NOT EXISTS metacognitive_interventions (
				id INTEGER PRIMARY KEY,
				session_id TEXT NOT NULL, cwd TEXT NOT NULL, decided_at INTEGER NOT NULL,
				scope_kind TEXT NOT NULL, attempt_id TEXT NOT NULL, request_id TEXT,
				evidence_revision INTEGER NOT NULL, policy_version TEXT NOT NULL, baseline_no_op INTEGER NOT NULL,
				features_json TEXT NOT NULL, ranked_scores_json TEXT NOT NULL, selected_operators_json TEXT NOT NULL,
				suppression_reason TEXT, delivery_state TEXT NOT NULL, token_overhead INTEGER NOT NULL,
				token_measurement TEXT NOT NULL, outcome_json TEXT,
				CHECK (delivery_state NOT IN ('accepted', 'suppressed') OR request_id IS NOT NULL)
			);
			CREATE INDEX IF NOT EXISTS metacognitive_decided ON metacognitive_interventions (decided_at);
			CREATE UNIQUE INDEX IF NOT EXISTS metacognitive_settled_request
				ON metacognitive_interventions (session_id, request_id) WHERE delivery_state IN ('accepted', 'suppressed');
			CREATE TABLE IF NOT EXISTS session_attribution (
				session_id TEXT PRIMARY KEY,
				role TEXT NOT NULL,
				lane_key TEXT,
				parent_pid INTEGER,
				first_seen_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS account_claim_passes (
				session_id TEXT NOT NULL,
				fingerprint TEXT NOT NULL,
				passes INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				PRIMARY KEY (session_id, fingerprint)
			);
		`);
				database.exec("BEGIN IMMEDIATE");
				try {
					initializeOrdinaryWorkSchema(database);
					initializeOwnerPreferenceAttestations(database);
					verificationSqlite.initializeVerificationCalibrationSchema(database);
					// Serialize the schema check and alteration across every process sharing this ledger.
					// Ledgers created before observations carried these columns gain them; their rows stay unassigned.
					const tableColumns = (table: string) =>
						new Set(
							database
								.prepare(`PRAGMA table_info(${table})`)
								.all()
								.map((column) => column.name),
						);
					if (!tableColumns("compaction_outcomes").has("basis"))
						database.exec("ALTER TABLE compaction_outcomes ADD COLUMN basis TEXT NOT NULL DEFAULT 'legacy'");
					const columns = tableColumns("cache_observations");
					for (const column of ["lineage", "holder", "cache_policy", "measured_cache_policy"]) {
						if (!columns.has(column)) database.exec(`ALTER TABLE cache_observations ADD COLUMN ${column} TEXT`);
					}
					database.exec(
						"CREATE INDEX IF NOT EXISTS cache_observations_lineage ON cache_observations (session_id, lineage, observed_at); CREATE INDEX IF NOT EXISTS cache_observations_measured_at ON cache_observations (observed_at) WHERE measured_cache_policy IS NOT NULL;",
					);
					const evaluationColumns = tableColumns("semantic_evaluations");
					for (const column of [
						"scope_kind",
						"scope_id",
						"question_namespace",
						"question_states",
						"retired_doubt_keys",
						"trace",
						"provider",
						"usage_refs",
						"certificate_id",
					])
						if (!evaluationColumns.has(column))
							database.exec(`ALTER TABLE semantic_evaluations ADD COLUMN ${column} TEXT`);
					database.exec(DECISION_LEDGER_EXTRA_INDEXES_SQL);
					if (!tableColumns("semantic_doubt_decisions").has("worker_task_fit"))
						database.exec(
							"ALTER TABLE semantic_doubt_decisions ADD COLUMN worker_task_fit TEXT CHECK (worker_task_fit IN ('adequate', 'inadequate'))",
						);
					// Effect readings are a shared cache, but each now records the session that wrote it; earlier rows stay unassigned.
					if (!tableColumns("operation_effects").has("session_id"))
						database.exec("ALTER TABLE operation_effects ADD COLUMN session_id TEXT");
					if (!tableColumns("route_decisions").has("work_key"))
						database.exec("ALTER TABLE route_decisions ADD COLUMN work_key TEXT");
					database
						.prepare("INSERT OR IGNORE INTO ledger_meta (key, value) VALUES ('schema_version', ?)")
						.run(String(DECISION_LEDGER_SCHEMA_VERSION));
					database.exec("COMMIT");
				} catch (error) {
					if (database.isTransaction) database.exec("ROLLBACK");
					throw error;
				}
				return database;
			},
		);
		this.cancelMaintenance = scheduleDecisionLedgerMaintenance(this.database);
	}
	get ownerPreferences(): OwnerPreferenceAttestationStore {
		this.ownerPreferenceStore ??= new OwnerPreferenceAttestationStore(this.database);
		return this.ownerPreferenceStore;
	}
	get ordinaryWork(): OrdinaryWorkStore {
		this.ordinaryWorkStore ??= new OrdinaryWorkStore(this.database);
		return this.ordinaryWorkStore;
	}
	get verificationCalibration() {
		return new verificationSqlite.VerificationCalibrationStore(this.database);
	}
	/** Every row is keyed by session id, so one row per session saying who wrote it attributes them all: a worker session's rows stay in the ledger (it is an analysis asset) but are separable from the main session's by role, lane and parent. First write wins; nothing is rewritten. */
	private prepareSessionWrite(sessionId: string | undefined, sql: string) {
		if (sessionId !== undefined && !this.attributedSessions.has(sessionId)) {
			const isWorker = sessionId.startsWith("worker:") || sessionId.includes("/worker:");
			const role = isWorker ? "worker" : this.attribution.role;
			const parentPid = this.attribution.parentPid ?? (isWorker ? process.pid : null);
			this.database
				.statement(
					"INSERT OR IGNORE INTO session_attribution (session_id, role, lane_key, parent_pid, first_seen_at) VALUES (?, ?, ?, ?, ?)",
				)
				.run(sessionId, role, this.attribution.laneKey ?? null, parentPid, Date.now());
			this.attributedSessions.add(sessionId);
		}
		return this.database.statement(sql);
	}
	/** Who wrote a session's rows, or undefined for a session recorded before attribution existed. */
	sessionAttribution(sessionId: string): DecisionLedgerAttribution | undefined {
		const row = this.database
			.statement("SELECT role, lane_key, parent_pid FROM session_attribution WHERE session_id = ?")
			.get(sessionId);
		if (!row) return undefined;
		const role = asText(row.role);
		if (role !== "main" && role !== "worker") return undefined;
		const laneKey = asText(row.lane_key);
		const parentPid = asInteger(row.parent_pid);
		return { role, ...(laneKey !== undefined ? { laneKey } : {}), ...(parentPid !== undefined ? { parentPid } : {}) };
	}
	/** A sink bound to one session, for the stage log. */
	stageSink(sessionId: string, cwd: string): DecisionStageSink {
		return {
			open: (entry) => this.openStage(sessionId, cwd, entry),
			close: (rowId, endedAt) => this.closeStage(rowId, endedAt),
			load: () => this.loadStages(sessionId),
			reanchor: (rowId, enteredAt) => this.reanchorStage(rowId, enteredAt),
		};
	}
	openStage(sessionId: string, cwd: string, entry: DecisionStageSinkEntry): number {
		const result = this.prepareSessionWrite(
			sessionId,
			`INSERT INTO stage_entries (session_id, cwd, objective_id, stage, entered_at, loop, reason_code, note)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			sessionId,
			cwd,
			entry.objectiveId,
			entry.stage,
			entry.enteredAt,
			entry.loop,
			entry.reasonCode ?? null,
			entry.note ?? null,
		);
		const rowId = asInteger((result as { lastInsertRowid?: unknown } | undefined)?.lastInsertRowid);
		if (rowId !== undefined) return rowId;
		// bun:sqlite reports the rowid the same way; a driver that does not is answered by a query.
		const row = this.database
			.statement("SELECT MAX(id) AS id FROM stage_entries WHERE session_id = ?")
			.get(sessionId);
		return asInteger(row?.id) ?? 0;
	}
	closeStage(rowId: number, endedAt: number): void {
		this.database
			.statement("UPDATE stage_entries SET ended_at = ? WHERE id = ? AND ended_at IS NULL")
			.run(endedAt, rowId);
	}
	/** Restarts an open stage at `enteredAt`. A closed row is left alone. */
	reanchorStage(rowId: number, enteredAt: number): void {
		this.database
			.statement("UPDATE stage_entries SET entered_at = ? WHERE id = ? AND ended_at IS NULL")
			.run(enteredAt, rowId);
	}
	/** Every stage entry of a session, oldest first. */
	loadStages(sessionId: string): DecisionStageStoredEntry[] {
		const rows = this.database
			.statement(
				"SELECT id, objective_id, stage, entered_at, ended_at, loop, reason_code, note FROM stage_entries WHERE session_id = ? ORDER BY id",
			)
			.all(sessionId);
		const entries: DecisionStageStoredEntry[] = [];
		for (const row of rows) {
			const stage = asText(row.stage);
			const id = asInteger(row.id);
			const enteredAt = asInteger(row.entered_at);
			const loop = asInteger(row.loop);
			const objectiveId = asText(row.objective_id);
			if (
				stage === undefined ||
				!STAGE_SET.has(stage) ||
				id === undefined ||
				enteredAt === undefined ||
				loop === undefined ||
				objectiveId === undefined
			)
				continue;
			const endedAt = asInteger(row.ended_at);
			const reasonCode = asText(row.reason_code);
			const note = asText(row.note);
			if (isLegacyIdleStageRow({ stage, ...(reasonCode !== undefined ? { reasonCode } : {}) })) continue;
			entries.push({
				rowId: id,
				objectiveId,
				stage: stage as DecisionStage,
				enteredAt,
				loop,
				...(endedAt !== undefined ? { endedAt } : {}),
				...(reasonCode !== undefined ? { reasonCode } : {}),
				...(note !== undefined ? { note } : {}),
			});
		}
		return entries;
	}
	/** Records the start of a semantic evaluation; settled later by `settleSemanticEvaluation`. */
	startSemanticEvaluation(
		row: Omit<
			SemanticEvaluationLedgerRow,
			| "endedAt"
			| "outcome"
			| "verdict"
			| "reasons"
			| "questionStates"
			| "trace"
			| "provider"
			| "usageRefs"
			| "certificateId"
		>,
	): void {
		this.prepareSessionWrite(
			row.sessionId,
			`INSERT OR IGNORE INTO semantic_evaluations
				 (evaluation_id, session_id, cwd, program_id, label, consequence, started_at, model, scope_kind, scope_id, question_namespace)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			row.evaluationId,
			row.sessionId,
			row.cwd,
			row.programId,
			row.label,
			row.consequence ?? null,
			row.startedAt,
			row.model ?? null,
			row.evaluationScope?.kind ?? null,
			row.evaluationScope?.id ?? null,
			row.questionNamespace ?? null,
		);
	}
	settleSemanticEvaluation(
		evaluationId: string,
		settlement: {
			endedAt: number;
			outcome: "ok" | "failed" | "cancelled";
			verdict?: string;
			reasons?: readonly string[];
			questionStates?: readonly SemanticQuestionState[];
			trace?: SemanticDecisionTrace;
			model?: string;
			provider?: string;
			usageRefs?: readonly SemanticUsageReference[];
			certificateId?: string;
		},
	): void {
		this.database
			.statement(
				"UPDATE semantic_evaluations SET ended_at = ?, outcome = ?, verdict = COALESCE(?, verdict), reasons = COALESCE(?, reasons), question_states = COALESCE(?, question_states), trace = COALESCE(?, trace), model = COALESCE(?, model), provider = COALESCE(?, provider), usage_refs = COALESCE(?, usage_refs), certificate_id = COALESCE(?, certificate_id) WHERE evaluation_id = ?",
			)
			.run(
				settlement.endedAt,
				settlement.outcome,
				settlement.verdict ?? null,
				settlement.reasons ? JSON.stringify(settlement.reasons) : null,
				settlement.questionStates !== undefined ? JSON.stringify(settlement.questionStates) : null,
				settlement.trace !== undefined ? JSON.stringify(settlement.trace) : null,
				settlement.model ?? null,
				settlement.provider ?? null,
				settlement.usageRefs?.length ? JSON.stringify(settlement.usageRefs) : null,
				settlement.certificateId ?? null,
				evaluationId,
			);
	}
	/** The decision trace of an evaluation, open or settled (already bounded and redacted by the recorder). */
	noteSemanticTrace(evaluationId: string, trace: SemanticDecisionTrace): void {
		this.database
			.statement("UPDATE semantic_evaluations SET trace = ? WHERE evaluation_id = ?")
			.run(JSON.stringify(trace), evaluationId);
	}
	/** The verdict of an evaluation that settled before its policy result was known (System One stages). */
	noteSemanticVerdict(
		evaluationId: string,
		verdict: string,
		reasons?: readonly string[],
		questionStates?: readonly SemanticQuestionState[],
	): void {
		this.database
			.statement(
				"UPDATE semantic_evaluations SET verdict = ?, reasons = COALESCE(?, reasons), question_states = COALESCE(?, question_states) WHERE evaluation_id = ?",
			)
			.run(
				verdict,
				reasons ? JSON.stringify(reasons) : null,
				questionStates !== undefined ? JSON.stringify(questionStates) : null,
				evaluationId,
			);
	}
	/** Sessions recorded for a working directory, newest activity first, bounded. */
	listSessions(cwd: string, limit: number): DecisionLedgerSessionRow[] {
		const rows = this.database
			.statement(
				`SELECT session_id, MIN(first_at) AS first_at, MAX(last_at) AS last_at,
					SUM(stage_entries) AS stage_entries, SUM(evaluations) AS evaluations
				FROM (
					SELECT session_id, MIN(entered_at) AS first_at, MAX(entered_at) AS last_at, COUNT(*) AS stage_entries, 0 AS evaluations
						FROM stage_entries WHERE cwd = ? GROUP BY session_id
					UNION ALL
					SELECT session_id, MIN(started_at) AS first_at, MAX(started_at) AS last_at, 0 AS stage_entries, COUNT(*) AS evaluations
						FROM semantic_evaluations WHERE cwd = ? GROUP BY session_id
				) GROUP BY session_id ORDER BY last_at DESC LIMIT ?`,
			)
			.all(cwd, cwd, ledgerRowLimit(limit));
		const out: DecisionLedgerSessionRow[] = [];
		for (const row of rows) {
			const sessionId = asText(row.session_id);
			const firstAt = asInteger(row.first_at);
			const lastAt = asInteger(row.last_at);
			if (sessionId === undefined || firstAt === undefined || lastAt === undefined) continue;
			out.push({
				sessionId,
				firstAt,
				lastAt,
				stageEntries: asInteger(row.stage_entries) ?? 0,
				evaluations: asInteger(row.evaluations) ?? 0,
			});
		}
		return out;
	}
	/** Records one provider response's cache outcome (see {@link CacheObservationRow}). */
	recordCacheObservation(row: CacheObservationRow): void {
		this.prepareSessionWrite(
			row.sessionId,
			`INSERT INTO cache_observations
				 (session_id, cwd, lane, observed_at, gap_ms, prompt_tokens, cache_read_tokens, retained, prefix_intact, divergence_kind, lineage, holder, cache_policy, measured_cache_policy)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			row.sessionId,
			row.cwd,
			row.lane,
			row.observedAt,
			row.gapMs ?? null,
			row.promptTokens,
			row.cacheReadTokens,
			row.retained ?? null,
			row.prefixIntact,
			row.divergenceKind ?? null,
			row.lineage ?? null,
			row.holder ?? null,
			row.cachePolicy ? JSON.stringify(row.cachePolicy) : null,
			row.measuredCachePolicy ? JSON.stringify(row.measuredCachePolicy) : null,
		);
	}
	/** Every recorded idle gap that ended with `holder` waking the lane, since `sinceMs`. */
	returnGaps(holder: "owner" | "tool" | "host", sinceMs: number): number[] {
		const rows = this.database
			.statement(
				"SELECT gap_ms FROM cache_observations WHERE holder = ? AND gap_ms IS NOT NULL AND observed_at >= ?",
			)
			.all(holder, ledgerSince(sinceMs));
		return ledgerSamples(rows, "gap_ms");
	}
	/** Records one priced cache decision (see {@link CacheDecisionRow}). */
	recordCacheDecision(row: CacheDecisionRow): void {
		this.prepareSessionWrite(
			row.sessionId,
			`INSERT INTO cache_decisions (session_id, cwd, kind, decided_at, admit, reason, saving_usd, cost_usd, detail)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			row.sessionId,
			row.cwd,
			row.kind,
			row.decidedAt,
			row.admit ? 1 : 0,
			row.reason,
			row.savingUsd ?? null,
			row.costUsd ?? null,
			row.detail ? JSON.stringify(row.detail) : null,
		);
	}
	/** Workers record their break decisions under the parent session, unlike their response observations. */
	cacheBreakCounts(sessionId: string) {
		const row = this.database
			.statement(
				`SELECT COUNT(*) FILTER (WHERE admit = 1) AS expected, COUNT(*) FILTER (WHERE admit = 0) AS unexpected
				 FROM cache_decisions WHERE session_id = ? AND kind = 'cache_break'`,
			)
			.get(sessionId);
		const expected = asInteger(row?.expected);
		const unexpected = asInteger(row?.unexpected);
		return expected === undefined || unexpected === undefined ? undefined : { expected, unexpected };
	}
	/** A session's cache decisions, oldest first. */
	cacheDecisions(sessionId: string): CacheDecisionRow[] {
		const rows = this.database
			.statement("SELECT * FROM cache_decisions WHERE session_id = ? ORDER BY decided_at, id")
			.all(sessionId);
		const out: CacheDecisionRow[] = [];
		for (const row of rows) {
			const cwd = asText(row.cwd);
			const kind = asText(row.kind);
			const decidedAt = asInteger(row.decided_at);
			const reason = asText(row.reason);
			if (cwd === undefined || kind === undefined || decidedAt === undefined || reason === undefined) continue;
			const detailText = asText(row.detail);
			out.push({
				sessionId,
				cwd,
				kind,
				decidedAt,
				admit: row.admit === 1,
				reason,
				...(typeof row.saving_usd === "number" ? { savingUsd: row.saving_usd } : {}),
				...(typeof row.cost_usd === "number" ? { costUsd: row.cost_usd } : {}),
				...(detailText !== undefined ? { detail: JSON.parse(detailText) as Record<string, number | string> } : {}),
			});
		}
		return out;
	}
	/** An effect reading kept for `cacheKey`, or undefined when absent or older than `notBefore`. */
	readOperationEffects(cacheKey: string, notBefore: number): Record<string, number | null> | undefined {
		const row = this.database
			.statement("SELECT readings FROM operation_effects WHERE cache_key = ? AND updated_at >= ?")
			.all(cacheKey, notBefore)[0];
		const text = asText(row?.readings);
		if (text === undefined) return undefined;
		try {
			const parsed: unknown = JSON.parse(text);
			return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, number | null>) : undefined;
		} catch {
			return undefined;
		}
	}
	/** Keeps a reading for `cacheKey`. The cache is shared across sessions, but the row names the session that last wrote it, so `sessionAttribution(sessionId)` separates a worker's readings from the main session's. */
	writeOperationEffects(
		cacheKey: string,
		model: string,
		readings: Record<string, number | null>,
		now: number,
		sessionId?: string,
	): void {
		this.prepareSessionWrite(
			sessionId,
			`INSERT INTO operation_effects (cache_key, model, readings, updated_at, session_id) VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(cache_key) DO UPDATE SET model = excluded.model, readings = excluded.readings, updated_at = excluded.updated_at, session_id = excluded.session_id`,
		).run(cacheKey, model, JSON.stringify(readings), now, sessionId ?? null);
	}
	/** How many times each completion-account claim was left unsettled in a session, by claim fingerprint. */
	readAccountClaimPasses(sessionId: string): Record<string, number> {
		const rows = this.database
			.statement("SELECT fingerprint, passes FROM account_claim_passes WHERE session_id = ?")
			.all(sessionId);
		const passes: Record<string, number> = {};
		for (const row of rows) {
			const fingerprint = asText(row.fingerprint);
			const count = asInteger(row.passes);
			if (fingerprint !== undefined && count !== undefined) passes[fingerprint] = count;
		}
		return passes;
	}
	writeAccountClaimPasses(sessionId: string, fingerprint: string, passes: number, now: number): void {
		this.prepareSessionWrite(
			sessionId,
			`INSERT INTO account_claim_passes (session_id, fingerprint, passes, updated_at) VALUES (?, ?, ?, ?)
				 ON CONFLICT(session_id, fingerprint) DO UPDATE SET passes = excluded.passes, updated_at = excluded.updated_at`,
		).run(sessionId, fingerprint, passes, now);
	}
	/** Records one shell-gate decision (see {@link OperationGateDecisionRow}). */
	recordOperationGateDecision(row: OperationGateDecisionRow): void {
		this.prepareSessionWrite(
			row.sessionId,
			`INSERT INTO operation_gate_decisions
				 (session_id, cwd, decided_at, tool, identity_hash, source, action, notable, finding, duration_ms)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			row.sessionId,
			row.cwd,
			row.decidedAt,
			row.tool,
			row.identityHash,
			row.source,
			row.action,
			row.notable ? 1 : 0,
			row.finding.slice(0, 240),
			Math.round(row.durationMs),
		);
	}
	/** Records one worker-supervision verdict and its outcome (see {@link SupervisionActionRow}). */
	recordSupervisionAction(row: SupervisionActionRow): void {
		this.prepareSessionWrite(
			row.sessionId,
			`INSERT INTO supervision_actions
				 (session_id, cwd, decided_at, attempt_id, role, action, outcome, reason_codes, certificate_id, tool_calls, elapsed_ms)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			row.sessionId,
			row.cwd,
			row.decidedAt,
			row.attemptId,
			row.role,
			row.action,
			row.outcome,
			JSON.stringify(row.reasonCodes),
			row.certificateId,
			row.toolCalls,
			Math.round(row.elapsedMs),
		);
	}
	/** Keep discarded previews apart from the single settled decision for a request. */
	recordMetacognitiveIntervention(row: MetacognitiveInterventionRow): void {
		if ((row.deliveryState === "accepted" || row.deliveryState === "suppressed") && !row.requestId) {
			throw new RangeError(`Metacognitive intervention with deliveryState=${row.deliveryState} requires requestId`);
		}
		const ranked = row.rankedScores
			.slice(0, 20)
			.filter(({ operator, score }) => OPERATOR_CODE.test(operator) && Number.isFinite(score))
			.map(({ operator, score }) => ({ operator, score }));
		const selected = row.selectedOperators.slice(0, 3).filter((operator) => OPERATOR_CODE.test(operator));
		const insert = this.prepareSessionWrite(
			row.sessionId,
			`INSERT INTO metacognitive_interventions
				(session_id, cwd, decided_at, scope_kind, attempt_id, request_id, evidence_revision, policy_version,
				 baseline_no_op, features_json, ranked_scores_json, selected_operators_json, suppression_reason,
				 delivery_state, token_overhead, token_measurement, outcome_json)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
		);
		withSqliteTransaction(
			this.database,
			() => {
				insert.run(
					row.sessionId,
					row.cwd,
					row.decidedAt,
					row.scopeKind,
					row.attemptId,
					row.requestId ?? null,
					row.evidenceRevision,
					row.policyVersion,
					Number(row.baselineNoOp),
					metacognitiveMetricsJson(row.features),
					JSON.stringify(ranked),
					JSON.stringify(selected),
					row.suppressionReason ?? null,
					row.deliveryState,
					row.tokenOverhead,
					row.tokenMeasurement,
					row.outcome ? metacognitiveMetricsJson(row.outcome) : null,
				);
				pruneDecisionLedgerTable(this.database, METACOGNITIVE_INTERVENTION_RETENTION, Date.now());
			},
			"metacognitive intervention",
		);
	}
	/** Bind the first subsequent observation once. Later callbacks cannot relabel an exposure or a baseline. */
	recordMetacognitiveOutcome(sessionId: string, requestId: string, outcome: MetacognitiveMetrics): void {
		this.database
			.statement(
				`UPDATE metacognitive_interventions SET outcome_json = ?
			 WHERE session_id = ? AND request_id = ? AND delivery_state IN ('accepted', 'suppressed') AND outcome_json IS NULL`,
			)
			.run(metacognitiveMetricsJson(outcome), sessionId, requestId);
	}
	/** Reject incompatible envelope/message counts and legacy micro-compactions that generated more than their input. */
	private isCorruptedCompactionOutcome(row: CompactionOutcomeRow): boolean {
		if (row.tokensBefore <= 0 || row.tokensAfter < 0 || row.outputTokens < 0) return true;
		const noteOnly = row.basis === "icm_note" && row.outputTokens > 0 && row.tokensAfter === row.outputTokens;
		if (row.tokensBefore > 5_000 && row.tokensAfter < 200 && !noteOnly) return true;
		if (row.tokensBefore >= 10_000 && row.outputTokens > 0 && row.tokensAfter < row.outputTokens) return true;
		if (row.tokensBefore < 1_000 && row.outputTokens > row.tokensBefore) return true;
		return false;
	}
	/** Records one applied compaction's measured effect (see {@link CompactionOutcomeRow}). */
	recordCompactionOutcome(row: CompactionOutcomeRow): void {
		if (this.isCorruptedCompactionOutcome(row)) return;
		const { sessionId, lane, observedAt, tokensBefore, tokensAfter, outputTokens, basis = "compactable" } = row;
		this.prepareSessionWrite(
			sessionId,
			`INSERT INTO compaction_outcomes (session_id, lane, observed_at, tokens_before, tokens_after, output_tokens, basis)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		).run(sessionId, lane, observedAt, tokensBefore, tokensAfter, outputTokens, basis);
	}
	/** The fixed prefix one worker request sent (its system prompt and tool schemas, in tokens): what a worker pays before its brief, learned from what workers actually sent. */
	recordWorkerPrefix(row: { sessionId: string; lane: string; observedAt: number; prefixTokens: number }): void {
		this.prepareSessionWrite(
			row.sessionId,
			"INSERT INTO worker_prefixes (session_id, lane, observed_at, prefix_tokens) VALUES (?, ?, ?, ?)",
		).run(row.sessionId, row.lane, row.observedAt, row.prefixTokens);
	}
	/** The median fixed worker prefix recorded since `sinceMs`; undefined before any. */
	medianWorkerPrefixTokens(sinceMs: number): number | undefined {
		const rows = this.database
			.statement("SELECT prefix_tokens FROM worker_prefixes WHERE observed_at >= ? ORDER BY prefix_tokens")
			.all(ledgerSince(sinceMs));
		return sortedMedian(ledgerSamples(rows, "prefix_tokens"), "rounded");
	}
	/** Valid compactable and ICM-note outcomes since `sinceMs`, oldest first. Legacy measurements are excluded. */
	compactionOutcomesSince(sinceMs: number): CompactionOutcomeRow[] {
		const rows = this.database
			.statement("SELECT * FROM compaction_outcomes WHERE observed_at >= ? ORDER BY observed_at, id")
			.all(ledgerSince(sinceMs));
		const out: CompactionOutcomeRow[] = [];
		for (const row of rows) {
			const basis = row.basis;
			if (basis !== "compactable" && basis !== "icm_note") continue;
			const sessionId = asText(row.session_id);
			const lane = asText(row.lane);
			const observedAt = asInteger(row.observed_at);
			const tokensBefore = asInteger(row.tokens_before);
			const tokensAfter = asInteger(row.tokens_after);
			const outputTokens = asInteger(row.output_tokens);
			if (
				sessionId === undefined ||
				lane === undefined ||
				observedAt === undefined ||
				tokensBefore === undefined ||
				tokensAfter === undefined ||
				outputTokens === undefined
			)
				continue;
			const outcome = { sessionId, lane, observedAt, tokensBefore, tokensAfter, outputTokens, basis } as const;
			if (!this.isCorruptedCompactionOutcome(outcome)) out.push(outcome);
		}
		return out;
	}
	measuredCacheObservationsForProvider(provider: string, sinceMs: number): CacheObservationRow[] {
		const providerField = Buffer.from(`\u0000${provider}\u0000`);
		const rows = this.database
			.statement(
				`SELECT * FROM cache_observations WHERE measured_cache_policy IS NOT NULL AND observed_at >= ?
				 AND substr(CAST(lane AS BLOB), instr(CAST(lane AS BLOB), x'00'), ?) = ?
				 ORDER BY observed_at, id`,
			)
			.all(ledgerSince(sinceMs), providerField.length, providerField);
		return cacheObservationRows(rows).filter((row) => row.measuredCachePolicy !== undefined);
	}
	/** How many foreground requests the root has taken on each route of `route`'s kind, learned from the ledger: the provider responses recorded in the session between that route's decision and the next decision there. The median, or undefined before the root has run such a route to its next decision. */
	learnedRootRouteRequests(route: string): number | undefined {
		const rows = this.database
			.statement(
				`WITH decisions AS (
					SELECT session_id, route, executor, decided_at,
						LEAD(decided_at) OVER (PARTITION BY session_id ORDER BY decided_at, id) AS next_at
					FROM route_decisions
				)
				SELECT (SELECT COUNT(*) FROM cache_observations o
					WHERE o.session_id = d.session_id AND o.observed_at >= d.decided_at AND o.observed_at < d.next_at) AS requests
				FROM decisions d
				WHERE d.route = ? AND d.executor = 'root' AND d.next_at IS NOT NULL`,
			)
			.all(route);
		const counts = ledgerSamples(rows, "requests")
			.filter((count) => count > 0)
			.sort((a, b) => a - b);
		return sortedMedian(counts, "exact");
	}
	/** A session lane's most recent observation: where a resumed session's next gap is measured from. */
	latestCacheObservation(
		sessionId: string,
		lane: string,
	): { observedAt: number; promptTokens: number; cachePolicy?: CacheExpiryPolicy } | undefined {
		const row = this.database
			.statement(
				"SELECT observed_at, prompt_tokens, cache_policy FROM cache_observations WHERE session_id = ? AND lane = ? ORDER BY observed_at DESC, id DESC LIMIT 1",
			)
			.get(sessionId, lane);
		const observedAt = asInteger(row?.observed_at);
		const promptTokens = asInteger(row?.prompt_tokens);
		const cachePolicy = readCacheExpiryPolicy(row?.cache_policy, lane);
		return observedAt !== undefined && promptTokens !== undefined
			? { observedAt, promptTokens, ...(cachePolicy ? { cachePolicy } : {}) }
			: undefined;
	}
	/** Every recorded history lineage across sessions: its request count and last request time, newest first. Rows recorded without a lineage are not counted. */
	lineageEpisodes(): RecordedLineage[] {
		const rows = this.database
			.statement(
				`SELECT session_id, lineage, COUNT(*) AS requests, MAX(observed_at) AS last_at
				 FROM cache_observations WHERE lineage IS NOT NULL
				 GROUP BY session_id, lineage ORDER BY last_at DESC`,
			)
			.all();
		const out: RecordedLineage[] = [];
		for (const row of rows) {
			const sessionId = asText(row.session_id);
			const lineage = asText(row.lineage);
			const requests = asInteger(row.requests);
			const lastObservedAt = asInteger(row.last_at);
			if (sessionId === undefined || lineage === undefined || requests === undefined || lastObservedAt === undefined)
				continue;
			out.push({ sessionId, lineage, requests, lastObservedAt });
		}
		return out;
	}
	/** A lane's most recent observations across sessions, newest first, bounded. */
	recentCacheObservations(lane: string, limit: number): CacheObservationRow[] {
		const rows = this.database
			.statement("SELECT * FROM cache_observations WHERE lane = ? ORDER BY observed_at DESC LIMIT ?")
			.all(lane, ledgerRowLimit(limit));
		return cacheObservationRows(rows);
	}
	/** Records a route System One decided; the executor is noted once the route ran. */
	recordRoute(row: Omit<RouteDecisionRow, "executor">): void {
		this.prepareSessionWrite(
			row.sessionId,
			`INSERT INTO route_decisions (session_id, cwd, objective_id, cycle_id, route, reason_codes, decided_at, evidence_marker, work_key)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			row.sessionId,
			row.cwd,
			row.objectiveId,
			row.cycleId,
			row.route,
			JSON.stringify(row.reasonCodes),
			row.decidedAt,
			row.evidenceMarker,
			row.workKey ?? null,
		);
	}
	noteRouteExecutor(sessionId: string, cycleId: string, executor: string, objectiveId?: string): void {
		this.database
			.statement(`UPDATE route_decisions SET executor = ? WHERE session_id = ? AND cycle_id = ? AND (? IS NULL OR objective_id = ?)
				AND (SELECT COUNT(*) FROM route_decisions WHERE session_id = ? AND cycle_id = ?) = 1
				AND (executor IS NULL OR executor = 'retrieve')`)
			.run(executor, sessionId, cycleId, objectiveId ?? null, objectiveId ?? null, sessionId, cycleId);
	}
	/** Recover the first start of each route from its immutable attempt origin and start witness. */
	recoverWorkerRouteStarts(sessionId: string, starts: readonly ObjectiveRouteOrigin[]): void {
		writeRecoveredWorkerRouteStarts(this.database, sessionId, starts);
	}
	/** The objective's recent routes, oldest first, bounded. */
	recentRoutes(sessionId: string, objectiveId: string, limit: number, strategyOnly = false): RouteDecisionRow[] {
		const rows = this.database
			.statement(
				"SELECT * FROM route_decisions WHERE session_id = ? AND objective_id = ? AND (? = 0 OR (executor IS NOT NULL AND route NOT IN (?, ?))) ORDER BY id DESC LIMIT ?",
			)
			.all(sessionId, objectiveId, Number(strategyOnly), ...OBJECTIVE_WAIT_ROUTES, ledgerRowLimit(limit));
		const out: RouteDecisionRow[] = [];
		for (const row of rows) {
			const cwd = asText(row.cwd);
			const cycleId = asText(row.cycle_id);
			const route = asText(row.route);
			const decidedAt = asInteger(row.decided_at);
			const evidenceMarker = asInteger(row.evidence_marker);
			if (
				cwd === undefined ||
				cycleId === undefined ||
				route === undefined ||
				decidedAt === undefined ||
				evidenceMarker === undefined
			)
				continue;
			const executor = asText(row.executor);
			out.push({
				sessionId,
				cwd,
				objectiveId,
				cycleId,
				route,
				reasonCodes: storedReasons(row.reason_codes) ?? [],
				decidedAt,
				evidenceMarker,
				workKey: asText(row.work_key),
				...(executor !== undefined ? { executor } : {}),
			});
		}
		return out.reverse();
	}
	/** Recent evaluations of a session, newest first, bounded. */
	recentSemanticEvaluations(
		sessionId: string,
		limit: number,
		outcome?: SemanticEvaluationOutcome,
	): SemanticEvaluationLedgerRow[] {
		const rows = this.database
			.statement(
				"SELECT * FROM semantic_evaluations WHERE session_id = ? AND (? IS NULL OR outcome = ?) ORDER BY started_at DESC, rowid DESC LIMIT ?",
			)
			.all(sessionId, outcome ?? null, outcome ?? null, ledgerRowLimit(limit));
		return semanticEvaluationRows(rows, sessionId);
	}
	/** Every evaluation of a session, in durable start order for live doubt restoration. */
	semanticEvaluations(sessionId: string): SemanticEvaluationLedgerRow[] {
		const rows = this.database
			.statement("SELECT * FROM semantic_evaluations WHERE session_id = ? ORDER BY started_at ASC, rowid ASC")
			.all(sessionId);
		return semanticEvaluationRows(rows, sessionId);
	}
	/** Appends one immutable advisory choice for a live doubt; exact retries are idempotent. */
	recordSemanticDoubtDecision(sessionId: string, decision: SemanticDoubtDecision): void {
		this.recordSemanticDoubtDecisions(sessionId, [decision]);
	}
	/** Appends a batch atomically; exact retries are idempotent and any conflict rolls the batch back. */
	recordSemanticDoubtDecisions(sessionId: string, decisions: readonly SemanticDoubtDecision[]): void {
		writeSemanticDoubtDecisions(this.database, sessionId, decisions, (id, sql) => this.prepareSessionWrite(id, sql));
	}
	settledDoubtKeys(sessionId: string, evaluationId?: string) {
		return readSettledDoubtKeys(this.database, sessionId, evaluationId);
	}
	/** Every durable advisory choice for a session, in decision order. */
	semanticDoubtDecisions(sessionId: string): SemanticDoubtDecision[] {
		return readSemanticDoubtDecisions(this.database, sessionId);
	}
	close(): void {
		this.cancelMaintenance();
		try {
			this.database.exec("PRAGMA wal_checkpoint(PASSIVE);");
		} catch {}
		this.database[Symbol.dispose]();
	}
}
