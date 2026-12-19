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
				if (!Number.isFinite(mutation.addedMessages) || mutation.addedMessages < 0) {
					return reject("invalid_append", `append addedMessages must be non-negative finite`);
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
		switch (mutation.kind) {
			case "append":
				return {
					decision,
					prefix: {
						...current,
						sentPrefixCount: current.sentPrefixCount + Math.floor(mutation.addedMessages),
					},
				};
			case "gc_pack":
				return {
					decision,
					prefix: decision.advancesEpoch ? { ...current, epoch: decision.nextEpoch } : current,
				};
			case "compact":
				return {
					decision,
					prefix: {
						epoch: decision.nextEpoch,
						sentPrefixCount: current.sentPrefixCount,
						warm: false,
					},
				};
			case "cold_skill_swap":
				return {
					decision,
					prefix: {
						...current,
						epoch: decision.nextEpoch,
						warm: false,
					},
				};
			case "lane_reset":
				return {
					decision,
					prefix: {
						epoch: decision.nextEpoch,
						sentPrefixCount: 0,
						warm: false,
					},
				};
		}
	}
}
