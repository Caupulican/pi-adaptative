/** Exercises quota ownership through the mounted workbench, credential store and registry. */
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { type AssistantMessage, CommandCodeAccountError, createEmptyUsage } from "@caupulican/pi-ai";
import { Container } from "@caupulican/pi-tui";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session-contracts.ts";
import { CacheClock } from "../src/core/cache-clock.ts";
import { ExhaustedProviderRegistry } from "../src/core/models/billing-failover-controller.ts";
import { ModelRegistry } from "../src/core/models/model-registry.ts";
import {
	configuredUsageAccount,
	effectiveAccountKey,
	providerAccountKey,
	resolveProviderAccountKey,
} from "../src/core/provider-admission/account-key.ts";
import {
	AccountCredentialsUnavailableError,
	AccountUsageMonitor,
	createDefaultAccountUsageAdapters,
	getSharedAccountUsageMonitor,
} from "../src/core/provider-admission/account-usage-monitor.ts";
import * as admissionWatch from "../src/core/provider-admission/admission-watch.ts";
import { observeProviderResult, ProviderLimitStore } from "../src/core/provider-admission/limit-state.ts";
import {
	type AccountUsageAdapter,
	type AccountUsageSnapshot,
	accountUsageApiKey,
	listAuthenticatedAccounts,
} from "../src/core/provider-admission/usage-overview.ts";
import { AuthStorage, InMemoryAuthStorageBackend, type OAuthCredential } from "../src/core/storage/auth-storage.ts";
import * as configValues from "../src/core/util/resolve-config-value.ts";
import * as quotaStatus from "../src/modes/interactive/components/usage-window-status.ts";
import { MAX_QUOTA_WINDOW_AGE_WITHOUT_RESET_MS } from "../src/modes/interactive/components/usage-window-status.ts";
import { InteractiveLayout, type InteractiveLayoutPort } from "../src/modes/interactive/interactive-layout.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";
import * as shell from "../src/utils/shell.ts";

const gh = vi.hoisted(() => vi.fn());
// Native ESM bindings cannot be replaced with spyOn. Wrap only the observed exports.
vi.mock("node:child_process", async (load) => {
	const real = await load<typeof import("node:child_process")>();
	return { ...real, execFile: gh, execSync: vi.fn(real.execSync), spawnSync: vi.fn(real.spawnSync) };
});
vi.mock("node:fs", async (load) => {
	const real = await load<typeof import("node:fs")>();
	return { ...real, statSync: vi.fn(real.statSync) };
});
vi.mock(import("../src/core/util/resolve-config-value.ts"), async (load) => {
	const real = await load();
	return { ...real, resolveConfigValueUncached: vi.fn(real.resolveConfigValueUncached) };
});
vi.mock(import("../src/utils/shell.ts"), async (load) => {
	const real = await load();
	return { ...real, getShellConfig: vi.fn(real.getShellConfig) };
});
vi.mock(import("../src/core/provider-admission/admission-watch.ts"), async (load) => {
	const real = await load();
	return { ...real, retainDirectoryWatch: vi.fn(real.retainDirectoryWatch) };
});
vi.mock(import("../src/modes/interactive/components/usage-window-status.ts"), async (load) => {
	const real = await load();
	return { ...real, selectQuotaWindows: vi.fn(real.selectQuotaWindows) };
});

const provider = "anthropic";
const credential = (accountId: string): OAuthCredential => ({
	type: "oauth",
	accountId,
	access: `access-${accountId}`,
	refresh: `refresh-${accountId}`,
	expires: Date.now() + 86_400_000,
});

beforeAll(() => initTheme("dark"));
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	vi.resetAllMocks();
	vi.useRealTimers();
});

function accountFixture(
	activeProvider = provider,
	auth = AuthStorage.inMemory({
		[activeProvider]: activeProvider === provider ? credential("first") : { type: "api_key", key: "stored-key" },
	}),
) {
	const registry = ModelRegistry.inMemory(auth);
	const model = registry.getAll().find((candidate) => candidate.provider === activeProvider)!;
	vi.spyOn(registry, "getAuthenticatedProviders").mockReturnValue([activeProvider]);
	return { auth, registry, model };
}

it.each(["command-code", "openrouter"])(
	"fences stale and mismatched %s API-key observations before dispatch",
	async (id) => {
		const { registry } = accountFixture(id);
		const send = vi.fn<typeof fetch>();
		const adapter = createDefaultAccountUsageAdapters(send).find((entry) => entry.provider === id)!;
		const account = listAuthenticatedAccounts(registry)[0]!;
		expect(adapter.request({ ...account, provider: "different" }, registry)).toBeUndefined();
		const request = adapter.request(account, registry)!;
		await expect(request.run(new AbortController().signal, () => false)).resolves.toBeUndefined();
		expect(send).not.toHaveBeenCalled();
	},
);

it.each(["anthropic", "google-antigravity", "xai"])(
	"binds %s usage metadata to the current OAuth token only",
	async (id) => {
		const { registry } = accountFixture(id, AuthStorage.inMemory({ [id]: credential("original") }));
		const send = vi.fn<typeof fetch>();
		const adapter = createDefaultAccountUsageAdapters(send).find((entry) => entry.provider === id)!;
		const account = listAuthenticatedAccounts(registry)[0]!;
		expect(adapter.request({ ...account, auth: "environment" }, registry)).toBeUndefined();
		vi.spyOn(registry, "getApiKeyForProvider").mockResolvedValue("different-access");
		const request = adapter.request(account, registry)!;
		const { signal } = new AbortController();
		await expect(request.run(signal, () => false)).resolves.toBeUndefined();
		await expect(request.run(signal, () => true)).rejects.toBeInstanceOf(AccountCredentialsUnavailableError);
		expect(send).not.toHaveBeenCalled();
	},
);

