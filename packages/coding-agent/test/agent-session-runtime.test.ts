import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import {
	activatePreparedCliSession,
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "../src/core/agent-session-services.ts";
import { createSessionCommandEnvironment } from "../src/core/autonomy/session-command-environment.ts";
import { interfaceLanguage, setInterfaceLanguage } from "../src/core/language/interface-text.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { applyResourceProfileOptions } from "../src/core/settings/resource-profile-blocks.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { AuthStorage } from "../src/core/storage/auth-storage.ts";
import { PERSISTENT_MODE_RULE, TASK_OWNERSHIP_RULE } from "../src/kernel/provider-prompt-contracts.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { readerProfile } from "./fixtures/orchestration-profile.ts";
import { runtimeFixture } from "./fixtures/session-runtime.ts";

it.each(["full", "lean", "minimal"] as const)(
	"tracks Persistent across %s Astra effort, tool and owner prompt changes",
	async (mode) => {
		using home = mkdtempDisposableSync(join(tmpdir(), "pi-astra-"));
		const cwd = home.path;
		const agentDir = join(cwd, "agent");
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: getModel("openai-codex", "gpt-6.3-astra"),
			thinkingLevel: "low",
			authStorage: AuthStorage.inMemory(),
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
			settingsManager: SettingsManager.inMemory({
				modelCapability: { mode },
				memorySystem: "okf",
				autoLearn: { enabled: false },
				proactivity: { enabled: false },
			}),
			systemOneEnabled: false,
		});
		try {
			const prompt = () => session.agent.state.systemPrompt;
			const originalTools = session.getActiveToolNames();
			const ordinary = prompt();
			expect(ordinary).toContain(TASK_OWNERSHIP_RULE);
			expect(ordinary).not.toContain(PERSISTENT_MODE_RULE);
			await session.setThinkingLevelAsync("persistent");
			expect(session.thinkingLevel).toBe("persistent");
			expect(prompt().split(PERSISTENT_MODE_RULE)).toHaveLength(2);
			session.setActiveToolsByName([]);
			expect(prompt()).not.toContain(TASK_OWNERSHIP_RULE);
			expect(prompt()).not.toContain(PERSISTENT_MODE_RULE);
			session.setActiveToolsByName(originalTools);
			expect(prompt()).toContain(PERSISTENT_MODE_RULE);
			session.ownerSystemPrompt.set("Answer briefly.");
			await session.setThinkingLevelAsync("low");
			expect(prompt()).toBe("Answer briefly.");
			session.ownerSystemPrompt.set(undefined);
			expect(prompt()).toBe(ordinary);
		} finally {
			await session.disposeAndWait();
		}
	},
);

it("rejects setup without retiring the original runtime or consuming the next replacement", async () => {
	const { runtime, manager, closed, resource } = runtimeFixture();
	const original = runtime.session;
	const failure = new Error("setup failed");
	await expect(
		runtime.newSession({
			setup: async () => {
				throw failure;
			},
		}),
	).rejects.toBe(failure);
	expect(runtime.session).toBe(original);
	expect(runtime.sessionManager).toBe(manager);
	expect(runtime.isReplacing).toBe(false);
	expect(resource.stop).not.toHaveBeenCalled();
	expect(closed).toEqual([]);
	await expect(runtime.newSession()).resolves.toEqual({ cancelled: false });
	await runtime.dispose();
	expect(closed).toEqual([0, 2]);
});

