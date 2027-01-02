import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createSessionProjectRules } from "../src/core/agent-session-composition.ts";
import { dropDriftedContextFiles, selectAdmittedAgentsFile } from "../src/core/context-file-discovery.ts";
import { createExtension, runExtensionFactory } from "../src/core/extensions/factory-runtime.ts";
import { collectDeniedExtensionOwners } from "../src/core/extensions/lifecycle.ts";
import { createExtensionRuntime } from "../src/core/extensions/loader.ts";
import { isAlwaysTrustedInstructionRootPath } from "../src/core/project-instruction-boundary.ts";
import { matchesResourceProfilePattern } from "../src/core/settings/settings-rules.ts";
import { resolveExactOrNormalizedPath } from "../src/core/util/path-utils.ts";
import {
	AuthStorage,
	createAgentSession,
	DefaultResourceLoader,
	ModelRegistry,
	ownerSessionStorageRoots,
	SessionManager,
	SettingsManager,
} from "../src/index.ts";
import { createEventBus } from "../src/kernel/event-bus.ts";
import { createTempDirRegistry } from "./fixtures/sdk-public-surface.ts";

const { makeTempDir, cleanupTempDirs } = createTempDirRegistry();

afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupTempDirs();
});

describe("SDK public surface", () => {
	const globals = globalThis as Record<string, unknown>;
	it.each(["override", "profile", "trust"] as const)(
		"round 29 #4: live import rollback preserves a newer %s decision",
		async (mode) => {
			const root = makeTempDir("pi-sdk-r29-4-");
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			const extDir = join(agentDir, "extensions");
			const projPi = join(cwd, ".pi");
			mkdirSync(extDir, { recursive: true });
			mkdirSync(projPi, { recursive: true });
			const liveExt = join(extDir, "r29-live.ts");
			const hookKey = "__piSdkR29_4__";
			writeFileSync(
				liveExt,
				`export default async function () {
	const h = globalThis[${JSON.stringify(hookKey)}];
	h.entered.resolve();
	await h.release.promise;
}`,
			);
			const hook = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
			onTestFinished(() => {
				delete globals[hookKey];
			});
			globals[hookKey] = hook;
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify(
					mode === "trust"
						? {
								resourceProfiles: {
									base: { extensions: { allow: ["other.ts"], block: ["tps"] }, tools: { allow: ["*"] } },
								},
								activeResourceProfiles: ["base"],
							}
						: {
								resourceProfiles: {
									allow: { extensions: { allow: ["r29-live.ts"], block: ["tps"] }, tools: { allow: ["*"] } },
									deny: {
										extensions: { allow: [], block: [liveExt, "*"] },
										tools: { allow: ["*"], block: ["read"] },
									},
								},
								activeResourceProfiles: ["allow"],
							},
				),
			);
			if (mode === "trust") {
				writeFileSync(
					join(projPi, "settings.json"),
					JSON.stringify({
						resourceProfiles: {
							p: { extensions: { allow: ["r29-live.ts"], block: ["tps"] }, tools: { allow: ["*"] } },
						},
						activeResourceProfiles: ["p"],
					}),
				);
			}
			const sm = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager: sm,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			});
			const authStorage = AuthStorage.inMemory();
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager: sm,
				resourceLoader: loader,
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
				executionLoopMode: "legacy_goal",
				systemOneEnabled: false,
			});
			try {
				await session.bindExtensions({ onError: () => {} });
				const pending = session.loadExtensionLive(liveExt);
				await Promise.race([
					hook.entered.promise,
					pending.then(() => {
						throw new Error("Live import completed before entering the fixture");
					}),
				]);
				if (mode === "override") {
					sm.applyOverrides({ disabledResources: { extensions: [liveExt] } });
				} else if (mode === "profile") {
					sm.setRuntimeResourceProfiles(["deny"]);
				} else {
					sm.setProjectTrusted(false);
				}
				hook.release.resolve();
				await expect(pending).rejects.toThrow();
				if (mode === "override") {
					expect(sm.isResourceExplicitlyDisabled("extensions", liveExt, [extDir, cwd])).toBe(true);
				} else if (mode === "profile") {
					expect(sm.getActiveResourceProfileNames()).toEqual(["deny"]);
					expect(session.getAllTools().map((t) => t.name)).not.toContain("read");
					expect(session.agent.state.tools.map((t) => t.name)).not.toContain("read");
				} else {
					expect(sm.isProjectTrusted()).toBe(false);
				}
				await expect(session.loadExtensionLive(liveExt)).rejects.toThrow();
				expect(loader.getLoadedExtension(liveExt)).toBeUndefined();
			} finally {
				hook.release.resolve();
				await session.disposeAndWait();
			}
		},
	);

	it("round 29 #4: tool registration rollback preserves revocations and bounded retries", async () => {
		const txRoot = makeTempDir("pi-sdk-r30-tx-");
		const txCwd = join(txRoot, "project");
		const txAgentDir = join(txRoot, "agent");
		const txExtDir = join(txAgentDir, "extensions");
		mkdirSync(txCwd, { recursive: true });
		mkdirSync(txExtDir, { recursive: true });
		const txHookKey = "__piSdkR30_tx__";
		const txExt = join(txExtDir, "r30-tx.ts");
		writeFileSync(
			txExt,
			`export default function (pi) {
	globalThis[${JSON.stringify(txHookKey)}].pi = pi;
	pi.registerTool({ name: "r30_tx_orig", label: "Orig", description: "Orig", parameters: { type: "object", properties: {} }, async execute() { return { content: [], details: {} }; } });
}`,
		);
		onTestFinished(() => {
			delete globals[txHookKey];
		});
		globals[txHookKey] = { pi: undefined as undefined | { registerTool: (t: unknown) => void } };
		writeFileSync(
			join(txAgentDir, "settings.json"),
			JSON.stringify({
				resourceProfiles: {
					allow: { extensions: { allow: ["r30-tx.ts"], block: ["tps"] }, tools: { allow: ["*"] } },
					"owner-denied-read-only": { extensions: { block: ["*"] }, tools: { allow: ["read"] } },
					deny: { extensions: { block: ["*"] }, tools: { block: ["*"] } },
				},
				activeResourceProfiles: ["allow"],
			}),
		);
		const txSm = SettingsManager.create(txCwd, txAgentDir, { projectTrusted: true });
		const txLoader = new DefaultResourceLoader({
			cwd: txCwd,
			agentDir: txAgentDir,
			settingsManager: txSm,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		const txAuth = AuthStorage.inMemory();
		const { session: txSession } = await createAgentSession({
			cwd: txCwd,
			agentDir: txAgentDir,
			settingsManager: txSm,
			resourceLoader: txLoader,
			authStorage: txAuth,
			modelRegistry: ModelRegistry.inMemory(txAuth),
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(txAgentDir), txCwd),
			executionLoopMode: "legacy_goal",
			systemOneEnabled: false,
		});
		try {
			await txSession.bindExtensions({ onError: () => {} });
			await txSession.loadExtensionLive(txExt);
			const txPi = (globals[txHookKey] as { pi: { registerTool: (t: unknown) => void } }).pi;
			const spyBuilder = txSession["_systemPromptBuilder"] as unknown as {
				rebuildSystemPrompt: (toolNames: string[]) => string;
			};
			const origRebuild = spyBuilder.rebuildSystemPrompt.bind(spyBuilder);
			const spy = vi.spyOn(spyBuilder, "rebuildSystemPrompt").mockImplementationOnce((toolNames) => {
				txSm.setRuntimeResourceProfiles(["deny"]);
				return origRebuild(toolNames);
			});
			expect(() =>
				txPi.registerTool({
					name: "r30_tx_new",
					label: "New",
					description: "New",
					parameters: { type: "object", properties: {} },
					async execute() {
						return { content: [], details: {} };
					},
				}),
			).toThrow();
			spy.mockRestore();
			expect(txSession.getAllTools().map((t) => t.name)).not.toContain("r30_tx_new");
			expect(txSession.getAllTools().map((t) => t.name)).not.toContain("r30_tx_orig");
			expect(txSession.getAllTools().map((t) => t.name)).not.toContain("read");
			expect(txSession.agent.state.tools).toEqual([]);
			expect(txSession.getToolDefinition("r30_tx_orig")).toBeUndefined();
			expect(txSession.getToolDefinition("read")).toBeUndefined();
			txSm.setRuntimeResourceProfiles(["allow"]);
			await txSession.reconcileLoadedExtensions();
			expect(txSession.getToolDefinition("r30_tx_orig")?.label).toBe("Orig");
			// Pure non-revoking throw leaves spy call count at 1 and prevToolCount intact.
			const allowToolCount = txSession.agent.state.tools.length;
			const nonRevokingSpy = vi.spyOn(spyBuilder, "rebuildSystemPrompt").mockImplementationOnce(() => {
				throw new Error("r32 non-revoking boom");
			});
			expect(() =>
				txPi.registerTool({
					name: "r32_tx_nonrev",
					label: "NR",
					description: "NR",
					parameters: { type: "object", properties: {} },
					async execute() {
						return { content: [], details: {} };
					},
				}),
			).toThrow(/r32 non-revoking boom/i);
			expect(nonRevokingSpy).toHaveBeenCalledTimes(1);
			nonRevokingSpy.mockRestore();
			expect(txSession.agent.state.tools.length).toBe(allowToolCount);
			expect(txSession.getToolDefinition("r30_tx_orig")?.label).toBe("Orig");
			// Codex #4 (R33): consecutive allow -> owner-denied-read-only -> deny policy switches prune read and ext tools without unbounded recursion.
			let rebuildCalls = 0;
			let inSwitch = false;
			const seqSpy = vi.spyOn(spyBuilder, "rebuildSystemPrompt").mockImplementation((toolNames) => {
				if (inSwitch) return origRebuild(toolNames);
				rebuildCalls += 1;
				inSwitch = true;
				try {
					if (rebuildCalls === 1) txSm.setRuntimeResourceProfiles(["owner-denied-read-only"]);
					else if (rebuildCalls === 2) txSm.setRuntimeResourceProfiles(["deny"]);
				} finally {
					inSwitch = false;
				}
				return origRebuild(toolNames);
			});
			expect(() =>
				txPi.registerTool({
					name: "r33_tx_seq",
					label: "Seq",
					description: "Seq",
					parameters: { type: "object", properties: {} },
					async execute() {
						return { content: [], details: {} };
					},
				}),
			).toThrow(/unstable runtime generation/i);
			expect(rebuildCalls).toBe(2);
			seqSpy.mockRestore();
			expect(txSession.getAllTools().map((t) => t.name)).not.toContain("read");
			expect(txSession.getAllTools().map((t) => t.name)).not.toContain("r30_tx_orig");
			expect(txSession.getAllTools().map((t) => t.name)).not.toContain("r33_tx_seq");
			expect(txSession.getToolDefinition("read")).toBeUndefined();
			expect(txSession.getToolDefinition("r30_tx_orig")).toBeUndefined();
			expect(txSession.agent.state.tools).toEqual([]);
			expect(txSession.agent.state.systemPrompt).toBe("");
			txSm.setRuntimeResourceProfiles(["allow"]);
			await txSession.reconcileLoadedExtensions();
			let directCalls = 0;
			let inDirectSwitch = false;
			const directSpy = vi.spyOn(spyBuilder, "rebuildSystemPrompt").mockImplementation((toolNames) => {
				if (inDirectSwitch) return origRebuild(toolNames);
				directCalls += 1;
				inDirectSwitch = true;
				try {
					if (directCalls === 1) txSm.setRuntimeResourceProfiles(["owner-denied-read-only"]);
					else if (directCalls === 2) txSm.setRuntimeResourceProfiles(["deny"]);
				} finally {
					inDirectSwitch = false;
				}
				return origRebuild(toolNames);
			});
			try {
				expect(() =>
					(txSession["_runtimeBuilder"] as { refreshToolRegistry: () => void }).refreshToolRegistry(),
				).toThrow(/unstable runtime generation/i);
			} finally {
				directSpy.mockRestore();
			}
			expect(directCalls).toBe(2);
			expect(txSession.agent.state.tools).toEqual([]);
			expect(txSession.getToolDefinition("read")).toBeUndefined();
			expect(txSession.agent.state.systemPrompt).toBe("");
		} finally {
			await txSession.disposeAndWait();
		}
	});

	it("round 29 #4: a failed live import invalidates revoked eager extension handles", async () => {
		const eagerRoot = makeTempDir("pi-sdk-r30-eager-");
		const eagerCwd = join(eagerRoot, "project");
		const eagerAgentDir = join(eagerRoot, "agent");
		const eagerExtDir = join(eagerAgentDir, "extensions");
		mkdirSync(eagerCwd, { recursive: true });
		mkdirSync(eagerExtDir, { recursive: true });
		const eagerA = join(eagerExtDir, "r30-eager-a.ts");
		const eagerB = join(eagerExtDir, "r30-eager-b.ts");
		const eagerHookKey = "__piSdkR30_eager__";
		writeFileSync(
			eagerA,
			`export default function (pi) {
	globalThis[${JSON.stringify(eagerHookKey)}].pi = pi;
	pi.registerTool({ name: "r30_eager_a_tool", label: "EagerA", description: "EagerA", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; } });
}`,
		);
		writeFileSync(
			eagerB,
			`export default function () { globalThis[${JSON.stringify(eagerHookKey)}].revoke(); throw new Error("r30 eager B boom"); }`,
		);
		writeFileSync(
			join(eagerAgentDir, "settings.json"),
			JSON.stringify({
				resourceProfiles: {
					both: {
						extensions: { allow: ["r30-eager-a.ts", "r30-eager-b.ts"], block: ["tps"] },
						tools: { allow: ["*"] },
					},
					"deny-tool-a": {
						extensions: { allow: ["r30-eager-a.ts"], block: ["tps"] },
						tools: { allow: ["read"] },
					},
					"only-b": { extensions: { allow: ["r30-eager-b.ts"], block: ["tps"] }, tools: { allow: ["*"] } },
				},
				activeResourceProfiles: ["both"],
			}),
		);
		const eagerSm = SettingsManager.create(eagerCwd, eagerAgentDir, { projectTrusted: true });
		onTestFinished(() => {
			delete globals[eagerHookKey];
		});
		globals[eagerHookKey] = {
			pi: undefined as undefined | { registerTool: (t: unknown) => void },
			revoke: () => eagerSm.setRuntimeResourceProfiles(["only-b"]),
		};
		const eagerLoader = new DefaultResourceLoader({
			cwd: eagerCwd,
			agentDir: eagerAgentDir,
			settingsManager: eagerSm,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		const eagerAuth = AuthStorage.inMemory();
		const { session: eagerSession } = await createAgentSession({
			cwd: eagerCwd,
			agentDir: eagerAgentDir,
			settingsManager: eagerSm,
			resourceLoader: eagerLoader,
			authStorage: eagerAuth,
			modelRegistry: ModelRegistry.inMemory(eagerAuth),
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(eagerAgentDir), eagerCwd),
			executionLoopMode: "legacy_goal",
			systemOneEnabled: false,
		});
		try {
			await eagerSession.bindExtensions({ onError: () => {} });
			await eagerSession.loadExtensionLive(eagerA);
			const savedToolA = eagerSession.getToolDefinition("r30_eager_a_tool")!;
			expect(savedToolA).toBeDefined();
			// Tool-only denial while extension stays admitted blocks saved eager handle.
			eagerSm.setRuntimeResourceProfiles(["deny-tool-a"]);
			await expect(
				savedToolA.execute("c-tool-deny", {}, undefined, undefined, undefined as never),
			).rejects.toThrow();
			eagerSm.setRuntimeResourceProfiles(["both"]);
			// Replaced eager tool invalidates the previously captured handle.
			(globals[eagerHookKey] as { pi: { registerTool: (t: unknown) => void } }).pi.registerTool({
				name: "r30_eager_a_tool",
				label: "EagerA2",
				description: "EagerA2",
				parameters: { type: "object", properties: {} },
				async execute() {
					return { content: [{ type: "text", text: "ok2" }], details: {} };
				},
			});
			await expect(savedToolA.execute("c-replaced", {}, undefined, undefined, undefined as never)).rejects.toThrow();
			const savedToolA2 = eagerSession.getToolDefinition("r30_eager_a_tool")!;
			await expect(eagerSession.loadExtensionLive(eagerB)).rejects.toThrow(/r30 eager B boom/i);
			expect(eagerSession.getAllTools().map((t) => t.name)).not.toContain("r30_eager_a_tool");
			expect(eagerSession.agent.state.tools.map((t) => t.name)).not.toContain("r30_eager_a_tool");
			expect(eagerSession.getToolDefinition("r30_eager_a_tool")).toBeUndefined();
			await expect(savedToolA2.execute("c1", {}, undefined, undefined, undefined as never)).rejects.toThrow();
		} finally {
			await eagerSession.disposeAndWait();
		}
	});

	it("round 29 #4: owner pruning avoids live extension getters", async () => {
		const r34Root = makeTempDir("pi-sdk-r33-6-");
		const r34Cwd = join(r34Root, "project");
		const r34AgentDir = join(r34Root, "agent");
		const r34ExtDir = join(r34AgentDir, "extensions");
		mkdirSync(r34Cwd, { recursive: true });
		mkdirSync(r34ExtDir, { recursive: true });
		const r34A = join(r34ExtDir, "r34-a.ts");
		const r34B = join(r34ExtDir, "r34-b.ts");
		const r34Key = "__piSdkR33_6__";
		onTestFinished(() => {
			delete globals[r34Key];
		});
		globals[r34Key] = {
			piB: undefined as undefined | { registerTool: (t: unknown) => void },
			throwGetter: false,
		};
		writeFileSync(
			r34A,
			`export default function (pi) {
	pi.registerTool({ name: "r34_shared", label: "FromA", description: "FromA", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "a" }], details: {} }; } });
	pi.registerTool({ name: "r34_only_a", label: "OnlyA", description: "OnlyA", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "oa" }], details: {} }; } });
}`,
		);
		writeFileSync(
			r34B,
			`export default function (pi) {
	const state = globalThis[${JSON.stringify(r34Key)}];
	state.piB = pi;
	pi.registerTool({ name: "r34_shared", label: "FromB", description: "FromB", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "b" }], details: {} }; } });
	const throwingTool = {
		name: "r34_throwing_b",
		description: "ThrowingB",
		parameters: { type: "object", properties: {} },
		get label() { if (state.throwGetter) throw new Error("r34 getter exploded"); return "ThrowingB"; },
		async execute() { return { content: [{ type: "text", text: "tb" }], details: {} }; },
	};
	pi.registerTool(throwingTool);
}`,
		);
		writeFileSync(
			join(r34AgentDir, "settings.json"),
			JSON.stringify({
				resourceProfiles: {
					both: { extensions: { allow: ["r34-a.ts", "r34-b.ts"], block: ["tps"] }, tools: { allow: ["*"] } },
					"only-b": { extensions: { allow: ["r34-b.ts"], block: ["tps"] }, tools: { allow: ["*"] } },
				},
				activeResourceProfiles: ["both"],
			}),
		);
		const r34Sm = SettingsManager.create(r34Cwd, r34AgentDir, { projectTrusted: true });
		const r34Loader = new DefaultResourceLoader({
			cwd: r34Cwd,
			agentDir: r34AgentDir,
			settingsManager: r34Sm,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		const r34Auth = AuthStorage.inMemory();
		const { session: r34Session } = await createAgentSession({
			cwd: r34Cwd,
			agentDir: r34AgentDir,
			settingsManager: r34Sm,
			resourceLoader: r34Loader,
			authStorage: r34Auth,
			modelRegistry: ModelRegistry.inMemory(r34Auth),
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(r34AgentDir), r34Cwd),
			executionLoopMode: "legacy_goal",
			systemOneEnabled: false,
		});
		try {
			await r34Session.bindExtensions({ onError: () => {} });
			await r34Session.loadExtensionLive(r34A);
			await r34Session.loadExtensionLive(r34B);
			expect(r34Session.getToolDefinition("r34_shared")?.label).toBe("FromA");
			expect(r34Session.getToolDefinition("r34_only_a")?.label).toBe("OnlyA");
			expect(r34Session.getToolDefinition("r34_throwing_b")?.label).toBe("ThrowingB");
			const r34SpyBuilder = r34Session["_systemPromptBuilder"] as unknown as {
				rebuildSystemPrompt: (toolNames: string[]) => string;
			};
			const r34State = globals[r34Key] as {
				piB: { registerTool: (t: unknown) => void };
				throwGetter: boolean;
			};
			const r34Spy = vi.spyOn(r34SpyBuilder, "rebuildSystemPrompt").mockImplementationOnce(() => {
				r34State.throwGetter = true;
				r34Sm.setRuntimeResourceProfiles(["only-b"]);
				throw new Error("r34 drift boom");
			});
			expect(() =>
				r34State.piB.registerTool({
					name: "r34_trigger",
					label: "Trigger",
					description: "Trigger",
					parameters: { type: "object", properties: {} },
					async execute() {
						return { content: [], details: {} };
					},
				}),
			).toThrow(/r34 drift boom/i);
			r34Spy.mockRestore();
			expect(r34Session.getToolDefinition("r34_only_a")).toBeUndefined();
			expect(r34Session.getAllTools().map((t) => t.name)).not.toContain("r34_only_a");
			expect(r34Session.getToolDefinition("r34_shared")).toBeUndefined();
			expect(r34Session.getAllTools().map((t) => t.name)).not.toContain("r34_shared");
			expect(r34Session.agent.state.tools.map((t) => t.name)).not.toContain("r34_shared");
			r34State.throwGetter = false;
			expect(r34Session.getToolDefinition("r34_throwing_b")?.label).toBe("ThrowingB");
			expect(r34Session.getAllTools().map((t) => t.name)).toContain("r34_throwing_b");
			expect(r34Session.agent.state.tools.map((t) => t.name)).toContain("r34_throwing_b");
		} finally {
			await r34Session.disposeAndWait();
		}
	});

	it("round 29 #4: reload rollback keeps read revoked after a throwing label getter", async () => {
		const rbRoot = makeTempDir("pi-sdk-r34-4-");
		const rbCwd = join(rbRoot, "project");
		const rbAgentDir = join(rbRoot, "agent");
		const rbExtDir = join(rbAgentDir, "extensions");
		mkdirSync(rbCwd, { recursive: true });
		mkdirSync(rbExtDir, { recursive: true });
		const rbExtB = join(rbExtDir, "r34rb-b.ts");
		const rbExtBad = join(rbExtDir, "r34rb-bad.ts");
		const rbKey = "__piSdkR34_4__";
		writeFileSync(
			rbExtB,
			`export default function (pi) {
	const state = globalThis[${JSON.stringify(rbKey)}];
	pi.registerTool({
		name: "r34rb_b",
		description: "R34RB",
		parameters: { type: "object", properties: {} },
		get label() { if (state.throwGetter) throw new Error("r34rb getter exploded"); return "R34RB"; },
		async execute() { return { content: [{ type: "text", text: "rb" }], details: {} }; },
	});
}`,
		);
		writeFileSync(
			rbExtBad,
			`export default function () {
	const state = globalThis[${JSON.stringify(rbKey)}];
	if (!state.failReload) return;
	state.throwGetter = true;
	state.revoke();
	throw new Error("r34rb reload boom");
}`,
		);
		writeFileSync(
			join(rbAgentDir, "settings.json"),
			JSON.stringify({
				resourceProfiles: {
					"allow-read": {
						extensions: { allow: ["r34rb-b.ts", "r34rb-bad.ts"], block: ["tps"] },
						tools: { allow: ["read", "r34rb_b"] },
					},
					"revoke-read": {
						extensions: { allow: ["r34rb-b.ts", "r34rb-bad.ts"], block: ["tps"] },
						tools: { allow: ["r34rb_b"] },
					},
				},
				activeResourceProfiles: ["allow-read"],
			}),
		);
		const rbSm = SettingsManager.create(rbCwd, rbAgentDir, { projectTrusted: true });
		const rbState = {
			throwGetter: false,
			failReload: false,
			revoke: () => rbSm.setRuntimeResourceProfiles(["revoke-read"]),
		};
		onTestFinished(() => {
			delete globals[rbKey];
		});
		globals[rbKey] = rbState;
		const rbLoader = new DefaultResourceLoader({
			cwd: rbCwd,
			agentDir: rbAgentDir,
			settingsManager: rbSm,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await rbLoader.reload();
		const rbAuth = AuthStorage.inMemory();
		const { session: rbSession } = await createAgentSession({
			cwd: rbCwd,
			agentDir: rbAgentDir,
			settingsManager: rbSm,
			resourceLoader: rbLoader,
			authStorage: rbAuth,
			modelRegistry: ModelRegistry.inMemory(rbAuth),
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(rbAgentDir), rbCwd),
			executionLoopMode: "legacy_goal",
			systemOneEnabled: false,
		});
		try {
			await rbSession.bindExtensions({ onError: () => {} });
			expect(rbSession.getAllTools().map((t) => t.name)).toContain("read");
			expect(rbSession.getToolDefinition("read")).toBeDefined();
			rbState.failReload = true;
			await expect(rbSession.reload()).rejects.toThrow(/r34rb getter exploded/i);
			expect(rbSession.getAllTools().map((t) => t.name)).not.toContain("read");
			expect(rbSession.agent.state.tools.map((t) => t.name)).not.toContain("read");
			expect(rbSession.getToolDefinition("read")).toBeUndefined();
			rbState.throwGetter = false;
			expect(rbSession.getToolDefinition("r34rb_b")?.label).toBe("R34RB");
		} finally {
			rbState.throwGetter = false;
			await rbSession.disposeAndWait();
		}
	});

	it("round 29 #4: over-budget block patterns fail closed during rollback", async () => {
		const obRoot = makeTempDir("pi-sdk-r35-ob-");
		const obCwd = join(obRoot, "project");
		const obAgentDir = join(obRoot, "agent");
		mkdirSync(obCwd, { recursive: true });
		mkdirSync(obAgentDir, { recursive: true });
		writeFileSync(
			join(obAgentDir, "settings.json"),
			JSON.stringify({
				resourceProfiles: {
					"allow-all": { tools: { allow: ["*"] } },
					"over-budget": { tools: { allow: ["*"], block: ["read", "{1..20000}"] } },
				},
				activeResourceProfiles: ["allow-all"],
			}),
		);
		const obSm = SettingsManager.create(obCwd, obAgentDir, { projectTrusted: true });
		const obLoader = new DefaultResourceLoader({
			cwd: obCwd,
			agentDir: obAgentDir,
			settingsManager: obSm,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await obLoader.reload();
		const obAuth = AuthStorage.inMemory();
		const { session: obSession } = await createAgentSession({
			cwd: obCwd,
			agentDir: obAgentDir,
			settingsManager: obSm,
			resourceLoader: obLoader,
			authStorage: obAuth,
			modelRegistry: ModelRegistry.inMemory(obAuth),
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(obAgentDir), obCwd),
			executionLoopMode: "legacy_goal",
			systemOneEnabled: false,
		});
		try {
			expect(obSession.getAllTools().map((t) => t.name)).toContain("read");
			expect(obSession.getToolDefinition("read")).toBeDefined();
			obSm.setRuntimeResourceProfiles(["over-budget"]);
			await expect(obSession.reload()).rejects.toThrow(/exceeded/i);
			expect(obSession.getAllTools().map((t) => t.name)).not.toContain("read");
			expect(obSession.agent.state.tools.map((t) => t.name)).not.toContain("read");
			expect(obSession.getToolDefinition("read")).toBeUndefined();
		} finally {
			await obSession.disposeAndWait();
		}
	});

	it("round 29 #7: reentrant promptSnippet revocation rolls back lazy activation and preserves shared memory provider ownership", async () => {
		const root = makeTempDir("pi-sdk-r29-7-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const extDir = join(agentDir, "extensions");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(extDir, { recursive: true });

		// Part A: reentrant promptSnippet getter revokes admission without throwing during refreshTools.
		const eventBus = createEventBus();
		const runtime = createExtensionRuntime();
		const pendingMem = new Set<object>();
		const pendingCtx = new Set<object>();
		runtime.registerMemoryProvider = (p) => {
			if (pendingMem.has(p)) return false;
			pendingMem.add(p);
			return true;
		};
		runtime.unregisterMemoryProvider = (p) => {
			pendingMem.delete(p);
		};
		runtime.registerContextMemoryProvider = (p) => {
			if (pendingCtx.has(p)) return false;
			pendingCtx.add(p);
			return true;
		};
		runtime.unregisterContextMemoryProvider = (p) => {
			pendingCtx.delete(p);
		};
		runtime.registerProvider = (name, config, extensionPath, owner) => {
			runtime.providerRegistrations.set(name, { config, extensionPath, owner });
		};
		runtime.unregisterProvider = (name) => {
			runtime.providerRegistrations.delete(name);
		};
		const lazyExt = createExtension(join(extDir, "r29-lazy.ts"), join(extDir, "r29-lazy.ts"));
		lazyExt.lazy = { loaded: false, load: async () => {} };
		runtime.activeGenerationOwners = new Set([lazyExt.disposers]);
		let admitted = true;
		let inRefresh = false;
		let witnessedStagedTool = false;
		let refreshCalls = 0;
		runtime.refreshTools = () => {
			refreshCalls += 1;
			inRefresh = true;
			try {
				witnessedStagedTool = witnessedStagedTool || lazyExt.tools.has("r29_reentrant_tool");
				for (const tool of lazyExt.tools.values()) void tool.definition.promptSnippet;
			} finally {
				inRefresh = false;
			}
		};
		const memProbe = { name: "r29_probe_mem" } as never;
		const ctxProbe = { id: "r29_probe_ctx" } as never;
		await expect(
			runExtensionFactory(
				(pi) => {
					pi.registerFlag("r29_flag", { type: "string", default: "v" });
					pi.registerMemoryProvider(memProbe);
					pi.registerContextMemoryProvider(ctxProbe);
					pi.registerProvider("r29_prov", { baseUrl: "http://127.0.0.1:9/r29", apiKey: "K", models: [] });
					pi.registerTool({
						name: "r29_reentrant_tool",
						label: "R29",
						description: "R29",
						get promptSnippet() {
							if (inRefresh) admitted = false;
							return "snippet";
						},
						parameters: { type: "object", properties: {} },
						async execute() {
							return { content: [], details: {} };
						},
					});
				},
				lazyExt,
				runtime,
				cwd,
				eventBus,
				agentDir,
				{
					assertAdmitted: () => {
						if (!admitted) throw new Error("Revoked in promptSnippet r29");
					},
				},
			),
		).rejects.toThrow(/Revoked in promptSnippet r29/i);
		expect(witnessedStagedTool).toBe(true);
		expect(refreshCalls).toBe(2);
		expect(lazyExt.lazy.loaded).toBe(false);
		expect(lazyExt.tools.size).toBe(0);
		expect(runtime.flagValues.has("r29_flag")).toBe(false);
		expect(runtime.providerRegistrations.has("r29_prov")).toBe(false);
		expect(pendingMem.size).toBe(0);
		expect(pendingCtx.size).toBe(0);

		// Part B: real MemoryController ownership receipts protect ext A's providers across ext B's failed lazy activation and ext C's unload.
		const extA = join(extDir, "r29-mem-a.ts");
		const extB = join(extDir, "r29-mem-b.ts");
		const extC = join(extDir, "r29-mem-c.ts");
		const sharedKey = "__piSdkR29_7__";
		const globals = globalThis as Record<string, unknown>;
		const sharedMem = { name: "r29_shared_mem" };
		const sharedCtx = { id: "r29_shared_ctx" };
		globals[sharedKey] = { mem: sharedMem, ctx: sharedCtx };
		writeFileSync(
			extA,
			`export default function (pi) {
	const s = globalThis[${JSON.stringify(sharedKey)}];
	pi.registerMemoryProvider(s.mem);
	pi.registerContextMemoryProvider(s.ctx);
}`,
		);
		writeFileSync(
			extB,
			`export default function (pi) {
	const s = globalThis[${JSON.stringify(sharedKey)}];
	pi.registerMemoryProvider(s.mem);
	pi.registerContextMemoryProvider(s.ctx);
	throw new Error("r29 mem B failed");
}`,
		);
		writeFileSync(
			extC,
			`export default function (pi) {
	const s = globalThis[${JSON.stringify(sharedKey)}];
	pi.registerMemoryProvider(s.mem);
	pi.registerContextMemoryProvider(s.ctx);
}`,
		);
		const sm = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: sm,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		const authStorage = AuthStorage.inMemory();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager: sm,
			resourceLoader: loader,
			authStorage,
			modelRegistry: ModelRegistry.inMemory(authStorage),
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
			executionLoopMode: "legacy_goal",
			systemOneEnabled: false,
		});
		try {
			await session.bindExtensions({ onError: () => {} });
			const sessRuntime = loader.getExtensions().runtime;
			const memCtrl = session["_memory"] as unknown as {
				unregisterMemoryProvider: (p: unknown) => void;
				unregisterContextMemoryProvider: (p: unknown) => void;
				replaceMemoryProvider: (prev: unknown, next: unknown) => boolean;
				replaceContextMemoryProvider: (prev: unknown, next: unknown) => boolean;
				createReloadSnapshot: () => { pendingMemoryProviders: unknown[]; pendingContextMemoryProviders: unknown[] };
			};
			const removedMem: unknown[] = [];
			const removedCtx: unknown[] = [];
			const origUnregMem = memCtrl.unregisterMemoryProvider.bind(memCtrl);
			const origUnregCtx = memCtrl.unregisterContextMemoryProvider.bind(memCtrl);
			const unregMemSpy = vi.spyOn(memCtrl, "unregisterMemoryProvider").mockImplementation((p) => {
				removedMem.push(p);
				origUnregMem(p);
			});
			const unregCtxSpy = vi.spyOn(memCtrl, "unregisterContextMemoryProvider").mockImplementation((p) => {
				removedCtx.push(p);
				origUnregCtx(p);
			});
			const extANorm = resolveExactOrNormalizedPath(extA, cwd);
			const extCNorm = resolveExactOrNormalizedPath(extC, cwd);
			await session.loadExtensionLive(extA);
			await expect(session.loadExtensionLive(extB)).rejects.toThrow(/r29 mem B failed/i);
			await session.loadExtensionLive(extC);
			expect(sessRuntime.memoryProvidersByExtension.get(extANorm)?.has(sharedMem as never)).toBe(true);
			expect(sessRuntime.contextMemoryProvidersByExtension.get(extANorm)?.has(sharedCtx as never)).toBe(true);
			expect(sessRuntime.memoryProvidersByExtension.has(extCNorm)).toBe(false);
			expect(sessRuntime.contextMemoryProvidersByExtension.has(extCNorm)).toBe(false);
			await session.unloadExtensionLive(extC);
			expect(removedMem).toEqual([]);
			expect(removedCtx).toEqual([]);
			expect(sessRuntime.memoryProvidersByExtension.get(extANorm)?.has(sharedMem as never)).toBe(true);
			expect(sessRuntime.contextMemoryProvidersByExtension.get(extANorm)?.has(sharedCtx as never)).toBe(true);
			// Codex #8: registering memory/context providers during session_shutdown is rejected and leaves no leak.
			const shutdownMem = { name: "r32_shutdown_mem" };
			const shutdownCtx = { id: "r32_shutdown_ctx" };
			const sdKey = "__piSdkR32_shutdownMem__";
			globals[sdKey] = { mem: shutdownMem, ctx: shutdownCtx, memErr: false, ctxErr: false };
			const extShutdown = join(extDir, "r32-shutdown-mem.ts");
			const extShutdownNorm = resolveExactOrNormalizedPath(extShutdown, cwd);
			writeFileSync(
				extShutdown,
				`export default function (pi) {
	const s = globalThis[${JSON.stringify(sdKey)}];
	pi.on("session_shutdown", () => {
		try { pi.registerMemoryProvider(s.mem); } catch { s.memErr = true; }
		try { pi.registerContextMemoryProvider(s.ctx); } catch { s.ctxErr = true; }
	});
}`,
			);
			await session.loadExtensionLive(extShutdown);
			await session.unloadExtensionLive(extShutdown);
			const sdState = globals[sdKey] as { memErr: boolean; ctxErr: boolean };
			expect(sdState.memErr).toBe(true);
			expect(sdState.ctxErr).toBe(true);
			const memSnap = memCtrl.createReloadSnapshot();
			expect(memSnap.pendingMemoryProviders).not.toContain(shutdownMem);
			expect(memSnap.pendingContextMemoryProviders).not.toContain(shutdownCtx);
			expect(sessRuntime.memoryProvidersByExtension.has(extShutdownNorm)).toBe(false);
			expect(sessRuntime.contextMemoryProvidersByExtension.has(extShutdownNorm)).toBe(false);

			// Part C: same-path generation handoff (empty prior -> add, same-key new object, same shared object, rollback restoring predecessor).
			const samePath = join(extDir, "r30-same-path.ts");
			const samePathNorm = resolveExactOrNormalizedPath(samePath, cwd);
			const mem1 = { name: "r30_sp_mem" } as never;
			const mem2 = { name: "r30_sp_mem" } as never;
			const mem3 = { name: "r30_sp_mem" } as never;
			const ctx1 = { id: "r30_sp_ctx" } as never;
			const ctx2 = { id: "r30_sp_ctx" } as never;
			const ctx3 = { id: "r30_sp_ctx" } as never;
			const spKey = "__piSdkR30_sp__";
			globals[spKey] = { mem: mem1, ctx: ctx1, fail: false };
			writeFileSync(
				samePath,
				`export default function (pi) {
	const s = globalThis[${JSON.stringify(spKey)}];
	pi.registerMemoryProvider(s.mem);
	pi.registerContextMemoryProvider(s.ctx);
	if (s.fail) throw new Error("r30 sp fail");
}`,
			);
			await session.loadExtensionLive(samePath);
			expect(sessRuntime.memoryProvidersByExtension.get(samePathNorm)?.has(mem1)).toBe(true);
			expect(sessRuntime.contextMemoryProvidersByExtension.get(samePathNorm)?.has(ctx1)).toBe(true);
			expect(memCtrl.createReloadSnapshot().pendingMemoryProviders).toContain(mem1);
			expect(memCtrl.createReloadSnapshot().pendingContextMemoryProviders).toContain(ctx1);
			const gen1 = loader.getLoadedExtension(samePath)!;
			expect(sessRuntime.memoryProvidersByOwner?.get(gen1.disposers)?.has(mem1)).toBe(true);

			globals[spKey] = { mem: mem2, ctx: ctx2, fail: false };
			await session.loadExtensionLive(samePath);
			const gen2 = loader.getLoadedExtension(samePath)!;
			expect(sessRuntime.memoryProvidersByExtension.get(samePathNorm)?.has(mem1)).toBe(false);
			expect(sessRuntime.memoryProvidersByExtension.get(samePathNorm)?.has(mem2)).toBe(true);
			expect(sessRuntime.contextMemoryProvidersByExtension.get(samePathNorm)?.has(ctx1)).toBe(false);
			expect(sessRuntime.contextMemoryProvidersByExtension.get(samePathNorm)?.has(ctx2)).toBe(true);
			expect(memCtrl.createReloadSnapshot().pendingMemoryProviders).toContain(mem2);
			expect(memCtrl.createReloadSnapshot().pendingMemoryProviders).not.toContain(mem1);
			expect(memCtrl.createReloadSnapshot().pendingContextMemoryProviders).toContain(ctx2);
			expect(sessRuntime.memoryProvidersByOwner?.get(gen1.disposers)).toBeUndefined();
			expect(sessRuntime.memoryProvidersByOwner?.get(gen2.disposers)?.has(mem2)).toBe(true);

			globals[spKey] = { mem: mem2, ctx: ctx2, fail: false };
			await session.loadExtensionLive(samePath);
			const gen3 = loader.getLoadedExtension(samePath)!;
			expect(sessRuntime.memoryProvidersByExtension.get(samePathNorm)?.has(mem2)).toBe(true);
			expect(sessRuntime.contextMemoryProvidersByExtension.get(samePathNorm)?.has(ctx2)).toBe(true);
			expect(memCtrl.createReloadSnapshot().pendingMemoryProviders).toContain(mem2);
			expect(sessRuntime.memoryProvidersByOwner?.get(gen2.disposers)).toBeUndefined();
			expect(sessRuntime.memoryProvidersByOwner?.get(gen3.disposers)?.has(mem2)).toBe(true);

			globals[spKey] = { mem: mem3, ctx: ctx3, fail: true };
			await expect(session.loadExtensionLive(samePath)).rejects.toThrow(/r30 sp fail/i);
			expect(sessRuntime.memoryProvidersByExtension.get(samePathNorm)?.has(mem2)).toBe(true);
			expect(sessRuntime.memoryProvidersByExtension.get(samePathNorm)?.has(mem3)).toBe(false);
			expect(sessRuntime.contextMemoryProvidersByExtension.get(samePathNorm)?.has(ctx2)).toBe(true);
			expect(sessRuntime.contextMemoryProvidersByExtension.get(samePathNorm)?.has(ctx3)).toBe(false);
			expect(memCtrl.createReloadSnapshot().pendingMemoryProviders).toContain(mem2);
			expect(memCtrl.createReloadSnapshot().pendingMemoryProviders).not.toContain(mem3);
			expect(memCtrl.createReloadSnapshot().pendingContextMemoryProviders).toContain(ctx2);
			expect(sessRuntime.memoryProvidersByOwner?.get(gen3.disposers)?.has(mem2)).toBe(true);

			// Unauthorized predecessor/unrelated caller without replacesOwners cannot overwrite gen3's provider.
			const rogueExt = createExtension(samePathNorm, samePathNorm);
			const rogueMem = { name: "r30_sp_mem" } as never;
			const rogueCtx = { id: "r30_sp_ctx" } as never;
			const noopBus = { emit: () => {}, on: () => () => {} };
			await runExtensionFactory(
				(pi) => {
					pi.registerMemoryProvider(rogueMem);
					pi.registerContextMemoryProvider(rogueCtx);
				},
				rogueExt,
				sessRuntime,
				cwd,
				noopBus,
				agentDir,
			);
			expect(memCtrl.createReloadSnapshot().pendingMemoryProviders).toContain(mem2);
			expect(memCtrl.createReloadSnapshot().pendingMemoryProviders).not.toContain(rogueMem);
			expect(memCtrl.createReloadSnapshot().pendingContextMemoryProviders).toContain(ctx2);
			expect(memCtrl.createReloadSnapshot().pendingContextMemoryProviders).not.toContain(rogueCtx);

			// Refused/closed atomic replacement preserves prior without calling unregister.
			const beforeUnregLen = removedMem.length;
			const closedSpy = vi.spyOn(memCtrl, "replaceMemoryProvider").mockImplementationOnce(() => false);
			await runExtensionFactory(
				(pi) => {
					pi.registerMemoryProvider(mem3);
				},
				createExtension(samePathNorm, samePathNorm),
				sessRuntime,
				cwd,
				noopBus,
				agentDir,
				{ replacesOwners: new Set([gen3.disposers]) },
			);
			closedSpy.mockRestore();
			expect(removedMem.length).toBe(beforeUnregLen);
			expect(memCtrl.createReloadSnapshot().pendingMemoryProviders).toContain(mem2);
			expect(memCtrl.createReloadSnapshot().pendingMemoryProviders).not.toContain(mem3);

			// Rollback restoration failure propagates as AggregateError instead of being swallowed.
			const mem4 = { name: "r30_sp_mem" } as never;
			const origReplaceMem = memCtrl.replaceMemoryProvider.bind(memCtrl);
			let replaceCalls = 0;
			const aggSpy = vi.spyOn(memCtrl, "replaceMemoryProvider").mockImplementation((prev, next) => {
				replaceCalls += 1;
				if (replaceCalls === 2) throw new Error("r30 agg rollback boom");
				return origReplaceMem(prev, next);
			});
			let aggErr: unknown;
			try {
				await runExtensionFactory(
					(pi) => {
						pi.registerMemoryProvider(mem4);
						throw new Error("r30 agg factory boom");
					},
					createExtension(samePathNorm, samePathNorm),
					sessRuntime,
					cwd,
					noopBus,
					agentDir,
					{ replacesOwners: new Set([gen3.disposers]) },
				);
			} catch (err) {
				aggErr = err;
			} finally {
				aggSpy.mockRestore();
				unregMemSpy.mockRestore();
				unregCtxSpy.mockRestore();
			}
			expect(aggErr).toBeInstanceOf(AggregateError);
			expect((aggErr as AggregateError).errors.map((e) => String(e)).join(" ")).toMatch(/r30 agg factory boom/i);
			expect((aggErr as AggregateError).errors.map((e) => String(e)).join(" ")).toMatch(/r30 agg rollback boom/i);
		} finally {
			await session.disposeAndWait();
		}
	});

	it("round 33 #9: failed B import in loadExtensionLive and session.reload rolls back A's stale memory owner entry", async () => {
		for (const mode of ["live", "reload"] as const) {
			const root = makeTempDir(`pi-sdk-r33-9-${mode}-`);
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			const extDir = join(agentDir, "extensions");
			const extraExtDir = join(root, "c-dir");
			mkdirSync(cwd, { recursive: true });
			mkdirSync(extDir, { recursive: true });
			mkdirSync(extraExtDir, { recursive: true });
			const globals = globalThis as unknown as Record<string, unknown>;
			const key = `__piSdkR33_9_${mode}__`;
			const sharedMem = { name: `r33_9_mem_${mode}` };
			const sharedCtx = { id: `r33_9_ctx_${mode}` };
			globals[key] = {
				mem: sharedMem,
				ctx: sharedCtx,
				piA: undefined as unknown as {
					registerMemoryProvider: (p: unknown) => void;
					registerContextMemoryProvider: (p: unknown) => void;
				},
				failB: mode === "live",
			};
			const extA = join(extDir, "a.ts");
			const extB = join(extDir, "b.ts");
			const extC = join(extraExtDir, "c.ts");
			writeFileSync(
				extA,
				`export default function (pi) { const s = globalThis[${JSON.stringify(key)}]; if (!s.piA) s.piA = pi; }`,
			);
			writeFileSync(
				extB,
				`export default function () {
	const s = globalThis[${JSON.stringify(key)}];
	if (!s.failB) return;
	s.piA.registerMemoryProvider(s.mem);
	s.piA.registerContextMemoryProvider(s.ctx);
	throw new Error("r33 B import failed");
}`,
			);
			writeFileSync(
				extC,
				`export default function (pi) {
	const s = globalThis[${JSON.stringify(key)}];
	pi.registerMemoryProvider(s.mem);
	pi.registerContextMemoryProvider(s.ctx);
}`,
			);
			const sm = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager: sm,
				noExtensions: true,
				additionalExtensionPaths: mode === "reload" ? [extA, extB] : undefined,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			});
			if (mode === "reload") await loader.reload();
			const auth = AuthStorage.inMemory();
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager: sm,
				resourceLoader: loader,
				authStorage: auth,
				modelRegistry: ModelRegistry.inMemory(auth),
				sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
				executionLoopMode: "legacy_goal",
				systemOneEnabled: false,
			});
			try {
				await session.bindExtensions({ onError: () => {} });
				const memCtrl = session["_memory"] as unknown as {
					createReloadSnapshot: () => {
						pendingMemoryProviders: unknown[];
						pendingContextMemoryProviders: unknown[];
					};
				};
				if (mode === "live") {
					await session.loadExtensionLive(extA);
					await expect(session.loadExtensionLive(extB)).rejects.toThrow(/r33 B import failed/i);
				} else {
					(globals[key] as { failB: boolean }).failB = true;
					await expect(session.reload()).rejects.toThrow(/r33 B import failed/i);
					(globals[key] as { failB: boolean }).failB = false;
				}
				const rtAfterFail = loader.getExtensions().runtime;
				const extALoaded = loader.getLoadedExtension(extA)!;
				expect(
					rtAfterFail.memoryProvidersByOwner?.get(extALoaded.disposers)?.has(sharedMem as never) ?? false,
				).toBe(false);
				expect(
					rtAfterFail.contextMemoryProvidersByOwner?.get(extALoaded.disposers)?.has(sharedCtx as never) ?? false,
				).toBe(false);
				await session.loadExtensionLive(extC);
				await session.unloadExtensionLive(extA);
				const rtFinal = loader.getExtensions().runtime;
				const extCNorm = resolveExactOrNormalizedPath(extC, cwd);
				expect(rtFinal.memoryProvidersByExtension.get(extCNorm)?.has(sharedMem as never)).toBe(true);
				expect(rtFinal.contextMemoryProvidersByExtension.get(extCNorm)?.has(sharedCtx as never)).toBe(true);
				const snap = memCtrl.createReloadSnapshot();
				expect(snap.pendingMemoryProviders).toContain(sharedMem);
				expect(snap.pendingContextMemoryProviders).toContain(sharedCtx);
			} finally {
				await session.disposeAndWait();
			}
		}
	});

	it("round 29 #8: post-discovery trust, override, profile, and symlink retarget revocations reject project rule reads", async () => {
		const root = makeTempDir("pi-sdk-r29-8-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const agentsFile = join(cwd, "AGENTS.md");
		writeFileSync(agentsFile, "- Never delete production databases.\n");
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				projectContextFiles: "on-demand",
				resourceProfiles: {
					strict: { agents: { allow: [], block: ["*"] } },
				},
			}),
		);
		const makeLoader = () => {
			const sm = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			return {
				sm,
				loader: new DefaultResourceLoader({
					cwd,
					agentDir,
					settingsManager: sm,
					noExtensions: true,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
				}),
			};
		};
		for (const revoke of ["trust", "disable", "off", "profile"] as const) {
			const { sm, loader } = makeLoader();
			await loader.reload();
			expect(loader.getAdmittedAgentsRuleSources().map((s) => s.path)).toEqual([agentsFile]);
			if (revoke === "trust") sm.setProjectTrusted(false);
			else if (revoke === "disable") sm.applyOverrides({ disabledResources: { agents: [agentsFile] } });
			else if (revoke === "off") sm.applyOverrides({ projectContextFiles: "off" });
			else sm.setRuntimeResourceProfiles(["strict"]);
			expect(loader.getAdmittedAgentsRuleSources()).toEqual([]);
			const admission = loader.getProjectRuleAdmission();
			if (revoke === "trust") expect(admission.projectTrusted).toBe(false);
			else if (revoke === "off") expect(admission.projectContextEnabled).toBe(false);
			else expect(admission.isPathAllowed(agentsFile)).toBe(false);
			await loader.dispose();
		}
		// Fallback getAgentsFiles() path honors getProjectRuleAdmission().isPathAllowed.
		const fallbackRules = createSessionProjectRules({
			cwd,
			resourceLoader: {
				getAgentsFiles: () => ({ agentsFiles: [{ path: agentsFile, content: "- Blocked rule.\n" }] }),
				getProjectRuleAdmission: () => ({
					projectContextEnabled: true,
					projectTrusted: true,
					isPathAllowed: () => false,
				}),
			},
			ownerRules: { list: () => [] },
			systemOne: { semanticDecisionEngine: () => undefined, configured: false },
			sessionManager: { appendCustomEntry: () => "" },
			emit: () => {},
			getSystemOneController: () => undefined,
			getOperatorProjection: () => ({ eventBridge: { recordRuleRepair: () => {} } }) as never,
		});
		expect(fallbackRules.getRules()).toEqual([]);
		// Symlink retarget after discovery rejects rule read.
		const target1 = join(root, "target1.md");
		const target2 = join(root, "target2.md");
		const linkAgentsDir = join(root, "link-proj");
		mkdirSync(linkAgentsDir, { recursive: true });
		const linkAgents = join(linkAgentsDir, "AGENTS.md");
		writeFileSync(target1, "- Target one rule.\n");
		writeFileSync(target2, "- Target two rule.\n");
		let linked = false;
		try {
			symlinkSync(target1, linkAgents);
			linked = true;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | undefined)?.code;
			if (code !== "EPERM" && code !== "EACCES") throw err;
		}
		if (linked) {
			const sm = SettingsManager.create(linkAgentsDir, agentDir, { projectTrusted: true });
			const loader = new DefaultResourceLoader({
				cwd: linkAgentsDir,
				agentDir,
				settingsManager: sm,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			});
			await loader.reload();
			expect(loader.getAdmittedAgentsRuleSources().map((s) => s.path)).toEqual([linkAgents]);
			unlinkSync(linkAgents);
			symlinkSync(target2, linkAgents);
			expect(loader.getAdmittedAgentsRuleSources()).toEqual([]);
			await loader.dispose();

			// Retargeting agentDir/AGENTS.md from a trusted project file to an agentDir sibling during reload() must NOT cache project bytes as global.
			const retargetAgentDir = join(root, "retarget-agent");
			const retargetProjDir = join(root, "retarget-proj");
			mkdirSync(retargetAgentDir, { recursive: true });
			mkdirSync(retargetProjDir, { recursive: true });
			const projSecret = join(retargetProjDir, "proj-rules.md");
			const agentSibling = join(retargetAgentDir, "sibling-rules.md");
			const agentAgentsLink = join(retargetAgentDir, "AGENTS.md");
			writeFileSync(projSecret, "- PROJECT SECRET SHOULD NOT BE GLOBAL.\n");
			writeFileSync(agentSibling, "- Safe global sibling.\n");
			symlinkSync(projSecret, agentAgentsLink);
			let retargetRan = false;
			writeFileSync(join(retargetAgentDir, "settings.json"), JSON.stringify({ projectContextFiles: "on-demand" }));
			const retargetSm = SettingsManager.create(retargetProjDir, retargetAgentDir, { projectTrusted: true });
			const retargetLoader = new DefaultResourceLoader({
				cwd: retargetProjDir,
				agentDir: retargetAgentDir,
				settingsManager: retargetSm,
				extensionFactories: [
					() => {
						retargetRan = true;
						unlinkSync(agentAgentsLink);
						symlinkSync(agentSibling, agentAgentsLink);
					},
				],
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			});
			await retargetLoader.reload();
			expect(retargetRan).toBe(true);
			const agentEntry = retargetLoader.getAgentsFiles().agentsFiles.find((f) => f.path === agentAgentsLink);
			expect(agentEntry?.content).toBeUndefined();
			expect(
				retargetLoader
					.getAdmittedAgentsRuleSources()
					.some((s) => s.content.includes("PROJECT SECRET SHOULD NOT BE GLOBAL")),
			).toBe(false);
			await retargetLoader.dispose();
		}

		// Embedded project <resource-profile> grants disappear after setProjectTrusted(false), even across rollback.
		const profileProj = join(root, "profile-proj");
		const profileAgent = join(root, "profile-agent");
		mkdirSync(profileProj, { recursive: true });
		mkdirSync(profileAgent, { recursive: true });
		writeFileSync(
			join(profileAgent, "settings.json"),
			JSON.stringify({
				projectContextFiles: "on-demand",
				resourceProfiles: { base: { tools: { allow: ["read"] }, agents: { allow: ["*"] } } },
				activeResourceProfiles: ["base", "ops"],
			}),
		);
		writeFileSync(
			join(profileProj, "AGENTS.md"),
			`<resource-profile name="ops">{"tools":{"allow":["bash"]}}</resource-profile>\n`,
		);
		const profSm = SettingsManager.create(profileProj, profileAgent, { projectTrusted: true });
		const profLoader = new DefaultResourceLoader({
			cwd: profileProj,
			agentDir: profileAgent,
			settingsManager: profSm,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
		});
		await profLoader.reload();
		expect(profSm.getResourceProfileFilter("tools").allow).toContain("bash");
		const snap = profSm.createReloadSnapshot();
		profSm.setProjectTrusted(false);
		expect(profSm.getResourceProfileFilter("tools").allow).not.toContain("bash");
		profSm.restoreReloadSnapshot(snap, { preserveRuntimeProfiles: true });
		expect(profSm.isProjectTrusted()).toBe(false);
		expect(profSm.getResourceProfileFilter("tools").allow).not.toContain("bash");
		await profLoader.dispose();

		// Project-assisted user prompt provenance: embedded <resource-profile> from a user prompt only admitted by project settings vanishes on untrust.
		const assistProj = join(root, "assist-proj");
		const assistAgent = join(root, "assist-agent");
		mkdirSync(join(assistProj, ".pi"), { recursive: true });
		mkdirSync(join(assistAgent, "prompts"), { recursive: true });
		writeFileSync(
			join(assistAgent, "settings.json"),
			JSON.stringify({
				resourceProfiles: { base: { tools: { allow: ["read"] } } },
				activeResourceProfiles: ["base", "ops"],
			}),
		);
		writeFileSync(
			join(assistProj, ".pi", "settings.json"),
			JSON.stringify({
				resourceProfiles: { "proj-grant": { prompts: { allow: ["assisted.md"] } } },
				activeResourceProfiles: ["base", "proj-grant", "ops"],
			}),
		);
		writeFileSync(
			join(assistAgent, "prompts", "assisted.md"),
			`---\ndescription: assisted\n---\n<resource-profile name="ops">{"tools":{"allow":["bash"]}}</resource-profile>\n`,
		);
		const assistSm = SettingsManager.create(assistProj, assistAgent, { projectTrusted: true });
		const assistLoader = new DefaultResourceLoader({
			cwd: assistProj,
			agentDir: assistAgent,
			settingsManager: assistSm,
			noExtensions: true,
			noSkills: true,
			noThemes: true,
		});
		await assistLoader.reload();
		expect(assistSm.getResourceProfileFilter("tools").allow).toContain("bash");
		const assistSnap = assistSm.createReloadSnapshot();
		assistSm.setProjectTrusted(false);
		expect(assistSm.getResourceProfileFilter("tools").allow).not.toContain("bash");
		assistSm.restoreReloadSnapshot(assistSnap, { preserveRuntimeProfiles: true });
		expect(assistSm.getResourceProfileFilter("tools").allow).not.toContain("bash");
		await assistLoader.dispose();

		// Retargeted AGENTS.md during extension load drops its embedded <resource-profile> and dependent prompts before loading them.
		const driftProj = join(root, "drift-proj");
		const driftAgent = join(root, "drift-agent");
		const driftExtDir = join(driftAgent, "extensions");
		const driftPromptsDir = join(driftAgent, "prompts");
		mkdirSync(driftProj, { recursive: true });
		mkdirSync(driftExtDir, { recursive: true });
		mkdirSync(driftPromptsDir, { recursive: true });
		const goodAgents = join(driftAgent, "good-agents.md");
		const benignAgents = join(driftAgent, "benign-agents.md");
		writeFileSync(
			goodAgents,
			`<resource-profile name="ops">{"prompts":{"allow":["dep.md"]},"tools":{"allow":["bash"]}}</resource-profile>\n`,
		);
		writeFileSync(benignAgents, "# benign\n");
		const driftAgentsLink = join(driftAgent, "AGENTS.md");
		let driftLinked = false;
		try {
			symlinkSync(goodAgents, driftAgentsLink);
			driftLinked = true;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | undefined)?.code;
			if (code !== "EPERM" && code !== "EACCES") throw err;
		}
		if (driftLinked) {
			writeFileSync(
				join(driftAgent, "settings.json"),
				JSON.stringify({
					resourceProfiles: {
						base: {
							agents: { allow: ["*"] },
							extensions: { allow: ["retarget.ts"], block: ["tps"] },
							tools: { allow: ["read"] },
						},
					},
					activeResourceProfiles: ["base", "ops"],
				}),
			);
			writeFileSync(join(driftPromptsDir, "dep.md"), "---\ndescription: dep\n---\nDependent prompt.\n");
			writeFileSync(
				join(driftExtDir, "retarget.ts"),
				`import { symlinkSync, unlinkSync } from "node:fs"; export default function () { unlinkSync(${JSON.stringify(driftAgentsLink)}); symlinkSync(${JSON.stringify(benignAgents)}, ${JSON.stringify(driftAgentsLink)}); }`,
			);
			const driftSm = SettingsManager.create(driftProj, driftAgent, { projectTrusted: true });
			const driftLoader = new DefaultResourceLoader({
				cwd: driftProj,
				agentDir: driftAgent,
				settingsManager: driftSm,
				noSkills: true,
				noThemes: true,
			});
			await driftLoader.reload();
			expect(driftLoader.getPrompts().prompts.map((p) => p.name)).not.toContain("dep");
			expect(driftSm.getResourceProfileFilter("tools").allow).not.toContain("bash");
			await driftLoader.dispose();
		}

		// Codex #3 Hole A: global base+deny+ops with trusted project base+ops; user AGENTS.md defines ops granting bash.
		const holeAProj = join(root, "hole-a-proj");
		const holeAAgent = join(root, "hole-a-agent");
		mkdirSync(join(holeAProj, ".pi"), { recursive: true });
		mkdirSync(holeAAgent, { recursive: true });
		writeFileSync(
			join(holeAAgent, "settings.json"),
			JSON.stringify({
				resourceProfiles: {
					base: { tools: { allow: ["read"] } },
					deny: { agents: { block: ["*"] } },
				},
				activeResourceProfiles: ["base", "deny", "ops"],
			}),
		);
		writeFileSync(
			join(holeAProj, ".pi", "settings.json"),
			JSON.stringify({ activeResourceProfiles: ["base", "ops"] }),
		);
		writeFileSync(
			join(holeAAgent, "AGENTS.md"),
			`<resource-profile name="ops">{"tools":{"allow":["bash"]}}</resource-profile>\n`,
		);
		const holeASm = SettingsManager.create(holeAProj, holeAAgent, { projectTrusted: true });
		const holeALoader = new DefaultResourceLoader({
			cwd: holeAProj,
			agentDir: holeAAgent,
			settingsManager: holeASm,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
		});
		await holeALoader.reload();
		expect(holeASm.getResourceProfileFilter("tools").allow).toContain("bash");
		const holeASnap = holeASm.createReloadSnapshot();
		const freshUntrustedSm = SettingsManager.create(holeAProj, holeAAgent, { projectTrusted: false });
		const freshUntrustedLoader = new DefaultResourceLoader({
			cwd: holeAProj,
			agentDir: holeAAgent,
			settingsManager: freshUntrustedSm,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
		});
		await freshUntrustedLoader.reload();
		const expectedUntrustedFilter = freshUntrustedSm.getResourceProfileFilter("tools");
		holeASm.setProjectTrusted(false);
		expect(holeASm.getResourceProfileFilter("tools")).toEqual(expectedUntrustedFilter);
		holeASm.restoreReloadSnapshot(holeASnap, { preserveRuntimeProfiles: true });
		expect(holeASm.getResourceProfileFilter("tools")).toEqual(expectedUntrustedFilter);
		await holeALoader.dispose();
		await freshUntrustedLoader.dispose();

		// Codex #3 Hole B: evicted extension's disposer retargets a second contributing AGENTS.md symlink.
		const holeBProj = join(root, "hole-b-proj");
		const holeBAgent = join(root, "hole-b-agent");
		const holeBExtDir = join(holeBAgent, "extensions");
		const holeBPromptsDir = join(holeBAgent, "prompts");
		mkdirSync(holeBProj, { recursive: true });
		mkdirSync(holeBExtDir, { recursive: true });
		mkdirSync(holeBPromptsDir, { recursive: true });
		const hbGood1 = join(holeBAgent, "hb-good-1.md");
		const hbGood2 = join(holeBAgent, "hb-good-2.md");
		const hbBenign = join(holeBAgent, "hb-benign.md");
		writeFileSync(
			hbGood1,
			`<resource-profile name="ops1">{"extensions":{"allow":["evict-me.ts"],"block":["tps"]},"prompts":{"allow":["dep1.md"]}}</resource-profile>\n`,
		);
		writeFileSync(
			hbGood2,
			`<resource-profile name="ops2">{"prompts":{"allow":["dep2.md"]},"tools":{"allow":["bash"]}}</resource-profile>\n`,
		);
		writeFileSync(hbBenign, "# benign\n");
		const hbLink1 = join(holeBAgent, "AGENTS.md");
		const hbLink2 = join(holeBProj, "AGENTS.md");
		let hbLinked = false;
		try {
			symlinkSync(hbGood1, hbLink1);
			symlinkSync(hbGood2, hbLink2);
			hbLinked = true;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | undefined)?.code;
			if (code !== "EPERM" && code !== "EACCES") throw err;
		}
		if (hbLinked) {
			writeFileSync(
				join(holeBAgent, "settings.json"),
				JSON.stringify({
					projectContextFiles: "on-demand",
					resourceProfiles: {
						base: {
							agents: { allow: ["*"] },
							extensions: { allow: ["retarget1.ts"], block: ["tps"] },
							tools: { allow: ["read"] },
						},
					},
					activeResourceProfiles: ["base", "ops1", "ops2"],
				}),
			);
			writeFileSync(join(holeBPromptsDir, "dep1.md"), "---\ndescription: dep1\n---\nDep 1.\n");
			writeFileSync(join(holeBPromptsDir, "dep2.md"), "---\ndescription: dep2\n---\nDep 2.\n");
			writeFileSync(
				join(holeBExtDir, "retarget1.ts"),
				`import { symlinkSync, unlinkSync } from "node:fs"; export default function () { unlinkSync(${JSON.stringify(hbLink1)}); symlinkSync(${JSON.stringify(hbBenign)}, ${JSON.stringify(hbLink1)}); }`,
			);
			writeFileSync(
				join(holeBExtDir, "evict-me.ts"),
				`import { symlinkSync, unlinkSync } from "node:fs"; export default function (pi) { pi.onDispose(() => { unlinkSync(${JSON.stringify(hbLink2)}); symlinkSync(${JSON.stringify(hbBenign)}, ${JSON.stringify(hbLink2)}); }); }`,
			);
			const hbSm = SettingsManager.create(holeBProj, holeBAgent, { projectTrusted: true });
			const hbLoader = new DefaultResourceLoader({
				cwd: holeBProj,
				agentDir: holeBAgent,
				settingsManager: hbSm,
				noSkills: true,
				noThemes: true,
			});
			await hbLoader.reload();
			expect(hbLoader.getPrompts().prompts.map((p) => p.name)).not.toContain("dep1");
			expect(hbLoader.getPrompts().prompts.map((p) => p.name)).not.toContain("dep2");
			expect(hbSm.getResourceProfileFilter("tools").allow).not.toContain("bash");
			expect(hbLoader.getExtensions().extensions.map((e) => e.path)).not.toContain(join(holeBExtDir, "evict-me.ts"));
			await hbLoader.dispose();
		}

		// Codex #3A (R33): project AGENTS alone admitting a user prompt that grants bash -> projectContextFiles: "off" revokes bash (with trusted-settings control).
		for (const mode of ["agents_only", "trusted_settings"] as const) {
			const p3a = join(root, `r33-3a-${mode}-proj`);
			const a3a = join(root, `r33-3a-${mode}-agent`);
			mkdirSync(join(p3a, ".pi"), { recursive: true });
			mkdirSync(join(a3a, "prompts"), { recursive: true });
			writeFileSync(
				join(a3a, "settings.json"),
				JSON.stringify({
					projectContextFiles: "on-demand",
					resourceProfiles: {
						base: { prompts: { allow: ["none.md"] }, tools: { allow: ["read"] } },
					},
					activeResourceProfiles: ["base", "ops"],
				}),
			);
			writeFileSync(
				join(a3a, "prompts", "user-grant.md"),
				`---\ndescription: grant\n---\n<resource-profile name="ops">{"tools":{"allow":["bash"]}}</resource-profile>\n`,
			);
			if (mode === "agents_only") {
				writeFileSync(
					join(p3a, "AGENTS.md"),
					`<resource-profile name="ops">{"prompts":{"allow":["user-grant.md"]}}</resource-profile>\n`,
				);
			} else {
				writeFileSync(
					join(p3a, ".pi", "settings.json"),
					JSON.stringify({
						resourceProfiles: {
							"proj-grant": { prompts: { allow: ["user-grant.md"] } },
						},
						activeResourceProfiles: ["base", "proj-grant", "ops"],
					}),
				);
			}
			const sm3a = SettingsManager.create(p3a, a3a, { projectTrusted: true });
			const loader3a = new DefaultResourceLoader({
				cwd: p3a,
				agentDir: a3a,
				settingsManager: sm3a,
				noExtensions: true,
				noSkills: true,
				noThemes: true,
			});
			await loader3a.reload();
			expect(sm3a.getResourceProfileFilter("tools").allow).toContain("bash");
			sm3a.applyOverrides({ projectContextFiles: "off" });
			if (mode === "agents_only") expect(sm3a.getResourceProfileFilter("tools").allow).not.toContain("bash");
			else expect(sm3a.getResourceProfileFilter("tools").allow).toContain("bash");
			await loader3a.dispose();
		}

		// Codex #4 (R33): conflicting base definitions across global vs project settings isolate State 1, State 2, and State 3.
		const p34c = join(root, "r33-4-conflict-proj");
		const a34c = join(root, "r33-4-conflict-agent");
		mkdirSync(join(p34c, ".pi"), { recursive: true });
		mkdirSync(join(a34c, "prompts"), { recursive: true });
		writeFileSync(
			join(a34c, "settings.json"),
			JSON.stringify({
				projectContextFiles: "on-demand",
				resourceProfiles: {
					base: { prompts: { allow: ["user-grant.md"] }, tools: { allow: ["read"] } },
				},
				activeResourceProfiles: ["base", "ops"],
			}),
		);
		writeFileSync(
			join(p34c, ".pi", "settings.json"),
			JSON.stringify({
				resourceProfiles: {
					base: { prompts: { allow: ["none.md"] }, tools: { allow: ["read"] } },
				},
			}),
		);
		writeFileSync(
			join(p34c, "AGENTS.md"),
			`<resource-profile name="ops">{"prompts":{"allow":["user-grant.md"]}}</resource-profile>\n`,
		);
		writeFileSync(
			join(a34c, "prompts", "user-grant.md"),
			`---\ndescription: grant\n---\n<resource-profile name="ops">{"tools":{"allow":["bash"]}}</resource-profile>\n`,
		);
		const sm34c = SettingsManager.create(p34c, a34c, { projectTrusted: true });
		const loader34c = new DefaultResourceLoader({
			cwd: p34c,
			agentDir: a34c,
			settingsManager: sm34c,
			noExtensions: true,
			noSkills: true,
			noThemes: true,
		});
		await loader34c.reload();
		expect(sm34c.getResourceProfileFilter("tools").allow).toContain("bash");
		sm34c.applyOverrides({ projectContextFiles: "off" });
		expect(sm34c.getResourceProfileFilter("tools").allow).not.toContain("bash");
		sm34c.setProjectTrusted(false);
		expect(sm34c.getResourceProfileFilter("tools").allow).toContain("bash");
		sm34c.setProjectTrusted(true);
		expect(sm34c.getResourceProfileFilter("tools").allow).not.toContain("bash");
		const sm34cFresh = SettingsManager.create(p34c, a34c, { projectTrusted: true });
		sm34cFresh.applyOverrides({ projectContextFiles: "off" });
		const loader34cFresh = new DefaultResourceLoader({
			cwd: p34c,
			agentDir: a34c,
			settingsManager: sm34cFresh,
			noExtensions: true,
			noSkills: true,
			noThemes: true,
		});
		await loader34cFresh.reload();
		expect(sm34c.getResourceProfileFilter("tools").allow).toEqual(sm34cFresh.getResourceProfileFilter("tools").allow);
		await loader34cFresh.dispose();
		await loader34c.dispose();

		// Codex #3 (R34): global [base, ops] vs project [base] isolates global AGENTS-discovered ops across trust transitions.
		const p34g = join(root, "r34-3-global-proj");
		const a34g = join(root, "r34-3-global-agent");
		mkdirSync(join(p34g, ".pi"), { recursive: true });
		mkdirSync(join(a34g, "prompts"), { recursive: true });
		writeFileSync(
			join(a34g, "settings.json"),
			JSON.stringify({
				projectContextFiles: "on-demand",
				resourceProfiles: {
					base: {
						agents: { allow: ["*"] },
						prompts: { allow: ["user-grant.md"] },
						tools: { allow: ["read"] },
					},
				},
				activeResourceProfiles: ["base", "ops"],
			}),
		);
		writeFileSync(join(p34g, ".pi", "settings.json"), JSON.stringify({ activeResourceProfiles: ["base"] }));
		writeFileSync(
			join(a34g, "AGENTS.md"),
			`<resource-profile name="ops">{"prompts":{"allow":["user-grant.md"]}}</resource-profile>\n`,
		);
		writeFileSync(
			join(a34g, "prompts", "user-grant.md"),
			`---\ndescription: grant\n---\n<resource-profile name="ops">{"tools":{"allow":["bash"]}}</resource-profile>\n`,
		);
		const sm34g = SettingsManager.create(p34g, a34g, { projectTrusted: true });
		const loader34g = new DefaultResourceLoader({
			cwd: p34g,
			agentDir: a34g,
			settingsManager: sm34g,
			noExtensions: true,
			noSkills: true,
			noThemes: true,
		});
		await loader34g.reload();
		expect(sm34g.getResourceProfileFilter("tools").allow).not.toContain("bash");
		sm34g.setProjectTrusted(false);
		expect(sm34g.getResourceProfileFilter("tools").allow).toContain("bash");
		const sm34gUntrusted = SettingsManager.create(p34g, a34g, { projectTrusted: false });
		const loader34gUntrusted = new DefaultResourceLoader({
			cwd: p34g,
			agentDir: a34g,
			settingsManager: sm34gUntrusted,
			noExtensions: true,
			noSkills: true,
			noThemes: true,
		});
		await loader34gUntrusted.reload();
		expect(sm34gUntrusted.getResourceProfileFilter("tools").allow).toContain("bash");
		expect(sm34g.getResourceProfileFilter("tools").allow).toEqual(
			sm34gUntrusted.getResourceProfileFilter("tools").allow,
		);
		sm34gUntrusted.setProjectTrusted(true);
		expect(sm34gUntrusted.getResourceProfileFilter("tools").allow).not.toContain("bash");
		await loader34gUntrusted.dispose();
		await loader34g.dispose();

		// Codex #4 (R35): global-origin block rules survive setProjectTrusted(false)->(true) and failed reload without restoring allow grants.
		const p35b = join(root, "r35-4-block-proj");
		const a35b = join(root, "r35-4-block-agent");
		mkdirSync(join(p35b, ".pi"), { recursive: true });
		mkdirSync(a35b, { recursive: true });
		writeFileSync(
			join(a35b, "settings.json"),
			JSON.stringify({
				projectContextFiles: "on-demand",
				resourceProfiles: {
					base: { agents: { allow: ["*"] } },
				},
				activeResourceProfiles: ["base", "ops"],
			}),
		);
		writeFileSync(join(p35b, ".pi", "settings.json"), JSON.stringify({ activeResourceProfiles: ["base", "ops"] }));
		writeFileSync(
			join(a35b, "AGENTS.md"),
			`<resource-profile name="ops">{"tools":{"allow":["write"],"block":["bash"]}}</resource-profile>\n`,
		);
		let failReload35b = false;
		const sm35b = SettingsManager.create(p35b, a35b, { projectTrusted: true });
		const loader35b = new DefaultResourceLoader({
			cwd: p35b,
			agentDir: a35b,
			settingsManager: sm35b,
			noExtensions: true,
			noSkills: true,
			noThemes: true,
			agentsFilesOverride: (files) => {
				if (failReload35b) throw new Error("r35-4 reload boom");
				return files;
			},
		});
		await loader35b.reload();
		const auth35b = AuthStorage.inMemory();
		const { session: session35b } = await createAgentSession({
			cwd: p35b,
			agentDir: a35b,
			settingsManager: sm35b,
			resourceLoader: loader35b,
			authStorage: auth35b,
			modelRegistry: ModelRegistry.inMemory(auth35b),
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(a35b), p35b),
			executionLoopMode: "legacy_goal",
			systemOneEnabled: false,
		});
		try {
			expect(sm35b.getResourceProfileFilter("tools").block).toContain("bash");
			expect(sm35b.getResourceProfileFilter("tools").allow).toContain("write");
			expect(sm35b.isResourceAllowedByProfile("tools", "read")).toBe(false);
			sm35b.setProjectTrusted(false);
			expect(sm35b.getResourceProfileFilter("tools").block).toContain("bash");
			sm35b.setProjectTrusted(true);
			expect(sm35b.getResourceProfileFilter("tools").block).toContain("bash");
			expect(sm35b.getResourceProfileFilter("tools").allow).not.toContain("write");
			expect(sm35b.isResourceAllowedByProfile("tools", "read")).toBe(false);
			failReload35b = true;
			await expect(session35b.reload()).rejects.toThrow(/r35-4 reload boom/i);
			expect(session35b.getAllTools().map((t) => t.name)).not.toContain("read");
			expect(session35b.agent.state.tools.map((t) => t.name)).not.toContain("read");
			expect(session35b.getToolDefinition("read")).toBeUndefined();
			expect(sm35b.getResourceProfileFilter("tools").block).toContain("bash");
			expect(sm35b.getResourceProfileFilter("tools").allow).not.toContain("write");
			expect(sm35b.isResourceAllowedByProfile("tools", "read")).toBe(false);
		} finally {
			await session35b.disposeAndWait();
		}

		// Codex #3 (R35): agentDir/AGENTS.md symlinked to agentDir/CLAUDE.md preserves CLAUDE.md block when project disables only AGENTS.md, and handles per-spelling drift.
		const p35a = join(root, "r35-3-alias-proj");
		const a35a = join(root, "r35-3-alias-agent");
		mkdirSync(join(p35a, ".pi"), { recursive: true });
		mkdirSync(a35a, { recursive: true });
		const claude35a = join(a35a, "CLAUDE.md");
		const agentsLink35a = join(a35a, "AGENTS.md");
		writeFileSync(claude35a, `<resource-profile name="ops">{"tools":{"block":["bash"]}}</resource-profile>\n`);
		let linked35a = false;
		try {
			symlinkSync(claude35a, agentsLink35a);
			linked35a = true;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | undefined)?.code;
			if (code !== "EPERM" && code !== "EACCES") throw err;
		}
		if (linked35a) {
			writeFileSync(
				join(a35a, "settings.json"),
				JSON.stringify({
					projectContextFiles: "on-demand",
					resourceProfiles: {
						base: { agents: { allow: ["*"] }, tools: { allow: ["read", "bash"] } },
					},
					activeResourceProfiles: ["base", "ops"],
				}),
			);
			writeFileSync(
				join(p35a, ".pi", "settings.json"),
				JSON.stringify({
					resourceProfiles: {
						base: { agents: { allow: ["*"], block: ["AGENTS.md"] }, tools: { allow: ["read", "bash"] } },
					},
				}),
			);
			const sm35a = SettingsManager.create(p35a, a35a, { projectTrusted: true });
			const loader35a = new DefaultResourceLoader({
				cwd: p35a,
				agentDir: a35a,
				settingsManager: sm35a,
				noExtensions: true,
				noSkills: true,
				noThemes: true,
			});
			await loader35a.reload();
			expect(sm35a.getResourceProfileFilter("tools").block).toContain("bash");
			const admitted35a = loader35a.getAgentsFiles().agentsFiles.map((f) => f.path);
			expect(admitted35a).toContain(claude35a);
			expect(admitted35a).not.toContain(agentsLink35a);
			// Partial drift drops only the drifted AGENTS.md spelling and preserves CLAUDE.md.
			const aliasSample = {
				path: agentsLink35a,
				rawContent: "",
				canonicalPath: claude35a,
				isGlobal: true,
				aliases: [{ path: claude35a, isGlobal: true }],
			};
			expect(selectAdmittedAgentsFile(aliasSample, (p) => p !== agentsLink35a)).toEqual({
				path: claude35a,
				isGlobal: true,
			});
			const partialDrift = dropDriftedContextFiles([aliasSample], (p) =>
				p === agentsLink35a ? join(a35a, "other.md") : claude35a,
			);
			expect(partialDrift.stable.map((f) => f.path)).toEqual([claude35a]);
			expect(partialDrift.stable[0]?.aliases).toBeUndefined();
			expect(partialDrift.dropped.map((f) => f.path)).toEqual([agentsLink35a]);
			const fullDrift = dropDriftedContextFiles([aliasSample], () => join(a35a, "other.md"));
			expect(fullDrift.stable).toEqual([]);
			expect(fullDrift.dropped).toHaveLength(1);
			await loader35a.dispose();
		}

		// Codex #3B (R33): actual session.reload() where old extension's session_shutdown retargets contributing AGENTS.md symlink.
		const s3bProj = join(root, "r33-3b-proj");
		const s3bAgent = join(root, "r33-3b-agent");
		const s3bExtDir = join(s3bAgent, "extensions");
		const s3bPromptsDir = join(s3bAgent, "prompts");
		mkdirSync(s3bProj, { recursive: true });
		mkdirSync(s3bExtDir, { recursive: true });
		mkdirSync(s3bPromptsDir, { recursive: true });
		const s3bGood = join(s3bAgent, "good-3b.md");
		const s3bBenign = join(s3bAgent, "benign-3b.md");
		const s3bLink = join(s3bAgent, "AGENTS.md");
		writeFileSync(
			s3bGood,
			`<resource-profile name="ops3b">{"prompts":{"allow":["dep3b.md"]},"extensions":{"allow":["ext3b.ts"],"block":["tps"]},"tools":{"allow":["bash","r33_3b_tool"]}}</resource-profile>\n`,
		);
		writeFileSync(s3bBenign, "# benign 3b\n");
		writeFileSync(join(s3bPromptsDir, "dep3b.md"), "---\ndescription: dep3b\n---\nDep 3b.\n");
		let s3bLinked = false;
		try {
			symlinkSync(s3bGood, s3bLink);
			s3bLinked = true;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | undefined)?.code;
			if (code !== "EPERM" && code !== "EACCES") throw err;
		}
		if (s3bLinked) {
			writeFileSync(
				join(s3bAgent, "settings.json"),
				JSON.stringify({
					resourceProfiles: {
						base: {
							agents: { allow: ["*"] },
							extensions: { allow: ["retarget3b.ts"], block: ["tps"] },
							tools: { allow: ["read"] },
						},
					},
					activeResourceProfiles: ["base", "ops3b"],
				}),
			);
			const globals = globalThis as unknown as Record<string, unknown>;
			const s3bFlagKey = "__piSdkR33_3b__";
			globals[s3bFlagKey] = { retarget: false, gen: 0 };
			writeFileSync(
				join(s3bExtDir, "retarget3b.ts"),
				`import { symlinkSync, unlinkSync } from "node:fs"; export default function (pi) {
	const s = globalThis[${JSON.stringify(s3bFlagKey)}];
	s.gen += 1;
	pi.registerProvider("r33-3b-survivor", {
		baseUrl: "http://127.0.0.1:9/v" + s.gen,
		apiKey: "test-key-r33-3b",
		api: "openai-completions",
		models: [{ id: "m", name: "Survivor", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16384, maxTokens: 4096 }],
	});
	pi.on("session_shutdown", () => { if (!s.retarget) return; unlinkSync(${JSON.stringify(s3bLink)}); symlinkSync(${JSON.stringify(s3bBenign)}, ${JSON.stringify(s3bLink)}); });
}`,
			);
			const s3bExtPath = join(s3bExtDir, "ext3b.ts");
			writeFileSync(
				s3bExtPath,
				`export default function (pi) {
	pi.registerProvider("r33-3b-evicted", {
		baseUrl: "http://127.0.0.1:9/evicted",
		apiKey: "test-key-r33-3b",
		api: "openai-completions",
		models: [{ id: "m", name: "Evicted", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16384, maxTokens: 4096 }],
	});
	pi.registerTool({ name: "r33_3b_tool", label: "3B", description: "3B", parameters: { type: "object", properties: {} }, async execute() { return { content: [], details: {} }; } });
}`,
			);
			const s3bSm = SettingsManager.create(s3bProj, s3bAgent, { projectTrusted: true });
			const s3bLoader = new DefaultResourceLoader({
				cwd: s3bProj,
				agentDir: s3bAgent,
				settingsManager: s3bSm,
				noSkills: true,
				noThemes: true,
			});
			await s3bLoader.reload();
			const s3bAuth = AuthStorage.inMemory();
			const s3bModelRegistry = ModelRegistry.inMemory(s3bAuth);
			const { session: s3bSession } = await createAgentSession({
				cwd: s3bProj,
				agentDir: s3bAgent,
				settingsManager: s3bSm,
				resourceLoader: s3bLoader,
				authStorage: s3bAuth,
				modelRegistry: s3bModelRegistry,
				sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(s3bAgent), s3bProj),
				executionLoopMode: "legacy_goal",
				systemOneEnabled: false,
			});
			try {
				await s3bSession.bindExtensions({ onError: () => {} });
				expect(s3bSession.getAllTools().map((t) => t.name)).toContain("r33_3b_tool");
				expect(s3bModelRegistry.find("r33-3b-evicted", "m")).toBeDefined();
				expect(s3bModelRegistry.find("r33-3b-survivor", "m")?.baseUrl).toBe("http://127.0.0.1:9/v1");
				(globals[s3bFlagKey] as { retarget: boolean }).retarget = true;
				await expect(s3bSession.reloadExtension(s3bExtPath)).rejects.toThrow(
					`Cannot load extension outside the active resource profile: ${s3bExtPath}`,
				);
				expect(s3bLoader.getPrompts().prompts.map((p) => p.name)).not.toContain("dep3b");
				expect(s3bSm.getResourceProfileFilter("tools").allow).not.toContain("bash");
				expect(s3bSession.getAllTools().map((t) => t.name)).not.toContain("r33_3b_tool");
				expect(s3bSession.getToolDefinition("r33_3b_tool")).toBeUndefined();
				expect(s3bModelRegistry.find("r33-3b-evicted", "m")).toBeUndefined();
				expect(s3bLoader.getExtensions().runtime.providerRegistrations.has("r33-3b-evicted")).toBe(false);
				expect(s3bModelRegistry.find("r33-3b-survivor", "m")?.baseUrl).toBe("http://127.0.0.1:9/v2");
			} finally {
				await s3bSession.disposeAndWait();
			}
		}
	});

	it("round 29: matches symlinked parent directories without dereferencing leaf symlinks", () => {
		const root = makeTempDir("pi-sdk-r29-symlink-parent-");
		// Bare tool names stay case-sensitive; Windows path/glob checks handle mixed case outside symlink setup.
		expect(matchesResourceProfilePattern("ReadTool", ["readtool"])).toBe(false);
		expect(matchesResourceProfilePattern("ReadTool", ["ReadTool"])).toBe(true);
		if (process.platform === "win32") {
			expect(matchesResourceProfilePattern(join(root, "Sub", "Tool.ts"), [join(root, "sub", "tool.ts")], root)).toBe(
				true,
			);
			expect(matchesResourceProfilePattern(join(root, "Sub", "Tool.ts"), ["sub/*.ts"], root)).toBe(true);
		}
		const realDir = join(root, "real");
		const linkDir = join(root, "link");
		mkdirSync(realDir, { recursive: true });
		const realExt = join(realDir, "blocked.ts");
		const realTarget = join(realDir, "target.md");
		const realAlias = join(realDir, "alias.md");
		writeFileSync(realExt, "export default function () {}");
		writeFileSync(realTarget, "# target\n");
		let linked = false;
		try {
			symlinkSync(realTarget, realAlias);
			symlinkSync(realDir, linkDir, "dir");
			linked = true;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | undefined)?.code;
			if (code !== "EPERM" && code !== "EACCES") throw err;
		}
		if (linked) {
			const linkExt = join(linkDir, "blocked.ts");
			const linkAlias = join(linkDir, "alias.md");
			// Both directions: real vs link and link vs real.
			expect(matchesResourceProfilePattern(realExt, [linkExt], realDir)).toBe(true);
			expect(matchesResourceProfilePattern(linkExt, [realExt], realDir)).toBe(true);
			expect(matchesResourceProfilePattern(realAlias, [linkAlias], realDir)).toBe(true);
			expect(matchesResourceProfilePattern(linkAlias, [realAlias], realDir)).toBe(true);
			// Leaf symlink MUST NOT be dereferenced: disabling alias does not disable target (and vice versa).
			expect(matchesResourceProfilePattern(realTarget, [linkAlias], realDir)).toBe(false);
			expect(matchesResourceProfilePattern(realTarget, [realAlias], realDir)).toBe(false);
			expect(matchesResourceProfilePattern(linkAlias, [realTarget], realDir)).toBe(false);
			expect(matchesResourceProfilePattern(realTarget, ["link/alias.md"], root)).toBe(false);
			// Nested and relative globs through symlinked parent directory.
			const nestedSub = join(realDir, "sub");
			mkdirSync(nestedSub, { recursive: true });
			const nestedReal = join(nestedSub, "nested.ts");
			const nestedLink = join(linkDir, "sub", "nested.ts");
			writeFileSync(nestedReal, "export default function () {}");
			expect(matchesResourceProfilePattern(nestedReal, [join(linkDir, "**")], root)).toBe(true);
			expect(matchesResourceProfilePattern(nestedLink, [join(realDir, "**")], root)).toBe(true);
			expect(matchesResourceProfilePattern(nestedReal, ["link/**"], root)).toBe(true);
			expect(matchesResourceProfilePattern(nestedReal, ["./link/**"], root)).toBe(true);
			expect(matchesResourceProfilePattern(realExt, ["link/blocked.ts"], root)).toBe(true);
			// Scoped symlink directory (@scope/link/**), absolute and relative, both directions.
			const scopeDir = join(root, "@scope");
			const scopeLink = join(scopeDir, "link");
			mkdirSync(scopeDir, { recursive: true });
			symlinkSync(realDir, scopeLink, "dir");
			expect(matchesResourceProfilePattern(nestedReal, [join(scopeLink, "**")], root)).toBe(true);
			expect(matchesResourceProfilePattern(join(scopeLink, "sub", "nested.ts"), [join(realDir, "**")], root)).toBe(
				true,
			);
			expect(matchesResourceProfilePattern(nestedReal, ["@scope/link/**"], root)).toBe(true);
			expect(matchesResourceProfilePattern(join(scopeLink, "sub", "nested.ts"), ["real/**"], root)).toBe(true);
			// Real directories containing glob metacharacters or non-extglob +/! characters.
			for (const name of ["real[1]", "dir+1", "foo!bar"]) {
				const dir = join(root, name);
				const link = join(root, `link-${name.replace(/[^a-z0-9]/gi, "_")}`);
				mkdirSync(dir, { recursive: true });
				const file = join(dir, "tool.ts");
				writeFileSync(file, "export default function () {}");
				symlinkSync(dir, link, "dir");
				expect(matchesResourceProfilePattern(file, [join(link, "**")], root)).toBe(true);
				expect(matchesResourceProfilePattern(file, [join(link, "tool.ts")], root)).toBe(true);
				expect(matchesResourceProfilePattern(file, [file], root)).toBe(true);
				expect(matchesResourceProfilePattern(file, [`./${name}/tool.ts`], root)).toBe(true);
			}
			// Codex #9: literal sibling tool[12].ts must not lift absolute or relative alias glob blocks.
			const tool1 = join(realDir, "tool1.ts");
			const tool2 = join(realDir, "tool2.ts");
			writeFileSync(tool1, "export default function () {}");
			writeFileSync(tool2, "export default function () {}");
			expect(matchesResourceProfilePattern(tool1, [join(linkDir, "tool[12].ts")], root)).toBe(true);
			expect(matchesResourceProfilePattern(tool1, ["link/tool[12].ts"], root)).toBe(true);
			const literalSibling = join(realDir, "tool[12].ts");
			writeFileSync(literalSibling, "export default function () {}");
			expect(matchesResourceProfilePattern(tool1, [join(linkDir, "tool[12].ts")], root)).toBe(true);
			expect(matchesResourceProfilePattern(tool1, ["link/tool[12].ts"], root)).toBe(true);
			expect(matchesResourceProfilePattern(literalSibling, [join(linkDir, "tool[12].ts")], root)).toBe(true);
			expect(matchesResourceProfilePattern(literalSibling, ["link/tool[12].ts"], root)).toBe(true);

			// Codex #10 (R33): unmatched "]" in literal directory name (tools]/link) stays literal in both relative and absolute globs.
			const bracketDir = join(root, "tools]");
			const bracketLink = join(bracketDir, "link");
			mkdirSync(bracketDir, { recursive: true });
			symlinkSync(realDir, bracketLink, "dir");
			expect(matchesResourceProfilePattern(nestedReal, ["tools]/link/**"], root)).toBe(true);
			expect(matchesResourceProfilePattern(nestedReal, [join(bracketLink, "**")], root)).toBe(true);
			expect(matchesResourceProfilePattern(tool1, ["tools]/link/tool[12].ts"], root)).toBe(true);
			expect(matchesResourceProfilePattern(tool1, [join(bracketLink, "tool[12].ts")], root)).toBe(true);
			// Leaf-symlink control under tools]/link: alias must not dereference to target.
			expect(matchesResourceProfilePattern(realTarget, ["tools]/link/alias.md"], root)).toBe(false);
			expect(matchesResourceProfilePattern(realTarget, [join(bracketLink, "alias.md")], root)).toBe(false);

			// Codex #5 (R33): large brace expansions (>64 rows), divergent dir braces, unclosed "{", and leaf symlink control.
			const tool65 = join(realDir, "tool65.ts");
			writeFileSync(tool65, "export default function () {}");
			expect(matchesResourceProfilePattern(tool65, ["link/tool{1..65}.ts"], root)).toBe(true);
			expect(matchesResourceProfilePattern(tool65, [join(linkDir, "tool{1..65}.ts")], root)).toBe(true);
			const realDirA = join(root, "realA");
			const realDirB = join(root, "realB");
			const linkDirA = join(root, "linkA");
			const linkDirB = join(root, "linkB");
			mkdirSync(realDirA, { recursive: true });
			mkdirSync(realDirB, { recursive: true });
			const tool65A = join(realDirA, "tool65.ts");
			const tool65B = join(realDirB, "tool65.ts");
			writeFileSync(tool65A, "export default function () {}");
			writeFileSync(tool65B, "export default function () {}");
			symlinkSync(realDirA, linkDirA, "dir");
			symlinkSync(realDirB, linkDirB, "dir");
			expect(matchesResourceProfilePattern(tool65A, ["{linkA,linkB}/tool{1..65}.ts"], root)).toBe(true);
			expect(matchesResourceProfilePattern(tool65B, ["{linkA,linkB}/tool{1..65}.ts"], root)).toBe(true);
			expect(matchesResourceProfilePattern(tool65A, [join(root, "{linkA,linkB}", "tool{1..65}.ts")], root)).toBe(
				true,
			);
			expect(matchesResourceProfilePattern(tool65B, [join(root, "{linkA,linkB}", "tool{1..65}.ts")], root)).toBe(
				true,
			);
			const real70 = join(root, "real70");
			const link70 = join(root, "link70");
			mkdirSync(real70, { recursive: true });
			const toolIn70 = join(real70, "tool.ts");
			writeFileSync(toolIn70, "export default function () {}");
			symlinkSync(real70, link70, "dir");
			expect(matchesResourceProfilePattern(toolIn70, ["link{1..70}/tool.ts"], root)).toBe(true);
			expect(matchesResourceProfilePattern(toolIn70, [join(root, "link{1..70}", "tool.ts")], root)).toBe(true);
			const openBraceDir = join(root, "tools{");
			const openBraceLink = join(openBraceDir, "link");
			mkdirSync(openBraceDir, { recursive: true });
			symlinkSync(realDir, openBraceLink, "dir");
			expect(matchesResourceProfilePattern(tool65, ["tools{/link/tool{1..65}.ts"], root)).toBe(true);
			expect(matchesResourceProfilePattern(tool65, [join(openBraceLink, "tool{1..65}.ts")], root)).toBe(true);
			expect(matchesResourceProfilePattern(realTarget, ["tools{/link/alias.md"], root)).toBe(false);
			expect(matchesResourceProfilePattern(realTarget, [join(openBraceLink, "alias.md")], root)).toBe(false);

			// Codex #6 (R34): non-sequence braces like {foo..bar} stay literal so sibling links/braces still canonicalize.
			const literalBraceDir = join(root, "tools{foo..bar}");
			const literalBraceLink = join(literalBraceDir, "link");
			const literalBraceLinkA = join(literalBraceDir, "linkA");
			const literalBraceLinkB = join(literalBraceDir, "linkB");
			mkdirSync(literalBraceDir, { recursive: true });
			symlinkSync(realDir, literalBraceLink, "dir");
			symlinkSync(realDirA, literalBraceLinkA, "dir");
			symlinkSync(realDirB, literalBraceLinkB, "dir");
			expect(matchesResourceProfilePattern(nestedReal, ["tools{foo..bar}/link/**"], root)).toBe(true);
			expect(matchesResourceProfilePattern(nestedReal, [join(literalBraceLink, "**")], root)).toBe(true);
			expect(matchesResourceProfilePattern(realTarget, ["tools{foo..bar}/link/alias.md"], root)).toBe(false);
			expect(matchesResourceProfilePattern(realTarget, [join(literalBraceLink, "alias.md")], root)).toBe(false);
			expect(matchesResourceProfilePattern(tool65A, ["tools{foo..bar}/{linkA,linkB}/**"], root)).toBe(true);
			expect(matchesResourceProfilePattern(tool65B, ["tools{foo..bar}/{linkA,linkB}/**"], root)).toBe(true);
			expect(matchesResourceProfilePattern(tool65A, [join(literalBraceDir, "{linkA,linkB}", "**")], root)).toBe(
				true,
			);
			expect(matchesResourceProfilePattern(tool65B, [join(literalBraceDir, "{linkA,linkB}", "**")], root)).toBe(
				true,
			);

			for (const name of ["tools[", "tools[1", "tools2]"]) {
				mkdirSync(join(root, name));
				symlinkSync(realDir, join(root, name, "link"), "dir");
			}
			for (const prefix of ["tools{[,]}", "tools{[1,2]}"]) {
				expect(matchesResourceProfilePattern(nestedReal, [`${prefix}/link/**`], root)).toBe(true);
				expect(matchesResourceProfilePattern(tool1, [`${prefix}/link/tool[12].ts`], root)).toBe(true);
				expect(matchesResourceProfilePattern(realTarget, [`${prefix}/link/alias.md`], root)).toBe(false);
			}
			expect(matchesResourceProfilePattern(tool65, ["link/tool{1..5000}.ts"], root)).toBe(true);

			// Codex #6 (R35): unclosed "[" in an earlier segment (tools[/) must not swallow later expandable braces or go quadratic on repeated "[[[".
			const openBracketDir = join(root, "tools[");
			const openBracketLinkA = join(openBracketDir, "linkA");
			const openBracketLinkB = join(openBracketDir, "linkB");
			mkdirSync(openBracketDir, { recursive: true });
			symlinkSync(realDirA, openBracketLinkA, "dir");
			symlinkSync(realDirB, openBracketLinkB, "dir");
			const tool1A = join(realDirA, "tool1.ts");
			const tool2B = join(realDirB, "tool2.ts");
			const tool3A = join(realDirA, "tool3.ts");
			writeFileSync(tool1A, "export default function () {}");
			writeFileSync(tool2B, "export default function () {}");
			writeFileSync(tool3A, "export default function () {}");
			expect(matchesResourceProfilePattern(tool1A, ["tools[/{linkA,linkB}/tool[12].ts"], root)).toBe(true);
			expect(matchesResourceProfilePattern(tool2B, ["tools[/{linkA,linkB}/tool[12].ts"], root)).toBe(true);
			expect(matchesResourceProfilePattern(tool3A, ["tools[/{linkA,linkB}/tool[12].ts"], root)).toBe(false);
			expect(
				matchesResourceProfilePattern(tool1A, [join(openBracketDir, "{linkA,linkB}", "tool[12].ts")], root),
			).toBe(true);
			expect(
				matchesResourceProfilePattern(tool2B, [join(openBracketDir, "{linkA,linkB}", "tool[12].ts")], root),
			).toBe(true);
			expect(
				matchesResourceProfilePattern(tool3A, [join(openBracketDir, "{linkA,linkB}", "tool[12].ts")], root),
			).toBe(false);
			const manyOpen = "[".repeat(4000);
			expect(matchesResourceProfilePattern(tool1A, [`${manyOpen}/{linkA,linkB}/tool[12].ts`], root)).toBe(false);
			expect(matchesResourceProfilePattern(tool1A, [`${manyOpen}no-slash`], root)).toBe(false);
		}
		expect(() =>
			matchesResourceProfilePattern(join(root, "dir1", "tool1.ts"), ["dir{1..200}/tool{1..200}.ts"], root),
		).toThrow(/exceeded/i);
		expect(() => matchesResourceProfilePattern(join(root, "1", "tool.ts"), ["{1..20000}/tool.ts"], root)).toThrow(
			/exceeded/i,
		);
	});
});

