import { isDeepStrictEqual } from "node:util";
import { resolveModelThinkingLevel } from "@caupulican/pi-ai/models";
import { strictCanonicalDigest } from "../../kernel/canonical.ts";
import type { SemanticDecisionEngine } from "../../kernel/decision/engine.ts";
import {
	type HarnessNotice,
	type HarnessNoticeKind,
	type HarnessNoticeObservation,
	wordedNotice,
} from "../../kernel/harness-notice-contracts.ts";
import { truncateWithEllipsis } from "../../kernel/provider-tool-text.ts";
import type { ParentInputMode, PersistedParentInput } from "../../kernel/session/parent-input-ledger.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import { runOrQueueCustomEntry } from "../../kernel/session-mutation-queue.ts";
import { SYSTEM_TIMER_PORT } from "../../kernel/timer-port.ts";
import { BoundedCompletionUsage } from "../cost/bounded-completion-usage.ts";
import type { DailyUsageTotals, DailyUsageWindow, ProactivitySpend } from "../cost/daily-usage.ts";
import { RequestSpendBudget, type SpendBilling } from "../cost/request-spend-budget.ts";
import { sessionSemanticUsageOf } from "../cost/semantic-usage-delivery.ts";
import type { GoalState } from "../goals/goal-state.ts";
import { isMeteredSpend } from "../orchestration/risk-budget.ts";
import type {
	AgentSessionEvent,
	IsolatedCompletionOptions,
	IsolatedCompletionResult,
} from "../orchestration/session-contracts.ts";
import type { AttemptRuntimeState } from "../orchestration/task-runtime-state.ts";
import { clampLaneMaxUsd, type LaneModelResolver } from "../research/lane-model-resolver.ts";
import type { ResolvedProactivityFeedbackSettings, ResolvedProactivitySettings } from "../settings/settings-schema.ts";
import { getActiveSessionBranchEntries } from "../storage/session-snapshot.ts";
import { registerInFlightWork } from "../util/reload-blockers.ts";
import { type RuntimeWorkLease, runtimeGenerationAdmission } from "../util/runtime-generation-admission.ts";
import {
	ActiveWorkProactivityController,
	type ActiveWorkProactivityDeps,
	ForegroundIdleScheduler,
} from "./active-work-proactivity.ts";
import {
	decideNoteFeedback,
	type FeedbackState,
	foldFeedback,
	isSubjectTopicKey,
	isTopicSuppressed,
	type NoteTopic,
	noteTopics,
	PROACTIVITY_FEEDBACK_CUSTOM_TYPE,
	subjectTopic,
	subjectTopicKey,
} from "./proactivity-feedback.ts";
import { ProactivityInvestigation } from "./proactivity-investigation.ts";
import type { ProactivityInvestigationHost } from "./proactivity-read-authority.ts";
import {
	buildReviewPrompt,
	countSessionReviewStarts,
	createRaiseNoteTool,
	MAX_REVIEW_PROFILE_CHARS,
	ownerTurnsSinceLastReview,
	PROACTIVE_NOTE_CUSTOM_TYPE,
	PROACTIVITY_REVIEW_START_CUSTOM_TYPE,
	type ProactiveNote,
	priorNotes,
	REVIEW_SYSTEM_PROMPT,
	renderNoteDelivery,
	selectNotesToDeliver,
} from "./proactivity-review.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface ProactivityControllerSettingsSource {
	getProactivitySettings(): ResolvedProactivitySettings;
	getProactivityFeedbackSettings(): ResolvedProactivityFeedbackSettings;
	subscribeChanges(listener: () => void): () => void;
}

/**
 * What a review run ended as; `skipReason` names the first gate that kept it from running, and `deliveryHold` names the
 * bound that made a configured parent wake wait for the owner's next turn instead.
 */
export interface ProactivityRunOutcome {
	readonly started: boolean;
	readonly skipReason?: string;
	readonly delivered: readonly ProactiveNote[];
	readonly deliveryHold?: string;
}

/** The rolling day the daily bounds count: everything recorded since one day before the measurement. */
const DAY_MS = 24 * 60 * 60 * 1000;

