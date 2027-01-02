import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import type { ResponseOutputMessage, ResponseStreamEvent } from "openai/resources/responses/responses.js";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { observeHistoryWork, registerProviderMessagePrefix, responsesInputPrefix } from "../src/history-work.ts";
import * as catalog from "../src/models.ts";
import { getModel } from "../src/models.ts";
import { buildOpenAIClientHeaders } from "../src/providers/openai-client.ts";
import { streamOpenAIResponses } from "../src/providers/openai-responses.ts";
import {
	buildResponsesInput,
	convertResponsesMessages,
	processResponsesStream,
} from "../src/providers/openai-responses-shared.ts";
import { buildClampedSimpleOptions, createAssistantMessage } from "../src/providers/provider-runtime.ts";
import {
	isXaiRequestCompressionEnabled,
	wrapXaiRequestFetch,
	XAI_ZSTD_MIN_BYTES,
	xaiConvGroupId,
} from "../src/providers/xai-cli-identity.ts";
import type { Message, Model } from "../src/types.ts";
import { createEmptyUsage } from "../src/usage.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { xaiOAuthProvider } from "../src/utils/oauth/xai.ts";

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

it("streams reasoning summary deltas before part.done and guards delimiter-only prefixes", async () => {
	const reasoning = { type: "reasoning" as const, id: "r1", summary: [] };
	let sawBeforeDone = false;
	const seenDeltas: string[] = [];
	const output = createAssistantMessage({ ...model, reasoning: true });
	const stream = new AssistantMessageEventStream();
	const drain = (async () => {
		for await (const event of stream) {
			if (event.type === "thinking_delta") seenDeltas.push(event.delta);
		}
	})();
	async function* chunks() {
		yield { type: "response.output_item.added", item: reasoning } as unknown as ResponseStreamEvent;
		yield {
			type: "response.reasoning_summary_part.added",
			item_id: "r1",
			output_index: 0,
			summary_index: 0,
			part: { type: "summary_text", text: "" },
		} as ResponseStreamEvent;
		yield { type: "response.reasoning_summary_text.delta", delta: "<!--" } as ResponseStreamEvent;
		yield { type: "response.reasoning_summary_text.delta", delta: " note" } as ResponseStreamEvent;
		yield { type: "response.reasoning_summary_text.delta", delta: " more" } as ResponseStreamEvent;
		await Promise.resolve();
		sawBeforeDone = output.content[0]?.type === "thinking" && output.content[0].thinking === "<!-- note more";
		yield {
			type: "response.reasoning_summary_part.done",
			item_id: "r1",
			output_index: 0,
			summary_index: 0,
			part: { type: "summary_text", text: "<!-- note more" },
		} as ResponseStreamEvent;
		yield {
			type: "response.output_item.done",
			item: { type: "reasoning", id: "r1", summary: [{ type: "summary_text", text: "<!-- note more" }] },
		} as ResponseStreamEvent;
		yield {
			type: "response.completed",
			response: {
				status: "completed",
				output: [{ type: "reasoning", id: "r1", summary: [{ type: "summary_text", text: "<!-- note more" }] }],
			},
		} as ResponseStreamEvent;
	}
	await processResponsesStream(chunks(), output, stream, { ...model, reasoning: true });
	stream.end(output);
	await drain;
	expect(sawBeforeDone).toBe(true);
	expect(seenDeltas).toEqual(["<!-- note", " more", "\n\n"]);
	expect(output.content[0]).toMatchObject({ type: "thinking", thinking: "<!-- note more" });
});

