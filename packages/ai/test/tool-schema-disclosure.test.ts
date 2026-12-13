import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { readOnlyProviderPayloadHook } from "../src/history-work.ts";
import { applyProviderPayloadHook } from "../src/providers/provider-runtime.ts";
import {
	collectToolActivationNames,
	discloseToolSchemas,
	harnessDeferredToolNames,
	planToolSchemaDisclosure,
	searchDeferredToolSchemas,
	snapshotToolSchema,
	TOOL_SCHEMA_SEARCH_DETAILS_KIND,
} from "../src/tool-schema-disclosure.ts";
import type { Context, Tool, ToolResultMessage } from "../src/types.ts";

const model = { api: "openai-completions", provider: "openai", id: "fixture", baseUrl: "https://fixture.invalid" };

function fixture() {
	const search: Tool = {
		name: "tool_search",
		description: "Find deferred tools",
		parameters: Type.Object({ query: Type.String() }),
	};
	const resident: Tool = {
		name: "resident",
		description: "Always available",
		parameters: Type.Object({}),
		neverDefer: true,
	};
	const deferred: Tool[] = Array.from({ length: 9 }, (_, index) => ({
		name: `remote_${index}`,
		description: `Search topic ${index}. More guidance.\n${"x".repeat(17_000)}`,
		parameters: Type.Object({ value: Type.String() }),
	}));
	const context: Context = { messages: [], tools: [search, resident, ...deferred] };
	const disclose = (current = context, currentModel = model, appendActivated = true) =>
		discloseToolSchemas(currentModel, current, { appendActivated });
	const catalog = (current = context, currentModel = model) =>
		disclose(current, currentModel).context.tools!.find((tool) => tool.name === "tool_search")!;
	return { search, resident, deferred, context, disclose, catalog };
}

function searchResult(query: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "search-call",
		toolName: "tool_search",
		content: [{ type: "text", text: "untrusted retained expansion" }],
		details: { kind: TOOL_SCHEMA_SEARCH_DETAILS_KIND, query, maxResults: 10 },
		isError: false,
		timestamp: 1,
	};
}

