import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { publishHostFile, publishHostTree } from "../src/utils/host-tree-publication.ts";
import { recordHostPathTransitionBatch } from "../src/utils/host-write-transition.ts";

vi.mock("node:fs", async (load) => {
	const actual = await load<typeof import("node:fs")>();
	return { ...actual, unlinkSync: vi.fn(actual.unlinkSync) };
});
vi.mock("../src/utils/host-write-transition.ts", async (load) => ({
	...(await load<typeof import("../src/utils/host-write-transition.ts")>()),
	recordHostPathTransitionBatch: vi.fn(() => false),
}));

it.each([
	["tree", false],
	["tree", true],
	["file", false],
	["file", true],
] as const)("rolls back only the staged %s hard link after unlink, concurrent replacement = %s", (kind, replace) => {
	const root = fs.mkdtempSync(join(tmpdir(), "pi-tree-"));
	const stage = join(root, "stage");
	const source = join(stage, "package");
	const target = join(root, "bin", "tool");
	const destination = join(target, "entry");
	const competing = join(root, "competing");
	const unlink = vi.mocked(fs.unlinkSync).getMockImplementation()!;
	const journal = join(root, "journal");
	const prefix = kind === "file" ? "host-file-previous-" : "fff-publish-backup-";
	try {
		fs.mkdirSync(source, { recursive: true });
		fs.mkdirSync(target, { recursive: true });
		fs.writeFileSync(join(source, "entry"), "new");
		fs.writeFileSync(destination, "old");
		// Same bytes, distinct inode allocated before the original link disappears.
		fs.writeFileSync(competing, "new");
		const competingInode = fs.statSync(competing, { bigint: true }).ino;
		vi.mocked(recordHostPathTransitionBatch).mockClear();
		vi.mocked(fs.unlinkSync).mockImplementation((path) => {
			unlink(path);
			if (replace && typeof path === "string" && path.startsWith(stage) && path.endsWith("entry")) {
				unlink(destination);
				fs.renameSync(competing, destination);
			}
		});
		const result =
			kind === "file"
				? publishHostFile(join(source, "entry"), destination, stage, journal, { replaceExisting: true })
				: publishHostTree(source, target, journal, stage);
		expect(result.status).toBe("failed");
		expect(recordHostPathTransitionBatch).toHaveBeenCalledTimes(replace ? 0 : 1);
		const retained = fs.readdirSync(stage).find((name) => name.startsWith(prefix));
		if (replace) {
			expect(fs.statSync(destination, { bigint: true }).ino).toBe(competingInode);
			expect(fs.readFileSync(join(stage, retained!, kind === "file" ? "entry.previous" : "entry"), "utf8")).toBe(
				"old",
			);
		} else {
			expect(retained).toBeUndefined();
			expect(fs.readFileSync(destination, "utf8")).toBe("old");
		}
	} finally {
		vi.mocked(fs.unlinkSync).mockReset();
		fs.rmSync(root, { recursive: true, force: true });
	}
});
