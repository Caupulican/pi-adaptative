import { expect, it } from "vitest";
import { isActiveLaneStatus, isLaneRecord, isLaneTerminalStatus } from "../src/core/autonomy/lane-tracker.ts";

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
