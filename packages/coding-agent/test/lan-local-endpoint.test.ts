import {
	type Api,
	type AssistantMessage,
	type Context,
	createAssistantMessageEventStream,
	createEmptyUsage,
	type Model,
	type SimpleStreamOptions,
} from "@caupulican/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isWarmableLocalModel, LocalPrefixWarmController } from "../src/core/local-prefix-warm-controller.ts";
import { LocalRuntimeController } from "../src/core/local-runtime-controller.ts";
import {
	isLocalExecutionModel,
	isLoopbackModelEndpoint,
	isPrivateNetworkModelEndpoint,
} from "../src/core/models/model-endpoint.ts";
import type { AgentTool, StreamFn } from "../src/kernel/index.ts";

function makeModel<TApi extends Api>(
	overrides: Partial<Model<TApi>> & Pick<Model<TApi>, "api" | "provider" | "baseUrl">,
): Model<TApi> {
	return {
		id: "qwen4-35b-a3b",
		name: "Qwen 4 35B A3B",
		reasoning: true,
		input: ["text"],
		contextWindow: 65_536,
		maxTokens: 16_384,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		...overrides,
	};
}

function makeAssistantStop(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: [{ type: "text", text: "ok" }],
		usage: createEmptyUsage(),
		stopReason: "stop",
		timestamp: 1,
	};
}

const dummyTool: AgentTool = {
	name: "read",
	label: "read",
	description: "Read a file",
	parameters: Type.Object({ path: Type.String() }),
	execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
};

afterEach(() => {
	vi.useRealTimers();
});

describe("model-endpoint classification", () => {
	it.each([
		"http://localhost:8080/v1",
		"http://LOCALHOST.:8080/v1",
		"http://gpu.localhost:8080/v1",
		"http://127.0.0.1:8080/v1",
		"http://127.0.1.1:8080/v1",
		"http://[::1]:8080/v1",
	])("treats loopback %s as both loopback and private-network", (baseUrl) => {
		expect(isLoopbackModelEndpoint(baseUrl)).toBe(true);
		expect(isPrivateNetworkModelEndpoint(baseUrl)).toBe(true);
	});

	it.each([
		"http://10.0.0.5:8080/v1",
		"http://172.16.0.1:8080/v1",
		"http://172.31.255.254:8080/v1",
		"http://192.168.1.50:8080/v1",
		"http://100.64.0.1:8080/v1",
		"http://100.127.255.254:8080/v1",
		"http://169.254.1.10:8080/v1",
		"http://[fc00::1]:8080/v1",
		"http://[fd00::1]:8080/v1",
		"http://[fe80::1]:8080/v1",
		"http://[::ffff:192.168.1.50]:8080/v1",
		"http://workstation.local:8080/v1",
		"http://gpu.home.arpa:8080/v1",
		"http://tower.lan:8080/v1",
	])("treats LAN/private %s as private-network only, not loopback", (baseUrl) => {
		expect(isLoopbackModelEndpoint(baseUrl)).toBe(false);
		expect(isPrivateNetworkModelEndpoint(baseUrl)).toBe(true);
	});

	it.each([
		"http://172.15.0.1:8080/v1",
		"http://172.32.0.1:8080/v1",
		"http://100.63.255.254:8080/v1",
		"http://100.128.0.1:8080/v1",
		"https://api.openai.com/v1",
		"http://example:8080/v1",
		"not-a-url",
	])("rejects public/non-private/malformed %s", (baseUrl) => {
		expect(isLoopbackModelEndpoint(baseUrl)).toBe(false);
		expect(isPrivateNetworkModelEndpoint(baseUrl)).toBe(false);
	});

	it("classifies custom LAN providers on both OpenAI and Anthropic APIs accurately", () => {
		const lanOpenAi = makeModel({
			api: "openai-completions",
			provider: "basalt",
			baseUrl: "http://192.168.1.50:8080/v1",
		});
		const lanAnthropic = makeModel({
			api: "anthropic-messages",
			provider: "basalt-anthropic",
			baseUrl: "http://192.168.1.50:8080",
		});
		const cloudOpenAi = makeModel({
			api: "openai-completions",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
		});

		expect(isLocalExecutionModel(lanOpenAi)).toBe(true);
		expect(isWarmableLocalModel(lanOpenAi)).toBe(true);

		expect(isLocalExecutionModel(lanAnthropic)).toBe(true);
		expect(isWarmableLocalModel(lanAnthropic)).toBe(false);

		expect(isLocalExecutionModel(cloudOpenAi)).toBe(false);
		expect(isWarmableLocalModel(cloudOpenAi)).toBe(false);
	});
});