it("vetoes retirement before teardown if the host cannot preserve pending input", async () => {
	const { runtime, manager, closed, resource } = runtimeFixture();
	const original = runtime.session;
	const invalidate = vi.fn();
	const failure = new Error("unable to hold input");
	const preserve = vi.fn().mockImplementationOnce(() => {
		throw failure;
	});
	runtime.setBeforeSessionInvalidate(invalidate, preserve);
	await expect(runtime.newSession()).rejects.toMatchObject({
		phase: "admission",
		recovered: true,
		transitionError: failure,
	});
	expect(runtime.session).toBe(original);
	expect(runtime.sessionManager).toBe(manager);
	expect(runtime.isReplacing).toBe(false);
	expect(invalidate).not.toHaveBeenCalled();
	expect(resource.stop).not.toHaveBeenCalled();
	expect(closed).toEqual([]);
	await expect(runtime.newSession()).resolves.toEqual({ cancelled: false });
	expect(invalidate).toHaveBeenCalledOnce();
	await runtime.dispose();
	expect(closed).toEqual([0, 2]);
});

it("treats shutdown before preparation as a refused admission and skips setup", async () => {
	const { runtime, manager, closed, reasons, resource } = runtimeFixture();
	const setup = vi.fn(async () => {});
	const replacement = runtime.newSession({ setup });
	const quitting = runtime.dispose({ remainingMs: 10_000 });
	await expect(replacement).rejects.toMatchObject({ phase: "admission", recovered: true });
	await quitting;
	expect(setup).not.toHaveBeenCalled();
	expect(reasons).toEqual([]);
	expect(runtime.sessionManager).toBe(manager);
	expect(resource.start).not.toHaveBeenCalled();
	expect(closed).toEqual([0]);
});

it("keeps the installed replacement when its follow-up callback fails", async () => {
	const { runtime, manager, closed, reasons, resource } = runtimeFixture();
	const context = {};
	runtime.setRebindSession(async (session) => {
		Object.assign(session, { createReplacedSessionContext: () => context });
	});
	const failure = new Error("callback failed");
	const withSession = vi.fn(async () => {
		expect(runtime.isReplacing).toBe(true);
		await expect(runtime.newSession()).rejects.toThrow("already in progress");
		throw failure;
	});
	await expect(runtime.newSession({ withSession })).rejects.toMatchObject({
		replacementCommitted: true,
		callbackError: failure,
	});
	expect(withSession).toHaveBeenCalledExactlyOnceWith(context);
	expect(runtime.isReplacing).toBe(false);
	expect(runtime.sessionManager).not.toBe(manager);
	expect(reasons).toEqual(["new"]);
	expect(resource.start).toHaveBeenCalledExactlyOnceWith(runtime.session, runtime);
	await runtime.dispose();
	expect(closed).toEqual([0, 1]);
});

it("reconstructs the previous owner after an in-memory fork fails to bind", async () => {
	const { runtime, manager, closed, reasons, resource } = runtimeFixture();
	const entry = manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	const rebound: SessionManager[] = [];
	runtime.setRebindSession(async () => {
		rebound.push(runtime.sessionManager);
		if (rebound.length === 1) throw new Error("rebind failed");
	});
	await expect(runtime.fork(entry)).rejects.toMatchObject({ phase: "activation", recovered: true });
	expect(reasons).toEqual(["fork", "resume"]);
	expect(rebound[0]!.isPersisted()).toBe(false);
	expect(rebound[0]!.getEntryCount()).toBe(0);
	expect(runtime.sessionManager).toBe(manager);
	expect(resource.start).toHaveBeenCalledExactlyOnceWith(runtime.session, runtime);
	await runtime.dispose();
	expect(closed).toEqual([0, 1, 2]);
});

it("owns an activation returned after shutdown without retiring the predecessor twice", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { runtime, closed, reasons, resource } = runtimeFixture(() => {
		entered.resolve();
		return release.promise;
	});
	const replacement = runtime.newSession();
	await entered.promise;
	await expect(runtime.newSession()).rejects.toThrow("already in progress");
	const quitting = runtime.dispose({ remainingMs: 10_000 });
	release.resolve();
	await expect(replacement).rejects.toMatchObject({ phase: "activation", recovered: false });
	await quitting;
	expect(reasons).toEqual(["new"]);
	expect(closed).toEqual([0, 1]);
	expect(resource.start).not.toHaveBeenCalled();
	expect(resource.stop).toHaveBeenCalledTimes(1);
});

