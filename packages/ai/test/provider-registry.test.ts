import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { getApiProvider, registerApiProvider, unregisterApiProviders } from "../src/api-registry.ts";
import { bedrockProviderModule } from "../src/bedrock-provider.ts";
import { getImageModels } from "../src/image-models.ts";
import { getImagesApiProvider } from "../src/images-api-registry.ts";
import { getModels } from "../src/models.ts";
import { registerBuiltInImagesApiProviders } from "../src/providers/images/register-builtins.ts";
import { createAssistantMessage } from "../src/providers/provider-runtime.ts";
import { registerBuiltInApiProviders, setBedrockProviderModule } from "../src/providers/register-builtins.ts";
import { stream, streamSimple } from "../src/stream.ts";
import type { AssistantMessageEvent } from "../src/types.ts";

it("rejects mismatched models synchronously before dispatching a built-in provider", () => {
	registerBuiltInApiProviders();
	registerBuiltInImagesApiProviders();
	const provider = getApiProvider("openai-responses")!;
	const model = getModels("amazon-bedrock")[0]!;
	for (const run of [provider.stream, provider.streamSimple]) {
		expect(() => run(model, { messages: [] })).toThrow(
			"Mismatched api: bedrock-converse-stream expected openai-responses",
		);
	}
	const images = getImagesApiProvider("openai-codex-images")!;
	expect(() => images.generateImages(getImageModels("openrouter")[0]!, { input: [] })).toThrow(
		"Mismatched api: openrouter-images expected openai-codex-images",
	);
});

it("settles a lazy provider that throws after yielding a partial message", async () => {
	registerBuiltInApiProviders();
	const model = getModels("amazon-bedrock")[0]!;
	const partial = createAssistantMessage(model);
	partial.responseId = "fixture-id";
	async function* failingStream(): AsyncIterable<AssistantMessageEvent> {
		yield { type: "start", partial };
		throw new Error("stream interrupted");
	}
	setBedrockProviderModule({ streamBedrock: failingStream, streamSimpleBedrock: failingStream });
	try {
		const stream = getApiProvider(model.api)!.stream(model, { messages: [] });
		const events = [];
		for await (const event of stream) events.push(event.type);
		expect(events).toEqual(["start", "error"]);
		expect(await stream.result()).toMatchObject({
			stopReason: "error",
			errorMessage: "stream interrupted",
			responseId: "fixture-id",
		});
	} finally {
		setBedrockProviderModule(bedrockProviderModule);
	}
});

it("dispatches each text-tool entry point once when the provider throws synchronously", () => {
	const model = { ...getModels("amazon-bedrock")[0]!, api: "fixture", provider: "fixture", compat: undefined };
	const context = { messages: [], tools: [{ name: "lookup", description: "Lookup", parameters: Type.Object({}) }] };
	const controller = new AbortController();
	const options = { apiKey: "fixture", textToolCallProtocol: true, signal: controller.signal };
	const fail = () => {
		throw new Error("dispatch failed");
	};
	const provider = { api: model.api, stream: vi.fn(fail), streamSimple: vi.fn(fail) };
	registerApiProvider(provider, "fixture");
	try {
		expect(() => stream(model, context, options)).toThrow("dispatch failed");
		expect(provider.stream).toHaveBeenCalledOnce();
		expect(provider.streamSimple).not.toHaveBeenCalled();
		expect(() => streamSimple(model, context, options)).toThrow("dispatch failed");
		expect(provider.streamSimple).toHaveBeenCalledOnce();
		expect(controller.signal.aborted).toBe(false);
	} finally {
		unregisterApiProviders("fixture");
	}
});