export function rollingDayWindow(atMs: number): DailyUsageWindow {
	return { startMs: atMs - DAY_MS, endMs: Number.POSITIVE_INFINITY };
}

/**
 * The review spend a dollar bound counts: what was spent on a metered model (`isMeteredSpend`), read from the model each
 * usage record names; a record that names none, or a model `billing` does not hold, counts as metered.
 */
export function meteredReviewSpendUsd(spend: readonly ProactivitySpend[], billing: SpendBilling): number {
	return spend.reduce((sum, entry) => {
		const model =
			entry.provider !== undefined && entry.model !== undefined
				? billing.find(entry.provider, entry.model)
				: undefined;
		return isMeteredSpend(model, billing) ? sum + entry.usd : sum;
	}, 0);
}

/** New proactive notes and host events draw on the same daily wake limit. */
export function parentWakeDelivery(turnWakes: number, limit: number): ParentWakeDelivery {
	return turnWakes >= limit ? { mode: "next-owner-turn", hold: "max_turn_wakes_per_day_reached" } : { mode: "turn" };
}

/** Measured wakes that count toward `proactivity.maxTurnWakesPerDay`: proactive notes and host events alike. */
export function parentTurnWakes(day: Pick<DailyUsageTotals, "proactiveTurnWakes" | "hostEventTurnWakes">): number {
	return day.proactiveTurnWakes + day.hostEventTurnWakes;
}

/**
 * The owner notice for a review that did not start, or undefined for a gate that is normal flow (busy, too few owner
 * turns, the per-session count), the owner's own switch, a transient model quota, or a session with no model at all.
 */
export function proactiveReviewNotice(
	skipReason: string,
	settings: Pick<ResolvedProactivitySettings, "model">,
): HarnessNotice | undefined {
	switch (skipReason) {
		case "max_usd_per_day_reached":
			return wordedNotice(skipReason, (words) => words.notices.proactiveReview.spendReached);
		case "no_proactivity_model": {
			const model = settings.model;
			return model === undefined
				? undefined
				: wordedNotice(skipReason, (words) => words.notices.proactiveReview.modelUnresolved(model));
		}
		case "model_proactivity_unsupported":
			return wordedNotice(skipReason, (words) => words.notices.proactiveReview.modelTooSmall);
		default:
			return undefined;
	}
}

/** How one parent delivery was made, and the bound that carried it with the owner's next turn instead of waking. */
export interface ParentWakeDelivery {
	readonly mode: ParentInputMode;
	readonly hold?: string;
}

/**
 * The last rolling-day measurement across the owner's sessions, and how the last accepted notes and the last CI event
 * for the main session were delivered. `reviewUsd` is the metered (API) review spend `maxUsdPerDay` counts;
 * `turnWakes` counts every wake the bound counts; `eventWakes` is the CI share.
 */
export interface ProactivityDailyState {
	readonly measured?: {
		readonly reviewUsd: number;
		readonly turnWakes: number;
		readonly eventWakes: number;
		readonly atMs: number;
	};
	readonly lastDelivery?: ParentWakeDelivery;
	readonly lastEventDelivery?: ParentWakeDelivery;
}

/** The topics the owner's replies to proactive notes set aside now, each with when it ends. */
export interface ProactivityFeedbackView {
	readonly suppressed: readonly { readonly topic: string; readonly label: string; readonly until: number }[];
}

export interface ProactivityControllerDeps extends ProactivityInvestigationHost, ActiveWorkProactivityDeps {
	getSettingsManager(): ProactivityControllerSettingsSource;
	/** The session's bound System One engine, if any: it judges what the owner did with a delivered note. */
	getSystemOneEngine(): SemanticDecisionEngine | undefined;
	/** Whole current owner records, bounded for this review; separate from worker handoff authority. */
	captureReviewContext(maxChars: number): { readonly text: string; isCurrent(): boolean };
	/** The billing kind of each model's credential: which review spend is metered (`meteredReviewSpendUsd`). */
	getModelRegistry(): SpendBilling;
	/** Review spend, parent wakes and acting-ahead accounting inside a window across the owner's sessions. */
	aggregateUsageWindow(
		window: DailyUsageWindow,
	): Promise<
		Pick<
			DailyUsageTotals,
			| "proactivityCost"
			| "proactivitySpend"
			| "proactiveTurnWakes"
			| "hostEventTurnWakes"
			| "routineResultTurnWakes"
			| "actAheadAttempts"
			| "actAheadUsd"
		>
	>;
	emit(event: AgentSessionEvent): void;
	runIsolatedCompletion(opts: IsolatedCompletionOptions): Promise<IsolatedCompletionResult>;
	/** The session's harness notices: a gate the owner can act on is told once, a started review clears it. */
	observeHarnessNotice?(kind: HarnessNoticeKind, read: () => HarnessNoticeObservation | undefined): void;
}

