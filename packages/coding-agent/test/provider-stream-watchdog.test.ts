import {
	type AssistantMessage,
	type AssistantMessageEvent,
	createAssistantMessageEventStream,
	createEmptyUsage,
	type Model,
} from "@caupulican/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import {
	createSilenceWatchdog,
	type StreamIdleOptions,
	StreamStallError,
	withStreamIdleWatchdog,
} from "../src/kernel/reliability/watchdogs.ts";

const model: Model<"openai-responses"> = {
	id: "watchdog-fixture",
	name: "Watchdog fixture",
	api: "openai-responses",
	provider: "fixture",
	baseUrl: "https://unused.invalid",
	reasoning: true,
	input: ["text"],
	contextWindow: 100_000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function message(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content,
		usage: createEmptyUsage(),
		stopReason: "stop",
		timestamp: 1,
	};
}

async function watchedProvider(options: Partial<StreamIdleOptions> = {}) {
	vi.useFakeTimers();
	const provider = createAssistantMessageEventStream();
	const onStall = vi.fn();
	const onAbort = vi.fn();
	const watched = withStreamIdleWatchdog(
		(_model, _context, request) => {
			const signal = request?.signal;
			signal?.addEventListener(
				"abort",
				() => {
					onAbort(signal.reason);
					provider.end();
				},
				{ once: true },
			);
			return provider;
		},
		{ connectMs: 1000, firstProgressMs: 1000, activeIdleMs: 100, quietIdleMs: 200, onStall, ...options },
	);
	const stream = await watched(model, { messages: [] });
	return { provider, stream, onStall, onAbort };
}

afterEach(() => vi.useRealTimers());

it("refreshes one timer for steady progress, changes bounds and expires only once", () => {
	vi.useFakeTimers();
	const schedule = vi.spyOn(globalThis, "setTimeout");
	try {
		const onSilence = vi.fn();
		const guard = createSilenceWatchdog({ silenceMs: 100, onSilence });
		vi.advanceTimersByTime(50);
		guard.touch();
		expect(schedule).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(60);
		expect(onSilence).not.toHaveBeenCalled();
		guard.touch(200);
		expect(schedule).toHaveBeenCalledTimes(2);
		vi.advanceTimersByTime(199);
		expect(onSilence).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		guard.touch();
		vi.advanceTimersByTime(200);
		expect(onSilence).toHaveBeenCalledOnce();
		expect(schedule).toHaveBeenCalledTimes(2);
	} finally {
		schedule.mockRestore();
	}
});

it("ignores a late delta after an empty block end without changing the current deadline", async () => {
	const { provider, stream, onStall } = await watchedProvider();
	const partial = message([
		{ type: "thinking", thinking: "Plan" },
		{ type: "text", text: "" },
	]);
	provider.push({ type: "thinking_delta", contentIndex: 0, delta: "Plan", partial });
	provider.push({ type: "text_end", contentIndex: 1, content: "", partial });
	await vi.advanceTimersByTimeAsync(150);
	provider.push({ type: "text_delta", contentIndex: 1, delta: "late", partial });
	await vi.advanceTimersByTimeAsync(50);
	expect(onStall).toHaveBeenCalledExactlyOnceWith({ phase: "quiet", elapsedMs: 200 });
	expect(await stream.result()).toMatchObject({ stopReason: "error" });
});

