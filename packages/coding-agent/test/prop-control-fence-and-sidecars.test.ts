import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { ChannelJournal, type ChannelJournalState } from "../src/core/channels/channel-journal.ts";
import {
	cancelControlFenceRetries,
	clearReplyPendingFence,
	controlReplyKey,
	controlRollbackKey,
	type ExpectedChannelHolder,
	matchesHolder,
	stampReplyPendingFence,
} from "../src/core/channels/control-fence-store.ts";
import {
	applyChannelRecoveryInJournal,
	applyPendingControlRollbackInState,
	mergeControlRecovery,
	type PendingControlRollback,
	type PendingDecisionReply,
} from "../src/core/channels/control-recovery-store.ts";

function makeBaseState(holder: ExpectedChannelHolder): ChannelJournalState {
	return {
		version: 1,
		holder: { sessionId: holder.sessionId, pid: holder.pid ?? process.pid, gen: holder.gen },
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
		pendingControls: [
			{
				event: {
					eventId: "ev-1",
					conversationKey: "conv-1",
					address: "addr-1",
					senderId: "owner-1",
					senderLabel: "Owner",
					verified: true,
					kind: "approve",
					text: "/approve",
					receivedAt: 1000,
				},
				eventDigest: "digest-1",
				senderDigest: "sender-1",
				control: { kind: "approve", draftId: "draft-1" },
				admittedAt: 1000,
			},
		],
	};
}