/** The active goal and what is still open on it, bounded: the host's own record of work the owner asked for. */
function goalSummary(goal: GoalState): string {
	const open = goal.requirements.filter((requirement) => requirement.status === "open").slice(0, 8);
	return [
		`Status: ${goal.status}. Only active goals may be continued.`,
		truncateWithEllipsis(goal.userGoal, 1_000),
		...(open.length > 0
			? ["Still open:", ...open.map((requirement) => `- ${truncateWithEllipsis(requirement.text, 300)}`)]
			: []),
	].join("\n");
}

/** The review's own subject (the goal while one exists, otherwise the conversation) and the inputs it stands on. */
function reviewSubject(
	settings: Pick<ResolvedProactivitySettings, "preferences">,
	goal: GoalState | undefined,
	ownerProfile: string,
): NoteTopic {
	return subjectTopic({
		preferences: settings.preferences,
		ownerProfile,
		...(goal ? { goal: { goalId: goal.goalId, userGoal: goal.userGoal, summary: goalSummary(goal) } } : {}),
	});
}

/**
 * Owns the idle review that raises notes the owner would want to hear. The host decides everything that has a cost or a
 * consequence: whether a review may start (enabled, per-session cap, enough new owner turns, an idle
 * foreground, the rolling-day metered review spend across the owner's sessions), which bounded source reads its current
 * authority permits, and what is delivered (well-formed, new, within the limit, with current evidence) and how (a parent wake only
 * within the rolling-day wake bound, otherwise with the owner's next turn). The model judges whether the conversation shows a need;
 * the host admits reads and validates their evidence before any note reaches the owner.
 */
export class ProactivityController {
	private _daily: ProactivityDailyState = {};
	private readonly deps: ProactivityControllerDeps;
	private readonly models: LaneModelResolver;
	private readonly _idleScheduler: ForegroundIdleScheduler;
	private readonly _activeWork: ActiveWorkProactivityController;

	constructor(deps: ProactivityControllerDeps, models: LaneModelResolver) {
		this.deps = deps;
		this.models = models;
		this._idleScheduler = new ForegroundIdleScheduler(deps);
		this._activeWork = new ActiveWorkProactivityController(deps);
	}

	getLastSkipReason(): string | undefined {
		return this._idleScheduler.lastSkipReason;
	}

	reserveWorkerInitiative(attempt: AttemptRuntimeState): boolean {
		return !this._idleScheduler.running && this._activeWork.reserveWorkerInitiative(attempt);
	}

	getActiveWorkSkipReason(): string | undefined {
		return this._activeWork.getLastSkipReason();
	}

	shouldSkipPendingTurnInput(input: PersistedParentInput): boolean {
		return this._activeWork.shouldSkipPendingTurnInput(input);
	}

	getDailyState(): ProactivityDailyState {
		return this._daily;
	}

	abort(): void {
		this._activeWork.abort();
		this._idleScheduler.abort();
	}

	clearTimer(): void {
		this._activeWork.clearTimer();
		this._idleScheduler.clear();
	}

	/** Arms the review when every gate holds; otherwise records the first gate that did not and arms nothing. */
	scheduleFromIdle(): void {
		this._activeWork.scheduleFromIdle();
		const reason = this._idleScheduler.schedule(
			() => this.scheduleFromIdle(),
			() => {
				const gate = this.gate();
				return typeof gate === "string" ? gate : undefined;
			},
			(settings) => settings.idleDelayMs,
			() => this.runScheduled(),
		);
		if (reason !== undefined) this.noticeSkip(reason, this.deps.getSettingsManager().getProactivitySettings());
	}

