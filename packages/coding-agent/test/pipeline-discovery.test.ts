import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { assertProjectPipelineDirectory, loadPipelineDefinition } from "../src/core/pipelines/discover.ts";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-pipeline-"));
	mkdirSync(join(root, "01_flat"));
	writeFileSync(join(root, "01_flat", "CONTEXT.md"), "# Flat");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("uses nested stage names even when their contracts are invalid, and selects the first readable entry", () => {
	const nested = join(root, "stages", "02_review");
	mkdirSync(nested, { recursive: true });
	const contract = join(nested, "CONTEXT.md");
	const oversized = "x".repeat(64 * 1024 + 1);
	writeFileSync(contract, oversized);
	expect(loadPipelineDefinition(root)).toBeUndefined();
	writeFileSync(contract, "# Review\n## Inputs\n- 3: refs.md\n- 4 : draft.md");
	const primary = join(root, "AGENTS.md");
	const secondary = join(root, "CLAUDE.md");
	writeFileSync(primary, oversized);
	writeFileSync(secondary, "");
	expect(loadPipelineDefinition(root)).toMatchObject({
		entryFile: secondary,
		routingPath: secondary,
		stages: [
			{
				id: "02_review",
				ordinal: 2,
				slug: "review",
				contract: {
					inputs: [
						{ kind: "reference", path: "refs.md" },
						{ kind: "working", path: "draft.md" },
					],
				},
			},
		],
	});
	writeFileSync(primary, "x".repeat(64 * 1024));
	expect(loadPipelineDefinition(root)?.entryFile).toBe(primary);
});

it.skipIf(process.platform === "win32")(
	"rejects linked entries even inside the root and refuses linked project storage",
	() => {
		const entry = join(root, "CLAUDE.md");
		writeFileSync(entry, "agent");
		symlinkSync(entry, join(root, "AGENTS.md"));
		expect(loadPipelineDefinition(root)?.entryFile).toBe(entry);
		symlinkSync(root, join(root, ".pi"));
		expect(() => assertProjectPipelineDirectory(root, "pipelines")).toThrow("not a real directory");
	},
);
