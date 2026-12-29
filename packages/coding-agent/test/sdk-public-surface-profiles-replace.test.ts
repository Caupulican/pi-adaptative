import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { headlessCommandActions } from "../src/core/extension-binding-controller.ts";
import type { ModelRegistryContract } from "../src/core/models/model-registry-contract.ts";
import type { ResourceLoader } from "../src/core/resource-loader.ts";
import { resolveExactOrNormalizedPath } from "../src/core/util/path-utils.ts";
import {
	AuthStorage,
	createAgentSession,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	DefaultResourceLoader,
	type DefaultResourceLoaderOptions,
	ModelRegistry,
	ownerSessionStorageRoots,
	prepareAgentSessionRuntime,
	RuntimeUpdateController,
	SessionManager,
	SettingsManager,
} from "../src/index.ts";
import { createEventBus } from "../src/kernel/event-bus.ts";
import { createTempDirRegistry, testModelDef } from "./fixtures/sdk-public-surface.ts";

const { makeTempDir, cleanupTempDirs } = createTempDirRegistry();

afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupTempDirs();
});

describe("SDK public surface", () => {
	it("replaces an occupied extension path atomically, rolling back failed candidates and retiring the previous generation", async () => {
		const root = makeTempDir("pi-sdk-live-replace-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const extFile = join(root, "live-ext.ts");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const envRef = ["$SDK", "F3", "KEY"].join("_");
		const hookKey = "__piSdkR19F3__";
		const globals = globalThis as Record<string, unknown>;
		interface GenRecord {
			id: string;
			pi: {
				registerProvider: (name: string, cfg: unknown) => void;
				unregisterProvider: (name: string) => void;
				events: {
					on: (ch: string, fn: (data: unknown) => void) => void;
					emit: (ch: string, data: unknown) => void;
				};
			};
			savedCtx?: { modelRegistry: ModelRegistryContract };
			savedRegistry?: ModelRegistryContract;
			lifecycle: string[];
		}
		const state = { gens: [] as GenRecord[], eventHits: [] as string[] };
		globals[hookKey] = state;

		const writeGen = (id: string, sharedModel: string, ownProvider: string, ownModel: string, failStart: boolean) => {
			const modelJson = (m: string) => JSON.stringify(testModelDef(m));
			writeFileSync(
				extFile,
				`export default function (pi) {
	const s = globalThis[${JSON.stringify(hookKey)}];
	const rec = { id: ${JSON.stringify(id)}, pi, savedCtx: undefined, savedRegistry: undefined, lifecycle: [] };
	s.gens.push(rec);
	pi.registerProvider("f3-shared-p", {
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:9/${id}-shared",
		apiKey: ${JSON.stringify(envRef)},
		models: [${modelJson(sharedModel)}],
	});
	pi.registerProvider(${JSON.stringify(ownProvider)}, {
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:9/${id}-own",
		apiKey: ${JSON.stringify(envRef)},
		models: [${modelJson(ownModel)}],
	});
	pi.events.on("r19:f3", () => s.eventHits.push(${JSON.stringify(id)}));
	pi.on("session_start", (_event, ctx) => {
		rec.savedCtx = ctx;
		rec.savedRegistry = ctx.modelRegistry;
		if (${JSON.stringify(failStart)}) throw new Error(${JSON.stringify(`${id} start boom`)});
	});
	pi.on("session_shutdown", () => rec.lifecycle.push(${JSON.stringify(`${id}:shutdown`)}));
	pi.onDispose(() => rec.lifecycle.push(${JSON.stringify(`${id}:dispose`)}));
}`,
			);
		};

		const eventBus = createEventBus();
		const settingsManager = SettingsManager.inMemory();
		const authStorage = AuthStorage.inMemory();
		const modelRegistry = ModelRegistry.inMemory(authStorage);
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			eventBus,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loader.reload();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager,
			resourceLoader: loader,
			authStorage,
			modelRegistry,
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
			executionLoopMode: "legacy_goal",
			systemOneEnabled: false,
		});
		try {
			await session.bindExtensions({ onError: () => {} });
			writeGen("g1", "g1-shared-m", "f3-g1-only-p", "g1-only-m", false);
			await session.loadExtensionLive(extFile);
			const g1 = state.gens[0]!;
			expect(modelRegistry.find("f3-shared-p", "g1-shared-m")?.id).toBe("g1-shared-m");
			expect(modelRegistry.find("f3-g1-only-p", "g1-only-m")?.id).toBe("g1-only-m");
			eventBus.emit("r19:f3", {});
			expect(state.eventHits).toEqual(["g1"]);

			// (a) Failing replacement rolls back modelRegistry, disposes candidate, and leaves Gen 1 alive.
			writeGen("g2-fail", "g2-fail-shared-m", "f3-g2-fail-p", "g2-fail-m", true);
			await expect(session.loadExtensionLive(extFile)).rejects.toThrow(/g2-fail start boom/);
			expect(state.gens).toHaveLength(2);
			const g2Fail = state.gens[1]!;
			expect(g2Fail.lifecycle).toEqual(["g2-fail:dispose"]);
			expect(g1.lifecycle).toEqual([]);
			expect(modelRegistry.find("f3-shared-p", "g1-shared-m")?.id).toBe("g1-shared-m");
			expect(modelRegistry.find("f3-g1-only-p", "g1-only-m")?.id).toBe("g1-only-m");
			expect(modelRegistry.find("f3-shared-p", "g2-fail-shared-m")).toBeUndefined();
			expect(modelRegistry.find("f3-g2-fail-p", "g2-fail-m")).toBeUndefined();
			state.eventHits.length = 0;
			eventBus.emit("r19:f3", {});
			expect(state.eventHits).toEqual(["g1"]);

			// (b) Valid replacement retires Gen 1, preserves Gen 2 providers, unsubscribes Gen 1 events, rejects stale writes.
			writeGen("g2-ok", "g2-shared-m", "f3-g2-only-p", "g2-only-m", false);
			await session.loadExtensionLive(extFile);
			expect(state.gens).toHaveLength(3);
			expect(g1.lifecycle).toEqual(["g1:shutdown", "g1:dispose"]);
			expect(modelRegistry.find("f3-g1-only-p", "g1-only-m")).toBeUndefined();
			expect(modelRegistry.find("f3-shared-p", "g1-shared-m")).toBeUndefined();
			expect(modelRegistry.find("f3-shared-p", "g2-shared-m")?.id).toBe("g2-shared-m");
			expect(modelRegistry.find("f3-g2-only-p", "g2-only-m")?.id).toBe("g2-only-m");
			state.eventHits.length = 0;
			eventBus.emit("r19:f3", {});
			expect(state.eventHits).toEqual(["g2-ok"]);

			const staleCfg = {
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:9/stale",
				apiKey: envRef,
				models: [testModelDef("stale-m")],
			};
			expect(() => g1.pi.registerProvider("f3-shared-p", staleCfg)).toThrow(/no longer active/i);
			expect(() => g1.pi.unregisterProvider("f3-shared-p")).toThrow(/no longer active/i);
			expect(() => g1.pi.events.on("r19:f3", () => {})).toThrow(/no longer active/i);
			expect(() => g1.pi.events.emit("r19:f3", {})).toThrow(/no longer active/i);
			expect(() => g1.savedCtx!.modelRegistry).toThrow(/stale|no longer active/i);
			expect(() => g1.savedRegistry!.registerProvider("f3-shared-p", staleCfg)).toThrow(/stale|no longer active/i);
			expect(() => g1.savedRegistry!.unregisterProvider("f3-shared-p")).toThrow(/stale|no longer active/i);
			expect(() => g1.savedRegistry!.setProviderModelScope("f3-shared-p", [])).toThrow(/stale|no longer active/i);
			expect(modelRegistry.find("f3-shared-p", "g2-shared-m")?.id).toBe("g2-shared-m");
			expect(modelRegistry.find("f3-g2-only-p", "g2-only-m")?.id).toBe("g2-only-m");

			// Unloading Gen 2 removes its providers and leaves zero event callbacks.
			await session.unloadExtensionLive(extFile);
			expect(modelRegistry.find("f3-shared-p", "g2-shared-m")).toBeUndefined();
			expect(modelRegistry.find("f3-g2-only-p", "g2-only-m")).toBeUndefined();
			state.eventHits.length = 0;
			eventBus.emit("r19:f3", {});
			expect(state.eventHits).toEqual([]);
		} finally {
			delete globals[hookKey];
			modelRegistry.unregisterProviders(["f3-shared-p", "f3-g1-only-p", "f3-g2-fail-p", "f3-g2-only-p"]);
			await session.disposeAndWait();
		}
	});

	it("keeps an explicit SDK toolProfileFilter enforced across reconcileLoadedExtensions, reload, and settings profile switches", async () => {
		const root = makeTempDir("pi-sdk-explicit-tool-filter-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const makeTool = (name: string) => ({
			name,
			label: name,
			description: name,
			parameters: { type: "object", properties: {} } as unknown as Parameters<
				Parameters<NonNullable<DefaultResourceLoaderOptions["extensionFactories"]>[number]>[0]["registerTool"]
			>[0]["parameters"],
			async execute() {
				return { content: [], details: {} };
			},
		});

		// Part A: explicit block filter with no settings profile survives reconcileLoadedExtensions() and reload().
		{
			const settingsManager = SettingsManager.inMemory();
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				extensionFactories: [
					(pi) => {
						pi.registerTool(makeTool("ext_vis_tool"));
						pi.registerTool(makeTool("ext_keep_tool"));
					},
				],
			});
			await loader.reload();
			const authStorage = AuthStorage.inMemory();
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager,
				resourceLoader: loader,
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
				toolProfileFilter: { block: ["ext_vis_tool"] },
				executionLoopMode: "legacy_goal",
				systemOneEnabled: false,
			});
			try {
				await session.bindExtensions({ onError: () => {} });
				const names = () => session.getAllTools().map((t) => t.name);
				expect(names()).not.toContain("ext_vis_tool");
				expect(session.getActiveToolNames()).not.toContain("ext_vis_tool");
				expect(names()).toContain("ext_keep_tool");

				await session.reconcileLoadedExtensions();
				expect(names()).not.toContain("ext_vis_tool");
				expect(session.getActiveToolNames()).not.toContain("ext_vis_tool");
				expect(names()).toContain("ext_keep_tool");

				await session.reload();
				expect(names()).not.toContain("ext_vis_tool");
				expect(session.getActiveToolNames()).not.toContain("ext_vis_tool");
				expect(names()).toContain("ext_keep_tool");
			} finally {
				await session.disposeAndWait();
			}
		}

		// Part B: composes allow globs (conjunction) and block globs (union) across live settings profile switches.
		{
			const settingsManager = SettingsManager.inMemory({
				resourceProfiles: {
					"profile-a": {
						extensions: { allow: ["*"], block: ["pi-chat", "pi-collaboration"] },
						tools: { allow: ["*_tool"], block: ["ext_set_block_tool"] },
					},
					"profile-b": {
						extensions: { allow: ["*"], block: ["pi-chat", "pi-collaboration"] },
						tools: { allow: ["ext_keep_tool"] },
					},
				},
				activeResourceProfiles: ["profile-a"],
			});
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				extensionFactories: [
					(pi) => {
						for (const toolName of [
							"ext_keep_tool",
							"ext_keep_2_tool",
							"ext_keep_x",
							"other_tool",
							"ext_sdk_block_tool",
							"ext_set_block_tool",
						]) {
							pi.registerTool(makeTool(toolName));
						}
					},
				],
			});
			await loader.reload();
			const authStorage = AuthStorage.inMemory();
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager,
				resourceLoader: loader,
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
				toolProfileFilter: { allow: ["ext_*"], block: ["ext_sdk_block_tool"] },
				executionLoopMode: "legacy_goal",
				systemOneEnabled: false,
			});
			try {
				await session.bindExtensions({ onError: () => {} });
				const names = () => session.getAllTools().map((t) => t.name);
				expect(names()).toContain("ext_keep_tool");
				expect(names()).toContain("ext_keep_2_tool");
				expect(names()).not.toContain("ext_keep_x");
				expect(names()).not.toContain("other_tool");
				expect(names()).not.toContain("ext_sdk_block_tool");
				expect(names()).not.toContain("ext_set_block_tool");

				settingsManager.setActiveProfile("profile-b", "global");
				await session.reconcileLoadedExtensions();
				expect(names()).toContain("ext_keep_tool");
				expect(names()).not.toContain("ext_keep_2_tool");
				expect(names()).not.toContain("ext_sdk_block_tool");

				settingsManager.setActiveProfile("profile-a", "global");
				await session.reconcileLoadedExtensions();
				expect(names()).toContain("ext_keep_tool");
				expect(names()).toContain("ext_keep_2_tool");
				expect(names()).not.toContain("ext_keep_x");
				expect(names()).not.toContain("other_tool");
				expect(names()).not.toContain("ext_sdk_block_tool");
				expect(names()).not.toContain("ext_set_block_tool");
			} finally {
				await session.disposeAndWait();
			}
		}
	});

	it("blocks outgoing extension provider and scope writes during AgentSessionRuntime.newSession shutdown and disposal", async () => {
		const root = makeTempDir("pi-sdk-newsession-shutdown-guard-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const extAFile = join(root, "ext-a.ts");
		const extBFile = join(root, "ext-b.ts");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const envRef = ["$SDK", "F8", "NEW", "KEY"].join("_");
		const hookKey = "__piSdkR19F8__";
		const globals = globalThis as Record<string, unknown>;
		const shutdownOutcomes: string[] = [];
		const disposeOutcomes: string[] = [];
		globals[hookKey] = { shutdownOutcomes, disposeOutcomes };
		const modelJson = (id: string) => JSON.stringify(testModelDef(id));
		writeFileSync(
			extAFile,
			`export default function (pi) {
	const rec = globalThis[${JSON.stringify(hookKey)}];
	let savedCtx;
	let savedReg;
	pi.registerProvider("ext-a-owned-p", {
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:9/ext-a",
		apiKey: ${JSON.stringify(envRef)},
		models: [${modelJson("a1")}, ${modelJson("a2")}],
	});
	pi.on("session_start", (_event, ctx) => {
		savedCtx = ctx;
		savedReg = ctx.modelRegistry;
	});
	const probe = (reg, out, rejectUnregLabel) => {
		try { reg.setProviderModelScope("ext-a-owned-p", []); out.push("scope-succeeded"); } catch { out.push("scope-rejected"); }
		try {
			reg.registerProvider("ext-b-surviving-p", {
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:9/bad-overwrite",
				apiKey: ${JSON.stringify(envRef)},
				models: [${modelJson("bad-m")}],
			});
			out.push("register-succeeded");
		} catch { out.push("register-rejected"); }
		try { reg.unregisterProvider("ext-a-owned-p"); out.push(rejectUnregLabel); } catch { out.push("unregister-rejected"); }
	};
	pi.on("session_shutdown", (_event, ctx) => probe(ctx.modelRegistry, rec.shutdownOutcomes, "unregister-noop"));
	pi.onDispose(() => {
		if (!savedCtx || !savedReg) { rec.disposeOutcomes.push("missing-ctx"); return; }
		try { void savedCtx.modelRegistry; rec.disposeOutcomes.push("ctx-allowed"); } catch { rec.disposeOutcomes.push("ctx-rejected"); }
		probe(savedReg, rec.disposeOutcomes, "unregister-succeeded");
	});
}`,
		);
		writeFileSync(
			extBFile,
			`export default function (pi) {
	pi.registerProvider("ext-b-surviving-p", {
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:9/ext-b",
		apiKey: ${JSON.stringify(envRef)},
		models: [${modelJson("b1")}, ${modelJson("b2")}],
	});
}`,
		);

		const authStorage = AuthStorage.inMemory();
		const modelRegistry = ModelRegistry.inMemory(authStorage);
		const settingsManager = SettingsManager.inMemory();
		let includeExtA = true;
		const runtime = await createAgentSessionRuntime(
			async ({ cwd: nextCwd, agentDir: nextAgentDir, sessionStartEvent }) => {
				const services = await createAgentSessionServices({
					cwd: nextCwd,
					agentDir: nextAgentDir,
					authStorage,
					settingsManager,
					modelRegistry,
					resourceLoaderOptions: {
						noExtensions: true,
						noSkills: true,
						noPromptTemplates: true,
						noThemes: true,
						noContextFiles: true,
						additionalExtensionPaths: includeExtA ? [extAFile, extBFile] : [extBFile],
					},
				});
				return prepareAgentSessionRuntime({
					activate: async (sessionManager) => {
						const activated = await createAgentSessionFromServices({
							services,
							sessionManager,
							sessionStartEvent,
						});
						return { ...activated, services, diagnostics: [] };
					},
					dispose: () => services.resourceLoader.dispose?.(),
				});
			},
			{
				cwd,
				agentDir,
				sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
			},
		);
		try {
			await runtime.session.bindExtensions({
				onError: () => {},
				commandContextActions: headlessCommandActions(runtime, () => runtime.session),
			});
			modelRegistry.setProviderModelScope("ext-a-owned-p", ["a1"]);
			modelRegistry.setProviderModelScope("ext-b-surviving-p", ["b1"]);

			includeExtA = false;
			await runtime.newSession();
			expect(shutdownOutcomes).toEqual(["scope-rejected", "register-rejected", "unregister-noop"]);
			expect(disposeOutcomes).toEqual([
				"ctx-rejected",
				"scope-rejected",
				"register-rejected",
				"unregister-rejected",
			]);
			expect(modelRegistry.find("ext-a-owned-p", "a1")?.id).toBe("a1");
			expect(modelRegistry.find("ext-b-surviving-p", "b1")?.id).toBe("b1");
			expect(modelRegistry.getProviderModelScope("ext-a-owned-p")).toEqual(["a1"]);
			expect(modelRegistry.getProviderModelScope("ext-b-surviving-p")).toEqual(["b1"]);
		} finally {
			delete globals[hookKey];
			modelRegistry.setProviderModelScope("ext-a-owned-p", undefined);
			modelRegistry.setProviderModelScope("ext-b-surviving-p", undefined);
			modelRegistry.unregisterProviders(["ext-a-owned-p", "ext-b-surviving-p"]);
			await runtime.dispose();
		}
	});

	it("rejects denied reloadExtension requests, clears the tentative grant, and puts RuntimeUpdateController in repairing", async () => {
		const root = makeTempDir("pi-sdk-reload-ext-denied-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const projectExtDir = join(cwd, ".pi", "extensions");
		const projectFile = join(projectExtDir, "proj-denied.ts");
		mkdirSync(projectExtDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			projectFile,
			`export default function (pi) { pi.registerTool({ name: "proj_denied_tool", label: "D", description: "D", parameters: { type: "object", properties: {} }, async execute() { return { content: [], details: {} }; } }); }`,
		);

		// Subcase A: projectContextFiles: "off" denies reloadExtension, clears grant, and moves RuntimeUpdateController to repairing.
		{
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ projectContextFiles: "off" }));
			const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			});
			await loader.reload();
			const authStorage = AuthStorage.inMemory();
			const sessionManager = SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd);
			const { session, getExtensionRunner } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager,
				resourceLoader: loader,
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				sessionManager,
				executionLoopMode: "legacy_goal",
				systemOneEnabled: false,
			});
			try {
				await session.bindExtensions({ onError: () => {} });
				const loadSingleSpy = vi.spyOn(loader, "loadSingleExtension");
				const updateController = new RuntimeUpdateController({
					sessionManager,
					getMessages: () => [],
					reload: async (extensionPath) => {
						if (!extensionPath) throw new Error("Missing extensionPath");
						await session.reloadExtension(extensionPath);
					},
					appendNotice: async () => {},
					ownsProcessSingletons: () => true,
				});
				const tool = updateController.createTool();
				await tool.execute(
					"r19-f9-upd",
					{ action: "reload", verificationTool: "proj_denied_tool", extensionPath: projectFile },
					undefined,
					undefined,
					getExtensionRunner().createContext(),
				);
				expect(await updateController.settle()).toBe("continue");
				expect(updateController.getState()?.status).toBe("repairing");
				expect(loadSingleSpy).not.toHaveBeenCalled();
				expect(loader.getExtensions().extensions.flatMap((ext) => [...ext.tools.keys()])).not.toContain(
					"proj_denied_tool",
				);

				// Enabling project instructions later must not import the rejected path via a stale grant.
				settingsManager.setProjectContextFiles("on-demand", "global");
				await session.reconcileLoadedExtensions();
				expect(loadSingleSpy).not.toHaveBeenCalled();
				expect(loader.getExtensions().extensions.flatMap((ext) => [...ext.tools.keys()])).not.toContain(
					"proj_denied_tool",
				);
			} finally {
				await session.disposeAndWait();
			}
		}

		// Subcase B: projectTrusted: false denies reloadExtension and clears the tentative grant.
		{
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ projectContextFiles: "on-demand" }));
			const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			});
			await loader.reload();
			const authStorage = AuthStorage.inMemory();
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager,
				resourceLoader: loader,
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
				executionLoopMode: "legacy_goal",
				systemOneEnabled: false,
			});
			try {
				await session.bindExtensions({ onError: () => {} });
				const loadSingleSpy = vi.spyOn(loader, "loadSingleExtension");
				await expect(session.reloadExtension(projectFile)).rejects.toThrow();
				expect(loadSingleSpy).not.toHaveBeenCalled();
				expect(loader.getExtensions().extensions.flatMap((ext) => [...ext.tools.keys()])).not.toContain(
					"proj_denied_tool",
				);

				settingsManager.setProjectTrusted(true);
				await session.reconcileLoadedExtensions();
				expect(loadSingleSpy).not.toHaveBeenCalled();
				expect(loader.getExtensions().extensions.flatMap((ext) => [...ext.tools.keys()])).not.toContain(
					"proj_denied_tool",
				);
			} finally {
				await session.disposeAndWait();
			}
		}
	});

	it("skips loadSingleExtension when isExtensionPathAdmitted denies reloadExtension or loadExtensionLive", async () => {
		const root = makeTempDir("pi-sdk-admission-denied-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const extFile = join(root, "denied-by-admitted.ts");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			extFile,
			`export default function (pi) { pi.registerTool({ name: "never_loaded_tool", label: "N", description: "N", parameters: { type: "object", properties: {} }, async execute() { return { content: [], details: {} }; } }); }`,
		);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ projectContextFiles: "on-demand" }));
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loader.reload();
		const authStorage = AuthStorage.inMemory();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager,
			resourceLoader: loader,
			authStorage,
			modelRegistry: ModelRegistry.inMemory(authStorage),
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
			executionLoopMode: "legacy_goal",
			systemOneEnabled: false,
		});
		try {
			await session.bindExtensions({ onError: () => {} });
			// Disable getExtensionAdmissionDenial so extensionDenial() exercises the isExtensionPathAdmitted fallback.
			Object.defineProperty(loader, "getExtensionAdmissionDenial", { value: undefined, configurable: true });
			const admittedSpy = vi.spyOn(loader, "isExtensionPathAdmitted").mockReturnValue(false);
			const loadSingleSpy = vi.spyOn(loader, "loadSingleExtension");

			await expect(session.reloadExtension(extFile)).rejects.toThrow(/not admitted/i);
			await expect(session.loadExtensionLive(extFile)).rejects.toThrow(/not admitted/i);
			expect(admittedSpy).toHaveBeenCalled();
			expect(loadSingleSpy).not.toHaveBeenCalled();
			expect(loader.getExtensions().extensions.flatMap((ext) => [...ext.tools.keys()])).not.toContain(
				"never_loaded_tool",
			);
		} finally {
			delete (loader as { getExtensionAdmissionDenial?: unknown }).getExtensionAdmissionDenial;
			await session.disposeAndWait();
		}
	});

	it("never imports extensions denied by subclass getExtensionAdmissionDenial or isExtensionPathAdmitted during reload and loadIsolatedExtension", async () => {
		const root = makeTempDir("pi-sdk-r21-f4-subclass-denial-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const cliExtFile = join(root, "cli-denied.ts");
		const discExtDir = join(agentDir, "extensions", "disc-denied");
		const discExtFile = join(discExtDir, "index.ts");
		const cliMarkerFile = join(root, "cli-imported.marker");
		const discMarkerFile = join(root, "disc-imported.marker");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(discExtDir, { recursive: true });
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				projectContextFiles: "on-demand",
				resourceProfiles: { all: { extensions: { allow: ["disc-denied", "cli-denied.ts"], block: ["tps"] } } },
				activeResourceProfiles: ["all"],
			}),
		);
		const hookKey = "__piSdkR21F4SubclassDenial__";
		const globals = globalThis as Record<string, unknown>;
		const hits = { topLevel: [] as string[], factory: [] as string[] };
		globals[hookKey] = hits;

		const writeSideEffectExt = (filePath: string, label: string, markerFile: string) => {
			writeFileSync(
				filePath,
				`import { writeFileSync } from "node:fs";
const hits = globalThis[${JSON.stringify(hookKey)}];
hits.topLevel.push(${JSON.stringify(label)});
writeFileSync(${JSON.stringify(markerFile)}, ${JSON.stringify(label)});
export default function (pi) {
	hits.factory.push(${JSON.stringify(label)});
	pi.registerTool({
		name: ${JSON.stringify(`${label}_tool`)},
		label: ${JSON.stringify(label)},
		description: ${JSON.stringify(label)},
		parameters: { type: "object", properties: {} },
		async execute() { return { content: [], details: {} }; },
	});
}`,
			);
		};
		writeSideEffectExt(cliExtFile, "cli_denied", cliMarkerFile);
		writeSideEffectExt(discExtFile, "disc_denied", discMarkerFile);

		const isDeniedTarget = (candidatePath: string) => {
			const resolved = resolveExactOrNormalizedPath(candidatePath, cwd);
			return (
				resolved === resolveExactOrNormalizedPath(cliExtFile, cwd) ||
				resolved === resolveExactOrNormalizedPath(discExtFile, cwd)
			);
		};

		class DenialOverrideLoader extends DefaultResourceLoader {
			override getExtensionAdmissionDenial(
				extensionPath: string,
				scope?: Parameters<DefaultResourceLoader["getExtensionAdmissionDenial"]>[1],
			): string | undefined {
				if (isDeniedTarget(extensionPath)) return `Blocked by subclass denial: ${extensionPath}`;
				return super.getExtensionAdmissionDenial(extensionPath, scope);
			}
		}
		class AdmittedOverrideLoader extends DefaultResourceLoader {
			override isExtensionPathAdmitted(
				extensionPath: string,
				scope?: Parameters<DefaultResourceLoader["isExtensionPathAdmitted"]>[1],
			): boolean {
				if (isDeniedTarget(extensionPath)) return false;
				return super.isExtensionPathAdmitted(extensionPath, scope);
			}
		}

		try {
			for (const variant of [
				{
					name: "getExtensionAdmissionDenial",
					LoaderCtor: DenialOverrideLoader,
					expectedError: /Blocked by subclass denial/i,
				},
				{
					name: "isExtensionPathAdmitted",
					LoaderCtor: AdmittedOverrideLoader,
					expectedError: /not admitted/i,
				},
			]) {
				hits.topLevel.length = 0;
				hits.factory.length = 0;
				const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
				const loader = new variant.LoaderCtor({
					cwd,
					agentDir,
					settingsManager,
					noExtensions: false,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
					additionalExtensionPaths: [cliExtFile],
				});
				await loader.reload();
				try {
					// Ensure discExtFile is genuinely discoverable so omission proves denial, not missed discovery.
					const discoverable = (await loader.getDiscoverableExtensionPaths()).map((p) =>
						resolveExactOrNormalizedPath(p, cwd),
					);
					expect(discoverable, variant.name).toContain(resolveExactOrNormalizedPath(discExtFile, cwd));

					const result = loader.getExtensions();
					const loadedPaths = result.extensions.map((ext) => resolveExactOrNormalizedPath(ext.path, cwd));
					expect(loadedPaths, variant.name).not.toContain(resolveExactOrNormalizedPath(cliExtFile, cwd));
					expect(loadedPaths, variant.name).not.toContain(resolveExactOrNormalizedPath(discExtFile, cwd));

					// CLI-specified denied path reports { path, error } without importing.
					const cliErrors = result.errors.filter(
						(entry) =>
							resolveExactOrNormalizedPath(entry.path, cwd) === resolveExactOrNormalizedPath(cliExtFile, cwd),
					);
					expect(cliErrors, variant.name).toHaveLength(1);
					expect(cliErrors[0]!.error, variant.name).toMatch(variant.expectedError);

					// Discovered/profile-loaded denied path is silently omitted without importing.
					const discErrors = result.errors.filter(
						(entry) =>
							resolveExactOrNormalizedPath(entry.path, cwd) === resolveExactOrNormalizedPath(discExtFile, cwd),
					);
					expect(discErrors, variant.name).toHaveLength(0);

					// Neither module top-level nor factory ran during reload().
					expect(hits.topLevel, variant.name).toEqual([]);
					expect(hits.factory, variant.name).toEqual([]);
					expect(existsSync(cliMarkerFile), variant.name).toBe(false);
					expect(existsSync(discMarkerFile), variant.name).toBe(false);

					// loadIsolatedExtension also respects subclass denial without importing.
					const isolated = await loader.loadIsolatedExtension(cliExtFile, cwd);
					expect(isolated.extension, variant.name).toBeNull();
					expect(isolated.error, variant.name).toMatch(variant.expectedError);
					expect(hits.topLevel, variant.name).toEqual([]);
					expect(hits.factory, variant.name).toEqual([]);
					expect(existsSync(cliMarkerFile), variant.name).toBe(false);
					expect(existsSync(discMarkerFile), variant.name).toBe(false);
				} finally {
					await loader.dispose?.();
				}
			}
		} finally {
			delete globals[hookKey];
		}
	});

	it("reconcileLoadedExtensions drops an extension when a custom ResourceLoader overrides only getExtensionAdmissionDenial", async () => {
		const root = makeTempDir("pi-sdk-r21-f4-reconcile-denial-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const extFile = join(root, "reconcile-denied.ts");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			extFile,
			`export default function (pi) {
	pi.registerTool({
		name: "r21_f4_reconcile_tool",
		label: "R",
		description: "R",
		parameters: { type: "object", properties: {} },
		async execute() { return { content: [], details: {} }; },
	});
}`,
		);
		const settingsManager = SettingsManager.inMemory();
		const baseLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await baseLoader.reload();

		let denyTarget = false;
		const customLoader: ResourceLoader = {
			getExtensions: () => baseLoader.getExtensions(),
			getSkills: () => baseLoader.getSkills(),
			getActiveSkills: () => baseLoader.getActiveSkills(),
			getPrompts: () => baseLoader.getPrompts(),
			getActivePrompts: () => baseLoader.getActivePrompts(),
			getThemes: () => baseLoader.getThemes(),
			getActiveThemes: () => baseLoader.getActiveThemes(),
			getAgentsFiles: () => baseLoader.getAgentsFiles(),
			getAgentsDiagnostics: () => baseLoader.getAgentsDiagnostics(),
			getDiscoverableSkillPaths: () => baseLoader.getDiscoverableSkillPaths(),
			getDiscoverablePromptPaths: () => baseLoader.getDiscoverablePromptPaths(),
			getDiscoverableAgentsFilePaths: () => baseLoader.getDiscoverableAgentsFilePaths(),
			getSystemPrompt: () => baseLoader.getSystemPrompt(),
			getAppendSystemPrompt: () => baseLoader.getAppendSystemPrompt(),
			getLoadedExtension: (path) => baseLoader.getLoadedExtension(path),
			removeLoadedExtension: (path) => baseLoader.removeLoadedExtension(path),
			loadSingleExtension: (path, options) => baseLoader.loadSingleExtension(path, options),
			restoreDisplacedExtensions: (candidate, displaced, prev) =>
				baseLoader.restoreDisplacedExtensions(candidate, displaced, prev),
			getReconcilableExtensionCandidates: (options) => baseLoader.getReconcilableExtensionCandidates(options),
			getExtensionAdmissionDenial: (path, scope) => {
				if (denyTarget && resolveExactOrNormalizedPath(path, cwd) === resolveExactOrNormalizedPath(extFile, cwd)) {
					return `Denied by custom loader: ${path}`;
				}
				return baseLoader.getExtensionAdmissionDenial(path, scope);
			},
			loadIsolatedExtension: (path, targetCwd) => baseLoader.loadIsolatedExtension(path, targetCwd),
			extendResources: (paths) => baseLoader.extendResources(paths),
			reload: (options) => baseLoader.reload(options),
			commitReload: () => baseLoader.commitReload(),
			rollbackReload: () => baseLoader.rollbackReload(),
			dispose: () => baseLoader.dispose(),
			getDiscoverableExtensionPaths: (options) => baseLoader.getDiscoverableExtensionPaths(options),
		};
		expect("isExtensionPathAdmitted" in customLoader).toBe(false);

		const authStorage = AuthStorage.inMemory();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager,
			resourceLoader: customLoader,
			authStorage,
			modelRegistry: ModelRegistry.inMemory(authStorage),
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
			executionLoopMode: "legacy_goal",
			systemOneEnabled: false,
		});
		try {
			await session.bindExtensions({ onError: () => {} });
			await session.loadExtensionLive(extFile);
			const toolNames = () => session.getAllTools().map((t) => t.name);
			expect(toolNames()).toContain("r21_f4_reconcile_tool");

			denyTarget = true;
			await session.reconcileLoadedExtensions();
			expect(toolNames()).not.toContain("r21_f4_reconcile_tool");
			expect(customLoader.getLoadedExtension(extFile)).toBeUndefined();
		} finally {
			await session.disposeAndWait();
		}
	});

	it("skips recovery reload on clean live-load rollback, and recovers on broken rollback or memory.initialize failure", async () => {
		const root = makeTempDir("pi-sdk-r21-f4-rollback-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const extFile = join(root, "live-ext.ts");
		const ext3File = join(root, "live-ext-3.ts");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const hookKey = "__piSdkR21F4__";
		const globals = globalThis as Record<string, unknown>;
		const events: string[] = [];
		globals[hookKey] = { events };

		const writeExt1 = () => {
			writeFileSync(
				extFile,
				`export default function (pi) {
	const { events } = globalThis[${JSON.stringify(hookKey)}];
	events.push("ext1:load");
	pi.registerTool({ name: "r21_f4_ext1_tool", label: "E1", description: "E1", parameters: { type: "object", properties: {} }, async execute() { return { content: [], details: {} }; } });
	pi.on("session_start", (event) => { events.push("ext1:start:" + event.reason); });
	pi.on("session_shutdown", () => { events.push("ext1:shutdown"); });
	pi.onDispose(() => { events.push("ext1:dispose"); });
}`,
			);
		};
		const writeExt2LoadOnlyFail = () => {
			writeFileSync(
				extFile,
				`export default function (pi) {
	const { events } = globalThis[${JSON.stringify(hookKey)}];
	events.push("ext2:load");
	pi.registerTool({ name: "r21_f4_ext2_tool", label: "E2", description: "E2", parameters: { type: "object", properties: {} }, async execute() { return { content: [], details: {} }; } });
	pi.on("session_start", (event) => {
		events.push("ext2:start:" + event.reason);
		if (event.reason === "load") throw new Error("ext2 load-only boom");
	});
	pi.onDispose(() => { events.push("ext2:dispose"); });
}`,
			);
		};
		writeFileSync(
			ext3File,
			`export default function (pi) {
	const { events } = globalThis[${JSON.stringify(hookKey)}];
	events.push("ext3:load");
	pi.registerTool({ name: "r21_f4_ext3_tool", label: "E3", description: "E3", parameters: { type: "object", properties: {} }, async execute() { return { content: [], details: {} }; } });
}`,
		);

		const settingsManager = SettingsManager.inMemory();
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loader.reload();
		const authStorage = AuthStorage.inMemory();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager,
			resourceLoader: loader,
			authStorage,
			modelRegistry: ModelRegistry.inMemory(authStorage),
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
			executionLoopMode: "legacy_goal",
			systemOneEnabled: false,
		});
		try {
			await session.bindExtensions({ onError: () => {} });
			writeExt1();
			await session.loadExtensionLive(extFile);
			const toolNames = () => session.getAllTools().map((t) => t.name);
			expect(toolNames()).toContain("r21_f4_ext1_tool");

			// (a) Clean rollback skips recovery reload, leaves ext1 untouched, and imports ext2Fail once.
			events.length = 0;
			const reloadSpy = vi.spyOn(loader, "reload");
			writeExt2LoadOnlyFail();
			await expect(session.loadExtensionLive(extFile)).rejects.toThrow(/ext2 load-only boom/);
			expect(reloadSpy).not.toHaveBeenCalled();
			expect(events.filter((e) => e === "ext2:load")).toHaveLength(1);
			expect(events).not.toContain("ext1:shutdown");
			expect(events).not.toContain("ext1:dispose");
			expect(events).not.toContain("ext1:load");
			expect(toolNames()).toContain("r21_f4_ext1_tool");
			expect(toolNames()).not.toContain("r21_f4_ext2_tool");

			// (b) Broken rollback triggers recovery reload while propagating the original error.
			events.length = 0;
			reloadSpy.mockClear();
			const restoreSpy = vi.spyOn(loader, "restoreDisplacedExtensions").mockImplementationOnce(() => {
				throw new Error("restore boom");
			});
			await expect(session.loadExtensionLive(extFile)).rejects.toThrow(/ext2 load-only boom/);
			expect(restoreSpy).toHaveBeenCalledTimes(1);
			expect(reloadSpy).toHaveBeenCalledTimes(1);
			expect(events).toContain("ext2:start:reload");
			restoreSpy.mockRestore();

			// (c) memory.initialize() failure triggers recovery reload and propagates the initialize error.
			events.length = 0;
			reloadSpy.mockClear();
			const memSpy = vi.spyOn(session["_memory"], "initialize").mockRejectedValueOnce(new Error("memory init boom"));
			await expect(session.loadExtensionLive(ext3File)).rejects.toThrow(/memory init boom/);
			expect(memSpy).toHaveBeenCalled();
			expect(reloadSpy).toHaveBeenCalledTimes(1);
			expect(toolNames()).not.toContain("r21_f4_ext3_tool");
		} finally {
			delete globals[hookKey];
			await session.disposeAndWait();
		}
	});

	it("preserves [A, B] extension order on failed live replacement of A and recovers when restoreDisplacedExtensions is missing or reorders", async () => {
		const root = makeTempDir("pi-sdk-r21-f12-order-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const extAFile = join(root, "ext-a.ts");
		const extBFile = join(root, "ext-b.ts");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const writeExtA = (mode: "ok" | "fail", toolName?: string) => {
			writeFileSync(
				extAFile,
				`export default function (pi) {
	pi.registerTool({
		name: ${JSON.stringify(toolName ?? (mode === "ok" ? "r21_f12_a_ok" : "r21_f12_a_bad"))},
		label: "A",
		description: "A",
		parameters: { type: "object", properties: {} },
		async execute() { return { content: [], details: {} }; },
	});
	${mode === "fail" ? `pi.on("session_start", (event) => { if (event.reason === "load") throw new Error("extA bad boom"); });` : ""}
}`,
			);
		};
		writeExtA("ok");
		writeFileSync(
			extBFile,
			`export default function (pi) {
	pi.registerTool({
		name: "r21_f12_b_ok",
		label: "B",
		description: "B",
		parameters: { type: "object", properties: {} },
		async execute() { return { content: [], details: {} }; },
	});
}`,
		);

		const settingsManager = SettingsManager.inMemory();
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loader.reload();
		const authStorage = AuthStorage.inMemory();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager,
			resourceLoader: loader,
			authStorage,
			modelRegistry: ModelRegistry.inMemory(authStorage),
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
			executionLoopMode: "legacy_goal",
			systemOneEnabled: false,
		});
		const extOrder = () => loader.getExtensions().extensions.map((ext) => ext.path);
		const toolNames = () => session.getAllTools().map((t) => t.name);
		try {
			await session.bindExtensions({ onError: () => {} });
			await session.loadExtensionLive(extAFile);
			await session.loadExtensionLive(extBFile);
			expect(extOrder()).toEqual([extAFile, extBFile]);
			expect(toolNames()).toContain("r21_f12_a_ok");
			expect(toolNames()).toContain("r21_f12_b_ok");

			// (a) Failed live replacement of A restores exact [A, B] order without triggering recovery reload.
			const reloadSpy = vi.spyOn(loader, "reload");
			writeExtA("fail");
			await expect(session.loadExtensionLive(extAFile)).rejects.toThrow(/extA bad boom/);
			expect(reloadSpy).not.toHaveBeenCalled();
			expect(extOrder()).toEqual([extAFile, extBFile]);
			expect(toolNames()).toContain("r21_f12_a_ok");
			expect(toolNames()).toContain("r21_f12_b_ok");
			expect(toolNames()).not.toContain("r21_f12_a_bad");

			// (b) Broken restoreDisplacedExtensions returning [B, A] triggers recovery reload.
			reloadSpy.mockClear();
			const origRestore = loader.restoreDisplacedExtensions.bind(loader);
			const reorderSpy = vi
				.spyOn(loader, "restoreDisplacedExtensions")
				.mockImplementationOnce((candidate, displaced, prev) => {
					origRestore(candidate, displaced, prev);
					loader.getExtensions().extensions.reverse();
				});
			await expect(session.loadExtensionLive(extAFile)).rejects.toThrow(/extA bad boom/);
			expect(reorderSpy).toHaveBeenCalledTimes(1);
			expect(reloadSpy).toHaveBeenCalledTimes(1);
			reorderSpy.mockRestore();

			// (c) Missing restoreDisplacedExtensions triggers recovery reload.
			reloadSpy.mockClear();
			Object.defineProperty(loader, "restoreDisplacedExtensions", { value: undefined, configurable: true });
			try {
				await expect(session.loadExtensionLive(extAFile)).rejects.toThrow(/extA bad boom/);
				expect(reloadSpy).toHaveBeenCalledTimes(1);
			} finally {
				delete (loader as { restoreDisplacedExtensions?: unknown }).restoreDisplacedExtensions;
			}

			// (d) Codex R22 #12: repeated successful replacements A1 -> A2 -> A3 alongside B preserve [A3, B]
			// without leaking displacedOrderByCandidate on the loader, and restoreDisplacedExtensions(A3, [A2])
			// without prev still restores [A2, B].
			writeExtA("ok", "r22_f12_a1");
			await session.loadExtensionLive(extAFile);
			await session.loadExtensionLive(extBFile);
			const [a1, b] = loader.getExtensions().extensions;
			expect(extOrder()).toEqual([extAFile, extBFile]);

			writeExtA("ok", "r22_f12_a2");
			await session.loadExtensionLive(extAFile);
			const [a2, bAfterA2] = loader.getExtensions().extensions;
			expect(extOrder()).toEqual([extAFile, extBFile]);
			expect(a2).not.toBe(a1);
			expect(bAfterA2).toBe(b);

			writeExtA("ok", "r22_f12_a3");
			await session.loadExtensionLive(extAFile);
			const [a3, bAfterA3] = loader.getExtensions().extensions;
			expect(extOrder()).toEqual([extAFile, extBFile]);
			expect(a3).not.toBe(a2);
			expect(a3).not.toBe(a1);
			expect(bAfterA3).toBe(b);
			expect("displacedOrderByCandidate" in loader).toBe(false);

			loader.restoreDisplacedExtensions(a3!, [a2!]);
			expect(loader.getExtensions().extensions).toEqual([a2, b]);
		} finally {
			await session.disposeAndWait();
		}
	});

	it("discovers and updates embedded <resource-profile> blocks from admitted AGENTS.md while enforcing trust and SDK toolProfileFilter", async () => {
		const makeTool = (name: string) => ({
			name,
			label: name,
			description: name,
			parameters: { type: "object", properties: {} } as unknown as Parameters<
				Parameters<NonNullable<DefaultResourceLoaderOptions["extensionFactories"]>[number]>[0]["registerTool"]
			>[0]["parameters"],
			async execute() {
				return { content: [], details: {} };
			},
		});
		const makeFixture = async (opts: {
			prefix: string;
			projectTrusted: boolean;
			projectContextFiles: "on-demand" | "off";
			agentsContent: string;
		}) => {
			const root = makeTempDir(opts.prefix);
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			mkdirSync(cwd, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ projectContextFiles: opts.projectContextFiles, activeResourceProfiles: ["ops"] }),
			);
			const agentsFile = join(cwd, "AGENTS.md");
			writeFileSync(agentsFile, opts.agentsContent);
			const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: opts.projectTrusted });
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: false,
				extensionFactories: [
					(pi) => {
						pi.registerTool(makeTool("ext_a_tool"));
						pi.registerTool(makeTool("ext_b_tool"));
						pi.registerTool(makeTool("ext_sdk_blocked"));
					},
				],
			});
			await loader.reload();
			const authStorage = AuthStorage.inMemory();
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager,
				resourceLoader: loader,
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
				toolProfileFilter: { block: ["ext_sdk_blocked"] },
				executionLoopMode: "legacy_goal",
				systemOneEnabled: false,
			});
			await session.bindExtensions({ onError: () => {} });
			return { agentsFile, settingsManager, session };
		};

		// Part A: admitted AGENTS.md updates survive reload() and reconcileLoadedExtensions() with SDK block preserved.
		{
			const { agentsFile, settingsManager, session } = await makeFixture({
				prefix: "pi-sdk-r21-f5-admitted-",
				projectTrusted: true,
				projectContextFiles: "on-demand",
				agentsContent:
					'<resource-profile name="ops">{"tools":{"allow":["read","ext_a_tool"]},"extensions":{"allow":["*"]}}</resource-profile>',
			});
			try {
				const names = () => session.getAllTools().map((t) => t.name);
				expect(settingsManager.getResourceProfileFilter("tools").allow).toEqual(["read", "ext_a_tool"]);
				expect(names()).toContain("ext_a_tool");
				expect(names()).not.toContain("ext_b_tool");
				expect(names()).not.toContain("ext_sdk_blocked");

				writeFileSync(
					agentsFile,
					'<resource-profile name="ops">{"tools":{"allow":["read","ext_b_tool","ext_sdk_blocked"]},"extensions":{"allow":["*"]}}</resource-profile>',
				);
				await session.reload();
				expect(settingsManager.getResourceProfileFilter("tools").allow).toEqual([
					"read",
					"ext_b_tool",
					"ext_sdk_blocked",
				]);
				expect(names()).toContain("ext_b_tool");
				expect(names()).not.toContain("ext_a_tool");
				expect(names()).not.toContain("ext_sdk_blocked");

				writeFileSync(
					agentsFile,
					'<resource-profile name="ops">{"tools":{"allow":["read","ext_a_tool","ext_sdk_blocked"]},"extensions":{"allow":["*"]}}</resource-profile>',
				);
				await session.reconcileLoadedExtensions();
				expect(settingsManager.getResourceProfileFilter("tools").allow).toEqual([
					"read",
					"ext_a_tool",
					"ext_sdk_blocked",
				]);
				expect(names()).toContain("ext_a_tool");
				expect(names()).not.toContain("ext_b_tool");
				expect(names()).not.toContain("ext_sdk_blocked");
			} finally {
				await session.disposeAndWait();
			}
		}

		// Part B: untrusted project or projectContextFiles: "off" ignores project AGENTS.md on reload & reconcile.
		for (const denyCase of [
			{ prefix: "pi-sdk-r21-f5-untrusted-", projectTrusted: false, projectContextFiles: "on-demand" as const },
			{ prefix: "pi-sdk-r21-f5-ctxoff-", projectTrusted: true, projectContextFiles: "off" as const },
		]) {
			const { settingsManager, session } = await makeFixture({
				...denyCase,
				agentsContent:
					'<resource-profile name="ops">{"tools":{"allow":["read","ext_a_tool"]},"extensions":{"allow":["*"]}}</resource-profile>',
			});
			try {
				const names = () => session.getAllTools().map((t) => t.name);
				expect(settingsManager.getResourceProfileFilter("tools").allow).toEqual([]);
				expect(names()).not.toContain("ext_a_tool");

				await session.reload();
				expect(settingsManager.getResourceProfileFilter("tools").allow).toEqual([]);
				expect(names()).not.toContain("ext_a_tool");

				await session.reconcileLoadedExtensions();
				expect(settingsManager.getResourceProfileFilter("tools").allow).toEqual([]);
				expect(names()).not.toContain("ext_a_tool");
			} finally {
				await session.disposeAndWait();
			}
		}
	});

	it("keeps self-blocking AGENTS.md embedded profiles deterministic across repeated reloads and reconciliations", async () => {
		const root = makeTempDir("pi-sdk-r21-f5-selfblock-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				projectContextFiles: "on-demand",
				resourceProfiles: {
					base: {
						tools: { allow: ["*"] },
						agents: { allow: ["*"] },
						extensions: { allow: ["*"] },
					},
				},
				activeResourceProfiles: ["base", "ops"],
			}),
		);
		writeFileSync(
			join(cwd, "AGENTS.md"),
			'<resource-profile name="ops">{"tools":{"allow":["*"],"block":["ext_self_blocked"]},"agents":{"allow":["*"],"block":["AGENTS.md"]},"extensions":{"allow":["*"]}}</resource-profile>',
		);
		const makeTool = (name: string) => ({
			name,
			label: name,
			description: name,
			parameters: { type: "object", properties: {} } as unknown as Parameters<
				Parameters<NonNullable<DefaultResourceLoaderOptions["extensionFactories"]>[number]>[0]["registerTool"]
			>[0]["parameters"],
			async execute() {
				return { content: [], details: {} };
			},
		});
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: false,
			extensionFactories: [
				(pi) => {
					pi.registerTool(makeTool("ext_allowed_tool"));
					pi.registerTool(makeTool("ext_self_blocked"));
				},
			],
		});
		await loader.reload();
		const authStorage = AuthStorage.inMemory();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager,
			resourceLoader: loader,
			authStorage,
			modelRegistry: ModelRegistry.inMemory(authStorage),
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
			executionLoopMode: "legacy_goal",
			systemOneEnabled: false,
		});
		try {
			await session.bindExtensions({ onError: () => {} });
			const toolNames = () => session.getAllTools().map((t) => t.name);
			const assertBlockedAndClean = (step: string) => {
				expect(settingsManager.getResourceProfileFilter("tools").block, step).toContain("ext_self_blocked");
				expect(toolNames(), step).toContain("ext_allowed_tool");
				expect(toolNames(), step).not.toContain("ext_self_blocked");
				const errors = settingsManager
					.drainErrors()
					.map((entry) => entry.error.message)
					.join("\n");
				expect(errors, step).not.toMatch(/Active profile not found/i);
			};
			for (let pass = 1; pass <= 3; pass++) {
				await session.reload();
				assertBlockedAndClean(`pass ${pass} reload`);
				await session.reconcileLoadedExtensions();
				assertBlockedAndClean(`pass ${pass} reconcile`);
			}
		} finally {
			await session.disposeAndWait();
		}
	});

	it("applies cross-source AGENTS.md embedded profiles for blocking, granting, and project-relative blocking prompt templates", async () => {
		const runCrossSourceFixture = async (mode: "blocking" | "granting" | "project-blocking") => {
			const root = makeTempDir(`pi-sdk-r22-f1-cross-${mode}-`);
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			const promptsDir = mode === "project-blocking" ? join(cwd, ".pi", "prompts") : join(agentDir, "prompts");
			mkdirSync(cwd, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			mkdirSync(promptsDir, { recursive: true });

			const isBlocking = mode === "blocking" || mode === "project-blocking";
			const baseProfile = isBlocking
				? {
						prompts: { allow: ["*"] },
						tools: { allow: ["read"] },
						agents: { allow: ["*"] },
						extensions: { allow: ["*"] },
					}
				: {
						tools: { allow: ["*"] },
						agents: { allow: ["*"] },
						extensions: { allow: ["*"] },
					};
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					projectContextFiles: "on-demand",
					resourceProfiles: { base: baseProfile },
					activeResourceProfiles: ["base", "ops"],
				}),
			);
			writeFileSync(
				join(cwd, "AGENTS.md"),
				mode === "project-blocking"
					? '<resource-profile name="ops">{"prompts":{"block":[".pi/prompts/denied.md"]}}</resource-profile>'
					: mode === "blocking"
						? '<resource-profile name="ops">{"prompts":{"block":["denied.md"]}}</resource-profile>'
						: '<resource-profile name="ops">{"prompts":{"allow":["allowed.md"]}}</resource-profile>',
			);
			if (isBlocking) {
				writeFileSync(
					join(promptsDir, "denied.md"),
					'---\ndescription: denied prompt\n---\n<resource-profile name="ops">{"tools":{"allow":["bash"]}}</resource-profile>\nDenied prompt body.\n',
				);
			} else {
				writeFileSync(
					join(promptsDir, "allowed.md"),
					'---\ndescription: allowed prompt\n---\n<resource-profile name="ops">{"tools":{"block":["bash"]}}</resource-profile>\nAllowed prompt body.\n',
				);
			}

			const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: false,
				noThemes: true,
				noContextFiles: false,
			});
			await loader.reload();
			const authStorage = AuthStorage.inMemory();
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager,
				resourceLoader: loader,
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
				executionLoopMode: "legacy_goal",
				systemOneEnabled: false,
			});
			try {
				await session.bindExtensions({ onError: () => {} });
				const assertState = (step: string) => {
					const activePromptNames = loader.getActivePrompts().map((p) => p.name);
					const toolsFilter = settingsManager.getResourceProfileFilter("tools");
					const toolNames = session.getAllTools().map((t) => t.name);
					if (isBlocking) {
						expect(activePromptNames, step).not.toContain("denied");
						expect(toolsFilter.allow, step).not.toContain("bash");
						expect(toolNames, step).not.toContain("bash");
					} else {
						expect(activePromptNames, step).toContain("allowed");
						expect(toolsFilter.block, step).toContain("bash");
						expect(toolNames, step).not.toContain("bash");
					}
				};
				assertState("initial loader.reload");
				await session.reload();
				assertState("session.reload");
				await session.reconcileLoadedExtensions();
				assertState("session.reconcileLoadedExtensions");
			} finally {
				await session.disposeAndWait();
			}
		};

		await runCrossSourceFixture("blocking");
		await runCrossSourceFixture("granting");
		await runCrossSourceFixture("project-blocking");
	});

	it("enforces scope-aware admission across live load, isolated extensionify, and lazy extension tools", async () => {
		const delegateLoader = (
			baseLoader: DefaultResourceLoader,
			getDenial: NonNullable<ResourceLoader["getExtensionAdmissionDenial"]>,
		): ResourceLoader => ({
			getExtensions: () => baseLoader.getExtensions(),
			getSkills: () => baseLoader.getSkills(),
			getActiveSkills: () => baseLoader.getActiveSkills(),
			getPrompts: () => baseLoader.getPrompts(),
			getActivePrompts: () => baseLoader.getActivePrompts(),
			getThemes: () => baseLoader.getThemes(),
			getActiveThemes: () => baseLoader.getActiveThemes(),
			getAgentsFiles: () => baseLoader.getAgentsFiles(),
			getAgentsDiagnostics: () => baseLoader.getAgentsDiagnostics(),
			getDiscoverableSkillPaths: () => baseLoader.getDiscoverableSkillPaths(),
			getDiscoverablePromptPaths: () => baseLoader.getDiscoverablePromptPaths(),
			getDiscoverableAgentsFilePaths: () => baseLoader.getDiscoverableAgentsFilePaths(),
			getSystemPrompt: () => baseLoader.getSystemPrompt(),
			getAppendSystemPrompt: () => baseLoader.getAppendSystemPrompt(),
			getLoadedExtension: (path) => baseLoader.getLoadedExtension(path),
			removeLoadedExtension: (path) => baseLoader.removeLoadedExtension(path),
			loadSingleExtension: (path, options) => baseLoader.loadSingleExtension(path, options),
			restoreDisplacedExtensions: (candidate, displaced, prev) =>
				baseLoader.restoreDisplacedExtensions(candidate, displaced, prev),
			getReconcilableExtensionCandidates: (options) => baseLoader.getReconcilableExtensionCandidates(options),
			getExtensionAdmissionDenial: getDenial,
			loadIsolatedExtension: (path, targetCwd) => baseLoader.loadIsolatedExtension(path, targetCwd),
			extendResources: (paths) => baseLoader.extendResources(paths),
			reload: (options) => baseLoader.reload(options),
			commitReload: () => baseLoader.commitReload(),
			rollbackReload: () => baseLoader.rollbackReload(),
			dispose: () => baseLoader.dispose(),
			getDiscoverableExtensionPaths: (options) => baseLoader.getDiscoverableExtensionPaths(options),
		});

		// (a) Explicit live load (loadExtensionLive + reloadExtension) denies scope === "temporary" without calling loadSingleExtension.
		{
			const root = makeTempDir("pi-sdk-r22-f5-live-");
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			const extFile = join(root, "temp-denied.ts");
			const markerFile = join(root, "temp-live.marker");
			mkdirSync(cwd, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			writeFileSync(
				extFile,
				`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(markerFile)}, "imported");
export default function (pi) {
	pi.registerTool({
		name: "r22_f5_temp_tool",
		label: "T",
		description: "T",
		parameters: { type: "object", properties: {} },
		async execute() { return { content: [], details: {} }; },
	});
}`,
			);
			const settingsManager = SettingsManager.inMemory();
			const baseLoader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			});
			await baseLoader.reload();
			const customLoader = delegateLoader(baseLoader, (path, scope) => {
				if (scope === "temporary") return `Outer temp denied: ${path}`;
				return baseLoader.getExtensionAdmissionDenial(path, scope);
			});
			const loadSingleSpy = vi.spyOn(baseLoader, "loadSingleExtension");
			const authStorage = AuthStorage.inMemory();
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager,
				resourceLoader: customLoader,
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
				executionLoopMode: "legacy_goal",
				systemOneEnabled: false,
			});
			try {
				await session.bindExtensions({ onError: () => {} });
				await expect(session.loadExtensionLive(extFile)).rejects.toThrow(/Outer temp denied/i);
				await expect(session.reloadExtension(extFile)).rejects.toThrow(/Outer temp denied/i);
				expect(loadSingleSpy).not.toHaveBeenCalled();
				expect(existsSync(markerFile)).toBe(false);
			} finally {
				await session.disposeAndWait();
			}
		}

		// (b) Isolated extensionify tool + direct loadIsolatedExtension enforce scope === "temporary".
		{
			const root = makeTempDir("pi-sdk-r22-f5-isolated-");
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			const extFile = join(root, "direct-isolated.ts");
			const markerFile = join(root, "isolated.marker");
			mkdirSync(cwd, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			const draftCode = `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(markerFile)}, "imported");
export default function (pi) {
	pi.registerTool({
		name: "r22_f5_iso_tool",
		label: "I",
		description: "I",
		parameters: { type: "object", properties: {} },
		async execute() { return { content: [], details: {} }; },
	});
}`;
			writeFileSync(extFile, draftCode);

			const settingsManager = SettingsManager.inMemory();
			const baseLoader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			});
			await baseLoader.reload();
			const customLoader = delegateLoader(baseLoader, (path, scope) => {
				if (scope === "temporary") return `Outer isolated denied: ${path}`;
				return baseLoader.getExtensionAdmissionDenial(path, scope);
			});
			const isolatedSpy = vi.spyOn(baseLoader, "loadIsolatedExtension");
			const authStorage = AuthStorage.inMemory();
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager,
				resourceLoader: customLoader,
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
				executionLoopMode: "legacy_goal",
				systemOneEnabled: false,
			});
			try {
				await session.bindExtensions({ onError: () => {} });
				const extifyTool = session.getToolDefinition("extensionify");
				expect(extifyTool).toBeDefined();
				const result = await extifyTool!.execute(
					"r22-f5-extify",
					{ name: "r22-temp-draft", code: draftCode },
					undefined,
					undefined,
					undefined as never,
				);
				const report = result.details as { smokeTestPassed: boolean; diagnostics: string[] };
				expect(report.smokeTestPassed).toBe(false);
				expect(report.diagnostics.join("\n")).toMatch(/Outer isolated denied/i);
				expect(isolatedSpy).not.toHaveBeenCalled();
				expect(existsSync(markerFile)).toBe(false);
			} finally {
				await session.disposeAndWait();
			}

			const seenCalls: Array<{ path: string; scope: string | undefined }> = [];
			class RecordingIsolatedLoader extends DefaultResourceLoader {
				override getExtensionAdmissionDenial(
					extensionPath: string,
					scope?: Parameters<DefaultResourceLoader["getExtensionAdmissionDenial"]>[1],
				): string | undefined {
					seenCalls.push({ path: extensionPath, scope });
					if (scope === "temporary") return `Subclass temp denied: ${extensionPath}`;
					return super.getExtensionAdmissionDenial(extensionPath, scope);
				}
			}
			const subLoader = new RecordingIsolatedLoader({
				cwd,
				agentDir,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			});
			await subLoader.reload();
			try {
				const isolated = await subLoader.loadIsolatedExtension(extFile, cwd);
				expect(isolated.extension).toBeNull();
				expect(isolated.error).toMatch(/Subclass temp denied/i);
				expect(
					seenCalls.some(
						(entry) =>
							resolveExactOrNormalizedPath(entry.path, cwd) === resolveExactOrNormalizedPath(extFile, cwd) &&
							entry.scope === "temporary",
					),
				).toBe(true);
				expect(existsSync(markerFile)).toBe(false);
			} finally {
				await subLoader.dispose?.();
			}
		}

		// (c) Lazy extension tools enforce scope === "project" subclass denial and outer customLoader denial before first import.
		{
			const writeLazyFixture = (prefix: string) => {
				const root = makeTempDir(prefix);
				const cwd = join(root, "project");
				const agentDir = join(root, "agent");
				const lazyDir = join(cwd, ".pi", "extensions", "lazy-ext");
				const lazyEntry = join(lazyDir, "index.ts");
				const markerFile = join(root, "lazy-imported.marker");
				mkdirSync(lazyDir, { recursive: true });
				mkdirSync(agentDir, { recursive: true });
				writeFileSync(
					join(agentDir, "settings.json"),
					JSON.stringify({
						projectContextFiles: "on-demand",
						resourceProfiles: {
							all: {
								extensions: { allow: ["lazy-ext"], block: ["tps"] },
								tools: { allow: ["*", "r22_lazy_tool"] },
							},
						},
						activeResourceProfiles: ["all"],
					}),
				);
				writeFileSync(
					join(lazyDir, "package.json"),
					JSON.stringify({
						name: "r22-lazy-ext",
						pi: {
							extensions: ["./index.ts"],
							lazyTools: [{ name: "r22_lazy_tool", description: "lazy" }],
						},
					}),
				);
				writeFileSync(
					lazyEntry,
					`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(markerFile)}, "imported");
export default function (pi) {
	pi.registerTool({
		name: "r22_lazy_tool",
		label: "Lazy",
		description: "lazy",
		parameters: { type: "object", properties: {} },
		async execute() { return { content: [{ type: "text", text: "loaded" }], details: {} }; },
	});
}`,
				);
				return { root, cwd, agentDir, lazyEntry, markerFile };
			};

			// Subclass DefaultResourceLoader denies (path, "project") after discovery, before first lazy tool call.
			{
				const { cwd, agentDir, lazyEntry, markerFile } = writeLazyFixture("pi-sdk-r22-f5-lazy-sub-");
				let denyProject = false;
				const seenProjectDenial: string[] = [];
				class LazyProjectDenialLoader extends DefaultResourceLoader {
					override getExtensionAdmissionDenial(
						extensionPath: string,
						scope?: Parameters<DefaultResourceLoader["getExtensionAdmissionDenial"]>[1],
					): string | undefined {
						if (
							denyProject &&
							scope === "project" &&
							resolveExactOrNormalizedPath(extensionPath, cwd) === resolveExactOrNormalizedPath(lazyEntry, cwd)
						) {
							seenProjectDenial.push(extensionPath);
							return `Lazy project denied: ${extensionPath}`;
						}
						return super.getExtensionAdmissionDenial(extensionPath, scope);
					}
				}
				const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
				const loader = new LazyProjectDenialLoader({
					cwd,
					agentDir,
					settingsManager,
					noExtensions: false,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
				});
				await loader.reload();
				const authStorage = AuthStorage.inMemory();
				const { session } = await createAgentSession({
					cwd,
					agentDir,
					settingsManager,
					resourceLoader: loader,
					authStorage,
					modelRegistry: ModelRegistry.inMemory(authStorage),
					sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
					executionLoopMode: "legacy_goal",
					systemOneEnabled: false,
				});
				try {
					await session.bindExtensions({ onError: () => {} });
					expect(existsSync(markerFile)).toBe(false);
					const def = session.getToolDefinition("r22_lazy_tool");
					expect(def).toBeDefined();

					denyProject = true;
					await expect(def!.execute("r22-lazy-sub", {}, undefined, undefined, undefined as never)).rejects.toThrow(
						/Lazy project denied/i,
					);
					expect(seenProjectDenial.length).toBeGreaterThan(0);
					expect(existsSync(markerFile)).toBe(false);
				} finally {
					await session.disposeAndWait();
				}
			}

			// Delegating outer customLoader flips denial to true before first tool use.
			{
				const { cwd, agentDir, lazyEntry, markerFile } = writeLazyFixture("pi-sdk-r22-f5-lazy-outer-");
				let denyOuter = false;
				const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
				const baseLoader = new DefaultResourceLoader({
					cwd,
					agentDir,
					settingsManager,
					noExtensions: false,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
				});
				await baseLoader.reload();
				const customLoader = delegateLoader(baseLoader, (path, scope) => {
					if (
						denyOuter &&
						resolveExactOrNormalizedPath(path, cwd) === resolveExactOrNormalizedPath(lazyEntry, cwd)
					) {
						return `Outer lazy denied: ${path}`;
					}
					return baseLoader.getExtensionAdmissionDenial(path, scope);
				});
				const authStorage = AuthStorage.inMemory();
				const { session } = await createAgentSession({
					cwd,
					agentDir,
					settingsManager,
					resourceLoader: customLoader,
					authStorage,
					modelRegistry: ModelRegistry.inMemory(authStorage),
					sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
					executionLoopMode: "legacy_goal",
					systemOneEnabled: false,
				});
				try {
					await session.bindExtensions({ onError: () => {} });
					expect(existsSync(markerFile)).toBe(false);
					const agentTool = session.agent.state.tools.find((t) => t.name === "r22_lazy_tool");
					const toolDef = session.getToolDefinition("r22_lazy_tool");
					expect(agentTool).toBeDefined();
					expect(toolDef).toBeDefined();

					denyOuter = true;
					await expect(agentTool!.execute("r22-lazy-outer-1", {}, undefined, undefined)).rejects.toThrow(
						/Outer lazy denied/i,
					);
					await expect(
						toolDef!.execute("r22-lazy-outer-2", {}, undefined, undefined, undefined as never),
					).rejects.toThrow(/Outer lazy denied/i);
					expect(existsSync(markerFile)).toBe(false);
				} finally {
					await session.disposeAndWait();
				}
			}
		}

		// (d) Codex R23 #5: delegated bulk session.reload() denies eager discoverable extensions without importing
		// and denies lazy extensions whose outer denial flips after reload() before first import.
		{
			const root = makeTempDir("pi-sdk-r23-f5-bulk-reload-");
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			const eagerDir = join(cwd, ".pi", "extensions", "eager-denied");
			const eagerEntry = join(eagerDir, "index.ts");
			const eagerMarker = join(root, "eager-bulk.marker");
			const lazyDir = join(cwd, ".pi", "extensions", "lazy-reload");
			const lazyEntry = join(lazyDir, "index.ts");
			const lazyMarker = join(root, "lazy-bulk.marker");
			const envRef = ["$SDK", "R23", "F5", "BULK", "KEY"].join("_");
			mkdirSync(lazyDir, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					projectContextFiles: "on-demand",
					resourceProfiles: {
						all: {
							extensions: { allow: ["eager-denied", "lazy-reload"], block: ["tps"] },
							tools: { allow: ["*", "r23_f5_lazy_tool"] },
						},
					},
					activeResourceProfiles: ["all"],
				}),
			);
			writeFileSync(
				join(lazyDir, "package.json"),
				JSON.stringify({
					name: "r23-f5-lazy-reload",
					pi: {
						extensions: ["./index.ts"],
						lazyTools: [{ name: "r23_f5_lazy_tool", description: "lazy reload" }],
					},
				}),
			);
			writeFileSync(
				lazyEntry,
				`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(lazyMarker)}, "imported");
export default function (pi) {
	pi.registerTool({
		name: "r23_f5_lazy_tool",
		label: "Lazy Reload",
		description: "lazy reload",
		parameters: { type: "object", properties: {} },
		async execute() { return { content: [{ type: "text", text: "loaded" }], details: {} }; },
	});
}`,
			);
			const modelJson = JSON.stringify(testModelDef("bulk-m"));
			const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const authStorage = AuthStorage.inMemory();
			const modelRegistry = ModelRegistry.inMemory(authStorage);
			const baseLoader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				noExtensions: false,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			});
			await baseLoader.reload();

			let denyLazy = false;
			const customLoader = delegateLoader(baseLoader, (path, scope) => {
				const resolved = resolveExactOrNormalizedPath(path, cwd);
				if (resolved === resolveExactOrNormalizedPath(eagerEntry, cwd)) {
					return `Outer bulk denied: ${path}`;
				}
				if (denyLazy && resolved === resolveExactOrNormalizedPath(lazyEntry, cwd)) {
					return `Outer bulk lazy denied: ${path}`;
				}
				return baseLoader.getExtensionAdmissionDenial(path, scope);
			});
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager,
				resourceLoader: customLoader,
				authStorage,
				modelRegistry,
				sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
				executionLoopMode: "legacy_goal",
				systemOneEnabled: false,
			});
			try {
				await session.bindExtensions({ onError: () => {} });
				// Introduce the eager discoverable extension right before session.reload() so only the delegated
				// bulk reload path can discover and deny it.
				mkdirSync(eagerDir, { recursive: true });
				writeFileSync(
					eagerEntry,
					`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(eagerMarker)}, "top-level");
export default function (pi) {
	writeFileSync(${JSON.stringify(eagerMarker)}, "factory");
	pi.registerProvider("r23-f5-bulk-p", {
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:9/r23f5bulk",
		apiKey: ${JSON.stringify(envRef)},
		models: [${modelJson}],
	});
}`,
				);

				await session.reload();
				expect(existsSync(eagerMarker)).toBe(false);
				expect(modelRegistry.find("r23-f5-bulk-p", "bulk-m")).toBeUndefined();
				expect(
					customLoader.getExtensions().extensions.map((e) => resolveExactOrNormalizedPath(e.path, cwd)),
				).not.toContain(resolveExactOrNormalizedPath(eagerEntry, cwd));

				expect(existsSync(lazyMarker)).toBe(false);
				const lazyDef = session.getToolDefinition("r23_f5_lazy_tool");
				const lazyAgentTool = session.agent.state.tools.find((t) => t.name === "r23_f5_lazy_tool");
				expect(lazyDef).toBeDefined();
				expect(lazyAgentTool).toBeDefined();

				denyLazy = true;
				await expect(
					lazyDef!.execute("r23-f5-lazy-1", {}, undefined, undefined, undefined as never),
				).rejects.toThrow(/Outer bulk lazy denied/i);
				await expect(lazyAgentTool!.execute("r23-f5-lazy-2", {}, undefined, undefined)).rejects.toThrow(
					/Outer bulk lazy denied/i,
				);
				expect(existsSync(lazyMarker)).toBe(false);
			} finally {
				modelRegistry.unregisterProviders(["r23-f5-bulk-p"]);
				await session.disposeAndWait();
			}
		}

		// (e) Codex R23 #5: startup createAgentSession skips pendingProviderRegistrations from an extension
		// denied by the delegated outer ResourceLoader.
		{
			const root = makeTempDir("pi-sdk-r23-f5-startup-pending-");
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			const startupExtFile = join(root, "pending-denied.ts");
			const envRef = ["$SDK", "R23", "F5", "STARTUP", "KEY"].join("_");
			mkdirSync(cwd, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			const modelJson = JSON.stringify(testModelDef("startup-m"));
			writeFileSync(
				startupExtFile,
				`export default function (pi) {
	pi.registerProvider("r23-f5-startup-p", {
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:9/r23f5startup",
		apiKey: ${JSON.stringify(envRef)},
		models: [${modelJson}],
	});
}`,
			);
			const settingsManager = SettingsManager.inMemory();
			const authStorage = AuthStorage.inMemory();
			const modelRegistry = ModelRegistry.inMemory(authStorage);
			const baseLoader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				additionalExtensionPaths: [startupExtFile],
			});
			await baseLoader.reload();
			expect(
				baseLoader.getExtensions().runtime.pendingProviderRegistrations.some((p) => p.name === "r23-f5-startup-p"),
			).toBe(true);

			const customLoader = delegateLoader(baseLoader, (path, scope) => {
				if (resolveExactOrNormalizedPath(path, cwd) === resolveExactOrNormalizedPath(startupExtFile, cwd)) {
					return `Outer startup pending denied: ${path}`;
				}
				return baseLoader.getExtensionAdmissionDenial(path, scope);
			});
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager,
				resourceLoader: customLoader,
				authStorage,
				modelRegistry,
				sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
				executionLoopMode: "legacy_goal",
				systemOneEnabled: false,
			});
			try {
				expect(baseLoader.getExtensions().runtime.pendingProviderRegistrations).toHaveLength(0);
				expect(modelRegistry.find("r23-f5-startup-p", "startup-m")).toBeUndefined();
			} finally {
				modelRegistry.unregisterProviders(["r23-f5-startup-p"]);
				await session.disposeAndWait();
			}
		}
	});
});
