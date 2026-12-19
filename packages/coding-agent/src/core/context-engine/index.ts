/** Layer 2A ContextEngine barrel exports for prefix custody epochs, turn frames, and deferral. */

export {
	type DeferredColdMutation,
	type PrefixEpoch,
	type PrefixMutation,
	type PrefixMutationKind,
	type PromptPrefix,
	prefixEpochKey,
	samePrefixEpoch,
	type TurnContributor,
	type TurnFrame,
	type TurnFramePhase,
} from "./contracts.ts";
export { ContextEngine, type ContextEngineOptions } from "./engine.ts";
export {
	PrefixCustodyGate,
	type PrefixMutationDecision,
	type PrefixMutationRejectionCode,
} from "./prefix-custody-gate.ts";
