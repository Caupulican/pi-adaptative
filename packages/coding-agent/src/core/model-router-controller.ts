/**
 * Selects models for configured tiers, quota fallback and task previews. Owner chat stays on the session model.
 * A routed turn temporarily installs its model, thinking level and tool surface, buffers cheap turns through
 * escalation, and delegates execution to the foreground recovery owner. Only completed routing publishes a
 * decision and telemetry. Every preview keeps its baseline, fitness snapshot and refusal local to the request.
 */

import type { Api, Message, Model, Usage } from "@caupulican/pi-ai";
import { clampThinkingLevel, modelsAreEqual } from "@caupulican/pi-ai/models";
import { harnessLog } from "../kernel/harness-log.ts";
import type { Agent, AgentMessage, AgentMessageOrigin, ThinkingLevel } from "../kernel/index.ts";
import type { SessionManager } from "../kernel/node.ts";
import type {
	AgentSessionEvent,
	IsolatedCompletionOptions,
	IsolatedCompletionResult,
} from "./agent-session-contracts.ts";
import type { RouteDecision } from "./autonomy/contracts.ts";
import { AUTONOMY_TELEMETRY_EVENT_TYPES, type AutonomyTelemetryEvent } from "./autonomy/telemetry-events.ts";
import type { ToolDecision } from "./autonomy-status/tool-manifest.ts";
import type { ExpertSelectionPlan } from "./expert-routing/contracts.ts";
import { buildWorkerCapabilityRequest } from "./expert-routing/request-builder.ts";
import type { ExpertSelectionService } from "./expert-routing/service.ts";
import {
	ALL_ROUTE_CATEGORIES,
	CATEGORY_THINKING,
	CATEGORY_TIER,
	type CategoryOutcome,
	chooseRouteCategory,
	classifySupersededModels,
	type RouteChoiceJudge,
} from "./expert-routing/system-one-choice.ts";
import type {
	HmoeIndependence,
	HmoePreference,
	HmoePreset,
	HmoeTeamStrategy,
	HmoeWeights,
} from "./expert-routing/vocabulary.ts";
import { interfaceText } from "./language/interface-text.ts";
import { configuredModelCapabilityProfile, partitionToolNamesForCapability } from "./model-capability.ts";
import { resolveCliModel } from "./model-resolver.ts";
import { type AccountModelCatalog, describeAccessProblem } from "./model-router/account-models.ts";
import {
	type AutoSelectionDeps,
	type AutoSelectionResult,
	type AutoSelectionTier,
	formatAutoSelectionCandidate,
	selectAutoTierModel,
} from "./model-router/auto-selection.ts";
import {
	formatRouterPoolSummary,
	isModelInRouterPool,
	type RouterCandidatePool,
	routerPoolModelRefs,
} from "./model-router/candidate-pool.ts";
import { collectModelRouterConfigDiagnostics } from "./model-router/config-diagnostics.ts";
import {
	collectRouterTierFitnessStatuses,
	evaluateModelFitness,
	formatFitnessFailure,
	formatFitnessVerdict,
	routerSurfaceForTier,
} from "./model-router/fitness-gate.ts";
import { type ForegroundRouteSnapshot, foregroundRouteSourceFor } from "./model-router/foreground-route.ts";
import { classifyModelRouterRoute, type ModelRouterIntent } from "./model-router/intent-classifier.ts";
import type { LiveRoutePreview, RoutePreview } from "./model-router/route-preview.ts";
import {
	bufferModelRouterSessionCustomMessage,
	bufferModelRouterSessionMessage,
	createModelRouterSessionBuffer,
	flushModelRouterSessionBuffer,
	flushModelRouterSessionBufferAwaitable,
	type ModelRouterSessionBuffer,
	type RoutedCommitScope,
	type RoutedSessionAppendPort,
} from "./model-router/session-buffer.ts";
import { sideTripBrief, sideTripHistoryTool } from "./model-router/side-trip-brief.ts";
import {
	formatModelRouterStatus,
	getRecentModelRouterDecisions,
	MODEL_ROUTER_DECISION_CUSTOM_TYPE,
	type ModelRouterDecisionStatus,
	type ModelRouterFailoverStatus,
} from "./model-router/status.ts";
import { hasKnownNoToolPath, shouldEscalateModelRouterTool } from "./model-router/tool-escalation.ts";
import type { ModelToolProbeVerdict } from "./models/adaptation-store.ts";
import { type FitnessReportLookup, FitnessStore } from "./models/fitness-store.ts";
import { formatModelRef } from "./models/model-identity.ts";
import { runOrQueueCustomEntry } from "./session-mutation-queue.ts";
import type {
	ModelCapabilitySettings,
	ModelRouterPoolPreference,
	ModelRouterSelectionMode,
} from "./settings/settings-schema.ts";
import { findMessageInHistory } from "./turn-window.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface ModelRouterControllerSettingsSource {
	getModelCapabilitySettings(): Required<ModelCapabilitySettings>;
	getModelRouterSettings(): {
		enabled: boolean;
		selectionMode: ModelRouterSelectionMode;
		poolPreference: ModelRouterPoolPreference;
		cheapModel?: string;
		mediumModel?: string;
		expensiveModel?: string;
		learningModel?: string;
		executorModel?: string;
		fitnessGate: boolean;
		cheapThinking?: ThinkingLevel;
		mediumThinking?: ThinkingLevel;
		expensiveThinking?: ThinkingLevel;
		executorThinking?: ThinkingLevel;
		hmoePreset?: HmoePreset;
		hmoeTeamStrategy?: HmoeTeamStrategy;
		hmoeIndependence?: HmoeIndependence;
		hmoePreference?: HmoePreference;
		hmoeWeights?: HmoeWeights;
	};
}

/** The model registry members this module uses, declared by the module itself; the composition root passes the ModelRegistry. */
export interface ModelRouterControllerModelSource {
	find(provider: string, modelId: string): Model<Api> | undefined;
	getAll(): Model<Api>[];
	getAvailable(): Model<Api>[];
	hasConfiguredAuth(model: Model<Api>): boolean;
	isUsingSubscription(model: Model<Api>): boolean;
}

export type { ForegroundRouteSnapshot, ForegroundRouteSource } from "./model-router/foreground-route.ts";

/** Facts no routing choice may override: an image needs image input, the context must fit the window. */
function fitsTurnFacts(model: Model<Api>, facts: { hasImages: boolean; contextTokens: number }): boolean {
	return (!facts.hasImages || model.input.includes("image")) && facts.contextTokens <= model.contextWindow;
}

type RouteResolution = { decision: RouteDecision; model: Model<Api> } | { skip: string };
interface TierPin {
	tier: AutoSelectionTier;
	pattern?: string;
	model?: Model<Api>;
	automatic: boolean;
	outsidePool: boolean;
	disallowed: boolean;
}
const EXPENSIVE_UNAVAILABLE = "expensive model not configured or not available";
const NO_TOOL_PATH = "has no working tool-call path (native and text-protocol probe both failed)";
type TierChoice = (
	| { model: Model<Api>; ref: string; selection: "auto" | "manual" }
	| { skip: string; failure: "unavailable" | "exhausted" | "no_tool_path" | "unfit"; fitnessFailure?: string }
) & { auto?: AutoSelectionResult };

function intentForTier(tier: RouteDecision["tier"]): ModelRouterIntent {
	return tier === "cheap" ? "research" : "modify";
}

function routedDecision(route: RouteDecision, model: Model<Api>): ModelRouterDecisionStatus {
	return { route, routedModel: formatModelRef(model), outcome: "routed", intent: intentForTier(route.tier) };
}

