import { randomUUID } from "node:crypto";
import { readNoul } from "../../kernel/decision/noul.ts";
import {
	ADVISORY_NOUL_BAND_THRESHOLDS,
	choiceProbability,
	choiceRunnerUp,
	SUPERVISION_CHOICE_MIN_MARGIN,
	SUPERVISION_CHOICE_MIN_PROB,
} from "../../kernel/decision/thresholds.ts";
import {
	compileDecisionProgramForCheckpoint,
	WORKER_SUPERVISION_STATES,
	type WorkerSupervisionState,
} from "../steering/programs.ts";
import { isAdverseAnswer } from "../system-one/policy.ts";
import {
	type SemanticEvaluationOccupancy,
	type SemanticEvaluationScope,
	semanticWorkerTaskScope,
} from "../system-one/semantic-evaluation-ledger.ts";
import type { LiveWorkerAttempt, WorkerSupervisionAction, WorkerSupervisionSignal } from "./types.ts";

export interface SteeringPlane {
	requireCertificate(
		checkpoint: string,
		payload: unknown,
		context?: {
			objectiveId?: string;
			taskId?: string;
			evidenceRevision?: number;
			signal?: AbortSignal;
			occupancy?: SemanticEvaluationOccupancy;
		},
	): Promise<{ certificate_id: string; answers?: Record<string, unknown> }>;
}

export interface DecisionEngine {
	evaluate(
		program: unknown,
		state?: Record<string, unknown>,
		options?: {
			consequence?: string;
			signal?: AbortSignal;
			evaluationScope?: SemanticEvaluationScope;
			occupancy?: SemanticEvaluationOccupancy;
		},
	): Promise<{
		answers?: Record<string, { type?: string; noul?: number; choice?: string; value?: boolean | number }>;
		results?: Record<string, { kind?: string; confidence?: { value?: number }; selected?: unknown }>;
	}>;
}

export interface WorkerSemanticSupervisorDeps {
	steering?: SteeringPlane;
	decisionEngine?: DecisionEngine;
	debounceMs?: number;
	minToolCalls?: number;
	minElapsedMs?: number;
	maxFailures?: number;
}

/**
 * Tool calls a worker makes after a steer before it can be rerouted for the same problem: one full
 * observation window (the churn check's window), enough for the steer to reach a model turn and show.
 */
export const STEER_GRACE_TOOL_CALLS = 3;

/**
 * Tool calls between assessments of otherwise unchanged evidence for healthy workers. The state System One judges
 * carries the tool calls, the failures and the changed files, so a worker that keeps working changes what is being
 * judged; unhealthy, failing, or steered workers keep the tighter cadence below.
 */
export const ASSESSMENT_TOOL_CALL_STEP = 8;
export const UNHEALTHY_ASSESSMENT_TOOL_CALL_STEP = 4;
export const HEALTHY_ASSESSMENT_DEBOUNCE_MS = 15_000;

/** Tool calls a worker needs before the semantic judgment reads it: the smallest count it was measured on. */
export const MIN_ASSESSED_TOOL_CALLS = 5;

export const WORKER_SUPERVISION_DECISION_IDS = ["worker_state", "needs_intervention"] as const;

type IdleBand = "fresh" | "slow" | "stalled";

const WORKER_STATE_SET: ReadonlySet<string> = new Set(WORKER_SUPERVISION_STATES);

/** Coarse timing bucket kept in the cached state instead of volatile `elapsedMs` / monotonic counters. */
function projectIdleBand(attempt: LiveWorkerAttempt): IdleBand {
	if (attempt.isStalled) return "stalled";
	if (attempt.elapsedMs >= 120_000 || (attempt.callsSinceLastChangeOrSteer ?? 0) >= 6) return "stalled";
	if (attempt.elapsedMs >= 30_000 || (attempt.callsSinceLastChangeOrSteer ?? 0) >= 3) return "slow";
	return "fresh";
}

