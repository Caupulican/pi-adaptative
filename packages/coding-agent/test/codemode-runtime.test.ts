import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, AssistantMessageEventStream, createEmptyUsage } from "@caupulican/pi-ai";
import { expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import type { CodeModeSettings, ModelCapabilityMode } from "../src/core/settings/settings-schema.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { projectToolsForProvider } from "../src/kernel/provider-tool-projection.ts";

const cases: { tier: ModelCapabilityMode; codeMode?: CodeModeSettings; noTools?: "all" }[] = [
	{ tier: "full" },
	{ tier: "lean" },
	{ tier: "minimal" },
	{ tier: "chat" },
	{ tier: "full", codeMode: { enabled: false } },
	{ tier: "full", codeMode: { surface: "hybrid" } },
	{ tier: "full", noTools: "all" },
];

it.each(cases)("composes the actual SDK surface for %j", async ({ tier, codeMode, noTools }) => {
	const root = mkdtempSync(join(tmpdir(), "pi-code-mode-"));
	const agentDir = join(root, "agent");
	const settingsManager = SettingsManager.inMemory({
		codeMode,
		modelCapability: { mode: tier },
		systemOne: { enabled: false },
		modelRouter: { enabled: false },
		compaction: { enabled: false },
		retry: { enabled: false },
		memorySystem: "okf",
		contextPolicy: { memory: { enabled: false, includeInPrompt: false } },
		autoLearn: { enabled: false },
		proactivity: { enabled: false },
	});
	const authStorage = AuthStorage.inMemory({ openai: { type: "api_key", key: "synthetic" } });
	const modelRegistry = ModelRegistry.create(authStorage, join(root, "models.json"));
	const model = modelRegistry.find("openai", "gpt-4.1");
	if (!model) throw new Error("Missing test model");
	const resourceLoader = new DefaultResourceLoader({
		cwd: root,
		agentDir,
		settingsManager,
		installMissingPackages: false,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	try {
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd: root,
			agentDir,
			modelRegistry,
			model,
			authStorage,
			settingsManager,
			resourceLoader,
			pinnedModel: true,
			isExplicitModel: true,
			systemOneEnabled: false,
			...(noTools ? { noTools, tools: [] } : {}),
		});
		try {
			const logical = session.getActiveToolNames();
			const wire = projectToolsForProvider(session.agent.state.tools).map((tool) => tool.name);
			if (noTools || tier === "chat" || codeMode?.enabled === false) {
				expect(wire).not.toContain("execute");
				expect(wire).not.toContain("search");
				return;
			}
			expect(logical).toContain("read");
			expect(session.agent.state.systemPrompt).toContain("CODE MODE");
			if (codeMode?.surface === "hybrid") {
				expect(wire).toEqual(expect.arrayContaining(["search", "execute", "read"]));
				return;
			}
			expect(wire).toEqual(["search", "execute"]);
			if (tier !== "full") return;
			expect(logical).toContain("delegate");
			writeFileSync(join(root, "sample.txt"), "offline nested read witness");
			const requests: string[] = [];
			session.agent.streamFn = (usedModel, context) => {
				requests.push(JSON.stringify(context.tools));
				const first = requests.length === 1;
				const message: AssistantMessage = {
					role: "assistant",
					api: usedModel.api,
					provider: usedModel.provider,
					model: usedModel.id,
					usage: createEmptyUsage(),
					timestamp: Date.now(),
					stopReason: first ? "toolUse" : "stop",
					content: first
						? [
								{
									type: "toolCall",
									id: "fixture-code",
									name: "execute",
									arguments: { code: 'return await tools.read({path:"sample.txt"});' },
								},
							]
						: [{ type: "text", text: "Finished reading." }],
				};
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: first ? "toolUse" : "stop", message });
					stream.end();
				});
				return stream;
			};
			await session.prompt("Read sample.txt and report its contents.");
			await session.waitForForegroundIdle();
			expect(requests).toHaveLength(2);
			expect(requests[0]).toBe(requests[1]);
			expect(JSON.parse(requests[0]).map((tool: { name: string }) => tool.name)).toEqual(wire);
			const result = session.agent.state.messages.find((m) => m.role === "toolResult" && m.toolName === "execute");
			expect(result).toMatchObject({ isError: false });
			expect(JSON.stringify(result)).toContain("offline nested read witness");
		} finally {
			await session.disposeAndWait();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("layers Code Mode settings by scope and merges partial updates", () => {
	const settings = SettingsManager.inMemory();
	expect(settings.getCodeModeSettings()).toEqual({ enabled: true, surface: "pure" });
	settings.setCodeModeSettings({ surface: "hybrid" });
	settings.setCodeModeSettings({ enabled: false }, "project");
	expect(settings.getCodeModeSettings()).toEqual({ enabled: false, surface: "hybrid" });
	settings.setCodeModeSettings({ enabled: true }, "project");
	expect(settings.getCodeModeSettings()).toEqual({ enabled: true, surface: "hybrid" });
});