export interface ModelRouterControllerDeps extends RoutedSessionAppendPort {
	/** Live agent — the controller reads/writes agent.state.{model,thinkingLevel,tools,systemPrompt,messages}
	 * for the per-turn tier swap and aborts it on a mutating-tool escalation. */
	getAgent(): Agent;
	/** Current session model, used to decide whether a routed turn actually swaps the model. */
	getModel(): Model<Api> | undefined;
	/** Router/executor/judge/thinking settings + capability mode (all opt-in gates). */
	getSettingsManager(): ModelRouterControllerSettingsSource;
	/** Session log: routed-turn message buffering/persistence, decision persistence, recent-decision status. */
	getSessionManager(): SessionManager;
	/** Messages a routed turn read but never persisted (escalated or thrown): the owner input among them is undelivered. */
	returnUnpersistedInput?(messages: readonly AgentMessage[]): void;
	/** Resolves configured route/judge/executor model patterns against configured auth. */
	getModelRegistry(): ModelRouterControllerModelSource;
	/** Session-scoped provider/model quota exhaustion guard. */
	isModelExhausted(model: Model<Api>): boolean;
	/** What the owner's provider accounts can use, checked with the providers; absent means unchecked. */
	getAccountModels?(): AccountModelCatalog | undefined;
	/** Status snapshot for exhausted models and the last failover notice. */
	getFailoverStatus(): ModelRouterFailoverStatus;
	/** Root dir the host-keyed {@link FitnessStore} lives under (executor tool-call fitness gate). */
	getAgentDir(): string;
	/** Aborts the judge's bounded completion when the session is disposed. */
	getReflectionSignal(): AbortSignal;
	/** Base (extension-free) system prompt — the tier swap only sheds tools when the turn is on it. */
	getBaseSystemPrompt(): string;
	/** Captures live deciding run authorization right before an escalation abort clears foreground origin. */
	captureRunAuthorization?(): (() => boolean) | undefined;
	/** Session-owned foreground drive loop; delegates turns with cancellation signal and authorization guard. */
	runAgentPrompt(
		msgs: AgentMessage | AgentMessage[],
		signal?: AbortSignal,
		onDispatched?: () => void,
		isAuthorized?: () => boolean,
	): Promise<void>;
	/** Continue from canonical history after a committed cheap-route escalation. */
	runAgentContinuation(signal?: AbortSignal, isAuthorized?: () => boolean): Promise<void>;
	/** Rebuilds the system prompt for a filtered tool surface (routed-model capability shedding). */
	buildSystemPromptForToolNames(toolNames: string[]): string;
	/** The tools the routed model's capability class left out of this turn; an empty list when the turn ends. */
	noteRoutedToolOmissions(withheld: readonly ToolDecision[]): void;
	/** Re-resolves the restored model against the registry after a routed turn (provider override safety). */
	refreshCurrentModelFromRegistry(): void;
	/** One-shot, tool-less LLM call — the routing judge and the executor reflex-brain warmup ride this. */
	runIsolatedCompletion(opts: IsolatedCompletionOptions): Promise<IsolatedCompletionResult>;
	/** Rolls judge/brain spend into spawned-usage accounting. `reportId` is REQUIRED: every
	 * caller derives a stable id from the work unit's identity so a retry cannot double-count. */
	addSpawnedUsage(
		usage: Usage,
		opts: { label?: string; sourceSessionId?: string; reportId: string },
	): string | undefined;
	/** Session event stream (executor-miss warning). */
	emit(event: AgentSessionEvent): void;
	/** Autonomy telemetry stream (one route-decision event per user-facing routed turn). */
	emitAutonomyTelemetry(event: AutonomyTelemetryEvent): void;
	/** Resolves the judge model pattern via {@link BackgroundLaneController}. */
	resolveLaneModel(pattern: string): Model<Api> | undefined;
	/** Persisted `/toolprobe` verdict (`native` / `text-protocol` / `none`) for local/managed models only. */
	getToolProbeVerdict(model: Model<Api>): ModelToolProbeVerdict | undefined;
	/** Available favorites, narrowed by the operator's explicit Models configuration or scope. */
	getCandidatePool(): RouterCandidatePool;
	/** Owner's live model policy excluding disallowed models from pool allocation and routing. */
	isModelAllowed?(model: Model<Api>): boolean;
	/** System One, when bound: it judges the kind of model and thinking a routed turn needs. */
	getRouteJudge?(): RouteChoiceJudge | undefined;
	/** Canonical subscription ownership (ModelRegistry.isUsingSubscription); never a hand-written list. */
	isUsingSubscription(model: Model<Api>): boolean;
	/** Optional shared expert selection service for exact model/expert resolution (H-MoE, HMOE-012). */
	expertSelector?: ExpertSelectionService;
}

const ROUTE_PREVIEW_MAX_CANDIDATES = 8;
const EXPERT_FAILURE_REASON_MAX_LENGTH = 160;

/** One bounded line naming why expert selection failed, safe to show in router status. */
function boundedExpertFailureReason(error: unknown): string {
	const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
	const bounded =
		message.length > EXPERT_FAILURE_REASON_MAX_LENGTH
			? `${message.slice(0, EXPERT_FAILURE_REASON_MAX_LENGTH - 1)}…`
			: message;
	return bounded || "unknown error";
}

export const SIDE_TRIP_REASON_CODE = "side_trip";

export class ModelRouterController {
	private _modelRouterSessionBuffer?: ModelRouterSessionBuffer;
	private _modelRouterEscalationRequested = false;
	private _modelRouterEscalationAuthorized?: () => boolean;
	private _modelRouterEscalationAuthCaptured = false;
	private _isModelRouterRetry = false;
	private _lastModelRouterDecision?: ModelRouterDecisionStatus;
	/** Pins already checked this session for a later version among the owner's models (asked once each). */
	private readonly _pinVersionChecked = new Set<string>();
	/** Why the last expert selection failed, if it did. Not a skip: the baseline route still ran. */
	private _lastExpertSelectionFailure?: string;
	/** The session's admission of a move to another model (`admitMoves`); none: every swap is admitted. */
	private _admitsMove?: (model: Model<Api>) => boolean;
	/** The routed turn currently executing, with the root model it swapped away from. */
	private _activeRoutedTurn?: {
		rootModel: Model<Api> | undefined;
		routedModel: Model<Api>;
		decision: RouteDecision;
		/** Opening message identity of this turn's exchange (carried by object identity, never index). */
		exchangeOpening: AgentMessage | undefined;
	};

	private readonly deps: ModelRouterControllerDeps;

	constructor(deps: ModelRouterControllerDeps) {
		this.deps = deps;
	}

	/** Late-binds the H-MoE selector once the adaptive runtime stack is attached to the session. */
	setExpertSelector(service: ExpertSelectionService | undefined): void {
		this.deps.expertSelector = service;
	}

	private _resolvePattern(pattern: string | undefined): Model<Api> | undefined {
		return pattern
			? resolveCliModel({ cliModel: pattern, modelRegistry: this.deps.getModelRegistry() }).model
			: undefined;
	}

	private _tierPin(tier: AutoSelectionTier): TierPin {
		const settings = this.deps.getSettingsManager().getModelRouterSettings();
		const pattern = settings[`${tier}Model`];
		const model = this._resolvePattern(pattern);
		const outsidePool = !!model && !isModelInRouterPool(this.deps.getCandidatePool(), model);
		const disallowed = !!model && !outsidePool && this.deps.isModelAllowed?.(model) === false;
		const automatic =
			settings.selectionMode === "auto" ||
			(settings.selectionMode === "hybrid" && !pattern) ||
			outsidePool ||
			disallowed;
		return { tier, pattern, model, automatic, outsidePool, disallowed };
	}

	/** Tier pins excluded by live eligibility, reported with their automatic reallocation. */
	private _pinsOutsideCandidatePool(): string[] {
		const pool = this.deps.getCandidatePool();
		const notices: string[] = [];
		for (const tier of ["cheap", "medium", "expensive"] as const) {
			const { model, outsidePool } = this._tierPin(tier);
			if (!model || !outsidePool) continue;
			notices.push(
				interfaceText().localModels.routerStatus.poolException(
					tier,
					formatModelRef(model),
					formatRouterPoolSummary(pool),
				),
			);
		}
		return notices;
	}

	private _autoSelectionDeps(fitness: FitnessReportLookup): AutoSelectionDeps {
		const settings = this.deps.getSettingsManager().getModelRouterSettings();
		return {
			isSubscription: (model) => this.deps.isUsingSubscription(model),
			hasConfiguredAuth: (model) => this._hasAccess(model),
			isExhausted: (model) => this.deps.isModelExhausted(model),
			toolProbeVerdict: (model) => this.deps.getToolProbeVerdict(model),
			fitness: (surface, model) => evaluateModelFitness(surface, model, fitness),
			fitnessGate: settings.fitnessGate,
			preference: settings.poolPreference ?? "subscription-first",
		};
	}

