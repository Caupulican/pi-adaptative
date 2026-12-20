/** Layer 2B deterministic policy gate enforcing non-bypassable hard stops and live cowork completion blocks. */

import type {
	AdvisoryVerdict,
	CoworkCompletionGateOptions,
	DeterministicPolicyRule,
	DeterministicVerdict,
	PolicyDecision,
	PolicyRequest,
} from "./contracts.ts";

export interface DeterministicPolicyGateOptions {
	readonly rules?: readonly DeterministicPolicyRule[];
	readonly coworkGate?: CoworkCompletionGateOptions & {
		readonly isHeld?: () => boolean;
		readonly getHoldReason?: () => string | undefined;
	};
}

/** Evaluates deterministic hard-stop rules and live cowork completion blocks. */
export class DeterministicPolicyGate {
	private readonly rules: readonly DeterministicPolicyRule[];
	private readonly coworkGate: DeterministicPolicyGateOptions["coworkGate"];

	constructor(options: DeterministicPolicyGateOptions = {}) {
		this.rules = options.rules ? [...options.rules] : [];
		this.coworkGate = options.coworkGate;
	}

	evaluate(request: PolicyRequest): DeterministicVerdict {
		if (request.action === "completion" && this.coworkGate) {
			const state = this.coworkGate.coworkState as {
				isHeld?: () => boolean;
				getHoldReason?: () => string | undefined;
			};
			if (this.coworkGate.isHeld?.() ?? state.isHeld?.() ?? false) {
				const holdReason = this.coworkGate.getHoldReason?.() ?? state.getHoldReason?.();
				return {
					lane: "deterministic",
					decision: "deny",
					ruleId: "cowork.paused",
					reason: `Completion blocked: live cowork review is paused${holdReason ? ` (${holdReason})` : ""}.`,
					correction: "Wait for owner to resume cowork review before completing.",
				};
			}
			const blocks = this.coworkGate.coworkState.isCompletionBlocked(
				request.repoRoot ?? request.cwd ?? "",
				this.coworkGate.getCurrentDiffHash,
			);
			if (blocks.length > 0) {
				return {
					lane: "deterministic",
					decision: "deny",
					ruleId: "cowork.completion_blocked",
					reason: `Completion blocked by live cowork review: ${blocks.map((b) => `${b.file} (${b.reason})`).join(", ")}`,
					correction: "Resolve or get owner clearance on the blocked cowork file diffs before completing.",
					blockedRecords: blocks,
				};
			}
		}
		for (const rule of this.rules) {
			const verdict = rule.evaluate(request);
			if (verdict?.decision === "deny") return verdict;
		}
		return { lane: "deterministic", decision: "allow" };
	}

	combine(deterministic: DeterministicVerdict, advisory?: AdvisoryVerdict): PolicyDecision {
		return { allowed: deterministic.decision === "allow", deterministic, ...(advisory ? { advisory } : {}) };
	}

	check(request: PolicyRequest, advisory?: AdvisoryVerdict): PolicyDecision {
		return this.combine(this.evaluate(request), advisory);
	}
}
