import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import {
	clampThinkingLevel,
	getModel,
	getSupportedThinkingLevels,
	getThinkingCapabilities,
	resolveModelThinkingLevel,
	stepThinkingLevel,
} from "../src/models.ts";
import {
	getOpenAICodexUsage,
	listOpenAICodexAccountModels,
	OpenAICodexAccountError,
} from "../src/providers/openai-codex-account.ts";
import {
	streamOpenAICodexResponses,
	streamSimpleOpenAICodexResponses,
} from "../src/providers/openai-codex-responses.ts";
import { captureCodexToolSurface, convertCodexTools } from "../src/providers/openai-codex-tool-surface.ts";
import { applyProviderPayloadHook, createAssistantMessage } from "../src/providers/provider-runtime.ts";
import * as schemaDisclosure from "../src/tool-schema-disclosure.ts";
import type { Model, Tool } from "../src/types.ts";

const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } };
const accessToken = `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.fixture`;
const model = { slug: "fixture-model", visibility: "list", priority: 1, supported_in_api: true };
const catalogLimit = 2 * 1024 * 1024;

function catalogResponse(bytes: number): Response {
	const entry = { ...model, base_instructions: "" };
	const body = { models: [entry] };
	entry.base_instructions = "x".repeat(bytes - JSON.stringify(body).length);
	return Response.json(body);
}

describe("Codex account response limits", () => {
	it("retains provider-specific errors and server retry timing", async () => {
		const usage = getOpenAICodexUsage({
			accessToken,
			fetch: async () => new Response(null, { status: 429, headers: { "retry-after": "3" } }),
		});
		await expect(usage).rejects.toBeInstanceOf(OpenAICodexAccountError);
		await expect(usage).rejects.toMatchObject({ name: "OpenAICodexAccountError", status: 429, retryAfterMs: 3000 });
	});

	it.each([893_483, catalogLimit])("reads a %i-byte model listing containing provider instructions", async (bytes) => {
		const models = await listOpenAICodexAccountModels({ accessToken, fetch: async () => catalogResponse(bytes) });
		expect(models).toEqual([
			{ slug: model.slug, displayName: model.slug, visibility: "list", supportedInApi: true, priority: 1 },
		]);
	});

	it("rejects the listing one byte above the catalog limit", async () => {
		await expect(
			listOpenAICodexAccountModels({ accessToken, fetch: async () => catalogResponse(catalogLimit + 1) }),
		).rejects.toThrow("exceeded the 2048 KiB limit");
	});

	it("retains the smaller limit for ordinary account reads", async () => {
		await expect(
			getOpenAICodexUsage({ accessToken, fetch: async () => new Response(" ".repeat(256 * 1024 + 1)) }),
		).rejects.toThrow("exceeded the 256 KiB limit");
	});
});

describe("Codex access programs", () => {
	it("keeps caller-specific choices, an empty list and missing discovery distinct", async () => {
		const entries = [
			{ cyber: ["future", "daybreak_red", "standard"], daybreak_availability: "available" },
			{ cyber: [], daybreak_availability: "enrollment_required" },
			{ cyber: ["future"], daybreak_availability: "future" },
			undefined,
		];
		const models = entries.map((available_access_programs, i) => ({
			...model,
			slug: String(i),
			available_access_programs,
		}));
		const listing = await listOpenAICodexAccountModels({ accessToken, fetch: async () => Response.json({ models }) });
		expect(listing.map((item) => item.availableAccessPrograms)).toEqual([
			{ cyber: ["daybreak_red", "standard"], daybreakAvailability: "available" },
			{ cyber: [], daybreakAvailability: "enrollment_required" },
			{ cyber: [] },
			undefined,
		]);
	});

	it("does not turn a malformed list into a Daybreak-only model", async () => {
		const models = [{ ...model, available_access_programs: { cyber: [null, "daybreak_blue"] } }];
		await expect(
			listOpenAICodexAccountModels({ accessToken, fetch: async () => Response.json({ models }) }),
		).rejects.toThrow("invalid available_access_programs");
	});

	it("uses a regular model for all three explicit programs and omits an unset choice", async () => {
		const astra = getModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
		const bodies: unknown[] = [];
		for (const openaiCodexAccessProgram of [undefined, "standard", "daybreak_blue", "daybreak_red"] as const) {
			await streamSimpleOpenAICodexResponses(
				{ ...astra, openaiCodexAccessProgram },
				{ messages: [] },
				{
					apiKey: accessToken,
					onPayload(payload) {
						bodies.push(payload);
						throw new Error("stop before transport");
					},
				},
			).result();
		}
		expect(bodies).toMatchObject([
			{ model: astra.id },
			{ model: astra.id, access_programs: { cyber: "standard" } },
			{ model: astra.id, access_programs: { cyber: "daybreak_blue" } },
			{ model: astra.id, access_programs: { cyber: "daybreak_red" } },
		]);
		expect(bodies[0]).not.toHaveProperty("access_programs");
		expect(astra.openaiCodexAccessProgram).toBeUndefined();
	});

	it("checks the final model after payload hooks without reserving names on unrelated providers", async () => {
		const payload = { model: "regular" };
		const replace = () => ({ model: "gpt-daybreak-blue-latest" });
		for (const provider of ["openai", "azure-openai-responses", "openai-codex", "other"]) {
			const result = applyProviderPayloadHook(
				payload,
				{ id: "regular", api: "openai-responses", provider },
				replace,
			);
			if (provider === "other") await expect(result).resolves.toEqual(replace());
			else await expect(result).rejects.toThrow("/daybreak on");
		}
	});

	it("rejects a hook that changes the chosen program before dispatch", async () => {
		const astra = getModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
		const result = await streamSimpleOpenAICodexResponses(
			{ ...astra, openaiCodexAccessProgram: "daybreak_blue" },
			{ messages: [] },
			{
				apiKey: accessToken,
				onPayload: () => ({ model: astra.id, access_programs: { cyber: "standard" } }),
			},
		).result();
		expect(result.errorMessage).toContain("changed the Codex access program");
	});

	it("excludes retired Daybreak model names from every built-in OpenAI route", () => {
		for (const provider of ["openai-codex", "openai", "azure-openai-responses"] as const) {
			for (const color of ["blue", "red"]) {
				expect(getModel(provider, `gpt-daybreak-${color}-latest`)).toBeUndefined();
			}
		}
	});
});