it("suppresses thinking_delta for delimiter-only <!-- --> reasoning summary parts", async () => {
	const reasoning = { type: "reasoning" as const, id: "r2", summary: [] };
	async function* chunks() {
		yield { type: "response.output_item.added", item: reasoning } as unknown as ResponseStreamEvent;
		yield {
			type: "response.reasoning_summary_part.added",
			item_id: "r2",
			output_index: 0,
			summary_index: 0,
			part: { type: "summary_text", text: "" },
		} as ResponseStreamEvent;
		yield { type: "response.reasoning_summary_text.delta", delta: "<!--" } as ResponseStreamEvent;
		yield { type: "response.reasoning_summary_text.delta", delta: " -->" } as ResponseStreamEvent;
		yield {
			type: "response.reasoning_summary_part.done",
			item_id: "r2",
			output_index: 0,
			summary_index: 0,
			part: { type: "summary_text", text: "<!-- -->" },
		} as ResponseStreamEvent;
		yield {
			type: "response.completed",
			response: {
				status: "completed",
				output: [{ type: "reasoning", id: "r2", summary: [{ type: "summary_text", text: "<!-- -->" }] }],
			},
		} as ResponseStreamEvent;
	}
	const output = createAssistantMessage({ ...model, reasoning: true });
	const stream = new AssistantMessageEventStream();
	await processResponsesStream(chunks(), output, stream, { ...model, reasoning: true });
	stream.end(output);
	const deltas: string[] = [];
	for await (const event of stream) {
		if (event.type === "thinking_delta") deltas.push(event.delta);
	}
	expect(deltas).toEqual([]);
});

it("clamps xai/grok-4.7 reasoning 'off' to 'low' instead of falling back to 'high'", () => {
	const grok = getModel("xai", "grok-4.7");
	expect(grok).toBeDefined();
	const { clampedReasoning } = buildClampedSimpleOptions(
		grok!,
		{ apiKey: "unused", reasoning: "off" },
		grok!.defaultThinkingLevel,
	);
	expect(clampedReasoning).toBe("low");
});

it("uses the exact discovered Grok ID on the subscription wire even if the public API lists it under Completions", async () => {
	const id = "grok-5";
	const bundled = {
		...model,
		id,
		provider: "xai",
		api: "openai-completions" as const,
		baseUrl: "https://api.x.ai/v1",
	};
	const lookup = vi.spyOn(catalog, "getModel").mockReturnValue(bundled);
	const credentials = {
		access: "fixture",
		refresh: "",
		expires: 1,
		modelCatalog: [{ id, model_family: "xai", api_backend: "responses", context_window: 256000 }],
	};
	const request = vi
		.fn<typeof fetch>()
		.mockResolvedValue(
			new Response(
				'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n',
				{ headers: { "content-type": "text/event-stream" } },
			),
		);
	vi.stubGlobal("fetch", request);
	try {
		const custom = { ...bundled, baseUrl: "https://local.invalid/v1" };
		const limited = { ...bundled, contextWindow: 8192, maxTokens: 200 };
		for (const definition of [custom, limited]) {
			expect(xaiOAuthProvider.modifyModels!([definition], credentials)).toEqual([definition]);
		}
		const discovered = xaiOAuthProvider.modifyModels!([structuredClone(bundled)], credentials);
		expect(discovered).toHaveLength(1);
		expect(discovered[0].api).toBe("openai-responses");
		const result = await streamOpenAIResponses(
			discovered[0] as Model<"openai-responses">,
			{ messages: [user("Hello")] },
			{ apiKey: "fixture", maxRetries: 0 },
		).result();
		expect(result.stopReason).toBe("stop");
		const [url, init] = request.mock.calls[0];
		expect(String(url)).toBe("https://cli-chat-proxy.grok.com/v1/responses");
		expect(new Headers(init?.headers).get("x-grok-model-override")).toBe(id);
		expect(JSON.parse(String(init?.body)).model).toBe(id);
	} finally {
		lookup.mockRestore();
		vi.unstubAllGlobals();
	}
});