it("keeps the dashboard's other account readings and refresh deadlines during a focused refresh", async () => {
	const { registry, auth } = accountFixture();
	const other = "command-code";
	auth.set(other, { type: "api_key", key: "other-key" });
	vi.mocked(registry.getAuthenticatedProviders).mockReturnValue([provider, other]);
	const accounts = listAuthenticatedAccounts(registry);
	const run = vi.fn(async () => ({ windows: [] }));
	const adapters: AccountUsageAdapter[] = [provider, other].map((id) => ({
		provider: id,
		request: (account) => ({ account, run }),
	}));
	let now = 1000;
	const monitor = new AccountUsageMonitor({ adapters, now: () => now });
	const currentAccountKey = (id: string) => effectiveAccountKey(auth, id);
	await monitor.refresh(accounts, registry, { currentAccountKey, onlyAccountKey: accounts[1]!.accountKey });
	now += 60_000;
	run.mockRejectedValueOnce(new CommandCodeAccountError("slow down", 429, 120_000));
	await monitor.refresh(accounts, registry, { currentAccountKey, onlyAccountKey: accounts[1]!.accountKey });
	const otherReading = monitor.state(accounts[1]!, registry);
	expect(otherReading).toMatchObject({ kind: "failed", last: { observedAt: 1000 }, nextRefreshAt: 181_000 });
	now += 31_000;
	await monitor.refresh(accounts, registry, { currentAccountKey, onlyAccountKey: accounts[0]!.accountKey });
	expect(monitor.state(accounts[1]!, registry)).toEqual(otherReading);
	await monitor.refresh(accounts, registry, { currentAccountKey, force: true });
	expect(run).toHaveBeenCalledTimes(3);
});

it("records late 429 retry deadlines even after switching accounts mid-flight", async () => {
	let now = 1_000;
	let activeProvider = "command-code";
	let rejectLate!: (error: unknown) => void;
	const run = vi.fn(
		() =>
			new Promise<{ windows: [] }>((_, reject) => {
				rejectLate = reject;
			}),
	);
	const monitor = new AccountUsageMonitor({
		adapters: [{ provider: "command-code", request: (account) => ({ account, run }) }],
		now: () => now,
	});
	const auth = AuthStorage.inMemory({ "command-code": { type: "api_key", key: "k1" } });
	const registry = ModelRegistry.inMemory(auth);
	const acctA = {
		provider: "command-code",
		displayName: "Command Code",
		accountKey: "command-code#a",
		accountLabel: "a",
		auth: "api_key" as const,
	};
	const pending = monitor.refresh([acctA], registry, {
		currentAccountKey: () => (activeProvider === "command-code" ? "command-code#a" : "command-code#b"),
	});
	activeProvider = "other";
	rejectLate(new CommandCodeAccountError("slow down", 429, 120_000));
	await pending;
	activeProvider = "command-code";
	expect(monitor.canRefresh(acctA.accountKey, true)).toBe(false);
	now += 35_000;
	await monitor.refresh([acctA], registry, { currentAccountKey: () => acctA.accountKey, force: true });
	expect(run).toHaveBeenCalledTimes(1);
});

it("falls back to models.json when an unset stored env ref resolves to undefined", async () => {
	const id = "command-code";
	const auth = AuthStorage.inMemory({ [id]: { type: "api_key", key: "$UNSET_QUOTA_KEY" } });
	const registry = ModelRegistry.inMemory(auth);
	vi.spyOn(registry, "getAuthenticatedProviders").mockReturnValue([id]);
	vi.stubEnv("UNSET_QUOTA_KEY", undefined);
	vi.stubEnv("COMMAND_CODE_API_KEY", undefined);
	registry.registerProvider(id, { baseUrl: "https://example.test", apiKey: "models-json-key" });
	const accounts = listAuthenticatedAccounts(registry, () => true);
	expect(accounts[0]!.accountKey).toBe(providerAccountKey(id, { type: "api_key", key: "models-json-key" }));
	expect(await accountUsageApiKey(accounts[0]!, registry)).toBe("models-json-key");
});

it.each(["environment", "models.json", "stored"] as const)(
	"isolates readings and live retry deadlines across registries and rotating %s keys",
	async (source) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(1_000_000);
		const id = "openrouter";
		const auth = AuthStorage.inMemory();
		const registry = ModelRegistry.inMemory(auth);
		const other = ModelRegistry.inMemory(auth);
		vi.spyOn(registry, "getAuthenticatedProviders").mockReturnValue([id]);
		vi.spyOn(other, "getAuthenticatedProviders").mockReturnValue([]);
		vi.stubEnv("OPENROUTER_API_KEY", undefined);
		if (source === "models.json")
			registry.registerProvider(id, { baseUrl: "https://example.test", apiKey: "$QUOTA_FIXTURE_KEY" });
		if (source === "stored") auth.set(id, { type: "api_key", key: "$QUOTA_FIXTURE_KEY" });
		const variable = source === "environment" ? "OPENROUTER_API_KEY" : "QUOTA_FIXTURE_KEY";
		vi.stubEnv(variable, "first-key");
		const monitor = getSharedAccountUsageMonitor(registry);
		const isolated = getSharedAccountUsageMonitor(other);
		expect(getSharedAccountUsageMonitor(registry)).toBe(monitor);
		expect(isolated).not.toBe(monitor);
		const currentAccountKey = (provider: string) => effectiveAccountKey(auth, provider, registry);
		const first = listAuthenticatedAccounts(registry, () => true)[0]!;
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () => Response.json({ data: { total_credits: 10, total_usage: 2 } }));
		await monitor.refresh([first], registry, { currentAccountKey });
		expect(monitor.state(first, registry).kind).toBe("fetched");
		vi.setSystemTime(1_060_000);
		fetch.mockImplementation(async () => new Response(null, { status: 429, headers: { "retry-after": "120" } }));
		await monitor.refresh([first], registry, { currentAccountKey });
		const failure = monitor.state(first, registry);
		expect(failure).toMatchObject({ kind: "failed", last: { observedAt: 1_000_000 }, nextRefreshAt: 1_180_000 });
		await isolated.refresh(listAuthenticatedAccounts(other), other, { currentAccountKey });
		expect(monitor.state(first, registry)).toEqual(failure);
		await monitor.refresh([], registry, { currentAccountKey });
		await monitor.refresh([first], registry, { currentAccountKey, force: true });
		expect(monitor.state(first, registry)).toEqual(failure);
		expect(monitor.canRefresh(first.accountKey, true)).toBe(false);
		vi.stubEnv(variable, "second-key");
		const second = listAuthenticatedAccounts(registry, () => true)[0]!;
		const expected = providerAccountKey(id, { type: "api_key", key: "second-key" });
		expect(second.accountKey).toBe(expected);
		expect(second.accountKey).not.toBe(first.accountKey);
		if (source === "stored") expect(resolveProviderAccountKey(auth, id)).toBe(expected);
		expect(await accountUsageApiKey(second, registry)).toBe("second-key");
		expect(monitor.state(second, registry).kind).toBe("idle");
		fetch.mockClear();
		await monitor.refresh([second], registry, { currentAccountKey });
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(monitor.state(second, registry).kind).toBe("failed");
		expect(monitor.state(second, registry)).not.toHaveProperty("last");
	},
);

