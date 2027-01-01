// Offline comparisons use synthetic observations and never call a provider.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	MAX_SWARM_TRIALS, SWARM_ARMS, SWARM_CEILINGS, SWARM_MIN_REPETITIONS,
	planSwarmTrials, summarizeSwarm, swarmArmName, withSwarmSourceEvidence,
} from "./coding-eval/swarm-sizing.mjs";

const tasks = [{ id: "repair" }, { id: "review" }];
const plan = planSwarmTrials(tasks, SWARM_MIN_REPETITIONS);
const observations = (trials = plan) => trials.map((trial) => {
	const elapsedMs = trial.arm === "direct" ? 120 : 100 / trial.workerCeiling;
	return {
		...trial, status: "accepted", corrections: 0, elapsedMs, costUsd: 0.1,
		attempts: Array.from({ length: trial.workerCeiling }, (_, id) => ({ id })),
		activeTools: trial.arm === "direct" ? ["read"] : ["read", "delegate", "assign", "worktree_sync"],
		settings: {
			workerDelegation: { enabled: trial.arm !== "direct", account: "same" },
			systemOne: { enabled: false },
			...(trial.workerCeiling > 0
				? { fleet: { ceiling: { running: trial.workerCeiling, writers: trial.workerCeiling } } }
				: {}),
		},
		modelPolicy: { local: false },
		foreground: { provider: "fixture", model: "offline", thinking: "low" },
		workerAttemptsComplete: true, workerConcurrencyComplete: true,
		peakRunningWorkers: trial.workerCeiling, timingWindowMs: elapsedMs - 1,
		workerOverlapMs: trial.workerCeiling > 1 ? elapsedMs / 2 : 0,
	};
});

test("the normal command plans a true direct control offline and rejects incompatible probes", () => {
	const args = ["--conditions=pi-source", "scripts/coding-eval/cli.mjs", "--swarm-sizing", "--case", "trace-override"];
	const manifest = JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8" }));
	assert.equal(manifest.config.swarmSizing, true);
	assert.equal(manifest.trials.length, SWARM_ARMS.length);
	assert.equal(manifest.scope.plannedTrials, manifest.trials.length);
	assert.equal(manifest.scope.trialsPerCaseAndRepetition, SWARM_ARMS.length);
	assert.equal(manifest.scope.includesForegroundOnlyControl, true);
	assert.equal(manifest.scope.minimumRepetitionsForAdvice, SWARM_MIN_REPETITIONS);
	assert.equal(manifest.scope.providerSpendEstimateUsd, null);
	assert.deepEqual(manifest.trials.map((p) => p.arm), SWARM_ARMS);
	assert.deepEqual(manifest.trials.map((p) => p.workerCeiling), [0, ...SWARM_CEILINGS]);
	assert.throws(() => execFileSync(process.execPath, [...args, "--probe-worker", "fixture/model"], { stdio: "pipe" }));
});

test("control and ceiling arms are matched, bounded and counterbalanced", () => {
	assert.equal(plan.length, tasks.length * SWARM_MIN_REPETITIONS * SWARM_ARMS.length);
	assert.equal(new Set(plan.map((row) => row.id)).size, plan.length);
	assert.deepEqual(plan.slice(0, SWARM_ARMS.length).map((p) => p.arm), SWARM_ARMS);
	assert.deepEqual(plan.slice(SWARM_ARMS.length, 2 * SWARM_ARMS.length).map((p) => p.arm), [...SWARM_ARMS].reverse());
	for (const repetitions of [0, 101, 1.5, NaN]) assert.throws(() => planSwarmTrials(tasks, repetitions));
	assert.throws(() => planSwarmTrials([{ id: "same" }, { id: "same" }], 1));
	assert.throws(() => planSwarmTrials([{ id: "../invalid" }], 1));
	assert.throws(() => summarizeSwarm(Array(MAX_SWARM_TRIALS + 1).fill(plan[0]), []));
	for (const ceiling of [-1, 3, NaN, "2"]) assert.equal(swarmArmName(ceiling), undefined);
	assert.equal(swarmArmName(0), "direct");
	assert.throws(() => summarizeSwarm([{ ...plan[0], workerCeiling: 3 }], []));
});

test("the smallest consistently improving ceiling is advisory and includes failed-work cost", () => {
	const result = summarizeSwarm(plan, observations());
	assert.equal(result.complete, true);
	assert.equal(result.recommendation.workerCeiling, 2);
	assert.equal(result.recommendation.applied, false);
	assert.match(result.recommendation.basis, /statistical confidence is not estimated/);
	assert.equal(result.scope.baselineArm, "direct");
	assert.equal(result.scope.secondaryBaselineArm, "workers-1");
	const rows = observations().map((r) => r.repetition === 2 ? { ...r, status: "rejected" } : r);
	assert.ok(Math.abs(summarizeSwarm(plan, rows).arms["workers-2"].costUsdPerAccepted - 0.15) < 1e-9);
});

