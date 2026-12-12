/** Shared CLI parsing, digest/validation utilities, pair ordering, and file loading for skill-eval scripts. */

import { createHash, hash, randomBytes } from "node:crypto";
import {
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const SAFE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function isSafeIdentifier(value) {
	return typeof value === "string" && SAFE_ID_PATTERN.test(value) && !value.includes("__");
}

function isPidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

export function assertSetLockOwned(lock) {
	if (
		!lock ||
		typeof lock.lockPath !== "string" ||
		typeof lock.token !== "string" ||
		readJsonIfValid(lock.lockPath)?.token !== lock.token
	) {
		throw new Error(`Set lock ownership lost for ${lock?.lockPath ?? "unknown lock path"}`);
	}
}

const DEFAULT_LOCK_DEPTH = 8;

function makeLockPayload(targetToken) {
	return {
		pid: process.pid,
		token: `${process.pid}-${Date.now()}-${randomBytes(8).toString("hex")}`,
		targetToken,
		startedAt: new Date().toISOString(),
	};
}

function throwLiveLockError(holder, set) {
	const pidDetail = holder && Number.isInteger(holder.pid) ? ` (pid ${holder.pid})` : "";
	throw new Error(`Another eval-runner process${pidDetail} holds the lock for set "${set}".`);
}

function readLockMetadata(lockPath, allowMissing = false) {
	const stat = lstatSync(lockPath, { throwIfNoEntry: false });
	if (!stat && allowMissing) return null;
	const record = stat?.isFile() ? readJsonIfValid(lockPath) : null;
	if (!record || !Number.isInteger(record.pid) || typeof record.token !== "string" || record.token.length === 0) {
		throw new Error(
			`Lock file ${lockPath} exists with unreadable or invalid metadata; inspect and remove it manually if no runner is active.`,
		);
	}
	return record;
}

function releaseOwnedLock(lockPath, token) {
	if (readJsonIfValid(lockPath)?.token === token) {
		rmSync(lockPath, { force: true });
	}
}

function throwActiveClearError(set, path, pid) {
	throw new Error(`Cannot clear stale locks for set "${set}": active eval-runner process (pid ${pid}) holds ${path}.`);
}

function withStagedLockFile(outDir, set, payload, fn) {
	const stagingPath = join(outDir, `.${set}.lock.${process.pid}.${payload.token}.tmp`);
	writeFileSync(stagingPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
	try {
		return fn(stagingPath);
	} finally {
		rmSync(stagingPath, { force: true });
	}
}

function linkLockOrThrowLive(stagingPath, targetPath, set) {
	try {
		linkSync(stagingPath, targetPath);
	} catch (retryError) {
		if (retryError?.code === "EEXIST") {
			throwLiveLockError(readJsonIfValid(targetPath), set);
		}
		throw retryError;
	}
}

function acquirePublishedLock(outDir, set, targetPath, maxDepth = DEFAULT_LOCK_DEPTH) {
	const frames = [];
	const seenPaths = new Set([targetPath]);
	const seenTokens = new Set();
	const reclaimedPaths = [];
	let currentTarget = targetPath;
	let currentPayload = makeLockPayload();
	let held = null;

	while (true) {
		const linked = withStagedLockFile(outDir, set, currentPayload, (stagingPath) => {
			try {
				linkSync(stagingPath, currentTarget);
				return true;
			} catch (error) {
				if (error?.code !== "EEXIST") throw error;
				return false;
			}
		});
		if (linked) {
			held = { lockPath: currentTarget, token: currentPayload.token };
			break;
		}
		const holder = readLockMetadata(currentTarget);
		if (isPidAlive(holder.pid)) {
			throwLiveLockError(holder, set);
		}
		if (seenTokens.has(holder.token)) {
			throw new Error(
				`Lock recovery encountered a metadata cycle for set "${set}" at ${currentTarget}; inspect and remove stuck lock files manually.`,
			);
		}
		if (frames.length >= maxDepth) {
			throw new Error(
				`Lock recovery exceeded maximum depth (${maxDepth}) for set "${set}" at ${currentTarget}; run "eval-runner.mjs <eval-dir> --set ${set} --clear-stale-locks" once no runner is active.`,
			);
		}
		const nextTarget = join(outDir, `.${set}.lock.reclaim.${sha256Text(holder.token).slice(0, 12)}`);
		if (seenPaths.has(nextTarget)) {
			throw new Error(
				`Lock recovery encountered a path cycle for set "${set}" at ${nextTarget}; inspect and remove stuck lock files manually.`,
			);
		}
		frames.push({ targetPath: currentTarget, expectedHolderToken: holder.token, payload: currentPayload });
		seenTokens.add(holder.token);
		seenPaths.add(nextTarget);
		currentTarget = nextTarget;
		currentPayload = makeLockPayload(holder.token);
	}

	try {
		while (frames.length > 0) {
			const frame = frames.pop();
			withStagedLockFile(outDir, set, frame.payload, (stagingPath) => {
				const current = readLockMetadata(frame.targetPath, true);
				if (current) {
					if (current.token !== frame.expectedHolderToken || isPidAlive(current.pid)) {
						throwLiveLockError(current, set);
					}
					rmSync(frame.targetPath, { force: true });
					reclaimedPaths.push(frame.targetPath);
				}
				linkLockOrThrowLive(stagingPath, frame.targetPath, set);
				const prevHeld = held;
				held = { lockPath: frame.targetPath, token: frame.payload.token };
				try {
					releaseOwnedLock(prevHeld.lockPath, prevHeld.token);
				} catch {
					// Best-effort cleanup of consumed guard after parent ownership transfer.
				}
			});
		}
	} catch (err) {
		releaseOwnedLock(held.lockPath, held.token);
		throw err;
	}

	return { lockPath: held.lockPath, token: held.token, reclaimedPaths };
}

function reclaimAndClearDeadLock(outDir, set, targetPath, maxDepth) {
	const lock = acquirePublishedLock(outDir, set, targetPath, maxDepth);
	releaseOwnedLock(lock.lockPath, lock.token);
	return lock.reclaimedPaths;
}

export function clearStaleSetLocks(evalDir, set) {
	const outDir = join(evalDir, "out");
	const result = (cleared) => ({ ok: true, mode: "clear-stale-locks", set, clearedCount: cleared.length, cleared });
	if (!existsSync(outDir)) return result([]);
	const reclaimPrefix = `.${set}.lock.reclaim.`;
	const listGuards = () => readdirSync(outDir)
		.filter((name) => name.startsWith(reclaimPrefix))
		.sort()
		.map((name) => join(outDir, name));
	function checkInactive(path, allowMissing) {
		const record = readLockMetadata(path, allowMissing);
		if (record && isPidAlive(record.pid)) throwActiveClearError(set, path, record.pid);
		return record;
	}

	// Pre-flight validation across all candidate locks/guards before touching disk.
	const mainPath = join(outDir, `${set}.lock`);
	const mainLock = lstatSync(mainPath, { throwIfNoEntry: false });
	const reclaimPaths = listGuards();
	if (!mainLock && reclaimPaths.length === 0) return result([]);
	if (mainLock) checkInactive(mainPath, false);
	for (const path of reclaimPaths) checkInactive(path, false);

	const clearMaxDepth = reclaimPaths.length + DEFAULT_LOCK_DEPTH;
	const cleared = withSetLock(
		evalDir,
		set,
		(lock) => {
			const clearedSet = new Set(lock.reclaimedPaths);
			for (const guardPath of listGuards()) {
				if (!checkInactive(guardPath, true)) continue;
				for (const path of reclaimAndClearDeadLock(outDir, set, guardPath, clearMaxDepth)) {
					clearedSet.add(path);
				}
			}
			return Array.from(clearedSet);
		},
		{ maxDepth: clearMaxDepth, sweepOrphans: false },
	);
	return result(cleared);
}

function sweepOrphanedReclaimGuards(outDir, set, ownToken) {
	const prefix = `.${set}.lock.reclaim.`;
	let entries = [];
	try {
		entries = readdirSync(outDir);
	} catch {
		return;
	}
	for (const entry of entries) {
		if (!entry.startsWith(prefix)) continue;
		const guardPath = join(outDir, entry);
		try {
			const record = readLockMetadata(guardPath);
			if (!isPidAlive(record.pid) && record.targetToken !== ownToken) {
				reclaimAndClearDeadLock(outDir, set, guardPath);
			}
		} catch {
			// Best-effort cleanup of orphaned dead reclaim guards only.
		}
	}
}

export function withSetLock(evalDir, set, fn, options = {}) {
	const maxDepth = options.maxDepth ?? DEFAULT_LOCK_DEPTH;
	const sweepOrphans = options.sweepOrphans ?? true;
	const outDir = join(evalDir, "out");
	mkdirSync(outDir, { recursive: true });
	const lockPath = join(outDir, `${set}.lock`);
	const lock = acquirePublishedLock(outDir, set, lockPath, maxDepth);
	const { token } = lock;
	assertSetLockOwned(lock);
	if (sweepOrphans) sweepOrphanedReclaimGuards(outDir, set, token);
	try {
		return fn(lock);
	} finally {
		releaseOwnedLock(lockPath, token);
	}
}

export function assertNoCaseCollisions(ids, label = "identifier") {
	const seen = new Map();
	for (const id of ids) {
		const lower = String(id).toLowerCase();
		const prev = seen.get(lower);
		if (prev !== undefined && prev !== id) {
			throw new Error(`Case-colliding ${label} identifiers are not allowed: "${prev}" and "${id}".`);
		}
		if (prev === undefined) {
			seen.set(lower, id);
		}
	}
}

export function parseJudgeFilename(filename, expectedParts) {
	if (typeof filename !== "string" || !filename.endsWith(".json") || filename.endsWith(".meta.json")) {
		return null;
	}
	const match = /^(.+)\.t(\d+)\.r(\d+)\.json$/.exec(filename);
	if (!match) return null;
	const stem = match[1];
	const parts = stem.split(/__(?=[a-zA-Z0-9])/);
	if (parts.length !== expectedParts || !parts.every(isSafeIdentifier)) {
		return null;
	}
	return {
		stem,
		parts,
		taskNum: Number(match[2]),
		repNum: Number(match[3]),
	};
}

export function sameStringSet(a, b) {
	const left = [...new Set(a)].sort();
	const right = [...new Set(b)].sort();
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function sha256Text(text) {
	return hash("sha256", text);
}

export function hashDirectory(dirPath) {
	try {
		lstatSync(dirPath);
	} catch (error) {
		if (error && error.code === "ENOENT") return "missing";
		throw error;
	}
	let rootStat;
	try {
		rootStat = statSync(dirPath);
	} catch {
		throw new Error(`Arm directory contains broken or unreadable symlink: ${dirPath}`);
	}
	if (!rootStat.isDirectory()) {
		throw new Error(`Arm path is not a directory: ${dirPath}`);
	}
	const hash = createHash("sha256");
	const files = [];
	const walk = (currentDir, prefix, activeAncestors) => {
		const entries = readdirSync(currentDir).sort((a, b) => a.localeCompare(b));
		for (const name of entries) {
			if (name === ".git" || name === "node_modules") continue;
			const rel = prefix ? `${prefix}/${name}` : name;
			const full = join(currentDir, name);
			let st;
			try {
				st = statSync(full);
			} catch {
				throw new Error(`Arm directory contains broken or unreadable symlink: ${full}`);
			}
			if (st.isDirectory()) {
				const real = realpathSync(full);
				if (activeAncestors.has(real)) {
					throw new Error(`Arm directory contains symlink cycle: ${full}`);
				}
				walk(full, rel, new Set([...activeAncestors, real]));
			} else if (st.isFile()) {
				files.push({ rel, full });
			} else {
				throw new Error(`Arm directory contains unsupported special file: ${full}`);
			}
		}
	};
	walk(dirPath, "", new Set([realpathSync(dirPath)]));
	for (const item of files) {
		hash.update(`file:${item.rel}\0`);
		hash.update(readFileSync(item.full));
		hash.update("\0");
	}
	return hash.digest("hex");
}

/** Hash the exact bytes selected for this plan. Scoring compares them even when the file no longer parses. */
export function readRunnerSnapshot(evalDir, runner, allowSlashCommands = false) {
	const hash = createHash("sha256");
	hash.update(`runner:${runner}\0`);
	if (allowSlashCommands) {
		hash.update("slash:1\0");
	}
	const configPath = join(evalDir, "runner.json");
	const configBytes = runner === "command" && existsSync(configPath) ? readFileSync(configPath) : undefined;
	if (runner === "command") {
		hash.update("runner.json:");
		hash.update(configBytes ?? "missing");
	}
	return { digest: hash.digest("hex"), configPath, configBytes };
}

function isExistingFile(filePath) {
	return existsSync(filePath) && statSync(filePath).isFile();
}

export function resolveExecutableCommand(command, args = [], { platform = process.platform, env = process.env } = {}) {
	if (typeof command !== "string" || !command.trim()) {
		throw new Error("Command executable must be a non-empty string.");
	}
	const stringArgs = args.map((arg) => String(arg));
	if (platform !== "win32") {
		if (command.includes("/")) {
			if (!isExistingFile(command)) {
				throw new Error(`Executable not found: ${command}`);
			}
			return { command, args: stringArgs, windowsVerbatimArguments: false };
		}
		const pathDirs = (env.PATH ?? "").split(":").filter(Boolean);
		for (const dir of pathDirs) {
			const candidate = join(dir, command);
			if (isExistingFile(candidate)) {
				return { command: candidate, args: stringArgs, windowsVerbatimArguments: false };
			}
		}
		throw new Error(`Executable "${command}" not found on PATH.`);
	}

	const lastSep = Math.max(command.lastIndexOf("/"), command.lastIndexOf("\\"));
	const baseName = lastSep >= 0 ? command.slice(lastSep + 1) : command;
	const hasExplicitExt = baseName.includes(".") && !baseName.endsWith(".");
	const rawPathext = env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM";
	const parsedExts = rawPathext
		.split(";")
		.map((ext) => ext.trim().toUpperCase())
		.filter(Boolean);
	const orderedExts = [
		...(parsedExts.includes(".EXE") ? [".EXE"] : []),
		...parsedExts.filter((ext) => ext !== ".EXE"),
	];

	const expandCandidates = (stem) => {
		if (hasExplicitExt) return [stem];
		const out = [];
		const seen = new Set();
		for (const ext of orderedExts) {
			for (const variant of [ext.toLowerCase(), ext]) {
				const candidate = `${stem}${variant}`;
				if (!seen.has(candidate)) {
					seen.add(candidate);
					out.push(candidate);
				}
			}
		}
		return out;
	};

	let resolved = null;
	if (command.includes("/") || command.includes("\\")) {
		for (const candidate of expandCandidates(command)) {
			if (isExistingFile(candidate)) {
				resolved = candidate;
				break;
			}
		}
	} else {
		const pathDirs = (env.PATH ?? env.Path ?? "")
			.split(";")
			.map((dir) => dir.trim())
			.filter(Boolean);
		for (const dir of pathDirs) {
			for (const candidate of expandCandidates(join(dir, command))) {
				if (isExistingFile(candidate)) {
					resolved = candidate;
					break;
				}
			}
			if (resolved) break;
		}
	}
	if (!resolved) {
		throw new Error(`Executable "${command}" not found on Windows PATH.`);
	}

	const resolvedBaseLower = (resolved.split(/[\\/]/).pop() ?? "").toLowerCase();
	if (resolvedBaseLower === "pi.cmd") {
		const binDir = dirname(resolved);
		const candidateRoots = [];
		const cmdText = readFileSync(resolved, "utf8");
		if (cmdText.includes("REM PI_ADAPTATIVE_MANAGED_LAUNCHER")) {
			const rootMatch = /^set\s+"PI_ADAPTATIVE_ROOT=(.+)"\s*$/im.exec(cmdText);
			if (rootMatch) {
				const parsedRoot = rootMatch[1].trim().replace(/%%/g, "%");
				if (parsedRoot) candidateRoots.push(parsedRoot);
			}
		}
		if (env.PI_INSTALL_DIR?.trim()) {
			candidateRoots.push(env.PI_INSTALL_DIR.trim());
		}
		candidateRoots.push(join(binDir, ".."));
		for (const installRoot of new Set(candidateRoots)) {
			const versionFile = join(installRoot, "current.version");
			if (isExistingFile(versionFile)) {
				const ver = readFileSync(versionFile, "utf8").trim();
				if (ver && /^[a-zA-Z0-9._+-]+$/.test(ver)) {
					const nativeExe = join(installRoot, "releases", ver, "pi.exe");
					if (isExistingFile(nativeExe)) {
						return { command: nativeExe, args: stringArgs, windowsVerbatimArguments: false };
					}
				}
			}
		}
		const npmCliJs = join(binDir, "node_modules", "@caupulican", "pi-adaptative", "dist", "cli.js");
		if (isExistingFile(npmCliJs)) {
			const siblingNode = join(binDir, "node.exe");
			const nodeExe = isExistingFile(siblingNode) ? siblingNode : process.execPath;
			return { command: nodeExe, args: [npmCliJs, ...stringArgs], windowsVerbatimArguments: false };
		}
	}

	const lowerResolved = resolved.toLowerCase();
	if (lowerResolved.endsWith(".cmd") || lowerResolved.endsWith(".bat")) {
		throw new Error(
			`Windows batch wrappers (.cmd/.bat) cannot guarantee literal argument transport or bounded child-tree termination via cmd.exe (${resolved}); configure a native executable (such as node.exe, python.exe, or pi.exe) or install Pi via the managed Windows installer.`,
		);
	}

	return { command: resolved, args: stringArgs, windowsVerbatimArguments: false };
}

export function rubricPath(evalDir) {
	return join(evalDir, "rubric.md");
}

export function textFileDigest(file) {
	return existsSync(file) ? sha256Text(readFileSync(file, "utf8")) : null;
}

export function orderPair(taskIndex, rep, armA, armB) {
	return (taskIndex + rep) % 2 === 1 ? [armB, armA] : [armA, armB];
}

export function readJsonWithDigest(filePath) {
	if (!existsSync(filePath)) return { exists: false, digest: null, parsed: null };
	const raw = readFileSync(filePath);
	const digest = sha256Text(raw);
	try {
		const parsed = JSON.parse(raw.toString("utf8"));
		const validObj = isRecord(parsed) ? parsed : null;
		return { exists: true, digest, parsed: validObj };
	} catch {
		return { exists: true, digest, parsed: null };
	}
}

export function readJsonIfValid(filePath) {
	return readJsonWithDigest(filePath).parsed;
}

/** Only legacy scoring accepts an output without verifying its recorded digest. Read the current bytes on each admission. */
export function readCompletedGeneration(file, meta, requireDigest = true) {
	if (meta?.status && meta.status !== "completed") return null;
	if (requireDigest && !meta?.genDigest) return null;
	const text = readFileSync(file, "utf8");
	const genDigest = sha256Text(text);
	return requireDigest && meta.genDigest !== genDigest ? null : { text, genDigest };
}

export function codeGradeFiles(directory, { arm, taskIndex, rep }) {
	const cell = join(directory, `${arm}.t${taskIndex}.r${rep}`);
	return { gradeFile: `${cell}.json`, gradeMetaFile: `${cell}.meta.json` };
}

/** Scheduling and scoring read the same grade. Each decides whether its manifest requires the sidecar. */
export function readCodeGrade({ gradeFile, gradeMetaFile }) {
	const grade = readJsonWithDigest(gradeFile);
	if (!grade.exists) return grade;
	const validationError = grade.parsed ? validateGradeData(grade.parsed) : "Malformed JSON";
	if (validationError) return { ...grade, validationError };
	return { ...grade, sidecar: readJsonWithDigest(gradeMetaFile) };
}

export function isFullManifest(manifest) {
	return Boolean(
		manifest &&
			typeof manifest === "object" &&
			manifest.armDigests &&
			typeof manifest.armDigests === "object" &&
			Array.isArray(manifest.taskDigests) &&
			typeof manifest.runnerDigest === "string",
	);
}

export function cellSidecarMatches(meta, expected, requireAll = true) {
	if (!isRecord(meta)) return false;
	for (const field of ["set", "arm", "taskIndex", "taskDigest", "rep"]) {
		const val = meta[field];
		if (val === undefined) {
			if (requireAll) return false;
			continue;
		}
		if (val !== expected[field]) return false;
	}
	return true;
}

export function validateJudgmentProvenance(record, expected, { requireAll = true } = {}) {
	if (!isRecord(record)) {
		return "Judgment record must be an object.";
	}
	const fields = ["set", "judge", "arm", "taskIndex", "taskDigest", "rep", "genDigest"];
	if (expected.rubricDigest !== null && expected.rubricDigest !== undefined) {
		fields.push("rubricDigest");
	}
	for (const field of fields) {
		const value = record[field];
		if (value === undefined) {
			if (requireAll) {
				return `Missing required dispatch provenance '${field}'`;
			}
			continue;
		}
		if (value !== expected[field]) {
			return `Dispatch provenance '${field}' conflicts with current manifest or generation`;
		}
	}
	return null;
}

export function computeDispatchId({ version = 1, set, rubricDigest, items }) {
	return `d-${sha256Text(JSON.stringify({ version, set, rubricDigest, items })).slice(0, 16)}`;
}

export function loadVerifiedDispatchRecord(setOutDir, dispatchId) {
	if (typeof dispatchId !== "string" || !SAFE_ID_PATTERN.test(dispatchId)) {
		return null;
	}
	const keyPath = join(setOutDir, "dispatches", `${dispatchId}.key.json`);
	const dispatch = readJsonIfValid(keyPath);
	if (
		!dispatch ||
		dispatch.version !== 1 ||
		dispatch.dispatchId !== dispatchId ||
		typeof dispatch.set !== "string" ||
		!Array.isArray(dispatch.items)
	) {
		return null;
	}
	const expectedId = computeDispatchId({
		version: dispatch.version,
		set: dispatch.set,
		rubricDigest: dispatch.rubricDigest,
		items: dispatch.items,
	});
	if (expectedId !== dispatchId) {
		return null;
	}
	return dispatch;
}

export function loadAndVerifyDispatchBinding(setOutDir, dispatchId, expectedCell, currentOpponentGenDigest) {
	if (typeof dispatchId !== "string" || !SAFE_ID_PATTERN.test(dispatchId)) {
		return { ok: false, reason: "Invalid dispatchId format" };
	}
	const dispatch = loadVerifiedDispatchRecord(setOutDir, dispatchId);
	if (!dispatch) {
		return { ok: false, reason: `Missing, invalid, or tampered immutable dispatch record ${dispatchId}` };
	}
	if (dispatch.set !== expectedCell.set) {
		return { ok: false, reason: `Dispatch ${dispatchId} belongs to set '${dispatch.set}', expected '${expectedCell.set}'` };
	}
	if ((dispatch.rubricDigest ?? "") !== (expectedCell.rubricDigest ?? "")) {
		return { ok: false, reason: `Dispatch ${dispatchId} rubricDigest conflicts with current rubric` };
	}

	const matches = dispatch.items.filter(
		(item) => item && item.taskIndex === expectedCell.taskIndex && item.rep === expectedCell.rep,
	);
	if (matches.length !== 1) {
		return { ok: false, reason: `Dispatch ${dispatchId} has ${matches.length} items for t${expectedCell.taskIndex}.r${expectedCell.rep}` };
	}
	const item = matches[0];
	if (item.taskDigest !== expectedCell.taskDigest) {
		return { ok: false, reason: `Dispatch ${dispatchId} taskDigest conflicts for t${expectedCell.taskIndex}.r${expectedCell.rep}` };
	}

	let pickedOption;
	let picked;
	let opponent;
	if (expectedCell.option !== undefined) {
		if (expectedCell.option !== "A" && expectedCell.option !== "B") {
			return { ok: false, reason: `Invalid dispatch option '${String(expectedCell.option)}'` };
		}
		pickedOption = expectedCell.option;
		picked = pickedOption === "A" ? item.optionA : item.optionB;
		opponent = pickedOption === "A" ? item.optionB : item.optionA;
	} else if (item.optionA?.arm === expectedCell.arm && item.optionB?.arm !== expectedCell.arm) {
		pickedOption = "A";
		picked = item.optionA;
		opponent = item.optionB;
	} else if (item.optionB?.arm === expectedCell.arm && item.optionA?.arm !== expectedCell.arm) {
		pickedOption = "B";
		picked = item.optionB;
		opponent = item.optionA;
	} else {
		return { ok: false, reason: `Dispatch ${dispatchId} cannot disambiguate arm '${expectedCell.arm}' without 'option'` };
	}

	if (!picked || picked.arm !== expectedCell.arm || !picked.genDigest || picked.genDigest !== expectedCell.genDigest) {
		return { ok: false, reason: `Dispatch ${dispatchId} ${pickedOption} does not match current generation for '${expectedCell.arm}'` };
	}
	if (!opponent || typeof opponent.arm !== "string" || typeof opponent.genDigest !== "string" || !opponent.genDigest) {
		return { ok: false, reason: `Dispatch ${dispatchId} is missing valid opposing side metadata` };
	}
	if (expectedCell.opponentArm !== undefined && expectedCell.opponentArm !== opponent.arm) {
		return { ok: false, reason: `Judgment opponentArm '${expectedCell.opponentArm}' conflicts with dispatch ${dispatchId} ('${opponent.arm}')` };
	}
	if (expectedCell.opponentGenDigest !== undefined && expectedCell.opponentGenDigest !== opponent.genDigest) {
		return { ok: false, reason: `Judgment opponentGenDigest conflicts with dispatch ${dispatchId}` };
	}
	const liveOpponentDigest =
		typeof currentOpponentGenDigest === "function" ? currentOpponentGenDigest(opponent.arm) : currentOpponentGenDigest;
	if (typeof liveOpponentDigest !== "string" || !liveOpponentDigest || liveOpponentDigest !== opponent.genDigest) {
		return { ok: false, reason: `Opposing generation '${opponent.arm}' missing or changed since dispatch ${dispatchId}` };
	}
	return { ok: true, option: pickedOption, opponentArm: opponent.arm, opponentGenDigest: opponent.genDigest };
}

export function verifyPairedDispatchFields(
	setOutDir,
	primaryRecord,
	secondaryRecord,
	expectedCell,
	getLiveOpponentGenDigest,
	{ requirePaired = false, expectedDispatchId = undefined } = {},
) {
	const pairedKeys = ["dispatchId", "option", "opponentArm", "opponentGenDigest"];
	for (const key of pairedKeys) {
		const a = primaryRecord?.[key];
		const b = secondaryRecord?.[key];
		if (requirePaired && (a === undefined || b === undefined)) {
			return {
				ok: false,
				hasPairedFields: true,
				reason: `Paired judgment payload and sidecar must both declare '${key}'`,
			};
		}
		if (a !== undefined && b !== undefined && a !== b) {
			return { ok: false, hasPairedFields: true, reason: `Judgment payload and sidecar disagree on '${key}'` };
		}
	}
	const pick = (key) => primaryRecord?.[key] ?? secondaryRecord?.[key];
	const dispatchId = pick("dispatchId");
	const option = pick("option");
	const opponentArm = pick("opponentArm");
	const opponentGenDigest = pick("opponentGenDigest");

	if (dispatchId === undefined && option === undefined && opponentArm === undefined && opponentGenDigest === undefined) {
		return { ok: true, hasPairedFields: false };
	}
	if (expectedDispatchId !== undefined && dispatchId !== expectedDispatchId) {
		return {
			ok: false,
			hasPairedFields: true,
			reason: `Paired judgment dispatchId '${String(dispatchId)}' does not match filename dispatch '${expectedDispatchId}'`,
		};
	}

	if (dispatchId !== undefined) {
		const binding = loadAndVerifyDispatchBinding(
			setOutDir,
			dispatchId,
			{ ...expectedCell, option, opponentArm, opponentGenDigest },
			getLiveOpponentGenDigest,
		);
		if (!binding.ok) return { ok: false, hasPairedFields: true, reason: binding.reason };
		return { ok: true, hasPairedFields: true, dispatchId, ...binding };
	}

	if (opponentArm === undefined && opponentGenDigest === undefined) {
		return { ok: false, hasPairedFields: true, reason: "Paired judgment 'option' requires 'dispatchId'" };
	}
	if (typeof opponentArm !== "string" || !opponentArm || typeof opponentGenDigest !== "string" || !opponentGenDigest) {
		return { ok: false, hasPairedFields: true, reason: "Paired judgment must declare both 'opponentArm' and 'opponentGenDigest'" };
	}
	const liveOpp =
		typeof getLiveOpponentGenDigest === "function" ? getLiveOpponentGenDigest(opponentArm) : getLiveOpponentGenDigest;
	if (typeof liveOpp !== "string" || !liveOpp || liveOpp !== opponentGenDigest) {
		return { ok: false, hasPairedFields: true, reason: `Opposing generation '${opponentArm}' missing or changed since judgment` };
	}
	return { ok: true, hasPairedFields: true, option, opponentArm, opponentGenDigest };
}

export function validateGradeData(parsed) {
	if (!isRecord(parsed)) {
		return "Grade JSON must be an object.";
	}
	if (parsed.scores !== undefined) {
		if (!parsed.scores || typeof parsed.scores !== "object" || Array.isArray(parsed.scores)) {
			return "Grade JSON field 'scores' must be an object.";
		}
		for (const [key, val] of Object.entries(parsed.scores)) {
			if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 100) {
				return `Grade score '${key}' must be a finite number in 0..100.`;
			}
		}
	}
	if (parsed.gates !== undefined) {
		if (!parsed.gates || typeof parsed.gates !== "object" || Array.isArray(parsed.gates)) {
			return "Grade JSON field 'gates' must be an object.";
		}
		for (const [key, val] of Object.entries(parsed.gates)) {
			if (typeof val !== "boolean") {
				return `Grade gate '${key}' must be a boolean.`;
			}
		}
	}
	return null;
}

export function atomicWriteFile(filePath, content) {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
	writeFileSync(tmpPath, content);
	renameSync(tmpPath, filePath);
}

export function removeFileIfExists(filePath) {
	if (existsSync(filePath)) {
		rmSync(filePath, { force: true });
	}
}

export function parseNonCommentLines(filePath) {
	if (!existsSync(filePath)) return [];
	return readFileSync(filePath, "utf8")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith("#"));
}

export function parseTasksFile(evalDir, set) {
	const filePath = join(evalDir, `${set}.txt`);
	if (!existsSync(filePath)) {
		throw new Error(`Missing task list file: ${filePath}`);
	}
	return parseNonCommentLines(filePath).map((line, index) => {
		const tabIndex = line.indexOf("\t");
		const parsed =
			tabIndex > 0
				? { index: index + 1, id: line.slice(0, tabIndex).trim(), prompt: line.slice(tabIndex + 1).trim() }
				: { index: index + 1, id: `t${index + 1}`, prompt: line };
		return { ...parsed, digest: sha256Text(parsed.prompt) };
	});
}

export function parseArmNames(evalDir) {
	return parseNonCommentLines(join(evalDir, "arms.txt")).filter(isSafeIdentifier);
}

export function parseJudgesFile(evalDir) {
	const judges = parseNonCommentLines(join(evalDir, "judges.txt"));
	for (const judge of judges) {
		if (!isSafeIdentifier(judge)) {
			throw new Error(`Invalid judge identifier "${judge}" in judges.txt`);
		}
	}
	assertNoCaseCollisions(judges, "judge");
	return judges;
}

export function parsePositiveIntArg(flagName, raw) {
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed < 1) {
		throw new Error(`Invalid ${flagName} value "${raw ?? ""}"; expected a positive integer.`);
	}
	return parsed;
}

