#!/usr/bin/env node
/**
 * Deterministic scoring, statistical aggregation, and blind A/B export for skill-eval.
 *
 * Usage:
 *   node score-eval.mjs <eval-dir> [--set tasks|heldout] [--reps N] [--pairs <armA> <armB>] [--notes <arm>] [--json]
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	assertNoCaseCollisions,
	atomicWriteFile,
	cellSidecarMatches,
	computeDispatchId,
	computeRubricDigest,
	computeRunnerDigest,
	hashDirectory,
	isFullManifest,
	isSafeIdentifier,
	loadVerifiedDispatchRecord,
	orderPair,
	parseJudgeFilename,
	parseJudgesFile,
	parseNonCommentLines,
	parsePositiveIntArg,
	parseTasksFile,
	readJsonIfValid,
	readJsonWithDigest,
	runEvalCli,
	sha256Text,
	validateGradeData,
	validateJudgmentProvenance,
	verifyPairedDispatchFields,
} from "./eval-common.mjs";

// Two-tailed 95% Student's t critical values (alpha = 0.05) for df = 1..30, plus normal fallback >30.
const T_CRITICAL_95 = [
	NaN,
	12.706,
	4.303,
	3.182,
	2.776,
	2.571,
	2.447,
	2.365,
	2.306,
	2.262,
	2.228,
	2.201,
	2.179,
	2.16,
	2.145,
	2.131,
	2.12,
	2.11,
	2.101,
	2.093,
	2.086,
	2.08,
	2.074,
	2.069,
	2.064,
	2.06,
	2.056,
	2.052,
	2.048,
	2.045,
	2.042,
];

function tCritical95(df) {
	if (df <= 0) return NaN;
	if (df < T_CRITICAL_95.length) return T_CRITICAL_95[df];
	return 1.95996 + 2.372 / Math.max(1, df);
}

function printHelp() {
	console.log(`Usage: node score-eval.mjs <eval-dir> [options]

Options:
  --set <tasks|heldout>      Task list to score (default: tasks)
  --reps <N>                 Fallback repetition count when manifest.json is absent
  --pairs <armA> <armB>      Write blind pairs.md and separate pairs-key.txt
  --notes <arm>              Emit judge notes and gate failure audit for <arm>
  --json                     Emit deterministic JSON summary
  -h, --help                 Show this help message`);
}

function handleScoreFlag(arg, nextArg, state) {
	if (arg === "--reps") {
		state.reps = parsePositiveIntArg("--reps", nextArg());
		return true;
	}
	if (arg === "--pairs") {
		const armA = nextArg();
		const armB = nextArg();
		if (!isSafeIdentifier(armA) || !isSafeIdentifier(armB)) {
			throw new Error("--pairs requires two valid arm names: --pairs <armA> <armB>.");
		}
		state.pairs = [armA, armB];
		return true;
	}
	if (arg === "--notes") {
		const arm = nextArg();
		if (!isSafeIdentifier(arm)) {
			throw new Error("--notes requires a valid arm name: --notes <arm>.");
		}
		state.notesArm = arm;
		return true;
	}
	return false;
}

function parseRubric(evalDir) {
	const filePath = join(evalDir, "rubric.md");
	if (!existsSync(filePath)) {
		throw new Error(`Missing rubric file: ${filePath}`);
	}
	const weights = [];
	const gates = [];
	const seenKeys = new Set();

	for (const rawLine of readFileSync(filePath, "utf8").split(/\r?\n/)) {
		const match = /^\s*[-*]\s+([a-zA-Z0-9_-]+)\s*\(([^)]+)\)\s*:\s*(.+?)\s*$/.exec(rawLine);
		if (!match) continue;
		const key = match[1];
		const tag = match[2].trim();
		const description = match[3];
		if (seenKeys.has(key)) {
			throw new Error(`Duplicate rubric key "${key}" in ${filePath}`);
		}
		seenKeys.add(key);

		if (/^gate$/i.test(tag)) {
			gates.push({ key, description });
			continue;
		}
		const weightMatch = /^w(\d+(?:\.\d+)?)$/i.exec(tag);
		if (weightMatch) {
			const weight = Number(weightMatch[1]);
			if (!(weight > 0)) {
				throw new Error(`Rubric weight for "${key}" must be positive.`);
			}
			weights.push({ key, weight, description });
			continue;
		}
		throw new Error(`Unsupported rubric tag "(${tag})" for "${key}"; expected "(wN)" or "(gate)".`);
	}

	if (weights.length === 0 && gates.length === 0) {
		throw new Error(`No rubric criteria found in ${filePath}; expected "- key (wN): ..." or "- key (gate): ...".`);
	}
	return { weights, gates };
}

function readTokenCount(tokPath) {
	if (!existsSync(tokPath)) return null;
	const raw = readFileSync(tokPath, "utf8").trim();
	if (!raw) return null;
	if (/^\d+$/.test(raw)) return Number(raw);
	const parsed = readJsonIfValid(tokPath);
	if (typeof parsed === "number" && Number.isFinite(parsed)) return parsed;
	if (parsed && typeof parsed === "object") {
		const candidate = parsed.tokens ?? parsed.totalTokens ?? parsed.outputTokens;
		if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
	}
	return null;
}

function countWords(text) {
	const trimmed = text.trim();
	if (!trimmed) return 0;
	return trimmed.split(/\s+/).length;
}

function mean(values) {
	if (values.length === 0) return 0;
	return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function round(value, digits = 2) {
	if (value === null || !Number.isFinite(value)) return null;
	const factor = 10 ** digits;
	return Math.round(value * factor) / factor;
}

function pairedConfidenceInterval(deltas) {
	const n = deltas.length;
	if (n === 0) {
		return {
			n: 0,
			meanDelta: null,
			meanAbsDelta: null,
			sd: null,
			se: null,
			halfWidth95: null,
			lower95: null,
			upper95: null,
		};
	}
	const meanDelta = mean(deltas);
	const meanAbsDelta = mean(deltas.map((value) => Math.abs(value)));
	if (n < 2) {
		return {
			n,
			meanDelta: round(meanDelta),
			meanAbsDelta: round(meanAbsDelta),
			sd: null,
			se: null,
			halfWidth95: null,
			lower95: null,
			upper95: null,
		};
	}
	const variance = deltas.reduce((sum, value) => sum + (value - meanDelta) ** 2, 0) / (n - 1);
	const sd = Math.sqrt(variance);
	const se = sd / Math.sqrt(n);
	const halfWidth = tCritical95(n - 1) * se;
	return {
		n,
		meanDelta: round(meanDelta),
		meanAbsDelta: round(meanAbsDelta),
		sd: round(sd),
		se: round(se),
		halfWidth95: round(halfWidth),
		lower95: round(meanDelta - halfWidth),
		upper95: round(meanDelta + halfWidth),
	};
}

function sortArmsByRole(armSet) {
	const rank = (arm) => {
		if (arm === "control") return 0;
		if (arm === "candidate") return 1;
		if (arm === "aa") return 2;
		if (arm === "no-skill") return 3;
		if (arm.startsWith("ablation-")) return 4;
		return 5;
	};
	return [...armSet].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function listPairedJudgeEntries(judgePairsDir) {
	if (!existsSync(judgePairsDir)) return { entries: [], unrecognized: [] };
	const entries = [];
	const unrecognized = [];
	for (const entry of readdirSync(judgePairsDir)) {
		if (!entry.endsWith(".json") || entry.endsWith(".meta.json")) continue;
		const parsed = parseJudgeFilename(entry, 3);
		if (!parsed) {
			unrecognized.push(join(judgePairsDir, entry));
			continue;
		}
		entries.push({
			entry,
			full: join(judgePairsDir, entry),
			stem: parsed.stem,
			dispatchId: parsed.parts[0],
			judge: parsed.parts[1],
			arm: parsed.parts[2],
			taskNum: parsed.taskNum,
			repNum: parsed.repNum,
		});
	}
	return { entries, unrecognized };
}

function listIndependentJudgeEntries(judgeDir) {
	if (!existsSync(judgeDir)) return [];
	const entries = [];
	for (const entry of readdirSync(judgeDir)) {
		const parsed = parseJudgeFilename(entry, 2);
		if (!parsed) continue;
		entries.push({
			full: join(judgeDir, entry),
			judge: parsed.parts[0],
			arm: parsed.parts[1],
			taskNum: parsed.taskNum,
			repNum: parsed.repNum,
		});
	}
	return entries;
}

function resolveCohortAndSchedule(evalDir, set, explicitJudges, explicitReps, liveTasks) {
	const setRoot = join(evalDir, "out", set);
	const manifest = readJsonIfValid(join(setRoot, "manifest.json"));
	const genDir = join(setRoot, "gen");
	const codeGradeDir = join(setRoot, "code-grade");
	const judgeDir = join(setRoot, "judge");

	const hasManifestReps = typeof manifest?.reps === "number" && Number.isInteger(manifest.reps) && manifest.reps >= 1;
	if (hasManifestReps && explicitReps !== undefined && explicitReps !== manifest.reps) {
		throw new Error(`CLI --reps (${explicitReps}) conflicts with manifest.reps (${manifest.reps}).`);
	}

	const manifestHasTaskSchedule =
		manifest && (typeof manifest.tasksCount === "number" || Array.isArray(manifest.taskDigests));
	const expectedTasksCount =
		typeof manifest?.tasksCount === "number" && manifest.tasksCount >= 0
			? manifest.tasksCount
			: Array.isArray(manifest?.taskDigests)
				? manifest.taskDigests.length
				: liveTasks.length;

	let taskDriftDetected = false;
	const driftedTaskIndices = new Set();
	const effectiveTasks = [];
	if (manifestHasTaskSchedule) {
		if (liveTasks.length !== expectedTasksCount) {
			taskDriftDetected = true;
		}
		for (let i = 0; i < expectedTasksCount; i++) {
			const live = liveTasks[i];
			const expected = manifest.taskDigests?.[i];
			const drifted =
				!live ||
				(expected && (live.id !== expected.id || live.digest !== expected.digest)) ||
				liveTasks.length !== expectedTasksCount;
			if (drifted) {
				taskDriftDetected = true;
				driftedTaskIndices.add(i + 1);
			}
			effectiveTasks.push(
				live ?? {
					index: i + 1,
					id: expected?.id ?? `t${i + 1}`,
					prompt: "",
					digest: expected?.digest ?? null,
				},
			);
		}
	} else {
		effectiveTasks.push(...liveTasks);
	}

	const hasManifestArms = Array.isArray(manifest?.arms) && manifest.arms.length > 0;
	const hasManifestJudges = Array.isArray(manifest?.judges);
	const arms = new Set(hasManifestArms ? manifest.arms : []);
	const judges = new Set(hasManifestJudges ? manifest.judges : explicitJudges);
	let maxRep = 0;

	const ignoredExtraArtifacts = [];
	const recordIfOutOfSchedule = (file, arm, taskNum, repNum, judgeName) => {
		if (
			(hasManifestArms && !arms.has(arm)) ||
			(hasManifestJudges && judgeName && !judges.has(judgeName)) ||
			taskNum < 1 ||
			taskNum > effectiveTasks.length ||
			(hasManifestReps && repNum > manifest.reps)
		) {
			ignoredExtraArtifacts.push(file);
			return true;
		}
		return false;
	};

	if (existsSync(genDir)) {
		for (const entry of readdirSync(genDir)) {
			const match = /^([a-zA-Z0-9._-]+)\.t(\d+)\.r(\d+)\.txt$/.exec(entry);
			if (!match) continue;
			const [, arm, taskStr, repStr] = match;
			const full = join(genDir, entry);
			if (!recordIfOutOfSchedule(full, arm, Number(taskStr), Number(repStr))) {
				if (!hasManifestArms) arms.add(arm);
				maxRep = Math.max(maxRep, Number(repStr));
			}
		}
	}

	const judgePairsDir = join(setRoot, "judge-pairs");
	const allJudgeEntries = [
		...listIndependentJudgeEntries(judgeDir),
		...listPairedJudgeEntries(judgePairsDir).entries,
	];
	for (const item of allJudgeEntries) {
		if (!recordIfOutOfSchedule(item.full, item.arm, item.taskNum, item.repNum, item.judge)) {
			if (!hasManifestJudges) judges.add(item.judge);
			if (!hasManifestArms) arms.add(item.arm);
			maxRep = Math.max(maxRep, item.repNum);
		}
	}

	if (existsSync(codeGradeDir)) {
		const codeGradeRetired = manifest !== null && manifest.hasCodeGrader !== true;
		for (const entry of readdirSync(codeGradeDir)) {
			const match = /^([a-zA-Z0-9._-]+)\.t(\d+)\.r(\d+)\.json$/.exec(entry);
			if (!match) continue;
			const [, arm, taskStr, repStr] = match;
			const full = join(codeGradeDir, entry);
			if (codeGradeRetired) {
				ignoredExtraArtifacts.push(full);
			} else {
				recordIfOutOfSchedule(full, arm, Number(taskStr), Number(repStr));
			}
		}
	}

	if (!hasManifestArms) {
		for (const arm of parseNonCommentLines(join(evalDir, "arms.txt"))) {
			if (isSafeIdentifier(arm)) arms.add(arm);
		}
	}

	const resolvedArms = sortArmsByRole(arms);
	const resolvedJudges = [...judges].sort();
	assertNoCaseCollisions(resolvedArms, "arm");
	assertNoCaseCollisions(resolvedJudges, "judge");
	const reps = hasManifestReps ? manifest.reps : (explicitReps ?? Math.max(1, maxRep));
	return {
		manifest,
		setRoot,
		genDir,
		codeGradeDir,
		judgeDir,
		tasks: effectiveTasks,
		taskDriftDetected,
		driftedTaskIndices,
		arms: resolvedArms,
		judges: resolvedJudges,
		reps,
		ignoredExtraArtifacts,
	};
}

function validateFullJudgment(parsed, rubric) {
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return "Judgment must be a JSON object";
	}
	for (const criterion of rubric.weights) {
		const val = parsed.scores?.[criterion.key];
		if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 100) {
			return `Missing or invalid score for "${criterion.key}"`;
		}
	}
	for (const gate of rubric.gates) {
		if (typeof parsed.gates?.[gate.key] !== "boolean") {
			return `Missing or non-boolean gate "${gate.key}"`;
		}
	}
	return null;
}

function computeWeightedScore(scores, weights) {
	if (weights.length === 0) return 100;
	let weightedSum = 0;
	let weightTotal = 0;
	for (const criterion of weights) {
		weightedSum += scores[criterion.key] * criterion.weight;
		weightTotal += criterion.weight;
	}
	return weightTotal > 0 ? weightedSum / weightTotal : 0;
}

function readAdmittedGeneration(
	evalDir,
	genDir,
	set,
	manifest,
	fullManifest,
	runnerDrifted,
	driftedTaskIndices,
	arm,
	task,
	rep,
	staleArtifacts,
) {
	const genPath = join(genDir, `${arm}.t${task.index}.r${rep}.txt`);
	const metaPath = join(genDir, `${arm}.t${task.index}.r${rep}.meta.json`);
	const meta = readJsonIfValid(metaPath);
	const drifted = runnerDrifted || driftedTaskIndices.has(task.index);

	let matchesCurrentCell = false;
	if (fullManifest && !drifted && meta) {
		const expectedArmDigest = manifest.armDigests?.[arm];
		const currentArmDigest = hashDirectory(join(evalDir, "arms", arm));
		const expectedTaskDigest = manifest.taskDigests?.find((item) => item.index === task.index)?.digest;
		matchesCurrentCell = Boolean(
			cellSidecarMatches(meta, { set, arm, taskIndex: task.index, taskDigest: expectedTaskDigest, rep }, true) &&
				(!manifest.cohortId || meta.cohortId === manifest.cohortId) &&
				meta.armDigest === expectedArmDigest &&
				expectedArmDigest === currentArmDigest &&
				meta.taskDigest === expectedTaskDigest &&
				expectedTaskDigest === task.digest &&
				meta.runnerDigest === manifest.runnerDigest,
		);
	}

	const returnStale = () => {
		staleArtifacts.push({ kind: "generation", arm, task: task.index, rep, file: genPath });
		return { present: false, stale: true, pending: false, recordedFailure: false, text: null, genDigest: null, path: genPath };
	};

	if (!existsSync(genPath)) {
		if (fullManifest) {
			if (matchesCurrentCell && meta.status === "failed") {
				return { present: false, stale: false, pending: false, recordedFailure: true, text: null, genDigest: null, path: genPath };
			}
			const isStaleMeta = Boolean(meta && !(matchesCurrentCell && meta.status === "pending"));
			if (isStaleMeta) return returnStale();
			return { present: false, stale: false, pending: true, recordedFailure: false, text: null, genDigest: null, path: genPath };
		}
		if (meta && !cellSidecarMatches(meta, { set, arm, taskIndex: task.index, taskDigest: task.digest, rep }, false)) {
			return returnStale();
		}
		if (meta?.status === "pending") {
			return { present: false, stale: false, pending: true, recordedFailure: false, text: null, genDigest: null, path: genPath };
		}
		return { present: false, stale: false, pending: false, recordedFailure: true, text: null, genDigest: null, path: genPath };
	}

	if (drifted) return returnStale();

	const text = readFileSync(genPath, "utf8");
	const genDigest = sha256Text(text);

	if (fullManifest) {
		if (!matchesCurrentCell || (meta.status && meta.status !== "completed") || meta.genDigest !== genDigest) {
			return returnStale();
		}
	} else if (meta) {
		const legacyValid =
			(!meta.status || meta.status === "completed") &&
			cellSidecarMatches(meta, { set, arm, taskIndex: task.index, taskDigest: task.digest, rep }, false);
		if (!legacyValid) return returnStale();
	}
	return { present: true, stale: false, pending: false, recordedFailure: false, text, genDigest, path: genPath };
}

function readAdmittedCodeGrade(
	evalDir,
	codeGradeDir,
	set,
	manifest,
	fullManifest,
	currentRubricDigest,
	rubricDrifted,
	arm,
	task,
	rep,
	genDigest,
	missingCodeGrades,
	invalidCodeGrades,
	staleArtifacts,
) {
	if (manifest !== null && manifest.hasCodeGrader !== true) {
		return { required: false, valid: true, data: null };
	}
	const taskIndex = task.index;
	const codeGradePath = join(codeGradeDir, `${arm}.t${taskIndex}.r${rep}.json`);
	const codeGradeMetaPath = join(codeGradeDir, `${arm}.t${taskIndex}.r${rep}.meta.json`);
	const graderPath = join(evalDir, "grader.mjs");
	const currentGraderDigest = existsSync(graderPath) ? sha256Text(readFileSync(graderPath, "utf8")) : null;
	const requireCodeGrade = manifest?.hasCodeGrader === true;

	if (requireCodeGrade && fullManifest && (!currentGraderDigest || currentGraderDigest !== manifest.graderDigest)) {
		staleArtifacts.push({ kind: "grader", arm, task: taskIndex, rep, file: graderPath });
		invalidCodeGrades.push({
			arm,
			task: taskIndex,
			rep,
			file: codeGradePath,
			reason: "Live grader.mjs missing or changed since manifest generation",
		});
		return { required: true, valid: false, data: null };
	}

	const codeGradeData = readJsonWithDigest(codeGradePath);
	if (!codeGradeData.exists) {
		if (requireCodeGrade) {
			missingCodeGrades.push({ arm, task: taskIndex, rep, expectedFile: codeGradePath });
		}
		return { required: requireCodeGrade, valid: !requireCodeGrade, data: null };
	}

	const parsed = codeGradeData.parsed;
	const validationError = parsed ? validateGradeData(parsed) : "Malformed JSON";
	if (validationError) {
		invalidCodeGrades.push({ arm, task: taskIndex, rep, file: codeGradePath, reason: validationError });
		return { required: requireCodeGrade, valid: false, data: null };
	}

	if (fullManifest || manifest?.graderDigest || existsSync(codeGradeMetaPath)) {
		const meta = readJsonIfValid(codeGradeMetaPath);
		const expectedGraderDigest = manifest?.graderDigest ?? currentGraderDigest;
		const expectedRubricDigest = manifest?.rubricDigest ?? currentRubricDigest;
		const matches = Boolean(
			meta &&
				cellSidecarMatches(meta, { set, arm, taskIndex, taskDigest: task.digest, rep }, fullManifest) &&
				(!fullManifest || !manifest?.cohortId || meta.cohortId === manifest.cohortId) &&
				!rubricDrifted &&
				(!expectedGraderDigest ||
					(meta.graderDigest === expectedGraderDigest &&
						(!currentGraderDigest || meta.graderDigest === currentGraderDigest))) &&
				(!genDigest || meta.genDigest === genDigest) &&
				(!meta.gradeDigest ? !fullManifest : meta.gradeDigest === codeGradeData.digest) &&
				(!expectedRubricDigest ||
					(meta.rubricDigest ? meta.rubricDigest === expectedRubricDigest : !fullManifest)),
		);
		if (!matches) {
			staleArtifacts.push({ kind: "code-grade", arm, task: taskIndex, rep, file: codeGradePath });
			invalidCodeGrades.push({
				arm,
				task: taskIndex,
				rep,
				file: codeGradePath,
				reason: "Stale or missing code-grade sidecar",
			});
			return { required: requireCodeGrade, valid: false, data: null };
		}
	}

	return { required: requireCodeGrade, valid: true, data: parsed };
}

function getCodeFailedGates(codeGrade, rubric) {
	const codeFailedGates = new Set();
	if (codeGrade?.gates && typeof codeGrade.gates === "object") {
		for (const gate of rubric.gates) {
			if (codeGrade.gates[gate.key] === false) {
				codeFailedGates.add(gate.key);
			}
		}
	}
	return codeFailedGates;
}

function evaluateJudgmentRecord({ parsed, codeGrade, rubric, judge, taskIndex, rep }) {
	const codeFailedGates = getCodeFailedGates(codeGrade, rubric);
	const effectiveScores = { ...parsed.scores };
	if (codeGrade?.scores && typeof codeGrade.scores === "object") {
		for (const criterion of rubric.weights) {
			const cgVal = codeGrade.scores[criterion.key];
			if (typeof cgVal === "number" && Number.isFinite(cgVal) && cgVal >= 0 && cgVal <= 100) {
				effectiveScores[criterion.key] = cgVal;
			}
		}
	}
	const weighted = computeWeightedScore(effectiveScores, rubric.weights);
	const failedGates = [];
	let cellPassedAllGates = codeFailedGates.size === 0;
	for (const gate of rubric.gates) {
		const passed = !codeFailedGates.has(gate.key) && parsed.gates[gate.key] === true;
		if (!passed) {
			cellPassedAllGates = false;
			failedGates.push(gate.key);
		}
	}
	let noteEntry = null;
	if (typeof parsed.notes === "string" && parsed.notes.trim()) {
		noteEntry = {
			task: taskIndex,
			rep,
			judge,
			score: round(weighted),
			failedGates,
			notes: parsed.notes.trim(),
		};
	} else if (failedGates.length > 0) {
		noteEntry = {
			task: taskIndex,
			rep,
			judge,
			score: round(weighted),
			failedGates,
			notes: "(no judge notes)",
		};
	}
	return { weighted, effectiveScores, failedGates, cellPassedAllGates, noteEntry };
}

function validateJudgmentArtifact({
	setRoot,
	set,
	judge,
	arm,
	task,
	rep,
	genDigest,
	rubric,
	rubricDrifted,
	expectedRubricDigest,
	requireAllProvenance,
	requirePaired = false,
	expectedDispatchId = undefined,
	judgePath,
	judgeMetaPath,
	admittedGens,
}) {
	const judgeData = readJsonWithDigest(judgePath);
	if (!judgeData.exists) {
		return { status: "missing", expectedFile: judgePath };
	}
	const parsed = judgeData.parsed;
	const judgeDigest = judgeData.digest;
	const judgeMeta = readJsonIfValid(judgeMetaPath);
	const expectedProvenance = {
		set,
		judge,
		arm,
		taskIndex: task.index,
		taskDigest: task.digest,
		rep,
		genDigest,
		...(expectedRubricDigest ? { rubricDigest: expectedRubricDigest } : {}),
	};
	const metaProvErr = judgeMeta
		? validateJudgmentProvenance(judgeMeta, expectedProvenance, { requireAll: requireAllProvenance })
		: null;
	const payloadProvErr = parsed
		? validateJudgmentProvenance(parsed, expectedProvenance, { requireAll: requireAllProvenance })
		: null;
	const metaOk =
		!(requireAllProvenance || judgeMeta) ||
		Boolean(
			judgeMeta &&
				!rubricDrifted &&
				!metaProvErr &&
				(requireAllProvenance
					? judgeMeta.judgeDigest === judgeDigest
					: !judgeMeta.judgeDigest || judgeMeta.judgeDigest === judgeDigest),
		);
	const payloadProvenanceOk = parsed === null || !payloadProvErr;
	let staleReason =
		!metaOk || !payloadProvenanceOk
			? (payloadProvErr ?? metaProvErr ?? (judgeMeta ? "Stale judgment sidecar" : "Missing judgment provenance sidecar"))
			: null;
	let pairedOpponentArm = judgeMeta?.opponentArm ?? parsed?.opponentArm ?? null;
	if (!staleReason) {
		const pairedCheck = verifyPairedDispatchFields(
			setRoot,
			parsed,
			judgeMeta,
			{
				set,
				arm,
				taskIndex: task.index,
				taskDigest: task.digest,
				rep,
				genDigest,
				rubricDigest: expectedRubricDigest ?? null,
			},
			(oppArm) => admittedGens.get(`${oppArm}:${task.index}:${rep}`)?.genDigest ?? null,
			{ requirePaired, expectedDispatchId },
		);
		if (!pairedCheck.ok) {
			staleReason = pairedCheck.reason;
		} else if (pairedCheck.opponentArm) {
			pairedOpponentArm = pairedCheck.opponentArm;
		}
	}
	if (staleReason) {
		return { status: "stale", file: judgePath, reason: staleReason, parsed, judgeMeta, opponentArm: pairedOpponentArm };
	}
	const validationError = parsed ? validateFullJudgment(parsed, rubric) : "Malformed JSON";
	if (validationError) {
		return { status: "invalid", file: judgePath, reason: validationError, parsed, judgeMeta, opponentArm: pairedOpponentArm };
	}
	return { status: "valid", file: judgePath, parsed, judgeMeta, judgeDigest, opponentArm: pairedOpponentArm };
}

function resolveTaskGateOutcome(hadKnownGateFailure, allRepsPassedAndComplete) {
	return hadKnownGateFailure ? "fail" : allRepsPassedAndComplete ? "pass" : "unknown";
}

function countComparableGateRegressions(tasks, baseOutcomes, otherOutcomes) {
	if (!baseOutcomes || !otherOutcomes) return 0;
	let regressions = 0;
	for (const task of tasks) {
		if (otherOutcomes.get(task.index) === "fail" && baseOutcomes.get(task.index) === "pass") {
			regressions++;
		}
	}
	return regressions;
}

function createArmAccumulator(judges, rubric) {
	return {
		trialWeightedScores: [],
		cellGatePasses: [],
		taskAllRepsPassed: [],
		taskGateOutcomes: new Map(),
		wordCounts: [],
		tokenCounts: [],
		judgeScores: new Map(judges.map((judge) => [judge, []])),
		criterionValues: new Map(rubric.weights.map((criterion) => [criterion.key, []])),
		gateValues: new Map(rubric.gates.map((gate) => [gate.key, []])),
		taskMeans: new Map(),
		taskCalibration: new Map(),
		notes: [],
		observedGenerations: 0,
		staleGenerationsCount: 0,
		pendingGenerationsCount: 0,
		missingJudgmentUnits: 0,
		missingOrInvalidCodeGrades: 0,
		observedGateFailures: 0,
		passedTasksCount: 0,
	};
}

function recordCellMissingGen(acc, expectedJudgeUnits, judges, rubric, { stale = false, pending = false } = {}) {
	acc.wordCounts.push(0);
	acc.cellGatePasses.push(0);
	if (stale) {
		acc.staleGenerationsCount++;
	} else if (pending) {
		acc.pendingGenerationsCount++;
	} else {
		acc.observedGateFailures++;
	}
	for (let unit = 0; unit < expectedJudgeUnits; unit++) {
		acc.trialWeightedScores.push(0);
		for (const criterion of rubric.weights) acc.criterionValues.get(criterion.key).push(0);
		for (const gate of rubric.gates) acc.gateValues.get(gate.key).push(0);
	}
	for (const judge of judges) acc.judgeScores.get(judge).push(0);
}

function recordEvalIntoAcc(acc, evalRes, judge, rubric) {
	acc.trialWeightedScores.push(evalRes.weighted);
	acc.judgeScores.get(judge)?.push(evalRes.weighted);
	for (const criterion of rubric.weights) {
		acc.criterionValues.get(criterion.key).push(evalRes.effectiveScores[criterion.key]);
	}
	for (const gate of rubric.gates) {
		acc.gateValues.get(gate.key).push(evalRes.failedGates.includes(gate.key) ? 0 : 1);
	}
	if (evalRes.noteEntry) {
		acc.notes.push(evalRes.noteEntry);
	}
}

function finalizeArmAccumulator(acc, tasks, reps, judges, rubric) {
	const perJudgeMean = {};
	const populatedJudgeMeans = [];
	for (const judge of judges) {
		const values = acc.judgeScores.get(judge) ?? [];
		if (values.length > 0) {
			const m = mean(values);
			perJudgeMean[judge] = round(m);
			populatedJudgeMeans.push(m);
		} else {
			perJudgeMean[judge] = null;
		}
	}
	const byCriterion = {};
	for (const criterion of rubric.weights) {
		const vals = acc.criterionValues.get(criterion.key) ?? [];
		byCriterion[criterion.key] = { weight: criterion.weight, mean: vals.length > 0 ? round(mean(vals)) : null };
	}
	for (const gate of rubric.gates) {
		const vals = acc.gateValues.get(gate.key) ?? [];
		byCriterion[gate.key] = { gate: true, passRate: vals.length > 0 ? round(mean(vals)) : null };
	}
	const rawPassAllK = tasks.length > 0 ? acc.passedTasksCount / tasks.length : 0;
	const unknownGateTasksCount = [...acc.taskGateOutcomes.values()].filter((outcome) => outcome === "unknown").length;
	const coverage = {
		observedGenerations: acc.observedGenerations,
		expectedGenerations: tasks.length * reps,
		staleGenerationsCount: acc.staleGenerationsCount,
		pendingGenerationsCount: acc.pendingGenerationsCount,
		tokenCount: acc.tokenCounts.length,
		missingJudgmentUnits: acc.missingJudgmentUnits,
		missingOrInvalidCodeGrades: acc.missingOrInvalidCodeGrades,
		observedGateFailures: acc.observedGateFailures,
		passedTasksCount: acc.passedTasksCount,
		unknownGateTasksCount,
		totalTasksCount: tasks.length,
		rawPassAllK,
	};
	const summary = {
		meanScore: acc.trialWeightedScores.length > 0 ? round(mean(acc.trialWeightedScores)) : null,
		passAt1: acc.cellGatePasses.length > 0 ? round(mean(acc.cellGatePasses)) : null,
		passAllK: acc.taskAllRepsPassed.length > 0 ? round(rawPassAllK) : null,
		rawPassAllK: acc.taskAllRepsPassed.length > 0 ? rawPassAllK : null,
		passedTasksCount: acc.passedTasksCount,
		totalTasksCount: tasks.length,
		meanWords: acc.wordCounts.length > 0 ? round(mean(acc.wordCounts), 1) : null,
		meanTokens: acc.tokenCounts.length > 0 ? round(mean(acc.tokenCounts), 1) : null,
		perJudgeMean,
		interJudgeGap:
			populatedJudgeMeans.length >= 2
				? round(Math.max(...populatedJudgeMeans) - Math.min(...populatedJudgeMeans))
				: 0,
		byCriterion,
	};
	return { summary, coverage };
}

function loadPairedBlindComparisons({
	setRoot,
	genDir,
	set,
	rubric,
	rubricDrifted,
	expectedRubricDigest,
	tasks,
	reps,
	arms,
	judges,
	baselineArm,
	armsWithIndependentFiles,
	admittedGens,
	admittedCodeGrades,
	staleArtifacts,
	invalidJudgments,
	missingJudgments,
	disagreements,
	ignoredExtraArtifacts,
}) {
	const judgePairsDir = join(setRoot, "judge-pairs");
	const byOtherArm = new Map();
	if (!existsSync(judgePairsDir)) {
		return { hasAnyPairedFiles: false, byOtherArm };
	}

	const armsSet = new Set(arms);
	const judgesSet = new Set(judges);
	const taskByIndex = new Map(tasks.map((task) => [task.index, task]));
	const dispatchCache = new Map();
	const getDispatchKey = (dispatchId) => {
		if (!dispatchCache.has(dispatchId)) {
			const dispatch = loadVerifiedDispatchRecord(setRoot, dispatchId);
			const valid =
				dispatch &&
				dispatch.set === set &&
				(dispatch.rubricDigest ?? "") === (expectedRubricDigest ?? "")
					? dispatch
					: null;
			dispatchCache.set(dispatchId, valid);
		}
		return dispatchCache.get(dispatchId);
	};

	const expectedJudgeUnits = Math.max(1, judges.length);
	// compArm -> cellJudgeKey -> dispatchId -> { baselineEntry?, otherEntry?, files: [] }
	const entriesByCompAndCell = new Map();
	const { entries: pairedEntries, unrecognized } = listPairedJudgeEntries(judgePairsDir);
	for (const extraPath of unrecognized) {
		ignoredExtraArtifacts.push(extraPath);
	}
	let hasAnyPairedFiles = false;

	for (const item of pairedEntries) {
		const { stem, dispatchId, judge, arm, taskNum: taskIndex, repNum: rep, full: fullPath } = item;
		if (!armsSet.has(arm) || !judgesSet.has(judge) || taskIndex < 1 || taskIndex > tasks.length || rep < 1 || rep > reps) {
			ignoredExtraArtifacts.push(fullPath);
			continue;
		}
		hasAnyPairedFiles = true;
		const task = taskByIndex.get(taskIndex);
		const gen = admittedGens.get(`${arm}:${taskIndex}:${rep}`);
		const metaPath = join(judgePairsDir, `${stem}.t${taskIndex}.r${rep}.meta.json`);
		const dispatchKey = getDispatchKey(dispatchId);
		const dispatchItem = dispatchKey?.items.find((it) => it && it.taskIndex === taskIndex && it.rep === rep);

		let result;
		if (!gen?.present) {
			const rawMeta = readJsonIfValid(metaPath);
			const rawJson = readJsonIfValid(fullPath);
			result = {
				status: "stale",
				file: fullPath,
				reason: "Missing or stale generation",
				parsed: rawJson,
				judgeMeta: rawMeta,
				opponentArm: rawMeta?.opponentArm ?? rawJson?.opponentArm ?? null,
			};
		} else {
			result = validateJudgmentArtifact({
				setRoot,
				set,
				judge,
				arm,
				task,
				rep,
				genDigest: gen.genDigest,
				rubric,
				rubricDrifted,
				expectedRubricDigest,
				requireAllProvenance: true,
				requirePaired: true,
				expectedDispatchId: dispatchId,
				judgePath: fullPath,
				judgeMetaPath: metaPath,
				admittedGens,
			});
		}

		let compOtherArm = null;
		if (dispatchItem) {
			const optArms = [dispatchItem.optionA?.arm, dispatchItem.optionB?.arm];
			if (optArms.includes(baselineArm)) {
				compOtherArm = optArms[0] === baselineArm ? optArms[1] : optArms[0];
			}
		} else if (arm !== baselineArm && (result.opponentArm === baselineArm || !result.opponentArm)) {
			compOtherArm = arm;
		} else if (arm === baselineArm && result.opponentArm) {
			compOtherArm = result.opponentArm;
		}

		if (result.status === "stale") {
			staleArtifacts.push({ kind: "paired-judgment", dispatchId, judge, arm, task: taskIndex, rep, file: fullPath });
		} else if (result.status === "invalid") {
			invalidJudgments.push({ judge, arm, task: taskIndex, rep, file: fullPath, reason: result.reason });
		}

		if (!compOtherArm || compOtherArm === baselineArm || !armsSet.has(compOtherArm)) {
			if (result.status === "valid") {
				staleArtifacts.push({ kind: "paired-judgment", dispatchId, judge, arm, task: taskIndex, rep, file: fullPath });
			}
			continue;
		}

		if (!entriesByCompAndCell.has(compOtherArm)) entriesByCompAndCell.set(compOtherArm, new Map());
		const compCells = entriesByCompAndCell.get(compOtherArm);
		const cellJudgeKey = `${taskIndex}:${rep}:${judge}`;
		if (!compCells.has(cellJudgeKey)) compCells.set(cellJudgeKey, new Map());
		const byDispatch = compCells.get(cellJudgeKey);
		if (!byDispatch.has(dispatchId)) {
			byDispatch.set(dispatchId, { baselineEntry: null, otherEntry: null, files: [] });
		}
		const bucket = byDispatch.get(dispatchId);
		bucket.files.push({ arm, file: fullPath, result });
		if (arm === baselineArm) bucket.baselineEntry = result;
		else bucket.otherEntry = result;
	}

	for (const otherArm of arms) {
		if (otherArm === baselineArm) continue;
		const compCells = entriesByCompAndCell.get(otherArm);
		if (!compCells || compCells.size === 0) continue;

		const baselineAcc = createArmAccumulator(judges, rubric);
		const otherAcc = createArmAccumulator(judges, rubric);
		const pairedDeltas = [];
		const ittDeltas = [];
		let observedCompletePairsCount = 0;
		let uncomparableTasks = 0;

		for (const task of tasks) {
			const baseTaskScores = [];
			const otherTaskScores = [];
			const taskPairDeltas = [];
			let baseAllRepsPassed = true;
			let otherAllRepsPassed = true;
			let baseHadKnownGateFailure = false;
			let otherHadKnownGateFailure = false;
			let allRepsBothMissing = true;
			let allRepsBothValid = judges.length > 0;
			let allObservedCellsValid = true;

			for (let rep = 1; rep <= reps; rep++) {
				const baseGen = admittedGens.get(`${baselineArm}:${task.index}:${rep}`);
				const otherGen = admittedGens.get(`${otherArm}:${task.index}:${rep}`);
				const baseCodeGradeRes = admittedCodeGrades.get(`${baselineArm}:${task.index}:${rep}`);
				const otherCodeGradeRes = admittedCodeGrades.get(`${otherArm}:${task.index}:${rep}`);
				const baseCodeFailedGates = getCodeFailedGates(baseCodeGradeRes?.data, rubric);
				const otherCodeFailedGates = getCodeFailedGates(otherCodeGradeRes?.data, rubric);

				if (baseGen?.present) {
					baselineAcc.observedGenerations++;
					baselineAcc.wordCounts.push(countWords(baseGen.text));
					const tok = readTokenCount(join(genDir, `${baselineArm}.t${task.index}.r${rep}.tok`));
					if (tok !== null) baselineAcc.tokenCounts.push(tok);
				} else {
					recordCellMissingGen(baselineAcc, expectedJudgeUnits, judges, rubric, {
						stale: Boolean(baseGen?.stale),
						pending: Boolean(baseGen?.pending),
					});
					for (let unit = 0; unit < expectedJudgeUnits; unit++) baseTaskScores.push(0);
					baseAllRepsPassed = false;
					if (baseGen?.recordedFailure) baseHadKnownGateFailure = true;
					allRepsBothValid = false;
				}
				if (otherGen?.present) {
					otherAcc.observedGenerations++;
					otherAcc.wordCounts.push(countWords(otherGen.text));
					const tok = readTokenCount(join(genDir, `${otherArm}.t${task.index}.r${rep}.tok`));
					if (tok !== null) otherAcc.tokenCounts.push(tok);
				} else {
					recordCellMissingGen(otherAcc, expectedJudgeUnits, judges, rubric, {
						stale: Boolean(otherGen?.stale),
						pending: Boolean(otherGen?.pending),
					});
					for (let unit = 0; unit < expectedJudgeUnits; unit++) otherTaskScores.push(0);
					otherAllRepsPassed = false;
					if (otherGen?.recordedFailure) otherHadKnownGateFailure = true;
					allRepsBothValid = false;
				}

				if (baseGen?.present && !baseCodeGradeRes?.valid) {
					baselineAcc.missingOrInvalidCodeGrades++;
					allRepsBothValid = false;
				}
				if (otherGen?.present && !otherCodeGradeRes?.valid) {
					otherAcc.missingOrInvalidCodeGrades++;
					allRepsBothValid = false;
				}

				const baseCellJudgeWeighted = [];
				const otherCellJudgeWeighted = [];
				const otherCellJudgeMap = {};
				let baseCellPassed = baseCodeFailedGates.size === 0;
				let otherCellPassed = otherCodeFailedGates.size === 0;
				let cellJudgmentsComplete = judges.length > 0 && Boolean(baseGen?.present) && Boolean(otherGen?.present);

				for (const judge of judges) {
					const byDispatch = compCells.get(`${task.index}:${rep}:${judge}`);
					if (!byDispatch || byDispatch.size === 0) {
						cellJudgmentsComplete = false;
						allRepsBothValid = false;
						if (baseGen?.present && !armsWithIndependentFiles.has(baselineArm)) {
							baselineAcc.missingJudgmentUnits++;
						}
						if (otherGen?.present && !armsWithIndependentFiles.has(otherArm)) {
							otherAcc.missingJudgmentUnits++;
							missingJudgments.push({
								judge,
								arm: otherArm,
								task: task.index,
								rep,
								expectedFile: join(judgePairsDir, `*__${judge}__${otherArm}.t${task.index}.r${rep}.json`),
							});
						}
						continue;
					}
					if (byDispatch.size > 1) {
						cellJudgmentsComplete = false;
						allRepsBothValid = false;
						for (const [dId, bucket] of byDispatch.entries()) {
							for (const f of bucket.files) {
								staleArtifacts.push({
									kind: "paired-judgment",
									dispatchId: dId,
									judge,
									arm: f.arm,
									task: task.index,
									rep,
									file: f.file,
								});
							}
						}
						baselineAcc.missingJudgmentUnits++;
						otherAcc.missingJudgmentUnits++;
						missingJudgments.push({
							judge,
							arm: otherArm,
							task: task.index,
							rep,
							expectedFile: join(judgePairsDir, `*__${judge}__${otherArm}.t${task.index}.r${rep}.json`),
							reason: `Conflicting blind dispatches for (${baselineArm}, ${otherArm}) t${task.index}.r${rep}`,
						});
						continue;
					}
					const [, bucket] = [...byDispatch.entries()][0];
					const bValid = bucket.baselineEntry?.status === "valid";
					const oValid = bucket.otherEntry?.status === "valid";
					if (!bValid || !oValid || !baseGen?.present || !otherGen?.present) {
						cellJudgmentsComplete = false;
						allRepsBothValid = false;
						if (!bValid && baseGen?.present) baselineAcc.missingJudgmentUnits++;
						if (!oValid && otherGen?.present) otherAcc.missingJudgmentUnits++;
						if (baseGen?.present && otherGen?.present) {
							missingJudgments.push({
								judge,
								arm: !oValid ? otherArm : baselineArm,
								task: task.index,
								rep,
								expectedFile: bucket.files[0]?.file ?? judgePairsDir,
								reason:
									(!oValid ? bucket.otherEntry?.reason : bucket.baselineEntry?.reason) ??
									"Incomplete blind judgment pair (missing opposite side)",
							});
						}
						continue;
					}
					const baseEval = evaluateJudgmentRecord({
						parsed: bucket.baselineEntry.parsed,
						codeGrade: baseCodeGradeRes?.data,
						rubric,
						judge,
						taskIndex: task.index,
						rep,
					});
					const otherEval = evaluateJudgmentRecord({
						parsed: bucket.otherEntry.parsed,
						codeGrade: otherCodeGradeRes?.data,
						rubric,
						judge,
						taskIndex: task.index,
						rep,
					});
					recordEvalIntoAcc(baselineAcc, baseEval, judge, rubric);
					recordEvalIntoAcc(otherAcc, otherEval, judge, rubric);
					baseTaskScores.push(baseEval.weighted);
					otherTaskScores.push(otherEval.weighted);
					baseCellJudgeWeighted.push(baseEval.weighted);
					otherCellJudgeWeighted.push(otherEval.weighted);
					otherCellJudgeMap[judge] = round(otherEval.weighted);
					taskPairDeltas.push(otherEval.weighted - baseEval.weighted);
					if (!baseEval.cellPassedAllGates) baseCellPassed = false;
					if (!otherEval.cellPassedAllGates) otherCellPassed = false;
				}

				if (baseGen?.stale || baseGen?.pending || otherGen?.stale || otherGen?.pending) {
					allRepsBothMissing = false;
					allObservedCellsValid = false;
				} else if (baseGen?.present || otherGen?.present) {
					allRepsBothMissing = false;
					if (!baseGen?.present || !otherGen?.present || !cellJudgmentsComplete || !baseCodeGradeRes?.valid || !otherCodeGradeRes?.valid) {
						allObservedCellsValid = false;
					}
				}

				if (otherCellJudgeWeighted.length >= 2 && !armsWithIndependentFiles.has(otherArm)) {
					const spread = Math.max(...otherCellJudgeWeighted) - Math.min(...otherCellJudgeWeighted);
					if (spread > 20) {
						disagreements.push({
							arm: otherArm,
							task: task.index,
							rep,
							spread: round(spread),
							scores: otherCellJudgeMap,
						});
					}
				}

				if (baseGen?.present) {
					if (cellJudgmentsComplete && baseCodeGradeRes?.valid) {
						baselineAcc.cellGatePasses.push(baseCellPassed ? 1 : 0);
						if (!baseCellPassed) {
							baseAllRepsPassed = false;
							baseHadKnownGateFailure = true;
							baselineAcc.observedGateFailures++;
						}
					} else {
						baselineAcc.cellGatePasses.push(0);
						baseAllRepsPassed = false;
						if (!baseCellPassed) {
							baseHadKnownGateFailure = true;
							baselineAcc.observedGateFailures++;
						}
					}
				}
				if (otherGen?.present) {
					if (cellJudgmentsComplete && otherCodeGradeRes?.valid) {
						otherAcc.cellGatePasses.push(otherCellPassed ? 1 : 0);
						if (!otherCellPassed) {
							otherAllRepsPassed = false;
							otherHadKnownGateFailure = true;
							otherAcc.observedGateFailures++;
						}
					} else {
						otherAcc.cellGatePasses.push(0);
						otherAllRepsPassed = false;
						if (!otherCellPassed) {
							otherHadKnownGateFailure = true;
							otherAcc.observedGateFailures++;
						}
					}
				}
			}

			if (baseTaskScores.length > 0) baselineAcc.taskMeans.set(task.index, mean(baseTaskScores));
			if (otherTaskScores.length > 0) otherAcc.taskMeans.set(task.index, mean(otherTaskScores));
			if (baseAllRepsPassed) baselineAcc.passedTasksCount++;
			if (otherAllRepsPassed) otherAcc.passedTasksCount++;
			baselineAcc.taskAllRepsPassed.push(baseAllRepsPassed ? 1 : 0);
			otherAcc.taskAllRepsPassed.push(otherAllRepsPassed ? 1 : 0);
			baselineAcc.taskGateOutcomes.set(task.index, resolveTaskGateOutcome(baseHadKnownGateFailure, baseAllRepsPassed));
			otherAcc.taskGateOutcomes.set(task.index, resolveTaskGateOutcome(otherHadKnownGateFailure, otherAllRepsPassed));

			if (allRepsBothValid) {
				observedCompletePairsCount++;
				const taskDelta = mean(taskPairDeltas);
				pairedDeltas.push(taskDelta);
				ittDeltas.push(taskDelta);
			} else if (allRepsBothMissing) {
				ittDeltas.push(0);
			} else if (baseTaskScores.length > 0 && otherTaskScores.length > 0 && allObservedCellsValid) {
				ittDeltas.push(mean(otherTaskScores) - mean(baseTaskScores));
			} else {
				uncomparableTasks++;
			}
		}

		const baselineFinal = finalizeArmAccumulator(baselineAcc, tasks, reps, judges, rubric);
		const otherFinal = finalizeArmAccumulator(otherAcc, tasks, reps, judges, rubric);
		const deltasForCi = otherArm === "aa" ? pairedDeltas : ittDeltas;
		const pairedCi = {
			...pairedConfidenceInterval(deltasForCi),
			observedPairs: observedCompletePairsCount,
			observedPairsCount: observedCompletePairsCount,
			uncomparableTasks,
		};
		byOtherArm.set(otherArm, {
			baselineAcc,
			otherAcc,
			baselineSummary: baselineFinal.summary,
			baselineCoverage: baselineFinal.coverage,
			otherSummary: otherFinal.summary,
			otherCoverage: otherFinal.coverage,
			pairedCi,
			observedCompletePairsCount,
			uncomparableTasks,
		});
	}

	return { hasAnyPairedFiles, byOtherArm };
}

function scoreEval(options) {
	const evalDir = resolve(options.evalDir);
	const liveTasks = parseTasksFile(evalDir, options.set);
	const rubric = parseRubric(evalDir);
	const currentRubricDigest = computeRubricDigest(evalDir);
	const explicitJudges = parseJudgesFile(evalDir);

	const resolved = resolveCohortAndSchedule(evalDir, options.set, explicitJudges, options.reps, liveTasks);
	const {
		manifest,
		setRoot,
		genDir,
		codeGradeDir,
		judgeDir,
		tasks,
		taskDriftDetected,
		driftedTaskIndices,
		arms,
		judges,
		reps,
		ignoredExtraArtifacts,
	} = resolved;
	const fullManifest = isFullManifest(manifest);
	const expectedJudgeUnits = Math.max(1, judges.length);

	const staleArtifacts = [];
	const rubricDrifted = Boolean(fullManifest && manifest.rubricDigest !== currentRubricDigest);
	if (rubricDrifted) {
		staleArtifacts.push({ kind: "rubric", file: join(evalDir, "rubric.md") });
	}
	const liveRunnerDigest =
		fullManifest && manifest.runner
			? computeRunnerDigest(evalDir, manifest.runner, Boolean(manifest.allowSlashCommands))
			: null;
	const runnerDrifted = Boolean(fullManifest && liveRunnerDigest !== manifest.runnerDigest);
	if (runnerDrifted) {
		staleArtifacts.push({ kind: "runner", file: join(evalDir, "runner.json") });
	}
	if (taskDriftDetected) {
		staleArtifacts.push({ kind: "tasks", file: join(evalDir, `${options.set}.txt`) });
	}

	const missingGenerations = [];
	const missingJudgments = [];
	const invalidJudgments = [];
	const missingCodeGrades = [];
	const invalidCodeGrades = [];
	const disagreements = [];
	const armSummaries = {};
	const armTaskMeans = new Map();
	const armNotes = new Map();
	const armCoverage = new Map();
	const independentSummaries = {};
	const independentCoverage = new Map();
	const independentTaskMeans = new Map();
	const independentTaskCalibration = new Map();
	const independentTaskGateOutcomes = new Map();

	const admittedGens = new Map();
	const admittedCodeGrades = new Map();
	for (const arm of arms) {
		for (const task of tasks) {
			for (let rep = 1; rep <= reps; rep++) {
				const cellKey = `${arm}:${task.index}:${rep}`;
				const gen = readAdmittedGeneration(
					evalDir,
					genDir,
					options.set,
					manifest,
					fullManifest,
					runnerDrifted,
					driftedTaskIndices,
					arm,
					task,
					rep,
					staleArtifacts,
				);
				admittedGens.set(cellKey, gen);
				if (!gen.present) {
					missingGenerations.push({
						arm,
						task: task.index,
						rep,
						expectedFile: gen.path,
						stale: Boolean(gen.stale),
						pending: Boolean(gen.pending),
					});
				} else {
					admittedCodeGrades.set(
						cellKey,
						readAdmittedCodeGrade(
							evalDir,
							codeGradeDir,
							options.set,
							manifest,
							fullManifest,
							currentRubricDigest,
							rubricDrifted,
							arm,
							task,
							rep,
							gen.genDigest,
							missingCodeGrades,
							invalidCodeGrades,
							staleArtifacts,
						),
					);
				}
			}
		}
	}

	const armsWithIndependentFiles = new Set();
	for (const item of listIndependentJudgeEntries(judgeDir)) {
		if (
			arms.includes(item.arm) &&
			judges.includes(item.judge) &&
			item.taskNum >= 1 &&
			item.taskNum <= tasks.length &&
			item.repNum >= 1 &&
			item.repNum <= reps
		) {
			armsWithIndependentFiles.add(item.arm);
		}
	}

	const baselineArm = arms.includes("control") ? "control" : arms[0];
	const pairedResults = loadPairedBlindComparisons({
		setRoot,
		genDir,
		set: options.set,
		rubric,
		rubricDrifted,
		expectedRubricDigest: manifest?.rubricDigest ?? currentRubricDigest,
		tasks,
		reps,
		arms,
		judges,
		baselineArm,
		armsWithIndependentFiles,
		admittedGens,
		admittedCodeGrades,
		staleArtifacts,
		invalidJudgments,
		missingJudgments,
		disagreements,
		ignoredExtraArtifacts,
	});
	const primaryCandidateArm = selectPrimaryCandidateArm(arms);
	const primaryPairedComp =
		(primaryCandidateArm ? pairedResults.byOtherArm.get(primaryCandidateArm) : undefined) ??
		[...pairedResults.byOtherArm.values()][0];

	for (const arm of arms) {
		if (!armsWithIndependentFiles.has(arm)) {
			if (arm === baselineArm && primaryPairedComp) {
				armSummaries[arm] = primaryPairedComp.baselineSummary;
				armCoverage.set(arm, primaryPairedComp.baselineCoverage);
				armTaskMeans.set(arm, primaryPairedComp.baselineAcc.taskMeans);
				armNotes.set(arm, primaryPairedComp.baselineAcc.notes);
				continue;
			}
			const pairedArmComp = pairedResults.byOtherArm.get(arm);
			if (pairedArmComp) {
				armSummaries[arm] = pairedArmComp.otherSummary;
				armCoverage.set(arm, pairedArmComp.otherCoverage);
				armTaskMeans.set(arm, pairedArmComp.otherAcc.taskMeans);
				armNotes.set(arm, pairedArmComp.otherAcc.notes);
				continue;
			}
		}

		const acc = createArmAccumulator(judges, rubric);

		for (const task of tasks) {
			const taskScores = [];
			let allRepsPassedForTask = true;
			let hadKnownGateFailure = false;
			let allRepsObservedAndValidForTask = judges.length > 0;

			for (let rep = 1; rep <= reps; rep++) {
				const gen = admittedGens.get(`${arm}:${task.index}:${rep}`);
				const tokPath = join(genDir, `${arm}.t${task.index}.r${rep}.tok`);

				if (!gen.present) {
					recordCellMissingGen(acc, expectedJudgeUnits, judges, rubric, {
						stale: Boolean(gen.stale),
						pending: Boolean(gen.pending),
					});
					for (let unit = 0; unit < expectedJudgeUnits; unit++) taskScores.push(0);
					allRepsPassedForTask = false;
					if (gen.recordedFailure) hadKnownGateFailure = true;
					allRepsObservedAndValidForTask = false;
					continue;
				}

				acc.observedGenerations++;
				acc.wordCounts.push(countWords(gen.text));
				const tokens = readTokenCount(tokPath);
				if (tokens !== null) acc.tokenCounts.push(tokens);

				const codeGradeResult = admittedCodeGrades.get(`${arm}:${task.index}:${rep}`);
				if (!codeGradeResult.valid) {
					acc.missingOrInvalidCodeGrades++;
					allRepsObservedAndValidForTask = false;
				}
				const codeGrade = codeGradeResult.data;
				const codeFailedGates = getCodeFailedGates(codeGrade, rubric);
				if (typeof codeGrade?.notes === "string" && codeGrade.notes.trim()) {
					acc.notes.push({
						task: task.index,
						rep,
						judge: "code-grade",
						score: null,
						failedGates: [...codeFailedGates],
						notes: codeGrade.notes.trim(),
					});
				}

				const cellJudgeWeighted = [];
				const cellJudgeMap = {};
				let cellPassedAllGates = codeFailedGates.size === 0;
				let cellJudgmentsValid = judges.length > 0;

				for (const judge of judges) {
					const judgeFile = `${judge}__${arm}.t${task.index}.r${rep}.json`;
					const judgePath = join(judgeDir, judgeFile);
					const judgeMetaPath = join(judgeDir, `${judge}__${arm}.t${task.index}.r${rep}.meta.json`);
					const expectedRubricDigest = manifest?.rubricDigest ?? currentRubricDigest;
					const validation = validateJudgmentArtifact({
						setRoot,
						set: options.set,
						judge,
						arm,
						task,
						rep,
						genDigest: gen.genDigest,
						rubric,
						rubricDrifted,
						expectedRubricDigest,
						requireAllProvenance: fullManifest,
						judgePath,
						judgeMetaPath,
						admittedGens,
					});
					if (validation.status === "missing") {
						missingJudgments.push({ judge, arm, task: task.index, rep, expectedFile: judgePath });
						acc.missingJudgmentUnits++;
						cellJudgmentsValid = false;
						allRepsObservedAndValidForTask = false;
						continue;
					}
					if (validation.status === "stale") {
						staleArtifacts.push({ kind: "judgment", judge, arm, task: task.index, rep, file: judgePath });
						missingJudgments.push({ judge, arm, task: task.index, rep, expectedFile: judgePath, reason: validation.reason });
						acc.missingJudgmentUnits++;
						cellJudgmentsValid = false;
						allRepsObservedAndValidForTask = false;
						continue;
					}
					if (validation.status === "invalid") {
						invalidJudgments.push({ judge, arm, task: task.index, rep, file: judgePath, reason: validation.reason });
						missingJudgments.push({ judge, arm, task: task.index, rep, expectedFile: judgePath, reason: validation.reason });
						acc.missingJudgmentUnits++;
						cellJudgmentsValid = false;
						allRepsObservedAndValidForTask = false;
						continue;
					}

					const evalRes = evaluateJudgmentRecord({
						parsed: validation.parsed,
						codeGrade,
						rubric,
						judge,
						taskIndex: task.index,
						rep,
					});
					recordEvalIntoAcc(acc, evalRes, judge, rubric);
					cellJudgeWeighted.push(evalRes.weighted);
					cellJudgeMap[judge] = round(evalRes.weighted);
					taskScores.push(evalRes.weighted);
					if (!evalRes.cellPassedAllGates) cellPassedAllGates = false;
				}

				if (cellJudgeWeighted.length >= 2) {
					const spread = Math.max(...cellJudgeWeighted) - Math.min(...cellJudgeWeighted);
					if (spread > 20) {
						disagreements.push({
							arm,
							task: task.index,
							rep,
							spread: round(spread),
							scores: cellJudgeMap,
						});
					}
				}

				if (judges.length === 0) {
					acc.missingJudgmentUnits++;
					acc.cellGatePasses.push(0);
					allRepsPassedForTask = false;
					allRepsObservedAndValidForTask = false;
				} else if (cellJudgmentsValid && codeGradeResult.valid) {
					acc.cellGatePasses.push(cellPassedAllGates ? 1 : 0);
					if (!cellPassedAllGates) {
						allRepsPassedForTask = false;
						hadKnownGateFailure = true;
						acc.observedGateFailures++;
					}
				} else {
					acc.cellGatePasses.push(0);
					allRepsPassedForTask = false;
					if (!cellPassedAllGates) {
						hadKnownGateFailure = true;
						acc.observedGateFailures++;
					}
				}
			}

			if (taskScores.length > 0) {
				const taskMean = mean(taskScores);
				acc.taskMeans.set(task.index, taskMean);
				if (allRepsObservedAndValidForTask) {
					acc.taskCalibration.set(task.index, taskMean);
				}
			}
			if (allRepsPassedForTask) acc.passedTasksCount++;
			acc.taskAllRepsPassed.push(allRepsPassedForTask ? 1 : 0);
			acc.taskGateOutcomes.set(task.index, resolveTaskGateOutcome(hadKnownGateFailure, allRepsPassedForTask));
		}

		const { summary, coverage } = finalizeArmAccumulator(acc, tasks, reps, judges, rubric);
		armTaskMeans.set(arm, acc.taskMeans);
		armNotes.set(arm, acc.notes);
		armCoverage.set(arm, coverage);
		armSummaries[arm] = summary;
		independentTaskMeans.set(arm, acc.taskMeans);
		independentTaskCalibration.set(arm, acc.taskCalibration);
		independentTaskGateOutcomes.set(arm, acc.taskGateOutcomes);
		independentCoverage.set(arm, coverage);
		independentSummaries[arm] = summary;
	}

	const independentControlMeans = independentTaskMeans.get("control");
	const pairedComparisons = {};
	const comparisonContexts = {};
	for (const arm of arms) {
		if (arm === baselineArm) continue;
		const pairedComp = pairedResults.byOtherArm.get(arm);
		if (pairedComp) {
			pairedComparisons[arm] = pairedComp.pairedCi;
			comparisonContexts[arm] = {
				source: "paired-blind",
				baselineSummary: pairedComp.baselineSummary,
				baselineCoverage: pairedComp.baselineCoverage,
				otherSummary: pairedComp.otherSummary,
				otherCoverage: pairedComp.otherCoverage,
				pairedCi: pairedComp.pairedCi,
				uncomparableTasks: pairedComp.uncomparableTasks,
				comparableGateRegressions: countComparableGateRegressions(
					tasks,
					pairedComp.baselineAcc.taskGateOutcomes,
					pairedComp.otherAcc.taskGateOutcomes,
				),
			};
			continue;
		}
		if (independentControlMeans) {
			const otherMeans = independentTaskMeans.get(arm);
			const sharedDeltas = [];
			for (const task of tasks) {
				const cVal = independentControlMeans.get(task.index);
				const oVal = otherMeans?.get(task.index);
				if (cVal !== undefined && oVal !== undefined) {
					sharedDeltas.push(oVal - cVal);
				}
			}
			pairedComparisons[arm] = pairedConfidenceInterval(sharedDeltas);
		}
		comparisonContexts[arm] = {
			source: "independent",
			baselineSummary: independentSummaries.control,
			baselineCoverage: independentCoverage.get("control"),
			otherSummary: independentSummaries[arm],
			otherCoverage: independentCoverage.get(arm),
			pairedCi: pairedComparisons[arm],
			uncomparableTasks: 0,
			comparableGateRegressions: countComparableGateRegressions(
				tasks,
				independentTaskGateOutcomes.get("control"),
				independentTaskGateOutcomes.get(arm),
			),
		};
	}

	let aaNoiseFloor = 2;
	const hasAaArm = arms.includes("aa");
	let aaCalibrationComplete = !hasAaArm;
	let aaObservedPairCount = 0;
	if (hasAaArm) {
		const pairedAa = pairedResults.byOtherArm.get("aa");
		if (pairedAa) {
			aaObservedPairCount = pairedAa.observedCompletePairsCount;
			const minRequiredPairs = Math.min(2, tasks.length);
			if (aaObservedPairCount >= minRequiredPairs && tasks.length > 0 && pairedAa.pairedCi.n >= minRequiredPairs) {
				aaCalibrationComplete = true;
				aaNoiseFloor = round(Math.max(pairedAa.pairedCi.meanAbsDelta ?? 0, pairedAa.pairedCi.halfWidth95 ?? 0, 1)) ?? 2;
			} else {
				aaCalibrationComplete = false;
				aaNoiseFloor = null;
			}
		} else {
			const ctrlCal = independentTaskCalibration.get("control");
			const aaCal = independentTaskCalibration.get("aa");
			const observedAaDeltas = [];
			for (const task of tasks) {
				const cVal = ctrlCal?.get(task.index);
				const aVal = aaCal?.get(task.index);
				if (cVal !== undefined && aVal !== undefined) {
					observedAaDeltas.push(aVal - cVal);
				}
			}
			aaObservedPairCount = observedAaDeltas.length;
			const minRequiredPairs = Math.min(2, tasks.length);
			if (aaObservedPairCount >= minRequiredPairs && tasks.length > 0) {
				aaCalibrationComplete = true;
				const aaCi = pairedConfidenceInterval(observedAaDeltas);
				pairedComparisons.aa = { ...aaCi, observedPairs: aaObservedPairCount };
				aaNoiseFloor = round(Math.max(aaCi.meanAbsDelta ?? 0, aaCi.halfWidth95 ?? 0, 1)) ?? 2;
			} else {
				aaCalibrationComplete = false;
				aaNoiseFloor = null;
				pairedComparisons.aa = { ...pairedComparisons.aa, observedPairs: aaObservedPairCount };
			}
		}
	}

	const hasPairedEvidence = pairedResults.byOtherArm.size > 0 || pairedResults.hasAnyPairedFiles;
	const hasIndependentEvidence = armsWithIndependentFiles.size > 0;
	const evidenceMode =
		hasPairedEvidence && hasIndependentEvidence ? "mixed" : hasPairedEvidence ? "paired-blind" : "independent";

	const verdict = computeVerdict({
		arms,
		tasksCount: tasks.length,
		judgesCount: judges.length,
		armSummaries,
		armCoverage,
		pairedComparisons,
		comparisonContexts,
		aaNoiseFloor,
		aaCalibrationComplete,
		hasStaleInputDrift: rubricDrifted || runnerDrifted || taskDriftDetected,
	});

	const report = {
		ok: true,
		evalDir,
		set: options.set,
		evidenceMode,
		manifestPresent: manifest !== null,
		taskDriftDetected,
		rubricDrifted,
		runnerDrifted,
		tasksCount: tasks.length,
		reps,
		judges,
		arms,
		aaNoiseFloor,
		hasAaArm,
		aaCalibrationComplete,
		aaObservedPairCount,
		verdict,
		armSummaries,
		pairedVsControl: pairedComparisons,
		comparisonContexts,
		disagreements,
		missingGenerationsCount: missingGenerations.length,
		missingJudgmentsCount: missingJudgments.length,
		invalidJudgmentsCount: invalidJudgments.length,
		missingCodeGradesCount: missingCodeGrades.length,
		invalidCodeGradesCount: invalidCodeGrades.length,
		staleArtifactsCount: staleArtifacts.length,
		ignoredExtraArtifactsCount: ignoredExtraArtifacts.length,
		missingGenerations,
		missingJudgments,
		invalidJudgments,
		missingCodeGrades,
		invalidCodeGrades,
		staleArtifacts,
		ignoredExtraArtifacts,
	};

	if (options.pairs) {
		report.pairsExport = writeBlindPairsFiles(
			evalDir,
			setRoot,
			options.set,
			genDir,
			tasks,
			reps,
			options.pairs,
			manifest,
			fullManifest,
			runnerDrifted,
			driftedTaskIndices,
			admittedGens,
		);
	}
	if (options.notesArm) {
		report.notesAudit = { arm: options.notesArm, entries: armNotes.get(options.notesArm) ?? [] };
	}

	return report;
}

function isCompleteCoverage(cov, judgesCount) {
	return Boolean(
		judgesCount > 0 &&
			cov &&
			cov.observedGenerations > 0 &&
			(cov.staleGenerationsCount ?? 0) === 0 &&
			(cov.pendingGenerationsCount ?? 0) === 0 &&
			cov.missingJudgmentUnits === 0 &&
			cov.missingOrInvalidCodeGrades === 0,
	);
}

function hasCompleteArmEvidence(armCoverage, judgesCount, arm) {
	return isCompleteCoverage(armCoverage.get(arm), judgesCount);
}

function selectPrimaryCandidateArm(arms) {
	return (
		(arms.includes("candidate") ? "candidate" : undefined) ??
		arms.find((arm) => arm !== "control" && arm !== "aa" && arm !== "no-skill" && !arm.startsWith("ablation-")) ??
		arms.find((arm) => arm !== "control" && arm !== "aa" && arm !== "no-skill")
	);
}

function pickContextFields(ctx, arm, armSummaries, armCoverage, pairedComparisons) {
	if (ctx) {
		return {
			other: ctx.otherSummary,
			otherCov: ctx.otherCoverage,
			ctrl: ctx.baselineSummary,
			ctrlCov: ctx.baselineCoverage,
			pair: ctx.pairedCi,
			uncomparableTasks: ctx.uncomparableTasks ?? 0,
			comparableGateRegressions: ctx.comparableGateRegressions ?? 0,
		};
	}
	return {
		other: armSummaries[arm],
		otherCov: armCoverage.get(arm),
		ctrl: armSummaries.control,
		ctrlCov: armCoverage.get("control"),
		pair: pairedComparisons[arm],
		uncomparableTasks: 0,
		comparableGateRegressions: 0,
	};
}

function computeVerdict({
	arms,
	tasksCount,
	judgesCount,
	armSummaries,
	armCoverage,
	pairedComparisons,
	comparisonContexts = {},
	aaNoiseFloor,
	aaCalibrationComplete,
	hasStaleInputDrift,
}) {
	const control = armSummaries.control;
	if (!arms.includes("control") || !control || tasksCount < 2) {
		return {
			decision: "INCONCLUSIVE",
			reason: !arms.includes("control") || !control ? "Missing control arm." : "Need at least 2 tasks for paired evaluation.",
		};
	}

	if (hasStaleInputDrift) {
		return {
			decision: "INCONCLUSIVE",
			reason: "tasks, rubric.md, or runner config changed since manifest generation; restore inputs or rerun with --reset before concluding.",
		};
	}

	if (!aaCalibrationComplete || aaNoiseFloor === null) {
		return {
			decision: "INCONCLUSIVE",
			reason: "Incomplete A/A calibration: need at least two paired observed A/A and control tasks.",
		};
	}

	const {
		other: noSkill,
		otherCov: noSkillCov,
		ctrl: noSkillCtrl,
		ctrlCov: noSkillCtrlCov,
		pair: noSkillPair,
		uncomparableTasks: noSkillUncomparable,
	} = pickContextFields(comparisonContexts["no-skill"], "no-skill", armSummaries, armCoverage, pairedComparisons);
	if (
		noSkill &&
		noSkillUncomparable === 0 &&
		isCompleteCoverage(noSkillCov, judgesCount) &&
		isCompleteCoverage(noSkillCtrlCov, judgesCount)
	) {
		const noSkillRawPass = noSkillCov.rawPassAllK;
		const noSkillCtrlRawPass = noSkillCtrlCov.rawPassAllK;
		if (noSkillRawPass >= noSkillCtrlRawPass) {
			if (noSkill.meanScore !== null && noSkillCtrl.meanScore !== null && noSkill.meanScore >= noSkillCtrl.meanScore) {
				return {
					decision: "DELETE_CANDIDATE",
					reason: `no-skill (${noSkill.meanScore}, pass^k=${noSkill.passedTasksCount}/${noSkill.totalTasksCount}) ties or beats control (${noSkillCtrl.meanScore}, pass^k=${noSkillCtrl.passedTasksCount}/${noSkillCtrl.totalTasksCount}).`,
				};
			}
			if (noSkillPair && noSkillPair.upper95 !== null && noSkillPair.lower95 !== null) {
				if (noSkillPair.lower95 <= 0 && noSkillPair.upper95 >= 0 && Math.abs(noSkillPair.meanDelta ?? 0) <= aaNoiseFloor) {
					return {
						decision: "DELETE_CANDIDATE",
						reason: `control lift over no-skill is inside the A/A noise floor (${aaNoiseFloor} pts) without gate gains.`,
					};
				}
			}
		}
	}

	const candidateArm = selectPrimaryCandidateArm(arms);
	if (!candidateArm) {
		return { decision: "INCONCLUSIVE", reason: "No candidate arm found to compare against control." };
	}

	const {
		other: candidate,
		otherCov: candCov,
		ctrl: candCtrl,
		ctrlCov: candCtrlCov,
		pair,
		uncomparableTasks: candUncomparable,
		comparableGateRegressions,
	} = pickContextFields(comparisonContexts[candidateArm], candidateArm, armSummaries, armCoverage, pairedComparisons);
	const candRawPass = candCov?.rawPassAllK ?? 0;
	const ctrlRawPass = candCtrlCov?.rawPassAllK ?? 0;
	const ctrlPassedCount = candCtrl?.passedTasksCount ?? 0;
	const ctrlTotalCount = candCtrl?.totalTasksCount ?? 0;

	if (candidate && candidate.meanScore !== null && (candCov?.observedGenerations ?? 0) > 0) {
		const candMaxPossiblePasses = (candCov?.passedTasksCount ?? 0) + (candCov?.unknownGateTasksCount ?? 0);
		const hasObservedGateRegression =
			(candCov?.observedGateFailures ?? 0) > 0 &&
			comparableGateRegressions > 0 &&
			candMaxPossiblePasses < (candCtrlCov?.passedTasksCount ?? 0);
		const hasObservedScoreRegression =
			candUncomparable === 0 &&
			isCompleteCoverage(candCov, judgesCount) &&
			isCompleteCoverage(candCtrlCov, judgesCount) &&
			pair &&
			pair.upper95 !== null &&
			pair.upper95 < 0;
		if (hasObservedGateRegression || hasObservedScoreRegression) {
			return {
				decision: "REJECT",
				arm: candidateArm,
				reason: `${candidateArm} regressed relative to control (delta=${pair?.meanDelta ?? "n/a"}, pass^k ${candCov.passedTasksCount}/${candCov.totalTasksCount} vs ${ctrlPassedCount}/${ctrlTotalCount}).`,
			};
		}
	}

	if (!isCompleteCoverage(candCov, judgesCount) || !isCompleteCoverage(candCtrlCov, judgesCount) || candUncomparable > 0) {
		return {
			decision: "INCONCLUSIVE",
			arm: candidateArm,
			reason: `Missing, stale, or invalid judgments/code-grades block final decision for ${candidateArm}.`,
		};
	}

	const delta = pair?.meanDelta ?? 0;
	const lower95 = pair?.lower95;
	if (delta > aaNoiseFloor && lower95 !== null && lower95 > 0 && candRawPass >= ctrlRawPass) {
		return {
			decision: "PROMOTE",
			arm: candidateArm,
			reason: `${candidateArm} gained +${delta} pts (95% CI [${lower95}, ${pair.upper95}]) above A/A floor (${aaNoiseFloor}) with pass^k=${candCov.passedTasksCount}/${candCov.totalTasksCount}.`,
		};
	}

	const useTokensForTrim = Boolean(
		(candCtrlCov?.observedGenerations ?? 0) > 0 &&
			candCtrlCov.tokenCount === candCtrlCov.observedGenerations &&
			(candCov?.observedGenerations ?? 0) > 0 &&
			candCov.tokenCount === candCov.observedGenerations &&
			candCtrl.meanTokens !== null &&
			candidate.meanTokens !== null,
	);
	const ctrlFootprint = useTokensForTrim ? candCtrl.meanTokens : candCtrl.meanWords;
	const candFootprint = useTokensForTrim ? candidate.meanTokens : candidate.meanWords;
	if (
		ctrlFootprint !== null &&
		candFootprint !== null &&
		ctrlFootprint > 0 &&
		candFootprint <= ctrlFootprint * 0.8 &&
		Math.abs(delta) <= aaNoiseFloor &&
		candRawPass >= ctrlRawPass
	) {
		return {
			decision: "TRIM",
			arm: candidateArm,
			reason: `${candidateArm} matches control within A/A noise (${aaNoiseFloor} pts) while cutting footprint from ${ctrlFootprint} to ${candFootprint} ${useTokensForTrim ? "tokens" : "words"}.`,
		};
	}

	return {
		decision: "INCONCLUSIVE",
		arm: candidateArm,
		reason: `${candidateArm} delta (${delta} pts, 95% CI [${lower95 ?? "n/a"}, ${pair?.upper95 ?? "n/a"}]) does not clear A/A noise floor (${aaNoiseFloor}).`,
	};
}

function resolvePairOrder(manifest, taskIndex, rep, armA, armB) {
	const direct = manifest?.pairOrders?.[`${armA}__${armB}`]?.[`t${taskIndex}.r${rep}`];
	if (Array.isArray(direct) && direct.length === 2) return direct;
	const reversed = manifest?.pairOrders?.[`${armB}__${armA}`]?.[`t${taskIndex}.r${rep}`];
	if (Array.isArray(reversed) && reversed.length === 2) return reversed;
	return orderPair(taskIndex, rep, armA, armB);
}

function writeBlindPairsFiles(
	evalDir,
	setRoot,
	set,
	genDir,
	tasks,
	reps,
	[armA, armB],
	manifest,
	fullManifest,
	runnerDrifted,
	driftedTaskIndices,
	admittedGens = null,
) {
	const pairsPath = join(setRoot, "pairs.md");
	const keyPath = join(setRoot, "pairs-key.txt");
	const bodyLines = [];
	const keyRows = [];
	const items = [];
	const ignoredPairStale = [];
	const rubricDigest = manifest?.rubricDigest ?? computeRubricDigest(evalDir) ?? null;
	const resolveAdmittedGen = (targetArm, task, rep) =>
		admittedGens?.get(`${targetArm}:${task.index}:${rep}`) ??
		readAdmittedGeneration(
			evalDir,
			genDir,
			set,
			manifest,
			fullManifest,
			runnerDrifted,
			driftedTaskIndices,
			targetArm,
			task,
			rep,
			ignoredPairStale,
		);

	for (const task of tasks) {
		for (let rep = 1; rep <= reps; rep++) {
			const [leftArm, rightArm] = resolvePairOrder(manifest, task.index, rep, armA, armB);
			const leftGen = resolveAdmittedGen(leftArm, task, rep);
			const rightGen = resolveAdmittedGen(rightArm, task, rep);
			const leftText = leftGen.present ? leftGen.text.trim() : "(MISSING OR STALE GENERATION)";
			const rightText = rightGen.present ? rightGen.text.trim() : "(MISSING OR STALE GENERATION)";

			items.push({
				cell: `t${task.index}.r${rep}`,
				taskIndex: task.index,
				taskDigest: task.digest ?? null,
				rep,
				optionA: { arm: leftArm, genDigest: leftGen.genDigest ?? null },
				optionB: { arm: rightArm, genDigest: rightGen.genDigest ?? null },
			});

			bodyLines.push(`## Task ${task.index} (Rep ${rep})`);
			bodyLines.push("");
			bodyLines.push(`Prompt: ${task.prompt}`);
			bodyLines.push("");
			bodyLines.push("### Option A");
			bodyLines.push("");
			bodyLines.push("```text");
			bodyLines.push(leftText);
			bodyLines.push("```");
			bodyLines.push("");
			bodyLines.push("### Option B");
			bodyLines.push("");
			bodyLines.push("```text");
			bodyLines.push(rightText);
			bodyLines.push("```");
			bodyLines.push("");
			keyRows.push({
				cell: `t${task.index}.r${rep}`,
				leftArm,
				rightArm,
				taskDigest: task.digest ?? "",
				leftDigest: leftGen.genDigest ?? "",
				rightDigest: rightGen.genDigest ?? "",
			});
		}
	}

	const dispatchId = computeDispatchId({ version: 1, set, rubricDigest, items });
	const dispatchPairsPath = join(setRoot, "dispatches", `${dispatchId}.pairs.md`);
	const dispatchKeyPath = join(setRoot, "dispatches", `${dispatchId}.key.json`);

	const headerLines = [
		`# Blind Pairwise Comparison (${set})`,
		`Dispatch ID: ${dispatchId}`,
		"",
		`Return blind ratings JSON referencing \`"dispatchId": "${dispatchId}"\` and Option A / Option B via \`eval-runner.mjs --import-blind <file>\` without adding arm names.`,
		"",
	];
	const pairsContent = `${[...headerLines, ...bodyLines].join("\n")}\n`;
	const keyLines = [
		"# Operator-Only Pair Answer Key (keep private from judges)",
		`# Dispatch ID: ${dispatchId}`,
		"",
		"cell\toption_a\toption_b\ttask_digest\toption_a_gen_digest\toption_b_gen_digest\trubric_digest\tdispatch_id",
		...keyRows.map(
			(row) =>
				`${row.cell}\t${row.leftArm}\t${row.rightArm}\t${row.taskDigest}\t${row.leftDigest}\t${row.rightDigest}\t${rubricDigest ?? ""}\t${dispatchId}`,
		),
	];

	atomicWriteFile(dispatchPairsPath, pairsContent);
	atomicWriteFile(dispatchKeyPath, `${JSON.stringify({ version: 1, dispatchId, set, rubricDigest, items }, null, 2)}\n`);
	atomicWriteFile(pairsPath, pairsContent);
	atomicWriteFile(keyPath, `${keyLines.join("\n")}\n`);
	return { dispatchId, dispatchPairsPath, dispatchKeyPath, pairsPath, keyPath, pairsCount: tasks.length * reps };
}

function formatTextReport(report) {
	if (report.pairsExport) {
		return `Blind comparison written to: ${report.pairsExport.pairsPath}\nOperator key written to: ${report.pairsExport.keyPath}\nDispatch ID: ${report.pairsExport.dispatchId}\n`;
	}
	if (report.notesAudit) {
		const header = [`Judge notes & gate failures for arm "${report.notesAudit.arm}" (${report.set}):`, ""];
		if (report.notesAudit.entries.length === 0) {
			header.push("  (no notes recorded)");
			return `${header.join("\n")}\n`;
		}
		for (const entry of report.notesAudit.entries) {
			const gateTag = entry.failedGates.length > 0 ? ` [FAILED GATES: ${entry.failedGates.join(", ")}]` : "";
			header.push(`- t${entry.task}.r${entry.rep} (${entry.judge}, score=${entry.score})${gateTag}: ${entry.notes}`);
		}
		return `${header.join("\n")}\n`;
	}

	const aaText = report.hasAaArm
		? report.aaCalibrationComplete
			? `${report.aaNoiseFloor} pts (measured over ${report.aaObservedPairCount} observed pair(s))`
			: `incomplete (${report.aaObservedPairCount} observed pair(s))`
		: `${report.aaNoiseFloor} pts (default fallback; add aa arm)`;

	const lines = [
		`Skill Eval Summary (${report.set}): ${report.tasksCount} tasks x ${report.reps} reps | Judges: ${report.judges.join(", ") || "(none)"}`,
		`Verdict: ${report.verdict.decision} — ${report.verdict.reason}`,
		`A/A Noise Floor: ${aaText}`,
		"",
		"| Arm | Mean | pass@1 | pass^k | Words | Tokens | Inter-Judge Gap | Delta vs control (95% CI) |",
		"|---|---|---|---|---|---|---|---|",
	];
	for (const arm of report.arms) {
		const s = report.armSummaries[arm];
		const pair = report.pairedVsControl[arm];
		const pairText =
			arm === "control"
				? "baseline"
				: pair && pair.meanDelta !== null
					? `${pair.meanDelta >= 0 ? "+" : ""}${pair.meanDelta} [${pair.lower95 ?? "n/a"}, ${pair.upper95 ?? "n/a"}]`
					: "n/a";
		lines.push(
			`| ${arm} | ${s.meanScore ?? "n/a"} | ${s.passAt1 ?? "n/a"} | ${s.passAllK ?? "n/a"} (${s.passedTasksCount}/${s.totalTasksCount}) | ${s.meanWords ?? "n/a"} | ${s.meanTokens ?? "n/a"} | ${s.interJudgeGap} | ${pairText} |`,
		);
	}
	if (report.disagreements.length > 0) {
		lines.push("", "Disagreements (>20 pts):");
		for (const item of report.disagreements) {
			lines.push(`- ${item.arm} t${item.task}.r${item.rep}: spread=${item.spread} ${JSON.stringify(item.scores)}`);
		}
	}
	if (
		report.missingGenerationsCount > 0 ||
		report.missingJudgmentsCount > 0 ||
		report.invalidJudgmentsCount > 0 ||
		report.missingCodeGradesCount > 0 ||
		report.invalidCodeGradesCount > 0 ||
		report.staleArtifactsCount > 0
	) {
		lines.push(
			"",
			`Missing/invalid/stale artifacts: missingGenerations=${report.missingGenerationsCount}, missingJudgments=${report.missingJudgmentsCount}, invalidJudgments=${report.invalidJudgmentsCount}, missingCodeGrades=${report.missingCodeGradesCount}, invalidCodeGrades=${report.invalidCodeGradesCount}, staleArtifacts=${report.staleArtifactsCount}`,
		);
	}
	return `${lines.join("\n")}\n`;
}

runEvalCli(
	process.argv.slice(2),
	{ reps: undefined, pairs: undefined, notesArm: undefined },
	handleScoreFlag,
	printHelp,
	scoreEval,
	formatTextReport,
);