it.each(["stored", "models.json"])(
	"binds each %s command result to its request without executing it on reads",
	async (source) => {
		const id = "command-code";
		const auth = AuthStorage.inMemory();
		const registry = ModelRegistry.inMemory(auth);
		vi.stubEnv("COMMAND_CODE_API_KEY", undefined);
		vi.spyOn(registry, "getAuthenticatedProviders").mockReturnValue([id]);
		if (source === "stored") auth.set(id, { type: "api_key", key: "!fixture-credential" });
		else registry.registerProvider(id, { baseUrl: "https://example.test", apiKey: "!fixture-credential" });
		const resolve = vi
			.mocked(configValues.resolveConfigValueUncached)
			.mockReturnValueOnce("key-a")
			.mockReturnValueOnce("key-b");
		expect(effectiveAccountKey(auth, id, registry)).toBe(id);
		const first = listAuthenticatedAccounts(registry, () => true)[0]!;
		expect(effectiveAccountKey(auth, id, registry)).toBe(first.accountKey);
		const second = listAuthenticatedAccounts(registry, () => true)[0]!;
		expect(second.accountKey).not.toBe(first.accountKey);
		expect(effectiveAccountKey(auth, id, registry)).toBe(second.accountKey);
		expect(resolveProviderAccountKey(auth, id, "key-a")).toBe(first.accountKey);
		expect(await accountUsageApiKey(first, registry)).toBe("key-a");
		expect(await accountUsageApiKey(second, registry)).toBe("key-b");
		expect(resolve).toHaveBeenCalledTimes(2);
	},
);

it("scopes prepared command identities to the current provider, command and config kind", () => {
	const config = { apiKey: "!command-one" };
	const resolve = vi.mocked(configValues.resolveConfigValueUncached).mockReturnValue("prepared-key");
	const prepared = () => configuredUsageAccount("one", config, true)?.accountKey;
	const current = () => configuredUsageAccount("one", config, false)?.accountKey;
	const expected = providerAccountKey("one", { type: "api_key", key: "prepared-key" });
	expect(prepared()).toBe(expected);
	expect(current()).toBe(expected);
	expect(configuredUsageAccount("two", config, false)?.accountKey).toBe("two");
	expect(prepared()).toBe(expected);
	config.apiKey = "!command-two";
	expect(current()).toBe("one");
	expect(prepared()).toBe(expected);
	config.apiKey = "static-key";
	expect(current()).toBe(providerAccountKey("one", { type: "api_key", key: config.apiKey }));
	config.apiKey = "!command-two";
	expect(current()).toBe("one");
	config.apiKey = "";
	expect(configuredUsageAccount("one", config, false)).toBeUndefined();
	config.apiKey = "!command-one";
	expect(current()).toBe("one");
	expect(resolve).toHaveBeenCalledTimes(3);
});

it("keeps normal request authentication and quota on the same stored command result", async () => {
	const id = "command-code";
	const command = "!quota-cache-fixture";
	vi.mocked(shell.getShellConfig).mockReturnValue({ shell: "fixture-shell", args: ["-c"] });
	const auth = AuthStorage.inMemory({ [id]: { type: "api_key", key: command } });
	const registry = ModelRegistry.inMemory(auth);
	vi.spyOn(registry, "getAuthenticatedProviders").mockReturnValue([id]);
	let result = "key-a";
	const exec = vi.mocked(childProcess.execSync).mockImplementation(() => result);
	const spawn = vi.mocked(childProcess.spawnSync).mockImplementation(() => ({
		pid: 1,
		output: [null, result, ""],
		status: 0,
		signal: null,
		stdout: result,
		stderr: "",
	}));
	try {
		expect(auth.getKnownCredentialValues()).not.toContain("key-a");
		expect(exec.mock.calls.length + spawn.mock.calls.length).toBe(0);
		expect(await auth.getApiKey(id)).toBe("key-a");
		expect(auth.getKnownCredentialValues()).toContain("key-a");
		expect(exec.mock.calls.length + spawn.mock.calls.length).toBe(1);
		const first = listAuthenticatedAccounts(registry)[0]!;
		expect(first.accountKey).toBe(providerAccountKey(id, { type: "api_key", key: "key-a" }));
		result = "key-b";
		const second = listAuthenticatedAccounts(registry, () => true)[0]!;
		expect(second.accountKey).not.toBe(first.accountKey);
		expect(await auth.getApiKey(id)).toBe("key-b");
		expect(await accountUsageApiKey(second, registry)).toBe("key-b");
		expect(effectiveAccountKey(auth, id, registry)).toBe(second.accountKey);
		expect(exec.mock.calls.length + spawn.mock.calls.length).toBe(2);
		expect(await accountUsageApiKey(first, registry)).toBeUndefined();
		result = "";
		const afterFailure = listAuthenticatedAccounts(registry, () => true)[0]!;
		expect(afterFailure.accountKey).toBe(second.accountKey);
		expect(effectiveAccountKey(auth, id, registry)).toBe(second.accountKey);
		expect(await accountUsageApiKey(afterFailure, registry)).toBe("key-b");
		expect(await auth.getApiKey(id)).toBe("key-b");
	} finally {
		configValues.clearConfigValueCache();
	}
});

it("classifies runtime keys as metered even when their value matches a stored OAuth token", () => {
	const { auth, registry, model } = accountFixture();
	expect(registry.isUsingSubscription(model)).toBe(true);
	const original = listAuthenticatedAccounts(registry)[0]!;
	const key = credential("first").access;
	auth.setRuntimeApiKey(provider, key);
	expect(registry.isUsingOAuth(model)).toBe(false);
	expect(registry.isUsingSubscription(model)).toBe(false);
	expect(listAuthenticatedAccounts(registry)[0]).toMatchObject({
		auth: "environment",
		accountKey: providerAccountKey(provider, { type: "api_key", key }),
	});
	auth.removeRuntimeApiKey(provider);
	expect(listAuthenticatedAccounts(registry)[0]).toEqual(original);
});

