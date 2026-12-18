import Anthropic from "@anthropic-ai/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { streamAnthropic } from "../src/providers/anthropic.ts";
import {
	isCommandCodeCompatibleEndpoint,
	prepareCommandCodeSessionHeaders,
} from "../src/providers/command-code-session.ts";
import { streamOpenAICompletions } from "../src/providers/openai-completions.ts";
import { streamOpenAIResponses } from "../src/providers/openai-responses.ts";
import type { Api, Model, StreamOptions } from "../src/types.ts";

const apis = ["openai-completions", "openai-responses", "anthropic-messages"] as const;
type CompatibleApi = (typeof apis)[number];
const context = { messages: [] };
function model<A extends Api>(api: A, baseUrl: string): Model<A> {
	return {
		id: "fixture-model",
		name: "Fixture",
		api,
		provider: "fixture",
		baseUrl,
		input: ["text"],
		reasoning: false,
		contextWindow: 1000,
		maxTokens: 100,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}
function send(api: CompatibleApi, baseUrl: string, options: StreamOptions, headers?: Record<string, string>) {
	const deployment = { ...model(api, baseUrl), headers };
	if (api === "anthropic-messages") return streamAnthropic({ ...deployment, api }, context, options).result();
	if (api === "openai-responses") return streamOpenAIResponses({ ...deployment, api }, context, options).result();
	return streamOpenAICompletions({ ...deployment, api }, context, options).result();
}
function captureRequests() {
	const requests: Request[] = [];
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		requests.push(new Request(input, init));
		return Response.json({ error: { message: "fixture rejection", type: "invalid_request_error" } }, { status: 400 });
	});
	return requests;
}
afterEach(() => vi.unstubAllGlobals());

it("bounds conversation IDs and preserves valid explicit IDs at the compatible endpoints", async () => {
	const baseUrl = "https://api.commandcode.ai/provider/v1";
	const read = async (options: StreamOptions, headers?: Record<string, string>) =>
		(await prepareCommandCodeSessionHeaders("openai-completions", options, headers)(baseUrl))?.[
			"CommandCode-Session-Id"
		];
	const maximum = "x".repeat(256);
	expect(await read({ sessionId: maximum })).toBe(maximum);
	expect(await read({}, { "commandcode-session-id": "configured" })).toBe("configured");
	expect(await read({ headers: { "CommandCode-Session-ID": "caller" } }, { "commandcode-session-id": "model" })).toBe(
		"caller",
	);
	for (const sessionId of [`${maximum}x`, "non-ASCII-雪", "one\r\ntwo", "tab\there", "control\u007fchar"]) {
		const first = await read({ sessionId });
		expect(first).toMatch(/^[\da-f-]{36}$/);
		expect(await read({ sessionId })).toBe(first);
	}
});

it("matches the exact SDK base URL and protocol", () => {
	const base = "https://api.commandcode.ai";
	expect(isCommandCodeCompatibleEndpoint("openai-responses", "https://API.commandcode.ai:443/provider/v1/")).toBe(
		true,
	);
	expect(isCommandCodeCompatibleEndpoint("anthropic-messages", `${base}/provider/v1`)).toBe(false);
	expect(isCommandCodeCompatibleEndpoint("openai-completions", `${base}/provider`)).toBe(false);
	expect(isCommandCodeCompatibleEndpoint("command-code-generate", `${base}/provider/v1`)).toBe(false);
	for (const url of [
		"http://api.commandcode.ai",
		"https://user@api.commandcode.ai",
		`${base}:8443`,
		`${base}/proxy`,
	]) {
		expect(isCommandCodeCompatibleEndpoint("openai-responses", `${url}/provider/v1`)).toBe(false);
	}
});

describe.each(apis)("Command Code compatible %s", (api) => {
	it("normalizes malformed conversation labels before SDK defaults are validated", async () => {
		const requests = captureRequests();
		const baseUrl = `https://api.commandcode.ai/provider${api === "anthropic-messages" ? "" : "/v1"}`;
		for (const sessionId of ["child\r\n雪", "child\r\n雪", "another child"]) {
			await send(
				api,
				baseUrl,
				{
					apiKey: "fixture-key",
					sessionId,
					headers: { "CommandCode-Session-Id": "bad\ncaller" },
					maxRetries: 0,
				},
				{ "commandcode-session-id": "雪" },
			);
		}
		const ids = requests.map((request) => request.headers.get("CommandCode-Session-Id"));
		expect(ids).toHaveLength(3);
		expect(ids[0]).toMatch(/^[\da-f-]{36}$/);
		expect(ids[1]).toBe(ids[0]);
		expect(ids[2]).toBe("another child");
	});

	it.each(["provider", "inference"])(
		"sets conversation identity on /%s independently of cache retention",
		async (path) => {
			const requests = captureRequests();
			const baseUrl = `https://api.commandcode.ai/${path}${api === "anthropic-messages" ? "" : "/v1"}`;
			for (const sessionId of ["conversation-one", "conversation-two"]) {
				const result = await send(
					api,
					baseUrl,
					{
						apiKey: "fixture-key",
						sessionId,
						cacheRetention: "none",
						maxRetries: 0,
						headers: { "COMMANDCODE-SESSION-ID": "stale-caller" },
					},
					{ "commandcode-session-id": "stale-model" },
				);
				expect(result.errorMessage).toContain("fixture rejection");
			}
			expect(requests.map((r) => r.headers.get("CommandCode-Session-Id"))).toEqual([
				"conversation-one",
				"conversation-two",
			]);
			const resource =
				api === "anthropic-messages"
					? "v1/messages"
					: api === "openai-responses"
						? "responses"
						: "chat/completions";
			const expectedPath = `${new URL(baseUrl).pathname}/${resource}`;
			expect(requests.map((r) => new URL(r.url).pathname)).toEqual([expectedPath, expectedPath]);
		},
	);

	it("prefers transport identity and generates a new identity for each unowned call", async () => {
		const requests = captureRequests();
		const baseUrl = `https://api.commandcode.ai/provider${api === "anthropic-messages" ? "" : "/v1"}`;
		await send(api, baseUrl, {
			apiKey: "fixture-key",
			sessionId: "chat",
			transportSessionId: "worker",
			maxRetries: 0,
		});
		for (let i = 0; i < 2; i++) await send(api, baseUrl, { apiKey: "fixture-key", maxRetries: 0 });
		const ids = requests.map((r) => r.headers.get("CommandCode-Session-Id"));
		expect(ids[0]).toBe("worker");
		expect(ids[1]).toMatch(/^[\da-f-]{36}$/);
		expect(ids[2]).toMatch(/^[\da-f-]{36}$/);
		expect(ids[1]).not.toBe(ids[2]);
	});

	it.each([
		"https://other.invalid/provider/v1",
		"https://api.commandcode.ai.evil.invalid/provider/v1",
		"https://api.commandcode.ai/other",
	])("does not add vendor routing headers to %s", async (baseUrl) => {
		const requests = captureRequests();
		await send(api, baseUrl, { apiKey: "fixture-key", sessionId: "chat", maxRetries: 0 });
		expect(requests).toHaveLength(1);
		expect(requests[0].headers.has("CommandCode-Session-Id")).toBe(false);
	});
});

