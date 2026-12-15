import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readDaemonLeaseStatus } from "../src/core/delegation/bot-team-routine-helpers.ts";
import type { RoutineDefinitionView } from "../src/core/routines/routine-contract.ts";

it("counts only away-capable routines when session clocks are present", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-session-clock-daemon-"));
	try {
		const interval: RoutineDefinitionView = {
			routineId: "interval",
			incarnationId: "0123456789abcdef",
			revision: 1,
			target: { kind: "session", parentSessionId: "parent" },
			prompt: "Check progress",
			schedule: { kind: "interval", intervalMs: 1_800_000, anchorAt: 0, wakeSession: true },
			cursor: { kind: "interval", nextIndex: 1 },
			nextRunAt: 1_800_000,
			receiptOrigin: { sessionId: "parent", leafId: "owner" },
			enabled: true,
			createdAt: "1970-01-01T00:00:00.000Z",
			updatedAt: "1970-01-01T00:00:00.000Z",
		};
		const calendar: RoutineDefinitionView = {
			...interval,
			routineId: "calendar",
			schedule: {
				kind: "calendar",
				dailyWindow: { start: "08:00", end: "18:00", everyMinutes: 30 },
				timeZone: "UTC",
				anchorAt: 0,
				wakeSession: true,
			},
			cursor: { kind: "calendar", nextAt: 28_800_000 },
			nextRunAt: 28_800_000,
		};
		const worker: RoutineDefinitionView = {
			...interval,
			routineId: "worker",
			target: { kind: "bot", agentId: "bot" },
			schedule: { kind: "interval", intervalMs: 1_800_000, anchorAt: 0 },
			receiptOrigin: undefined,
		};
		const status = (routines: RoutineDefinitionView[]) =>
			readDaemonLeaseStatus(join(dir, "store.json"), routines, [], 2_000_000);
		expect(status([interval, calendar])).toMatchObject({ activeRoutines: 0, dueRoutines: 0 });
		expect(status([interval, calendar, worker])).toMatchObject({ activeRoutines: 1, dueRoutines: 1 });
		expect(status([{ ...worker, enabled: false }])).toMatchObject({ activeRoutines: 0, dueRoutines: 0 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
