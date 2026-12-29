/**
 * A session's prompt-cache controller: the foreground's side of the lane guard (`CacheLaneGuard` holds custody,
 * knowledge, observations and worker conversations' guard), cold-moment transitions, and cache-priced objective
 * executor selection. Live resource changes pass through LiveReloadCustody before replacing the prompt or tool surface.
 */

import type { Api, AssistantMessage, Model } from "@caupulican/pi-ai";
import { cleanupSessionResources } from "@caupulican/pi-ai/session-resources";
import { estimateTokens } from "../kernel/compaction/compaction.ts";
import type { ProviderRequestSnapshotContext } from "../kernel/loop-config.ts";
import { capturePublishedMessagePrefix, messageHistoryVersion } from "../kernel/message-revision.ts";
import type { SessionManager } from "../kernel/session/session-manager.ts";
import { MAX_DELEGATE_STATUS_OUTPUT_BYTES } from "../kernel/tool-contracts/tool-helper-contracts.ts";
import type { AgentMessage } from "../kernel/types.ts";
import { causeHeadline } from "../kernel/utils/error-text.ts";
import type { WorkerDelegationRunOutcome } from "./agent-session-contracts.ts";
import type { LaneRecord } from "./autonomy/lane-tracker.ts";
import { markToolFreeCacheRequest } from "./cache-trace.ts";
import {
	type EffectiveModelPricing,
	priceExecutor,
	resolveEffectiveModelPricing,
} from "./compaction/early-compaction-economics.ts";
import type { SelfCompactionReleaseOutcome } from "./compaction/self-compaction.ts";
import type { CacheCustody } from "./context/cache-custody.ts";
import type { CacheKnowledge, CompactionCacheFacts } from "./context/cache-knowledge.ts";
import { CacheLaneGuard } from "./context/cache-lane-guard.ts";
import { cacheLaneKey } from "./context/cache-observation-recorder.ts";
import type { ContextEngine } from "./context-engine/index.ts";
import type { WorkerResponseObservation } from "./delegation/worker-attempt-executor.ts";
import type { WorkerDelegationRequest } from "./delegation/worker-delegation-request.ts";
import type { ContextUsage } from "./extensions/index.ts";
import { buildObjectiveRoutePrompt } from "./goals/goal-continuation-prompt.ts";
import type { GoalState } from "./goals/goal-state.ts";
import { LiveReloadCustody } from "./live-reload-custody.ts";
import {
	formatGatheredEvidence,
	GATHERED_EVIDENCE_CUSTOM_TYPE,
	gatheringQuestions,
	gatherWithMinions,
	minionInstructions,
} from "./minion-gathering.ts";
import type { LastSentRequest } from "./models/compaction-support.ts";
import {
	assertCurrentGoalObjective,
	ObjectiveExecutionInterruptedError,
} from "./objective-execution/current-objective-execution.ts";
import {
	type ObjectiveRoute,
	PENDING_WORKER_EXECUTOR,
	type RetrievalDisposition,
	workerRouteAdmission,
} from "./objective-execution/objective-route.ts";
import type { CacheDecisionRow, DecisionLedgerStore } from "./operator-projection/decision-ledger-store.ts";
import type { ObjectiveContract } from "./orchestration/contracts.ts";
import { latestRequestSnapshot } from "./orchestration/request-snapshot-fingerprints.ts";

const ZERO_WORKER_PRICING: EffectiveModelPricing = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
};

