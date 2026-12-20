import { afterEach, expect, it, vi } from "vitest";

// Exercise the real feed adapter without invoking the executable's catalog publication step.
vi.mock("../scripts/model-catalog-generation-policy.ts", () => ({ runModelCatalogGeneration: vi.fn() }));

import * as commandCode from "../scripts/command-code-catalog.ts";
import { loadModelsDevData } from "../scripts/generate-models.ts";
import { catalogPairs } from "../scripts/model-catalog-compatibility.ts";
import { runModelCatalogGeneration } from "../scripts/model-catalog-generation-policy.ts";
import { parseOpenRouterCatalogCost } from "../scripts/openrouter-catalog-metadata.ts";

const generate = vi.mocked(runModelCatalogGeneration).mock.calls[0][0].generate;

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("keeps models.dev provider order, tool filtering and shared metadata across simple and specialized routes", async () => {
	const providers = [
		"amazon-bedrock",
		"anthropic",
		"google",
		"openai",
		"groq",
		"cerebras",
		"cloudflare-workers-ai",
		"xai",
		"zai",
		"mistral",
		"huggingface",
		"fireworks",
		"together",
		"opencode",
		"opencode-go",
		"github-copilot",
		"minimax",
		"minimax-cn",
		"kimi-coding",
		"moonshotai",
		"moonshotai-cn",
		"xiaomi",
		"xiaomi-token-plan-cn",
		"xiaomi-token-plan-ams",
		"xiaomi-token-plan-sgp",
		"qwen-token-plan",
		"qwen-token-plan-cn",
	];
	const feed: Record<string, string> = {
		zai: "zai-coding-plan",
		fireworks: "fireworks-ai",
		together: "togetherai",
		"kimi-coding": "kimi-for-coding",
		"qwen-token-plan": "alibaba-token-plan",
		"qwen-token-plan-cn": "alibaba-token-plan-cn",
	};
	const fixture = {
		second: {
			name: "Display name",
			tool_call: true,
			reasoning: true,
			modalities: { input: ["text", "image"] },
			cost: {
				input: 2,
				output: 3,
				cache_read: 1,
				cache_write: 4,
				tiers: [{ tier: { type: "context", size: 1000 }, input: 5, output: 6 }],
			},
			limit: { context: 8000, output: 2000 },
		},
		first: { name: "", tool_call: true, reasoning: 1, limit: { context: 0, output: 0 } },
		excluded: { tool_call: false },
		unspecified: {},
	};
	const fetch = vi
		.fn()
		.mockResolvedValue(
			Response.json(
				Object.fromEntries(
					[...providers].reverse().map((provider) => [feed[provider] ?? provider, { models: fixture }]),
				),
			),
		);
	vi.stubGlobal("fetch", fetch);
	vi.spyOn(console, "log").mockImplementation(() => {});
	const models = await loadModelsDevData();
	expect(fetch).toHaveBeenCalledExactlyOnceWith("https://models.dev/api.json");
	expect(models.map((model) => `${model.provider}/${model.id}`)).toEqual(
		providers.flatMap((provider) => [`${provider}/second`, `${provider}/first`]),
	);
	for (const model of models) {
		if (model.id === "second") {
			expect(model).toMatchObject({
				name: "Display name",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 8000,
				maxTokens: 2000,
				cost: {
					input: 2,
					output: 3,
					cacheRead: 1,
					cacheWrite: 4,
					tiers: [{ inputTokensAbove: 1000, input: 5, output: 6, cacheRead: 0, cacheWrite: 0 }],
				},
			});
		} else {
			expect(model).toMatchObject({
				name: "first",
				reasoning: false,
				input: ["text"],
				contextWindow: model.provider === "github-copilot" ? 128000 : 4096,
				maxTokens: model.provider === "github-copilot" ? 8192 : 4096,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			});
		}
	}
	for (const [provider, api, baseUrl] of [
		["anthropic", "anthropic-messages", "https://api.anthropic.com"],
		["google", "google-generative-ai", "https://generativelanguage.googleapis.com/v1beta"],
		["openai", "openai-responses", "https://api.openai.com/v1"],
		["groq", "openai-completions", "https://api.groq.com/openai/v1"],
		["cerebras", "openai-completions", "https://api.cerebras.ai/v1"],
		["mistral", "mistral-conversations", "https://api.mistral.ai"],
	]) {
		expect(models.filter((model) => model.provider === provider)).toEqual([
			expect.objectContaining({ api, baseUrl }),
			expect.objectContaining({ api, baseUrl }),
		]);
	}
	expect(models.find((model) => model.provider === "cloudflare-workers-ai")?.compat).toEqual({
		sendSessionAffinityHeaders: true,
	});
});

