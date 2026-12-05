/**
 * Shared outbox claim-effect-settle state reducer. Production `claimThenEffect` in `kernel/outbox.ts` executes this
 * exact transition function, and `kernel/outbox-model.ts` explores it exhaustively under crashes and ambiguous failures.
 */

export type OutboxState = "pending" | "claimed" | "settled" | "unknown";

export type EffectFailureDisposition = "unsent" | "unknown";

export type OutboxEvent =
	| { readonly kind: "claim" }
	| { readonly kind: "reclaim_unknown" }
	| { readonly kind: "effect_ok" }
	| { readonly kind: "effect_fail"; readonly disposition: EffectFailureDisposition }
	| { readonly kind: "crash_while_claimed" }
	| { readonly kind: "settle_fail" };

/**
 * Pure state transition of a durable outbox claim. An ambiguous failure, crash while claimed, or settle write failure
 * always moves `claimed` to `unknown`, never back to `pending` automatically; only a proved `unsent` failure releases
 * `claimed` back to `pending`.
 */
export function stepOutboxState(state: OutboxState, event: OutboxEvent): OutboxState {
	switch (state) {
		case "pending":
			return event.kind === "claim" ? "claimed" : state;
		case "claimed":
			switch (event.kind) {
				case "effect_ok":
					return "settled";
				case "effect_fail":
					return event.disposition === "unsent" ? "pending" : "unknown";
				case "crash_while_claimed":
				case "settle_fail":
					return "unknown";
				default:
					return state;
			}
		case "unknown":
			return event.kind === "reclaim_unknown" ? "claimed" : state;
		case "settled":
			return state;
	}
}

/** Whether a failed effect may safely give its durable claim back to wait for another automatic attempt. */
export function shouldReleaseOutboxClaim(disposition: EffectFailureDisposition): boolean {
	return stepOutboxState("claimed", { kind: "effect_fail", disposition }) === "pending";
}
