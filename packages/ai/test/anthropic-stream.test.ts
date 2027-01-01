import Anthropic from "@anthropic-ai/sdk";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { observeHistoryWork, registerProviderMessagePrefix } from "../src/history-work.ts";
import { MODELS } from "../src/models.generated.ts";
import { inheritSharedWorkerPrefix, markSharedWorkerPrefix } from "../src/prompt-cache-reservation.ts";
import { streamBedrock } from "../src/providers/amazon-bedrock.ts";
import { streamAnthropic, streamSimpleAnthropic } from "../src/providers/anthropic.ts";
import { cacheBoundaryPrefixKey } from "../src/providers/anthropic-cache-boundary.ts";
import { isAnthropicTemperatureUnsupportedModel } from "../src/providers/anthropic-model-family.ts";
import { registerBuiltInApiProviders } from "../src/providers/register-builtins.ts";
import { buildBaseOptions } from "../src/providers/simple-options.ts";
import {
	getProviderResponseAccount,
	materializeProviderRequest,
	ProviderResponseAccountScope,
	stream,
} from "../src/stream.ts";
import type { Message, Model, ToolCall } from "../src/types.ts";
import { createEmptyUsage } from "../src/usage.ts";

const model: Model<"anthropic-messages"> = {
	id: "local-stream",
	name: "Local stream",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://unused.invalid",
	reasoning: true,
	input: ["text"],
	contextWindow: 1000,
	maxTokens: 100,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const start = { type: "message_start", message: { id: "local", usage: { input_tokens: 2, output_tokens: 0 } } };
function frame(event: { type: string }): string {
	return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** Return headers immediately, but allow a test to hold back the first provider event. */
function streamingResponse(ready?: Promise<void>): Response {
	const body = frame(start) + frame({ type: "message_stop" });
	return new Response(
		ready
			? new ReadableStream({
					async start(controller) {
						await ready;
						controller.enqueue(new TextEncoder().encode(body));
						controller.close();
					},
				})
			: body,
		{ headers: { "content-type": "text/event-stream" } },
	);
}

afterEach(() => vi.unstubAllGlobals());

it("preserves independent routing and continuation identities through simple stream options", () => {
	const identities = {
		sessionId: "shared-session",
		promptCacheKey: "cache-affinity",
		transportSessionId: "worker-session",
	};
	expect(buildBaseOptions(model, identities)).toMatchObject(identities);
});

describe("Anthropic wire stream", () => {
	it.each([
		["Claude Opus 5.5", "simple-high"],
		["Claude Opus 5.5", "simple-off"],
		["Claude Opus 5.5", "explicit-effort"],
		["Claude Opus 5.6", "simple-high"],
		["Claude Opus 5.6", "simple-off"],
		["Claude Opus 5.6", "explicit-effort"],
		["Claude Sonnet 5.6", "simple-high"],
		["Claude Sonnet 5.6", "simple-off"],
		["Claude Sonnet 5.6", "explicit-effort"],
	] as const)("preserves mandatory %s thinking on a custom deployment for %s", async (modelName, route) => {
		const deployment = { ...model, name: modelName };
		const bodies: Record<string, unknown>[] = [];
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			bodies.push(await new Request(input, init).json());
			return new Response(frame(start) + frame({ type: "message_stop" }), {
				headers: { "content-type": "text/event-stream" },
			});
		});
		const options = { apiKey: "local-key", maxTokens: 37, temperature: 0.5 };
		const context = { messages: [] };
		const response =
			route === "explicit-effort"
				? streamAnthropic(deployment, context, { ...options, thinkingEnabled: false, effort: "high" })
				: streamSimpleAnthropic(deployment, context, {
						...options,
						reasoning: route === "simple-high" ? "high" : "off",
					});
		await response.result();
		expect(bodies).toHaveLength(1);
		expect(bodies[0].max_tokens).toBe(37);
		expect(bodies[0]).not.toHaveProperty("temperature");
		if (route === "simple-off") {
			expect(bodies[0]).not.toHaveProperty("thinking");
			expect(bodies[0]).not.toHaveProperty("output_config");
		} else {
			expect(bodies[0].thinking).toMatchObject({ type: "adaptive" });
			expect(bodies[0].output_config).toMatchObject({ effort: "high" });
		}
	});

	it.each(["adapter", "caller"] as const)(
		"checks refusal provenance when the %s owns the SDK client",
		async (owner) => {
			registerBuiltInApiProviders();
			const sent: (string | null)[] = [];
			const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
				const request = new Request(input, init);
				expect(new URL(request.url).origin).toBe(model.baseUrl);
				sent.push(request.headers.get("x-api-key"));
				return Response.json(
					{ type: "error", error: { type: "invalid_request_error", message: "model_not_supported" } },
					{ status: 400 },
				);
			};
			vi.stubGlobal("fetch", fetch);
			vi.stubEnv("ANTHROPIC_CUSTOM_HEADERS", "");
			try {
				const scope = new ProviderResponseAccountScope();
				const client =
					owner === "caller"
						? new Anthropic({ apiKey: "fixture-key-b", authToken: null, baseURL: model.baseUrl, fetch })
						: undefined;
				const response = stream(
					model,
					{ messages: [] },
					scope.bind({
						apiKey: "fixture-key-a",
						providerAccountKey: "anthropic#account-a",
						maxRetries: 0,
						client,
					}),
				);
				const message = scope.project(await response.result());
				expect(sent).toEqual([owner === "caller" ? "fixture-key-b" : "fixture-key-a"]);
				expect(message.errorMessage).toContain("model_not_supported");
				expect(getProviderResponseAccount(message)?.accountKey).toBe(
					owner === "caller" ? undefined : "anthropic#account-a",
				);
			} finally {
				vi.unstubAllEnvs();
			}
		},
	);

	it("uses each rebuilt payload once and preserves caller protocol headers", async () => {
		const sent: unknown[] = [];
		const onPayload = vi.fn((body: unknown) => ({ ...(body as object), max_tokens: 30 + sent.length }));
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			sent.push([request.headers.get("accept"), (await request.json()).max_tokens]);
			if (sent.length === 1)
				return Response.json(
					{ type: "error", error: { type: "authentication_error", message: "retry" } },
					{ status: 401 },
				);
			return new Response(frame(start) + frame({ type: "message_stop" }), {
				headers: { "content-type": "text/event-stream" },
			});
		});
		const result = await streamAnthropic(
			model,
			{ messages: [] },
			{
				apiKey: "fixture-first",
				headers: { accept: "application/x-fixture" },
				maxRetries: 0,
				onPayload,
				onAuthRejection: async () => "fixture-second",
			},
		).result();
		expect(result.stopReason).toBe("stop");
		expect(onPayload).toHaveBeenCalledTimes(2);
		expect(sent).toEqual([
			["application/x-fixture", 30],
			["application/x-fixture", 31],
		]);
	});

	it("keeps followers reserved after headers and hands off when the body fails before message_start", async () => {
		const headersSeen = Promise.withResolvers<void>();
		const encoder = new TextEncoder();
		const failed = Promise.withResolvers<void>();
		let requests = 0;
		vi.stubGlobal("fetch", async () => {
			requests++;
			if (requests === 1) {
				return new Response(
					new ReadableStream({
						start: (controller) => {
							void failed.promise.then(() => controller.enqueue(encoder.encode("event: error\ndata: {}\n\n")));
							void failed.promise.then(() => controller.close());
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				);
			}
			return new Response(frame(start) + frame({ type: "message_stop" }), {
				headers: { "content-type": "text/event-stream" },
			});
		});
		const context: { messages: Message[] } = {
			messages: [
				{ role: "user", timestamp: 1, content: [{ type: "text", text: "shared birth", cacheBoundary: true }] },
			],
		};
		const options = {
			apiKey: "local-key",
			cacheRetention: "short",
			providerAccountKey: "anthropic#handoff",
		} as const;
		const leader = streamAnthropic(model, context, {
			...options,
			onResponse: () => {
				headersSeen.resolve();
			},
		}).result();
		await headersSeen.promise;
		const follower = streamAnthropic(model, context, options).result();
		try {
			// Let the follower reach the reservation while the leader's 2xx body is still pending.
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			expect(requests).toBe(1);
		} finally {
			failed.resolve();
			await Promise.allSettled([leader, follower]);
		}
		expect((await leader).stopReason).toBe("error");
		expect((await follower).stopReason).toBe("stop");
		expect(requests).toBe(2);
	});

	it("reuses history while resolving provisional tool output and preserving historical names", async () => {
		const bodies: { messages: { content: unknown }[] }[] = [];
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			bodies.push(await new Request(input, init).json());
			return new Response(frame(start) + frame({ type: "message_stop" }), {
				headers: { "content-type": "text/event-stream" },
			});
		});
		const options = { apiKey: "local-key", cacheRetention: "short" } as const;
		const tool = (id: string, name: string): ToolCall => ({ type: "toolCall", id, name, arguments: {} });
		const assistant = (content: ToolCall[]): Message => ({
			role: "assistant",
			model: model.id,
			api: model.api,
			provider: model.provider,
			timestamp: 2,
			stopReason: "toolUse",
			usage: createEmptyUsage(),
			content,
		});
		const result = (call: ToolCall): Message => ({
			role: "toolResult",
			toolName: call.name,
			toolCallId: call.id,
			isError: false,
			timestamp: 3,
			content: [{ type: "text", text: call.id }],
		});
		const first = tool("first", "a.b");
		const second = tool("second", "a/b");
		const third = tool("third", second.name);
		const prior: Message[] = [
			{ role: "user", timestamp: 1, content: [{ type: "text", text: "Boundary", cacheBoundary: true }] },
			assistant([first, second]),
			result(first),
		];
		const next = [...prior, result(second), assistant([third]), result(third)];
		Object.freeze(prior);
		Object.freeze(next);
		registerProviderMessagePrefix(prior, undefined, 0);
		registerProviderMessagePrefix(next, prior, prior.length);
		const work = observeHistoryWork(next);

		for (const messages of [prior, next, [...next]]) {
			expect((await streamAnthropic(model, { messages }, options).result()).stopReason).toBe("stop");
		}
		expect(bodies[1]).toEqual(bodies[2]);
		expect(bodies[1]?.messages[1]?.content).toMatchObject([{ name: "a_b" }, { name: "a_b_2" }]);
		expect(bodies[1]?.messages[2]?.content).toMatchObject([
			{ tool_use_id: first.id, content: first.id },
			{ tool_use_id: second.id, content: second.id },
		]);
		expect(bodies[1]?.messages[3]?.content).toMatchObject([{ name: "a_b_2" }]);
		expect(work.wireRowsConverted).toBeLessThan(next.length);
	});

	it.each([1, 2])("balances the tool breakpoint with %i explicit history boundaries", async (boundaryCount) => {
		const bodies: Anthropic.Messages.MessageCreateParams[] = [];
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			bodies.push(await new Request(input, init).json());
			return new Response(frame(start) + frame({ type: "message_stop" }), {
				headers: { "content-type": "text/event-stream" },
			});
		});
		await streamAnthropic(
			model,
			{
				systemPrompt: "Inspect the records.",
				tools: [{ name: "read", description: "Read a record.", parameters: Type.Object({}) }],
				messages: [
					{
						role: "user",
						timestamp: 1,
						content: [
							...Array.from({ length: boundaryCount }, (_, index) => ({
								type: "text" as const,
								text: `Stable block ${index}`,
								cacheBoundary: true as const,
							})),
							{ type: "text", text: "Current request" },
						],
					},
				],
			},
			{ apiKey: "fixture-key", cacheRetention: "long" },
		).result();
		expect(bodies).toHaveLength(1);
		expect(bodies[0]?.system).toMatchObject([{ cache_control: { type: "ephemeral", ttl: "1h" } }]);
		if (boundaryCount === 1) {
			expect(bodies[0]?.tools).toMatchObject([{ cache_control: { type: "ephemeral", ttl: "1h" } }]);
		} else {
			expect(bodies[0]?.tools?.[0]).not.toHaveProperty("cache_control");
		}
		expect(JSON.stringify(bodies[0]).match(/"cache_control":/g)).toHaveLength(4);
	});

	it("publishes seeded content and replaces the signature", async () => {
		const events = [
			start,
			{
				type: "content_block_start",
				index: 0,
				content_block: { type: "thinking", thinking: "seed", signature: "old" },
			},
			{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "new" } },
			{ type: "content_block_stop", index: 0 },
			{ type: "content_block_start", index: 1, content_block: { type: "text", text: "answer" } },
			{ type: "content_block_stop", index: 1 },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
			{ type: "message_stop" },
		];
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockResolvedValue(
					new Response(events.map(frame).join(""), { headers: { "content-type": "text/event-stream" } }),
				),
		);
		const stream = streamAnthropic(model, { messages: [] }, { apiKey: "local-key" });
		const deltas: string[] = [];
		for await (const event of stream) {
			if (event.type === "text_delta" || event.type === "thinking_delta") deltas.push(event.delta);
		}
		const output = await stream.result();
		expect(output.stopReason).toBe("stop");
		expect(deltas).toEqual(["seed", "answer"]);
		expect(output.content[0]).toEqual({ type: "thinking", thinking: "seed", thinkingSignature: "new" });
		expect(output.usage.totalTokens).toBe(5);
	});

	it("flushes the final SSE line with no trailing newline after a split UTF-8 character", async () => {
		const first = { ...start, message: { ...start.message, id: "å" } };
		const wire = frame(first) + frame({ type: "message_stop" }).trimEnd();
		const bytes = new TextEncoder().encode(wire);
		const split = bytes.indexOf(0xc3) + 1;
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes.subarray(0, split));
				controller.enqueue(bytes.subarray(split));
				controller.close();
			},
		});
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(new Response(body, { headers: { "content-type": "text/event-stream" } })),
		);
		const output = await streamAnthropic(model, { messages: [] }, { apiKey: "local-key" }).result();
		expect(output).toMatchObject({ stopReason: "stop", responseId: "å" });
	});

	it.each(["", ":keepalive\n\n", frame(start)])("rejects incomplete streams %j", async (wire) => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(new Response(wire, { headers: { "content-type": "text/event-stream" } })),
		);
		const output = await streamAnthropic(model, { messages: [] }, { apiKey: "local-key" }).result();
		expect(output.stopReason).toBe("error");
		expect(output.errorMessage).toContain("complete message_start/message_stop");
	});

	it("cancels acquired bodies if the response hook fails", async () => {
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			cancel() {
				cancelled = true;
			},
		});
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(new Response(body, { headers: { "content-type": "text/event-stream" } })),
		);
		const output = await streamAnthropic(
			model,
			{ messages: [] },
			{
				apiKey: "local-key",
				onResponse: () => {
					throw new Error("hook failure");
				},
			},
		).result();
		expect(output.stopReason).toBe("error");
		// The stream publishes its terminal error before the enclosing cleanup's awaited microtask.
		await Promise.resolve();
		expect(cancelled).toBe(true);
		expect(body.locked).toBe(false);
	});

	it("preserves shared worker prefix across materializeProviderRequest and certified message clones", async () => {
		const headersSeen = Promise.withResolvers<void>();
		const releaseBody = Promise.withResolvers<void>();
		const respond = vi
			.fn(async () => streamingResponse())
			.mockImplementationOnce(async () => streamingResponse(releaseBody.promise));
		vi.stubGlobal("fetch", respond);
		const messages: Message[] = [{ role: "user", timestamp: 1, content: "shared worker task" }];
		registerProviderMessagePrefix(messages, undefined, 0);
		const tools = [{ name: "tool_search", description: "Search", parameters: Type.Object({}) }];
		const workerContext = {
			systemPrompt: "shared-worker-system-clone-test",
			tools,
			messages,
		};
		markSharedWorkerPrefix(workerContext);
		const redactedMessages = [...messages];
		const redactedContext = { ...workerContext, messages: redactedMessages };
		inheritSharedWorkerPrefix(workerContext, redactedContext);
		const followerContext = materializeProviderRequest(redactedContext, undefined, model).context;
		expect(followerContext).not.toBe(redactedContext);

		const options = {
			apiKey: "local-key",
			cacheRetention: "short",
			providerAccountKey: "anthropic#shared-prefix-clone-test",
		} as const;
		const leader = streamAnthropic(model, workerContext, {
			...options,
			onResponse: () => headersSeen.resolve(),
		}).result();
		await headersSeen.promise;
		const follower = streamAnthropic(model, followerContext, options).result();
		try {
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			expect(respond).toHaveBeenCalledTimes(1);
		} finally {
			releaseBody.resolve();
			await Promise.allSettled([leader, follower]);
		}
		expect((await leader).stopReason).toBe("stop");
		expect((await follower).stopReason).toBe("stop");
		expect(respond).toHaveBeenCalledTimes(2);
	});

	it.each([
		["different accounts", "account-a", "account-b", false],
		["unproven accounts", undefined, undefined, false],
		["empty accounts", "   ", "   ", false],
		["caller-owned client", "account-a", "account-a", true],
	] as const)("avoids sharing cache reservations for %s", async (label, first, second, injected) => {
		const headers = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const respond = vi
			.fn(async () => streamingResponse())
			.mockImplementationOnce(async () => streamingResponse(release.promise));
		vi.stubGlobal("fetch", respond);
		const context = { systemPrompt: label, messages: [{ role: "user" as const, timestamp: 1, content: "hello" }] };
		markSharedWorkerPrefix(context);
		const leader = streamAnthropic(model, context, {
			apiKey: "fixture-a",
			cacheRetention: "short",
			providerAccountKey: first,
			onResponse: () => headers.resolve(),
		}).result();
		await headers.promise;
		const follower = streamAnthropic(model, context, {
			apiKey: "fixture-b",
			cacheRetention: "short",
			providerAccountKey: second,
			client: injected
				? new Anthropic({ apiKey: "fixture-c", authToken: null, baseURL: model.baseUrl, fetch: respond })
				: undefined,
		}).result();
		try {
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			expect(respond).toHaveBeenCalledTimes(2);
		} finally {
			release.resolve();
			await Promise.allSettled([leader, follower]);
		}
		expect((await leader).stopReason).toBe("stop");
		expect((await follower).stopReason).toBe("stop");
	});

	it("scopes the same marked prefix by the effective endpoint", () => {
		const key = (endpoint: string) =>
			cacheBoundaryPrefixKey(
				model,
				{
					model: model.id,
					max_tokens: 10,
					messages: [],
					stream: true,
					system: [{ type: "text", text: "same", cache_control: { type: "ephemeral" } }],
				},
				undefined,
				"account",
				true,
				endpoint,
			);
		expect(key("https://one.invalid")).toBeDefined();
		expect(key("https://one.invalid")).not.toBe(key("https://two.invalid"));
	});

	it("releases the original account before retrying a rejected credential", async () => {
		const retryHeaders = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const respond = vi
			.fn(async () => streamingResponse())
			.mockImplementationOnce(async () =>
				Response.json(
					{ type: "error", error: { type: "authentication_error", message: "rejected" } },
					{ status: 401 },
				),
			)
			.mockImplementationOnce(async () => streamingResponse(release.promise));
		vi.stubGlobal("fetch", respond);
		const context = {
			systemPrompt: "retry-account",
			messages: [{ role: "user" as const, timestamp: 1, content: "hello" }],
		};
		markSharedWorkerPrefix(context);
		const options = {
			apiKey: "fixture-a",
			cacheRetention: "short",
			providerAccountKey: "previous",
			maxRetries: 0,
		} as const;
		const retry = streamAnthropic(model, context, {
			...options,
			onAuthRejection: async () => "fixture-b",
			onResponse: () => retryHeaders.resolve(),
		}).result();
		await retryHeaders.promise;
		const original = streamAnthropic(model, context, options).result();
		try {
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			expect(respond).toHaveBeenCalledTimes(3);
		} finally {
			release.resolve();
			await Promise.allSettled([retry, original]);
		}
		expect((await retry).stopReason).toBe("stop");
		expect((await original).stopReason).toBe("stop");
	});

	it("hands off Anthropic reservation when the leader aborts before message_start without marking warm", async () => {
		const leaderHeaders = Promise.withResolvers<void>();
		const follower1Headers = Promise.withResolvers<void>();
		const releaseFollower1 = Promise.withResolvers<void>();
		let requests = 0;
		vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
			requests++;
			const attempt = requests;
			if (attempt === 1) {
				return new Response(
					new ReadableStream({
						start(controller) {
							init?.signal?.addEventListener(
								"abort",
								() => controller.error(init.signal?.reason ?? new Error("aborted")),
								{ once: true },
							);
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				);
			}
			return streamingResponse(attempt === 2 ? releaseFollower1.promise : undefined);
		});
		const context = {
			systemPrompt: "abort-handoff-no-warm-test",
			messages: [{ role: "user" as const, timestamp: 1, content: "hello" }],
		};
		markSharedWorkerPrefix(context);
		const options = {
			apiKey: "local-key",
			cacheRetention: "short",
			providerAccountKey: "anthropic#abort-handoff-test",
		} as const;
		const leaderController = new AbortController();
		const leader = streamAnthropic(model, context, {
			...options,
			signal: leaderController.signal,
			onResponse: () => leaderHeaders.resolve(),
		}).result();
		await leaderHeaders.promise;
		const follower1 = streamAnthropic(model, context, {
			...options,
			onResponse: () => follower1Headers.resolve(),
		}).result();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		expect(requests).toBe(1);
		leaderController.abort(new Error("leader cancelled before message_start"));
		await follower1Headers.promise;
		const follower2 = streamAnthropic(model, context, options).result();
		try {
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			expect(requests).toBe(2);
		} finally {
			releaseFollower1.resolve();
			await Promise.allSettled([leader, follower1, follower2]);
		}
		expect((await leader).stopReason).toBe("aborted");
		expect((await follower1).stopReason).toBe("stop");
		expect((await follower2).stopReason).toBe("stop");
		expect(requests).toBe(3);
	});
});

