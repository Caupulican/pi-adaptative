/** Observed health and bounded evaluation ledger for the session's semantic plane (forwards to durable ledger). */

import { randomUUID } from "node:crypto";
import type { Consequence } from "../../kernel/decision/primitives.ts";
import { interfaceText } from "../../kernel/interface-text-port.ts";
import { IndependentObserverSet } from "../../kernel/observer-dispatch.ts";
import { systemOneFailureReasons } from "../review/system-one-failure-diagnostics.ts";
import { semanticFailureReceipts } from "../review/system-one-review-port.ts";
import {
	automaticConservativeDecision,
	isWorkerTaskFitQuestion,
	type ResolveSemanticDoubtInput,
	type ResolveSemanticDoubtResult,
	type SemanticDoubt,
	type SemanticDoubtDecision,
	SemanticDoubtTracker,
	type SemanticUncertaintyPort,
} from "./semantic-doubts.ts";
import {
	boundedTrace,
	type SemanticDecisionTrace,
	type SemanticEvaluationObserver,
	type SemanticEvaluationOccupancy,
	type SemanticEvaluationRecord,
	type SemanticEvaluationScope,
	type SemanticEvaluationStart,
	type SemanticQuestionState,
	type SemanticResponseEvidence,
	semanticEvaluationLabel,
	semanticQuestionNamespace,
} from "./semantic-evaluation-ledger.ts";

/** Fault text when System One is configured without a bound decision engine. */
export const SYSTEM_ONE_NO_ENGINE_CAUSE =
	"System One is configured for this session but no decision engine was supplied";

export type SemanticPlaneHealthState = "unbound" | "no-engine" | "unknown" | "evaluating" | "ok" | "degraded";

export interface SemanticPlaneHealth {
	readonly state: SemanticPlaneHealthState;
	/** Current unresolved questions, never inferred from historical evaluation counts. */
	readonly unresolvedDoubts?: readonly SemanticDoubt[];
	readonly lastOutcomeAt?: string;
	readonly lastFailure?: string;
	/** Which evaluation failed last (its operator label) and how (the adapter's failure kind, when known). */
	readonly lastFailedLabel?: string;
	readonly lastFailureKind?: string;
	/** Evaluations currently in flight; only meaningful while `state` is `evaluating`. */
	readonly inFlight?: number;
	/** What those evaluations are and since when; present only while `state` is `evaluating`. */
	readonly inFlightEvaluations?: readonly SemanticEvaluationStart[];
}

/** The durable side of the ledger, as the SQLite store exposes it; bound by the session. */
export interface SemanticEvaluationDurableSink {
	readonly sessionId?: string;
	readEvaluations?(): readonly SemanticEvaluationRecord[];
	readDoubtDecisions?(): readonly SemanticDoubtDecision[];
	/** Includes expired generic keys while their evaluation can replay. Keys cannot supply a reasoning outcome. */
	readSettledDoubtKeys?(evaluationId?: string): readonly Pick<SemanticDoubtDecision, "evaluationId" | "question">[];
	recordDoubtDecision?(decision: SemanticDoubtDecision): void;
	/** All choices commit together or throw. Never drop a question on failed persistence. */
	recordDoubtDecisions?(decisions: readonly SemanticDoubtDecision[]): void;
	start(record: SemanticEvaluationStart): void;
	settle(record: SemanticEvaluationRecord): void;
	noteVerdict(
		evaluationId: string,
		verdict: string,
		reasons?: readonly string[],
		questionStates?: readonly SemanticQuestionState[],
	): void;
	/** Stores an evaluation's bounded decision trace; a sink without it keeps the trace in memory only. */
	noteTrace?(evaluationId: string, trace: SemanticDecisionTrace): void;
}

function settledDoubtKeys(sink: SemanticEvaluationDurableSink, evaluationId?: string) {
	return sink.readSettledDoubtKeys?.(evaluationId) ?? sink.readDoubtDecisions?.() ?? [];
}

const MAX_RECENT_EVALUATIONS = 32;

