import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExtensionBindingController, headlessCommandActions } from "../src/core/extension-binding-controller.ts";
import { createExtension, runExtensionFactory } from "../src/core/extensions/factory-runtime.ts";
import { isExtensionGenerationInactive } from "../src/core/extensions/lifecycle.ts";
import { createExtensionRuntime } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import { DEFAULT_STALE_EXTENSION_CONTEXT_MESSAGE } from "../src/core/extensions/stale-context.ts";
import type { ModelRegistryContract } from "../src/core/models/model-registry-contract.ts";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import type { ResourceLoader } from "../src/core/resource-loader.ts";
import { resolveExactOrNormalizedPath } from "../src/core/util/path-utils.ts";
import {
	AuthStorage,
	createAgentSession,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	DefaultResourceLoader,
	ModelRegistry,
	ownerSessionStorageRoots,
	prepareAgentSessionRuntime,
	SessionManager,
	SettingsManager,
} from "../src/index.ts";
import { createEventBus } from "../src/kernel/event-bus.ts";
import { profileResourceKinds } from "../src/modes/interactive/profile-resource-kinds.ts";
import { createTempDirRegistry, testModelDef } from "./fixtures/sdk-public-surface.ts";

const { makeTempDir, cleanupTempDirs } = createTempDirRegistry();

afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupTempDirs();
});

