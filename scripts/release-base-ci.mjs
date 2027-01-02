/** Verify the exact release parent before any release mutation or tag push. */
import { execFileSync } from "node:child_process";
import { findCiProof, hasFullBaseMatrix } from "./release-ci-proof.mjs";
import { ReleaseRaceError } from "./release-recovery.mjs";
import { decisiveRun, mainCiGateDecision } from "./release-staging.mjs";

function github(args) {
	return execFileSync("gh", args, {
		encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 8 * 1024 * 1024,
		timeout: args[1] === "watch" ? 35 * 60_000 : 60_000,
	});
}

function waitForIndex() {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
}

function requireGreen(runs, sha) {
	const decision = mainCiGateDecision(runs, sha);
	if (decision.verdict !== "green") {
		const state = decision.verdict === "red" ? `concluded "${decision.conclusion}"` :
			decision.verdict === "wait" ? `is ${decision.status}` : "has no run";
		throw new Error(`ci.yml on ${sha} ${state}; main is not releasable.\n  ${runs.map(run => run.url).join("\n  ")}`);
	}
}

// A resumed promotion may have an older base. Only preparation can dispatch on main.
// A matching SHA in the run list alone does not prove that both platforms ran in full.
export function requireFullBaseCi(sha, repo, { prepare = false, gh = github, wait = waitForIndex } = {}) {
	const list = () => JSON.parse(gh(["run", "list", "-R", repo, "--workflow=ci.yml", "--branch", "main",
		"--commit", sha, "--json", "databaseId,headSha,status,conclusion,url,event", "--limit", "100"]))
		.filter(run => run.headSha === sha && ["push", "workflow_dispatch"].includes(run.event));
	const complete = id => {
		const detail = JSON.parse(gh(["run", "view", String(id), "-R", repo, "--json", "headSha,status,conclusion,jobs"]));
		return detail.headSha === sha && detail.status === "completed" && detail.conclusion === "success" &&
			hasFullBaseMatrix(detail.jobs);
	};
	const watch = id => {
		console.log(`Waiting for CI run ${id} on ${sha}...`);
		gh(["run", "watch", String(id), "-R", repo, "--exit-status", "--interval", "20"]);
	};
	const pushes = entries => entries.filter(run => run.event === "push");
	let runs = list();
	// A newly pushed tip can precede its Actions index entry. Retry only missing evidence, never a dispatch.
	for (let retry = 0; prepare && !runs.length && retry < 5; retry++) {
		wait();
		runs = list();
	}
	const push = decisiveRun(pushes(runs));
	// A release restarted after losing a race can arrive before the new tip's push CI finishes.
	if (push) {
		if (prepare && push.status !== "completed") {
			watch(push.databaseId);
			runs = list();
		}
		requireGreen(pushes(runs), sha);
	}
	const dispatches = entries => entries.filter(run => run.event === "workflow_dispatch");
	const dispatch = decisiveRun(dispatches(runs));
	if (prepare && dispatch && dispatch.status !== "completed") {
		watch(dispatch.databaseId);
		runs = list();
		if (push || pushes(runs).length) requireGreen(pushes(runs), sha);
	}
	requireGreen(runs, sha);
	const proof = findCiProof(dispatches(runs), sha, complete);
	if (proof !== undefined) return proof;
	if (!prepare) throw new Error(`No complete Linux/Windows CI on release parent ${sha}. Refusing to tag.`);

	// Use the returned run ID. Never replay an ambiguous dispatch or accept a newer main.
	const response = gh(["api", "--method", "POST", `repos/${repo}/actions/workflows/ci.yml/dispatches`,
		"-H", "X-GitHub-Api-Version: 2026-03-10", "-f", "ref=main", "-f", "inputs[full_suite]=true"]);
	const id = JSON.parse(response).workflow_run_id;
	if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Full CI run ID unavailable. Check Actions before retrying.");
	const current = JSON.parse(gh(["run", "view", String(id), "-R", repo, "--json", "headSha"]));
	if (typeof current.headSha !== "string" || !/^[a-f0-9]{40}$/.test(current.headSha))
		throw new Error(`Full CI run ${id} has no readable revision.`);
	if (current.headSha !== sha)
		throw new ReleaseRaceError(`Full CI run ${id} targets ${current.headSha}, expected ${sha}.`);
	watch(id);
	const updated = list();
	if (push || pushes(updated).length) requireGreen(pushes(updated), sha);
	requireGreen(updated, sha);
	const latest = decisiveRun(dispatches(updated));
	if (latest?.databaseId !== id || latest.conclusion !== "success" || !complete(id))
		throw new Error(`Run ${id} did not prove a complete Linux/Windows matrix on release base ${sha}.`);
	return id;
}
