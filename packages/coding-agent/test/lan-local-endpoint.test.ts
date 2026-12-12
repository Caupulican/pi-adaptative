import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { BONSAI_27B } from "../src/core/models/llamacpp-runtime.ts";
import {
	isLocalExecutionModel,
	isLoopbackModelEndpoint,
	isPrivateNetworkModelEndpoint,
} from "../src/core/models/model-endpoint.ts";
import { ToolProtocolController, type ToolProtocolControllerDeps } from "../src/core/tool-protocol-controller.ts";
import type { AgentTool, StreamFn } from "../src/kernel/index.ts";
import { getProcessWorkRun } from "../src/utils/work-directory.ts";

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

describe("LocalRuntimeController process and model ownership", () => {
	const model = makeModel({ api: "openai-completions", provider: "ollama", baseUrl: "http://localhost:11434/v1/" });
	const sibling = { ...model, id: "other", baseUrl: "http://127.0.0.1:11434/v1" };

	function setup() {
		const controller = new LocalRuntimeController({
			agentDir: "/tmp/pi-test-agent",
			localRuntimeDeps: {
				existsFn: () => false,
				fetchFn: async (url) =>
					Response.json({ models: String(url).endsWith("/api/tags") ? [{ name: model.id, size: 1 }] : [] }),
			},
			getLastAssistantMessage: () => undefined,
			emit: () => {},
		});
		const runtime = controller.getLocalRuntime();
		return { controller, runtime, detect: vi.spyOn(runtime, "detect"), stop: vi.spyOn(runtime, "stop") };
	}

	it("shares process aliases across UI and routing, but verifies each model separately", async () => {
		const { controller, runtime, detect, stop } = setup();
		expect(controller.getLocalRuntime(model.baseUrl)).toBe(runtime);
		expect(controller.getLocalRuntime(sibling.baseUrl)).toBe(runtime);
		const sidecar = controller.getTransformersRuntime(model.id);
		expect(controller.getTransformersRuntime(model.id, `${sidecar.baseUrl}/v1/`)).toBe(sidecar);
		expect(controller.getTransformersRuntime(sibling.id, sidecar.baseUrl)).not.toBe(sidecar);
		await Promise.all([
			controller.ensureForegroundModelReady(model),
			controller.ensureIsolatedModelReady({ ...model, baseUrl: sibling.baseUrl }),
		]);
		expect(detect).toHaveBeenCalledTimes(1);
		await expect(controller.ensureIsolatedModelReady(sibling)).rejects.toThrow("model_missing_on_server:other");
		controller.reconcile([sibling]);
		expect(stop).not.toHaveBeenCalled();
		await controller.ensureForegroundModelReady(model);
		expect(detect).toHaveBeenCalledTimes(3);
		runtime.stop();
		await controller.ensureForegroundModelReady(model);
		expect(detect).toHaveBeenCalledTimes(4);
	});

	it("does not join a Prism probe across a stop or reuse its previous model check", async () => {
		const prism = { ...model, id: BONSAI_27B.repo, provider: "llama-cpp", baseUrl: "http://127.0.0.1:8090/v1" };
		const pending = Promise.withResolvers<Response>();
		const fetchFn = vi
			.fn<typeof fetch>()
			.mockReturnValueOnce(pending.promise)
			.mockImplementation(async () => Response.json({ data: [{ id: prism.id }] }));
		const controller = new LocalRuntimeController({
			agentDir: "/tmp/pi-test-agent",
			prismLlamaCppDeps: { fetchFn },
			getLastAssistantMessage: () => undefined,
			emit: () => {},
		});
		const stale = controller.ensureLocalModelReady(prism);
		controller.getPrismLlamaCppRuntime().stop();
		const fresh = controller.ensureLocalModelReady(prism);
		expect(fetchFn).toHaveBeenCalledTimes(2);
		pending.resolve(new Response(null, { status: 503 }));
		await expect(stale).resolves.toMatchObject({ ready: false, reason: "runtime_reconciled" });
		await expect(fresh).resolves.toMatchObject({ ready: true, reason: "already_running" });
		await controller.ensureForegroundModelReady(prism);
		expect(fetchFn).toHaveBeenCalledTimes(5);
	});

	it("excludes a stopped listener from another server's residency checks", async () => {
		const { controller, runtime } = setup();
		await controller.ensureForegroundModelReady(model);
		runtime.stop();
		const retired = vi.spyOn(runtime, "listResidentModels").mockRejectedValue(new Error("server stopped"));
		await controller.ensureForegroundModelReady({ ...model, baseUrl: "http://127.0.0.1:11435/v1" });
		expect(retired).not.toHaveBeenCalled();
	});

	it("retires stale work before a replacement request, even when the listener is retained", async () => {
		const { controller, runtime, detect, stop } = setup();
		const status = await runtime.detect();
		const pending = Promise.withResolvers<typeof status>();
		detect.mockReturnValueOnce(pending.promise);
		const stale = controller.ensureLocalModelReady(model);
		controller.reconcile([sibling]);
		await controller.ensureForegroundModelReady(model);
		pending.resolve(status);
		await expect(stale).resolves.toEqual({ ready: false, reason: "runtime_reconciled" });
		expect(stop).not.toHaveBeenCalled();
		await expect(controller.ensureLocalModelReady(model)).resolves.toMatchObject({ reason: "confirmed_up_cached" });
	});

	it("checks a listener that appears between detect and start and never stops it on a missing model", async () => {
		const { controller, runtime, detect, stop } = setup();
		const down = { ...(await runtime.detect()), serverUp: false, binaryPath: "ollama", serverModels: [] };
		detect.mockResolvedValue(down);
		vi.spyOn(runtime, "start").mockResolvedValue({ started: false, reason: "already_running_system" });
		await controller.ensureForegroundModelReady(model);
		await expect(controller.ensureForegroundModelReady(sibling)).rejects.toThrow("model_missing_on_started_server");
		expect(stop).not.toHaveBeenCalled();
	});

	it("does not roll back a shared start or confuse a broken inventory with a missing model", async () => {
		const { controller, runtime, detect, stop } = setup();
		const status = await runtime.detect();
		detect.mockResolvedValue({ ...status, serverUp: false, binaryPath: "ollama", serverModels: [] });
		vi.spyOn(runtime, "start").mockResolvedValue({ started: true, reason: "started" });
		const results = await Promise.all([
			controller.ensureLocalModelReady(sibling),
			controller.ensureLocalModelReady(model),
		]);
		expect(results.map((result) => result.ready)).toEqual([false, true]);
		detect.mockResolvedValue({ ...status, serverModelsError: "invalid inventory" });
		await expect(controller.ensureForegroundModelReady(sibling)).rejects.toThrow(
			"model_list_failed:invalid inventory",
		);
		expect(stop).not.toHaveBeenCalled();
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
			emit: () => {},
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

it("charges every probe once across controller restarts and grades only complete per-block envelopes", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-protocol-fixture-"));
	const model = makeModel({ api: "openai-completions", provider: "fixture", baseUrl: "https://unused.invalid" });
	const reports = new Set<string>();
	const setToolProbe = vi.fn();
	const budgets: number[] = [];
	let split = false;
	let textRequests = 0;
	const streamFn: StreamFn = (model, context, options) => {
		expect(options).toMatchObject({ maxRetries: 0, temperature: 0, textToolCallProtocol: false });
		budgets.push(options!.maxTokens!);
		const message = makeAssistantStop(model);
		message.usage.totalTokens = 1;
		if (!context.tools) {
			const text = context.systemPrompt!.split("Output only:\n").at(-1)!;
			message.content = [{ type: "text", text }];
			if (split) {
				if (++textRequests === 1) {
					message.content = [
						{ type: "text", text: '<pi:call name="echo">' },
						{ type: "text", text: '{"data":"pi-calibration-1"}</pi:call>' },
					];
				} else message.stopReason = "length";
			}
		}
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "done", reason: message.stopReason === "length" ? "length" : "stop", message });
		return stream;
	};
	const probe = () =>
		new ToolProtocolController({
			agentDir,
			agent: { state: { model }, streamFn },
			adaptationStore: { setToolProbe },
			isDisposed: () => false,
			isRawStreamSimple: () => false,
			addSpawnedUsage: (_usage: unknown, { reportId }: { reportId: string }) => reports.add(reportId),
		} as unknown as ToolProtocolControllerDeps).probeToolCallingForModel(model);
	try {
		for (let run = 0; run < 2; run++) {
			expect(await probe()).toMatchObject({ verdict: "text-protocol", variant: "tool-tag" });
			expect(budgets.splice(0)).toEqual([768, 256, 256, 768, 256, 768]);
		}
		expect(reports.size).toBe(12);
		split = true;
		expect(await probe()).toMatchObject({ verdict: "inconclusive" });
		expect(budgets).toEqual([768, 256, 256, 256]);
		expect(reports.size).toBe(16);
		expect(setToolProbe).toHaveBeenCalledTimes(2);
	} finally {
		getProcessWorkRun(agentDir, "probes", "native-tools").release();
		rmSync(agentDir, { recursive: true, force: true });
	}
});
