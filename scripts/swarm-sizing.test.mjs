// Offline comparisons use synthetic observations and never call a provider.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	MAX_SWARM_TRIALS, SWARM_ARMS, SWARM_CEILINGS, SWARM_MIN_REPETITIONS,
	planSwarmTrials, replaySwarmStudy, summarizeSwarm, swarmArmName, withSwarmSourceEvidence,
} from "./coding-eval/swarm-sizing.mjs";

const tasks = [{ id: "repair" }, { id: "review" }];
const plan = planSwarmTrials(tasks, SWARM_MIN_REPETITIONS);
const config = {
	swarmSizing: true, model: "fixture/offline", thinking: "off", candidates: [], timeoutMs: 360000,
	hostedOnly: true, systemOne: false, accountRouting: false, maxCorrections: 1,
};
function prices(workers, costUsd = 0.1) {
	const workerUsd = workers ? 0.04 : 0;
	return {
		costUsd, recordedApiEquivalentUsd: costUsd, pricing: { partial: false },
		models: [
			{ role: "root", model: config.model, calls: 1, costUsd: costUsd - workerUsd, unpricedCalls: 0 },
			...(workers ? [{ role: "subagent", model: config.model, calls: workers, costUsd: workerUsd, unpricedCalls: 0 }] : []),
		],
	};
}
const pin = { provider: "fixture", modelId: "offline", thinkingLevel: "low" };
const observations = (trials = plan) => trials.map((trial) => {
	const elapsedMs = trial.arm === "direct" ? 120 : 100 / trial.workerCeiling;
	return {
		...trial, status: "accepted", corrections: 0, maxCorrections: 1, timeoutMs: 360000,
		requestedThinking: "off", elapsedMs, ...prices(trial.workerCeiling),
		submissions: [{ corrections: 0, findings: [] }],
		swarmTrace: {
			phase: "finished", truncated: false, waitingFor: [],
			transitions: [{ phase: "grading" }, { phase: "finished" }],
		},
		attempts: Array.from({ length: trial.workerCeiling }, (_, id) => ({ id, status: "completed", model: pin })),
		workerSpend: {
			acceptedTasks: trial.workerCeiling, settledTasks: trial.workerCeiling, recordedUsd: trial.workerCeiling ? 0.04 : 0,
			attempts: trial.workerCeiling, missingCosts: 0, missingOutcomes: 0,
		},
		activeTools: trial.arm === "direct" ? ["read"] : ["read", "delegate", "assign", "worktree_sync"],
		settings: {
			workerDelegation: { enabled: trial.arm !== "direct", account: "same", routeProviders: [], modelPins: { default: pin } },
			orchestrator: { delegationGate: false }, worktreeSync: { gate: "on" }, modelRouter: { enabled: true },
			systemOne: { enabled: false },
			...(trial.workerCeiling > 0
				? { fleet: { ceiling: { running: trial.workerCeiling, writers: trial.workerCeiling } } }
				: {}),
		},
		modelPolicy: { local: false },
		foreground: { provider: "fixture", model: "offline", thinking: "low" },
		workerAttemptsComplete: true, workerConcurrencyComplete: true,
		workerGenerationComplete: true, workerGenerationCalls: trial.workerCeiling,
		peakGeneratingWorkers: trial.workerCeiling,
		workerGenerationOverlapMs: trial.workerCeiling > 1 ? Math.floor(elapsedMs / 3) : 0,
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
		const cost = observations().map((r) => r.arm === control ? { ...r, ...prices(r.workerCeiling, 0.09) } : r);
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
		...r, peakRunningWorkers: Math.min(r.workerCeiling, 2), peakGeneratingWorkers: Math.min(r.workerCeiling, 2),
		...prices(r.workerCeiling, r.workerCeiling === 2 ? 0.2 : r.costUsd),
	}));
	const report = summarizeSwarm(plan, rows);
	assert.equal(report.arms["workers-2"].observedMoreConcurrencyThanLowerCeilings, true);
	assert.equal(report.arms["workers-4"].observedMoreConcurrencyThanLowerCeilings, false);
	assert.equal(report.arms["workers-8"].observedMoreConcurrencyThanLowerCeilings, false);
	assert.equal(report.recommendation.workerCeiling, null);
});

