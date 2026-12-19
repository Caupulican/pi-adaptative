import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { sessionRootAddress } from "../src/core/delegation/session-root-mailbox.ts";
import { WorkerAgentMailbox } from "../src/core/delegation/worker-agent-control.ts";
import { workerMailboxPath } from "../src/core/delegation/worker-mailbox-record.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";

it("persists bot peer identity and binds it to retained and receipt-only retries", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-worker-bot-peer-"));
	try {
		const options = {
			agentDir,
			orchestrationHome: ownerOrchestrationHome(agentDir),
			parentSessionId: "parent",
			agentId: "target",
		};
		const mailbox = () => new WorkerAgentMailbox(options);
		const input = {
			kind: "follow_up" as const,
			content: "hello",
			senderAgentId: "sender-runtime",
			externalEvidence: true as const,
			botPeer: { sender: "alice", recipient: "bob" },
			idempotencyKey: "same",
			task: { kind: "agent_turn" as const },
		};
		const first = mailbox().enqueueWithReceipt(input);
		expect(first.created).toBe(true);
		expect(mailbox().getMessage(first.messageId)).toMatchObject({
			botPeer: input.botPeer,
			env: { v: 3 },
			externalEvidence: true,
		});
		expect(mailbox().enqueueWithReceipt(input).created).toBe(false);
		expect(mailbox().enqueueWithReceipt({ ...input, botPeer: { recipient: "bob", sender: "alice" } }).created).toBe(
			false,
		);
		expect(mailbox().matchesControlIntent(first.messageId, input)).toBe(true);
		for (const botPeer of [
			undefined,
			{ sender: "carol", recipient: "bob" },
			{ sender: "alice", recipient: "carol" },
		]) {
			expect(mailbox().matchesControlIntent(first.messageId, { ...input, botPeer })).toBe(false);
			expect(() => mailbox().enqueueWithReceipt({ ...input, botPeer })).toThrow(/conflicts/);
		}
		mailbox().acknowledgeDelivered(first.messageId);
		const path = workerMailboxPath(options.orchestrationHome, options.parentSessionId, options.agentId);
		const wire = JSON.parse(readFileSync(path, "utf8"));
		expect(wire.replayReceipts[0].digestVersion).toBe(4);
		wire.messages = [];
		writeFileSync(path, JSON.stringify(wire));
		expect(mailbox().enqueueWithReceipt(input)).toMatchObject({ status: "completed_replay", created: false });
		expect(mailbox().matchesControlIntent(first.messageId, input)).toBe(true);
		expect(mailbox().matchesControlIntent(first.messageId, { ...input, botPeer: undefined })).toBe(false);
		expect(() => mailbox().enqueueWithReceipt({ ...input, botPeer: { sender: "carol", recipient: "bob" } })).toThrow(
			/conflicts/,
		);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("rejects invalid or downgraded peer evidence while retaining legacy replay behavior", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-worker-bot-peer-invalid-"));
	try {
		const options = {
			agentDir,
			orchestrationHome: ownerOrchestrationHome(agentDir),
			parentSessionId: "parent",
			agentId: "target",
		};
		const mailbox = () => new WorkerAgentMailbox(options);
		const input = {
			kind: "follow_up" as const,
			content: "hello",
			senderAgentId: "sender-runtime",
			externalEvidence: true as const,
			botPeer: { sender: "alice", recipient: "bob" },
			idempotencyKey: "peer",
		};
		for (const bad of [
			{ ...input, senderAgentId: undefined },
			{ ...input, senderAgentId: sessionRootAddress("parent") },
			{ ...input, externalEvidence: undefined },
			{ ...input, ownerDirect: true as const },
			{ ...input, botPeer: { sender: "alice", recipient: "alice" } },
			{ ...input, botPeer: { sender: "alice", recipient: "bob", extra: "forged" } },
		])
			expect(() => mailbox().enqueueWithReceipt(bad)).toThrow();
		const peer = mailbox().enqueueWithReceipt(input);
		const path = workerMailboxPath(options.orchestrationHome, options.parentSessionId, options.agentId);
		const original = JSON.parse(readFileSync(path, "utf8"));
		for (const change of [
			(state: typeof original) => {
				delete state.messages[0].botPeer;
			},
			(state: typeof original) => {
				state.messages[0].env.v = 2;
			},
			(state: typeof original) => {
				delete state.messages[0].botPeer;
				state.messages[0].env.v = 2;
			},
			(state: typeof original) => {
				state.messages[0].botPeer.sender = "carol";
			},
			(state: typeof original) => {
				state.replayReceipts[0].digestVersion = 3;
			},
		]) {
			const altered = structuredClone(original);
			change(altered);
			writeFileSync(path, JSON.stringify(altered));
			expect(() => mailbox().getMessage(peer.messageId)).toThrow();
		}
		writeFileSync(path, JSON.stringify(original));
		const legacy = { kind: "follow_up" as const, content: "legacy", idempotencyKey: "legacy" };
		const old = mailbox().enqueueWithReceipt(legacy);
		const saved = JSON.parse(readFileSync(path, "utf8"));
		expect(saved.messages.find((message: { messageId: string }) => message.messageId === old.messageId).env.v).toBe(
			2,
		);
		expect(
			saved.replayReceipts.find((receipt: { messageId: string }) => receipt.messageId === old.messageId)
				.digestVersion,
		).toBe(3);
		mailbox().acknowledgeDelivered(old.messageId);
		const pruned = JSON.parse(readFileSync(path, "utf8"));
		pruned.messages = pruned.messages.filter((message: { messageId: string }) => message.messageId !== old.messageId);
		writeFileSync(path, JSON.stringify(pruned));
		expect(mailbox().enqueueWithReceipt(legacy)).toMatchObject({ status: "completed_replay", created: false });
		expect(mailbox().matchesControlIntent(old.messageId, legacy)).toBe(true);
		expect(() => mailbox().enqueueWithReceipt({ ...input, idempotencyKey: "legacy", content: "legacy" })).toThrow(
			/conflicts/,
		);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("lists only delivered unreserved reply obligations from one mailbox snapshot", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-worker-reply-candidates-"));
	try {
		const options = {
			agentDir,
			orchestrationHome: ownerOrchestrationHome(agentDir),
			parentSessionId: "parent",
			agentId: "target",
		};
		const mailbox = new WorkerAgentMailbox(options);
		const request = (name: string) =>
			mailbox.enqueue({
				kind: "follow_up",
				content: name,
				senderAgentId: "sender-runtime",
				expectReply: true,
				externalEvidence: true,
				botPeer: { sender: "alice", recipient: "bob" },
			});
		const first = request("first");
		const second = request("second");
		const reserved = request("reserved");
		const completed = request("completed");
		const failed = request("failed");
		const pending = request("pending");
		for (const message of [first, second, reserved, completed, failed])
			mailbox.acknowledgeDelivered(message.messageId);
		mailbox.beginReplyAcknowledgement(reserved.messageId, "reserved-reply", "answer");
		mailbox.beginReplyAcknowledgement(completed.messageId, "completed-reply", "answer");
		mailbox.commitReplyAcknowledgement(completed.messageId, "completed-reply");
		expect(mailbox.deadLetterInitialPeer(failed.messageId, "refused")).toBe(true);
		const ids = () => mailbox.replyCandidates().map((message) => message.messageId);
		const path = workerMailboxPath(options.orchestrationHome, options.parentSessionId, options.agentId);
		const before = readFileSync(path, "utf8");
		let notifications = 0;
		const unsubscribe = mailbox.subscribe(() => notifications++);
		expect(ids()).toEqual([first.messageId, second.messageId]);
		expect(mailbox.awaitingReplies().map((message) => message.messageId)).toEqual([
			first.messageId,
			second.messageId,
		]);
		expect(mailbox.listReplyAcknowledgements().map((entry) => entry.messageId)).toEqual([reserved.messageId]);
		expect(readFileSync(path, "utf8")).toBe(before);
		expect(notifications).toBe(0);
		unsubscribe();
		expect(mailbox.rollbackReplyAcknowledgement(reserved.messageId, "reserved-reply")).toBe(true);
		expect(ids()).toEqual([first.messageId, second.messageId, reserved.messageId]);
		mailbox.beginReplyAcknowledgement(first.messageId, "first-reply", "answer");
		mailbox.commitReplyAcknowledgement(first.messageId, "first-reply");
		const reopened = new WorkerAgentMailbox(options);
		expect(reopened.replyCandidates().map((message) => message.messageId)).toEqual([
			second.messageId,
			reserved.messageId,
		]);
		expect(reopened.getMessage(pending.messageId)?.deliveredAt).toBeUndefined();
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});
