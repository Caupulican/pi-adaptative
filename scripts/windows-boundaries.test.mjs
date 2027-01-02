import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { regressionPlan } from "./lib/regression-plan.mjs";
import { parseSource } from "./lib/source-parser.mjs";

// Only accept selectors known to skip Windows outside the Windows selection.
// New or indirect conditions need review instead of guessing their value.
function checkSelectors(file, source) {
	if (!/\b(?:runIf|skipIf)\b/.test(source)) return;
	function visit(node) {
		const call = node.type === "CallExpression" && node.callee;
		if (call?.type === "MemberExpression" && ["runIf", "skipIf"].includes(call.property.name)) {
			const condition = node.arguments[0];
			const skipWindows = call.property.name === "skipIf" && condition?.type === "BinaryExpression" &&
				condition.left.type === "MemberExpression" && condition.left.object.name === "process" &&
				condition.left.property.name === "platform" &&
				((condition.operator === "===" && condition.right.value === "win32") ||
				 (condition.operator === "!==" && condition.right.value === "linux"));
			assert.ok(skipWindows, `${file}:${node.loc.start.line} needs Windows coverage or a reviewed selector`);
		}
		for (const child of Object.values(node)) {
			if (Array.isArray(child)) child.filter(item => item?.type).forEach(visit);
			else if (child?.type) visit(child);
		}
	}
	visit(parseSource(file, source).program);
}

test("Windows pushes include every composed journey and cannot silently omit native selectors", () => {
	const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
	const { scripts } = JSON.parse(read("package.json"));
	const { composition } = JSON.parse(read("contracts.json"));
	const windows = new Set(regressionPlan(scripts, composition, "--ci-windows").files);
	for (const file of regressionPlan(scripts, composition, "--ci").files) {
		if (windows.has(file)) continue;
		assert.doesNotMatch(file, /\/harness-(?:interactions.*|calibration-and-multirepo-regressions)\.test\.ts$/);
		checkSelectors(file, read(file));
	}
});

test("a Windows-only case is caught even when the condition uses an alias", () => {
	for (const selector of ['runIf(process.platform === "win32")', 'skipIf(process.platform !== "win32")', 'runIf(isWindows)'])
		assert.throws(() => checkSelectors("test.ts", `it.${selector}("native", fn)`), /needs Windows coverage/);
});
