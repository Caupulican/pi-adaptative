// Paired design and outcome accounting shared by the live driver and offline regression fixtures.
export function planTrials(tasks, repetitions, armNames = ["direct", "auto"]) {
	const trials = [];
	for (let repetition = 1; repetition <= repetitions; repetition++) {
		for (const [index, task] of tasks.entries()) {
			const arms = (repetition + index) % 2 ? armNames : [...armNames].reverse();
			for (const arm of arms)
				trials.push({ id: `${task.id}-${repetition}-${arm}`, caseId: task.id, repetition, arm });
		}
	}
	return trials;
}

export async function runGradedTask({ task, turn, assess, maxCorrections, observe }) {
	let prompt = task.prompt;
	const submissions = [];
	for (let corrections = 0; ; corrections++) {
		await observe({ corrections });
		const answer = await turn(prompt);
		const findings = await assess(answer);
		submissions.push({ corrections, findings });
		await observe({ corrections, submissions: [...submissions] });
		if (!findings.length) return "accepted";
		if (corrections === maxCorrections) return "rejected";
		prompt = `Please correct the submitted work and finish the original task. Acceptance feedback:\n${findings.join("\n")}`;
	}
}

export function summarizeCaseReliability(planned, byId, armComplete = true, membershipComplete = armComplete) {
	const grouped = new Map();
	for (const trial of planned) {
		let bucket = grouped.get(trial.caseId);
		if (!bucket) {
			bucket = [];
			grouped.set(trial.caseId, bucket);
		}
		bucket.push(trial);
	}
	const byCase = {};
	let caseCount = 0;
	let completeCaseCount = 0;
	let settledAtK = 0;
	let casesWithAnyAccepted = 0;
	let settledAllK = 0;
	let casesWithAllAccepted = 0;
	for (const [caseId, trials] of grouped) {
		const finishedRows = trials.map((p) => byId.get(p.id)).filter(Boolean);
		const plannedCount = trials.length;
		const finishedCount = finishedRows.length;
		const acceptedCount = finishedRows.filter((r) => r.status === "accepted").length;
		const passAtK =
			acceptedCount > 0
				? true
				: membershipComplete && finishedCount === plannedCount && plannedCount > 0
					? false
					: null;
		const passAllK =
			finishedCount > acceptedCount
				? false
				: membershipComplete && finishedCount === plannedCount && plannedCount > 0
					? true
					: null;
		byCase[caseId] = {
			planned: plannedCount,
			finished: finishedCount,
			accepted: acceptedCount,
			passAtK,
			passAllK,
		};
		if (finishedCount >= 1) caseCount++;
		if (membershipComplete && finishedCount === plannedCount && plannedCount > 0) completeCaseCount++;
		if (passAtK !== null) {
			settledAtK++;
			if (passAtK) casesWithAnyAccepted++;
		}
		if (passAllK !== null) {
			settledAllK++;
			if (passAllK) casesWithAllAccepted++;
		}
	}
	return {
		plannedCases: grouped.size,
		caseCount,
		completeCaseCount,
		settledAtK,
		settledAllK,
		passAtK: armComplete && settledAtK > 0 ? casesWithAnyAccepted / settledAtK : null,
		passAllK: armComplete && settledAllK > 0 ? casesWithAllAccepted / settledAllK : null,
		byCase,
	};
}

function summarizePairedOutcomes(pairs, names) {
	let candidateWins = 0;
	let baselineWins = 0;
	let ties = 0;
	let regressions = 0;
	for (const pair of pairs) {
		const delta = pair.acceptedDelta;
		if (delta > 0) candidateWins++;
		else if (delta < 0) {
			baselineWins++;
			regressions++;
		} else ties++;
	}
	return {
		arms: { baseline: names[0], candidate: names[1] },
		compared: pairs.length,
		candidateWins,
		baselineWins,
		ties,
		winRate: pairs.length ? candidateWins / pairs.length : null,
		regressions,
	};
}