it("applies provider exclusions before emitting models with the same source IDs", async () => {
	const active = { tool_call: true };
	const deprecated = { ...active, status: "deprecated" };
	const input = {
		"amazon-bedrock": { models: { "ai21.jamba": active, "mistral.mistral-7b-instruct-v0": active } },
		"cloudflare-ai-gateway": { models: { "openai/example": active, "other/example": active, missing: active } },
		togetherai: { models: { old: deprecated } },
		opencode: { models: { old: deprecated } },
		"github-copilot": { models: { old: deprecated } },
		"kimi-code-plan-global": { models: { k2p5: active, "kimi-for-coding": active } },
		xiaomi: { models: { "mimo-v2-flash": active } },
	};
	vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(input)));
	vi.spyOn(console, "log").mockImplementation(() => {});
	const models = await loadModelsDevData();
	expect(models.map(({ provider, id }) => [provider, id])).toEqual([
		["cloudflare-ai-gateway", "example"],
		["kimi-coding", "kimi-for-coding"],
		["xiaomi", "mimo-v2-flash"],
	]);
});

it("retains Kimi only when the Cloudflare gateway still has a live catalog", async () => {
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(commandCode, "loadCommandCodeModels").mockResolvedValue([
		{
			id: "fixture",
			name: "Fixture",
			api: "command-code-generate",
			provider: "command-code",
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text"],
			cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 1024,
		},
	]);
	const gateway = "cloudflare-ai-gateway";
	const models: Record<string, { tool_call: boolean }> = {};
	const feeds = new Map<string, unknown>([
		["models.dev", { openai: { models: { fixture: { tool_call: true } } }, [gateway]: { models } }],
		["openrouter.ai", { data: [{ id: "fixture", name: "Fixture", supported_parameters: ["tools"] }] }],
		["ai-gateway.vercel.sh", { data: [{ id: "fixture", tags: ["tool-use"] }] }],
	]);
	vi.stubGlobal("fetch", async (url: string) => Response.json(feeds.get(new URL(url).hostname)));
	expect(catalogPairs(await generate()).has(gateway)).toBe(false);
	models["openai/example"] = { tool_call: true };
	expect(catalogPairs(await generate()).get(gateway)).toEqual(
		new Set(["example", "workers-ai/@cf/moonshotai/kimi-k2.6"]),
	);
});

it("takes Together's wire options and effort map from the same model family", async () => {
	const reasoning = { tool_call: true, reasoning: true };
	const models = {
		plain: { tool_call: true },
		"deepseek-ai/DeepSeek-R1": reasoning,
		"deepseek-ai/DeepSeek-V4-Pro": reasoning,
		"openai/gpt-oss-20b": reasoning,
		generic: reasoning,
	};
	vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ together: { models } })));
	vi.spyOn(console, "log").mockImplementation(() => {});
	const routes = await loadModelsDevData();
	expect(
		routes.map(({ compat, thinkingLevelMap }) => [
			compat && "thinkingFormat" in compat ? compat.thinkingFormat : undefined,
			compat && "supportsReasoningEffort" in compat && compat.supportsReasoningEffort,
			thinkingLevelMap,
		]),
	).toEqual([
		[undefined, false, undefined],
		[undefined, false, { off: null, minimal: null, low: null, medium: null }],
		["together", true, { minimal: null, low: null, medium: null, high: "high", xhigh: null }],
		["openai", true, { off: null, minimal: null }],
		["together", false, { minimal: null, low: null, medium: null }],
	]);
});

it("distinguishes free base prices from incomplete rates, including context tiers", () => {
	const free = { prompt: "0", completion: 0 };
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	expect(parseOpenRouterCatalogCost(free, "text")).toEqual({ cost: zero });
	for (const pricing of [undefined, { prompt: "0" }, { ...free, prompt: "-1" }, { ...free, input_cache_read: "-1" }]) {
		expect(parseOpenRouterCatalogCost(pricing, "text")).toEqual({ cost: zero, costDefaulted: true });
	}
	const tiers = { ...free, overrides: [{ min_prompt_tokens: 1234, prompt: "0.000002", completion: "-1" }] };
	expect(parseOpenRouterCatalogCost(tiers, "text")).toEqual({
		cost: { ...zero, tiers: [{ ...zero, input: 2, inputTokensAbove: 1234 }] },
		costDefaulted: true,
	});
});

it("keeps raw live generators away from committed files, even under a fetch override", async () => {
	const { runModelCatalogGeneration } = await vi.importActual<
		typeof import("../scripts/model-catalog-generation-policy.ts")
	>("../scripts/model-catalog-generation-policy.ts");
	const catalogPath = "/virtual/catalog.ts";
	const generate = vi.fn(async () => "unused");
	for (const outputPath of [undefined, catalogPath]) {
		await expect(
			runModelCatalogGeneration({ catalogPath, outputPath, fetchRequested: "1", generate }),
		).rejects.toThrow("staging file");
	}
	expect(generate).not.toHaveBeenCalled();
});