it("aligns xai sampler headers and prompt_cache_key, respects overrides, compresses large bodies with zstd, and records response metadata", async () => {
	const xaiModel: Model<"openai-responses"> = {
		...model,
		provider: "xai",
		id: "grok-4.7",
		baseUrl: "https://cli-chat-proxy.grok.com/v1",
	};
	const overridden = buildOpenAIClientHeaders(xaiModel, "k", {
		context: { messages: [user("hello"), createAssistantMessage(xaiModel), user("next")] },
		session: { id: "derived-key", format: "openai", includeLegacyAffinity: false },
		callerHeaders: {
			"x-grok-conv-id": "caller-override",
			"x-grok-session-id": "session-override",
			"x-grok-conv-group-id": "group-override",
			"x-grok-agent-id": "agent-override",
			"x-grok-turn-idx": "9",
		},
	});
	expect(overridden["x-grok-conv-id"]).toBe("caller-override");
	expect(overridden["x-grok-session-id"]).toBe("session-override");
	expect(overridden["x-grok-conv-group-id"]).toBe("group-override");
	expect(overridden["x-grok-agent-id"]).toBe("agent-override");
	expect(overridden["x-grok-turn-idx"]).toBe("9");

	let capturedHeaders: Headers | undefined;
	let capturedBody: Record<string, unknown> | undefined;
	vi.stubGlobal(
		"fetch",
		vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
			capturedHeaders = new Headers(init?.headers);
			const rawBody =
				init?.body instanceof Uint8Array
					? capturedHeaders.get("content-encoding") === "zstd"
						? zstdDecompressSync(init.body).toString("utf8")
						: Buffer.from(init.body).toString("utf8")
					: String(init?.body ?? "{}");
			capturedBody = JSON.parse(rawBody) as Record<string, unknown>;
			const sse = `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [] } })}\n\n`;
			return new Response(sse, {
				status: 200,
				headers: {
					"content-type": "text/event-stream",
					"x-grok-context-window": "500000",
					"x-grok-max-completion-tokens": "65536",
					"x-models-etag": '"etag-v1"',
				},
			});
		}),
	);
	try {
		for (const proxy of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"]) {
			vi.stubEnv(proxy, undefined);
			vi.stubEnv(proxy.toLowerCase(), undefined);
		}
		vi.stubEnv("GROK_REQUEST_COMPRESSION", undefined);
		vi.stubEnv("GROK_EXTRA_CA_BUNDLE", undefined);
		vi.stubEnv("NODE_EXTRA_CA_CERTS", undefined);
		const rawKey = `grok-cache-${"x".repeat(80)}`;
		const result = await streamOpenAIResponses(
			xaiModel,
			{ messages: [user("hello")] },
			{ apiKey: "k", sessionId: "session-1", promptCacheKey: rawKey, maxRetries: 0 },
		).result();
		expect(result.stopReason).toBe("stop");
		expect(typeof capturedBody?.prompt_cache_key).toBe("string");
		expect(capturedHeaders?.get("x-grok-conv-id")).toBe(capturedBody?.prompt_cache_key);
		expect(capturedHeaders?.get("x-grok-session-id")).toBe(capturedBody?.prompt_cache_key);
		expect(capturedHeaders?.get("x-grok-conv-group-id")).toBe(xaiConvGroupId(String(capturedBody?.prompt_cache_key)));
		expect(capturedHeaders?.get("x-grok-conv-group-id")).not.toBe(capturedBody?.prompt_cache_key);
		expect(capturedHeaders?.get("x-grok-agent-id")).toBeTruthy();
		expect(capturedHeaders?.get("x-grok-req-id")).toBeTruthy();
		expect(capturedHeaders?.get("x-grok-turn-idx")).toBe("1");
		expect(capturedHeaders?.get("traceparent")).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
		expect(capturedHeaders?.get("x-grok-deployment-id")).toBeNull();
		expect(capturedHeaders?.get("x-userid")).toBeNull();
		expect(capturedHeaders?.get("x-grok-user-id")).toBeNull();
		expect(capturedHeaders?.get("x-email")).toBeNull();
		expect(capturedHeaders?.get("x-grok-client-surface")).toBeNull();
		expect(capturedHeaders?.get("x-grok-transient-retry")).toBeNull();
		expect(capturedHeaders?.get("content-encoding")).toBeNull();
		expect(capturedHeaders?.get("session_id")).toBeNull();
		expect(capturedHeaders?.get("x-client-request-id")).toBeNull();
		expect(result.diagnostics?.find((d) => d.type === "xai_response_metadata")?.details).toEqual({
			contextWindow: 500000,
			maxCompletionTokens: 65536,
			modelsEtag: '"etag-v1"',
		});

		await streamOpenAIResponses(
			xaiModel,
			{ messages: [user("hello")] },
			{ apiKey: "k", sessionId: "session-1", promptCacheKey: rawKey, cacheRetention: "none", maxRetries: 0 },
		).result();
		expect(capturedBody?.prompt_cache_key).toBeUndefined();
		expect(capturedHeaders?.get("x-grok-conv-id")).toBeNull();
		expect(capturedHeaders?.get("x-grok-session-id")).toBeNull();
		expect(capturedHeaders?.get("x-grok-conv-group-id")).toBeNull();

		const largePayload = JSON.stringify({ text: "a".repeat(XAI_ZSTD_MIN_BYTES + 2048) });
		const seen: Array<{ headers: Headers; body: unknown }> = [];
		const wrapped = wrapXaiRequestFetch(async (_url, init) => {
			seen.push({ headers: new Headers(init?.headers), body: init?.body });
			return new Response("ok");
		}, xaiModel.baseUrl);
		await wrapped(xaiModel.baseUrl, { method: "POST", body: largePayload });
		await wrapped(xaiModel.baseUrl, { method: "POST", body: '{"small":true}' });
		expect(seen[0]?.headers.get("content-encoding")).toBe("zstd");
		expect(seen[0]?.headers.get("x-grok-transient-retry")).toBeNull();
		expect(seen[0]?.headers.get("traceparent")).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
		expect(seen[1]?.headers.get("traceparent")).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
		expect(seen[1]?.headers.get("traceparent")).not.toBe(seen[0]?.headers.get("traceparent"));
		expect(zstdDecompressSync(seen[0]?.body as Uint8Array).toString("utf8")).toBe(largePayload);
		expect(seen[1]?.headers.get("content-encoding")).toBeNull();
		expect(seen[1]?.headers.get("x-grok-transient-retry")).toBe("1");

		vi.stubEnv("GROK_REQUEST_COMPRESSION", "0");
		expect(isXaiRequestCompressionEnabled(xaiModel.baseUrl)).toBe(false);
		vi.stubEnv("GROK_REQUEST_COMPRESSION", undefined);
		vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:8080");
		expect(isXaiRequestCompressionEnabled(xaiModel.baseUrl)).toBe(false);
		vi.stubEnv("HTTPS_PROXY", undefined);
		vi.stubEnv("NODE_EXTRA_CA_CERTS", "custom-ca.pem");
		expect(isXaiRequestCompressionEnabled(xaiModel.baseUrl)).toBe(false);
	} finally {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	}
});

