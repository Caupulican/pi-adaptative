import { describe, expect, it, vi } from "vitest";
import { findCatalogAlias, getSupportedThinkingLevels } from "../src/models.ts";
import { formatCommandCodePlanLabel, getCommandCodePlanMonthlyCredits } from "../src/providers/command-code-account.ts";
import {
	COMMAND_CODE_CATALOG_BYTES,
	commandCodeModels,
	fetchCommandCodeCatalog,
	projectCommandCodeCatalog,
	readCommandCodeCatalog,
} from "../src/providers/command-code-catalog.ts";

const rates = { inputCost: 1, outputCost: 2, cacheReadCost: 0.1, cacheWriteCost: 0.5 };
const row = {
	id: "example/model",
	name: "Example",
	behaviorProfile: "standard-v1",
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

	it("keeps case aliases on one row, not on competing rows, and excludes unsupported profiles", () => {
		const variant = row.id.toUpperCase();
		expect(read(catalog({ ...row, aliases: [variant] }))[0].catalogAliases).toEqual([variant]);
		expect(() => read(catalog(row, { id: variant, hidden: true }))).toThrow("duplicate id");
		expect(read(catalog({ ...row, behaviorProfile: "future-v2" }))).toEqual([]);
		expect(() => read(catalog({ ...row, behaviorProfile: null }))).toThrow("profile");
		expect(() => read(catalog({ ...row, name: "broken\nrow" }))).toThrow("name");
	});

	it("refuses incomplete snapshots and header-unsafe versions", () => {
		const snapshot = {
			...catalog(row),
			object: "list",
			catalogVersion: "v1",
			refreshAfterSeconds: 900,
			roles: { default: row.id },
		};
		expect(projectCommandCodeCatalog(snapshot).models[0].id).toBe(row.id);
		for (const reasoningEfforts of [null, [], ["high"], ["high", "future"]]) {
			const { models } = projectCommandCodeCatalog({ ...snapshot, data: [{ ...row, reasoningEfforts }] });
			expect(getSupportedThinkingLevels(models[0])).toEqual(reasoningEfforts?.length ? ["high"] : ["off"]);
		}
		for (const change of [
			{ roles: { default: "absent" } },
			{ catalogVersion: "v1\r\n" },
			{ refreshAfterSeconds: 0 },
			{ data: [{ ...row, pricing: null }] },
			{ data: [{ ...row, reasoningEfforts: [""] }] },
			{ data: [{ ...row, reasoningEfforts: ["future"] }] },
		]) {
			expect(() => projectCommandCodeCatalog({ ...snapshot, ...change })).toThrow("Command Code catalogue:");
		}
	});

	it("bounds the response and rejects redirects, partial content and unmatched revalidation", async () => {
		const request = vi.spyOn(globalThis, "fetch");
		try {
			for (const response of [
				new Response(null, { status: 304 }),
				new Response(null, { status: 302 }),
				new Response("{}", { status: 206 }),
				new Response(`${" ".repeat(COMMAND_CODE_CATALOG_BYTES)}{}`),
			]) {
				request.mockResolvedValueOnce(response);
				await expect(fetchCommandCodeCatalog(new AbortController().signal)).rejects.toThrow();
			}
			request.mockResolvedValueOnce(new Response(null, { status: 304, headers: { etag: '"other"' } }));
			await expect(fetchCommandCodeCatalog(new AbortController().signal, "v1")).rejects.toThrow();
		} finally {
			request.mockRestore();
		}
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
