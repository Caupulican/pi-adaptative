/** Keeps the open dashboard and its reset action scoped to the currently authenticated accounts. */
import { stripVTControlCharacters } from "node:util";
import { expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session-contracts.ts";
import { interfaceText } from "../src/core/language/interface-text.ts";
import { ModelRegistry } from "../src/core/models/model-registry.ts";
import { effectiveAccountKey } from "../src/core/provider-admission/account-key.ts";
import { AccountUsageMonitor } from "../src/core/provider-admission/account-usage-monitor.ts";
import type { AccountOverview } from "../src/core/provider-admission/usage-overview.ts";
import { AuthStorage } from "../src/core/storage/auth-storage.ts";
import { UsageDashboardComponent } from "../src/modes/interactive/components/usage-dashboard.ts";
import { handleUsageMenuCommand, type UsageCommandHost } from "../src/modes/interactive/usage-commands.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";

const account = (displayName: string, data: Partial<AccountOverview> = {}): AccountOverview => ({
	displayName,
	provider: "provider",
	accountKey: displayName,
	accountLabel: "",
	auth: "api_key",
	canRedeemReset: false,
	fetch: { kind: "unsupported" },
	inflight: { foreground: 0, worker: 0, background: 0 },
	...data,
});

function renderDashboard(accounts: AccountOverview[], now = 0): string {
	initTheme("dark");
	const cost = { costUsd: 0, subagentCostUsd: 0, icmCostUsd: 0 };
	const dashboard = new UsageDashboardComponent({
		now: () => now,
		overview: {
			at: 0,
			today: cost,
			accounts,
			session: {
				...cost,
				subscription: false,
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				context: { window: 100, tokens: 50, percent: 50 },
			},
			machine: { inflight: 1, otherAccountsInflight: 0, otherAccountLimits: 0, emergencyStop: { engaged: false } },
		},
		canRedeemReset: false,
		onAction: vi.fn(),
	});
	return stripVTControlCharacters(dashboard.render(180).join("\n"));
}

it("orders provider cards by active, limited, ordinary and quiet accounts and bounds the shared gauges", () => {
	const accounts = [
		account("QuietCard"),
		account("BusyCard", { inflight: { foreground: 0, worker: 1, background: 0 } }),
		account("HighCard", {
			fetch: {
				kind: "pending",
				last: { observedAt: 0, source: "account_api", windows: [{ label: "Quota", usedPercent: 121 }] },
			},
		}),
		account("ActiveCard", { active: true }),
	];
	const text = renderDashboard(accounts);
	expect(text.match(/\w+Card/g)).toEqual(["ActiveCard", "HighCard", "BusyCard", "QuietCard"]);
	expect(text).toContain("██████░░░░░░");
	expect(text).toContain("████████████ 121%");
	expect(accounts[0]?.displayName).toBe("QuietCard");
});

it("uses the newer usage observation and drops expired windows and holds before ranking cards", () => {
	const now = 16 * 60_000;
	const text = renderDashboard(
		[
			account("BusyCard", { inflight: { foreground: 0, worker: 1, background: 0 } }),
			account("QuotaCard", {
				limit: { reason: "rate_limit", until: now },
				fetch: {
					kind: "failed",
					error: "unavailable",
					at: now,
					last: {
						source: "account_api",
						observedAt: 0,
						plan: "Pro",
						windows: [
							{ label: "five_hour", usedPercent: 95, resetsAt: now + 60_000 },
							{ label: "weekly", usedPercent: 100, resetsAt: now },
							{ label: "Old quota", usedPercent: 94 },
							{ label: "Monthly", usedPercent: 42, resetsAt: now + 60_000 },
						],
					},
				},
				passive: { source: "response_headers", observedAt: now, windows: [{ label: "5h", usedPercent: 16 }] },
			}),
		],
		now,
	);
	expect(text.match(/\w+Card/g)).toEqual(["BusyCard", "QuotaCard"]);
	expect(text).toContain("Pro");
	expect(text).toContain("16%");
	expect(text).toContain("42%");
	expect(text).not.toMatch(/95%|100%|94%|rate limit/);
});

it.each(["failed", "pending"] as const)(
	"shows the age of retained usage while %s and preserves the update time",
	(kind) => {
		const last = { source: "account_api" as const, observedAt: 0, windows: [] };
		const text = renderDashboard(
			[
				account("QuotaCard", {
					fetch: kind === "failed" ? { kind, last, at: 1, error: "unavailable" } : { kind, last },
				}),
			],
			16 * 60_000,
		);
		const words = interfaceText().reports.dashboard;
		expect(text).toContain(words.updated(new Date(0).toTimeString().slice(0, 8)));
		expect(text).toContain(kind === "failed" ? words.fetchFailed : words.refreshing);
		expect(text).toContain(words.stale("16m"));
	},
);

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
	const done = vi.fn();
	let current = true;
	const events = new Set<(event: AgentSessionEvent) => void>();
	const host: UsageCommandHost = {
		isCurrent: () => current,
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
			dashboard = create(done).component as UsageDashboardComponent;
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

		handleUsageMenuCommand(host);
		current = false;
		update.mockClear();
		pending[3]!();
		await Promise.resolve();
		expect(done).toHaveBeenCalledOnce();
		expect(events.size).toBe(0);
		expect(update).not.toHaveBeenCalled();
		dashboard.handleInput("q");
		expect(done).toHaveBeenCalledOnce();
	} finally {
		dashboard?.dispose();
		vi.restoreAllMocks();
	}
});