it("persists the agent ID in the xAI data directory across module instances", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-xai-agent-"));
	vi.resetModules();
	vi.stubEnv("GROK_HOME", dir);
	vi.stubGlobal("crypto", undefined);
	try {
		const firstModule = await import("../src/providers/xai-cli-identity.ts").finally(() => vi.unstubAllGlobals());
		const id = firstModule.xaiAgentId();
		expect(id).toBeTruthy();
		expect(readFileSync(join(dir, "agent_id"), "utf8")).toBe(id);
		vi.resetModules();
		const secondModule = await import("../src/providers/xai-cli-identity.ts");
		expect(secondModule.xaiAgentId()).toBe(id);
		// A malformed file is never used as the identity and is left as it was.
		const malformed = mkdtempSync(join(dir, "malformed-"));
		writeFileSync(join(malformed, "agent_id"), "not-an-id\nsecond line");
		vi.stubEnv("GROK_HOME", malformed);
		vi.resetModules();
		const thirdModule = await import("../src/providers/xai-cli-identity.ts");
		expect(thirdModule.xaiAgentId()).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
		expect(readFileSync(join(malformed, "agent_id"), "utf8")).toBe("not-an-id\nsecond line");
	} finally {
		rmSync(dir, { recursive: true, force: true });
		vi.unstubAllEnvs();
	}
});
