import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { ChannelJournal, DAY_MS, MAX_DRAFTS, SEEN_RETENTION_MS } from "../src/core/channels/channel-journal.ts";
import { sendInFlight } from "../src/core/channels/channel-message.ts";
import { projectChannelDraftViews } from "../src/core/channels/channel-outbox-helpers.ts";
import { resolveChannelPolicies } from "../src/core/channels/channel-policy.ts";
import { buildAndSettleDraft } from "../src/core/channels/channel-reply-send.ts";
import { ownerRoom } from "../src/core/channels/owner-channel.ts";
import { readOwnerControlStatus } from "../src/core/channels/owner-control.ts";
import { type LateAnswerPass, routeLateAnswers } from "../src/core/channels/owner-late-answers.ts";

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "pi-late-answer-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const name = "telegram";
	const sessionId = "receiver";
	const reopen = () => new ChannelJournal(dir, name);
	const journal = reopen();
	const views = () => projectChannelDraftViews(name, reopen().read().result, sendInFlight);
	journal.update(0, (state) => {
		state.holder = { sessionId, pid: process.pid, gen: "current" };
		state.batches.push({
			id: "request",
			sessionId,
			pid: process.pid,
			holderGen: "current",
			acceptanceId: "first",
			conversationKey: "private",
			address: "owner-chat",
			eventDigests: ["event"],
			allowlisted: true,
			owner: true,
			senderDigest: "owner",
			acceptedAt: 0,
			state: "replied",
			usd: 0.25,
			lateAnswerAfter: "interim",
		});
	});
	const pass: LateAnswerPass = {
		name,
		sessionId,
		journal,
		now: 100,
		control: () => ({
			drafts: () => [],
			approve: () => "absent",
			deny: () => "absent",
			onDraftHeld: () => () => {},
			waiting: () => ({ sessionId, cwd: dir, work: { busy: false, phase: "done" }, calls: [] }),
			lateAnswer: () => ({
				state: "ready",
				text: "Final answer",
				spend: [{ provider: "fixture", model: "root", usd: 0.5 }],
			}),
		}),
		meteredUsd: (spend) => spend.reduce((total, row) => total + row.usd, 0),
	};
	const status = (sender = "owner") =>
		readOwnerControlStatus(
			{ ownerControl: pass.control },
			name,
			reopen().read().result,
			{ conversationKey: "private", address: "owner-chat" },
			sender,
		);
	return { pass, reopen, views, status, batches: journal.read().result.batches };
}

it("retains an interrupted final answer before transport and never automatically repeats or charges it on restart", async () => {
	const { pass, reopen, views, status, batches } = fixture();
	const send = vi.fn(async () => "sent" as const);
	await expect(
		routeLateAnswers(pass, batches, send, () => {
			expect(views()).toMatchObject([{ status: "sending", text: "Final answer" }]);
			expect(status().hasUnconfirmedReply).toBe(false);
			throw new Error("interrupted before send");
		}),
	).rejects.toThrow("interrupted before send");
	const journal = reopen();
	await routeLateAnswers({ ...pass, journal }, batches, send);
	expect(send).not.toHaveBeenCalled();
	expect(views()).toMatchObject([{ status: "unknown", text: "Final answer" }]);
	expect(status().hasUnconfirmedReply).toBe(true);
	expect(status("another-sender").hasUnconfirmedReply).toBe(false);
	expect(JSON.stringify(status())).not.toContain("Final answer");
	const state = journal.read().result;
	expect(state.drafts).toMatchObject([{ batchId: "request", conversationKey: "private", address: "owner-chat" }]);
	expect(state.batches).toMatchObject([{ usd: 0.75, lateUsd: 0.5, lateSettledAt: 100 }]);
	expect(state.batches[0]?.lateAnswerAfter).toBeUndefined();
});

it("retains the owner batch for an open late draft until the draft is settled", async () => {
	const { pass, reopen, status, batches } = fixture();
	await expect(
		routeLateAnswers(pass, batches, async () => {
			throw new Error("interrupted send");
		}),
	).rejects.toThrow("interrupted send");
	const journal = reopen();
	const addBatch = (state: ReturnType<ChannelJournal["read"]>["result"], id: string) => {
		state.batches.push({
			id,
			sessionId: "receiver",
			conversationKey: "other",
			address: "other-chat",
			eventDigests: [],
			allowlisted: true,
			acceptedAt: 0,
			state: "replied",
		});
	};
	journal.update(DAY_MS + 100, (state) => {
		for (let i = 0; i < 65; i++) addBatch(state, `other-${i}`);
	});
	expect(journal.read().result.batches).toHaveLength(64);
	expect(journal.read().result.batches.some((batch) => batch.id === "request")).toBe(true);
	expect(status().hasUnconfirmedReply).toBe(true);
	expect(status("another-sender").hasUnconfirmedReply).toBe(false);
	journal.update(DAY_MS + 101, (state) => {
		state.drafts[0]!.state = "dismissed";
		state.drafts[0]!.settledAt = DAY_MS + 101;
		addBatch(state, "one-more");
	});
	expect(journal.read().result.batches.some((batch) => batch.id === "request")).toBe(false);
	expect(status().hasUnconfirmedReply).toBe(false);
});

