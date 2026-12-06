#!/usr/bin/env node
/**
 * Isolated skill-eval schedule planner and bounded runner.
 *
 * Usage:
 *   node eval-runner.mjs <eval-dir> [--set tasks|heldout] [--arms a,b] [--reps 2] [--runner pi|command] [--timeout-ms 120000] [--dry-run] [--json]
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	assertNoCaseCollisions,
	assertSetLockOwned,
	atomicWriteFile,
	cellSidecarMatches,
	clearStaleSetLocks,
	computeRubricDigest,
	computeRunnerDigest,
	hashDirectory,
	isFullManifest,
	isSafeIdentifier,
	loadVerifiedDispatchRecord,
	orderPair,
	parseJudgesFile,
	parseNonCommentLines,
	parsePositiveIntArg,
	parseTasksFile,
	readJsonIfValid,
	readJsonWithDigest,
	removeFileIfExists,
	resolveExecutableCommand,
	runEvalCli,
	SAFE_ID_PATTERN,
	sameStringSet,
	sha256Text,
	validateGradeData,
	validateJudgmentProvenance,
	verifyPairedDispatchFields,
	withSetLock,
} from "./eval-common.mjs";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_CHILD_BUFFER_BYTES = 16 * 1024 * 1024;

function printHelp() {
	console.log(`Usage: node eval-runner.mjs <eval-dir> [options]

Options:
  --set <tasks|heldout>      Task list to schedule/run (default: tasks)
  --arms <a,b,...>           Comma-separated arm names (defaults to arms/ dirs or control,candidate)
  --reps <N>                 Repetitions per task (positive integer, default: 2)
  --runner <pi|command>      Runner backend (default: pi, inherited on resume)
  --allow-slash-commands     Allow Pi prompt template & slash-command expansion (default: literal)
  --timeout-ms <ms>          Bounded timeout per generation/grader child (default: 120000)
  --import-judge-meta        Bind existing valid judge/*.json files to current manifest/gen digests
  --import-blind <file>      Import blind A/B response JSON using immutable dispatches/<id>.key.json
  --clear-stale-locks        Remove dead-PID set locks/reclaim guards after interrupted recovery
  --reset                    Archive existing out/<set> cohort and start a new registration
  --dry-run                  Print execution plan without launching any runner/network calls
  --json                     Emit deterministic JSON output
  -h, --help                 Show this help message`);
}

function handleRunnerFlag(arg, nextArg, state) {
	if (arg === "--dry-run") {
		state.dryRun = true;
		return true;
	}
	if (arg === "--allow-slash-commands") {
		state.allowSlashCommands = true;
		return true;
	}
	if (arg === "--import-judge-meta") {
		state.importJudgeMeta = true;
		return true;
	}
	if (arg === "--import-blind") {
		const next = nextArg();
		if (!next || next.startsWith("-")) {
			throw new Error("--import-blind requires a JSON file path.");
		}
		state.importBlind = next;
		return true;
	}
	if (arg === "--reset") {
		state.reset = true;
		return true;
	}
	if (arg === "--clear-stale-locks") {
		state.clearStaleLocks = true;
		return true;
	}
	if (arg === "--arms") {
		const next = nextArg();
		if (!next || next.startsWith("-")) {
			throw new Error("--arms requires a comma-separated list of arm names.");
		}
		const arms = next
			.split(",")
			.map((item) => item.trim())
			.filter(Boolean);
		if (arms.length === 0) throw new Error("--arms list cannot be empty.");
		const seen = new Set();
		for (const arm of arms) {
			if (!isSafeIdentifier(arm)) throw new Error(`Invalid arm name "${arm}".`);
			if (seen.has(arm)) throw new Error(`Duplicate arm name "${arm}" in --arms.`);
			seen.add(arm);
		}
		assertNoCaseCollisions(arms, "arm");
		state.arms = arms;
		return true;
	}
	if (arg === "--reps") {
		state.reps = parsePositiveIntArg("--reps", nextArg());
		return true;
	}
	if (arg === "--timeout-ms") {
		state.timeoutMs = parsePositiveIntArg("--timeout-ms", nextArg());
		return true;
	}
	if (arg === "--runner") {
		const next = nextArg();
		if (next !== "pi" && next !== "command") {
			throw new Error(`Invalid --runner value "${next ?? ""}"; expected "pi" or "command".`);
		}
		state.runner = next;
		return true;
	}
	return false;
}

function resolveArms(evalDir, explicitArms) {
	if (explicitArms) return explicitArms;
	const armsDir = join(evalDir, "arms");
	if (existsSync(armsDir)) {
		const dirs = [];
		for (const name of readdirSync(armsDir)) {
			if (!isSafeIdentifier(name)) continue;
			const full = join(armsDir, name);
			let isBrokenSymlink = false;
			try {
				if (statSync(full).isDirectory()) {
					dirs.push(name);
				}
			} catch {
				try {
					if (lstatSync(full).isSymbolicLink()) isBrokenSymlink = true;
				} catch {
					// Entry vanished concurrently
				}
				if (isBrokenSymlink) {
					throw new Error(`Arm directory contains broken or unreadable symlink: ${full}`);
				}
			}
		}
		dirs.sort();
		assertNoCaseCollisions(dirs, "arm");
		if (dirs.length > 0) return dirs;
	}
	const armsTxt = parseNonCommentLines(join(evalDir, "arms.txt")).filter((arm) => isSafeIdentifier(arm));
	assertNoCaseCollisions(armsTxt, "arm");
	if (armsTxt.length > 0) return armsTxt;
	return ["control", "candidate"];
}

function canSkipGeneration(outFile, metaFile, existingManifest, set, arm, task, runnerDigest, armDigest, rep, cohortId) {
	if (!existsSync(outFile)) return false;
	const meta = readJsonIfValid(metaFile);
	if (meta) {
		const txtDigest = sha256Text(readFileSync(outFile, "utf8"));
		return (
			(!meta.status || meta.status === "completed") &&
			cellSidecarMatches(meta, { set, arm, taskIndex: task.index, taskDigest: task.digest, rep }, isFullManifest(existingManifest)) &&
			(!cohortId || meta.cohortId === cohortId) &&
			meta.armDigest === armDigest &&
			meta.taskDigest === task.digest &&
			meta.runnerDigest === runnerDigest &&
			meta.genDigest === txtDigest
		);
	}
	if (isFullManifest(existingManifest)) {
		return false;
	}
	// Preserve un-metadated pre-seeded outputs only before the first full manifest exists.
	return true;
}

function canSkipCodeGrade(
	gradeFile,
	gradeMetaFile,
	genSkipped,
	outFile,
	existingManifest,
	set,
	arm,
	task,
	rep,
	graderDigest,
	rubricDigest,
	cohortId,
) {
	if (!genSkipped || !existsSync(outFile)) return false;
	const gradeData = readJsonWithDigest(gradeFile);
	if (!gradeData.exists || !gradeData.parsed || validateGradeData(gradeData.parsed)) return false;
	const meta = readJsonIfValid(gradeMetaFile);
	if (!meta) return false;
	const genDigest = sha256Text(readFileSync(outFile, "utf8"));
	return (
		cellSidecarMatches(meta, { set, arm, taskIndex: task.index, taskDigest: task.digest, rep }, isFullManifest(existingManifest)) &&
		(!cohortId || meta.cohortId === cohortId) &&
		meta.graderDigest === graderDigest &&
		meta.genDigest === genDigest &&
		meta.rubricDigest === rubricDigest &&
		meta.gradeDigest === gradeData.digest
	);
}

function readVerifiedGenDigest(setOutDir, arm, taskIndex, rep) {
	const cell = `${arm}.t${taskIndex}.r${rep}`;
	const genDir = join(setOutDir, "gen");
	const genTxtPath = join(genDir, `${cell}.txt`);
	const genMeta = readJsonIfValid(join(genDir, `${cell}.meta.json`));
	if (!existsSync(genTxtPath) || !genMeta?.genDigest || (genMeta.status && genMeta.status !== "completed")) return null;
	const actualDigest = sha256Text(readFileSync(genTxtPath, "utf8"));
	return actualDigest === genMeta.genDigest ? actualDigest : null;
}

function canSkipJudge(judgeFile, judgeMetaFile, genSkipped, genMetaFile, rubricDigest, pairedContext = null) {
	if (!genSkipped) return false;
	const judgeData = readJsonWithDigest(judgeFile);
	if (!judgeData.exists || !judgeData.parsed) return false;
	const judgeMeta = readJsonIfValid(judgeMetaFile);
	if (!judgeMeta) return false;
	const genMeta = readJsonIfValid(genMetaFile);
	if (!genMeta || judgeMeta.genDigest !== genMeta.genDigest) return false;
	if (rubricDigest && judgeMeta.rubricDigest !== rubricDigest) return false;
	if (!judgeMeta.judgeDigest || judgeMeta.judgeDigest !== judgeData.digest) return false;
	if (pairedContext) {
		const pairedCheck = verifyPairedDispatchFields(
			pairedContext.setOutDir,
			judgeData.parsed,
			judgeMeta,
			{
				set: pairedContext.set,
				arm: pairedContext.arm,
				taskIndex: pairedContext.taskIndex,
				taskDigest: pairedContext.taskDigest,
				rep: pairedContext.rep,
				genDigest: genMeta.genDigest,
				rubricDigest: rubricDigest ?? null,
			},
			pairedContext.getLiveOpponentGenDigest,
		);
		if (!pairedCheck.ok) return false;
	}
	return true;
}

function taskVectorsMatch(existingManifest, tasks) {
	if (!isFullManifest(existingManifest)) return true;
	if (existingManifest.taskDigests.length !== tasks.length) return false;
	for (let i = 0; i < tasks.length; i++) {
		const prev = existingManifest.taskDigests[i];
		const curr = tasks[i];
		if (!prev || prev.id !== curr.id || prev.digest !== curr.digest) return false;
	}
	return true;
}

function buildPlan(options) {
	const evalDir = resolve(options.evalDir);
	const tasks = parseTasksFile(evalDir, options.set);
	const liveArms = resolveArms(evalDir, options.arms);
	const liveJudges = parseJudgesFile(evalDir);
	const rubricDigest = computeRubricDigest(evalDir);

	const setOutDir = join(evalDir, "out", options.set);
	const manifestPath = join(setOutDir, "manifest.json");
	const existingManifest = options.reset ? null : readJsonIfValid(manifestPath);
	const isResume = Boolean(existingManifest && isFullManifest(existingManifest));

	let effectiveRunner = options.runner ?? "pi";
	if (isResume && (existingManifest.runner === "pi" || existingManifest.runner === "command")) {
		if (options.runner !== undefined && options.runner !== existingManifest.runner) {
			throw new Error(
				`CLI --runner (${options.runner}) conflicts with registered manifest.runner (${existingManifest.runner}). Omit --runner, pass --runner ${existingManifest.runner}, or pass --reset to archive out/${options.set} and switch backends.`,
			);
		}
		effectiveRunner = existingManifest.runner;
	}
	let allowSlashCommands = Boolean(options.allowSlashCommands);
	if (isResume) {
		const registeredAllowSlash = Boolean(existingManifest.allowSlashCommands);
		if (options.allowSlashCommands !== undefined && options.allowSlashCommands !== registeredAllowSlash) {
			throw new Error(
				`CLI --allow-slash-commands (${Boolean(options.allowSlashCommands)}) conflicts with registered manifest.allowSlashCommands (${registeredAllowSlash}). Omit --allow-slash-commands or pass --reset to change prompt mode.`,
			);
		}
		allowSlashCommands = registeredAllowSlash;
	}

	if (effectiveRunner === "command") {
		const runnerSpec = readRunnerConfig(evalDir);
		resolveExecutableCommand(runnerSpec.command, []);
	} else if (!options.dryRun) {
		resolveExecutableCommand("pi", []);
	}

	const runnerDigest = computeRunnerDigest(evalDir, effectiveRunner, allowSlashCommands);
	if (isResume && existingManifest.runnerDigest !== runnerDigest) {
		throw new Error(
			`Runner configuration or runner.json changed since manifest.json was registered. Restore runner.json / prompt mode, or pass --reset to archive out/${options.set} and start a new registration.`,
		);
	}

	if (existingManifest && !taskVectorsMatch(existingManifest, tasks)) {
		throw new Error(
			`Task vector in ${options.set}.txt changed since manifest.json was registered. Restore ${options.set}.txt to resume this cohort, or pass --reset to archive out/${options.set} and start a new registration.`,
		);
	}

	let effectiveReps = options.reps ?? 2;
	let arms = liveArms;
	let judges = liveJudges;
	if (existingManifest) {
		assertNoCaseCollisions(existingManifest.arms ?? [], "arm");
		assertNoCaseCollisions(existingManifest.judges ?? [], "judge");
	}
	if (isResume) {
		if (options.reps !== undefined && options.reps !== existingManifest.reps) {
			throw new Error(
				`CLI --reps (${options.reps}) conflicts with registered manifest.reps (${existingManifest.reps}). Omit --reps, pass ${existingManifest.reps}, or pass --reset to change schedule.`,
			);
		}
		effectiveReps = existingManifest.reps;
		if (!sameStringSet(liveArms, existingManifest.arms ?? [])) {
			throw new Error(
				`Arm cohort changed since manifest.json was registered (expected [${(existingManifest.arms ?? []).join(", ")}], got [${liveArms.join(", ")}]). Restore arms / pass matching --arms, or pass --reset.`,
			);
		}
		arms = [...existingManifest.arms];
		if (!sameStringSet(liveJudges, existingManifest.judges ?? [])) {
			throw new Error(
				`Judges list changed since manifest.json was registered (expected [${(existingManifest.judges ?? []).join(", ")}], got [${liveJudges.join(", ")}]). Restore judges.txt, or pass --reset.`,
			);
		}
		judges = [...existingManifest.judges];
	}
	assertNoCaseCollisions(arms, "arm");
	assertNoCaseCollisions(judges, "judge");

	const armDigests = {};
	for (const arm of arms) {
		armDigests[arm] = hashDirectory(join(evalDir, "arms", arm));
	}

	const genDir = join(setOutDir, "gen");
	const codeGradeDir = join(setOutDir, "code-grade");
	const judgeDir = join(setOutDir, "judge");
	const graderPath = join(evalDir, "grader.mjs");
	const hasCodeGrader = existsSync(graderPath);
	const graderDigest = hasCodeGrader ? sha256Text(readFileSync(graderPath, "utf8")) : null;

	const cohortId = !options.reset && isFullManifest(existingManifest) ? existingManifest.cohortId : randomBytes(12).toString("hex");
	const generations = [];
	const generationByCell = new Map();
	const codeGrades = [];
	for (const arm of arms) {
		for (const task of tasks) {
			for (let rep = 1; rep <= effectiveReps; rep++) {
				const outFile = join(genDir, `${arm}.t${task.index}.r${rep}.txt`);
				const genMetaFile = join(genDir, `${arm}.t${task.index}.r${rep}.meta.json`);
				const skipped =
					!options.reset &&
					canSkipGeneration(
						outFile,
						genMetaFile,
						existingManifest,
						options.set,
						arm,
						task,
						runnerDigest,
						armDigests[arm],
						rep,
						cohortId,
					);
				const entry = {
					arm,
					taskIndex: task.index,
					taskId: task.id,
					taskDigest: task.digest,
					armDigest: armDigests[arm],
					rep,
					prompt: task.prompt,
					outFile,
					genMetaFile,
					skipped,
				};
				generations.push(entry);
				generationByCell.set(`${arm}:${task.index}:${rep}`, entry);
				if (hasCodeGrader) {
					const gradeFile = join(codeGradeDir, `${arm}.t${task.index}.r${rep}.json`);
					const gradeMetaFile = join(codeGradeDir, `${arm}.t${task.index}.r${rep}.meta.json`);
					const gradeSkipped =
						!options.reset &&
						canSkipCodeGrade(
							gradeFile,
							gradeMetaFile,
							skipped,
							outFile,
							existingManifest,
							options.set,
							arm,
							task,
							rep,
							graderDigest,
							rubricDigest,
							cohortId,
						);
					codeGrades.push({
						arm,
						taskIndex: task.index,
						rep,
						outFile,
						gradeFile,
						gradeMetaFile,
						graderScript: graderPath,
						graderDigest,
						skipped: gradeSkipped,
					});
				}
			}
		}
	}

	const baselineArm = arms.includes("control") ? "control" : arms[0];
	const getScheduledOpponentGenDigest = (oppArm, taskIndex, repNum) => {
		const scheduledOpp = generationByCell.get(`${oppArm}:${taskIndex}:${repNum}`);
		if (scheduledOpp && !scheduledOpp.skipped) return null;
		return readVerifiedGenDigest(setOutDir, oppArm, taskIndex, repNum);
	};
	const judgePairs = [];
	const pairOrders = {};
	for (const arm of arms) {
		if (arm === baselineArm) continue;
		const pairKey = `${baselineArm}__${arm}`;
		pairOrders[pairKey] = {};
		for (const task of tasks) {
			for (let rep = 1; rep <= effectiveReps; rep++) {
				const order = orderPair(task.index, rep, baselineArm, arm);
				pairOrders[pairKey][`t${task.index}.r${rep}`] = order;
				const targetGen = generationByCell.get(`${arm}:${task.index}:${rep}`);
				const baseGen = generationByCell.get(`${baselineArm}:${task.index}:${rep}`);
				for (const judge of judges) {
					const targetJudgeFile = join(judgeDir, `${judge}__${arm}.t${task.index}.r${rep}.json`);
					const targetJudgeMetaFile = join(judgeDir, `${judge}__${arm}.t${task.index}.r${rep}.meta.json`);
					const baseJudgeFile = join(judgeDir, `${judge}__${baselineArm}.t${task.index}.r${rep}.json`);
					const baseJudgeMetaFile = join(judgeDir, `${judge}__${baselineArm}.t${task.index}.r${rep}.meta.json`);
					const skipped =
						canSkipJudge(
							targetJudgeFile,
							targetJudgeMetaFile,
							Boolean(targetGen?.skipped),
							targetGen?.genMetaFile,
							rubricDigest,
							{
								setOutDir,
								set: options.set,
								arm,
								taskIndex: task.index,
								taskDigest: task.digest,
								rep,
								getLiveOpponentGenDigest: (oppArm) => getScheduledOpponentGenDigest(oppArm, task.index, rep),
							},
						) &&
						canSkipJudge(
							baseJudgeFile,
							baseJudgeMetaFile,
							Boolean(baseGen?.skipped),
							baseGen?.genMetaFile,
							rubricDigest,
							{
								setOutDir,
								set: options.set,
								arm: baselineArm,
								taskIndex: task.index,
								taskDigest: task.digest,
								rep,
								getLiveOpponentGenDigest: (oppArm) => getScheduledOpponentGenDigest(oppArm, task.index, rep),
							},
						);
					judgePairs.push({
						judge,
						taskIndex: task.index,
						rep,
						arm,
						baselineArm,
						order,
						targetJudgeFile,
						baseJudgeFile,
						skipped,
					});
				}
			}
		}
	}

	const manifest = {
		version: 1,
		...(cohortId ? { cohortId } : {}),
		set: options.set,
		runner: effectiveRunner,
		allowSlashCommands,
		runnerDigest,
		rubricDigest,
		reps: effectiveReps,
		arms,
		armDigests,
		tasksCount: tasks.length,
		taskDigests: tasks.map((task) => ({ index: task.index, id: task.id, digest: task.digest })),
		judges,
		hasCodeGrader,
		graderDigest,
		pairOrders,
	};

	return {
		ok: true,
		dryRun: options.dryRun,
		evalDir,
		setOutDir,
		manifestPath,
		manifest,
		set: options.set,
		runner: effectiveRunner,
		allowSlashCommands,
		runnerDigest,
		rubricDigest,
		timeoutMs: options.timeoutMs,
		arms,
		tasksCount: tasks.length,
		reps: effectiveReps,
		judges,
		hasCodeGrader,
		plannedGenerations: generations.filter((item) => !item.skipped).length,
		skippedGenerations: generations.filter((item) => item.skipped).length,
		plannedCodeGrades: codeGrades.filter((item) => !item.skipped).length,
		skippedCodeGrades: codeGrades.filter((item) => item.skipped).length,
		plannedJudgePairs: judgePairs.filter((item) => !item.skipped).length,
		skippedJudgePairs: judgePairs.filter((item) => item.skipped).length,
		schedule: { generations, codeGrades, judgePairs },
	};
}

function buildPiCommand(evalDir, item, allowSlashCommands = false) {
	const args = [
		"--print",
		"--no-session",
		"--no-extensions",
		"--no-skills",
		...(allowSlashCommands ? [] : ["--no-prompt-templates", "--literal-prompt"]),
	];
	const skillDir = join(evalDir, "arms", item.arm);
	const candidateSkill = join(skillDir, "SKILL.md");
	if (item.arm !== "no-skill" && existsSync(candidateSkill)) {
		args.push("--skill", candidateSkill);
	}
	return { command: "pi", args, stdin: item.prompt };
}

function readRunnerConfig(evalDir) {
	const configPath = join(evalDir, "runner.json");
	if (!existsSync(configPath)) {
		throw new Error(`--runner command requires ${configPath} with { "command": "...", "args": [...] }.`);
	}
	let spec;
	try {
		spec = JSON.parse(readFileSync(configPath, "utf8"));
	} catch (error) {
		throw new Error(`Invalid JSON in ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (
		!spec ||
		typeof spec !== "object" ||
		Array.isArray(spec) ||
		typeof spec.command !== "string" ||
		!spec.command.trim() ||
		!Array.isArray(spec.args)
	) {
		throw new Error(`Invalid runner config in ${configPath}.`);
	}
	return spec;
}

function readCustomRunnerCommand(evalDir, item) {
	const spec = readRunnerConfig(evalDir);
	const replacements = new Map([
		["{evalDir}", evalDir],
		["{arm}", item.arm],
		["{task}", String(item.taskIndex)],
		["{rep}", String(item.rep)],
		["{prompt}", item.prompt],
		["{outFile}", item.outFile],
	]);
	const args = spec.args.map((token) =>
		String(token).replace(/\{(evalDir|arm|task|rep|prompt|outFile)\}/g, (match) => replacements.get(match) ?? match),
	);
	return { command: spec.command, args, stdin: "" };
}

function runBoundedChild(command, args, sandboxDir, timeoutMs, stdin = "") {
	const resolved = resolveExecutableCommand(command, args);
	return spawnSync(resolved.command, resolved.args, {
		cwd: sandboxDir,
		input: stdin,
		encoding: "utf8",
		maxBuffer: MAX_CHILD_BUFFER_BYTES,
		timeout: timeoutMs,
		killSignal: "SIGKILL",
		windowsVerbatimArguments: resolved.windowsVerbatimArguments,
	});
}

function formatChildFailure(result, timeoutMs) {
	const timedOut = result.error?.code === "ETIMEDOUT" || (result.signal === "SIGKILL" && result.error);
	if (timedOut) {
		return { timedOut: true, error: `Timed out after ${timeoutMs}ms` };
	}
	const detail = (result.stderr ?? result.error?.message ?? `exit status ${result.status ?? "unknown"}`).trim();
	return { timedOut: false, error: detail || `exit status ${result.status ?? "unknown"}` };
}

function validateGradePayload(stdout) {
	const trimmed = (stdout ?? "").trim();
	if (!trimmed) {
		throw new Error("Grader produced empty stdout; expected JSON.");
	}
	let parsed;
	try {
		parsed = JSON.parse(trimmed);
	} catch (error) {
		throw new Error(`Grader emitted invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	const validationError = validateGradeData(parsed);
	if (validationError) {
		throw new Error(validationError);
	}
	return parsed;
}

function cleanJudgeDirForCell(dirPath, cell, arm, taskIndex, rep) {
	if (!existsSync(dirPath)) return;
	const jsonSuffix = `__${cell}.json`;
	const metaSuffix = `__${cell}.meta.json`;
	const legacyMetaSuffix = `__${cell}.json.meta.json`;
	const cellMetaSuffix = `.t${taskIndex}.r${rep}.meta.json`;
	for (const entry of readdirSync(dirPath)) {
		if (entry.endsWith(jsonSuffix) || entry.endsWith(metaSuffix) || entry.endsWith(legacyMetaSuffix)) {
			removeFileIfExists(join(dirPath, entry));
			continue;
		}
		if (entry.endsWith(cellMetaSuffix)) {
			const metaPath = join(dirPath, entry);
			const meta = readJsonIfValid(metaPath);
			if (meta?.opponentArm === arm) {
				removeFileIfExists(metaPath);
				removeFileIfExists(join(dirPath, `${entry.slice(0, -".meta.json".length)}.json`));
			}
		}
	}
}

function cleanJsonDir(dirPath) {
	if (!existsSync(dirPath)) return;
	for (const entry of readdirSync(dirPath)) {
		if (entry.endsWith(".json") || entry.endsWith(".meta.json")) {
			removeFileIfExists(join(dirPath, entry));
		}
	}
}

function cleanupDependentArtifactsForCell(setOutDir, arm, taskIndex, rep) {
	const cell = `${arm}.t${taskIndex}.r${rep}`;
	removeFileIfExists(join(setOutDir, "code-grade", `${cell}.json`));
	removeFileIfExists(join(setOutDir, "code-grade", `${cell}.meta.json`));
	cleanJudgeDirForCell(join(setOutDir, "judge"), cell, arm, taskIndex, rep);
	cleanJudgeDirForCell(join(setOutDir, "judge-pairs"), cell, arm, taskIndex, rep);
}

function cleanupObsoleteCodeGrades(setOutDir) {
	cleanJsonDir(join(setOutDir, "code-grade"));
}

function cleanupStaleOutputsOnRubricChange(setOutDir, existingManifest, rubricDigest) {
	if (!existingManifest?.rubricDigest || existingManifest.rubricDigest === rubricDigest) return;
	cleanJsonDir(join(setOutDir, "judge"));
	cleanJsonDir(join(setOutDir, "judge-pairs"));
	cleanupObsoleteCodeGrades(setOutDir);
}

function archiveSetOutputs(evalDir, set, setOutDir) {
	if (!existsSync(setOutDir)) return null;
	const archiveRoot = join(evalDir, "out", "archive");
	mkdirSync(archiveRoot, { recursive: true });
	const stamp = Date.now();
	let archivePath = join(archiveRoot, `${set}-${stamp}`);
	let counter = 1;
	while (existsSync(archivePath)) {
		archivePath = join(archiveRoot, `${set}-${stamp}-${counter++}`);
	}
	renameSync(setOutDir, archivePath);
	return archivePath;
}

function cleanupCellArtifacts(setOutDir, arm, taskIndex, rep, { preserveGenMeta = false } = {}) {
	const cell = `${arm}.t${taskIndex}.r${rep}`;
	removeFileIfExists(join(setOutDir, "gen", `${cell}.txt`));
	if (!preserveGenMeta) {
		removeFileIfExists(join(setOutDir, "gen", `${cell}.meta.json`));
	}
	removeFileIfExists(join(setOutDir, "gen", `${cell}.tok`));
	cleanupDependentArtifactsForCell(setOutDir, arm, taskIndex, rep);
}

function cellMetaBase(plan, item) {
	return {
		...(plan.manifest.cohortId ? { cohortId: plan.manifest.cohortId } : {}),
		set: plan.set,
		arm: item.arm,
		taskIndex: item.taskIndex,
		taskDigest: item.taskDigest,
		rep: item.rep,
	};
}

function executePlan(plan, options, lock) {
	assertSetLockOwned(lock);
	let archivedTo = null;
	if (options.reset) {
		archivedTo = archiveSetOutputs(plan.evalDir, plan.set, plan.setOutDir);
	}
	const genDir = join(plan.setOutDir, "gen");
	mkdirSync(genDir, { recursive: true });
	const existingManifest = options.reset ? null : readJsonIfValid(plan.manifestPath);
	cleanupStaleOutputsOnRubricChange(plan.setOutDir, existingManifest, plan.rubricDigest);
	if (!plan.hasCodeGrader) {
		cleanupObsoleteCodeGrades(plan.setOutDir);
	}
	assertSetLockOwned(lock);
	atomicWriteFile(plan.manifestPath, `${JSON.stringify(plan.manifest, null, 2)}\n`);

	const completedGenerations = [];
	const failedGenerations = [];
	const completedGrades = [];
	const failedGrades = [];
	const gradeByCell = new Map(
		plan.schedule.codeGrades.map((grade) => [`${grade.arm}:${grade.taskIndex}:${grade.rep}`, grade]),
	);

	for (const item of plan.schedule.generations) {
		const cellKey = `${item.arm}:${item.taskIndex}:${item.rep}`;
		const gradeSpec = gradeByCell.get(cellKey);
		if (item.skipped && (!gradeSpec || gradeSpec.skipped)) continue;

		const sandboxDir = mkdtempSync(join(tmpdir(), "pi-skill-eval-"));
		try {
			let generationAvailable = item.skipped && existsSync(item.outFile);

			if (!item.skipped) {
				const genMetaBase = {
					...cellMetaBase(plan, item),
					armDigest: item.armDigest,
					runnerDigest: plan.runnerDigest,
				};
				// Persist pending state before removing prior outputs so interruption is distinguishable from failure.
				assertSetLockOwned(lock);
				atomicWriteFile(item.genMetaFile, `${JSON.stringify({ status: "pending", ...genMetaBase }, null, 2)}\n`);
				cleanupCellArtifacts(plan.setOutDir, item.arm, item.taskIndex, item.rep, { preserveGenMeta: true });
				const spec =
					plan.runner === "pi"
						? buildPiCommand(plan.evalDir, item, plan.allowSlashCommands)
						: readCustomRunnerCommand(plan.evalDir, item);
				const result = runBoundedChild(spec.command, spec.args, sandboxDir, plan.timeoutMs, spec.stdin ?? "");
				if (result.error || result.status !== 0) {
					const failure = formatChildFailure(result, plan.timeoutMs);
					assertSetLockOwned(lock);
					atomicWriteFile(
						item.genMetaFile,
						`${JSON.stringify(
							{
								status: "failed",
								...genMetaBase,
								error: failure.error,
								timedOut: failure.timedOut,
								exitStatus: result.status,
							},
							null,
							2,
						)}\n`,
					);
					failedGenerations.push({
						arm: item.arm,
						taskIndex: item.taskIndex,
						rep: item.rep,
						status: result.status,
						...failure,
					});
					generationAvailable = false;
				} else {
					const outputText = result.stdout ?? "";
					assertSetLockOwned(lock);
					atomicWriteFile(item.outFile, outputText);
					atomicWriteFile(
						item.genMetaFile,
						`${JSON.stringify({ status: "completed", ...genMetaBase, genDigest: sha256Text(outputText) }, null, 2)}\n`,
					);
					completedGenerations.push(item.outFile);
					generationAvailable = true;
				}
			}

			if (gradeSpec && generationAvailable && (!item.skipped || !gradeSpec.skipped)) {
				assertSetLockOwned(lock);
				removeFileIfExists(gradeSpec.gradeFile);
				removeFileIfExists(gradeSpec.gradeMetaFile);
				const gradedOutputText = readFileSync(item.outFile, "utf8");
				const preGradeGenDigest = sha256Text(gradedOutputText);
				const graderOutputPath = join(sandboxDir, "output.txt");
				atomicWriteFile(graderOutputPath, gradedOutputText);
				const gradeResult = runBoundedChild(
					process.execPath,
					[
						gradeSpec.graderScript,
						"--eval-dir",
						plan.evalDir,
						"--set",
						plan.set,
						"--arm",
						item.arm,
						"--task",
						String(item.taskIndex),
						"--rep",
						String(item.rep),
						"--output",
						graderOutputPath,
					],
					sandboxDir,
					plan.timeoutMs,
				);
				if (gradeResult.error || gradeResult.status !== 0) {
					const failure = formatChildFailure(gradeResult, plan.timeoutMs);
					failedGrades.push({
						arm: item.arm,
						taskIndex: item.taskIndex,
						rep: item.rep,
						status: gradeResult.status,
						...failure,
					});
				} else {
					const lockValid = !lock || readJsonIfValid(lock.lockPath)?.token === lock.token;
					const outputMatches =
						existsSync(item.outFile) && sha256Text(readFileSync(item.outFile, "utf8")) === preGradeGenDigest;
					if (!lockValid || !outputMatches) {
						failedGrades.push({
							arm: item.arm,
							taskIndex: item.taskIndex,
							rep: item.rep,
							status: gradeResult.status,
							timedOut: false,
							error: !lockValid
								? "Set lock was lost or superseded while grading output."
								: "Generation output changed or disappeared while grading output.",
						});
					} else {
						try {
							assertSetLockOwned(lock);
							const parsedGrade = validateGradePayload(gradeResult.stdout);
							const gradeJsonText = `${JSON.stringify(parsedGrade, null, 2)}\n`;
							const gradeDigest = sha256Text(gradeJsonText);
							atomicWriteFile(gradeSpec.gradeFile, gradeJsonText);
							atomicWriteFile(
								gradeSpec.gradeMetaFile,
								`${JSON.stringify(
									{
										...cellMetaBase(plan, item),
										graderDigest: gradeSpec.graderDigest,
										genDigest: preGradeGenDigest,
										rubricDigest: plan.rubricDigest,
										gradeDigest,
									},
									null,
									2,
								)}\n`,
							);
							completedGrades.push(gradeSpec.gradeFile);
						} catch (error) {
							failedGrades.push({
								arm: item.arm,
								taskIndex: item.taskIndex,
								rep: item.rep,
								status: gradeResult.status,
								timedOut: false,
								error: error instanceof Error ? error.message : String(error),
							});
						}
					}
				}
			}
		} finally {
			rmSync(sandboxDir, { recursive: true, force: true });
		}
	}

	const ok = failedGenerations.length === 0 && failedGrades.length === 0;
	return {
		...plan,
		ok,
		archivedTo,
		executedGenerations: completedGenerations.length,
		failedGenerations,
		executedCodeGrades: completedGrades.length,
		failedGrades,
	};
}

function checkExistingSidecarConflicts(metaPath, expectedFields) {
	const existingMeta = readJsonIfValid(metaPath);
	if (!existingMeta) return null;
	for (const [key, expectedVal] of Object.entries(expectedFields)) {
		if (expectedVal === undefined) continue;
		if (existingMeta[key] !== undefined && existingMeta[key] !== expectedVal) {
			return `Existing judgment sidecar conflicts on '${key}'`;
		}
	}
	return null;
}

function checkImportConflict(
	setOutDir,
	setName,
	judge,
	arm,
	task,
	rep,
	judgeFile,
	metaPath,
	parsedJudge,
	judgeDigest,
	genDigest,
	expectedRubricDigest,
) {
	const gradeError = validateGradeData(parsedJudge);
	if (gradeError) {
		return { ok: false, conflict: { judge, arm, task: task.index, rep, file: judgeFile, reason: gradeError } };
	}

	const expectedProvenance = {
		set: setName,
		judge,
		arm,
		taskIndex: task.index,
		taskDigest: task.digest,
		rep,
		genDigest,
		...(expectedRubricDigest !== null ? { rubricDigest: expectedRubricDigest } : {}),
	};
	const provError = validateJudgmentProvenance(parsedJudge, expectedProvenance, { requireAll: true });
	if (provError) {
		return { ok: false, conflict: { judge, arm, task: task.index, rep, file: judgeFile, reason: provError } };
	}

	const existingMeta = readJsonIfValid(metaPath);
	const pairedCheck = verifyPairedDispatchFields(
		setOutDir,
		parsedJudge,
		existingMeta,
		{
			set: setName,
			arm,
			taskIndex: task.index,
			taskDigest: task.digest,
			rep,
			genDigest,
			rubricDigest: expectedRubricDigest,
		},
		(oppArm) => readVerifiedGenDigest(setOutDir, oppArm, task.index, rep),
	);
	if (!pairedCheck.ok) {
		return { ok: false, conflict: { judge, arm, task: task.index, rep, file: judgeFile, reason: pairedCheck.reason } };
	}

	const pairedFields = pairedCheck.hasPairedFields
		? {
				...(pairedCheck.dispatchId !== undefined ? { dispatchId: pairedCheck.dispatchId } : {}),
				...(pairedCheck.option !== undefined ? { option: pairedCheck.option } : {}),
				...(pairedCheck.opponentArm !== undefined ? { opponentArm: pairedCheck.opponentArm } : {}),
				...(pairedCheck.opponentGenDigest !== undefined ? { opponentGenDigest: pairedCheck.opponentGenDigest } : {}),
			}
		: {};
	const sidecarConflict = checkExistingSidecarConflicts(metaPath, {
		...expectedProvenance,
		...pairedFields,
		judgeDigest,
	});
	if (sidecarConflict) {
		return { ok: false, conflict: { judge, arm, task: task.index, rep, file: judgeFile, reason: sidecarConflict } };
	}
	return { ok: true, pairedFields };
}

function importJudgeMeta(options, lock) {
	assertSetLockOwned(lock);
	const evalDir = resolve(options.evalDir);
	const setOutDir = join(evalDir, "out", options.set);
	const manifest = readJsonIfValid(join(setOutDir, "manifest.json"));
	if (!isFullManifest(manifest)) {
		throw new Error(`--import-judge-meta requires a full manifest at ${join(setOutDir, "manifest.json")}.`);
	}
	assertNoCaseCollisions(manifest.arms ?? [], "arm");
	assertNoCaseCollisions(manifest.judges ?? [], "judge");
	const rubricDigest = computeRubricDigest(evalDir);
	if (manifest.rubricDigest !== rubricDigest) {
		throw new Error(
			"rubric.md changed since manifest.json was generated. Rerun eval-runner.mjs to refresh manifest.json before importing judgments.",
		);
	}
	const expectedRubricDigest = manifest.rubricDigest ?? rubricDigest ?? null;
	const judgeDir = join(setOutDir, "judge");
	const imported = [];
	const conflictingJudgments = [];
	for (const arm of manifest.arms ?? []) {
		for (const task of manifest.taskDigests ?? []) {
			for (let rep = 1; rep <= (manifest.reps ?? 1); rep++) {
				const cell = `${arm}.t${task.index}.r${rep}`;
				const verifiedGenDigest = readVerifiedGenDigest(setOutDir, arm, task.index, rep);
				if (!verifiedGenDigest) continue;
				for (const judge of manifest.judges ?? []) {
					const judgeFile = join(judgeDir, `${judge}__${cell}.json`);
					const judgeData = readJsonWithDigest(judgeFile);
					if (!judgeData.exists) continue;
					if (!judgeData.parsed) {
						conflictingJudgments.push({ judge, arm, task: task.index, rep, file: judgeFile, reason: "Malformed JSON" });
						continue;
					}
					const metaPath = join(judgeDir, `${judge}__${cell}.meta.json`);
					const checkResult = checkImportConflict(
						setOutDir,
						options.set,
						judge,
						arm,
						task,
						rep,
						judgeFile,
						metaPath,
						judgeData.parsed,
						judgeData.digest,
						verifiedGenDigest,
						expectedRubricDigest,
					);
					if (!checkResult.ok) {
						conflictingJudgments.push(checkResult.conflict);
						continue;
					}
					assertSetLockOwned(lock);
					atomicWriteFile(
						metaPath,
						`${JSON.stringify(
							{
								set: options.set,
								judge,
								arm,
								taskIndex: task.index,
								taskDigest: task.digest,
								rep,
								genDigest: verifiedGenDigest,
								rubricDigest: expectedRubricDigest,
								...checkResult.pairedFields,
								judgeDigest: judgeData.digest,
							},
							null,
							2,
						)}\n`,
					);
					imported.push(metaPath);
				}
			}
		}
	}
	return {
		ok: conflictingJudgments.length === 0,
		mode: "import-judge-meta",
		set: options.set,
		importedCount: imported.length,
		imported,
		conflictingCount: conflictingJudgments.length,
		conflictingJudgments,
	};
}

function importBlindResponse(options, lock) {
	assertSetLockOwned(lock);
	const evalDir = resolve(options.evalDir);
	const setOutDir = join(evalDir, "out", options.set);
	const manifestPath = join(setOutDir, "manifest.json");
	const manifest = readJsonIfValid(manifestPath);
	if (!isFullManifest(manifest)) {
		throw new Error(`--import-blind requires a full manifest at ${manifestPath}.`);
	}
	assertNoCaseCollisions(manifest.arms ?? [], "arm");
	assertNoCaseCollisions(manifest.judges ?? [], "judge");
	if (manifest.set && manifest.set !== options.set) {
		throw new Error(`Manifest set (${manifest.set}) does not match --set ${options.set}.`);
	}
	const rubricDigest = computeRubricDigest(evalDir);
	if (manifest.rubricDigest !== rubricDigest) {
		throw new Error(
			"rubric.md changed since manifest.json was generated. Rerun eval-runner.mjs to refresh manifest.json before importing blind judgments.",
		);
	}
	const expectedRubricDigest = manifest.rubricDigest ?? rubricDigest ?? null;

	const blindPath = resolve(options.importBlind);
	const responseData = readJsonWithDigest(blindPath);
	if (!responseData.exists) {
		throw new Error(`Blind response file not found: ${blindPath}`);
	}
	const resp = responseData.parsed;
	if (!resp) {
		throw new Error(`Blind response file is not a valid JSON object: ${blindPath}`);
	}
	const { dispatchId, judge, items } = resp;
	if (typeof dispatchId !== "string" || !SAFE_ID_PATTERN.test(dispatchId)) {
		throw new Error("Blind response must include a valid string 'dispatchId'.");
	}
	if (typeof judge !== "string" || !Array.isArray(manifest.judges) || !manifest.judges.includes(judge)) {
		throw new Error(`Blind response judge '${String(judge ?? "")}' is not registered in manifest.judges.`);
	}
	if (!Array.isArray(items) || items.length === 0) {
		throw new Error("Blind response must include a non-empty 'items' array.");
	}

	const dispatchKeyPath = join(setOutDir, "dispatches", `${dispatchId}.key.json`);
	const dispatch = loadVerifiedDispatchRecord(setOutDir, dispatchId);
	if (!dispatch) {
		throw new Error(`Missing, invalid, or tampered immutable dispatch record at ${dispatchKeyPath}.`);
	}
	if (dispatch.set !== options.set) {
		throw new Error(`Dispatch ${dispatchId} set (${dispatch.set}) does not match --set ${options.set}.`);
	}
	if ((dispatch.rubricDigest ?? "") !== (expectedRubricDigest ?? "")) {
		throw new Error(`Dispatch ${dispatchId} rubricDigest conflicts with current manifest or rubric.md.`);
	}

	const dispatchByCell = new Map();
	for (const dItem of dispatch.items) {
		if (!dItem || !Number.isInteger(dItem.taskIndex) || !Number.isInteger(dItem.rep)) {
			throw new Error(`Dispatch ${dispatchId} contains a malformed item entry.`);
		}
		const cellKey = `${dItem.taskIndex}:${dItem.rep}`;
		if (dispatchByCell.has(cellKey)) {
			throw new Error(`Dispatch ${dispatchId} contains duplicate entry for t${dItem.taskIndex}.r${dItem.rep}.`);
		}
		dispatchByCell.set(cellKey, dItem);
	}
	const taskByIndex = new Map((manifest.taskDigests ?? []).map((t) => [t.index, t]));
	const registeredArms = new Set(manifest.arms ?? []);
	const judgePairsDir = join(setOutDir, "judge-pairs");
	const seenCells = new Set();
	const plannedWrites = [];

	for (const entry of items) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			throw new Error("Each blind response item must be an object.");
		}
		const { taskIndex, rep } = entry;
		if (!Number.isInteger(taskIndex) || taskIndex < 1 || !Number.isInteger(rep) || rep < 1) {
			throw new Error(`Blind response item has invalid taskIndex/rep (${String(taskIndex)}, ${String(rep)}).`);
		}
		if (manifest.reps && rep > manifest.reps) {
			throw new Error(`Blind response item t${taskIndex}.r${rep} exceeds registered manifest.reps (${manifest.reps}).`);
		}
		const cellKey = `${taskIndex}:${rep}`;
		if (seenCells.has(cellKey)) {
			throw new Error(`Duplicate blind response item for t${taskIndex}.r${rep}.`);
		}
		seenCells.add(cellKey);

		const dispatchItem = dispatchByCell.get(cellKey);
		if (!dispatchItem) {
			throw new Error(`Blind response item t${taskIndex}.r${rep} is not in dispatch ${dispatchId}.`);
		}
		const manifestTask = taskByIndex.get(taskIndex);
		if (!manifestTask || manifestTask.digest !== dispatchItem.taskDigest) {
			throw new Error(`Task digest for t${taskIndex}.r${rep} in dispatch ${dispatchId} conflicts with manifest.json.`);
		}

		const sides = [
			["A", dispatchItem.optionA, dispatchItem.optionB, entry.optionA],
			["B", dispatchItem.optionB, dispatchItem.optionA, entry.optionB],
		];
		for (const [optionLetter, sideSpec, oppSpec, rawPayload] of sides) {
			if (!sideSpec || !registeredArms.has(sideSpec.arm) || typeof sideSpec.genDigest !== "string" || !sideSpec.genDigest) {
				throw new Error(`Dispatch ${dispatchId} t${taskIndex}.r${rep} option${optionLetter} references invalid arm or digest.`);
			}
			const liveGenDigest = readVerifiedGenDigest(setOutDir, sideSpec.arm, taskIndex, rep);
			if (!liveGenDigest || liveGenDigest !== sideSpec.genDigest) {
				throw new Error(
					`Generation for ${sideSpec.arm} t${taskIndex}.r${rep} is missing or changed since dispatch ${dispatchId}.`,
				);
			}
			if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
				throw new Error(`Blind response item t${taskIndex}.r${rep} missing object 'option${optionLetter}'.`);
			}
			const gradeErr = validateGradeData(rawPayload);
			if (gradeErr) {
				throw new Error(`Blind response t${taskIndex}.r${rep} option${optionLetter}: ${gradeErr}`);
			}
			const expectedBase = {
				set: options.set,
				judge,
				arm: sideSpec.arm,
				taskIndex,
				taskDigest: dispatchItem.taskDigest,
				rep,
				genDigest: sideSpec.genDigest,
				rubricDigest: expectedRubricDigest,
				dispatchId,
				option: optionLetter,
				opponentArm: oppSpec.arm,
				opponentGenDigest: oppSpec.genDigest,
			};
			const stampedPayload = { ...rawPayload, ...expectedBase };
			const payloadText = `${JSON.stringify(stampedPayload, null, 2)}\n`;
			const writtenJudgeDigest = sha256Text(payloadText);
			const metaObject = { ...expectedBase, judgeDigest: writtenJudgeDigest };
			const cell = `${sideSpec.arm}.t${taskIndex}.r${rep}`;
			const judgeFile = join(judgePairsDir, `${dispatchId}__${judge}__${cell}.json`);
			const metaPath = join(judgePairsDir, `${dispatchId}__${judge}__${cell}.meta.json`);

			const sidecarConflict = checkExistingSidecarConflicts(metaPath, metaObject);
			if (sidecarConflict) {
				throw new Error(`${judge}__${cell}: ${sidecarConflict}`);
			}
			plannedWrites.push({ judgeFile, payloadText, metaPath, metaText: `${JSON.stringify(metaObject, null, 2)}\n` });
		}
	}

	assertSetLockOwned(lock);
	const imported = [];
	for (const write of plannedWrites) {
		atomicWriteFile(write.judgeFile, write.payloadText);
		atomicWriteFile(write.metaPath, write.metaText);
		imported.push(write.judgeFile);
	}
	return {
		ok: true,
		mode: "import-blind",
		set: options.set,
		dispatchId,
		judge,
		importedCount: imported.length,
		imported,
	};
}

function formatRunnerText(output) {
	if (output.mode === "import-judge-meta") {
		const base = `Bound ${output.importedCount} judge sidecar(s) under ${output.set}; conflicts=${output.conflictingCount}.`;
		const lines = [base];
		for (const conflict of output.conflictingJudgments ?? []) {
			lines.push(`- conflict ${conflict.judge}__${conflict.arm}.t${conflict.task}.r${conflict.rep}: ${conflict.reason}`);
		}
		return `${lines.join("\n")}\n`;
	}
	if (output.mode === "import-blind") {
		return `Imported ${output.importedCount} unblinded judgment(s) for judge "${output.judge}" from dispatch ${output.dispatchId} under ${output.set}.\n`;
	}
	if (output.mode === "clear-stale-locks") {
		return `Cleared ${output.clearedCount} stale lock file(s) for set "${output.set}".\n`;
	}
	const mode = output.dryRun ? "Dry-run plan" : "Execution summary";
	const lines = [
		`${mode} (${output.set}): arms=[${output.arms.join(", ")}], tasks=${output.tasksCount}, reps=${output.reps}, plannedGenerations=${output.plannedGenerations}, plannedCodeGrades=${output.plannedCodeGrades}, plannedJudgePairs=${output.plannedJudgePairs}`,
	];
	if (!output.dryRun) {
		lines.push(
			`Completed: generations=${output.executedGenerations ?? 0}, codeGrades=${output.executedCodeGrades ?? 0} | Failed: generations=${output.failedGenerations?.length ?? 0}, codeGrades=${output.failedGrades?.length ?? 0}`,
		);
		for (const fail of output.failedGenerations ?? []) {
			lines.push(`- generation failed ${fail.arm} t${fail.taskIndex}.r${fail.rep}: ${fail.error}`);
		}
		for (const fail of output.failedGrades ?? []) {
			lines.push(`- grade failed ${fail.arm} t${fail.taskIndex}.r${fail.rep}: ${fail.error}`);
		}
	}
	return `${lines.join("\n")}\n`;
}

runEvalCli(
	process.argv.slice(2),
	{
		arms: undefined,
		reps: undefined,
		runner: undefined,
		allowSlashCommands: undefined,
		timeoutMs: DEFAULT_TIMEOUT_MS,
		dryRun: false,
		importJudgeMeta: false,
		importBlind: undefined,
		clearStaleLocks: false,
		reset: false,
	},
	handleRunnerFlag,
	printHelp,
	(options) => {
		if (options.clearStaleLocks && options.dryRun) {
			throw new Error("Cannot combine --clear-stale-locks with --dry-run.");
		}
		if (options.clearStaleLocks && options.reset) {
			throw new Error("Cannot combine --clear-stale-locks with --reset.");
		}
		if (options.clearStaleLocks && options.importJudgeMeta) {
			throw new Error("Cannot combine --clear-stale-locks with --import-judge-meta.");
		}
		if (options.clearStaleLocks && options.importBlind) {
			throw new Error("Cannot combine --clear-stale-locks with --import-blind.");
		}
		if (options.importBlind && options.dryRun) {
			throw new Error("Cannot combine --import-blind with --dry-run.");
		}
		if (options.importBlind && options.reset) {
			throw new Error("Cannot combine --import-blind with --reset.");
		}
		if (options.importBlind && options.importJudgeMeta) {
			throw new Error("Cannot combine --import-blind with --import-judge-meta.");
		}
		if (options.importJudgeMeta && options.dryRun) {
			throw new Error("Cannot combine --import-judge-meta with --dry-run.");
		}
		if (options.importJudgeMeta && options.reset) {
			throw new Error("Cannot combine --import-judge-meta with --reset.");
		}
		if (options.reset && options.dryRun) {
			throw new Error("Cannot combine --reset with --dry-run.");
		}
		if (options.clearStaleLocks) return clearStaleSetLocks(resolve(options.evalDir), options.set);
		if (options.dryRun) return buildPlan(options);
		return withSetLock(resolve(options.evalDir), options.set, (lock) => {
			if (options.importBlind) return importBlindResponse(options, lock);
			if (options.importJudgeMeta) return importJudgeMeta(options, lock);
			const plan = buildPlan(options);
			return executePlan(plan, options, lock);
		});
	},
	formatRunnerText,
);
