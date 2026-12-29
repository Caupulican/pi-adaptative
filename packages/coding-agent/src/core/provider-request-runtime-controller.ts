import type { Api, AssistantMessage, Model } from "@caupulican/pi-ai";
import type { Agent } from "../kernel/agent.ts";
import { createApplicableAssistantUsageFinder } from "../kernel/compaction/compaction.ts";
import type { AgentContextPlanFn, ProviderRequestAdmissionContext } from "../kernel/index.ts";
import { messageSourceOf } from "../kernel/message-revision.ts";
import { estimateProviderRequestTokens } from "../kernel/provider-request-estimator.ts";
import {
	composeRequestSystemPrompt,
	isContextPlanDispatchCurrent,
	narrowRequestMaxTokens,
	releaseContextPlan,
} from "../kernel/provider-request-planner.ts";
import type { AgentMessage } from "../kernel/types.ts";
import { isPlainRecord } from "../kernel/utils/value-guards.ts";
import type { CompactionController } from "./compaction-controller.ts";
import { cacheLaneKey } from "./context/cache-observation-recorder.ts";
import type { ContextEngine, TurnFrame } from "./context-engine/index.ts";
import { modelIdentityKey } from "./models/model-identity.ts";
import { assertOrdinaryDispatch, ORDINARY_WORK_CONTINUATION_TYPE } from "./orchestration/ordinary-work-policy.ts";
import type { OrdinaryWorkController, OrdinaryWorkRecord } from "./ordinary-work-controller.ts";
import { type ParentInputProjectionSource, projectParentInputs } from "./parent-input-projection.ts";
import {
	composeProviderHistory,
	type ProviderRequestContextController,
} from "./provider-request-context-controller.ts";

interface RequestEnvelopeSnapshot {
	modelKey: string;
	tokens: number;
}

interface UsageEnvelopeAnchor extends RequestEnvelopeSnapshot {
	message: AssistantMessage;
}

export interface ProviderRequestRuntimeControllerDeps {
	agent: Agent;
	compaction: Pick<CompactionController, "admitProviderRequest" | "measureLiveContextTokens">;
	context: Pick<ProviderRequestContextController, "plan">;
	parentInputs: ParentInputProjectionSource;
	getSubmissionEpoch(): number | undefined;
	admitGoalRequest(reportSignal?: AbortSignal, reportCallId?: string): number | undefined;
	ordinaryWork?: Pick<OrdinaryWorkController, "enrollCurrentOwner" | "reportingRevision" | "initiative">;
	/** Session-wide per-response output cap; see SettingsManager.getMaxOutputTokens. */
	maxOutputTokens(): number;
	/**
	 * True once the goal owning the currently held execution lease crossed its token budget from
	 * charging the response just received. Checked before EVERY provider request (including a
	 * multi-step tool-loop follow-up); returning true ends the loop gracefully after the current
	 * turn's in-flight work completes, instead of letting a doomed request reach admission and throw.
	 */
	shouldStopGoalExecutionAfterTurn(): boolean;
	shouldStopForRuntimeUpdate?(): boolean;
	contextEngine?: ContextEngine;
}

/** Installs and owns the one provider planning/admission hook generation on an Agent. */
export class ProviderRequestRuntimeController {
	/** One usage-anchor finder per controller: it replays only messages appended since its last call. */
	private readonly findUsage = createApplicableAssistantUsageFinder();
	private readonly deps: ProviderRequestRuntimeControllerDeps;
	private previousTransformContext: Agent["transformContext"];
	private previousPlanContext: Agent["planContext"];
	private previousAdmission: Agent["admitProviderRequest"];
	private previousResponseMode: Agent["resolveResponseMode"];
	private previousShouldStopAfterTurn: Agent["shouldStopAfterTurn"];
	private installedTransformContext: Agent["transformContext"];
	private installedPlanContext: Agent["planContext"];
	private installedAdmission: Agent["admitProviderRequest"];
	private installedResponseMode: Agent["resolveResponseMode"];
	private installedShouldStopAfterTurn: Agent["shouldStopAfterTurn"];
	private pendingSentEnvelope: RequestEnvelopeSnapshot | undefined;
	private usageEnvelopeAnchor: UsageEnvelopeAnchor | undefined;
	private planProjection: ((base: AgentContextPlanFn) => AgentContextPlanFn) | undefined;

	constructor(deps: ProviderRequestRuntimeControllerDeps) {
		this.deps = deps;
	}

