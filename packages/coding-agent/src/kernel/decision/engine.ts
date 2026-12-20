import type { DecisionEngineCapabilities } from "./capabilities.ts";
import type { DecisionEvaluation } from "./evaluation.ts";
import type { Consequence } from "./primitives.ts";
import type { DecisionProgram } from "./program.ts";

/** Identity boundary carried with a semantic decision into the session's evaluation ledger. */
export type SemanticEvaluationScope =
	| { readonly kind: "session"; readonly id: string }
	| { readonly kind: "worker-task"; readonly id: string };

/** Execution ownership is independent of the task identity whose evidence is judged. */
export type SemanticEvaluationOccupancy = "foreground" | "background";

/** Request deadline tier: advisory calls use the shorter timeout budget. */
export type SystemOneRequestTier = "advisory" | "gating";

export interface DecisionOptions {
	/** Synchronous checkpoint immediately before each physical semantic request is dispatched. */
	readonly onRequestAdmitted?: (requestId: string) => void;
	/** Shared by serial extraction and admission requests; enforced before every transport attempt. */
	readonly budget?: RequestSpendBudget;
	readonly origin?: AccountingOrigin;
	readonly signal?: AbortSignal;
	readonly consequence?: Consequence;
	readonly timeoutMs?: number;
	readonly tier?: SystemOneRequestTier;
	readonly evaluationScope?: SemanticEvaluationScope;
	/** Omitted evaluations retain foreground ownership; advisory background work opts out explicitly. */
	readonly occupancy?: SemanticEvaluationOccupancy;
	/** Consumer deterministically handles the middle band (e.g., retention advisory), so do not emit doubt rows for it. */
	readonly selfSettledMiddleBand?: boolean;
}

export interface SemanticDecisionEngine {
	readonly id: string;
	readonly model: string;
	capabilities(): DecisionEngineCapabilities;
	evaluate(program: DecisionProgram, state: unknown, options?: DecisionOptions): Promise<DecisionEvaluation>;
}

import type { AccountingOrigin, RequestSpendBudget } from "../cost-contracts.ts";
