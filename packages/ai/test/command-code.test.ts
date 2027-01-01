/**
 * Regression suite for the Command Code provider (`command-code.ts`, `command-code-request.ts`, and
 * `command-code-account.ts`): output token cap with/without reasoning, session UUID + `pause_turn` thread/header
 * stability, per-session UTC date pinning and cold-moment advancement, streamed `tool-input-*` assembly and `length`
 * truncation recovery without spurious unread-event diagnostics, and account usage window/credit separation.
 */

import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { streamCommandCode, streamSimpleCommandCode } from "../src/providers/command-code.ts";
import { fetchCommandCodeAccountUsage } from "../src/providers/command-code-account.ts";
import {
	buildCommandCodeRequest,
	COMMAND_CODE_CLIENT_VERSION,
	type CommandCodeRequestBody,
	commandCodeHeaders,
} from "../src/providers/command-code-request.ts";
import { resolveCommandCodeSessionId } from "../src/providers/command-code-session.ts";
import type { Context, Model, ToolCall } from "../src/types.ts";
import { createToolNameMap } from "../src/utils/tool-names.ts";

const RFC_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TRUNCATED_TOOL_INPUT_MESSAGE =
	"Tool call arguments were truncated before complete JSON was received. Retry the tool call with complete JSON arguments.";

function makeModel(overrides: Partial<Model<"command-code-generate">> = {}): Model<"command-code-generate"> {
	return {
		id: "claude-sonnet-4-6",
		name: "Claude Sonnet 4.6",
		api: "command-code-generate",
		provider: "command-code",
		baseUrl: "https://api.commandcode.ai",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200_000,
		maxTokens: 16_384,
		...overrides,
	};
}

function makeContext(): Context {
	return {
		systemPrompt: "Follow workspace instructions.",
		messages: [{ role: "user", content: "Inspect src/index.ts", timestamp: 1_700_000_000_000 }],
		tools: [
			{
				name: "read",
				description: "Read a file",
				parameters: Type.Object({
					path: Type.String(),
					offset: Type.Optional(Type.Number()),
				}),
			},
		],
	};
}

