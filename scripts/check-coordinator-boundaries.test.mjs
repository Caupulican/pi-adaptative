import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	checkCoordinatorBoundaries,
	COORDINATOR_MAX_LINES,
} from "./check-coordinator-boundaries.mjs";
import { countLines } from "./lib/ratchet-files.mjs";

test("ratchets count CRLF once and ignore only the trailing line break", () => {
	assert.equal(countLines(""), 1);
	assert.equal(countLines("\n"), 1);
	assert.equal(countLines("a\r\n\r\nb\n"), 3);
	assert.equal(countLines("a\nb\r\nc"), 3);
	assert.equal(countLines("a\rb"), 1);
});

test("goal status scanning requires a readable tree and exempts only its own goals directory", (context) => {
	const root = mkdtempSync(join(tmpdir(), "pi-goal-scan-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const scanRoot = join(root, "src");
	const options = { root, scanRoot, boundaries: [] };
	assert.throws(() => checkCoordinatorBoundaries(options), { code: "ENOENT" });
	const goals = join(scanRoot, "core", "goals");
	mkdirSync(goals, { recursive: true });
	const source = 'declare const goal: GoalState;\r\nif (goal.status === "active") run();\r\n';
	writeFileSync(join(goals, "goal-state.ts"), source);
	writeFileSync(join(scanRoot, "caller.ts"), source);
	const { failures } = checkCoordinatorBoundaries(options);
	assert.equal(failures.length, 1);
	assert.match(failures[0], /caller\.ts:2: inline goal-status/);
});

test("coordinator ceiling is 8000 and boundary enforcement catches line count & forbidden markers", () => {
	assert.equal(COORDINATOR_MAX_LINES, 8_000);

	const root = mkdtempSync(join(tmpdir(), "pi-boundary-test-"));
	try {
		mkdirSync(join(root, "pkg"), { recursive: true });
		const file = join(root, "pkg/coordinator.ts");

		// 1. Fixture with exactly 8,000 lines and required marker -> PASS
		const lines8000 = [
			'// required: from "./agent-session-contracts.ts"',
			...Array.from({ length: 7999 }, (_, i) => `const x${i} = ${i};`),
		].join("\n");
		writeFileSync(file, lines8000, "utf8");

		const boundaries = [
			{
				path: "pkg/coordinator.ts",
				required: ['from "./agent-session-contracts.ts"'],
				forbidden: ["new GoalLoopController("],
			},
		];

		const passResult = checkCoordinatorBoundaries({
			root,
			boundaries,
			maxLines: 8_000,
			skipGoalStatusScan: true,
		});
		assert.equal(passResult.failures.length, 0, `Expected 8000 lines to pass, got: ${passResult.failures.join(", ")}`);

		// 2. Fixture with 8,001 lines -> FAIL
		const lines8001 = lines8000 + "\nconst overflow = 8001;";
		writeFileSync(file, lines8001, "utf8");

		const fail8001Result = checkCoordinatorBoundaries({
			root,
			boundaries,
			maxLines: 8_000,
			skipGoalStatusScan: true,
		});
		assert.equal(fail8001Result.failures.length, 1);
		assert.match(fail8001Result.failures[0], /8001 lines exceeds coordinator ceiling 8000/);

		// 3. Fixture with forbidden marker regardless of line count (e.g. 10 lines) -> FAIL
		const forbiddenLines = [
			'// required: from "./agent-session-contracts.ts"',
			"const x = new GoalLoopController();",
		].join("\n");
		writeFileSync(file, forbiddenLines, "utf8");

		const forbiddenResult = checkCoordinatorBoundaries({
			root,
			boundaries,
			maxLines: 8_000,
			skipGoalStatusScan: true,
		});
		assert.equal(forbiddenResult.failures.length, 1);
		assert.match(forbiddenResult.failures[0], /reclaimed extracted responsibility "new GoalLoopController\("/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
