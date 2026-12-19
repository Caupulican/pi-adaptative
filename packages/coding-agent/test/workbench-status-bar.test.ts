/** Verifies quota window selection, snapshot merging, and responsive Workbench status bar rendering. */
import { stripVTControlCharacters } from "node:util";
import { Container, getKeybindings, setKeybindings, visibleWidth } from "@caupulican/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { SelfCompactionView } from "../src/core/compaction/self-compaction-controller.ts";
import { setInterfaceLanguage } from "../src/core/language/interface-text.ts";
import type { AccountUsageSnapshot } from "../src/core/provider-admission/usage-overview.ts";
import { KeybindingsManager } from "../src/core/util/keybindings.ts";
import {
	formatQuotaStatus,
	formatResetCountdown,
	MAX_QUOTA_WINDOW_AGE_WITHOUT_RESET_MS,
	mergeUsageSnapshots,
	nextQuotaExpiryMs,
	selectQuotaWindows,
} from "../src/modes/interactive/components/usage-window-status.ts";
import { WorkbenchComponent } from "../src/modes/interactive/components/workbench.ts";
import { surfaceRow } from "../src/modes/interactive/components/workbench-pane.ts";
import {
	renderWorkbenchStatusLine,
	WorkbenchStatusLineCache,
} from "../src/modes/interactive/components/workbench-status-bar.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";
import { Theme } from "../src/presentation/theme-model.ts";

beforeAll(() => {
	setInterfaceLanguage("en");
	initTheme("dark");
});

function makeContextView(overrides: Partial<SelfCompactionView> = {}): SelfCompactionView {
	return {
		enabled: true,
		toolActive: true,
		settingsError: null,
		level: "idle",
		phase: "clear",
		cycles: 0,
		usedTokens: 84_000,
		cachedTokens: 48_000,
		usedPercent: 42,
		contextWindow: 200_000,
		thresholds: {
			contextWindow: 200_000,
			noticeTokens: 120_000,
			warningTokens: 150_000,
			forcedTokens: 175_000,
			hardTokens: 190_000,
			earlyTokens: null,
		},
		hardTriggerTokens: 190_000,
		tokensUntilWarning: 66_000,
		tokensUntilForced: 91_000,
		toolsLocked: false,
		handoff: {
			status: "none",
			attempts: 0,
			noteChars: null,
			lastError: null,
			ownerRequested: false,
			continues: false,
			hosting: false,
		},
		...overrides,
	};
}

