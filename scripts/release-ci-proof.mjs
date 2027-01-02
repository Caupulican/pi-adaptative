import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { CI_JOURNEY_SHARDS } from "./lib/regression-plan.mjs";
import { mainCiGateDecision } from "./release-staging.mjs";

const CHECK_STEPS = ["Release staging tests", "Build", "SDK and CLI regressions"];
function requiredJobs(release) {
	const extra = release ? ["Performance regressions", "Dependency fork installation"] : [];
	return new Map(["ubuntu-latest", "windows-latest"].flatMap(label => [
		[`Build, check (${label})`, [...CHECK_STEPS, ...extra,
			...(label === "ubuntu-latest" ? ["Check"] : release ? ["Dependency hardening"] : [])]],
		...Array.from({ length: CI_JOURNEY_SHARDS }, (_, index) =>
			[`Harness journeys ${index + 1}/${CI_JOURNEY_SHARDS} (${label})`, ["Build", "Harness journeys"]]),
	]));
}
const BASE_JOBS = requiredJobs(false);
const RELEASE_JOBS = requiredJobs(true);

const CALLER_JOB_PREFIX = "quality-gate / ";

/** Tag publication nests ci.yml under build-binaries, which prefixes every called job. */
export function normalizeCiJobs(jobs) {
	if (!Array.isArray(jobs)) return [];
	return jobs.map((job) => ({
		...job,
		name: typeof job.name === "string" && job.name.startsWith(CALLER_JOB_PREFIX)
			? job.name.slice(CALLER_JOB_PREFIX.length)
			: job.name,
	}));
}

/** Each required job and step must have one unambiguous successful result. */
export function hasCompleteCiMatrix(jobs) {
	return jobsPassed(jobs, RELEASE_JOBS);
}

export function hasFullBaseMatrix(jobs) {
	return jobsPassed(jobs, BASE_JOBS);
}

function jobsPassed(jobs, requiredJobs) {
	if (!Array.isArray(jobs)) return false;
	return [...requiredJobs].every(([name, required]) => {
		const matches = jobs.filter((job) => job?.name === name);
		const [job] = matches;
		if (matches.length !== 1 || job.status !== "completed" || job.conclusion !== "success" || !Array.isArray(job.steps)) return false;
		return required.every((step) => {
			const results = job.steps.filter((entry) => entry?.name === step);
			return results.length === 1 && results[0].conclusion === "success";
		});
	});
}

function readCommand(command, args) {
	return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 8 * 1024 * 1024 });
}

/**
 * The full matrix must belong to this source tree. A tag workflow is still in progress when
 * provenance reads it, so the caller's quality-gate jobs count before that run's own conclusion.
 * A finished standalone ci.yml run remains proof when there is no caller matrix.
 */
export function requireCiProof(sha, repo, read = readCommand, callerRunId) {
	const hasMatrix = (id, listedSha) => {
		const detail = JSON.parse(read("gh", ["run", "view", String(id), "-R", repo, "--json", "jobs,headSha"]));
		return (detail.headSha ?? listedSha) === sha && hasCompleteCiMatrix(normalizeCiJobs(detail.jobs));
	};
	if (callerRunId && hasMatrix(callerRunId)) return Number(callerRunId);
	const runs = JSON.parse(read("gh", ["run", "list", "-R", repo, "--workflow=ci.yml", "--commit", sha,
		"--limit", "100", "--json", "databaseId,headSha,status,conclusion,event"])).filter((run) => run.event !== "pull_request");
	const id = findCiProof(runs, sha, hasMatrix);
	if (id !== undefined) return id;
	throw new Error(`ci.yml has no successful complete Linux/Windows matrix for tested commit ${sha}`);
}

export function findCiProof(runs, sha, hasMatrix) {
	// Newest first. An incomplete success can defer to another success, but never across a failed or pending run.
	for (const run of runs) {
		const decision = mainCiGateDecision([run], sha);
		if (decision.verdict === "missing" || decision.conclusion === "cancelled") continue;
		if (decision.verdict !== "green")
			throw new Error(`ci.yml has no current successful complete run for tested commit ${sha}`);
		if (hasMatrix(run.databaseId, run.headSha)) return run.databaseId;
	}
}

/** Tag publication proves the tagged tree itself; there is no parent-inheritance skip. */
export function requireReleaseCiProof(sha, repo, read = readCommand) {
	return requireCiProof(sha, repo, read);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const [sha, repo] = process.argv.slice(2);
		if (!/^[a-f0-9]{40}$/iu.test(sha ?? "") || !repo) throw new Error("Usage: release-ci-proof.mjs <sha> <repo>");
		const run = requireCiProof(sha, repo, readCommand, process.env.GITHUB_RUN_ID);
		console.log(`Complete CI matrix proven by run ${run}`);
	} catch (error) {
		console.error(`::error::${error.message}`);
		process.exitCode = 1;
	}
}