	/** Deterministic AUTO selection for a tier, bounded to the candidate pool. No provider call. */
	selectAutoTierModel(tier: AutoSelectionTier, fitness = this._createFitnessLookup()): AutoSelectionResult {
		return selectAutoTierModel(tier, this.deps.getCandidatePool().models, this._autoSelectionDeps(fitness));
	}

	/** True while the escalation retry turn is running, so the host can suppress its duplicate prompt events. */
	isRetryInFlight(): boolean {
		return this._isModelRouterRetry;
	}

	/** Latest completed route decision (sticky), for the autonomy telemetry snapshot. */
	getLastDecision(): ModelRouterDecisionStatus | undefined {
		return this._lastModelRouterDecision;
	}

	/**
	 * Live foreground routing truth. Outside a routed turn the root and active model are the same
	 * session model and the source is `direct`; inside one, the root is the model the swap will
	 * restore and the active model is the routed one.
	 */
	getForegroundRouteSnapshot(): ForegroundRouteSnapshot {
		const active = this._activeRoutedTurn;
		if (!active) {
			const current = this.deps.getModel();
			const label = current ? formatModelRef(current) : null;
			return {
				rootModel: label,
				activeModel: label,
				source: "direct",
				tier: null,
				risk: null,
				reasonCode: null,
				switched: false,
			};
		}
		const tier = active.decision.tier;
		return {
			rootModel: active.rootModel ? formatModelRef(active.rootModel) : null,
			activeModel: formatModelRef(active.routedModel),
			source: foregroundRouteSourceFor(active.decision, this._isModelRouterRetry),
			tier: tier === "cheap" || tier === "medium" || tier === "expensive" ? tier : null,
			risk: active.decision.risk,
			reasonCode: active.decision.reasonCode,
			switched: !modelsAreEqual(active.rootModel, active.routedModel),
		};
	}

	/**
	 * beforeToolCall escalation gate: a cheap research turn that reaches for a mutating tool aborts the
	 * turn and requests a retry on the expensive model. Returns the block result the host hook forwards,
	 * or undefined when no escalation is required.
	 */
	maybeEscalateToolCall(toolName: string, args: unknown): { block: true; reason: string } | undefined {
		const route = this._activeRoutedTurn?.decision;
		const readOnly = this.deps.getAgent().state.tools.find((tool) => tool.name === toolName)?.readOnly;
		if (route && shouldEscalateModelRouterTool({ tier: route.tier, toolName, args, readOnly })) {
			this.requestEscalation("model router escalation");
			return {
				block: true,
				reason:
					"Model router escalation required: a cheap research turn attempted a mutating tool. Retry the turn on the next model.",
			};
		}
		return undefined;
	}

	/** Validation-failure escalation gate for cloud cheap routed turns (capability-gate-spine doctrine). */
	requestValidationFailureEscalation(): void {
		if (this._activeRoutedTurn?.decision.tier !== "cheap") return;
		this.requestEscalation("model router validation escalation");
	}

	private requestEscalation(reason: string): void {
		this._modelRouterEscalationRequested = true;
		if (this.deps.captureRunAuthorization) {
			this._modelRouterEscalationAuthorized = this.deps.captureRunAuthorization();
			this._modelRouterEscalationAuthCaptured = true;
		}
		this.deps.getAgent().abort(reason);
	}

	/**
	 * message_end hook: while a cheap routed turn is buffering, capture its messages into the session
	 * buffer instead of persisting them (they are flushed on success or discarded on escalation).
	 * Returns true when the message was buffered, so the host skips its own persistence.
	 */
	captureSessionMessage(message: AgentMessage, origin?: AgentMessageOrigin): boolean {
		const modelRouterBuffer = this._modelRouterSessionBuffer;
		if (!modelRouterBuffer || modelRouterBuffer.committed) return false;
		if (message.role === "custom") {
			bufferModelRouterSessionCustomMessage(modelRouterBuffer, message);
			return true;
		}
		if (message.role === "user" || message.role === "assistant" || message.role === "toolResult") {
			bufferModelRouterSessionMessage(modelRouterBuffer, message as Message, origin);
			return true;
		}
		return false;
	}

	/**
	 * Commit a cheap routed turn's buffered messages in their original source order.
	 *
	 * The lifecycle adapter uses this at the tool reservation boundary: once the assistant
	 * message is durable, later tool-result messages must go through the normal message-end
	 * path and an escalation may continue from canonical history instead of splicing it away.
	 * A failed append rejects the reservation before the tool body runs.
	 */
	commitSessionBuffer(scope: RoutedCommitScope): Map<AgentMessage, string> {
		const buffer = this._modelRouterSessionBuffer;
		return buffer ? flushModelRouterSessionBuffer(buffer, this.deps, scope) : new Map();
	}

	/**
	 * The messages of `live` a cheap routed turn still holds back from the session, in order; empty when none. A history
	 * rebuilt from the session (after a compaction) cannot see them, so its owner carries them after the rebuild.
	 */
	pendingSessionMessages(live: readonly AgentMessage[]): AgentMessage[] {
		const modelRouterBuffer = this._modelRouterSessionBuffer;
		if (!modelRouterBuffer || modelRouterBuffer.committed || modelRouterBuffer.messages.length === 0) return [];
		const liveMessages = new Set(live);
		return modelRouterBuffer.messages.map((entry) => entry.message).filter((message) => liveMessages.has(message));
	}

	/**
	 * Removes from the live history exactly the messages the routed turn never persisted. Matched by identity, not by
	 * the pre-turn length: a compaction inside the turn rebuilds the history, so positions no longer line up.
	 */
	private dropUnpersistedRoutedMessages(): void {
		const agent = this.deps.getAgent();
		const unpersisted = new Set(this.pendingSessionMessages(agent.state.messages));
		if (unpersisted.size > 0)
			agent.state.messages = agent.state.messages.filter((message) => !unpersisted.has(message));
		// Owner input the turn read is not delivered until it is persisted: what the turn drops goes back to its owner,
		// so the escalation's retry reads it again (or, with no retry, it is held), never lost with the cheap turn.
		const buffer = this._modelRouterSessionBuffer;
		if (buffer && !buffer.committed && buffer.messages.length > 0) {
			this.deps.returnUnpersistedInput?.(buffer.messages.map((entry) => entry.message));
		}
	}

	/** Whether a cheap routed turn has crossed its durable tool-boundary commit. */
	isSessionBufferCommitted(): boolean {
		return this._modelRouterSessionBuffer?.committed === true;
	}

	private _accessProblem(model: Model<Api>): string | undefined {
		return describeAccessProblem(model, this.deps.getModelRegistry(), this.deps.getAccountModels?.());
	}

	private _hasAccess(model: Model<Api>): boolean {
		return this._accessProblem(model) === undefined;
	}

	private _hasKnownNoToolPath(model: Model<Api>): boolean {
		return hasKnownNoToolPath(model, (candidate) => this.deps.getToolProbeVerdict(candidate));
	}

	private _createFitnessLookup(): FitnessReportLookup {
		return FitnessStore.forAgentDir(this.deps.getAgentDir()).createReportLookup();
	}

	private _modelProblem(model: Model<Api>, disallowed = false) {
		const access = this._accessProblem(model);
		if (access || disallowed)
			return { failure: "unavailable", reason: access ?? "is outside the owner's model policy" } as const;
		if (this.deps.isModelExhausted(model)) return { failure: "exhausted", reason: "quota exhausted" } as const;
		if (this._hasKnownNoToolPath(model))
			return { failure: "no_tool_path", reason: "has no working tool-call path" } as const;
		return undefined;
	}