it("notifies after session-only credential changes and isolates observer failures", () => {
	const backend = new InMemoryAuthStorageBackend();
	const auth = AuthStorage.fromStorage(backend);
	const changed = vi.fn((id?: string) => (id ? auth.get(id) : undefined));
	auth.onDidChange(() => {
		throw new Error("observer failed");
	});
	const unsubscribe = auth.onDidChange(changed);
	const next = credential("replacement");
	vi.spyOn(backend, "withLock").mockImplementationOnce(() => {
		throw new Error("write unavailable");
	});
	expect(auth.set(provider, next)).toBe(false);
	expect(changed).toHaveLastReturnedWith(next);
	auth.logout(provider);
	expect(changed).toHaveBeenCalledTimes(2);
	expect(changed).toHaveLastReturnedWith(undefined);
	auth.reload();
	expect(changed).toHaveBeenLastCalledWith(undefined);
	unsubscribe();
	auth.setRuntimeApiKey(provider, "override");
	expect(changed).toHaveBeenCalledTimes(3);
});

function mountLayout(
	options: {
		override?: boolean;
		branch?: string;
		resetsAt?: number;
		activeProvider?: string;
		monitor?: AccountUsageMonitor;
		realLedger?: boolean;
		useScopedMonitor?: boolean;
	} = {},
) {
	const activeProvider = options.activeProvider ?? provider;
	const { auth, registry, model } = accountFixture(activeProvider);
	const usageMonitor =
		options.monitor ??
		(options.useScopedMonitor ? getSharedAccountUsageMonitor(registry) : new AccountUsageMonitor());
	const refresh = vi.spyOn(usageMonitor, "refresh").mockResolvedValue(undefined);
	if (options.override) auth.setRuntimeApiKey(activeProvider, "override");
	const ledger = { auth, observedAt: Date.now(), usedPercent: 11, resetsAt: options.resetsAt };
	const agentDir = mkdtempSync(join(tmpdir(), "quota-layout-"));
	dirs.push(agentDir);
	const store = new ProviderLimitStore(agentDir);
	const readLedger = vi.spyOn(ProviderLimitStore.prototype, "readUsage");
	if (!options.realLedger)
		readLedger.mockImplementation(() => ({
			provider: effectiveAccountKey(ledger.auth, activeProvider),
			at: ledger.observedAt,
			pid: 1,
			rateLimits: [{ limitName: "weekly", primary: { usedPercent: ledger.usedPercent, resetsAt: ledger.resetsAt } }],
		}));
	const subscribe = () => () => {};
	const tokens = { input: 1200, output: 340 };
	const readStats = vi.fn();
	let laneCount = 0;
	let autonomy = "Goal active";
	const laneListeners = new Set<(records: []) => void>();
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const session = {
		model,
		state: { model },
		modelRegistry: registry,
		operatorProjection: {
			getProjection: () => ({
				control: { owner: "root", state: "deciding" },
				phase: "understand",
				proof: { total: 0 },
			}),
			onStageChange: subscribe,
			subscribe,
		},
		getSessionStats: readStats,
		getCostSummary: () => ({
			sessionTokens: tokens,
			currentCost: 0,
			ownCost: 0,
			subagentCost: 0,
			historySummaryCost: 0,
		}),
		getTaskAndModelMetrics: () => ({}),
		getForegroundRouteSnapshot: () => ({ source: "direct" }),
		getSessionWorkState: () => ({ phase: "idle" }),
		getSemanticPlaneHealth: () => ({ state: "ok" }),
		getSemanticVerificationObligations: () => [],
		getRunningBackgroundToolCount: () => 0,
		subscribe(listener: (event: AgentSessionEvent) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		subscribeForegroundActivity: subscribe,
		onLaneRecordsChanged(listener: (records: []) => void) {
			laneListeners.add(listener);
			return () => laneListeners.delete(listener);
		},
		getAutonomyStatusSnapshot: () => ({ activeLaneCount: laneCount }),
		onSemanticEvaluation: subscribe,
		getLaneRecords: () => [],
		getSemanticEvaluations: () => [],
		getGoalStateSnapshot: () => undefined,
		getSelfCompactionView: () => ({
			phase: "clear",
			contextWindow: 10000,
			usedTokens: 2000,
			hardTriggerTokens: null,
			cycles: 0,
		}),
		backgroundLanes: {
			subscribeRoutineDefinitions: subscribe,
			getBotTeamStore: () => ({ listRoutines: () => [] }),
			ownWatches: () => ({ subscribe, liveCount: () => 0 }),
		},
	};
	let currentSession = session;
	const manager = {
		getStorageRoots: () => ({ agentDir }),
		getCwd: () => "/fixture",
		getSessionName: () => "Quota",
		getSessionId: () => "quota-session",
	};
	const redraw = vi.fn();
	let branch: string | null = options.branch ?? null;
	const branchListeners = new Set<() => void>();
	const onBranchChange = (listener: () => void) => {
		branchListeners.add(listener);
		return () => branchListeners.delete(listener);
	};
	let revision = 0;
	const cacheHitPercent = vi.fn(() => 83);
	const layout = new InteractiveLayout({
		usageMonitor: options.useScopedMonitor ? undefined : usageMonitor,
		hasHumanAudience: true,
		getSession: () => currentSession,
		getSessionManager: () => manager,
		getSettings: () => ({ getWorkbenchSettings: () => ({ rows: "auto", mouse: "on", leftPane: "hidden" }) }),
		ui: {
			terminal: { rows: 24 },
			requestPresentationRender: redraw,
			get renderRequestRevision() {
				return revision;
			},
			requestRender: () => {
				revision++;
			},
			addInputListener: subscribe,
			addChild: vi.fn(),
		},
		headerContainer: new Container(),
		chatContainer: new Container(),
		editorContainer: new Container(),
		pendingMessagesContainer: new Container(),
		statusContainer: new Container(),
		widgetContainerAbove: new Container(),
		widgetContainerBelow: new Container(),
		footer: Object.assign(new Container(), {
			setCompact: vi.fn(),
			setOperatorFooter: vi.fn(),
			fastModeEnabled: () => false,
			cacheHitPercent,
		}),
		footerDataProvider: {
			onBranchChange,
			getGitBranch: () => branch,
			getGitHeadRef: () => branch,
			onStatusChange: subscribe,
			getAutonomyStatus: () => autonomy,
			setAutonomyStatusSnapshot: (snapshot: { activeLaneCount: number }) => {
				autonomy = `Active lanes: ${snapshot.activeLaneCount}`;
			},
			getExtensionStatuses: () => new Map([["example", "Extension ready"]]),
		},
		extensionUiHost: { renderWidgets: vi.fn() },
	} as unknown as InteractiveLayoutPort);
	layout.mount();
	const frame = (columns = 160) => layout.workbench!.view.render(columns).map(stripVTControlCharacters);
	const bottom = () => frame().at(-1)!;
	return {
		layout,
		auth,
		registry,
		ledger,
		refresh,
		readLedger,
		redraw,
		bottom,
		branchListeners,
		usageMonitor,
		frame,
		readStats,
		tokens,
		renderRevision: () => revision,
		emit(event: AgentSessionEvent) {
			for (const listener of listeners) listener(event);
		},
		cacheHitPercent,
		store,
		changeLanes() {
			laneCount++;
			for (const listener of laneListeners) listener([]);
		},
		usageUpdated() {
			for (const listener of listeners) listener({ type: "usage_updated" });
		},
		turnEnd() {
			for (const listener of listeners)
				listener({
					type: "turn_end",
					message: { role: "user", content: "done", timestamp: Date.now() },
					toolResults: [],
				});
		},
		agentEnd() {
			for (const listener of listeners) listener({ type: "agent_end", messages: [], willRetry: false });
		},
		checkout(next: string) {
			branch = next;
			for (const listener of branchListeners) listener();
		},
		rebind(sharedAuth?: AuthStorage) {
			const replacement = accountFixture(activeProvider, sharedAuth);
			if (options.useScopedMonitor)
				vi.spyOn(getSharedAccountUsageMonitor(replacement.registry), "refresh").mockResolvedValue(undefined);
			ledger.auth = replacement.auth;
			currentSession = {
				...session,
				modelRegistry: replacement.registry,
				model: replacement.model,
				state: { model: replacement.model },
			};
			ledger.observedAt = Date.now();
			layout.rebindSession();
			return replacement.registry;
		},
	};
}

it("moves the mounted settlement listener to the rebound registry sharing the same storage", async () => {
	const {
		usageMonitor: original,
		refresh,
		registry,
		layout,
		rebind,
		readLedger,
	} = mountLayout({ useScopedMonitor: true });
	try {
		const next = rebind(registry.authStorage);
		expect(next.authStorage).toBe(registry.authStorage);
		const replacement = getSharedAccountUsageMonitor(next);
		expect(replacement).not.toBe(original);
		expect(replacement.refresh).toHaveBeenCalledOnce();
		refresh.mockRestore();
		vi.mocked(replacement.refresh).mockRestore();
		// Both real monitors settle a request locally against a fake endpoint.
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 429 }));
		const settle = (monitor: AccountUsageMonitor, registry: ModelRegistry) =>
			monitor.refresh(listAuthenticatedAccounts(registry), registry, {
				currentAccountKey: (id) => effectiveAccountKey(registry.authStorage, id, registry),
			});
		readLedger.mockClear();
		await settle(original, registry);
		expect(readLedger).not.toHaveBeenCalled();
		await settle(replacement, next);
		expect(readLedger).toHaveBeenCalledOnce();
	} finally {
		layout.dispose();
	}
});