/** Records every semantic evaluation the session runs, on every path. */
export class SemanticPlaneHealthRecorder implements SemanticEvaluationObserver, SemanticUncertaintyPort {
	private lastOutcomeAt?: string;
	private lastFailure?: string;
	private lastFailedLabel?: string;
	private lastFailureKind?: string;
	private observed = false;
	private readonly open = new Map<string, SemanticEvaluationStart>();
	private readonly recent: SemanticEvaluationRecord[] = [];
	private doubts = new SemanticDoubtTracker();
	private sessionId?: string;
	private getSessionId?: () => string;
	private hydratedSessionId?: string;
	private readonly evaluationSessions = new Map<string, string | undefined>();
	private readonly evaluationSinks = new Map<string, SemanticEvaluationDurableSink | undefined>();
	/** Traces noted while their evaluation was still open; carried into the settled record. */
	private readonly pendingTraces = new Map<string, SemanticDecisionTrace>();
	private readonly listeners = new IndependentObserverSet<(record: SemanticEvaluationRecord) => void>();
	private durable?: () => SemanticEvaluationDurableSink | undefined;
	private durableFailure?: string;
	private settlingAutomatic = false;
	private readonly now: () => number;

	constructor(now: () => number = Date.now) {
		this.now = now;
	}

	/** Binds the durable ledger; resolved per call so a lazily opened store is picked up. */
	bindDurable(resolve: () => SemanticEvaluationDurableSink | undefined, getSessionId?: () => string): void {
		this.durable = resolve;
		this.getSessionId = getSessionId;
	}

	getDurableFailure(): string | undefined {
		return this.durableFailure;
	}

	start(input: {
		programId: string;
		consequence?: Consequence;
		model?: string;
		evaluationScope?: SemanticEvaluationScope;
		occupancy?: SemanticEvaluationOccupancy;
	}): string {
		this.settleAdvisoryDoubts();
		const record: SemanticEvaluationStart = {
			evaluationId: randomUUID(),
			programId: input.programId,
			label: semanticEvaluationLabel(input.programId),
			questionNamespace: semanticQuestionNamespace(input.programId),
			evaluationScope: input.evaluationScope ?? { kind: "session", id: this.sessionId ?? "process-local" },
			occupancy: input.occupancy ?? "foreground",
			...(input.consequence ? { consequence: input.consequence } : {}),
			...(input.model ? { model: input.model } : {}),
			startedAt: this.now(),
		};
		this.open.set(record.evaluationId, record);
		this.evaluationSessions.set(record.evaluationId, this.sessionId);
		const sink = this.durable?.();
		this.evaluationSinks.set(record.evaluationId, sink);
		this.doubts.start(record.evaluationId, record.programId, record.evaluationScope, record.questionNamespace);
		this.toDurable((sink) => sink.start(record), sink);
		return record.evaluationId;
	}

	noteResponse(evaluationId: string, response: SemanticResponseEvidence): void {
		const record = this.open.get(evaluationId);
		if (!record) return;
		const refs = new Map(record.usageRefs?.map((ref) => [ref.reportId, ref]));
		for (const { reportId, attempt, payload } of response.receipts ?? []) {
			refs.set(reportId, { reportId, attempt, provider: payload.provider, model: payload.model });
		}
		const received = response.receipts?.at(-1)?.payload;
		const model = response.model ?? received?.model;
		const provider = response.provider ?? received?.provider;
		this.open.set(evaluationId, {
			...record,
			...(model ? { model } : {}),
			// A local fallback can answer after a paid remote attempt; only its own provider belongs on the verdict.
			...(model ? { provider } : {}),
			...(refs.size ? { usageRefs: [...refs.values()] } : {}),
		});
	}

	settleOk(
		evaluationId: string,
		verdict?: string,
		reasons?: readonly string[],
		questionStates?: readonly SemanticQuestionState[],
		certificateId?: string,
	): void {
		const start = this.take(evaluationId);
		if (!start) return;
		if (this.evaluationSessions.get(evaluationId) === this.sessionId) {
			this.observed = true;
			this.lastOutcomeAt = new Date(this.now()).toISOString();
			this.lastFailure = undefined;
			this.lastFailedLabel = undefined;
			this.lastFailureKind = undefined;
		}
		this.push(start, "ok", verdict, reasons, questionStates, certificateId);
	}