test("generation overlap, accepted worker tasks and a real serial comparison are required for advice", () => {
	for (const change of [
		(r) => ({ ...r, workerGenerationComplete: false }),
		(r) => ({ ...r, workerGenerationOverlapMs: null }),
		(r) => ({ ...r, workerGenerationOverlapMs: r.timingWindowMs + 1 }),
		(r) => ({ ...r, workerGenerationCalls: 0 }),
		(r) => ({ ...r, peakGeneratingWorkers: 1, workerGenerationOverlapMs: 0 }),
		(r) => ({ ...r, peakGeneratingWorkers: r.workerCeiling + 1 }),
		(r) => ({ ...r, workerSpend: { ...r.workerSpend, acceptedTasks: 1 } }),
		(r) => ({ ...r, workerSpend: { ...r.workerSpend, missingOutcomes: 1 } }),
		(r) => ({ ...r, workerSpend: { ...r.workerSpend, missingCosts: 1 } }),
	]) {
		const changed = observations().map((r) => r.workerCeiling > 1 && r.repetition === 1 ? change(r) : r);
		assert.equal(summarizeSwarm(plan, changed).recommendation.workerCeiling, null);
	}
	const abstaining = observations().map((r) => r.workerCeiling === 1 ? {
		...r, ...prices(0), attempts: [], peakRunningWorkers: 0, peakGeneratingWorkers: 0, workerGenerationCalls: 0,
		workerSpend: { ...r.workerSpend, attempts: 0, acceptedTasks: 0, settledTasks: 0, recordedUsd: 0 },
	} : r);
	assert.equal(summarizeSwarm(plan, abstaining).recommendation.workerCeiling, null);
	const report = summarizeSwarm(plan, observations());
	assert.equal(report.arms["workers-2"].acceptedWorkerTasks, 12);
	assert.equal(report.arms["workers-2"].peakGeneratingWorkers, 2);
	assert.equal(report.arms["workers-2"].workerGenerationOverlapMs, 96);
});