it.each([
	{ type: "text_delta", phase: "active", elapsedMs: 100, block: { type: "text", text: "Draft" } },
	{ type: "thinking_delta", phase: "quiet", elapsedMs: 200, block: { type: "thinking", thinking: "Draft" } },
] as const)(
	"keeps the $phase deadline while structural and empty events arrive",
	async ({ type, phase, elapsedMs, block }) => {
		const { provider, stream, onStall } = await watchedProvider();
		const partial = message([block]);
		provider.push({ type, contentIndex: 0, delta: "Draft", partial });
		await vi.advanceTimersByTimeAsync(elapsedMs - 20);
		const structural = message([block, { type: "thinking", thinking: "" }]);
		provider.push({ type: "thinking_start", contentIndex: 1, partial: structural });
		provider.push({ type: "thinking_delta", contentIndex: 1, delta: "", partial: structural });
		await vi.advanceTimersByTimeAsync(19);
		expect(onStall).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(onStall).toHaveBeenCalledExactlyOnceWith({ phase, elapsedMs });
		expect(await stream.result()).toMatchObject({
			stopReason: "error",
			errorMessage: expect.stringContaining(phase),
		});
	},
);

it("extends the active deadline when another non-empty delta arrives", async () => {
	const { provider, stream, onStall } = await watchedProvider();
	provider.push({
		type: "text_delta",
		contentIndex: 0,
		delta: "Draft",
		partial: message([{ type: "text", text: "Draft" }]),
	});
	await vi.advanceTimersByTimeAsync(90);
	const final = message([{ type: "text", text: "Draft ready" }]);
	provider.push({ type: "text_delta", contentIndex: 0, delta: " ready", partial: final });
	await vi.advanceTimersByTimeAsync(20);
	expect(onStall).not.toHaveBeenCalled();
	provider.push({ type: "done", reason: "stop", message: final });
	expect(await stream.result()).toBe(final);
	await vi.advanceTimersByTimeAsync(1000);
	expect(onStall).not.toHaveBeenCalled();
});

it("counts completion-only tool output once", async () => {
	const { provider, stream, onStall } = await watchedProvider();
	const toolCall = { type: "toolCall" as const, id: "call_1", name: "read_status", arguments: {} };
	const event = { type: "toolcall_end" as const, contentIndex: 0, toolCall, partial: message([toolCall]) };
	provider.push(event);
	await vi.advanceTimersByTimeAsync(90);
	provider.push(event);
	await vi.advanceTimersByTimeAsync(10);
	expect(onStall).toHaveBeenCalledExactlyOnceWith({ phase: "active", elapsedMs: 100 });
	expect(await stream.result()).toMatchObject({ stopReason: "error" });
});

const streamingCall = { type: "toolCall" as const, id: "call_1", name: "execute", arguments: {} };

it("checks the parsed arguments of the active call even when a later call is already in the snapshot", async () => {
	const { provider, stream, onAbort } = await watchedProvider({});
	const call = { ...streamingCall, arguments: { query: "x".repeat(4_097) } };
	const partial = message([call, { ...streamingCall, id: "call_2" }]);
	provider.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(call.arguments), partial });
	provider.push({ type: "done", reason: "toolUse", message: partial });
	expect(await stream.result()).toMatchObject({
		stopReason: "error",
		errorMessage: expect.stringMatching(/^output runaway:/),
	});
	expect(onAbort).toHaveBeenCalledOnce();
});

it.each([
	['{"input":{"value":"', "abcd"],
	['{"code":', "????"],
	['{"code":"done"}', "????"],
])(
	"stops runaway raw tool arguments following %s while the parsed snapshot stays unchanged",
	async (prefix, fragment) => {
		const { provider, stream, onAbort, onStall } = await watchedProvider({
			outputRepetitionRepeats: 3,
			outputRepetitionWindowChars: 4,
		});
		const partial = message([streamingCall, { ...streamingCall, id: "call_2" }]);
		for (const delta of [prefix, ...Array<string>(6).fill(fragment)]) {
			provider.push({ type: "toolcall_delta", contentIndex: 0, delta, partial });
			provider.push({ type: "toolcall_delta", contentIndex: 1, delta: "x", partial });
		}
		await vi.advanceTimersByTimeAsync(1000);
		expect(await stream.result()).toMatchObject({
			stopReason: "error",
			errorMessage: expect.stringMatching(/^output runaway:/),
		});
		expect(onAbort).toHaveBeenCalledOnce();
		expect(onStall).not.toHaveBeenCalled();
	},
);

