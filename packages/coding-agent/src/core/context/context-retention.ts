/** Classify prompt retention without mutating stored evidence. Live retrieval is checked by the context audit. */

import { type ContextItem, HARD_RETAINED_CONTEXT_KINDS } from "./context-item.ts";

export type RetentionAction = "keep_raw" | "summarize" | "pack_to_artifact" | "drop_from_prompt";

export interface RetentionEligibility {
	/** Actions a runtime policy may choose between for this item, most-preserving first. */
	allowedActions: RetentionAction[];
	/** True if the item's semantics must stay present verbatim; only "keep_raw" is allowed. */
	hardRetained: boolean;
	reasonCodes: string[];
}

export function isHardRetained(item: ContextItem): boolean {
	return item.retentionClass === "pinned" || HARD_RETAINED_CONTEXT_KINDS.has(item.kind);
}

/**
 * Determine which prompt-retention actions are permitted for an item. This is the pure
 * policy helper referenced by implementation-phases.md Phase 1: it must never allow
 * dropping pinned/open/latest-failure items, and it must never allow summarizing
 * decision-bearing content that has no evidence/retrieval path.
 */
export function evaluateRetentionEligibility(item: ContextItem): RetentionEligibility {
	if (isHardRetained(item)) {
		return {
			allowedActions: ["keep_raw"],
			hardRetained: true,
			reasonCodes: [item.retentionClass === "pinned" ? "pinned_hard_retained" : "hard_retained_kind"],
		};
	}

	const retrievable = item.primaryRef !== undefined || (item.evidenceRefs?.length ?? 0) > 0;

	switch (item.retentionClass) {
		case "active":
		case "decision_bearing":
			return {
				allowedActions: retrievable ? ["keep_raw", "summarize"] : ["keep_raw"],
				hardRetained: false,
				reasonCodes: [`${item.retentionClass}_${retrievable ? "summarizable" : "no_retrieval_path"}`],
			};
		case "useful":
			// Can be summarized or evicted if budget is tight AND retrieval is available.
			// With no retrieval/source ref, the conservative default is keep_raw only.
			return {
				allowedActions: retrievable
					? ["keep_raw", "summarize", "pack_to_artifact", "drop_from_prompt"]
					: ["keep_raw"],
				hardRetained: false,
				reasonCodes: retrievable ? ["useful_retrievable"] : ["useful_no_retrieval_path"],
			};
		case "ephemeral":
			// Should not be resent raw after immediate use (broad search output, command
			// logs, old file reads). Packing/dropping requires a retrieval path per the
			// "retrieval precedes aggressive eviction" ground rule.
			return {
				allowedActions: retrievable
					? ["keep_raw", "pack_to_artifact", "drop_from_prompt"]
					: ["keep_raw", "pack_to_artifact"],
				hardRetained: false,
				reasonCodes: retrievable ? ["ephemeral_retrievable"] : ["ephemeral_no_retrieval_path"],
			};
		case "expired":
			// Should not be included in prompt unless explicitly retrieved.
			return {
				allowedActions: ["drop_from_prompt"],
				hardRetained: false,
				reasonCodes: ["expired"],
			};
		default:
			return {
				allowedActions: ["keep_raw"],
				hardRetained: false,
				reasonCodes: ["unknown_retention_class"],
			};
	}
}
