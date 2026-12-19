import { lstatSync, mkdirSync, opendirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { canonicalPathScopeIdentity, isPathWithinScope, safeRealpathSync } from "../../kernel/path-scope.ts";
import { assertPortablePathSegment } from "../../utils/work-directory.ts";
import { isRealDirectory } from "../context/context-store-retention.ts";
import { ignoreMissing, withFileLockSync, writeFileAtomicSync } from "../util/atomic-file.ts";
import { readBoundedDirectoryNamesSync, readBoundedTextFileSync } from "../util/bounded-file.ts";
import { assertProjectPipelineDirectory } from "./discover.ts";
import {
	isPipelineRun,
	isPipelineRunActive,
	type PipelineDefinition,
	type PipelineRun,
	type PipelineStage,
	type StageDiskStatus,
	type StageScan,
} from "./types.ts";

export const RUN_MANIFEST_NAME = "run.json";
const MAX_STAGE_OUTPUT_SCAN_DEPTH = 16;
const MAX_STAGE_OUTPUT_SCAN_ENTRIES = 1000;
const MAX_PIPELINE_RUN_MANIFEST_BYTES = 64 * 1024;
const MAX_PIPELINE_RUN_SCAN_ENTRIES = 1_024;
const PIPELINE_LIFECYCLE_LOCK_NAME = ".lifecycle";

interface StageOutputScanBudget {
	visitedEntries: number;
}

function collectOutputFiles(
	realBaseDir: string,
	currentDir: string,
	relativePrefix = "",
	depth = 0,
	collected: string[] = [],
	budget: StageOutputScanBudget = { visitedEntries: 0 },
): string[] {
	if (depth > MAX_STAGE_OUTPUT_SCAN_DEPTH || budget.visitedEntries >= MAX_STAGE_OUTPUT_SCAN_ENTRIES) {
		return collected;
	}
	let directory: ReturnType<typeof opendirSync>;
	try {
		directory = opendirSync(currentDir);
	} catch {
		return collected;
	}
	try {
		while (budget.visitedEntries < MAX_STAGE_OUTPUT_SCAN_ENTRIES) {
			const dirent = directory.readSync();
			if (!dirent) break;
			budget.visitedEntries++;
			const entry = dirent.name;
			if (entry.startsWith(".")) continue;
			const fullPath = join(currentDir, entry);
			const relPath = relativePrefix ? `${relativePrefix}/${entry}` : entry;
			try {
				const real = safeRealpathSync(fullPath);
				if (!isPathWithinScope(real, realBaseDir)) continue;
				const lstat = lstatSync(fullPath);
				if (lstat.isSymbolicLink()) {
					const realStat = statSync(real);
					if (realStat.isFile()) collected.push(relPath);
				} else if (lstat.isFile()) {
					collected.push(relPath);
				} else if (lstat.isDirectory()) {
					collectOutputFiles(realBaseDir, fullPath, relPath, depth + 1, collected, budget);
				}
			} catch {
				// Ignore unreadable entries
			}
		}
	} catch {
		return collected;
	} finally {
		try {
			directory.closeSync();
		} catch {
			// The scan result remains valid if the OS already closed the directory handle.
		}
	}
	return collected;
}

export function scanStageOutput(outputDir: string): { status: StageDiskStatus; outputFiles: string[] } {
	try {
		if (!isRealDirectory(outputDir)) return { status: "empty", outputFiles: [] };
		const outputFiles = collectOutputFiles(safeRealpathSync(outputDir), outputDir).sort();
		return { status: outputFiles.length > 0 ? "complete" : "empty", outputFiles };
	} catch {
		return { status: "empty", outputFiles: [] };
	}
}

export function stageOutputDir(runRoot: string, stage: PipelineStage): string {
	return join(runRoot, stage.folderName, "output");
}

export function scanPipelineRun(definition: PipelineDefinition, run: PipelineRun): readonly StageScan[] {
	return definition.stages.map((stage) => {
		const scanned = scanStageOutput(stageOutputDir(run.runRoot, stage));
		return { stageId: stage.id, status: scanned.status, outputFiles: scanned.outputFiles };
	});
}

function checkedRunManifestPath(runRoot: string): string {
	const rootStats = lstatSync(runRoot);
	if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
		throw new Error(`Pipeline run root is not a real directory: ${runRoot}`);
	}
	return join(runRoot, RUN_MANIFEST_NAME);
}

export function readPipelineRun(runRoot: string): PipelineRun | undefined {
	try {
		const run: unknown = JSON.parse(
			readBoundedTextFileSync(
				checkedRunManifestPath(runRoot),
				MAX_PIPELINE_RUN_MANIFEST_BYTES,
				"Pipeline run manifest",
			),
		);
		if (
			!isPipelineRun(run) ||
			canonicalPathScopeIdentity(run.runRoot) !== canonicalPathScopeIdentity(runRoot) ||
			basename(runRoot) !== run.runId
		) {
			return undefined;
		}
		return run;
	} catch {
		return undefined;
	}
}