describe("prop: control-fence-store & control-recovery-store sidecar invariants", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			cancelControlFenceRetries(join(dir, "channels", "telegram.json"), "digest-1");
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("requires attemptAt on a notice claim even when a draft-style at is present", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-notice-claim-"));
		tempDirs.push(dir);
		const journal = new ChannelJournal(dir, "telegram");
		journal.update(1000, (state) => {
			const inFlight = { sessionId: "owner", pid: process.pid, attemptAt: 1000 };
			state.ownerNotices = [{ key: "notice", text: "held", at: 999, inFlight }];
		});
		expect(journal.read().reset).toBe(false);
		journal.update(1000, (state) => {
			Object.assign(state.ownerNotices![0]!.inFlight!, { attemptAt: undefined, at: 1000 });
		});
		expect(journal.read().reset).toBe(true);
	});

	it.each([{ gen: 1 }, { pid: -1 }, { at: -1 }, { at: undefined, attemptAt: 1000 }, { acceptanceId: false }])(
		"rejects a malformed deferred reply claim %j without trusting a partial journal",
		(invalid) => {
			const dir = mkdtempSync(join(tmpdir(), "pi-fence-claim-"));
			tempDirs.push(dir);
			const journal = new ChannelJournal(dir, "telegram");
			const holder = { sessionId: "owner", pid: process.pid, gen: "current" };
			journal.update(1000, (state) => {
				Object.assign(state, makeBaseState(holder));
				state.pendingControls![0]!.replyPendingBy = { ...holder, at: 1000, acceptanceId: "first" };
			});
			expect(journal.read().reset).toBe(false);
			journal.update(1000, (state) => {
				Object.assign(state.pendingControls![0]!.replyPendingBy!, invalid);
			});
			expect(journal.read()).toMatchObject({ reset: true, result: { pending: [], batches: [] } });
		},
	);

	it("matchesHolder enforces sessionId, optional pid, and optional gen consistently", () => {
		const idArb = fc.constantFrom("s1", "s2");
		const pidArb = fc.constantFrom(100, 200);
		const genArb = fc.constantFrom<string | undefined>("g1", "g2", undefined);

		fc.assert(
			fc.property(idArb, pidArb, genArb, idArb, pidArb, genArb, (s1, p1, g1, s2, p2, g2) => {
				const holder = { sessionId: s1, pid: p1, ...(g1 ? { gen: g1 } : {}) };
				expect(matchesHolder(holder, s1)).toBe(true);
				expect(matchesHolder(holder, { sessionId: s1, pid: p1, ...(g1 ? { gen: g1 } : {}) })).toBe(true);
				const expectedMatches = s1 === s2 && p1 === p2 && (g2 === undefined || g1 === g2);
				expect(matchesHolder(holder, { sessionId: s2, pid: p2, ...(g2 ? { gen: g2 } : {}) })).toBe(expectedMatches);
				expect(matchesHolder(undefined, holder)).toBe(false);
			}),
			{ numRuns: 100 },
		);
	});

	it("clearReplyPendingFence never clears another holder's fence and decided controls stay fenced against overwrites", () => {
		fc.assert(
			fc.property(
				fc.array(fc.constantFrom("stamp_A", "clear_B", "clear_A", "decide_A", "stamp_B_after_decide"), {
					minLength: 1,
					maxLength: 15,
				}),
				(ops) => {
					const agentDir = mkdtempSync(join(tmpdir(), "pi-prop-fence-"));
					tempDirs.push(agentDir);
					const journal = new ChannelJournal(agentDir, "telegram");
					const holderA: ExpectedChannelHolder = { sessionId: "sess-A", pid: process.pid, gen: "gen-A" };
					const holderB: ExpectedChannelHolder = { sessionId: "sess-B", pid: process.pid, gen: "gen-B" };
					let now = 1_700_000_000_000;

					journal.update(now, (state) => {
						Object.assign(state, makeBaseState(holderA));
					});

					for (const op of ops) {
						now += 100;
						if (op === "stamp_A") {
							stampReplyPendingFence(journal, now, {
								sessionId: holderA.sessionId,
								eventDigest: "digest-1",
								gen: holderA.gen,
							});
						} else if (op === "clear_B") {
							const before = journal.read().result.pendingControls?.[0]?.replyPendingBy;
							clearReplyPendingFence(journal, holderB, "digest-1", now);
							const after = journal.read().result.pendingControls?.[0]?.replyPendingBy;
							if (before?.sessionId === holderA.sessionId) {
								expect(after?.sessionId).toBe(holderA.sessionId);
							}
						} else if (op === "clear_A") {
							clearReplyPendingFence(journal, holderA, "digest-1", now);
							const after = journal.read().result.pendingControls?.[0]?.replyPendingBy;
							expect(after).toBeUndefined();
						} else if (op === "decide_A") {
							journal.update(now, (s) => {
								const entry = s.pendingControls?.[0];
								if (entry && entry.decisionReply === undefined) {
									entry.decisionReply = "approved";
								}
							});
						} else if (op === "stamp_B_after_decide") {
							const before = journal.read().result.pendingControls?.[0]?.decisionReply;
							stampReplyPendingFence(journal, now, {
								sessionId: holderB.sessionId,
								eventDigest: "digest-1",
								gen: holderB.gen,
							});
							const entry = journal.read().result.pendingControls?.[0];
							if (before !== undefined) {
								expect(entry?.replyPendingBy?.sessionId).not.toBe(holderB.sessionId);
							}
						}
					}

					cancelControlFenceRetries(journal.path, "digest-1");
				},
			),
			{ numRuns: 35 },
		);
	});

	it("mergeControlRecovery preserves distinct rollback/reply keys and applyPendingControlRollbackInState is idempotent", () => {
		const rbArb: fc.Arbitrary<PendingControlRollback> = fc.record({
			channel: fc.constantFrom("telegram", "slack"),
			eventDigest: fc.constantFrom("d1", "d2", "d3"),
			claimSendingAt: fc.constantFrom(100, 200),
			mode: fc.constantFrom<"unauthorized" | "unsent" | "permanent_unsent">(
				"unauthorized",
				"unsent",
				"permanent_unsent",
			),
			settledNow: fc.constant(500),
		});
		const replyArb: fc.Arbitrary<PendingDecisionReply> = fc.record({
			channel: fc.constantFrom("telegram", "slack"),
			eventDigest: fc.constantFrom("d1", "d2", "d3"),
			sessionId: fc.constantFrom("s1", "s2"),
			replyText: fc.constant("ok"),
		});

		fc.assert(
			fc.property(fc.array(rbArb, { maxLength: 6 }), fc.array(replyArb, { maxLength: 6 }), (rbs, replies) => {
				const targetRollbacks = new Map<string, PendingControlRollback>();
				const targetReplies = new Map<string, PendingDecisionReply>();
				const srcRollbacks = new Map(rbs.map((r) => [controlRollbackKey(r), r]));
				const srcReplies = new Map(replies.map((r) => [`${r.channel}:${r.eventDigest}`, r]));

				mergeControlRecovery(targetRollbacks, targetReplies, {
					rollbacks: srcRollbacks,
					replies: srcReplies,
				});
				expect(targetRollbacks.size).toBe(srcRollbacks.size);
				expect(targetReplies.size).toBe(srcReplies.size);

				// Merging identical source a second time is idempotent on sizes & keys
				mergeControlRecovery(targetRollbacks, targetReplies, {
					rollbacks: srcRollbacks,
					replies: srcReplies,
				});
				expect([...targetRollbacks.keys()].sort()).toEqual([...srcRollbacks.keys()].sort());
				expect([...targetReplies.keys()].sort()).toEqual([...srcReplies.keys()].sort());
				void controlReplyKey;
			}),
			{ numRuns: 100 },
		);

		fc.assert(
			fc.property(rbArb, (rb) => {
				const holder: ExpectedChannelHolder = { sessionId: "s1", pid: process.pid, gen: "g1" };
				const state = makeBaseState(holder);
				const entry = state.pendingControls![0]!;
				entry.replyState = "sending";
				entry.replySendingAt = rb.claimSendingAt;
				const matchedRb = { ...rb, eventDigest: entry.eventDigest };
				const first = applyPendingControlRollbackInState(state, matchedRb, holder);
				expect(first).not.toBe("stale");
				const second = applyPendingControlRollbackInState(state, matchedRb, holder);
				expect(second).toBe("stale");

				const applied = applyChannelRecoveryInJournal({
					state,
					lockedNow: 1500,
					channel: rb.channel,
					expectedHolder: { sessionId: "wrong", pid: process.pid, gen: "g-wrong" },
					rollbacks: new Map([[controlRollbackKey(matchedRb), matchedRb]]),
					replies: new Map(),
				});
				expect(applied.allApplied).toBe(false);
			}),
			{ numRuns: 60 },
		);
	});
});
