import { isRequestSpendRefusal } from "../../kernel/cost-contracts.ts";
import { supportsProgram } from "../../kernel/decision/capabilities.ts";
import type { DecisionOptions, SemanticDecisionEngine } from "../../kernel/decision/engine.ts";
import type { DecisionEvaluation } from "../../kernel/decision/evaluation.ts";
import type { Consequence } from "../../kernel/decision/primitives.ts";
import type { DecisionProgram } from "../../kernel/decision/program.ts";
import type { SystemOneReceipt } from "../review/system-one-review-port.ts";
import { semanticFailureReceipts } from "../review/system-one-review-port.ts";
import { DecisionActionPolicy, type DecisionPolicyDisposition } from "./action-policy.ts";
import { type DecisionEnginePolicy, DefaultDecisionEnginePolicy } from "./policy.ts";

export class DecisionEngineRouter {
	private readonly engines: readonly SemanticDecisionEngine[];
	private readonly policy: DecisionEnginePolicy;
	private readonly actionPolicy: DecisionActionPolicy;

	constructor(
		engines: readonly SemanticDecisionEngine[],
		policy: DecisionEnginePolicy = new DefaultDecisionEnginePolicy(),
		actionPolicy: DecisionActionPolicy = new DecisionActionPolicy(),
	) {
		this.engines = engines;
		this.policy = policy;
		this.actionPolicy = actionPolicy;
	}

	getEngines(): readonly SemanticDecisionEngine[] {
		return this.engines;
	}

	select(program: DecisionProgram, consequence: Consequence = "medium"): SemanticDecisionEngine | undefined {
		return this.rankedCandidates(program, consequence)[0];
	}

	private rankedCandidates(program: DecisionProgram, consequence: Consequence): SemanticDecisionEngine[] {
		return this.engines
			.filter(
				(engine) => supportsProgram(engine.capabilities(), program) && this.policy.allowed(engine, consequence),
			)
			.sort((a, b) => this.policy.score(b, consequence) - this.policy.score(a, consequence));
	}

	async evaluateOrFallback(
		program: DecisionProgram,
		state: unknown,
		options?: DecisionOptions,
		observeDiscarded?: (response: { receipts: readonly SystemOneReceipt[] }) => void,
	): Promise<DecisionEvaluation> {
		const consequence = options?.consequence ?? "medium";
		const candidates = this.rankedCandidates(program, consequence);

		if (candidates.length === 0) {
			throw new Error(
				`No decision engine available that supports program ${program.id} under consequence ${consequence}`,
			);
		}

		let lastError: unknown;
		let lastEvaluation: DecisionEvaluation | undefined;
		const fallbackChain: string[] = [];

		const requiredDecisionIds = program.decisions.map((decision) => decision.id);
		const audited = (
			evaluation: DecisionEvaluation,
			engineId: string,
			policyDisposition: DecisionPolicyDisposition | "fallback_exhausted",
		): DecisionEvaluation => ({
			...evaluation,
			audit: {
				...evaluation.audit,
				engineId,
				model: evaluation.engine.model,
				programId: program.id,
				programVersion: program.version,
				confidenceProvenance: evaluation.engine.confidence_provenance,
				consequence,
				fallbackChain,
				policyDisposition,
			},
		});

		for (const engine of candidates) {
			fallbackChain.push(engine.id);
			try {
				const evaluation = await engine.evaluate(program, state, options);
				lastEvaluation = evaluation;

				const policyResult = this.actionPolicy.evaluate(evaluation, { consequence, requiredDecisionIds });

				if (policyResult.disposition === "accept" || policyResult.disposition === "gather_more") {
					return audited(evaluation, engine.id, policyResult.disposition);
				}

				if (evaluation.audit?.receipts?.length) observeDiscarded?.({ receipts: evaluation.audit.receipts });
				// "try_next_engine" means this engine missed (an unsupported result or a disallowed provenance).
				// An answer below a cut comes back as "gather_more" above: uncertainty is returned to the
				// caller, never re-asked of a less calibrated engine as if this one had not answered.
			} catch (err) {
				if (isRequestSpendRefusal(err) || options?.signal?.aborted) throw err;
				const receipts = semanticFailureReceipts(err);
				if (receipts.length) observeDiscarded?.({ receipts });
				lastError = err;
				// Cascade to next engine in fallback chain
			}
		}

		if (lastEvaluation) return audited(lastEvaluation, lastEvaluation.engine.id, "fallback_exhausted");
		throw lastError ?? new Error(`All decision engines failed for program ${program.id}`);
	}
}