it.each(["ordinary", "budgeted"])(
	"rejects a commit interrupted by %s quit during the last resource start and stops the candidate once",
	async (kind) => {
		const { runtime, closed, reasons, resource } = runtimeFixture();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		resource.start.mockImplementationOnce(() => {
			started.resolve();
			return release.promise;
		});
		const withSession = vi.fn(async () => {});
		const replacement = runtime.newSession({ withSession });
		await started.promise;
		const quitting = kind === "ordinary" ? runtime.dispose() : runtime.dispose({ remainingMs: 10_000 });
		release.resolve();
		await expect(replacement).rejects.toMatchObject({ phase: "activation", recovered: false });
		await quitting;
		expect(withSession).not.toHaveBeenCalled();
		expect(reasons).toEqual(["new"]);
		expect(resource.start).toHaveBeenCalledOnce();
		expect(resource.stop).toHaveBeenCalledTimes(2);
		expect(closed).toEqual([0, 1]);
		await expect(runtime.newSession()).rejects.toThrow("already been disposed");
	},
);

it("joins concurrent closes and keeps replacement closed while failed cleanup is retried", async () => {
	const { runtime, closed, resource } = runtimeFixture();
	const failure = new Error("stop failed");
	resource.stop.mockRejectedValueOnce(failure);
	const closing = runtime.dispose();
	await expect(Promise.allSettled([closing, runtime.dispose()])).resolves.toEqual([
		{ status: "rejected", reason: failure },
		{ status: "rejected", reason: failure },
	]);
	await expect(runtime.newSession()).rejects.toThrow("already been disposed");
	await runtime.dispose();
	await runtime.dispose();
	expect(resource.stop).toHaveBeenCalledTimes(2);
	expect(closed).toEqual([0]);
});

it.each([
	["en", "Pi could not start the new session. Your previous session is active again. Some cleanup steps failed."],
	[
		"pt-BR",
		"O Pi não conseguiu iniciar a nova sessão. Sua sessão anterior está ativa novamente. Algumas etapas da limpeza falharam.",
	],
] as const)("keeps the restored session usable and reports incomplete cleanup in %s", async (language, notice) => {
	const previous = interfaceLanguage();
	const { runtime, manager, closed, reasons, resource } = runtimeFixture();
	try {
		await setInterfaceLanguage(language);
		const original = runtime.session;
		const activation = new Error("Startup stopped.\nPrivate trace");
		const cleanup = new Error("Internal cleanup detail");
		resource.start.mockRejectedValueOnce(activation);
		resource.stop.mockResolvedValueOnce(undefined).mockRejectedValueOnce(cleanup);
		await expect(runtime.newSession()).rejects.toMatchObject({
			message: `${notice} Startup stopped.`,
			phase: "activation",
			recovered: true,
			transitionError: activation,
			recoveryError: { errors: [cleanup] },
		});
		expect(runtime.session).not.toBe(original);
		expect(runtime.sessionManager).toBe(manager);
		await expect(runtime.newSession()).resolves.toEqual({ cancelled: false });
		expect(reasons).toEqual(["new", "resume", "new"]);
	} finally {
		await setInterfaceLanguage(previous);
		await runtime.dispose();
	}
	expect(closed).toEqual([0, 1, 2, 3]);
});

