/** SQLite persistence for immutable advisory semantic doubt decisions, batched under one transaction. */
import { type SqliteDatabase, type SqliteStatement, withSqliteTransaction } from "../context/sqlite-database.ts";
import { isWorkerTaskFitQuestion, type SemanticDoubtDecision } from "../system-one/semantic-doubts.ts";
import { asInteger, asText, storedReasons } from "./semantic-evaluation-row.ts";

const INSERT_DECISION = `INSERT INTO semantic_doubt_decisions
	 (session_id, evaluation_id, question, disposition, reason, evidence, decided_at, worker_task_fit)
	 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	 ON CONFLICT (session_id, evaluation_id, question) DO NOTHING`;
const SELECT_DECISION = `SELECT disposition, reason, evidence, decided_at, worker_task_fit FROM semantic_doubt_decisions
	 WHERE session_id = ? AND evaluation_id = ? AND question = ?`;
const SAVEPOINT = "semantic_doubt_decisions_batch";

export type SemanticSessionWritePreparer = (sessionId: string | undefined, sql: string) => SqliteStatement;

function verifyStoredDecision(stored: Record<string, unknown> | undefined, decision: SemanticDoubtDecision): void {
	if (
		stored?.disposition !== decision.disposition ||
		stored.reason !== decision.reason ||
		stored.evidence !== decision.evidence ||
		stored.worker_task_fit !== (decision.workerTaskFit ?? null) ||
		stored.decided_at !== decision.decidedAt
	)
		throw new Error(
			`Conflicting semantic doubt decision for evaluation ${decision.evaluationId}, question ${decision.question}`,
		);
}