describe("Codex persistent reasoning", () => {
	const astra = getModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
	const unsupported = { ...astra, thinkingLevelMap: { ...astra.thinkingLevelMap, persistent: null } };

	it("steps through real advertised efforts without crossing into Persistent or reversing direction at Ultra", () => {
		const levels = getThinkingCapabilities(astra);
		expect(levels.effortMap?.ultra).toBe("xhigh");
		expect(stepThinkingLevel("xhigh", "up", levels)).toBe("max");
		expect(stepThinkingLevel("max", "up", levels)).toBeUndefined();
		expect(stepThinkingLevel("ultra", "down", levels)).toBe("high");
		expect(stepThinkingLevel("persistent", "down", levels)).toBeUndefined();
		expect(stepThinkingLevel("persistent", "up", levels)).toBeUndefined();
	});

	it("requires explicit intent and Codex catalog support", () => {
		expect(getSupportedThinkingLevels(astra)).toContain("persistent");
		expect(getSupportedThinkingLevels({ ...astra, provider: "openai" })).not.toContain("persistent");
		expect(clampThinkingLevel(unsupported, "persistent")).toBe("low");
		expect(resolveModelThinkingLevel(astra, undefined)).toBe("low");
		expect(resolveModelThinkingLevel({ ...astra, defaultThinkingLevel: "persistent" }, undefined)).toBe("medium");
		expect(
			clampThinkingLevel({ ...astra, thinkingLevelMap: { ...astra.thinkingLevelMap, ultra: null } }, "ultra"),
		).toBe("max");
	});

	it("sends the Codex wire effort for explicit persistent requests only", async () => {
		const bodies: unknown[] = [];
		const options = {
			apiKey: accessToken,
			onPayload(payload: unknown) {
				bodies.push(payload);
				throw new Error("stop before transport");
			},
		};
		const context = { messages: [] };
		await streamSimpleOpenAICodexResponses(astra, context, { ...options, reasoning: "persistent" }).result();
		await streamOpenAICodexResponses(astra, context, options).result();
		const rejected = await streamOpenAICodexResponses(unsupported, context, {
			...options,
			reasoningEffort: "persistent",
		}).result();
		expect(rejected.errorMessage).toContain("does not advertise persistent");
		expect(bodies).toMatchObject([
			{ reasoning: { effort: "disabled", summary: "auto" } },
			{ reasoning: { effort: "low" } },
		]);
	});
});

