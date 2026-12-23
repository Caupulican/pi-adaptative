/**
 * Retained semantic work on the canonical knowledge connection; never a separate spend ledger.
 * States: `started` (unsettled, no auto-replay), `complete` (reused), `retired` (payload cleared).
 */

import { strictCanonicalDigest } from "../../kernel/canonical.ts";
import type { DecisionOptions, SemanticDecisionEngine } from "../../kernel/decision/engine.ts";
import type { DecisionEvaluation } from "../../kernel/decision/evaluation.ts";
import type { DecisionProgram } from "../../kernel/decision/program.ts";
import { hasMaskableSecretText } from "../security/secret-text.ts";
import { type SqliteDatabase, withSqliteTransaction } from "../storage/sqlite-database.ts";
import { SYSTEM_TIMER_PORT, type TimerPort } from "../util/timer-port.ts";
import { isSha256Hex } from "../util/value-guards.ts";

export const KNOWLEDGE_WORK_SCHEMA = `CREATE TABLE knowledge_work (
 id TEXT PRIMARY KEY, request_id TEXT NOT NULL, owner TEXT NOT NULL, window TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('extraction','grounding')), barrier TEXT,
 state TEXT NOT NULL CHECK(state IN ('started','complete','retired')),
 result TEXT CHECK(result IS NULL OR length(result)<=256000), result_digest TEXT,
 outcome TEXT CHECK(outcome IS NULL OR outcome IN ('complete','subdivide','judged','forgotten')),
 started_at INTEGER
) STRICT;
CREATE INDEX knowledge_work_owner ON knowledge_work(owner,window,kind);`;

export interface KnowledgeWorkIdentity {
	readonly id: string;
	readonly owner: string;
	readonly window: string;
	readonly kind: "extraction" | "grounding";
}
export function retireKnowledgeExtraction(db: SqliteDatabase, owner: string, window: string): void {
	db.prepare(
		"UPDATE knowledge_work SET state='retired',result=NULL WHERE owner=? AND window=? AND kind='extraction' AND state='complete'",
	).run(owner, window);
}

/** Erases complete extraction payloads on forget; grounding verdicts are content-free and stay fenced at commit. */
export function eraseKnowledgeWorkValues(db: SqliteDatabase): void {
	db.prepare(
		"UPDATE knowledge_work SET result=NULL,state='retired',outcome='forgotten' WHERE kind='extraction' AND state='complete'",
	).run();
}

export class KnowledgeWorkUnresolved extends Error {}
export interface KnowledgeWorkCache {
	read(id: string): unknown;
	attempt(
		work: readonly KnowledgeWorkIdentity[],
		signal?: AbortSignal,
	): { readonly admitted: boolean; admit(requestId: string): void; settle(): void };
	complete(id: string, result: unknown, outcome?: "complete" | "subdivide" | "judged"): void;
	discard(id: string, outcome?: "forgotten" | null): void;
	barrier(): string | null;
	retainedCount(): number;
}