interface ParsedSupervisionAnswers {
	readonly workerState?: WorkerSupervisionState;
	readonly rawWorkerState?: WorkerSupervisionState;
	readonly interventionReading: ReturnType<typeof readNoul>;
	readonly interventionAdverse: boolean;
}

/** Validate and band the collapsed Choice (`worker_state`) + companion Noul (`needs_intervention`) pair. */
function requireSupervisionAnswers(raw: Record<string, unknown>): ParsedSupervisionAnswers {
	const rawChoice = raw.worker_state;
	const chosen =
		typeof rawChoice === "string"
			? rawChoice
			: rawChoice && typeof rawChoice === "object"
				? ((rawChoice as { choice?: unknown; selected?: unknown }).choice ??
					(rawChoice as { selected?: unknown }).selected)
				: undefined;
	if (typeof chosen !== "string" || !WORKER_STATE_SET.has(chosen)) {
		throw new Error("Missing or invalid answer for choice decision 'worker_state'");
	}
	const rawWorkerState = chosen as WorkerSupervisionState;
	const prob = choiceProbability(rawChoice, rawWorkerState);
	const runnerUp = choiceRunnerUp(rawChoice, rawWorkerState);
	const clearsThreshold =
		prob !== undefined
			? prob >= SUPERVISION_CHOICE_MIN_PROB && (!runnerUp || prob - runnerUp.p >= SUPERVISION_CHOICE_MIN_MARGIN)
			: typeof rawChoice === "string";
	const interventionReading = readNoul(raw.needs_intervention, "required_false", ADVISORY_NOUL_BAND_THRESHOLDS);
	if (interventionReading === "unasked") {
		throw new Error("Missing answer for boolean decision 'needs_intervention'");
	}
	return {
		workerState: clearsThreshold ? rawWorkerState : undefined,
		rawWorkerState,
		interventionReading,
		interventionAdverse: isAdverseAnswer(raw.needs_intervention) || interventionReading === "hard_fail",
	};
}

/** Semantic supervision stopped for one attempt after repeated evaluation failures; the worker continues. */
export class WorkerSupervisionPausedError extends Error {
	readonly attemptId: string;
	readonly failures: number;

	constructor(attemptId: string, failures: number, cause: unknown) {
		super(
			`Worker supervision paused for attempt ${attemptId} after ${failures} failed evaluations; the worker continues unsupervised: ${cause instanceof Error ? cause.message : String(cause)}`,
			{ cause },
		);
		this.name = "WorkerSupervisionPausedError";
		this.attemptId = attemptId;
		this.failures = failures;
	}
}

/**
 * WorkerSemanticSupervisor:
 * Bounded live supervision of workers to detect stalls, repetitions, gaps, and readiness for verification.
 * Emits WorkerSupervisionSignal without human loops or expanding authority.
 * Implements FR-060..FR-069.
 */
export class WorkerSemanticSupervisor {
	private readonly steering?: SteeringPlane;
	private readonly decisionEngine?: DecisionEngine;
	private readonly debounceMs: number;
	private readonly explicitDebounceMs: boolean;
	private readonly minToolCalls: number;
	private readonly minElapsedMs: number;

	private readonly lastAssessmentAt = new Map<string, number>();
	private readonly lastAssessmentHash = new Map<string, string>();
	private readonly steeringInterventions = new Map<string, number>();
	private readonly steeredAtToolCalls = new Map<string, number>();
	private readonly inFlightAssessments = new Set<string>();
	private readonly consecutiveFailures = new Map<string, number>();
	private readonly openBreakers = new Set<string>();
	private readonly maxFailures: number;

	constructor(deps: WorkerSemanticSupervisorDeps) {
		this.steering = deps.steering;
		this.decisionEngine = deps.decisionEngine;
		this.explicitDebounceMs = deps.debounceMs !== undefined;
		this.debounceMs = deps.debounceMs ?? 5000;
		this.minToolCalls = deps.minToolCalls ?? MIN_ASSESSED_TOOL_CALLS;
		this.minElapsedMs = deps.minElapsedMs ?? 3000;
		this.maxFailures = deps.maxFailures ?? 3;
	}

