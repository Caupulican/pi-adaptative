import assert from "node:assert/strict";
import { test } from "node:test";
import { journeyTimings } from "./lib/journey-timings.mjs";

function file(name, duration, state = "passed") {
	return {
		relativeModuleId: name,
		state: () => state,
		diagnostic: () => ({ duration, collectDuration: 1250 }),
	};
}

test("journey timings rank the five longest files and keep overlapping work separate from wall time", () => {
	const files = [1, 3, 6, 2, 4, 5].map((n) => file(`test\\journey-${n}.test.ts`, n * 1000));
	const summary = journeyTimings("coding-agent", files, 6, 8500);
	assert.match(summary, /6 files in 8\.50s of Vitest wall time/);
	assert.match(summary, /journey-6\.test\.ts` \| 6\.00s \| 1\.25s/);
	assert.deepEqual([...summary.matchAll(/journey-(\d)/g)].map((match) => match[1]), ["6", "5", "4", "3", "2"]);
});

test("journey timings omit incomplete, skipped, failed, unsafe and malformed samples", () => {
	const valid = file("test/one.test.ts", 100);
	assert.equal(journeyTimings("ai", [valid], 2, 100), undefined);
	assert.equal(journeyTimings("ai", [valid, valid], 2, 100), undefined);
	for (const entry of [
		file("test/two.test.ts", 0, "skipped"),
		file("test/two.test.ts", 0, "failed"),
		file("test/two.test.ts", NaN),
		file("test/two.test.ts", -1),
		file("test/two.test.ts\n| input |", 4000),
	]) {
		assert.equal(journeyTimings("ai", [valid, entry], 2, 100), undefined);
	}
});
