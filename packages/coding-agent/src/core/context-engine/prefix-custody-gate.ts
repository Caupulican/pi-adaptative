/** Single authoritative gate validating whether a PrefixMutation is legal on the current PrefixEpoch. */

import type { PrefixEpoch, PrefixMutation, PromptPrefix } from "./contracts.ts";

export type PrefixMutationRejectionCode =
	| "stale_epoch"
	| "lane_mismatch"
	| "unpriced_gc_pack"
	| "gc_pack_declined"
	| "implicit_compact"
	| "warm_skill_swap"
	| "invalid_append";

export type PrefixMutationDecision =
	| {
			readonly allowed: true;
			readonly advancesEpoch: boolean;
			readonly nextEpoch: PrefixEpoch;
			readonly reason: string;
	  }
	| {
			readonly allowed: false;
			readonly code: PrefixMutationRejectionCode;
			readonly deferToColdMoment: boolean;
			readonly reason: string;
	  };

function advance(current: PrefixEpoch, laneFingerprint = current.laneFingerprint): PrefixEpoch {
	return { epoch: current.epoch + 1, laneFingerprint };
}

function reject(code: PrefixMutationRejectionCode, reason: string, deferToColdMoment = false): PrefixMutationDecision {
	return { allowed: false, code, deferToColdMoment, reason };
}

/** Validates and applies prefix mutations while keeping already-sent bytes immutable unless sanctioned. */
export class PrefixCustodyGate {
	validate(current: PromptPrefix, mutation: PrefixMutation): PrefixMutationDecision {
		if (mutation.expectedEpoch.laneFingerprint !== current.epoch.laneFingerprint) {
			return reject(
				"lane_mismatch",
				`mutation lane ${mutation.expectedEpoch.laneFingerprint} does not match current lane ${current.epoch.laneFingerprint}`,
			);
		}
		if (mutation.expectedEpoch.epoch !== current.epoch.epoch) {
			return reject(
				"stale_epoch",
				`mutation epoch ${mutation.expectedEpoch.epoch} is stale for current epoch ${current.epoch.epoch}`,
			);
		}
		switch (mutation.kind) {
			case "append":
				if (!Number.isSafeInteger(mutation.addedMessages) || mutation.addedMessages < 0) {
					return reject("invalid_append", `append addedMessages must be a non-negative safe integer`);
				}
				return {
					allowed: true,
					advancesEpoch: false,
					nextEpoch: current.epoch,
					reason: mutation.reason ?? "byte-append preserves sent prefix",
				};
			case "gc_pack": {
				if (!mutation.priced) {
					return reject("unpriced_gc_pack", "gc_pack must be priced before rewriting the sent prefix");
				}
				if (!mutation.admitted) {
					return reject("gc_pack_declined", `gc_pack declined: ${mutation.reason}`);
				}
				const rewritesSent = mutation.earliestIndex < current.sentPrefixCount;
				return {
					allowed: true,
					advancesEpoch: rewritesSent,
					nextEpoch: rewritesSent ? advance(current.epoch) : current.epoch,
					reason: mutation.reason,
				};
			}
			case "compact":
				if (!mutation.explicit) {
					return reject("implicit_compact", "compaction requires explicit authorization");
				}
				return {
					allowed: true,
					advancesEpoch: true,
					nextEpoch: advance(current.epoch),
					reason: mutation.reason,
				};
			case "cold_skill_swap":
				if (!mutation.atColdBoundary && current.warm) {
					return reject(
						"warm_skill_swap",
						`skill swap rewriting sent prefix deferred to cold moment: ${mutation.reason}`,
						true,
					);
				}
				return {
					allowed: true,
					advancesEpoch: true,
					nextEpoch: advance(current.epoch),
					reason: mutation.reason,
				};
			case "lane_reset":
				return {
					allowed: true,
					advancesEpoch: true,
					nextEpoch: advance(current.epoch, mutation.nextLaneFingerprint),
					reason: mutation.reason,
				};
		}
	}

	apply(
		current: PromptPrefix,
		mutation: PrefixMutation,
	): { readonly decision: PrefixMutationDecision; readonly prefix: PromptPrefix } {
		const decision = this.validate(current, mutation);
		if (!decision.allowed) return { decision, prefix: current };
		if (mutation.kind === "append") {
			return { decision, prefix: { ...current, sentPrefixCount: current.sentPrefixCount + mutation.addedMessages } };
		}
		const epoch = decision.nextEpoch;
		const reset = mutation.kind === "compact" || mutation.kind === "lane_reset";
		return { decision, prefix: reset ? { epoch, sentPrefixCount: 0, warm: false } : { ...current, epoch } };
	}
}
