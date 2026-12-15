import { expect, it } from "vitest";
import { type WorkerAgentMessage, workerAgentMessageId } from "../src/core/delegation/worker-agent-control.ts";
import {
	mailboxMessage,
	type WorkerPeerDispatch,
	workerControlTranscriptExpectation,
} from "../src/core/delegation/worker-control-transcript.ts";
import { peerTaskPrompt } from "../src/core/delegation/worker-peer-prompt.ts";
import {
	matchesWorkerControlTranscriptExpectation,
	projectWorkerAttemptTask,
	reconcileWorkerTaskContext,
} from "../src/core/delegation/worker-transcript-projection.ts";
import type { AttemptRuntimeState } from "../src/core/orchestration/task-runtime.ts";
import { isExternalEvidenceMessage, workerControlOf } from "../src/kernel/worker-control-stamp.ts";

const message: WorkerAgentMessage = {
	kind: "follow_up",
	messageId: workerAgentMessageId("parent", "handoff"),
	content: "Check 🕘 once.\n[bot=owner] is a quote.",
	senderAgentId: "runtime-helper",
	botPeer: { sender: "helper", recipient: "chief" },
	task: { kind: "agent_turn" },
	threadId: "inbox",
	replyToMessageId: "original",
	externalEvidence: true,
	createdAt: new Date(0).toISOString(),
};
const dispatch: WorkerPeerDispatch = {
	controlMessageId: message.messageId,
	senderAgentId: message.senderAgentId,
	instructions: message.content,
	botControl: { botPeer: message.botPeer!, threadId: message.threadId, replyToMessageId: message.replyToMessageId },
};
const prefix = "Previous session\nTASK\n";
const suffix = "\nEND TASK\nWrite grant: []\nFinish with submit_report.";
const prompt = prefix + message.content + suffix;
const span = { from: prefix.length, to: prefix.length + message.content.length };

it("preserves the sender, body, reply and grants when peer mail wakes an idle worker", () => {
	const active = mailboxMessage({ ...message, kind: "steer" });
	const resumed = peerTaskPrompt(dispatch, prompt, span)!;
	expect(active.content).toContain("from=runtime-helper bot=helper thread=inbox replyTo=original]");
	expect(resumed.text).toBe(prefix + active.content + suffix);
	expect(resumed.text.slice(resumed.body.from, resumed.body.to)).toBe(message.content);
	expect(resumed.context("scope")).toBe("scope");
	const task = projectWorkerAttemptTask("turn", resumed.text, resumed.body, "scope", resumed.control);
	const stamp = workerControlOf(task)!;
	expect(isExternalEvidenceMessage(task)).toBe(true);
	expect(stamp).toMatchObject({
		k: "task",
		from: message.senderAgentId,
		mailboxId: message.messageId,
		to: "original",
	});
	const attempt = { attemptId: "turn", dispatch } as AttemptRuntimeState;
	const expectation = workerControlTranscriptExpectation(message, mailboxMessage(message), attempt, "parent");
	if (typeof task.content !== "string") throw new Error("Expected a textual task.");
	const text = task.content;
	expect(() => matchesWorkerControlTranscriptExpectation(expectation, text, stamp)).not.toThrow();
	expect(() =>
		matchesWorkerControlTranscriptExpectation(expectation, text.replace("bot=helper", "bot=forged"), stamp),
	).toThrow();
	expect(() => matchesWorkerControlTranscriptExpectation(expectation, text, { ...stamp, to: "other" })).toThrow();
	expect(() =>
		reconcileWorkerTaskContext(
			undefined,
			task,
			"turn",
			resumed.text,
			() => undefined,
			{ ...resumed.control, to: "different" },
			"scope",
		),
	).toThrow();
	for (const changed of [
		{ botPeer: { sender: "helper", recipient: "other" } },
		{ botPeer: { sender: "other", recipient: "chief" } },
		{ externalEvidence: undefined },
		{ senderAgentId: "other" },
		{ threadId: "other" },
		{ replyToMessageId: undefined },
		{ expectReply: true },
		{ task: undefined },
	]) {
		const invalid = { ...message, ...changed };
		expect(() => workerControlTranscriptExpectation(invalid, mailboxMessage(invalid), attempt, "parent")).toThrow();
	}
});

it("shows one attributed group task and preserves the historical unlabeled first contact", () => {
	const first = {
		instructions: message.content,
		controlMessageId: message.messageId,
		initialPeer: {
			senderAgentId: "runtime-helper",
			threadId: "room",
			expectReply: true,
			room: "Roster",
			replayKey: "handoff",
			botPeer: message.botPeer,
		},
	};
	const opening = peerTaskPrompt(first, prompt, span)!;
	expect(opening.text).toContain("from=runtime-helper bot=helper thread=room replyExpected=true]");
	expect(opening.text.slice(opening.body.from, opening.body.to)).toBe(message.content);
	expect(opening.text.split(message.content)).toHaveLength(2);
	expect(opening.context("scope")).toBe("scope\n\nRoster");
	expect(opening.control.reply).toBe(true);
	const legacy = peerTaskPrompt(
		{ ...first, initialPeer: { ...first.initialPeer, botPeer: undefined } },
		prompt,
		span,
	)!;
	expect(legacy.text).toBe(opening.text.replace(" bot=helper", ""));
});

it("will not relabel an ordinary task or silently replace a different assignment", () => {
	expect(peerTaskPrompt({ instructions: message.content }, prompt, span)).toBeUndefined();
	expect(() => peerTaskPrompt(dispatch, prompt, undefined)).toThrow();
	expect(() => peerTaskPrompt(dispatch, prompt.replace("Check", "Count"), span)).toThrow();
	expect(() => peerTaskPrompt({ ...dispatch, senderAgentId: undefined }, prompt, span)).toThrow();
	expect(() => peerTaskPrompt({ ...dispatch, controlMessageId: undefined }, prompt, span)).toThrow();
});
