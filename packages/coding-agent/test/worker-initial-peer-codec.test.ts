import { describe, expect, it } from "vitest";
import {
	MAX_MAILBOX_IDEMPOTENCY_KEY_CHARS,
	MAX_ORCHESTRATION_DISPATCH_INSTRUCTIONS_LENGTH,
} from "../src/core/orchestration/contracts.ts";
import { dispatchFromValue, prepareDispatch } from "../src/core/orchestration/task-runtime-codecs.ts";

const peer = {
	senderAgentId: "sender",
	threadId: "team:room:one",
	expectReply: true,
	replayKey: "call",
	room: "Room context",
};
const dispatch = {
	taskId: "task",
	profileId: "worker",
	instructions: "check queue",
	resourcePointerIds: [],
	controlMessageId: "message",
	senderAgentId: "sender",
	initialPeer: peer,
};

describe("durable initial peer dispatch", () => {
	it("round-trips a peer envelope and accepts an older dispatch without one", () => {
		expect(dispatchFromValue(prepareDispatch(dispatch, "dispatch").payload, "dispatch").initialPeer).toEqual(peer);
		const { initialPeer: _peer, ...legacy } = dispatch;
		expect(dispatchFromValue(legacy, "dispatch").initialPeer).toBeUndefined();
		expect(
			dispatchFromValue({ ...dispatch, initialPeer: { ...peer, replayKey: "x".repeat(600) } }, "dispatch")
				.initialPeer?.replayKey,
		).toHaveLength(600);
	});

	it("rejects malformed or owner-style peer envelopes", () => {
		for (const invalid of [
			{ ...dispatch, initialPeer: { ...peer, extra: true } },
			{ ...dispatch, initialPeer: { ...peer, expectReply: undefined } },
			{ ...dispatch, initialPeer: { ...peer, expectReply: "yes" } },
			{ ...dispatch, initialPeer: { ...peer, replayKey: "x".repeat(MAX_MAILBOX_IDEMPOTENCY_KEY_CHARS + 1) } },
			{
				...dispatch,
				initialPeer: { ...peer, room: "x".repeat(MAX_ORCHESTRATION_DISPATCH_INSTRUCTIONS_LENGTH + 1) },
			},
			{ ...dispatch, controlMessageId: undefined },
			{ ...dispatch, ownerDirect: true },
			{ ...dispatch, executionKind: "managed-process" },
			{ ...dispatch, senderAgentId: undefined },
			{ ...dispatch, senderAgentId: "different" },
		])
			expect(() => dispatchFromValue(invalid, "dispatch")).toThrow();
	});
});
