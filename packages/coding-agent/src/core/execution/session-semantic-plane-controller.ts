/**
 * Session semantic-plane health recorder, evaluation-recording decision-engine wrapper, and
 * lazy SQLite decision-ledger lifecycle.
 */

import type { SemanticDecisionEngine } from "../../kernel/decision/engine.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import { createRetentionDecisionEngine } from "../compaction/retention-decision-engine.ts";
import { isRequestSpendRefusal } from "../cost/request-spend-budget.ts";
import { DecisionLedgerStore } from "../operator-projection/decision-ledger-store.ts";
import type { DecisionStageSink } from "../operator-projection/decision-stage-log.ts";
import type { SystemOneSteeringPlane } from "../steering/system-one-steering-plane.ts";
import { decisionLedgerFile } from "../storage/agent-paths.ts";
import { isSqliteBusy } from "../storage/sqlite-database.ts";
import { isSystemOneEnabled } from "../system-one/access.ts";
import { accountPassBindings } from "../system-one/account-pass-wiring.ts";
import type { SystemOneController } from "../system-one/controller.ts";
import type { SemanticUncertaintyPort } from "../system-one/semantic-doubts.ts";
import { type SemanticEvaluationRecord, verdictFromEvaluation } from "../system-one/semantic-evaluation-ledger.ts";
import {
	type SemanticEvaluationDurableSink,
	type SemanticPlaneHealth,
	SemanticPlaneHealthRecorder,
} from "../system-one/semantic-plane-health.ts";
import type { SystemOneSessionSource } from "../system-one/session-source.ts";

export interface SessionSemanticPlaneControllerDeps {
	readonly agentDirForLedger: string;
	isDisposed(): boolean;
	/** The plane keys its ledger rows by the session and its directory; it reads nothing else of the session. */
	getSessionManager(): Pick<SessionManager, "getSessionId" | "getCwd">;
	getSystemOneSettings(): { enabled?: boolean };
	/** The session's System One choices as it was built with them; a session it hosts (a bot's) runs on the same. */
	readonly source?: SystemOneSessionSource;
	readonly controller?: SystemOneController;
	readonly steeringPlane?: SystemOneSteeringPlane;
}

export class SessionSemanticPlaneController {
	private readonly deps: SessionSemanticPlaneControllerDeps;
	private readonly configuredController?: SystemOneController;
	private configuredSteeringPlane?: SystemOneSteeringPlane;
	readonly health = new SemanticPlaneHealthRecorder();
	private recordedEngineSource?: SemanticDecisionEngine;
	private recordedEngine?: SemanticDecisionEngine;
	private decisionLedger?: DecisionLedgerStore;
	private decisionLedgerFailure?: string;
	/** The cached failure is a locked or busy database: it clears by itself, so the next use tries again. */
	private decisionLedgerBusy = false;
	private stageSink?: { readonly key: string; readonly sink: DecisionStageSink };

	constructor(deps: SessionSemanticPlaneControllerDeps) {
		this.deps = deps;
		this.configuredController = deps.controller;
		this.configuredSteeringPlane = deps.steeringPlane;
		this.bindSemanticObserver(this.configuredSteeringPlane);
		this.configuredController?.setEvaluationObserver(this.health);
		this.configuredController?.setSemanticUncertaintyPort(this.health);
		this.configuredController?.setAccountPassStore(
			accountPassBindings({
				getLedger: () => this.getDecisionLedger(),
				getSessionId: () => this.deps.getSessionManager().getSessionId(),
			}),
		);
		this.health.bindDurable(
			() => this.semanticLedgerSink(),
			() => this.deps.getSessionManager().getSessionId(),
		);
	}

	get enabled(): boolean {
		return isSystemOneEnabled(this.deps, { enabled: this.deps.source?.enabled });
	}

	get source(): SystemOneSessionSource | undefined {
		return this.deps.source;
	}

	/**
	 * System One is on and the session was given a way to reach it (a controller or a steering plane). It differs from
	 * {@link recordingSemanticEngine} being defined only when neither supplied a decision engine, a configuration fault
	 * (an SDK session given `adaptiveReadiness` without a `steeringPlane` never binds the controller's plane).
	 */
	get configured(): boolean {
		return this.enabled && (this.configuredController !== undefined || this.configuredSteeringPlane !== undefined);
	}

	get controller(): SystemOneController | undefined {
		return this.enabled ? this.configuredController : undefined;
	}

	get steeringPlane(): SystemOneSteeringPlane | undefined {
		return this.enabled ? this.configuredSteeringPlane : undefined;
	}

	set steeringPlane(plane: SystemOneSteeringPlane | undefined) {
		this.configuredSteeringPlane = plane;
	}

	/** Disabling evaluation leaves the owner in control of findings already held by this session. */
	listVerificationFindings() {
		return this.configuredController?.verification.status().obligations ?? [];
	}

