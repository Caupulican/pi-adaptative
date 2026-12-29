import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Api } from "@caupulican/pi-ai";
import { getApiProvider } from "@caupulican/pi-ai/api-registry";
import { getOAuthProvider } from "@caupulican/pi-ai/oauth";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	encodeWorkerExtensionToolGrants,
	PI_WORKER_EXTENSION_TOOLS_ENV,
} from "../src/core/execution/worker-extension-grants.ts";
import { headlessCommandActions } from "../src/core/extension-binding-controller.ts";
import { createExtensionRuntime, loadExtension, loadExtensions } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import {
	extensionModuleAliases,
	PI_AI_EXTENSION_SUBPATHS,
	PI_TUI_EXTENSION_SUBPATHS,
} from "../src/core/extensions/virtual-modules.ts";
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
import { PI_SESSION_ROLE_ENV } from "../src/kernel/boundary-ports.ts";
import { createEventBus } from "../src/kernel/event-bus.ts";
import { createStreamProbe, createTempDirRegistry, testModelDef } from "./fixtures/sdk-public-surface.ts";

const { makeTempDir, cleanupTempDirs } = createTempDirRegistry();

afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupTempDirs();
});

describe("SDK public surface", () => {
	it("blocks NBSP, package-prefix, and dynamically marked checkout paths during extension admission", async () => {
		const root = makeTempDir("pi-sdk-ext-admission-parity-");
		const parent = join(root, "workspace");
		const child = join(parent, "child");
		const agentDir = join(root, "agent");
		mkdirSync(child, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const spacedExt = join(child, "nbsp file.ts");
		writeFileSync(spacedExt, "export default function () {}\n");
		const siblingExt = join(parent, "sibling.ts");
		writeFileSync(siblingExt, "export default function () {}\n");
		const settingsManager = SettingsManager.create(child, agentDir, { projectTrusted: false });
		const loader = new DefaultResourceLoader({
			cwd: child,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		try {
			const nbspRes = await loader.loadIsolatedExtension("nbsp\u00A0file.ts", child);
			expect(nbspRes.extension).toBeNull();
			expect(nbspRes.error).toBeTruthy();

			if (process.platform !== "win32") {
				writeFileSync(join(child, "npm:evil.ts"), "export default function () {}\n");
				const prefixRes = await loader.loadIsolatedExtension("npm:evil.ts", child);
				expect(prefixRes.extension).toBeNull();
				expect(prefixRes.error).toBeTruthy();
			}

			// Dynamically turn parent into a checkout after loader construction.
			mkdirSync(join(parent, ".git"), { recursive: true });
			const dynRes = await loader.loadIsolatedExtension(siblingExt, child);
			expect(dynRes.extension).toBeNull();
			expect(dynRes.error).toBeTruthy();
		} finally {
			await loader.dispose();
		}
	});

	it("keeps NBSP and ASCII-space extension siblings isolated and refuses empty toolOnly grants before import", async () => {
		const root = makeTempDir("pi-sdk-ext-nbsp-sibling-");
		const cwd = join(root, "child");
		const extDir = join(root, "exts");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(extDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const nbspMarker = join(root, "nbsp-loaded.flag");
		const asciiMarker = join(root, "ascii-loaded.flag");
		const nbspExt = join(extDir, "ext\u00A0a.ts");
		const asciiExt = join(extDir, "ext a.ts");
		const extBody = (marker: string, toolName: string) =>
			[
				'import { writeFileSync } from "node:fs";',
				`writeFileSync(${JSON.stringify(marker)}, "loaded");`,
				"export default function (pi) {",
				`  pi.registerTool({ name: ${JSON.stringify(toolName)}, label: "Probe", description: "Probe", parameters: { type: "object", properties: {} }, async execute() { return { content: [], details: {} }; } });`,
				"}",
			].join("\n");
		writeFileSync(nbspExt, extBody(nbspMarker, "granted_probe"));
		writeFileSync(asciiExt, extBody(asciiMarker, "ungranted_probe"));

		const emptyDirect = await loadExtension(asciiExt, cwd, createEventBus(), createExtensionRuntime(), {
			toolOnly: [],
		});
		expect(emptyDirect.extension).toBeNull();
		expect(emptyDirect.error).toMatch(/permits no tools/i);
		const emptyBatch = await loadExtensions([{ path: asciiExt, toolOnly: [] }], cwd, createEventBus());
		expect(emptyBatch.extensions).toHaveLength(0);
		expect(emptyBatch.errors[0]?.error).toMatch(/permits no tools/i);
		expect(existsSync(asciiMarker)).toBe(false);

		const prevRole = process.env[PI_SESSION_ROLE_ENV];
		const prevGrants = process.env[PI_WORKER_EXTENSION_TOOLS_ENV];
		process.env[PI_SESSION_ROLE_ENV] = "worker";
		process.env[PI_WORKER_EXTENSION_TOOLS_ENV] = encodeWorkerExtensionToolGrants([
			{ tool: "granted_probe", extensionPath: nbspExt },
		]);
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		try {
			const blockedAscii = await loader.loadIsolatedExtension(asciiExt, cwd);
			expect(blockedAscii.extension).toBeNull();
			expect(blockedAscii.error).toBeTruthy();
			expect(existsSync(asciiMarker)).toBe(false);

			const allowedNbsp = await loader.loadIsolatedExtension(nbspExt, cwd);
			expect(allowedNbsp.error).toBeNull();
			expect(allowedNbsp.extension?.tools.has("granted_probe")).toBe(true);
			expect(existsSync(nbspMarker)).toBe(true);
			expect(existsSync(asciiMarker)).toBe(false);
		} finally {
			if (prevRole === undefined) delete process.env[PI_SESSION_ROLE_ENV];
			else process.env[PI_SESSION_ROLE_ENV] = prevRole;
			if (prevGrants === undefined) delete process.env[PI_WORKER_EXTENSION_TOOLS_ENV];
			else process.env[PI_WORKER_EXTENSION_TOOLS_ENV] = prevGrants;
			await loader.dispose();
		}
	});

	it("preserves owner generation across rollback and protects newer replacements during live reload", () => {
		const root = makeTempDir("pi-sdk-gen-receipt-");
		const envRef = ["$SDK", "GEN", "RECEIPT", "KEY"].join("_");
		const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
		const runtime = createExtensionRuntime();
		const runner = new ExtensionRunner(
			[],
			runtime,
			root,
			SessionManager.inMemory(ownerSessionStorageRoots(join(root, "agent")), root),
			registry,
		);
		try {
			registry.registerProvider("gen-p", {
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:9/old",
				apiKey: envRef,
				models: [testModelDef("gen-old")],
			});
			const baseGen = registry.getProviderGeneration("gen-p");
			const tx = registry.beginProviderTransaction();
			expect(registry.unregisterProvidersIfGenerationMatches([{ name: "gen-p", generation: baseGen }], tx)).toEqual([
				"gen-p",
			]);
			expect(registry.find("gen-p", "gen-old")).toBeUndefined();
			registry.rollbackProviderTransaction(tx);
			expect(registry.getProviderGeneration("gen-p")).toBe(baseGen);
			expect(registry.find("gen-p", "gen-old")?.id).toBe("gen-old");
			expect(registry.unregisterProvidersIfGenerationMatches([{ name: "gen-p", generation: baseGen }])).toEqual([
				"gen-p",
			]);
			expect(registry.find("gen-p", "gen-old")).toBeUndefined();

			// Live reload conditional retirement must preserve a newer external replacement.
			const initialConfig = {
				api: "openai-completions" as const,
				baseUrl: "http://127.0.0.1:9/ext",
				apiKey: envRef,
				models: [testModelDef("ext-old")],
			};
			registry.registerProvider("live-p", initialConfig);
			const extGen = registry.getProviderGeneration("live-p");
			runtime.providerRegistrations.set("live-p", { config: initialConfig, generation: extGen });
			expect(runner.getRegisteredProviders()).toEqual([{ name: "live-p", generation: extGen }]);
			registry.registerProvider("live-p", {
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:9/newer",
				apiKey: envRef,
				models: [testModelDef("ext-newer")],
			});
			expect(registry.unregisterProvidersIfGenerationMatches(runner.getRegisteredProviders())).toEqual([]);
			expect(registry.find("live-p", "ext-newer")?.id).toBe("ext-newer");
		} finally {
			registry.unregisterProviders(["gen-p", "live-p"]);
		}
	});

	it("preserves reset-before-merge on tx replay and keeps hidden handler order on metadata-only edits", () => {
		const resetApi = "sdk-reset-replay-api" as Api;
		const orderApi = "sdk-hidden-order-api" as Api;
		const envRef = ["$SDK", "ORDER", "REPLAY", "KEY"].join("_");
		const { hits, makeHandler, ctx, probe } = createStreamProbe(orderApi);
		const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
		try {
			registry.registerProvider("reset-p", {
				api: resetApi,
				streamSimple: makeHandler("base"),
				baseUrl: "http://127.0.0.1:9/base",
				apiKey: envRef,
				models: [testModelDef("base-m")],
			});
			const baseGen = registry.getProviderGeneration("reset-p");
			const txA = registry.beginProviderTransaction();
			expect(
				registry.unregisterProvidersIfGenerationMatches([{ name: "reset-p", generation: baseGen }], txA),
			).toEqual(["reset-p"]);
			registry.registerProviderInTransaction(
				"reset-p",
				{
					api: "openai-completions",
					baseUrl: "http://127.0.0.1:9/replaced",
					apiKey: envRef,
					models: [testModelDef("replaced-m")],
				},
				txA,
			);
			const txB = registry.beginProviderTransaction();
			registry.registerProviderInTransaction("reset-p", { headers: { "x-txb": "1" } }, txB);
			registry.commitProviderTransaction(txA);
			expect(getApiProvider(resetApi)).toBeUndefined();
			registry.rollbackProviderTransaction(txB);
			expect(getApiProvider(resetApi)).toBeUndefined();
			expect(registry.find("reset-p", "base-m")).toBeUndefined();
			expect(registry.find("reset-p", "replaced-m")?.id).toBe("replaced-m");

			// Metadata-only edit to hidden source A under B must not promote A above B (live or after rollback).
			registry.registerProvider("hidden-a", {
				api: orderApi,
				streamSimple: makeHandler("A"),
				baseUrl: "http://127.0.0.1:9/ha",
				apiKey: envRef,
				models: [testModelDef("ha-m")],
			});
			registry.registerProvider("active-b", {
				api: orderApi,
				streamSimple: makeHandler("B"),
				baseUrl: "http://127.0.0.1:9/ab",
				apiKey: envRef,
				models: [testModelDef("ab-m")],
			});
			const txMeta = registry.beginProviderTransaction();
			registry.registerProviderInTransaction("hidden-a", { headers: { "x-meta": "1" } }, txMeta);
			getApiProvider(orderApi)!.streamSimple(probe, ctx);
			expect(hits).toEqual(["B"]);
			registry.rollbackProviderTransaction(txMeta);
			getApiProvider(orderApi)!.streamSimple(probe, ctx);
			expect(hits).toEqual(["B", "B"]);
			registry.unregisterProviders(["active-b"]);
			getApiProvider(orderApi)!.streamSimple(probe, ctx);
			expect(hits).toEqual(["B", "B", "A"]);
		} finally {
			registry.unregisterProviders(["reset-p", "hidden-a", "active-b"]);
		}
	});

	it("preserves exact NBSP spelling in resolveExactOrNormalizedPath and DefaultResourceLoader.reload()", async () => {
		const root = makeTempDir("pi-sdk-nbsp-reload-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const extRoot = join(root, "exts");
		const trailingDir = join(extRoot, "plug\u00A0");
		const trimmedDir = join(extRoot, "plug");
		const soloTrailingDir = join(extRoot, "solo\u00A0");
		const nbspFile = join(extRoot, "mod\u00A0a.ts");
		const asciiFile = join(extRoot, "mod a.ts");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(trailingDir, { recursive: true });
		mkdirSync(trimmedDir, { recursive: true });
		mkdirSync(soloTrailingDir, { recursive: true });
		const toolExt = (name: string) =>
			`export default function (pi) { pi.registerTool({ name: ${JSON.stringify(name)}, label: "P", description: "P", parameters: { type: "object", properties: {} }, async execute() { return { content: [], details: {} }; } }); }`;
		writeFileSync(join(trailingDir, "index.ts"), toolExt("trailing_nbsp_tool"));
		writeFileSync(join(trimmedDir, "index.ts"), toolExt("trimmed_sibling_tool"));
		writeFileSync(join(soloTrailingDir, "index.ts"), toolExt("solo_trailing_tool"));
		writeFileSync(nbspFile, toolExt("exact_nbsp_file_tool"));
		writeFileSync(asciiFile, toolExt("ascii_sibling_file_tool"));

		expect(resolveExactOrNormalizedPath(nbspFile, cwd)).toBe(nbspFile);
		expect(resolveExactOrNormalizedPath(join(extRoot, "missing\u00A0a.ts"), cwd)).toBe(join(extRoot, "missing a.ts"));

		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			additionalExtensionPaths: [nbspFile, trailingDir, soloTrailingDir],
		});
		try {
			await loader.reload({ failOnExtensionErrors: true });
			expect(loader.getExtensions().errors).toEqual([]);
			const tools = loader.getExtensions().extensions.flatMap((ext) => [...ext.tools.keys()]);
			expect(tools).toContain("exact_nbsp_file_tool");
			expect(tools).not.toContain("ascii_sibling_file_tool");
			expect(tools).toContain("trailing_nbsp_tool");
			expect(tools).not.toContain("trimmed_sibling_tool");
			expect(tools).toContain("solo_trailing_tool");

			await rm(trailingDir, { recursive: true, force: true });
			await expect(loader.reload({ failOnExtensionErrors: true })).rejects.toThrow(/Extension path does not exist/);

			await loader.reload();
			const afterDelete = loader.getExtensions();
			expect(
				afterDelete.errors.some(
					(entry) => entry.path === trailingDir && /Extension path does not exist/.test(entry.error),
				),
			).toBe(true);
			const toolsAfterDelete = afterDelete.extensions.flatMap((ext) => [...ext.tools.keys()]);
			expect(toolsAfterDelete).not.toContain("trimmed_sibling_tool");
			expect(toolsAfterDelete).toContain("exact_nbsp_file_tool");
			expect(toolsAfterDelete).toContain("solo_trailing_tool");
			const discoverable = await loader.getDiscoverableExtensionPaths();
			expect(discoverable).not.toContain(trimmedDir);
			expect(discoverable).not.toContain(join(trimmedDir, "index.ts"));
		} finally {
			await loader.dispose();
		}
	});

	it("refuses reload instead of switching a deleted saved extension grant to a normalized sibling", async () => {
		const root = makeTempDir("pi-sdk-saved-grant-exact-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const extRoot = join(root, "exts");
		const nbspFile = join(extRoot, "mod\u00A0a.ts");
		const asciiFile = join(extRoot, "mod a.ts");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(extRoot, { recursive: true });
		const toolExt = (name: string) =>
			`export default function (pi) { pi.registerTool({ name: ${JSON.stringify(name)}, label: "P", description: "P", parameters: { type: "object", properties: {} }, async execute() { return { content: [], details: {} }; } }); }`;
		writeFileSync(nbspFile, toolExt("exact_nbsp_file_tool"));
		writeFileSync(asciiFile, toolExt("ascii_sibling_file_tool"));

		const settingsManager = SettingsManager.inMemory({
			resourceProfiles: {
				strict: { extensions: { allow: ["*"], block: [asciiFile] } },
			},
			activeResourceProfiles: ["strict"],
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
		});
		await loader.reload();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager,
			resourceLoader: loader,
			authStorage: AuthStorage.inMemory(),
			modelRegistry: ModelRegistry.inMemory(AuthStorage.inMemory()),
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
			executionLoopMode: "legacy_goal",
			systemOneEnabled: false,
		});
		try {
			await session.bindExtensions({ onError: () => {} });
			await session.loadExtensionLive(nbspFile);
			expect(loader.getExtensions().extensions.flatMap((ext) => [...ext.tools.keys()])).toContain(
				"exact_nbsp_file_tool",
			);
			unlinkSync(nbspFile);
			await expect(session.reload()).rejects.toThrow();
			expect(loader.getExtensions().extensions.flatMap((ext) => [...ext.tools.keys()])).not.toContain(
				"ascii_sibling_file_tool",
			);
		} finally {
			await session.disposeAndWait();
		}
	});

	it("rejects malformed file:// extension URLs before and after a valid live load without hanging disposal", async () => {
		const root = makeTempDir("pi-sdk-malformed-file-url-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const extRoot = join(root, "exts");
		const validFile = join(extRoot, "valid.ts");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(extRoot, { recursive: true });
		writeFileSync(
			validFile,
			`export default function (pi) { pi.registerTool({ name: "valid_after_malformed_tool", label: "P", description: "P", parameters: { type: "object", properties: {} }, async execute() { return { content: [], details: {} }; } }); }`,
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
			await expect(session.loadExtensionLive("file:///%ZZ")).rejects.toThrow();
			await session.loadExtensionLive(validFile);
			expect(loader.getExtensions().extensions.flatMap((ext) => [...ext.tools.keys()])).toContain(
				"valid_after_malformed_tool",
			);
			await expect(session.loadExtensionLive("file:///%ZZ")).rejects.toThrow();
		} finally {
			await session.disposeAndWait();
		}
	});

	it("preserves source-relative profile blocks during reconcileLoadedExtensions while keeping disabled entries discoverable", async () => {
		const root = makeTempDir("pi-sdk-reconcile-relblock-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const extDir = join(agentDir, "extensions");
		const privateFile = join(extDir, "private.ts");
		const publicFile = join(extDir, "public.ts");
		const disabledFile = join(extDir, "disabled.ts");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(extDir, { recursive: true });
		const toolExt = (name: string) =>
			`export default function (pi) { pi.registerTool({ name: ${JSON.stringify(name)}, label: "P", description: "P", parameters: { type: "object", properties: {} }, async execute() { return { content: [], details: {} }; } }); }`;

		const settingsManager = SettingsManager.inMemory({
			extensions: [`-${disabledFile}`],
			resourceProfiles: {
				relblock: { extensions: { allow: ["*"], block: ["extensions/private.ts", "pi-chat", "pi-collaboration"] } },
			},
			activeResourceProfiles: ["relblock"],
		});
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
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
			writeFileSync(privateFile, toolExt("private_ext_tool"));
			writeFileSync(publicFile, toolExt("public_ext_tool"));
			writeFileSync(disabledFile, toolExt("disabled_ext_tool"));
			const discoverable = await loader.getDiscoverableExtensionPaths();
			expect(discoverable).toContain(publicFile);
			expect(discoverable).toContain(privateFile);
			expect(discoverable).toContain(disabledFile);

			await session.reconcileLoadedExtensions();
			const tools = loader.getExtensions().extensions.flatMap((ext) => [...ext.tools.keys()]);
			expect(tools).toContain("public_ext_tool");
			expect(tools).not.toContain("private_ext_tool");
			expect(tools).not.toContain("disabled_ext_tool");
		} finally {
			await session.disposeAndWait();
		}
	});

	it("toggles source-relative configured extensions during reconcileLoadedExtensions while keeping inline extensions active", async () => {
		const root = makeTempDir("pi-sdk-reconcile-toggle-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const extDir = join(agentDir, "extensions");
		const privateFile = join(extDir, "private.ts");
		const publicFile = join(extDir, "public.ts");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(extDir, { recursive: true });
		const toolExt = (name: string) =>
			`export default function (pi) { pi.registerTool({ name: ${JSON.stringify(name)}, label: "P", description: "P", parameters: { type: "object", properties: {} }, async execute() { return { content: [], details: {} }; } }); }`;
		writeFileSync(privateFile, toolExt("private_ext_tool"));
		writeFileSync(publicFile, toolExt("public_ext_tool"));

		const settingsManager = SettingsManager.inMemory({
			extensions: ["extensions/private.ts"],
			resourceProfiles: {
				open: {
					extensions: { allow: ["*"], block: ["pi-chat", "pi-collaboration"] },
					tools: { allow: ["private_ext_tool", "public_ext_tool", "inline_tool"] },
				},
				blocked: {
					extensions: { allow: ["*"], block: ["extensions/private.ts", "pi-chat", "pi-collaboration"] },
					tools: { allow: ["private_ext_tool", "public_ext_tool", "inline_tool"] },
				},
			},
			activeResourceProfiles: ["open"],
		});
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "inline_tool",
						label: "P",
						description: "P",
						parameters: {
							type: "object",
							properties: {},
						} as unknown as Parameters<typeof pi.registerTool>[0]["parameters"],
						async execute() {
							return { content: [], details: {} };
						},
					});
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
			const loadedTools = () => loader.getExtensions().extensions.flatMap((ext) => [...ext.tools.keys()]);
			expect(loadedTools()).toContain("private_ext_tool");
			expect(loadedTools()).toContain("public_ext_tool");
			expect(loadedTools()).toContain("inline_tool");
			expect(session.getActiveToolNames()).toContain("private_ext_tool");
			expect(session.getActiveToolNames()).toContain("public_ext_tool");
			expect(session.getActiveToolNames()).toContain("inline_tool");
			expect(loader.getLoadedExtension(privateFile)?.sourceInfo.baseDir).toBe(agentDir);

			settingsManager.setActiveProfile("blocked", "global");
			await session.reconcileLoadedExtensions();
			expect(loadedTools()).not.toContain("private_ext_tool");
			expect(session.getActiveToolNames()).not.toContain("private_ext_tool");
			expect(loadedTools()).toContain("public_ext_tool");
			expect(loadedTools()).toContain("inline_tool");
			expect(session.getActiveToolNames()).toContain("public_ext_tool");
			expect(session.getActiveToolNames()).toContain("inline_tool");

			settingsManager.setActiveProfile("open", "global");
			await session.reconcileLoadedExtensions();
			expect(loadedTools()).toContain("private_ext_tool");
			expect(session.getActiveToolNames()).toContain("private_ext_tool");
			expect(loader.getLoadedExtension(privateFile)?.sourceInfo.baseDir).toBe(agentDir);

			settingsManager.setActiveProfile("blocked", "global");
			await session.reconcileLoadedExtensions();
			expect(loadedTools()).not.toContain("private_ext_tool");
			expect(session.getActiveToolNames()).not.toContain("private_ext_tool");
			expect(loadedTools()).toContain("public_ext_tool");
			expect(loadedTools()).toContain("inline_tool");
			expect(session.getActiveToolNames()).toContain("public_ext_tool");
			expect(session.getActiveToolNames()).toContain("inline_tool");
		} finally {
			await session.disposeAndWait();
		}
	});

	it("rolls back failed live reload atomically, keeps hidden order, retries restrictive reload, and survives external replacement", async () => {
		const root = makeTempDir("pi-sdk-live-reload-tx-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const apiName = "sdk-live-reload-order-api" as Api;
		const destApiName = "sdk-live-reload-dest-api" as Api;
		const envRef = ["$SDK", "LIVE", "RELOAD", "KEY"].join("_");
		const { hits, makeHandler, ctx, probe } = createStreamProbe(apiName);
		const destProbe = { ...probe, api: destApiName };

		let includeExt = true;
		let useCandidateHandler = false;
		let failOnStart = false;
		let replaceExternally = false;
		let refreshInStart = false;
		let mutateViaCtxInStart = false;
		let registerCtxOnSuccess = false;
		let ctxSnapshotPresence: { create: boolean; restore: boolean } | undefined;
		const authStorage = AuthStorage.inMemory();
		const modelRegistry = ModelRegistry.inMemory(authStorage);
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [
				(pi) => {
					if (includeExt) {
						pi.registerProvider("ext-reload-p", {
							api: apiName,
							streamSimple: makeHandler(useCandidateHandler ? "candidate" : "old"),
							baseUrl: "http://127.0.0.1:9/ext",
							apiKey: envRef,
							models: [testModelDef("ext-v1")],
						});
					}
					pi.on("session_start", (event, extCtx) => {
						if (event.reason !== "reload") return;
						if (refreshInStart) extCtx.modelRegistry.refresh();
						if (mutateViaCtxInStart) {
							ctxSnapshotPresence = {
								create: "createReloadSnapshot" in extCtx.modelRegistry,
								restore: "restoreReloadSnapshot" in extCtx.modelRegistry,
							};
							extCtx.modelRegistry.registerProvider("ctx-brand-new", {
								api: apiName,
								streamSimple: makeHandler("ctx-new"),
								baseUrl: "http://127.0.0.1:9/ctx-new",
								apiKey: envRef,
								models: [testModelDef("ctx-new-m")],
							});
							extCtx.modelRegistry.registerProvider("ext-reload-p", {
								api: apiName,
								streamSimple: makeHandler("ctx-overwrite"),
								baseUrl: "http://127.0.0.1:9/ctx-overwrite",
								apiKey: envRef,
								models: [testModelDef("ctx-overwrite-m")],
							});
							extCtx.modelRegistry.unregisterProvider("external-top");
							extCtx.modelRegistry.unregisterProviders(["external-top"]);
						}
						if (registerCtxOnSuccess && includeExt) {
							extCtx.modelRegistry.registerProvider("ctx-live-p", {
								api: apiName,
								streamSimple: makeHandler("ctx-live"),
								baseUrl: "http://127.0.0.1:9/ctx-live",
								apiKey: envRef,
								models: [testModelDef("ctx-live-m")],
							});
						}
						if (replaceExternally) {
							modelRegistry.registerProvider("ext-reload-p", {
								api: destApiName,
								baseUrl: "http://127.0.0.1:9/concurrent",
								apiKey: envRef,
								models: [testModelDef("ext-concurrent")],
							});
						}
						if (failOnStart) throw new Error("boom during start");
					});
				},
			],
		});
		await loader.reload();

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: loader,
			authStorage,
			modelRegistry,
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
			executionLoopMode: "legacy_goal",
			systemOneEnabled: false,
		});
		try {
			await session.bindExtensions({ onError: () => {} });
			const initialGen = modelRegistry.getProviderGeneration("ext-reload-p");
			modelRegistry.registerProvider("external-top", {
				api: apiName,
				streamSimple: makeHandler("top"),
				baseUrl: "http://127.0.0.1:9/top",
				apiKey: envRef,
				models: [testModelDef("top-m")],
			});
			getApiProvider(apiName)!.streamSimple(probe, ctx);
			expect(hits).toEqual(["top"]);

			// Fail reload after candidate bound with a distinct handler: receipt and hidden order must be restored.
			useCandidateHandler = true;
			failOnStart = true;
			await expect(session.reload()).rejects.toThrow(/boom during start/);
			expect(modelRegistry.find("ext-reload-p", "ext-v1")?.id).toBe("ext-v1");
			expect(modelRegistry.getProviderGeneration("ext-reload-p")).toBe(initialGen);
			getApiProvider(apiName)!.streamSimple(probe, ctx);
			expect(hits).toEqual(["top", "top"]);

			// Fail reload after session_start calls ctx.modelRegistry.refresh(): open tx and old handler position survive.
			refreshInStart = true;
			await expect(session.reload()).rejects.toThrow(/boom during start/);
			refreshInStart = false;
			expect(modelRegistry.find("ext-reload-p", "ext-v1")?.id).toBe("ext-v1");
			expect(modelRegistry.getProviderGeneration("ext-reload-p")).toBe(initialGen);
			getApiProvider(apiName)!.streamSimple(probe, ctx);
			expect(hits).toEqual(["top", "top", "top"]);
			// Confirm restored handler underneath external-top is "old", not "candidate".
			modelRegistry.unregisterProviders(["external-top"]);
			getApiProvider(apiName)!.streamSimple(probe, ctx);
			expect(hits).toEqual(["top", "top", "top", "old"]);
			modelRegistry.registerProvider("external-top", {
				api: apiName,
				streamSimple: makeHandler("top"),
				baseUrl: "http://127.0.0.1:9/top",
				apiKey: envRef,
				models: [testModelDef("top-m")],
			});

			// Fail reload after candidate session_start mutates providers through extCtx.modelRegistry.
			mutateViaCtxInStart = true;
			await expect(session.reload()).rejects.toThrow(/boom during start/);
			mutateViaCtxInStart = false;
			expect(ctxSnapshotPresence).toEqual({ create: false, restore: false });
			expect(modelRegistry.find("ctx-brand-new", "ctx-new-m")).toBeUndefined();
			expect(modelRegistry.find("ext-reload-p", "ext-v1")?.id).toBe("ext-v1");
			expect(modelRegistry.getProviderGeneration("ext-reload-p")).toBe(initialGen);
			expect(modelRegistry.find("external-top", "top-m")?.id).toBe("top-m");
			getApiProvider(apiName)!.streamSimple(probe, ctx);
			expect(hits.at(-1)).toBe("top");
			modelRegistry.unregisterProviders(["external-top"]);
			getApiProvider(apiName)!.streamSimple(probe, ctx);
			expect(hits.at(-1)).toBe("old");
			modelRegistry.registerProvider("external-top", {
				api: apiName,
				streamSimple: makeHandler("top"),
				baseUrl: "http://127.0.0.1:9/top",
				apiKey: envRef,
				models: [testModelDef("top-m")],
			});

			// Successful reload registering a provider via extCtx.modelRegistry, then restrictive reload retiring both.
			registerCtxOnSuccess = true;
			includeExt = true;
			failOnStart = false;
			useCandidateHandler = false;
			await session.reload();
			registerCtxOnSuccess = false;
			expect(modelRegistry.find("ctx-live-p", "ctx-live-m")?.id).toBe("ctx-live-m");

			// Retry restrictive reload: restored receipt still matches so both providers are cleanly retired.
			includeExt = false;
			await session.reload();
			expect(modelRegistry.find("ctx-live-p", "ctx-live-m")).toBeUndefined();
			expect(modelRegistry.find("ext-reload-p", "ext-v1")).toBeUndefined();
			expect(modelRegistry.find("external-top", "top-m")?.id).toBe("top-m");

			// Re-add extension provider with "old", then verify concurrent external write changing API without
			// streamSimple during a failing candidate reload dispatches destApiName to "old", never "candidate".
			includeExt = true;
			await session.reload();
			expect(modelRegistry.find("ext-reload-p", "ext-v1")?.id).toBe("ext-v1");
			useCandidateHandler = true;
			failOnStart = true;
			replaceExternally = true;
			await expect(session.reload()).rejects.toThrow(/boom during start/);
			expect(modelRegistry.find("ext-reload-p", "ext-concurrent")?.id).toBe("ext-concurrent");
			expect(modelRegistry.find("ext-reload-p", "ext-v1")).toBeUndefined();
			getApiProvider(destApiName)!.streamSimple(destProbe, ctx);
			expect(hits.at(-1)).toBe("old");
		} finally {
			modelRegistry.unregisterProviders(["ext-reload-p", "external-top", "ctx-brand-new", "ctx-live-p"]);
			await session.disposeAndWait();
		}
	});

	it("rejects provider registrations and unguarded unregistrations from a retiring runner during shutdown", async () => {
		const root = makeTempDir("pi-sdk-retiring-runner-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const apiName = "sdk-retiring-provider-api" as Api;
		const envRef = ["$SDK", "RETIRING", "KEY"].join("_");
		const { hits, makeHandler, ctx, probe } = createStreamProbe(apiName);
		const authStorage = AuthStorage.inMemory();
		const modelRegistry = ModelRegistry.inMemory(authStorage);
		let phase: "old" | "candidate" = "old";
		const shutdownAttempts: string[] = [];
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [
				(pi) => {
					const myPhase = phase;
					pi.registerProvider("ext-reload-p", {
						api: apiName,
						streamSimple: makeHandler(myPhase),
						baseUrl: `http://127.0.0.1:9/${myPhase}`,
						apiKey: envRef,
						models: [testModelDef(`m-${myPhase}`)],
					});
					if (myPhase === "candidate") {
						pi.registerProvider("candidate-only-p", {
							api: "openai-completions",
							baseUrl: "http://127.0.0.1:9/candidate-only",
							apiKey: envRef,
							models: [testModelDef("cand-only-m")],
						});
					}
					pi.on("session_shutdown", (_event, extCtx) => {
						if (myPhase !== "old") return;
						try {
							pi.registerProvider("ext-reload-p", {
								api: apiName,
								streamSimple: makeHandler("retiring"),
								baseUrl: "http://127.0.0.1:9/retiring",
								apiKey: envRef,
								models: [testModelDef("m-retiring")],
							});
							shutdownAttempts.push("overwrite-succeeded");
						} catch {
							shutdownAttempts.push("overwrite-rejected");
						}
						try {
							pi.registerProvider("retiring-orphan", {
								api: "openai-completions",
								baseUrl: "http://127.0.0.1:9/orphan",
								apiKey: envRef,
								models: [testModelDef("orphan-m")],
							});
							shutdownAttempts.push("orphan-succeeded");
						} catch {
							shutdownAttempts.push("orphan-rejected");
						}
						pi.unregisterProvider("candidate-only-p");
						shutdownAttempts.push(
							`ctx-snapshot:${"createReloadSnapshot" in extCtx.modelRegistry || "restoreReloadSnapshot" in extCtx.modelRegistry}`,
						);
						try {
							extCtx.modelRegistry.registerProvider("ext-reload-p", {
								api: apiName,
								streamSimple: makeHandler("retiring-ctx"),
								baseUrl: "http://127.0.0.1:9/retiring-ctx",
								apiKey: envRef,
								models: [testModelDef("m-retiring-ctx")],
							});
							shutdownAttempts.push("ctx-overwrite-succeeded");
						} catch {
							shutdownAttempts.push("ctx-overwrite-rejected");
						}
						try {
							extCtx.modelRegistry.registerProvider("retiring-orphan-ctx", {
								api: "openai-completions",
								baseUrl: "http://127.0.0.1:9/orphan-ctx",
								apiKey: envRef,
								models: [testModelDef("orphan-ctx-m")],
							});
							shutdownAttempts.push("ctx-orphan-succeeded");
						} catch {
							shutdownAttempts.push("ctx-orphan-rejected");
						}
						extCtx.modelRegistry.unregisterProvider("candidate-only-p");
						extCtx.modelRegistry.unregisterProviders(["candidate-only-p", "ext-reload-p"]);
					});
				},
			],
		});
		await loader.reload();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: loader,
			authStorage,
			modelRegistry,
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
			executionLoopMode: "legacy_goal",
			systemOneEnabled: false,
		});
		try {
			await session.bindExtensions({ onError: () => {} });
			phase = "candidate";
			await session.reload();
			expect(shutdownAttempts).toEqual([
				"overwrite-rejected",
				"orphan-rejected",
				"ctx-snapshot:false",
				"ctx-overwrite-rejected",
				"ctx-orphan-rejected",
			]);
			expect(modelRegistry.find("ext-reload-p", "m-candidate")?.id).toBe("m-candidate");
			expect(modelRegistry.find("candidate-only-p", "cand-only-m")?.id).toBe("cand-only-m");
			expect(modelRegistry.find("retiring-orphan", "orphan-m")).toBeUndefined();
			expect(modelRegistry.find("retiring-orphan-ctx", "orphan-ctx-m")).toBeUndefined();
			getApiProvider(apiName)!.streamSimple(probe, ctx);
			expect(hits).toEqual(["candidate"]);
		} finally {
			modelRegistry.unregisterProviders([
				"ext-reload-p",
				"candidate-only-p",
				"retiring-orphan",
				"retiring-orphan-ctx",
			]);
			await session.disposeAndWait();
		}
	});

	it("guards live unload against deleting another extension's provider or a newer external owner", () => {
		const root = makeTempDir("pi-sdk-live-unload-");
		const envRef = ["$SDK", "UNLOAD", "KEY"].join("_");
		const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
		const runtime = createExtensionRuntime();
		const runner = new ExtensionRunner(
			[],
			runtime,
			root,
			SessionManager.inMemory(ownerSessionStorageRoots(join(root, "agent")), root),
			registry,
		);
		const noop = () => {};
		runner.bindCore(
			{
				sendMessage: noop,
				sendUserMessage: noop,
				appendEntry: noop,
				queueSessionMutation: noop,
				setSessionName: noop,
				getSessionName: () => undefined,
				setLabel: noop,
				getActiveTools: () => [],
				getAllTools: () => [],
				setActiveTools: noop,
				getCommands: () => [],
				setModel: async () => false,
				getThinkingLevel: () => "off",
				setThinkingLevel: noop,
				getExternalResourceRoots: () => [],
				getEffectiveResourceProfile: () => ({ allow: [], block: [] }),
				registerMemoryProvider: noop,
				registerContextMemoryProvider: noop,
				reportSpawnedUsage: () => undefined,
				reportManagedLane: noop,
				getHandoffPersonaGuidance: () => undefined,
				projectKnowledgeForHandoff: () => ({ ok: false, reason: "test" }),
			} as unknown as Parameters<ExtensionRunner["bindCore"]>[0],
			{
				getModel: () => undefined,
				isIdle: () => true,
				getSignal: () => undefined,
				abort: noop,
				hasPendingMessages: () => false,
				shutdown: noop,
				getContextUsage: () => undefined,
				compact: noop,
				reload: async () => {},
				getSystemPrompt: () => "",
			} as unknown as Parameters<ExtensionRunner["bindCore"]>[1],
		);
		try {
			const extConfig = {
				api: "openai-completions" as const,
				baseUrl: "http://127.0.0.1:9/ext-a",
				apiKey: envRef,
				models: [testModelDef("owned-a")],
			};
			registry.registerProvider("owned-p", extConfig);
			const genA = registry.getProviderGeneration("owned-p");
			runtime.providerRegistrations.set("owned-p", {
				config: extConfig,
				extensionPath: "/ext/a.ts",
				generation: genA,
			});

			// Wrong extension caller must leave both provider and receipt untouched.
			runtime.unregisterProvider("owned-p", "/ext/b.ts");
			expect(registry.find("owned-p", "owned-a")?.id).toBe("owned-a");
			expect(runtime.providerRegistrations.has("owned-p")).toBe(true);

			// Newer external replacement must survive old owner's unload.
			registry.registerProvider("owned-p", {
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:9/external-new",
				apiKey: envRef,
				models: [testModelDef("external-new")],
			});
			runtime.unregisterProvider("owned-p", "/ext/a.ts");
			expect(registry.find("owned-p", "external-new")?.id).toBe("external-new");
			expect(runtime.providerRegistrations.has("owned-p")).toBe(false);
		} finally {
			registry.unregisterProviders(["owned-p"]);
		}
	});

	it("replays interleaved chronological transactions and preserves moved API handler ordering on rollback", () => {
		const apiX = "sdk-move-api-x" as Api;
		const apiY = "sdk-move-api-y" as Api;
		const envRef = ["$SDK", "CHRONO", "KEY"].join("_");
		const { hits, makeHandler, ctx, probe: probeY } = createStreamProbe(apiY);
		const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
		try {
			// Interleaved: txA remove, txB register, txA headers, txC meta.
			registry.registerProvider("ix-p", {
				api: apiX,
				streamSimple: makeHandler("base"),
				baseUrl: "http://127.0.0.1:9/base",
				apiKey: envRef,
				models: [testModelDef("base-m")],
			});
			const baseGen = registry.getProviderGeneration("ix-p");
			const txA = registry.beginProviderTransaction();
			expect(registry.unregisterProvidersIfGenerationMatches([{ name: "ix-p", generation: baseGen }], txA)).toEqual([
				"ix-p",
			]);
			const txB = registry.beginProviderTransaction();
			registry.registerProviderInTransaction(
				"ix-p",
				{
					api: "openai-completions",
					baseUrl: "http://127.0.0.1:9/b",
					apiKey: envRef,
					headers: { "x-b": "1" },
					models: [testModelDef("b-m")],
				},
				txB,
			);
			registry.registerProviderInTransaction("ix-p", { headers: { "x-a": "1" } }, txA);
			const txC = registry.beginProviderTransaction();
			registry.registerProviderInTransaction("ix-p", { headers: { "x-c": "1" } }, txC);

			// Rolling back txC preserves B + A.headers.
			registry.rollbackProviderTransaction(txC);
			expect(registry.find("ix-p", "b-m")?.id).toBe("b-m");
			expect(registry.getRegisteredProviderConfig("ix-p")?.headers).toEqual({ "x-a": "1" });

			// Rolling back txA preserves base + B (restoring base streamSimple and B's headers, dropping A's headers).
			registry.rollbackProviderTransaction(txA);
			const afterA = registry.getRegisteredProviderConfig("ix-p");
			expect(afterA?.streamSimple).toBeDefined();
			expect(afterA?.headers).toEqual({ "x-b": "1" });
			expect(registry.find("ix-p", "b-m")?.id).toBe("b-m");

			// Cross-API move: A on X -> txA moves A to Y -> B registers on Y -> txB edits A headers -> rollback txB keeps B active.
			registry.registerProvider("move-a", {
				api: apiX,
				streamSimple: makeHandler("A"),
				baseUrl: "http://127.0.0.1:9/ma",
				apiKey: envRef,
				models: [testModelDef("ma-m")],
			});
			const moveTxA = registry.beginProviderTransaction();
			registry.registerProviderInTransaction("move-a", { api: apiY }, moveTxA);
			registry.registerProvider("move-b", {
				api: apiY,
				streamSimple: makeHandler("B"),
				baseUrl: "http://127.0.0.1:9/mb",
				apiKey: envRef,
				models: [testModelDef("mb-m")],
			});
			const moveTxB = registry.beginProviderTransaction();
			registry.registerProviderInTransaction("move-a", { headers: { "x-m": "1" } }, moveTxB);
			getApiProvider(apiY)!.streamSimple(probeY, ctx);
			expect(hits).toEqual(["B"]);
			registry.rollbackProviderTransaction(moveTxB);
			getApiProvider(apiY)!.streamSimple(probeY, ctx);
			expect(hits).toEqual(["B", "B"]);
			registry.unregisterProviders(["move-b"]);
			getApiProvider(apiY)!.streamSimple(probeY, ctx);
			expect(hits).toEqual(["B", "B", "A"]);
		} finally {
			registry.unregisterProviders(["ix-p", "move-a", "move-b"]);
		}
	});

	it("tracks binding-owner positions across metadata edits and cloned OAuth replacements", () => {
		const apiX = "sdk-owner-pos-api-x" as Api;
		const apiY = "sdk-owner-pos-api-y" as Api;
		const oauthId = "sdk-cloned-oauth-owner";
		const envRef = ["$SDK", "OWNER", "POS", "KEY"].join("_");
		const { hits, makeHandler, ctx, probe } = createStreamProbe(apiX);
		const probeY = { ...probe, api: apiY };
		const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
		const otherRegistry = ModelRegistry.inMemory(AuthStorage.inMemory());
		const makeOAuth = (name: string) => ({
			name,
			login: async () => ({ type: "oauth" as const, access: name, refresh: name, expires: 0 }),
			refreshToken: async (cred: { access: string; refresh: string; expires: number }) => cred,
			getApiKey: () => name,
		});
		try {
			// (a) Q shadows P on X; A replaces P's stream on X, then B and C edit metadata only.
			// Rolling back A while B and C remain live restores P's original stream behind Q.
			registry.registerProvider("owner-p", {
				api: apiX,
				streamSimple: makeHandler("P-base"),
				baseUrl: "http://127.0.0.1:9/p",
				apiKey: envRef,
				models: [testModelDef("p-m")],
			});
			registry.registerProvider("owner-q", {
				api: apiX,
				streamSimple: makeHandler("Q"),
				baseUrl: "http://127.0.0.1:9/q",
				apiKey: envRef,
				models: [testModelDef("q-m")],
			});
			const txA = registry.beginProviderTransaction();
			registry.registerProviderInTransaction("owner-p", { api: apiX, streamSimple: makeHandler("P-A") }, txA);
			const txB = registry.beginProviderTransaction();
			registry.registerProviderInTransaction("owner-p", { headers: { "x-b": "1" } }, txB);
			const txC = registry.beginProviderTransaction();
			registry.registerProviderInTransaction("owner-p", { headers: { "x-c": "1" } }, txC);
			getApiProvider(apiX)!.streamSimple(probe, ctx);
			expect(hits).toEqual(["P-A"]);

			registry.rollbackProviderTransaction(txA);
			getApiProvider(apiX)!.streamSimple(probe, ctx);
			expect(hits).toEqual(["P-A", "Q"]);
			registry.unregisterProviders(["owner-q"]);
			getApiProvider(apiX)!.streamSimple(probe, ctx);
			expect(hits).toEqual(["P-A", "Q", "P-base"]);
			registry.unregisterProviders(["owner-p"]);

			// (b) Same-function promotion rollback: P registers baseStream, Q shadows P, txA re-registers P
			// with the exact same baseStream, then txB edits headers only. Rolling back txA restores Q while
			// keeping txB's headers, and unregistering Q still dispatches baseStream.
			const baseStream = makeHandler("P-same-base");
			registry.registerProvider("same-p", {
				api: apiX,
				streamSimple: baseStream,
				baseUrl: "http://127.0.0.1:9/same-p",
				apiKey: envRef,
				models: [testModelDef("same-p-m")],
			});
			registry.registerProvider("same-q", {
				api: apiX,
				streamSimple: makeHandler("same-Q"),
				baseUrl: "http://127.0.0.1:9/same-q",
				apiKey: envRef,
				models: [testModelDef("same-q-m")],
			});
			const sameTxA = registry.beginProviderTransaction();
			registry.registerProviderInTransaction("same-p", { api: apiX, streamSimple: baseStream }, sameTxA);
			const sameTxB = registry.beginProviderTransaction();
			registry.registerProviderInTransaction("same-p", { headers: { "x-same-b": "1" } }, sameTxB);
			hits.length = 0;
			getApiProvider(apiX)!.streamSimple(probe, ctx);
			expect(hits).toEqual(["P-same-base"]);

			registry.rollbackProviderTransaction(sameTxA);
			getApiProvider(apiX)!.streamSimple(probe, ctx);
			expect(hits).toEqual(["P-same-base", "same-Q"]);
			expect(registry.getRegisteredProviderConfig("same-p")?.headers).toEqual({ "x-same-b": "1" });
			registry.unregisterProviders(["same-q"]);
			getApiProvider(apiX)!.streamSimple(probe, ctx);
			expect(hits).toEqual(["P-same-base", "same-Q", "P-same-base"]);

			// (c) Move-to-external-move chronological reservation: P starts on X, txA moves P to Y, Q0 registers
			// on Y, an external write repeats api: Y without streamSimple plus a header, then Q1 registers on Y.
			// Rolling back txA keeps Q1 on top and preserves the external header; unregistering Q1 dispatches
			// P-move-base (above Q0, never P-move-A), and unregistering P dispatches Q0.
			registry.registerProvider("move-ext-p", {
				api: apiX,
				streamSimple: makeHandler("P-move-base"),
				baseUrl: "http://127.0.0.1:9/move-ext-p",
				apiKey: envRef,
				models: [testModelDef("move-ext-p-m")],
			});
			const moveExtTxA = registry.beginProviderTransaction();
			registry.registerProviderInTransaction(
				"move-ext-p",
				{ api: apiY, streamSimple: makeHandler("P-move-A") },
				moveExtTxA,
			);
			registry.registerProvider("move-ext-q0", {
				api: apiY,
				streamSimple: makeHandler("Q0"),
				baseUrl: "http://127.0.0.1:9/move-ext-q0",
				apiKey: envRef,
				models: [testModelDef("move-ext-q0-m")],
			});
			registry.registerProvider("move-ext-p", { api: apiY, headers: { "x-ext-move": "1" } });
			registry.registerProvider("move-ext-q1", {
				api: apiY,
				streamSimple: makeHandler("Q1"),
				baseUrl: "http://127.0.0.1:9/move-ext-q1",
				apiKey: envRef,
				models: [testModelDef("move-ext-q1-m")],
			});
			hits.length = 0;
			registry.rollbackProviderTransaction(moveExtTxA);
			getApiProvider(apiY)!.streamSimple(probeY, ctx);
			expect(hits).toEqual(["Q1"]);
			expect(registry.getRegisteredProviderConfig("move-ext-p")?.headers).toEqual({ "x-ext-move": "1" });
			registry.unregisterProviders(["move-ext-q1"]);
			getApiProvider(apiY)!.streamSimple(probeY, ctx);
			expect(hits).toEqual(["Q1", "P-move-base"]);
			registry.unregisterProviders(["move-ext-p"]);
			getApiProvider(apiY)!.streamSimple(probeY, ctx);
			expect(hits).toEqual(["Q1", "P-move-base", "Q0"]);

			// (d) Cloned OAuth: A writes OAuth1 + inherited header, B writes OAuth2, another registry R registers
			// OAuth3 after B. Rolling back A drops the inherited header and keeps B behind R instead of above R.
			const oTxA = registry.beginProviderTransaction();
			registry.registerProviderInTransaction(
				oauthId,
				{ oauth: makeOAuth("oauth1"), headers: { "x-oa": "1" } },
				oTxA,
			);
			const oTxB = registry.beginProviderTransaction();
			registry.registerProviderInTransaction(oauthId, { oauth: makeOAuth("oauth2") }, oTxB);
			otherRegistry.registerProvider(oauthId, { oauth: makeOAuth("oauth3") });
			expect(getOAuthProvider(oauthId)?.name).toBe("oauth3");
			expect(registry.getRegisteredProviderConfig(oauthId)?.headers).toEqual({ "x-oa": "1" });

			registry.rollbackProviderTransaction(oTxA);
			expect(registry.getRegisteredProviderConfig(oauthId)?.headers).toBeUndefined();
			expect(getOAuthProvider(oauthId)?.name).toBe("oauth3");
			otherRegistry.unregisterProviders([oauthId]);
			expect(getOAuthProvider(oauthId)?.name).toBe("oauth2");
		} finally {
			registry.unregisterProviders([
				"owner-p",
				"owner-q",
				"same-p",
				"same-q",
				"move-ext-p",
				"move-ext-q0",
				"move-ext-q1",
				oauthId,
			]);
			otherRegistry.unregisterProviders([oauthId]);
		}
	});

	it("exposes required SDK jiti subpath aliases strictly before their package roots", () => {
		const aiSubpaths = Object.keys(PI_AI_EXTENSION_SUBPATHS);
		expect(aiSubpaths).toContain("timer-port");
		expect(aiSubpaths).toContain("history-work");
		expect(aiSubpaths).toContain("value-guards");
		expect(aiSubpaths).toContain("command-code-catalog");
		const tuiSubpaths = Object.keys(PI_TUI_EXTENSION_SUBPATHS);
		expect(tuiSubpaths).toContain("terminal-raw-mode");

		const aliases = extensionModuleAliases<string>({
			agent: "agent",
			core: "core",
			ai: "ai",
			tui: "tui",
			coreSubpaths: {},
			aiSubpaths: PI_AI_EXTENSION_SUBPATHS,
			tuiSubpaths: PI_TUI_EXTENSION_SUBPATHS,
			typebox: "typebox",
			compile: "typebox/compile",
			value: "typebox/value",
		});
		const keys = Object.keys(aliases);
		for (const scope of ["@caupulican", "@earendil-works", "@mariozechner"]) {
			const aiRoot = keys.indexOf(`${scope}/pi-ai`);
			expect(aiRoot).toBeGreaterThan(-1);
			for (const sub of aiSubpaths) {
				const idx = keys.indexOf(`${scope}/pi-ai/${sub}`);
				expect(idx).toBeGreaterThanOrEqual(0);
				expect(idx).toBeLessThan(aiRoot);
			}
			const tuiRoot = keys.indexOf(`${scope}/pi-tui`);
			expect(tuiRoot).toBeGreaterThan(-1);
			for (const sub of tuiSubpaths) {
				const idx = keys.indexOf(`${scope}/pi-tui/${sub}`);
				expect(idx).toBeGreaterThanOrEqual(0);
				expect(idx).toBeLessThan(tuiRoot);
			}
		}
		for (const name of ["typebox", "@sinclair/typebox"]) {
			const root = keys.indexOf(name);
			expect(root).toBeGreaterThan(-1);
			expect(keys.indexOf(`${name}/compile`)).toBeGreaterThanOrEqual(0);
			expect(keys.indexOf(`${name}/compile`)).toBeLessThan(root);
			expect(keys.indexOf(`${name}/value`)).toBeGreaterThanOrEqual(0);
			expect(keys.indexOf(`${name}/value`)).toBeLessThan(root);
		}
	});

	it("revokes project extensions on trust or projectContextFiles loss and refreshes tool-only profiles in reconcileLoadedExtensions", async () => {
		const root = makeTempDir("pi-sdk-reconcile-trust-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const projectExtDir = join(cwd, ".pi", "extensions");
		const projectFile = join(projectExtDir, "proj.ts");
		mkdirSync(projectExtDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			projectFile,
			`export default function (pi) { pi.registerTool({ name: "proj_revoked_tool", label: "P", description: "P", parameters: { type: "object", properties: {} }, async execute() { return { content: [], details: {} }; } }); }`,
		);
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				projectContextFiles: "on-demand",
				resourceProfiles: {
					projallow: {
						extensions: { allow: ["*"], block: ["pi-chat", "pi-collaboration"] },
						tools: { allow: ["proj_revoked_tool"] },
					},
				},
				activeResourceProfiles: ["projallow"],
			}),
		);

		// Part 1: revoking projectContextFiles unloads the live project extension and reload does not re-import it.
		{
			const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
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
				await session.loadExtensionLive(projectFile);
				expect(loader.getExtensions().extensions.flatMap((ext) => [...ext.tools.keys()])).toContain(
					"proj_revoked_tool",
				);
				expect(session.getActiveToolNames()).toContain("proj_revoked_tool");

				settingsManager.setProjectContextFiles("off", "global");
				await session.reconcileLoadedExtensions();
				expect(loader.getExtensions().extensions.flatMap((ext) => [...ext.tools.keys()])).not.toContain(
					"proj_revoked_tool",
				);
				expect(session.getActiveToolNames()).not.toContain("proj_revoked_tool");

				await session.reload();
				expect(loader.getExtensions().extensions.flatMap((ext) => [...ext.tools.keys()])).not.toContain(
					"proj_revoked_tool",
				);
			} finally {
				await session.disposeAndWait();
			}
		}

		// Part 2: revoking projectTrusted unloads the live project extension and reload does not re-import it.
		{
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					projectContextFiles: "on-demand",
					resourceProfiles: {
						projallow: {
							extensions: { allow: ["*"], block: ["pi-chat", "pi-collaboration"] },
							tools: { allow: ["proj_revoked_tool"] },
						},
					},
					activeResourceProfiles: ["projallow"],
				}),
			);
			const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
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
				await session.loadExtensionLive(projectFile);
				expect(loader.getExtensions().extensions.flatMap((ext) => [...ext.tools.keys()])).toContain(
					"proj_revoked_tool",
				);

				settingsManager.setProjectTrusted(false);
				await session.reconcileLoadedExtensions();
				expect(loader.getExtensions().extensions.flatMap((ext) => [...ext.tools.keys()])).not.toContain(
					"proj_revoked_tool",
				);
				expect(session.getActiveToolNames()).not.toContain("proj_revoked_tool");

				await session.reload();
				expect(loader.getExtensions().extensions.flatMap((ext) => [...ext.tools.keys()])).not.toContain(
					"proj_revoked_tool",
				);
			} finally {
				await session.disposeAndWait();
			}
		}

		// Part 3: switching between profiles with identical extensions but different tools refreshes _toolProfileFilter immediately.
		{
			const settingsManager = SettingsManager.inMemory({
				resourceProfiles: {
					"all-tools": {
						extensions: { allow: ["*"], block: ["pi-chat", "pi-collaboration"] },
						tools: { allow: ["*"] },
					},
					"block-one": {
						extensions: { allow: ["*"], block: ["pi-chat", "pi-collaboration"] },
						tools: { allow: ["*"], block: ["ext_vis_tool", "ext_vis_cmd"] },
					},
				},
				activeResourceProfiles: ["all-tools"],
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
						const params = {
							type: "object",
							properties: {},
						} as unknown as Parameters<typeof pi.registerTool>[0]["parameters"];
						pi.registerTool({
							name: "ext_vis_tool",
							label: "Vis",
							description: "Vis",
							parameters: params,
							async execute() {
								return { content: [], details: {} };
							},
						});
						pi.registerTool({
							name: "ext_keep_tool",
							label: "Keep",
							description: "Keep",
							parameters: params,
							async execute() {
								return { content: [], details: {} };
							},
						});
						pi.registerCommand("ext_vis_cmd", { description: "Vis", async handler() {} });
						pi.registerCommand("ext_keep_cmd", { description: "Keep", async handler() {} });
					},
				],
			});
			await loader.reload();
			const authStorage = AuthStorage.inMemory();
			const { session, getExtensionRunner } = await createAgentSession({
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
				const allToolNames = () => session.getAllTools().map((t) => t.name);
				const cmdNames = () =>
					getExtensionRunner()
						.getRegisteredCommands()
						.map((c) => c.name);
				expect(allToolNames()).toContain("ext_vis_tool");
				expect(allToolNames()).toContain("ext_keep_tool");
				expect(session.getActiveToolNames()).toContain("ext_vis_tool");
				expect(cmdNames()).toContain("ext_vis_cmd");
				expect(cmdNames()).toContain("ext_keep_cmd");

				settingsManager.setActiveProfile("block-one", "global");
				await session.reconcileLoadedExtensions();
				expect(allToolNames()).not.toContain("ext_vis_tool");
				expect(session.getActiveToolNames()).not.toContain("ext_vis_tool");
				expect(cmdNames()).not.toContain("ext_vis_cmd");
				expect(allToolNames()).toContain("ext_keep_tool");
				expect(session.getActiveToolNames()).toContain("ext_keep_tool");
				expect(cmdNames()).toContain("ext_keep_cmd");

				settingsManager.setActiveProfile("all-tools", "global");
				await session.reconcileLoadedExtensions();
				expect(allToolNames()).toContain("ext_vis_tool");
				expect(session.getActiveToolNames()).toContain("ext_vis_tool");
				expect(cmdNames()).toContain("ext_vis_cmd");
			} finally {
				await session.disposeAndWait();
			}
		}
	});

	it("guards saved ctx.modelRegistry inside onDispose across filtered unloadExtensionLive and reload", async () => {
		const root = makeTempDir("pi-sdk-dispose-guard-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const extAFile = join(root, "ext-a.ts");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const envRef = ["$SDK", "DISPOSE", "KEY"].join("_");
		const hookKey = "__piSdkDisposeGuardOutcome__";
		const globals = globalThis as Record<string, unknown>;
		const outcomes: string[] = [];
		globals[hookKey] = outcomes;

		writeFileSync(
			extAFile,
			`export default function (pi) {
	let saved;
	pi.registerTool({
		name: "ext_a_dispose_tool",
		label: "A",
		description: "A",
		parameters: { type: "object", properties: {} },
		async execute() { return { content: [], details: {} }; },
	});
	pi.on("session_start", (_event, ctx) => {
		saved = ctx.modelRegistry;
	});
	pi.onDispose(() => {
		const out = globalThis[${JSON.stringify(hookKey)}];
		if (!saved) { out.push("missing-saved"); return; }
		for (const [label, fn] of [
			["register", () => saved.registerProvider("surviving-p", { api: "openai-completions", baseUrl: "http://127.0.0.1:9/bad", apiKey: ${JSON.stringify(envRef)}, models: [{ id: "bad-m", name: "bad-m", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16384, maxTokens: 4096 }] })],
			["unregister", () => saved.unregisterProvider("surviving-p")],
			["scope", () => saved.setProviderModelScope("surviving-p", [])],
		]) {
			try { fn(); out.push(label + "-succeeded"); } catch { out.push(label + "-rejected"); }
		}
	});
}`,
		);

		const settingsManager = SettingsManager.inMemory({
			resourceProfiles: {
				filtered: {
					extensions: { allow: ["*"], block: ["pi-chat", "pi-collaboration"] },
					tools: { allow: ["ext_a_dispose_tool", "ext_b_surviving_tool"] },
				},
			},
			activeResourceProfiles: ["filtered"],
		});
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
			extensionFactories: [
				(pi) => {
					pi.registerProvider("surviving-p", {
						api: "openai-completions",
						baseUrl: "http://127.0.0.1:9/surviving",
						apiKey: envRef,
						models: [testModelDef("surviving-m")],
					});
					pi.registerTool({
						name: "ext_b_surviving_tool",
						label: "B",
						description: "B",
						parameters: {
							type: "object",
							properties: {},
						} as unknown as Parameters<typeof pi.registerTool>[0]["parameters"],
						async execute() {
							return { content: [], details: {} };
						},
					});
				},
			],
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
			// Under an active tool profile filter, runtime extensions are shallow clones sharing disposers.
			await session.loadExtensionLive(extAFile);
			await session.unloadExtensionLive(extAFile);
			expect(outcomes).toEqual(["register-rejected", "unregister-rejected", "scope-rejected"]);
			expect(modelRegistry.find("surviving-p", "surviving-m")?.id).toBe("surviving-m");

			// Reload path: load extA again, then reload() retires extA while surviving-p stays registered.
			outcomes.length = 0;
			await session.loadExtensionLive(extAFile);
			await session.reload();
			expect(outcomes).toEqual(["register-rejected", "unregister-rejected", "scope-rejected"]);
			expect(modelRegistry.find("surviving-p", "surviving-m")?.id).toBe("surviving-m");
		} finally {
			delete globals[hookKey];
			modelRegistry.unregisterProviders(["surviving-p"]);
			await session.disposeAndWait();
		}
	});

	it("enforces owner-bound ctx.modelRegistry writes across withSession and createToolContext", async () => {
		const root = makeTempDir("pi-sdk-owner-writes-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const extAFile = join(root, "ext-a.ts");
		const extBFile = join(root, "ext-b.ts");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const envRef = ["$SDK", "OWNER", "WRITES", "KEY"].join("_");
		const modelJson = (id: string) =>
			JSON.stringify({
				id,
				name: id,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 16384,
				maxTokens: 4096,
			});
		writeFileSync(
			extAFile,
			`export default function (pi) {
	pi.registerTool({
		name: "ext_tool_owner_test",
		label: "A",
		description: "A",
		parameters: { type: "object", properties: {} },
		async execute() { return { content: [], details: {} }; },
	});
}`,
		);
		writeFileSync(
			extBFile,
			`export default function (pi) {
	pi.registerProvider("ext-b-owned-p", {
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:9/ext-b",
		apiKey: ${JSON.stringify(envRef)},
		models: [${modelJson("b-m")}],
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
		const bindRuntime = () =>
			runtime.session.bindExtensions({
				onError: () => {},
				commandContextActions: headlessCommandActions(runtime, () => runtime.session),
			});
		const assertReadOnlyRegistry = (reg: ModelRegistry, expectedError: RegExp = /owner/i) => {
			expect(reg.find("ext-b-owned-p", "b-m")?.id).toBe("b-m");
			expect(() =>
				reg.registerProvider("unowned-p", {
					api: "openai-completions",
					baseUrl: "http://127.0.0.1:9/unowned",
					apiKey: envRef,
					models: [testModelDef("u-m")],
				}),
			).toThrow(expectedError);
			expect(() => reg.unregisterProvider("ext-b-owned-p")).toThrow(expectedError);
			expect(() => reg.setProviderModelScope("ext-b-owned-p", [])).toThrow(expectedError);
		};
		try {
			await bindRuntime();
			// (1) createToolContext: extension tool can register/unregister its own provider; native/unowned tool is read-only.
			const runner = runtime.extensionRunner;
			const registeredExtTool = runner
				.getAllRegisteredTools()
				.find((t) => t.definition.name === "ext_tool_owner_test");
			expect(registeredExtTool).toBeDefined();
			const extToolCtx = runner.createToolContext(registeredExtTool!);
			extToolCtx.modelRegistry.registerProvider("tool-owned-p", {
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:9/tool",
				apiKey: envRef,
				models: [testModelDef("tm")],
			});
			expect(modelRegistry.find("tool-owned-p", "tm")?.id).toBe("tm");
			extToolCtx.modelRegistry.unregisterProvider("tool-owned-p");
			expect(modelRegistry.find("tool-owned-p", "tm")).toBeUndefined();

			const nativeToolCtx = runner.createToolContext({
				definition: {
					name: "native_unowned_tool",
					label: "Native",
					description: "Native",
					parameters: {
						type: "object",
						properties: {},
					} as unknown as NonNullable<typeof registeredExtTool>["definition"]["parameters"],
					async execute() {
						return { content: [], details: {} };
					},
				},
				sourceInfo: { path: "<native>", source: "builtin", scope: "temporary", origin: "top-level" },
			});
			assertReadOnlyRegistry(nativeToolCtx.modelRegistry as unknown as ModelRegistry);

			// (2) Extension A in withSession cannot unregister B's provider, and its own registration unloads cleanly with A.
			const cmdCtxA = runtime.extensionRunner.createCommandContext(extAFile);
			await cmdCtxA.newSession({
				withSession: async (newCtx) => {
					newCtx.modelRegistry.unregisterProvider("ext-b-owned-p");
					expect(modelRegistry.find("ext-b-owned-p", "b-m")?.id).toBe("b-m");
					newCtx.modelRegistry.registerProvider("ext-a-ws-p", {
						api: "openai-completions",
						baseUrl: "http://127.0.0.1:9/a-ws",
						apiKey: envRef,
						models: [testModelDef("a-ws-m")],
					});
				},
			});
			expect(modelRegistry.find("ext-a-ws-p", "a-ws-m")?.id).toBe("a-ws-m");
			await bindRuntime();
			await runtime.session.unloadExtensionLive(extAFile);
			expect(modelRegistry.find("ext-a-ws-p", "a-ws-m")).toBeUndefined();
			expect(modelRegistry.find("ext-b-owned-p", "b-m")?.id).toBe("b-m");

			// (3) Host runtime.newSession({ withSession }) has no extension owner: reads work, writes throw.
			includeExtA = true;
			await runtime.newSession({
				withSession: async (newCtx) => {
					assertReadOnlyRegistry(newCtx.modelRegistry as unknown as ModelRegistry);
				},
			});
			await bindRuntime();

			// (4) Extension A calling newSession({ withSession }) when A is excluded in the new session: reads work, writes throw.
			includeExtA = false;
			const cmdCtxA2 = runtime.extensionRunner.createCommandContext(extAFile);
			await cmdCtxA2.newSession({
				withSession: async (newCtx) => {
					assertReadOnlyRegistry(newCtx.modelRegistry as unknown as ModelRegistry, /no longer active/i);
				},
			});
		} finally {
			modelRegistry.unregisterProviders(["ext-a-ws-p", "ext-b-owned-p", "tool-owned-p", "unowned-p"]);
			await runtime.dispose();
		}
	});

	it("rolls back provider model scope changes while preserving concurrent external writes and guarding retiring runners", async () => {
		const root = makeTempDir("pi-sdk-scope-tx-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const envRef = ["$SDK", "SCOPE", "TX", "KEY"].join("_");
		const authStorage = AuthStorage.inMemory();
		const modelRegistry = ModelRegistry.inMemory(authStorage);

		let phase: "old" | "failed-candidate" | "candidate" = "old";
		let failOnReloadStart = false;
		let externalScopeWriteDuringReload = false;
		const failedCandidateDisposeAttempts: string[] = [];
		const retiringScopeAttempts: string[] = [];
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [
				(pi) => {
					const myPhase = phase;
					let savedRegistry: { setProviderModelScope: (p: string, ids: string[] | undefined) => void } | undefined;
					pi.registerProvider("scope-tx-p", {
						api: "openai-completions",
						baseUrl: `http://127.0.0.1:9/scope-${myPhase}`,
						apiKey: envRef,
						models: [testModelDef("m1"), testModelDef("m2")],
					});
					pi.on("session_start", (event, extCtx) => {
						savedRegistry = extCtx.modelRegistry;
						if (event.reason !== "reload" || !failOnReloadStart) return;
						extCtx.modelRegistry.setProviderModelScope("scope-tx-p", []);
						if (externalScopeWriteDuringReload) {
							modelRegistry.setProviderModelScope("scope-tx-p", ["m2"]);
						}
						throw new Error("scope reload boom");
					});
					pi.on("session_shutdown", (_event, extCtx) => {
						if (myPhase !== "old") return;
						try {
							extCtx.modelRegistry.setProviderModelScope("scope-tx-p", []);
							retiringScopeAttempts.push("shutdown-succeeded");
						} catch {
							retiringScopeAttempts.push("shutdown-rejected");
						}
					});
					pi.onDispose(() => {
						if (myPhase === "failed-candidate") {
							try {
								savedRegistry?.setProviderModelScope("scope-tx-p", []);
								failedCandidateDisposeAttempts.push("dispose-succeeded");
							} catch {
								failedCandidateDisposeAttempts.push("dispose-rejected");
							}
							return;
						}
						if (myPhase !== "old") return;
						try {
							savedRegistry?.setProviderModelScope("scope-tx-p", []);
							retiringScopeAttempts.push("dispose-succeeded");
						} catch {
							retiringScopeAttempts.push("dispose-rejected");
						}
					});
				},
			],
		});
		await loader.reload();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: loader,
			authStorage,
			modelRegistry,
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
			executionLoopMode: "legacy_goal",
			systemOneEnabled: false,
		});
		try {
			await session.bindExtensions({ onError: () => {} });
			modelRegistry.setProviderModelScope("scope-tx-p", ["m1"]);

			// Failed reload clearing scope restores prior ["m1"].
			phase = "failed-candidate";
			failOnReloadStart = true;
			await expect(session.reload()).rejects.toThrow(/scope reload boom/);
			expect(modelRegistry.getProviderModelScope("scope-tx-p")).toEqual(["m1"]);

			// Failed reload clearing scope preserves concurrent external write ["m2"].
			externalScopeWriteDuringReload = true;
			await expect(session.reload()).rejects.toThrow(/scope reload boom/);
			expect(modelRegistry.getProviderModelScope("scope-tx-p")).toEqual(["m2"]);
			expect(failedCandidateDisposeAttempts).toEqual(["dispose-rejected", "dispose-rejected"]);

			// Retiring runner cannot clear verified scope during session_shutdown or onDispose.
			failOnReloadStart = false;
			externalScopeWriteDuringReload = false;
			phase = "candidate";
			await session.reload();
			expect(retiringScopeAttempts).toEqual(["shutdown-rejected", "dispose-rejected"]);
			expect(modelRegistry.getProviderModelScope("scope-tx-p")).toEqual(["m2"]);
		} finally {
			modelRegistry.setProviderModelScope("scope-tx-p", undefined);
			modelRegistry.unregisterProviders(["scope-tx-p"]);
			await session.disposeAndWait();
		}
	});

	it("preserves Q on Y and restores P on Y across two nested cross-API rollbacks around a committed API-only update", () => {
		const apiX = "sdk-r18-f8-api-x" as Api;
		const apiY = "sdk-r18-f8-api-y" as Api;
		const apiZ = "sdk-r18-f8-api-z" as Api;
		const envRef = ["$SDK", "F8", "KEY"].join("_");
		const { hits, makeHandler, ctx, probe: probeY } = createStreamProbe(apiY);
		const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
		try {
			// P streams on X -> txA moves P to Y -> txB moves P to Z -> committed API-only update moves P back to Y -> Q registers on Y.
			registry.registerProvider("f8-p", {
				api: apiX,
				streamSimple: makeHandler("P-base"),
				baseUrl: "http://127.0.0.1:9/f8-p",
				apiKey: envRef,
				models: [testModelDef("f8-p-m")],
			});
			const txA = registry.beginProviderTransaction();
			registry.registerProviderInTransaction("f8-p", { api: apiY }, txA);
			const txB = registry.beginProviderTransaction();
			registry.registerProviderInTransaction("f8-p", { api: apiZ }, txB);
			registry.registerProvider("f8-p", { api: apiY });
			registry.registerProvider("f8-q", {
				api: apiY,
				streamSimple: makeHandler("Q"),
				baseUrl: "http://127.0.0.1:9/f8-q",
				apiKey: envRef,
				models: [testModelDef("f8-q-m")],
			});

			// Rollback txB: Q remains active on Y.
			registry.rollbackProviderTransaction(txB);
			getApiProvider(apiY)!.streamSimple(probeY, ctx);
			expect(hits).toEqual(["Q"]);

			// Rollback txA: Q STILL remains active on Y, and after unregistering Q, P is active on Y.
			registry.rollbackProviderTransaction(txA);
			getApiProvider(apiY)!.streamSimple(probeY, ctx);
			expect(hits).toEqual(["Q", "Q"]);
			registry.unregisterProviders(["f8-q"]);
			getApiProvider(apiY)!.streamSimple(probeY, ctx);
			expect(hits).toEqual(["Q", "Q", "P-base"]);
		} finally {
			registry.unregisterProviders(["f8-p", "f8-q"]);
		}
	});
});
