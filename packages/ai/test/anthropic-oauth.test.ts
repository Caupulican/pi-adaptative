import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { streamAnthropic } from "../src/providers/anthropic.ts";
import { getAnthropicOAuthUsage } from "../src/providers/anthropic-account.ts";
import {
	ANTHROPIC_OAUTH_PROTOCOL,
	PACKAGED_ANTHROPIC_IDENTITY,
	REVIEWED_CLAUDE_INSTALLATIONS,
} from "../src/providers/anthropic-compatibility-profile.ts";
import { resolveAnthropicCompatibility } from "../src/providers/anthropic-identity.ts";
import {
	anthropicSystemBlocks,
	resolveAnthropicOAuthAuthentication,
} from "../src/providers/anthropic-oauth-headers.ts";
import { ClaudeInstallationInspector } from "../src/providers/claude-installation.ts";
import type { Context, Model } from "../src/types.ts";
import { createEmptyUsage } from "../src/usage.ts";
import { anthropicOAuthProvider, loginAnthropic } from "../src/utils/oauth/anthropic.ts";
import { startAnthropicCallback } from "../src/utils/oauth/anthropic-callback.ts";

vi.mock("../src/providers/anthropic-identity.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/providers/anthropic-identity.ts")>()),
	resolveAnthropicCompatibility: vi.fn(async () => ({
		oauth: ANTHROPIC_OAUTH_PROTOCOL,
		identity: PACKAGED_ANTHROPIC_IDENTITY,
	})),
}));
beforeEach(() => {
	vi.stubEnv("PI_OAUTH_CALLBACK_HOST", "127.0.0.1");
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

function browserRequest(redirect: string, params: Record<string, string>) {
	const url = new URL(redirect);
	url.search = new URLSearchParams(params).toString();
	return new Promise<{ status: number | undefined; page: string }>((resolve, reject) => {
		get(url, { family: 4 }, (response) => {
			let page = "";
			response.setEncoding("utf8").on("data", (chunk) => {
				page += chunk;
			});
			response.once("error", reject);
			response.once("end", () => resolve({ status: response.statusCode, page }));
		}).once("error", reject);
	});
}

const tokens = () => Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });

describe("Claude refresh scope migration", () => {
	const stored = {
		access: "old-access",
		refresh: "old-refresh",
		expires: 0,
		scopes: [
			"user:inference",
			"user:design:read",
			"user:projects:write",
			"user:design:write",
			"user:privacy_consents:write",
		],
	};
	const migrated = [...ANTHROPIC_OAUTH_PROTOCOL.inferenceScopes, "user:projects:write", "user:privacy_consents:write"];

	it("requests and records the migrated scopes when the response omits scope", async () => {
		const post = vi.fn<typeof fetch>().mockResolvedValue(tokens());
		vi.stubGlobal("fetch", post);
		const credentials = await anthropicOAuthProvider.refreshToken(stored);
		expect(JSON.parse(String(post.mock.calls[0]![1]?.body)).scope).toBe(migrated.join(" "));
		expect(credentials.scopes).toEqual(migrated);
		expect(post).toHaveBeenCalledTimes(1);
	});

	it("uses the original grants when retrying a rejected migration", async () => {
		const post = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(Response.json({ error: "invalid_scope" }, { status: 400 }))
			.mockResolvedValueOnce(tokens());
		vi.stubGlobal("fetch", post);
		const credentials = await anthropicOAuthProvider.refreshToken(stored);
		expect(post.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).scope)).toEqual([
			migrated.join(" "),
			stored.scopes.join(" "),
		]);
		expect(credentials.scopes).toEqual(stored.scopes);
	});

	it("preserves the stored Design grants for an explicit client", async () => {
		const post = vi.fn<typeof fetch>().mockResolvedValue(tokens());
		vi.stubGlobal("fetch", post);
		const credentials = await anthropicOAuthProvider.refreshToken({ ...stored, clientId: "custom-client" });
		expect(JSON.parse(String(post.mock.calls[0]![1]?.body))).toMatchObject({
			client_id: "custom-client",
			scope: stored.scopes.join(" "),
		});
		expect(credentials.scopes).toEqual(stored.scopes);
	});

	it("projects the server-reported refresh lifetime as an absolute deadline", async () => {
		const now = Date.parse("2026-11-29T00:00:00Z");
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			vi.stubGlobal(
				"fetch",
				vi.fn<typeof fetch>().mockResolvedValue(
					Response.json({
						access_token: "access",
						refresh_token: "refresh",
						expires_in: 3600,
						refresh_token_expires_in: 7200,
					}),
				),
			);
			await expect(anthropicOAuthProvider.refreshToken(stored)).resolves.toMatchObject({
				refreshTokenExpiresAt: now + 7_200_000,
			});
		} finally {
			clock.mockRestore();
		}
	});

	it.each([
		[{}, 2000],
		[{ refreshTokenExpiresAt: 3000 }, 2000],
		[{ refreshTokenExpiresAt: 1000 }, 1000],
		[{ refreshTokenExpiresAt: Number.NaN }, 2000],
	])("keeps or tightens a known refresh deadline with %j", (reported, expected) => {
		const current = { ...stored, refreshTokenExpiresAt: 2000 };
		const received = { access: "new-access", refresh: "new-refresh", expires: 300, ...reported };
		expect(anthropicOAuthProvider.mergeRefreshCommit!(current, current, received)).toMatchObject({
			refreshTokenExpiresAt: expected,
		});
	});
});