it("preserves an activated harness catalog when the new model supports native search", () => {
	const model = getModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
	const tools: Tool[] = [
		{ name: "tool_search", description: "Find tools", parameters: Type.Object({}) },
		...Array.from({ length: 10 }, (_, i) => ({
			name: `local_${i}`,
			description: "Local",
			parameters: Type.Object({}),
		})),
		{ name: "large", description: "x".repeat(17_000), parameters: Type.Object({}) },
	];
	const native = captureCodexToolSurface(model, tools);
	expect(convertCodexTools(native, true).map((tool) => tool.type)).toEqual(["namespace", "tool_search"]);
	const { context } = schemaDisclosure.discloseToolSchemas(
		{ ...model, compat: { supportsToolSearch: false } },
		{ messages: [], tools },
		{ appendActivated: true, forcedToolName: "large" },
	);
	const captured = captureCodexToolSurface(model, context.tools);
	expect(captured.toolSearch).toBeUndefined();
	const [group] = convertCodexTools(captured, true);
	expect(group?.type).toBe("namespace");
	if (group?.type !== "namespace") throw new Error("Expected Lite function declarations");
	expect(group.tools.map((tool) => tool.name)).toContain("large");
	expect(convertCodexTools(captured, false).every((tool) => tool.type === "function")).toBe(true);
});

it("captures one native search surface for payload, returned definitions and diagnostics across a reload", async () => {
	const model = {
		...(getModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">),
		openaiResponsesLite: false,
	};
	const parameters = Type.Object({ value: Type.Literal("before") });
	const needle: Tool = { name: "needle", description: "n".repeat(17_000), parameters };
	const tools: Tool[] = [
		{ name: "tool_search", description: "Find tools", parameters: Type.Object({ query: Type.String() }) },
		{
			name: "lookup.path",
			description: "Always available",
			parameters: Type.Object({ path: Type.String() }),
			neverDefer: true,
		},
		needle,
		...Array.from({ length: 8 }, (_, index) => ({
			name: `tool_${index}`,
			description: "x".repeat(17_000),
			parameters: Type.Object({}),
		})),
	];
	const item = {
		type: "tool_search_call",
		id: "search-item",
		call_id: "search-call",
		execution: "client",
		arguments: { query: "select:needle", maxResults: 1 },
	};
	const previous = createAssistantMessage(model, { stopReason: "toolUse" });
	previous.content.push({ type: "toolCall", id: "past", name: "lookup/path", arguments: {} });
	const retiredAlias = {
		type: "function_call",
		id: "retired",
		call_id: "alias",
		name: "lookup_path_2",
		arguments: "{}",
	};
	const events = [
		{ type: "response.output_item.added", output_index: 0, item },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.output_item.added", output_index: 1, item: retiredAlias },
		{ type: "response.output_item.done", output_index: 1, item: retiredAlias },
		{
			type: "response.completed",
			response: { id: "response", status: "completed", output: [item, retiredAlias] },
		},
	];
	const planning = vi.spyOn(schemaDisclosure, "planToolSchemaDisclosure");
	const transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
		const body = JSON.parse(String(init?.body));
		expect(body.tools.map((tool: { type: string; name?: string }) => tool.name ?? tool.type)).toEqual([
			"lookup_path",
			"tool_search",
		]);
		expect(body.tools[0].parameters.properties.path.description).toBe("Edited by the hook");
		expect(body.input).toContainEqual(expect.objectContaining({ type: "function_call", name: "lookup_path_2" }));
		return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	});
	try {
		const result = await streamOpenAICodexResponses(
			model,
			{ messages: [previous], tools },
			{
				apiKey: accessToken,
				transport: "sse",
				async onPayload(payload) {
					await Promise.resolve();
					const body = payload as { tools: { parameters: { properties: { path: { description?: string } } } }[] };
					body.tools[0]!.parameters.properties.path.description = "Edited by the hook";
					needle.name = "reloaded";
					Object.assign(parameters.properties.value, { const: "after" });
				},
			},
		).result();
		expect(result.stopReason).toBe("toolUse");
		expect(result.content).toContainEqual(expect.objectContaining({ type: "toolCall", name: "lookup_path_2" }));
		const search = result.content.find((block) => block.type === "toolCall");
		expect(search?.toolSearch?.tools).toEqual([
			{
				name: "needle",
				description: "n".repeat(17_000),
				parameters: Type.Object({ value: Type.Literal("before") }),
			},
		]);
		expect(result.diagnostics?.some((entry) => entry.type === "tool_schema_disclosure")).toBe(true);
		expect(planning).toHaveBeenCalledTimes(1);
		expect(tools[1]?.parameters).not.toHaveProperty("properties.path.description");
		const snapshot = planning.mock.calls[0]?.[1].find((tool) => tool.name === "lookup.path");
		expect(snapshot?.parameters).not.toHaveProperty("properties.path.description");
	} finally {
		planning.mockRestore();
		transport.mockRestore();
	}
});