it.each([false, true])("accepts JSON padding before the idle deadline (coalesced: %s)", async (coalesced) => {
	const { provider, stream, onAbort } = await watchedProvider({
		outputRepetitionRepeats: 3,
		outputRepetitionWindowChars: 4,
	});
	const toolCall = { ...streamingCall, arguments: { code: "done" } };
	const partial = message([toolCall]);
	const chunks = ['{"code":"done"}', ...Array<string>(8).fill("    ")];
	for (const delta of coalesced ? [chunks.join("")] : chunks) {
		provider.push({ type: "toolcall_delta", contentIndex: 0, delta, partial });
	}
	provider.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
	provider.push({ type: "done", reason: "toolUse", message: partial });
	expect(await stream.result()).toBe(partial);
	expect(onAbort).not.toHaveBeenCalled();
});

it("does not extend a tool deadline with sparse JSON padding", async () => {
	const { provider, stream, onStall } = await watchedProvider();
	const partial = message([streamingCall]);
	provider.push({ type: "toolcall_delta", contentIndex: 0, delta: '{"code":"done"}', partial });
	await vi.advanceTimersByTimeAsync(90);
	provider.push({ type: "toolcall_delta", contentIndex: 0, delta: " \n", partial });
	await vi.advanceTimersByTimeAsync(10);
	expect(onStall).toHaveBeenCalledExactlyOnceWith({ phase: "active", elapsedMs: 100 });
	expect(await stream.result()).toMatchObject({ stopReason: "error" });
});

it.each([0, 3])("keeps distinct calls separate with a repetition threshold of %i", async (repeats) => {
	const { provider, stream, onAbort } = await watchedProvider({
		outputRepetitionRepeats: repeats,
		outputRepetitionWindowChars: 4,
	});
	const partial = message([streamingCall, { ...streamingCall, id: "call_2" }]);
	for (const contentIndex of [0, 1, 0, 1]) {
		provider.push({ type: "toolcall_delta", contentIndex, delta: repeats ? "abcd" : "abcd".repeat(4), partial });
		await vi.advanceTimersByTimeAsync(75);
	}
	provider.push({ type: "done", reason: "stop", message: partial });
	expect(await stream.result()).toBe(partial);
	expect(onAbort).not.toHaveBeenCalled();
});

it("settles and aborts the request even if its stall observer throws", async () => {
	const onStall = vi.fn(() => {
		throw new Error("stall observer failed");
	});
	const { stream, onAbort } = await watchedProvider({ onStall });
	await vi.advanceTimersByTimeAsync(1000);
	expect(onStall).toHaveBeenCalledExactlyOnceWith({ phase: "connect", elapsedMs: 1000 });
	expect(onAbort).toHaveBeenCalledExactlyOnceWith(expect.any(StreamStallError));
	expect(await stream.result()).toMatchObject({
		stopReason: "error",
		errorMessage: "stream stalled: no events for 1000ms (connect phase)",
	});
});

it.each(["done", "error"] as const)("forwards the provider's %s event with a repeated final snapshot", async (type) => {
	const { provider, stream, onStall } = await watchedProvider({
		outputRepetitionRepeats: 3,
		outputRepetitionWindowChars: 4,
	});
	const repeated = message([{ type: "text", text: "abcdabcdabcd" }]);
	const final: AssistantMessage =
		type === "done" ? repeated : { ...repeated, stopReason: "error", errorMessage: "provider failure" };
	const terminal: AssistantMessageEvent =
		type === "done" ? { type, reason: "stop", message: final } : { type, reason: "error", error: final };
	provider.push(terminal);
	expect(await stream.result()).toBe(final);
	expect(await stream[Symbol.asyncIterator]().next()).toEqual({ done: false, value: terminal });
	await vi.advanceTimersByTimeAsync(1000);
	expect(onStall).not.toHaveBeenCalled();
});
