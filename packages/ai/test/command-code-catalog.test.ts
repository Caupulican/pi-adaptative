import { describe, expect, it, vi } from "vitest";
import { findCatalogAlias, getSupportedThinkingLevels } from "../src/models.ts";
import { formatCommandCodePlanLabel, getCommandCodePlanMonthlyCredits } from "../src/providers/command-code-account.ts";
import {
	AccountRequestError,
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
const snapshot = {
	...catalog(row),
	object: "list",
	catalogVersion: "v1",
	refreshAfterSeconds: 900,
	roles: { default: row.id },
};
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

	it("includes hidden rows only on opt-in and distinguishes omitted prices from declared rates", () => {
		const hidden = { ...row, hidden: true, id: "hidden", aliases: ["old-hidden"] };
		const { pricing: _pricing, ...unpriced } = hidden;
		const body = {
			...snapshot,
			data: [
				row,
				hidden,
				{ ...unpriced, id: "missing", aliases: [] },
				{ ...unpriced, id: "null", aliases: [], pricing: null },
				{ ...row, id: "visible-unpriced", aliases: [], pricing: null },
			],
		};
		const [visible] = projectCommandCodeCatalog(snapshot).models;
		expect(projectCommandCodeCatalog(body).models).toEqual([visible]);
		const { models } = projectCommandCodeCatalog(body, undefined, { includeHidden: true });
		expect(models.map((m) => m.id)).toEqual([row.id, hidden.id, "missing", "null"]);
		expect(models[0]).toEqual(visible);
		expect(models[1]).toEqual({ ...visible, id: hidden.id, catalogAliases: hidden.aliases, catalogHidden: true });
		for (const model of models.slice(2)) {
			expect(model).toMatchObject({
				catalogHidden: true,
				costDefaulted: true,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			});
		}
		for (const id of [hidden.id, ...hidden.aliases, "missing", "visible-unpriced"]) {
			expect(() =>
				projectCommandCodeCatalog({ ...body, roles: { default: id } }, undefined, { includeHidden: true }),
			).toThrow("default model unavailable");
		}
	});

	it("isolates unsupported or malformed hidden metadata while enforcing unique identities", () => {
		const warn = vi.fn();
		const hidden = { ...row, hidden: true, aliases: [] };
		const project = (...entries: unknown[]) =>
			projectCommandCodeCatalog({ ...snapshot, data: [row, ...entries] }, warn, { includeHidden: true });
		const { models } = project(
			{ ...hidden, id: "future", behaviorProfile: "future-v2" },
			{ ...hidden, id: "missing-profile", behaviorProfile: null },
			{ ...hidden, id: "invalid-context", context_length: 0 },
			{ ...hidden, id: "invalid-price", pricing: { ...rates, inputCost: -1 } },
		);
		expect(models).toEqual(projectCommandCodeCatalog(snapshot).models);
		expect(warn).toHaveBeenCalledTimes(3);
		expect(() => project({ ...hidden, id: row.aliases[0] })).toThrow("duplicate id");
	});

	it("refuses incomplete snapshots and header-unsafe versions", () => {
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

	it("bounds catalog responses and limits Retry-After to 429 and 503", async ({ onTestFinished }) => {
		const get = vi.spyOn(globalThis, "fetch");
		onTestFinished(() => get.mockRestore());
		const signal = new AbortController().signal;
		for (const [status, retry, retryAfterMs] of [
			[304, "2", undefined],
			[302, "3", undefined],
			[206, "4", undefined],
			[429, "1800", 1_800_000],
			[503, new Date(Date.now() + 5 * 86_400_000).toUTCString(), 345_600_000],
			[503, "invalid", undefined],
		] as const) {
			const headers = { "retry-after": retry };
			get.mockResolvedValueOnce(new Response(status === 304 ? null : "{}", { status, headers }));
			const result = fetchCommandCodeCatalog(signal);
			await expect(result).rejects.toBeInstanceOf(AccountRequestError);
			await expect(result).rejects.toMatchObject({ status, retryAfterMs });
		}
		get.mockResolvedValueOnce(new Response(`${" ".repeat(COMMAND_CODE_CATALOG_BYTES)}{}`));
		await expect(fetchCommandCodeCatalog(signal)).rejects.toThrow("too large");
		get.mockResolvedValueOnce(new Response(null, { status: 304, headers: { etag: '"other"' } }));
		await expect(fetchCommandCodeCatalog(signal, "v1")).rejects.toMatchObject({ status: 304 });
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
