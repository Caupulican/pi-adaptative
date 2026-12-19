/** The session model as a judge for knowledge and routine intake: one isolated, bounded and accounted structured submission. */
import { randomUUID } from "node:crypto";
import type { Api, Model } from "@caupulican/pi-ai";
import { canonicalDigest } from "../../kernel/canonical.ts";
import {
	countsAgainstDollars,
	RequestSpendBudget,
	RequestSpendRefusal,
	type SpendBilling,
} from "../../kernel/cost-contracts.ts";
import type { DecisionOptions, SemanticDecisionEngine } from "../../kernel/decision/engine.ts";
import { DecisionEngineProtocolError } from "../../kernel/decision/protocol-error.ts";
import type { MaintenanceUsageRoute } from "../../kernel/decision/receipt-contract.ts";
import type { IsolatedCompletionOptions, IsolatedCompletionResult } from "../../kernel/isolated-completion.ts";
import {
	getL2aPolicyRuntimePort,
	type LlmCompletionRunner,
	type StructuredJudgmentRequest,
} from "../../kernel/l2a-policy-ports.ts";
import type { AutoLearnSettings } from "../../kernel/settings-contracts.ts";
import type { SessionSemanticUsageDeliveryContract as SessionSemanticUsageDelivery } from "../../kernel/usage-delivery-contracts.ts";
import { runBoundedSubmissionCompletion } from "./bounded-submission-completion.ts";
import { KNOWLEDGE_COLLECTION_OPERATION_PREFIX, knowledgeSpending } from "./knowledge-collector.ts";

export const KNOWLEDGE_JUDGMENT_TOOL_NAME = "submit_judgment";
const MAX_STATE_TOKENS = 32_000;
const MAX_JUDGMENT_OUTPUT_TOKENS = 4_096;

export interface SessionJudgmentHost {
	usageOwner(): SessionSemanticUsageDelivery;
	runIsolatedCompletion(options: IsolatedCompletionOptions): Promise<IsolatedCompletionResult>;
}

interface KnowledgeJudgmentRunnerDeps {
	readonly model: Model<Api>;
	readonly usageOwner: SessionSemanticUsageDelivery;
	/** The maintenance route every judgment is accounted to and the isolated lane it runs in. */
	readonly route: Extract<MaintenanceUsageRoute, "knowledge_collection" | "routine_intake">;
	readonly host: SessionJudgmentHost;
}

/**
 * Every judgment spends from the caller's request budget under the caller's accounting origin, through the
 * same bounded-completion owner as extraction. A call without both is refused before any request.
 */
class KnowledgeJudgmentRunner implements LlmCompletionRunner {
	readonly requestBudget = true;
	readonly requestLifecycle = true;
	readonly maxStateTokens: number;
	private readonly deps: KnowledgeJudgmentRunnerDeps;

	constructor(deps: KnowledgeJudgmentRunnerDeps) {
		this.deps = deps;
		this.maxStateTokens = Math.min(MAX_STATE_TOKENS, Math.floor(deps.model.contextWindow / 2));
	}

	async judge(
		request: StructuredJudgmentRequest,
		options?: Pick<DecisionOptions, "budget" | "origin" | "onRequestAdmitted" | "signal">,
	): Promise<unknown> {
		const budget = options?.budget;
		const origin = options?.origin;
		if (!budget || !origin)
			throw new RequestSpendRefusal("A session-model judgment requires a bounded spending allowance.");
		options.signal?.throwIfAborted();
		const { model } = this.deps;
		const unsubscribe = options.onRequestAdmitted ? budget.subscribeAdmission(options.onRequestAdmitted) : undefined;
		try {
			const outcome = await runBoundedSubmissionCompletion({
				systemPrompt: request.systemPrompt,
				// The program is identical for every judgment of its kind; the boundary declares the prefix through it stable.
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: request.program, cacheBoundary: true },
							{ type: "text", text: request.state },
						],
						timestamp: Date.now(),
					},
				],
				model,
				maxTokens: Math.min(model.maxTokens, MAX_JUDGMENT_OUTPUT_TOKENS),
				maxTurns: 1,
				signal: options.signal,
				lane: this.deps.route,
				budget,
				origin,
				usageOwner: this.deps.usageOwner,
				stoppedLabel: "Session-model judgment",
				settlement: "received",
				runIsolatedCompletion: (options) => this.deps.host.runIsolatedCompletion(options),
				// The offered tool is stable across programs for prefix reuse.
				submission: {
					name: KNOWLEDGE_JUDGMENT_TOOL_NAME,
					label: "Submit judgment",
					description: "Submit one answer for every decision of the program. This ends the judgment.",
					parameters: getL2aPolicyRuntimePort().structuredJudgmentSubmissionSchema,
					onlyCallReason: "Submit the judgment as the only tool call in its message.",
					repeatError: () => new DecisionEngineProtocolError("The judgment was already submitted."),
					accept: (params) => ({ submission: params, text: "Judgment received." }),
				},
			});
			if (outcome.status === "submitted") return outcome.submission;
			throw new DecisionEngineProtocolError("The session-model judgment ended without a submission.");
		} finally {
			unsubscribe?.();
		}
	}
}