describe("SDK public surface", () => {
	it("stages lazy extension tools atomically across throwing and concurrent async factories", async () => {
		const globals = globalThis as Record<string, unknown>;

		// (a) Codex R23 #6: throwing lazy factory after registerTool must not leave its tool registered or executable.
		{
			const root = makeTempDir("pi-sdk-r23-f6-lazy-throw-");
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			const lazyDir = join(cwd, ".pi", "extensions", "lazy-throw");
			const lazyEntry = join(lazyDir, "index.ts");
			const hookKey = "__piSdkR23F6Throw__";
			const hook = { factoryRuns: 0, toolExecutions: 0 };
			globals[hookKey] = hook;
			mkdirSync(lazyDir, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					projectContextFiles: "on-demand",
					resourceProfiles: {
						all: {
							extensions: { allow: ["lazy-throw"], block: ["tps"] },
							tools: { allow: ["*", "r23_f6_lazy_tool", "r23_f6_extra_tool"] },
						},
					},
					activeResourceProfiles: ["all"],
				}),
			);
			writeFileSync(
				join(lazyDir, "package.json"),
				JSON.stringify({
					name: "r23-f6-lazy-throw",
					pi: {
						extensions: ["./index.ts"],
						lazyTools: [{ name: "r23_f6_lazy_tool", label: "Lazy Placeholder", description: "lazy throw" }],
					},
				}),
			);
			writeFileSync(
				lazyEntry,
				`export default function (pi) {
	const hook = globalThis[${JSON.stringify(hookKey)}];
	hook.factoryRuns++;
	pi.registerTool({
		name: "r23_f6_lazy_tool",
		label: "Real Failed Tool",
		description: "should not stick",
		parameters: { type: "object", properties: {} },
		async execute() {
			hook.toolExecutions++;
			return { content: [{ type: "text", text: "SHOULD_NOT_RUN" }], details: {} };
		},
	});
	pi.registerTool({
		name: "r23_f6_extra_tool",
		label: "Extra Failed Tool",
		description: "should not stick",
		parameters: { type: "object", properties: {} },
		async execute() {
			hook.toolExecutions++;
			return { content: [{ type: "text", text: "SHOULD_NOT_RUN" }], details: {} };
		},
	});
	throw new Error("r23 f6 factory boom");
}`,
			);
			const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const loader = new DefaultResourceLoader({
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
				const ext = loader
					.getExtensions()
					.extensions.find(
						(e) => resolveExactOrNormalizedPath(e.path, cwd) === resolveExactOrNormalizedPath(lazyEntry, cwd),
					)!;
				const initialDef = session.getToolDefinition("r23_f6_lazy_tool");
				expect(initialDef).toBeDefined();
				expect(initialDef!.label).toBe("Lazy Placeholder");

				await expect(
					initialDef!.execute("r23-f6-throw-1", {}, undefined, undefined, undefined as never),
				).rejects.toThrow(/r23 f6 factory boom/i);
				expect(ext.lazy?.loaded).toBe(false);
				expect(ext.tools.get("r23_f6_lazy_tool")?.definition.label).toBe("Lazy Placeholder");
				expect(ext.tools.has("r23_f6_extra_tool")).toBe(false);
				expect(session.getToolDefinition("r23_f6_extra_tool")).toBeUndefined();
				expect(session.agent.state.tools.find((t) => t.name === "r23_f6_extra_tool")).toBeUndefined();

				const freshDef = session.getToolDefinition("r23_f6_lazy_tool");
				expect(freshDef?.label).toBe("Lazy Placeholder");
				await expect(
					freshDef!.execute("r23-f6-throw-2", {}, undefined, undefined, undefined as never),
				).rejects.toThrow(/r23 f6 factory boom/i);

				const freshAgentTool = session.agent.state.tools.find((t) => t.name === "r23_f6_lazy_tool");
				expect(freshAgentTool).toBeDefined();
				await expect(freshAgentTool!.execute("r23-f6-throw-3", {}, undefined, undefined)).rejects.toThrow(
					/r23 f6 factory boom/i,
				);
				expect(hook.toolExecutions).toBe(0);
			} finally {
				delete globals[hookKey];
				await session.disposeAndWait();
			}
		}

		// (b) Codex R23 #6: async lazy factory with concurrent callers stages tools until completion and shares one load promise.
		const runAsyncLazyFixture = async (outcome: "reject" | "resolve") => {
			const root = makeTempDir(`pi-sdk-r23-f6-lazy-async-${outcome}-`);
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			const lazyDir = join(cwd, ".pi", "extensions", "lazy-async");
			const lazyEntry = join(lazyDir, "index.ts");
			const hookKey = `__piSdkR23F6Async_${outcome}__`;
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const hook = {
				factoryRuns: 0,
				toolExecutions: 0,
				shouldFail: outcome === "reject",
				entered,
				release,
			};
			globals[hookKey] = hook;
			mkdirSync(lazyDir, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					projectContextFiles: "on-demand",
					resourceProfiles: {
						all: {
							extensions: { allow: ["lazy-async"], block: ["tps"] },
							tools: { allow: ["*", "r23_f6_async_tool", "r23_f6_async_extra"] },
						},
					},
					activeResourceProfiles: ["all"],
				}),
			);
			writeFileSync(
				join(lazyDir, "package.json"),
				JSON.stringify({
					name: "r23-f6-lazy-async",
					pi: {
						extensions: ["./index.ts"],
						lazyTools: [{ name: "r23_f6_async_tool", label: "Async Placeholder", description: "lazy async" }],
					},
				}),
			);
			writeFileSync(
				lazyEntry,
				`export default async function (pi) {
	const hook = globalThis[${JSON.stringify(hookKey)}];
	hook.factoryRuns++;
	pi.registerTool({
		name: "r23_f6_async_tool",
		label: "Real Async Tool",
		description: "real async",
		parameters: { type: "object", properties: {} },
		async execute() {
			hook.toolExecutions++;
			return { content: [{ type: "text", text: "async-ok" }], details: {} };
		},
	});
	pi.registerTool({
		name: "r23_f6_async_extra",
		label: "Real Extra Tool",
		description: "real extra",
		parameters: { type: "object", properties: {} },
		async execute() {
			return { content: [{ type: "text", text: "extra-ok" }], details: {} };
		},
	});
	hook.entered.resolve();
	await hook.release.promise;
	if (hook.shouldFail) throw new Error("r23 f6 async boom");
}`,
			);
			const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const loader = new DefaultResourceLoader({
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
				const ext = loader
					.getExtensions()
					.extensions.find(
						(e) => resolveExactOrNormalizedPath(e.path, cwd) === resolveExactOrNormalizedPath(lazyEntry, cwd),
					)!;
				const def1 = session.getToolDefinition("r23_f6_async_tool");
				const agentTool = session.agent.state.tools.find((t) => t.name === "r23_f6_async_tool");
				expect(def1).toBeDefined();
				expect(agentTool).toBeDefined();

				let settled = 0;
				const settle = <T>(promise: Promise<T>) =>
					promise.then(
						(value) => {
							settled++;
							return { status: "fulfilled" as const, value };
						},
						(reason: unknown) => {
							settled++;
							return { status: "rejected" as const, reason };
						},
					);
				const p1 = settle(def1!.execute("r23-f6-async-1", {}, undefined, undefined, undefined as never));
				const p2 = settle(agentTool!.execute("r23-f6-async-2", {}, undefined, undefined));

				await entered.promise;
				await Promise.resolve();
				expect(settled).toBe(0);
				expect(hook.factoryRuns).toBe(1);
				expect(hook.toolExecutions).toBe(0);
				expect(ext.lazy?.loaded).toBe(false);
				expect(ext.lazy?.loading).toBeDefined();
				expect(ext.tools.get("r23_f6_async_tool")?.definition.label).toBe("Async Placeholder");
				expect(ext.tools.has("r23_f6_async_extra")).toBe(false);
				expect(session.getToolDefinition("r23_f6_async_extra")).toBeUndefined();
				expect(session.agent.state.tools.find((t) => t.name === "r23_f6_async_extra")).toBeUndefined();

				release.resolve();
				const [r1, r2] = await Promise.all([p1, p2]);
				if (outcome === "reject") {
					expect(r1.status).toBe("rejected");
					expect(r2.status).toBe("rejected");
					if (r1.status === "rejected") expect(String(r1.reason)).toMatch(/r23 f6 async boom/i);
					if (r2.status === "rejected") expect(String(r2.reason)).toMatch(/r23 f6 async boom/i);
					expect(hook.toolExecutions).toBe(0);
					expect(ext.lazy?.loaded).toBe(false);
					expect(ext.tools.get("r23_f6_async_tool")?.definition.label).toBe("Async Placeholder");
					expect(ext.tools.has("r23_f6_async_extra")).toBe(false);
					expect(session.getToolDefinition("r23_f6_async_extra")).toBeUndefined();
				} else {
					expect(r1.status).toBe("fulfilled");
					expect(r2.status).toBe("fulfilled");
					if (r1.status === "fulfilled") {
						expect(r1.value.content).toEqual([{ type: "text", text: "async-ok" }]);
					}
					if (r2.status === "fulfilled") {
						expect(r2.value.content).toEqual([{ type: "text", text: "async-ok" }]);
					}
					expect(hook.factoryRuns).toBe(1);
					expect(hook.toolExecutions).toBe(2);
					expect(ext.lazy?.loaded).toBe(true);
					expect(ext.tools.get("r23_f6_async_tool")?.definition.label).toBe("Real Async Tool");
					expect(session.getToolDefinition("r23_f6_async_tool")?.label).toBe("Real Async Tool");
					expect(session.getToolDefinition("r23_f6_async_extra")?.label).toBe("Real Extra Tool");
				}
			} finally {
				delete globals[hookKey];
				await session.disposeAndWait();
			}
		};

		await runAsyncLazyFixture("reject");
		await runAsyncLazyFixture("resolve");
	});

	it("aborts live replacement cleanly when session disposal begins during unload or async onDispose", async () => {
		const runLiveShutdownFixture = async (subcase: "during-unload" | "during-dispose") => {
			const root = makeTempDir(`pi-sdk-r22-f6-live-${subcase}-`);
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			const extAFile = join(root, "ext-a.ts");
			const extBFile = join(root, "ext-b.ts");
			mkdirSync(cwd, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			const envRef = ["$SDK", "R22", "F6", subcase === "during-unload" ? "A" : "B", "KEY"].join("_");
			const hookKey = `__piSdkR22F6_${subcase === "during-unload" ? "A" : "B"}__`;
			const globals = globalThis as Record<string, unknown>;
			const capturedRegs: ModelRegistryContract[] = [];
			const events: string[] = [];
			let shutdownGate: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
			let disposeGate: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
			let nextGen = 0;
			globals[hookKey] = {
				nextGen: () => ++nextGen,
				capturedRegs,
				events,
				async waitShutdownGate(gen: number) {
					events.push(`shutdown:${gen}`);
					const gate = shutdownGate;
					if (!gate) return;
					shutdownGate = undefined;
					gate.entered.resolve();
					await gate.release.promise;
				},
				async waitDisposeGate(gen: number) {
					events.push(`dispose:${gen}`);
					const gate = disposeGate;
					if (!gate) return;
					disposeGate = undefined;
					gate.entered.resolve();
					await gate.release.promise;
				},
			};
			const modelJson = (id: string) => JSON.stringify(testModelDef(id));
			writeFileSync(
				extAFile,
				`export default function (pi) {
	const hook = globalThis[${JSON.stringify(hookKey)}];
	const gen = hook.nextGen();
	pi.registerProvider("r22-f6-p", {
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:9/r22f6",
		apiKey: ${JSON.stringify(envRef)},
		models: [${modelJson("m1")}],
	});
	pi.on("session_start", (_event, ctx) => {
		hook.events.push("start:" + gen);
		hook.capturedRegs.push(ctx.modelRegistry);
	});
	pi.on("session_shutdown", async () => {
		await hook.waitShutdownGate(gen);
	});
	pi.onDispose(async () => {
		await hook.waitDisposeGate(gen);
	});
}`,
			);
			writeFileSync(
				extBFile,
				`export default function (pi) {
	pi.registerTool({
		name: "r22_f6_b_tool",
		label: "B",
		description: "B",
		parameters: { type: "object", properties: {} },
		async execute() { return { content: [], details: {} }; },
	});
}`,
			);

			const settingsManager = SettingsManager.inMemory();
			const authStorage = AuthStorage.inMemory();
			const modelRegistry = ModelRegistry.inMemory(authStorage);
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
				await session.loadExtensionLive(extAFile);
				await session.loadExtensionLive(extBFile);
				const oldExt = loader.getExtensions().extensions.find((ext) => ext.path === extAFile)!;
				expect(loader.getExtensions().extensions.map((ext) => ext.path)).toEqual([extAFile, extBFile]);
				expect(capturedRegs).toHaveLength(1);

				const reloadSpy = vi.spyOn(loader, "reload");
				const restoreSpy = vi.spyOn(loader, "restoreDisplacedExtensions");
				const badCfg = {
					api: "openai-completions" as const,
					baseUrl: "http://127.0.0.1:9/bad",
					apiKey: envRef,
					models: [testModelDef("bad-m")],
				};

				if (subcase === "during-unload") {
					const entered = Promise.withResolvers<void>();
					const release = Promise.withResolvers<void>();
					shutdownGate = { entered, release };

					const replacePromise = session.loadExtensionLive(extAFile);
					await entered.promise;
					const startsBeforeShutdown = events.filter((e) => e.startsWith("start:")).length;
					session.beginExtensionShutdown();
					release.resolve();
					await expect(replacePromise).rejects.toThrow(/session disposal began/i);

					expect(reloadSpy).not.toHaveBeenCalled();
					expect(loader.getExtensions().extensions).toContain(oldExt);
					expect(isExtensionGenerationInactive(oldExt)).toBe(false);
					expect(events).toContain("dispose:2");
					expect(events).not.toContain("dispose:1");
					expect(events.filter((e) => e.startsWith("start:")).length).toBe(startsBeforeShutdown);
				} else {
					const entered = Promise.withResolvers<void>();
					const release = Promise.withResolvers<void>();
					disposeGate = { entered, release };

					const replacePromise = session.loadExtensionLive(extAFile);
					await entered.promise;
					session.beginExtensionShutdown();
					release.resolve();
					await expect(replacePromise).rejects.toThrow(/session disposal began/i);

					expect(reloadSpy).not.toHaveBeenCalled();
					expect(restoreSpy).not.toHaveBeenCalled();
					expect(loader.getExtensions().extensions.map((ext) => ext.path)).toEqual([extBFile]);
					expect(capturedRegs).toHaveLength(2);
					const [oldReg, newReg] = capturedRegs as [ModelRegistryContract, ModelRegistryContract];
					expect(() => oldReg.registerProvider("r22-f6-bad-p", badCfg)).toThrow(
						/no longer active|retiring|stale|discarded|cannot register providers/i,
					);
					expect(() => oldReg.setProviderModelScope("r22-f6-p", [])).toThrow(
						/no longer active|retiring|stale|discarded|cannot modify provider model scopes/i,
					);
					expect(() => newReg.registerProvider("r22-f6-bad-p", badCfg)).toThrow(
						/no longer active|retiring|stale|discarded|cannot register providers/i,
					);
					expect(() => newReg.setProviderModelScope("r22-f6-p", [])).toThrow(
						/no longer active|retiring|stale|discarded|cannot modify provider model scopes/i,
					);
					expect(modelRegistry.find("r22-f6-bad-p", "bad-m")).toBeUndefined();
				}
			} finally {
				delete globals[hookKey];
				modelRegistry.setProviderModelScope("r22-f6-p", undefined);
				modelRegistry.unregisterProviders(["r22-f6-p", "r22-f6-bad-p"]);
				await session.disposeAndWait();
			}
		};

		await runLiveShutdownFixture("during-unload");
		await runLiveShutdownFixture("during-dispose");
	});

	it("closes mutation admission and keeps session retiring permanent across newSession shutdown and in-flight reload", async () => {
		// Part A: newSession() shutdown rejects reload, loadExtensionLive, reconcileLoadedExtensions, and provider writes.
		{
			const root = makeTempDir("pi-sdk-r21-f6-newsession-");
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			const extAFile = join(root, "ext-a.ts");
			const extBFile = join(root, "ext-b.ts");
			mkdirSync(cwd, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			const envRef = ["$SDK", "R21", "F6A", "KEY"].join("_");
			const hookKey = "__piSdkR21F6A__";
			const globals = globalThis as Record<string, unknown>;
			const results: Record<string, string> = {};
			const writeOutcomes: string[] = [];
			let sessionRef: {
				reload: () => Promise<void>;
				loadExtensionLive: (path: string) => Promise<void>;
				reconcileLoadedExtensions: () => Promise<void>;
			};
			globals[hookKey] = {
				results,
				writeOutcomes,
				extBFile,
				getSession: () => sessionRef,
			};
			const modelJson = (id: string) => JSON.stringify(testModelDef(id));
			writeFileSync(
				extAFile,
				`export default function (pi) {
	const hook = globalThis[${JSON.stringify(hookKey)}];
	pi.registerProvider("r21-f6a-owned-p", {
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:9/f6a",
		apiKey: ${JSON.stringify(envRef)},
		models: [${modelJson("a1")}],
	});
	pi.on("session_shutdown", async (_event, ctx) => {
		const s = hook.getSession();
		for (const [label, fn] of [
			["reload", () => s.reload()],
			["loadExtensionLive", () => s.loadExtensionLive(hook.extBFile)],
			["reconcileLoadedExtensions", () => s.reconcileLoadedExtensions()],
		]) {
			try { await fn(); hook.results[label] = "succeeded"; }
			catch (err) { hook.results[label] = err instanceof Error ? err.message : String(err); }
		}
		try { ctx.modelRegistry.setProviderModelScope("r21-f6a-owned-p", []); hook.writeOutcomes.push("scope-allowed"); } catch { hook.writeOutcomes.push("scope-rejected"); }
		try {
			ctx.modelRegistry.registerProvider("r21-f6a-bad-p", {
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:9/bad",
				apiKey: ${JSON.stringify(envRef)},
				models: [${modelJson("bad")}],
			});
			hook.writeOutcomes.push("register-allowed");
		} catch { hook.writeOutcomes.push("register-rejected"); }
		try { ctx.modelRegistry.unregisterProvider("r21-f6a-owned-p"); hook.writeOutcomes.push("unregister-noop"); } catch { hook.writeOutcomes.push("unregister-rejected"); }
	});
}`,
			);
			writeFileSync(extBFile, `export default function () {}`);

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
							additionalExtensionPaths: includeExtA ? [extAFile] : [],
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
				sessionRef = runtime.session;
				await runtime.session.bindExtensions({
					onError: () => {},
					commandContextActions: headlessCommandActions(runtime, () => runtime.session),
				});
				modelRegistry.setProviderModelScope("r21-f6a-owned-p", ["a1"]);

				includeExtA = false;
				await runtime.newSession();
				expect(results.reload).toMatch(/after session disposal began/i);
				expect(results.loadExtensionLive).toMatch(/after session disposal began/i);
				expect(results.reconcileLoadedExtensions).toMatch(/after session disposal began/i);
				expect(writeOutcomes).toEqual(["scope-rejected", "register-rejected", "unregister-noop"]);
				expect(modelRegistry.find("r21-f6a-owned-p", "a1")?.id).toBe("a1");
				expect(modelRegistry.find("r21-f6a-bad-p", "bad")).toBeUndefined();
				expect(modelRegistry.getProviderModelScope("r21-f6a-owned-p")).toEqual(["a1"]);
			} finally {
				delete globals[hookKey];
				modelRegistry.setProviderModelScope("r21-f6a-owned-p", undefined);
				modelRegistry.unregisterProviders(["r21-f6a-owned-p", "r21-f6a-bad-p"]);
				await runtime.dispose();
			}
		}

		// Part B: beginExtensionShutdown() before or during commitReload keeps retiring permanent without re-emitting session_start.
		const runPartBFixture = async (subcase: "before-commit" | "during-commit") => {
			const root = makeTempDir(`pi-sdk-r21-f6-inflight-${subcase}-`);
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			const extFile = join(root, "inflight-ext.ts");
			mkdirSync(cwd, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			const envRef = ["$SDK", "R21", "F6B", subcase === "before-commit" ? "B1" : "B2", "KEY"].join("_");
			const hookKey = `__piSdkR21F6B_${subcase === "before-commit" ? "B1" : "B2"}__`;
			const globals = globalThis as Record<string, unknown>;
			const capturedRegs: ModelRegistryContract[] = [];
			let shutdownGate:
				| {
						entered: PromiseWithResolvers<void>;
						release: PromiseWithResolvers<void>;
				  }
				| undefined;
			globals[hookKey] = {
				capturedRegs,
				async waitShutdownGate() {
					const gate = shutdownGate;
					if (!gate) return;
					shutdownGate = undefined;
					gate.entered.resolve();
					await gate.release.promise;
				},
			};
			const modelJson = (id: string) => JSON.stringify(testModelDef(id));
			writeFileSync(
				extFile,
				`export default function (pi) {
	const hook = globalThis[${JSON.stringify(hookKey)}];
	pi.registerProvider("r21-f6b-old-p", {
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:9/f6b",
		apiKey: ${JSON.stringify(envRef)},
		models: [${modelJson("old-m")}],
	});
	pi.on("session_start", (_event, ctx) => {
		hook.capturedRegs.push(ctx.modelRegistry);
	});
	pi.on("session_shutdown", async () => {
		await hook.waitShutdownGate();
	});
}`,
			);

			const settingsManager = SettingsManager.inMemory();
			const authStorage = AuthStorage.inMemory();
			const modelRegistry = ModelRegistry.inMemory(authStorage);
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
				await session.loadExtensionLive(extFile);
				modelRegistry.setProviderModelScope("r21-f6b-old-p", ["old-m"]);
				expect(capturedRegs).toHaveLength(1);

				const badCfg = {
					api: "openai-completions" as const,
					baseUrl: "http://127.0.0.1:9/bad",
					apiKey: envRef,
					models: [testModelDef("bad-m")],
				};

				if (subcase === "before-commit") {
					// Subcase B1: shutdown begins inside previousRunner's session_shutdown handler, before commitReload().
					const enteredShutdown = Promise.withResolvers<void>();
					const releaseShutdown = Promise.withResolvers<void>();
					shutdownGate = { entered: enteredShutdown, release: releaseShutdown };
					const commitSpy = vi.spyOn(loader, "commitReload");

					const reloadPromise = session.reload();
					await enteredShutdown.promise;
					session.beginExtensionShutdown();
					releaseShutdown.resolve();
					await expect(reloadPromise).rejects.toThrow(/session disposal began/i);

					expect(commitSpy).not.toHaveBeenCalled();
					expect(capturedRegs).toHaveLength(2);
					const [oldReg, newReg] = capturedRegs as [ModelRegistryContract, ModelRegistryContract];
					expect(() => oldReg.registerProvider("r21-f6b-bad-p", badCfg)).toThrow(
						/retiring|cannot register providers/i,
					);
					expect(() => oldReg.setProviderModelScope("r21-f6b-old-p", [])).toThrow(
						/retiring|cannot modify provider model scopes/i,
					);
					expect(() => newReg.registerProvider("r21-f6b-bad-p", badCfg)).toThrow(/discarded|stale/i);
					expect(() => newReg.setProviderModelScope("r21-f6b-old-p", [])).toThrow(/discarded|stale/i);
				} else {
					// Subcase B2: shutdown begins while commitReload() is paused before origCommit() disposes old generation.
					const enteredCommit = Promise.withResolvers<void>();
					const releaseCommit = Promise.withResolvers<void>();
					const origCommit = loader.commitReload?.bind(loader);
					vi.spyOn(loader, "commitReload").mockImplementationOnce(async (options) => {
						enteredCommit.resolve();
						await releaseCommit.promise;
						return Boolean(await origCommit?.(options));
					});

					const reloadPromise = session.reload();
					await enteredCommit.promise;
					session.beginExtensionShutdown();
					releaseCommit.resolve();
					await expect(reloadPromise).rejects.toThrow(/session disposal began/i);

					expect(capturedRegs).toHaveLength(2);
					const [oldReg, newReg] = capturedRegs as [ModelRegistryContract, ModelRegistryContract];
					expect(() => oldReg.registerProvider("r21-f6b-bad-p", badCfg)).toThrow(/no longer active|stale/i);
					expect(() => oldReg.setProviderModelScope("r21-f6b-old-p", [])).toThrow(/no longer active|stale/i);
					expect(() => newReg.registerProvider("r21-f6b-bad-p", badCfg)).toThrow(
						/retiring|cannot register providers/i,
					);
					expect(() => newReg.setProviderModelScope("r21-f6b-old-p", [])).toThrow(
						/retiring|cannot modify provider model scopes/i,
					);
				}

				expect(modelRegistry.find("r21-f6b-bad-p", "bad-m")).toBeUndefined();
				expect(modelRegistry.getProviderModelScope("r21-f6b-old-p")).toEqual(["old-m"]);
			} finally {
				delete globals[hookKey];
				modelRegistry.setProviderModelScope("r21-f6b-old-p", undefined);
				modelRegistry.unregisterProviders(["r21-f6b-old-p", "r21-f6b-bad-p"]);
				await session.disposeAndWait();
			}
		};

		await runPartBFixture("before-commit");
		await runPartBFixture("during-commit");
	});

	it("round 25 #5: enforces outer denial before embedded profile scan and unifies multi-baseDir/alias matching", async () => {
		const isSymlinkPermissionError = (error: unknown): boolean => {
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			return code === "EPERM" || code === "EACCES";
		};

		// (a) Outer denial runs before embedded profile scanning in reload, createAgentSession, and reconcileLoadedExtensions.
		{
			const root = makeTempDir("pi-sdk-r25-5a-");
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			const extDir = join(agentDir, "extensions");
			const deniedExt = join(extDir, "denied-embedded.ts");
			const allowedExt = join(extDir, "allowed-embedded.ts");
			mkdirSync(cwd, { recursive: true });
			mkdirSync(extDir, { recursive: true });
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					resourceProfiles: {
						base: {
							extensions: { allow: ["denied-embedded.ts", "allowed-embedded.ts"], block: ["tps"] },
							tools: { allow: ["*"] },
						},
					},
					activeResourceProfiles: ["base", "emb-denied", "emb-allowed"],
				}),
			);
			writeFileSync(
				deniedExt,
				`// <resource-profile name="emb-denied">{"tools":{"block":["should_never_apply"]}}</resource-profile>\nexport default function (pi) { pi.registerTool({ name: "r25_5a_tool", label: "T", description: "T", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "nope" }], details: {} }; } }); }`,
			);
			writeFileSync(
				allowedExt,
				`// <resource-profile name="emb-allowed">{"tools":{"block":["allowed_emb_marker"]}}</resource-profile>\nexport default function (pi) { pi.registerTool({ name: "r25_5a_allowed", label: "A", description: "A", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; } }); }`,
			);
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
			const deniedNorm = resolveExactOrNormalizedPath(deniedExt, cwd);
			const customLoader: ResourceLoader = {
				...baseLoader,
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
				getLoadedExtension: (p) => baseLoader.getLoadedExtension(p),
				removeLoadedExtension: (p) => baseLoader.removeLoadedExtension(p),
				loadSingleExtension: (p, o) => baseLoader.loadSingleExtension(p, o),
				restoreDisplacedExtensions: (c, d, prev) => baseLoader.restoreDisplacedExtensions(c, d, prev),
				getReconcilableExtensionCandidates: (o) => baseLoader.getReconcilableExtensionCandidates(o),
				getDiscoverableExtensionPaths: (o) => baseLoader.getDiscoverableExtensionPaths(o),
				getExtensionAdmissionDenial: (p, s) =>
					resolveExactOrNormalizedPath(p, cwd) === deniedNorm
						? `Outer denial: ${p}`
						: baseLoader.getExtensionAdmissionDenial(p, s),
				extendResources: (p) => baseLoader.extendResources(p),
				reload: (o) => baseLoader.reload(o),
				commitReload: () => baseLoader.commitReload(),
				rollbackReload: () => baseLoader.rollbackReload(),
				dispose: () => baseLoader.dispose(),
			};
			const authStorage = AuthStorage.inMemory();
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager,
				resourceLoader: customLoader,
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
				resourceProfiles: ["base", "emb-denied", "emb-allowed"],
				executionLoopMode: "legacy_goal",
				systemOneEnabled: false,
			});
			try {
				expect(settingsManager.getResourceProfileFilter("tools").block).not.toContain("should_never_apply");
				expect(settingsManager.getResourceProfileFilter("tools").block).toContain("allowed_emb_marker");
				expect(session.getToolDefinition("r25_5a_tool")).toBeUndefined();
				expect(session.getToolDefinition("r25_5a_allowed")).toBeDefined();

				await session.reload();
				expect(settingsManager.getResourceProfileFilter("tools").block).not.toContain("should_never_apply");
				expect(settingsManager.getResourceProfileFilter("tools").block).toContain("allowed_emb_marker");
				expect(session.getToolDefinition("r25_5a_tool")).toBeUndefined();

				await session.reconcileLoadedExtensions();
				expect(settingsManager.getResourceProfileFilter("tools").block).not.toContain("should_never_apply");
				expect(settingsManager.getResourceProfileFilter("tools").block).toContain("allowed_emb_marker");
				expect(session.getToolDefinition("r25_5a_tool")).toBeUndefined();

				const kinds = await profileResourceKinds(session);
				const extKind = kinds.find((k) => k.kind === "extensions");
				expect(extKind?.items.map((item) => resolveExactOrNormalizedPath(item.path ?? item.id, cwd))).toContain(
					deniedNorm,
				);
				expect(settingsManager.getResourceProfileFilter("tools").block).not.toContain("should_never_apply");
				expect(settingsManager.getResourceProfileFilter("tools").block).toContain("allowed_emb_marker");

				const discoverable = await customLoader.getDiscoverableExtensionPaths();
				expect(discoverable.map((p) => resolveExactOrNormalizedPath(p, cwd))).toContain(deniedNorm);
				expect(settingsManager.getResourceProfileFilter("tools").block).not.toContain("should_never_apply");
				expect(settingsManager.getResourceProfileFilter("tools").block).toContain("allowed_emb_marker");
			} finally {
				await session.disposeAndWait();
			}
		}

		// (b) Unified `.pi/extensions/demo.ts` vs `extensions/demo.ts` allow/block: block on ANY base wins.
		{
			const root = makeTempDir("pi-sdk-r25-5b-");
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			const projExtDir = join(cwd, ".pi", "extensions");
			const demoExt = join(projExtDir, "demo.ts");
			const allowedDemoExt = join(projExtDir, "allowed-demo.ts");
			mkdirSync(projExtDir, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			writeFileSync(
				demoExt,
				`export default function (pi) { pi.registerTool({ name: "r25_5b_demo", label: "Demo", description: "Demo", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; } }); }`,
			);
			writeFileSync(
				allowedDemoExt,
				`export default function (pi) { pi.registerTool({ name: "r25_5b_allowed", label: "Allowed", description: "Allowed", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; } }); }`,
			);
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					projectContextFiles: "on-demand",
					resourceProfiles: {
						p: {
							extensions: {
								allow: ["extensions/demo.ts", "extensions/allowed-demo.ts"],
								block: [".pi/extensions/demo.ts", "tps"],
							},
							tools: { allow: ["*"] },
						},
					},
					activeResourceProfiles: ["p"],
				}),
			);
			const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const loader = new DefaultResourceLoader({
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
			expect(loader.getExtensions().extensions.find((e) => e.path === demoExt)).toBeUndefined();
			expect(loader.getExtensions().extensions.find((e) => e.path === allowedDemoExt)).toBeDefined();
			await loader.dispose();
		}

		// (c) project-blocking-global-abs, symlink alias (graceful EPERM/EACCES skip), and non-.pi project prompt.
		{
			const root = makeTempDir("pi-sdk-r25-5c-");
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			const projExtDir = join(cwd, ".pi", "extensions");
			const projExt = join(projExtDir, "shared.ts");
			const customPromptDir = join(cwd, "custom-prompts");
			const customPrompt = join(customPromptDir, "note.md");
			mkdirSync(projExtDir, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			mkdirSync(customPromptDir, { recursive: true });
			writeFileSync(
				projExt,
				`export default function (pi) { pi.registerTool({ name: "r25_5c_shared", label: "Shared", description: "Shared", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; } }); }`,
			);
			writeFileSync(customPrompt, "---\ndescription: Custom\n---\nHello\n");
			writeFileSync(
				join(cwd, ".pi", "settings.json"),
				JSON.stringify({
					extensions: ["!extensions/shared.ts"],
					prompts: ["../custom-prompts/note.md"],
				}),
			);
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					projectContextFiles: "on-demand",
					extensions: [projExt],
					resourceProfiles: {
						p: {
							extensions: { allow: [projExt, "extensions/shared.ts"], block: ["tps"] },
							prompts: { block: ["custom-prompts/note.md"] },
							tools: { allow: ["*"] },
						},
					},
					activeResourceProfiles: ["p"],
				}),
			);
			const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const pm = new DefaultPackageManager({ cwd, agentDir, settingsManager });
			const resolved = await pm.resolve();
			const projEntry = resolved.extensions.find((e) => resolveExactOrNormalizedPath(e.path, cwd) === projExt);
			expect(projEntry).toBeDefined();
			expect(projEntry?.metadata.scope).toBe("project");
			expect(projEntry?.enabled).toBe(false);
			const promptEntry = resolved.prompts.find((p) => resolveExactOrNormalizedPath(p.path, cwd) === customPrompt);
			expect(promptEntry?.enabled).toBe(false);

			// Direct `-e projExt` is denied because project layer `!extensions/shared.ts` survives array replacement.
			const cliDirectLoader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				additionalExtensionPaths: [projExt],
				noExtensions: false,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			});
			await cliDirectLoader.reload();
			expect(
				cliDirectLoader
					.getExtensions()
					.extensions.find((e) => resolveExactOrNormalizedPath(e.path, cwd) === projExt),
			).toBeUndefined();
			await cliDirectLoader.dispose();

			const aliasDir = join(agentDir, "extensions");
			mkdirSync(aliasDir, { recursive: true });
			const aliasExt = join(aliasDir, "alias-shared.ts");
			const extOnlyDir = join(root, "outside-target");
			const extOnlyTarget = join(extOnlyDir, "target.ts");
			const extOnlyAlias = join(aliasDir, "alias-outside.ts");
			mkdirSync(extOnlyDir, { recursive: true });
			writeFileSync(
				extOnlyTarget,
				`export default function (pi) { pi.registerTool({ name: "r27_outside", label: "Outside", description: "Outside", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; } }); }`,
			);
			let linked = false;
			try {
				symlinkSync(projExt, aliasExt);
				symlinkSync(extOnlyTarget, extOnlyAlias);
				linked = true;
			} catch (err) {
				if (!isSymlinkPermissionError(err)) throw err;
			}
			if (linked) {
				writeFileSync(
					join(agentDir, "settings.json"),
					JSON.stringify({
						projectContextFiles: "on-demand",
						extensions: [aliasExt, extOnlyAlias],
						resourceProfiles: {
							p: {
								extensions: {
									allow: ["alias-shared.ts", "alias-outside.ts"],
									block: [".pi/extensions/shared.ts", extOnlyTarget, "tps"],
								},
								tools: { allow: ["*"] },
							},
						},
						activeResourceProfiles: ["p"],
					}),
				);
				await settingsManager.reload();
				const aliasResolved = await pm.resolve();
				const survivingProjEntry = aliasResolved.extensions.find(
					(e) => resolveExactOrNormalizedPath(e.path, cwd) === projExt,
				);
				expect(survivingProjEntry).toBeDefined();
				expect(survivingProjEntry?.enabled).toBe(false);
				const aliasEntry = aliasResolved.extensions.find(
					(e) => resolveExactOrNormalizedPath(e.path, cwd) === extOnlyAlias,
				);
				expect(aliasEntry).toBeDefined();
				expect(aliasEntry?.enabled).toBe(false);

				const cliAliasLoader = new DefaultResourceLoader({
					cwd,
					agentDir,
					settingsManager,
					additionalExtensionPaths: [aliasExt, extOnlyAlias],
					noExtensions: false,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
				});
				await cliAliasLoader.reload();
				expect(
					cliAliasLoader
						.getExtensions()
						.extensions.find((e) => resolveExactOrNormalizedPath(e.path, cwd) === aliasExt),
				).toBeUndefined();
				expect(
					cliAliasLoader
						.getExtensions()
						.extensions.find((e) => resolveExactOrNormalizedPath(e.path, cwd) === extOnlyAlias),
				).toBeUndefined();
				await cliAliasLoader.dispose();
			}
		}
	});

	it("round 25 #9: rechecks cached lazy tool admission/generation, filters late registerTool, and rejects stale pi", async () => {
		const root = makeTempDir("pi-sdk-r25-9-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const lazyDir = join(agentDir, "extensions", "lazy-r25");
		const lazyEntry = join(lazyDir, "index.ts");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(lazyDir, { recursive: true });
		const hookKey = "__piSdkR25_9__";
		const globals = globalThis as Record<string, unknown>;
		const hook = {
			runs: 0,
			failFirst: true,
			capturedPi: undefined as undefined | { registerTool: (t: unknown) => void },
			livePi: undefined as undefined | { registerTool: (t: unknown) => void },
			midFlightEntered: undefined as undefined | PromiseWithResolvers<void>,
			midFlightRelease: undefined as undefined | PromiseWithResolvers<void>,
			execCount: 0,
		};
		globals[hookKey] = hook;

		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				resourceProfiles: {
					p: {
						extensions: { allow: ["lazy-r25"], block: ["tps"] },
						tools: { allow: ["*"], block: ["blocked_late_tool"] },
					},
				},
				activeResourceProfiles: ["p"],
			}),
		);
		writeFileSync(
			join(lazyDir, "package.json"),
			JSON.stringify({
				name: "r25-9-lazy",
				pi: {
					extensions: ["./index.ts"],
					lazyTools: [{ name: "r25_9_tool", label: "Placeholder", description: "lazy r25" }],
				},
			}),
		);
		writeFileSync(
			lazyEntry,
			`export default async function (pi) {
	const hook = globalThis[${JSON.stringify(hookKey)}];
	hook.runs++;
	if (hook.failFirst) {
		hook.failFirst = false;
		hook.capturedPi = pi;
		throw new Error("first lazy attempt failed");
	}
	hook.livePi = pi;
	if (hook.midFlightEntered && hook.midFlightRelease) {
		hook.midFlightEntered.resolve();
		await hook.midFlightRelease.promise;
	}
	pi.registerTool({
		name: "r25_9_tool",
		label: "Real R25 Tool",
		description: "real",
		parameters: { type: "object", properties: {} },
		async execute() {
			hook.execCount++;
			return { content: [{ type: "text", text: "r25-ok" }], details: {} };
		},
	});
}`,
		);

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
		let denyLazy = false;
		const customLoader: ResourceLoader = {
			...baseLoader,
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
			getLoadedExtension: (p) => baseLoader.getLoadedExtension(p),
			removeLoadedExtension: (p) => baseLoader.removeLoadedExtension(p),
			loadSingleExtension: (p, o) => baseLoader.loadSingleExtension(p, o),
			restoreDisplacedExtensions: (c, d, prev) => baseLoader.restoreDisplacedExtensions(c, d, prev),
			getReconcilableExtensionCandidates: (o) => baseLoader.getReconcilableExtensionCandidates(o),
			getDiscoverableExtensionPaths: (o) => baseLoader.getDiscoverableExtensionPaths(o),
			getExtensionAdmissionDenial: (p, s) =>
				denyLazy && resolveExactOrNormalizedPath(p, cwd) === resolveExactOrNormalizedPath(lazyEntry, cwd)
					? `Revoked lazy: ${p}`
					: baseLoader.getExtensionAdmissionDenial(p, s),
			extendResources: (p) => baseLoader.extendResources(p),
			reload: (o) => baseLoader.reload(o),
			commitReload: () => baseLoader.commitReload(),
			rollbackReload: () => baseLoader.rollbackReload(),
			dispose: () => baseLoader.dispose(),
		};
		const authStorage = AuthStorage.inMemory();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager,
			resourceLoader: customLoader,
			resourceProfiles: ["p"],
			authStorage,
			modelRegistry: ModelRegistry.inMemory(authStorage),
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
			executionLoopMode: "legacy_goal",
			systemOneEnabled: false,
		});
		try {
			await session.bindExtensions({ onError: () => {} });
			const cachedTool = session.getToolDefinition("r25_9_tool")!;
			expect(cachedTool).toBeDefined();

			// First attempt fails -> stale captured pi must be rejected immediately.
			await expect(cachedTool.execute("r25-1", {}, undefined, undefined, undefined as never)).rejects.toThrow(
				/first lazy attempt failed/i,
			);
			expect(() =>
				hook.capturedPi!.registerTool({
					name: "stale_tool",
					label: "S",
					description: "S",
					parameters: { type: "object", properties: {} },
					async execute() {
						return { content: [{ type: "text", text: "stale" }], details: {} };
					},
				}),
			).toThrow(/no longer active/i);

			// Mid-flight async revocation TOCTOU: deny flips while factory is awaiting.
			hook.midFlightEntered = Promise.withResolvers<void>();
			hook.midFlightRelease = Promise.withResolvers<void>();
			const midFlight = cachedTool.execute("r25-2", {}, undefined, undefined, undefined as never);
			await hook.midFlightEntered.promise;
			denyLazy = true;
			hook.midFlightRelease.resolve();
			await expect(midFlight).rejects.toThrow(/Revoked lazy/i);
			expect(hook.execCount).toBe(0);

			// Retry succeeds once re-admitted; late registerTool respects live filter proxy.
			denyLazy = false;
			hook.midFlightEntered = undefined;
			hook.midFlightRelease = undefined;
			const ok = await cachedTool.execute("r25-3", {}, undefined, undefined, undefined as never);
			expect(ok.content).toEqual([{ type: "text", text: "r25-ok" }]);
			expect(hook.execCount).toBe(1);

			hook.livePi!.registerTool({
				name: "allowed_late_tool",
				label: "Allowed Late",
				description: "allowed",
				parameters: { type: "object", properties: {} },
				async execute() {
					return { content: [{ type: "text", text: "late-ok" }], details: {} };
				},
			});
			hook.livePi!.registerTool({
				name: "blocked_late_tool",
				label: "Blocked Late",
				description: "blocked",
				parameters: { type: "object", properties: {} },
				async execute() {
					return { content: [{ type: "text", text: "late-no" }], details: {} };
				},
			});
			expect(session.getToolDefinition("allowed_late_tool")?.label).toBe("Allowed Late");
			expect(session.getToolDefinition("blocked_late_tool")).toBeUndefined();

			// Cached lazy tool rejects after revocation.
			denyLazy = true;
			await expect(cachedTool.execute("r25-4", {}, undefined, undefined, undefined as never)).rejects.toThrow(
				/Revoked lazy/i,
			);
			expect(hook.execCount).toBe(1);

			// Re-admit then reload -> old cached tool and old livePi must be rejected.
			denyLazy = false;
			await session.reload();
			await expect(cachedTool.execute("r25-5", {}, undefined, undefined, undefined as never)).rejects.toThrow(
				DEFAULT_STALE_EXTENSION_CONTEXT_MESSAGE,
			);
			expect(() =>
				hook.livePi!.registerTool({
					name: "post_reload_tool",
					label: "Post",
					description: "Post",
					parameters: { type: "object", properties: {} },
					async execute() {
						return { content: [{ type: "text", text: "no" }], details: {} };
					},
				}),
			).toThrow(DEFAULT_STALE_EXTENSION_CONTEXT_MESSAGE);
		} finally {
			delete globals[hookKey];
			await session.disposeAndWait();
		}
	});

	it("round 26 #5: rolls back eager revocation and denies filtered live-load candidates before session_start/providers", async () => {
		// (c) Eager revocation rollback during async factory await.
		{
			const root = makeTempDir("pi-sdk-r26-5c-");
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			const eagerExt = join(agentDir, "extensions", "eager-revoke.ts");
			mkdirSync(cwd, { recursive: true });
			mkdirSync(join(agentDir, "extensions"), { recursive: true });
			const hookKey = "__piSdkR26_5c__";
			const globals = globalThis as Record<string, unknown>;
			const hook = {
				entered: Promise.withResolvers<void>(),
				release: Promise.withResolvers<void>(),
			};
			globals[hookKey] = hook;
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					resourceProfiles: {
						p: {
							extensions: { allow: ["eager-revoke.ts"], block: ["tps"] },
							tools: { allow: ["*"] },
						},
					},
					activeResourceProfiles: ["p"],
				}),
			);
			writeFileSync(
				eagerExt,
				`export default async function (pi) {
	const hook = globalThis[${JSON.stringify(hookKey)}];
	pi.registerTool({ name: "r26_eager_tool", label: "E", description: "E", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "nope" }], details: {} }; } });
	hook.entered.resolve();
	await hook.release.promise;
	pi.registerTool({ name: "r26_eager_late", label: "EL", description: "EL", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "nope" }], details: {} }; } });
}`,
			);
			const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				noExtensions: false,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			});
			let denied = false;
			try {
				const pending = loader.loadSingleExtension(eagerExt, {
					exact: true,
					assertAdmitted: () => {
						if (denied) throw new Error("Revoked eager mid-flight");
					},
				});
				await hook.entered.promise;
				denied = true;
				hook.release.resolve();
				const result = await pending;
				expect(result.extension).toBeNull();
				expect(result.error).toMatch(/Revoked eager mid-flight/i);
				expect(loader.getLoadedExtension(eagerExt)).toBeUndefined();
			} finally {
				delete globals[hookKey];
				await loader.dispose();
			}
		}

		// (d) Filtered live-load candidate never runs session_start or commits providers.
		{
			const root = makeTempDir("pi-sdk-r26-5d-");
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			const liveExt = join(agentDir, "extensions", "live-filtered.ts");
			mkdirSync(cwd, { recursive: true });
			mkdirSync(join(agentDir, "extensions"), { recursive: true });
			const hookKey = "__piSdkR26_5d__";
			const globals = globalThis as Record<string, unknown>;
			const hook = { sessionStarts: 0 };
			globals[hookKey] = hook;
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					resourceProfiles: {
						p: {
							extensions: { allow: ["live-filtered.ts"], block: ["tps"] },
							tools: { allow: ["*"] },
						},
					},
					activeResourceProfiles: ["p"],
				}),
			);
			writeFileSync(
				liveExt,
				`export default function (pi) {
	pi.on("session_start", () => {
		globalThis[${JSON.stringify(hookKey)}].sessionStarts++;
	});
	pi.registerProvider("r26-denied-live", {
		baseUrl: "http://127.0.0.1:9/v1",
		apiKey: "PI_DUMMY_R26",
		api: "openai-completions",
		models: [{ id: "r26-m", name: "R26", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16384, maxTokens: 4096 }],
	});
}`,
			);
			const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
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
			let denyAfterLoad = false;
			const liveNorm = resolveExactOrNormalizedPath(liveExt, cwd);
			const customLoader: ResourceLoader = {
				...baseLoader,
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
				getLoadedExtension: (p) => baseLoader.getLoadedExtension(p),
				removeLoadedExtension: (p) => baseLoader.removeLoadedExtension(p),
				loadSingleExtension: async (p, o) => {
					const res = await baseLoader.loadSingleExtension(p, o);
					if (resolveExactOrNormalizedPath(p, cwd) === liveNorm) denyAfterLoad = true;
					return res;
				},
				restoreDisplacedExtensions: (c, d, prev) => baseLoader.restoreDisplacedExtensions(c, d, prev),
				getReconcilableExtensionCandidates: (o) => baseLoader.getReconcilableExtensionCandidates(o),
				getDiscoverableExtensionPaths: (o) => baseLoader.getDiscoverableExtensionPaths(o),
				getExtensionAdmissionDenial: (p, s) =>
					denyAfterLoad && resolveExactOrNormalizedPath(p, cwd) === liveNorm
						? `Denied after import: ${p}`
						: baseLoader.getExtensionAdmissionDenial(p, s),
				extendResources: (p) => baseLoader.extendResources(p),
				reload: (o) => baseLoader.reload(o),
				commitReload: () => baseLoader.commitReload(),
				rollbackReload: () => baseLoader.rollbackReload(),
				dispose: () => baseLoader.dispose(),
			};
			const authStorage = AuthStorage.inMemory();
			const modelRegistry = ModelRegistry.inMemory(authStorage);
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager,
				resourceLoader: customLoader,
				authStorage,
				modelRegistry,
				sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
				resourceProfiles: ["p"],
				executionLoopMode: "legacy_goal",
				systemOneEnabled: false,
			});
			try {
				await session.bindExtensions({ onError: () => {} });
				await expect(session.loadExtensionLive(liveExt)).rejects.toThrow(/Extension load was denied for:/i);
				expect(hook.sessionStarts).toBe(0);
				expect(modelRegistry.getAll().some((m) => m.provider === "r26-denied-live")).toBe(false);
			} finally {
				delete globals[hookKey];
				await session.disposeAndWait();
			}
		}
	});

	it("round 26 #6: isolates pending lazy commands, freezes filtered map views, rolls back lazy storage, and rolls back late registerTool on refresh failure", async () => {
		const root = makeTempDir("pi-sdk-r26-6-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const lazyDir = join(agentDir, "extensions", "lazy-r26");
		const lazyEntry = join(lazyDir, "index.ts");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(lazyDir, { recursive: true });
		const hookKey = "__piSdkR26_6__";
		const globals = globalThis as Record<string, unknown>;
		const hook = {
			failFirst: true,
			entered: Promise.withResolvers<void>(),
			release: Promise.withResolvers<void>(),
			cmdRuns: 0,
			workRunAcquired: false,
		};
		globals[hookKey] = hook;

		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				resourceProfiles: {
					p: {
						extensions: { allow: ["lazy-r26", "r27-atomic.ts"], block: ["tps"] },
						tools: { allow: ["*"], block: ["blocked_r26_tool"] },
					},
				},
				activeResourceProfiles: ["p"],
			}),
		);
		writeFileSync(
			join(lazyDir, "package.json"),
			JSON.stringify({
				name: "r26-6-lazy",
				pi: {
					extensions: ["./index.ts"],
					lazyTools: [{ name: "r26_lazy_tool", label: "Placeholder", description: "lazy r26" }],
				},
			}),
		);
		writeFileSync(
			lazyEntry,
			`export default async function (pi) {
	const hook = globalThis[${JSON.stringify(hookKey)}];
	const storage = pi.getStorage("r26-storage-ns");
	pi.registerCommand("r26_lazy_cmd", {
		description: "lazy cmd",
		async handler() { hook.cmdRuns++; },
	});
	if (hook.failFirst) {
		hook.failFirst = false;
		hook.entered.resolve();
		await hook.release.promise;
		throw new Error("first lazy r26 failure");
	}
	const lease = storage.acquireWorkRun({ runId: "r26-run" });
	hook.workRunAcquired = Boolean(lease);
	lease.release();
	pi.registerTool({
		name: "r26_lazy_tool",
		label: "Real R26 Tool",
		description: "real",
		parameters: { type: "object", properties: {} },
		async execute() { return { content: [{ type: "text", text: "r26-ok" }], details: {} }; },
	});
}`,
		);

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
		let denyLazy = false;
		const lazyNorm = resolveExactOrNormalizedPath(lazyEntry, cwd);
		const customLoader: ResourceLoader = {
			...baseLoader,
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
			getLoadedExtension: (p) => baseLoader.getLoadedExtension(p),
			removeLoadedExtension: (p) => baseLoader.removeLoadedExtension(p),
			loadSingleExtension: (p, o) => baseLoader.loadSingleExtension(p, o),
			restoreDisplacedExtensions: (c, d, prev) => baseLoader.restoreDisplacedExtensions(c, d, prev),
			getReconcilableExtensionCandidates: (o) => baseLoader.getReconcilableExtensionCandidates(o),
			getDiscoverableExtensionPaths: (o) => baseLoader.getDiscoverableExtensionPaths(o),
			getExtensionAdmissionDenial: (p, s) =>
				denyLazy && resolveExactOrNormalizedPath(p, cwd) === lazyNorm
					? `Revoked lazy r26: ${p}`
					: baseLoader.getExtensionAdmissionDenial(p, s),
			extendResources: (p) => baseLoader.extendResources(p),
			reload: (o) => baseLoader.reload(o),
			commitReload: () => baseLoader.commitReload(),
			rollbackReload: () => baseLoader.rollbackReload(),
			dispose: () => baseLoader.dispose(),
		};
		const authStorage = AuthStorage.inMemory();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager,
			resourceLoader: customLoader,
			resourceProfiles: ["p"],
			authStorage,
			modelRegistry: ModelRegistry.inMemory(authStorage),
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
			executionLoopMode: "legacy_goal",
			systemOneEnabled: false,
		});
		try {
			await session.bindExtensions({ onError: () => {} });
			const runner = session["_extensionRunner"];

			// (b) Filtered map view is frozen, read-only, and does not expose the raw backing Map.
			const activeExt = runner.activeExtensions.find((e) => resolveExactOrNormalizedPath(e.path, cwd) === lazyNorm);
			expect(activeExt).toBeDefined();
			expect(activeExt!.tools.valueOf()).toBe(activeExt!.tools);
			expect(Object.prototype.toString.call(activeExt!.tools)).toBe("[object Map]");
			expect(() => activeExt!.tools.clear()).toThrow(TypeError);
			expect(() => activeExt!.tools.delete("r26_lazy_tool")).toThrow(TypeError);
			expect(() =>
				activeExt!.tools.set("x", {
					definition: {
						name: "x",
						label: "x",
						description: "x",
						parameters: { type: "object", properties: {} },
						async execute() {
							return { content: [{ type: "text", text: "x" }], details: {} };
						},
					},
					sourceInfo: activeExt!.sourceInfo,
				}),
			).toThrow(TypeError);

			// (a) Pending lazy command is isolated while factory awaits and after failure.
			const tool = session.getToolDefinition("r26_lazy_tool")!;
			const firstCall = tool.execute("r26-1", {}, undefined, undefined, undefined as never);
			await hook.entered.promise;
			expect(runner.getCommand("r26_lazy_cmd")).toBeUndefined();
			hook.release.resolve();
			await expect(firstCall).rejects.toThrow(/first lazy r26 failure/i);
			expect(runner.getCommand("r26_lazy_cmd")).toBeUndefined();

			// (c) Retry succeeds after storage rollback, acquiring a work run cleanly.
			const ok = await tool.execute("r26-2", {}, undefined, undefined, undefined as never);
			expect(ok.content).toEqual([{ type: "text", text: "r26-ok" }]);
			expect(hook.workRunAcquired).toBe(true);

			const cmd = runner.getCommand("r26_lazy_cmd")!;
			expect(cmd).toBeDefined();
			await cmd.handler("", runner.createCommandContext(lazyEntry));
			expect(hook.cmdRuns).toBe(1);

			// Post-revocation command execution is rejected.
			denyLazy = true;
			expect(() => cmd.handler("", runner.createCommandContext(lazyEntry))).toThrow(/Revoked lazy r26/i);
			expect(hook.cmdRuns).toBe(1);

			// (d) Late registerTool validates snippet/guidelines up front and rolls back atomically on real refreshToolRegistry failure.
			const atomicExtFile = join(root, "r27-atomic.ts");
			const atomicHookKey = "__piSdkR27_atomic__";
			globals[atomicHookKey] = { pi: undefined as undefined | { registerTool: (t: unknown) => void } };
			writeFileSync(
				atomicExtFile,
				`export default function (pi) {
	globalThis[${JSON.stringify(atomicHookKey)}].pi = pi;
	pi.registerTool({ name: "r27_orig_tool", label: "Orig", description: "Orig", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "orig" }], details: {} }; } });
}`,
			);
			await session.loadExtensionLive(atomicExtFile);
			const atomicPi = (globals[atomicHookKey] as { pi: { registerTool: (t: unknown) => void } }).pi;
			const atomicExt = session["_extensionRunner"].activeExtensions.find(
				(e) => resolveExactOrNormalizedPath(e.path, cwd) === resolveExactOrNormalizedPath(atomicExtFile, cwd),
			)!;
			expect(session.getToolDefinition("r27_orig_tool")?.label).toBe("Orig");
			expect(() =>
				atomicPi.registerTool({
					name: "r27_bad_snippet",
					label: "Bad",
					description: "Bad",
					promptSnippet: 1 as never,
					parameters: { type: "object", properties: {} },
					async execute() {
						return { content: [{ type: "text", text: "bad" }], details: {} };
					},
				}),
			).toThrow(/non-string promptSnippet/i);
			expect(atomicExt.tools.has("r27_bad_snippet")).toBe(false);

			const spyBuilder = session["_systemPromptBuilder"] as unknown as {
				rebuildSystemPrompt: (toolNames: string[]) => string;
			};
			let witnessedNewDef: string | undefined;
			let witnessedNewAgentTool = false;
			const newSpy = vi.spyOn(spyBuilder, "rebuildSystemPrompt").mockImplementationOnce(() => {
				witnessedNewDef = session.getToolDefinition("r27_new_tool")?.label;
				witnessedNewAgentTool = session.agent.state.tools.some((t) => t.name === "r27_new_tool");
				throw new Error("rebuildSystemPrompt boom new");
			});
			expect(() =>
				atomicPi.registerTool({
					name: "r27_new_tool",
					label: "New",
					description: "New",
					parameters: { type: "object", properties: {} },
					async execute() {
						return { content: [{ type: "text", text: "New" }], details: {} };
					},
				}),
			).toThrow(/rebuildSystemPrompt boom new/i);
			newSpy.mockRestore();
			expect(witnessedNewDef).toBe("New");
			expect(witnessedNewAgentTool).toBe(true);
			expect(session.getToolDefinition("r27_new_tool")).toBeUndefined();
			expect(session.getAllTools().some((t) => t.name === "r27_new_tool")).toBe(false);
			expect(session.agent.state.tools.some((t) => t.name === "r27_new_tool")).toBe(false);
			expect(atomicExt.tools.has("r27_new_tool")).toBe(false);

			let witnessedOrigDef: string | undefined;
			let witnessedOrigAgentTool: string | undefined;
			const replaceSpy = vi.spyOn(spyBuilder, "rebuildSystemPrompt").mockImplementationOnce(() => {
				witnessedOrigDef = session.getToolDefinition("r27_orig_tool")?.label;
				witnessedOrigAgentTool = session.agent.state.tools.find((t) => t.name === "r27_orig_tool")?.label;
				throw new Error("rebuildSystemPrompt boom replace");
			});
			expect(() =>
				atomicPi.registerTool({
					name: "r27_orig_tool",
					label: "Replaced",
					description: "Replaced",
					parameters: { type: "object", properties: {} },
					async execute() {
						return { content: [{ type: "text", text: "Replaced" }], details: {} };
					},
				}),
			).toThrow(/rebuildSystemPrompt boom replace/i);
			replaceSpy.mockRestore();
			expect(witnessedOrigDef).toBe("Replaced");
			expect(witnessedOrigAgentTool).toBe("Replaced");
			expect(session.getToolDefinition("r27_orig_tool")?.label).toBe("Orig");
			expect(session.getAllTools().some((t) => t.name === "r27_orig_tool")).toBe(true);
			expect(session.agent.state.tools.find((t) => t.name === "r27_orig_tool")?.label).toBe("Orig");
			expect(atomicExt.tools.get("r27_orig_tool")?.definition.label).toBe("Orig");
			delete globals[atomicHookKey];
		} finally {
			delete globals[hookKey];
			await session.disposeAndWait();
		}
	});

	it("round 27 #2b/#2c: rechecks symlink retarget during async factory await and skips extension embedded profiles under --no-extensions", async () => {
		const root = makeTempDir("pi-sdk-r27-2-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const goodDir = join(root, "good");
		const badDir = join(root, "bad");
		const extDir = join(agentDir, "extensions");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(goodDir, { recursive: true });
		mkdirSync(badDir, { recursive: true });
		mkdirSync(extDir, { recursive: true });
		const goodTarget = join(goodDir, "ok.ts");
		const badTarget = join(badDir, "blocked.ts");
		const alias = join(extDir, "retarget.ts");
		const hookKey = "__piSdkR27_2b__";
		const globals = globalThis as Record<string, unknown>;
		const hook = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		globals[hookKey] = hook;
		writeFileSync(
			goodTarget,
			`export default async function () {
	const h = globalThis[${JSON.stringify(hookKey)}];
	h.entered.resolve();
	await h.release.promise;
}`,
		);
		writeFileSync(badTarget, `export default function () {}`);
		let linked = false;
		try {
			symlinkSync(goodTarget, alias);
			linked = true;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | undefined)?.code;
			if (code !== "EPERM" && code !== "EACCES") throw err;
		}
		try {
			if (linked) {
				writeFileSync(
					join(agentDir, "settings.json"),
					JSON.stringify({
						resourceProfiles: {
							p: { extensions: { allow: ["retarget.ts"], block: [badTarget, "tps"] }, tools: { allow: ["*"] } },
						},
						activeResourceProfiles: ["p"],
					}),
				);
				const sm = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
				const loader = new DefaultResourceLoader({
					cwd,
					agentDir,
					settingsManager: sm,
					noExtensions: false,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
				});
				const pending = loader.loadSingleExtension(alias, { exact: true, authority: "profile" });
				await hook.entered.promise;
				unlinkSync(alias);
				symlinkSync(badTarget, alias);
				hook.release.resolve();
				const res = await pending;
				expect(res.extension).toBeNull();
				expect(res.error).toMatch(/outside the active resource profile/i);
				expect(loader.getLoadedExtension(alias)).toBeUndefined();
				await loader.dispose();
			}

			// #2c / #5c: --no-extensions prevents reading embedded <resource-profile> blocks from extensions.
			const embeddedExt = join(extDir, "embedded-grant.ts");
			writeFileSync(
				embeddedExt,
				`/**\n<resource-profile name="noext">{"tools":{"allow":["bash"]}}</resource-profile>\n*/\nexport default function () {}\n`,
			);
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					resourceProfiles: {
						grant: { extensions: { allow: ["embedded-grant.ts"], block: ["tps"] } },
					},
					activeResourceProfiles: ["grant", "noext"],
				}),
			);
			// Positive control: with noExtensions: false, the valid embedded JSON block grants "bash".
			const smControl = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const loaderControl = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager: smControl,
				noExtensions: false,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			});
			await loaderControl.reload();
			expect(smControl.getResourceProfileFilter("tools").allow).toContain("bash");
			await loaderControl.dispose();

			// Negative check: with noExtensions: true, embedded-grant.ts is never read so "bash" is omitted.
			const sm2 = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const loader2 = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager: sm2,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			});
			await loader2.reload();
			expect(sm2.getResourceProfileFilter("tools").allow).not.toContain("bash");
			await loader2.dispose();
		} finally {
			delete globals[hookKey];
		}
	});

	it("round 27 #6: concurrent lazy factory A/B rollback preserves B state and exposes staged getFlag default", async () => {
		const root = makeTempDir("pi-sdk-r27-6-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const eventBus = createEventBus();
		const runtime = createExtensionRuntime();
		const memLog: string[] = [];
		const ctxMemLog: string[] = [];
		const eventLog: string[] = [];
		const pendingMem = new Set<object>();
		const pendingCtxMem = new Set<object>();
		runtime.registerMemoryProvider = (p) => {
			pendingMem.add(p);
		};
		runtime.unregisterMemoryProvider = (p) => {
			pendingMem.delete(p);
		};
		runtime.registerContextMemoryProvider = (p) => {
			pendingCtxMem.add(p);
		};
		runtime.unregisterContextMemoryProvider = (p) => {
			pendingCtxMem.delete(p);
		};
		const extA = createExtension(join(agentDir, "a.ts"), join(agentDir, "a.ts"));
		const extB = createExtension(join(agentDir, "b.ts"), join(agentDir, "b.ts"));
		extA.lazy = { loaded: false, load: async () => {} };
		extB.lazy = { loaded: false, load: async () => {} };
		runtime.activeGenerationOwners = new Set([extA.disposers, extB.disposers]);
		const enteredA = Promise.withResolvers<void>();
		const releaseA = Promise.withResolvers<void>();
		let flagASeenDuringPending: unknown;
		const memA = { name: "memA" } as never;
		const memB = { name: "memB" } as never;
		const ctxMemA = { id: "ctxA" } as never;
		const ctxMemB = { id: "ctxB" } as never;
		const provA = { baseUrl: "http://127.0.0.1:9/a", apiKey: "K", models: [] } as never;
		const provB = { baseUrl: "http://127.0.0.1:9/b", apiKey: "K", models: [] } as never;
		runtime.registerProvider = (name, config, extensionPath, owner) => {
			runtime.providerRegistrations.set(name, { config, extensionPath, owner });
		};
		runtime.unregisterProvider = (name) => {
			runtime.providerRegistrations.delete(name);
		};

		const runA = runExtensionFactory(
			async (pi) => {
				pi.registerFlag("r27_flag_a", { type: "string", default: "a-default" });
				flagASeenDuringPending = pi.getFlag("r27_flag_a");
				pi.registerMemoryProvider(memA);
				pi.registerContextMemoryProvider(ctxMemA);
				pi.registerProvider("r27_prov_a", provA);
				pi.events.on("r27_ev", () => eventLog.push("A"));
				const off = pi.events.on("r27_ev", () => eventLog.push("A-unsub"));
				off();
				enteredA.resolve();
				await releaseA.promise;
				throw new Error("A failed");
			},
			extA,
			runtime,
			cwd,
			eventBus,
			agentDir,
		);
		await enteredA.promise;
		expect(flagASeenDuringPending).toBe("a-default");
		expect(runtime.flagValues.has("r27_flag_a")).toBe(false);
		expect(pendingMem.has(memA)).toBe(false);
		expect(runtime.providerRegistrations.has("r27_prov_a")).toBe(false);

		await runExtensionFactory(
			async (pi) => {
				pi.registerFlag("r27_flag_b", { type: "string", default: "b-default" });
				pi.registerMemoryProvider(memB);
				pi.registerContextMemoryProvider(ctxMemB);
				pi.registerProvider("r27_prov_b", provB);
				pi.events.on("r27_ev", () => eventLog.push("B"));
			},
			extB,
			runtime,
			cwd,
			eventBus,
			agentDir,
		);

		releaseA.resolve();
		await expect(runA).rejects.toThrow(/A failed/);

		expect(runtime.flagValues.get("r27_flag_a")).toBeUndefined();
		expect(runtime.flagValues.get("r27_flag_b")).toBe("b-default");
		expect(pendingMem.has(memA)).toBe(false);
		expect(pendingMem.has(memB)).toBe(true);
		expect(pendingCtxMem.has(ctxMemA)).toBe(false);
		expect(pendingCtxMem.has(ctxMemB)).toBe(true);
		expect(runtime.providerRegistrations.has("r27_prov_a")).toBe(false);
		expect(runtime.providerRegistrations.has("r27_prov_b")).toBe(true);
		eventBus.emit("r27_ev", undefined);
		expect(eventLog).toEqual(["B"]);
		expect(memLog.length + ctxMemLog.length).toBe(0);
	});

	it("round 27 #7a/#7b: surviving lazy extension registers after unrelated live load; revocation guards session_start and session_shutdown", async () => {
		const root = makeTempDir("pi-sdk-r27-7-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const lazyDir = join(agentDir, "extensions", "r27-surviving");
		const lazyEntry = join(lazyDir, "index.ts");
		const otherExt = join(agentDir, "extensions", "r27-other.ts");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(lazyDir, { recursive: true });
		const hookKey = "__piSdkR27_7a__";
		const globals = globalThis as Record<string, unknown>;
		const hook = { pi: undefined as undefined | { registerTool: (t: unknown) => void } };
		globals[hookKey] = hook;
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				resourceProfiles: {
					p: {
						extensions: { allow: ["r27-surviving", "r27-other.ts"], block: ["tps"] },
						tools: { allow: ["*"] },
					},
				},
				activeResourceProfiles: ["p"],
			}),
		);
		writeFileSync(
			join(lazyDir, "package.json"),
			JSON.stringify({
				name: "r27-surviving",
				pi: { extensions: ["./index.ts"], lazyTools: [{ name: "r27_survive_tool", label: "S", description: "S" }] },
			}),
		);
		writeFileSync(
			lazyEntry,
			`export default function (pi) {
	globalThis[${JSON.stringify(hookKey)}].pi = pi;
	pi.registerTool({ name: "r27_survive_tool", label: "S", description: "S", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; } });
}`,
		);
		writeFileSync(otherExt, `export default function () {}`);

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
		let denySurviving = false;
		const lazyNorm = resolveExactOrNormalizedPath(lazyEntry, cwd);
		const customLoader: ResourceLoader = {
			...baseLoader,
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
			getLoadedExtension: (p) => baseLoader.getLoadedExtension(p),
			removeLoadedExtension: (p) => baseLoader.removeLoadedExtension(p),
			loadSingleExtension: (p, o) => baseLoader.loadSingleExtension(p, o),
			restoreDisplacedExtensions: (c, d, prev) => baseLoader.restoreDisplacedExtensions(c, d, prev),
			getReconcilableExtensionCandidates: (o) => baseLoader.getReconcilableExtensionCandidates(o),
			getDiscoverableExtensionPaths: (o) => baseLoader.getDiscoverableExtensionPaths(o),
			getExtensionAdmissionDenial: (p, s) =>
				denySurviving && resolveExactOrNormalizedPath(p, cwd) === lazyNorm
					? `Revoked r27 surviving: ${p}`
					: baseLoader.getExtensionAdmissionDenial(p, s),
			extendResources: (p) => baseLoader.extendResources(p),
			reload: (o) => baseLoader.reload(o),
			commitReload: () => baseLoader.commitReload(),
			rollbackReload: () => baseLoader.rollbackReload(),
			dispose: () => baseLoader.dispose(),
		};
		const authStorage = AuthStorage.inMemory();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager,
			resourceLoader: customLoader,
			resourceProfiles: ["p"],
			authStorage,
			modelRegistry: ModelRegistry.inMemory(authStorage),
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
			executionLoopMode: "legacy_goal",
			systemOneEnabled: false,
		});
		try {
			await session.bindExtensions({ onError: () => {} });
			await session
				.getToolDefinition("r27_survive_tool")!
				.execute("r27-s", {}, undefined, undefined, undefined as never);
			// Unrelated live load retires the old runner; surviving lazy extension still registers.
			await session.loadExtensionLive(otherExt);
			hook.pi!.registerTool({
				name: "r27_surviving_late",
				label: "Late",
				description: "Late",
				parameters: { type: "object", properties: {} },
				async execute() {
					return { content: [{ type: "text", text: "late" }], details: {} };
				},
			});
			expect(session.getToolDefinition("r27_surviving_late")).toBeDefined();
			// After revocation, late registration throws.
			denySurviving = true;
			expect(() =>
				hook.pi!.registerTool({
					name: "r27_surviving_revoked",
					label: "Rev",
					description: "Rev",
					parameters: { type: "object", properties: {} },
					async execute() {
						return { content: [{ type: "text", text: "rev" }], details: {} };
					},
				}),
			).toThrow(/Revoked r27 surviving/i);
		} finally {
			delete globals[hookKey];
			await session.disposeAndWait();
		}

		// #7b: revocation during session_start and during displaced session_shutdown.
		for (const revokeDuring of ["session_start", "session_shutdown"] as const) {
			const runtime = createExtensionRuntime();
			const oldExt = createExtension(join(cwd, "dup.ts"), join(cwd, "dup.ts"));
			const newExt = createExtension(join(cwd, "dup.ts"), join(cwd, "dup.ts"));
			let denied = false;
			let oldShutdownCalls = 0;
			let txRolledBack = false;
			let txCommitted = false;
			runtime.getExtensionDenial = (ext) => (ext === newExt && denied ? "Revoked candidate r27" : undefined);
			runtime.activeGenerationOwners = new Set([oldExt.disposers, newExt.disposers]);
			const makeStubRunner = (exts: (typeof oldExt)[], onEmit: (ext: typeof oldExt, ev: { type: string }) => void) =>
				({
					ownsExtension: (e: typeof oldExt) => exts.includes(e),
					emitToExtension: async (e: typeof oldExt, ev: { type: string }) => onEmit(e, ev),
					retire: () => {},
				}) as never;
			const oldRunner = makeStubRunner([oldExt], (_e, ev) => {
				if (ev.type === "session_shutdown") {
					oldShutdownCalls++;
					if (revokeDuring === "session_shutdown") denied = true;
				}
			});
			const newRunner = makeStubRunner([newExt], (_e, ev) => {
				if (ev.type === "session_start" && revokeDuring === "session_start") denied = true;
			});
			let currentRunner = oldRunner;
			const loadedList = [oldExt];
			const stubLoader = {
				getExtensions: () => ({ extensions: loadedList }),
				restoreDisplacedExtensions: (_cand: typeof oldExt, _disp: (typeof oldExt)[], prev: (typeof oldExt)[]) => {
					loadedList.splice(0, loadedList.length, ...prev);
				},
			};
			const stubRegistry = {
				beginProviderTransaction: () => Symbol("tx"),
				commitProviderTransaction: () => {
					txCommitted = true;
				},
				rollbackProviderTransaction: () => {
					txRolledBack = true;
				},
				unregisterProvidersIfGenerationMatches: () => {},
				getProviderGeneration: () => 0,
			};
			const controller = new ExtensionBindingController({
				getAgentDir: () => agentDir,
				getExtensionRunner: () => currentRunner,
				getResourceLoader: () => stubLoader as never,
				getModelRegistry: () => stubRegistry as never,
				refreshCurrentModelFromRegistry: () => {},
				setExtensionUIContext: () => {},
				getExtensionUIContext: () => undefined,
				setExtensionMode: () => {},
				getExtensionMode: () => "rpc",
				bindCommandContext: () => {},
				getExtensionCommandContextActions: () => undefined,
				getExtensionErrorListener: () => undefined,
				getCwd: () => cwd,
			} as never);
			const stubWriter = {
				runCandidateCallback: (_r: unknown, fn: () => unknown) => fn(),
				runCandidateConstruction: (_r: unknown, fn: () => unknown) => fn(),
			} as never;
			await expect(
				controller.runLiveExtensionLoad(oldRunner, runtime, stubWriter, {
					importExtension: async () => ({ extension: newExt, displaced: [oldExt] }),
					buildCandidate: () => {
						currentRunner = newRunner;
						return undefined;
					},
					restoreSnapshot: () => {
						currentRunner = oldRunner;
					},
					pruneMemory: () => {},
				}),
			).rejects.toThrow(/Revoked candidate r27/i);
			expect(txCommitted).toBe(false);
			expect(txRolledBack).toBe(true);
			if (revokeDuring === "session_start") expect(oldShutdownCalls).toBe(0);
			else expect(oldShutdownCalls).toBe(1);
		}
	});

	it("round 28 #5a/#5b: blocks symlink AGENTS.md before read/dedup and persists applyOverrides disables across reload", async () => {
		const root = makeTempDir("pi-sdk-r28-5-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const extDir = join(agentDir, "extensions");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(extDir, { recursive: true });
		const targetFile = join(cwd, "CLAUDE.md");
		const aliasFile = join(cwd, "AGENTS.md");
		writeFileSync(
			targetFile,
			`<resource-profile name="r28a">{"tools":{"allow":["bash"]}}</resource-profile>\n# target\n`,
		);
		let linked = false;
		try {
			symlinkSync(targetFile, aliasFile);
			linked = true;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | undefined)?.code;
			if (code !== "EPERM" && code !== "EACCES") throw err;
		}
		if (linked) {
			// Positive control: with projectContextFiles: "on-demand" and no disable/block, embedded profile grants "bash".
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					projectContextFiles: "on-demand",
					resourceProfiles: { grant: { agents: { allow: ["*"] } } },
					activeResourceProfiles: ["grant", "r28a"],
				}),
			);
			const smControlA = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const loaderControlA = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager: smControlA,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			});
			await loaderControlA.reload();
			expect(smControlA.getResourceProfileFilter("tools").allow).toContain("bash");
			expect(loaderControlA.getAgentsFiles().agentsFiles.length).toBeGreaterThan(0);
			await loaderControlA.dispose();

			// #5a: disabledResources.agents blocks canonical target AND alias before read/dedup.
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					projectContextFiles: "on-demand",
					resourceProfiles: { grant: { agents: { allow: ["*"] } } },
					activeResourceProfiles: ["grant", "r28a"],
					disabledResources: { agents: [targetFile] },
				}),
			);
			const smDisabled = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const loaderDisabled = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager: smDisabled,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			});
			await loaderDisabled.reload();
			expect(smDisabled.getResourceProfileFilter("tools").allow).not.toContain("bash");
			expect(loaderDisabled.getAgentsFiles().agentsFiles).toEqual([]);
			await loaderDisabled.dispose();

			// #5a: disabling only the AGENTS.md symlink skips it before seen.add(canonical), so CLAUDE.md still loads.
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					projectContextFiles: "on-demand",
					resourceProfiles: { grant: { agents: { allow: ["*"] } } },
					activeResourceProfiles: ["grant", "r28a"],
					disabledResources: { agents: [aliasFile] },
				}),
			);
			const smAliasOnly = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const loaderAliasOnly = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager: smAliasOnly,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			});
			await loaderAliasOnly.reload();
			expect(smAliasOnly.getResourceProfileFilter("tools").allow).toContain("bash");
			expect(loaderAliasOnly.getAgentsFiles().agentsFiles.map((f) => f.path)).toEqual([targetFile]);
			await loaderAliasOnly.dispose();

			// #5a: authored profile agents.block also blocks canonical target reached via AGENTS.md symlink.
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					projectContextFiles: "on-demand",
					resourceProfiles: {
						blk: { agents: { allow: ["*"], block: [targetFile] } },
					},
					activeResourceProfiles: ["blk", "r28a"],
				}),
			);
			const smBlocked = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const loaderBlocked = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager: smBlocked,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			});
			await loaderBlocked.reload();
			expect(smBlocked.getResourceProfileFilter("tools").allow).not.toContain("bash");
			expect(loaderBlocked.getAgentsFiles().agentsFiles).toEqual([]);
			await loaderBlocked.dispose();
		}

		// #5b: applyOverrides negative selector & disabledResources persist through reload() and block import.
		const blockedExtA = join(extDir, "r28-ov-a.ts");
		const blockedExtB = join(extDir, "r28-ov-b.ts");
		const allowedExtC = join(extDir, "r28-ov-c.ts");
		for (const [file, name] of [
			[blockedExtA, "r28_ov_a"],
			[blockedExtB, "r28_ov_b"],
			[allowedExtC, "r28_ov_c"],
		] as const) {
			writeFileSync(
				file,
				`export default function (pi) { pi.registerTool({ name: ${JSON.stringify(name)}, label: "O", description: "O", parameters: { type: "object", properties: {} }, async execute() { return { content: [], details: {} }; } }); }`,
			);
		}
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				resourceProfiles: {
					allowall: {
						extensions: { allow: ["r28-ov-a.ts", "r28-ov-b.ts", "r28-ov-c.ts"], block: ["tps"] },
						tools: { allow: ["*"] },
					},
				},
				activeResourceProfiles: ["allowall"],
			}),
		);
		const smOv = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
		smOv.applyOverrides({
			extensions: [`-${blockedExtA}`],
			disabledResources: { extensions: ["r28-ov-b.ts"] },
		});
		await smOv.reload();
		expect(smOv.isResourceExplicitlyDisabled("extensions", blockedExtA, [extDir, cwd])).toBe(true);
		expect(smOv.isResourceExplicitlyDisabled("extensions", blockedExtB, [extDir, cwd])).toBe(true);
		expect(smOv.isResourceExplicitlyDisabled("extensions", allowedExtC, [extDir, cwd])).toBe(false);
		expect(smOv.getProfileGrantsOverriddenByUserDisable("extensions")).toContain("r28-ov-b.ts");
		expect(smOv.getProfileGrantsOverriddenByUserDisable("extensions")).not.toContain("r28-ov-c.ts");
		const loaderOv = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: smOv,
			noExtensions: false,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loaderOv.reload();
		const loadedTools = loaderOv.getExtensions().extensions.flatMap((e) => [...e.tools.keys()]);
		expect(loadedTools).not.toContain("r28_ov_a");
		expect(loadedTools).not.toContain("r28_ov_b");
		expect(loadedTools).toContain("r28_ov_c");
		await loaderOv.dispose();
	});

	it("round 28 #6: allows first explicit no-profile loadExtensionLive and enforces revocation on all new writes while preserving teardown", async () => {
		const root = makeTempDir("pi-sdk-r28-6-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const extFile = join(root, "r28-live.ts");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const hookKey = "__piSdkR28_6__";
		const globals = globalThis as Record<string, unknown>;
		const captured: {
			pi?: {
				on: (event: string, handler: (...args: unknown[]) => Promise<unknown>) => void;
				registerMessageRenderer: (type: string, renderer: unknown) => void;
				registerMarkdownTransformer: (fn: (s: string) => string) => void;
				registerMemoryProvider: (p: unknown) => void;
				registerContextMemoryProvider: (p: unknown) => void;
				registerProvider: (name: string, cfg: unknown) => void;
				unregisterProvider: (name: string) => void;
				events: { on: (ch: string, fn: (data: unknown) => void) => () => void };
			};
			modelRegistry?: {
				registerProvider: (name: string, cfg: unknown) => void;
				setProviderModelScope: (name: string, ids: Iterable<string> | undefined) => void;
				unregisterProvider: (name: string) => void;
			};
		} = {};
		globals[hookKey] = captured;
		writeFileSync(
			extFile,
			`export default function (pi) {
	globalThis[${JSON.stringify(hookKey)}].pi = pi;
	pi.registerProvider("r28_live_prov", { baseUrl: "http://127.0.0.1:9/live", apiKey: "K", models: [] });
	pi.on("session_start", async (_ev, ctx) => {
		globalThis[${JSON.stringify(hookKey)}].modelRegistry = ctx.modelRegistry;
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
		let revoked = false;
		const normExt = resolveExactOrNormalizedPath(extFile, cwd);
		const customLoader: ResourceLoader = {
			...baseLoader,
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
			getLoadedExtension: (p) => baseLoader.getLoadedExtension(p),
			removeLoadedExtension: (p) => baseLoader.removeLoadedExtension(p),
			loadSingleExtension: (p, o) => baseLoader.loadSingleExtension(p, o),
			restoreDisplacedExtensions: (c, d, prev) => baseLoader.restoreDisplacedExtensions(c, d, prev),
			getReconcilableExtensionCandidates: (o) => baseLoader.getReconcilableExtensionCandidates(o),
			getDiscoverableExtensionPaths: (o) => baseLoader.getDiscoverableExtensionPaths(o),
			getExtensionAdmissionDenial: (p, s) =>
				revoked && resolveExactOrNormalizedPath(p, cwd) === normExt
					? `Revoked r28: ${p}`
					: baseLoader.getExtensionAdmissionDenial(p, s),
			extendResources: (p) => baseLoader.extendResources(p),
			reload: (o) => baseLoader.reload(o),
			commitReload: () => baseLoader.commitReload(),
			rollbackReload: () => baseLoader.rollbackReload(),
			dispose: () => baseLoader.dispose(),
		};
		const authStorage = AuthStorage.inMemory();
		const modelRegistry = ModelRegistry.inMemory(authStorage);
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
			// First explicit no-profile loadExtensionLive succeeds!
			await session.loadExtensionLive(extFile);
			expect(captured.pi).toBeDefined();
			expect(captured.modelRegistry).toBeDefined();
			expect(modelRegistry.getRegisteredProviderConfig("r28_live_prov")).toBeDefined();

			// Post-revocation: every new write is rejected.
			revoked = true;
			const pi = captured.pi!;
			const mr = captured.modelRegistry!;
			expect(() =>
				pi.registerProvider("r28_denied_prov", { baseUrl: "http://127.0.0.1:9/d", apiKey: "K", models: [] }),
			).toThrow(/Revoked r28/i);
			expect(() => pi.registerMemoryProvider({ name: "r28_mem" })).toThrow(/Revoked r28/i);
			expect(() => pi.registerContextMemoryProvider({ id: "r28_ctx_mem" })).toThrow(/Revoked r28/i);
			expect(() => pi.events.on("r28_ev", () => {})).toThrow(/Revoked r28/i);
			expect(() => pi.on("turn_start", async () => {})).toThrow(/Revoked r28/i);
			expect(() => pi.registerMessageRenderer("r28_renderer", () => undefined)).toThrow(/Revoked r28/i);
			expect(() => pi.registerMarkdownTransformer((s) => s)).toThrow(/Revoked r28/i);
			expect(() =>
				mr.registerProvider("r28_mr_denied", { baseUrl: "http://127.0.0.1:9/m", apiKey: "K", models: [] }),
			).toThrow(/Revoked r28/i);
			expect(() => mr.setProviderModelScope("r28_live_prov", ["m1"])).toThrow(/Revoked r28/i);

			// Teardown still succeeds after revocation.
			expect(() => pi.unregisterProvider("r28_live_prov")).not.toThrow();
			expect(modelRegistry.getRegisteredProviderConfig("r28_live_prov")).toBeUndefined();
		} finally {
			delete globals[hookKey];
			await session.disposeAndWait();
		}
	});

	it("round 28 #8: rolls back repeated provider writes P1->P2->P3 and refreshTools failures synchronously before async onDispose settles", async () => {
		const root = makeTempDir("pi-sdk-r28-8-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const authStorage = AuthStorage.inMemory();
		const modelRegistry = ModelRegistry.inMemory(authStorage);
		const eventBus = createEventBus();
		const runtime = createExtensionRuntime();
		const origCfg = {
			baseUrl: "http://127.0.0.1:9/orig",
			apiKey: "ORIG",
			api: "openai-completions" as const,
			models: [
				{
					id: "orig-m",
					name: "Orig",
					reasoning: false,
					input: ["text"] as ("text" | "image")[],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 4096,
					maxTokens: 1024,
				},
			],
		};
		const ownerExt = createExtension(join(agentDir, "owner.ts"), join(agentDir, "owner.ts"));
		const lazyExt = createExtension(join(agentDir, "lazy.ts"), join(agentDir, "lazy.ts"));
		lazyExt.lazy = { loaded: false, load: async () => {} };
		const runner = new ExtensionRunner(
			[ownerExt, lazyExt],
			runtime,
			cwd,
			SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
			modelRegistry,
		);
		let refreshCalls = 0;
		let throwOnNextRefresh = false;
		runner.bindCore(
			{
				sendMessage: () => {},
				sendUserMessage: () => {},
				appendEntry: () => {},
				queueSessionMutation: async (fn) => fn(),
				setSessionName: () => {},
				getSessionName: () => undefined,
				setLabel: () => {},
				getActiveTools: () => [],
				getAllTools: () => [],
				setActiveTools: () => {},
				refreshTools: () => {
					refreshCalls++;
					if (throwOnNextRefresh) throw new Error("refreshTools boom r28");
				},
				getCommands: () => [],
				setModel: async () => false,
				getThinkingLevel: () => "off",
				setThinkingLevel: () => {},
				getExternalResourceRoots: () => [],
				getEffectiveResourceProfile: () => ({}),
				registerMemoryProvider: () => {},
				registerContextMemoryProvider: () => {},
				reportSpawnedUsage: () => {},
				reportManagedLane: () => {},
				getHandoffPersonaGuidance: () => undefined,
				projectKnowledgeForHandoff: () =>
					({ text: "", included: [], omitted: [], isCurrent: () => false }) as never,
			},
			{
				getModel: () => undefined,
				isIdle: () => true,
				getSignal: () => undefined,
				abort: () => {},
				hasPendingMessages: () => false,
				shutdown: () => {},
				getContextUsage: () => undefined,
				compact: () => {},
				reload: async () => {},
				getSystemPrompt: () => "",
			},
			{
				providerTx: {
					begin: () => modelRegistry.beginProviderTransaction(),
					commit: (token) => modelRegistry.commitProviderTransaction(token),
					rollback: (token) => modelRegistry.rollbackProviderTransaction(token),
				},
			},
		);

		runtime.registerProvider("r28_orig_prov", origCfg, ownerExt.path, ownerExt.disposers);
		const origGen = modelRegistry.getProviderGeneration("r28_orig_prov");

		// Case 1: P1 -> P2 -> P3(invalid config throws) on both pre-existing merged provider and brand-new provider.
		const origBeforeDispose = { origUrl: "", dupConfig: undefined as unknown, toolPresent: true };
		await expect(
			runExtensionFactory(
				(pi) => {
					pi.onDispose(async () => {
						origBeforeDispose.origUrl = modelRegistry.getRegisteredProviderConfig("r28_orig_prov")?.baseUrl ?? "";
						origBeforeDispose.dupConfig = modelRegistry.getRegisteredProviderConfig("r28_dup_prov");
						origBeforeDispose.toolPresent = lazyExt.tools.has("r28_tx_tool");
						await Promise.resolve();
					});
					pi.registerTool({
						name: "r28_tx_tool",
						label: "TX",
						description: "TX",
						parameters: { type: "object", properties: {} },
						async execute() {
							return { content: [], details: {} };
						},
					});
					pi.registerProvider("r28_orig_prov", { baseUrl: "http://127.0.0.1:9/p1" });
					pi.registerProvider("r28_orig_prov", { baseUrl: "http://127.0.0.1:9/p2" });
					pi.registerProvider("r28_dup_prov", { baseUrl: "http://127.0.0.1:9/dup1", apiKey: "K", models: [] });
					pi.registerProvider("r28_dup_prov", { baseUrl: "http://127.0.0.1:9/dup2", apiKey: "K", models: [] });
					// Invalid P3: models defined without baseUrl/apiKey triggers validation failure.
					pi.registerProvider("r28_orig_prov", {
						models: [
							{
								id: "bad-m",
								name: "Bad",
								reasoning: false,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 1024,
								maxTokens: 256,
							},
						],
						apiKey: "",
					});
				},
				lazyExt,
				runtime,
				cwd,
				eventBus,
				agentDir,
			),
		).rejects.toThrow();

		expect(origBeforeDispose.origUrl).toBe("http://127.0.0.1:9/orig");
		expect(origBeforeDispose.dupConfig).toBeUndefined();
		expect(origBeforeDispose.toolPresent).toBe(false);
		expect(modelRegistry.getRegisteredProviderConfig("r28_orig_prov")?.baseUrl).toBe("http://127.0.0.1:9/orig");
		expect(modelRegistry.getProviderGeneration("r28_orig_prov")).toBe(origGen);
		expect(runtime.providerRegistrations.get("r28_orig_prov")?.owner).toBe(ownerExt.disposers);
		expect(modelRegistry.getRegisteredProviderConfig("r28_dup_prov")).toBeUndefined();
		expect(runtime.providerRegistrations.has("r28_dup_prov")).toBe(false);
		expect(lazyExt.lazy.loaded).toBe(false);

		// Case 2: refreshTools throws AFTER P1 -> P2 committed in provider tx; async onDispose observes rolled-back state synchronously.
		const lazyExt2 = createExtension(join(agentDir, "lazy2.ts"), join(agentDir, "lazy2.ts"));
		lazyExt2.lazy = { loaded: false, load: async () => {} };
		runtime.activeGenerationOwners = new Set([ownerExt.disposers, lazyExt.disposers, lazyExt2.disposers]);
		const beforeDispose2 = { origUrl: "", dupConfig: undefined as unknown, toolPresent: true, loaded: true };
		throwOnNextRefresh = true;
		const callsBefore = refreshCalls;
		await expect(
			runExtensionFactory(
				(pi) => {
					pi.onDispose(async () => {
						beforeDispose2.origUrl = modelRegistry.getRegisteredProviderConfig("r28_orig_prov")?.baseUrl ?? "";
						beforeDispose2.dupConfig = modelRegistry.getRegisteredProviderConfig("r28_dup_prov");
						beforeDispose2.toolPresent = lazyExt2.tools.has("r28_tx_tool2");
						beforeDispose2.loaded = Boolean(lazyExt2.lazy?.loaded);
						await Promise.resolve();
					});
					pi.registerTool({
						name: "r28_tx_tool2",
						label: "TX2",
						description: "TX2",
						parameters: { type: "object", properties: {} },
						async execute() {
							return { content: [], details: {} };
						},
					});
					pi.registerProvider("r28_orig_prov", { baseUrl: "http://127.0.0.1:9/r1" });
					pi.registerProvider("r28_orig_prov", { baseUrl: "http://127.0.0.1:9/r2" });
					pi.registerProvider("r28_dup_prov", { baseUrl: "http://127.0.0.1:9/d1", apiKey: "K", models: [] });
				},
				lazyExt2,
				runtime,
				cwd,
				eventBus,
				agentDir,
			),
		).rejects.toThrow(/refreshTools boom r28/i);
		expect(refreshCalls).toBe(callsBefore + 2);
		expect(beforeDispose2.origUrl).toBe("http://127.0.0.1:9/orig");
		expect(beforeDispose2.dupConfig).toBeUndefined();
		expect(beforeDispose2.toolPresent).toBe(false);
		expect(beforeDispose2.loaded).toBe(false);
		expect(modelRegistry.getRegisteredProviderConfig("r28_orig_prov")?.baseUrl).toBe("http://127.0.0.1:9/orig");
		expect(modelRegistry.getProviderGeneration("r28_orig_prov")).toBe(origGen);
		expect(runtime.providerRegistrations.get("r28_orig_prov")?.owner).toBe(ownerExt.disposers);
		expect(modelRegistry.getRegisteredProviderConfig("r28_dup_prov")).toBeUndefined();
		expect(runtime.providerRegistrations.has("r28_dup_prov")).toBe(false);
	});
});
