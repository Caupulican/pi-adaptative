import { isDeepStrictEqual } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

import {
	CLONE_CROSS_FORMATS,
	CLONE_LIMITS,
	CLONE_SOURCE_ROOTS,
	discoverCloneCandidates,
	evaluateImplementationCloneRatchet,
	validateCloneReport,
	validateCoverageSummary,
} from "./production-clone-gate.mjs";
import { scanImplementations } from "./implementation-clones.mjs";
import { pruneTemporaryJscpdReports } from "./jscpd-report-retention.mjs";
import { resolvePackageDirectory } from "./lib/tool-resolution.mjs";

import { repoRoot as repositoryRoot, toDisplayPath } from "./lib/cli-flags.mjs";
// Only the scanner is installed: it comes from wherever Node resolves it (this worktree or the checkout that owns it).
// Everything the scanner reads and writes stays in this tree, because this tree is the code being scanned.
const jscpdDirectory = resolvePackageDirectory("jscpd");
const jscpdRunner = jscpdDirectory ? join(jscpdDirectory, "run-jscpd.js") : undefined;
const reportFilename = "jscpd-report.json";

function parseArguments(argv) {
	let reportDir;
	let updateRatchet = false;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--update-ratchet") {
			updateRatchet = true;
			continue;
		}
		if (arg === "--report-dir") {
			const value = argv[++i];
			if (!value || value.startsWith("--") || reportDir !== undefined) {
				throw new Error("usage: node scripts/check-production-clones.mjs [--report-dir <directory>] [--update-ratchet]");
			}
			reportDir = resolve(value);
			continue;
		}
		throw new Error("usage: node scripts/check-production-clones.mjs [--report-dir <directory>] [--update-ratchet]");
	}
	return { reportDir, updateRatchet };
}

function printCloneSummary(report, limit = 25) {
	const clones = [...report.duplicates].sort((left, right) => (right.lines ?? 0) - (left.lines ?? 0));
	for (const clone of clones.slice(0, limit)) {
		const first = clone.firstFile ?? {};
		const second = clone.secondFile ?? {};
		console.error(
			`- ${clone.lines ?? "?"} lines: ${toDisplayPath(first.name ?? "unknown")}:${first.start ?? "?"} <-> ${toDisplayPath(second.name ?? "unknown")}:${second.start ?? "?"}`,
		);
	}
	if (clones.length > limit) console.error(`- ${clones.length - limit} additional clones omitted from console output`);
}