export interface SessionCacheControllerDeps {
	getSessionManager(): SessionManager;
	getSessionId(): string;
	getCwd(): string;
	getMessages(): readonly AgentMessage[];
	/** The lineage the foreground's requests are made on (see `historyLineage`; ICM turns are their own lineage). */
	getForegroundLineage(): string;
	setMessages(messages: AgentMessage[]): void;
	getModel(): Model<Api> | undefined;
	getContextUsage(): ContextUsage | undefined;
	getDecisionLedger(): DecisionLedgerStore | undefined;
	isLiveReloadBusy?(): boolean;
	isLiveReloadDisposed?(): boolean;
	isLiveReloadCompacting?(): boolean;
	getLiveReloadGeneration?(): number;
	prepareLiveReload?(): Promise<void>;
	liveExtensionChange?(path: string | undefined, action: "unload" | "load" | "reconcile"): Promise<void>;
	isProjectTrusted?(): boolean;
	areProjectInstructionsEnabled?(): boolean;
	advancePromptDate(): boolean;
	drainDeferredSkills?(reason: string): readonly string[];
	refreshBaseSystemPrompt(revoke?: boolean): boolean;
	resetSanitizerPrefixHorizon(): void;
	previewWorkerModel(role?: "explorer" | "implementer"): Model<Api> | undefined;
	findModel?(provider: string, modelId: string): Model<Api> | undefined;
	getGoalState(): GoalState | undefined;
	getObjective(id: string): Pick<ObjectiveContract, "description" | "acceptanceCriteria"> | undefined;
	executeObjectiveRootRoute(
		route: ObjectiveRoute,
		signal: AbortSignal | undefined,
		submitted: () => void,
	): Promise<unknown>;
	runWorkerDelegationOnce(
		request: WorkerDelegationRequest,
		onStarted: (record: LaneRecord) => void,
	): Promise<WorkerDelegationRunOutcome>;
	sendNextTurnCustomMessage(
		message: { customType: string; content: string; display: boolean },
		assertCurrent: () => void,
	): Promise<void>;
	/** Reports a host failure the session keeps running through. */
	warn(message: string): void;
	contextEngine?: ContextEngine;
}

export class SessionCacheController {
	private readonly deps: SessionCacheControllerDeps;
	/** The session's lane guard: custody, knowledge and worker conversations' guard, shared with worker request planning. */
	readonly guard: CacheLaneGuard;
	readonly custody: CacheCustody;
	readonly knowledge: CacheKnowledge;
	readonly liveReload: LiveReloadCustody;
	lastSentRequest: LastSentRequest | undefined;
	private lastProjectTrusted: boolean | undefined;
	private instructionsEnabled: boolean | undefined;

	constructor(deps: SessionCacheControllerDeps) {
		this.deps = deps;
		this.lastProjectTrusted = deps.isProjectTrusted?.();
		this.instructionsEnabled = deps.areProjectInstructionsEnabled?.();
		this.guard = new CacheLaneGuard(deps);
		this.custody = this.guard.custody;
		this.knowledge = this.guard.knowledge;
		this.liveReload = new LiveReloadCustody(
			this.custody,
			() =>
				deps.isLiveReloadCompacting?.()
					? "context compaction or branch summarization is active"
					: (deps.isLiveReloadBusy?.() ?? false),
			() => deps.getLiveReloadGeneration?.() ?? 0,
			deps.warn,
			deps.liveExtensionChange,
			deps.prepareLiveReload,
			deps.isLiveReloadDisposed,
		);
	}

	refreshSettingsPrompt(options?: { mandatory?: boolean; reason?: string }): void {
		const trusted = this.deps.isProjectTrusted?.();
		const enabled = this.deps.areProjectInstructionsEnabled?.();
		const trustRevoked = this.lastProjectTrusted === true && trusted === false;
		const disabled = this.instructionsEnabled === true && enabled === false && this.lastProjectTrusted !== false;
		const revoked = Boolean(options?.mandatory || disabled || trustRevoked);
		this.instructionsEnabled = enabled;
		if (trusted !== undefined) this.lastProjectTrusted = trusted;
		if (revoked) this.custody.withdraw("extension_system_prompt");
		const reason =
			options?.reason ?? (disabled && !trustRevoked ? "project instructions disabled" : "project trust revoked");
		this.liveReload.requestPromptChange(
			"settings-prompt",
			() => this.refreshPrompt(revoked),
			revoked ? { mandatory: true, sanctionKind: "safety_removal", reason } : undefined,
		);
	}

