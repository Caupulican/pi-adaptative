import { expect, it, vi } from "vitest";
import { mailboxMessagesForConversation } from "../src/core/delegation/worker-mailbox-admission.ts";

vi.mock("../src/core/delegation/worker-control-transcript.ts", () => ({
	mailboxMessage: (message: { messageId: string; content: string }) => ({
		role: "user",
		content: message.content,
		timestamp: 0,
	}),
}));

it("reads and acknowledges only controls belonging to the running goal", () => {
	const pending = [
		{ messageId: "old-session", content: "owner", kind: "follow_up" },
		{ messageId: "goal-a", content: "a", kind: "follow_up", delegationObjectiveId: "delegation-a" },
		{ messageId: "goal-b", content: "b", kind: "steer", delegationObjectiveId: "delegation-b" },
		{ messageId: "host", content: "event", kind: "follow_up", task: { kind: "host_event" } },
	];
	const mailbox = { pending: () => pending };
	const conversation = { findDeliveredWorkerControlMessageIds: (ids: string[]) => ids };
	const transcript = { expectation: (_agent: string, message: { messageId: string }) => message.messageId };
	const acknowledge = vi.fn();
	const read = (objectiveId: string, includeFollowUp = true, owned = true) =>
		mailboxMessagesForConversation(
			mailbox as never,
			conversation as never,
			includeFollowUp,
			() => owned,
			acknowledge,
			transcript as never,
			"worker",
			objectiveId,
		);
	expect(read("delegation-a").map((message) => message.messageId)).toEqual(["goal-a", "host"]);
	expect(acknowledge.mock.calls).toEqual([["goal-a"]]);
	acknowledge.mockClear();
	expect(read("session:parent").map((message) => message.messageId)).toEqual(["old-session", "host"]);
	expect(acknowledge.mock.calls).toEqual([["old-session"]]);
	acknowledge.mockClear();
	expect(read("delegation-b", false).map((message) => message.messageId)).toEqual(["goal-b", "host"]);
	expect(acknowledge.mock.calls).toEqual([["goal-b"]]);
	acknowledge.mockClear();
	expect(read("delegation-a", true, false).map((message) => message.messageId)).toEqual(["host"]);
	expect(acknowledge).not.toHaveBeenCalled();
	expect(pending).toHaveLength(4);
});