	settleFailed(evaluationId: string, error: unknown): void {
		this.noteFailureReceipts(evaluationId, error);
		const start = this.take(evaluationId);
		if (!start) return;
		const reasons = systemOneFailureReasons(error);
		const failure = reasons[0];
		if (this.evaluationSessions.get(evaluationId) === this.sessionId) {
			this.observed = true;
			this.lastOutcomeAt = new Date(this.now()).toISOString();
			this.lastFailure = failure;
			this.lastFailedLabel = start.label;
			const kind = (error as { kind?: unknown } | undefined)?.kind;
			this.lastFailureKind = typeof kind === "string" ? kind : undefined;
		}
		this.push(start, "failed", undefined, reasons);
	}

	/** Aborted/cancelled evaluation: leaves last real outcome intact while recording the interruption. */
	settleCancelled(evaluationId: string, error?: unknown): void {
		this.noteFailureReceipts(evaluationId, error);
		const start = this.take(evaluationId);
		if (!start) return;
		this.push(start, "cancelled");
	}

	private noteFailureReceipts(evaluationId: string, error: unknown): void {
		const receipts = semanticFailureReceipts(error);
		if (receipts.length) this.noteResponse(evaluationId, { receipts });
	}

	noteVerdict(
		evaluationId: string,
		verdict: string,
		reasons?: readonly string[],
		questionStates?: readonly SemanticQuestionState[],
	): void {
		this.refreshSession();
		this.updateSettled(
			evaluationId,
			(original) => ({
				...original,
				verdict,
				...(reasons ? { reasons } : {}),
				...(questionStates !== undefined ? { questionStates } : {}),
			}),
			(sink, updated) => sink.noteVerdict(evaluationId, verdict, reasons, updated.questionStates),
		);
	}

	/** Patch a settled record, re-observe doubts, persist, and notify; false when not in memory. */
	private updateSettled(
		evaluationId: string,
		patch: (original: SemanticEvaluationRecord) => SemanticEvaluationRecord,
		write: (sink: SemanticEvaluationDurableSink, updated: SemanticEvaluationRecord) => void,
	): boolean {
		const index = this.recent.findIndex((record) => record.evaluationId === evaluationId);
		const original = index >= 0 ? this.recent[index] : this.doubts.getRecord(evaluationId);
		if (!original) return false;
		const updated = patch(original);
		if (index >= 0) this.recent[index] = updated;
		this.doubts.observe(updated);
		this.toDurable((sink) => write(sink, updated), this.durable?.());
		if (updated.outcome === "ok") this.settleAutomaticDoubts(this.durable?.());
		this.notify(updated);
		return true;
	}

	/** Record a bounded/redacted decision trace on an open, settled, or durable-only evaluation. */
	noteTrace(evaluationId: string, trace: SemanticDecisionTrace): void {
		this.refreshSession();
		const bounded = boundedTrace(trace);
		if (this.open.has(evaluationId)) {
			this.pendingTraces.set(evaluationId, bounded);
			this.toDurable((sink) => sink.noteTrace?.(evaluationId, bounded), this.evaluationSinks.get(evaluationId));
			return;
		}
		const write = (sink: SemanticEvaluationDurableSink) => sink.noteTrace?.(evaluationId, bounded);
		if (!this.updateSettled(evaluationId, (original) => ({ ...original, trace: bounded }), write))
			this.toDurable(write, this.durable?.());
	}

	/** Completed evaluations, oldest first, bounded. */
	getRecentEvaluations(): readonly SemanticEvaluationRecord[] {
		this.refreshSession();
		return this.recent;
	}

	getLastEvaluation(): SemanticEvaluationRecord | undefined {
		this.refreshSession();
		return this.recent.at(-1);
	}

	/** Fires on every settlement and verdict note; the Execution pane's System One previews hang off it. */
	subscribe(listener: (record: SemanticEvaluationRecord) => void): () => void {
		return this.listeners.subscribe(listener);
	}

	/** `bound` = plane exists; `configured` = System One enabled (so unbound + configured = `no-engine`). */
	getHealth(bound: boolean, configured = false): SemanticPlaneHealth {
		this.refreshSession();
		return { ...this.healthSnapshot(bound, configured), unresolvedDoubts: this.doubts.snapshot() };
	}

	/** Advisory work remains visible in whole-plane health without taking root submission authority. */
	hasForegroundEvaluations(): boolean {
		this.refreshSession();
		for (const record of this.open.values()) {
			if (this.evaluationSessions.get(record.evaluationId) === this.sessionId && record.occupancy !== "background")
				return true;
		}
		return false;
	}

