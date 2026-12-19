import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { evaluateFileSizeRatchet } from "./check-file-size.mjs";

function makeFixture(files) {
	const dir = mkdtempSync(join(tmpdir(), "pi-file-size-ratchet-"));
	for (const [rel, lines] of Object.entries(files)) {
		const full = join(dir, rel);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, `${"export const x = 1;\n".repeat(lines)}`);
	}
	return dir;
}

test("evaluateFileSizeRatchet enforces aggregate totalLimit, ignores generated files, and shrinks downward only", () => {
	const dir = makeFixture({
		"packages/a/src/one.ts": 10,
		"packages/a/src/two.ts": 15,
		"packages/a/src/big.generated.ts": 500,
	});
	try {
		// Growth above totalLimit fails.
		const grown = evaluateFileSizeRatchet(dir, { limit: 1200, totalLimit: 24, files: {} });
		assert.equal(grown.totalLines, 25);
		assert.equal(grown.failures.length, 1);
		assert.match(grown.failures[0], /aggregate packages\/\*\/src LOC grew from 24 to 25/);
		// --update never raises totalLimit.
		assert.equal(grown.nextRatchet.totalLimit, 24);

		// Shrink passes and lowers totalLimit on --update.
		const shrunk = evaluateFileSizeRatchet(dir, { limit: 1200, totalLimit: 30, files: {} });
		assert.equal(shrunk.failures.length, 0);
		assert.equal(shrunk.totalShrank, true);
		assert.equal(shrunk.nextRatchet.totalLimit, 25);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