	refreshLiveSkills(refresh: () => void): void {
		this.liveReload.requestPromptChange("skills", () => {
			refresh();
			return this.refreshPrompt();
		});
	}

	private refreshPrompt(revoke = false): boolean {
		return this.deps.refreshBaseSystemPrompt(revoke) && !this.isSystemPromptCold();
	}

	recordLastSentRequest({
		model,
		context,
		requestOnlyCustomTypes,
		sourceBoundary,
		sourceContext,
	}: Pick<
		ProviderRequestSnapshotContext,
		"model" | "context" | "requestOnlyCustomTypes" | "sourceBoundary" | "sourceContext"
	>): void {
		if (sourceContext.surfaceChange) {
			markToolFreeCacheRequest(context);
			this.custody.sanction("safety_removal", sourceContext.surfaceChange, {
				lane: cacheLaneKey(model.api, model.provider, model.id),
			});
		}
		const sessionManager = this.deps.getSessionManager();
		const assertBranch = sessionManager.captureBranchContext();
		const boundary = sourceBoundary ?? {
			count: sourceContext.messages.length,
			last: sourceContext.messages.at(-1),
		};
		// Unclassified extensions can retain and mutate raw rows without publishing an edit.
		const prefixIsCurrent = messageHistoryVersion(sourceContext.messages)
			? capturePublishedMessagePrefix(() => this.deps.getMessages(), boundary.count)
			: () => false;
		this.lastSentRequest = {
			model,
			context,
			requestOnlyCustomTypes,
			sourceBoundary: boundary,
			assertSourceBranch: () => {
				if (this.deps.getSessionManager() !== sessionManager)
					throw new Error("The provider request belongs to an earlier session.");
				assertBranch();
				if (!prefixIsCurrent()) throw new Error("The accepted provider request prefix changed.");
			},
		};
	}

	/**
	 * One cache observation per provider response, joined to the request snapshot that opened it (see
	 * `CacheLaneGuard.observeResponse`).
	 */
	recordObservation(
		message: AssistantMessage,
		/** A worker conversation's own history and request snapshot; omitted, the foreground's. */
		conversation?: WorkerResponseObservation,
	): void {
		if (conversation) {
			this.guard.observeWorkerResponse(message, conversation);
			return;
		}
		try {
			const foreground = latestRequestSnapshot(this.deps.getSessionManager());
			this.guard.observeResponse(message, {
				sessionId: this.deps.getSessionId(),
				snapshot: foreground,
				openedAt: foreground && Date.parse(foreground.timestamp),
				history: this.deps.getMessages(),
				lineage: this.deps.getForegroundLineage(),
			});
		} catch {
			// Telemetry only.
		}
	}

	/** Superseding skill records append at a turn boundary. Idle alone does not expire a warm system prompt. */
	finishForegroundTurn(): void {
		this.drainSkills("foreground turn boundary");
	}

	private drainSkills(reason: string): void {
		if (this.deps.drainDeferredSkills?.(reason).length) {
			const engine = this.deps.contextEngine;
			engine?.applyMutation({ kind: "cold_skill_swap", expectedEpoch: engine.epoch, atColdBoundary: true, reason });
		}
	}

	resetHistory(): void {
		this.lastSentRequest = undefined;
		this.deps.contextEngine?.resetHistory();
	}

	private compacted(reason: string): void {
		const engine = this.deps.contextEngine;
		engine?.applyMutation({ kind: "compact", expectedEpoch: engine.epoch, explicit: true, reason });
		this.lastSentRequest = undefined;
		this.atColdMoment(reason);
	}

	/**
	 * A cold moment: every surface change that waited applies, and the prompt's pinned date advances to
	 * today. Each is sanctioned for the next request.
	 */
	atColdMoment(reason: string): void {
		this.custody.flushColdMoment(reason);
		this.deps.contextEngine?.drainColdMoment(reason);
		this.drainSkills(reason);
		if (this.deps.advancePromptDate()) {
			this.custody.sanction("date", `the prompt's date advanced (${reason})`);
			this.deps.refreshBaseSystemPrompt();
		}
	}

