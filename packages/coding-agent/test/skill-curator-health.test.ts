import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeSkillHealth, SkillCurator } from "../src/core/learning/skill-curator.ts";

const DAY_MS = 86_400_000;
const NOW = Date.UTC(2026, 11, 26, 12, 0, 0);

describe("computeSkillHealth", () => {
	it("reports unmeasured when runs30d is 0 even if useCount > 0", () => {
		const [health] = computeSkillHealth(
			[{ name: "alpha", useCount: 12 }],
			{ alpha: { outcomes: [{ at: NOW - 31 * DAY_MS, ok: true }] } },
			NOW,
		);
		expect(health).toEqual({
			name: "alpha",
			status: "unmeasured",
			runs7d: 0,
			runs30d: 0,
			rate7d: null,
			rate30d: null,
		});
	});

	it("reports healthy for steady recent outcomes and ignores future timestamps", () => {
		const [health] = computeSkillHealth(
			[{ name: "steady", useCount: 5 }],
			{
				steady: {
					outcomes: [
						{ at: NOW - 20 * DAY_MS, ok: true },
						{ at: NOW - 10 * DAY_MS, ok: true },
						{ at: NOW - 2 * DAY_MS, ok: true },
						{ at: NOW - 1 * DAY_MS, ok: true },
						{ at: NOW + DAY_MS, ok: false },
					],
				},
			},
			NOW,
		);
		expect(health).toEqual({
			name: "steady",
			status: "healthy",
			runs7d: 2,
			runs30d: 4,
			rate7d: 1,
			rate30d: 1,
		});
	});

	it("reports degrading when 7d rate drops by at least threshold below 30d rate", () => {
		const [health] = computeSkillHealth(
			[{ name: "flaky", useCount: 6 }],
			{
				flaky: {
					outcomes: [
						{ at: NOW - 20 * DAY_MS, ok: true },
						{ at: NOW - 15 * DAY_MS, ok: true },
						{ at: NOW - 10 * DAY_MS, ok: true },
						{ at: NOW - 2 * DAY_MS, ok: true },
						{ at: NOW - 1 * DAY_MS, ok: false },
					],
				},
			},
			NOW,
			0.1,
		);
		expect(health?.status).toBe("degrading");
		expect(health?.runs7d).toBe(2);
		expect(health?.runs30d).toBe(5);
		expect(health?.rate7d).toBe(0.5);
		expect(health?.rate30d).toBe(0.8);
	});

	it("flags degrading at exact 0.1 boundary despite floating-point subtraction (6/10 - 1/2)", () => {
		const outcomes = [
			...Array.from({ length: 5 }, (_, i) => ({ at: NOW - (20 - i) * DAY_MS, ok: true })),
			...Array.from({ length: 3 }, (_, i) => ({ at: NOW - (14 - i) * DAY_MS, ok: false })),
			{ at: NOW - 2 * DAY_MS, ok: true },
			{ at: NOW - 1 * DAY_MS, ok: false },
		];
		const [health] = computeSkillHealth([{ name: "borderline", useCount: 10 }], { borderline: { outcomes } }, NOW);
		expect(health?.status).toBe("degrading");
		expect(health?.rate30d).toBe(0.6);
		expect(health?.rate7d).toBe(0.5);
	});
});

describe("SkillCurator.recordOutcome", () => {
	it("retains only the last 64 outcomes per skill and preserves them across recordUse", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-skill-curator-health-"));
		try {
			const curator = new SkillCurator(dir);
			for (let i = 0; i < 80; i++) {
				curator.recordOutcome("my-skill", i % 2 === 0, NOW - (80 - i) * 1000);
			}
			curator.recordUse("my-skill", NOW);
			const usage = JSON.parse(readFileSync(join(dir, ".usage.json"), "utf-8")) as Record<
				string,
				{ lastUsedMs: number; useCount: number; outcomes?: Array<{ at: number; ok: boolean }> }
			>;
			expect(usage["my-skill"]?.useCount).toBe(1);
			expect(usage["my-skill"]?.lastUsedMs).toBe(NOW);
			expect(usage["my-skill"]?.outcomes).toHaveLength(64);
			expect(usage["my-skill"]?.outcomes?.[0]?.at).toBe(NOW - 64 * 1000);
			expect(usage["my-skill"]?.outcomes?.[63]?.at).toBe(NOW - 1000);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("preserves corrupt .usage.json on mutations and defers archive proposals", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-skill-curator-corrupt-"));
		try {
			const skillDir = join(dir, "stale-skill");
			mkdirSync(skillDir, { recursive: true });
			writeFileSync(join(skillDir, "SKILL.md"), "---\nname: stale-skill\npromoted: true\n---\nStale skill.\n");
			const usageFile = join(dir, ".usage.json");
			for (const bad of ["{corrupt", "[]", '{"stale-skill": null}']) {
				writeFileSync(usageFile, bad);
				const curator = new SkillCurator(dir);
				curator.recordUse("stale-skill", NOW);
				curator.recordOutcome("stale-skill", true, NOW);
				expect(readFileSync(usageFile, "utf-8")).toBe(bad);
				expect(
					curator.proposeCuration(NOW + 365 * DAY_MS, { staleDays: 30, disuseGuard: { sufficient: true } })
						.archive,
				).toEqual([]);
				expect(
					await curator.autoArchiveStale(NOW + 365 * DAY_MS, { staleDays: 30, disuseGuard: { sufficient: true } }),
				).toEqual([]);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("defers auto-archive when .decisions.jsonl contains a malformed or invalid line", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-skill-curator-decisions-"));
		try {
			const skillDir = join(dir, "stale-skill");
			mkdirSync(skillDir, { recursive: true });
			writeFileSync(join(skillDir, "SKILL.md"), "---\nname: stale-skill\npromoted: true\n---\nStale skill.\n");
			const validLine = JSON.stringify({
				date: "2026-12-01",
				name: "other-skill",
				action: "archive",
				decision: "rejected",
			});
			const invalidLine = JSON.stringify({
				date: "2026-12-02",
				name: "stale-skill",
				action: "archive",
				decision: null,
			});
			const curator = new SkillCurator(dir);
			for (const badLine of ["{malformed", invalidLine]) {
				writeFileSync(join(dir, ".decisions.jsonl"), `${validLine}\n${badLine}\n`);
				expect(
					curator.proposeCuration(NOW + 365 * DAY_MS, { staleDays: 30, disuseGuard: { sufficient: true } })
						.archive,
				).toEqual([]);
				expect(
					await curator.autoArchiveStale(NOW + 365 * DAY_MS, { staleDays: 30, disuseGuard: { sufficient: true } }),
				).toEqual([]);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("handles a skill named constructor without prototype collision or NaN", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-skill-curator-proto-"));
		try {
			const curator = new SkillCurator(dir);
			curator.recordUse("constructor", NOW);
			const usage = JSON.parse(readFileSync(join(dir, ".usage.json"), "utf-8")) as Record<
				string,
				{ lastUsedMs: number; useCount: number }
			>;
			expect(Object.hasOwn(usage, "constructor")).toBe(true);
			expect(usage.constructor).toEqual({ lastUsedMs: NOW, useCount: 1 });
			const [health] = computeSkillHealth([{ name: "constructor", useCount: 1 }], {}, NOW);
			expect(health?.status).toBe("unmeasured");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
