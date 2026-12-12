import { mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	createPipelineRunRoot,
	findActivePipelineRun,
	isProjectPipelineRun,
	RUN_MANIFEST_NAME,
	readPipelineRun,
	resolveProjectPipelineRun,
	writePipelineRun,
} from "../src/core/pipelines/run-state.ts";
import type { PipelineRun } from "../src/core/pipelines/types.ts";

it("keeps pipeline reads bounded and rejects redirected run roots on reads and writes", () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-run-state-"));
	try {
		const runRoot = createPipelineRunRoot(cwd, "run-1");
		const run: PipelineRun = {
			version: 1,
			revision: 1,
			runId: "run-1",
			pipelineName: "fixture",
			definitionPath: cwd,
			runRoot,
			currentStageId: "01_build",
			status: "active",
			createdAt: "2026-01-01T00:00:00Z",
			updatedAt: "2026-01-01T00:00:00Z",
		};
		writePipelineRun(run);
		expect(() => writePipelineRun({ ...run, goalId: "世".repeat(24 * 1024) })).toThrow("exceeds its byte limit");
		expect(resolveProjectPipelineRun(cwd, { ...run, revision: 0 })).toEqual(run);
		expect(resolveProjectPipelineRun(cwd, { ...run, runRoot: cwd })).toBeUndefined();

		writeFileSync(join(runRoot, RUN_MANIFEST_NAME), JSON.stringify(run) + " ".repeat(64 * 1024));
		expect(readPipelineRun(runRoot)).toBeUndefined();
		expect(() => findActivePipelineRun(cwd)).toThrow("invalid managed entry");

		writePipelineRun(run);
		const redirected = join(cwd, "redirected");
		renameSync(runRoot, redirected);
		symlinkSync(redirected, runRoot, "junction");
		expect(isProjectPipelineRun(cwd, run)).toBe(false);
		expect(resolveProjectPipelineRun(cwd, run)).toBeUndefined();
		expect(() => writePipelineRun(run)).toThrow("not a real directory");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