	/** Recovery and evaluation boundaries own writes. Pure inspection must not dispose a question. */
	settleAdvisoryDoubts(): void {
		this.refreshSession();
		this.settleAutomaticDoubts(this.durable?.());
	}

	listOwnSession(): readonly SemanticDoubt[] {
		this.refreshSession();
		return this.doubts.snapshot();
	}

	getSessionIdentity(): string | undefined {
		this.refreshSession();
		return this.sessionId;
	}

	readOwnSessionDecision(evaluationId: string, question: string): SemanticDoubtDecision | undefined {
		this.refreshSession();
		try {
			return this.durable?.()
				?.readDoubtDecisions?.()
				.find((decision) => decision.evaluationId === evaluationId && decision.question === question);
		} catch (error) {
			this.durableFailure = error instanceof Error ? error.message : String(error);
			return undefined;
		}
	}

	resolveOwnSession(input: ResolveSemanticDoubtInput): ResolveSemanticDoubtResult {
		this.refreshSession();
		if (
			(input.disposition !== "conservative_path" && input.disposition !== "evidence_based_decision") ||
			(isWorkerTaskFitQuestion(input.question) && input.workerTaskFit === undefined) ||
			(input.workerTaskFit !== undefined &&
				(input.disposition !== "evidence_based_decision" ||
					!/^worker_task_fit:[a-f0-9]{64}$/.test(input.question) ||
					(input.workerTaskFit !== "adequate" && input.workerTaskFit !== "inadequate"))) ||
			typeof input.reason !== "string" ||
			!input.reason.trim() ||
			input.reason.length > 1000 ||
			typeof input.evidence !== "string" ||
			!input.evidence.trim() ||
			input.evidence.length > 4000
		)
			return { resolved: false, reason: "invalid_record" };
		const doubt = this.doubts
			.snapshot()
			.find((item) => item.evaluationId === input.evaluationId && item.question === input.question);
		if (!doubt) return { resolved: false, reason: "stale_question" };
		if (!this.ownsDoubt(doubt)) return { resolved: false, reason: "not_owned" };
		const sink = this.durable?.();
		if (!sink?.recordDoubtDecision) return { resolved: false, reason: "storage_unavailable" };
		const record = this.doubts.getRecord(input.evaluationId);
		try {
			sink.recordDoubtDecision({ ...input, decidedAt: this.now() });
		} catch (error) {
			this.durableFailure = error instanceof Error ? error.message : String(error);
			return { resolved: false, reason: "storage_unavailable" };
		}
		if (!this.doubts.resolveCurrent(input)) return { resolved: false, reason: "stale_question" };
		// Refresh the existing evaluation view without manufacturing another System One evaluation/verdict.
		if (record) this.notify(record);
		return { resolved: true };
	}

	private ownsDoubt(doubt: SemanticDoubt): boolean {
		return !(
			doubt.evaluationScope?.kind === "session" && doubt.evaluationScope.id !== (this.sessionId ?? "process-local")
		);
	}

	/** Persist conservative decisions for own-session non-worker_task_fit doubts; failures stay open for retry. */
	private settleAutomaticDoubts(sink: SemanticEvaluationDurableSink | undefined): void {
		if (this.settlingAutomatic || !sink?.recordDoubtDecision || (sink.sessionId && sink.sessionId !== this.sessionId))
			return;
		const tracker = this.doubts;
		const session = this.sessionId;
		const stillCurrent = () =>
			tracker === this.doubts &&
			(this.getSessionId?.() ?? sink.sessionId) === session &&
			(sink.sessionId === undefined || sink.sessionId === session);
		const pending = tracker
			.snapshot()
			.filter((doubt) => !isWorkerTaskFitQuestion(doubt.question) && this.ownsDoubt(doubt));
		if (pending.length === 0) return;
		this.settlingAutomatic = true;
		try {
			const first = pending[0]!.evaluationId;
			const single = pending.every((doubt) => doubt.evaluationId === first);
			const key = (item: Pick<SemanticDoubt, "evaluationId" | "question">) =>
				JSON.stringify([item.evaluationId, item.question]);
			const existing = new Set(settledDoubtKeys(sink, single ? first : undefined).map(key));
			if (!stillCurrent()) return;
			tracker.batch(() => {
				const unsaved = pending.filter((doubt) => {
					if (!tracker.isCurrent(doubt)) return false;
					if (!existing.has(key(doubt))) return true;
					tracker.resolveCurrent(doubt);
					return false;
				});
				if (!unsaved.length) return;
				if (sink.recordDoubtDecisions && unsaved.length > 1) {
					sink.recordDoubtDecisions(unsaved.map(automaticConservativeDecision));
					for (const doubt of unsaved) tracker.resolveCurrent(doubt);
					return;
				}
				for (const doubt of unsaved) {
					if (!stillCurrent()) break;
					if (!tracker.isCurrent(doubt)) continue;
					try {
						sink.recordDoubtDecision!(automaticConservativeDecision(doubt));
						tracker.resolveCurrent(doubt);
					} catch (error) {
						this.durableFailure = error instanceof Error ? error.message : String(error);
					}
				}
			});
		} catch (error) {
			this.durableFailure = error instanceof Error ? error.message : String(error);
		} finally {
			this.settlingAutomatic = false;
		}
	}

