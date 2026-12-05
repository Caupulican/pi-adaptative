/**
 * Record-before-effect: a durable claim, then the effect, then a durable settle. A claim whose effect may have happened is
 * never repeated by code; a failed effect gives its claim back only when proved `unsent` through the caller's
 * `classifyFailure` and `release`. The call sites that use this choreography are the adopters in `scripts/outbox-sites.json`
 * (no `reason`). The other pinned transports declare why their record comes before their effect, so the release-on-failure
 * and unknown-outcome rules are stated here once.
 */

import { type EffectFailureDisposition, shouldReleaseOutboxClaim, stepOutboxState } from "./outbox-machine.ts";

declare const OUTBOX_CLAIM_BRAND: unique symbol;

const mintedOutboxClaims = new WeakSet<object>();

/** Capability token proving `claimThenEffect` recorded the durable claim before invoking a guarded outward transport. */
export interface OutboxClaim<C = unknown> {
	readonly claim: C;
	readonly [OUTBOX_CLAIM_BRAND]: true;
}

function mintOutboxClaim<C>(claim: C): OutboxClaim<C> {
	const token = { claim } as OutboxClaim<C>;
	mintedOutboxClaims.add(token);
	return token;
}

/** Verifies at runtime that `token` was genuinely minted by `claimThenEffect()`. */
export function assertOutboxClaim<C>(token: OutboxClaim<C>): void {
	if (typeof token !== "object" || token === null || !mintedOutboxClaims.has(token)) {
		throw new Error("Outbox transport invoked without a valid claimThenEffect() claim token.");
	}
}

/** The durable steps of one outward effect. `claim` runs first and refuses by throwing. */
export interface OutboxSteps<C, T> {
	/** Durable claim. Throws to refuse (gone, or held by a live effect). `undefined` means nothing is owed: no effect runs. */
	claim(): C | undefined;
	/** The outward effect. It runs only after the claim is recorded, receiving the minted capability token. */
	effect(claim: C, token: OutboxClaim<C>): Promise<T>;
	/** Durable settle of the effect's outcome. When it throws, the claim stands and reads as an unknown outcome. */
	settle(claim: C, value: T): void;
}

/**
 * The give-back of a failed effect. Both `release` and `onReleaseFailed` (plus `classifyFailure`) are present together or
 * absent together: only a failure proved `"unsent"` gives its claim back; `"unknown"` keeps the claim held and invokes
 * `onUnknownOutcome` if provided.
 */
export type OutboxGiveBack<C> =
	| {
			readonly release?: undefined;
			readonly onReleaseFailed?: undefined;
			readonly classifyFailure?: undefined;
			readonly onUnknownOutcome?: (claim: C, error: unknown) => void;
	  }
	| {
			/** Classifies whether the failed effect definitely did not send (`"unsent"`) or may have happened (`"unknown"`). */
			classifyFailure(error: unknown): EffectFailureDisposition;
			/** Durable give-back after an `"unsent"` failure, so the item waits again. */
			release(claim: C, error: unknown): void;
			/** Reports a give-back that threw; the effect's error is rethrown after it. */
			onReleaseFailed(error: unknown): void;
			/** Optional handler when an `"unknown"` failure leaves the claim held as unknown outcome. */
			onUnknownOutcome?: (claim: C, error: unknown) => void;
	  };

/**
 * What one run did. `skipped`: nothing was owed, so no effect ran. `settled`: the effect ran and its outcome is recorded.
 * `settle_unrecorded`: the effect ran, and recording its outcome failed.
 */
export type OutboxRun<C, T> =
	| { readonly kind: "skipped" }
	| { readonly kind: "settled"; readonly claim: C; readonly value: T }
	| { readonly kind: "settle_unrecorded"; readonly claim: C; readonly value: T; readonly error: unknown };

/**
 * Runs claim, effect, settle in that order through `stepOutboxState`. A claim error propagates unchanged. An effect error
 * gives the claim back through `release` only when `classifyFailure` proves `"unsent"` (otherwise keeping it in `"unknown"`
 * and invoking `onUnknownOutcome`), and is rethrown. A settle error is returned, not thrown, because the effect already
 * happened and the caller must report it as an unknown outcome.
 */
export async function claimThenEffect<C, T>(steps: OutboxSteps<C, T> & OutboxGiveBack<C>): Promise<OutboxRun<C, T>> {
	const claim = steps.claim();
	if (claim === undefined) return { kind: "skipped" };
	let state = stepOutboxState("pending", { kind: "claim" });
	const token = mintOutboxClaim(claim);
	let value: T;
	try {
		value = await steps.effect(claim, token);
	} catch (error) {
		const disposition: EffectFailureDisposition = steps.release ? steps.classifyFailure(error) : "unknown";
		state = stepOutboxState(state, { kind: "effect_fail", disposition });
		if (state === "pending" && shouldReleaseOutboxClaim(disposition) && steps.release) {
			try {
				steps.release(claim, error);
			} catch (releaseError) {
				steps.onReleaseFailed(releaseError);
			}
		} else {
			steps.onUnknownOutcome?.(claim, error);
		}
		throw error;
	}
	try {
		steps.settle(claim, value);
		state = stepOutboxState(state, { kind: "effect_ok" });
	} catch (error) {
		state = stepOutboxState(state, { kind: "settle_fail" });
		return { kind: "settle_unrecorded", claim, value, error };
	}
	return { kind: "settled", claim, value };
}
