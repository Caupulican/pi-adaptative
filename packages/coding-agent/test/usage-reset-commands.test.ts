import type {
	Model,
	OpenAICodexAccountRequestOptions,
	OpenAICodexConsumeRateLimitResetResult,
	OpenAICodexRateLimitResetCredits,
} from "@caupulican/pi-ai";
import type { Component, TUI } from "@caupulican/pi-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	englishText,
	interfaceText,
	onInterfaceLanguageChange,
	setInterfaceLanguage,
} from "../src/core/language/interface-text.ts";
import type { AccountUsageMonitor } from "../src/core/provider-admission/account-usage-monitor.ts";
import { UsageActionSelectorComponent } from "../src/modes/interactive/components/usage-action-selector.ts";
import { WorkbenchPane } from "../src/modes/interactive/components/workbench-pane.ts";
import {
	handleUsageMenuCommand,
	type OpenAICodexUsageResetClient,
	type UsageCommandHost,
} from "../src/modes/interactive/usage-commands.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";

beforeAll(() => {
	initTheme("dark");
});

afterEach(async () => {
	await setInterfaceLanguage("en");
});

const CODEX_MODEL = {
	id: "gpt-5.4",
	name: "GPT-5.4",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 16_384,
} as unknown as Model<"openai-codex-responses">;

