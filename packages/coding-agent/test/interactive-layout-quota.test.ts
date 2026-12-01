/** Exercises quota ownership through the mounted workbench, credential store and registry. */
import { stripVTControlCharacters } from "node:util";
import { Container } from "@caupulican/pi-tui";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session-contracts.ts";
import { AuthStorage, InMemoryAuthStorageBackend, type OAuthCredential } from "../src/core/auth-storage.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { effectiveAccountKey, providerAccountKey } from "../src/core/provider-admission/account-key.ts";
import { AccountUsageMonitor } from "../src/core/provider-admission/account-usage-monitor.ts";
import { listAuthenticatedAccounts } from "../src/core/provider-admission/usage-overview.ts";
import { MAX_QUOTA_WINDOW_AGE_WITHOUT_RESET_MS } from "../src/modes/interactive/components/usage-window-status.ts";
import { InteractiveLayout, type InteractiveLayoutPort } from "../src/modes/interactive/interactive-layout.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";

const gh = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (load) => ({
	...(await load<typeof import("node:child_process")>()),
	execFile: gh,
}));

const provider = "anthropic";
const credential = (accountId: string): OAuthCredential => ({
	type: "oauth",
	accountId,
	access: `access-${accountId}`,
	refresh: `refresh-${accountId}`,
	expires: Date.now() + 86_400_000,
});

beforeAll(() => initTheme("dark"));
afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

function accountFixture() {
	const auth = AuthStorage.inMemory({ [provider]: credential("first") });
	const registry = ModelRegistry.inMemory(auth);
	const model = registry.getAll().find((candidate) => candidate.provider === provider)!;
	vi.spyOn(registry, "getAuthenticatedProviders").mockReturnValue([provider]);
	return { auth, registry, model };
}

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

function mountLayout(options: { override?: boolean; branch?: string; resetsAt?: number } = {}) {
	const { auth, registry, model } = accountFixture();
	const refresh = vi.spyOn(AccountUsageMonitor.prototype, "refresh").mockResolvedValue(undefined);
	if (options.override) auth.setRuntimeApiKey(provider, "override");
	const ledger = { auth, observedAt: Date.now(), usedPercent: 11, resetsAt: options.resetsAt };
	const readLedger = vi.fn(() => ({
		usage: [
			{
				provider: effectiveAccountKey(ledger.auth, provider),
				at: ledger.observedAt,
				rateLimits: [
					{ limitName: "weekly", primary: { usedPercent: ledger.usedPercent, resetsAt: ledger.resetsAt } },
				],
			},
		],
	}));
	const subscribe = () => () => {};
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const session = {
		model,
		state: { model },
		modelRegistry: registry,
		operatorProjection: { getProjection: () => ({}), onStageChange: subscribe, subscribe },
		subscribe(listener: (event: AgentSessionEvent) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		subscribeForegroundActivity: subscribe,
		onLaneRecordsChanged: subscribe,
		onSemanticEvaluation: subscribe,
		getLaneRecords: () => [],
		getSemanticEvaluations: () => [],
		getGoalStateSnapshot: () => undefined,
		getProviderLoadView: readLedger,
		getSelfCompactionView: () => undefined,
		backgroundLanes: { subscribeRoutineDefinitions: subscribe, ownWatches: () => ({ subscribe }) },
	};
	let currentSession = session;
	const manager = { getCwd: () => "/fixture", getSessionName: () => "Quota" };
	const redraw = vi.fn();
	let branch: string | null = options.branch ?? null;
	const branchListeners = new Set<() => void>();
	const onBranchChange = (listener: () => void) => {
		branchListeners.add(listener);
		return () => branchListeners.delete(listener);
	};
	const layout = new InteractiveLayout({
		hasHumanAudience: true,
		getSession: () => currentSession,
		getSessionManager: () => manager,
		getSettings: () => ({ getWorkbenchSettings: () => ({ rows: "auto", mouse: "on", leftPane: "hidden" }) }),
		ui: {
			terminal: { rows: 24 },
			requestPresentationRender: redraw,
			requestRender: vi.fn(),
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
			cacheHitPercent: () => undefined,
		}),
		footerDataProvider: { onBranchChange, getGitBranch: () => branch, getGitHeadRef: () => branch },
		extensionUiHost: { renderWidgets: vi.fn() },
	} as unknown as InteractiveLayoutPort);
	layout.mount();
	const bottom = () => stripVTControlCharacters(layout.workbench!.view.render(160).at(-1)!);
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
		agentEnd() {
			for (const listener of listeners) listener({ type: "agent_end", messages: [], willRetry: false });
		},
		checkout(next: string) {
			branch = next;
			for (const listener of branchListeners) listener();
		},
		rebind() {
			const replacement = accountFixture();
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