it("switches quota on the same model, redraws at expiry and releases its subscriptions", async () => {
	vi.useFakeTimers();
	const { auth, registry, ledger, refresh, readLedger, bottom, redraw, layout, branchListeners, rebind } = mountLayout(
		{ override: true },
	);
	let finalRegistry = registry;
	try {
		expect(refresh).not.toHaveBeenCalled();
		expect(readLedger).not.toHaveBeenCalled();
		expect(bottom()).not.toContain("7d");
		auth.removeRuntimeApiKey(provider);
		expect(bottom()).toMatch(/7d.*11%/);
		let finish!: () => void;
		refresh.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
		);
		ledger.usedPercent = 72;
		auth.set(provider, credential("second"));
		expect(refresh.mock.lastCall?.[0][0]?.accountKey).toBe(effectiveAccountKey(auth, provider));
		expect(bottom()).toMatch(/7d.*72%/);
		auth.setRuntimeApiKey(provider, "override");
		const reads = readLedger.mock.calls.length;
		finish();
		await Promise.resolve();
		expect(bottom()).not.toContain("7d");
		expect(readLedger).toHaveBeenCalledTimes(reads);
		auth.removeRuntimeApiKey(provider);
		ledger.usedPercent = 51;
		registry.refresh();
		expect(bottom()).toMatch(/7d.*51%/);
		refresh.mockClear();
		redraw.mockClear();
		await vi.advanceTimersByTimeAsync(MAX_QUOTA_WINDOW_AGE_WITHOUT_RESET_MS + 250);
		expect(redraw).toHaveBeenCalled();
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(bottom()).not.toContain("7d");
		finalRegistry = rebind();
		expect(bottom()).toMatch(/7d.*51%/);
		refresh.mockClear();
		registry.refresh();
		auth.logout(provider);
		expect(refresh).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBeGreaterThan(0);
	} finally {
		layout.dispose();
	}
	expect(branchListeners.size).toBe(0);
	refresh.mockClear();
	finalRegistry.authStorage.set(provider, credential("third"));
	finalRegistry.refresh();
	await vi.advanceTimersByTimeAsync(MAX_QUOTA_WINDOW_AGE_WITHOUT_RESET_MS * 2);
	expect(refresh).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
});

it.each([false, true])("shows Command Code quota for its effective API key (runtime override %s)", (override) => {
	vi.useFakeTimers();
	const activeProvider = "command-code";
	const { auth, registry, usageMonitor, layout, usageUpdated, bottom, ledger, refresh, redraw } = mountLayout({
		activeProvider,
		override,
	});
	try {
		const account = listAuthenticatedAccounts(registry)[0]!;
		expect(usageMonitor.supports(account, registry)).toBe(true);
		expect(account.auth).toBe(override ? "environment" : "api_key");
		expect(refresh.mock.lastCall?.[2].onlyAccountKey).toBe(effectiveAccountKey(auth, activeProvider));
		vi.spyOn(usageMonitor, "state").mockReturnValue({
			kind: "fetched",
			snapshot: {
				source: "account_api",
				observedAt: ledger.observedAt - 100,
				windows: [{ label: "5h", usedPercent: 23 }],
			},
		});
		ledger.usedPercent = 62;
		redraw.mockClear();
		usageUpdated();
		expect(redraw).toHaveBeenCalled();
		expect(bottom()).toMatch(/5h.*23%.*7d.*62%/);
	} finally {
		layout.dispose();
	}
});