export function writePipelineRun(run: PipelineRun, initialStages?: readonly PipelineStage[]): void {
	if (!isPipelineRun(run)) throw new Error("Pipeline run state is invalid and was not persisted.");
	if (basename(run.runRoot) !== run.runId) {
		throw new Error("Pipeline run root must end with its exact run id.");
	}
	const manifest = `${JSON.stringify(run, null, 2)}\n`;
	if (Buffer.byteLength(manifest) > MAX_PIPELINE_RUN_MANIFEST_BYTES) {
		throw new Error("Pipeline run manifest exceeds its byte limit.");
	}
	mkdirSync(run.runRoot, { recursive: true });
	if (initialStages) {
		// Check before creating outputs and again before committing their manifest.
		checkedRunManifestPath(run.runRoot);
		for (const stage of initialStages) mkdirSync(stageOutputDir(run.runRoot, stage), { recursive: true });
	}
	writeFileAtomicSync(checkedRunManifestPath(run.runRoot), manifest);
}

export function createPipelineRunRoot(cwd: string, runId: string): string {
	assertPortablePathSegment("Pipeline run id", runId);
	return join(assertProjectPipelineDirectory(cwd, "pipeline-runs"), runId);
}

/** Serialize project-wide pipeline admission and transitions across sessions and OS processes. */
export function withPipelineLifecycleLock<T>(cwd: string, mutate: () => T): T {
	const runsRoot = assertProjectPipelineDirectory(cwd, "pipeline-runs");
	return withFileLockSync(join(runsRoot, PIPELINE_LIFECYCLE_LOCK_NAME), () => {
		const verifiedRoot = assertProjectPipelineDirectory(cwd, "pipeline-runs");
		if (canonicalPathScopeIdentity(verifiedRoot) !== canonicalPathScopeIdentity(runsRoot)) {
			throw new Error("Project pipeline-runs directory changed during lifecycle lock acquisition.");
		}
		return mutate();
	});
}

function expectedProjectRunRoot(cwd: string, run: PipelineRun): string | undefined {
	try {
		const expectedRoot = createPipelineRunRoot(cwd, run.runId);
		return canonicalPathScopeIdentity(run.runRoot) === canonicalPathScopeIdentity(expectedRoot)
			? expectedRoot
			: undefined;
	} catch {
		return undefined;
	}
}

/** A restored run may operate only on its exact project-owned run directory. */
export function isProjectPipelineRun(cwd: string, run: PipelineRun): boolean {
	const root = expectedProjectRunRoot(cwd, run);
	return root !== undefined && isRealDirectory(root);
}

/** Resolve the exact validated durable manifest for a project-owned session snapshot. */
export function resolveProjectPipelineRun(cwd: string, run: PipelineRun): PipelineRun | undefined {
	const root = expectedProjectRunRoot(cwd, run);
	return root === undefined ? undefined : readPipelineRun(root);
}

/** Resolve the durable project-wide current run, using a session snapshot only as an identity hint. */
export function resolveCurrentProjectPipelineRun(cwd: string, snapshot?: PipelineRun): PipelineRun | undefined {
	return findActivePipelineRun(cwd) ?? (snapshot && resolveProjectPipelineRun(cwd, snapshot));
}

export function resolveActiveProjectPipelineRun(cwd: string, snapshot?: PipelineRun): PipelineRun | undefined {
	const run = resolveCurrentProjectPipelineRun(cwd, snapshot);
	return run && isPipelineRunActive(run) ? run : undefined;
}

export function instantiatePipelineRun(args: {
	definition: PipelineDefinition;
	runId: string;
	runRoot: string;
	goalId?: string;
	now: string;
}): PipelineRun {
	const first = args.definition.stages[0];
	if (!first) throw new Error("Pipeline definition has no stages.");
	const run: PipelineRun = {
		version: 1,
		revision: 1,
		runId: args.runId,
		pipelineName: args.definition.name,
		definitionPath: args.definition.rootDir,
		runRoot: args.runRoot,
		currentStageId: first.id,
		status: "active",
		goalId: args.goalId,
		createdAt: args.now,
		updatedAt: args.now,
	};
	writePipelineRun(run, args.definition.stages);
	return run;
}

export function persistPipelineRun(run: PipelineRun, now: string): PipelineRun {
	const next = { ...run, revision: run.revision + 1, updatedAt: now };
	writePipelineRun(next);
	return next;
}

export function findActivePipelineRun(cwd: string): PipelineRun | undefined {
	let root: string;
	let names: string[];
	try {
		root = assertProjectPipelineDirectory(cwd, "pipeline-runs");
		names = readBoundedDirectoryNamesSync(root, MAX_PIPELINE_RUN_SCAN_ENTRIES, "Pipeline run directory");
	} catch (error) {
		return ignoreMissing(error);
	}
	let active: PipelineRun | undefined;
	for (const name of names) {
		if (name.startsWith(".")) continue;
		const run = readPipelineRun(join(root, name));
		if (!run) {
			throw new Error(`Pipeline run directory contains an invalid managed entry: ${name}`);
		}
		if (!isPipelineRunActive(run)) continue;
		if (active) {
			throw new Error(`Pipeline run directory contains multiple active runs: ${active.runId}, ${run.runId}`);
		}
		active = run;
	}
	return active;
}

export function loadPipelineRunById(cwd: string, runId: string): PipelineRun | undefined {
	const trimmed = runId.trim();
	if (!trimmed) return undefined;
	let runRoot: string;
	try {
		runRoot = createPipelineRunRoot(cwd, trimmed);
	} catch {
		return undefined;
	}
	return readPipelineRun(runRoot);
}