export class KnowledgeWorkJournal implements KnowledgeWorkCache {
	private readonly db: SqliteDatabase;
	private readonly hasUsageReceipt: (requestId: string) => boolean;
	private readonly time: Pick<TimerPort, "now">;
	private retained = 0;
	constructor(
		db: SqliteDatabase,
		hasUsageReceipt: (requestId: string) => boolean = () => false,
		time: Pick<TimerPort, "now"> = SYSTEM_TIMER_PORT,
	) {
		this.db = db;
		this.hasUsageReceipt = hasUsageReceipt;
		this.time = time;
	}
	read(id: string): unknown {
		const row = this.db.prepare("SELECT state,result,result_digest FROM knowledge_work WHERE id=?").get(id);
		if (!row || row.state === "retired") return undefined;
		if (row.state === "started")
			throw new KnowledgeWorkUnresolved(
				"Knowledge work has an unresolved paid attempt; automatic replay is refused",
			);
		if (typeof row.result !== "string") throw new Error("Knowledge work result is missing");
		const result: unknown = JSON.parse(row.result);
		if (strictCanonicalDigest(result) !== row.result_digest)
			throw new Error("Knowledge work result integrity failed");
		return result;
	}
	/** Retries and multi-turn extraction share a cell. Only its own fully measured failure permits replay. */
	attempt(work: readonly KnowledgeWorkIdentity[], signal?: AbortSignal) {
		const requests = new Set<string>();
		return {
			get admitted() {
				return requests.size > 0;
			},
			admit: (id: string) => {
				if (!requests.size) this.beginBatch(work, id);
				requests.add(id);
			},
			settle: () => {
				if (signal?.aborted || !requests.size) return;
				for (const id of requests) if (!this.hasUsageReceipt(id)) return;
				const first = requests.values().next().value!;
				for (const item of work) this.discard(item.id, null, first);
			},
		};
	}
	private beginBatch(work: readonly KnowledgeWorkIdentity[], requestId: string): void {
		if (!work.length || work.length > 32 || new Set(work.map((item) => item.id)).size !== work.length)
			throw new Error("Invalid knowledge work batch");
		for (const item of work) {
			if (
				![item.id, item.owner, item.window].every(isSha256Hex) ||
				(item.kind !== "extraction" && item.kind !== "grounding")
			)
				throw new Error("Invalid knowledge work identity");
		}
		if (!requestId || requestId.length > 200) throw new Error("Invalid knowledge work request identity");
		withSqliteTransaction(
			this.db,
			() => {
				const barrier = this.barrier();
				const startedAt = this.time.now();
				const existing = this.db.prepare("SELECT state,kind FROM knowledge_work WHERE id=?");
				const insert = this.db.prepare(
					"INSERT OR REPLACE INTO knowledge_work(id,request_id,owner,window,kind,barrier,state,result,result_digest,outcome,started_at) VALUES(?,?,?,?,?,?,'started',NULL,NULL,NULL,?)",
				);
				for (const item of work) {
					const row = existing.get(item.id);
					if (row && (row.state !== "retired" || row.kind !== item.kind))
						throw new Error("Knowledge work already has a retained or unresolved attempt");
					insert.run(item.id, requestId, item.owner, item.window, item.kind, barrier, startedAt);
				}
			},
			"Knowledge work batch admission",
		);
	}
	/** Retire unclaimed `started` rows older than `maxAgeMs` (or legacy rows lacking `started_at`). */
	reapStaleStarted(maxAgeMs = 10 * 60_000): number {
		const now = this.time.now();
		const cutoff = now - maxAgeMs;
		const info = this.db
			.prepare(
				`UPDATE knowledge_work SET state='retired',result=NULL,result_digest=NULL,outcome=NULL
				WHERE state='started' AND (started_at IS NULL OR started_at<=?)
				AND NOT EXISTS (
					SELECT 1 FROM collection_sources cs
					WHERE cs.id=knowledge_work.owner AND cs.status='claimed' AND cs.expires>?
				)`,
			)
			.run(cutoff, now) as { changes?: number | bigint } | undefined;
		return Number(info?.changes ?? 0);
	}
	complete(id: string, result: unknown, outcome: "complete" | "subdivide" | "judged" = "judged"): void {
		const text = JSON.stringify(result);
		if (!text || text.length > 256_000 || hasMaskableSecretText(text))
			throw new Error("Unsafe knowledge work result");
		withSqliteTransaction(
			this.db,
			() => {
				const row = this.db
					.prepare("SELECT kind,barrier FROM knowledge_work WHERE id=? AND state='started'")
					.get(id);
				if (!row) return;
				// An extraction begun before a forget may quote what was forgotten; it is not retained.
				if (row.kind === "extraction" && row.barrier !== this.barrier()) {
					this.discard(id, "forgotten");
					return;
				}
				this.db
					.prepare(
						"UPDATE knowledge_work SET state='complete',result=?,result_digest=?,outcome=? WHERE id=? AND state='started'",
					)
					.run(text, strictCanonicalDigest(JSON.parse(text)), outcome, id);
				// The started row was read in this transaction, so the update retained this result.
				this.retained++;
			},
			"Knowledge work result",
		);
	}
	discard(id: string, outcome: "forgotten" | null = null, request?: string): void {
		this.db
			.prepare(
				"UPDATE knowledge_work SET state='retired',result=NULL,result_digest=NULL,outcome=? WHERE id=? AND state='started' AND (? IS NULL OR request_id=?)",
			)
			.run(outcome, id, request ?? null, request ?? null);
	}
	retainedCount(): number {
		return this.retained;
	}
	barrier(): string | null {
		const value = this.db.prepare("SELECT forget_barrier FROM collection_meta WHERE id=1").get()?.forget_barrier;
		if (value !== null && typeof value !== "string") throw new Error("Invalid knowledge work barrier");
		return value;
	}
}

export async function judgeKnowledgeBatch<T>(
	deps: {
		engine: SemanticDecisionEngine;
		store: { work: KnowledgeWorkCache };
		request?: Pick<DecisionOptions, "budget" | "origin">;
	},
	program: DecisionProgram,
	state: unknown,
	cells: readonly KnowledgeWorkIdentity[],
	project: (evaluation: DecisionEvaluation, index: number) => T,
	signal?: AbortSignal,
): Promise<T[]> {
	const { work } = deps.store;
	const attempt = work.attempt(cells, signal);
	let evaluation: DecisionEvaluation;
	try {
		evaluation = await deps.engine.evaluate(program, state, {
			...deps.request,
			signal,
			consequence: "high",
			occupancy: "background",
			onRequestAdmitted: attempt.admit,
		});
	} catch (error) {
		attempt.settle();
		throw error;
	}
	if (!attempt.admitted) throw new Error("Semantic engine omitted request admission checkpoint");
	// Retain a received result before a caller's freshness check can interrupt delivery.
	return cells.map(({ id }, index) => {
		const result = project(evaluation, index);
		work.complete(id, result);
		return result;
	});
}