	private gate() {
		if (!this.deps.standing.runsProactiveReview) return "child_session";
		if (this.deps.isForegroundBusy()) return "foreground_busy";
		const settingsSource = this.deps.getSettingsManager();
		const settings = settingsSource.getProactivitySettings();
		if (!settings.enabled) return "proactivity_disabled";
		const manager = this.deps.getSessionManager();
		if (this.hasReachedRunCap(manager, settings)) return "max_runs_reached";
		const entries = getActiveSessionBranchEntries(manager);
		if (
			ownerTurnsSinceLastReview(entries, (entryId) => manager.getBranch(entryId)) < settings.minOwnerTurnsBetweenRuns
		) {
			return "not_enough_new_owner_turns";
		}
		const shipment = this.models.resolveShipment(settings, "no_proactivity_model");
		if (!shipment.ok) return shipment.skipReason;
		const capability = this.models.capabilityProfile(shipment.model);
		if (!capability.backgroundLanesEnabled) return "model_proactivity_unsupported";
		const feedback = settingsSource.getProactivityFeedbackSettings();
		if (feedback.enabled) {
			const now = Date.now();
			if (this.suppressedSubject(foldFeedback(entries, feedback, now), settings, now)) return "topic_suppressed";
		}
		return { settingsSource, settings, model: shipment.model, capability };
	}

	private hasReachedRunCap(manager: SessionManager, settings: ResolvedProactivitySettings): boolean {
		const windowStartMs = Date.now() - 60 * 60 * 1000;
		return (
			settings.maxRunsPerSession === 0 ||
			countSessionReviewStarts(manager.getEntries(), manager.getSessionId(), windowStartMs) >=
				settings.maxRunsPerSession
		);
	}

	/** Status and admission must agree on the current subject, including changes to the owner's inputs. */
	private suppressedSubject(
		state: FeedbackState,
		settings: ResolvedProactivitySettings,
		now: number,
	): string | undefined {
		const goal = this.deps.getGoalStateSnapshot();
		const suppressed = state.topics.get(subjectTopicKey(goal?.goalId))?.suppressed;
		if (!suppressed || suppressed.until <= now) return undefined;
		const subject = reviewSubject(settings, goal, this.deps.captureReviewContext(MAX_REVIEW_PROFILE_CHARS).text);
		return isTopicSuppressed(state, subject, now) ? subject.topic : undefined;
	}

	/** The topics the owner's replies set aside now, with when each ends; read-only. */
	getFeedbackState(): ProactivityFeedbackView {
		const source = this.deps.getSettingsManager();
		const feedback = source.getProactivityFeedbackSettings();
		if (!feedback.enabled) return { suppressed: [] };
		const entries = getActiveSessionBranchEntries(this.deps.getSessionManager());
		const now = Date.now();
		const state = foldFeedback(entries, feedback, now);
		const subject = this.suppressedSubject(state, source.getProactivitySettings(), now);
		const suppressed = [...state.topics.values()].flatMap(({ topic, label, suppressed }) => {
			if (suppressed === undefined || suppressed.until <= now) return [];
			if (isSubjectTopicKey(topic) && topic !== subject) return [];
			return [{ topic, label, until: suppressed.until }];
		});
		return { suppressed };
	}

	private noticeSkip(skipReason: string, settings: Pick<ResolvedProactivitySettings, "model">): void {
		this.deps.observeHarnessNotice?.("proactive-review", () => proactiveReviewNotice(skipReason, settings));
	}

	private async runScheduled(): Promise<void> {
		try {
			if (this._idleScheduler.running || this._idleScheduler.stopped) return;
			// A turn began while the delay ran: that turn's idle arms the next review, on the conversation it ends with.
			if (this.deps.isForegroundBusy()) {
				this._idleScheduler.lastSkipReason = "foreground_busy";
				return;
			}
			await this.runOnce();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.deps.emit({ type: "warning", message: `Proactive review failed: ${message}` });
		}
	}