describe("Claude reviewed request identity", () => {
	it("uses the resolved usage identity for OAuth usage", async () => {
		const compatibility = await resolveAnthropicCompatibility();
		const usageUserAgent = "fixture-usage-agent";
		vi.mocked(resolveAnthropicCompatibility).mockResolvedValueOnce({
			...compatibility,
			identity: { ...compatibility.identity, usageUserAgent },
		});
		let request: Request | undefined;
		const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
			request = new Request(input, init);
			return Response.json({});
		});

		await getAnthropicOAuthUsage({ accessToken: "oauth-access", fetch: fetchMock });

		expect(request?.url).toBe("https://api.anthropic.com/api/oauth/usage");
		expect(request?.headers.get("user-agent")).toBe(usageUserAgent);
	});

	it("packages the reviewed external CLI identity for OAuth usage", () => {
		expect(PACKAGED_ANTHROPIC_IDENTITY.usageUserAgent).toBe("claude-cli/2.1.354 (external, cli)");
		expect(PACKAGED_ANTHROPIC_IDENTITY.usageUserAgent).toBe(PACKAGED_ANTHROPIC_IDENTITY.messagesUserAgent);
	});

	it("adopts a received account ID only before a refresh token is established", () => {
		const merge = anthropicOAuthProvider.mergeRefreshCommit!;
		const established = {
			access: "old-access",
			refresh: "old-refresh",
			expires: 0,
			accountId: "stored-account",
		};
		const received = {
			access: "new-access",
			refresh: "new-refresh",
			expires: 1,
			accountId: "received-account",
		};

		expect(merge(established, established, received)).toMatchObject({ accountId: "stored-account" });
		const initial = { ...established, refresh: "" };
		expect(merge(initial, initial, received)).toMatchObject({ accountId: "received-account" });
		const { accountId: _accountId, ...withoutAccount } = received;
		expect(merge(initial, initial, withoutAccount)).toMatchObject({ accountId: "stored-account" });
	});
});

