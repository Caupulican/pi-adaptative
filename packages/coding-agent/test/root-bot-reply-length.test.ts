import { expect, it, vi } from "vitest";
import { sendRootBotReply } from "../src/core/bots/root-bot-replies.ts";
import { MessageInbox } from "../src/core/messaging/inbox.ts";

it("preserves a genuine U+FFFD at the last complete byte boundary in a clipped bot reply", () => {
	const enqueue = vi.spyOn(MessageInbox.prototype, "enqueue").mockReturnValue({ status: "queued" });
	try {
		const send = (answer: string) =>
			sendRootBotReply(
				"fixture",
				Date.now,
				{
					rootSessionId: "session",
					agentId: "worker",
					replyId: "reply:1",
					thirdParty: false,
					hop: 1,
					answer,
				},
				vi.fn(),
			);
		send("x".repeat(70_000));
		const first = enqueue.mock.calls[0]![0].body;
		const room = first.match(/x{100,}/)![0].length;
		send(`${"x".repeat(room - 3)}\uFFFD${"y".repeat(70_000)}`);
		const second = enqueue.mock.calls[1]![0].body;
		expect(Buffer.byteLength(second)).toBe(64 * 1024);
		expect(second).toContain("\uFFFD\n\n[The answer was cut");
	} finally {
		enqueue.mockRestore();
	}
});