	/** Configured manual lookups omit the optional fitness gate. Every use honors a failed tool-path probe. */
	private _chooseTier(pin: TierPin, fitness?: FitnessReportLookup, forceAuto = false): TierChoice {
		const { tier, pattern, model, automatic } = pin;
		if (forceAuto || automatic) {
			const auto = this.selectAutoTierModel(tier, fitness);
			return auto.chosen
				? { model: auto.chosen.model, ref: auto.chosen.ref, selection: "auto", auto }
				: { skip: `${tier} tier auto-selection: ${auto.reason}`, failure: "unavailable", auto };
		}

		const label = `${tier} model`;
		if (!pattern) return { skip: `${label} unset`, failure: "unavailable" };
		if (!model) return { skip: `${label} unresolved: ${pattern}`, failure: "unavailable" };
		const ref = formatModelRef(model);
		const problem = this._modelProblem(model);
		if (problem) {
			const { failure, reason } = problem;
			if (failure === "exhausted") return { skip: `${label} exhausted: quota`, failure };
			if (failure === "no_tool_path") return { skip: `${label} ${NO_TOOL_PATH}`, failure };
			return {
				skip: reason === "has no auth" ? `${label} missing auth: ${ref}` : `${label} ${ref} ${reason}`,
				failure,
			};
		}
		if (fitness && this.deps.getSettingsManager().getModelRouterSettings().fitnessGate) {
			const verdict = evaluateModelFitness(routerSurfaceForTier(tier), model, fitness);
			if (!verdict.fit) {
				const fitnessFailure = formatFitnessFailure(verdict);
				return { skip: `${label} unfit: ${fitnessFailure} (fitness gate)`, failure: "unfit", fitnessFailure };
			}
		}
		return { model, ref, selection: "manual" };
	}

	resolveConfiguredTierModel(tier: AutoSelectionTier): Model<Api> | undefined {
		const choice = this._chooseTier(this._tierPin(tier));
		return "model" in choice ? choice.model : undefined;
	}

	/** The expensive lane and a medium-tier fallback report the same compact refusal. */
	resolveExpensiveModel(
		fitness = this._createFitnessLookup(),
	): { model: Model<Api>; ref: string; selection: "auto" | "manual"; autoReason?: string } | { skip: string } {
		const choice = this._chooseTier(this._tierPin("expensive"), fitness);
		if ("skip" in choice) {
			if (choice.failure === "unavailable" && !choice.auto) return { skip: EXPENSIVE_UNAVAILABLE };
			if (choice.failure === "no_tool_path") return { skip: "expensive model has no working tool-call path" };
			return { skip: choice.skip };
		}
		const { auto, ...picked } = choice;
		return auto ? { ...picked, autoReason: auto.reason } : picked;
	}

	private _baselineRoute(
		classified: RouteDecision,
		fitness: FitnessReportLookup,
		previewPin?: TierPin,
	): { result: RouteResolution; auto?: AutoSelectionResult } {
		const { tier } = classified;
		const settings = this.deps.getSettingsManager().getModelRouterSettings();
		const isModelAllowed = this.deps.isModelAllowed;
		const current = isModelAllowed ? this.deps.getModel() : undefined;
		const reallocate = current !== undefined && isModelAllowed?.(current) === false;
		const disabled = !settings.enabled && !reallocate;
		if (tier === "learning")
			return { result: { skip: disabled ? "disabled" : "learning tier not supported for user prompts" } };
		if (disabled && !previewPin?.automatic) return { result: { skip: "disabled" } };

		const choice = this._chooseTier(previewPin ?? this._tierPin(tier), fitness, reallocate);
		const { auto } = choice;
		if (disabled) return { result: { skip: "disabled" }, auto };
		const decision = { ...classified };
		if (reallocate)
			decision.reasons = [...decision.reasons, "Session model is outside the owner's model policy; reallocated"];
		if ("model" in choice) {
			decision.model = choice.ref;
			decision.selection = choice.selection;
			if (auto) decision.reasons = [...decision.reasons, `Auto-selected ${choice.ref}: ${auto.reason}`];
			return { result: { decision, model: choice.model }, auto };
		}

		if (tier !== "medium") return { result: { skip: choice.skip }, auto };
		const expensive = this.resolveExpensiveModel(fitness);
		if ("skip" in expensive) {
			const unavailablePin = choice.failure === "unavailable" && !auto;
			const skip = unavailablePin
				? expensive.skip === EXPENSIVE_UNAVAILABLE
					? "medium model and expensive fallback are unavailable"
					: expensive.skip
				: choice.skip;
			return { result: { skip }, auto };
		}

		let reason: string;
		switch (choice.failure) {
			case "unavailable":
				reason = auto
					? `Medium tier has no eligible candidate (${auto.reason}); falling back to expensive tier`
					: "Medium model is unavailable, falling back to expensive model";
				break;
			case "exhausted":
				reason = "Medium model exhausted: quota; falling back to expensive model";
				break;
			case "no_tool_path":
				reason = `Medium model ${NO_TOOL_PATH}; falling back to expensive model`;
				break;
			case "unfit":
				reason = `Medium model is unfit (${choice.fitnessFailure}); falling back to expensive model`;
		}
		decision.fallbackFrom = "medium";
		decision.tier = "expensive";
		decision.reasonCode = `medium_${choice.failure}_fallback_expensive`;
		decision.reasons = [...decision.reasons, reason];
		if (expensive.autoReason)
			decision.reasons = [...decision.reasons, `Auto-selected ${expensive.ref}: ${expensive.autoReason}`];
		decision.model = expensive.ref;
		decision.selection = expensive.selection;
		harnessLog.info("router", "a medium route fell back to the expensive tier", () => ({
			reasonCode: decision.reasonCode,
			model: expensive.ref,
		}));
		return { result: { decision, model: expensive.model }, auto };
	}

	/**
	 * Where work goes when `failed` ran out of quota and its provider has no usable hop: the configured tiers, strongest
	 * first so the work keeps its capability, each through the same checks a routed turn applies (the owner's pin in any
	 * selection mode when usable, then the tier's automatic pick from the pool; auth, the owner's model policy, quota, a
	 * working tool path, the turn's context) and the host's hold on the move (`admits`). Never the model that just failed.
	 */
	resolveQuotaFallbackModel(
		failed: Model<Api>,
		facts: { hasImages: boolean; contextTokens: number; admits?(model: Model<Api>): boolean },
	): Model<Api> | undefined {
		const fitness = this._createFitnessLookup();
		const usable = (candidate: Model<Api> | undefined): candidate is Model<Api> =>
			candidate !== undefined &&
			!modelsAreEqual(candidate, failed) &&
			this.deps.isModelAllowed?.(candidate) !== false &&
			facts.admits?.(candidate) !== false;
		for (const tier of ["expensive", "medium", "cheap"] as const) {
			// Same order as a routed turn: the owner's pin in any selection mode, then the tier's automatic pick.
			const pin = this._tierPin(tier);
			const pinned = this._usablePin(pin, facts).model;
			if (usable(pinned)) return this._quotaFallbackChosen(failed, pinned, tier, "pin");
			if (!pin.automatic) continue;
			const auto = this.selectAutoTierModel(tier, fitness).candidates.find(
				(entry) => entry.admitted && fitsTurnFacts(entry.model, facts) && usable(entry.model),
			)?.model;
			if (auto) return this._quotaFallbackChosen(failed, auto, tier, "pool");
		}
		harnessLog.warn("router", "no usable model can take over from an exhausted model", () => ({
			failed: formatModelRef(failed),
		}));
		return undefined;
	}

	private _quotaFallbackChosen(
		failed: Model<Api>,
		model: Model<Api>,
		tier: AutoSelectionTier,
		why: "pin" | "pool",
	): Model<Api> {
		harnessLog.info("router", "a quota fallback model was chosen", () => ({
			failed: formatModelRef(failed),
			model: formatModelRef(model),
			tier,
			why,
		}));
		return model;
	}