it("settles only once when another pass observes an in-flight answer and the first send succeeds", async () => {
	const { pass, reopen, views, status, batches } = fixture();
	const duplicate = vi.fn(async () => "sent" as const);
	await routeLateAnswers(pass, batches, async (batch, text) => {
		expect(batch.address).toBe("owner-chat");
		expect(text).toBe("Final answer");
		await routeLateAnswers({ ...pass, journal: reopen() }, batches, duplicate);
		return "sent" as const;
	});
	expect(duplicate).not.toHaveBeenCalled();
	expect(views()).toEqual([]);
	expect(status().hasUnconfirmedReply).toBe(false);
	expect(reopen().read().result.drafts).toMatchObject([{ state: "sent" }]);
});

it("keeps a replacement draft claim intact if the old send reports failure or success", async () => {
	const { pass, reopen, batches } = fixture();
	await routeLateAnswers(pass, batches, async (batch, text, claim) => {
		const stale = reopen().update(pass.now, (state) => {
			state.drafts[0]!.sendingBy!.sendId = "replacement";
			return buildAndSettleDraft(
				state,
				pass.name,
				batch,
				text,
				"old send failed",
				0,
				batch.state,
				pass.now,
				false,
				[],
				"pending",
				true,
				undefined,
				claim,
			);
		});
		expect(stale.result).toBeUndefined();
		return "sent" as const;
	});
	const state = reopen().read().result;
	expect(state.drafts).toMatchObject([{ state: "sending", sendingBy: { sendId: "replacement" } }]);
	expect(state.batches).toMatchObject([{ state: "replied" }]);
});

it("leaves the send outcome unknown when transport succeeds but its receipt cannot be committed", async () => {
	const { pass, reopen, views, batches } = fixture();
	const send = vi.fn(async () => {
		vi.spyOn(pass.journal, "update").mockImplementationOnce(() => {
			throw new Error("receipt write failed");
		});
		return "sent" as const;
	});
	await expect(routeLateAnswers(pass, batches, send)).rejects.toThrow("receipt write failed");
	await routeLateAnswers({ ...pass, journal: reopen() }, batches, send);
	expect(send).toHaveBeenCalledOnce();
	expect(views()).toMatchObject([{ status: "unknown", text: "Final answer" }]);
});

it("leaves a replacement acceptance untouched when ownership changes before the claim", async () => {
	const { pass, reopen, batches } = fixture();
	const send = vi.fn(async () => "sent" as const);
	const control = () => {
		reopen().update(pass.now, (state) => {
			state.batches[0] = { ...state.batches[0]!, acceptanceId: "replacement" };
		});
		return pass.control();
	};
	await routeLateAnswers({ ...pass, control }, batches, send);
	expect(send).not.toHaveBeenCalled();
	const state = reopen().read().result;
	expect(state.drafts).toEqual([]);
	expect(state.batches).toMatchObject([{ acceptanceId: "replacement", lateAnswerAfter: "interim", usd: 0.25 }]);
});

it("settles spend without creating a delivery draft if the reply expires while waiting for the journal", async () => {
	const { pass, reopen, batches } = fixture();
	const send = vi.fn(async () => "sent" as const);
	let now = SEEN_RETENTION_MS - 1;
	await routeLateAnswers({ ...pass, readNow: () => now++ }, batches, send);
	expect(send).not.toHaveBeenCalled();
	const state = reopen().read().result;
	expect(state.drafts).toEqual([]);
	expect(state.batches).toMatchObject([{ usd: 0.75, lateUsd: 0.5 }]);
	expect(state.batches[0]?.lateAnswerAfter).toBeUndefined();
	expect(state.batches[0]?.lateSpendAfter).toBeUndefined();
});

it("keeps the answer owed while all draft slots are occupied and claims it when one is released", async () => {
	const { pass, reopen, batches, views } = fixture();
	const send = vi.fn(async () => "sent" as const);
	pass.journal.update(pass.now, (state) => {
		for (let i = 0; i < MAX_DRAFTS; i++) {
			state.drafts.push({
				id: `old-${i}`,
				batchId: `earlier-${i}`,
				address: "owner-chat",
				conversationKey: "private",
				state: "pending",
				createdAt: 0,
				reason: "waiting for owner",
				text: "Earlier draft",
			});
		}
	});
	const settled = vi.fn();
	await routeLateAnswers(pass, batches, send, settled);
	await routeLateAnswers({ ...pass, journal: reopen(), now: 200 }, batches, send, settled);
	expect(send).not.toHaveBeenCalled();
	expect(views()).toHaveLength(MAX_DRAFTS);
	const waiting = reopen().read().result;
	expect(waiting.batches).toMatchObject([{ lateAnswerAfter: "interim", usd: 0.75, lateUsd: 0.5, lateSettledAt: 100 }]);
	const policy = resolveChannelPolicies([{ telegram: { mode: "explicit" } }]).get(pass.name);
	if (policy?.kind !== "policy") throw new Error("Expected a valid owner policy");
	expect(ownerRoom(pass.name, waiting, policy.policy, 200).usedUsd).toBe(0.75);
	pass.journal.update(pass.now, (state) => {
		state.drafts[0]!.state = "dismissed";
		state.drafts[0]!.settledAt = pass.now;
	});
	await routeLateAnswers({ ...pass, journal: reopen(), now: 300 }, batches, send, settled);
	expect(send).toHaveBeenCalledOnce();
	expect(settled).toHaveBeenCalledOnce();
	expect(views()).toHaveLength(MAX_DRAFTS - 1);
	expect(reopen().read().result.batches).toMatchObject([{ usd: 0.75, lateUsd: 0.5, lateSettledAt: 100 }]);
});