describe("selectQuotaWindows", () => {
	const now = 1_000_000;

	it("selects both 5h and 7d/weekly windows when present", () => {
		const snapshot: AccountUsageSnapshot = {
			observedAt: now,
			source: "account_api",
			windows: [
				{ label: "5h", usedPercent: 62, resetsAt: now + 2 * 3_600_000 + 14 * 60_000 },
				{ label: "7d", usedPercent: 28, resetsAt: now + 3 * 24 * 3_600_000 },
			],
		};
		expect(selectQuotaWindows(snapshot, now)).toEqual({
			fiveHour: { label: "5h", usedPercent: 62, resetsAt: now + 2 * 3_600_000 + 14 * 60_000 },
			weekly: { label: "7d", usedPercent: 28, resetsAt: now + 3 * 24 * 3_600_000 },
		});
	});

	it("falls back to weekly-only when 5h is absent", () => {
		const snapshot: AccountUsageSnapshot = {
			observedAt: now,
			source: "account_api",
			windows: [{ label: "weekly", usedPercent: 44, resetsAt: now + 4 * 24 * 3_600_000 }],
		};
		const selected = selectQuotaWindows(snapshot, now);
		expect(selected).toEqual({
			weekly: { label: "7d", usedPercent: 44, resetsAt: now + 4 * 24 * 3_600_000 },
		});
		expect(stripVTControlCharacters(formatQuotaStatus(selected!, now, "compact"))).toBe("7d 44% (4d)");
	});

	it("supports 5h-only snapshots and filters expired or invalid windows", () => {
		const snapshot: AccountUsageSnapshot = {
			observedAt: now,
			source: "account_api",
			windows: [
				{ label: "5h", usedPercent: 35, resetsAt: now + 30 * 60_000 },
				{ label: "7d", usedPercent: 99, resetsAt: now - 1000 },
				{ label: "5h stale", usedPercent: -5, resetsAt: now + 30_000 },
			],
		};
		expect(selectQuotaWindows(snapshot, now)).toEqual({
			fiveHour: { label: "5h", usedPercent: 35, resetsAt: now + 30 * 60_000 },
		});
	});

	it("prefers generic or matching model family buckets for Anthropic and Codex", () => {
		const anthropic: AccountUsageSnapshot = {
			observedAt: now,
			source: "account_api",
			windows: [
				{ label: "5h", usedPercent: 20 },
				{ label: "7d", usedPercent: 30 },
				{ label: "7d opus", usedPercent: 85 },
				{ label: "7d sonnet", usedPercent: 15 },
			],
		};
		expect(selectQuotaWindows(anthropic, now, "claude-sonnet-4-6")?.weekly?.usedPercent).toBe(30);
		expect(selectQuotaWindows(anthropic, now, "claude-opus-4-6")?.weekly?.usedPercent).toBe(85);

		const codex: AccountUsageSnapshot = {
			observedAt: now,
			source: "account_api",
			windows: [
				{ label: "Codex 5h", usedPercent: 18 },
				{ label: "Codex weekly", usedPercent: 22 },
				{ label: "Codex-Spark 5h", usedPercent: 90 },
				{ label: "Codex-Spark weekly", usedPercent: 75 },
			],
		};
		expect(selectQuotaWindows(codex, now, "gpt-5.3-codex")).toEqual({
			fiveHour: { label: "5h", usedPercent: 18 },
			weekly: { label: "7d", usedPercent: 22 },
		});
		expect(selectQuotaWindows(codex, now, "gpt-5.3-codex-spark")).toEqual({
			fiveHour: { label: "5h", usedPercent: 90 },
			weekly: { label: "7d", usedPercent: 75 },
		});
	});

	it("omits a weekly bucket reserved for a different model family", () => {
		const windows = [{ label: "7d opus", usedPercent: 83 }];
		expect(
			selectQuotaWindows({ observedAt: now, source: "account_api", windows }, now, "claude-sonnet"),
		).toBeUndefined();
	});

	it("expires resetless observations by age and schedules only displayed windows", () => {
		const age = MAX_QUOTA_WINDOW_AGE_WITHOUT_RESET_MS;
		const snapshot: AccountUsageSnapshot = {
			source: "account_api",
			observedAt: now,
			windows: [
				{ label: "weekly", usedPercent: 25 },
				{ label: "5h", usedPercent: 40, resetsAt: now + 20_000 },
			],
		};
		const reading = selectQuotaWindows(snapshot, now);
		expect(nextQuotaExpiryMs(reading, now, now)).toBe(20_250);
		expect(nextQuotaExpiryMs(reading, now, now + 19_999)).toBe(1_000);
		expect(selectQuotaWindows(snapshot, now + age)?.weekly).toBeDefined();
		expect(selectQuotaWindows(snapshot, now + age + 1)).toBeUndefined();
		expect(selectQuotaWindows({ ...snapshot, observedAt: NaN }, now)?.weekly).toBeUndefined();
		expect(nextQuotaExpiryMs(selectQuotaWindows(snapshot, now + 20_000), now, now + 20_000)).toBe(age - 20_000 + 250);
		expect(nextQuotaExpiryMs(reading, now, now + age + 1000)).toBeUndefined();
		expect(nextQuotaExpiryMs(undefined, undefined, now)).toBeUndefined();
		expect(nextQuotaExpiryMs({ weekly: { label: "7d", usedPercent: 0, resetsAt: now + 3e9 } }, undefined, now)).toBe(
			2_147_483_647,
		);
	});

	it("formats reset countdowns cleanly", () => {
		expect(formatResetCountdown(now + 25_000, now)).toBe("<1m");
		expect(formatResetCountdown(now + 12 * 60_000, now)).toBe("12m");
		expect(formatResetCountdown(now + 2 * 3_600_000 + 14 * 60_000, now)).toBe("2h14m");
		expect(formatResetCountdown(now + 3 * 24 * 3_600_000, now)).toBe("3d");
	});
});