	/**
	 * Resolves an exact expert model through the shared ExpertSelectionService (H-MoE, HMOE-012).
	 */
	async resolveExpertTurnModel(
		tier: "cheap" | "medium" | "expensive",
		prompt: string,
		signal?: AbortSignal,
		facts: { hasImages?: boolean; contextTokens?: number } = {},
		category?: Extract<CategoryOutcome, { kind: "chosen" }>,
		fitness?: FitnessReportLookup,
	): Promise<{ model: Model<Api>; thinkingLevel: string; decidedBy?: ExpertSelectionPlan["decidedBy"] } | undefined> {
		const selector = this.deps.expertSelector;
		if (!selector) return undefined;
		try {
			const workClass = tier === "cheap" ? "retrieve" : "implement";
			const consequence = tier === "expensive" ? "critical" : tier === "cheap" ? "low" : "medium";
			const pool = this.deps.getCandidatePool();
			const settings = this.deps.getSettingsManager().getModelRouterSettings();
			const preferSub =
				settings.hmoePreference === "prefer_subscription" ||
				(settings.hmoePreference === undefined &&
					(settings.poolPreference ?? "subscription-first") === "subscription-first");
			const preferLoc = settings.hmoePreference === "prefer_local";
			const request = buildWorkerCapabilityRequest({
				objectiveId: "foreground-session",
				taskId: `fg-${Date.now().toString(36)}`,
				workClass,
				consequence,
				decisionSignals: { suggestedTier: tier },
				metadata: { prompt },
				// Facts no judgment may override: an image needs a model that reads images, and the
				// context the turn sends must fit the window.
				...(facts.hasImages ? { requiredCapabilities: ["image_input"] } : {}),
				...(facts.contextTokens ? { minimumContextWindow: facts.contextTokens } : {}),
				// The pool is a hard boundary for H-MoE too: candidates are generated inside it.
				allowedModelRefs: routerPoolModelRefs({
					...pool,
					models: pool.models.filter((model) => !this._hasKnownNoToolPath(model)),
				}),
				preferSubscription: preferSub,
				preferLocal: preferLoc,
				hmoePreset: settings.hmoePreset,
				hmoeWeights: settings.hmoeWeights,
				hmoeTeamStrategy: settings.hmoeTeamStrategy,
				hmoeIndependence: settings.hmoeIndependence,
			});
			const selection = await selector.plan(request, {
				signal,
				requestText: prompt,
				fitness,
				...(category ? { category } : {}),
			});
			this._lastExpertSelectionFailure = undefined;
			const chosen = selection.primary;
			const model = this.deps.getModelRegistry().find(chosen.provider, chosen.model_id);
			if (model && isModelInRouterPool(this.deps.getCandidatePool(), model) && !this._modelProblem(model)) {
				return {
					model,
					thinkingLevel: chosen.thinking_level,
					...(selection.decidedBy ? { decidedBy: selection.decidedBy } : {}),
				};
			}
		} catch (error) {
			// Keep selection failures visible when falling back to the baseline model.
			this._lastExpertSelectionFailure = boundedExpertFailureReason(error);
		}
		return undefined;
	}

	private _publishDecision(completed: ModelRouterDecisionStatus): void {
		const decision = completed.route;
		runOrQueueCustomEntry(this.deps.getSessionManager(), MODEL_ROUTER_DECISION_CUSTOM_TYPE, completed);
		this.deps.emitAutonomyTelemetry({
			type: AUTONOMY_TELEMETRY_EVENT_TYPES.routeDecision,
			timestamp: new Date().toISOString(),
			payload: {
				tier: decision.tier,
				risk: decision.risk,
				reasonCode: decision.reasonCode,
				confidence: decision.confidence,
				outcome: completed.outcome,
			},
		});
	}

	/**
	 * The messages a request of the active turn sends: a side trip reads its small brief
	 * (`sideTripBrief`); every other turn reads the history unchanged.
	 */
	projectTurnContext(messages: AgentMessage[]): AgentMessage[] {
		const active = this._activeRoutedTurn;
		if (active?.decision.reasonCode !== SIDE_TRIP_REASON_CODE) return messages;
		return sideTripBrief(messages, this._sideTripExchangeStart(active.exchangeOpening, messages));
	}

	/**
	 * Where a side trip's exchange starts in `messages`: its opening message, found as the same object, or by the session
	 * entry that holds it when a rebuild materialized it anew. Throws when it is gone rather than guess: a brief built
	 * from any other index would send earlier conversation to the side-trip model, or drop the owner's message.
	 */
	private _sideTripExchangeStart(opening: AgentMessage | undefined, messages: readonly AgentMessage[]): number {
		if (opening === undefined) {
			throw new Error("Side trip has no opening owner message; its brief cannot be built.");
		}
		const index = findMessageInHistory(this.deps.getSessionManager(), opening, messages);
		if (index === -1) {
			throw new Error(
				"Side trip's opening owner message is no longer in the history (a compaction summarized it); its brief cannot be built without sending earlier conversation.",
			);
		}
		return index;
	}

	private async _judgeRoute(
		prompt: string,
		baseline: RouteResolution,
		fitness: FitnessReportLookup,
		options?: { skipJudge?: boolean; hasImages?: boolean; contextTokens?: number },
	): Promise<RouteResolution> {
		if ("skip" in baseline) return baseline;
		const baselineTier = baseline.decision.tier;
		if (baselineTier === "learning") return baseline;
		const signal = this.deps.getReflectionSignal();
		const facts = { hasImages: options?.hasImages === true, contextTokens: options?.contextTokens ?? 0 };

		// System One judges the kind of model and thinking the work needs; its category names a tier.
		const judge = options?.skipJudge ? undefined : this.deps.getRouteJudge?.();
		const judged = judge
			? await chooseRouteCategory(judge, { request: prompt, available: ALL_ROUTE_CATEGORIES, signal })
			: undefined;
		const category = judged?.kind === "chosen" ? judged : undefined;
		const tier = category ? CATEGORY_TIER[category.category] : baselineTier;
		const judgedReasons = category
			? [`System One judged ${category.category} (${category.stage}; ${category.reasons.join("; ")})`]
			: judged?.kind === "fallback"
				? [`System One route not judged: ${judged.reason}`]
				: [];
		const route = (
			model: Model<Api>,
			selection: RouteDecision["selection"],
			detail: string,
			why: "pin" | "judge" | "pool",
		) => {
			const routed = {
				decision: {
					...baseline.decision,
					tier,
					model: formatModelRef(model),
					selection,
					...(category
						? {
								thinkingLevel: clampThinkingLevel(model, CATEGORY_THINKING[category.category]),
								confidence: category.confidence,
							}
						: {}),
					reasons: [...baseline.decision.reasons, ...judgedReasons, detail],
				},
				model,
			};
			harnessLog.debug("router", "a turn's route was decided", () => ({
				tier,
				baselineTier,
				why,
				selection,
				model: formatModelRef(model),
				reasonCode: baseline.decision.reasonCode,
				judged: category?.category,
				subscription: this.deps.isUsingSubscription(model),
			}));
			return routed;
		};

		// The owner's pin for that tier runs it, in any selection mode, when it can: authenticated,
		// allowed by the owner's model policy, not exhausted, and able to take this turn's facts.
		const pin = this._tierPin(tier);
		const pinned = this._usablePin(pin, facts);
		if (pinned.model) {
			this._noticeSupersededPin(tier, pinned.model, signal);
			return route(pinned.model, category ? "system_one" : "manual", `owner pin for ${tier}`, "pin");
		}
		const pinNote = pinned.reason ? [`${tier} pin not used: ${pinned.reason}`] : [];

		if (this.deps.expertSelector && pin.automatic) {
			const expert = await this.resolveExpertTurnModel(tier, prompt, signal, facts, category, fitness);
			if (expert) {
				const bySystemOne = expert.decidedBy?.kind === "system_one";
				const picked = route(
					expert.model,
					bySystemOne ? "system_one" : "hmoe",
					`${bySystemOne ? "System One" : "H-MoE ranking"} selected ${formatModelRef(expert.model)}${
						expert.decidedBy ? ` (${expert.decidedBy.reasons.join("; ")})` : ""
					}`,
					bySystemOne ? "judge" : "pool",
				);
				if (bySystemOne) picked.decision.thinkingLevel = expert.thinkingLevel;
				picked.decision.reasons = [...pinNote, ...picked.decision.reasons];
				return picked;
			}
		}
		// The tier's automatic pick, bound by the same facts as a pin: the baseline's own pick is replaced
		// when the tier changed or when it cannot take this turn (a text-only model for an image).
		const baselineFits =
			fitsTurnFacts(baseline.model, facts) && isModelInRouterPool(this.deps.getCandidatePool(), baseline.model);
		if (!baselineFits || (tier !== baselineTier && this._tierPin(tier).automatic)) {
			const auto = this.selectAutoTierModel(tier, fitness).candidates.find(
				(candidate) => candidate.admitted && fitsTurnFacts(candidate.model, facts),
			);
			if (auto) {
				const picked = route(auto.model, "auto", `auto-selected ${auto.ref} for ${tier}`, "pool");
				picked.decision.reasons = [...pinNote, ...picked.decision.reasons];
				return picked;
			}
		}
		if (!baselineFits) {
			const skip =
				facts.hasImages && !baseline.model.input.includes("image")
					? `${tier} tier has no candidate that can read images`
					: `${tier} tier has no candidate with a context window large enough for this turn`;
			harnessLog.warn("router", "the tier's route cannot take this turn; the session model answers", () => ({
				tier,
				hasImages: facts.hasImages,
				contextTokens: facts.contextTokens,
			}));
			return { skip };
		}
		baseline.decision.reasons = [...baseline.decision.reasons, ...judgedReasons, ...pinNote];
		harnessLog.debug("router", "a turn's route was decided", () => ({
			tier: baseline.decision.tier,
			baselineTier,
			why: baseline.decision.fallbackFrom === undefined ? "floor" : "escalation",
			selection: baseline.decision.selection,
			model: baseline.decision.model,
			reasonCode: baseline.decision.reasonCode,
			judged: category?.category,
			subscription: this.deps.isUsingSubscription(baseline.model),
		}));
		return baseline;
	}