export function summarizeArm(planned, byId, studyComplete = true) {
	const finished = planned.map((p) => byId.get(p.id)).filter(Boolean);
	const accepted = finished.filter((r) => r.status === "accepted");
	const measured = finished.filter((r) => Number.isFinite(r.costUsd));
	const knownCostUsd = measured.reduce((sum, r) => sum + r.costUsd, 0);
	const durationMs = finished.reduce((sum, r) => sum + r.elapsedMs, 0);
	const complete = studyComplete && finished.length === planned.length;
	const caseReliability = summarizeCaseReliability(planned, byId, complete, studyComplete);
	return {
		planned: planned.length,
		finished: finished.length,
		pending: planned.length - finished.length,
		accepted: accepted.length,
		firstPass: accepted.filter((r) => r.corrections === 0).length,
		statusCounts: Object.fromEntries(
			[...new Set(finished.map((r) => r.status))].map((s) => [s, finished.filter((r) => r.status === s).length]),
		),
		acceptanceRate: finished.length ? accepted.length / finished.length : null,
		passAtK: caseReliability.passAtK,
		passAllK: caseReliability.passAllK,
		caseReliability,
		corrections: finished.reduce((sum, r) => sum + r.corrections, 0),
		delegated: finished.filter((r) => r.attempts?.length).length,
		elapsedMs: durationMs,
		elapsedMsPerAccepted: complete && accepted.length ? durationMs / accepted.length : null,
		pricedTrials: measured.length,
		knownCostUsd,
		costUsdPerAccepted:
			complete && measured.length === planned.length && accepted.length ? knownCostUsd / accepted.length : null,
	};
}

function automaticRoute(row) {
	if (!Array.isArray(row?.attempts)) return "unknown";
	if (row.attempts.length) return "withWorkers";
	return workerAttemptsComplete(row) ? "withoutWorkers" : "unknown";
}

function workerAttemptsComplete(row) {
	return Array.isArray(row?.attempts) && row.workerAttemptsComplete === true &&
		(row.status === "accepted" || row.status === "rejected");
}

function observedWorkerAttempts(row) {
	if (!Array.isArray(row?.attempts)) return null;
	return row.attempts.length || workerAttemptsComplete(row) ? row.attempts.length : null;
}

export function summarize(plan, rows) {
	const byId = new Map(rows.map((row) => [row.id, row]));
	const arms = {};
	const pairs = [];
	const names = plan.some((trial) => trial.arm === "baseline") ? ["baseline", "candidate"] : ["direct", "auto"];
	for (const name of names) arms[name] = summarizeArm(plan.filter((p) => p.arm === name), byId);
	for (const p of plan.filter((trial) => trial.arm === names[0])) {
		const direct = byId.get(p.id);
		const auto = byId.get(`${p.caseId}-${p.repetition}-${names[1]}`);
		if (!direct || !auto) continue;
		pairs.push({
			caseId: p.caseId,
			repetition: p.repetition,
			[names[0]]: direct.status,
			[names[1]]: auto.status,
			acceptedDelta: Number(auto.status === "accepted") - Number(direct.status === "accepted"),
			correctionsDelta: auto.corrections - direct.corrections,
			...(names[0] === "baseline"
				? {
						tokensDelta:
							Number.isSafeInteger(auto.tokens) && Number.isSafeInteger(direct.tokens)
								? auto.tokens - direct.tokens
								: null,
					}
				: {
						autoRoute: automaticRoute(auto),
						directWorkerAttempts: observedWorkerAttempts(direct),
						autoWorkerAttempts: observedWorkerAttempts(auto),
						directWorkerAttemptsComplete: workerAttemptsComplete(direct),
						autoWorkerAttemptsComplete: workerAttemptsComplete(auto),
					}),
			elapsedMsDelta: auto.elapsedMs - direct.elapsedMs,
			costUsdDelta:
				Number.isFinite(auto.costUsd) && Number.isFinite(direct.costUsd) ? auto.costUsd - direct.costUsd : null,
		});
	}
	const complete = plan.every((p) => byId.has(p.id));
	const pairedSummary = summarizePairedOutcomes(pairs, names);
	if (names[0] === "baseline") return { complete, arms, pairs, pairedSummary, trials: rows };
	// Routes are selected after assignment. Cohorts describe observed routing, not its causal benefit.
	// Until the study finishes, pending automatic arms could change any cohort's membership.
	const cohorts = Object.fromEntries(
		["withWorkers", "withoutWorkers", "unknown"].map((route) => [route, { direct: [], auto: [] }]),
	);
	const observedRoutes = new Map();
	for (const p of plan) {
		if (p.arm !== "auto" || !byId.has(p.id)) continue;
		const route = automaticRoute(byId.get(p.id));
		observedRoutes.set(`${p.caseId}-${p.repetition}`, route);
		cohorts[route].auto.push(p);
	}
	for (const p of plan) {
		if (p.arm !== "direct") continue;
		const route = observedRoutes.get(`${p.caseId}-${p.repetition}`);
		if (route) cohorts[route].direct.push(p);
	}
	const routingCohorts = Object.fromEntries(
		Object.entries(cohorts).map(([route, cohort]) => {
			return [
				route,
				{
					complete,
					direct: summarizeArm(cohort.direct, byId, complete),
					auto: summarizeArm(cohort.auto, byId, complete),
				},
			];
		}),
	);
	return { complete, arms, pairs, pairedSummary, routingCohorts, trials: rows };
}