	/** One review. Every gate is checked again at the moment it starts, because time has passed since it was armed. */
	async runOnce(): Promise<ProactivityRunOutcome> {
		if (this._idleScheduler.running)
			return { started: false, skipReason: "proactivity_already_running", delivered: [] };
		if (this._idleScheduler.stopped) return { started: false, skipReason: "session_disposed", delivered: [] };
		const gate = this.gate();
		const settings = structuredClone(
			typeof gate === "string" ? this.deps.getSettingsManager().getProactivitySettings() : gate.settings,
		);
		const skip = (skipReason: string): ProactivityRunOutcome => {
			this._idleScheduler.lastSkipReason = skipReason;
			this.noticeSkip(skipReason, settings);
			return { started: false, skipReason, delivered: [] };
		};
		if (typeof gate === "string") return skip(gate);
		this._idleScheduler.lastSkipReason = undefined;
		const { settingsSource, model, capability } = gate;
		const metered = this.models.isMeteredSpend(model);
		const billing = this.deps.getModelRegistry();
		const { manager, origin, isCurrent } = this._idleScheduler.captureSession();
		const entries = getActiveSessionBranchEntries(manager);
		const goal = structuredClone(this.deps.getGoalStateSnapshot());
		const envelope = structuredClone(this.deps.getCapabilityEnvelope());
		const memory = this.deps.captureReviewContext(MAX_REVIEW_PROFILE_CHARS);
		const maxUsd = clampLaneMaxUsd(settings.maxUsd, this.models.envelopeCeilingUsd(envelope, model));
		const usageOwner = sessionSemanticUsageOf(manager);
		const runAbort = new AbortController();
		const signal = AbortSignal.any([this._idleScheduler.signal, runAbort.signal]);
		const inFlight = this.deps.getInFlightWorkSnapshot?.();
		const operationalSummary = inFlight
			? [
					inFlight.workers.length ? `Active workers: ${inFlight.workers.length}` : "",
					inFlight.backgroundTools.length ? `Running tools: ${inFlight.backgroundTools.length}` : "",
					inFlight.hasPendingHandoff ? "Pending handoff" : "",
				]
					.filter(Boolean)
					.join("; ")
			: undefined;
		const prompt = buildReviewPrompt({
			entries,
			preferences: settings.preferences,
			ownerProfile: memory.text,
			...(goal ? { goalSummary: goalSummary(goal) } : {}),
			...(operationalSummary ? { operationalSummary } : {}),
		});
		const assertCurrent = () => {
			if (
				!isCurrent(signal) ||
				!isDeepStrictEqual(settings, settingsSource.getProactivitySettings()) ||
				!isDeepStrictEqual(envelope, this.deps.getCapabilityEnvelope()) ||
				!isDeepStrictEqual(goal, this.deps.getGoalStateSnapshot()) ||
				!memory.isCurrent()
			)
				throw new Error("Proactive review context changed; its result was discarded.");
		};
		const invalidate = () => runAbort.abort(new Error("Proactive review context changed; its result was discarded."));
		const checkChange = () => {
			try {
				assertCurrent();
			} catch {
				invalidate();
			}
		};
		const unsubscribe = [
			// Activity also reports runtime availability; only changed review inputs invalidate the run.
			this.deps.subscribeForegroundActivity(checkChange),
			settingsSource.subscribeChanges(checkChange),
			manager.onEntriesPersisted((event) => {
				if (event.rewritten || event.entryIds.some((id) => manager.getEntry(id)?.type === "message")) invalidate();
				else checkChange();
			}),
		];
		const stopObserving = () => {
			for (const off of unsubscribe.splice(0)) off();
		};
		this._idleScheduler.running = true;
		let runtimeLease: RuntimeWorkLease | undefined;
		let usage: BoundedCompletionUsage | undefined;
		let investigation: ProactivityInvestigation | undefined;
		let deregisterInFlight: (() => void) | undefined;
		let started = false;
		try {
			const subject = reviewSubject(settings, goal, memory.text);
			const feedback = settingsSource.getProactivityFeedbackSettings();
			assertCurrent();
			// What the owner did with earlier notes is judged only when a review would otherwise run, before it spends.
			const engine = this.deps.getSystemOneEngine();
			if (feedback.enabled && engine !== undefined) {
				const records = await decideNoteFeedback({
					entries: getActiveSessionBranchEntries(manager),
					settings: feedback,
					engine,
					signal,
					now: Date.now(),
				});
				assertCurrent();
				for (const record of records) {
					runOrQueueCustomEntry(manager, PROACTIVITY_FEEDBACK_CUSTOM_TYPE, record);
				}
				const now = Date.now();
				if (isTopicSuppressed(foldFeedback(getActiveSessionBranchEntries(manager), feedback, now), subject, now))
					return skip("topic_suppressed");
			}
			// The daily bounds count every session of this owner over the last rolling day, measured once at admission: a
			// session runs one review at a time, so only another session admitting concurrently can pass the same measurement.
			const atMs = Date.now();
			const day = await this.deps.aggregateUsageWindow(rollingDayWindow(atMs));
			const turnWakes = parentTurnWakes(day);
			const reviewUsd = meteredReviewSpendUsd(day.proactivitySpend, billing);
			this._daily = {
				...this._daily,
				measured: { reviewUsd, turnWakes, eventWakes: day.hostEventTurnWakes, atMs },
			};
			assertCurrent();
			// The dollar bounds count metered (API) spend alone: a review on a subscription model is held by its plan's usage
			// windows, so the day's bound does not hold it, and its run budget charges none of its requests (`billing`).
			const remainingDayUsd = metered ? settings.maxUsdPerDay - reviewUsd : Number.POSITIVE_INFINITY;
			if (remainingDayUsd <= 0) return skip("max_usd_per_day_reached");
			// Past the wake bound the review still runs; its accepted notes wait for the owner's next turn.
			const delivery: ParentWakeDelivery =
				settings.delivery === "turn"
					? parentWakeDelivery(turnWakes, settings.maxTurnWakesPerDay)
					: { mode: "next-owner-turn" };
			const usageOrigin = usageOwner.captureOrigin();
			const runUsage = new BoundedCompletionUsage(
				usageOwner,
				"proactivity",
				new RequestSpendBudget(Math.min(maxUsd, remainingDayUsd), undefined, billing),
				2,
				usageOrigin,
			);
			usage = runUsage;
			runtimeLease = await runtimeGenerationAdmission(this.deps.getAgentDir()).admitWork({
				kind: "lane",
				label: "proactive review",
				signal,
			});
			runtimeLease.assertCurrent();
			assertCurrent();
			if (this.hasReachedRunCap(manager, settings)) return skip("max_runs_reached");
			const reviewEntryId = manager.appendCustomEntry(PROACTIVITY_REVIEW_START_CUSTOM_TYPE, {
				version: 1,
				sessionId: usageOrigin.sessionId,
				...(usageOrigin.entryId !== undefined ? { entryId: usageOrigin.entryId } : {}),
			});
			// The origin capture has flushed the branch for file-backed sessions. Never dispatch with a buffered start.
			if (manager.isPersisted() && !manager.isEntryPersisted(reviewEntryId))
				throw new Error("Proactive review start was not persisted before admission.");
			started = true;
			assertCurrent();
			// A review that starts has passed every gate the owner may have been told about.
			this.deps.observeHarnessNotice?.("proactive-review", () => "clear");
			deregisterInFlight = registerInFlightWork(this.deps.getAgentDir(), "lane", `proactivity:${reviewEntryId}`);
			const capture: { raised: ProactiveNote[] } = { raised: [] };
			const reviewInvestigation = new ProactivityInvestigation(this.deps, {
				timers: this.deps.timers ?? SYSTEM_TIMER_PORT,
				model,
				metered,
				maxOutputTokens: capability.laneMaxOutputTokens,
				signal,
				assertCurrent,
				isNoteRaised: () => capture.raised.length > 0,
			});
			investigation = reviewInvestigation;
			const completion = await this.deps.runIsolatedCompletion({
				systemPrompt: REVIEW_SYSTEM_PROMPT,
				messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }],
				model,
				thinkingLevel: resolveModelThinkingLevel(model, "low"),
				maxTokens: capability.laneMaxOutputTokens,
				tools: [
					...reviewInvestigation.tools,
					createRaiseNoteTool(capture, settings.maxNotesPerRun, (ids, kind) =>
						reviewInvestigation.validateEvidenceForNote(ids, kind),
					),
				],
				maxTurns: 2,
				signal,
				beforeToolCall: reviewInvestigation.beforeToolCall,
				onMessage: (message) => reviewInvestigation.onMessage(message),
				onProviderRequestSnapshot: (request) => reviewInvestigation.noteRequest(request.context),
				requestPreflight: (request) => {
					const sourceAllowance = reviewInvestigation.preflight(request);
					const spendingAllowance = runUsage.preflight(request);
					return { maxTokens: Math.min(sourceAllowance.maxTokens, spendingAllowance.maxTokens) };
				},
				requestGuard: () => {
					assertCurrent();
					runUsage.assertDispatchHealthy();
					reviewInvestigation.assertHealthy();
				},
				providerResponseObserver: runUsage,
				maxRetries: 0,
				cacheRetention: "short",
				laneKind: "proactivity",
			});
			runUsage.assertHealthy();
			reviewInvestigation.assertHealthy();
			assertCurrent();
			if (completion.stopReason === "error" || completion.stopReason === "aborted")
				throw new Error(completion.errorMessage ?? `Proactive review ${completion.stopReason}.`);
			const evidence = reviewInvestigation.evidenceDetails();
			const branch = getActiveSessionBranchEntries(this.deps.getSessionManager());
			const now = Date.now();
			const feedbackState = feedback.enabled ? foldFeedback(branch, feedback, now) : undefined;
			// A note on a topic the owner's replies set aside is not offered while its sources stand where they stood.
			const offered = capture.raised.filter(
				(note) =>
					feedbackState === undefined ||
					!noteTopics([note], evidence, subject).some((topic) => isTopicSuppressed(feedbackState, topic, now)),
			);
			const notes = selectNotesToDeliver(offered, priorNotes(branch).digests, settings.maxNotesPerRun);
			if (notes.length === 0) {
				this.deps.emit({ type: "proactive_review", outcome: "quiet", noteCount: 0 });
				return { started: true, delivered: [] };
			}
			const assertDeliveryCurrent = () => {
				assertCurrent();
				runUsage.assertHealthy();
				reviewInvestigation.assertHealthy();
			};
			await reviewInvestigation.revalidate();
			assertDeliveryCurrent();
			const message = {
				customType: PROACTIVE_NOTE_CUSTOM_TYPE,
				content: renderNoteDelivery(notes),
				display: true,
				details: { notes, evidence, topics: noteTopics(notes, evidence, subject) },
			};
			const { mode, hold: deliveryHold } = delivery;
			const payloadDigest = strictCanonicalDigest({ message, mode });
			await this.deps.deliverParentInput(
				{
					deliveryId: `proactivity:${strictCanonicalDigest({ origin, mode, payloadDigest })}`,
					payloadDigest,
					message,
					origin,
					mode,
				},
				{
					runtimeLease,
					signal,
					beforeOwnership: () => {
						assertDeliveryCurrent();
						stopObserving();
					},
				},
			);
			this._daily = { ...this._daily, lastDelivery: delivery };
			this.deps.emit({ type: "proactive_review", outcome: "raised", noteCount: notes.length });
			return { started: true, delivered: notes, ...(deliveryHold ? { deliveryHold } : {}) };
		} catch (error) {
			if (started) this.deps.emit({ type: "proactive_review", outcome: "failed", noteCount: 0 });
			usage?.assertHealthy();
			if (signal.aborted) return { started, delivered: [], skipReason: "review_context_changed" };
			throw error;
		} finally {
			stopObserving();
			try {
				await investigation?.dispose();
			} finally {
				this._idleScheduler.running = false;
				usage?.release();
				deregisterInFlight?.();
				runtimeLease?.release();
				if (signal.aborted && !this._idleScheduler.stopped) this.scheduleFromIdle();
			}
		}
	}
}
