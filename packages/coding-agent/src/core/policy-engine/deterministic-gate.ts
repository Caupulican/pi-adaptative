/** Layer 2B deterministic policy gate enforcing non-bypassable hard stops and live cowork completion blocks. */

import type { CoworkBlockRecord } from "../../kernel/cowork-contracts.ts";
import type {
	AdvisoryVerdict,
	CoworkCompletionGateOptions,
	DeterministicPolicyRule,
	DeterministicVerdict,
	PolicyDecision,
	PolicyRequest,
} from "./contracts.ts";

export interface CompletionHold {
	readonly reason: string;
	readonly ruleId: string;
	/** Present only when a fresh file rejection can be addressed by this submission. */
	readonly notice?: string;
}

function blockedReason(blocks: readonly CoworkBlockRecord[]): string {
	return `Completion blocked by live cowork review: ${blocks.map((b) => `${b.file} (${b.reason})`).join(", ")}`;
}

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
	private readonly notified = new WeakMap<object, Set<string>>();

	constructor(options: DeterministicPolicyGateOptions = {}) {
		this.rules = options.rules ? [...options.rules] : [];
		this.coworkGate = options.coworkGate;
	}

	evaluate(request: PolicyRequest): DeterministicVerdict {
		if (request.action === "completion" && this.coworkGate) {
			try {
				const state = this.coworkGate.coworkState;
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
						reason: blockedReason(blocks),
						correction: "Resolve or get owner clearance on the blocked cowork file diffs before completing.",
						blockedRecords: blocks,
					};
				}
			} catch {
				return {
					lane: "deterministic",
					decision: "deny",
					ruleId: "cowork.unavailable",
					reason: "Completion blocked because Pi could not verify the saved cowork review. Check /cowork status.",
				};
			}
		}
		for (const rule of this.rules) {
			const verdict = rule.evaluate(request);
			if (verdict?.decision === "deny") return verdict;
		}
		return { lane: "deterministic", decision: "allow" };
	}

	/** Inspect freely during review. Only a dispatch boundary supplies the submission that will receive a correction. */
	checkCompletion(request: Omit<PolicyRequest, "action">, submission?: object): CompletionHold | undefined {
		const verdict = this.evaluate({ ...request, action: "completion" });
		if (verdict.decision === "allow") return;
		if (!submission || !verdict.blockedRecords?.length) return verdict;
		const seen = this.notified.get(submission) ?? new Set<string>();
		this.notified.set(submission, seen);
		const fresh = verdict.blockedRecords.filter((block) => {
			// Establishing a previously unreadable diff baseline does not constitute a new owner verdict.
			const key = JSON.stringify([request.subject, block.repoRoot, block.file, block.at, block.reason]);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
		return fresh.length ? { ...verdict, notice: `${blockedReason(fresh)}. ${verdict.correction ?? ""}` } : verdict;
	}

	combine(deterministic: DeterministicVerdict, advisory?: AdvisoryVerdict): PolicyDecision {
		return { allowed: deterministic.decision === "allow", deterministic, ...(advisory ? { advisory } : {}) };
	}

	check(request: PolicyRequest, advisory?: AdvisoryVerdict): PolicyDecision {
		return this.combine(this.evaluate(request), advisory);
	}
}
