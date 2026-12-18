import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { WorkerAgentMessage } from "../src/core/delegation/worker-agent-control.ts";
import { mailboxMessage } from "../src/core/delegation/worker-control-transcript.ts";
import { WorkerConversation } from "../src/core/delegation/worker-conversation-store.ts";
import { projectWorkerTaskMessages } from "../src/core/delegation/worker-task-provider-projection.ts";
import {
	nativeTaskControl,
	projectWorkerAttemptTask,
	reconcileWorkerTaskContext,
} from "../src/core/delegation/worker-transcript-projection.ts";
import {
	createVersionedMessageHistory,
	immutableHistoryMessage,
	messageSourceOf,
	withMessageSource,
} from "../src/kernel/message-revision.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { stampTurnOrigin, UNREADABLE_TURN_ORIGIN } from "../src/kernel/turn-origin-stamp.ts";
import { parseWorkerControlRecord, workerControlOf } from "../src/kernel/worker-control-stamp.ts";

const instructions = "Inspect the two 🧰 examples.\n\nCONTEXT FOR THIS TASK\nThese are still the caller's words.";
const guidance = "Use only the named sources. ".repeat(16);
const controlMessageId = "worker-message-start";

function task(id: string, context = guidance, parentSessionId = "parent", dispatched = instructions) {
	const userPrompt = `TASK\n${instructions}\nEND TASK\nWrite grant: [${id}]\nFinish by calling submit_report.`;
	const userPromptBody = { from: 5, to: 5 + instructions.length };
	const control = nativeTaskControl(
		{ parentSessionId, dispatch: { instructions: dispatched, controlMessageId } },
		{ userPrompt, userPromptBody },
	);
	return projectWorkerAttemptTask(id, userPrompt, userPromptBody, context, control);
}

const delivery = (overrides?: Partial<WorkerAgentMessage>) =>
	mailboxMessage({
		messageId: controlMessageId,
		kind: "follow_up",
		content: instructions,
		createdAt: new Date(0).toISOString(),
		...overrides,
	});

