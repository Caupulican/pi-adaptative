// Matched ceiling comparisons over observed coding trials. No provider calls or setting changes.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { readBoundedTextFileSync } from "../../packages/coding-agent/src/core/util/bounded-file.ts";
import { isPlainRecord } from "../../packages/coding-agent/src/core/util/value-guards.ts";
import { ORCHESTRATION_THINKING_LEVELS } from "../../packages/coding-agent/src/core/orchestration/contracts.ts";
import { ACCOUNT_WINDOW_SEED } from "../../packages/coding-agent/src/core/fleet/capacity/account-window.ts";
import { planTrials, summarizeArm } from "./comparison.mjs";
import { incidentPartitionCase } from "./incident-case.mjs";
import { canMeasureWorkerGeneration } from "./worker-generation.mjs";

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

const CONTROLLED_REASON = "explicit partitioning is diagnostic and cannot establish a free-choice ceiling";
const DELEGATION_TOOLS = new Set(["delegate", "assign", "worktree_sync", "plan"]);
const MODEL_ROLES = new Set(["root", "subagent", "icm", "system_one"]);
const baseTools = (tools) => [...new Set(tools.filter((tool) => !DELEGATION_TOOLS.has(tool)))].sort();

function observedConcurrency(row) {
	return ["accepted", "rejected"].includes(row?.status) &&
		row.workerConcurrencyComplete === true && Array.isArray(row.attempts) &&
		Number.isFinite(row.elapsedMs) && row.elapsedMs > 0 &&
		Number.isSafeInteger(row.peakRunningWorkers) && row.peakRunningWorkers >= 0 &&
		row.peakRunningWorkers <= row.workerCeiling && row.peakRunningWorkers <= row.attempts.length &&
		Number.isFinite(row.timingWindowMs) && row.timingWindowMs > 0 && row.timingWindowMs <= row.elapsedMs &&
		Number.isFinite(row.workerOverlapMs) && row.workerOverlapMs >= 0 && row.workerOverlapMs <= row.timingWindowMs &&
		(row.peakRunningWorkers >= 2 || row.workerOverlapMs === 0) &&
		(row.arm !== "direct" || (row.attempts.length === 0 && row.peakRunningWorkers === 0));
}

function observedGeneration(row) {
	const { workerGenerationCalls: calls, peakGeneratingWorkers: peak, workerGenerationOverlapMs: overlap } = row;
	return observedConcurrency(row) && row.workerGenerationComplete === true &&
		Number.isSafeInteger(calls) && calls >= row.attempts.length &&
		(calls === 0 || row.attempts.length > 0) &&
		Number.isSafeInteger(peak) && peak >= 0 && peak <= row.peakRunningWorkers && peak <= calls &&
		Number.isSafeInteger(overlap) && overlap >= 0 && overlap <= row.timingWindowMs && overlap <= row.workerOverlapMs &&
		(peak >= 2 ? overlap > 0 && row.workerOverlapMs > 0 : overlap === 0);
}

function observedTasks(row) {
	const spend = row.workerSpend;
	return ["accepted", "rejected"].includes(row?.status) &&
		row.workerAttemptsComplete === true && Array.isArray(row.attempts) &&
		spend?.attempts === row.attempts.length && spend.missingOutcomes === 0 &&
		Number.isSafeInteger(spend.settledTasks) && spend.settledTasks >= 0 && spend.settledTasks <= spend.attempts &&
		Number.isSafeInteger(spend.acceptedTasks) && spend.acceptedTasks >= 0 && spend.acceptedTasks <= spend.settledTasks &&
		(row.arm !== "direct" || (spend.attempts === 0 && spend.settledTasks === 0 && spend.acceptedTasks === 0));
}

