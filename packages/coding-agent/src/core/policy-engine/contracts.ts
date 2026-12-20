/**
 * Layer 2B two-lane policy engine contracts.
 * Separates deterministic hard-stop authority from bounded, non-blocking advisory judgments.
 */

import type { CoworkBlockRecord, CoworkReviewStatePort } from "../../kernel/cowork-contracts.ts";

export type PolicyActionKind = "tool_call" | "completion" | "mutation" | "process_exec" | "network";

export interface PolicyRequest {
	readonly action: PolicyActionKind;
	readonly subject: string;
	readonly cwd?: string;
	readonly repoRoot?: string;
	readonly args?: unknown;
	readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Deterministic verdict: hard-stop authority that advisory scores can never bypass. */
export type DeterministicVerdict =
	| {
			readonly lane: "deterministic";
			readonly decision: "allow";
			readonly ruleId?: string;
	  }
	| {
			readonly lane: "deterministic";
			readonly decision: "deny";
			readonly ruleId: string;
			readonly reason: string;
			readonly correction?: string;
			readonly blockedRecords?: readonly CoworkBlockRecord[];
	  };

/** Advisory verdict: optional bounded judgment with zero hard-stop authority. */
export interface AdvisoryVerdict {
	readonly lane: "advisory";
	readonly status: "ok" | "deferred" | "failed_open";
	readonly score?: number;
	readonly confidence?: number;
	readonly summary?: string;
	readonly warning?: string;
	readonly source?: string;
}

/** Combined outcome of the two-lane boundary; `allowed` is strictly governed by `deterministic`. */
export interface PolicyDecision {
	readonly allowed: boolean;
	readonly deterministic: DeterministicVerdict;
	readonly advisory?: AdvisoryVerdict;
}

/** Narrow port matching `CoworkReviewStatePort.isCompletionBlocked()` from `kernel/cowork-contracts.ts`. */
export type CoworkCompletionGatePort = Pick<CoworkReviewStatePort, "isCompletionBlocked"> &
	Partial<Pick<CoworkReviewStatePort, "isHeld" | "getHoldReason">>;

export interface CoworkCompletionGateOptions {
	readonly coworkState: CoworkCompletionGatePort;
	readonly getCurrentDiffHash: (repoRoot: string, file: string) => string | undefined;
}

export interface DeterministicPolicyRule {
	readonly id: string;
	evaluate(request: PolicyRequest): DeterministicVerdict | undefined;
}
