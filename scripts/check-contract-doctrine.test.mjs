import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("contract gate rejects duplicate registrations and accepts unique registrations", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-contract-gate-"));
	try {
		mkdirSync(join(root, "scripts"));
		const script = join(root, "scripts/check-contract-doctrine.mjs");
		copyFileSync(new URL("./check-contract-doctrine.mjs", import.meta.url), script);
		execFileSync("git", ["init", "--quiet"], { cwd: root });
		writeFileSync(join(root, "contract.test.ts"), "// fixture\n");
		writeFileSync(join(root, "doctrine.md"), "The fixture pins a composition rule.\n");
		execFileSync("git", ["add", "doctrine.md", "contract.test.ts"], { cwd: root });
		for (const registration of ["unique", "duplicate", "across lists"]) {
			const duplicated = registration !== "unique";
			writeFileSync(join(root, "contracts.json"), JSON.stringify({
				doctrine: "doctrine.md",
				contracts: registration === "duplicate" ? ["contract.test.ts", "contract.test.ts"] : ["contract.test.ts"],
				composition: registration === "across lists" ? ["contract.test.ts"] : [],
			}));
			execFileSync("git", ["add", "contracts.json"], { cwd: root });
			const result = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
			assert.equal(result.status, duplicated ? 1 : 0, result.stdout + result.stderr);
			if (duplicated) assert.match(result.stderr, /duplicate.*contract\.test\.ts/su);
		}
		writeFileSync(join(root, "contracts.json"), JSON.stringify({
			doctrine: "doctrine.md", contracts: [], composition: ["contract.test.ts"],
		}));
		execFileSync("git", ["add", "contracts.json"], { cwd: root });
		execFileSync("git", ["rm", "--cached", "doctrine.md"], { cwd: root });
		const held = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
		assert.equal(held.status, 1, held.stdout + held.stderr);
		assert.match(held.stderr, /registration changed without a doctrine change/);
		execFileSync("git", ["add", "doctrine.md"], { cwd: root });
		writeFileSync(join(root, "contracts.json"), "unstaged invalid manifest");
		const admitted = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
		assert.equal(admitted.status, 0, admitted.stdout + admitted.stderr);
		execFileSync("git", ["rm", "--cached", "contract.test.ts"], { cwd: root });
		const missing = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
		assert.equal(missing.status, 1, missing.stdout + missing.stderr);
		assert.match(missing.stderr, /do not exist.*contract\.test\.ts/su);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
