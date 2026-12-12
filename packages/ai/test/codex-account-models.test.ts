import { describe, expect, it } from "vitest";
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
import type { Model } from "../src/types.ts";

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