	/**
	 * Once per session and pin, off the turn's path: when System One judges that a later version of the
	 * pinned model is among the owner's eligible favorites, the owner is told. The pin keeps ruling;
	 * only the owner repins. Asked once per session and pin: an outage and "nothing superseded" look the
	 * same from here, and re-asking on every routed turn would spend System One on a settled question.
	 */
	private _noticeSupersededPin(tier: AutoSelectionTier, pin: Model<Api>, signal: AbortSignal): void {
		const ref = formatModelRef(pin);
		const judge = this.deps.getRouteJudge?.();
		if (!judge || this._pinVersionChecked.has(ref)) return;
		this._pinVersionChecked.add(ref);
		const models = this.deps.getCandidatePool().models.map((model) => ({
			id: formatModelRef(model),
			description: model.name,
		}));
		void classifySupersededModels(judge, models, signal).then((superseded) => {
			if (superseded.has(ref)) {
				this.deps.emit({
					type: "warning",
					message: `Your ${tier} pin ${ref} has a later version among your eligible favorites, as System One judges it. The pin still rules; repin the tier in /settings > Model Router to use the newer one.`,
				});
			}
		});
	}

	/**
	 * The owner's pin for a tier when it can take this turn, or why not. A pin is the owner's choice
	 * and wins over any automatic pick; it yields only to facts: missing auth, the owner's model
	 * policy, favorite candidate pool, quota, no working tool path, a text-only model for an image, a window too small.
	 */
	private _usablePin(
		pin: TierPin,
		facts: { hasImages: boolean; contextTokens: number },
	): { model?: Model<Api>; reason?: string } {
		const { pattern, model: resolved } = pin;
		if (!pattern) return {};
		if (!resolved) return { reason: `${pattern} does not resolve` };
		const ref = formatModelRef(resolved);
		if (pin.outsidePool) return { reason: `${ref} is outside the favorite candidate pool` };
		const problem = this._modelProblem(resolved, pin.disallowed);
		if (problem) return { reason: `${ref} ${problem.reason}` };
		if (!fitsTurnFacts(resolved, facts))
			return {
				reason:
					facts.hasImages && !resolved.input.includes("image")
						? `${ref} cannot read images`
						: `${ref} window is smaller than the context`,
			};
		return { model: resolved };
	}

	/**
	 * Deterministic task-routing preview alongside the current owner chat model. It makes no provider call and
	 * leaves the router's sticky status state untouched.
	 */
	previewRoute(prompt: string): RoutePreview {
		const settings = this.deps.getSettingsManager().getModelRouterSettings();
		const pool = this.deps.getCandidatePool();
		const classified = classifyModelRouterRoute(prompt);
		const tier = classified.tier;
		const fitness = this._createFitnessLookup();
		const pin = tier === "learning" ? undefined : this._tierPin(tier);
		const { result, auto } = this._baselineRoute(classified, fitness, pin);
		const manualPin = auto ? undefined : pin?.pattern;
		const subscriptionCandidates = pool.models.filter(
			(model) => this._hasAccess(model) && this.deps.isUsingSubscription(model),
		).length;

		return {
			ownerChatModel: this.getForegroundRouteSnapshot().rootModel,
			intent: intentForTier(tier),
			baselineTier: tier,
			risk: classified.risk,
			reasonCode: classified.reasonCode,
			selectionMode: settings.selectionMode ?? "manual",
			poolPreference: settings.poolPreference ?? "subscription-first",
			...(manualPin ? { manualPin } : {}),
			...(pin?.outsidePool ? { manualPinOutsidePool: true } : {}),
			pool: { customized: pool.customized, count: pool.models.length, source: pool.source },
			subscriptionCandidates,
			eligibleCandidates: auto ? auto.eligible : manualPin && "model" in result ? 1 : 0,
			...this._previewChoice(result, fitness),
			candidates: auto
				? auto.candidates.slice(0, ROUTE_PREVIEW_MAX_CANDIDATES).map(formatAutoSelectionCandidate)
				: [],
		};
	}

	/**
	 * Live preview: runs the real judged resolution (routing judge and H-MoE may spend) on explicit
	 * operator request. Inspection only — the session model and sticky status are unchanged.
	 */
	async previewRouteLive(prompt: string): Promise<LiveRoutePreview> {
		const fitness = this._createFitnessLookup();
		const settings = this.deps.getSettingsManager().getModelRouterSettings();
		const classified = classifyModelRouterRoute(prompt);
		const { result } = this._baselineRoute(classified, fitness);
		const choice = await this._judgeRoute(prompt, result, fitness);
		const decision = "decision" in choice ? choice.decision : classified;
		return {
			ownerChatModel: this.getForegroundRouteSnapshot().rootModel,
			tier: decision.tier,
			risk: decision.risk,
			reasonCode: decision.reasonCode,
			poolPreference: settings.poolPreference ?? "subscription-first",
			reasons: decision.reasons,
			...this._previewChoice(choice, fitness),
		};
	}

	private _previewChoice(result: RouteResolution, fitness: FitnessReportLookup) {
		if ("skip" in result) return { skipReason: result.skip };
		const { decision, model } = result;
		const tier = decision.tier === "learning" ? "expensive" : decision.tier;
		return {
			chosenModel: formatModelRef(model),
			selection: decision.selection,
			fitness: formatFitnessVerdict(evaluateModelFitness(routerSurfaceForTier(tier), model, fitness)),
		};
	}

	getStatus(formatLabel?: (label: string) => string): string {
		const recentDecisions = getRecentModelRouterDecisions(this.deps.getSessionManager().getEntries());
		const lastDecision = this._lastModelRouterDecision ?? recentDecisions.at(-1);
		const historicalDecisions = this._lastModelRouterDecision ? recentDecisions : recentDecisions.slice(0, -1);
		const settings = this.deps.getSettingsManager().getModelRouterSettings();
		const words = interfaceText().localModels.routerStatus;
		const label = formatLabel ?? ((text: string) => text);
		const lines = [
			formatModelRouterStatus(
				settings,
				lastDecision,
				formatLabel,
				historicalDecisions,
				undefined,
				lastDecision?.intent,
				settings.fitnessGate
					? collectRouterTierFitnessStatuses(settings, this._createFitnessLookup(), (pattern) => {
							const model = this._resolvePattern(pattern);
							return model && this._hasAccess(model) ? model : undefined;
						})
					: undefined,
				this.deps.getFailoverStatus(),
				formatRouterPoolSummary(this.deps.getCandidatePool()),
			),
		];
		if (this._lastExpertSelectionFailure) {
			lines.push(`${label(words.hmoe)} ${words.unavailable(this._lastExpertSelectionFailure)}`);
		}
		const accountLines = this.deps.getAccountModels?.()?.describe() ?? [];
		if (accountLines.length > 0) {
			lines.push(label(words.accounts));
			for (const line of accountLines) lines.push(`- ${line}`);
		}
		const pinsOutsidePool = this._pinsOutsideCandidatePool();
		if (pinsOutsidePool.length > 0) {
			lines.push(label(words.poolExceptions));
			for (const notice of pinsOutsidePool) {
				lines.push(`- ${notice}`);
			}
		}
		const diagnostics = collectModelRouterConfigDiagnostics(
			settings,
			this.deps.getModelRegistry(),
			this.deps.getAgentDir(),
		);
		if (diagnostics.length > 0) {
			lines.push(label(words.configDiagnostics));
			for (const diagnostic of diagnostics) {
				lines.push(`- ${diagnostic}`);
			}
		}
		return lines.join("\n");
	}