describe("Bedrock Claude 5.6 profiles and temperature guard", () => {
	it("classifies unsupported temperature models by ID and display name", () => {
		for (const value of [
			"claude-opus-4-7",
			"claude-opus-4-8",
			"claude-opus-5-5",
			"global.anthropic.claude-opus-5-6",
			"us.anthropic.claude-sonnet-5-6",
			"claude-sonnet-5-5",
			"claude-haiku-5-5",
		]) {
			expect(isAnthropicTemperatureUnsupportedModel(value)).toBe(true);
		}
		expect(isAnthropicTemperatureUnsupportedModel("opaque-id", "Claude Opus 5.6")).toBe(true);
		expect(isAnthropicTemperatureUnsupportedModel("opaque-id", "Claude Sonnet 5.5")).toBe(true);
		for (const value of ["claude-sonnet-4-6", "claude-opus-4-6", "claude-sonnet-5"]) {
			expect(isAnthropicTemperatureUnsupportedModel(value)).toBe(false);
		}
	});

	it("publishes Claude Opus 5.6 and Sonnet 5.6 Bedrock inference profiles with expected pricing and thinking metadata", () => {
		const bedrock = MODELS["amazon-bedrock"];
		const expected = [
			["global.anthropic.claude-opus-5-6", 4, 20, 0.2, 5],
			["anthropic.claude-opus-5-6", 4.4, 22, 0.22, 5.5],
			["us.anthropic.claude-opus-5-6", 4.4, 22, 0.22, 5.5],
			["eu.anthropic.claude-opus-5-6", 4.4, 22, 0.22, 5.5],
			["global.anthropic.claude-sonnet-5-6", 2, 10, 0.1, 2.5],
			["anthropic.claude-sonnet-5-6", 2.2, 11, 0.11, 2.75],
			["us.anthropic.claude-sonnet-5-6", 2.2, 11, 0.11, 2.75],
			["eu.anthropic.claude-sonnet-5-6", 2.2, 11, 0.11, 2.75],
		] as const;
		for (const [id, input, output, cacheRead, cacheWrite] of expected) {
			const entry = bedrock[id];
			expect(entry, id).toMatchObject({
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				defaultThinkingLevel: "medium",
				contextWindow: 1_000_000,
				maxTokens: 128_000,
				cost: { input, output, cacheRead, cacheWrite },
			});
			expect(entry.thinkingLevelMap?.off).toBeNull();
		}
	});

	it.each(["global.anthropic.claude-opus-5-6", "us.anthropic.claude-sonnet-5-6", "global.anthropic.claude-opus-4-7"])(
		"omits inferenceConfig.temperature on Bedrock Converse payloads for %s",
		async (id) => {
			const captured: Record<string, unknown>[] = [];
			const target: Model<"bedrock-converse-stream"> = {
				id,
				name: id,
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1_000_000,
				maxTokens: 128_000,
			};
			const result = await streamBedrock(
				target,
				{ messages: [] },
				{
					temperature: 0.4,
					region: "us-east-1",
					onPayload: (payload) => {
						captured.push(payload as Record<string, unknown>);
						throw new Error("stop-before-network");
					},
				},
			).result();
			expect(result.stopReason).toBe("error");
			expect(captured).toHaveLength(1);
			expect(captured[0].inferenceConfig).not.toHaveProperty("temperature");
		},
	);
});