it.each([true, false])(
	"scopes caller-owned Anthropic clients using their actual base URL (compatible=%s)",
	async (compatible) => {
		const requests = captureRequests();
		const client = new Anthropic({
			apiKey: "caller-key",
			authToken: null,
			baseURL: compatible ? "https://api.commandcode.ai/provider" : "https://other.invalid",
			defaultHeaders: { "commandcode-session-id": "stale-default" },
		});
		const deployment = model(
			"anthropic-messages",
			compatible ? "https://other.invalid" : "https://api.commandcode.ai/provider",
		);
		await streamAnthropic(deployment, context, {
			client,
			sessionId: "caller-conversation",
			cacheRetention: "none",
			maxRetries: 0,
		}).result();
		expect(requests).toHaveLength(1);
		expect(requests[0].headers.get("CommandCode-Session-Id")).toBe(
			compatible ? "caller-conversation" : "stale-default",
		);
	},
);

it.each(apis)("keeps one generated %s identity across provider retries", async (api) => {
	const requests: Request[] = [];
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		requests.push(new Request(input, init));
		return Response.json(
			{ error: { message: "fixture rejection", type: "rate_limit_error" } },
			{ status: requests.length === 1 ? 429 : 400, headers: { "retry-after": "0" } },
		);
	});
	await send(api, `https://api.commandcode.ai/inference${api === "anthropic-messages" ? "" : "/v1"}`, {
		apiKey: "fixture-key",
		maxRetries: 1,
	});
	expect(requests).toHaveLength(2);
	const ids = requests.map((request) => request.headers.get("CommandCode-Session-Id"));
	expect(ids[0]).toMatch(/^[\da-f-]{36}$/);
	expect(ids[1]).toBe(ids[0]);
});

it.each(["openai-responses", "anthropic-messages"] as const)(
	"keeps one generated %s identity during auth recovery",
	async (api) => {
		const requests: Request[] = [];
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			requests.push(new Request(input, init));
			return Response.json(
				{ error: { message: "fixture rejection", type: "authentication_error" } },
				{ status: requests.length === 1 ? 401 : 400 },
			);
		});
		await send(api, `https://api.commandcode.ai/provider${api === "anthropic-messages" ? "" : "/v1"}`, {
			apiKey: "fixture-key",
			maxRetries: 0,
			onAuthRejection: async () => "replacement-key",
		});
		expect(requests).toHaveLength(2);
		const ids = requests.map((request) => request.headers.get("CommandCode-Session-Id"));
		expect(ids[0]).toMatch(/^[\da-f-]{36}$/);
		expect(ids[1]).toBe(ids[0]);
		const authHeader = api === "anthropic-messages" ? "x-api-key" : "authorization";
		expect(requests[0].headers.get(authHeader)).toContain("fixture-key");
		expect(requests[1].headers.get(authHeader)).toContain("replacement-key");
	},
);

it.each([true, false])(
	"rechecks the actual Anthropic endpoint after caller-client auth recovery (initial compatible=%s)",
	async (compatible) => {
		const requests: Request[] = [];
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			requests.push(new Request(input, init));
			return Response.json(
				{ error: { message: "fixture rejection", type: "authentication_error" } },
				{ status: requests.length === 1 ? 401 : 400 },
			);
		});
		const vendor = "https://api.commandcode.ai/provider";
		const unrelated = "https://other.invalid";
		const client = new Anthropic({ apiKey: "caller-key", authToken: null, baseURL: compatible ? vendor : unrelated });
		await streamAnthropic(model("anthropic-messages", compatible ? unrelated : vendor), context, {
			client,
			sessionId: "conversation",
			maxRetries: 0,
			onAuthRejection: async () => "replacement-key",
		}).result();
		expect(requests).toHaveLength(2);
		expect(requests.map((request) => request.headers.get("CommandCode-Session-Id"))).toEqual(
			compatible ? ["conversation", null] : [null, "conversation"],
		);
	},
);