export function parseEvalCliArgs(argv, extraState, handleExtraFlag) {
	const state = {
		evalDir: undefined,
		set: "tasks",
		json: false,
		help: false,
		...extraState,
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "-h" || arg === "--help") {
			state.help = true;
			continue;
		}
		if (arg === "--json") {
			state.json = true;
			continue;
		}
		if (arg === "--set") {
			const next = argv[++i];
			if (next !== "tasks" && next !== "heldout") {
				throw new Error(`Invalid --set value "${next ?? ""}"; expected "tasks" or "heldout".`);
			}
			state.set = next;
			continue;
		}
		const consumed = handleExtraFlag(arg, () => argv[++i], state);
		if (consumed) continue;
		if (arg.startsWith("-")) {
			throw new Error(`Unknown flag: ${arg}`);
		}
		if (state.evalDir) {
			throw new Error(`Unexpected extra positional argument: ${arg}`);
		}
		state.evalDir = arg;
	}

	return state;
}

export function runEvalCli(argv, extraState, handleExtraFlag, printHelp, run, formatText) {
	try {
		const options = parseEvalCliArgs(argv, extraState, handleExtraFlag);
		if (options.help) {
			printHelp();
			process.exit(0);
		}
		if (!options.evalDir) {
			printHelp();
			process.exit(1);
		}
		const output = run(options);
		if (options.json) {
			process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
		} else {
			process.stdout.write(formatText(output));
		}
		if (output && output.ok === false) {
			process.exitCode = 1;
		}
	} catch (error) {
		console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	}
}
