import { expect, it } from "vitest";
import { parseChatCompletionUsage } from "../src/providers/chat-completion-usage.ts";
import type { ImagesModel } from "../src/types.ts";

const model: ImagesModel<"openrouter-images"> = {
	id: "example/image",
	name: "Image",
	api: "openrouter-images",
	provider: "openrouter",
	baseUrl: "https://openrouter.ai/api/v1",
	input: ["text"],
	output: ["image"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	costDefaulted: true,
};

it("preserves provider totals including zero while calculating token breakdowns", () => {
	for (const total of [0, 0.25]) {
		const usage = parseChatCompletionUsage({ prompt_tokens: 1_000_000, completion_tokens: 2, cost: total }, model);
		expect(usage.cost.total).toBe(total);
		expect(usage.cost.input).toBe(1);
	}
	expect(parseChatCompletionUsage({ prompt_tokens: 1_000_000 }, model).cost.total).toBe(1);
	expect(() => parseChatCompletionUsage({ cost: -1 }, model)).toThrow("Invalid provider-reported cost");
});

it("retains streamed costs and counts cache reads and writes independently", () => {
	const state: { cost?: number } = {};
	parseChatCompletionUsage({ cost: 0 }, model, state);
	const usage = parseChatCompletionUsage(
		{
			prompt_tokens: 100,
			completion_tokens: 5,
			prompt_tokens_details: { cached_tokens: 30, cache_write_tokens: 20 },
		},
		model,
		state,
	);
	expect(usage).toMatchObject({
		input: 50,
		output: 5,
		cacheRead: 30,
		cacheWrite: 20,
		totalTokens: 105,
		cost: { total: 0 },
	});
});
