/** Verifies auxiliary quota deprioritization, model-family isolation, dual/weekly-only display, and shared monitor access. */
import { stripVTControlCharacters } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import {
	AccountUsageMonitor,
	getSharedAccountUsageMonitor,
} from "../src/core/provider-admission/account-usage-monitor.ts";
import { type AccountUsageSnapshot, antigravityUsageSnapshot } from "../src/core/provider-admission/usage-overview.ts";
import {
	formatQuotaStatus,
	MAX_QUOTA_WINDOW_AGE_WITHOUT_RESET_MS,
	mergeUsageSnapshots,
	selectQuotaWindows,
} from "../src/modes/interactive/components/usage-window-status.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";

beforeAll(() => {
	initTheme("dark");
});

describe("usage-window-status selection", () => {
	const now = 1_000_000;

	it("keeps primary Codex weekly ahead of higher-percent Code Review weekly", () => {
		const snapshot: AccountUsageSnapshot = {
			observedAt: now,
			source: "account_api",
			windows: [
				{ label: "Codex 5h", usedPercent: 18, resetsAt: now + 2 * 3_600_000 },
				{ label: "Codex weekly", usedPercent: 22, resetsAt: now + 3 * 24 * 3_600_000 },
				{ label: "Code Review weekly", usedPercent: 95, resetsAt: now + 4 * 24 * 3_600_000 },
			],
		};
		expect(selectQuotaWindows(snapshot, now, "gpt-5")?.weekly?.usedPercent).toBe(22);
		expect(selectQuotaWindows(snapshot, now)?.weekly?.usedPercent).toBe(22);
	});

	it("selects matching Antigravity model family buckets over unrelated or partial ones", () => {
		const snapshot: AccountUsageSnapshot = {
			observedAt: now,
			source: "account_api",
			windows: [
				{ label: "Gemini 3.1 Pro 5h", usedPercent: 25, resetsAt: now + 3_600_000 },
				{ label: "Gemini 3.1 Flash 5h", usedPercent: 60, resetsAt: now + 3_600_000 },
				{ label: "Claude Opus 4.6 5h", usedPercent: 90, resetsAt: now + 3_600_000 },
			],
		};
		expect(selectQuotaWindows(snapshot, now, "gemini-3.1-pro-low")).toEqual({
			fiveHour: { label: "5h", usedPercent: 25, resetsAt: now + 3_600_000 },
		});
		expect(selectQuotaWindows(snapshot, now, "claude-opus-4-6")).toEqual({
			fiveHour: { label: "5h", usedPercent: 90, resetsAt: now + 3_600_000 },
		});
	});

	it("isolates spark buckets from non-spark models", () => {
		const sparkOnly: AccountUsageSnapshot = {
			observedAt: now,
			source: "account_api",
			windows: [{ label: "Codex Spark 5h", usedPercent: 84, resetsAt: now + 3_600_000 }],
		};
		expect(selectQuotaWindows(sparkOnly, now, "gpt-5")).toBeUndefined();
		expect(selectQuotaWindows(sparkOnly, now, "gpt-5-spark")).toEqual({
			fiveHour: { label: "5h", usedPercent: 84, resetsAt: now + 3_600_000 },
		});

		const mixed: AccountUsageSnapshot = {
			observedAt: now,
			source: "account_api",
			windows: [
				{ label: "Codex 5h", usedPercent: 20, resetsAt: now + 3_600_000 },
				{ label: "Codex Spark 5h", usedPercent: 84, resetsAt: now + 3_600_000 },
			],
		};
		expect(selectQuotaWindows(mixed, now, "gpt-5")?.fiveHour?.usedPercent).toBe(20);
		expect(selectQuotaWindows(mixed, now, "gpt-5-spark")?.fiveHour?.usedPercent).toBe(84);
	});

	it("rejects partial family matches even when there is no alternative bucket", () => {
		for (const [label, model] of [
			["GPT-5.3-Codex-Spark 5h", "gpt-5.3-codex"],
			["Gemini 3.1 Flash 5h", "gemini-3.1-pro-low"],
		]) {
			expect(
				selectQuotaWindows(
					{ observedAt: now, source: "account_api", windows: [{ label, usedPercent: 87 }] },
					now,
					model,
				),
			).toBeUndefined();
		}
	});

	it("preserves grouped Antigravity duration and full model identities through display truncation", () => {
		const snapshot = {
			...antigravityUsageSnapshot({
				credits: [],
				groups: ["Gemini 3.1 Pro", "Gemini 3.1 Flash"].map((name) => ({
					name,
					buckets: [
						{
							id: name,
							name,
							window: "5h",
							remaining: { kind: "fraction", fraction: 0.5 },
							disabled: false,
						},
					],
				})),
			}),
			observedAt: now,
			source: "account_api" as const,
		};
		expect(snapshot.windows).toHaveLength(1);
		expect(snapshot.windows[0]).toMatchObject({ id: "5h", label: expect.stringMatching(/ 5h$/) });
		expect(snapshot.windows[0]!.label.length).toBeLessThanOrEqual(32);
		for (const model of ["gemini-3.1-pro-low", "gemini-3.1-flash"]) {
			expect(selectQuotaWindows(snapshot, now, model)?.fiveHour?.usedPercent).toBe(50);
		}
		expect(selectQuotaWindows(snapshot, now, "gemini-other")).toBeUndefined();
	});

	it.each([
		{ nameSuffix: " 5-hour", idSuffix: "", duration: "5h" },
		{ nameSuffix: "", idSuffix: "_seven_day", duration: "weekly" },
	])("keeps inferred $duration on single and grouped Antigravity buckets", ({ nameSuffix, idSuffix, duration }) => {
		const groups = ["Gemini 3.1 Pro extended model name", "Gemini 3.1 Flash extended model name"].map((name, i) => ({
			name,
			buckets: [
				{
					id: `bucket-${i}${idSuffix}`,
					name: `${name}${nameSuffix}`,
					window: i === 0 ? undefined : "  ",
					remaining: { kind: "fraction" as const, fraction: 0.4 },
					disabled: false,
				},
			],
		}));
		const windows = antigravityUsageSnapshot({ credits: [], groups }).windows;
		expect(windows).toHaveLength(1);
		expect(windows[0]!.id).toBe(duration);
		expect(windows[0]!.label.endsWith(` ${duration}`)).toBe(true);
		expect(windows[0]!.label.length).toBeLessThanOrEqual(32);
		expect(antigravityUsageSnapshot({ credits: [], groups: groups.slice(0, 1) }).windows[0]!.id).toBe(duration);
	});

	it("does not attribute Quota-grouped Antigravity buckets to unrelated models", () => {
		const snapshot = {
			...antigravityUsageSnapshot({
				credits: [],
				groups: [
					{
						name: "Quota",
						buckets: [
							{
								id: "gemini-pro",
								name: "Gemini Pro 5h",
								remaining: { kind: "fraction", fraction: 0.5 },
								disabled: false,
							},
							{
								id: "gemini-flash",
								name: "Gemini Flash 5h",
								remaining: { kind: "fraction", fraction: 0.5 },
								disabled: false,
							},
						],
					},
				],
			}),
			observedAt: now,
			source: "account_api" as const,
		};
		expect(snapshot.windows).toHaveLength(1);
		expect(snapshot.windows[0]!.id).toBe("5h");
		expect(selectQuotaWindows(snapshot, now, "claude-opus-5-5")).toBeUndefined();
		expect(selectQuotaWindows(snapshot, now, "gemini-pro")?.fiveHour?.usedPercent).toBe(50);
	});

	it("borrows the first generic weekly slot once and prefers live resets over expired aliases", () => {
		const fetched: AccountUsageSnapshot = {
			observedAt: now,
			source: "account_api",
			windows: [{ label: "5h", usedPercent: 18 }],
		};
		const passive: AccountUsageSnapshot = {
			observedAt: now - 100,
			source: "response_headers",
			windows: [
				{ label: "weekly", usedPercent: 40, resetsAt: now - 1_000 },
				{ label: "7d", usedPercent: 80, resetsAt: now + 60_000 },
				{ label: "Opus weekly", usedPercent: 90 },
				{ label: "five_hour", usedPercent: 99 },
			],
		};
		const merged = mergeUsageSnapshots(fetched, passive);
		expect(merged?.windows).toEqual([
			...fetched.windows,
			{ label: "7d", usedPercent: 80, resetsAt: now + 60_000 },
			{ label: "Opus weekly", usedPercent: 90, observedAt: passive.observedAt },
		]);
		const expiredResetlessPassive: AccountUsageSnapshot = {
			observedAt: now - MAX_QUOTA_WINDOW_AGE_WITHOUT_RESET_MS - 1_000,
			source: "response_headers",
			windows: [
				{ label: "weekly", usedPercent: 12 },
				{ label: "7d", usedPercent: 64, resetsAt: now + 60_000 },
			],
		};
		expect(selectQuotaWindows(mergeUsageSnapshots(fetched, expiredResetlessPassive), now)?.weekly?.usedPercent).toBe(
			64,
		);
		expect(selectQuotaWindows(merged, now)?.weekly?.usedPercent).toBe(80);
	});

	it("deprioritizes 7d oauth apps below primary 7d", () => {
		const snapshot: AccountUsageSnapshot = {
			observedAt: now,
			source: "account_api",
			windows: [
				{ label: "5h", usedPercent: 15, resetsAt: now + 3_600_000 },
				{ label: "7d", usedPercent: 28, resetsAt: now + 3 * 24 * 3_600_000 },
				{ label: "7d oauth apps", usedPercent: 98, resetsAt: now + 3 * 24 * 3_600_000 },
			],
		};
		expect(selectQuotaWindows(snapshot, now, "claude-sonnet-4-6")?.weekly?.usedPercent).toBe(28);
		expect(selectQuotaWindows(snapshot, now)?.weekly?.usedPercent).toBe(28);
	});

	it("formats both 5h and 7d when present and falls back to 7d alone when 5h is absent", () => {
		const dualSnapshot: AccountUsageSnapshot = {
			observedAt: now,
			source: "account_api",
			windows: [
				{ label: "5h", usedPercent: 32, resetsAt: now + 2 * 3_600_000 + 15 * 60_000 },
				{ label: "7d", usedPercent: 64, resetsAt: now + 3 * 24 * 3_600_000 },
			],
		};
		const dual = selectQuotaWindows(dualSnapshot, now)!;
		const dualPlain = stripVTControlCharacters(formatQuotaStatus(dual, now, "full"));
		expect(dualPlain).toContain("5h");
		expect(dualPlain).toContain("32% (2h15m)");
		expect(dualPlain).toContain("7d");
		expect(dualPlain).toContain("64% (3d)");

		const weeklyOnlySnapshot: AccountUsageSnapshot = {
			observedAt: now,
			source: "account_api",
			windows: [{ label: "weekly", usedPercent: 41, resetsAt: now + 5 * 24 * 3_600_000 }],
		};
		const weeklyOnly = selectQuotaWindows(weeklyOnlySnapshot, now)!;
		const weeklyPlain = stripVTControlCharacters(formatQuotaStatus(weeklyOnly, now, "full"));
		expect(weeklyPlain).not.toContain("5h");
		expect(weeklyPlain).toContain("7d");
		expect(weeklyPlain).toContain("41% (5d)");
	});
});

describe("getSharedAccountUsageMonitor", () => {
	it("returns a lazily initialized singleton AccountUsageMonitor", () => {
		const first = getSharedAccountUsageMonitor();
		const second = getSharedAccountUsageMonitor();
		expect(first).toBeInstanceOf(AccountUsageMonitor);
		expect(second).toBe(first);
	});
});
