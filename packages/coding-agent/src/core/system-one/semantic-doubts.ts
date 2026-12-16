import { singleLinePreview } from "@caupulican/pi-ai";
import { redactSecrets } from "./projector.ts";
import {
	DOUBT_REASON_PREFIX,
	PROGRAM_SETTLED_REASON,
	type SemanticEvaluationRecord,
	type SemanticEvaluationScope,
	semanticQuestionNamespace,
} from "./semantic-evaluation-ledger.ts";

export interface SemanticDoubt {
	readonly programId: string;
	readonly question: string;
	readonly text: string;
	readonly label: string;
	readonly evaluationId: string;
	readonly at: number;
	readonly evaluationScope?: SemanticEvaluationScope;
}

export interface ResolveSemanticDoubtInput {
	readonly evaluationId: string;
	readonly question: string;
	readonly disposition: "conservative_path" | "evidence_based_decision";
	readonly reason: string;
	readonly evidence: string;
	/** Explicit reasoning outcome for the exact worker_task_fit question; omitted for generic advice. */
	readonly workerTaskFit?: "adequate" | "inadequate";
}

export interface SemanticDoubtDecision extends ResolveSemanticDoubtInput {
	readonly decidedAt: number;
}

export type ResolveSemanticDoubtResult = {
	readonly resolved: boolean;
	readonly reason?: "stale_question" | "not_owned" | "invalid_record" | "storage_unavailable";
};

const AUTOMATIC_REASON_LIMIT = 1000;
const AUTOMATIC_EVIDENCE_LIMIT = 4000;

/** Exact prefix of the worker task/model fitness question; it stays for explicit adequate/inadequate reasoning. */
const WORKER_TASK_FIT_QUESTION_PREFIX = "worker_task_fit:";

export function isWorkerTaskFitQuestion(question: string): boolean {
	return question.startsWith(WORKER_TASK_FIT_QUESTION_PREFIX);
}

function boundedDecisionText(text: string, limit: number): string {
	const redacted = redactSecrets(text);
	return redacted.length <= limit ? redacted : `${redacted.slice(0, limit - 1)}…`;
}

/**
 * The automatic conservative disposition of one generic advisory question: keep the current path,
 * cite this exact question and its recorded uncertain reading, and claim neither a verification
 * pass nor a new judgment. Its settlement clock makes an immutable replay of the question identical.
 */
export function automaticConservativeDecision(doubt: SemanticDoubt): SemanticDoubtDecision {
	const question = singleLinePreview(redactSecrets(doubt.question), 200);
	const reading = singleLinePreview(redactSecrets(doubt.text || doubt.question), 240);
	return {
		evaluationId: doubt.evaluationId,
		question: doubt.question,
		disposition: "conservative_path",
		reason: boundedDecisionText(
			`Automatic conservative disposition: keep current behavior, obligations and grants while "${question}" remains uncertain.`,
			AUTOMATIC_REASON_LIMIT,
		),
		evidence: boundedDecisionText(
			`System One evaluation ${doubt.evaluationId} left advisory question ${doubt.question} uncertain on ${doubt.label} (program ${doubt.programId}): ${reading}. The automatic disposition keeps the existing state and makes no verification pass or new judgment.`,
			AUTOMATIC_EVIDENCE_LIMIT,
		),
		decidedAt: doubt.at,
	};
}

/**
 * Advisory decisions only: generic questions are dispositioned automatically on a conservative path
 * by the owning recorder, while the owning session may still disposition its journal's questions,
 * including worker-task questions after reviewing the responsible worker's evidence. This never
 * changes same-lane verification obligations or execution grants.
 */
export interface SemanticUncertaintyPort {
	getSessionIdentity?(): string | undefined;
	listOwnSession(): readonly SemanticDoubt[];
	/** Records an advisory disposition in this session's journal; scope and verification remain intact. */
	resolveOwnSession(input: ResolveSemanticDoubtInput): ResolveSemanticDoubtResult;
	/** Reads an exact recorded reasoning decision in the current session; never a verification pass. */
	readOwnSessionDecision?(evaluationId: string, question: string): SemanticDoubtDecision | undefined;
}

interface EvaluationGeneration {
	readonly order: number;
	readonly namespaceKey: string;
	recent: boolean;
	record?: SemanticEvaluationRecord;
}

function questionIdentity(text: string): string {
	const colon = text.indexOf(": ");
	return colon > 0 ? text.slice(0, colon) : text;
}

/** Live question state, independent of the bounded historical evaluation ring. */
export class SemanticDoubtTracker {
	private sequence = 0;
	private batchDepth = 0;
	private readonly generations = new Map<string, EvaluationGeneration>();
	private readonly questions = new Map<string, { order: number; doubt?: SemanticDoubt; decided?: boolean }>();
	private readonly settledPrograms = new Map<string, number>();

	start(evaluationId: string, programId: string, scope?: SemanticEvaluationScope, namespace?: string): void {
		const namespaceKey = JSON.stringify([scope?.kind, scope?.id, namespace ?? semanticQuestionNamespace(programId)]);
		this.generations.set(evaluationId, { order: ++this.sequence, namespaceKey, recent: true });
	}

