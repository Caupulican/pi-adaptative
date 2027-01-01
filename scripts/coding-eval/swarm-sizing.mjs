// Matched ceiling comparisons over observed coding trials. No provider calls or setting changes.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { readBoundedTextFileSync } from "../../packages/coding-agent/src/core/util/bounded-file.ts";
import { ACCOUNT_WINDOW_SEED } from "../../packages/coding-agent/src/core/fleet/capacity/account-window.ts";
import { planTrials, summarizeArm } from "./comparison.mjs";

export const SWARM_CEILINGS = [1, 2, 4, 8];
export const SWARM_ARMS = ["direct", ...SWARM_CEILINGS.map(swarmArmName)];
export const SWARM_MIN_REPETITIONS = 3;
// Policy tolerance for descriptive advice, not a calibrated estimate of timing noise.
export const SWARM_MIN_SPEEDUP = 0.05;
export const MAX_SWARM_TRIALS = 3000;

export function swarmArmName(ceiling) {
	return ceiling === 0 ? "direct" : SWARM_CEILINGS.includes(ceiling) ? `workers-${ceiling}` : undefined;
}

function ceilingForArm(arm) {
	return arm === "direct" ? 0 : Number(arm.slice("workers-".length));
}

export function swarmStudyScope(plannedTrials, includesForegroundOnlyControl = true) {
	return {
		plannedTrials,
		trialsPerCaseAndRepetition: includesForegroundOnlyControl ? SWARM_ARMS.length : SWARM_CEILINGS.length,
		baselineArm: includesForegroundOnlyControl ? "direct" : "workers-1",
		secondaryBaselineArm: includesForegroundOnlyControl ? "workers-1" : null,
		includesForegroundOnlyControl,
		minimumRepetitionsForAdvice: SWARM_MIN_REPETITIONS,
		minimumMatchedSpeedupForAdvice: SWARM_MIN_SPEEDUP,
		initialPerAccountWindowSeed: ACCOUNT_WINDOW_SEED,
		providerSpendEstimateUsd: null,
	};
}

export function planSwarmTrials(tasks, repetitions) {
	if (!Array.isArray(tasks) || !tasks.length || !Number.isSafeInteger(repetitions) || repetitions < 1 ||
		repetitions > 100 || tasks.length * repetitions * SWARM_ARMS.length > MAX_SWARM_TRIALS ||
		tasks.some((task) => typeof task?.id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(task.id)) ||
		new Set(tasks.map((task) => task.id)).size !== tasks.length)
		throw new Error("Swarm studies require unique bounded case IDs, 1–100 repetitions and at most 3000 trials.");
	return planTrials(tasks, repetitions, SWARM_ARMS).map((trial) => ({
		...trial,
		workerCeiling: ceilingForArm(trial.arm),
	}));
}

