import { expect, it, vi } from "vitest";
import {
	bufferModelRouterSessionMessage,
	createModelRouterSessionBuffer,
	flushModelRouterSessionBuffer,
	flushModelRouterSessionBufferAwaitable,
	type RoutedSessionAppendPort,
} from "../src/core/model-router/session-buffer.ts";
import { SessionAppendUncertainError } from "../src/kernel/session/session-append-receipt.ts";

const message = { role: "user", content: "hello", timestamp: 1 } as const;

it("holds publication through the awaitable fallback and keeps only later occurrences for replay", async () => {
	const buffer = createModelRouterSessionBuffer();
	const port = { appendSessionMessageBatch: vi.fn(() => ["id"]) };
	bufferModelRouterSessionMessage(buffer, message);
	expect(flushModelRouterSessionBuffer(buffer, port, "prefix").get(message)).toBe("id");
	bufferModelRouterSessionMessage(buffer, message);
	const closing = flushModelRouterSessionBufferAwaitable(buffer, port);
	bufferModelRouterSessionMessage(buffer, message);
	const suffix = buffer.messages.at(-1);
	expect(() => flushModelRouterSessionBuffer(buffer, port, "all")).toThrow("already being published");
	await expect(closing).rejects.toThrow("unpersisted suffix");
	expect(buffer.messages).toHaveLength(1);
	expect(buffer.messages[0]).toBe(suffix);
	expect(flushModelRouterSessionBuffer(buffer, port, "all").get(message)).toBe("id");
	expect(port.appendSessionMessageBatch).toHaveBeenCalledTimes(3);
});

it.each(["sync", "async"])("does not replay an uncertain %s append", async (mode) => {
	const buffer = createModelRouterSessionBuffer();
	bufferModelRouterSessionMessage(buffer, message);
	const fail: RoutedSessionAppendPort["appendSessionMessageBatch"] = (_, attempt) => {
		if (!attempt) throw new Error("missing attempt");
		throw new SessionAppendUncertainError(
			{
				attempt,
				sessionFile: undefined,
				sessionId: "session",
				entries: [{ id: "entry", parentId: null, type: "message", source: message, encodedDigest: "digest" }],
			},
			new Error("write interrupted"),
		);
	};
	const port: RoutedSessionAppendPort = {
		appendSessionMessageBatch: fail,
		appendSessionMessageBatchAwaitable: async (...args) => fail(...args),
	};
	if (mode === "sync")
		expect(() => flushModelRouterSessionBuffer(buffer, port, "all")).toThrow(SessionAppendUncertainError);
	else
		await expect(flushModelRouterSessionBufferAwaitable(buffer, port)).rejects.toBeInstanceOf(
			SessionAppendUncertainError,
		);
	expect(buffer.messages).toEqual([]);
	await expect(flushModelRouterSessionBufferAwaitable(buffer, port)).rejects.toBe(buffer.uncertain);
});