describe("LocalRuntimeController remote LAN guards", () => {
	it("skips local detect, binary spawn, and client-RAM residency checks for remote LAN ollama endpoints", async () => {
		const fetchSpy = vi.fn(async () => {
			throw new Error("remote ollama probe should not run");
		});
		const spawnSpy = vi.fn(() => {
			throw new Error("local ollama spawn should not run");
		});
		const controller = new LocalRuntimeController({
			agentDir: "/tmp/pi-test-agent",
			localRuntimeDeps: {
				fetchFn: fetchSpy as unknown as typeof fetch,
				spawnFn: spawnSpy as never,
				existsFn: () => false,
			},
			getLastAssistantMessage: () => undefined,
			getUIContext: () => undefined,
			emit: () => {},
			resolveConfiguredTierModel: () => undefined,
			formatModel: (model) => `${model.provider}/${model.id}`,
		});

		const remoteOllama = makeModel({
			api: "openai-completions",
			provider: "ollama",
			baseUrl: "http://192.168.1.50:11434/v1",
		});

		await expect(controller.ensureLocalModelReady(remoteOllama)).resolves.toEqual({
			ready: true,
			reason: "remote_external_server",
		});
		await expect(controller.ensureForegroundModelReady(remoteOllama)).resolves.toBeUndefined();
		await expect(controller.ensureIsolatedModelReady(remoteOllama)).resolves.toBeUndefined();
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(spawnSpy).not.toHaveBeenCalled();
	});
});

describe("LocalPrefixWarmController LAN warmup and tool-protocol parity", () => {
	function createWarmCapture() {
		const calls: Array<{ model: Model<Api>; context: Context; options: SimpleStreamOptions | undefined }> = [];
		const streamFn: StreamFn = (model, context, options) => {
			calls.push({ model, context, options });
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: "stop", message: makeAssistantStop(model) });
			return stream;
		};
		return { calls, streamFn };
	}

	it("warms LAN openai-completions models with textToolCallProtocol and zero temperature when active", async () => {
		vi.useFakeTimers();
		const { calls, streamFn } = createWarmCapture();
		const ensureManagedModelReady = vi.fn(async () => {});
		const warmer = new LocalPrefixWarmController({
			getStreamFn: () => streamFn,
			getTools: () => [dummyTool],
			getSystemPrompt: () => "System prompt",
			getRequestHooks: () => ({}),
			isRawStreamSimple: () => false,
			getRequiredRequestAuth: async () => ({ apiKey: "dummy" }),
			ensureManagedModelReady,
			resolveToolProtocol: () => ({ protocol: { variant: "tool-tag" }, reasonCode: "probe_calibrated" }),
		});

		const remoteOllama = makeModel({
			api: "openai-completions",
			provider: "ollama",
			baseUrl: "http://192.168.1.50:11434/v1",
		});
		warmer.schedule(remoteOllama);
		await vi.runAllTimersAsync();

		expect(ensureManagedModelReady).not.toHaveBeenCalled();
		expect(calls).toHaveLength(1);
		expect(calls[0]!.options?.textToolCallProtocol).toEqual({ variant: "tool-tag" });
		expect(calls[0]!.options?.temperature).toBe(0);
		expect(calls[0]!.context.tools).toHaveLength(1);
	});

	it("withholds tools during warmup when tool probe recorded no working path", async () => {
		vi.useFakeTimers();
		const { calls, streamFn } = createWarmCapture();
		const warmer = new LocalPrefixWarmController({
			getStreamFn: () => streamFn,
			getTools: () => [dummyTool],
			getSystemPrompt: () => "System prompt",
			getRequestHooks: () => ({}),
			isRawStreamSimple: () => false,
			getRequiredRequestAuth: async () => ({ apiKey: "dummy" }),
			ensureManagedModelReady: async () => {},
			resolveToolProtocol: () => ({ protocol: undefined, reasonCode: "probe_no_working_path" }),
		});

		const lanModel = makeModel({
			api: "openai-completions",
			provider: "seppia",
			baseUrl: "http://workstation.local:8080/v1",
		});
		warmer.schedule(lanModel);
		await vi.runAllTimersAsync();

		expect(calls).toHaveLength(1);
		expect(calls[0]!.context.tools).toBeUndefined();
		expect(calls[0]!.options?.textToolCallProtocol).toBeUndefined();
		expect(calls[0]!.options?.temperature).toBeUndefined();
	});
});
