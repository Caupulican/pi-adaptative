import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
});