	/** A system prompt change is cold only when the selected session lane has no warm prefix. */
	isSystemPromptCold(): boolean {
		const model = this.deps.getModel();
		return !model || this.laneCold(cacheLaneKey(model.api, model.provider, model.id)) !== false;
	}

	/** A compaction's measured effect on the session's own lane (see `CacheLaneGuard.recordCompactionOutcome`). */
	recordCompactionOutcome(outcome: Parameters<CacheLaneGuard["recordCompactionOutcome"]>[0]): void {
		this.guard.recordCompactionOutcome(outcome);
	}

	/** The learned cache facts an early compaction of the session's own lane on `model` is priced with, at `now`. */
	compactionEconomics(model: Model<Api>, now: number): CompactionCacheFacts {
		const lane = cacheLaneKey(model.api, model.provider, model.id);
		return this.knowledge.compactionFacts(this.deps.getSessionId(), lane, now, () =>
			this.deps.getForegroundLineage(),
		);
	}

	/** Whether the lane's cache is expected gone at the real idle gap: a surface change there costs nothing. */
	laneCacheGone(model: Model<Api>, conversation?: string): boolean {
		return this.laneCold(cacheLaneKey(model.api, model.provider, model.id), conversation) === true;
	}

	/** A never-used lane is safe for a prompt change, but proves no cache has expired. */
	private laneCold(lane: string, conversation?: string): boolean | undefined {
		const { previous, retained } = this.knowledge.currentRetention(
			conversation ?? this.deps.getSessionId(),
			lane,
			Date.now(),
		);
		if (!previous) return undefined;
		return retained !== undefined && retained.retained + retained.standardError <= 0;
	}

	recordDecision(decision: Omit<CacheDecisionRow, "sessionId" | "cwd">): void {
		this.guard.recordDecision(decision);
	}

	refreshAfterCompaction(): void {
		this.deps.setMessages(this.deps.getSessionManager().buildSessionContext().messages);
		// A compaction rewrites the history every lane sends: the next request's break is sanctioned, and it
		// is a cold moment for every surface change that waited.
		this.custody.sanction("compaction", "a compaction replaced the history");
		this.compacted("compaction");
		// The compacted history replaces the one the sent-prefix marks were counting: none of it has been
		// sent in this form. Without the reset the monotone mark kept the pre-compaction count, so the whole
		// new history read as already sent (no context-GC packing, no sanitizer dedup) until it regrew past
		// that count. A compaction applied inside a run lowers the run's marks itself on `replan`.
		this.deps.resetSanitizerPrefixHorizon();
		// A failed release must not turn an applied compaction into a failure, but it is reported, never swallowed.
		try {
			cleanupSessionResources(this.deps.getSessionId());
		} catch (error) {
			const detail =
				error instanceof AggregateError
					? `${error.message}: ${error.errors.map(causeHeadline).join("; ")}`
					: causeHeadline(error);
			this.deps.warn(
				`Provider session resources were not released after compaction (the compaction stays applied): ${detail}`,
			);
		}
	}

	/**
	 * Sanctions the next turn's history reset after ICM `self_compact` releases the previous turn's context,
	 * and records the measured compaction outcome so cache-priced early-compaction gating is informed under ICM.
	 */
	onSelfCompactionTurnReleased(outcome?: SelfCompactionReleaseOutcome): void {
		this.custody.sanction("compaction", "self-compaction released the turn context");
		this.compacted("self-compaction");
		const model = this.deps.getModel();
		if (
			outcome &&
			model &&
			outcome.laneKey !== undefined &&
			outcome.laneKey === cacheLaneKey(model.api, model.provider, model.id)
		) {
			this.recordCompactionOutcome({
				model,
				basis: "icm_note",
				tokensBefore: outcome.tokensBefore,
				tokensAfter: outcome.tokensAfter,
				outputTokens: outcome.outputTokens,
			});
		}
	}