export interface SessionJudgment extends Pick<KnowledgeJudgmentRunnerDeps, "host" | "route" | "usageOwner"> {
	readonly key: string;
	readonly engine: SemanticDecisionEngine;
}

/** Admission fences on engine identity. Each host keeps only its current model, route and accounting owner. */
export function sessionJudgment(
	host: SessionJudgmentHost,
	model: Model<Api>,
	route: SessionJudgment["route"],
	current: SessionJudgment | undefined,
): SessionJudgment {
	const usageOwner = host.usageOwner();
	const key = canonicalDigest(model);
	if (current?.key === key && current.usageOwner === usageOwner && current.route === route && current.host === host)
		return current;
	const runner = new KnowledgeJudgmentRunner({ model, usageOwner, route, host });
	return {
		key,
		host,
		route,
		usageOwner,
		engine: getL2aPolicyRuntimePort().createStructuredLlmDecisionEngine(`${model.provider}/${model.id}`, runner),
	};
}

export interface SessionKnowledgeJudgeDeps extends SessionJudgmentHost {
	/** The collection model (`autoLearn.model`), resolved exactly as extraction resolves it. */
	model(): Model<Api> | undefined;
	autoLearn(): Required<AutoLearnSettings>;
	/** The session's dollar ceiling on spend whose model is `model` (`KnowledgeCollectionRuntime.maxEstimatedUsd`). */
	maxEstimatedUsd(model: Model<Api> | undefined): number | undefined;
	/** The model registry's billing: the knowledge dollar limits then count metered spend only (`knowledgeSpending`). */
	readonly billing?: SpendBilling;
}

export class SessionKnowledgeJudge {
	private readonly deps: SessionKnowledgeJudgeDeps;
	private current: SessionJudgment | undefined;

	constructor(deps: SessionKnowledgeJudgeDeps) {
		this.deps = deps;
	}

	engine(): SemanticDecisionEngine | undefined {
		const model = this.deps.model();
		if (!model) return undefined;
		this.current = sessionJudgment(this.deps, model, "knowledge_collection", this.current);
		return this.current.engine;
	}

	/** One explicit change spends under the same per-change and per-session limits as automatic collection. */
	explicitRequest(engine: SemanticDecisionEngine | undefined): Pick<DecisionOptions, "budget" | "origin"> | undefined {
		const current = this.current;
		if (!engine || engine !== current?.engine) return undefined;
		const settings = this.deps.autoLearn();
		const operationId = `${KNOWLEDGE_COLLECTION_OPERATION_PREFIX}explicit:${randomUUID()}`;
		const billing = this.deps.billing;
		const spending = knowledgeSpending(current.usageOwner, operationId, billing);
		if (spending.unresolved)
			throw new RequestSpendRefusal("Knowledge spending for this session is not settled yet; retry later.");
		// The limits hold metered spend; the budget charges nothing else, so its ceiling is the one on metered spend.
		const remaining = Math.min(
			settings.knowledgeMaxUsd,
			settings.knowledgeSessionMaxUsd - spending.totalUsd,
			this.deps.maxEstimatedUsd(undefined) ?? Number.POSITIVE_INFINITY,
		);
		// A judgment on a subscription model is held by its plan's usage windows, never by these dollars.
		if (!(remaining > 0) && countsAgainstDollars(this.deps.model(), billing))
			throw new RequestSpendRefusal("The knowledge spending allowance for this session is exhausted.");
		return {
			budget: new RequestSpendBudget(remaining > 0 ? remaining : 0, undefined, billing),
			origin: { ...current.usageOwner.captureOrigin(), operationId },
		};
	}
}