	observe(record: SemanticEvaluationRecord): void {
		const generation = this.generations.get(record.evaluationId);
		if (!generation) return;
		generation.record = record;
		if (record.outcome !== "ok") return;
		const programFence = this.settledPrograms.get(generation.namespaceKey) ?? 0;
		if (generation.order < programFence) return;
		if (record.verdict === "pass" && record.reasons?.length === 1 && record.reasons[0] === PROGRAM_SETTLED_REASON) {
			this.settledPrograms.set(generation.namespaceKey, generation.order);
			for (const [key, current] of this.questions) {
				if (key.startsWith(`${generation.namespaceKey}\u0000`) && current.order <= generation.order) {
					this.questions.delete(key);
				}
			}
		} else {
			const questions =
				record.questionStates !== undefined
					? record.questionStates.map((state) => ({
							question: state.question,
							text: state.text ?? state.question,
							uncertain: state.uncertain,
						}))
					: (record.reasons ?? []).map((reason) => {
							const uncertain = reason.startsWith(DOUBT_REASON_PREFIX);
							const text = uncertain ? reason.slice(DOUBT_REASON_PREFIX.length) : reason;
							return { question: questionIdentity(text), text, uncertain };
						});
			for (const { question, text, uncertain } of questions) {
				const key = `${generation.namespaceKey}\u0000${question}`;
				const previous = this.questions.get(key);
				if (
					previous &&
					(previous.order > generation.order || (previous.decided && previous.order === generation.order))
				)
					continue;
				this.questions.set(key, {
					order: generation.order,
					...(uncertain
						? {
								doubt: {
									programId: record.programId,
									question,
									text,
									label: record.label,
									evaluationId: record.evaluationId,
									at: record.endedAt,
									...(record.evaluationScope ? { evaluationScope: record.evaluationScope } : {}),
								},
							}
						: {}),
				});
			}
		}
		this.pruneGenerations();
	}

	forgetRecent(evaluationId: string): void {
		const generation = this.generations.get(evaluationId);
		if (generation) generation.recent = false;
		this.pruneGenerations();
	}

	getRecord(evaluationId: string): SemanticEvaluationRecord | undefined {
		return this.generations.get(evaluationId)?.record;
	}

	snapshot(): readonly SemanticDoubt[] {
		return [...this.questions.values()].flatMap((current) => (current.doubt ? [current.doubt] : []));
	}

	private currentKey(input: Pick<ResolveSemanticDoubtInput, "evaluationId" | "question">): string | undefined {
		const generation = this.generations.get(input.evaluationId);
		if (!generation) return;
		const key = `${generation.namespaceKey}\u0000${input.question}`;
		return this.questions.get(key)?.doubt?.evaluationId === input.evaluationId ? key : undefined;
	}

	isCurrent(doubt: SemanticDoubt): boolean {
		return this.currentKey(doubt) !== undefined;
	}

	resolveCurrent(input: Pick<ResolveSemanticDoubtInput, "evaluationId" | "question">): boolean {
		const key = this.currentKey(input);
		if (key === undefined) return false;
		this.questions.set(key, { order: this.questions.get(key)!.order, decided: true });
		this.pruneGenerations();
		return true;
	}

	/** Hydration and recovery keep replay fences until the whole ordered batch has been applied. */
	batch(apply: () => void): void {
		this.batchDepth++;
		try {
			apply();
		} finally {
			this.batchDepth--;
			this.pruneGenerations();
		}
	}

	private pruneGenerations(): void {
		if (this.batchDepth) return;
		const activeIds = new Set(this.snapshot().map((doubt) => doubt.evaluationId));
		for (const [id, generation] of this.generations) {
			if (!generation.recent && !activeIds.has(id)) this.generations.delete(id);
		}
		// Resolved fences live only while an earlier retained callback can replay that question.
		// An old unresolved question protects its own identity, never every later resolved question.
		const openPrograms = new Map<string, number>();
		const replayablePrograms = new Map<string, number>();
		const replayableQuestions = new Map<string, number>();
		for (const generation of this.generations.values()) {
			const namespace = generation.namespaceKey;
			replayablePrograms.set(namespace, Math.min(replayablePrograms.get(namespace) ?? Infinity, generation.order));
			if (!generation.record) {
				openPrograms.set(namespace, Math.min(openPrograms.get(namespace) ?? Infinity, generation.order));
				continue;
			}
			const questions =
				generation.record.questionStates !== undefined
					? generation.record.questionStates.map((state) => state.question)
					: (generation.record.reasons ?? []).map((reason) =>
							reason.startsWith(DOUBT_REASON_PREFIX) ? reason.slice(DOUBT_REASON_PREFIX.length) : reason,
						);
			for (const text of questions) {
				const question = generation.record.questionStates !== undefined ? text : questionIdentity(text);
				const key = `${namespace}\u0000${question}`;
				replayableQuestions.set(key, Math.min(replayableQuestions.get(key) ?? Infinity, generation.order));
			}
		}
		for (const [key, current] of this.questions) {
			if (current.doubt) continue;
			const namespace = key.slice(0, key.indexOf("\u0000"));
			if (
				(openPrograms.get(namespace) ?? Infinity) > current.order &&
				(replayableQuestions.get(key) ?? Infinity) > current.order
			)
				this.questions.delete(key);
		}
		for (const [namespace, order] of this.settledPrograms) {
			if ((replayablePrograms.get(namespace) ?? Infinity) > order) this.settledPrograms.delete(namespace);
		}
	}
}