	/**
	 * The root (the talker) or a minion fan-out for a retrieve route (`priceExecutor`). The talker's
	 * cost is its learned requests for this route kind reading its prefix; every independent worker pays
	 * its own actual brief and bounded report. The workers are priced on the model admission would use
	 * now (the owner's pin for the role, account routing, or the session model).
	 */
	chooseObjectiveExecutor(
		route: ObjectiveRoute,
		candidate?: { provider: string; modelId: string } | "any",
	): "root" | "worker" {
		const briefTokens = estimateTokens({
			role: "user",
			content: buildObjectiveRoutePrompt(route).text,
			timestamp: 0,
		});
		return this.priceObjectiveExecutor(route, briefTokens, 1, { candidate });
	}

	/** Price a retrieve route against the exact immutable question fan-out execution will consume. */
	chooseRetrieveExecutor(route: ObjectiveRoute, questions: readonly string[]): "root" | "worker" {
		const briefTokens = Math.max(
			0,
			...questions.map((question) =>
				estimateTokens({ role: "user", content: minionInstructions(question), timestamp: 0 }),
			),
		);
		return this.priceObjectiveExecutor(route, briefTokens, questions.length, { role: "explorer" });
	}

	/** One cache-economic owner for discretionary root-versus-worker objective execution. */
	priceObjectiveExecutor(
		route: ObjectiveRoute,
		briefTokens: number,
		workers: number,
		options?: { role?: "explorer" | "implementer"; candidate?: { provider: string; modelId: string } | "any" },
	): "root" | "worker" {
		const model = this.deps.getModel();
		const prefixTokens = this.deps.getContextUsage()?.tokens ?? 0;
		const pricing = model ? resolveEffectiveModelPricing(model, prefixTokens) : undefined;
		const lowerBound = options?.candidate === "any";
		const candidate = options?.candidate && options.candidate !== "any" ? options.candidate : undefined;
		const candidateModel = candidate ? this.deps.findModel?.(candidate.provider, candidate.modelId) : undefined;
		const workerModel = lowerBound
			? undefined
			: (candidateModel ?? this.deps.previewWorkerModel(options?.role) ?? model);
		const workerPrefixTokens = this.knowledge.medianWorkerPrefixTokens(Date.now());
		const verdict = priceExecutor({
			talkerPrefixTokens: prefixTokens,
			briefTokens,
			reportTokens: estimateTokens({
				role: "user",
				content: " ".repeat(MAX_DELEGATE_STATUS_OUTPUT_BYTES),
				timestamp: 0,
			}),
			workers,
			requests: this.deps.getDecisionLedger()?.learnedRootRouteRequests(route.route),
			workerPrefixTokens,
			talker: pricing,
			worker: lowerBound
				? ZERO_WORKER_PRICING
				: workerModel
					? resolveEffectiveModelPricing(workerModel, (workerPrefixTokens ?? 0) + briefTokens)
					: undefined,
		});
		if (!lowerBound || verdict.executor === "root") {
			this.recordDecision({
				kind: "executor",
				decidedAt: Date.now(),
				admit: verdict.executor === "worker",
				reason: verdict.reason,
				detail: {
					route: route.route,
					prefixTokens,
					briefTokens,
					workers,
					...(workerModel ? { workerModel: `${workerModel.provider}/${workerModel.id}` } : {}),
				},
			});
		}
		return verdict.executor;
	}

