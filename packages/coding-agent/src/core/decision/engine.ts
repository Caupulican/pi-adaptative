import type { DecisionEngineCapabilities } from "../../kernel/decision/capabilities.ts";
import type { Consequence } from "../../kernel/decision/primitives.ts";
import type { DecisionProgram } from "../../kernel/decision/program.ts";
import type { DecisionEvaluation } from "./evaluation.ts";

/** Identity boundary carried with a semantic decision into the session's evaluation ledger. */
export type SemanticEvaluationScope =
	| { readonly kind: "session"; readonly id: string }
	| { readonly kind: "worker-task"; readonly id: string };

/** Execution ownership is independent of the task identity whose evidence is judged. */
export type SemanticEvaluationOccupancy = "foreground" | "background";

export interface DecisionOptions {
	/** Synchronous checkpoint immediately before each physical semantic request is dispatched. */
	readonly onRequestAdmitted?: (requestId: string) => void;
	/** Shared by serial extraction and admission requests; enforced before every transport attempt. */
	readonly budget?: RequestSpendBudget;
	readonly origin?: AccountingOrigin;
	readonly signal?: AbortSignal;
	readonly consequence?: Consequence;
	readonly timeoutMs?: number;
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

import type { AccountingOrigin, RequestSpendBudget } from "../../kernel/cost-contracts.ts";