describe("mergeUsageSnapshots", () => {
	it("borrows the weekly headers and their age without duplicating differently named five-hour readings", () => {
		const api: AccountUsageSnapshot = {
			observedAt: 2000,
			source: "account_api",
			plan: "Plus",
			windows: [{ label: "Codex 5h", usedPercent: 14 }],
		};
		const passive: AccountUsageSnapshot = {
			observedAt: 1000,
			source: "response_headers",
			windows: [
				{ label: "five_hour", usedPercent: 92 },
				{ label: "weekly", usedPercent: 36 },
			],
		};
		expect(mergeUsageSnapshots(api, passive)).toEqual({
			...api,
			windows: [...api.windows, { label: "weekly", usedPercent: 36, observedAt: 1000 }],
		});
	});

	it("prefers the newer timestamp and falls back to older valid snapshot", () => {
		const fetched: AccountUsageSnapshot = {
			observedAt: 2_000,
			source: "account_api",
			limitReached: "rate limit reached",
			windows: [
				{ label: "5h", usedPercent: 40 },
				{ label: "7d", usedPercent: 25 },
			],
		};
		const olderPassive: AccountUsageSnapshot = {
			observedAt: 1_000,
			source: "response_headers",
			windows: [{ label: "5h", usedPercent: 10 }],
		};
		expect(mergeUsageSnapshots(fetched, olderPassive)).toEqual(fetched);
		expect(mergeUsageSnapshots(undefined, olderPassive)).toEqual(olderPassive);
		expect(mergeUsageSnapshots(fetched, undefined)).toEqual(fetched);

		const newerPassive: AccountUsageSnapshot = {
			observedAt: 5_000,
			source: "response_headers",
			windows: [{ label: "5h", usedPercent: 55 }],
		};
		const merged = mergeUsageSnapshots(fetched, newerPassive);
		expect(merged?.observedAt).toBe(5_000);
		expect(merged?.windows).toEqual([
			{ label: "5h", usedPercent: 55 },
			{ label: "7d", usedPercent: 25, observedAt: fetched.observedAt },
		]);
		expect(
			selectQuotaWindows(merged, fetched.observedAt + MAX_QUOTA_WINDOW_AGE_WITHOUT_RESET_MS + 1)?.weekly,
		).toBeUndefined();
		expect(merged?.limitReached).toBe("rate limit reached");
	});
});

