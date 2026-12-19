import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UserMessage } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { mailboxTransitionTime, readMailboxTransition } from "../src/core/delegation/replay-safe-mailbox-bounds.ts";
import { SessionRootMailbox } from "../src/core/delegation/session-root-mailbox.ts";
import {
	normalizeWorkerAgentNewTaskCorrelation,
	WorkerAgentMailbox,
	type WorkerAgentNewTaskCorrelation,
} from "../src/core/delegation/worker-agent-control.ts";
import { mailboxMessage, WorkerControlTranscript } from "../src/core/delegation/worker-control-transcript.ts";
import { WorkerConversation } from "../src/core/delegation/worker-conversation-store.ts";
import { assertInitialPeerReplay } from "../src/core/delegation/worker-initial-peer.ts";
import { mailboxMessagesForConversation } from "../src/core/delegation/worker-mailbox-admission.ts";
import { workerMailboxPath } from "../src/core/delegation/worker-mailbox-record.ts";
import {
	projectWorkerAttemptTask,
	workerRecoveryEntryCharge,
} from "../src/core/delegation/worker-transcript-projection.ts";
import { MAX_HOST_EVENT_SUBSCRIPTIONS_PER_TASK } from "../src/core/events/host-event-contract.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import type { AttemptRuntimeState, TaskRuntimeProjection } from "../src/core/orchestration/task-runtime-state.ts";
import { MAX_WORKER_BRIEF_CHARS } from "../src/core/orchestration/worker-brief-attachment.ts";
import { ownerOrchestrationHome, sessionRootMailboxFile } from "../src/core/storage/agent-paths.ts";
import type { SessionMessageEntry } from "../src/kernel/session/session-entries.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { domainSha256 } from "../src/kernel/utils/sha256.ts";
import { isExternalEvidenceMessage, stampWorkerControl, workerControlOf } from "../src/kernel/worker-control-stamp.ts";

it("orders replay timestamps across the extended ISO year boundary", () => {
	const last = "9999-12-31T23:59:59.999Z";
	const next = "+010000-01-01T00:00:00.000Z";
	expect(mailboxTransitionTime(next)).toBe(next);
	expect(readMailboxTransition(next, "reply", last)).toBe(next);
	expect(() => readMailboxTransition(last, "reply", next)).toThrow(/predates creation/);
	expect(() => readMailboxTransition("2026-01-01", "reply", last)).toThrow(/invalid/);
});

