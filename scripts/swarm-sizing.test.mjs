// Offline comparisons use synthetic observations and never call a provider.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { planSwarmTrials, summarizeSwarm, withSwarmSourceEvidence } from "./coding-eval/swarm-sizing.mjs";

const plan = planSwarmTrials([{ id: "repair" }, { id: "review" }], 2);
const observations = () => plan.map((trial) => ({
	...trial,
	status: "accepted",
	corrections: 0,
	elapsedMs: 100 / trial.workerCeiling,
	costUsd: 0.1,
	attempts: Array.from({ length: trial.workerCeiling }, (_, id) => ({ id })),
	workerAttemptsComplete: true,
	workerConcurrencyComplete: true,
	peakRunningWorkers: trial.workerCeiling,
}));

test("the normal command plans swarm comparisons offline and rejects incompatible probes", () => {
	const args = ["--conditions=pi-source", "scripts/coding-eval/cli.mjs", "--swarm-sizing", "--case", "trace-override"];
	const manifest = JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8" }));
	assert.equal(manifest.config.swarmSizing, true);
	assert.equal(manifest.trials.length, 4);
	assert.equal(manifest.scope.plannedTrials, manifest.trials.length);
	assert.equal(manifest.scope.trialsPerCaseAndRepetition, 4);
	assert.equal(manifest.scope.includesForegroundOnlyControl, false);
	assert.equal(manifest.scope.initialPerAccountWindowSeed, 4);
	assert.equal(manifest.scope.providerSpendEstimateUsd, null);
	assert.deepEqual(manifest.trials.map((p) => p.workerCeiling), [1, 2, 4, 8]);
	assert.throws(() => execFileSync(process.execPath, [...args, "--probe-worker", "fixture/model"], { stdio: "pipe" }));
});

test("ceiling arms are matched and counterbalanced across cases and repetitions", () => {
	assert.equal(plan.length, 16);
	assert.equal(new Set(plan.map((row) => row.id)).size, plan.length);
	assert.deepEqual(plan.slice(0, 4).map((p) => p.workerCeiling), [1, 2, 4, 8]);
	assert.deepEqual(plan.slice(4, 8).map((p) => p.workerCeiling), [8, 4, 2, 1]);
});

test("the smallest observed improving ceiling is advisory and includes total failed-work cost", () => {
	const result = summarizeSwarm(plan, observations());
	assert.equal(result.complete, true);
	assert.equal(result.recommendation.workerCeiling, 2);
	assert.equal(result.recommendation.applied, false);
	assert.match(result.recommendation.basis, /statistical confidence is not estimated/);
	assert.equal(result.scope.baselineArm, "workers-1");
	const rows = observations().map((r) => r.repetition === 2 ? { ...r, status: "rejected" } : r);
	assert.equal(summarizeSwarm(plan, rows).arms["workers-2"].costUsdPerAccepted, 0.2);
});

test("missing, duplicate, unpriced, timed out and incomplete observations cannot recommend a ceiling", () => {
	const rows = observations();
	for (const changed of [
		rows.slice(1), [...rows, rows[0]],
		rows.map((r, i) => i ? r : { ...r, costUsd: null }),
		rows.map((r, i) => i ? r : { ...r, status: "timeout" }),
		rows.map((r, i) => i ? r : { ...r, workerConcurrencyComplete: false }),
		rows.map((r, i) => i ? r : { ...r, workerAttemptsComplete: false }),
		rows.map((r, i) => i ? r : { ...r, workerCeiling: 2 }),
	]) assert.equal(summarizeSwarm(plan, changed).recommendation.workerCeiling, null);
});

test("unexercised ceilings, more expensive work and matched acceptance regressions are withheld", () => {
	const rows = observations();
	for (const changed of [
		rows.map((r) => ({ ...r, peakRunningWorkers: 1 })),
		rows.map((r) => ({ ...r, costUsd: r.workerCeiling * 0.1 })),
		rows.map((r) => r.workerCeiling > 1 ? { ...r, status: "rejected" } : r),
		rows.map((r) => r.workerCeiling > 1 ? { ...r, corrections: 1 } : r),
	]) assert.equal(summarizeSwarm(plan, changed).recommendation.workerCeiling, null);
});

test("unmatched plan membership and impossible peaks cannot produce sizing advice", () => {
	const rows = observations();
	assert.equal(summarizeSwarm(plan.filter((p) => p.id !== rows[0].id), rows.slice(1)).recommendation.workerCeiling, null);
	assert.equal(summarizeSwarm(plan, rows.map((r) => ({ ...r, peakRunningWorkers: 9 }))).recommendation.workerCeiling, null);
});

test("a higher ceiling with no higher observed concurrency receives no scaling credit", () => {
	const rows = observations().map((r) => ({
		...r,
		peakRunningWorkers: Math.min(r.workerCeiling, 2),
		costUsd: r.workerCeiling === 2 ? 0.2 : r.costUsd,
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