	private trimRecent(records: SemanticEvaluationRecord[], doubts: SemanticDoubtTracker): void {
		while (records.length > MAX_RECENT_EVALUATIONS) {
			const removed = records.shift();
			if (removed) doubts.forgetRecent(removed.evaluationId);
		}
	}

	private refreshSession(): void {
		const sink = this.durable?.();
		const sessionId = this.getSessionId?.() ?? sink?.sessionId;
		if (sessionId !== this.sessionId) {
			this.sessionId = sessionId;
			this.hydratedSessionId = undefined;
			this.doubts = new SemanticDoubtTracker();
			this.recent.length = 0;
			this.observed = false;
			this.lastOutcomeAt = undefined;
			this.lastFailure = undefined;
			this.lastFailedLabel = undefined;
			this.lastFailureKind = undefined;
		}
		if (sessionId && this.hydratedSessionId !== sessionId && sink?.readEvaluations) {
			try {
				const restored = new SemanticDoubtTracker();
				const recent = [...this.recent];
				let lastOutcome = recent.findLast((record) => record.outcome !== "cancelled");
				restored.batch(() => {
					for (const persisted of sink.readEvaluations!()) {
						const record = {
							...persisted,
							questionNamespace: persisted.questionNamespace ?? semanticQuestionNamespace(persisted.programId),
						};
						restored.start(
							record.evaluationId,
							record.programId,
							record.evaluationScope,
							record.questionNamespace,
						);
						restored.observe(record);
						if (record.outcome !== "cancelled" && (!lastOutcome || record.endedAt >= lastOutcome.endedAt))
							lastOutcome = record;
						if (!recent.some((item) => item.evaluationId === record.evaluationId)) recent.push(record);
						recent.sort((left, right) => left.endedAt - right.endedAt || left.startedAt - right.startedAt);
						this.trimRecent(recent, restored);
					}
					for (const decision of settledDoubtKeys(sink)) restored.resolveCurrent(decision);
				});
				if (this.sessionId !== sessionId || (this.getSessionId?.() ?? sink.sessionId) !== sessionId) return;
				this.doubts = restored;
				this.recent.splice(0, this.recent.length, ...recent);
				if (lastOutcome) {
					this.observed = true;
					this.lastOutcomeAt = new Date(lastOutcome.endedAt).toISOString();
					this.lastFailure =
						lastOutcome.outcome === "failed" ? (lastOutcome.reasons?.[0] ?? "Evaluation failed") : undefined;
					this.lastFailedLabel = lastOutcome.outcome === "failed" ? lastOutcome.label : undefined;
					this.lastFailureKind =
						lastOutcome.outcome === "failed"
							? lastOutcome.reasons
									?.find((line) => line.startsWith("failure kind="))
									?.match(/^failure kind=(\w+)/)?.[1]
							: undefined;
				}
				this.hydratedSessionId = sessionId;
			} catch (error) {
				this.durableFailure = error instanceof Error ? error.message : String(error);
				return;
			}
		}
	}