describe("renderWorkbenchStatusLine", () => {
	const now = 1_000_000;

	it("shows the current mouse toggle while the terminal owns scrolling, even after remapping", () => {
		const saved = getKeybindings();
		const cache = new WorkbenchStatusLineCache();
		const read = (mouseMode: boolean) => stripVTControlCharacters(cache.render({ mouseMode, now }, 42));
		try {
			setKeybindings(new KeybindingsManager({ "app.mouse.toggle": "f6" }));
			expect(read(false)).toContain("f6 mouse: terminal");
			setKeybindings(new KeybindingsManager({ "app.mouse.toggle": "f7" }));
			expect(read(false)).toContain("f7 mouse: terminal");
			expect(read(true)).not.toContain("mouse: terminal");
		} finally {
			setKeybindings(saved);
		}
	});

	it("keeps the context bar visible at 140/110/85/60 cols even without a git branch", () => {
		const contextView = makeContextView();
		const quota = {
			fiveHour: { label: "5h" as const, usedPercent: 62, resetsAt: now + 2 * 3_600_000 + 14 * 60_000 },
			weekly: { label: "7d" as const, usedPercent: 28, resetsAt: now + 3 * 24 * 3_600_000 },
		};
		for (const width of [140, 110, 85, 60]) {
			const rendered = renderWorkbenchStatusLine(
				{
					branch: null,
					contextView,
					quota,
					cacheHitPercent: 85,
					cacheRemainingMs: 245_000,
					model: { name: "claude-sonnet-4-6", thinking: "medium", fast: true },
					mouseMode: true,
					now,
				},
				width,
			);
			const plain = stripVTControlCharacters(rendered);
			expect(plain).toMatch(/(?:\[[█▓░+!|]+\]|ctx)\s+42\.0%/);
			if (width >= 85) {
				expect(plain).toContain("5h");
				expect(plain).toContain("7d");
			}
			expect(visibleWidth(rendered)).toBeLessThanOrEqual(width);
		}
	});

	it("keeps the PR number when only one git label fits", () => {
		const row = renderWorkbenchStatusLine(
			{
				branch: "feature/long-branch",
				pullRequest: { number: 412, state: "open", url: "https://example.test/pr/412" },
				model: { name: "M".repeat(49) },
				mouseMode: true,
			},
			60,
		);
		expect(stripVTControlCharacters(row)).toContain("PR #412");
	});

	it("keeps context at 40 columns while clipping a 30-cell model name", () => {
		const model = { name: "M".repeat(30) };
		const input = { model, mouseMode: true };
		const rendered = renderWorkbenchStatusLine({ ...input, contextView: makeContextView() }, 40);
		expect(stripVTControlCharacters(rendered)).toMatch(/ctx 42\.0%\s+M+…/);
		expect(stripVTControlCharacters(renderWorkbenchStatusLine(input, 40))).toContain(model.name);
	});

	it("keeps a complete minimal context reading beside a long model name", () => {
		const input = {
			contextView: makeContextView({ usedTokens: 84_200 }),
			model: { name: "M".repeat(51) },
			mouseMode: true,
		};
		const row = stripVTControlCharacters(renderWorkbenchStatusLine(input, 64));
		expect(row).toContain("ctx 42.1%");
		expect(row).toContain(input.model.name);
	});

	it.each([85, 140])(
		"renders both quota windows and a weekly-only update on the bottom row at %i columns",
		(width) => {
			let both = true;
			const view = new WorkbenchComponent({
				conversation: new Container(),
				editor: new Container(),
				dock: [],
				brand: "Pi",
				viewportRows: () => 24,
				contextView: makeContextView,
				model: () => ({ name: "Model" }),
				quotaWindows: () => ({
					...(both ? { fiveHour: { label: "5h" as const, usedPercent: 62 } } : {}),
					weekly: { label: "7d", usedPercent: 28 },
				}),
			});
			view.setMouseMode(true);
			const bottom = () => stripVTControlCharacters(view.render(width).at(-1)!);
			expect(bottom()).toMatch(/42\.0%.*5h.*62%.*7d.*28%.*Model/);
			both = false;
			const weekly = bottom();
			expect(weekly).toMatch(/42\.0%.*7d.*28%.*Model/);
			expect(weekly).not.toContain("5h");
		},
	);

	it("shows weekly-only quota when 5h is absent", () => {
		const rendered = renderWorkbenchStatusLine(
			{
				branch: "main",
				contextView: makeContextView(),
				quota: { weekly: { label: "7d", usedPercent: 31, resetsAt: now + 5 * 24 * 3_600_000 } },
				model: { name: "claude-opus-4-6", thinking: "high" },
				mouseMode: true,
				now,
			},
			120,
		);
		const plain = stripVTControlCharacters(rendered);
		expect(plain).toContain("7d");
		expect(plain).toContain("31%");
		expect(plain).not.toContain("5h ");
	});

	it("preserves exact painted width, context and complete ANSI sequences under clipping", () => {
		const input = {
			branch: "feature/very-long-branch-name-that-should-truncate-cleanly",
			pullRequest: { number: 412, state: "open" as const, url: "https://example.test/pr/412" },
			contextView: makeContextView({ phase: "warning", cycles: 2 }),
			quota: {
				fiveHour: { label: "5h" as const, usedPercent: 78, resetsAt: now + 45 * 60_000 },
				weekly: { label: "7d" as const, usedPercent: 52, resetsAt: now + 2 * 24 * 3_600_000 },
			},
			cacheHitPercent: 92,
			cacheRemainingMs: 125_000,
			model: { name: "claude-opus-4-6", thinking: "xhigh", fast: true },
			mouseMode: false,
			now,
		};
		for (const width of [40, 60, 80, 100, 120, 160, 200]) {
			const rendered = surfaceRow(renderWorkbenchStatusLine(input, width), width);
			expect(visibleWidth(rendered)).toBe(width);
			expect(stripVTControlCharacters(rendered)).toContain("42.0%");
			const esc = String.fromCharCode(27);
			const osc = new RegExp(`${esc}\\]8;;([^${esc}\\x07]*)(?:\\x07|${esc}\\\\)`, "g");
			const urls = Array.from(rendered.matchAll(osc), ([, url]) => url);
			if (width === 200) expect(urls).toEqual([input.pullRequest.url, ""]);
			expect(urls.length % 2).toBe(0);
			for (let i = 0; i < urls.length; i += 2) expect(urls.slice(i, i + 2)).toEqual([input.pullRequest.url, ""]);
			expect(rendered.replace(osc, "").replace(new RegExp(`${esc}\\[[0-9;:]*m`, "g"), "")).not.toContain(esc);
		}
	});

	it("reserves the PR width while choosing cache-free telemetry", () => {
		const input = {
			contextView: makeContextView(),
			quota: {
				fiveHour: { label: "5h" as const, usedPercent: 11 },
				weekly: { label: "7d" as const, usedPercent: 33 },
			},
			model: { name: "claude-sonnet-4-6" },
			pullRequest: { state: "open" as const, number: 1234, url: "https://example.test/pr/1234" },
			branch: "main",
			mouseMode: true,
			now,
		};
		for (const width of [75, 85, 95]) {
			const row = stripVTControlCharacters(renderWorkbenchStatusLine(input, width));
			expect(row).toContain("PR #1234");
			expect(row).toContain("claude-sonnet-4-6");
			expect(row).toContain("42.0%");
		}
	});

	it("keeps branch, full context gauge, both full visual quota bars, model, and thinking at 120 columns even with cache", () => {
		const contextView = makeContextView({
			usedTokens: 115_056,
			cachedTokens: 68_000,
			usedPercent: 42.3,
			contextWindow: 272_000,
			thresholds: {
				contextWindow: 272_000,
				noticeTokens: 163_200,
				warningTokens: 204_000,
				forcedTokens: 238_000,
				hardTokens: 258_400,
				earlyTokens: null,
			},
			hardTriggerTokens: 258_400,
		});
		const quota = {
			fiveHour: { label: "5h" as const, usedPercent: 32, resetsAt: now + 2 * 3_600_000 + 15 * 60_000 },
			weekly: { label: "7d" as const, usedPercent: 64, resetsAt: now + 3 * 24 * 3_600_000 },
		};
		for (const cacheFields of [{}, { cacheHitPercent: 85, cacheRemainingMs: 270_000 }]) {
			const raw = renderWorkbenchStatusLine(
				{
					branch: "main",
					contextView,
					quota,
					...cacheFields,
					model: { name: "claude-sonnet-4-6", thinking: "medium" },
					mouseMode: true,
					now,
				},
				120,
			);
			expect(visibleWidth(raw)).toBeLessThanOrEqual(120);
			const rendered = surfaceRow(raw, 120);
			expect(visibleWidth(rendered)).toBe(120);
			const plain = stripVTControlCharacters(rendered);
			expect(plain).toContain("main");
			expect(plain).toMatch(/\[[█▓░+!|]{12}\]\s+42\.3%\/272k/);
			expect(plain).toMatch(/5h\s+[█░]{6}\s+32%\s+\(2h15m\)\s+·\s+7d\s+[█░]{6}\s+64%\s+\(3d\)/);
			expect(plain).toContain("claude-sonnet-4-6");
			expect(plain).toMatch(/[█░]{5}\s+medium/);
		}
	});
});

