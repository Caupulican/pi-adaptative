/**
 * Layer 2B deterministic policy gate.
 * Enforces non-bypassable hard stops, including live cowork review blocks on completion.
 */

import type { CoworkBlockRecord } from "../../kernel/cowork-contracts.ts";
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
	readonly coworkGate?: CoworkCompletionGateOptions;
}

function formatCoworkBlockReason(blocks: readonly CoworkBlockRecord[]): string {
	const files = blocks.map((block) => `${block.file} (${block.reason})`).join(", ");
	return `Completion blocked by live cowork review: ${files}`;
}

/**
 * Evaluates deterministic hard-stop rules and live cowork completion blocks.
 * Advisory scores or warnings can never override a deterministic denial.
 */
export class DeterministicPolicyGate {
	private readonly rules: readonly DeterministicPolicyRule[];
	private readonly coworkGate: CoworkCompletionGateOptions | undefined;

	constructor(options: DeterministicPolicyGateOptions = {}) {
		this.rules = options.rules ? [...options.rules] : [];
		this.coworkGate = options.coworkGate;
	}

	evaluate(request: PolicyRequest): DeterministicVerdict {
		if (request.action === "completion" && this.coworkGate) {
			const repoRoot = request.repoRoot ?? request.cwd;
			if (repoRoot) {
				const blocks = this.coworkGate.coworkState.isCompletionBlocked(
					repoRoot,
					this.coworkGate.getCurrentDiffHash,
				);
				if (blocks.length > 0) {
					return {
						lane: "deterministic",
						decision: "deny",
						ruleId: "cowork.completion_blocked",
						reason: formatCoworkBlockReason(blocks),
						correction: "Resolve or get owner clearance on the blocked cowork file diffs before completing.",
						blockedRecords: blocks,
					};
				}
			}
		}

		for (const rule of this.rules) {
			const verdict = rule.evaluate(request);
			if (verdict?.decision === "deny") return verdict;
		}

		return { lane: "deterministic", decision: "allow" };
	}

	/** Combine deterministic and advisory lanes; `allowed` is strictly determined by the deterministic lane. */
	combine(deterministic: DeterministicVerdict, advisory?: AdvisoryVerdict): PolicyDecision {
		return {
			allowed: deterministic.decision === "allow",
			deterministic,
			...(advisory ? { advisory } : {}),
		};
	}

	check(request: PolicyRequest, advisory?: AdvisoryVerdict): PolicyDecision {
		return this.combine(this.evaluate(request), advisory);
	}
}
