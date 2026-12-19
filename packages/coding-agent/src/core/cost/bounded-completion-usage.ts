import type { Api, Model, ProviderResponseObserver, ProviderResponseTicket } from "@caupulican/pi-ai";
import { resolveModelCost } from "@caupulican/pi-ai/usage";
import { affordableOutputTokenLimit } from "../../kernel/cost-guard.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { AgentLoopConfig, RequestPreflightContext } from "../../kernel/loop-config.ts";
import { estimateProviderRequestTokens } from "../../kernel/provider-request-estimator.ts";
import type { MaintenanceUsageRoute } from "../review/system-one-review-port.ts";
import { CompletionResponseUsage } from "./completion-response-usage.ts";
import { RequestSpendBudget, RequestSpendRefusal } from "./request-spend-budget.ts";
import type { SessionSemanticUsageDelivery } from "./semantic-usage-delivery.ts";

/** One isolated completion's projected spending limit and original-session response receipts. */
export class BoundedCompletionUsage implements ProviderResponseObserver {
	private readonly responses: CompletionResponseUsage;
	private readonly spending: RequestSpendBudget;
	private admittedModel: { provider: string; model: string } | undefined;

	constructor(
		owner: SessionSemanticUsageDelivery,
		route: MaintenanceUsageRoute,
		budget: number | RequestSpendBudget,
		maxResponses: number,
		origin = owner.captureOrigin(),
	) {
		this.spending = typeof budget === "number" ? new RequestSpendBudget(budget) : budget;
		this.responses = new CompletionResponseUsage(owner, route, maxResponses, origin, this.spending);
	}

	/** Replanning is read-only here: only dispatched requests consume the allowance. */
	preflight(request: RequestPreflightContext): { maxTokens: number } {
		this.responses.assertAvailable();
		// Spend that is not metered has no dollars to fit into: its plan's usage windows hold it.
		const remainingUsd = this.spending.remainingUsdFor(request.model);
		// Only a model a dollar bound holds must declare its price: a subscription model without one runs on its windows.
		if (request.model.costDefaulted && remainingUsd !== undefined)
			throw new RequestSpendRefusal("The selected model has no declared price for a bounded completion.");
		const inputTokens = estimateProviderRequestTokens(request.context, request.model);
		const maxOutputTokens = Math.min(request.maxTokens ?? request.model.maxTokens, request.model.maxTokens);
		const maxTokens =
			remainingUsd === undefined
				? maxOutputTokens
				: affordableOutputTokenLimit({
						inputTokens,
						maxOutputTokens,
						cost: resolveModelCost(request.model, inputTokens),
						remainingUsd,
					});
		if (maxTokens < 1) {
			harnessLog.warn("cost", "a bounded completion was refused: the budget cannot cover the next request", () => ({
				provider: request.model.provider,
				model: request.model.id,
				inputTokens,
				remainingUsd,
			}));
			throw new RequestSpendRefusal("Completion's remaining budget cannot cover the next projected request.");
		}
		this.admittedModel = { provider: request.model.provider, model: request.model.id };
		return { maxTokens };
	}

	/** Each physical request owns its identity and reserved receipt slot until real settlement. */
	begin(model: Model<Api>, signal?: AbortSignal): ProviderResponseTicket {
		if (
			(model.costDefaulted && this.spending.remainingUsdFor(model) !== undefined) ||
			model.provider !== this.admittedModel?.provider ||
			model.id !== this.admittedModel.model
		)
			throw new RequestSpendRefusal("The dispatched model has no matching price admission.");
		return this.responses.begin(model, signal);
	}

	assertHealthy(): void {
		this.responses.assertHealthy();
	}

	assertDispatchHealthy(): void {
		this.responses.assertNoFailure();
	}

	/** Recheck freshness on preflight and dispatch. An outstanding response can still settle after release. */
	requestHooks(
		assertCurrent?: () => void,
	): Required<Pick<AgentLoopConfig, "requestPreflight" | "requestGuard" | "providerResponseObserver">> {
		return {
			requestPreflight: (request) => {
				assertCurrent?.();
				return this.preflight(request);
			},
			requestGuard: () => {
				assertCurrent?.();
				this.assertDispatchHealthy();
			},
			providerResponseObserver: this,
		};
	}

	release(): void {
		this.responses.release();
	}
}