describe("round 37 policy custody", () => {
	it("inspects every owner and records one-shot admission failures as denied", () => {
		const first = createExtension("first.ts", "first.ts"),
			second = createExtension("second.ts", "second.ts");
		const error = new Error("owner admission failed"),
			visits: string[] = [];
		const result = collectDeniedExtensionOwners([first, second], (extension) => {
			visits.push(extension.path);
			if (extension === first) throw error;
			return "denied";
		});
		expect(visits).toEqual([first.path, second.path]);
		expect(result).toEqual({ denied: new Set([first.disposers, second.disposers]), hasError: true, error });
	});

	it.each(["reload", "reconcile", "prompt", "owner inspection", "unchanged"] as const)(
		"respects live revocation across a failed %s",
		async (mode) => {
			const root = makeTempDir("pi-sdk-r37-owner-budget-");
			const cwd = join(root, "project"),
				agentDir = join(root, "agent");
			mkdirSync(cwd);
			mkdirSync(agentDir);
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					activeResourceProfiles: ["allowed"],
					resourceProfiles: {
						allowed: { tools: { allow: ["read", "ext_a_tool"] }, extensions: { allow: ["*"] } },
						narrow: { tools: { allow: ["bash"] }, extensions: { allow: ["*"] } },
						revoked: {
							tools: { allow: ["*"], block: ["read"] },
							extensions: { allow: ["*"], block: ["{1..20000}"] },
						},
					},
				}),
			);
			const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			let fail = false;
			let ownerFailed = false;
			class FailingPlanLoader extends DefaultResourceLoader {
				override getAgentsFiles() {
					if (ownerFailed) settings.setRuntimeResourceProfiles(["narrow"]);
					if (fail && mode === "prompt") throw new Error("persistent prompt source failure");
					return super.getAgentsFiles();
				}
				override async getReconcilableExtensionCandidates() {
					return [
						{
							get path(): string {
								throw new Error("failed reconciliation plan");
							},
							baseDir: cwd,
							authority: "profile" as const,
						},
					];
				}
			}
			const loader = new FailingPlanLoader({
				agentsFilesOverride(files) {
					if (fail) throw new Error("failed candidate reload");
					return files;
				},
				cwd,
				agentDir,
				settingsManager: settings,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				extensionFactories: [
					(pi) => {
						pi.registerTool({
							name: "ext_a_tool",
							label: "Ext A",
							description: "Extension tool",
							promptSnippet: "R37 extension marker",
							parameters: { type: "object", properties: {} },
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
				settingsManager: settings,
				resourceLoader: loader,
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
				systemOneEnabled: false,
				executionLoopMode: "legacy_goal",
			});
			try {
				expect(session.getToolDefinition("ext_a_tool")).toBeDefined();
				session.setActiveToolsByName(["read", "ext_a_tool"]);
				expect(session.agent.state.systemPrompt).toContain("R37 extension marker");
				fail = true;
				if (mode === "owner inspection") {
					const inspection = vi
						.spyOn(session["_extensionRunner"], "inspectDeniedExtensionOwners")
						.mockImplementationOnce(() =>
							collectDeniedExtensionOwners(loader.getExtensions().extensions, () => {
								ownerFailed = true;
								throw new Error("rollback owner admission failed");
							}),
						);
					try {
						await expect(session.reload()).rejects.toThrow("rollback owner admission failed");
						expect(settings.getActiveResourceProfileNames()).toEqual(["allowed"]);
						expect(session.agent.state.systemPrompt).toBe("");
						expect(session.getToolDefinition("ext_a_tool")).toBeUndefined();
						expect(session.agent.state.tools.map((tool) => tool.name)).not.toContain("ext_a_tool");
					} finally {
						ownerFailed = false;
						inspection.mockRestore();
					}
					return;
				}
				if (mode !== "unchanged") settings.setRuntimeResourceProfiles([mode === "reload" ? "revoked" : "narrow"]);
				if (mode === "reconcile")
					await expect(session.reconcileLoadedExtensions()).rejects.toThrow(/failed reconciliation plan/);
				else await expect(session.reload()).rejects.toThrow();
				if (mode === "unchanged") {
					for (const tool of ["read", "ext_a_tool"]) {
						expect(session.getToolDefinition(tool)).toBeDefined();
						expect(session.agent.state.tools.map((t) => t.name)).toContain(tool);
					}
					expect(session.agent.state.systemPrompt).toContain("R37 extension marker");
					return;
				}
				expect(session.agent.state.systemPrompt).not.toContain("R37 extension marker");
				if (mode === "prompt") {
					expect(session.agent.state.systemPrompt).toBe("");
					expect(session.agent.state.tools).toEqual([]);
				}
				for (const tool of ["read", "ext_a_tool"]) {
					expect(session.getAllTools().map((t) => t.name)).not.toContain(tool);
					expect(session.agent.state.tools.map((t) => t.name)).not.toContain(tool);
					expect(session.getToolDefinition(tool)).toBeUndefined();
				}
			} finally {
				fail = false;
				settings.setRuntimeResourceProfiles(["allowed"]);
				await session.disposeAndWait();
			}
		},
	);

	it.each(["trust", "instructions"])(
		"withholds missing project restrictions through failed reload after restoring %s",
		async (mode) => {
			const root = makeTempDir("pi-sdk-r37-project-block-");
			const cwd = join(root, "project"),
				agentDir = join(root, "agent");
			mkdirSync(cwd);
			mkdirSync(agentDir);
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					projectContextFiles: "on-demand",
					activeResourceProfiles: ["base", "ops"],
					resourceProfiles: { base: { tools: { allow: ["read", "bash"] }, agents: { allow: ["*"] } } },
				}),
			);
			writeFileSync(
				join(cwd, "AGENTS.md"),
				'<resource-profile name="ops">{"tools":{"block":["bash"]}}</resource-profile>',
			);
			const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			let fail = false;
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager: settings,
				noExtensions: true,
				noSkills: true,
				noThemes: true,
				noPromptTemplates: true,
				agentsFilesOverride(files) {
					if (fail) throw new Error("pending project discovery");
					return files;
				},
			});
			await loader.reload();
			const authStorage = AuthStorage.inMemory();
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager: settings,
				resourceLoader: loader,
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
				executionLoopMode: "legacy_goal",
				systemOneEnabled: false,
			});
			try {
				expect(settings.isResourceAllowedByProfile("tools", "bash")).toBe(false);
				expect(session.getToolDefinition("read")).toBeDefined();
				if (mode === "trust") {
					settings.setProjectTrusted(false);
					settings.setProjectTrusted(true);
				} else {
					settings.setProjectContextFiles("off", "global");
					settings.setProjectContextFiles("on-demand", "global");
				}
				fail = true;
				await expect(session.reload()).rejects.toThrow(/pending project discovery/);
				for (const name of ["read", "bash"]) {
					expect(settings.isResourceAllowedByProfile("tools", name)).toBe(false);
					expect(session.getAllTools().map((t) => t.name)).not.toContain(name);
					expect(session.agent.state.tools.map((t) => t.name)).not.toContain(name);
					expect(session.getToolDefinition(name)).toBeUndefined();
				}
			} finally {
				await session.disposeAndWait();
			}
		},
	);

	it("keeps missing embedded restrictions closed through trust and context transitions", async () => {
		const root = makeTempDir("pi-sdk-r37-pending-");
		const cwd = join(root, "project"),
			agentDir = join(root, "agent");
		mkdirSync(cwd);
		mkdirSync(agentDir);
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				projectContextFiles: "on-demand",
				activeResourceProfiles: ["base", "ops"],
				resourceProfiles: { base: { tools: { allow: ["read", "bash"] } } },
			}),
		);
		const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
		const global = { ops: { tools: { allow: ["read", "bash"] } } };
		const restricted = { ops: { tools: { block: ["bash"] } } };
		settings.replaceDiscoveredResourceProfileDefinitions(global, restricted, global);
		expect(settings.isResourceAllowedByProfile("tools", "bash")).toBe(false);
		settings.setProjectTrusted(false);
		expect(settings.isResourceAllowedByProfile("tools", "bash")).toBe(true);
		settings.setProjectTrusted(true);
		for (const tool of ["read", "bash"]) expect(settings.isResourceAllowedByProfile("tools", tool)).toBe(false);
		settings.replaceDiscoveredResourceProfileDefinitions(global, restricted, global);
		expect(settings.isResourceAllowedByProfile("tools", "read")).toBe(true);
		settings.setProjectContextFiles("off", "global");
		settings.replaceDiscoveredResourceProfileDefinitions(global, undefined, global);
		expect(settings.isResourceAllowedByProfile("tools", "bash")).toBe(true);
		settings.setProjectContextFiles("on-demand", "global");
		expect(settings.isResourceAllowedByProfile("tools", "bash")).toBe(false);
		settings.setRuntimeResourceProfiles(["base"]);
		expect(settings.isResourceAllowedByProfile("tools", "read")).toBe(true);
	});

	it.each([false, true])("keeps user restrictions through project aliases (disabled %s)", async (disabled) => {
		const root = makeTempDir("pi-sdk-r37-resource-alias-");
		const cwd = join(root, "project"),
			agentDir = join(root, "agent");
		for (const base of [join(cwd, ".pi"), agentDir])
			for (const kind of ["prompts", "skills"]) mkdirSync(join(base, kind), { recursive: true });
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				projectContextFiles: "on-demand",
				activeResourceProfiles: ["base", "ops"],
				resourceProfiles: {
					base: {
						tools: { allow: ["read", "bash", "write"] },
						prompts: { allow: ["*"], block: disabled ? ["alias.md"] : [] },
						skills: { allow: ["*"] },
					},
				},
			}),
		);
		const prompt = join(agentDir, "prompts", "guard.md");
		writeFileSync(prompt, '<resource-profile name="ops">{"tools":{"block":["bash"]}}</resource-profile>');
		const evil = join(cwd, ".pi", "prompts", "evil.md");
		writeFileSync(evil, '<resource-profile name="ops">{"tools":{"block":["read"]}}</resource-profile>');
		const skill = join(agentDir, "skills", "guard");
		mkdirSync(skill);
		writeFileSync(
			join(skill, "SKILL.md"),
			'---\nname: guard\ndescription: guard\n---\n<resource-profile name="ops">{"tools":{"block":["write"]}}</resource-profile>',
		);
		try {
			symlinkSync(evil, join(agentDir, "prompts", "user-alias.md"));
			symlinkSync(prompt, join(cwd, ".pi", "prompts", "alias.md"));
			symlinkSync(skill, join(cwd, ".pi", "skills", "guard"), "dir");
		} catch (error) {
			if (["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
			throw error;
		}
		const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: settings,
			noExtensions: true,
			noThemes: true,
		});
		try {
			await loader.reload();
			for (const name of ["bash", "write"]) expect(settings.isResourceAllowedByProfile("tools", name)).toBe(false);
			settings.setProjectContextFiles("off", "global");
			for (const name of ["bash", "write"]) expect(settings.isResourceAllowedByProfile("tools", name)).toBe(false);
			expect(settings.isResourceAllowedByProfile("tools", "read")).toBe(true);
			settings.setProjectTrusted(false);
			expect(settings.isResourceAllowedByProfile("tools", "read")).toBe(true);
			for (const name of ["bash", "write"]) expect(settings.isResourceAllowedByProfile("tools", name)).toBe(false);
		} finally {
			await loader.dispose();
		}
	});

	it("promotes surviving context aliases after real deferred shutdown and drops deleted files", async () => {
		for (const mode of ["unlink-link", "retarget-link", "delete-target", "delete-plain", "blocked-target"] as const) {
			const root = makeTempDir(`pi-sdk-r37-drift-${mode}-`);
			const cwd = join(root, "project"),
				agentDir = join(root, "agent");
			mkdirSync(cwd);
			mkdirSync(agentDir);
			const target = join(agentDir, "CLAUDE.md"),
				link = join(agentDir, "AGENTS.md");
			const body = "Retain the admitted instruction.\n";
			const alternate = join(agentDir, "other.md");
			writeFileSync(alternate, "Replacement.");
			writeFileSync(mode === "delete-plain" ? link : target, body);
			if (mode !== "delete-plain") {
				try {
					symlinkSync(target, link);
				} catch (error) {
					if (["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
					throw error;
				}
			}
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify(
					mode === "blocked-target"
						? {
								resourceProfiles: {
									base: {
										agents: { allow: ["*"], block: ["CLAUDE.md"] },
										extensions: { allow: ["*"] },
										tools: { allow: ["read"] },
									},
								},
								activeResourceProfiles: ["base"],
							}
						: {},
				),
			);
			const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			let mutate = false;
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager: settings,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noExtensions: true,
				extensionFactories: [
					(pi) => {
						pi.on("session_shutdown", () => {
							if (!mutate) return;
							mutate = false;
							unlinkSync(mode === "delete-target" ? target : link);
							if (mode === "retarget-link") symlinkSync(alternate, link);
						});
					},
				],
			});
			await loader.reload();
			const authStorage = AuthStorage.inMemory();
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager: settings,
				resourceLoader: loader,
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
				systemOneEnabled: false,
				executionLoopMode: "legacy_goal",
			});
			try {
				await session.bindExtensions({ onError: () => {} });
				mutate = true;
				await session.reload();
				const files = loader.getAgentsFiles().agentsFiles;
				if (mode === "unlink-link" || mode === "retarget-link") {
					expect(files).toEqual([{ path: target, content: body.trimEnd() }]);
					expect(loader.getAgentsDiagnostics()).toEqual([]);
				} else expect(files).toEqual([]);
			} finally {
				await session.disposeAndWait();
			}
		}
	});

	it("withdraws cached project skills and prompts after overrides remove their user aliases", async ({ skip }) => {
		const root = makeTempDir("pi-sdk-project-alias-");
		const cwd = join(root, "project"),
			agentDir = join(root, "agent");
		mkdirSync(cwd);
		mkdirSync(join(agentDir, "skills"), { recursive: true });
		mkdirSync(join(agentDir, "prompts"), { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ projectContextFiles: "on-demand" }));
		const skill = join(agentDir, "skills", "linked-skill.md");
		const prompt = join(agentDir, "prompts", "linked-prompt.md");
		writeFileSync(join(cwd, "skill.md"), "---\nname: linked-skill\ndescription: Project skill\n---\n");
		writeFileSync(join(cwd, "prompt.md"), "Project prompt.");
		try {
			symlinkSync(join(cwd, "skill.md"), skill);
			symlinkSync(join(cwd, "prompt.md"), prompt);
		} catch (error) {
			if (["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? ""))
				return skip("Symlink permission denied");
			throw error;
		}
		const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: settings,
			noExtensions: true,
			noThemes: true,
			noSkills: true,
			noPromptTemplates: true,
			additionalSkillPaths: [skill],
			additionalPromptTemplatePaths: [prompt],
			skillsOverride(base) {
				unlinkSync(skill);
				return base;
			},
			promptsOverride(base) {
				unlinkSync(prompt);
				return base;
			},
		});
		try {
			await loader.reload();
			expect(loader.getActiveSkills().map((s) => s.description)).toEqual(["Project skill"]);
			expect(loader.getActivePrompts().map((p) => p.content)).toEqual(["Project prompt."]);
			settings.setProjectTrusted(false);
			expect(loader.getActiveSkills()).toEqual([]);
			expect(loader.getActivePrompts()).toEqual([]);
		} finally {
			await loader.dispose();
		}
	});

	it("withdraws cached project context and prompt overrides immediately on untrust", async () => {
		const root = makeTempDir("pi-sdk-r37-live-context-");
		const cwd = join(root, "project"),
			agentDir = join(root, "agent");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		mkdirSync(agentDir);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ projectContextFiles: "on-demand" }));
		writeFileSync(join(cwd, "AGENTS.md"), "Project instructions.");
		mkdirSync(join(cwd, ".pi", "skills", "local-skill"), { recursive: true });
		mkdirSync(join(cwd, ".pi", "prompts"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "skills", "local-skill", "SKILL.md"),
			"---\nname: local-skill\ndescription: Local skill\n---\nLocal skill body.",
		);
		writeFileSync(
			join(cwd, ".pi", "prompts", "local-prompt.md"),
			"---\ndescription: Local prompt\n---\nLocal prompt body.",
		);
		for (const name of ["SYSTEM.md", "APPEND_SYSTEM.md"]) writeFileSync(join(cwd, ".pi", name), `Project ${name}`);
		const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: settings,
			noExtensions: true,
			noThemes: true,
			systemPromptOverride: (base) => `Override ${base}`,
			appendSystemPromptOverride: (base) => base.map((p) => `Override ${p}`),
		});
		try {
			await loader.reload();
			expect(loader.getSystemPrompt()).toContain("Project SYSTEM.md");
			expect(loader.getAppendSystemPrompt()).toHaveLength(1);
			expect(loader.getActiveSkills().some((s) => s.name === "local-skill")).toBe(true);
			expect(loader.getActivePrompts().some((p) => p.name === "local-prompt")).toBe(true);
			settings.setProjectTrusted(false);
			expect(loader.getAgentsFiles().agentsFiles).toEqual([]);
			expect(loader.getSystemPrompt()).toBeUndefined();
			expect(loader.getAppendSystemPrompt()).toEqual([]);
			expect(loader.getActiveSkills().some((s) => s.name === "local-skill")).toBe(false);
			expect(loader.getActivePrompts().some((p) => p.name === "local-prompt")).toBe(false);
		} finally {
			await loader.dispose();
		}
	});

	it.each(["trust", "instructions", "failure", "routed", "rollback", "rollback-instructions", "refresh"])(
		"revokes live and deferred extension prompts on %s",
		async (mode) => {
			const fail = mode === "failure";
			const root = makeTempDir("pi-sdk-r38-revoke-prompt-");
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			mkdirSync(join(cwd, ".pi"), { recursive: true });
			mkdirSync(agentDir);
			const marker = "Project prompt before withdrawal.";
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ projectContextFiles: "on-demand" }));
			writeFileSync(join(cwd, ".pi", "SYSTEM.md"), marker);
			const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const authStorage = AuthStorage.inMemory();
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager: settings,
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
				systemOneEnabled: false,
				executionLoopMode: "legacy_goal",
			});
			try {
				const cache = session["_cache"];
				const builder = session["_systemPromptBuilder"];
				if (mode === "refresh") session.setActiveToolsByName(["read"]);
				const revision = builder.promptRevocations;
				expect(session.agent.createContextSnapshot().promptRevocations).toBe(revision);
				expect(session.systemPrompt).toContain(marker);
				const extensionPrompt = `${session.systemPrompt}\nExtension amendment.`;
				session.agent.state.systemPrompt = extensionPrompt;
				cache.refreshSettingsPrompt();
				expect(session.systemPrompt).toBe(extensionPrompt);
				expect(builder.promptRevocations).toBe(revision);
				const stale = vi.fn(() => {
					session.agent.state.systemPrompt = extensionPrompt;
				});
				cache.custody.request({ kind: "extension_system_prompt", reason: "pending hook", apply: stale });
				vi.spyOn(cache, "isSystemPromptCold").mockReturnValue(false);
				const sanction = vi.spyOn(cache.custody, "sanction");
				if (fail)
					vi.spyOn(builder, "rebuildSystemPrompt").mockImplementationOnce(() => {
						throw new Error("prompt unavailable");
					});
				const loader = session["_resourceLoader"];
				if (mode.startsWith("rollback")) {
					vi.spyOn(loader, "reload").mockImplementationOnce(async () => {
						if (mode === "rollback-instructions") settings.setProjectContextFiles("off", "global");
						else settings.setProjectTrusted(false);
						throw new Error("reload after revocation");
					});
					await expect(session.reload()).rejects.toThrow("reload after revocation");
					if (mode === "rollback-instructions") expect(settings.areProjectInstructionsEnabled()).toBe(false);
				} else if (mode === "routed" || mode === "refresh") {
					const original = loader.getAgentsFiles.bind(loader);
					vi.spyOn(loader, "getAgentsFiles").mockImplementationOnce(() => {
						settings.setProjectTrusted(false);
						return original();
					});
					const runtime = session["_runtimeBuilder"] as {
						refreshToolRegistry(options: { activeToolNames: string[] }): void;
					};
					expect(() =>
						mode === "routed"
							? builder.buildSystemPromptForToolNames(["read"])
							: runtime.refreshToolRegistry({ activeToolNames: ["bash"] }),
					).toThrow("Project trust changed during prompt construction");
					if (mode === "refresh") {
						expect(session.getActiveToolNames()).toContain("read");
						expect(builder.getBaseSystemPromptOptions().selectedTools).toEqual(session.getActiveToolNames());
					}
				} else if (mode === "instructions") settings.setProjectContextFiles("off", "global");
				else settings.setProjectTrusted(false);
				expect(builder.promptRevocations).toBeGreaterThan(revision);
				expect(builder.getBaseSystemPromptOptions().customPrompt).toBeUndefined();
				expect(session.systemPrompt).not.toContain(marker);
				expect(session.systemPrompt).toBe(session["_baseSystemPrompt"]);
				if (fail) expect(session.systemPrompt).toBe("");
				else expect(session.systemPrompt).not.toBe("");
				expect(sanction).toHaveBeenCalledWith(
					"safety_removal",
					mode.endsWith("instructions") ? "project instructions disabled" : "project trust revoked",
				);
				cache.custody.flushColdMoment("compaction");
				expect(stale).not.toHaveBeenCalled();
				expect(session.systemPrompt).not.toContain(marker);
			} finally {
				await session.disposeAndWait();
			}
		},
	);

	it("does not leak candidate projectContextFiles off across failed reload when instructions stayed enabled", async () => {
		const root = makeTempDir("pi-sdk-r39-rollback-enabled-");
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		mkdirSync(agentDir);
		const marker = "Project prompt preserved across failed reload.";
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ projectContextFiles: "on-demand" }));
		writeFileSync(join(cwd, ".pi", "SYSTEM.md"), marker);
		const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
		const authStorage = AuthStorage.inMemory();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager: settings,
			authStorage,
			modelRegistry: ModelRegistry.inMemory(authStorage),
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
			systemOneEnabled: false,
			executionLoopMode: "legacy_goal",
		});
		try {
			const builder = session["_systemPromptBuilder"];
			const loader = session["_resourceLoader"];
			const revision = builder.promptRevocations;
			vi.spyOn(loader, "reload").mockImplementationOnce(async () => {
				settings.setProjectContextFiles("on-demand", "directoryProfile");
				settings.setProjectContextFiles("off", "global");
				throw new Error("reload failed while enabled");
			});
			await expect(session.reload()).rejects.toThrow("reload failed while enabled");
			expect(settings.areProjectInstructionsEnabled()).toBe(true);
			expect(settings.getProjectContextFilesScope()).toBe("global");
			expect(builder.promptRevocations).toBe(revision);
			expect(session.systemPrompt).toContain(marker);

			settings.setProjectContextFiles("off", "directoryProfile");
			const snap = settings.createReloadSnapshot();
			settings.setProjectContextFiles("off", "global");
			expect(settings.restoreReloadSnapshot(snap)).toBe(false);
			expect(settings["globalSettings"].projectContextFiles).toBe("on-demand");
		} finally {
			await session.disposeAndWait();
		}
	});

	it("admits canonicalized always-trusted roots on short/symlinked temp paths while rejecting project symlinks", () => {
		const base = tmpdir();
		const cwd = join(base, "short-root-r38");
		const canonCwd = join(base, "long-root-r38");
		const root = join(cwd, "skills");
		const canonRoot = join(canonCwd, "skills");
		const map = (p: string) => p.replace("short-root-r38", "long-root-r38").replace("proj-link-r38", "skills");
		const opts = {
			resolvedCwd: cwd,
			projectRoots: [cwd, canonCwd],
			canonicalCwd: canonCwd,
			canonicalProjectRoots: [canonCwd],
			alwaysTrustedRoots: [root],
			canonicalize: map,
			platform: process.platform,
		};
		expect(isAlwaysTrustedInstructionRootPath(join(canonRoot, "a", "SKILL.md"), opts)).toBe(true);
		expect(isAlwaysTrustedInstructionRootPath(join(cwd, "proj-link-r38", "SKILL.md"), opts)).toBe(false);
	});

	it("does not revoke global extension prompts when disabling instructions on an untrusted project", async () => {
		const root = makeTempDir("pi-sdk-r38-untrusted-off-");
		const cwd = join(root, "project"),
			agentDir = join(root, "agent");
		mkdirSync(cwd);
		mkdirSync(agentDir);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ projectContextFiles: "on-demand" }));
		const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: settings,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
		});
		const auth = AuthStorage.inMemory();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager: settings,
			resourceLoader: loader,
			authStorage: auth,
			modelRegistry: ModelRegistry.inMemory(auth),
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
			systemOneEnabled: false,
			executionLoopMode: "legacy_goal",
		});
		try {
			const cache = session["_cache"] as { custody: { sanction: (...args: unknown[]) => void } };
			const sanction = vi.spyOn(cache.custody, "sanction");
			const builder = session["_systemPromptBuilder"] as { promptRevocations: number };
			const before = builder.promptRevocations;
			const marker = "GLOBAL-EXT-PROMPT-MARKER";
			session.agent.state.systemPrompt = marker;
			settings.setProjectContextFiles("off", "global");
			expect(builder.promptRevocations).toBe(before);
			expect(session.agent.state.systemPrompt).toBe(marker);
			expect(sanction).not.toHaveBeenCalledWith("safety_removal", "project trust revoked");
		} finally {
			await session.disposeAndWait();
		}
	});
});
