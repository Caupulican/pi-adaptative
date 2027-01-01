// Matched ceiling comparisons over observed coding trials. No provider calls or setting changes.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { readBoundedTextFileSync } from "../../packages/coding-agent/src/core/util/bounded-file.ts";
import { ACCOUNT_WINDOW_SEED } from "../../packages/coding-agent/src/core/fleet/capacity/account-window.ts";
import { planTrials, summarizeArm } from "./comparison.mjs";

export const SWARM_CEILINGS = [1, 2, 4, 8];

export function swarmStudyScope(plannedTrials) {
	return {
		plannedTrials,
		trialsPerCaseAndRepetition: SWARM_CEILINGS.length,
		baselineArm: `workers-${SWARM_CEILINGS[0]}`,
		includesForegroundOnlyControl: false,
		initialPerAccountWindowSeed: ACCOUNT_WINDOW_SEED,
		providerSpendEstimateUsd: null,
	};
}

export function planSwarmTrials(tasks, repetitions) {
	return planTrials(tasks, repetitions, SWARM_CEILINGS.map((n) => `workers-${n}`)).map((trial) => ({
		...trial,
		workerCeiling: Number(trial.arm.slice("workers-".length)),
	}));
}

export function summarizeSwarm(plan, rows) {
	const expected = new Map(plan.map((trial) => [trial.id, trial]));
	const byId = new Map();
	const invalid = [];
	for (const row of rows) {
		const trial = expected.get(row.id);
		if (!trial || byId.has(row.id) || row.arm !== trial.arm || row.caseId !== trial.caseId ||
			row.repetition !== trial.repetition || row.workerCeiling !== trial.workerCeiling) {
			invalid.push(row.id);
			continue;
		}
		byId.set(row.id, row);
	}
	const complete = plan.length > 0 && expected.size === plan.length && invalid.length === 0 &&
		byId.size === expected.size && plan.every((p) => SWARM_CEILINGS.includes(p.workerCeiling) &&
			p.arm === `workers-${p.workerCeiling}` && p.id === `${p.caseId}-${p.repetition}-${p.arm}`) &&
		SWARM_CEILINGS.every((n) => plan.some((p) => p.workerCeiling === n)) &&
		plan.every((p) => SWARM_CEILINGS.every((n) => expected.has(`${p.caseId}-${p.repetition}-workers-${n}`)));
	const arms = {};
	for (const ceiling of SWARM_CEILINGS) {
		const planned = plan.filter((p) => p.workerCeiling === ceiling);
		const finished = planned.map((p) => byId.get(p.id)).filter(Boolean);
		const observed = finished.filter((r) => r.workerConcurrencyComplete === true &&
			Number.isSafeInteger(r.peakRunningWorkers) && r.peakRunningWorkers >= 0);
		arms[`workers-${ceiling}`] = {
			...summarizeArm(planned, byId, complete),
			workerCeiling: ceiling,
			concurrencyObservedTrials: observed.length,
			peakRunningWorkers: observed.length ? Math.max(...observed.map((r) => r.peakRunningWorkers)) : null,
		};
		const lowerPeaks = SWARM_CEILINGS.filter((n) => n < ceiling)
			.map((n) => arms[`workers-${n}`].peakRunningWorkers ?? 0);
		arms[`workers-${ceiling}`].observedMoreConcurrencyThanLowerCeilings =
			lowerPeaks.length > 0 && arms[`workers-${ceiling}`].peakRunningWorkers > Math.max(1, ...lowerPeaks);
	}
	const measured = complete && rows.every((r) =>
		["accepted", "rejected"].includes(r.status) && Number.isFinite(r.costUsd) && r.costUsd >= 0 &&
		Number.isFinite(r.elapsedMs) && r.elapsedMs > 0 && Number.isSafeInteger(r.corrections) && r.corrections >= 0 &&
		r.workerAttemptsComplete === true && Array.isArray(r.attempts) && r.workerConcurrencyComplete === true &&
		Number.isSafeInteger(r.peakRunningWorkers) && r.peakRunningWorkers >= 0 &&
		r.peakRunningWorkers <= r.workerCeiling && r.peakRunningWorkers <= r.attempts.length);
	const baseline = arms["workers-1"];
	const candidates = measured ? SWARM_CEILINGS.slice(1).filter((ceiling) => {
		const arm = arms[`workers-${ceiling}`];
		if (!arm.observedMoreConcurrencyThanLowerCeilings || arm.accepted === 0 ||
			arm.elapsedMs >= baseline.elapsedMs || arm.knownCostUsd > baseline.knownCostUsd) return false;
		return plan.filter((p) => p.workerCeiling === 1).every((p) => {
			const base = byId.get(p.id);
			const candidate = byId.get(`${p.caseId}-${p.repetition}-workers-${ceiling}`);
			return candidate && !(base.status === "accepted" && candidate.status !== "accepted") &&
				candidate.corrections <= base.corrections;
		});
	}) : [];
	// shortcut: require observed Pareto improvement; repeated live studies are needed before automatic policy changes.
	const recommended = candidates[0] ?? null;
	return {
		complete,
		scope: swarmStudyScope(plan.length),
		comparison: "configured ceilings with observed peak running attempt states",
		arms,
		invalidTrialIds: invalid,
		recommendation: {
			workerCeiling: recommended,
			basis: "descriptive ceiling comparison within this study; statistical confidence is not estimated",
			reason: !measured ? "incomplete or missing outcome, pricing, or concurrency evidence" :
				recommended === null ? "no observed faster parallel arm without higher cost, acceptance regression, or extra corrections" :
				"smallest measured parallel ceiling that is faster without higher total cost, matched acceptance regression, or extra corrections",
			applied: false,
		},
		trials: rows,
	};
}

export function withSwarmSourceEvidence(summary, expectedSourceSha256, sourceSha256, finalSourceSha256) {
	if (typeof expectedSourceSha256 === "string" && /^[a-f0-9]{64}$/.test(expectedSourceSha256) &&
		sourceSha256 === expectedSourceSha256 && finalSourceSha256 === expectedSourceSha256) return summary;
	return {
		...summary,
		recommendation: { ...summary.recommendation, workerCeiling: null, reason: "source stability is unconfirmed" },
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		if (process.argv.length !== 3) throw new Error("Supply a coding-eval swarm study directory.");
		const directory = process.argv[2];
		const read = (name) => JSON.parse(readBoundedTextFileSync(join(directory, name), 16 * 1024 * 1024, name));
		const plan = read("plan.json");
		const report = read("report.json");
		if (!plan.config?.swarmSizing || !Array.isArray(plan.trials) || !Array.isArray(report.trials))
			throw new Error("A swarm-sizing plan and report are required.");
		const result = withSwarmSourceEvidence(summarizeSwarm(plan.trials, report.trials),
			plan.sourceSha256, report.sourceSha256, report.finalSourceSha256);
		console.log(JSON.stringify(result, null, 2));
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