	/**
	 * The objective loop's retrieve route: the talker reads on its warm prefix, or minions (read-only
	 * workers, no forked turns) each gather one question on a small brief (`priceExecutor` decides, as
	 * for any route the root may take). Only accepted reports reach the talker, as one bounded evidence
	 * record on its next turn.
	 */
	async retrieveForObjective(
		route: ObjectiveRoute,
		signal?: AbortSignal,
		submitted?: (executor: "root" | "worker") => void,
	): Promise<RetrievalDisposition> {
		const sessionId = this.deps.getSessionId();
		const goal = assertCurrentGoalObjective(route.objective_id, this.deps.getGoalState());
		const durable = goal ? undefined : this.deps.getObjective(route.objective_id);
		const objective = goal?.userGoal ?? durable?.description ?? route.objective_id;
		const requirements =
			goal?.requirements ?? durable?.acceptanceCriteria.map(({ id, description }) => ({ id, text: description }));
		const targets = route.target_requirement_ids && new Set(route.target_requirement_ids);
		const questions = gatheringQuestions(
			objective,
			targets && (requirements ?? []).filter((item) => targets.has(item.id)),
		);
		const assertCurrent = () => {
			signal?.throwIfAborted();
			if (sessionId !== this.deps.getSessionId()) throw new ObjectiveExecutionInterruptedError("session_replaced");
			assertCurrentGoalObjective(route.objective_id, this.deps.getGoalState());
		};
		const noteExecutor =
			submitted ??
			((executor: "root" | "worker") =>
				this.deps.getDecisionLedger()?.noteRouteExecutor(sessionId, route.cycle_id, executor, route.objective_id));
		const runRoot = async () => {
			assertCurrent();
			await this.deps.executeObjectiveRootRoute(route, signal, () => noteExecutor("root"));
			return "root" as const;
		};
		assertCurrent();
		if (!questions.length || this.chooseRetrieveExecutor(route, questions) === "root") return runRoot();
		let workerAdmitted = false;
		let workerPending = false;
		const admitWorker = () => {
			if (!workerAdmitted) noteExecutor("worker");
			workerAdmitted = true;
		};
		const reports = await gatherWithMinions(questions, async (question) => {
			assertCurrent();
			const run = await this.deps.runWorkerDelegationOnce(
				{
					objectiveId: route.objective_id,
					objectiveRouteOrigin: {
						sessionId,
						objectiveId: route.objective_id,
						cycleId: route.cycle_id,
						executor: "worker",
					},
					instructions: minionInstructions(question),
					authority: { readOnly: true },
					forkTurns: "none",
					assertReceiptAdmission: assertCurrent,
					// Ordinary admission reuses a compatible idle specialist; each question is a new task,
					// not authorization to allocate an independent copy of its retained session.
				},
				(record) => {
					if (workerRouteAdmission({ record }).started) admitWorker();
				},
			);
			const admission = workerRouteAdmission(run);
			if (admission.started) admitWorker();
			else if (admission.pending) workerPending = true;
			assertCurrent();
			if (!run.started || !run.outcome)
				return { question, accepted: false, reason: run.skipReason ?? "not started" };
			const { claim } = run.outcome;
			const inconclusive = claim.inconclusive?.filter((item) => item.trim().length > 0);
			if (run.outcome.accepted) {
				return {
					question,
					accepted: true,
					summary: claim.summary,
					...(inconclusive?.length ? { inconclusive } : {}),
				};
			}
			if (
				(run.outcome.laneStatus === "succeeded" || claim.status === "completed") &&
				claim.summary.trim() &&
				inconclusive?.length
			) {
				return {
					question,
					accepted: false,
					reason: run.outcome.reasonCode,
					summary: claim.summary,
					inconclusive,
				};
			}
			return { question, accepted: false, reason: run.outcome.reasonCode };
		});
		if (!workerAdmitted) return workerPending ? PENDING_WORKER_EXECUTOR : runRoot();
		await this.deps.sendNextTurnCustomMessage(
			{
				customType: GATHERED_EVIDENCE_CUSTOM_TYPE,
				content: formatGatheredEvidence(reports, MAX_DELEGATE_STATUS_OUTPUT_BYTES),
				display: true,
			},
			assertCurrent,
		);
		return "worker";
	}
}
