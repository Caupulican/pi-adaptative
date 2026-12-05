import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type ChannelBatchRecord, type ChannelJournalState, DAY_MS } from "../src/core/channels/channel-journal.ts";
import {
	applyBatchSettlement,
	expireUnofferedPending,
	reconcileDeadAndLandedAcceptedBatches,
	reconcileLandedOfferedBatches,
} from "../src/core/channels/channel-outbox-helpers.ts";
import {
	type OutboxEvent,
	type OutboxState,
	shouldReleaseOutboxClaim,
	stepOutboxState,
} from "../src/kernel/outbox-machine.ts";

function emptyChannelState(sessionId: string, gen: string): ChannelJournalState {
	return {
		version: 1,
		holder: { sessionId, pid: process.pid, gen },
		pending: [],
		seen: [],
		held: [],
		toldFlags: true,
		heldTotal: 0,
		ignoredTotal: 0,
		batches: [],
		drafts: [],
		gaps: [],
		onboarding: [],
	};
}

describe("prop: outbox-machine & channel-outbox recovery idempotency", () => {
	it("never releases unknown/crash/settle_fail claims back to pending and keeps settled absorbing", () => {
		const eventArb: fc.Arbitrary<OutboxEvent> = fc.constantFrom(
			{ kind: "claim" },
			{ kind: "reclaim_unknown" },
			{ kind: "effect_ok" },
			{ kind: "effect_fail", disposition: "unsent" },
			{ kind: "effect_fail", disposition: "unknown" },
			{ kind: "crash_while_claimed" },
			{ kind: "settle_fail" },
		);

		fc.assert(
			fc.property(fc.array(eventArb, { minLength: 1, maxLength: 30 }), (events) => {
				let state: OutboxState = "pending";
				let effectFired = false;

				for (const ev of events) {
					const prev = state;
					state = stepOutboxState(state, ev);
					if (prev === "settled") {
						expect(state).toBe("settled");
					}
					if (prev === "claimed") {
						if (ev.kind === "effect_ok") {
							effectFired = true;
							expect(state).toBe("settled");
						} else if (ev.kind === "effect_fail" && ev.disposition === "unsent") {
							expect(state).toBe("pending");
							expect(shouldReleaseOutboxClaim("unsent")).toBe(true);
						} else if (
							(ev.kind === "effect_fail" && ev.disposition === "unknown") ||
							ev.kind === "crash_while_claimed" ||
							ev.kind === "settle_fail"
						) {
							expect(state).toBe("unknown");
							expect(shouldReleaseOutboxClaim("unknown")).toBe(false);
						}
					}
					if (effectFired) {
						expect(state).toBe("settled");
					}
				}
			}),
			{ numRuns: 200 },
		);
	});

	it("channel batch settlement rejects stale holderGen/acceptanceId and reconciliation is idempotent", () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.record({
						useStaleGen: fc.boolean(),
						useStaleAcceptance: fc.boolean(),
						targetState: fc.constantFrom<ChannelBatchRecord["state"]>("replied", "drafted", "unanswered"),
						usd: fc.integer({ min: 0, max: 50 }),
						advanceDays: fc.integer({ min: 0, max: 2 }),
					}),
					{ minLength: 1, maxLength: 15 },
				),
				(steps) => {
					const sessionId = "sess-main";
					const gen = "gen-live";
					const acceptanceId = "acc-live";
					const state = emptyChannelState(sessionId, gen);
					const baseNow = 1_700_000_000_000;

					state.batches.push({
						id: "batch-1",
						sessionId,
						pid: process.pid,
						holderGen: gen,
						acceptanceId,
						conversationKey: "conv-1",
						address: "addr-1",
						eventDigests: ["d1"],
						allowlisted: true,
						acceptedAt: baseNow,
						state: "accepted",
					});
					state.pending.push({
						eventDigest: "d2",
						conversationKey: "conv-1",
						address: "addr-1",
						senderId: "u1",
						senderLabel: "User",
						verified: true,
						kind: "message",
						text: "hello",
						receivedAt: baseNow,
						admittedAt: baseNow,
					});

					let now = baseNow;
					for (const step of steps) {
						now += step.advanceDays * DAY_MS;
						const settled = applyBatchSettlement({
							journal: state,
							name: "telegram",
							batchId: "batch-1",
							state: step.targetState,
							usd: step.usd,
							draft: undefined,
							from: "accepted",
							now,
							away: false,
							expectedHolderGen: step.useStaleGen ? "gen-stale" : gen,
							expectedAcceptanceId: step.useStaleAcceptance ? "acc-stale" : acceptanceId,
						});
						if (step.useStaleGen || step.useStaleAcceptance) {
							expect(settled).toBe(false);
						}

						reconcileLandedOfferedBatches({
							state,
							name: "telegram",
							sessionId,
							now,
							offerHolds: () => false,
							away: false,
						});
						const snapshotAfterFirst = JSON.stringify(state);
						reconcileLandedOfferedBatches({
							state,
							name: "telegram",
							sessionId,
							now,
							offerHolds: () => false,
							away: false,
						});
						expect(JSON.stringify(state)).toBe(snapshotAfterFirst);

						reconcileDeadAndLandedAcceptedBatches({
							name: "telegram",
							state,
							sessionId,
							now,
							batchMayAnswer: () => true,
							holderGen: gen,
						});
						const snapshotAfterDead = JSON.stringify(state);
						reconcileDeadAndLandedAcceptedBatches({
							name: "telegram",
							state,
							sessionId,
							now,
							batchMayAnswer: () => true,
							holderGen: gen,
						});
						expect(JSON.stringify(state)).toBe(snapshotAfterDead);

						expireUnofferedPending(state, "telegram", now, false);
					}
				},
			),
			{ numRuns: 100 },
		);
	});
});