describe("Claude request authentication ownership", () => {
	const model: Model<"anthropic-messages"> = {
		id: "oauth-owner",
		name: "OAuth owner",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: false,
		input: ["text"],
		contextWindow: 1000,
		maxTokens: 100,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const rawOAuth = "sk-ant-oat01-raw-override";
	const storedOAuth = {
		apiKey: "opaque-access-token",
		providerRequestContext: anthropicOAuthProvider.getRequestContext!({
			access: "opaque-access-token",
			refresh: "opaque-refresh-token",
			expires: Date.now() + 60_000,
		}),
	};

	it("uses stored credential authority and only a prefix check for raw overrides", () => {
		const context = storedOAuth.providerRequestContext;
		expect(resolveAnthropicOAuthAuthentication(context, "opaque-access-token")).toBe(true);
		expect(resolveAnthropicOAuthAuthentication(undefined, rawOAuth)).toBe(true);
		expect(resolveAnthropicOAuthAuthentication(undefined, "api-key-containing-sk-ant-oat-inside")).toBe(false);
		expect(() => resolveAnthropicOAuthAuthentication({ provider: "anthropic" }, "opaque-access-token")).toThrow(
			"Invalid Anthropic account session",
		);
	});

	// Without a user message every fingerprint position reads `0`.
	const emptySuffix = createHash("sha256")
		.update(`59cf53e54c78000${PACKAGED_ANTHROPIC_IDENTITY.version}`)
		.digest("hex")
		.slice(0, 3);
	const attribution = `x-anthropic-billing-header: cc_version=${PACKAGED_ANTHROPIC_IDENTITY.version}.${emptySuffix}; cc_entrypoint=cli; cch=00000;`;

	async function systemTexts(request: Request): Promise<string[]> {
		const body = (await request.json()) as { system?: { text?: string }[] | string };
		return typeof body.system === "string" ? [body.system] : (body.system ?? []).map((block) => block.text ?? "");
	}

	function captureMessages(rejectFirst = false) {
		const requests: Request[] = [];
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			requests.push(new Request(input, init));
			if (rejectFirst && requests.length === 1) {
				return Response.json(
					{ type: "error", error: { type: "authentication_error", message: "retry" } },
					{ status: 401 },
				);
			}
			const events = [
				{
					type: "message_start",
					message: { id: "oauth-owner", usage: { input_tokens: 1, output_tokens: 0 } },
				},
				{ type: "message_stop" },
			];
			return new Response(
				events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
				{
					headers: { "content-type": "text/event-stream" },
				},
			);
		});
		return requests;
	}

	it("keeps stored OAuth authoritative over a bearer compatibility override", async () => {
		const requests = captureMessages();
		await streamAnthropic(
			{ ...model, baseUrl: "https://unused.invalid", compat: { authFormat: "bearer" } },
			{ messages: [] },
			storedOAuth,
		).result();

		expect(requests).toHaveLength(1);
		expect(requests[0]!.url).toBe("https://unused.invalid/v1/messages");
		expect(requests[0]!.headers.get("authorization")).toBe("Bearer opaque-access-token");
		expect(requests[0]!.headers.get("x-api-key")).toBeNull();
		expect(requests[0]!.headers.get("anthropic-beta")).toContain("oauth-2025-04-20");
		// Attribution leads the system blocks on every subscription request, whatever the endpoint.
		expect(await systemTexts(requests[0]!)).toEqual([
			attribution,
			"You are Claude Code, Anthropic's official CLI for Claude.",
		]);
	});

	it("suffixes the version from the first user text using the captured 2.1.353 rule", async () => {
		const user = (content: unknown, timestamp = 1) =>
			({ role: "user", content, timestamp }) as Context["messages"][number];
		const assistant: Context["messages"][number] = {
			role: "assistant",
			model: model.id,
			api: model.api,
			provider: model.provider,
			timestamp: 0,
			stopReason: "stop",
			usage: createEmptyUsage(),
			content: [{ type: "text", text: "earlier answer" }],
		};
		const p1 = "abcdefghijklmnopqrstuvwxyz0123456789";
		const p2 = "0123456789abcdefghijklmnopqrstuvwxyz";
		const captures: [Context["messages"], string, string][] = [
			[[user(p1)], "b89", "ehu"],
			[[user([{ type: "text", text: p2 }])], "b33", "47k"],
			// The first user message decides: earlier non-user turns are skipped and later user turns ignored.
			[[assistant, user(p1)], "b89", "ehu"],
			[[user(p2), user(p1, 2)], "b33", "47k"],
			[[user("abc")], "05d", "000"],
		];
		for (const [messages, suffix353, chars] of captures) {
			const blocks353 = anthropicSystemBlocks(
				{ isOAuthToken: true, attributed: true, compatibility: { identity: { version: "2.1.353" } } },
				messages,
				undefined,
				undefined,
			);
			expect(blocks353?.[0]?.text).toBe(
				`x-anthropic-billing-header: cc_version=2.1.353.${suffix353}; cc_entrypoint=cli; cch=00000;`,
			);
			const expectedSuffix = createHash("sha256")
				.update(`59cf53e54c78${chars}${PACKAGED_ANTHROPIC_IDENTITY.version}`)
				.digest("hex")
				.slice(0, 3);
			const requests = captureMessages();
			await streamAnthropic(model, { messages }, storedOAuth).result();
			expect((await systemTexts(requests[0]!))[0]).toBe(
				`x-anthropic-billing-header: cc_version=${PACKAGED_ANTHROPIC_IDENTITY.version}.${expectedSuffix}; cc_entrypoint=cli; cch=00000;`,
			);
		}
	});

	it.each(["adapter", "caller"] as const)("scopes raw OAuth routing to the SDK client owner (%s)", async (owner) => {
		const requests = captureMessages();
		const client =
			owner === "caller"
				? new Anthropic({ apiKey: null, authToken: rawOAuth, baseURL: model.baseUrl, fetch })
				: undefined;
		const result = await streamAnthropic(model, { messages: [] }, { apiKey: rawOAuth, client }).result();
		expect(result.stopReason).toBe("stop");
		expect(requests).toHaveLength(1);
		expect(requests[0]!.headers.get("authorization")).toBe(`Bearer ${rawOAuth}`);
		expect(requests[0]!.url).toBe(`${model.baseUrl}/v1/messages${owner === "adapter" ? "?beta=true" : ""}`);
		// A caller-owned SDK client keeps its own request shape.
		expect((await systemTexts(requests[0]!)).some((text) => text.startsWith("x-anthropic-billing-header:"))).toBe(
			owner === "adapter",
		);
	});

	it.each(["https://api.anthropic.com", "https://api.anthropic.com/"])(
		"preserves the direct OAuth Messages beta query across a 401 retry at %s",
		async (baseUrl) => {
			const requests = captureMessages(true);
			const result = await streamAnthropic(
				{ ...model, baseUrl },
				{ messages: [] },
				{ ...storedOAuth, maxRetries: 0, onAuthRejection: () => "replacement-access-token" },
			).result();
			expect(result.stopReason).toBe("stop");
			const endpoint = "https://api.anthropic.com/v1/messages?beta=true";
			expect(requests.map((request) => [request.url, request.headers.get("authorization")])).toEqual([
				[endpoint, "Bearer opaque-access-token"],
				[endpoint, "Bearer replacement-access-token"],
			]);
			for (const request of requests) expect((await systemTexts(request))[0]).toBe(attribution);
		},
	);

	it.each(["https://api.anthropic.com", "https://api.anthropic.com/"])(
		"attributes a raw OAuth token at the direct API %s",
		async (baseUrl) => {
			const requests = captureMessages();
			await streamAnthropic({ ...model, baseUrl }, { messages: [] }, { apiKey: rawOAuth }).result();
			// Attribution and the beta route agree on the direct API.
			expect(requests[0]!.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
			expect(requests[0]!.headers.get("authorization")).toBe(`Bearer ${rawOAuth}`);
			expect(await systemTexts(requests[0]!)).toEqual([
				attribution,
				"You are Claude Code, Anthropic's official CLI for Claude.",
			]);
		},
	);

	it.each([
		{ provider: "anthropic", baseUrl: model.baseUrl, apiKey: "fixture-api-key" },
		{ provider: "custom", baseUrl: model.baseUrl, apiKey: rawOAuth },
		{ provider: "anthropic", baseUrl: "http://api.anthropic.com", apiKey: rawOAuth },
		{ provider: "anthropic", baseUrl: "https://api.anthropic.com:8443", apiKey: rawOAuth },
		{ provider: "anthropic", baseUrl: "https://api.anthropic.com/proxy", apiKey: rawOAuth },
	])("leaves $provider Messages unchanged at $baseUrl outside direct OAuth", async ({ provider, baseUrl, apiKey }) => {
		const requests = captureMessages();
		await streamAnthropic({ ...model, provider, baseUrl }, { messages: [] }, { apiKey }).result();
		expect(requests.map((request) => request.url)).toEqual([`${baseUrl}/v1/messages`]);
		// Routing keeps its prior shape; only the attribution stays with the direct API.
		const oauth = apiKey === rawOAuth;
		expect(requests[0]!.headers.get("authorization")).toBe(oauth ? `Bearer ${rawOAuth}` : null);
		expect(requests[0]!.headers.get("x-api-key")).toBe(oauth ? null : apiKey);
		expect(await systemTexts(requests[0]!)).toEqual(
			oauth ? ["You are Claude Code, Anthropic's official CLI for Claude."] : [],
		);
	});
});