	getPriorSteeringCount(attemptId: string): number {
		return this.steeringInterventions.get(attemptId) ?? 0;
	}

	clearRecoveredSteering(
		attempt: LiveWorkerAttempt,
		priorCount = this.getPriorSteeringCount(attempt.attemptId),
	): void {
		if (!priorCount || attempt.isStalled || attempt.isRepeating) return;
		if (!this.steerGraceElapsed(attempt.attemptId, attempt.toolCalls)) return;
		this.steeringInterventions.delete(attempt.attemptId);
		this.steeredAtToolCalls.delete(attempt.attemptId);
	}

	signalIdentity(attempt: LiveWorkerAttempt, signalId = `sig-${randomUUID().slice(0, 8)}`) {
		return {
			schema_version: "1.0" as const,
			signal_id: signalId,
			objective_id: attempt.objectiveId,
			task_id: attempt.taskId,
			attempt_id: attempt.attemptId,
			created_at: new Date().toISOString(),
		};
	}

	/**
	 * Commit one successfully accepted steer for anti-oscillation across semantic and deterministic
	 * supervision. `toolCalls` is the attempt's executed tool-call count at the control boundary, the
	 * start of its grace window.
	 */
	noteSteering(attemptId: string, toolCalls = 0): number {
		const next = this.getPriorSteeringCount(attemptId) + 1;
		this.steeringInterventions.set(attemptId, next);
		this.steeredAtToolCalls.set(attemptId, toolCalls);
		return next;
	}

	/** A failed control action changed no worker state, so the same evidence may be assessed again. */
	invalidateAssessment(attemptId: string): void {
		this.lastAssessmentAt.delete(attemptId);
		this.lastAssessmentHash.delete(attemptId);
	}

	/**
	 * Whether the worker has had the chance to act on its last steer: a full observation window of tool
	 * calls made after the steer was sent. A steer is delivered at the worker's next model turn, so a
	 * reroute before then cancels a worker that never saw the correction.
	 */
	steerGraceElapsed(attemptId: string, toolCalls: number): boolean {
		const steeredAt = this.steeredAtToolCalls.get(attemptId);
		return steeredAt === undefined || toolCalls - steeredAt >= STEER_GRACE_TOOL_CALLS;
	}

