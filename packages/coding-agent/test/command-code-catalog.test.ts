/** Command Code subscription discovery with an isolated cache and anonymous, synthetic HTTP responses. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMAND_CODE_CATALOG_URL } from "@caupulican/pi-ai/command-code-catalog";
import type { Model } from "@caupulican/pi-ai/types";
import { getKeybindings, setKeybindings } from "@caupulican/pi-tui";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { buildCommandCodeRequest } from "../../ai/src/providers/command-code-request.ts";
import { createToolNameMap } from "../../ai/src/utils/tool-names.ts";
import { parseArgs } from "../src/cli/args.ts";
import { listModels } from "../src/cli/list-models.ts";
import { refreshCommandCodeCatalog } from "../src/core/models/command-code-catalog.ts";
import { ModelRegistry } from "../src/core/models/model-registry.ts";
import {
	findInitialModel,
	resolveCliModel,
	resolveDefaultModelForProvider,
	resolveModelScopeWithDiagnostics,
} from "../src/core/models/model-resolver.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { cacheFile, configFile } from "../src/core/storage/agent-paths.ts";
import { AuthStorage } from "../src/core/storage/auth-storage.ts";
import { withFileLock } from "../src/core/util/atomic-file.ts";
import { KeybindingsManager } from "../src/core/util/keybindings.ts";
import { SYSTEM_TIMER_PORT } from "../src/core/util/timer-port.ts";
import { SessionManager } from "../src/kernel/node.ts";
import {
	bindCliRuntimeKey,
	buildSessionOptions,
	cliModelSource,
	prepareFastListModelsRegistry,
	refreshCliCommandCodeCatalog,
} from "../src/main.ts";
import { handleModelCommand, type SessionFlowHost } from "../src/modes/interactive/session-flow-commands.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";

const provider = "command-code";
const flash = "deepseek/deepseek-v4.1-flash";
const added = "example/new-flash";
const row = {
	id: flash,
	name: "Flash",
	aliases: [],
	behaviorProfile: "standard-v1",
	minimumPlan: "individual-go",
	context_length: 1000000,
	maxOutputTokens: null,
	inputModalities: ["text"],
	reasoningEfforts: ["high"],
	pricing: { inputCost: 4, outputCost: 5, cacheReadCost: 1 },
};
const snapshot = {
	object: "list",
	schemaVersion: 1,
	catalogVersion: "v1",
	refreshAfterSeconds: 900,
	roles: { default: flash },
	data: [
		row,
		{ ...row, id: added, aliases: ["example/alias"] },
		{ ...row, id: "hidden", hidden: true },
		{ ...row, id: "unsupported", behaviorProfile: "future-v2" },
		{ ...row, id: "unpriced", pricing: null },
	],
};

function setup() {
	vi.stubEnv("PI_OFFLINE", "0");
	vi.stubEnv("CMD_DISABLE_REMOTE_MODEL_CATALOG", "0");
	const dir = mkdtempSync(join(tmpdir(), "pi-command-code-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const storage = AuthStorage.inMemory({
		[provider]: { type: "oauth", access: "catalog-fixture-only", refresh: "", expires: Number.MAX_SAFE_INTEGER },
	});
	const modelsFile = configFile(dir, "models.json");
	const cache = cacheFile(dir, "command-code", "models.json");
	const request = vi.fn<typeof fetch>().mockRejectedValue(new Error("unexpected fetch"));
	vi.stubGlobal("fetch", request);
	const read = () => JSON.parse(readFileSync(cache, "utf8"));
	const expire = () => writeFileSync(cache, JSON.stringify({ ...read(), checkedAt: Date.now() - 901_000 }));
	return { dir, storage, modelsFile, cache, request, read, expire };
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

it("refreshes before listing and resolves a newly published alias to its actual outgoing model", async () => {
	const { dir, storage, request, cache } = setup();
	const auth = vi.spyOn(storage, "getApiKey");
	request.mockResolvedValueOnce(Response.json(snapshot));
	await refreshCliCommandCodeCatalog({ listModels: provider }, dir, storage);
	expect(request).toHaveBeenCalledExactlyOnceWith(
		COMMAND_CODE_CATALOG_URL,
		expect.objectContaining({ credentials: "omit", redirect: "error", signal: expect.any(AbortSignal) }),
	);
	expect(Object.fromEntries(new Headers(request.mock.calls[0][1]?.headers))).toEqual({ accept: "application/json" });
	expect(auth).not.toHaveBeenCalled();
	expect(readFileSync(cache, "utf8")).not.toContain("catalog-fixture-only");
	const registry = await prepareFastListModelsRegistry({
		agentDir: dir,
		authStorage: storage,
		settingsManager: SettingsManager.inMemory(),
	});
	expect(
		registry
			.getAvailable()
			.filter((m) => m.provider === provider)
			.map((m) => m.id),
	).toEqual([flash, added]);
	expect(registry.find(provider, flash)?.cost.input).toBe(4);
	expect(registry.find(provider, `${flash}-fast`)).toBeUndefined();
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	await listModels(registry, "example/alias");
	expect(log.mock.calls.flat().join(" ")).toContain(added);
	const selected = resolveCliModel({ cliModel: "command-code/example/alias:high", modelRegistry: registry });
	expect(selected.model?.id).toBe(added);
	const body = buildCommandCodeRequest(
		selected.model as Model<"command-code-generate">,
		{ messages: [] },
		createToolNameMap([]),
		{ cacheRetention: "none" },
	);
	expect(body.params.model).toBe(added);
	expect(
		resolveCliModel({ cliModel: "command-code/deepseek/deepseek-v4.1-flash-1214", modelRegistry: registry }).model,
	).toBeUndefined();
	expect(request).toHaveBeenCalledTimes(1);
});

it("forces list revalidation but preserves an unchanged version and its original metadata", async () => {
	const { dir, storage, request, read } = setup();
	request.mockResolvedValueOnce(Response.json(snapshot));
	await refreshCliCommandCodeCatalog({ listModels: provider }, dir, storage);
	await refreshCliCommandCodeCatalog({ provider }, dir, storage);
	expect(request).toHaveBeenCalledTimes(1);
	request.mockResolvedValueOnce(Response.json({ ...snapshot, data: [row] }));
	await refreshCliCommandCodeCatalog({ listModels: provider }, dir, storage);
	expect(request).toHaveBeenCalledTimes(2);
	expect(new Headers(request.mock.calls[1][1]?.headers).get("if-none-match")).toBe('"v1"');
	expect(read().body).toEqual(snapshot);
});

it("shares one live catalog and adopts price and identity changes without rolling them back on extension reload", async () => {
	const { storage, modelsFile, request, read } = setup();
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	const schedule = vi.spyOn(SYSTEM_TIMER_PORT, "setTimeout");
	const clear = vi.spyOn(SYSTEM_TIMER_PORT, "clearTimeout");
	const registry = ModelRegistry.create(storage, modelsFile);
	const updated = vi.fn();
	registry.subscribeRefresh(updated);
	registry.registerProvider(provider, { modelOverrides: { [flash]: { name: "Local" } } });
	request.mockResolvedValueOnce(Response.json(snapshot));
	const first = registry.watchModelCatalog();
	const last = registry.watchModelCatalog();
	onTestFinished(last);
	await registry.refreshModelCatalog("session");
	expect(request).toHaveBeenCalledTimes(1);
	expect(updated).toHaveBeenCalledTimes(1);
	const previous = registry.find(provider, added)!;
	expect(previous).toBeDefined();
	const saved = registry.createReloadSnapshot();
	await first();
	await first();
	now += 61_000;
	await registry.refreshModelCatalog("session");
	expect(request).toHaveBeenCalledTimes(1);
	request.mockResolvedValueOnce(new Response(null, { status: 304 }));
	await registry.refreshModelCatalog("lookup");
	expect(request).toHaveBeenCalledTimes(2);
	expect(read().checkedAt).toBe(now);
	expect(updated).toHaveBeenCalledTimes(1);
	const [poll, delay] = schedule.mock.calls.at(-1)!;
	SYSTEM_TIMER_PORT.clearTimeout(schedule.mock.results.at(-1)!.value);
	expect(delay).toBeGreaterThanOrEqual(900_000);
	expect(delay).toBeLessThanOrEqual(1_080_000);
	now += delay;
	request.mockResolvedValueOnce(
		Response.json({
			...snapshot,
			catalogVersion: "v2",
			refreshAfterSeconds: 1,
			data: [{ ...row, pricing: { ...row.pricing, inputCost: 7 } }],
		}),
	);
	poll();
	await registry.refreshModelCatalog("session");
	expect(request).toHaveBeenCalledTimes(3);
	expect(updated).toHaveBeenCalledTimes(2);
	registry.restoreReloadSnapshot(saved);
	expect(registry.resolveSelectionModel(previous)).toBeUndefined();
	expect(registry.find(provider, flash)).toMatchObject({ name: "Local", cost: { input: 7 } });
	const delayAfterUpdate = schedule.mock.calls.at(-1)![1];
	expect(delayAfterUpdate).toBeGreaterThanOrEqual(60_000);
	expect(delayAfterUpdate).toBeLessThanOrEqual(72_000);
	const timer = schedule.mock.results.at(-1)!.value;
	await last();
	expect(clear).toHaveBeenCalledWith(timer);
});

it("retains backoff across picker requests and auth reloads, caps retries and resets after a 304", async () => {
	const { dir, storage, modelsFile, request, read, expire } = setup();
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	const schedule = vi.spyOn(SYSTEM_TIMER_PORT, "setTimeout");
	request.mockResolvedValueOnce(Response.json({ ...snapshot, refreshAfterSeconds: 120 }));
	await refreshCommandCodeCatalog(dir, storage);
	expire();
	const old = read();
	const registry = ModelRegistry.create(storage, modelsFile);
	request.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "350" } }));
	const close = registry.watchModelCatalog();
	onTestFinished(close);
	await registry.refreshModelCatalog("session");
	const wait = schedule.mock.calls.at(-1)![1];
	expect(wait).toBeGreaterThanOrEqual(350_000);
	expect(wait).toBeLessThanOrEqual(420_000);
	now += 310_000;
	storage.reload();
	await registry.refreshForDiscovery();
	await registry.refreshModelCatalog("session");
	expect(request).toHaveBeenCalledTimes(2);
	expect(read()).toEqual(old);
	expect(schedule.mock.calls.at(-1)![1]).toBe(wait - 310_000);
	now += wait - 310_000;
	request.mockResolvedValueOnce(new Response(null, { status: 503, headers: { "retry-after": "7200" } }));
	await registry.refreshModelCatalog("lookup");
	expect(request).toHaveBeenCalledTimes(3);
	const [retry, delay] = schedule.mock.calls.at(-1)!;
	SYSTEM_TIMER_PORT.clearTimeout(schedule.mock.results.at(-1)!.value);
	expect(delay).toBe(480_000);
	now += delay;
	request.mockResolvedValueOnce(new Response(null, { status: 304 }));
	retry();
	await registry.refreshModelCatalog("session");
	expect(read().checkedAt).toBe(now);
	expect(request).toHaveBeenCalledTimes(4);
	expect(schedule.mock.calls.at(-1)![1]).toBeLessThanOrEqual(144_000);
});

it.each(["shutdown", "logout", "runtime-key"])(
	"drains a late response after %s without publishing it",
	async (reason) => {
		const { storage, modelsFile, request, cache } = setup();
		const registry = ModelRegistry.create(storage, modelsFile);
		const started = Promise.withResolvers<AbortSignal>();
		const reply = Promise.withResolvers<Response>();
		request.mockImplementationOnce((_input, init) => {
			started.resolve(init!.signal!);
			return reply.promise;
		});
		const close = registry.watchModelCatalog();
		const signal = await started.promise;
		storage.reload();
		expect(signal.aborted).toBe(false);
		if (reason === "logout") storage.logout(provider);
		if (reason === "runtime-key") storage.setRuntimeApiKey(provider, "fixture");
		expect(signal.aborted).toBe(reason !== "shutdown");
		const closed = vi.fn();
		const draining = close().then(closed);
		expect(signal.aborted).toBe(true);
		await Promise.resolve();
		expect(closed).not.toHaveBeenCalled();
		reply.resolve(Response.json(snapshot));
		await draining;
		expect(closed).toHaveBeenCalledTimes(1);
		expect(request).toHaveBeenCalledTimes(1);
		expect(() => readFileSync(cache)).toThrow(/ENOENT/);
		expect(registry.find(provider, added)).toBeUndefined();
	},
);

it("waits for an aborted refresh before publishing a replacement after immediate sign-in", async () => {
	const { storage, modelsFile, request, read } = setup();
	const schedule = vi.spyOn(SYSTEM_TIMER_PORT, "setTimeout");
	const registry = ModelRegistry.create(storage, modelsFile);
	const credential = storage.get(provider)!;
	const updated = vi.fn();
	registry.subscribeRefresh(updated);
	const started = Promise.withResolvers<AbortSignal>();
	const reply = Promise.withResolvers<Response>();
	request
		.mockImplementationOnce((_url, init) => {
			started.resolve(init!.signal!);
			return reply.promise;
		})
		.mockResolvedValueOnce(Response.json({ ...snapshot, catalogVersion: "replacement" }));
	const close = registry.watchModelCatalog();
	onTestFinished(close);
	const signal = await started.promise;
	storage.logout(provider);
	storage.set(provider, credential);
	expect(signal.aborted).toBe(true);
	const ready = registry.refreshModelCatalog("session");
	await Promise.resolve();
	expect(request).toHaveBeenCalledTimes(1);
	reply.resolve(Response.json({ ...snapshot, catalogVersion: "superseded", data: [row] }));
	await ready;
	expect(request).toHaveBeenCalledTimes(2);
	expect(read().body.catalogVersion).toBe("replacement");
	expect(registry.find(provider, added)).toBeDefined();
	expect(updated).toHaveBeenCalledTimes(1);
	expect(schedule.mock.calls.filter(([, delay]) => delay >= 900_000)).toHaveLength(1);
});

it("restores the disk request headers when a registration drops its model override", async () => {
	const { storage, modelsFile, request } = setup();
	const local = { headers: { "x-fixture": "disk-value" } };
	writeFileSync(modelsFile, JSON.stringify({ providers: { [provider]: { modelOverrides: { [flash]: local } } } }));
	request.mockResolvedValueOnce(Response.json(snapshot));
	const registry = ModelRegistry.create(storage, modelsFile);
	await registry.refreshForDiscovery();
	const headers = { "x-fixture": "extension-value" };
	registry.registerProvider(provider, { modelOverrides: { [flash]: { headers }, [added]: { headers } } });
	headers["x-fixture"] = "late-mutation";
	const auth = (id: string) => registry.getApiKeyAndHeaders(registry.find(provider, id)!);
	const active = await auth(flash);
	expect(active).toMatchObject({ ok: true, headers: { "x-fixture": "extension-value" } });
	registry.registerProvider(provider, { modelOverrides: {} });
	for (const reload of [false, true]) {
		if (reload) registry.refresh();
		expect(await auth(flash)).toMatchObject({ ok: true, ...local });
		const restored = await auth(added);
		expect(restored.ok).toBe(true);
		expect(restored.ok && restored.headers?.["x-fixture"]).toBeUndefined();
	}
});

it("projects local hidden choices from the same cache without changing automatic selection or access", async () => {
	const { storage, modelsFile, request, read } = setup();
	const id = "example/extra:free";
	const alias = "example/earlier:free";
	const data = [row, { ...row, id, hidden: true, aliases: [alias], pricing: null }];
	request.mockResolvedValueOnce(Response.json({ ...snapshot, data }));
	const registry = ModelRegistry.create(storage, modelsFile);
	await registry.refreshForDiscovery();
	const original = read();
	const byId = () => registry.getAvailable({ includeHidden: true }).filter((m) => m.provider === provider);
	expect(byId().map((m) => m.id)).toEqual([flash]);
	expect(registry.find(provider, id)).toBeUndefined();

	const configure = (includeHiddenModels: boolean) => {
		writeFileSync(modelsFile, JSON.stringify({ providers: { [provider]: { includeHiddenModels } } }));
		registry.refresh();
		expect(registry.getError()).toBeUndefined();
	};
	configure(true);
	const selected = registry.find(provider, alias)!;
	const settings = { getDefaultProvider: () => provider, getDefaultModel: () => alias };
	expect(findInitialModel(settings, registry).model).toEqual(selected);
	expect(selected).toMatchObject({ id, catalogHidden: true, costDefaulted: true, contextWindow: row.context_length });
	expect(byId().map((m) => m.id)).toEqual([flash, id]);
	expect(registry.getAvailable()).not.toContainEqual(selected);
	expect(registry.getAll()).not.toContainEqual(selected);
	expect(resolveDefaultModelForProvider(provider, [selected])).toBeUndefined();
	const resolve = (cliModel?: string, cliProvider?: string) =>
		resolveCliModel({ cliProvider, cliModel, modelRegistry: registry });
	expect(resolve(undefined, provider).model?.id).toBe(flash);
	expect(resolve(id, provider).model).toEqual(selected);
	expect(resolve(`${provider}/${alias}:high`)).toMatchObject({ model: selected, thinkingLevel: "high" });
	expect(resolve("extra", provider).model).toBeUndefined();
	expect(resolve(id).model).toBeUndefined();
	const glob = await resolveModelScopeWithDiagnostics([`${provider}/**`], registry);
	expect(glob.scopedModels.map(({ model }) => model.id)).toEqual([flash]);
	const scope = await resolveModelScopeWithDiagnostics([`${provider}/${alias}:high`], registry);
	expect(scope.scopedModels).toEqual([{ model: selected, thinkingLevel: "high" }]);
	expect((await resolveModelScopeWithDiagnostics(scope.selection, registry)).scopedModels).toEqual(scope.scopedModels);
	const output = vi.spyOn(console, "log").mockImplementation(() => {});
	await listModels(registry, alias);
	expect(output.mock.calls.flat().join("\n")).toContain("catalog-status");
	expect(output.mock.calls.flat().join("\n")).toMatch(/example\/extra:free.*hidden.*unpriced/);

	registry.setProviderModelScope(provider, [flash]);
	expect(byId().map((m) => m.id)).toEqual([flash]);
	expect(resolve(id, provider).model).toBeUndefined();
	registry.setProviderModelScope(provider, undefined);
	expect(registry.runtimeKeyModelSource(provider).find(provider, id)).toBeUndefined();
	configure(false);
	const restored = findInitialModel(settings, registry);
	expect(restored.model).toBeUndefined();
	expect(restored.error).toContain(`${provider}/${alias}`);
	expect(registry.resolveSelectionModel(selected)).toBeUndefined();
	expect(registry.find(provider, alias)).toBeUndefined();
	configure(true);
	expect(registry.find(provider, id)).toEqual(selected);
	storage.logout(provider);
	expect(registry.find(provider, id)).toBeUndefined();
	expect(read()).toEqual(original);
	expect(request).toHaveBeenCalledTimes(1);
});

it("limits the hidden flag to Command Code and marks incomplete price overrides as unknown", async () => {
	const { storage, modelsFile, request } = setup();
	writeFileSync(modelsFile, JSON.stringify({ providers: { openai: { includeHiddenModels: true } } }));
	const registry = ModelRegistry.create(storage, modelsFile);
	expect(registry.getError()).toContain("only supported by Command Code");
	const id = "example/hidden";
	const data = [row, { ...row, id, hidden: true, pricing: null }];
	request.mockResolvedValueOnce(Response.json({ ...snapshot, data }));
	await registry.refreshForDiscovery();
	const configure = (cost: Record<string, number>) => {
		const modelOverrides = { [id]: { cost } };
		writeFileSync(
			modelsFile,
			JSON.stringify({ providers: { [provider]: { includeHiddenModels: true, modelOverrides } } }),
		);
		registry.refresh();
		expect(registry.getError()).toBeUndefined();
		return registry.find(provider, id)!;
	};
	expect(configure({ input: 1 })).toMatchObject({ catalogHidden: true, costDefaulted: true });
	const cost = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };
	const priced = configure(cost);
	expect(priced).toMatchObject({ catalogHidden: true, cost });
	expect(priced.costDefaulted).toBeUndefined();
});

it("does not let an opted-in hidden choice survive a refresh that withdraws the row", async () => {
	const { storage, modelsFile, request, expire } = setup();
	writeFileSync(modelsFile, JSON.stringify({ providers: { [provider]: { includeHiddenModels: true } } }));
	request.mockResolvedValueOnce(Response.json(snapshot));
	const registry = ModelRegistry.create(storage, modelsFile);
	await registry.refreshForDiscovery();
	const selected = registry.find(provider, "hidden")!;
	expect(selected.catalogHidden).toBe(true);
	expire();
	request.mockResolvedValueOnce(Response.json({ ...snapshot, catalogVersion: "v2", data: [row] }));
	await registry.refreshForDiscovery();
	expect(registry.resolveSelectionModel(selected)).toBeUndefined();
	expect((await registry.getApiKeyAndHeaders(selected)).ok).toBe(false);
	const restored = findInitialModel(
		{ getDefaultProvider: () => provider, getDefaultModel: () => selected.id },
		registry,
	);
	expect(restored.error).toContain(`${provider}/${selected.id}`);
	expect(restored.model).toBeUndefined();
	expect(registry.find(provider, flash)).toBeDefined();
});

it("checks only explicit subscription discovery before CLI selection", async () => {
	const { dir, storage, request, expire, modelsFile } = setup();
	for (const args of [
		{},
		{ model: "openai/other" },
		{ provider: "other", model: "command-code/example" },
		{ models: ["other/*"] },
		{ provider, apiKey: "fixture-override" },
	]) {
		await refreshCliCommandCodeCatalog(args, dir, storage);
	}
	await refreshCommandCodeCatalog(dir, AuthStorage.inMemory({ [provider]: { type: "api_key", key: "fixture" } }));
	expect(request).not.toHaveBeenCalled();
	for (const args of [
		{ provider },
		{ model: "Command-Code/example/new-flash" },
		{ models: ["command-code/example/*"] },
	]) {
		request.mockResolvedValueOnce(Response.json(snapshot));
		await refreshCliCommandCodeCatalog(args, dir, storage);
		expire();
	}
	expect(request).toHaveBeenCalledTimes(3);
	const registry = ModelRegistry.create(storage, modelsFile);
	const selected = registry.find(provider, added)!;
	expect(selected).toBeDefined();
	const saved = registry.createReloadSnapshot();
	const key = { model: "command-code/example/new-flash", apiKey: "override-fixture" };
	const bind = vi.spyOn(storage, "setRuntimeApiKey");
	expect(() => bindCliRuntimeKey(key, registry, selected, [])).toThrow("is unavailable for this key");
	expect(() => bindCliRuntimeKey(key, registry, registry.find("openai", "gpt-4o"), [])).toThrow("unavailable");
	expect(() =>
		bindCliRuntimeKey(key, registry, registry.find(provider, flash), [{ type: "error", message: "missing" }]),
	).toThrow("missing");
	expect(bind).not.toHaveBeenCalled();
	const resolved = bindCliRuntimeKey(
		{ ...key, model: `command-code/${flash}` },
		registry,
		registry.find(provider, flash),
		[],
	);
	expect(bind).toHaveBeenCalledExactlyOnceWith(provider, key.apiKey);
	const retry = { ...key, apiKey: "second-fixture" };
	expect(() => bindCliRuntimeKey(retry, registry, selected, [])).toThrow("unavailable");
	expect(() => bindCliRuntimeKey(retry, registry, { ...selected }, [])).toThrow("unavailable");
	expect(bind).toHaveBeenCalledTimes(1);
	expect(storage.getRuntimeApiKey(provider)).toBe(key.apiKey);
	expect(bindCliRuntimeKey({ ...retry, model: flash }, registry, registry.find(provider, flash), [])).toEqual(
		resolved,
	);
	expect(storage.getRuntimeApiKey(provider)).toBe(retry.apiKey);
	registry.registerProvider("catalog-transition-fixture", {});
	expect(resolved).toEqual(registry.find(provider, flash));
	expect(registry.find(provider, added)).toBeUndefined();
	expect((await registry.getApiKeyAndHeaders(selected)).ok).toBe(false);
	registry.restoreReloadSnapshot(saved);
	expect(registry.find(provider, added)).toBeUndefined();
	await registry.refreshForDiscovery();
	expect(registry.find(provider, added)).toBeUndefined();
	storage.removeRuntimeApiKey(provider);
	expect(registry.find(provider, added)).toBeDefined();
	storage.logout(provider);
	expect(registry.find(provider, added)).toBeUndefined();
	expect(request).toHaveBeenCalledTimes(3);
});

it("resolves a key-only CLI identity before binding, without consulting or replacing an OAuth-only row", async () => {
	const { dir, storage, request, modelsFile } = setup();
	const registry = ModelRegistry.create(storage, modelsFile);
	const keyOnly = `${flash}-fast`;
	const bundled = registry.find(provider, keyOnly)!;
	expect(bundled).toBeDefined();
	request.mockResolvedValueOnce(Response.json(snapshot));
	await registry.refreshForDiscovery();
	expect(registry.find(provider, keyOnly)).toBeUndefined();
	const settings = SettingsManager.inMemory();
	const bind = vi.spyOn(storage, "setRuntimeApiKey");
	const launch = async (...args: string[]) => {
		const parsed = parseArgs(["--api-key", "fixture-override", ...args]);
		const source = cliModelSource(parsed, registry);
		const scope = parsed.models && (await resolveModelScopeWithDiagnostics(parsed.models, source));
		const { options, diagnostics } = buildSessionOptions(parsed, scope, false, source, settings, dir);
		return { parsed, model: options.model, diagnostics };
	};
	const qualified = await launch("--model", `command-code/${keyOnly}`);
	for (const selected of [
		qualified,
		await launch("--provider", provider, "--model", keyOnly),
		await launch("--models", `command-code/${keyOnly}`),
	]) {
		expect(selected.model).toEqual(bundled);
		expect(selected.diagnostics).toEqual([]);
	}
	const listing = cliModelSource({ apiKey: "fixture-override", listModels: provider }, registry);
	const unrelated = registry.find("openai", "gpt-4o")!;
	for (const flags of [{ listModels: provider }, { help: true }]) {
		expect(bindCliRuntimeKey({ apiKey: "fixture-override", ...flags }, registry, unrelated, [])).toBe(unrelated);
	}
	expect(bind).not.toHaveBeenCalled();
	expect(listing.getAvailable().some((model) => model.provider === provider && model.id === keyOnly)).toBe(true);
	expect((await launch("--model", `command-code/${added}`)).model).toBeUndefined();
	expect(registry.find(provider, added)).toBeDefined();
	registry.setProviderModelScope(provider, [flash]);
	expect((await launch("--model", `command-code/${keyOnly}`)).model).toBeUndefined();
	expect(() => bindCliRuntimeKey(qualified.parsed, registry, qualified.model, qualified.diagnostics)).toThrow(
		"unavailable for this key",
	);
	expect(bind).not.toHaveBeenCalled();
	registry.setProviderModelScope(provider, undefined);
	expect(bindCliRuntimeKey(qualified.parsed, registry, qualified.model, qualified.diagnostics)).toEqual(bundled);
	expect(bind).toHaveBeenCalledExactlyOnceWith(provider, "fixture-override");
	expect(registry.find(provider, added)).toBeUndefined();
	expect(request).toHaveBeenCalledTimes(1);
});

it.each(["forward", "backward"] as const)(
	"cycles %s past retired entries and out of a retired model",
	async (direction) => {
		const { dir, storage, request, modelsFile, expire } = setup();
		const registry = ModelRegistry.create(storage, modelsFile);
		const third = { ...row, id: "example/other" };
		request.mockResolvedValueOnce(Response.json({ ...snapshot, data: [...snapshot.data, third] }));
		await registry.refreshForDiscovery();
		const current = registry.find(provider, flash)!;
		const retired = registry.find(provider, added)!;
		const previous = registry.find(provider, third.id)!;
		const sessionManager = SessionManager.inMemory(ownerSessionStorageRoots(dir), dir);
		const settings = SettingsManager.inMemory();
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			sessionManager,
			authStorage: storage,
			modelRegistry: registry,
			settingsManager: settings,
			systemOneEnabled: false,
			tools: [],
			model: current,
			scopedModels: [
				{ model: current, thinkingLevel: "high" },
				{ model: retired },
				{ model: previous, thinkingLevel: "high" },
			],
		});
		try {
			const save = vi.spyOn(settings, "setDefaultModelAndProvider");
			expire();
			const updated = { ...third, name: "Updated", aliases: [added], pricing: { ...row.pricing, inputCost: 7 } };
			request.mockResolvedValueOnce(Response.json({ ...snapshot, catalogVersion: "v2", data: [row, updated] }));
			await registry.refreshForDiscovery();
			expect(registry.find(provider, added)?.id).toBe(third.id);
			expect(registry.resolveSelectionModel(retired)).toBeUndefined();
			const custom = { ...previous, baseUrl: "https://caller.invalid" };
			expect(registry.resolveSelectionModel(custom)).toBe(custom);
			const edits = sessionManager.getBranch().length;
			await expect(session.setModel(retired)).rejects.toThrow("no longer available");
			await expect(session.setModel(previous, { isCurrent: () => false })).rejects.toThrow("superseded");
			expect(sessionManager.getBranch()).toHaveLength(edits);
			expect(save).not.toHaveBeenCalled();
			await expect(session.cycleModel(direction)).resolves.toMatchObject({
				model: { provider, id: third.id, cost: { input: 7 } },
				thinkingLevel: "high",
				isScoped: true,
			});
			expect(save).toHaveBeenCalledExactlyOnceWith(provider, third.id);
			registry.setProviderModelScope(provider, [third.id]);
			await expect(session.cycleModel(direction)).resolves.toBeUndefined();
			expect(save).toHaveBeenCalledTimes(1);

			registry.setProviderModelScope(provider, undefined);
			expire();
			request.mockResolvedValueOnce(Response.json({ ...snapshot, catalogVersion: "v3", data: [row] }));
			await registry.refreshForDiscovery();
			expect(registry.resolveSelectionModel(session.model!)).toBeUndefined();
			await expect(session.cycleModel(direction)).resolves.toMatchObject({
				model: { provider, id: flash },
				thinkingLevel: "high",
				isScoped: true,
			});
			expect(save).toHaveBeenLastCalledWith(provider, flash);
			const settled = sessionManager.getBranch().length;
			await expect(session.cycleModel(direction)).resolves.toBeUndefined();
			session.setScopedModels([]);
			await expect(session.cycleModel(direction)).resolves.toBeUndefined();
			expect(sessionManager.getBranch()).toHaveLength(settled);
			expect(save).toHaveBeenCalledTimes(2);

			expire();
			request.mockResolvedValueOnce(
				Response.json({ ...snapshot, catalogVersion: "v4", data: [...snapshot.data, third] }),
			);
			await registry.refreshForDiscovery();
			session.setScopedModels([{ model: retired }, { model: previous }]);
			await expect(session.cycleModel(direction)).resolves.toMatchObject({
				model: { provider, id: direction === "forward" ? added : third.id },
			});
		} finally {
			await session.disposeAndWait();
		}
	},
);

it.each(["memory", "disk"])(
	"keeps registered Command Code metadata aligned with the active key: %s",
	async (source) => {
		const { storage, modelsFile, request } = setup();
		const registry =
			source === "memory" ? ModelRegistry.inMemory(storage) : ModelRegistry.create(storage, modelsFile);
		if (source === "disk") {
			request.mockResolvedValueOnce(Response.json(snapshot));
			await registry.refreshForDiscovery();
		}
		registry.registerProvider(provider, {
			modelOverrides: { [flash]: { contextWindow: 12000 } },
			oauth: {
				name: "Command Code fixture",
				login: async () => {
					throw new Error("unexpected login");
				},
				refreshToken: async () => {
					throw new Error("unexpected refresh");
				},
				getApiKey: (cred) => cred.access,
				modifyModels: (models) =>
					models.map((m) => (m.provider === provider && m.id === flash ? { ...m, contextWindow: 24000 } : m)),
			},
		});
		onTestFinished(() => registry.unregisterProvider(provider));
		const selected = registry.find(provider, flash)!;
		expect(selected.contextWindow).toBe(24000);
		const saved = registry.createReloadSnapshot();
		const bound = bindCliRuntimeKey({ provider, model: flash, apiKey: "fixture-override" }, registry, selected, []);
		expect(bound?.contextWindow).toBe(12000);
		const checkOverride = async () => {
			expect(registry.find(provider, flash)).toEqual(bound);
			expect(await registry.getApiKeyAndHeaders(selected)).toMatchObject({ ok: true, model: bound });
		};
		await checkOverride();
		registry.registerProvider("unrelated-fixture", {});
		await checkOverride();
		registry.restoreReloadSnapshot(saved);
		await checkOverride();
		storage.removeRuntimeApiKey(provider);
		expect(registry.find(provider, flash)?.contextWindow).toBe(24000);
		storage.logout(provider);
		expect(registry.find(provider, flash)?.contextWindow).toBe(12000);
		expect(request).toHaveBeenCalledTimes(source === "disk" ? 1 : 0);
	},
);

it("notices expiry without a credential event and restores the same local and registered overrides", async () => {
	const { dir, storage, modelsFile, request } = setup();
	const expires = Date.now() + 60_000;
	const login = { type: "oauth" as const, access: "fixture", refresh: "", expires };
	storage.set(provider, login);
	writeFileSync(
		modelsFile,
		JSON.stringify({ providers: { [provider]: { modelOverrides: { [added]: { name: "Original" } } } } }),
	);
	request.mockResolvedValueOnce(Response.json(snapshot));
	await refreshCommandCodeCatalog(dir, storage);
	const registry = ModelRegistry.create(storage, modelsFile);
	registry.registerProvider(provider, { modelOverrides: { [added]: { contextWindow: 12000 } } });
	const expected = { name: "Original", contextWindow: 12000 };
	expect(registry.find(provider, added)).toMatchObject(expected);
	const saved = registry.createReloadSnapshot();
	writeFileSync(modelsFile, "{}");
	const revision = storage.changeRevision;
	vi.spyOn(Date, "now").mockReturnValue(expires);
	expect(registry.find(provider, added)).toBeUndefined();
	expect(storage.changeRevision).toBe(revision);
	registry.refresh();
	registry.restoreReloadSnapshot(saved);
	expect(registry.find(provider, added)).toBeUndefined();
	storage.set(provider, { ...login, expires: expires + 60_000 });
	expect(registry.find(provider, added)).toMatchObject(expected);
	storage.setRuntimeApiKey(provider, "fixture");
	registry.registerProvider("unrelated-fixture", {});
	expect(registry.find(provider, added)).toBeUndefined();
	storage.removeRuntimeApiKey(provider);
	expect(registry.find(provider, added)).toMatchObject(expected);
	expect(request).toHaveBeenCalledTimes(1);
});

it.each(["logout", "override", "offline", "disabled", "unchanged"])(
	"rechecks discovery eligibility after a lock wait: %s",
	async (state) => {
		const { dir, storage, request, cache, read, expire } = setup();
		request.mockResolvedValueOnce(Response.json(snapshot));
		await refreshCommandCodeCatalog(dir, storage);
		expire();
		const stale = read();
		request.mockClear().mockResolvedValueOnce(Response.json({ ...snapshot, catalogVersion: "after-wait" }));
		let queued!: Promise<void>;
		await withFileLock(cache, () => {
			queued = refreshCommandCodeCatalog(dir, storage);
			if (state === "logout") storage.logout(provider);
			if (state === "override") storage.setRuntimeApiKey(provider, "fixture-override");
			if (state === "offline") vi.stubEnv("PI_OFFLINE", "1");
			if (state === "disabled") vi.stubEnv("CMD_DISABLE_REMOTE_MODEL_CATALOG", "1");
		});
		await queued;
		expect(request).toHaveBeenCalledTimes(state === "unchanged" ? 1 : 0);
		if (state === "unchanged") expect(read().body.catalogVersion).toBe("after-wait");
		else expect(read()).toEqual(stale);
	},
);

it("does not renew stale data on an empty validator and retries with the original version", async () => {
	const { dir, storage, request, expire, read } = setup();
	request.mockResolvedValueOnce(Response.json(snapshot));
	await refreshCommandCodeCatalog(dir, storage);
	expire();
	const stale = read();
	request.mockResolvedValueOnce(new Response(null, { status: 304, headers: { etag: "" } }));
	await refreshCommandCodeCatalog(dir, storage);
	expect(read()).toEqual(stale);
	request.mockResolvedValueOnce(new Response(null, { status: 304, headers: { etag: '"v1"' } }));
	await refreshCommandCodeCatalog(dir, storage);
	await refreshCommandCodeCatalog(dir, storage);
	expect(request).toHaveBeenCalledTimes(3);
	expect(read().checkedAt).toBeGreaterThan(stale.checkedAt);
	expect(read().body).toEqual(snapshot);
});

it("shares one failed refresh with the fallback picker and retries on the next opening", async () => {
	const { storage, modelsFile, request, expire, read } = setup();
	const registry = ModelRegistry.create(storage, modelsFile);
	request.mockResolvedValueOnce(Response.json(snapshot));
	await registry.refreshForDiscovery();
	expire();
	const stale = read();
	request.mockClear().mockRejectedValueOnce(new Error("offline service"));
	initTheme("dark");
	const previous = getKeybindings();
	setKeybindings(new KeybindingsManager());
	onTestFinished(() => setKeybindings(previous));
	const session = { modelScope: {}, scopedModels: [], setModel: vi.fn() };
	const open = async (search?: string) => {
		const rendered = Promise.withResolvers<void>();
		const host = {
			session,
			modelRegistry: registry,
			settingsManager: SettingsManager.inMemory(),
			ui: { requestRender: rendered.resolve },
			extensionRunner: { emit: vi.fn() },
			showSelector: ((create) => {
				create(vi.fn());
			}) satisfies SessionFlowHost["showSelector"],
		};
		await handleModelCommand(host as unknown as SessionFlowHost, search);
		await rendered.promise;
	};
	await open("command-code/example/missing");
	expect(session.setModel).not.toHaveBeenCalled();
	expect(request).toHaveBeenCalledTimes(1);
	expect(registry.find(provider, added)).toBeDefined();
	expect(read()).toEqual(stale);
	request.mockResolvedValueOnce(Response.json({ ...snapshot, catalogVersion: "retry" }));
	await open();
	expect(request).toHaveBeenCalledTimes(2);
	expect(read().body.catalogVersion).toBe("retry");
});

it("serializes concurrent pickers, revalidates only a valid cache, and keeps local overrides and provider scopes", async () => {
	const { storage, modelsFile, request, read, expire } = setup();
	writeFileSync(
		modelsFile,
		JSON.stringify({ providers: { [provider]: { modelOverrides: { [added]: { name: "Local name" } } } } }),
	);
	const first = ModelRegistry.create(storage, modelsFile);
	const second = ModelRegistry.create(storage, modelsFile);
	expect(first.find(provider, added)).toBeUndefined();
	first.setProviderModelScope(provider, [added]);
	first.registerProvider(provider, { modelOverrides: { [added]: { contextWindow: 12000 } } });
	onTestFinished(() => first.unregisterProvider(provider));
	request.mockResolvedValueOnce(Response.json(snapshot));
	await Promise.all([first.refreshForDiscovery(), second.refreshForDiscovery()]);
	expect(request).toHaveBeenCalledTimes(1);
	expect(first.find(provider, added)).toMatchObject({ name: "Local name", contextWindow: 12000 });
	expect(
		first
			.getAvailable()
			.filter((m) => m.provider === provider)
			.map((m) => m.id),
	).toEqual([added]);
	expect(second.find(provider, added)?.contextWindow).toBe(1000000);
	expect(resolveCliModel({ cliProvider: provider, cliModel: flash, modelRegistry: first }).model).toBeUndefined();
	expect(resolveCliModel({ cliModel: flash, modelRegistry: first }).model?.provider).not.toBe(provider);
	expect(resolveCliModel({ cliProvider: provider, cliModel: flash, modelRegistry: second }).model?.id).toBe(flash);
	expire();
	request.mockResolvedValueOnce(new Response(null, { status: 304 }));
	await first.refreshForDiscovery();
	expect(new Headers(request.mock.calls[1][1]?.headers).get("if-none-match")).toBe('"v1"');
	expect(read().body).toEqual(snapshot);
	await second.refreshForDiscovery();
	expect(request).toHaveBeenCalledTimes(2);
	expire();
	request.mockResolvedValueOnce(
		Response.json({
			...snapshot,
			catalogVersion: "v2",
			data: [{ ...row, pricing: { ...row.pricing, inputCost: 7 } }],
		}),
	);
	await first.refreshForDiscovery();
	expect(first.find(provider, flash)?.cost.input).toBe(7);
	expect(first.find(provider, added)).toBeUndefined();
	expect(first.getAvailable().filter((m) => m.provider === provider)).toEqual([]);
	expect(resolveCliModel({ cliProvider: provider, modelRegistry: first }).model).toBeUndefined();
});

it("does not replace a requested model with a faster sibling, a different service or a late reply", async () => {
	const { storage, request, modelsFile, expire, read } = setup();
	const registry = ModelRegistry.create(storage, modelsFile);
	const fast = `${flash}-fast`;
	request.mockResolvedValueOnce(
		Response.json({ ...snapshot, roles: { default: fast }, data: [{ ...row, id: fast }] }),
	);
	await registry.refreshForDiscovery();
	const sibling = registry.find(provider, fast)!;
	expect(sibling).toBeDefined();
	const choice = {
		getAll: () => [sibling, { ...sibling, provider: "other", id: `command-code/${flash}` }],
		getAvailable: () => [sibling],
		hasConfiguredAuth: () => true,
		find: () => undefined,
	};
	expect(resolveCliModel({ cliModel: `command-code/${flash}`, modelRegistry: choice }).model).toBeUndefined();
	const filtered = { ...choice, isModelInProviderScope: () => false };
	expect(resolveCliModel({ cliModel: `command-code/${flash}:high`, modelRegistry: filtered }).model).toBeUndefined();
	const scope = await resolveModelScopeWithDiagnostics(
		[`command-code/${flash}`, `command-code/${fast}:free`, "command-code/deepseek/*:high"],
		{ getAvailable: choice.getAll },
	);
	expect(scope.diagnostics.map((item) => item.code)).toEqual(["no-match", "no-match"]);
	expect(scope.scopedModels).toEqual([{ model: sibling, thinkingLevel: "high" }]);
	expire();
	const stale = read();
	const abort = new AbortController();
	vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(abort.signal);
	request.mockImplementationOnce(async () => {
		abort.abort();
		return Response.json({ ...snapshot, catalogVersion: "late" });
	});
	await registry.refreshForDiscovery();
	expect(request).toHaveBeenCalledTimes(2);
	expect(read()).toEqual(stale);
	request.mockResolvedValueOnce(Response.json({ ...snapshot, catalogVersion: "recovery" }));
	await registry.refreshForDiscovery();
	expect(registry.find(provider, added)).toBeDefined();
	expect(read().body.catalogVersion).toBe("recovery");
});

it("uses the last valid list on failures, isolates agents and rejects corrupt or incompatible disk snapshots", async () => {
	const { storage, modelsFile, dir, cache, request, expire, read } = setup();
	const registry = ModelRegistry.create(storage, modelsFile);
	request.mockResolvedValueOnce(Response.json(snapshot));
	await registry.refreshForDiscovery();
	expire();
	const old = read();
	for (const response of [
		Response.json({ ...snapshot, data: [] }),
		Response.json({ ...snapshot, data: [row, row] }),
		Response.json({ ...snapshot, data: [{ ...row, reasoningEfforts: ["future"] }] }),
		new Response("broken"),
		new Response(null, { status: 503 }),
	]) {
		request.mockResolvedValueOnce(response);
		await registry.refreshForDiscovery();
		expect(read()).toEqual(old);
		expect(registry.find(provider, added)).toBeDefined();
	}
	vi.stubEnv("PI_OFFLINE", "1");
	await registry.refreshForDiscovery();
	expect(registry.find(provider, added)).toBeDefined();
	expect(
		ModelRegistry.create(storage, configFile(join(dir, "other"), "models.json")).find(provider, added),
	).toBeUndefined();
	vi.stubEnv("PI_OFFLINE", "0");
	vi.stubEnv("CMD_DISABLE_REMOTE_MODEL_CATALOG", "1");
	await registry.refreshForDiscovery();
	expect(registry.find(provider, added)).toBeUndefined();
	vi.stubEnv("CMD_DISABLE_REMOTE_MODEL_CATALOG", "0");
	await ModelRegistry.inMemory(storage).refreshForDiscovery();
	await refreshCommandCodeCatalog(dir, AuthStorage.inMemory());
	expect(request).toHaveBeenCalledTimes(6);
	for (const input of [
		"malformed",
		JSON.stringify({ ...old, piVersion: "older" }),
		JSON.stringify({ ...old, url: "https://other.invalid" }),
	]) {
		writeFileSync(cache, input);
		request.mockResolvedValueOnce(new Response(null, { status: 304 }));
		await registry.refreshForDiscovery();
		expect(new Headers(request.mock.calls.at(-1)?.[1]?.headers).has("if-none-match")).toBe(false);
		expect(registry.find(provider, added)).toBeUndefined();
		expect(registry.find(provider, flash)).toBeDefined();
	}
	request.mockResolvedValueOnce(Response.json(snapshot));
	await registry.refreshForDiscovery();
	expect(registry.find(provider, added)).toBeDefined();
});