describe("Claude authorization", () => {
	it("keeps two active callback listeners on independent OS-assigned ports", async () => {
		const one = await startAnthropicCallback("first");
		try {
			const two = await startAnthropicCallback("second");
			try {
				expect(new URL(one.redirectUri).port).not.toBe(new URL(two.redirectUri).port);
			} finally {
				two.finish(false);
			}
		} finally {
			one.finish(false);
		}
	});

	it("settles a callback waiter when the owner closes the listener", async () => {
		const callback = await startAnthropicCallback("state");
		const waiting = callback.waitForCode();
		callback.finish(false);
		await expect(waiting).rejects.toThrow("callback server closed");
	});

	it.each([true, false])("holds the browser response through token exchange (success %s)", async (success) => {
		const started = Promise.withResolvers<void>();
		const exchange = Promise.withResolvers<Response>();
		const fetchMock = vi.fn<typeof fetch>().mockImplementation(() => {
			started.resolve();
			return exchange.promise;
		});
		vi.stubGlobal("fetch", fetchMock);
		let browser!: Promise<{ status: number | undefined; page: string }>;
		let received = false;
		let redirect = "";
		let state = "";
		const login = loginAnthropic({
			onAuth: ({ url }) => {
				const params = new URL(url).searchParams;
				redirect = params.get("redirect_uri")!;
				state = params.get("state")!;
				browser = browserRequest(redirect, { state, code: "first" }).then((result) => {
					received = true;
					return result;
				});
			},
			onPrompt: vi.fn(),
		});
		await started.promise;
		const duplicate = await browserRequest(redirect, { state, code: "second" });
		expect(duplicate.page).toContain("already finishing");
		expect(received).toBe(false);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toMatchObject({
			code: "first",
			state,
			redirect_uri: redirect,
		});
		exchange.resolve(success ? tokens() : new Response(null, { status: 400 }));
		if (success) await expect(login).resolves.toMatchObject({ access: "access" });
		else await expect(login).rejects.toThrow("HTTP 400");
		const response = await browser;
		expect(response.status).toBe(success ? 200 : 400);
		expect(response.page).toContain(success ? "Authentication successful" : "Authentication failed");
	});

	it.each(["", "incomplete", "https://example.org/sign-in"])(
		"can correct a bad paste (%j) while the listener is available",
		async (first) => {
			const fetchMock = vi.fn().mockResolvedValue(tokens());
			vi.stubGlobal("fetch", fetchMock);
			let state = "";
			const prompt = vi.fn(async () => `manual#${state}`);
			const credentials = await loginAnthropic({
				onAuth: ({ url, manualUrl }) => {
					const automatic = new URL(url).searchParams;
					const manual = new URL(manualUrl!).searchParams;
					state = manual.get("state")!;
					expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
					expect(automatic.get("state")).toBe(state);
					expect(manual.get("code_challenge")).toBe(automatic.get("code_challenge"));
					expect(manual.get("redirect_uri")).toBe(ANTHROPIC_OAUTH_PROTOCOL.manualRedirectUri);
					expect(automatic.get("redirect_uri")).not.toBe(manual.get("redirect_uri"));
				},
				onManualCodeInput: async () => first,
				onPrompt: prompt,
			});
			expect(prompt).toHaveBeenCalledTimes(1);
			expect(credentials.access).toBe("access");
			expect(JSON.parse(String(fetchMock.mock.calls[0]![1].body))).toMatchObject({
				code: "manual",
				state,
				redirect_uri: ANTHROPIC_OAUTH_PROTOCOL.manualRedirectUri,
			});
		},
	);

	it("cancels a claimed browser callback without accepting a late paste", async () => {
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		const pasted = Promise.withResolvers<string>();
		const fetchMock = vi.fn<typeof fetch>().mockImplementation((_url, init) => {
			started.resolve();
			return new Promise((_resolve, reject) =>
				init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true }),
			);
		});
		vi.stubGlobal("fetch", fetchMock);
		let browser!: ReturnType<typeof browserRequest>;
		let state = "";
		const prompt = vi.fn();
		const login = loginAnthropic({
			signal: controller.signal,
			onAuth: ({ url }) => {
				const params = new URL(url).searchParams;
				state = params.get("state")!;
				browser = browserRequest(params.get("redirect_uri")!, { state, code: "callback" });
			},
			onManualCodeInput: () => pasted.promise,
			onPrompt: prompt,
		});
		await started.promise;
		controller.abort(new Error("cancelled by user"));
		pasted.resolve(`late#${state}`);
		await expect(login).rejects.toThrow("cancelled by user");
		expect((await browser).page).toContain("Authentication failed");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(prompt).not.toHaveBeenCalled();
	});

	it("rejects a manual code belonging to another sign-in", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		await expect(
			loginAnthropic({ onAuth: vi.fn(), onPrompt: vi.fn(), onManualCodeInput: async () => "code#wrong" }),
		).rejects.toThrow("state mismatch");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("uses a digest-reviewed OAuth protocol independently of the packaged request identity", async () => {
		const { AnthropicCompatibilityResolver } = await vi.importActual<
			typeof import("../src/providers/anthropic-identity.ts")
		>("../src/providers/anthropic-identity.ts");
		const current = REVIEWED_CLAUDE_INSTALLATIONS.find((row) => row.version === "2.1.329")!;
		const resolver = new AnthropicCompatibilityResolver({
			inspect: async () => ({ status: "inspected", sha256: current.sha256 }),
		});
		const result = await resolver.resolve("local");
		expect(result.inspection).toBe("reviewed");
		expect(result.oauth).toBe(current.oauth);
		expect(result.identity).toBe(PACKAGED_ANTHROPIC_IDENTITY);
		expect(result.source).toBe("packaged");
	});

	it("inspects local Claude compatibility from bytes without executing the file", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-claude-inspection-"));
		try {
			const executable = join(root, "claude");
			const bytes = "Synthetic installed file with no executable version command.";
			await writeFile(executable, bytes, { mode: 0o700 });
			const inspected = await new ClaudeInstallationInspector().inspect(executable);
			expect(inspected).toEqual({ status: "inspected", sha256: createHash("sha256").update(bytes).digest("hex") });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps the packaged identity when a local executable has no reviewed fingerprint", async () => {
		const { AnthropicCompatibilityResolver } = await vi.importActual<
			typeof import("../src/providers/anthropic-identity.ts")
		>("../src/providers/anthropic-identity.ts");
		const resolver = new AnthropicCompatibilityResolver({
			inspect: async () => ({ status: "inspected", sha256: "0".repeat(64) }),
		});
		const result = await resolver.resolve("unreviewed");
		expect(result).toMatchObject({ inspection: "unreviewed", source: "packaged" });
		expect(result.installedVersion).toBeUndefined();
		expect(result.identity).toBe(PACKAGED_ANTHROPIC_IDENTITY);
	});

	it("selects the reviewed 2.1.334 external identity for Messages and usage", async () => {
		const { AnthropicCompatibilityResolver } = await vi.importActual<
			typeof import("../src/providers/anthropic-identity.ts")
		>("../src/providers/anthropic-identity.ts");
		const current = REVIEWED_CLAUDE_INSTALLATIONS.find((row) => row.version === "2.1.334")!;
		const resolver = new AnthropicCompatibilityResolver({
			inspect: async () => ({ status: "inspected", sha256: current.sha256 }),
		});

		const result = await resolver.resolve("reviewed-2.1.334");

		expect(result).toMatchObject({ inspection: "reviewed", source: "installed" });
		expect(result.identity).toEqual({
			version: "2.1.334",
			messagesUserAgent: "claude-cli/2.1.334 (external, cli)",
			usageUserAgent: "claude-cli/2.1.334 (external, cli)",
		});
	});

	it("selects installed Claude 2.1.354 only for its reviewed digest", async () => {
		const { AnthropicCompatibilityResolver } = await vi.importActual<
			typeof import("../src/providers/anthropic-identity.ts")
		>("../src/providers/anthropic-identity.ts");
		const current = REVIEWED_CLAUDE_INSTALLATIONS.find((row) => row.version === "2.1.354")!;
		expect(current.sha256).toBe("90de4f327e39b750d9592f5c5254b398f43b5dbc6faa91dc688b7006966ed7e5");
		expect(current.oauth).toBe(ANTHROPIC_OAUTH_PROTOCOL);
		const selected = await new AnthropicCompatibilityResolver({
			inspect: async () => ({ status: "inspected", sha256: current.sha256 }),
		}).resolve("reviewed-2.1.354");
		expect(selected).toMatchObject({ inspection: "reviewed", source: "installed" });
		expect(selected.identity).toEqual({
			version: "2.1.354",
			messagesUserAgent: "claude-cli/2.1.354 (external, cli)",
			usageUserAgent: "claude-cli/2.1.354 (external, cli)",
		});
		const changed = `${current.sha256.slice(0, -1)}${current.sha256.endsWith("5") ? "4" : "5"}`;
		const rejected = await new AnthropicCompatibilityResolver({
			inspect: async () => ({ status: "inspected", sha256: changed }),
		}).resolve("changed-2.1.354");
		expect(rejected).toMatchObject({ inspection: "unreviewed", source: "packaged" });
		expect(rejected.installedVersion).toBeUndefined();
		expect(rejected.identity).toBe(PACKAGED_ANTHROPIC_IDENTITY);
	});

	it("selects installed Claude 2.1.353 only for its reviewed digest", async () => {
		const { AnthropicCompatibilityResolver } = await vi.importActual<
			typeof import("../src/providers/anthropic-identity.ts")
		>("../src/providers/anthropic-identity.ts");
		const current = REVIEWED_CLAUDE_INSTALLATIONS.find((row) => row.version === "2.1.353")!;
		expect(current.sha256).toBe("6c8bbf41f69362e84ab62bfc261cd6d191de8c8c004fe4c4a93774e4c08df399");
		expect(current.oauth).toBe(ANTHROPIC_OAUTH_PROTOCOL);
		const selected = await new AnthropicCompatibilityResolver({
			inspect: async () => ({ status: "inspected", sha256: current.sha256 }),
		}).resolve("reviewed-2.1.353");
		expect(selected).toMatchObject({ inspection: "reviewed", source: "installed" });
		expect(selected.identity).toEqual({
			version: "2.1.353",
			messagesUserAgent: "claude-cli/2.1.353 (external, cli)",
			usageUserAgent: "claude-cli/2.1.353 (external, cli)",
		});
		const changed = `${current.sha256.slice(0, -1)}${current.sha256.endsWith("9") ? "8" : "9"}`;
		const rejected = await new AnthropicCompatibilityResolver({
			inspect: async () => ({ status: "inspected", sha256: changed }),
		}).resolve("changed-2.1.353");
		expect(rejected).toMatchObject({ inspection: "unreviewed", source: "packaged" });
		expect(rejected.installedVersion).toBeUndefined();
		expect(rejected.identity).toBe(PACKAGED_ANTHROPIC_IDENTITY);
	});

	it("requests the privacy grant only for profiles whose interactive login enables it", () => {
		const profiles = new Map(REVIEWED_CLAUDE_INSTALLATIONS.map((review) => [review.version, review.oauth]));
		expect(profiles.get("2.1.323")?.loginScopes).not.toContain("user:privacy_consents:write");
		expect(profiles.get("2.1.326")?.loginScopes).toContain("user:privacy_consents:write");
		expect(profiles.get("2.1.328")).toBe(ANTHROPIC_OAUTH_PROTOCOL);
		expect(profiles.get("2.1.329")).toBe(ANTHROPIC_OAUTH_PROTOCOL);
		expect(profiles.get("2.1.331")).toBe(ANTHROPIC_OAUTH_PROTOCOL);
		expect(ANTHROPIC_OAUTH_PROTOCOL.inferenceScopes).not.toContain("user:privacy_consents:write");
	});
});
