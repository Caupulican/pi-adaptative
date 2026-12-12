import { afterEach, expect, it, vi } from "vitest";

// Exercise the real feed adapter without invoking the executable's catalog publication step.
vi.mock("../scripts/model-catalog-generation-policy.ts", () => ({ runModelCatalogGeneration: vi.fn() }));

import { loadModelsDevData } from "../scripts/generate-models.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("keeps models.dev provider order, tool filtering and shared metadata across simple and specialized routes", async () => {
	const providers = ["anthropic", "google", "openai", "groq", "cerebras", "cloudflare-workers-ai", "mistral"];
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
			Response.json(Object.fromEntries([...providers].reverse().map((provider) => [provider, { models: fixture }]))),
		);
	vi.stubGlobal("fetch", fetch);
	vi.spyOn(console, "log").mockImplementation(() => {});
	const models = await loadModelsDevData();
	expect(fetch).toHaveBeenCalledExactlyOnceWith("https://models.dev/api.json", undefined);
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
				contextWindow: 4096,
				maxTokens: 4096,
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