test("one or two repetitions, small gains and inconsistent timing cannot recommend a ceiling", () => {
	for (const count of [1, 2]) {
		const short = planSwarmTrials(tasks, count);
		assert.equal(summarizeSwarm(short, observations(short)).recommendation.workerCeiling, null);
	}
	for (const rows of [
		observations().map((r) => r.workerCeiling > 1 ? { ...r, elapsedMs: 99 } : r),
		observations().map((r) => r.workerCeiling > 1 && r.repetition === 3 ? { ...r, elapsedMs: 130 } : r),
	]) assert.equal(summarizeSwarm(plan, rows).recommendation.workerCeiling, null);
});

test("missing, duplicate, unpriced and incomplete observations withhold advice", () => {
	const rows = observations();
	for (const changed of [
		rows.slice(1), [...rows, rows[0]], [...rows.slice(1), null],
		rows.map((r, i) => i ? r : { ...r, costUsd: null }),
		rows.map((r, i) => i ? r : { ...r, status: "timeout" }),
		rows.map((r, i) => i ? r : { ...r, workerConcurrencyComplete: false }),
		rows.map((r, i) => i ? r : { ...r, workerAttemptsComplete: false }),
		rows.map((r, i) => i ? r : { ...r, workerCeiling: 2 }),
		rows.map((r, i) => i ? r : { ...r, foreground: undefined }),
	]) assert.equal(summarizeSwarm(plan, changed).recommendation.workerCeiling, null);
});

test("advice guards matched quality and cost against both direct and serial delegation controls", () => {
	for (const control of ["direct", "workers-1"]) {
		const cost = observations().map((r) => r.arm === control ? { ...r, costUsd: 0.09 } : r);
		assert.equal(summarizeSwarm(plan, cost).recommendation.workerCeiling, null);
	}
	for (const changed of [
		observations().map((r) => r.workerCeiling > 1 ? { ...r, status: "rejected" } : r),
		observations().map((r) => r.workerCeiling > 1 ? { ...r, corrections: 1 } : r),
		observations().map((r) => r.workerCeiling > 1 ? { ...r, foreground: { ...r.foreground, model: "other" } } : r),
		observations().map((r) => r.arm === "direct" ? { ...r, activeTools: ["read", "delegate"] } : r),
		observations().map((r) => r.arm === "direct" ? { ...r, settings: { workerDelegation: { enabled: true } } } : r),
	]) assert.equal(summarizeSwarm(plan, changed).recommendation.workerCeiling, null);
});

test("only complete positive running-state overlap supports parallel advice", () => {
	for (const changed of [
		observations().map((r) => ({ ...r, workerOverlapMs: 0 })),
		observations().map((r) => ({ ...r, workerOverlapMs: undefined })),
		observations().map((r) => r.workerCeiling > 1 && r.repetition === 3 ? { ...r, workerOverlapMs: 0 } : r),
		observations().map((r) => ({ ...r, workerOverlapMs: r.timingWindowMs + 1 })),
		observations().map((r) => ({ ...r, timingWindowMs: r.elapsedMs + 1 })),
		observations().map((r) => ({ ...r, peakRunningWorkers: 9 })),
	]) assert.equal(summarizeSwarm(plan, changed).recommendation.workerCeiling, null);
	const rows = observations();
	assert.equal(summarizeSwarm(plan.filter((p) => p.id !== rows[0].id), rows.slice(1)).recommendation.workerCeiling, null);
});

test("a higher ceiling with unchanged achieved concurrency receives no scaling credit", () => {
	const rows = observations().map((r) => ({
		...r, peakRunningWorkers: Math.min(r.workerCeiling, 2), costUsd: r.workerCeiling === 2 ? 0.2 : r.costUsd,
	}));
	const report = summarizeSwarm(plan, rows);
	assert.equal(report.arms["workers-2"].observedMoreConcurrencyThanLowerCeilings, true);
	assert.equal(report.arms["workers-4"].observedMoreConcurrencyThanLowerCeilings, false);
	assert.equal(report.arms["workers-8"].observedMoreConcurrencyThanLowerCeilings, false);
	assert.equal(report.recommendation.workerCeiling, null);
});

test("live and saved reports share the same source stability requirement", () => {
	const report = summarizeSwarm(plan, observations());
	const fingerprint = "a".repeat(64);
	assert.equal(withSwarmSourceEvidence(report, fingerprint, fingerprint, fingerprint).recommendation.workerCeiling, 2);
	for (const source of [[fingerprint, fingerprint, null], [undefined, undefined, undefined],
		[fingerprint, "b".repeat(64), fingerprint]]) {
		assert.equal(withSwarmSourceEvidence(report, ...source).recommendation.workerCeiling, null);
	}
	assert.equal(report.recommendation.workerCeiling, 2);
});