function createHostHarness() {
	let currentOverlay: { component: Component; focus: Component; onSuperseded?: () => void } | null = null;
	const statuses: string[] = [];
	const errors: string[] = [];
	const noteSubscriptionUsageReset = vi.fn();

	const host: UsageCommandHost = {
		modelRegistry: {
			getAll: () => [CODEX_MODEL],
			getApiKeyForProvider: async () => "oauth-token-1",
			isUsingOAuth: () => true,
			isUsingSubscription: () => true,
			authStorage: {
				get: () => undefined,
				getOAuthRequestHeaders: () => undefined,
			},
		} as unknown as UsageCommandHost["modelRegistry"],
		session: {
			sessionId: "sess-1",
			model: CODEX_MODEL,
			noteSubscriptionUsageReset,
			getCostSummary: () => ({
				currentCost: 0,
				subagentCost: 0,
				subagentReports: 0,
				historySummaryCost: 0,
				historySummaryReports: 0,
				todayCost: 0,
				todayPending: false,
				todaySubagentCost: 0,
				todayHistorySummaryCost: 0,
			}),
			getSessionStats: () => ({ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
			getContextUsage: () => undefined,
			getProviderLoadView: () => ({}) as ReturnType<UsageCommandHost["session"]["getProviderLoadView"]>,
		},
		usageMonitor: {} as AccountUsageMonitor,
		ui: { requestRender: vi.fn() } as unknown as TUI,
		showSelector: vi.fn((create) => {
			if (currentOverlay) {
				currentOverlay.onSuperseded?.();
				currentOverlay = null;
			}
			const done = () => {
				if (currentOverlay === created) currentOverlay = null;
			};
			const created = create(done);
			currentOverlay = created;
		}),
		showStatus: (msg) => statuses.push(msg),
		showError: (msg) => errors.push(msg),
		requestRender: vi.fn(),
		terminalRows: () => 24,
	};

	const sendInput = (key: string) => {
		const focus = currentOverlay?.focus as { handleInput?: (data: string) => void } | undefined;
		focus?.handleInput?.(key);
	};

	return {
		host,
		statuses,
		errors,
		noteSubscriptionUsageReset,
		sendInput,
		getOverlay: () => currentOverlay,
		mountReplacementOverlay: () => {
			host.showSelector(() => ({
				component: { render: () => ["replacement"], invalidate() {} },
				focus: { render: () => ["replacement"], invalidate() {} },
			}));
		},
	};
}

function flushMicrotasks(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("Usage reset custody (M9, M10) and interface localization (L6)", () => {
	it("keeps confirmed usage reset settlement and idempotent redeem ID across Escape dismissal (M9)", async () => {
		const { host, errors, noteSubscriptionUsageReset, sendInput, getOverlay } = createHostHarness();
		const credits: OpenAICodexRateLimitResetCredits = {
			availableCount: 1,
			credits: [
				{
					id: "credit-1",
					status: "available",
					resetType: "codex_rate_limits",
					grantedAt: "2026-12-01T00:00:00Z",
				},
			],
		};

		const redeemIds: string[] = [];
		let consumeSignal: AbortSignal | undefined;
		let resolveConsume!: (result: OpenAICodexConsumeRateLimitResetResult) => void;
		let rejectConsume!: (error: Error) => void;

		const client: OpenAICodexUsageResetClient = {
			list: vi.fn(async () => credits),
			consume: vi.fn(
				(
					options: OpenAICodexAccountRequestOptions,
					redeemRequestId: string,
				): Promise<OpenAICodexConsumeRateLimitResetResult> => {
					redeemIds.push(redeemRequestId);
					consumeSignal = options.signal;
					if (redeemIds.length === 1) {
						return new Promise<OpenAICodexConsumeRateLimitResetResult>((resolve) => {
							resolveConsume = resolve;
						});
					}
					if (redeemIds.length === 2) {
						return new Promise<OpenAICodexConsumeRateLimitResetResult>((_, reject) => {
							rejectConsume = reject;
						});
					}
					return Promise.resolve({ outcome: "reset", windowsReset: 2 });
				},
			),
		};

		// Flow 1: Confirm -> dismiss loader with Escape while consume is in flight -> settlement still wakes session.
		handleUsageMenuCommand(host, "/usage reset", client);
		await vi.waitFor(() => expect(getOverlay()?.component).toBeInstanceOf(UsageActionSelectorComponent));
		sendInput("\r"); // select credit-1
		sendInput("\x1b[A"); // move from cancel (1) to confirm (0)
		sendInput("\r"); // confirm consume
		await vi.waitFor(() => expect(redeemIds).toHaveLength(1));

		// Press Escape while BorderedLoader is visible.
		sendInput("\x1b");
		expect(getOverlay()).toBeNull();
		expect(consumeSignal).toBeDefined();
		expect(consumeSignal!.aborted).toBe(false);

		resolveConsume({ outcome: "reset", windowsReset: 2 });
		await vi.waitFor(() => expect(noteSubscriptionUsageReset).toHaveBeenCalledTimes(1));
		expect(noteSubscriptionUsageReset).toHaveBeenCalledWith("openai-codex");

		// Flow 2: Confirm -> dismiss loader -> consume fails (unknown outcome) -> re-open reuses exact same redeemRequestId!
		handleUsageMenuCommand(host, "/usage reset", client);
		await vi.waitFor(() => expect(getOverlay()?.component).toBeInstanceOf(UsageActionSelectorComponent));
		sendInput("\r");
		sendInput("\x1b[A");
		sendInput("\r");
		await vi.waitFor(() => expect(redeemIds).toHaveLength(2));
		sendInput("\x1b"); // dismiss loader
		rejectConsume(new Error("socket closed"));
		await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0));

		handleUsageMenuCommand(host, "/usage reset", client);
		await vi.waitFor(() => expect(getOverlay()?.component).toBeInstanceOf(UsageActionSelectorComponent));
		sendInput("\r");
		sendInput("\x1b[A");
		sendInput("\r");
		await vi.waitFor(() => expect(noteSubscriptionUsageReset).toHaveBeenCalledTimes(2));

		expect(redeemIds).toHaveLength(3);
		expect(redeemIds[2]).toBe(redeemIds[1]);
	});

	it("aborts and detaches superseded read-only credit lookups so stale results never reopen over newer overlays (M10)", async () => {
		const { host, errors, mountReplacementOverlay, getOverlay } = createHostHarness();
		let listSignal: AbortSignal | undefined;
		let resolveList!: (credits: OpenAICodexRateLimitResetCredits) => void;
		let rejectList!: (error: Error) => void;
		let call = 0;

		const client: OpenAICodexUsageResetClient = {
			list: vi.fn((options) => {
				listSignal = options.signal;
				call++;
				return new Promise<OpenAICodexRateLimitResetCredits>((resolve, reject) => {
					resolveList = resolve;
					rejectList = reject;
				});
			}),
			consume: vi.fn(),
		};

		handleUsageMenuCommand(host, "/usage reset", client);
		await vi.waitFor(() => expect(listSignal).toBeDefined());
		expect(listSignal!.aborted).toBe(false);

		// Replace the loader overlay with a newer overlay before client.list resolves.
		mountReplacementOverlay();
		const replacement = getOverlay();
		expect(listSignal?.aborted).toBe(true);

		// Stale lookup resolves late -> must NOT replace the newer overlay with the credit picker.
		resolveList({
			availableCount: 1,
			credits: [
				{
					id: "credit-1",
					status: "available",
					resetType: "codex_rate_limits",
					grantedAt: "2026-12-01T00:00:00Z",
				},
			],
		});
		await flushMicrotasks();
		expect(getOverlay()).toBe(replacement);
		expect(errors).toEqual([]);

		// Same guard if the superseded lookup rejects late.
		handleUsageMenuCommand(host, "/usage reset", client);
		await vi.waitFor(() => expect(call).toBe(2));
		mountReplacementOverlay();
		const replacement2 = getOverlay();
		rejectList(new Error("late failure"));
		await flushMicrotasks();
		expect(getOverlay()).toBe(replacement2);
		expect(errors).toEqual([]);
	});

	it("localizes tree empty-search hints and workbench boundary labels in EN and pt-BR with cache invalidation (L6)", async () => {
		expect(interfaceText().selectors.tree.emptyHints("Backspace", "ctrl+a", " [all]")).toContain(
			"Backspace to clear search",
		);
		expect(interfaceText().panes.boundaryTop).toBe("⇤ top");
		expect(interfaceText().panes.boundaryEnd).toBe("end ⇥");

		const changed = vi.fn();
		const unsubscribe = onInterfaceLanguageChange(changed);
		try {
			const pending = setInterfaceLanguage("pt-BR");
			setInterfaceLanguage("en");
			await pending;
			expect(interfaceText()).toBe(englishText());
			expect(changed).not.toHaveBeenCalled();
			await setInterfaceLanguage("pt-BR");
			expect(changed).toHaveBeenCalledOnce();
			expect(englishText().panes.boundaryTop).toBe("⇤ top");
		} finally {
			unsubscribe();
		}
		expect(interfaceText().selectors.tree.emptyHints("Backspace", "ctrl+a", " [tudo]")).toContain(
			"Backspace para limpar a busca",
		);
		expect(interfaceText().panes.boundaryTop).toBe("⇤ início");
		expect(interfaceText().panes.boundaryEnd).toBe("fim ⇥");

		const pane = new WorkbenchPane();
		const lines = ["row 1", "row 2", "row 3", "row 4", "row 5", "row 6"];
		const first = pane.render("T", "M", lines, 0, 0, 50, 4);
		expect(first[0]).not.toContain("⇤ início");

		// Scrolling past top sets boundary -> invalidates cached header cleanly even when offset/lines are unchanged.
		pane.scrollBy(-1);
		const atTop = pane.render("T", "M", lines, 0, 0, 50, 4);
		expect(atTop[0]).toContain("⇤ início");

		pane.unpin();
		const cleared = pane.render("T", "M", lines, 0, 0, 50, 4);
		expect(cleared[0]).not.toContain("⇤ início");
	});
});