// A descriptive total can survive a missing receipt. Advice requires final, reconcilable evidence.
function observedTrialEvidence(row) {
	const { pricing, models, costUsd, workerSpend, swarmTrace, submissions, corrections } = row;
	const expectedModel = `${row.foreground?.provider}/${row.foreground?.model}`;
	const pinned = row.settings?.workerDelegation?.account === "same";
	const matchesPin = (binding) => binding?.provider === row.foreground?.provider &&
		binding?.modelId === row.foreground?.model && binding?.thinkingLevel === row.foreground?.thinking;
	const pins = row.settings?.workerDelegation?.modelPins;
	if (pinned ? !isPlainRecord(pins) || Object.keys(pins).length !== 1 || !matchesPin(pins.default) : pins !== undefined) return false;
	if (!isPlainRecord(pricing) || pricing.partial !== false || pricing.history ||
		!Number.isFinite(costUsd) || costUsd < 0 || row.recordedApiEquivalentUsd !== costUsd ||
		!Array.isArray(models) || !models.some((m) => m?.role === "root" && m.model === expectedModel) ||
		row.attempts.some((a) => !canMeasureWorkerGeneration(a?.status) || (pinned && !matchesPin(a.model))) ||
		!isPlainRecord(swarmTrace) || swarmTrace.truncated !== false || swarmTrace.phase !== "finished" ||
		!Array.isArray(swarmTrace.waitingFor) || swarmTrace.waitingFor.length ||
		!Array.isArray(swarmTrace.transitions) || swarmTrace.transitions.at(-1)?.phase !== "finished" ||
		!swarmTrace.transitions.some((t) => t?.phase === "grading") ||
		!Number.isSafeInteger(row.maxCorrections) || row.maxCorrections < 0 ||
		(row.status === "accepted" ? corrections > row.maxCorrections : corrections !== row.maxCorrections) ||
		!Array.isArray(submissions) || submissions.length !== corrections + 1 ||
		!submissions.every((s, i) => s?.corrections === i && Array.isArray(s.findings) &&
			(s.findings.length === 0) === (i === corrections && row.status === "accepted"))) return false;
	let total = 0;
	let workerUsd = 0;
	let calls = 0;
	for (const model of models) {
		if (!MODEL_ROLES.has(model?.role) || typeof model?.model !== "string" || !model.model ||
			!Number.isSafeInteger(model.calls) || model.calls < 1 || model.unpricedCalls !== 0 ||
			!Number.isFinite(model.costUsd) || model.costUsd < 0) return false;
		if (model.role === "root" && row.settings?.systemOne?.enabled === false && model.model !== expectedModel)
			return false;
		if (model.role === "system_one" && row.settings?.systemOne?.enabled !== true) return false;
		if (model.role === "subagent" && pinned &&
			model.model !== expectedModel && model.model !== `${expectedModel} subtree`) return false;
		total += model.costUsd;
		if (model.role === "subagent") {
			calls += model.calls;
			workerUsd += model.costUsd;
		}
	}
	return Math.abs(total - costUsd) <= 1e-9 && calls === row.workerGenerationCalls &&
		workerSpend.missingCosts === 0 && Number.isFinite(workerSpend.recordedUsd) &&
		(calls ? workerUsd > 0 && workerSpend.recordedUsd > 0 && workerSpend.recordedUsd <= workerUsd + 1e-9 : workerSpend.recordedUsd === 0);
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
		const observed = finished.filter(observedConcurrency);
		const allObserved = complete && planned.length > 0 && observed.length === planned.length;
		const generation = finished.filter(observedGeneration);
		const allGenerated = allObserved && generation.length === planned.length;
		const allTasks = complete && planned.length > 0 && finished.every(observedTasks);
		arms[name] = {
			...summarizeArm(planned, byId, complete),
			workerCeiling: ceiling,
			concurrencyObservedTrials: observed.length,
			peakRunningWorkers: observed.length ? Math.max(...observed.map((r) => r.peakRunningWorkers)) : null,
			workerOverlapMs: allObserved && observed.every((r) => Number.isFinite(r.workerOverlapMs) && r.workerOverlapMs >= 0)
				? observed.reduce((sum, r) => sum + r.workerOverlapMs, 0) : null,
			generationObservedTrials: generation.length,
			peakGeneratingWorkers: allGenerated ? Math.max(...generation.map((r) => r.peakGeneratingWorkers)) : null,
			workerGenerationOverlapMs: allGenerated ? generation.reduce((sum, r) => sum + r.workerGenerationOverlapMs, 0) : null,
			settledWorkerTasks: allTasks ? finished.reduce((sum, r) => sum + r.workerSpend.settledTasks, 0) : null,
			acceptedWorkerTasks: allTasks ? finished.reduce((sum, r) => sum + r.workerSpend.acceptedTasks, 0) : null,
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
	const controlled = plan.some((p) => p.caseId === incidentPartitionCase.id) ||
		rows.some((r) => r?.caseId === incidentPartitionCase.id || r?.partition !== undefined);
	const repetitionsByCase = new Map();
	for (const p of directTrials) repetitionsByCase.set(p.caseId, (repetitionsByCase.get(p.caseId) ?? 0) + 1);
	const repeated = repetitionsByCase.size > 0 && [...repetitionsByCase.values()].every((n) => n >= SWARM_MIN_REPETITIONS);
	const reference = rows[0];
	const refBaseTools = Array.isArray(reference?.activeTools) && reference.activeTools.every((tool) => typeof tool === "string")
		? baseTools(reference.activeTools) : undefined;
	const measured = complete && reference !== undefined && refBaseTools !== undefined && rows.every((r) =>
		Number.isSafeInteger(r.corrections) && r.corrections >= 0 &&
		r.maxCorrections === reference.maxCorrections &&
		r.probeWorker === undefined && r.probePrompt === undefined &&
		observedTasks(r) && observedGeneration(r) && observedTrialEvidence(r) &&
		Array.isArray(r.activeTools) && r.activeTools.every((tool) => typeof tool === "string") &&
		isDeepStrictEqual(baseTools(r.activeTools), refBaseTools) &&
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
		isDeepStrictEqual(r.settings?.workerDelegation?.modelPins, reference.settings?.workerDelegation?.modelPins) &&
		isDeepStrictEqual(r.settings?.workerDelegation?.routeProviders, reference.settings?.workerDelegation?.routeProviders) &&
		Array.isArray(r.settings?.workerDelegation?.routeProviders) &&
		r.settings.workerDelegation.routeProviders.every((ref) => typeof ref === "string") &&
		(r.settings.workerDelegation.account === "other" || r.settings.workerDelegation.routeProviders.length === 0) &&
		r.settings.orchestrator?.delegationGate === false && r.settings.worktreeSync?.gate === "on" &&
		r.settings.modelRouter?.enabled === true &&
		r.modelPolicy.local === reference.modelPolicy?.local &&
		(r.arm === "direct"
			? r.settings?.fleet === undefined &&
				!r.activeTools.some((tool) => DELEGATION_TOOLS.has(tool)) &&
				r.settings?.workerDelegation?.enabled === false
			: ["delegate", "assign", "worktree_sync"].every((tool) => r.activeTools.includes(tool)) &&
				!r.activeTools.includes("plan") &&
				r.settings?.workerDelegation?.enabled === true &&
				r.settings?.fleet?.ceiling?.running === r.workerCeiling &&
				r.settings?.fleet?.ceiling?.writers === r.workerCeiling));
	const candidates = measured && repeated && !controlled ? SWARM_CEILINGS.slice(1).filter((ceiling) => {
		const arm = arms[`workers-${ceiling}`];
		if (!arm.observedMoreConcurrencyThanLowerCeilings ||
			![...repetitionsByCase.keys()].every((caseId) => (arm.caseReliability.byCase[caseId]?.accepted ?? 0) >= SWARM_MIN_REPETITIONS))
			return false;
		const lower = SWARM_CEILINGS[SWARM_CEILINGS.indexOf(ceiling) - 1];
		return directTrials.every((p) => {
			const candidate = byId.get(`${p.caseId}-${p.repetition}-workers-${ceiling}`);
			const serial = byId.get(`${p.caseId}-${p.repetition}-workers-1`);
			if (serial.peakGeneratingWorkers !== 1 || serial.workerSpend.acceptedTasks < 1 ||
				candidate.peakGeneratingWorkers <= lower || candidate.workerSpend.acceptedTasks <= lower ||
				candidate.workerSpend.acceptedTasks !== candidate.workerSpend.settledTasks) return false;
			return ["direct", "workers-1"].every((name) => {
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
		comparison: "direct control and worker ceilings with running and response-stream overlap",
		includesControlledPartition: controlled,
		arms,
		invalidTrialIds: invalid,
		recommendation: {
			workerCeiling: recommended,
			basis: "consistent matched descriptive improvements over direct and workers-1; statistical confidence is not estimated",
			reason: controlled ? CONTROLLED_REASON :
				!measured ? "incomplete, inconsistent, or missing outcome, pricing, policy, or concurrency evidence" :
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

export function replaySwarmStudy(plan, report) {
	if (!isPlainRecord(plan) || !isPlainRecord(report) || !isPlainRecord(plan.config) ||
		plan.config.swarmSizing !== true || plan.config.skillMode || plan.config.probeWorker ||
		!Array.isArray(plan.trials) || !plan.trials.length || !Array.isArray(report.trials))
		throw new Error("A swarm-sizing plan and report are required.");
	let result = summarizeSwarm(plan.trials, report.trials);
	const ids = new Set(plan.trials.map((trial) => trial.caseId));
	const caseIds = new Set(Array.isArray(plan.cases) ? plan.cases.map((entry) => entry?.id) : []);
	const casesControlled = caseIds.has(incidentPartitionCase.id) || report.includesControlledPartition === true;
	if (casesControlled || result.includesControlledPartition) {
		return {
			...result,
			includesControlledPartition: true,
			recommendation: {
				...result.recommendation,
				workerCeiling: null,
				reason: CONTROLLED_REASON,
			},
		};
	}
	const cfg = plan.config;
	const matchesPlan = Array.isArray(plan.cases) && caseIds.size === plan.cases.length &&
		caseIds.size === ids.size && [...ids].every((id) => caseIds.has(id)) &&
		report.active == null && typeof cfg.model === "string" && cfg.model.length > 0 &&
		ORCHESTRATION_THINKING_LEVELS.includes(cfg.thinking) &&
		Array.isArray(cfg.candidates) && cfg.candidates.every((ref) => typeof ref === "string") &&
		(!cfg.candidates.length || cfg.accountRouting) &&
		Number.isSafeInteger(cfg.timeoutMs) && cfg.timeoutMs > 0 &&
		Number.isSafeInteger(cfg.maxCorrections) && cfg.maxCorrections >= 0 &&
		typeof cfg.systemOne === "boolean" && typeof cfg.accountRouting === "boolean" &&
		typeof cfg.hostedOnly === "boolean" && report.trials.every((r) =>
			isPlainRecord(r) && `${r.foreground?.provider}/${r.foreground?.model}` === cfg.model &&
			r.requestedThinking === cfg.thinking && r.timeoutMs === cfg.timeoutMs &&
			r.settings?.systemOne?.enabled === cfg.systemOne &&
			isDeepStrictEqual(r.settings?.workerDelegation?.routeProviders, cfg.candidates) &&
			r.settings?.workerDelegation?.account === (cfg.accountRouting ? "other" : "same") &&
			(!cfg.hostedOnly || r.modelPolicy?.local === false) &&
			r.maxCorrections === cfg.maxCorrections &&
			(r.status === "accepted" ? r.corrections <= cfg.maxCorrections : r.corrections === cfg.maxCorrections));
	if (!matchesPlan) {
		result = {
			...result,
			recommendation: { ...result.recommendation, workerCeiling: null, reason: "saved report does not match its study plan" },
		};
	}
	return withSwarmSourceEvidence(result, plan.sourceSha256, report.sourceSha256, report.finalSourceSha256);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		if (process.argv.length !== 3 || !process.argv[2]?.trim()) throw new Error("Supply a coding-eval swarm study directory.");
		const directory = process.argv[2];
		const read = (name) => JSON.parse(readBoundedTextFileSync(join(directory, name), 16 * 1024 * 1024, name));
		const result = replaySwarmStudy(read("plan.json"), read("report.json"));
		console.log(JSON.stringify(result, null, 2));
	} catch (error) {
		console.error(error?.message ?? error);
		process.exitCode = 1;
	}
}