it("blocks replacements after failed restoration and retries only the resource whose cleanup failed", async () => {
	const { runtime, closed, resource } = runtimeFixture();
	runtime.setRebindSession(
		vi.fn().mockRejectedValueOnce(new Error("candidate rejected")).mockResolvedValue(undefined),
	);
	const next = {
		start: vi.fn(async () => {
			throw new Error("restore start failed");
		}),
		stop: vi.fn(),
	};
	runtime.registerSessionResource(next);
	resource.stop.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("cleanup failed"));
	await expect(runtime.newSession()).rejects.toMatchObject({ phase: "activation", recovered: false });
	await expect(runtime.newSession()).rejects.toThrow("Session recovery failed");
	expect(resource.start).toHaveBeenCalledOnce();
	expect(resource.stop).toHaveBeenCalledTimes(2);
	await runtime.dispose();
	expect(resource.stop).toHaveBeenCalledTimes(3);
	expect(next.stop).toHaveBeenCalledTimes(2);
	expect(closed).toEqual([0, 1, 2]);
});

it.each(["cli", "sdk"] as const)(
	"keeps CLI flags on activation and reloads new SDK profile definitions (%s)",
	async (launch) => {
		using home = mkdtempDisposableSync(join(tmpdir(), "pi-launch-"));
		const cwd = home.path;
		const agentDir = join(cwd, "agent");
		const settingsManager = SettingsManager.inMemory({
			memorySystem: "okf",
			systemOne: { enabled: false },
			proactivity: { enabled: false },
			autoLearn: { enabled: false },
		});
		const orchestrationProfile = readerProfile("reader", "gpt-4.1");
		orchestrationProfile.modelPolicy.candidates[0]!.provider = "openai";
		applyResourceProfileOptions(settingsManager, {}, orchestrationProfile.resourceProfileNames);
		const disposed = vi.fn();
		const factory = vi.fn();
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			settingsManager,
			authStorage: AuthStorage.inMemory({ openai: { type: "api_key", key: "synthetic-session-fixture" } }),
			extensionFlagValues: new Map([["witness", "chosen"]]),
			resourceLoaderOptions: {
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				installMissingPackages: false,
				extensionFactories: [
					(pi) => {
						factory();
						pi.registerFlag("witness", { type: "string", default: "initial" });
						pi.onDispose(disposed);
					},
				],
			},
		});
		try {
			for (const provider of ["openrouter", "openai-codex"])
				services.modelRegistry.setProviderModelScope(provider, []);
			const prepared = services.resourceLoader.getExtensions().runtime;
			expect(prepared.flagValues.get("witness")).toBe("chosen");
			const sessionManager = SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd);
			const inputs = { services, sessionManager, orchestrationProfile };
			const opened =
				launch === "cli"
					? await activatePreparedCliSession(inputs)
					: await createAgentSessionFromServices({ ...inputs, resourceProfileDefinitions: { later: {} } });
			try {
				expect(opened.session.model?.id).toBe("gpt-4.1");
				expect(opened.extensionsResult.runtime === prepared).toBe(launch === "cli");
				expect(opened.getExtensionRunner().getFlagValues().get("witness")).toBe(
					launch === "cli" ? "chosen" : "initial",
				);
				expect(factory).toHaveBeenCalledTimes(launch === "cli" ? 1 : 2);
			} finally {
				await opened.session.disposeAndWait();
			}
		} finally {
			await services.resourceLoader.dispose?.();
		}
		expect(disposed).toHaveBeenCalledTimes(factory.mock.calls.length);
	},
);

it("warms a shell without requesting project credentials and applies session policy to a custom backend", () => {
	const lookup = vi.fn((cwd: string) => ({ PROJECT: cwd }));
	const commands = createSessionCommandEnvironment(undefined, "warm", lookup, () => ({}));
	const base = { PATH: "provided", BW_SESSION: "fixture" };
	try {
		expect(commands.shellEnvironment(base)).toEqual({ PATH: "provided" });
		expect(lookup).not.toHaveBeenCalled();
		expect(commands.shellEnvironment(base, "chosen")).toEqual({ PATH: "provided", PROJECT: "chosen" });
		expect(lookup).toHaveBeenCalledOnce();
		expect(base.BW_SESSION).toBe("fixture");
	} finally {
		commands.dispose();
	}
});