	/**
	 * Admits each routed swap and each refused routed model's replacement through the session's holds on moves to metered
	 * models (`AgentSessionModelAccess.admitMove`): a metered model is reserved on them before its first request.
	 */
	admitMoves(admits: (model: Model<Api>) => boolean): void {
		this._admitsMove = admits;
	}

	/** Whether a routed turn is running on `model` right now (its swap is still installed). */
	isRoutedTurnOn(model: Model<Api>): boolean {
		const active = this._activeRoutedTurn;
		return active !== undefined && modelsAreEqual(active.routedModel, model);
	}

	/**
	 * The routed turn's model was refused for the owner's account (mark it refused first): the rest
	 * of the turn runs on the tier's next usable model, else the turn's root model, else `fallback`
	 * (the refused provider's own default for the account). The swap stays the routed turn's, so the
	 * turn's end restores the root model exactly as for any routed turn. Undefined when no routed turn
	 * is running on `refused`, or nothing usable can replace it.
	 */
	replaceRefusedRoutedModel(refused: Model<Api>, fallback?: Model<Api>): Model<Api> | undefined {
		const active = this._activeRoutedTurn;
		if (!active || !modelsAreEqual(active.routedModel, refused)) return undefined;
		const tier = active.decision.tier;
		const usable = (candidate: Model<Api> | undefined): candidate is Model<Api> =>
			candidate !== undefined &&
			isModelInRouterPool(this.deps.getCandidatePool(), candidate) &&
			!modelsAreEqual(candidate, refused) &&
			this._hasAccess(candidate) &&
			this._admitsMove?.(candidate) !== false;
		const next =
			tier === "cheap" || tier === "medium" || tier === "expensive"
				? this.resolveConfiguredTierModel(tier)
				: undefined;
		const replacement = [next, active.rootModel, fallback].find(usable);
		harnessLog.warn(
			"router",
			replacement
				? "a refused routed model was replaced for the rest of the turn"
				: "a refused routed model has no usable replacement",
			() => ({
				tier,
				refused: formatModelRef(refused),
				replacement: replacement ? formatModelRef(replacement) : undefined,
			}),
		);
		if (!replacement) return undefined;
		const agent = this.deps.getAgent();
		agent.state.model = replacement;
		agent.state.thinkingLevel = clampThinkingLevel(replacement, agent.state.thinkingLevel) as ThinkingLevel;
		this._activeRoutedTurn = { ...active, routedModel: replacement };
		if (this._lastModelRouterDecision) {
			this._lastModelRouterDecision = {
				...this._lastModelRouterDecision,
				routedModel: formatModelRef(replacement),
			};
		}
		return replacement;
	}

