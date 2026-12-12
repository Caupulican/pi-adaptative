/**
 * Four Vitest entry files run composed journeys in separate forks. This file (harness-interactions.test.ts)
 * runs journey 1 with System One on, and harness-interactions-standalone-off.test.ts runs it with System One off.
 * harness-interactions-orchestration.test.ts and harness-interactions-plans-fleet.test.ts run the other journeys.
 * Each fork has its own lockfileFs.current and V8 heap. Phases under ./fixtures/harness/journeys/ run together
 * in their journey's world.
 */

import "./fixtures/harness/builtin-install.ts";
import { describe, expect, it } from "vitest";
import { canonicalPathScopeIdentity } from "../src/core/autonomy/path-scope.ts";
import { workerMachinePathRoots } from "../src/core/delegation/worker-machine-scope.ts";
import { JOURNEY_1_MODE_BUDGET_MS, runJourney1 } from "./fixtures/harness/journeys/journey-1.ts";
import { VirtualFileSystem } from "./fixtures/harness/virtual-io.ts";

it.skipIf(process.platform !== "win32")(
	"resolves the reservation drive spelling in the seeded virtual namespace",
	() => {
		const io = new VirtualFileSystem("D:\\harness\\project");
		io.seed("C:\\tools\\runtime.exe", "virtual runtime");
		const drives = workerMachinePathRoots(io.cwd, "win32", (root) => io.existsSync(root));
		expect(drives).toEqual(["C:\\", "D:\\"]);
		for (const drive of drives) expect(io.realpathSync(canonicalPathScopeIdentity(drive))).toBe(drive);
		expect(io.readFileSync("c:\\tools\\runtime.exe", "utf8")).toBe("virtual runtime");
		expect(io.existsSync("c:\\tools\\absent.exe")).toBe(false);
		const scope = canonicalPathScopeIdentity(io.cwd);
		expect(io.realpathSync(scope)).toBe(io.cwd);
		io.seed("marker", "held");
		io.symlinkSync(`${scope}\\marker`, "linked");
		expect(io.readFileSync("linked", "utf8")).toBe("held");
		expect(io.existsSync(`${scope}\\absent`)).toBe(false);
		expect(() => io.realpathSync("e:\\")).toThrow(/ENOENT/);
	},
);

describe("Adaptive harness composed journeys", () => {
	it(
		"standalone root conversation: greeting, task with tools and memory, compaction, queued input, continuation",
		async () => {
			await runJourney1([true], JOURNEY_1_MODE_BUDGET_MS);
		},
		JOURNEY_1_MODE_BUDGET_MS + 15_000,
	);
});