function boundedProcessOutput(result) {
	const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.replace(/\u001b\[[0-9;]*m/gu, "").trim();
	return output.length <= 4_000 ? output : `${output.slice(0, 4_000)}\n... scanner output truncated`;
}

const MAX_SCAN_OUTPUT_BYTES = 4 * 1024 * 1024;

function startScan(args) {
	const child = spawn(process.execPath, [jscpdRunner, ...CLONE_SOURCE_ROOTS, "--config", resolve(repositoryRoot, ".jscpd.json"), ...args], {
		cwd: repositoryRoot,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	let outputBytes = 0;
	let overflow = false;
	const append = (chunk, target) => {
		if (overflow) return target;
		outputBytes += Buffer.byteLength(chunk, "utf8");
		if (outputBytes > MAX_SCAN_OUTPUT_BYTES) {
			overflow = true;
			child.kill();
			return target;
		}
		return target + chunk;
	};
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		stdout = append(chunk, stdout);
	});
	child.stderr.on("data", (chunk) => {
		stderr = append(chunk, stderr);
	});
	const done = new Promise((resolveDone, rejectDone) => {
		let settled = false;
		child.once("error", (error) => {
			if (settled) return;
			settled = true;
			rejectDone(error);
		});
		child.once("close", (status, signal) => {
			if (settled) return;
			settled = true;
			if (overflow) rejectDone(new Error("jscpd output exceeded 4 MiB buffer limit"));
			else resolveDone({ status, signal, stdout, stderr });
		});
	});
	// Prevent unhandled rejections while scanImplementations runs synchronously.
	done.catch(() => {});
	return { child, done };
}

async function stopPendingScans(tasks) {
	for (const task of tasks) {
		if (task.child.exitCode === null && task.child.signalCode === null) task.child.kill();
	}
	await Promise.allSettled(tasks.map((task) => task.done));
}

function pruneOwnedReports(protectedDirectories = []) {
	try {
		const cleanup = pruneTemporaryJscpdReports({ root: tmpdir(), protectedDirectories });
		for (const failure of cleanup.failures) {
			console.error(`jscpd report cleanup skipped ${failure.directory}: ${failure.message}`);
		}
	} catch (error) {
		console.error(`jscpd report cleanup failed safely: ${error instanceof Error ? error.message : String(error)}`);
	}
}

let temporaryReport = false;
let reportDirectory;
let report;
let candidates = [];
let eligibleCandidates = [];
let belowMinimumCandidates = [];

try {
	const { reportDir: requestedReportDirectory, updateRatchet } = parseArguments(process.argv.slice(2));
	pruneOwnedReports(requestedReportDirectory ? [requestedReportDirectory] : []);
	reportDirectory = requestedReportDirectory ?? mkdtempSync(join(tmpdir(), "pi-jscpd-"));
	temporaryReport = requestedReportDirectory === undefined;
	if (requestedReportDirectory !== undefined) mkdirSync(reportDirectory, { recursive: true });

	// Explicit report directories may be reused after a failed scan.
	const manifest = join(reportDirectory, "coverage.json");
	writeFileSync(manifest, JSON.stringify({ complete: false }));
	candidates = discoverCloneCandidates(repositoryRoot);
	if (!jscpdRunner || !existsSync(jscpdRunner)) {
		throw new Error("jscpd is not installed; run npm install --ignore-scripts");
	}
	eligibleCandidates = candidates.filter((candidate) => candidate.lines >= CLONE_LIMITS.minLines);
	belowMinimumCandidates = candidates.filter((candidate) => candidate.lines < CLONE_LIMITS.minLines);
	const reportPath = join(reportDirectory, reportFilename);
	if (existsSync(reportPath)) writeFileSync(reportPath, "{}");

	// Start both jscpd child processes before running the synchronous AST scan so they overlap.
	const coverageTask = startScan([
		"--reporters",
		"silent",
		"--min-tokens",
		"1",
		"--threshold",
		"1000000",
		"--no-colors",
		"--no-tips",
	]);
	const detectionTask = startScan(["--output", reportDirectory, "--cross-formats", CLONE_CROSS_FORMATS]);
	const pendingScans = [coverageTask, detectionTask];
	try {
		const { report: analysis } = scanImplementations(repositoryRoot, candidates);
		const evidence = join(reportDirectory, "implementation-clones.json");
		writeFileSync(evidence, JSON.stringify(analysis, null, 2));
		console.log(`Implementation scan: ${analysis.parsed} JS/TS files, ${analysis.units} functions, ${analysis.regions} initialization regions, ${analysis.textualOnly.length} files with text coverage only.`);
		const formatFindingSites = (sites, limit) =>
			`${sites
				.slice(0, limit)
				.map((s) => `${s.path}:${s.line} ${s.name}`)
				.join(" ↔ ")}${sites.length > limit ? ` and ${sites.length - limit} more` : ""}`;
		const findingsByKind = { implementation: [], workflow: [] };
		for (const kind of ["implementation", "workflow"]) {
			const found = analysis.findings.filter((item) => item.kind === kind);
			findingsByKind[kind] = found;
			console.log(`${found.length} ${kind} families need review (${found.filter(item => item.crossFile).length} across files).`);
			for (const { sequences, sites } of found.slice(0, 5)) {
				console.warn(`- ${sequences.length ? `${sequences[0].join(" → ")} | ` : ""}${formatFindingSites(sites, 2)}`);
			}
		}
		if (analysis.findings.length) console.warn(`Candidate matches require ownership review. Full evidence: ${evidence}`);

		const ratchetPath = resolve(repositoryRoot, "scripts/implementation-clone-ratchet.json");
		const ratchet = JSON.parse(readFileSync(ratchetPath, "utf8"));
		const ratchetResult = evaluateImplementationCloneRatchet(analysis.findings, ratchet);
		if (ratchetResult.failures.length > 0) {
			for (const failure of ratchetResult.failures) console.error(`implementation clone ratchet: ${failure}`);
			for (const { sites } of findingsByKind.implementation.slice(0, 15)) {
				console.error(`- ${formatFindingSites(sites, 3)}`);
			}
			console.error(`Full evidence: ${evidence}`);
			throw new Error(ratchetResult.failures.join(" "));
		}
		if (updateRatchet && ratchetResult.shrunk.length > 0) {
			writeFileSync(ratchetPath, `${JSON.stringify(ratchetResult.nextRatchet, null, "\t")}\n`);
			console.log(`Updated scripts/implementation-clone-ratchet.json (${ratchetResult.shrunk.join(", ")}).`);
		} else if (ratchetResult.shrunk.length > 0) {
			console.log(
				`Implementation clone ratchet shrank (${ratchetResult.shrunk.join(", ")}); run \`node scripts/check-production-clones.mjs --update-ratchet\` to lower the json.`,
			);
		}
		console.log(
			`Implementation clone ratchet passed: ${ratchetResult.families}/${ratchet.maxImplementationFamilies} families (${ratchetResult.crossFileFamilies}/${ratchet.maxCrossFileImplementationFamilies} cross-file, ${ratchetResult.sites}/${ratchet.maxImplementationSites} sites).`,
		);

		const [coverageResult, result] = await Promise.all([coverageTask.done, detectionTask.done]);
		if (coverageResult.signal || coverageResult.status !== 0) {
			const output = boundedProcessOutput(coverageResult);
			throw new Error(
				`jscpd coverage scan exited abnormally (${coverageResult.signal ?? coverageResult.status})${output ? `:\n${output}` : ""}`,
			);
		}
		validateCoverageSummary(`${coverageResult.stdout ?? ""}${coverageResult.stderr ?? ""}`, eligibleCandidates.length);

		if (!existsSync(reportPath)) {
			const output = boundedProcessOutput(result);
			throw new Error(`jscpd did not emit ${reportFilename}${output ? `:\n${output}` : ""}`);
		}
		report = JSON.parse(readFileSync(reportPath, "utf8"));
		const total = validateCloneReport(report);
		if (result.signal || (result.status !== 0 && result.status !== null)) {
			const output = boundedProcessOutput(result);
			throw new Error(`jscpd exited abnormally (${result.signal ?? result.status})${output ? `:\n${output}` : ""}`);
		}

		if (!isDeepStrictEqual(candidates, discoverCloneCandidates(repositoryRoot))) {
			throw new Error("Production sources changed between clone passes. Rescan the current tree.");
		}
		writeFileSync(manifest, JSON.stringify({
			complete: true, limits: CLONE_LIMITS, eligible: eligibleCandidates.length, detectedSources: total.sources, candidates,
		}, null, 2));

		const largestLines = Math.max(...candidates.map((candidate) => candidate.lines));
		const largestBytes = Math.max(...candidates.map((candidate) => candidate.bytes));
		console.log(
			`Textual clone gate passed: ${eligibleCandidates.length}/${candidates.length} eligible/owned files covered, ${total.sources} files in the 50-token detection pass, 0 textual clones (largest ${largestLines} lines / ${largestBytes} bytes).`,
		);
		if (temporaryReport && !analysis.findings.length) rmSync(reportDirectory, { recursive: true, force: true });
	} finally {
		await stopPendingScans(pendingScans);
	}
} catch (error) {
	pruneOwnedReports(reportDirectory ? [reportDirectory] : []);
	console.error(`Production clone gate failed: ${error instanceof Error ? error.message : String(error)}`);
	if (candidates.length > 0) {
		console.error(
			`Coverage: ${eligibleCandidates.length}/${candidates.length} scanner-eligible/owned files; ${belowMinimumCandidates.length} files are shorter than minLines=${CLONE_LIMITS.minLines}.`,
		);
		for (const candidate of belowMinimumCandidates) console.error(`- below detection floor: ${candidate.path} (${candidate.lines} lines)`);
	}
	if (report?.statistics?.total?.sources !== undefined) {
		console.error(`Detection pass: ${report.statistics.total.sources} sources after pinned 50-token/cross-format normalization.`);
	}
	if (report?.duplicates?.length > 0) printCloneSummary(report);
	if (report && reportDirectory) console.error(`Full jscpd evidence: ${join(reportDirectory, reportFilename)}`);
	else console.error("No readable clone report was loaded for this run.");
	process.exitCode = 1;
}