	/** A caller-supplied context transformation may retain or mutate the legacy source rows. */
	isolateHistoryWhen(allowed: () => boolean): void {
		this.deps.agent.useIsolatedRequestHistory(
			() => allowed() && !this.previousPlanContext && !this.previousTransformContext && !this.previousAdmission,
		);
	}

	/** Refresh only live runtime metadata; keep the loop's canonical message history. */
	installTurnRefresh(
		parentSteers: { admitQueuedInput: NonNullable<Agent["admitQueuedInput"]>; flushParentSteers(): void },
		flushTerminalHandoffs: () => void,
	): void {
		const agent = this.deps.agent;
		agent.admitQueuedInput = parentSteers.admitQueuedInput.bind(parentSteers);
		const previousPrepareNextTurn = agent.prepareNextTurn?.bind(agent);
		const previousBeforeSteeringPoll = agent.beforeSteeringPoll?.bind(agent);
		agent.beforeSteeringPoll = async (signal) => {
			await previousBeforeSteeringPoll?.(signal);
			// Authoritative inbox refresh after async preparation and graceful-stop checks.
			flushTerminalHandoffs();
			parentSteers.flushParentSteers();
		};
		agent.prepareNextTurn = async (signal) => {
			const previous = previousPrepareNextTurn ? await previousPrepareNextTurn(signal) : undefined;
			const { systemPrompt, tools, model, thinkingLevel } = agent.state;
			const surface = { systemPrompt, tools: tools.slice(), promptRevocations: agent.getPromptRevocations?.() };
			return {
				...previous,
				...(previous?.context ? { context: { ...previous.context, ...surface } } : { refreshHistory: surface }),
				model: previous?.model ?? model,
				thinkingLevel: previous?.thinkingLevel ?? thinkingLevel,
			};
		};
	}

	/**
	 * A provider usage sample already includes the system/tool envelope of the request that produced
	 * it. Reuse that authoritative same-model total and charge only the envelope change plus trailing
	 * conversation. A resumed or restored controller treats the current envelope as the baseline;
	 * first requests and model switches retain the conservative full-payload fallback.
	 */
	private estimateRequestTokens(
		request: ProviderRequestAdmissionContext,
		fallbackTokens: number,
		nonCompactableTokens: number,
	): number {
		const usageInfo = this.findUsage(request.sourceContext.messages);
		if (!usageInfo) return fallbackTokens;
		const sourceMessage = request.sourceContext.messages[usageInfo.index];
		const usageMessage = sourceMessage && messageSourceOf(sourceMessage);
		if (
			usageMessage?.role !== "assistant" ||
			usageMessage.provider !== request.model.provider ||
			usageMessage.model !== request.model.id
		) {
			return fallbackTokens;
		}

		const modelKey = modelIdentityKey(request.model.provider, request.model.id);
		if (this.usageEnvelopeAnchor?.message !== usageMessage || this.usageEnvelopeAnchor.modelKey !== modelKey) {
			this.usageEnvelopeAnchor = {
				message: usageMessage,
				modelKey,
				tokens:
					this.pendingSentEnvelope?.modelKey === modelKey ? this.pendingSentEnvelope.tokens : nonCompactableTokens,
			};
		}

		const envelopeDelta = nonCompactableTokens - this.usageEnvelopeAnchor.tokens;
		const measuredTokens = this.deps.compaction.measureLiveContextTokens() + envelopeDelta;
		// The materialized plan is authoritative when replay-safe transforms such as context GC
		// shrink history for this exact request. Provider usage corrects an inflated character
		// estimate, but must not reintroduce bytes the accepted plan has already projected away.
		return Math.max(nonCompactableTokens, Math.min(fallbackTokens, measuredTokens));
	}

	private recordSentEnvelope(model: Model<Api>, tokens: number): void {
		this.pendingSentEnvelope = { modelKey: modelIdentityKey(model.provider, model.id), tokens };
	}

