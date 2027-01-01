import { expect, it } from "vitest";
import { isActiveLaneStatus, isLaneRecord, isLaneTerminalStatus } from "../src/core/autonomy/lane-tracker.ts";

it("accepts exact waiting phases only on open worker executions and reads legacy records", () => {
	const record = { laneId: "worker-1", type: "worker", status: "running" };
	expect(isLaneRecord(record)).toBe(true);
	for (const workerWait of ["leased", "suspended", "resuming", "verification"]) {
		expect(isLaneRecord({ ...record, workerWait })).toBe(true);
		expect(isLaneRecord({ ...record, workerWait, type: "managed-worker" })).toBe(true);
		expect(isLaneRecord({ ...record, workerWait, type: "research" })).toBe(false);
		expect(isLaneRecord({ ...record, workerWait, status: "queued" })).toBe(false);
		expect(isLaneRecord({ ...record, workerWait, status: "succeeded" })).toBe(false);
	}
	for (const workerWait of ["running", "future", null, ["leased"]]) {
		expect(isLaneRecord({ ...record, workerWait })).toBe(false);
	}
});

it("admits only active and terminal lane statuses, excluding attempt-only and malformed values", () => {
	const active = ["queued", "running"];
	const terminal = ["succeeded", "partial", "blocked", "failed", "canceled", "timeout", "budget_exhausted"];
	for (const status of [...active, ...terminal, "leased", "suspended", "RUNNING", "", null, undefined, ["queued"]]) {
		const live = typeof status === "string" && active.includes(status);
		const ended = typeof status === "string" && terminal.includes(status);
		expect(isActiveLaneStatus(status)).toBe(live);
		expect(isLaneTerminalStatus(status)).toBe(ended);
		expect(isLaneRecord({ laneId: "worker-1", type: "worker", status })).toBe(live || ended);
	}
});