	waiveVerificationFindings(ids: readonly string[] | "all", note: string) {
		return this.configuredController?.verification.waive(ids, note) ?? [];
	}

	setEvaluationIdleListener(listener: (() => void) | undefined): void {
		this.configuredController?.setEvaluationIdleListener(listener);
	}

	/**
	 * The one way this session hands its semantic decision engine to anything: the plane's engine
	 * wrapped so every evaluation it runs is recorded. Every in-session consumer goes through here,
	 * so the POV bar's System One indicator reports the whole plane's work and not one subsystem's.
	 * Memoized per underlying engine so collaborators wired once keep a stable engine identity.
	 */
	recordingSemanticEngine(): SemanticDecisionEngine | undefined {
		const engine = this.steeringPlane?.decisionEngine;
		if (!engine) return undefined;
		if (this.recordedEngineSource === engine && this.recordedEngine) {
			return this.recordedEngine;
		}
		const recorded: SemanticDecisionEngine = {
			id: engine.id,
			model: engine.model,
			capabilities: () => engine.capabilities(),
			evaluate: async (program, state, options) => {
				// The in-flight record is what lets the POV bar show `S1 eval` only while a real
				// evaluation runs and the Decision graph say what System One is judging; settlement below
				// always closes it and keeps the verdict for the ledger.
				const evaluationId = this.health.start({
					programId: program.id,
					...(options?.consequence ? { consequence: options.consequence } : {}),
					...(options?.evaluationScope ? { evaluationScope: options.evaluationScope } : {}),
					...(options?.occupancy ? { occupancy: options.occupancy } : {}),
					model: engine.model,
				});
				try {
					const evaluation = await engine.evaluate(program, state, options);
					this.health.noteResponse(evaluationId, evaluation.audit ?? evaluation.engine);
					const { verdict, reasons, questionStates } = verdictFromEvaluation(evaluation, options);
					this.health.settleOk(evaluationId, verdict, reasons, questionStates);
					// The ledger id travels on the audit so the caller can attach its decision trace (`noteTrace`).
					return {
						...evaluation,
						audit: {
							engineId: evaluation.engine.id,
							model: evaluation.engine.model,
							programId: evaluation.program.id,
							programVersion: evaluation.program.version,
							confidenceProvenance: evaluation.engine.confidence_provenance,
							...evaluation.audit,
							evaluationId,
						},
					};
				} catch (error) {
					// A cancelled evaluation is not a degraded plane: the abort came from the operator or
					// the caller, and the plane never reported an outcome to judge it by.
					if (
						options?.signal?.aborted ||
						(error instanceof Error && error.name === "AbortError") ||
						isRequestSpendRefusal(error)
					) {
						this.health.settleCancelled(evaluationId, error);
					} else {
						this.health.settleFailed(evaluationId, error);
					}
					throw error;
				}
			},
		};
		this.recordedEngineSource = engine;
		this.recordedEngine = recorded;
		return recorded;
	}

	/** The recorded engine in the retention planner's batched-question shape. */
	semanticDecisionEngine(): ReturnType<typeof createRetentionDecisionEngine> | undefined {
		const engine = this.recordingSemanticEngine();
		return engine ? createRetentionDecisionEngine(engine, this.health) : undefined;
	}

	peekDecisionLedger(): DecisionLedgerStore | undefined {
		return this.deps.isDisposed() ? undefined : this.decisionLedger;
	}

	/**
	 * The decision ledger, opened lazily. A ledger that cannot open (read-only state dir, driver
	 * missing) is reported once and the session runs with process-local records rather than failing.
	 */
	getDecisionLedger(): DecisionLedgerStore | undefined {
		if (this.deps.isDisposed()) return undefined;
		if (this.decisionLedger || (this.decisionLedgerFailure !== undefined && !this.decisionLedgerBusy)) {
			return this.decisionLedger;
		}
		try {
			this.decisionLedger = new DecisionLedgerStore({
				databasePath: decisionLedgerFile(this.deps.agentDirForLedger),
			});
			this.decisionLedgerFailure = undefined;
			this.decisionLedgerBusy = false;
		} catch (error) {
			this.decisionLedgerFailure = error instanceof Error ? error.message : String(error);
			// A locked or busy database clears by itself: the next use tries again. Any other failure (no driver,
			// read-only state directory) is permanent for the session.
			this.decisionLedgerBusy = isSqliteBusy(error);
		}
		return this.decisionLedger;
	}

	/** Why the ledger is unavailable, when it is. */
	getDecisionLedgerFailure(): string | undefined {
		return this.decisionLedgerFailure;
	}