	install(): void {
		if (this.installedPlanContext) return;
		const agent = this.deps.agent;
		this.previousTransformContext = agent.transformContext;
		this.previousPlanContext = agent.planContext;
		this.previousAdmission = agent.admitProviderRequest;
		this.previousResponseMode = agent.resolveResponseMode;
		this.previousShouldStopAfterTurn = agent.shouldStopAfterTurn;
		const previousTransformContext = this.previousTransformContext?.bind(agent);
		const previousPlanContext = this.previousPlanContext?.bind(agent);
		const previousAdmission = this.previousAdmission?.bind(agent);
		const previousResponseMode = this.previousResponseMode?.bind(agent);
		const reportingRevision = (opening: AgentMessage | undefined, record: OrdinaryWorkRecord | undefined) => {
			let text: string | undefined;
			assertOrdinaryDispatch(opening, record, () => {
				text = this.deps.ordinaryWork?.reportingRevision(record);
				return Boolean(text);
			});
			return text;
		};
		this.installedResponseMode = (context) => {
			const continuation = context.requestOpening;
			if (this.deps.ordinaryWork?.initiative?.answerOnly) return "answer_only";
			if (continuation?.role === "custom" && continuation.customType === ORDINARY_WORK_CONTINUATION_TYPE) {
				reportingRevision(continuation, this.deps.ordinaryWork?.enrollCurrentOwner());
				if (
					continuation.role === "custom" &&
					isPlainRecord(continuation.details) &&
					continuation.details.responseMode === "answer_only"
				)
					return "answer_only";
				return previousResponseMode?.(context) ?? "default";
			}
			return previousResponseMode?.(context);
		};
		const previousShouldStopAfterTurn = this.previousShouldStopAfterTurn?.bind(agent);

		const engine = this.deps.contextEngine;
		const sessionPlanContext: AgentContextPlanFn = async (request, signal) => {
			// A preview must not displace an in-flight request or publish a prefix change.
			let epoch = engine?.epoch;
			let frame: TurnFrame | undefined;
			const basePlan = previousPlanContext
				? await previousPlanContext(request, signal)
				: {
						messages: previousTransformContext
							? await previousTransformContext(request.messages, signal)
							: request.messages,
					};
			const sessionPlan = await this.deps.context.plan(
				basePlan.messages,
				request.sentPrefixCount,
				signal,
				request.wire,
				request.model && cacheLaneKey(request.model.api, request.model.provider, request.model.id),
				request.requestOpening,
			);
			const opening = request.requestOpening;
			const reservation =
				opening?.role === "custom" && opening.customType === ORDINARY_WORK_CONTINUATION_TYPE
					? this.deps.ordinaryWork?.enrollCurrentOwner()
					: undefined;
			const revision = reportingRevision(opening, reservation);
			let settled = false;
			const release = (kind: "discard" | "rejectProviderHistory") => {
				if (settled) return;
				settled = true;
				if (frame) engine?.rollbackTurn(frame);
				releaseContextPlan(sessionPlan, kind);
				releaseContextPlan(basePlan, kind);
			};
			const revisionCurrent = () =>
				!settled &&
				engine?.epoch === epoch &&
				(!revision || this.deps.ordinaryWork?.reportingRevision(reservation) === revision);
			const history = composeProviderHistory(basePlan, sessionPlan);
			const isCurrent = () =>
				revisionCurrent() && basePlan.isCurrent?.() !== false && sessionPlan.isCurrent?.() !== false;
			return {
				...sessionPlan,
				compressionPolicy: history.compressionPolicy,
				acceptProviderHistory: engine
					? (count) => {
							if (!frame || !engine.isCurrent(frame) || signal?.aborted) return release("rejectProviderHistory");
							history.acceptProviderHistory?.(count);
							engine.acceptTurn(frame, count);
							settled = true;
						}
					: history.acceptProviderHistory,
				rejectProviderHistory: () => release("rejectProviderHistory"),
				transientMessages: [...(basePlan.transientMessages ?? []), ...(sessionPlan.transientMessages ?? [])],
				transientSystemPrompt: composeRequestSystemPrompt(
					composeRequestSystemPrompt(basePlan.transientSystemPrompt, sessionPlan.transientSystemPrompt),
					revision,
				),
				isCurrent,
				isDispatchCurrent: () =>
					(!frame || engine?.isCurrent(frame) === true) &&
					revisionCurrent() &&
					isContextPlanDispatchCurrent(basePlan) &&
					isContextPlanDispatchCurrent(sessionPlan),
				prepareCommit: () => {
					if (!isCurrent()) return false;
					return basePlan.prepareCommit?.() !== false && sessionPlan.prepareCommit?.() !== false;
				},
				commit: () => {
					if (engine) {
						if (engine.epoch !== epoch) throw new Error("The planned prompt prefix changed before commit");
						frame = engine.commitRequest(request.model, sessionPlan.sentPrefixRewrite, signal);
						epoch = frame.baseEpoch;
					}
					basePlan.commit?.();
					sessionPlan.commit?.();
				},
				discard: () => release("discard"),
			};
		};
		this.installedPlanContext = projectParentInputs(
			(request, signal) => (this.planProjection?.(sessionPlanContext) ?? sessionPlanContext)(request, signal),
			this.deps.parentInputs,
			() => this.deps.getSubmissionEpoch(),
		);
		// Legacy previews have no durable prefix mark and always discard their plan.
		this.installedTransformContext = async (messages, signal) => {
			const plan = await this.installedPlanContext?.({ messages, attempt: 0, sentPrefixCount: 0 }, signal);
			if (!plan) return messages;
			try {
				return [...plan.messages, ...(plan.transientMessages ?? [])];
			} finally {
				releaseContextPlan(plan, "discard");
			}
		};
		this.installedAdmission = async (request, signal) => {
			const fallbackTokens = estimateProviderRequestTokens(request.context, request.model);
			const nonCompactableTokens = estimateProviderRequestTokens(request.nonCompactableContext, request.model);
			const requestTokens = this.estimateRequestTokens(request, fallbackTokens, nonCompactableTokens);
			const decision = await this.deps.compaction.admitProviderRequest({
				model: request.model,
				requestTokens,
				nonCompactableTokens,
				attempt: request.attempt,
			});
			if (decision.action === "replan") {
				return {
					action: "replan",
					context: { ...request.sourceContext, messages: agent.state.messages.slice() },
				};
			}
			const previous = (await previousAdmission?.(request, signal)) ?? { action: "send" as const };
			if (previous.action === "replan") return previous;
			const record = this.deps.ordinaryWork?.enrollCurrentOwner();
			reportingRevision(request.sourceContext.requestOpening, record);
			this.deps.ordinaryWork?.initiative?.admit(record, request.model);
			const report = request.sourceContext.committedToolReport;
			const goalMaxTokens = this.deps.admitGoalRequest(report?.signal, report?.receipt.toolCallId);
			// Every request carries an output cap: the session-wide per-response cap, narrowed further
			// by the goal's remaining budget when one applies. Validated narrowing (shared with the
			// planner's own final pass) instead of a hand-rolled min-merge, so a degenerate ceiling
			// fails loudly here at admission instead of silently passing through to fail deep inside
			// the planner.
			const outputCap = this.deps.maxOutputTokens();
			const maxTokens = narrowRequestMaxTokens(
				previous.maxTokens,
				goalMaxTokens === undefined ? outputCap : Math.min(goalMaxTokens, outputCap),
				request.model.maxTokens,
				goalMaxTokens === undefined || goalMaxTokens >= outputCap ? "output cap" : "goal execution budget",
			);
			this.recordSentEnvelope(request.model, nonCompactableTokens);
			return maxTokens === undefined ? previous : { action: "send", maxTokens };
		};
		this.installedShouldStopAfterTurn = async (signal) => {
			if (this.deps.shouldStopGoalExecutionAfterTurn()) return true;
			if (this.deps.shouldStopForRuntimeUpdate?.()) return true;
			return (await previousShouldStopAfterTurn?.(signal)) ?? false;
		};

		agent.planContext = this.installedPlanContext;
		agent.transformContext = this.installedTransformContext;
		agent.admitProviderRequest = this.installedAdmission;
		agent.resolveResponseMode = this.installedResponseMode;
		agent.shouldStopAfterTurn = this.installedShouldStopAfterTurn;
	}

