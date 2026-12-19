/** Layer 2B PolicyEngine barrel exports separating deterministic gates from advisory judgments. */

export {
	type AdvisoryEvaluationOutput,
	type AdvisoryEvaluator,
	AdvisoryPolicyEngine,
	type AdvisoryPolicyEngineOptions,
	DEFAULT_ADVISORY_TIMEOUT_MS,
} from "./advisory-engine.ts";
export type {
	AdvisoryVerdict,
	CoworkCompletionGateOptions,
	CoworkCompletionGatePort,
	DeterministicPolicyRule,
	DeterministicVerdict,
	PolicyActionKind,
	PolicyDecision,
	PolicyRequest,
} from "./contracts.ts";
export { DeterministicPolicyGate, type DeterministicPolicyGateOptions } from "./deterministic-gate.ts";
