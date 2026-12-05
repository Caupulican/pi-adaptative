import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const statPaths: string[] = [];

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		stat: async (...args: Parameters<typeof actual.stat>) => {
			statPaths.push(String(args[0]));
			return actual.stat(...args);
		},
	};
});

import { CombinedAutocompleteProvider } from "../src/autocomplete.ts";

describe("CombinedAutocompleteProvider lazy symlink stat", () => {
	let tempRoot: string | undefined;

	afterEach(async () => {
		statPaths.length = 0;
		if (tempRoot) {
			await rm(tempRoot, { recursive: true, force: true });
			tempRoot = undefined;
		}
	});

	it("stats only symlinks matching the active prefix and caches resolved symlink kinds", async () => {
		tempRoot = await mkdtemp(join(tmpdir(), "pi-tui-symlink-"));
		const targetDir = join(tempRoot, "real-dir");
		const targetFile = join(tempRoot, "real-file.txt");
		const unrelatedTarget = join(tempRoot, "slow-remote-target");
		await mkdir(targetDir);
		await writeFile(targetFile, "hello");
		await writeFile(unrelatedTarget, "remote");

		await symlink(targetDir, join(tempRoot, "match-dir-link"));
		await symlink(targetFile, join(tempRoot, "match-file-link"));
		await symlink(unrelatedTarget, join(tempRoot, "unrelated-slow-link"));

		const provider = new CombinedAutocompleteProvider([], tempRoot);
		const controller = new AbortController();

		const first = await provider.getSuggestions(["./match-"], 0, 8, { signal: controller.signal });
		expect(first?.items).toEqual([
			{ value: "./match-dir-link/", label: "match-dir-link/" },
			{ value: "./match-file-link", label: "match-file-link" },
		]);
		expect(statPaths.some((p) => p.endsWith("unrelated-slow-link"))).toBe(false);
		expect(statPaths.filter((p) => p.endsWith("match-dir-link"))).toHaveLength(1);
		expect(statPaths.filter((p) => p.endsWith("match-file-link"))).toHaveLength(1);

		statPaths.length = 0;
		const second = await provider.getSuggestions(["./match-d"], 0, 9, { signal: controller.signal });
		expect(second?.items).toEqual([{ value: "./match-dir-link/", label: "match-dir-link/" }]);
		expect(statPaths).toEqual([]);
	});
});