export function summarizeSwarm(plan, rows) {
	if (!Array.isArray(plan) || !Array.isArray(rows) || plan.length > MAX_SWARM_TRIALS || rows.length > MAX_SWARM_TRIALS)
		throw new Error("Swarm plan and observation arrays must contain at most 3000 trials.");
	const validPlan = plan.every((p) => typeof p?.caseId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(p.caseId) &&
		Number.isSafeInteger(p.repetition) && p.repetition >= 1 && p.repetition <= 100 && SWARM_ARMS.includes(p.arm) &&
		p.workerCeiling === ceilingForArm(p.arm) && p.id === `${p.caseId}-${p.repetition}-${p.arm}`);
	if (!validPlan) throw new Error("Invalid swarm trial identity, repetition or ceiling.");
	const expected = new Map(plan.map((trial) => [trial.id, trial]));
	const byId = new Map();
	const invalid = [];
	for (const [index, row] of rows.entries()) {
		const trial = expected.get(row?.id);
		if (!trial || byId.has(row.id) || row.arm !== trial.arm || row.caseId !== trial.caseId ||
			row.repetition !== trial.repetition || row.workerCeiling !== trial.workerCeiling) {
			invalid.push(row?.id ?? `observation-${index}`);
			continue;
		}
		byId.set(row.id, row);
	}
	const complete = plan.length > 0 && expected.size === plan.length && invalid.length === 0 &&
		byId.size === expected.size &&
		plan.every((p) => SWARM_ARMS.every((arm) => expected.has(`${p.caseId}-${p.repetition}-${arm}`)));
	const arms = {};
	for (const name of SWARM_ARMS) {
		const ceiling = ceilingForArm(name);
		const planned = plan.filter((p) => p.arm === name);
		const finished = planned.map((p) => byId.get(p.id)).filter(Boolean);
		const observed = finished.filter((r) => r.workerConcurrencyComplete === true &&
			Number.isSafeInteger(r.peakRunningWorkers) && r.peakRunningWorkers >= 0);
		const allObserved = complete && planned.length > 0 && observed.length === planned.length;
		arms[name] = {
			...summarizeArm(planned, byId, complete),
			workerCeiling: ceiling,
			concurrencyObservedTrials: observed.length,
			peakRunningWorkers: observed.length ? Math.max(...observed.map((r) => r.peakRunningWorkers)) : null,
			workerOverlapMs: allObserved && observed.every((r) => Number.isFinite(r.workerOverlapMs) && r.workerOverlapMs >= 0)
				? observed.reduce((sum, r) => sum + r.workerOverlapMs, 0) : null,
		};
		const lowerCeilings = SWARM_CEILINGS.filter((n) => n < ceiling);
		const lowerArms = lowerCeilings.map((n) => arms[`workers-${n}`]);
		const lowerObserved = lowerArms.every((arm) => arm.planned > 0 &&
			arm.concurrencyObservedTrials === arm.planned && arm.peakRunningWorkers !== null);
		arms[name].observedMoreConcurrencyThanLowerCeilings =
			lowerCeilings.length > 0 && allObserved && lowerObserved &&
			arms[name].peakRunningWorkers > Math.max(...lowerCeilings, ...lowerArms.map((arm) => arm.peakRunningWorkers));
	}
	const directTrials = plan.filter((p) => p.arm === "direct");
	const repetitionsByCase = new Map();
	for (const p of directTrials) repetitionsByCase.set(p.caseId, (repetitionsByCase.get(p.caseId) ?? 0) + 1);
	const repeated = repetitionsByCase.size > 0 && [...repetitionsByCase.values()].every((n) => n >= SWARM_MIN_REPETITIONS);
	const reference = rows[0];
	const measured = complete && reference !== undefined && rows.every((r) =>
		["accepted", "rejected"].includes(r.status) && Number.isFinite(r.costUsd) && r.costUsd >= 0 &&
		Number.isFinite(r.elapsedMs) && r.elapsedMs > 0 && Number.isSafeInteger(r.corrections) && r.corrections >= 0 &&
		r.workerAttemptsComplete === true && Array.isArray(r.attempts) && r.workerConcurrencyComplete === true &&
		Array.isArray(r.activeTools) &&
		typeof r.foreground?.provider === "string" && r.foreground.provider.length > 0 &&
		typeof r.foreground?.model === "string" && r.foreground.model.length > 0 &&
		typeof r.foreground?.thinking === "string" && r.foreground.thinking.length > 0 &&
		typeof r.settings?.systemOne?.enabled === "boolean" &&
		(r.settings?.workerDelegation?.account === "same" || r.settings?.workerDelegation?.account === "other") &&
		typeof r.modelPolicy?.local === "boolean" &&
		r.foreground.provider === reference.foreground?.provider &&
		r.foreground.model === reference.foreground?.model &&
		r.foreground.thinking === reference.foreground?.thinking &&
		r.settings.systemOne.enabled === reference.settings?.systemOne?.enabled &&
		r.settings.workerDelegation.account === reference.settings?.workerDelegation?.account &&
		r.modelPolicy.local === reference.modelPolicy?.local &&
		Number.isSafeInteger(r.peakRunningWorkers) && r.peakRunningWorkers >= 0 &&
		r.peakRunningWorkers <= r.workerCeiling && r.peakRunningWorkers <= r.attempts.length &&
		Number.isFinite(r.timingWindowMs) && r.timingWindowMs > 0 && r.timingWindowMs <= r.elapsedMs &&
		Number.isFinite(r.workerOverlapMs) && r.workerOverlapMs >= 0 && r.workerOverlapMs <= r.timingWindowMs &&
		(r.peakRunningWorkers >= 2 || r.workerOverlapMs === 0) &&
		(r.arm === "direct"
			? r.attempts.length === 0 && r.peakRunningWorkers === 0 &&
				!r.activeTools.some((tool) => ["delegate", "assign", "worktree_sync", "plan"].includes(tool)) &&
				r.settings?.workerDelegation?.enabled === false
			: ["delegate", "assign", "worktree_sync"].every((tool) => r.activeTools.includes(tool)) &&
				r.settings?.workerDelegation?.enabled === true &&
				r.settings?.fleet?.ceiling?.running === r.workerCeiling &&
				r.settings?.fleet?.ceiling?.writers === r.workerCeiling));
	const candidates = measured && repeated ? SWARM_CEILINGS.slice(1).filter((ceiling) => {
		const arm = arms[`workers-${ceiling}`];
		if (!arm.observedMoreConcurrencyThanLowerCeilings ||
			![...repetitionsByCase.keys()].every((caseId) => (arm.caseReliability.byCase[caseId]?.accepted ?? 0) >= SWARM_MIN_REPETITIONS))
			return false;
		return directTrials.every((p) => {
			const candidate = byId.get(`${p.caseId}-${p.repetition}-workers-${ceiling}`);
			return candidate?.workerOverlapMs > 0 && ["direct", "workers-1"].every((name) => {
				const base = byId.get(`${p.caseId}-${p.repetition}-${name}`);
				return base && !(base.status === "accepted" && candidate.status !== "accepted") &&
					candidate.corrections <= base.corrections && candidate.costUsd <= base.costUsd &&
					candidate.elapsedMs <= base.elapsedMs * (1 - SWARM_MIN_SPEEDUP);
			});
		});
	}) : [];
	// shortcut: require observed Pareto improvement; repeated live studies are needed before automatic policy changes.
	const recommended = candidates[0] ?? null;
	return {
		complete,
		scope: swarmStudyScope(plan.length, directTrials.length > 0),
		comparison: "direct control and worker ceilings with measured running-state overlap",
		arms,
		invalidTrialIds: invalid,
		recommendation: {
			workerCeiling: recommended,
			basis: "consistent matched descriptive improvements over direct and workers-1; statistical confidence is not estimated",
			reason: !measured ? "incomplete, inconsistent, or missing outcome, pricing, policy, or concurrency evidence" :
				!repeated ? "at least three matched repetitions per case are required for advice" :
				recommended === null ? "no consistently faster overlapping arm without higher matched cost or quality regression against both controls" :
				"smallest overlapping ceiling with at least 5% faster completion and no cost or quality regression in every matched trial against both controls",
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
		if (!plan?.config?.swarmSizing || plan.config.skillMode || plan.config.probeWorker || !Array.isArray(plan.trials) || !Array.isArray(report?.trials))
			throw new Error("A swarm-sizing plan and report are required.");
		const result = withSwarmSourceEvidence(summarizeSwarm(plan.trials, report.trials),
			plan.sourceSha256, report.sourceSha256, report.finalSourceSha256);
		console.log(JSON.stringify(result, null, 2));
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