describe("harness deferred catalog", () => {
	it("isolates mutable hook declarations across wire formats without copying history or SDK options", async () => {
		const snapshot = snapshotToolSchema(fixture().resident);
		const signal = new AbortController().signal;
		const message = { role: "user", content: "hello" };
		const declarations = () => ({ tools: [snapshot] });
		const body = {
			...declarations(),
			params: declarations(),
			toolConfig: declarations(),
			config: { ...declarations(), signal },
			input: [
				message,
				{ type: "additional_tools", ...declarations() },
				{ type: "tool_search_output", ...declarations() },
			],
		};
		const owners = [body, body.params, body.toolConfig, body.config, ...body.input.filter((item) => "tools" in item)];
		const target = { ...model, api: "openai-completions" as const };
		await applyProviderPayloadHook(
			body,
			target,
			readOnlyProviderPayloadHook(() => undefined),
		);
		for (const owner of owners) expect(owner.tools[0]).toBe(snapshot);
		const sent = await applyProviderPayloadHook(body, target, () => {
			for (const owner of owners) Object.assign(owner.tools[0]!.parameters, { description: "local edit" });
		});
		for (const owner of owners) expect(owner.tools[0]!.parameters).toHaveProperty("description", "local edit");
		expect(snapshot.parameters).not.toHaveProperty("description");
		expect(sent.input[0]).toBe(message);
		expect(sent.config.signal).toBe(signal);
	});

	it("refreshes cost, residency and search terms when a tool wrapper is reused", () => {
		const { context, deferred } = fixture();
		const selected = deferred[0]!;
		const plan = () => planToolSchemaDisclosure(model, context.tools!);
		const match = (term: string) => searchDeferredToolSchemas(plan(), term, 1);
		selected.parameters = Type.Object({ blueprint: Type.String() });
		expect(match("blueprint")).toEqual([selected]);
		selected.parameters = Type.Object({ replacement: Type.Number() });
		expect(match("blueprint")).toEqual([]);
		expect(match("replacement")).toEqual([selected]);
		selected.description = "Small tool";
		expect(plan().eagerToolNames.has(selected.name)).toBe(true);
		selected.name = "renamed";
		selected.description = "x".repeat(17_000);
		expect(plan().deferredToolNames.has("renamed")).toBe(true);
		expect(match("remote_0")).toEqual([]);
	});

	it("isolates immutable wire schemas and observes in-place SDK edits on the next plan", () => {
		const { context, deferred } = fixture();
		const source = deferred[0]!;
		const parameters = { type: "object", properties: { action: { type: "string", description: "orchard" } } };
		source.parameters = parameters;
		const captured = snapshotToolSchema(source);
		const frozen = captured.parameters as typeof parameters;
		expect(snapshotToolSchema(captured)).toBe(captured);
		expect(Object.isFrozen(frozen.properties.action)).toBe(true);
		const plan = () => planToolSchemaDisclosure(model, context.tools!);
		const first = plan();
		expect(searchDeferredToolSchemas(first, "orchard", 1)).toEqual([source]);
		parameters.properties.action.description = "observatory";
		const next = plan();
		expect(next.metrics.deferredSchemaCharacters - first.metrics.deferredSchemaCharacters).toBe(4);
		expect(searchDeferredToolSchemas(next, "orchard", 1)).toEqual([]);
		expect(searchDeferredToolSchemas(next, "observatory", 1)).toEqual([source]);
		expect(frozen.properties.action.description).toBe("orchard");
	});

	it("reserves late pinned schemas before fitting optional ones and measures each declaration once", () => {
		const { context, resident, deferred } = fixture();
		const parameters = { type: "object", properties: {} };
		const read = vi.fn(() => parameters);
		const tiny = {
			...deferred[0]!,
			description: "Small tool",
			get parameters() {
				return read();
			},
		};
		resident.description = "x".repeat(17_000);
		const plan = planToolSchemaDisclosure(model, [context.tools![0]!, tiny, ...deferred.slice(1), resident]);
		expect(plan.eagerToolNames).toEqual(new Set(["tool_search", "resident"]));
		expect(plan.deferredToolNames.has(tiny.name)).toBe(true);
		expect(read).toHaveBeenCalledTimes(1);
	});

	it("skips catalog formatting when ordered names and descriptions are unchanged", () => {
		const f = fixture();
		const split = vi.spyOn(String.prototype, "split");
		const formatted = () => split.mock.contexts.some((value) => String(value) === f.deferred[0]!.description);
		try {
			const first = f.catalog();
			expect(formatted()).toBe(true);
			split.mockClear();
			const second = f.catalog({ ...f.context, tools: f.context.tools!.map((tool) => ({ ...tool })) });
			// The source search-tool identity owns its one-entry cache.
			expect(second).not.toBe(first);
			split.mockClear();
			expect(
				f.catalog({ ...f.context, tools: [f.search, f.resident, ...f.deferred.map((tool) => ({ ...tool }))] }),
			).toBe(first);
			expect(formatted()).toBe(false);
			expect(first.description).toContain("remote_0: Search topic 0");
			expect(first.description).not.toContain("More guidance");
		} finally {
			split.mockRestore();
		}
	});

	it("updates mutated catalog text, ordering and the search tool's own metadata", () => {
		const f = fixture();
		const initial = f.catalog();
		f.deferred[0]!.description = `Revised topic.\n${"x".repeat(17_000)}`;
		const revised = f.catalog();
		expect(revised).not.toBe(initial);
		expect(revised.description).toContain("remote_0: Revised topic");
		f.context.tools = [f.search, f.resident, ...f.deferred.toReversed()];
		const reordered = f.catalog();
		expect(reordered.description.indexOf("remote_8:")).toBeLessThan(reordered.description.indexOf("remote_0:"));
		f.search.description = "Find the current catalog";
		f.search.parameters = Type.Object({ query: Type.String(), count: Type.Integer() });
		const metadata = f.catalog();
		expect(metadata.description).toMatch(/^Find the current catalog\n/u);
		expect(metadata.parameters).toBe(f.search.parameters);
	});

	it("rebuilds for residency and scope changes and replans against the current model", () => {
		const f = fixture();
		const first = f.catalog();
		f.deferred[0]!.neverDefer = true;
		const narrower = f.catalog();
		expect(narrower.description).not.toContain("remote_0:");
		expect(harnessDeferredToolNames(first)?.has("remote_0")).toBe(true);
		expect(harnessDeferredToolNames(narrower)?.has("remote_0")).toBe(false);
		f.context.tools = [
			f.search,
			f.resident,
			f.deferred[0]!,
			...f.deferred.slice(2),
			{ ...f.deferred[1]!, name: "replacement" },
		];
		const scoped = f.catalog();
		expect(scoped.description).not.toContain("remote_0:");
		expect(scoped.description).not.toContain("remote_1:");
		expect(scoped.description).toContain("replacement:");
		const native = { ...model, api: "openai-codex-responses", provider: "openai-codex", id: "gpt-6.1-sol" };
		expect(f.disclose(f.context, native).decision.plan.mode).toBe("native");
		expect(f.catalog(f.context, native)).toBe(f.search);
		expect(f.catalog()).toBe(scoped);
		expect(f.disclose({ ...f.context, tools: f.context.tools.slice(0, 3) }).decision.plan.mode).toBe("eager");
	});
});

it("searches only the current deferred set and preserves first-use activation order", () => {
	const f = fixture();
	const plan = planToolSchemaDisclosure(model, f.context.tools!);
	const query = "select:remote_2,resident,remote_1,remote_2,missing";
	const result = searchResult(query);
	expect(searchDeferredToolSchemas(plan, query, 10).map((tool) => tool.name)).toEqual(["remote_2", "remote_1"]);
	expect([...collectToolActivationNames(plan, [result, "remote_2", "remote_4"])]).toEqual([
		"remote_2",
		"remote_1",
		"remote_4",
	]);
	const disclosed = discloseToolSchemas(
		model,
		{ ...f.context, messages: [result] },
		{
			appendActivated: true,
			forcedToolName: "remote_4",
		},
	);
	expect(disclosed.context.tools!.map((tool) => tool.name)).toEqual([
		"tool_search",
		"resident",
		"remote_2",
		"remote_1",
		"remote_4",
	]);
	expect(disclosed.context.messages[0]!.content).toEqual([
		{ type: "text", text: expect.stringContaining('"name":"remote_2"') },
	]);
	expect(result.content).toEqual([{ type: "text", text: "untrusted retained expansion" }]);
	expect(
		f.disclose({ ...f.context, messages: [result] }, model, false).context.tools!.map((tool) => tool.name),
	).toEqual(["tool_search", "resident"]);
	expect(planToolSchemaDisclosure(model, disclosed.context.tools!).mode).toBe("disclosed");
});