	/**
	 * Projects the whole installed plan through a host's view of the conversation (the ICM turn projection). The
	 * projection is read per request, so a host that starts after `install()` takes effect on its next request.
	 */
	setPlanProjection(projection: ((base: AgentContextPlanFn) => AgentContextPlanFn) | undefined): void {
		this.planProjection = projection;
	}

	dispose(): void {
		const agent = this.deps.agent;
		if (agent.transformContext === this.installedTransformContext) {
			agent.transformContext = this.previousTransformContext;
		}
		if (agent.planContext === this.installedPlanContext) agent.planContext = this.previousPlanContext;
		if (agent.admitProviderRequest === this.installedAdmission) {
			agent.admitProviderRequest = this.previousAdmission;
		}
		if (agent.resolveResponseMode === this.installedResponseMode)
			agent.resolveResponseMode = this.previousResponseMode;
		if (agent.shouldStopAfterTurn === this.installedShouldStopAfterTurn) {
			agent.shouldStopAfterTurn = this.previousShouldStopAfterTurn;
		}
		this.deps.contextEngine?.rollbackTurn();
		this.planProjection = undefined;
		this.installedTransformContext = undefined;
		this.installedPlanContext = undefined;
		this.installedAdmission = undefined;
		this.installedResponseMode = undefined;
		this.installedShouldStopAfterTurn = undefined;
		this.pendingSentEnvelope = undefined;
		this.usageEnvelopeAnchor = undefined;
	}
}