	/** The stage-log sink bound to the current session id; rebound when the session changes. */
	stageSinkForSession(): { readonly key: string; readonly sink: DecisionStageSink } | undefined {
		const ledger = this.getDecisionLedger();
		if (!ledger) return undefined;
		const key = this.deps.getSessionManager().getSessionId();
		if (this.stageSink?.key !== key) {
			this.stageSink = { key, sink: ledger.stageSink(key, this.deps.getSessionManager().getCwd()) };
		}
		return this.stageSink;
	}

	/** Binds the one evaluation sink onto a steering plane; both plane assignments go through here. */
	bindSemanticObserver(plane: SystemOneSteeringPlane | undefined): void {
		plane?.setEvaluationObserver(this.health);
	}

	/** The durable side of the System One ledger, bound to the current session id and cwd. */
	semanticLedgerSink(): SemanticEvaluationDurableSink | undefined {
		const ledger = this.getDecisionLedger();
		if (!ledger) return undefined;
		const sessionId = this.deps.getSessionManager().getSessionId();
		const cwd = this.deps.getSessionManager().getCwd();
		return {
			sessionId,
			readDoubtDecisions: () => ledger.semanticDoubtDecisions(sessionId),
			readSettledDoubtKeys: (evaluationId) => ledger.settledDoubtKeys(sessionId, evaluationId),
			recordDoubtDecision: (decision) => ledger.recordSemanticDoubtDecision(sessionId, decision),
			recordDoubtDecisions: (decisions) => ledger.recordSemanticDoubtDecisions(sessionId, decisions),
			readEvaluations: () =>
				ledger.semanticEvaluations(sessionId).flatMap((row) => {
					if (row.endedAt === undefined || row.outcome === undefined) return [];
					return [
						{
							evaluationId: row.evaluationId,
							programId: row.programId,
							label: row.label,
							...(row.evaluationScope ? { evaluationScope: row.evaluationScope } : {}),
							...(row.questionNamespace ? { questionNamespace: row.questionNamespace } : {}),
							startedAt: row.startedAt,
							endedAt: row.endedAt,
							durationMs: Math.max(0, row.endedAt - row.startedAt),
							outcome: row.outcome,
							...(row.verdict !== undefined ? { verdict: row.verdict } : {}),
							...(row.reasons ? { reasons: row.reasons } : {}),
							...(row.questionStates ? { questionStates: row.questionStates } : {}),
							...(row.trace ? { trace: row.trace } : {}),
							...(row.model ? { model: row.model } : {}),
							...(row.provider ? { provider: row.provider } : {}),
							...(row.usageRefs ? { usageRefs: row.usageRefs } : {}),
							...(row.certificateId ? { certificateId: row.certificateId } : {}),
						},
					];
				}),
			start: (record) =>
				ledger.startSemanticEvaluation({
					evaluationId: record.evaluationId,
					sessionId,
					cwd,
					programId: record.programId,
					label: record.label,
					startedAt: record.startedAt,
					...(record.evaluationScope ? { evaluationScope: record.evaluationScope } : {}),
					...(record.questionNamespace ? { questionNamespace: record.questionNamespace } : {}),
					...(record.consequence ? { consequence: record.consequence } : {}),
					...(record.model ? { model: record.model } : {}),
				}),
			settle: (record) => ledger.settleSemanticEvaluation(record.evaluationId, record),
			noteVerdict: (evaluationId, verdict, reasons, questionStates) =>
				ledger.noteSemanticVerdict(evaluationId, verdict, reasons, questionStates),
			noteTrace: (evaluationId, trace) => ledger.noteSemanticTrace(evaluationId, trace),
		};
	}

	/** Recent System One evaluations: what was judged, when, and what it decided. */
	getSemanticEvaluations(): readonly SemanticEvaluationRecord[] {
		return this.health.getRecentEvaluations();
	}

	/** Subscribes to settled System One evaluations (the Execution pane's System One previews). */
	onSemanticEvaluation(listener: (record: SemanticEvaluationRecord) => void): () => void {
		return this.health.subscribe(listener);
	}

	/** Observed health of this session's semantic plane. */
	getSemanticPlaneHealth(): SemanticPlaneHealth {
		return this.health.getHealth(Boolean(this.steeringPlane?.decisionEngine), this.configured);
	}

	/** Live semantic uncertainty decisions, scoped to this root session by the health recorder. */
	getSemanticUncertainties(): SemanticUncertaintyPort {
		return this.health;
	}

	/** Certificate stores may be shared by sessions. Flush this plane without retiring the shared store. */
	async closeSessionStores(): Promise<void> {
		try {
			await this.steeringPlane?.certificates.flush();
		} finally {
			this.closeDecisionLedger();
		}
	}

	/** Closes the decision ledger and releases its SQLite handle. */
	closeDecisionLedger(): void {
		this.decisionLedger?.close();
		this.decisionLedger = undefined;
	}
}