it("sends one full context and one body per dispatch while preserving grants and the canonical mail receipt on reopen", () => {
	const dir = mkdtempSync(join(tmpdir(), "worker-task-projection-"));
	try {
		const roots = ownerSessionStorageRoots(dir);
		const manager = SessionManager.create(dir, roots);
		const message = delivery();
		if (typeof message.content !== "string") throw new Error("Expected a text control.");
		manager.appendMessage(task("first"));
		manager.appendMessage(task("second"));
		manager.appendMessage(message);
		manager.flushBufferedEntries();
		const restored = SessionManager.open(manager.getSessionFile()!, roots);
		const conversation = new WorkerConversation(restored, {
			provider: "pi",
			sessionId: restored.getSessionId(),
			cwd: dir,
			resourceProfileNames: [],
			contextPointers: [],
		});
		const { history, cursor } = conversation.beginTranscriptCommit();
		try {
			const projected = projectWorkerTaskMessages(history);
			expect(projected).toHaveLength(3);
			expect(projected[0]).toBe(history[0]);
			expect(projected[1]).toMatchObject({ content: expect.stringContaining(instructions) });
			expect(projected[1]).toMatchObject({
				content: expect.stringContaining("Write grant: [second]\nFinish by calling submit_report."),
			});
			expect(projected[1]).not.toMatchObject({ content: expect.stringContaining(guidance) });
			expect(projected[2]).toMatchObject({ content: `[Worker control ${controlMessageId}]\nTask above.` });
			expect(history[1]).toMatchObject({ content: expect.stringContaining(guidance) });
			expect(history[2]).toMatchObject({ content: message.content });
		} finally {
			conversation.abortTranscriptCommit(cursor);
		}
		const expected = { messageId: controlMessageId, content: message.content };
		expect(conversation.findDeliveredWorkerControlMessageIds([expected])).toEqual(new Set([controlMessageId]));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("reuses an immutable projection on append and restores the first full surviving context after a cut or rewrite", () => {
	const rows = createVersionedMessageHistory([
		immutableHistoryMessage(task("a"))!,
		immutableHistoryMessage(task("b"))!,
	]);
	const abbreviated = projectWorkerTaskMessages(rows)[1]!;
	expect(abbreviated).not.toBe(rows[1]);
	expect(messageSourceOf(abbreviated)).toBe(messageSourceOf(rows[1]!));
	rows.push(immutableHistoryMessage(task("c"))!);
	expect(projectWorkerTaskMessages(rows)[1]).toBe(abbreviated);
	rows.shift();
	const compacted = projectWorkerTaskMessages(rows);
	expect(compacted[0]).toBe(rows[0]);
	expect(compacted[1]).not.toBe(rows[1]);
	rows[0] = immutableHistoryMessage(task("different", `${guidance}Changed.`))!;
	expect(projectWorkerTaskMessages(rows)).toBe(rows);
	const anchor = task("a");
	const hidden = withMessageSource(anchor, { ...anchor, content: "Withheld by policy." });
	const filtered = [hidden, task("b")];
	expect(projectWorkerTaskMessages(filtered)).toBe(filtered);
});

it("keeps changed contexts, parent boundaries, legacy tasks and external evidence complete", () => {
	const legacy = projectWorkerAttemptTask("legacy", "Legacy task", undefined, guidance);
	const peer = projectWorkerAttemptTask("peer", "Peer task", undefined, guidance, {
		externalEvidence: true,
		mailboxId: "peer-mail",
	});
	const rows = [
		task("a"),
		task("b", `${guidance}Changed.`),
		task("c"),
		task("d", guidance, "another-parent"),
		legacy,
		task("e", guidance, "another-parent"),
		peer,
		task("f", guidance, "another-parent"),
	];
	expect(projectWorkerTaskMessages(rows)).toBe(rows);
});

it("requires the adjacent plain follow-up's exact dispatch and bytes and never infers a control from text", () => {
	const thirdParty = delivery();
	stampTurnOrigin(thirdParty, UNREADABLE_TURN_ORIGIN);
	for (const row of [
		delivery({ kind: "steer" }),
		delivery({ messageId: "worker-message-different" }),
		delivery({ content: `${instructions} ` }),
		delivery({ expectReply: true }),
		delivery({ threadId: "thread" }),
		delivery({ senderAgentId: "peer" }),
		delivery({ externalEvidence: true }),
		thirdParty,
		{ ...delivery() },
	]) {
		const rows = [task("a"), row];
		expect(projectWorkerTaskMessages(rows)).toBe(rows);
	}
	const delayed = [task("b"), delivery({ kind: "steer" }), delivery()];
	expect(projectWorkerTaskMessages(delayed)).toBe(delayed);
	const transferred = [task("c", guidance, "parent", "Other dispatch."), delivery()];
	expect(projectWorkerTaskMessages(transferred)).toBe(transferred);
});

it("rejects malformed native boundaries and dispatch rebinding on replay", () => {
	const original = task("a");
	const record = workerControlOf(original)!;
	const nativeTask = record.nativeTask!;
	for (const contextFrom of [-1, 2, 2.5, Number.MAX_SAFE_INTEGER + 1]) {
		expect(parseWorkerControlRecord({ ...record, nativeTask: { ...nativeTask, contextFrom } })).toBeUndefined();
	}
	expect(parseWorkerControlRecord({ ...record, externalEvidence: true })).toBeUndefined();
	expect(parseWorkerControlRecord({ ...record, mailboxId: "unrelated" })).toBeUndefined();
	for (const origin of [{ turnOrigin: UNREADABLE_TURN_ORIGIN }, { senderAgentId: "peer" }]) {
		expect(
			nativeTaskControl(
				{ parentSessionId: "parent", dispatch: { instructions, controlMessageId, ...origin } },
				{ userPrompt: instructions, userPromptBody: { from: 0, to: instructions.length } },
			),
		).toBeUndefined();
	}
	expect(() =>
		reconcileWorkerTaskContext(undefined, original, "a", "replayed", () => undefined, {
			nativeTask: { ...nativeTask, dispatchId: "other" },
		}),
	).toThrow(/native dispatch/);
});
