import { afterEach, expect, it, vi } from "vitest";

vi.mock("../scripts/model-catalog-generation-policy.ts", () => ({ runModelCatalogGeneration: vi.fn() }));

import { fetchOpenRouterImageModels } from "../scripts/generate-image-models.ts";
import { runModelCatalogGeneration } from "../scripts/model-catalog-generation-policy.ts";

const generate = vi.mocked(runModelCatalogGeneration).mock.calls[0][0].generate;

const model = {
	id: "provider/image",
	name: "Image",
	architecture: { input_modalities: ["text", "image"], output_modalities: ["image"] },
	pricing: { prompt: "0.000001", completion: "-1", input_cache_read: 0.0000001 },
};

afterEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

it("projects a valid image feed with optional cache prices", async () => {
	vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ data: [model] })));
	const models = await fetchOpenRouterImageModels();
	expect(models).toHaveLength(1);
	expect(models[0]).toMatchObject({
		id: model.id,
		input: ["text", "image"],
		output: ["image"],
		cost: { input: 1, output: 0, cacheRead: 0.1, cacheWrite: 0 },
		costDefaulted: true,
	});
});

it("marks image-specific charges that token rates cannot represent", async () => {
	const pricing = { prompt: "0", completion: "0" };
	vi.stubGlobal(
		"fetch",
		vi.fn().mockResolvedValue(Response.json({ data: [{ ...model, pricing: { ...pricing, image_output: "0.01" } }] })),
	);
	expect((await fetchOpenRouterImageModels())[0]?.costDefaulted).toBe(true);
	vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ data: [{ ...model, pricing }] })));
	expect((await fetchOpenRouterImageModels())[0]?.costDefaulted).toBeUndefined();
});

it("does not publish when the feed fails, is empty, or contains unusable records", async () => {
	const cases = [
		new Response("unavailable", { status: 503 }),
		Response.json({}),
		Response.json({ data: [] }),
		Response.json({ data: [{ ...model, architecture: { ...model.architecture, output_modalities: ["text"] } }] }),
		Response.json({ data: [model, model] }),
		Response.json({ data: [{ ...model, pricing: { prompt: "1oops" } }] }),
		Response.json({ data: [{ ...model, pricing: { prompt: "Infinity" } }] }),
		Response.json({ data: [{ ...model, pricing: { image: "invalid" } }] }),
		Response.json({ data: [{ ...model, architecture: { ...model.architecture, input_modalities: ["audio"] } }] }),
		Response.json({ data: [{ ...model, id: "" }] }),
	];
	for (const response of cases) {
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
		await expect(generate()).rejects.toThrow();
	}
	vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
	await expect(generate()).rejects.toThrow("offline");
});