	/**
	 * Observes a live worker attempt and produces a supervision signal if intervention or check is needed.
	 * Implements FR-060..FR-069.
	 */
	async observe(attempt: LiveWorkerAttempt, signal?: AbortSignal): Promise<WorkerSupervisionSignal | undefined> {
		signal?.throwIfAborted();
		const steeredAt = this.steeredAtToolCalls.get(attempt.attemptId);
		if (
			steeredAt !== undefined &&
			Math.min(attempt.toolCalls - steeredAt, attempt.callsSinceLastChangeOrSteer ?? 0) > STEER_GRACE_TOOL_CALLS * 2
		) {
			return {
				...this.signalIdentity(attempt),
				action: "stop_and_reroute",
				certificate_id: "deterministic:post_steer_spin",
				reason_codes: ["post_steer_no_new_progress"],
				explanation: "Worker repeated known targets or commands without progress after steering.",
			};
		}

		// FR-062: Early churn is deterministic. Semantic assessment needs a full observation window.
		const priorSteeringCount = this.getPriorSteeringCount(attempt.attemptId);
		const isHealthy =
			!attempt.isStalled &&
			!attempt.isRepeating &&
			(attempt.recentFailures?.length ?? 0) === 0 &&
			priorSteeringCount === 0;
		const effectiveDebounceMs =
			isHealthy && !this.explicitDebounceMs ? HEALTHY_ASSESSMENT_DEBOUNCE_MS : this.debounceMs;
		const toolCallStep = isHealthy ? ASSESSMENT_TOOL_CALL_STEP : UNHEALTHY_ASSESSMENT_TOOL_CALL_STEP;
		if (
			this.openBreakers.has(attempt.attemptId) ||
			attempt.toolCalls < this.minToolCalls ||
			attempt.elapsedMs < this.minElapsedMs ||
			this.inFlightAssessments.has(attempt.attemptId) ||
			Date.now() - (this.lastAssessmentAt.get(attempt.attemptId) ?? 0) < effectiveDebounceMs
		)
			return undefined;

		// FR-061: A stalled worker's evidence may be unchanged when the grace window expires.
		const tail = attempt.outputTail ? attempt.outputTail.slice(-2000) : "";
		const assessmentHash = [
			attempt.evidenceRevision ?? 1,
			tail,
			Boolean(attempt.isStalled),
			Boolean(attempt.isRepeating),
			priorSteeringCount,
			this.steerGraceElapsed(attempt.attemptId, attempt.toolCalls),
			Math.floor(attempt.toolCalls / toolCallStep),
			attempt.recentFailures?.length ?? 0,
			attempt.changedFiles?.length ?? 0,
		].join(":");
		if (this.lastAssessmentHash.get(attempt.attemptId) === assessmentHash) return undefined;

		// Cache-stable state: exclude volatile `attemptId`, `elapsedMs`, `toolCalls`, and `evidenceRevision`.
		const state = {
			objectiveId: attempt.objectiveId,
			taskId: attempt.taskId,
			role: attempt.role,
			mission: attempt.mission,
			idleBand: projectIdleBand(attempt),
			recentToolNames: attempt.recentToolNames ? [...attempt.recentToolNames] : [],
			outputTail: tail,
			changedFiles: attempt.changedFiles ? [...attempt.changedFiles] : [],
			recentFailures: attempt.recentFailures ? [...attempt.recentFailures] : [],
			priorSteeringCount,
			isStalled: Boolean(attempt.isStalled),
			isRepeating: Boolean(attempt.isRepeating),
		};
		const evidenceRevision = attempt.evidenceRevision ?? 1;

		this.inFlightAssessments.add(attempt.attemptId);
		this.lastAssessmentAt.set(attempt.attemptId, Date.now());

		try {
			let certId = `cert-supervision-${Date.now()}`;
			let parsed: ParsedSupervisionAnswers;

			try {
				if (this.steering) {
					const cert = await this.steering.requireCertificate("JEV-WORKER-SUPERVISION", state, {
						objectiveId: attempt.objectiveId,
						taskId: attempt.taskId,
						evidenceRevision,
						signal,
						occupancy: "background",
					});
					certId = cert.certificate_id;
					parsed = requireSupervisionAnswers((cert.answers ?? {}) as Record<string, unknown>);
				} else if (this.decisionEngine) {
					// The same canonical program the steering plane compiles; never an inline copy.
					const evalRes = await this.decisionEngine.evaluate(
						compileDecisionProgramForCheckpoint("JEV-WORKER-SUPERVISION", state),
						state as unknown as Record<string, unknown>,
						{
							consequence: "medium",
							occupancy: "background",
							signal,
							evaluationScope: semanticWorkerTaskScope(attempt.objectiveId, attempt.taskId),
						},
					);
					const merged: Record<string, unknown> = {};
					for (const id of WORKER_SUPERVISION_DECISION_IDS) {
						merged[id] = evalRes.results?.[id] ?? evalRes.answers?.[id];
					}
					parsed = requireSupervisionAnswers(merged);
				} else {
					// Unbound supervisor (no plane): local stall/repeat heuristics, never empty answers.
					const localState: WorkerSupervisionState = attempt.isStalled
						? "stuck"
						: attempt.isRepeating
							? "repeating"
							: "progressing";
					parsed = requireSupervisionAnswers({
						worker_state: {
							choice: localState,
							probabilities: Object.fromEntries(
								WORKER_SUPERVISION_STATES.map((option) => [option, option === localState ? 0.9 : 0.02]),
							),
						},
						needs_intervention: attempt.isStalled || attempt.isRepeating ? 0.9 : 0.1,
					});
				}
				this.consecutiveFailures.delete(attempt.attemptId);
			} catch (err) {
				const fails = (this.consecutiveFailures.get(attempt.attemptId) ?? 0) + 1;
				this.consecutiveFailures.set(attempt.attemptId, fails);
				if (fails >= this.maxFailures) {
					// The observer failed, not the worker: stop spending System One calls on this attempt and let
					// the worker keep running. The failure still reaches the caller once, below.
					this.openBreakers.add(attempt.attemptId);
					throw new WorkerSupervisionPausedError(attempt.attemptId, fails, err);
				}
				throw err;
			}

			// FR-064: Deterministic Intervention Policy over `worker_state` + `needs_intervention`.
			// FR-068: Continuing is silent unless a branch supplies an intervention.
			let action: WorkerSupervisionAction = "continue";
			let summaryEvent: string | undefined;
			const reasonCodes: string[] = [];
			const interventionAdverse = parsed.interventionAdverse;
			const interventionClear = parsed.interventionReading === "hard_pass";
			const workerState = parsed.workerState;

			if (workerState === "blocked" && !interventionClear) {
				action = "mark_external_block";
				summaryEvent = "External block detected · worker is waiting on external dependencies";
				reasonCodes.push("external_block_detected");
			} else if (workerState === "ready_for_verify" && !interventionClear) {
				action = "request_verifier";
				summaryEvent = "Verification requested · implementation complete, independent proof missing";
				reasonCodes.push("independent_verification_needed");
			} else if (workerState === "off_track" && !interventionClear) {
				if (priorSteeringCount === 0) {
					action = "steer_now";
					summaryEvent = "Worker redirected now · work off the mission";
					reasonCodes.push("worker_off_track_steer_now");
				} else if (!this.steerGraceElapsed(attempt.attemptId, attempt.toolCalls)) {
					reasonCodes.push("steer_grace_pending");
				} else {
					action = "stop_and_reroute";
					summaryEvent = "Worker rerouted · progress stalled after steering";
					reasonCodes.push("worker_stalled_repeated_reroute");
				}
			} else if (
				((workerState === "stuck" || workerState === "repeating") && !interventionClear) ||
				(interventionAdverse && workerState !== "progressing")
			) {
				// FR-065: Anti-oscillation (one steer + grace period, then stop and reroute).
				if (priorSteeringCount === 0) {
					action = "steer_once";
					summaryEvent =
						workerState === "repeating"
							? "Worker steering initiated · strategy repeating"
							: "Worker steering initiated · progress stalled or insufficient";
					reasonCodes.push("worker_stuck_steer_once");
				} else if (!this.steerGraceElapsed(attempt.attemptId, attempt.toolCalls)) {
					reasonCodes.push("steer_grace_pending");
				} else if (!attempt.isStalled && !attempt.isRepeating) {
					reasonCodes.push("reroute_without_observed_stall");
				} else {
					action = "stop_and_reroute";
					summaryEvent = "Worker rerouted · progress stalled after steering";
					reasonCodes.push("worker_stalled_repeated_reroute");
				}
			} else {
				reasonCodes.push("worker_progressing_normally");
				if (!(attempt.callsSinceLastChangeOrSteer ?? 0) && workerState === "progressing" && interventionClear) {
					this.clearRecoveredSteering(attempt, priorSteeringCount);
				}
			}

			const signalRecord: WorkerSupervisionSignal = {
				...this.signalIdentity(attempt),
				action,
				certificate_id: certId,
				reason_codes: reasonCodes,
				explanation: summaryEvent ?? `Supervisor observed worker state: action=${action}`,
				summaryEvent,
			};

			// Only a complete verdict owns this assessment identity. A semantic failure retains the
			// admission timestamp for debounce but leaves identical evidence retryable afterward.
			this.lastAssessmentHash.set(attempt.attemptId, assessmentHash);
			return signalRecord;
		} finally {
			this.inFlightAssessments.delete(attempt.attemptId);
		}
	}
}
