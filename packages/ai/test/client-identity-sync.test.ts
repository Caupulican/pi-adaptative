import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.each(["agy", "grok", "claude"])("loads the %s sync command before any installation lookup", (name) => {
	const path = fileURLToPath(new URL(`../scripts/sync-${name}-identity.mjs`, import.meta.url));
	const result = spawnSync(process.execPath, [path, "unused", "unused", "extra"], {
		encoding: "utf8",
		timeout: 10_000,
	});
	expect(result.status).toBe(1);
	expect(result.stderr).toContain(`Usage: node scripts/sync-${name}-identity.mjs`);
});