it("refreshes the upper dock telemetry mid-turn and reserves the lower dock for context and quota", async () => {
	vi.useFakeTimers();
	vi.spyOn(CacheClock.prototype, "remainingMs").mockReturnValue(270_000);
	const { layout, usageMonitor, frame, tokens, cacheHitPercent, ledger, usageUpdated, readStats, changeLanes } =
		mountLayout();
	try {
		frame();
		await vi.advanceTimersByTimeAsync(55);
		expect(frame().at(-2)).toContain("↑1.2k ↓340");
		vi.spyOn(usageMonitor, "state").mockReturnValue({
			kind: "fetched",
			snapshot: {
				source: "account_api",
				observedAt: ledger.observedAt - 100,
				windows: [{ label: "5h", usedPercent: 37 }],
			},
		});
		tokens.output = 455;
		usageUpdated();
		frame();
		await vi.advanceTimersByTimeAsync(55);
		const upper = frame().at(-2)!;
		expect(upper).toContain("↑1.2k ↓455");
		expect(upper).toContain("cache 83% ◷ 4:30");
		expect(upper).toContain("Goal active");
		expect(upper).toContain("Extension ready");
		expect(cacheHitPercent).toHaveBeenCalledWith(true);
		expect(readStats).not.toHaveBeenCalled();
		changeLanes();
		frame();
		await vi.advanceTimersByTimeAsync(55);
		expect(frame().at(-2)).toContain("Active lanes: 1");
		const lower = frame(120).at(-1)!;
		expect(lower).toContain("20.0%");
		expect(lower).toMatch(/5h [█░]{6}\s+37%.*7d [█░]{6}\s+11%/);
		expect(lower).not.toMatch(/cache|◷/);
	} finally {
		layout.dispose();
	}
});

it("updates passive quota at turn end without a usage notification", () => {
	const { layout, ledger, bottom, turnEnd } = mountLayout();
	try {
		expect(bottom()).toMatch(/7d.*11%/);
		ledger.usedPercent = 73;
		turnEnd();
		expect(bottom()).toMatch(/7d.*73%/);
	} finally {
		layout.dispose();
	}
});

it("skips the credential command on session events while inflight, fresh or in backoff", async () => {
	const id = "command-code";
	let now = 1000;
	let finish!: () => void;
	const run = vi.fn(async () => {
		await new Promise<void>((resolve) => {
			finish = resolve;
		});
		return { windows: [{ label: "5h", usedPercent: 22 }] };
	});
	const monitor = new AccountUsageMonitor({
		now: () => now,
		adapters: [{ provider: id, request: (account) => ({ account, run }) }],
	});
	const { layout, auth, refresh, agentEnd, turnEnd, usageUpdated } = mountLayout({ activeProvider: id, monitor });
	const events = () => {
		usageUpdated();
		turnEnd();
		agentEnd();
	};
	try {
		const resolve = vi.mocked(configValues.resolveConfigValueUncached).mockReturnValue("admitted-key");
		refresh.mockRestore();
		const settled = () =>
			new Promise<void>((done) => {
				const unsubscribe = monitor.subscribe(() => {
					unsubscribe();
					done();
				});
			});
		const first = settled();
		auth.set(id, { type: "api_key", key: "!fixture-credential" });
		events();
		expect(run).toHaveBeenCalledTimes(1);
		expect(resolve).toHaveBeenCalledTimes(1);
		finish();
		await first;
		now += 31_000;
		events();
		expect(resolve).toHaveBeenCalledTimes(1);
		now += 30_000;
		const second = settled();
		run.mockRejectedValueOnce(new CommandCodeAccountError("slow down", 429, 120_000));
		turnEnd();
		await second;
		now += 61_000;
		events();
		expect(resolve).toHaveBeenCalledTimes(2);
		expect(run).toHaveBeenCalledTimes(2);
	} finally {
		layout.dispose();
	}
});

it("scopes a usage watch to one account file and keeps its content digest", () => {
	const dir = mkdtempSync(join(tmpdir(), "usage-watch-"));
	dirs.push(dir);
	const store = new ProviderLimitStore(dir);
	const release = vi.fn();
	const watch = vi.mocked(admissionWatch.retainDirectoryWatch).mockReturnValue(release);
	const changed = vi.fn();
	const unsubscribe = store.subscribeUsage("account-a", changed);
	try {
		const [path, createSpec] = watch.mock.calls[0]!;
		const name = basename(path);
		const spec = createSpec();
		expect(spec.relevant(name)).toBe(true);
		expect(spec.relevant("account-b.json")).toBe(false);
		store.recordUsage("account-b", []);
		expect(spec.read().size).toBe(0);
		expect(changed).not.toHaveBeenCalled();
		store.recordUsage("account-a", []);
		const before = spec.read();
		expect([...before]).toEqual([[name, expect.stringMatching(/^[a-f0-9]{64}$/)]]);
		store.recordUsage("account-a", [{ limitName: "weekly" }]);
		expect(spec.read().get(name)).not.toBe(before.get(name));
		rmSync(path);
		expect(spec.read().size).toBe(0);
	} finally {
		unsubscribe();
	}
	expect(release).toHaveBeenCalledOnce();
});

it("publishes committed response headers and a manual monitor refresh without another turn event", async () => {
	const activeProvider = "openai-codex";
	const run = vi.fn(async () => ({ windows: [{ label: "5h", usedPercent: 28 }] }));
	const monitor = new AccountUsageMonitor({
		adapters: [{ provider: activeProvider, request: (account) => ({ account, run }) }],
	});
	const { bottom, layout, auth, registry, store, refresh } = mountLayout({
		activeProvider,
		realLedger: true,
		monitor,
	});
	try {
		const key = effectiveAccountKey(auth, activeProvider);
		const model = registry.getAll().find((model) => model.provider === activeProvider)!;
		const timestamp = Date.now();
		observeProviderResult(
			store,
			{
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: createEmptyUsage(),
				timestamp,
				stopReason: "stop",
				diagnostics: [
					{
						type: "openai_codex_subscription_rate_limits",
						timestamp,
						details: {
							rateLimits: [{ limitName: "weekly", primary: { usedPercent: 67 } }],
						},
					},
				],
			},
			timestamp,
			key,
		);
		expect(bottom()).toMatch(/7d.*67%/);
		expect(refresh).toHaveBeenCalledTimes(1);
		refresh.mockRestore();
		await monitor.refresh(listAuthenticatedAccounts(registry), registry, {
			force: true,
			currentAccountKey: () => key,
		});
		expect(bottom()).toMatch(/5h.*28%.*7d.*67%/);
		expect(run).toHaveBeenCalledTimes(1);
	} finally {
		layout.dispose();
	}
});

