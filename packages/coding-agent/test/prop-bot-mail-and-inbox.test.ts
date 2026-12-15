import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
	BotInboxFullError,
	type BotInboxItem,
	enqueueBotInbox,
	MAX_BOT_INBOX_MESSAGES,
	markBotInboxMailGiven,
	readBotInbox,
	readBotInboxGiven,
	readBotInboxRefusals,
	refuseBotInboxMessage,
	restoreGivenBotInboxMail,
	takeBotInboxMessage,
} from "../src/core/bots/bot-inbox.ts";
import {
	BOT_MAIL_REF_PREFIX,
	type BotMailAddress,
	botMailAddressText,
	botMailChain,
	botMailPrompt,
	botMailRef,
	MAX_BOT_MAIL_HOPS,
	parseBotMailAddress,
	replayedMailId,
} from "../src/core/bots/bot-mail.ts";
import { OUTCOME_STATUSES, type OutcomeStatus } from "../src/core/delegation/worker-outcome-contract.ts";
import { WORKER_OUTCOME_MACHINE } from "../src/core/delegation/worker-outcome-machine.ts";
import type { SessionEntry } from "../src/kernel/session/session-entries.ts";

describe("prop: BotMail, BotInbox conservation, and WORKER_OUTCOME_MACHINE", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("round-trips BotMailAddress formatting/parsing and respects MAX_BOT_MAIL_HOPS", () => {
		const idTokenArb = fc.stringMatching(/^[a-zA-Z0-9_-]{1,16}$/);
		const addrArb: fc.Arbitrary<BotMailAddress> = fc.oneof(
			idTokenArb.map((agentId) => ({ kind: "bot" as const, agentId })),
			fc.tuple(idTokenArb, idTokenArb).map(([teamId, incarnation]) => ({
				kind: "group" as const,
				teamId,
				incarnation,
			})),
			idTokenArb.map((sessionId) => ({ kind: "root" as const, sessionId })),
			fc.tuple(idTokenArb, idTokenArb).map(([sessionId, runtime]) => ({
				kind: "worker" as const,
				sessionId,
				runtime,
			})),
		);

		fc.assert(
			fc.property(addrArb, fc.integer({ min: 1, max: MAX_BOT_MAIL_HOPS + 2 }), fc.boolean(), (addr, hop, reply) => {
				const formatted = botMailAddressText(addr);
				expect(parseBotMailAddress(formatted)).toEqual(addr);
				// Earlier group addresses still round-trip but can no longer generate a direct-chat prompt.
				if (addr.kind === "group") return;
				const prompt = botMailPrompt(addr, hop, "hello", reply);
				expect(prompt).toContain("hello");
				if (!reply && addr.kind === "bot" && hop >= MAX_BOT_MAIL_HOPS) {
					expect(prompt).toContain("last mail");
				}
			}),
			{ numRuns: 150 },
		);

		fc.assert(
			fc.property(
				fc.string({ minLength: 1, maxLength: 40 }),
				fc.string({ minLength: 1, maxLength: 40 }),
				(k1, k2) => {
					expect(replayedMailId(k1)).toBe(replayedMailId(k1));
					if (k1 !== k2) expect(replayedMailId(k1)).not.toBe(replayedMailId(k2));
					expect(botMailRef(k1).startsWith(BOT_MAIL_REF_PREFIX)).toBe(true);
				},
			),
			{ numRuns: 100 },
		);
	});

	it("botMailChain increments hop past last outside input", () => {
		fc.assert(
			fc.property(fc.integer({ min: 1, max: MAX_BOT_MAIL_HOPS }), fc.boolean(), (prevHop, thirdParty) => {
				const branch: SessionEntry[] = [
					{
						type: "message",
						id: "e1",
						parentId: null,
						timestamp: "2026-01-01T00:00:00.000Z",
						message: { role: "user", content: "hi", timestamp: 1000 },
						turnOrigin: thirdParty
							? {
									v: 1,
									k: "inbound-channel",
									from: "bot:helper",
									hop: prevHop,
									thirdParty: true,
								}
							: {
									v: 1,
									k: "agent-mail",
									from: "bot:helper",
									hop: prevHop,
								},
					},
				];
				const chain = botMailChain(branch);
				expect(chain.hop).toBe(prevHop + 1);
				expect(chain.thirdParty).toBe(thirdParty);
			}),
			{ numRuns: 50 },
		);
	});

	it("BotInbox bounds queue length, deduplicates mail refs, and restores given mail cleanly", () => {
		const opArb = fc.oneof(
			fc.record({ kind: fc.constant("enqueue_owner" as const), text: fc.string({ minLength: 1, maxLength: 40 }) }),
			fc.record({
				kind: fc.constant("enqueue_mail" as const),
				refIdx: fc.integer({ min: 1, max: 6 }),
				text: fc.string({ minLength: 1, maxLength: 40 }),
			}),
			fc.record({ kind: fc.constant("take_first" as const) }),
			fc.record({ kind: fc.constant("mark_first_given" as const) }),
			fc.record({ kind: fc.constant("restore_given" as const) }),
			fc.record({ kind: fc.constant("refuse_first" as const) }),
		);

		fc.assert(
			fc.property(fc.array(opArb, { minLength: 1, maxLength: 45 }), (ops) => {
				const agentDir = mkdtempSync(join(tmpdir(), "pi-prop-botinbox-"));
				tempDirs.push(agentDir);
				const agentId = "worker-bot";
				let clock = 1_700_000_000_000;
				const activeRefs = new Set<string>();
				const givenRefs = new Set<string>();

				for (const op of ops) {
					clock += 10;
					const unreadable = () => {};
					if (op.kind === "enqueue_owner") {
						const waiting = readBotInbox(agentDir, agentId, unreadable);
						if (waiting.length >= MAX_BOT_INBOX_MESSAGES) {
							expect(() =>
								enqueueBotInbox(agentDir, {
									agentId,
									text: op.text,
									at: clock,
									from: { pid: 123, cwd: "/tmp" },
								}),
							).toThrow(BotInboxFullError);
						} else {
							enqueueBotInbox(agentDir, {
								agentId,
								text: op.text,
								at: clock,
								from: { pid: 123, cwd: "/tmp" },
							});
						}
					} else if (op.kind === "enqueue_mail") {
						const ref = `mail:ref-${op.refIdx}`;
						const waiting = readBotInbox(agentDir, agentId, unreadable);
						const refused = readBotInboxRefusals(agentDir, agentId, unreadable).find(
							(item) => item.message.origin?.ref === ref,
						);
						const alreadyHeld = activeRefs.has(ref) || givenRefs.has(ref) || refused !== undefined;
						const origin = {
							v: 1 as const,
							k: "agent-mail" as const,
							channel: "bot-mail",
							from: "bot:sender",
							hop: 1,
							ref,
						};
						const previous = [
							...waiting,
							...readBotInboxGiven(agentDir, agentId, unreadable),
							...(refused ? [refused] : []),
						].find((item) => item.message.origin?.ref === ref);
						if (previous && previous.message.text !== op.text) {
							expect(() =>
								enqueueBotInbox(agentDir, {
									agentId,
									text: op.text,
									at: clock,
									from: { pid: 123, cwd: "/tmp" },
									origin,
								}),
							).toThrow(/different input/);
							continue;
						}
						if (!alreadyHeld && waiting.length >= MAX_BOT_INBOX_MESSAGES) {
							expect(() =>
								enqueueBotInbox(agentDir, {
									agentId,
									text: op.text,
									at: clock,
									from: { pid: 123, cwd: "/tmp" },
									origin,
								}),
							).toThrow(BotInboxFullError);
						} else {
							const item = enqueueBotInbox(agentDir, {
								agentId,
								text: op.text,
								at: clock,
								from: { pid: 123, cwd: "/tmp" },
								origin,
							});
							expect(item.message.origin?.ref).toBe(ref);
							if (!givenRefs.has(ref) && !refused) activeRefs.add(ref);
						}
						expect(() =>
							enqueueBotInbox(agentDir, {
								agentId,
								text: op.text,
								at: clock,
								from: { pid: 123, cwd: "/tmp" },
								origin: { v: 1, k: "agent-mail", from: "bot:sender", hop: 1, ref: "mail:unstamped" },
							}),
						).toThrow(TypeError);
					} else if (op.kind === "take_first") {
						const waiting = readBotInbox(agentDir, agentId, unreadable);
						const first: BotInboxItem | undefined = waiting[0];
						if (first) {
							takeBotInboxMessage(first);
							if (first.message.origin?.ref) activeRefs.delete(first.message.origin.ref);
						}
					} else if (op.kind === "mark_first_given") {
						const waiting = readBotInbox(agentDir, agentId, unreadable);
						const mail = waiting.find((w) => w.message.origin !== undefined);
						if (mail) {
							markBotInboxMailGiven(mail);
							if (mail.message.origin?.ref) {
								activeRefs.delete(mail.message.origin.ref);
								givenRefs.add(mail.message.origin.ref);
							}
						}
					} else if (op.kind === "restore_given") {
						restoreGivenBotInboxMail(agentDir, agentId);
						for (const ref of givenRefs) activeRefs.add(ref);
						givenRefs.clear();
						expect(readBotInboxGiven(agentDir, agentId, unreadable)).toEqual([]);
					} else if (op.kind === "refuse_first") {
						const waiting = readBotInbox(agentDir, agentId, unreadable);
						const first = waiting[0];
						if (first) {
							refuseBotInboxMessage(agentDir, first, "busy", clock);
							if (first.message.origin?.ref) activeRefs.delete(first.message.origin.ref);
						}
					}

					const afterWaiting = readBotInbox(agentDir, agentId, unreadable);
					expect(afterWaiting.length).toBeLessThanOrEqual(MAX_BOT_INBOX_MESSAGES);
				}
			}),
			{ numRuns: 45 },
		);
	});

	it("WORKER_OUTCOME_MACHINE enforces terminal absorption for succeeded and cancelled", () => {
		fc.assert(
			fc.property(
				fc.array(fc.constantFrom<OutcomeStatus>(...OUTCOME_STATUSES), { minLength: 1, maxLength: 20 }),
				(events) => {
					let state = WORKER_OUTCOME_MACHINE.initial;
					for (const ev of events) {
						const terminal = state === "succeeded" || state === "cancelled";
						const next = WORKER_OUTCOME_MACHINE.next(state, ev);
						if (terminal) {
							expect(next).toBeUndefined();
						} else {
							expect(next).toBe(ev);
							state = next!;
						}
					}
				},
			),
			{ numRuns: 150 },
		);
	});
});