it("reopens a task, staged reply and root reply losslessly and rejects a changed retry", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "worker-brief-"));
	try {
		const orchestrationHome = ownerOrchestrationHome(agentDir);
		const parentSessionId = "parent";
		const agentId = "worker";
		const worker = () => new WorkerAgentMailbox({ agentDir, orchestrationHome, parentSessionId, agentId });
		const root = () => new SessionRootMailbox({ orchestrationHome, parentSessionId });
		const content = `  ${"body".repeat(8192)}\ud800 `;
		const different = `${content.slice(0, -2)}\ud801 `;
		const input = {
			kind: "follow_up" as const,
			senderAgentId: "owner",
			expectReply: true,
			content,
			idempotencyKey: "task",
			task: { kind: "agent_turn" as const },
		};
		const first = worker().enqueueWithReceipt(input);
		expect(first.created).toBe(true);
		expect(worker().controlAcceptance(first.messageId)).toBe("message");
		expect(worker().controlAcceptance("missing")).toBeUndefined();
		expect(worker().matchesControlIntent(first.messageId, { ...input, senderAgentId: " owner " })).toBe(true);
		expect(worker().matchesControlIntent(first.messageId, { ...input, content: different })).toBe(false);
		const retry = (dependsOnTaskIds: string[], newTask?: WorkerAgentNewTaskCorrelation) => ({
			...input,
			task: { ...input.task, dependsOnTaskIds, newTask },
		});
		expect(worker().enqueueWithReceipt(retry([])).created).toBe(false);
		expect(() => worker().enqueueWithReceipt(retry([], {}))).toThrow(/conflicts/);
		expect(() => worker().enqueueWithReceipt(retry(["prior"]))).toThrow(/conflicts/);
		expect(worker().enqueueWithReceipt(input).created).toBe(false);
		const mailbox = worker();
		const [snapshot] = mailbox.pendingTaskBearing();
		expect(snapshot?.content).toBe(content);
		snapshot!.deliveredAt = snapshot!.createdAt;
		expect(mailbox.getResourceSnapshot().pendingMessageIds).toEqual([first.messageId]);
		expect(mailbox.awaitingReplies()).toEqual([]);
		const wire = JSON.parse(readFileSync(workerMailboxPath(orchestrationHome, parentSessionId, agentId), "utf8"));
		expect(wire.messages[0].content).toMatchObject({ encoding: "utf16le-base64", bytes: content.length * 2 });
		expect(() => worker().enqueueWithReceipt({ ...input, content: different })).toThrow(
			"Worker control idempotency identity conflicts with an existing message.",
		);
		mailbox.acknowledgeDelivered(first.messageId);
		expect(mailbox.pendingTaskBearing()).toEqual([]);
		expect(mailbox.awaitingReplies().map((message) => message.messageId)).toEqual([first.messageId]);
		expect(mailbox.getResourceSnapshot().hasOpenObligation).toBe(true);
		const reply = { sourceAgentId: agentId, requestMessageId: first.messageId, content };
		const blank = " ".repeat(4097);
		expect(() => root().enqueueSourceOwnedReply({ ...reply, content: blank })).toThrow(/Session root reply content/);
		expect(() => worker().beginReplyAcknowledgement(first.messageId, "reply", blank)).toThrow(/Worker reply content/);
		expect(worker().listReplyAcknowledgements()).toEqual([]);
		const accepted = root().enqueueSourceOwnedReply(reply);
		expect(worker().beginReplyAcknowledgement(first.messageId, accepted.messageId, content)).toBe(true);
		expect(worker().listReplyAcknowledgements()[0]?.replyContent).toBe(content);
		expect(() => worker().resolveCompletedReply(first.messageId, different)).toThrow(/conflicts/);
		expect(root().enqueueSourceOwnedReply(reply).created).toBe(false);
		const reopened = root().pendingReplies({ messageId: accepted.messageId });
		expect(reopened.map((r) => r.content)).toEqual([content]);
		expect(root().pendingReplies({ messageId: "unrelated" })).toEqual([]);
		expect(root().markSourceReconciled(accepted.messageId)).toBe(true);
		expect(root().acknowledge(accepted.messageId, reopened[0]!.ackToken)).toBe(true);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("keeps reply acknowledgement, source reconciliation and expiry independent on replay", () => {
	const dir = mkdtempSync(join(tmpdir(), "worker-reply-"));
	try {
		const root = new SessionRootMailbox({
			orchestrationHome: ownerOrchestrationHome(dir),
			parentSessionId: "parent",
		});
		const accept = (requestMessageId: string) =>
			root.enqueueReply({ sourceAgentId: "worker", requestMessageId, content: "reply" }).messageId;
		const live = accept("live");
		const expired = accept("expired");
		const token = root.getReply(live)!.ackToken;
		const other = root.getReply(expired)!.ackToken;
		expect(root.acknowledge(live, token)).toBe(true);
		expect(root.getReply(live)?.sourceReconciledAt).toBeUndefined();
		expect(() => root.acknowledge(live, other)).toThrow(/token does not match/);
		expect(root.markSourceReconciled(live)).toBe(true);
		const settled = root.getReply(live);
		expect(root.acknowledge(live, token)).toBe(true);
		expect(root.markSourceReconciled(live)).toBe(true);
		expect(root.getReply(live)).toEqual(settled);

		expect(root.expireMandatoryReplies(Number.MAX_SAFE_INTEGER, "retained too long", () => {})).toMatchObject([
			{ messageId: expired, state: "unreconciled" },
		]);
		const end = root.getReply(expired);
		expect(root.markSourceReconciled(expired)).toBe(true);
		expect(root.acknowledge(expired, other)).toBe(false);
		expect(root.getReply(expired)).toEqual(end);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("protects reply obligations from ordinary dead letters and aborts retirement if evidence fails", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "worker-retire-"));
	try {
		const mailbox = new WorkerAgentMailbox({
			agentDir,
			orchestrationHome: ownerOrchestrationHome(agentDir),
			parentSessionId: "parent",
			agentId: "worker",
		});
		const input = {
			kind: "follow_up" as const,
			senderAgentId: "owner",
			content: "work",
			idempotencyKey: "ordinary",
			task: { kind: "agent_turn" as const },
		};
		const ordinary = mailbox.enqueueWithReceipt(input);
		const reply = mailbox.enqueueWithReceipt({ ...input, idempotencyKey: "reply", expectReply: true });
		expect(mailbox.deadLetterOrdinaryTask(reply.messageId, "blocked")).toBe(false);
		expect(mailbox.deadLetterOrdinaryTask(ordinary.messageId, " failed ")).toBe(true);
		expect(mailbox.getMessage(ordinary.messageId)?.failureReason).toBe("failed");
		expect(() =>
			mailbox.deadLetterPending("retire", () => {
				throw new Error("no evidence");
			}),
		).toThrow("no evidence");
		expect(mailbox.getMessage(reply.messageId)?.failedAt).toBeUndefined();
		expect(mailbox.deadLetterPending("retire").map(({ messageId }) => messageId)).toEqual([reply.messageId]);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("settles only the undelivered first-peer obligation when its group admission is rejected", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "worker-peer-rejected-"));
	try {
		const mailbox = new WorkerAgentMailbox({
			agentDir,
			orchestrationHome: ownerOrchestrationHome(agentDir),
			parentSessionId: "parent",
			agentId: "worker",
		});
		const peer = {
			kind: "follow_up" as const,
			content: "check queue",
			senderAgentId: "sender",
			threadId: "team:room:one",
			expectReply: true,
			externalEvidence: true as const,
			idempotencyKey: "first-peer",
		};
		const first = mailbox.enqueueWithReceipt(peer);
		const other = mailbox.enqueueWithReceipt({ ...peer, idempotencyKey: "other-peer" });
		const delivered = mailbox.enqueueWithReceipt({ ...peer, idempotencyKey: "delivered-peer" });
		mailbox.acknowledgeDelivered(delivered.messageId);
		expect(mailbox.deadLetterInitialPeer(first.messageId, "group_changed")).toBe(true);
		expect(mailbox.deadLetterInitialPeer(delivered.messageId, "worker_terminal")).toBe(true);
		expect(mailbox.getMessage(first.messageId)?.failureReason).toBe("group_changed");
		expect(mailbox.getMessage(delivered.messageId)?.failureReason).toBe("worker_terminal");
		expect(mailbox.getMessage(other.messageId)?.failedAt).toBeUndefined();
		expect(() => mailbox.enqueueWithReceipt(peer)).toThrow();
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("backs off full pending mailboxes without losing the accepted full-size message or its retry identity", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "worker-mail-budget-"));
	try {
		let closed = false;
		const mailbox = new WorkerAgentMailbox({
			agentDir,
			assertNewIntake: () => {
				if (closed) throw new Error("new intake closed");
			},
			orchestrationHome: ownerOrchestrationHome(agentDir),
			parentSessionId: "parent",
			agentId: "worker",
		});
		const message = {
			kind: "follow_up" as const,
			content: "x".repeat(MAX_WORKER_BRIEF_CHARS),
			idempotencyKey: "one",
		};
		const first = mailbox.enqueueWithReceipt(message);
		expect(first.created).toBe(true);
		expect(() => mailbox.enqueueWithReceipt({ ...message, idempotencyKey: "two" })).toThrow(/storage|size|capacity/);
		expect(mailbox.pending().map(({ content }) => content)).toEqual([message.content]);
		expect(mailbox.enqueueWithReceipt(message).created).toBe(false);
		mailbox.acknowledgeDelivered(first.messageId);
		mailbox.enqueueWithReceipt({ ...message, idempotencyKey: "two" });
		expect(mailbox.getMessage(first.messageId)).toBeUndefined();
		expect(mailbox.controlAcceptance(first.messageId)).toBe("receipt");
		expect(mailbox.hasDeliveredControlReceipt(first.messageId)).toBe(true);
		expect(mailbox.matchesControlIntent(first.messageId, message)).toBe(true);
		closed = true;
		expect(mailbox.enqueueWithReceipt(message)).toMatchObject({ status: "completed_replay", created: false });
		expect(() => mailbox.enqueueWithReceipt({ ...message, content: "changed" })).toThrow(
			"Worker control idempotency identity conflicts with its durable replay receipt.",
		);
		expect(() => mailbox.enqueueWithReceipt({ ...message, idempotencyKey: "fresh" })).toThrow("new intake closed");
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("keeps the ordinary recovery byte budget for stamps, framing and unclassified transcript rows", () => {
	const body = "x".repeat(150000);
	const row: SessionMessageEntry = {
		type: "message",
		id: "entry",
		parentId: null,
		timestamp: "2026-11-19T00:00:00.000Z",
		workerControl: { v: 1, k: "follow_up", id: "worker-message-id", body: { from: 0, to: body.length } },
		message: { role: "user", timestamp: 1, content: body },
	};
	const wireBytes = Buffer.byteLength(JSON.stringify(row));
	expect(workerRecoveryEntryCharge(row, wireBytes, 1024, body.length)).toEqual({
		bytes: wireBytes - body.length,
		bodyChars: body.length,
	});
	expect(workerRecoveryEntryCharge(row, wireBytes, 1024, body.length - 1).bytes).toBeGreaterThan(1024);
	expect(
		workerRecoveryEntryCharge({ ...row, workerControl: undefined }, wireBytes, 1024, body.length).bytes,
	).toBeGreaterThan(1024);
});

it("admits a maximum staged acknowledgement and source-owned reply when ordinary body space is occupied", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "mailbox-reserve-"));
	try {
		const options = {
			agentDir,
			orchestrationHome: ownerOrchestrationHome(agentDir),
			parentSessionId: "parent",
			agentId: "worker",
		};
		const mailbox = new WorkerAgentMailbox(options);
		const body = "x".repeat(MAX_WORKER_BRIEF_CHARS);
		const replyBody = "y".repeat(MAX_WORKER_BRIEF_CHARS);
		const request = mailbox.enqueue({ kind: "follow_up", content: body, expectReply: true, senderAgentId: "owner" });
		mailbox.acknowledgeDelivered(request.messageId);
		const root = new SessionRootMailbox(options);
		root.enqueueReply({ sourceAgentId: "peer", requestMessageId: "other-request", content: body });
		const reply = { sourceAgentId: options.agentId, requestMessageId: request.messageId, content: replyBody };
		expect(() => root.enqueueReply(reply)).toThrow(/reserve/);
		const target = root.enqueueSourceOwnedReply(reply);
		expect(mailbox.beginReplyAcknowledgement(request.messageId, target.messageId, replyBody)).toBe(true);
		expect(new WorkerAgentMailbox(options).listReplyAcknowledgements()[0]?.replyContent).toBe(replyBody);
		expect(new SessionRootMailbox(options).pendingReplies({ messageId: target.messageId })[0]?.content).toBe(
			replyBody,
		);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("checks the full matching cold transcript row before reconciling worker mail and detects duplicate rows", () => {
	const dir = mkdtempSync(join(tmpdir(), "mailbox-cold-"));
	try {
		const session = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const conversation = new WorkerConversation(session, {
			provider: "pi",
			sessionId: session.getSessionId(),
			cwd: dir,
			resourceProfileNames: [],
			contextPointers: [],
		});
		const messageId = "worker-message-long";
		const content = "x".repeat(MAX_WORKER_BRIEF_CHARS);
		const append = () => {
			const message: UserMessage = { role: "user", timestamp: 1, content };
			stampWorkerControl(message, { v: 1, k: "follow_up", id: messageId, body: { from: 0, to: content.length } });
			const id = session.appendMessage(message);
			session.flushBufferedEntries();
			session.releasePersistedMessagePayload(id);
			session.visitEntries(session.getEntryCount() - 1, 1, (_entry, _index, bytes) => {
				expect(bytes).toBeGreaterThanOrEqual(content.length);
			});
		};
		append();
		expect(conversation.findDeliveredWorkerControlMessageIds([{ messageId, content }])).toEqual(new Set([messageId]));
		expect(() => conversation.findDeliveredWorkerControlMessageIds([{ messageId, content: `${content}y` }])).toThrow(
			/conflicts/,
		);
		append();
		expect(() => conversation.findDeliveredWorkerControlMessageIds([{ messageId, content }])).toThrow(/duplicate/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("preserves first-peer provenance as external evidence through the task and transcript recovery paths", () => {
	const dir = mkdtempSync(join(tmpdir(), "worker-first-peer-"));
	try {
		const session = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const conversation = new WorkerConversation(session, {
			provider: "pi",
			sessionId: session.getSessionId(),
			cwd: dir,
			resourceProfileNames: [],
			contextPointers: [],
		});
		const message = mailboxMessage({
			messageId: "worker-message-peer",
			kind: "follow_up",
			content: "Inspect the migration.",
			senderAgentId: "peer",
			threadId: "room",
			expectReply: true,
			externalEvidence: true,
			createdAt: new Date(0).toISOString(),
		});
		if (typeof message.content !== "string") throw new Error("Worker mailbox projection must be textual.");
		const content = message.content;
		expect(isExternalEvidenceMessage(message)).toBe(true);
		expect(workerControlOf(message)).toMatchObject({ from: "peer", th: "room", reply: true, externalEvidence: true });
		conversation.reconcileWorkerControlMessage(
			{ messageId: "worker-message-peer", content, externalEvidence: true },
			message,
			true,
		);
		expect(
			conversation.findDeliveredWorkerControlMessageIds([
				{ messageId: "worker-message-peer", content, externalEvidence: true },
			]),
		).toEqual(new Set(["worker-message-peer"]));
		expect(() =>
			conversation.findDeliveredWorkerControlMessageIds([{ messageId: "worker-message-peer", content }]),
		).not.toThrow();
		const task = projectWorkerAttemptTask("attempt", "Inspect the migration.", undefined, "ROOM", {
			externalEvidence: true,
			mailboxId: "worker-message-peer",
			from: "peer",
			th: "room",
			reply: true,
		});
		expect(isExternalEvidenceMessage(task)).toBe(true);
		expect(workerControlOf(task)).toMatchObject({
			id: "attempt",
			mailboxId: "worker-message-peer",
			from: "peer",
			th: "room",
			reply: true,
		});
		const taskSession = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const taskConversation = new WorkerConversation(taskSession, {
			provider: "pi",
			sessionId: taskSession.getSessionId(),
			cwd: dir,
			resourceProfileNames: [],
			contextPointers: [],
		});
		taskConversation.ensureAttemptUserPrompt("attempt", content, workerControlOf(message)?.body, "ROOM", {
			externalEvidence: true,
			mailboxId: "worker-message-peer",
			from: "peer",
			th: "room",
			reply: true,
		});
		const expected = {
			messageId: "worker-message-peer",
			content,
			externalEvidence: true as const,
			body: "Inspect the migration.",
			from: "peer",
			th: "room",
			reply: true as const,
			attemptId: "attempt",
		};
		expect(taskConversation.findDeliveredWorkerControlMessageIds([expected])).toEqual(new Set([expected.messageId]));
		expect(() =>
			taskConversation.findDeliveredWorkerControlMessageIds([expected, { ...expected, from: "other" }]),
		).toThrow(/conflicting/);
		for (const changed of [
			{ from: "other" },
			{ th: "other" },
			{ reply: undefined },
			{ body: "different" },
			{ attemptId: "other" },
		])
			expect(() => taskConversation.findDeliveredWorkerControlMessageIds([{ ...expected, ...changed }])).toThrow();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("reconciles a persisted first-peer task through both transcript and mailbox recovery without appending again", () => {
	const dir = mkdtempSync(join(tmpdir(), "worker-peer-recovery-"));
	try {
		const parentSessionId = "parent";
		const mailbox = new WorkerAgentMailbox({
			agentDir: dir,
			orchestrationHome: ownerOrchestrationHome(dir),
			parentSessionId,
			agentId: "target",
		});
		const input = {
			kind: "follow_up" as const,
			content: "Check queue",
			senderAgentId: "sender",
			threadId: "team:room:one",
			expectReply: true,
			externalEvidence: true as const,
			idempotencyKey: "call",
		};
		const accepted = mailbox.enqueueWithReceipt(input);
		if (accepted.status !== "retained") throw new Error("Expected a retained first-peer message.");
		const message = accepted.message;
		const attempt = {
			attemptId: "attempt",
			dispatch: {
				instructions: message.content,
				controlMessageId: message.messageId,
				initialPeer: { senderAgentId: "sender", threadId: "team:room:one", expectReply: true, replayKey: "call" },
			},
		};
		const session = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const conversation = new WorkerConversation(session, {
			provider: "pi",
			sessionId: session.getSessionId(),
			cwd: dir,
			resourceProfileNames: [],
			contextPointers: [],
		});
		const transcript = new WorkerControlTranscript({
			options: { parentSessionId } as never,
			conversations: {} as never,
			activityForAgent: () => "idle",
			getControlAttempt: () => attempt as never,
		});
		vi.spyOn(transcript, "open").mockReturnValue(conversation);
		const target = { agentId: "target", resumeContext: { sessionFile: "worker.jsonl" } } as never;
		const missing = new WorkerControlTranscript({
			options: { parentSessionId } as never,
			conversations: {} as never,
			activityForAgent: () => "idle",
			getControlAttempt: () => undefined,
		});
		expect(() => missing.expectation("target", message)).toThrow(/dispatch is unavailable/);
		expect(missing.expectation("target", { ...message, task: { kind: "agent_turn" } }).attemptId).toBeUndefined();
		// No fallback may append an ordinary peer row before the attempt writes its linked task row.
		expect(transcript.reconcileControlTranscript(target, message, true).delivered).toBe(false);
		const projected = mailboxMessage(message);
		if (typeof projected.content !== "string") throw new Error("Peer projection must be textual.");
		conversation.ensureAttemptUserPrompt("attempt", projected.content, workerControlOf(projected)?.body, "room", {
			externalEvidence: true,
			mailboxId: message.messageId,
			from: "sender",
			th: "team:room:one",
			reply: true,
		});
		expect(transcript.reconcileControlTranscript(target, message, false).delivered).toBe(true);
		expect(() =>
			transcript.reconcileControlTranscript(target, { ...message, senderAgentId: "other" }, false),
		).toThrow(/conflicts/);
		expect(() =>
			transcript.reconcileControlTranscript(target, { ...message, threadId: "team:room:two" }, false),
		).toThrow(/conflicts/);
		expect(() => transcript.reconcileControlTranscript(target, { ...message, expectReply: false }, false)).toThrow(
			/conflicts/,
		);
		expect(() => transcript.reconcileControlTranscript(target, { ...message, content: "different" }, false)).toThrow(
			/conflicts/,
		);
		expect(() => transcript.reconcileControlTranscript(target, { ...message, messageId: "other" }, false)).toThrow(
			/conflicts/,
		);
		expect(() =>
			transcript.reconcileControlTranscript(target, { ...message, externalEvidence: undefined }, false),
		).toThrow(/conflicts/);
		expect(() =>
			transcript.reconcileControlTranscript(
				target,
				{ ...message, receiptOrigin: { sessionId: "other", leafId: "leaf" } },
				false,
			),
		).toThrow(/conflicts/);
		expect(
			mailboxMessagesForConversation(
				mailbox,
				conversation,
				true,
				undefined,
				(id) => mailbox.acknowledgeDelivered(id),
				transcript,
				"target",
				"session:parent",
			),
		).toEqual([]);
		expect(mailbox.getMessage(message.messageId)?.deliveredAt).toBeDefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("distinguishes explicit empty subscriptions from omission and rejects malformed new-task metadata", () => {
	expect(normalizeWorkerAgentNewTaskCorrelation(undefined)).toBeUndefined();
	expect(normalizeWorkerAgentNewTaskCorrelation({})).toStrictEqual({});
	expect(normalizeWorkerAgentNewTaskCorrelation({ subscriptions: [] })).toStrictEqual({ subscriptions: [] });
	for (const value of [{ knowledgeReferences: null }, { subscriptions: null }, { extra: true }, { goalId: 1 }, []]) {
		expect(() => normalizeWorkerAgentNewTaskCorrelation(value)).toThrow();
	}
	expect(() =>
		normalizeWorkerAgentNewTaskCorrelation({
			subscriptions: Array(MAX_HOST_EVENT_SUBSCRIPTIONS_PER_TASK + 1).fill({}),
		}),
	).toThrow(/collection bound/);
});

it("replays a retained version-one message but refuses its unscoped pruned receipt", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "worker-legacy-replay-"));
	try {
		const options = {
			agentDir,
			orchestrationHome: ownerOrchestrationHome(agentDir),
			parentSessionId: "parent",
			agentId: "worker",
		};
		const input = {
			kind: "follow_up" as const,
			content: "legacy work",
			idempotencyKey: "legacy",
			task: { kind: "agent_turn" as const },
		};
		const original = new WorkerAgentMailbox(options).enqueueWithReceipt(input);
		const path = workerMailboxPath(options.orchestrationHome, options.parentSessionId, options.agentId);
		const state = JSON.parse(readFileSync(path, "utf8"));
		delete state.messages[0].env;
		delete state.replayReceipts[0].digestVersion;
		state.replayReceipts[0].intentDigest = domainSha256(
			"pi-worker-agent-control-intent-v1",
			JSON.stringify([input.content, null, null, null, false, input.task]),
		);
		writeFileSync(path, JSON.stringify(state));
		const mailbox = () =>
			new WorkerAgentMailbox({
				...options,
				assertNewIntake: () => {
					throw new Error("new intake closed");
				},
			});
		expect(mailbox().enqueueWithReceipt({ ...input, kind: "steer" })).toMatchObject({
			status: "retained",
			created: false,
		});
		mailbox().acknowledgeDelivered(original.messageId);
		const completed = JSON.parse(readFileSync(path, "utf8"));
		completed.messages = [];
		writeFileSync(path, JSON.stringify(completed));
		expect(() => mailbox().enqueueWithReceipt(input)).toThrow(/conflicts.*durable replay receipt/);
		expect(() => mailbox().enqueueWithReceipt({ ...input, content: "changed" })).toThrow(
			"Worker control idempotency identity conflicts with its durable replay receipt.",
		);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("binds goal scope to new control receipts before and after message pruning", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "worker-goal-replay-"));
	try {
		const options = {
			agentDir,
			orchestrationHome: ownerOrchestrationHome(agentDir),
			parentSessionId: "parent",
			agentId: "worker",
		};
		const mailbox = () => new WorkerAgentMailbox(options);
		const input = {
			kind: "follow_up" as const,
			content: "same work",
			idempotencyKey: "same-key",
			delegationObjectiveId: "delegation-a",
		};
		const original = mailbox().enqueueWithReceipt(input);
		expect(mailbox().enqueueWithReceipt(input).created).toBe(false);
		for (const delegationObjectiveId of [undefined, "delegation-b"]) {
			expect(() => mailbox().enqueueWithReceipt({ ...input, delegationObjectiveId })).toThrow(/conflicts/);
		}
		const unscoped = { ...input, idempotencyKey: "unscoped", delegationObjectiveId: undefined };
		mailbox().enqueueWithReceipt(unscoped);
		expect(() => mailbox().enqueueWithReceipt({ ...unscoped, delegationObjectiveId: "delegation-a" })).toThrow(
			/conflicts/,
		);
		mailbox().acknowledgeDelivered(original.messageId);
		const path = workerMailboxPath(options.orchestrationHome, options.parentSessionId, options.agentId);
		const state = JSON.parse(readFileSync(path, "utf8"));
		state.messages = [];
		writeFileSync(path, JSON.stringify(state));
		expect(mailbox().enqueueWithReceipt(input)).toMatchObject({ status: "completed_replay", created: false });
		for (const delegationObjectiveId of [undefined, "delegation-b"]) {
			expect(() => mailbox().enqueueWithReceipt({ ...input, delegationObjectiveId })).toThrow(/conflicts/);
		}
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it.each([1, 2] as const)("requires the retained message to prove a version-%s legacy goal scope", (version) => {
	const agentDir = mkdtempSync(join(tmpdir(), "worker-legacy-goal-"));
	try {
		const options = {
			agentDir,
			orchestrationHome: ownerOrchestrationHome(agentDir),
			parentSessionId: "parent",
			agentId: "worker",
		};
		const mailbox = () => new WorkerAgentMailbox(options);
		const input = {
			kind: "follow_up" as const,
			content: "same work",
			idempotencyKey: "legacy-goal",
			delegationObjectiveId: "delegation-a",
		};
		const original = mailbox().enqueueWithReceipt(input);
		const path = workerMailboxPath(options.orchestrationHome, options.parentSessionId, options.agentId);
		const state = JSON.parse(readFileSync(path, "utf8"));
		if (version === 1) delete state.messages[0].env;
		else state.messages[0].env.v = 1;
		const fields: unknown[] = [input.content, null, null, null, false, null];
		if (version === 2) fields.unshift({ v: 1, id: original.messageId });
		state.replayReceipts[0].intentDigest = domainSha256(
			`pi-worker-agent-control-intent-v${version}`,
			JSON.stringify(fields),
		);
		if (version === 1) delete state.replayReceipts[0].digestVersion;
		else state.replayReceipts[0].digestVersion = 2;
		writeFileSync(path, JSON.stringify(state));
		expect(mailbox().enqueueWithReceipt(input).created).toBe(false);
		expect(() => mailbox().enqueueWithReceipt({ ...input, delegationObjectiveId: "delegation-b" })).toThrow(
			/conflicts/,
		);
		expect(() => mailbox().enqueueWithReceipt({ ...input, delegationObjectiveId: undefined })).toThrow(/conflicts/);
		mailbox().acknowledgeDelivered(original.messageId);
		const pruned = JSON.parse(readFileSync(path, "utf8"));
		pruned.messages = [];
		writeFileSync(path, JSON.stringify(pruned));
		expect(() => mailbox().enqueueWithReceipt(input)).toThrow(/conflicts/);
		expect(() => mailbox().enqueueWithReceipt({ ...input, delegationObjectiveId: undefined })).toThrow(/conflicts/);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("requires first-peer replay to retain its durable delegation identity", () => {
	const options = { senderAgentId: "sender", threadId: "thread", expectReply: true, idempotencyKey: "key" };
	const attempt = {
		taskId: "task",
		dispatch: { instructions: "hello", initialPeer: { ...options, replayKey: "key" } },
	} as unknown as AttemptRuntimeState;
	const snapshot = { tasks: { task: { task: { objectiveId: "delegation-a" } } } } as unknown as TaskRuntimeProjection;
	expect(() => assertInitialPeerReplay(attempt, "hello", options, snapshot, "delegation-a")).not.toThrow();
	expect(() => assertInitialPeerReplay(attempt, "hello", options, snapshot, "delegation-b")).toThrow(/goal scope/);
	expect(() => assertInitialPeerReplay(attempt, "hello", options, snapshot, undefined)).toThrow(/goal scope/);
});

it("keeps root reply receipts and their authority after completed bodies are pruned", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "root-replay-"));
	try {
		const options = { orchestrationHome: ownerOrchestrationHome(agentDir), parentSessionId: "parent" };
		const root = new SessionRootMailbox(options);
		const content = "x".repeat(MAX_WORKER_BRIEF_CHARS);
		const input = { sourceAgentId: "worker", requestMessageId: "original", threadId: "thread", content };
		const first = root.enqueueReply(input);
		if (first.status !== "retained") throw new Error("New reply did not retain its body");
		expect(root.enqueueSourceOwnedReply(input)).toMatchObject({
			created: false,
			reply: { ackToken: first.reply.ackToken },
		});
		expect(() => root.enqueueReply({ ...input, content: "changed" })).toThrow(
			"Session root reply identity conflicts with an existing reply.",
		);
		root.markSourceReconciled(first.messageId);
		root.acknowledge(first.messageId, first.reply.ackToken);
		// The first full-size reply displaces the completed body. The second needs the source-owned reserve.
		root.enqueueReply({ ...input, requestMessageId: "later-1" });
		root.enqueueSourceOwnedReply({ ...input, requestMessageId: "later-2" });
		expect(root.getReply(first.messageId)).toBeUndefined();
		expect(root.enqueueReply(input)).toMatchObject({ status: "completed_replay", created: false });
		expect(root.enqueueSourceOwnedReply(input)).toMatchObject({ status: "completed_replay", created: false });
		expect(() => root.enqueueReply({ ...input, content: "changed" })).toThrow(
			"Session root reply identity conflicts with its durable replay receipt.",
		);
		const state = JSON.parse(
			readFileSync(sessionRootMailboxFile(options.orchestrationHome, options.parentSessionId), "utf8"),
		);
		expect(
			state.replayReceipts.find((receipt: { messageId: string }) => receipt.messageId === first.messageId)
				.sourceOwned,
		).toBeUndefined();
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});