it("repaints an expired quota when a registry refresh beats its timer", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(1_000_000);
	const { bottom, registry, refresh, redraw, layout } = mountLayout({ resetsAt: 1002 });
	try {
		expect(bottom()).toMatch(/7d.*11%/);
		await vi.advanceTimersByTimeAsync(2_001);
		expect(refresh).toHaveBeenCalledTimes(1);
		redraw.mockClear();
		refresh.mockRejectedValueOnce(new Error("quota unavailable"));
		registry.refresh();
		await Promise.resolve();
		expect(redraw).toHaveBeenCalled();
		expect(bottom()).not.toContain("7d");
		await vi.advanceTimersByTimeAsync(250);
		expect(refresh).toHaveBeenCalledTimes(2);
	} finally {
		layout.dispose();
	}
});

it("paints cached PRs and refreshes on mount, turn end and branch change", () => {
	vi.useFakeTimers();
	gh.mockClear();
	const { bottom, layout, checkout, agentEnd } = mountLayout({ override: true, branch: "feature/one" });
	const complete = (index: number, headRefName: string, number: number) => {
		expect(gh.mock.calls[index]?.[1]).toEqual([
			"pr",
			"view",
			headRefName,
			"--json",
			"number,state,isDraft,url,headRefName",
		]);
		gh.mock.calls[index]![3](
			null,
			JSON.stringify({ number, headRefName, state: "OPEN", url: `https://example.test/pr/${number}` }),
		);
	};
	try {
		expect(gh).toHaveBeenCalledTimes(1);
		complete(0, "feature/one", 41);
		vi.advanceTimersByTime(120_001);
		expect(bottom()).toContain("PR #41");
		expect(bottom()).toContain("PR #41");
		expect(gh).toHaveBeenCalledTimes(1);
		agentEnd();
		expect(gh).toHaveBeenCalledTimes(2);
		complete(1, "feature/one", 42);
		expect(bottom()).toContain("PR #42");
		checkout("feature/two");
		expect(gh).toHaveBeenCalledTimes(3);
		expect(bottom()).not.toContain("PR #42");
		complete(2, "feature/two", 52);
		expect(bottom()).toContain("PR #52");
	} finally {
		layout.dispose();
	}
	checkout("feature/after-dispose");
	agentEnd();
	expect(gh).toHaveBeenCalledTimes(3);
});

it("ticks warm cache and the cold boundary through presentation renders, ignoring streaming deltas", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(10_000);
	let started: number | undefined;
	const remaining = vi.spyOn(CacheClock.prototype, "remainingMs").mockImplementation(() => {
		if (started === undefined) return undefined;
		const elapsed = Date.now() - started;
		return elapsed < 2000 ? 2000 - elapsed : elapsed < 4000 ? undefined : 0;
	});
	const boundary = vi
		.spyOn(CacheClock.prototype, "nextBoundaryMs")
		.mockImplementation(() =>
			started !== undefined && Date.now() - started < 4000 ? started + 4000 - Date.now() : undefined,
		);
	const { layout, frame, emit, redraw, renderRevision } = mountLayout({ override: true });
	try {
		const message: AssistantMessage = {
			role: "assistant",
			provider,
			api: "anthropic-messages",
			model: "fixture",
			content: [],
			usage: createEmptyUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		started = Date.now();
		emit({ type: "message_end", message });
		frame();
		await vi.advanceTimersByTimeAsync(1);
		expect(frame().at(-2)).toContain("◷ 0:02");
		const revision = renderRevision();
		remaining.mockClear();
		boundary.mockClear();
		for (let i = 0; i < 4; i++)
			emit({
				type: "message_update",
				message,
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x", partial: message },
			});
		expect(remaining).not.toHaveBeenCalled();
		expect(boundary).not.toHaveBeenCalled();
		redraw.mockClear();
		await vi.advanceTimersByTimeAsync(999);
		expect(redraw).toHaveBeenCalled();
		expect(frame().at(-2)).toContain("◷ 0:01");
		await vi.advanceTimersByTimeAsync(1);
		expect(frame().at(-2)).toContain("◷ 0:01");
		await vi.advanceTimersByTimeAsync(999);
		expect(frame().at(-2)).not.toContain("◷");
		redraw.mockClear();
		await vi.advanceTimersByTimeAsync(2000);
		expect(redraw).toHaveBeenCalled();
		expect(frame().at(-2)).toContain("◷ cold");
		expect(renderRevision()).toBe(revision);
	} finally {
		layout.dispose();
	}
});

it("reuses a quota selection across paints, checks silent key changes, and expires without a timer event", () => {
	vi.useFakeTimers();
	vi.setSystemTime(1_000_000);
	const select = vi.mocked(quotaStatus.selectQuotaWindows);
	const id = "command-code";
	const { layout, auth, bottom } = mountLayout({ activeProvider: id });
	try {
		expect(bottom()).toMatch(/7d.*11%/);
		select.mockClear();
		expect(bottom()).toMatch(/7d.*11%/);
		expect(select).not.toHaveBeenCalled();
		const stored = auth.get(id);
		if (stored?.type !== "api_key") throw new Error("expected stored API key");
		const key = stored.key;
		stored.key = "rotated-without-event";
		expect(bottom()).not.toContain("7d");
		stored.key = key;
		expect(bottom()).toMatch(/7d.*11%/);
		const ageLimit = 1_000_000 + MAX_QUOTA_WINDOW_AGE_WITHOUT_RESET_MS;
		vi.setSystemTime(ageLimit);
		expect(bottom()).toMatch(/7d.*11%/);
		vi.setSystemTime(ageLimit + 1);
		expect(bottom()).not.toContain("7d");
		select.mockClear();
		bottom();
		expect(select).not.toHaveBeenCalled();
	} finally {
		layout.dispose();
	}
});

