import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { SessionFleetScheduler } from "../src/core/fleet/fleet-scheduler.ts";
import { FleetSharedState } from "../src/core/fleet/fleet-shared-state.ts";
import type { RoomSnapshot } from "../src/core/fleet/fleet-types.ts";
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

it("wakes ready-window subscribers when queued room reopens while execution room stays zero", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-fleet-window-"));
	const settings = resolveFleetSettings({ fleet: { ceiling: { running: 1 } } });
	const fleet = new SessionFleetScheduler({
		...ownerSessionStorageRoots(dir),
		sessionId: "window",
		timers: SYSTEM_TIMER_PORT,
		settings: () => settings,
		readMachine: () => ({ availableMemory: 8e9, totalMemory: 10e9, rss: 1e8, usedHeap: 1e8, heapLimit: undefined }),
	});
	try {
		const queue = fleet.createQueue<undefined>();
		const put = (index: number) =>
			queue.push({
				id: `waiting-${index}`,
				payload: undefined,
				objectiveId: "goal",
				subtreeId: "root",
				priority: 1,
				weight: "read",
			});
		for (let index = 0; index < fleet.readyWindow() - 1; index++) put(index);
		fleet.stop();
		const query = { objectiveId: "goal", weight: "read" as const };
		expect(fleet.room(query)).toMatchObject({ runnableNow: 0, readyWindowFree: 0 });
		const changed = vi.fn<(snapshot: RoomSnapshot) => void>();
		const unsubscribe = fleet.subscribeRoom(query, changed);
		queue.delete("waiting-0");
		queue.delete("waiting-1");
		await Promise.resolve();
		expect(changed).toHaveBeenCalledTimes(1);
		expect(changed.mock.calls[0]?.[0]).toMatchObject({ runnableNow: 0, readyWindowFree: 2 });
		queue.delete("waiting-2");
		await Promise.resolve();
		expect(changed).toHaveBeenCalledTimes(1);
		put(0);
		put(1);
		put(2);
		await Promise.resolve();
		expect(changed).toHaveBeenCalledTimes(2);
		expect(changed.mock.calls[1]?.[0]).toMatchObject({ runnableNow: 0, readyWindowFree: 0 });
		queue.delete("waiting-0");
		put(0);
		await Promise.resolve();
		expect(changed).toHaveBeenCalledTimes(2);
		unsubscribe();
		queue.delete("waiting-0");
		await Promise.resolve();
		expect(changed).toHaveBeenCalledTimes(2);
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