	async runRoutedTurn(
		messages: AgentMessage | AgentMessage[],
		routedModel: Model<Api> | undefined,
		routeDecision: RouteDecision | undefined,
		persistDecision = true,
		continueFromCanonicalHistory = false,
		signal?: AbortSignal,
		onDispatched?: () => void,
		isAuthorized?: () => boolean,
	): Promise<void> {
		if (!routedModel) {
			if (continueFromCanonicalHistory) await this.deps.runAgentContinuation(signal, isAuthorized);
			else await this.deps.runAgentPrompt(messages, signal, onDispatched, isAuthorized);
			return;
		}
		if (!isModelInRouterPool(this.deps.getCandidatePool(), routedModel)) {
			throw new Error(`Routed model ${formatModelRef(routedModel)} is outside the current favorite candidate pool.`);
		}
		// A swap to a metered model is admitted first (`admitMoves`); one a hold refuses runs on the session model.
		if (this._admitsMove?.(routedModel) === false) {
			harnessLog.warn("router", "a routed turn stays on the session model: its metered move is held", () => ({
				model: formatModelRef(routedModel),
			}));
			return this.runRoutedTurn(
				messages,
				undefined,
				undefined,
				persistDecision,
				continueFromCanonicalHistory,
				signal,
				onDispatched,
				isAuthorized,
			);
		}

		harnessLog.debug("router", "a turn runs on a routed model", () => ({
			tier: routeDecision?.tier,
			reasonCode: routeDecision?.reasonCode,
			selection: routeDecision?.selection,
			fallbackFrom: routeDecision?.fallbackFrom,
			model: formatModelRef(routedModel),
			subscription: this.deps.isUsingSubscription(routedModel),
		}));

		const agent = this.deps.getAgent();
		const previousModel = agent.state.model;
		const previousThinkingLevel = agent.state.thinkingLevel;
		const previousTurnTools = agent.state.tools;
		const previousSystemPrompt = agent.state.systemPrompt;
		// Swap bookkeeping: the exact references the swap below assigns, so the finally can
		// restore ONLY what IT put there — never assigned when no tool restriction applies.
		let swappedTools: typeof previousTurnTools | undefined;
		let swappedSystemPrompt: typeof previousSystemPrompt | undefined;
		let routedOmissionsNoted = false;
		const previousModelRouterSessionBuffer = this._modelRouterSessionBuffer;
		const previousModelRouterEscalationRequested = this._modelRouterEscalationRequested;
		const previousModelRouterEscalationAuthorized = this._modelRouterEscalationAuthorized;
		const previousModelRouterEscalationAuthCaptured = this._modelRouterEscalationAuthCaptured;
		const previousActiveRoutedTurn = this._activeRoutedTurn;
		const bufferRoutedTurn = routeDecision?.tier === "cheap";
		const exchangeOpening = continueFromCanonicalHistory
			? undefined
			: Array.isArray(messages)
				? messages[0]
				: messages;
		let retryModel: Model<Api> | undefined;
		let escalationAuthorized = isAuthorized;
		let retryFromCanonicalHistory = false;
		let completedDecision = routeDecision ? routedDecision(routeDecision, routedModel) : undefined;
		let failure: { error: unknown } | undefined;
		// All swap state lives inside this try so finally restores cleanly on setup throws.
		try {
			// The POV snapshot reads this: the root is what the finally below restores, never a guess.
			if (routeDecision) {
				this._activeRoutedTurn = {
					rootModel: previousModel,
					routedModel,
					decision: routeDecision,
					exchangeOpening,
				};
				this._lastModelRouterDecision = completedDecision;
			} else this._activeRoutedTurn = undefined;
			if (bufferRoutedTurn) {
				this._modelRouterSessionBuffer = createModelRouterSessionBuffer();
				this._modelRouterEscalationRequested = false;
				this._modelRouterEscalationAuthorized = undefined;
				this._modelRouterEscalationAuthCaptured = false;
			}
			const routerThinkingSettings = this.deps.getSettingsManager().getModelRouterSettings();
			const configuredThinking = !routeDecision
				? undefined
				: routeDecision.thinkingLevel
					? (routeDecision.thinkingLevel as ThinkingLevel)
					: routeDecision.tier === "cheap"
						? routerThinkingSettings.cheapThinking
						: routeDecision.tier === "medium"
							? routerThinkingSettings.mediumThinking
							: routeDecision.tier === "expensive"
								? routerThinkingSettings.expensiveThinking
								: undefined;
			const routedThinkingLevel = clampThinkingLevel(
				routedModel,
				configuredThinking ?? previousThinkingLevel,
			) as ThinkingLevel;
			const modelChanged = !modelsAreEqual(this.deps.getModel(), routedModel);
			const thinkingChanged = routedThinkingLevel !== previousThinkingLevel;
			if (modelChanged || thinkingChanged) {
				agent.state.model = routedModel;
				// Per-tier thinking: a configured tier/executor thinking level overrides the inherited
				// session thinking for THIS routed turn only; unset falls back to exactly today's
				// inherit-and-clamp behavior. Executor routes carry tier "cheap" too, so reasonCode is
				// checked first — otherwise an executor turn would silently pick up cheapThinking instead.
				agent.state.thinkingLevel = routedThinkingLevel;
				// Capability tool-filtering follows the ROUTED model for the turn. Without this a
				// cheap/local routed model inherits the session model's full tool surface — schemas it
				// pays for on every request and may not be able to drive at all.
				if (modelChanged) {
					const routedProfile = configuredModelCapabilityProfile(routedModel, this.deps.getSettingsManager());
					const capability = partitionToolNamesForCapability(
						previousTurnTools.map((tool) => tool.name),
						routedProfile,
						routedModel,
					);
					const allowed = new Set(capability.kept);
					if (allowed.size !== previousTurnTools.length) {
						agent.state.tools = previousTurnTools.filter((tool) => allowed.has(tool.name));
						// Agent owns a defensive copy on assignment. Fence against the installed array,
						// not our input array, so restoration works without overwriting live tool changes.
						swappedTools = agent.state.tools;
						// The turn's tool manifest names what the routed model's class left out, until the turn ends.
						this.deps.noteRoutedToolOmissions(capability.withheld);
						routedOmissionsNoted = true;
					}
				}
				// A side trip keeps the whole surface, since reaching for a mutating tool is how it hands work it
				// cannot do to the talker, and gains a search of the conversation its brief omits.
				if (routeDecision?.reasonCode === SIDE_TRIP_REASON_CODE) {
					agent.state.tools = [
						...agent.state.tools,
						sideTripHistoryTool(() =>
							agent.state.messages.slice(0, this._sideTripExchangeStart(exchangeOpening, agent.state.messages)),
						),
					];
					swappedTools = agent.state.tools;
				}
				// Routed turns match the active tool surface per turn unless an extension overrode the base prompt.
				if (agent.state.systemPrompt === this.deps.getBaseSystemPrompt()) {
					swappedSystemPrompt = this.deps.buildSystemPromptForToolNames(
						agent.state.tools.map((tool) => tool.name),
					);
					agent.state.systemPrompt = swappedSystemPrompt;
				}
			}
			if (continueFromCanonicalHistory) await this.deps.runAgentContinuation(signal, isAuthorized);
			else await this.deps.runAgentPrompt(messages, signal, onDispatched, isAuthorized);
			// A provider hook can report a persistence failure as a turn result. It still cannot
			// authorize escalation or replay of messages whose write outcome remains unresolved.
			if (bufferRoutedTurn && this._modelRouterSessionBuffer?.uncertain)
				throw this._modelRouterSessionBuffer.uncertain;
			if (bufferRoutedTurn && this._modelRouterEscalationRequested) {
				if (this._modelRouterEscalationAuthCaptured) escalationAuthorized = this._modelRouterEscalationAuthorized;
				const bufferCommitted = this._modelRouterSessionBuffer?.committed === true;
				const prefixCommitted = this._modelRouterSessionBuffer?.prefixCommitted === true;
				retryFromCanonicalHistory = bufferCommitted || prefixCommitted;
				this.dropUnpersistedRoutedMessages();
				// A side trip that reaches for a mutating tool reruns on the talker it stepped away from, whose
				// cache holds the conversation; any other cheap turn escalates to the modify tier.
				const sideTrip = routeDecision?.reasonCode === SIDE_TRIP_REASON_CODE;
				const modifyModel = sideTrip ? undefined : this.resolveConfiguredTierModel("expensive");
				retryModel = sideTrip ? previousModel : (modifyModel ?? previousModel);
				if (!sideTrip && !modifyModel) {
					harnessLog.warn(
						"router",
						"no modify-tier model is usable; the escalation retries on the session model",
						() => ({
							from: formatModelRef(routedModel),
						}),
					);
				}
				completedDecision = {
					...completedDecision!,
					outcome: "escalated",
					retryModel: formatModelRef(retryModel),
				};
				this._lastModelRouterDecision = completedDecision;
				const escalatedTo = retryModel;
				harnessLog.info("router", "a cheap routed turn escalated to the modify tier", () => ({
					from: formatModelRef(routedModel),
					to: formatModelRef(escalatedTo),
				}));
			} else if (bufferRoutedTurn && this._modelRouterSessionBuffer) {
				await flushModelRouterSessionBufferAwaitable(this._modelRouterSessionBuffer, this.deps);
			}
		} catch (error) {
			const uncertain = bufferRoutedTurn ? this._modelRouterSessionBuffer?.uncertain : undefined;
			failure = {
				error:
					uncertain && uncertain !== error
						? new AggregateError([uncertain, error], "Routed turn failed with an unresolved session write.")
						: error,
			};
			// Return only the buffer's never-attempted messages. Confirmed and uncertain publications
			// already retired their exact descriptors from that replayable set and stay in live history.
			try {
				if (bufferRoutedTurn) this.dropUnpersistedRoutedMessages();
			} catch (cleanupError) {
				failure = {
					error: new AggregateError([failure.error, cleanupError], "Routed turn and input return failed."),
				};
			}
			if (completedDecision) {
				completedDecision = { ...completedDecision, outcome: "failed" };
				this._lastModelRouterDecision = completedDecision;
			}
		} finally {
			if (routedOmissionsNoted) this.deps.noteRoutedToolOmissions([]);
			// Restore pre-route model/tools/prompt only if unchanged by mid-turn overrides.
			const installedModel = this._activeRoutedTurn?.routedModel ?? routedModel;
			if (modelsAreEqual(agent.state.model, installedModel)) {
				agent.state.model = previousModel;
				agent.state.thinkingLevel = previousThinkingLevel;
				if (swappedTools !== undefined && agent.state.tools === swappedTools) {
					agent.state.tools = previousTurnTools;
				}
				if (swappedSystemPrompt !== undefined && agent.state.systemPrompt === swappedSystemPrompt) {
					agent.state.systemPrompt = previousSystemPrompt;
				}
				// Re-resolve restored model in case a command re-registered the provider mid-turn.
				try {
					this.deps.refreshCurrentModelFromRegistry();
				} catch (error) {
					failure = {
						error: failure
							? new AggregateError([failure.error, error], "Routed turn and model restoration failed.")
							: error,
					};
				}
			}
			this._modelRouterSessionBuffer = previousModelRouterSessionBuffer;
			this._modelRouterEscalationRequested = previousModelRouterEscalationRequested;
			this._modelRouterEscalationAuthorized = previousModelRouterEscalationAuthorized;
			this._modelRouterEscalationAuthCaptured = previousModelRouterEscalationAuthCaptured;
			this._activeRoutedTurn = previousActiveRoutedTurn;
		}

		// The escalation retry is more provider work, which a cancelled or unauthorized submission does not get.
		if (retryModel && !failure && !signal?.aborted && escalationAuthorized?.() !== false) {
			const previousIsModelRouterRetry = this._isModelRouterRetry;
			try {
				this._isModelRouterRetry = true;
				const retryDecision: RouteDecision = {
					tier: "expensive",
					risk: "high-impact",
					confidence: 1.0,
					reasonCode: "cheap_mutating_tool_escalation",
					reasons: ["Cheap research turn attempted a mutating tool and escalated"],
					fallbackFrom: "cheap",
					model: formatModelRef(retryModel),
				};
				await this.runRoutedTurn(
					messages,
					retryModel,
					retryDecision,
					false,
					retryFromCanonicalHistory,
					signal,
					undefined,
					escalationAuthorized,
				);
				this._lastModelRouterDecision = completedDecision;
			} catch (error) {
				failure = { error };
				if (completedDecision) {
					completedDecision = { ...completedDecision, outcome: "failed" };
					this._lastModelRouterDecision = completedDecision;
				}
			} finally {
				this._isModelRouterRetry = previousIsModelRouterRetry;
			}
		}

		if (persistDecision && completedDecision) {
			try {
				this._publishDecision(completedDecision);
			} catch (error) {
				if (!failure) throw error;
				throw new AggregateError([failure.error, error], "Routed turn and decision publication failed.");
			}
		}

		if (failure) {
			throw failure.error;
		}
	}
}