it("reuses the status line until its visible countdown, theme, or invalidation changes", () => {
	const cache = new WorkbenchStatusLineCache();
	const input = {
		branch: "cache-fixture",
		mouseMode: true,
		now: 1000,
		quota: { weekly: { label: "7d" as const, usedPercent: 40, resetsAt: 126_000 } },
	};
	const original = Theme.prototype.fg;
	let branchPaints = 0;
	let tint = "";
	const fg = vi.spyOn(Theme.prototype, "fg").mockImplementation(function (this: Theme, color, text) {
		if (text === input.branch) branchPaints++;
		const rendered = original.call(this, color, text);
		return color === "mdLink" ? tint + rendered : rendered;
	});
	try {
		const first = cache.render(input, 120);
		expect(stripVTControlCharacters(first)).toContain("(2m)");
		expect(cache.render({ ...input, now: 2000 }, 120)).toBe(first);
		expect(branchPaints).toBe(1);
		input.now = 8000;
		const later = cache.render(input, 120);
		expect(stripVTControlCharacters(later)).toContain("(1m)");
		expect(branchPaints).toBe(2);
		tint = "\x1b[4m";
		const restyled = cache.render(input, 120);
		expect(restyled).not.toBe(later);
		expect(branchPaints).toBe(3);
		cache.invalidate();
		expect(cache.render(input, 120)).toBe(restyled);
		expect(branchPaints).toBe(4);
	} finally {
		fg.mockRestore();
	}
});
