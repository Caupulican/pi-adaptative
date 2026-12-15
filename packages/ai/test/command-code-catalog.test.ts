import { describe, expect, it, vi } from "vitest";
import { commandCodeModels, readCommandCodeCatalog } from "../scripts/command-code-catalog.ts";
import { findCatalogAlias } from "../src/models.ts";
import { formatCommandCodePlanLabel, getCommandCodePlanMonthlyCredits } from "../src/providers/command-code-account.ts";

const rates = { inputCost: 1, outputCost: 2, cacheReadCost: 0.1, cacheWriteCost: 0.5 };
const row = {
	id: "example/model",
	name: "Example",
	context_length: 100_000,
	maxOutputTokens: null,
	inputModalities: ["text", "image", "file"],
	reasoningEfforts: ["low", "high", "max"],
	display: { group: "OpenAI" },
	aliases: ["example/old-name"],
	minimumPlan: "individual-goat",
	pricing: {
		...rates,
		contextTiers: [{ maxContext: 50_000, rates }, { rates: { ...rates, inputCost: 3 } }],
	},
};
const catalog = (...data: unknown[]) => ({ schemaVersion: 1, data });
const read = readCommandCodeCatalog;

describe("Command Code catalog admission", () => {
	it("projects canonical visible rows and retains declared capability and tier prices", () => {
		const models = commandCodeModels(read(catalog(row, { id: "hidden", hidden: true })), vi.fn());
		expect(models).toHaveLength(1);
		expect(models[0]).toMatchObject({
			id: "example/model",
			input: ["text", "image"],
			upstream: "openai",
			catalogMinimumPlan: "GOAT",
			catalogAliases: row.aliases,
			maxTokens: 64_000,
			thinkingLevelMap: { minimal: null, off: null, medium: null, max: "max" },
			cost: {
				input: 1,
				output: 2,
				cacheRead: 0.1,
				cacheWrite: 0.5,
				tiers: [{ inputTokensAbove: 50_000, input: 3, output: 2, cacheRead: 0.1, cacheWrite: 0.5 }],
			},
		});
	});

	it("keeps aliases scoped to one visible model and rejects ambiguous lookups", () => {
		const models = commandCodeModels(
			read(catalog(row, { id: "hidden", aliases: ["old-hidden"], hidden: true })),
			vi.fn(),
		);
		const alias = row.aliases[0];
		expect(findCatalogAlias(models, "command-code", alias)).toBe(models[0]);
		expect(findCatalogAlias(models, "other", alias)).toBeUndefined();
		expect(findCatalogAlias(models, "command-code", "old-hidden")).toBeUndefined();
		expect(findCatalogAlias([...models, { ...models[0], id: "other" }], "command-code", alias)).toBeUndefined();
	});

	it("omits explicitly absent prices and reports each omission", () => {
		const warn = vi.fn();
		const { pricing: _pricing, ...withoutPrice } = row;
		const models = commandCodeModels(
			read(catalog({ ...row, pricing: null }, { ...withoutPrice, id: "other", aliases: [] })),
			warn,
		);
		expect(models).toEqual([]);
		expect(warn).toHaveBeenCalledTimes(2);
	});

	it("rejects duplicate IDs even when either row is hidden", () => {
		expect(() => read(catalog(row, { id: row.id, hidden: true }))).toThrow("duplicate id");
		expect(() => read(catalog({ id: row.id, hidden: true }, row))).toThrow("duplicate id");
		expect(() => read(catalog(row, { id: row.aliases[0], hidden: true }))).toThrow("duplicate id");
		expect(() => read(catalog({ ...row, aliases: [row.id] }))).toThrow("duplicate id");
		expect(read(catalog({ ...row, minimumPlan: "new-plan" }))[0].catalogMinimumPlan).toBeUndefined();
	});

	it("shares plan names without inferring a plan allowance for unknown variants", () => {
		expect(formatCommandCodePlanLabel("individual-goat")).toBe("GOAT");
		expect(formatCommandCodePlanLabel("individual_pro_v1")).toBe("Pro v1");
		expect(read(catalog({ ...row, minimumPlan: "individual-pro-v1" }))[0].catalogMinimumPlan).toBe("Pro");
		expect(read(catalog({ ...row, minimumPlan: "individual-pro-v99" }))[0].catalogMinimumPlan).toBeUndefined();
		expect(getCommandCodePlanMonthlyCredits("individual-pro-v99")).toBeUndefined();
	});

	it("rejects malformed visible metadata and prices instead of silently dropping rows", () => {
		for (const entry of [
			{ ...row, context_length: 0 },
			{ ...row, inputModalities: ["text", 1] },
			{ ...row, reasoningEfforts: "high" },
			{ ...row, pricing: { ...rates, inputCost: -1 } },
			{ ...row, pricing: { ...rates, contextTiers: [{ maxContext: 50_000, rates }] } },
		])
			expect(() => read(catalog(entry))).toThrow("Command Code catalogue:");
		expect(() => read(catalog({ ...row, hidden: "yes" }))).toThrow("hidden is not a boolean");
		expect(() => read(catalog())).toThrow("no model list");
	});
});