test("higher ceilings must exceed lower ceiling caps and incomplete lower arms withhold scaling credit", () => {
	const withinLowerCap = observations().map((r) =>
		r.arm === "workers-2" ? { ...r, peakRunningWorkers: 1, workerOverlapMs: 0 } :
		r.arm === "workers-4" ? { ...r, peakRunningWorkers: 2, workerOverlapMs: 5 } :
		r.arm === "workers-8" ? { ...r, peakRunningWorkers: 4, workerOverlapMs: 5 } : r,
	);
	const capReport = summarizeSwarm(plan, withinLowerCap);
	assert.equal(capReport.arms["workers-4"].observedMoreConcurrencyThanLowerCeilings, false);
	assert.equal(capReport.arms["workers-8"].observedMoreConcurrencyThanLowerCeilings, false);
	assert.equal(capReport.recommendation.workerCeiling, null);

	const partial = observations().map((r) =>
		r.id === "repair-1-workers-2" ? { ...r, workerConcurrencyComplete: false, workerOverlapMs: null } : r,
	);
	const partialReport = summarizeSwarm(plan, partial);
	assert.equal(partialReport.arms["workers-2"].workerOverlapMs, null);
	assert.equal(partialReport.arms["workers-4"].observedMoreConcurrencyThanLowerCeilings, false);
	assert.equal(partialReport.recommendation.workerCeiling, null);
});

test("misconfigured controls, unmatched execution policies and unsolved cases withhold advice", () => {
	for (const changed of [
		observations().map((r) => r.arm === "direct" ? { ...r, activeTools: ["read", "plan"] } : r),
		observations().map((r) => r.arm === "workers-2" ? { ...r, activeTools: ["read", "delegate"] } : r),
		observations().map((r) => r.arm === "workers-1" ? { ...r, settings: { ...r.settings, workerDelegation: { enabled: false, account: "same" } } } : r),
		observations().map((r) => r.arm === "workers-2" ? { ...r, settings: { ...r.settings, fleet: { ceiling: { running: 8, writers: 2 } } } } : r),
		observations().map((r) => r.arm === "workers-2" ? { ...r, settings: { ...r.settings, fleet: { ceiling: { running: 2, writers: 8 } } } } : r),
		observations().map((r) => r.arm === "workers-2" ? { ...r, settings: { ...r.settings, systemOne: { enabled: true } } } : r),
		observations().map((r) => r.arm === "workers-2" ? { ...r, settings: { ...r.settings, workerDelegation: { enabled: true, account: "other" } } } : r),
		observations().map((r) => r.arm === "workers-2" ? { ...r, modelPolicy: { local: true } } : r),
		observations().map((r) => r.arm === "workers-2" ? { ...r, foreground: { ...r.foreground, model: "other" } } : r),
		observations().map((r) => ({ ...r, settings: { ...r.settings, systemOne: undefined } })),
		observations().map((r) => ({ ...r, settings: { ...r.settings, workerDelegation: { enabled: r.arm !== "direct" } } })),
		observations().map((r) => ({ ...r, modelPolicy: undefined })),
		observations().map((r) => r.caseId === "repair" ? { ...r, status: "rejected" } : r),
		observations().map((r) => r.repetition !== 1 ? { ...r, status: "rejected" } : r),
	]) assert.equal(summarizeSwarm(plan, changed).recommendation.workerCeiling, null);
});

test("standalone CLI validates saved 5-arm, legacy 4-arm and probe plans offline", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-swarm-sizing-cli-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const fp = "a".repeat(64);
	const save = (planData, reportData) => {
		writeFileSync(join(dir, "plan.json"), JSON.stringify(planData));
		writeFileSync(join(dir, "report.json"), JSON.stringify(reportData));
	};
	const runCli = () => JSON.parse(execFileSync(
		process.execPath,
		["--conditions=pi-source", "scripts/coding-eval/swarm-sizing.mjs", dir],
		{ encoding: "utf8" },
	));

	save(
		{ config: { swarmSizing: true }, sourceSha256: fp, trials: plan },
		{ sourceSha256: fp, finalSourceSha256: fp, trials: observations() },
	);
	assert.equal(runCli().recommendation.workerCeiling, 2);

	const legacyPlan = plan.filter((trial) => trial.arm !== "direct");
	save(
		{ config: { swarmSizing: true }, sourceSha256: fp, trials: legacyPlan },
		{ sourceSha256: fp, finalSourceSha256: fp, trials: observations(legacyPlan) },
	);
	const legacy = runCli();
	assert.equal(legacy.recommendation.workerCeiling, null);
	assert.equal(legacy.scope.includesForegroundOnlyControl, false);

	save(
		{ config: { swarmSizing: true, probeWorker: "fixture/model" }, sourceSha256: fp, trials: plan },
		{ sourceSha256: fp, finalSourceSha256: fp, trials: observations() },
	);
	assert.throws(runCli);
});
