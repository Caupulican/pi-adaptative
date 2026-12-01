/** Keeps the open dashboard and its reset action scoped to the currently authenticated accounts. */
import { expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session-contracts.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { effectiveAccountKey } from "../src/core/provider-admission/account-key.ts";
import { AccountUsageMonitor } from "../src/core/provider-admission/account-usage-monitor.ts";
import { UsageDashboardComponent } from "../src/modes/interactive/components/usage-dashboard.ts";
import { handleUsageMenuCommand, type UsageCommandHost } from "../src/modes/interactive/usage-commands.ts";

it("re-enumerates accounts on updates and ignores superseded or disposed dashboard refreshes", async () => {
	const provider = "openai-codex";
	const auth = AuthStorage.inMemory({
		[provider]: {
			type: "oauth",
			accountId: "first",
			refresh: "refresh",
			access: "access",
			expires: Date.now() + 60_000,
		},
	});
	const registry = ModelRegistry.inMemory(auth);
	const providers = vi.spyOn(registry, "getAuthenticatedProviders").mockReturnValue([provider]);
	const usageMonitor = new AccountUsageMonitor();
	const pending: Array<() => void> = [];
	const refresh = vi
		.spyOn(usageMonitor, "refresh")
		.mockImplementation(() => new Promise<void>((resolve) => pending.push(resolve)));
	const update = vi.spyOn(UsageDashboardComponent.prototype, "update");
	let dashboard!: UsageDashboardComponent;
	const events = new Set<(event: AgentSessionEvent) => void>();
	const host: UsageCommandHost = {
		modelRegistry: registry,
		usageMonitor,
		session: {
			model: undefined,
			noteSubscriptionUsageReset: vi.fn(),
			getCostSummary: () => ({
				currentCost: 0,
				subagentCost: 0,
				subagentReports: 0,
				historySummaryCost: 0,
				historySummaryReports: 0,
				todayCost: 0,
				todaySubagentCost: 0,
				todayHistorySummaryCost: 0,
			}),
			getSessionStats: () => ({ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
			getContextUsage: () => undefined,
			getProviderLoadView: () => ({
				at: Date.now(),
				usage: [],
				inflight: [],
				limits: [],
				configuredLimits: {},
				emergencyStop: { engaged: false, path: "" },
			}),
			subscribe: (listener) => {
				events.add(listener);
				return () => events.delete(listener);
			},
		},
		showSelector: (create) => {
			dashboard = create(vi.fn()).component as UsageDashboardComponent;
		},
		showError: vi.fn(),
		showStatus: vi.fn(),
		requestRender: vi.fn(),
		terminalRows: () => 24,
	};
	try {
		handleUsageMenuCommand(host);
		expect(update.mock.lastCall?.[1]).toBe(true);
		auth.setRuntimeApiKey(provider, "metered");
		expect(refresh).toHaveBeenCalledTimes(2);
		expect(update.mock.lastCall?.[0].accounts[0]).toMatchObject({
			accountKey: effectiveAccountKey(auth, provider),
			auth: "environment",
			canRedeemReset: false,
		});
		expect(update.mock.lastCall?.[1]).toBe(false);
		update.mockClear();
		pending[0]!();
		await Promise.resolve();
		expect(update).not.toHaveBeenCalled();
		providers.mockReturnValue([]);
		for (const listener of events) listener({ type: "usage_updated" });
		expect(update.mock.lastCall?.[0].accounts).toEqual([]);
		providers.mockReturnValue([provider]);
		pending[1]!();
		await Promise.resolve();
		expect(update.mock.lastCall?.[0].accounts).toHaveLength(1);
		registry.refresh();
		expect(refresh).toHaveBeenCalledTimes(3);
		dashboard.dispose();
		update.mockClear();
		pending[2]!();
		await Promise.resolve();
		auth.removeRuntimeApiKey(provider);
		registry.refresh();
		expect(events.size).toBe(0);
		expect(update).not.toHaveBeenCalled();
		expect(refresh).toHaveBeenCalledTimes(3);
	} finally {
		dashboard?.dispose();
		vi.restoreAllMocks();
	}
});