/** Run inside the caller's transaction with a savepoint, or open one transaction when none exists. */
function runBatch(database: SqliteDatabase, run: () => void): void {
	if (!database.isTransaction) {
		withSqliteTransaction(database, run, "Semantic doubt decisions batch");
		return;
	}
	database.exec(`SAVEPOINT ${SAVEPOINT}`);
	try {
		run();
		database.exec(`RELEASE SAVEPOINT ${SAVEPOINT}`);
	} catch (error) {
		if (database.isTransaction) {
			try {
				database.exec(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
				database.exec(`RELEASE SAVEPOINT ${SAVEPOINT}`);
			} catch (rollback) {
				throw new AggregateError(
					[error, rollback],
					"Semantic doubt decisions batch transaction and rollback failed",
				);
			}
		}
		throw error;
	}
}

/**
 * Append immutable advisory choices within one transaction. Existing rows must match exactly; any
 * conflict or write failure rolls the whole batch back. Attribution is prepared once before the batch.
 */
export function writeSemanticDoubtDecisions(
	database: SqliteDatabase,
	sessionId: string,
	decisions: readonly SemanticDoubtDecision[],
	prepareSessionWrite: SemanticSessionWritePreparer,
): void {
	if (decisions.length === 0) return;
	// prepareSessionWrite records the session attribution once and returns the cached insert statement.
	const insert = prepareSessionWrite(sessionId, INSERT_DECISION);
	const select = database.statement(SELECT_DECISION);
	runBatch(database, () => {
		for (const decision of decisions)
			insert.run(
				sessionId,
				decision.evaluationId,
				decision.question,
				decision.disposition,
				decision.reason,
				decision.evidence,
				decision.decidedAt,
				decision.workerTaskFit ?? null,
			);
		for (const decision of decisions)
			verifyStoredDecision(select.get(sessionId, decision.evaluationId, decision.question), decision);
	});
}

/**
 * One evaluation can own many decisions. If the independent row caps expire a choice first, retain only
 * its generic question key with that evaluation. Never reconstruct an answer, evidence or worker fit.
 * The caller's retention transaction owns both the delete and these replay fences.
 */
export function pruneDoubtDecisions(database: SqliteDatabase, sql: string, limit: number): number {
	const removed = database.prepare(`${sql} RETURNING session_id, evaluation_id, question`).all(limit);
	if (!removed.length) return 0;
	const groups = new Map<string, { session: string; evaluation: string; questions: Set<string> }>();
	for (const row of removed) {
		const session = asText(row.session_id);
		const evaluation = asText(row.evaluation_id);
		const question = asText(row.question);
		if (!session || !evaluation || !question || isWorkerTaskFitQuestion(question)) continue;
		const key = JSON.stringify([session, evaluation]);
		const group = groups.get(key) ?? { session, evaluation, questions: new Set<string>() };
		group.questions.add(question);
		groups.set(key, group);
	}
	const read = database.statement(
		"SELECT retired_doubt_keys FROM semantic_evaluations WHERE session_id = ? AND evaluation_id = ?",
	);
	const save = database.statement(
		"UPDATE semantic_evaluations SET retired_doubt_keys = ? WHERE session_id = ? AND evaluation_id = ?",
	);
	for (const { session, evaluation, questions } of groups.values()) {
		const source = read.get(session, evaluation);
		if (!source) continue;
		for (const prior of storedReasons(source.retired_doubt_keys) ?? []) questions.add(prior);
		save.run(JSON.stringify([...questions]), session, evaluation);
	}
	return removed.length;
}

/** Read only identity, not the potentially long evidence. A live settlement usually touches one evaluation. */
export function readSettledDoubtKeys(database: SqliteDatabase, sessionId: string, evaluationId?: string) {
	const where = evaluationId === undefined ? "session_id = ?" : "session_id = ? AND evaluation_id = ?";
	const params = evaluationId === undefined ? [sessionId] : [sessionId, evaluationId];
	const result: { evaluationId: string; question: string }[] = [];
	for (const row of database
		.statement(`SELECT evaluation_id, question FROM semantic_doubt_decisions WHERE ${where}`)
		.all(...params)) {
		if (typeof row.evaluation_id === "string" && typeof row.question === "string")
			result.push({ evaluationId: row.evaluation_id, question: row.question });
	}
	for (const row of database
		.statement(
			`SELECT evaluation_id, retired_doubt_keys FROM semantic_evaluations WHERE retired_doubt_keys IS NOT NULL AND ${where}`,
		)
		.all(...params)) {
		if (typeof row.evaluation_id !== "string") continue;
		for (const question of storedReasons(row.retired_doubt_keys) ?? [])
			if (!isWorkerTaskFitQuestion(question)) result.push({ evaluationId: row.evaluation_id, question });
	}
	return result;
}

/** Every durable advisory choice for a session, in decision order. */
export function readSemanticDoubtDecisions(database: SqliteDatabase, sessionId: string): SemanticDoubtDecision[] {
	const rows = database
		.prepare(
			`SELECT evaluation_id, question, disposition, reason, evidence, decided_at, worker_task_fit
			 FROM semantic_doubt_decisions WHERE session_id = ? ORDER BY decided_at, rowid`,
		)
		.all(sessionId);
	const decisions: SemanticDoubtDecision[] = [];
	for (const row of rows) {
		const evaluationId = asText(row.evaluation_id);
		const question = asText(row.question);
		const disposition = asText(row.disposition);
		const reason = asText(row.reason);
		const evidence = asText(row.evidence);
		const decidedAt = asInteger(row.decided_at);
		const workerTaskFit = asText(row.worker_task_fit);
		if (
			evaluationId === undefined ||
			question === undefined ||
			(disposition !== "conservative_path" && disposition !== "evidence_based_decision") ||
			reason === undefined ||
			evidence === undefined ||
			decidedAt === undefined
		)
			continue;
		decisions.push({
			evaluationId,
			question,
			disposition,
			reason,
			evidence,
			decidedAt,
			...(workerTaskFit === "adequate" || workerTaskFit === "inadequate" ? { workerTaskFit } : {}),
		});
	}
	return decisions;
}