test("controlled partitioning remains diagnostic even when every forced run wins", () => {
	const controlled = planSwarmTrials([{ id: "incident-partition" }], SWARM_MIN_REPETITIONS);
	const result = summarizeSwarm(controlled, observations(controlled));
	assert.equal(result.includesControlledPartition, true);
	assert.equal(result.recommendation.workerCeiling, null);
	assert.match(result.recommendation.reason, /diagnostic/);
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
	const incomplete = runCli();
	assert.equal(incomplete.complete, true);
	assert.equal(incomplete.arms["workers-2"].accepted, 6);
	assert.equal(incomplete.recommendation.workerCeiling, null);
	save(
		{ config, sourceSha256: fp, trials: plan, cases: tasks },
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

	save(
		{ config: { swarmSizing: "true" }, sourceSha256: fp, trials: plan },
		{ sourceSha256: fp, finalSourceSha256: fp, trials: observations() },
	);
	assert.throws(runCli);
	assert.throws(() => execFileSync(
		process.execPath,
		["--conditions=pi-source", "scripts/coding-eval/swarm-sizing.mjs", "   "],
		{ stdio: "pipe" },
	));
});

test("invalid observations cannot pollute arm aggregates or bypass baseline contamination checks", () => {
	const badConcurrency = observations().map((r) =>
		r.id === "repair-1-workers-4" ? { ...r, peakRunningWorkers: 9, workerOverlapMs: r.timingWindowMs + 1 } :
		r.id === "repair-1-workers-2" ? { ...r, status: "timeout", peakRunningWorkers: 2, peakGeneratingWorkers: 2 } : r,
	);
	const agg = summarizeSwarm(plan, badConcurrency);
	assert.equal(agg.arms["workers-2"].peakRunningWorkers, 2);
	assert.equal(agg.arms["workers-2"].concurrencyObservedTrials, 5);
	assert.equal(agg.arms["workers-4"].peakRunningWorkers, 4);
	assert.equal(agg.arms["workers-4"].concurrencyObservedTrials, 5);
	assert.equal(agg.arms["workers-4"].observedMoreConcurrencyThanLowerCeilings, false);
	assert.equal(agg.arms["workers-2"].generationObservedTrials, 5);
	assert.equal(agg.arms["workers-2"].workerGenerationOverlapMs, null);
	assert.equal(agg.recommendation.workerCeiling, null);

	for (const changed of [
		observations().map((r) => r.workerCeiling > 1 ? { ...r, workerGenerationOverlapMs: r.workerOverlapMs + 1 } : r),
		observations().map((r) => r.arm === "direct" ? { ...r, settings: { ...r.settings, fleet: { ceiling: { running: 1, writers: 1 } } } } : r),
		observations().map((r) => r.arm === "direct" ? { ...r, models: [{ role: "root", calls: 1 }, { role: "subagent", calls: 1 }] } : r),
		observations().map((r) => r.arm === "direct" ? { ...r, activeTools: ["read", "write"] } : r),
		observations().map((r) => r.arm === "workers-2" ? { ...r, settings: { ...r.settings, workerDelegation: { ...r.settings.workerDelegation, modelPins: { default: { modelId: "other" } } } } } : r),
		observations().map((r) => r.arm === "workers-2" ? { ...r, settings: { ...r.settings, workerDelegation: { ...r.settings.workerDelegation, routeProviders: ["other"] } } } : r),
		observations().map((r) => r.arm === "workers-2" ? { ...r, settings: { ...r.settings, worktreeSync: { gate: "off" } } } : r),
		observations().map((r) => r.arm === "workers-2" ? { ...r, settings: { ...r.settings, orchestrator: { delegationGate: true } } } : r),
		observations().map((r) => r.arm === "workers-2" ? { ...r, probeWorker: "fixture/other" } : r),
		observations().map((r) => r.arm === "workers-2" ? { ...r, swarmTrace: { phase: "finished", truncated: true } } : r),
		observations().map((r) => r.arm === "workers-2" ? { ...r, swarmTrace: { phase: "settling", truncated: false } } : r),
		observations().map((r) => r.arm === "workers-2" ? { ...r, pricing: { partial: true } } : r),
		observations().map((r) => r.arm === "workers-2" ? { ...r, workerSpend: { ...r.workerSpend, recordedUsd: r.costUsd + 1 } } : r),
		observations().map((r) => r.arm === "workers-2" ? { ...r, models: r.models.map((m) => m.role === "subagent" ? { ...m, model: "fixture/faster subtree" } : m) } : r),
		observations().map((r) => r.arm === "workers-2" ? { ...r, models: r.models.map((m) => m.role === "root" ? { ...m, model: "fixture/other" } : m) } : r),
		observations().map((r) => ({ ...r, settings: { ...r.settings, workerDelegation: { ...r.settings.workerDelegation, modelPins: { default: { provider: "fixture", modelId: "other", thinkingLevel: "high" } } } } })),
		observations().map((r) => r.arm === "workers-2" ? { ...r, attempts: r.attempts.map((a, i) => i ? a : { ...a, status: "failed" }) } : r),
	]) assert.equal(summarizeSwarm(plan, changed).recommendation.workerCeiling, null);
	// Subtree-labeled worker usage on the same pinned model remains valid.
	const subtreeRows = observations().map((r) => ({
		...r,
		models: r.models.map((m) => m.role === "subagent" ? { ...m, model: `${config.model} subtree` } : m),
	}));
	assert.equal(summarizeSwarm(plan, subtreeRows).recommendation.workerCeiling, 2);
});

test("replaySwarmStudy enforces plan config identity, active state and case metadata", () => {
	const fp = "a".repeat(64);
	const basePlan = { config, sourceSha256: fp, cases: tasks, trials: plan };
	const baseReport = { sourceSha256: fp, finalSourceSha256: fp, active: null, trials: observations() };
	assert.equal(replaySwarmStudy(basePlan, baseReport).recommendation.workerCeiling, 2);
	for (const field of Object.keys(config).filter((name) => name !== "swarmSizing")) {
		const incomplete = { ...config };
		delete incomplete[field];
		assert.equal(replaySwarmStudy({ ...basePlan, config: incomplete }, baseReport).recommendation.workerCeiling, null, field);
	}
	for (const cases of [undefined, [tasks[0]], [...tasks, tasks[1]], [...tasks, { id: "missing" }]])
		assert.equal(replaySwarmStudy({ ...basePlan, cases }, baseReport).recommendation.workerCeiling, null);
	for (const key of ["pricing", "models", "swarmTrace", "submissions", "recordedApiEquivalentUsd"]) {
		const trials = observations();
		delete trials[1][key];
		assert.equal(replaySwarmStudy(basePlan, { ...baseReport, trials }).recommendation.workerCeiling, null, key);
	}
	for (const tamper of [
		(r) => { delete r.settings.workerDelegation.modelPins; },
		(r) => { delete r.settings.worktreeSync; },
		(r) => { delete r.attempts[0].status; },
		(r) => { r.attempts[0].model = { ...pin, thinkingLevel: "high" }; },
		(r) => { r.models[0].costUsd += 0.05; },
		(r) => { r.models[1].calls++; },
		(r) => { r.models[1].unpricedCalls++; },
		(r) => { r.swarmTrace.transitions.shift(); },
		(r) => { r.submissions[0].findings.push("missed defect"); },
		(r) => { delete r.workerSpend.recordedUsd; },
	]) {
		const trials = observations();
		tamper(trials.find((r) => r.workerCeiling === 2));
		assert.equal(replaySwarmStudy(basePlan, { ...baseReport, trials }).recommendation.workerCeiling, null);
	}
	assert.throws(() => replaySwarmStudy({ ...basePlan, trials: [] }, baseReport));
	const forgedActive = replaySwarmStudy(basePlan, { ...baseReport, active: plan[0] });
	assert.equal(forgedActive.recommendation.workerCeiling, null);
	assert.equal(forgedActive.recommendation.reason, "saved report does not match its study plan");
	const inProgress = replaySwarmStudy(basePlan, { ...baseReport, active: plan[0], finalSourceSha256: null });
	assert.equal(inProgress.recommendation.workerCeiling, null);
	assert.equal(inProgress.recommendation.reason, "source stability is unconfirmed");
	const mismatchedCandidates = replaySwarmStudy(
		{ ...basePlan, config: { ...basePlan.config, accountRouting: false, candidates: ["fixture/other"] } },
		{
			...baseReport,
			trials: observations().map((r) => ({
				...r,
				settings: { ...r.settings, workerDelegation: { ...r.settings.workerDelegation, routeProviders: ["fixture/other"] } },
			})),
		},
	);
	assert.equal(mismatchedCandidates.recommendation.workerCeiling, null);
	assert.equal(mismatchedCandidates.recommendation.reason, "saved report does not match its study plan");
	const controlledPlan = planSwarmTrials([{ id: "incident-partition" }], SWARM_MIN_REPETITIONS);
	const controlledNoCases = replaySwarmStudy(
		{ config, sourceSha256: fp, trials: controlledPlan },
		{ sourceSha256: fp, finalSourceSha256: fp, active: null, trials: observations(controlledPlan) },
	);
	assert.equal(controlledNoCases.recommendation.workerCeiling, null);
	assert.match(controlledNoCases.recommendation.reason, /diagnostic/);
	for (const configPatch of [
		{ model: "fixture/other" },
		{ systemOne: true },
		{ accountRouting: true },
		{ maxCorrections: 0 },
		{ maxCorrections: 2 },
		{ thinking: "low" },
		{ timeoutMs: 30000 },
		{ candidates: ["fixture/other"] },
	]) {
		assert.equal(
			replaySwarmStudy({ ...basePlan, config: { ...basePlan.config, ...configPatch } }, baseReport).recommendation.workerCeiling,
			null,
		);
	}
	const localReport = {
		...baseReport,
		trials: observations().map((r) => ({ ...r, modelPolicy: { local: true } })),
	};
	assert.equal(replaySwarmStudy(basePlan, localReport).recommendation.workerCeiling, null);
	assert.equal(
		replaySwarmStudy({ ...basePlan, cases: [...tasks, { id: "incident-partition" }] }, baseReport).recommendation.workerCeiling,
		null,
	);
});

const sourceSha256 = "a".repeat(64);
const savedPlan = { config, sourceSha256, cases: tasks, trials: plan };
const savedReport = (trials) => ({ sourceSha256, finalSourceSha256: sourceSha256, active: null, trials });

test("only supported model roles can contribute to the billed cost of a matched trial", () => {
	for (const role of ["system_one", "worker", "icm"]) {
		const trials = observations();
		for (const row of trials.filter((trial) => trial.arm === "workers-2")) {
			row.models[0].costUsd = 0.05;
			row.models.push({ role, model: "fixture/helper", calls: 2, costUsd: 0.01, unpricedCalls: 0 });
		}
		// Independent history summarization can run with System One disabled.
		const replay = replaySwarmStudy(savedPlan, savedReport(trials));
		assert.equal(replay.recommendation.workerCeiling, role === "icm" ? 2 : null, role);
	}
});

test("inconsistent worker prices, eligibility, model pins and early rejections withhold advice", () => {
	const invalid = {
		unpriced(row) {
			if (row.arm !== "workers-2") return;
			row.models[0].costUsd = 0.1;
			row.models[1].costUsd = 0;
			row.workerSpend.recordedUsd = 1e-10;
		},
		pins(row) {
			row.settings.workerDelegation.modelPins.roles = { implementer: { ...pin, modelId: "other" } };
		},
		tools(row) {
			if (row.arm === "workers-2") row.activeTools.push("plan");
		},
		routing(row) {
			row.settings.workerDelegation.routeProviders = ["fixture/other"];
		},
		rejection(row) {
			if (row.arm !== "direct") return;
			row.status = "rejected";
			row.submissions[0].findings.push("missed defect");
		},
	};
	for (const [name, change] of Object.entries(invalid)) {
		const trials = observations();
		trials.forEach(change);
		assert.equal(summarizeSwarm(plan, trials).recommendation.workerCeiling, null, name);
	}
});

test("replay retains controlled partitioning from the plan, report or individual trial", () => {
	const cases = [{ id: "incident-partition" }];
	const trials = planSwarmTrials(cases, SWARM_MIN_REPETITIONS);
	const marked = observations();
	for (const row of marked) if (row.arm === "workers-2") row.partition = { distinctLandedFeeds: 4 };
	for (const result of [
		replaySwarmStudy({ ...savedPlan, cases, trials },
			{ ...savedReport(observations(trials).slice(0, 2)), active: trials[0], finalSourceSha256: null }),
		replaySwarmStudy(savedPlan, { ...savedReport(observations()), includesControlledPartition: true }),
		replaySwarmStudy(savedPlan, savedReport(marked)),
	]) {
		assert.equal(result.includesControlledPartition, true);
		assert.equal(result.recommendation.workerCeiling, null);
		assert.match(result.recommendation.reason, /diagnostic/);
	}
});

test("a worker-enabled arm can abstain with complete zero-count observations", () => {
	const noActivity = observations().map((r) => r.arm === "workers-8" ? {
		...r, ...prices(0), attempts: [], peakRunningWorkers: 0, peakGeneratingWorkers: 0,
		workerGenerationCalls: 0, workerOverlapMs: 0, workerGenerationOverlapMs: 0,
		workerSpend: { attempts: 0, settledTasks: 0, acceptedTasks: 0, recordedUsd: 0, missingCosts: 0, missingOutcomes: 0 },
	} : r);
	const result = replaySwarmStudy(savedPlan, savedReport(noActivity));
	assert.equal(result.recommendation.workerCeiling, 2);
	const arm = result.arms["workers-8"];
	assert.equal(arm.concurrencyObservedTrials, tasks.length * SWARM_MIN_REPETITIONS);
	assert.equal(arm.generationObservedTrials, tasks.length * SWARM_MIN_REPETITIONS);
	for (const key of ["peakRunningWorkers", "peakGeneratingWorkers", "workerOverlapMs", "workerGenerationOverlapMs",
		"settledWorkerTasks", "acceptedWorkerTasks"]) assert.equal(arm[key], 0, key);
	assert.equal(arm.observedMoreConcurrencyThanLowerCeilings, false);
});

test("an account-routed study can use its configured worker candidates without model pins", () => {
	const routedConfig = { ...config, accountRouting: true, candidates: ["other/fast"] };
	const routedRows = observations().map((r) => ({
		...r,
		attempts: r.attempts.map((a) => ({ ...a, model: { provider: "other", modelId: "fast", thinkingLevel: "low" } })),
		models: r.models.map((m) => m.role === "subagent" ? { ...m, model: "other/fast" } : m),
		settings: {
			...r.settings,
			workerDelegation: {
				enabled: r.arm !== "direct",
				account: "other",
				routeProviders: ["other/fast"],
			},
		},
	}));
	assert.equal(
		replaySwarmStudy({ ...savedPlan, config: routedConfig }, savedReport(routedRows)).recommendation.workerCeiling,
		2,
	);
});
