/** Every retained workspace Vitest suite is exercised by CI or explicitly local. */
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { regressionPlan } from "./lib/regression-plan.mjs";

const root = new URL("../", import.meta.url);
const read = (file) => JSON.parse(readFileSync(new URL(file, root), "utf8"));

test("workspace Vitest inventory rejects unregistered, missing, overlapping or duplicate local suites", () => {
	const { scripts } = read("package.json");
	const { composition } = read("contracts.json");
	const ci = ["--ci", "--ci-performance"].flatMap((mode) => regressionPlan(scripts, composition, mode).files);
	const { files: local } = read("scripts/test-fixtures/local-only-vitest.json");
	assert.ok(Array.isArray(local), "local suites must be an explicit file list");
	assert.equal(new Set(ci).size, ci.length, "CI modes overlap");
	assert.equal(new Set(local).size, local.length, "duplicate local suites");
	const registered = new Set(ci);
	assert.deepEqual(
		local.filter((file) => registered.has(file)),
		[],
		"local suites also registered in CI",
	);
	const discovered = ["ai", "coding-agent", "tui"].flatMap((workspace) => {
		const directory = new URL(`packages/${workspace}/`, root);
		return globSync("test/**/*", { cwd: fileURLToPath(directory) })
			.filter((file) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file))
			.map((file) => `packages/${workspace}/${file.replaceAll("\\", "/")}`);
	});
	assert.deepEqual([...ci, ...local].sort(), discovered.sort(), "unknown, missing or unregistered Vitest suites");
});
