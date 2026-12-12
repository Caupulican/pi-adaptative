import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { SessionFleetScheduler } from "../src/core/fleet/fleet-scheduler.ts";
import { FleetSharedState } from "../src/core/fleet/fleet-shared-state.ts";
import { resolveFleetSettings } from "../src/core/settings/fleet-capacity-settings.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SYSTEM_TIMER_PORT } from "../src/kernel/timer-port.ts";

it("prices each estimate and updates both budgets on reservation and release in the same pass", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-fleet-budget-"));
	const settings = resolveFleetSettings({ fleet: { budgets: { meteredUsdPerDay: 0.31, meteredUsdPerGoal: 0.25 } } });
	const fleet = new SessionFleetScheduler({
		...ownerSessionStorageRoots(dir),
		sessionId: "budget",
		timers: { ...SYSTEM_TIMER_PORT, now: () => new Date(2026, 11, 31, 23, 45).getTime() },
		settings: () => settings,
		isMetered: () => true,
		readMachine: () => ({ availableMemory: 8e9, totalMemory: 10e9, rss: 1e8, usedHeap: 1e8, heapLimit: undefined }),
	});
	try {
		const base = getModel("openai", "gpt-4o");
		if (!base) throw new Error("Missing fleet model fixture");
		const model = { ...base, cost: { ...base.cost, input: 1, output: 0 } };
		const request = { model, writes: false, objectiveId: "goal", estimatedTokens: 100_000 };
		expect(fleet.localRoom(request)).toEqual({ ok: true, room: 2 });
		expect(fleet.localRoom({ ...request, estimatedTokens: 300_000 })).toMatchObject({
			ok: false,
			term: { waitKey: "budget:goal:goal" },
		});
		expect(fleet.localRoom({ model, writes: false, estimatedTokens: 400_000 })).toMatchObject({
			ok: false,
			term: { waitKey: "budget:day", retryAt: new Date(2027, 0, 1).getTime() },
		});
		expect(fleet.localBatchStarts([request, request, request])).toBe(2);
		fleet.noteAdmitted("lane", "attempt", model, "goal");
		expect(fleet.localRoom(request)).toMatchObject({ ok: false, term: { waitKey: "budget:goal:goal" } });
		expect(fleet.localRoom({ ...request, objectiveId: "other" })).toEqual({ ok: true, room: 1 });
		fleet.noteReleased("attempt");
		expect(fleet.localRoom(request)).toEqual({ ok: true, room: 2 });
	} finally {
		fleet.dispose();
		await Promise.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("merges the owner's full pending state once and acknowledges only the written snapshot", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-fleet-merge-"));
	const path = join(dir, "state.json");
	try {
		const file = new FleetSharedState<number[]>(path, "fixture", () => undefined);
		const pending: number[] = [];
		const merge = vi.fn(() => [...pending]);
		const committed = vi.fn();
		for (const item of [1, 2, 3]) {
			pending.push(item);
			file.schedule(merge, committed);
		}
		await Promise.resolve();
		expect(merge).toHaveBeenCalledTimes(1);
		expect(committed).toHaveBeenCalledTimes(1);
		expect(committed).toHaveBeenCalledWith([1, 2, 3]);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual([1, 2, 3]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