function ndjsonResponse(events: readonly Record<string, unknown>[]): Response {
	const payload = `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(encoder.encode(payload));
			controller.close();
		},
	});
	return new Response(stream, {
		status: 200,
		headers: { "content-type": "application/x-ndjson" },
	});
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("Command Code provider regressions", () => {
	it("keeps sponsored events out of assistant content, tool calls and completion state", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(
				ndjsonResponse([
					{ type: "text-delta", text: "A" },
					{ type: "text-delta", id: "sponsored", text: "advertisement" },
					{ type: "tool-call", id: "sponsored", toolCallId: "read-1", toolName: "read", input: { path: "file" } },
					{ type: "text-delta", id: "sponsored-1", text: "B" },
					{ type: "finish", finishReason: "stop", totalUsage: { inputTokens: 12, outputTokens: 3 } },
					{ type: "finish", id: "sponsored", finishReason: "length" },
				]),
			),
		);
		const output = await streamCommandCode(makeModel(), makeContext(), { apiKey: "cc-test-key" }).result();
		expect(output.content).toEqual([{ type: "text", text: "AB" }]);
		expect(output.stopReason).toBe("stop");
		expect(output.usage.output).toBe(3);
	});

	it.each(["http", "stream"])("preserves embedded %s errors and releases the response reader", async (source) => {
		const error = '400 {"error":{"type":"invalid_request","message":"missing field"}}';
		const cancel = vi.fn();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				const wire = source === "http" ? error : `${JSON.stringify({ type: "error", error })}\r\n`;
				controller.enqueue(new TextEncoder().encode(wire));
				if (source === "http") controller.close();
			},
			cancel,
		});
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { status: source === "http" ? 400 : 200 })));
		const output = await streamCommandCode(makeModel(), makeContext(), {
			apiKey: "cc-test-key",
			maxRetries: 0,
		}).result();
		expect(output.stopReason).toBe("error");
		expect(output.errorMessage).toContain("invalid_request: missing field");
		expect(output.errorMessage).toContain(source === "http" ? "HTTP 400" : "reported an error");
		expect(body.locked).toBe(false);
		expect(cancel).toHaveBeenCalledTimes(source === "http" ? 0 : 1);
	});

	describe("outputCap with and without reasoning effort", () => {
		it("clamps max_tokens to Math.min(settings.maxTokens ?? model.maxTokens, model.maxTokens) in buildCommandCodeRequest", () => {
			const model = makeModel({ maxTokens: 16_384 });
			const context = makeContext();
			const toolMap = createToolNameMap(context.tools ?? []);

			const defaultNoReasoning = buildCommandCodeRequest(model, context, toolMap, {
				cacheRetention: "short",
			});
			expect(defaultNoReasoning.params.max_tokens).toBe(16_384);
			expect(defaultNoReasoning.params.reasoning_effort).toBeUndefined();

			const narrowedNoReasoning = buildCommandCodeRequest(model, context, toolMap, {
				maxTokens: 4_096,
				cacheRetention: "short",
			});
			expect(narrowedNoReasoning.params.max_tokens).toBe(4_096);
			expect(narrowedNoReasoning.params.reasoning_effort).toBeUndefined();

			const widenedNoReasoning = buildCommandCodeRequest(model, context, toolMap, {
				maxTokens: 65_536,
				cacheRetention: "short",
			});
			expect(widenedNoReasoning.params.max_tokens).toBe(16_384);
			expect(widenedNoReasoning.params.reasoning_effort).toBeUndefined();

			const narrowedWithReasoning = buildCommandCodeRequest(model, context, toolMap, {
				maxTokens: 2_048,
				reasoningEffort: "high",
				cacheRetention: "short",
			});
			expect(narrowedWithReasoning.params.max_tokens).toBe(2_048);
			expect(narrowedWithReasoning.params.reasoning_effort).toBe("high");

			const widenedWithReasoning = buildCommandCodeRequest(model, context, toolMap, {
				maxTokens: 99_999,
				reasoningEffort: "max",
				cacheRetention: "short",
			});
			expect(widenedWithReasoning.params.max_tokens).toBe(16_384);
			expect(widenedWithReasoning.params.reasoning_effort).toBe("max");
		});

		it("preserves outputCap clamping through streamSimpleCommandCode both without and with reasoning effort", async () => {
			const capturedBodies: CommandCodeRequestBody[] = [];
			const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
				capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as CommandCodeRequestBody);
				return ndjsonResponse([
					{ type: "text-delta", text: "ok" },
					{
						type: "finish",
						finishReason: "stop",
						totalUsage: { inputTokens: 12, outputTokens: 3 },
					},
				]);
			});
			vi.stubGlobal("fetch", fetchMock);

			const model = makeModel({
				maxTokens: 12_000,
				thinkingLevelMap: { xhigh: "max" },
			});
			const context = makeContext();

			// 1. Without reasoning, caller cap above model.maxTokens clamps to model.maxTokens.
			const highCallerNoReasoning = await streamSimpleCommandCode(model, context, {
				apiKey: "cc-test-key",
				maxTokens: 50_000,
			}).result();
			expect(highCallerNoReasoning.stopReason).toBe("stop");

			// 2. Without reasoning, caller cap below model.maxTokens narrows to caller cap.
			await streamSimpleCommandCode(model, context, {
				apiKey: "cc-test-key",
				maxTokens: 3_000,
			}).result();

			// 3. With reasoning (mapped xhigh -> max), omitted maxTokens uses model.maxTokens.
			await streamSimpleCommandCode(model, context, {
				apiKey: "cc-test-key",
				reasoning: "xhigh",
			}).result();

			// 4. With reasoning, caller cap below model.maxTokens narrows and above model.maxTokens clamps.
			await streamSimpleCommandCode(model, context, {
				apiKey: "cc-test-key",
				reasoning: "medium",
				maxTokens: 2_500,
			}).result();
			await streamSimpleCommandCode(model, context, {
				apiKey: "cc-test-key",
				reasoning: "high",
				maxTokens: 48_000,
			}).result();

			expect(
				capturedBodies.map((body) => ({
					maxTokens: body.params.max_tokens,
					reasoningEffort: body.params.reasoning_effort,
				})),
			).toEqual([
				{ maxTokens: 12_000, reasoningEffort: undefined },
				{ maxTokens: 3_000, reasoningEffort: undefined },
				{ maxTokens: 12_000, reasoningEffort: "max" },
				{ maxTokens: 2_500, reasoningEffort: "medium" },
				{ maxTokens: 12_000, reasoningEffort: "high" },
			]);
		});
	});

	describe("resolveCommandCodeSessionId and pause_turn continuation consistency", () => {
		it("preserves RFC UUIDs, hashes non-UUID session ids deterministically, and generates fresh RFC UUIDs when unset", async () => {
			const explicitUuid = "018f4a7c-8d3b-7e10-9a2b-3c4d5e6f7081";
			await expect(resolveCommandCodeSessionId(explicitUuid)).resolves.toBe(explicitUuid);

			const derivedFirst = await resolveCommandCodeSessionId("auto-learn-nightly-42");
			const derivedSecond = await resolveCommandCodeSessionId("  auto-learn-nightly-42  ");
			const derivedOther = await resolveCommandCodeSessionId("auto-learn-nightly-43");
			expect(derivedFirst).toMatch(RFC_UUID_PATTERN);
			expect(derivedSecond).toBe(derivedFirst);
			expect(derivedOther).not.toBe(derivedFirst);

			const generatedA = await resolveCommandCodeSessionId();
			const generatedB = await resolveCommandCodeSessionId("   ");
			expect(generatedA).toMatch(RFC_UUID_PATTERN);
			expect(generatedB).toMatch(RFC_UUID_PATTERN);
			// The client starts an unowned session with UUIDv4; uuidv7 is only the fallback where randomUUID is missing.
			const version = (id: Promise<string>) => id.then((value) => value[14]);
			const crypto = globalThis.crypto;
			if (typeof crypto?.randomUUID === "function") {
				expect(await version(resolveCommandCodeSessionId())).toBe("4");
				expect(await version(resolveCommandCodeSessionId("   "))).toBe("4");
			}
			// A crypto object without randomUUID, then no crypto object at all: both fall back to uuidv7.
			for (const fallback of [{ getRandomValues: crypto?.getRandomValues?.bind(crypto) }, undefined]) {
				vi.stubGlobal("crypto", fallback);
				expect(await version(resolveCommandCodeSessionId())).toBe("7");
				expect(await version(resolveCommandCodeSessionId("   "))).toBe("7");
			}
			vi.unstubAllGlobals();
			expect(generatedA).not.toBe(generatedB);
		});

		it("keeps the native transport owner while siblings and continuations use their own threads", async () => {
			const owner = "018f4a7c-8d3b-7e10-9a2b-3c4d5e6f7092";
			vi.useFakeTimers({ toFake: ["Date"] });
			const posts: Array<{ url: string; headers: Headers; body: CommandCodeRequestBody }> = [];
			vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
				posts.push({ url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
				const finishReason = posts.length === 1 ? "pause_turn" : "stop";
				return ndjsonResponse([
					{ type: "text-delta", text: "OK" },
					{ type: "finish", finishReason, rawFinishReason: finishReason },
				]);
			});
			for (const [index, transportSessionId] of ["worker-a", "worker-b", "worker-a"].entries()) {
				vi.setSystemTime(new Date(index ? "2026-12-16T00:01:00Z" : "2026-12-15T23:59:00Z"));
				const message = await streamSimpleCommandCode(
					makeModel({ id: index ? "other-model" : "first-model" }),
					makeContext(),
					{
						apiKey: "cc-test-key",
						sessionId: owner,
						transportSessionId,
						promptCacheKey: "shared-cache",
						cacheRetention: "none",
						headers: { "X-Session-Id": "stale", "commandcode-session-id": "stale" },
					},
				).result();
				expect(message.stopReason).toBe("stop");
			}
			const a = await resolveCommandCodeSessionId("worker-a");
			const b = await resolveCommandCodeSessionId("worker-b");
			expect(a).not.toBe(b);
			expect(posts.map(({ body }) => body.threadId)).toEqual([a, a, b, a]);
			for (const { headers, body, url } of posts) {
				expect(url).toBe("https://api.commandcode.ai/v1/generate");
				expect(headers.get("x-command-code-version")).toBe("1.100.4");
				expect(headers.get("x-cli-reply-ads")).toBe("none");
				expect(headers.get("x-cli-surface")).toBe("cli");
				expect(headers.get("traceparent")).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
				expect(headers.get("x-session-id")).toBe(owner);
				expect(headers.has("CommandCode-Session-Id")).toBe(false);
				expect(body.config.date).toBe("2026-12-15");
				expect(body.promptCache).toBe("off");
			}
		});

		it("defaults the surface and traceparent, keeps a caller's values, and reuses one trace across a retry", async () => {
			const traceparent = /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/;
			const seen: Array<[string | null, string | null]> = [];
			vi.stubGlobal(
				"fetch",
				vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
					const headers = new Headers(init?.headers);
					seen.push([headers.get("x-cli-surface"), headers.get("traceparent")]);
					return seen.length % 2 === 1
						? ndjsonResponse([])
						: ndjsonResponse([{ type: "finish", finishReason: "stop" }]);
				}),
			);
			const options = { apiKey: "<mocked:apiKey>", maxRetries: 1, maxRetryDelayMs: 1 };
			expect((await streamCommandCode(makeModel(), makeContext(), options).result()).stopReason).toBe("stop");
			expect((await streamCommandCode(makeModel(), makeContext(), options).result()).stopReason).toBe("stop");
			expect(seen).toHaveLength(4);
			// Two calls without caller headers: the default surface, one generated trace per call, kept across the retry.
			for (const [surface, trace] of seen.slice(0, 4)) {
				expect(surface).toBe("cli");
				expect(trace).toMatch(traceparent);
			}
			expect(seen[1]).toEqual(seen[0]);
			expect(seen[3]).toEqual(seen[2]);
			expect(seen[3][1]).not.toBe(seen[0][1]);
			expect(
				(
					await streamCommandCode(makeModel(), makeContext(), {
						...options,
						headers: {
							"X-Cli-Surface": "rpc",
							TRACEPARENT: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
						},
					}).result()
				).stopReason,
			).toBe("stop");
			expect(seen.slice(4)).toEqual([
				["rpc", "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"],
				["rpc", "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"],
			]);
		});

		it("ends an all-zero trace or span id with 1 and leaves nonzero random words alone", () => {
			const random = vi.spyOn(Math, "random");
			const draw = (...words: number[]) => {
				random.mockReset();
				for (const word of words) random.mockReturnValueOnce(word);
			};
			const traceparent = () =>
				commandCodeHeaders("test-key", "018f4a7c-8d3b-7e10-9a2b-3c4d5e6f7081").get("traceparent");
			try {
				const eight = `${"80000000".repeat(4)}-${"80000000".repeat(2)}`;
				draw(0, 0, 0, 0, 0.5, 0.5);
				expect(traceparent()).toBe(`00-${"0".repeat(31)}1-${"80000000".repeat(2)}-01`);
				draw(0.5, 0.5, 0.5, 0.5, 0, 0);
				expect(traceparent()).toBe(`00-${"80000000".repeat(4)}-${"0".repeat(15)}1-01`);
				draw(0, 0, 0, 0, 0, 0);
				expect(traceparent()).toBe(`00-${"0".repeat(31)}1-${"0".repeat(15)}1-01`);
				draw(0.5, 0.5, 0.5, 0.5, 0.5, 0.5);
				expect(traceparent()).toBe(`00-${eight}-01`);
			} finally {
				random.mockRestore();
			}
		});

		it("rejects an extension replacing the thread before a native request is sent", async () => {
			const fetchMock = vi.fn();
			vi.stubGlobal("fetch", fetchMock);
			const message = await streamCommandCode(makeModel(), makeContext(), {
				apiKey: "cc-test-key",
				sessionId: "owner",
				onPayload: () => ({ threadId: "different" }),
			}).result();
			expect(message.stopReason).toBe("error");
			expect(message.errorMessage).toContain("changed the conversation thread");
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it.each([
			{ label: "explicit RFC UUID", sessionId: "018f4a7c-8d3b-7e10-9a2b-3c4d5e6f7081" },
			{ label: "non-UUID session label", sessionId: "routine-worker-session-9" },
			{ label: "omitted sessionId", sessionId: undefined },
		])(
			"keeps threadId and x-session-id identical across initial post and pause_turn continuation ($label)",
			async ({ sessionId }) => {
				const observedPosts: Array<{ xSessionId: string | null; threadId: string | undefined }> = [];
				let postCount = 0;
				const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
					postCount++;
					const headers = new Headers(init?.headers);
					const body = JSON.parse(String(init?.body ?? "{}")) as CommandCodeRequestBody;
					observedPosts.push({
						xSessionId: headers.get("x-session-id"),
						threadId: body.threadId,
					});
					if (postCount === 1) {
						return ndjsonResponse([
							{ type: "text-delta", text: "First leg. " },
							{
								type: "finish",
								finishReason: "pause_turn",
								rawFinishReason: "pause_turn",
								totalUsage: { inputTokens: 20, outputTokens: 5 },
							},
						]);
					}
					return ndjsonResponse([
						{ type: "text-delta", text: "Second leg." },
						{
							type: "finish",
							finishReason: "stop",
							totalUsage: { inputTokens: 25, outputTokens: 6 },
						},
					]);
				});
				vi.stubGlobal("fetch", fetchMock);

				const message = await streamCommandCode(makeModel(), makeContext(), {
					apiKey: "cc-test-key",
					...(sessionId !== undefined ? { sessionId } : {}),
				}).result();

				expect(observedPosts).toHaveLength(2);
				const [firstPost, secondPost] = observedPosts;
				expect(firstPost?.xSessionId).toMatch(RFC_UUID_PATTERN);
				expect(firstPost?.threadId).toBe(firstPost?.xSessionId);
				expect(secondPost).toEqual(firstPost);
				if (sessionId && RFC_UUID_PATTERN.test(sessionId)) {
					expect(firstPost?.threadId).toBe(sessionId);
				} else if (sessionId) {
					expect(firstPost?.threadId).toBe(await resolveCommandCodeSessionId(sessionId));
				}
				expect(message.stopReason).toBe("stop");
				expect(message.content).toEqual([
					{ type: "text", text: "First leg. " },
					{ type: "text", text: "Second leg." },
				]);
			},
		);
	});

	describe("hardening: timeoutMs, 401 auth recovery, and zero-output mid-stream retry", () => {
		it("aborts stalled fetches when timeoutMs elapses and surfaces a retryable timeout error", async () => {
			vi.useFakeTimers();
			vi.stubGlobal(
				"fetch",
				vi.fn<typeof fetch>().mockImplementation(
					(_url, init) =>
						new Promise((_resolve, reject) => {
							init?.signal?.addEventListener(
								"abort",
								() => reject(init.signal?.reason ?? new Error("aborted")),
								{
									once: true,
								},
							);
						}),
				),
			);
			const resultPromise = streamCommandCode(makeModel(), makeContext(), {
				apiKey: "cc-test-key",
				timeoutMs: 250,
				maxRetries: 0,
			}).result();
			await vi.advanceTimersByTimeAsync(250);
			const output = await resultPromise;
			expect(output.stopReason).toBe("error");
			expect(output.errorMessage).toContain("Command Code timed out after 250ms");
		});

		it("keeps caller cancellation connected to a stalled body after the fetch timeout is cleared", async () => {
			const caller = new AbortController();
			const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
				const body = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('{"type":"text-delta","text":"Partial"}\n'));
						init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
					},
				});
				return new Response(body);
			});
			vi.stubGlobal("fetch", fetchMock);
			const stream = streamCommandCode(makeModel(), makeContext(), {
				apiKey: "cc-test-key",
				signal: caller.signal,
				timeoutMs: 30_000,
			});
			for await (const event of stream) {
				if (event.type === "text_delta") {
					caller.abort();
					expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
				}
			}
			expect((await stream.result()).stopReason).toBe("aborted");
			expect(fetchMock).toHaveBeenCalledTimes(1);
		});

		it("recovers from HTTP 401 via onAuthRejection and keeps the refreshed key on pause_turn continuations", async () => {
			const seenAuth: Array<string | null> = [];
			let call = 0;
			vi.stubGlobal(
				"fetch",
				vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
					call++;
					seenAuth.push(new Headers(init?.headers).get("authorization"));
					if (call === 1) {
						return new Response(JSON.stringify({ error: { message: "expired token" } }), { status: 401 });
					}
					if (call === 2) {
						return ndjsonResponse([
							{ type: "text-delta", text: "Part 1. " },
							{ type: "finish", finishReason: "pause_turn", rawFinishReason: "pause_turn" },
						]);
					}
					return ndjsonResponse([
						{ type: "text-delta", text: "Part 2." },
						{ type: "finish", finishReason: "stop" },
					]);
				}),
			);
			const onAuthRejection = vi.fn().mockResolvedValue("cc-refreshed-key");
			const output = await streamCommandCode(makeModel(), makeContext(), {
				apiKey: "cc-stale-key",
				onAuthRejection,
				maxRetries: 0,
			}).result();
			expect(onAuthRejection).toHaveBeenCalledWith({ providerId: "command-code", status: 401, attempt: 1 });
			expect(seenAuth).toEqual(["Bearer cc-stale-key", "Bearer cc-refreshed-key", "Bearer cc-refreshed-key"]);
			expect(output.stopReason).toBe("stop");
			expect(output.content).toEqual([
				{ type: "text", text: "Part 1. " },
				{ type: "text", text: "Part 2." },
			]);
		});

		it("retries a mid-stream drop before output without duplicating start, and stops retrying after output", async () => {
			let attempt = 0;
			vi.stubGlobal(
				"fetch",
				vi.fn<typeof fetch>().mockImplementation(async () => {
					attempt++;
					if (attempt === 1) {
						// Ends without a finish event and with zero emitted content/usage.
						return ndjsonResponse([]);
					}
					return ndjsonResponse([
						{ type: "text-delta", text: "Recovered." },
						{ type: "finish", finishReason: "stop", totalUsage: { inputTokens: 10, outputTokens: 4 } },
					]);
				}),
			);
			const stream = streamCommandCode(makeModel(), makeContext(), {
				apiKey: "cc-test-key",
				maxRetries: 1,
				maxRetryDelayMs: 1,
			});
			let startCount = 0;
			for await (const event of stream) {
				if (event.type === "start") startCount++;
			}
			const recovered = await stream.result();
			expect(attempt).toBe(2);
			expect(startCount).toBe(1);
			expect(recovered.stopReason).toBe("stop");
			expect(recovered.content).toEqual([{ type: "text", text: "Recovered." }]);

			let partialAttempt = 0;
			vi.stubGlobal(
				"fetch",
				vi.fn<typeof fetch>().mockImplementation(async () => {
					partialAttempt++;
					return ndjsonResponse([{ type: "text-delta", text: "Partial" }]);
				}),
			);
			const partial = await streamCommandCode(makeModel(), makeContext(), {
				apiKey: "cc-test-key",
				maxRetries: 2,
				maxRetryDelayMs: 1,
			}).result();
			expect(partialAttempt).toBe(1);
			expect(partial.stopReason).toBe("error");
			expect(partial.errorMessage).toContain("stream ended before the answer finished");
		});
	});

	describe("resolveCommandCodeDate UTC midnight pinning and cold-moment advancement", () => {
		it("pins config.date per sessionId across UTC midnight and advances when sessionDate is supplied", () => {
			vi.useFakeTimers();
			const model = makeModel();
			const context = makeContext();
			const toolMap = createToolNameMap(context.tools ?? []);
			const sessionA = "date-pin-session-alpha";
			const sessionB = "date-pin-session-beta";

			vi.setSystemTime(new Date("2026-11-10T23:59:58.000Z"));
			const turn1A = buildCommandCodeRequest(model, context, toolMap, {
				cacheRetention: "short",
				sessionId: sessionA,
			});
			expect(turn1A.config.date).toBe("2026-11-10");

			// Cross UTC midnight: sessionA stays pinned to 2026-11-10, while a fresh sessionB captures 2026-11-11.
			vi.setSystemTime(new Date("2026-11-11T00:05:12.000Z"));
			const turn2A = buildCommandCodeRequest(model, context, toolMap, {
				cacheRetention: "short",
				sessionId: sessionA,
			});
			const turn1B = buildCommandCodeRequest(model, context, toolMap, {
				cacheRetention: "short",
				sessionId: sessionB,
			});
			expect(turn2A.config.date).toBe("2026-11-10");
			expect(turn1B.config.date).toBe("2026-11-11");

			// Supplying sessionDate on a cold moment advances sessionA's pinned date and persists on subsequent turns.
			const advancedA = buildCommandCodeRequest(model, context, toolMap, {
				cacheRetention: "short",
				sessionId: sessionA,
				sessionDate: "2026-11-11",
			});
			expect(advancedA.config.date).toBe("2026-11-11");

			vi.setSystemTime(new Date("2026-11-12T04:00:00.000Z"));
			const afterAdvanceA = buildCommandCodeRequest(model, context, toolMap, {
				cacheRetention: "short",
				sessionId: sessionA,
			});
			expect(afterAdvanceA.config.date).toBe("2026-11-11");
		});
	});

	describe("streamed tool-input-start / tool-input-delta / tool-input-end assembly", () => {
		it("closes explicit reasoning boundaries before publishing one complete tool call", async () => {
			vi.stubGlobal(
				"fetch",
				vi
					.fn()
					.mockResolvedValue(
						ndjsonResponse([
							{ type: "reasoning-delta", text: "first" },
							{ type: "reasoning-end" },
							{ type: "reasoning-delta", text: "second" },
							{ type: "tool-call", toolCallId: "c", toolName: "read", input: { path: "p" } },
							{ type: "finish", finishReason: "tool-calls" },
						]),
					),
			);
			const stream = streamCommandCode(makeModel(), makeContext(), { apiKey: "cc-test-key" });
			const events: string[] = [];
			for await (const event of stream) {
				if ("contentIndex" in event) events.push(`${event.type}:${event.contentIndex}`);
				if (event.type === "toolcall_delta") expect(event.delta).toBe('{"path":"p"}');
			}
			expect(events).toEqual([
				"thinking_start:0",
				"thinking_delta:0",
				"thinking_end:0",
				"thinking_start:1",
				"thinking_delta:1",
				"thinking_end:1",
				"toolcall_start:2",
				"toolcall_delta:2",
				"toolcall_end:2",
			]);
			expect((await stream.result()).stopReason).toBe("toolUse");
		});

		it("consumes tool-input-* events without spurious command_code_unread_events when tool-call completes", async () => {
			vi.stubGlobal(
				"fetch",
				vi.fn<typeof fetch>().mockResolvedValue(
					ndjsonResponse([
						{ type: "tool-input-start", id: "call_read_1", toolName: "read" },
						{ type: "tool-input-delta", id: "call_read_1", delta: '{"path":"src/' },
						{ type: "tool-input-delta", id: "call_read_1", inputTextDelta: 'index.ts","offset":null}' },
						{ type: "tool-input-end", id: "call_read_1" },
						{
							type: "tool-call",
							toolCallId: "call_read_1",
							toolName: "read",
							input: { path: "src/index.ts", offset: null },
						},
						{
							type: "finish",
							finishReason: "tool-calls",
							totalUsage: { inputTokens: 30, outputTokens: 14 },
						},
					]),
				),
			);

			const openaiUpstreamModel = makeModel({ id: "gpt-5.4", upstream: "openai" });
			const message = await streamCommandCode(openaiUpstreamModel, makeContext(), {
				apiKey: "cc-test-key",
			}).result();

			expect(message.stopReason).toBe("toolUse");
			expect(message.diagnostics).toBeUndefined();
			expect(message.content).toEqual([
				{
					type: "toolCall",
					id: "call_read_1",
					name: "read",
					arguments: { path: "src/index.ts" },
				},
			]);
		});

		it("materializes TRUNCATED_TOOL_INPUT_MESSAGE on length cutoff without unread-event diagnostics and skips providerExecuted inputs", async () => {
			vi.stubGlobal(
				"fetch",
				vi.fn<typeof fetch>().mockResolvedValue(
					ndjsonResponse([
						{
							type: "tool-input-start",
							id: "call_srv_1",
							toolName: "web_search",
							providerExecuted: true,
						},
						{ type: "tool-input-delta", id: "call_srv_1", delta: '{"query":"unterminated' },
						{ type: "tool-input-start", id: "call_trunc_1", toolName: "read" },
						{ type: "tool-input-delta", id: "call_trunc_1", delta: '{"path":"src/unfinished' },
						{ type: "tool-input-start", id: "call_empty_2", toolName: "read" },
						{ type: "tool-input-end", id: "call_empty_2" },
						{
							type: "finish",
							finishReason: "max_output_tokens",
							rawFinishReason: "length",
							totalUsage: { inputTokens: 40, outputTokens: 128 },
						},
					]),
				),
			);

			const message = await streamCommandCode(makeModel(), makeContext(), {
				apiKey: "cc-test-key",
			}).result();

			expect(message.stopReason).toBe("length");
			expect(message.diagnostics).toBeUndefined();
			const toolCalls = message.content.filter((block): block is ToolCall => block.type === "toolCall");
			expect(toolCalls).toEqual([
				{
					type: "toolCall",
					id: "call_trunc_1",
					name: "read",
					arguments: {},
					errorMessage: TRUNCATED_TOOL_INPUT_MESSAGE,
				},
				{
					type: "toolCall",
					id: "call_empty_2",
					name: "read",
					arguments: {},
					errorMessage: TRUNCATED_TOOL_INPUT_MESSAGE,
				},
			]);
		});
	});

	describe("fetchCommandCodeAccountUsage window and credit mapping", () => {
		it("maps 5h, weekly, monthlyCredits, planMonthlyCredits, and orgLimits while keeping purchased/free credits distinct", async () => {
			const requestedUrls: string[] = [];
			const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				requestedUrls.push(url);
				const parsed = new URL(url);
				if (parsed.pathname === "/v1/whoami") {
					return Response.json({
						user: { id: "usr_1", name: "Ada", email: "ada@example.com" },
						org: { id: "org_99", name: "Acme Eng", login: "acme" },
						orgLimits: [
							{
								scope: "org",
								spent: 150,
								limit: 200,
								exceeded: false,
								resetInterval: "monthly",
								resetAt: "2026-12-01T00:00:00.000Z",
							},
							{
								scope: "model",
								model: "claude-opus-4-6",
								modelLabel: "Claude Opus 4.6",
								spent: 50,
								limit: 50,
								exceeded: true,
								resetInterval: "weekly",
								resetAt: "2026-11-16T00:00:00.000Z",
							},
						],
					});
				}
				if (parsed.pathname === "/v1/billing/credits") {
					return Response.json({
						credits: {
							planId: "individual_pro_v1",
							monthlyCredits: 0,
							purchasedCredits: 120.5,
							freeCredits: 14.5,
						},
						windowLimits: {
							limited: true,
							fiveHour: { used: 100, cap: 100, resetAt: 1_794_400_000_000 },
							weekly: { used: 240, cap: 400, resetAt: 1_794_800_000_000 },
						},
					});
				}
				if (parsed.pathname === "/v1/billing/subscriptions") {
					return Response.json({
						data: {
							planId: "individual_pro_v1",
							status: "active",
							currentPeriodStart: "2026-11-01T00:00:00.000Z",
							currentPeriodEnd: 1_796_083_200_000,
						},
					});
				}
				if (parsed.pathname === "/v1/usage/summary") {
					return Response.json({
						data: {
							totalCost: 80,
							totalCount: 142,
							periodBasis: "billing-period",
						},
					});
				}
				return new Response("not found", { status: 404 });
			});

			const usage = await fetchCommandCodeAccountUsage("cc-live-key", {
				baseUrl: "https://api.commandcode.ai/",
				fetch: fetchMock,
			});

			expect(requestedUrls).toEqual([
				"https://api.commandcode.ai/v1/whoami?limits=1",
				"https://api.commandcode.ai/v1/billing/credits?orgId=org_99",
				"https://api.commandcode.ai/v1/billing/subscriptions?orgId=org_99",
				"https://api.commandcode.ai/v1/usage/summary?orgId=org_99&since=2026-11-01T00%3A00%3A00.000Z",
			]);
			for (const [, init] of fetchMock.mock.calls) {
				expect(new Headers(init?.headers).get("x-command-code-version")).toBe(COMMAND_CODE_CLIENT_VERSION);
			}
			expect(usage).toEqual({
				whoami: {
					user: { id: "usr_1", name: "Ada", email: "ada@example.com" },
					org: { id: "org_99", name: "Acme Eng", login: "acme" },
					orgLimits: [
						{
							scope: "org",
							spent: 150,
							limit: 200,
							exceeded: false,
							resetInterval: "monthly",
							resetAt: "2026-12-01T00:00:00.000Z",
						},
						{
							scope: "model",
							model: "claude-opus-4-6",
							modelLabel: "Claude Opus 4.6",
							spent: 50,
							limit: 50,
							exceeded: true,
							resetInterval: "weekly",
							resetAt: "2026-11-16T00:00:00.000Z",
						},
					],
				},
				billingCredits: {
					credits: {
						planId: "individual_pro_v1",
						monthlyCredits: 0,
						purchasedCredits: 120.5,
						freeCredits: 14.5,
					},
					windowLimits: {
						limited: true,
						fiveHour: { used: 100, cap: 100, resetAt: 1_794_400_000_000 },
						weekly: { used: 240, cap: 400, resetAt: 1_794_800_000_000 },
					},
				},
				subscription: {
					planId: "individual_pro_v1",
					status: "active",
					currentPeriodStart: "2026-11-01T00:00:00.000Z",
					currentPeriodEnd: 1_796_083_200_000,
				},
				usageSummary: {
					totalCost: 80,
					totalCount: 142,
					periodBasis: "billing-period",
				},
				planId: "individual_pro_v1",
				plan: "Pro v1",
				planMonthlyCredits: 80,
			});
		});
	});
});
