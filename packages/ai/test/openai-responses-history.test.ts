import type { ResponseOutputMessage, ResponseStreamEvent } from "openai/resources/responses/responses.js";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { observeHistoryWork, registerProviderMessagePrefix, responsesInputPrefix } from "../src/history-work.ts";
import {
	buildResponsesInput,
	convertResponsesMessages,
	processResponsesStream,
} from "../src/providers/openai-responses-shared.ts";
import { createAssistantMessage } from "../src/providers/provider-runtime.ts";
import type { Message, Model } from "../src/types.ts";
import { createEmptyUsage } from "../src/usage.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";

const model: Model<"openai-responses"> = {
	id: "fixture",
	name: "Fixture",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://unused.invalid",
	input: ["text"],
	reasoning: false,
	contextWindow: 32_000,
	maxTokens: 1_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const providers = new Set(["openai"]);

it("settles items once across item.done and terminal output, including completed-only blocks", async () => {
	const message: ResponseOutputMessage = {
		type: "message",
		id: "m",
		content: [],
		role: "assistant",
		status: "completed",
	};
	const reasoning = { type: "reasoning", id: "r", summary: [{ type: "summary_text", text: "plan" }] };
	const call = { type: "function_call", id: "f", call_id: "c", name: "read", arguments: '{"path":"p"}' };
	async function* chunks() {
		yield { type: "response.output_item.added", item: message } as ResponseStreamEvent;
		yield { type: "response.output_text.delta", delta: "answer" } as ResponseStreamEvent;
		yield { type: "response.refusal.delta", delta: " declined" } as ResponseStreamEvent;
		yield { type: "response.output_item.done", item: message } as ResponseStreamEvent;
		yield {
			type: "response.completed",
			response: { status: "completed", output: [message, reasoning, call] },
		} as ResponseStreamEvent;
	}
	const output = createAssistantMessage(model);
	const stream = new AssistantMessageEventStream();
	await processResponsesStream(chunks(), output, stream, model);
	stream.end(output);
	const events: string[] = [];
	for await (const event of stream) {
		if ("contentIndex" in event) events.push(`${event.type}:${event.contentIndex}`);
	}
	expect(events).toEqual([
		"text_start:0",
		"text_delta:0",
		"text_delta:0",
		"text_end:0",
		"thinking_start:1",
		"thinking_end:1",
		"toolcall_start:2",
		"toolcall_end:2",
	]);
	expect(output.stopReason).toBe("toolUse");
	expect(message.content).toEqual([
		{ type: "output_text", text: "answer", annotations: [] },
		{ type: "refusal", refusal: " declined" },
	]);
	expect(output.content).toMatchObject([
		{ text: "answer declined" },
		{ thinking: "plan" },
		{ id: "c|f", arguments: { path: "p" } },
	]);
});

function owned(messages: Message[], previous?: Message[], count = previous?.length ?? 0): Message[] {
	Object.freeze(messages);
	registerProviderMessagePrefix(messages, previous, count);
	return messages;
}

function render(messages: Message[], reuseAcceptedPrefix = true) {
	return convertResponsesMessages(model, { messages }, providers, { reuseAcceptedPrefix });
}

const user = (text: string): Message => ({ role: "user", content: text, timestamp: 1 });
const result = (text: string): Message => ({
	role: "toolResult",
	toolName: "lookup",
	toolCallId: "call_1",
	isError: false,
	content: [{ type: "text", text }],
	timestamp: 3,
});

it("retains a Responses predecessor through speculative conversion and a failed retry with provisional tool output", () => {
	let armed = false;
	const untouched = new Proxy(user("old"), {
		get(target, property, receiver) {
			if (armed) throw new Error("Read an already accepted row");
			return Reflect.get(target, property, receiver);
		},
	});
	const root = owned([
		untouched,
		{
			role: "assistant",
			provider: model.provider,
			model: model.id,
			api: model.api,
			stopReason: "toolUse",
			usage: createEmptyUsage(),
			timestamp: 2,
			content: [{ type: "toolCall", id: "call_1", name: "lookup", arguments: {} }],
		},
	]);
	const first = render(root);
	expect(Object.isFrozen(first)).toBe(true);
	expect(Object.isFrozen(first.at(-1))).toBe(true);
	expect(first.at(-1)).toMatchObject({ type: "function_call_output", call_id: "call_1" });
	const rejected = owned([...root, result("speculative")], root);
	const broken = owned(
		[
			...root,
			new Proxy(result("failed"), {
				get() {
					throw new Error("Tail conversion failed");
				},
			}),
		],
		root,
	);
	const retry = owned([...root, result("actual")], root);
	const work = observeHistoryWork(retry);
	armed = true;
	expect(render(rejected).at(-1)).toMatchObject({ output: "speculative" });
	expect(() => render(broken)).toThrow("Tail conversion failed");
	const final = render(retry);
	armed = false;

	expect(final[0]).toBe(first[0]);
	expect(final.at(-1)).toMatchObject({ output: "actual" });
	expect(responsesInputPrefix(final)).toMatchObject({ count: first.length - 1 });
	expect(responsesInputPrefix(final)?.previous).toBe(first);
	expect(work.wireRowsConverted).toBe(1);
	expect(work.oldRowsRead).toBe(0);
	expect(final).toEqual(render(retry, false));
	expect(Object.isFrozen(render(retry, false))).toBe(false);
});

it("clamps predecessor evidence when a speculative fork rewinds older rows", () => {
	const base = owned([user("prefix"), user("second")]);
	const original = render(base);
	render(owned([base[0]!, user("replacement")], base, 1));
	const requested = owned([...base, user("tail")], base);
	const work = observeHistoryWork(requested);
	const restored = render(requested);

	expect(responsesInputPrefix(restored)?.previous).toBe(original);
	expect(responsesInputPrefix(restored)?.count).toBe(1);
	expect(restored[0]).toBe(original[0]);
	expect(restored).toEqual(render(requested, false));
	expect(work.oldRowsRead).toBe(1);
});

it.each(["openai", "xai-cli"] as const)("keeps retired tool aliases out of the %s response decoder", (format) => {
	const previous = createAssistantMessage(model, { stopReason: "toolUse" });
	previous.content.push({ type: "toolCall", id: "call_1", name: "lookup/path", arguments: {} });
	const context = {
		messages: [previous],
		systemPrompt: "Use the lookup tool.",
		tools: [{ name: "lookup.path", description: "Lookup", parameters: Type.Object({}) }],
	};
	const { prompt, tools, limits, toolNameMap } = buildResponsesInput(
		model,
		context,
		{ temperature: 0, maxTokens: 42 },
		providers,
		format,
	);
	expect(prompt.input).toContainEqual(expect.objectContaining({ type: "function_call", name: "lookup_path_2" }));
	expect(toolNameMap.toOriginalName("lookup_path_2")).toBe("lookup_path_2");
	expect(toolNameMap.toOriginalName("lookup_path")).toBe("lookup.path");
	expect(limits).toEqual({ temperature: 0, max_output_tokens: 42 });
	expect(prompt.instructions).toBe(format === "xai-cli" ? undefined : context.systemPrompt);
	if (format === "xai-cli") expect(tools?.[0]).not.toHaveProperty("strict");
	else expect(tools?.[0]).toHaveProperty("strict", false);
});