	private healthSnapshot(bound: boolean, configured: boolean): SemanticPlaneHealth {
		if (!bound) return { state: configured ? "no-engine" : "unbound" };
		const open = [...this.open.values()].filter(
			(record) => this.evaluationSessions.get(record.evaluationId) === this.sessionId,
		);
		if (open.length > 0) {
			return {
				state: "evaluating",
				inFlight: open.length,
				inFlightEvaluations: open,
				...(this.lastOutcomeAt ? { lastOutcomeAt: this.lastOutcomeAt } : {}),
				...(this.lastFailure ? { lastFailure: this.lastFailure } : {}),
			};
		}
		if (!this.observed) return { state: "unknown" };
		return {
			state: this.lastFailure ? "degraded" : "ok",
			...(this.lastOutcomeAt ? { lastOutcomeAt: this.lastOutcomeAt } : {}),
			...(this.lastFailure ? { lastFailure: this.lastFailure } : {}),
			...(this.lastFailure && this.lastFailedLabel ? { lastFailedLabel: this.lastFailedLabel } : {}),
			...(this.lastFailure && this.lastFailureKind ? { lastFailureKind: this.lastFailureKind } : {}),
		};
	}

	/** A settle for an unknown id is a no-op: the recorder can never be left `evaluating`. */
	private take(evaluationId: string): SemanticEvaluationStart | undefined {
		this.refreshSession();
		const start = this.open.get(evaluationId);
		if (start) this.open.delete(evaluationId);
		return start;
	}

	private push(
		start: SemanticEvaluationStart,
		outcome: SemanticEvaluationRecord["outcome"],
		verdict?: string,
		reasons?: readonly string[],
		questionStates?: readonly SemanticQuestionState[],
		certificateId?: string,
	): void {
		const endedAt = this.now();
		const trace = this.pendingTraces.get(start.evaluationId);
		this.pendingTraces.delete(start.evaluationId);
		const record: SemanticEvaluationRecord = {
			...start,
			...(certificateId ? { certificateId } : {}),
			endedAt,
			durationMs: Math.max(0, endedAt - start.startedAt),
			outcome,
			...(verdict !== undefined ? { verdict } : {}),
			...(reasons?.length ? { reasons } : {}),
			...(questionStates !== undefined ? { questionStates } : {}),
			...(trace ? { trace } : {}),
		};
		this.doubts.observe(record);
		const current = this.evaluationSessions.get(record.evaluationId) === this.sessionId;
		if (current) {
			this.recent.push(record);
			this.trimRecent(this.recent, this.doubts);
		}
		this.toDurable((sink) => sink.settle(record), this.evaluationSinks.get(record.evaluationId));
		this.evaluationSessions.delete(record.evaluationId);
		this.evaluationSinks.delete(record.evaluationId);
		if (current && outcome === "ok") this.settleAutomaticDoubts(this.durable?.());
		if (current) this.notify(record);
	}

	private notify(record: SemanticEvaluationRecord): void {
		this.listeners.notify(
			(listener) => listener(record),
			() => {
				// A failing listener must not break the plane.
			},
		);
	}

	private toDurable(
		write: (sink: SemanticEvaluationDurableSink) => void,
		sink: SemanticEvaluationDurableSink | undefined,
	): void {
		if (!sink) return;
		try {
			write(sink);
		} catch (error) {
			this.durableFailure = error instanceof Error ? error.message : String(error);
		}
	}
}

/** The short name the operator bar shows System One under. */
export const SYSTEM_ONE_BAR_LABEL = "S1";

/** Actionable health label for the status bar (deliberately no "?" state). */
export function semanticPlaneHealthValue(health: SemanticPlaneHealth): string {
	const words = interfaceText().status.semanticPlane;
	let value: string;
	switch (health.state) {
		case "ok":
			value = words.ok;
			break;
		case "degraded": {
			// Which evaluation is failing and how, so the operator can tell an outage from one bad input.
			const detail = [health.lastFailedLabel, health.lastFailureKind].filter(Boolean).join(" ");
			value = words.degraded(detail || undefined);
			break;
		}
		case "evaluating":
			value = words.evaluating;
			break;
		case "unknown":
			value = words.ready;
			break;
		case "no-engine":
			value = words.noEngine;
			break;
		default:
			value = words.off;
	}
	const count = health.unresolvedDoubts?.length ?? 0;
	return count ? words.uncertain(value, count) : value;
}