it("reselects quota on the next paint when a fetched snapshot changes in place and arms expiry", () => {
	vi.useFakeTimers();
	const now = 2_000_000;
	vi.setSystemTime(now);
	const { layout, store, usageMonitor, usageUpdated, bottom, redraw } = mountLayout({ realLedger: true });
	try {
		const snapshot: AccountUsageSnapshot = { observedAt: now, source: "account_api", windows: [] };
		vi.spyOn(usageMonitor, "state").mockReturnValue({ kind: "fetched", snapshot });
		usageUpdated();
		expect(bottom()).not.toMatch(/5h|7d/);
		const window = { label: "5h", usedPercent: 37 };
		snapshot.windows.push(window);
		expect(bottom()).toMatch(/5h.*37%/);
		window.usedPercent = 62;
		expect(bottom()).toMatch(/5h.*62%/);

		redraw.mockClear();
		vi.advanceTimersByTime(MAX_QUOTA_WINDOW_AGE_WITHOUT_RESET_MS + 250);
		expect(redraw).toHaveBeenCalled();
		expect(bottom()).not.toMatch(/5h|7d/);

		const mergedTime = Date.now();
		const fiveHour = { id: "5h", label: "5h", usedPercent: 37 };
		snapshot.observedAt = mergedTime;
		snapshot.windows = [fiveHour];
		vi.advanceTimersByTime(10);
		store.recordUsage("anthropic#first", [
			{ limitName: "weekly", secondary: { usedPercent: 20, resetsAt: (mergedTime + 3_600_000) / 1000 } },
		]);
		usageUpdated();
		expect(bottom()).toMatch(/5h.*37%.*7d.*20%/);
		fiveHour.usedPercent = 62;
		expect(bottom()).toMatch(/5h.*62%.*7d.*20%/);
	} finally {
		layout.dispose();
	}
});

it("reuses parsed usage bytes, skips caching malformed or oversized files, and isolates returned credits", () => {
	const dir = mkdtempSync(join(tmpdir(), "usage-cache-"));
	dirs.push(dir);
	const reader = new ProviderLimitStore(dir);
	const writer = new ProviderLimitStore(dir);
	const watch = vi.mocked(admissionWatch.retainDirectoryWatch).mockReturnValue(() => {});
	const unsubscribe = writer.subscribeUsage("fixture", () => {});
	const [path] = watch.mock.calls[0]!;
	unsubscribe();
	writer.recordUsage("fixture", [{ limitName: "weekly" }], { hasCredits: false, unlimited: false });
	const limit = writer.record("fixture", { reason: "usage_window", limitedUntil: Date.now() + 60_000 });
	const stamp = new Date("2026-01-01T00:00:00Z");
	utimesSync(path, stamp, stamp);
	const metadata = fs.statSync(path);
	const parse = vi.spyOn(JSON, "parse");
	const first = reader.readUsage("fixture");
	const second = reader.readUsage("fixture");
	const parses = parse.mock.calls.length;
	parse.mockRestore();
	expect(parses).toBe(1);
	expect(second).toEqual(first);
	expect(second).not.toBe(first);
	if (!first?.credits || !second?.credits) throw new Error("missing fixture credits");
	first.credits.hasCredits = true;
	first.rateLimits.length = 0;
	expect(second.credits.hasCredits).toBe(false);
	expect(second.rateLimits).toEqual([{ limitName: "weekly" }]);
	expect(reader.read("fixture")).toEqual(limit);

	const original = readFileSync(path, "utf8");
	const replacement = original.replace('"hasCredits":false', '"hasCredits":true ');
	expect(Buffer.byteLength(replacement)).toBe(metadata.size);
	writeFileSync(path, replacement);
	utimesSync(path, metadata.atime, metadata.mtime);
	expect(fs.statSync(path).mtimeMs).toBe(metadata.mtimeMs);
	// ctime is OS-owned. Simulate a filesystem with identical stat fields across these writes.
	const stat = vi.mocked(fs.statSync).mockReturnValue(metadata);
	const updated = reader.readUsage("fixture");
	stat.mockRestore();
	expect(updated?.credits?.hasCredits).toBe(true);
	expect(updated?.rateLimits).toEqual([{ limitName: "weekly" }]);
	expect(reader.read("fixture")).toBeUndefined();

	const malformedParse = vi.spyOn(JSON, "parse");
	// A corrupt record is removed on read. Recreate the same bytes to exercise a second cache miss.
	for (let attempt = 0; attempt < 2; attempt++) {
		writeFileSync(path, "{broken");
		expect(reader.readUsage("fixture")).toBeUndefined();
		expect(fs.existsSync(path)).toBe(false);
	}
	expect(malformedParse).toHaveBeenCalledTimes(2);
	malformedParse.mockRestore();

	writeFileSync(path, `${replacement}${" ".repeat(70 * 1024)}`);
	const oversizedParse = vi.spyOn(JSON, "parse");
	expect(reader.readUsage("fixture")?.credits?.hasCredits).toBe(true);
	expect(reader.readUsage("fixture")?.credits?.hasCredits).toBe(true);
	expect(oversizedParse).toHaveBeenCalledTimes(2);
	oversizedParse.mockRestore();

	rmSync(path);
	expect(reader.readUsage("fixture")).toBeUndefined();
	expect(reader.read("fixture")).toEqual(limit);
});

it("checks the recorded model and account even when their file names collide", () => {
	const dir = mkdtempSync(join(tmpdir(), "quota-identity-"));
	dirs.push(dir);
	const read = new ExhaustedProviderRegistry(dir, () => 10);
	writeFileSync(join(dir, "a_b_c.json"), JSON.stringify({ ref: "a/b_c", until: 20 }));
	expect(read.isExhausted("a/b/c")).toBe(false);
	new ExhaustedProviderRegistry(dir, () => 10).markExhausted("a/b/c", 30);
	expect(read.snapshot()).toEqual(["a/b/c", "a/b_c"]);
	expect(read.exhaustion("a/b_c")?.until).toBe(20);
	expect(read.exhaustion("a/b/c")?.until).toBe(30);
	const limits = new ProviderLimitStore(dir);
	limits.record("a#b", { reason: "usage_window", limitedUntil: Date.now() + 60_000 });
	limits.recordUsage("a#b", []);
	expect(limits.readUsage("a#b")?.provider).toBe("a#b");
	expect(limits.readUsage("a_b")).toBeUndefined();
	expect(limits.read("a_b")).toBeUndefined();
	expect(limits.clear("a_b")).toBe(false);
	limits.recordUsage("a_b", []);
	limits.record("a_b", { reason: "usage_window", limitedUntil: Date.now() + 90_000 });
	const reopened = new ProviderLimitStore(dir);
	expect(reopened.readUsage("a#b")?.provider).toBe("a#b");
	expect(reopened.readUsage("a_b")?.provider).toBe("a_b");
	expect(
		reopened
			.list()
			.map((record) => record.provider)
			.sort(),
	).toEqual(["a#b", "a_b"]);
});
