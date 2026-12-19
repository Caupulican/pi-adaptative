import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { SessionSemanticPlaneController } from "../src/core/execution/session-semantic-plane-controller.ts";
import { pruneDecisionLedger } from "../src/core/operator-projection/decision-ledger-retention.ts";
import { DecisionLedgerStore } from "../src/core/operator-projection/decision-ledger-store.ts";
import {
	readSemanticDoubtDecisions,
	writeSemanticDoubtDecisions,
} from "../src/core/operator-projection/semantic-doubt-store.ts";
import { decisionLedgerFile } from "../src/core/storage/agent-paths.ts";
import { openSqliteDatabase, withSqliteTransaction } from "../src/core/storage/sqlite-database.ts";
import type { SemanticDoubtDecision } from "../src/core/system-one/semantic-doubts.ts";

function decision(
	overrides: Partial<SemanticDoubtDecision> & Pick<SemanticDoubtDecision, "evaluationId" | "question">,
): SemanticDoubtDecision {
	return {
		disposition: "conservative_path",
		reason: "Keep current behavior.",
		evidence: "Recorded uncertain reading.",
		decidedAt: 100,
		...overrides,
	};
}

function withLedger(run: (store: DecisionLedgerStore) => void): void {
	const dir = mkdtempSync(join(tmpdir(), "pi-semantic-decision-batch-"));
	const store = new DecisionLedgerStore({ databasePath: join(dir, "decisions.sqlite") });
	try {
		run(store);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

it("writes one batch atomically, replays exact decisions, and scopes reads by session", () => {
	withLedger((store) => {
		const first = decision({
			evaluationId: "eval-a1",
			question: "keep_call::call-1",
			disposition: "conservative_path",
			reason: "Keep call.",
			evidence: "Uncertain 0.50",
			decidedAt: 100,
		});
		const second = decision({
			evaluationId: "eval-a2",
			question: `worker_task_fit:${"a".repeat(64)}`,
			disposition: "evidence_based_decision",
			reason: "Reviewed the task evidence.",
			evidence: "Task evidence supports the model.",
			workerTaskFit: "adequate",
			decidedAt: 200,
		});
		store.recordSemanticDoubtDecisions("session-a", [first, second]);
		expect(store.semanticDoubtDecisions("session-a")).toEqual([first, second]);
		const other = decision({ evaluationId: "eval-b1", question: "keep_result::call-9", decidedAt: 150 });
		store.recordSemanticDoubtDecision("session-b", other);
		expect(store.semanticDoubtDecisions("session-a")).toEqual([first, second]);
		expect(store.semanticDoubtDecisions("session-b")).toEqual([other]);
		expect(store.semanticDoubtDecisions("session-c")).toEqual([]);
		store.recordSemanticDoubtDecisions("session-a", [first, second]);
		store.recordSemanticDoubtDecision("session-a", first);
		expect(store.semanticDoubtDecisions("session-a")).toEqual([first, second]);
		expect(store.sessionAttribution("session-a")).toBeDefined();
	});
});

it("rolls back a conflicting batch and leaves existing decisions unchanged", () => {
	withLedger((store) => {
		const existing = decision({
			evaluationId: "eval-a1",
			question: "p",
			reason: "original",
			evidence: "original",
			decidedAt: 10,
		});
		store.recordSemanticDoubtDecision("session-a", existing);
		const conflict = { ...existing, reason: "changed" };
		const fresh = decision({ evaluationId: "eval-a2", question: "q", decidedAt: 20 });
		expect(() => store.recordSemanticDoubtDecisions("session-a", [conflict, fresh])).toThrow(
			/Conflicting semantic doubt decision/,
		);
		expect(store.semanticDoubtDecisions("session-a")).toEqual([existing]);
		store.recordSemanticDoubtDecisions("session-a", [existing, fresh]);
		expect(store.semanticDoubtDecisions("session-a")).toEqual([existing, fresh]);
		const inBatch = decision({ evaluationId: "eval-b1", question: "same", decidedAt: 30 });
		expect(() =>
			store.recordSemanticDoubtDecisions("session-b", [inBatch, { ...inBatch, evidence: "different" }]),
		).toThrow(/Conflicting semantic doubt decision/);
		expect(store.semanticDoubtDecisions("session-b")).toEqual([]);
		expect(store.sessionAttribution("session-b")).toBeDefined();
	});
});

it("rolls only its savepoint inside an existing transaction", () => {
	const db = openSqliteDatabase({ databasePath: ":memory:" });
	try {
		db.exec(`CREATE TABLE semantic_doubt_decisions (
			session_id TEXT NOT NULL,
			evaluation_id TEXT NOT NULL,
			question TEXT NOT NULL,
			disposition TEXT NOT NULL CHECK (disposition IN ('conservative_path', 'evidence_based_decision')),
			reason TEXT NOT NULL,
			evidence TEXT NOT NULL,
			worker_task_fit TEXT CHECK (worker_task_fit IN ('adequate', 'inadequate')),
			decided_at INTEGER NOT NULL,
			PRIMARY KEY (session_id, evaluation_id, question)
		)`);
		const prepare = (_sessionId: string | undefined, sql: string) => db.statement(sql);
		const first = decision({ evaluationId: "eval-a1", question: "p", decidedAt: 1 });
		const second = decision({ evaluationId: "eval-a2", question: "q", decidedAt: 2 });
		withSqliteTransaction(
			db,
			() => {
				writeSemanticDoubtDecisions(db, "session-a", [first], prepare);
				expect(() =>
					writeSemanticDoubtDecisions(db, "session-a", [second, { ...second, reason: "conflict" }], prepare),
				).toThrow(/Conflicting semantic doubt decision/);
				expect(readSemanticDoubtDecisions(db, "session-a")).toEqual([first]);
			},
			"outer test transaction",
		);
		expect(readSemanticDoubtDecisions(db, "session-a")).toEqual([first]);
		expect(db.isTransaction).toBe(false);
	} finally {
		db[Symbol.dispose]();
	}
});

function openController(dir: string) {
	return new SessionSemanticPlaneController({
		agentDirForLedger: dir,
		isDisposed: () => false,
		getSessionManager: () => ({ getSessionId: () => "session-a", getCwd: () => dir }),
		getSystemOneSettings: () => ({ enabled: false }),
	});
}

it("does not recreate expired generic decisions while their source survives, even across repeated pruning", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-semantic-retention-"));
	const open = () => openController(dir);
	let controller = open();
	try {
		const health = controller.health;
		const fit = `worker_task_fit:${"c".repeat(64)}`;
		const id = health.start({ programId: "retention_eval_v2" });
		const states = ["keep_call::a", "keep_result::a", "keep_call::b", fit].map((question) => ({
			question,
			uncertain: true,
		}));
		health.settleOk(id, "evaluated", [], states);
		expect(health.listOwnSession().map((d) => d.question)).toEqual([fit]);
		expect(controller.getDecisionLedger()?.semanticDoubtDecisions("session-a")).toHaveLength(3);
		for (const maxRows of [3, 2, 1, 1]) {
			controller.closeDecisionLedger();
			const db = openSqliteDatabase({ databasePath: decisionLedgerFile(dir) });
			try {
				pruneDecisionLedger(db, Date.now(), {
					defaultMaxAgeMs: 86400000,
					pruneIntervalMs: 0,
					tables: [
						{ table: "semantic_doubt_decisions", timestampColumn: "decided_at", maxAgeMs: 86400000, maxRows },
					],
				});
			} finally {
				db[Symbol.dispose]();
			}
			controller = open();
			controller.health.settleAdvisoryDoubts();
			expect(controller.health.listOwnSession().map((d) => d.question)).toEqual([fit]);
			const store = controller.getDecisionLedger()!;
			expect(store.semanticDoubtDecisions("session-a")).toHaveLength(maxRows);
			expect(store.settledDoubtKeys("session-a", id)).toHaveLength(3);
			expect(store.settledDoubtKeys("other", id)).toEqual([]);
			expect(store.semanticEvaluations("session-a")[0]?.questionStates).toEqual(states);
		}
		expect(controller.health.readOwnSessionDecision(id, "keep_call::a")).toBeUndefined();
		const next = controller.health.start({ programId: "retention_eval_v2" });
		controller.health.settleOk(next, "evaluated", [], states.slice(0, 1));
		expect(controller.health.readOwnSessionDecision(next, "keep_call::a")?.disposition).toBe("conservative_path");
	} finally {
		controller.closeDecisionLedger();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("recovers 858 advisory questions through SQLite after rollback and interruption after commit", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-semantic-restart-"));
	let controller = openController(dir);
	try {
		const sink = controller.semanticLedgerSink()!;
		const startedAt = Date.now();
		const seed = (evaluationId: string, questions: string[], id = "session-a") => {
			const start = {
				evaluationId,
				programId: "retention_eval_v2",
				label: "retention",
				startedAt,
				evaluationScope: { kind: "session" as const, id },
			};
			sink.start(start);
			sink.settle({
				...start,
				endedAt: startedAt + 1,
				durationMs: 1,
				outcome: "ok",
				verdict: "evaluated",
				questionStates: questions.map((question) => ({ question, uncertain: true })),
			});
		};
		// More evaluations than the history ring, with several independent questions per evaluation.
		for (let i = 0; i < 39; i++)
			seed(
				`batch-${i}`,
				Array.from({ length: 22 }, (_, j) => `keep_call::${i}-${j}`),
			);
		const fit = `worker_task_fit:${"d".repeat(64)}`;
		const existing = decision({
			evaluationId: "prior",
			question: "keep_result::known",
			decidedAt: startedAt,
			disposition: "evidence_based_decision",
		});
		seed(existing.evaluationId, [existing.question, fit]);
		seed("other", ["foreign"], "session-b");
		sink.recordDoubtDecision!(existing);
		controller.closeDecisionLedger();
		controller = openController(dir);
		const store = controller.getDecisionLedger()!;
		const save = store.recordSemanticDoubtDecisions.bind(store);
		const writes = vi
			.spyOn(store, "recordSemanticDoubtDecisions")
			.mockImplementationOnce((session, batch) => save(session, [...batch, { ...batch[0]!, reason: "conflict" }]))
			.mockImplementationOnce((session, batch) => {
				save(session, batch);
				throw new Error("interrupted before tracker update");
			});
		controller.health.settleAdvisoryDoubts();
		expect(controller.health.getDurableFailure()).toContain("Conflicting semantic doubt decision");
		expect(store.semanticDoubtDecisions("session-a")).toEqual([existing]);
		expect(controller.health.listOwnSession()).toHaveLength(860);
		controller.health.settleAdvisoryDoubts();
		expect(writes).toHaveBeenCalledTimes(2);
		expect(controller.health.getDurableFailure()).toContain("interrupted before tracker update");
		const saved = store.semanticDoubtDecisions("session-a");
		expect(saved).toHaveLength(859);
		expect(saved[0]).toEqual(existing);
		expect(new Set(saved.slice(1).map((d) => d.question)).size).toBe(858);
		expect(saved.slice(1).every((d) => d.disposition === "conservative_path" && !d.workerTaskFit)).toBe(true);
		writes.mockRestore();
		controller.closeDecisionLedger();
		controller = openController(dir);
		const reopened = controller.getDecisionLedger()!;
		const replay = vi.spyOn(reopened, "recordSemanticDoubtDecisions");
		controller.health.settleAdvisoryDoubts();
		controller.health.settleAdvisoryDoubts();
		expect(
			controller.health
				.getHealth(true)
				.unresolvedDoubts?.map((d) => d.question)
				.sort(),
		).toEqual(["foreign", fit]);
		expect(reopened.semanticDoubtDecisions("session-a")).toEqual(saved);
		expect(reopened.semanticDoubtDecisions("session-b")).toEqual([]);
		expect(replay).not.toHaveBeenCalled();
		replay.mockRestore();
	} finally {
		controller.closeDecisionLedger();
		rmSync(dir, { recursive: true, force: true });
	}
});
