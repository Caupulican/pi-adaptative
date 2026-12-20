/** Layer 2A ContextEngine barrel exports for prefix custody epochs, turn frames, and deferral. */

export {
	type PrefixEpoch,
	type PrefixMutation,
	type PrefixMutationKind,
	type PromptPrefix,
	samePrefixEpoch,
	type TurnFrame,
} from "./contracts.ts";
export { ContextEngine, type ContextEngineOptions, laneFingerprintForModel } from "./engine.ts";
export {
	PrefixCustodyGate,
	type PrefixMutationDecision,
	type PrefixMutationRejectionCode,
} from "./prefix-custody-gate.ts";
