/**
 * `npm run eval:plan-graph [-- --split development|heldout --dump <file>]` runs the selected plan graph set against the
 * REAL System One, with the credentials a session uses, and prints agreement per question (coverage J1, dependency
 * J2 with J3, brief J4), then the labelled plan result set (R3: whether a result changes a dependent step, and whether two
 * findings contradict), then the labelled vote rubric set (S6: whether a candidate meets each criterion). Exits non-zero while
 * any scored question is below the accept cut. An optional dump includes all three summaries and the synthetic
 * requests and answers. Each case spends a few System One requests.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Json } from "../../src/kernel/utils/sha256.ts";
import type {
	DecisionEngine,
	DecisionEngineProgram,
	RetentionAnswer,
} from "../../src/core/compaction/evidence-retention-planner.ts";
import { createRetentionDecisionEngine } from "../../src/core/compaction/retention-decision-engine.ts";
import { TypeSafeSystemOneDecisionEngine } from "../../src/core/decision/engines/typesafe-system-one-engine.ts";
import { findCandidateRepository } from "../../src/core/system-one/candidate-snapshot.ts";
import { resolveSystemOneEvalAdapter, runEvalCliEntry } from "./eval-cli.ts";
import {
	PLAN_EVAL_HELDOUT_VERSION,
	PLAN_GRAPH_HELDOUT_CASES,
	PLAN_RESULTS_HELDOUT_CASES,
	PLAN_RUBRIC_HELDOUT_CASES,
} from "./plan-eval-heldout-cases.ts";
import {
	PLAN_GRAPH_EVAL_CASES,
	PLAN_GRAPH_EVAL_THRESHOLDS,
	type PlanGraphEvalSummary,
	planGraphEvalPasses,
	runPlanGraphEval,
} from "./plan-graph-eval.ts";
import { formatPlanResultsEval, measurePlanResults, planResultsEvalPasses } from "./plan-results-eval.ts";
import { PLAN_RESULTS_EVAL_CASES } from "./plan-results-eval-cases.ts";
import {
	formatPlanRubricEval,
	measurePlanRubric,
	PLAN_RUBRIC_EVAL_CASES,
	planRubricEvalPasses,
} from "./plan-rubric-eval-cases.ts";

function percent(value: number): string {
	return `${(value * 100).toFixed(0)}%`;
}

export function formatPlanGraphEval(summary: PlanGraphEvalSummary): string {
	const lines = summary.cases.map((score) => {
		const misses = [
			...(score.gap.correct ? [] : ["coverage"]),
			...score.pairs.filter((pair) => !pair.correct).map((pair) => `pair ${pair.pair} (${pair.reading})`),
			...score.thin.filter((entry) => !entry.correct).map((entry) => `brief ${entry.id} (${entry.reading})`),
		];
		return `${score.id.padEnd(22)} ${misses.length === 0 ? "all agree" : `differs: ${misses.join(", ")}`}`;
	});
	lines.push("");
	const rows: [string, number][] = [
		["coverage (J1)", summary.agreement.coverage],
		["dependency (J2 with J3)", summary.agreement.dependency],
		["brief (J4)", summary.agreement.brief],
	];
	for (const [name, value] of rows) {
		lines.push(
			`${name.padEnd(24)} agreement ${percent(value)} (need ${percent(PLAN_GRAPH_EVAL_THRESHOLDS.agreement)})`,
		);
	}
	lines.push(`open readings across the set: ${summary.open}`);
	lines.push(
		`labelled answers: coverage ${summary.cases.length}, dependency ${summary.cases.reduce((n, score) => n + score.pairs.length, 0)}, brief ${summary.cases.reduce((n, score) => n + score.thin.length, 0)}`,
	);
	return lines.join("\n");
}

export function parsePlanEvalArguments(argv: readonly string[]) {
	let split = "development";
	let dump: string | undefined;
	const seen = new Set<string>();
	for (let index = 0; index < argv.length; index++) {
		const flag = argv[index];
		if ((flag !== "--split" && flag !== "--dump") || seen.has(flag))
			throw new Error(`Unknown or repeated option: ${flag}`);
		seen.add(flag);
		const value = argv[++index];
		if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
		if (flag === "--dump") dump = value;
		else if (value === "development" || value === "heldout") split = value;
		else throw new Error("--split must be development or heldout");
	}
	return { split, dump };
}

type GitQuery = (root: string, args: readonly string[]) => string;

function querySourceGit(root: string, args: readonly string[]): string {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
	return execFileSync("git", [...args], {
		cwd: root,
		env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull, GIT_OPTIONAL_LOCKS: "0" },
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		timeout: 3000,
		maxBuffer: 1024 * 1024,
	});
}

/** Attribute only to the checkout containing the tracked evaluation module, never the caller's cwd. */
export function planEvalSource(
	sourceFile = fileURLToPath(import.meta.url),
	findRepository = findCandidateRepository,
	git: GitQuery = querySourceGit,
): { revision: string | null; dirty: boolean | null } {
	try {
		const root = findRepository(dirname(sourceFile));
		if (!root) return { revision: null, dirty: null };
		git(root, ["ls-files", "--error-unmatch", "--", relative(root, sourceFile)]);
		const revision = git(root, ["rev-parse", "--verify", "HEAD"]).trim();
		if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)) return { revision: null, dirty: null };
		try {
			return { revision, dirty: git(root, ["status", "--porcelain", "--untracked-files=normal"]).length > 0 };
		} catch {
			return { revision, dirty: null };
		}
	} catch {
		return { revision: null, dirty: null };
	}
}

async function main(argv: string[]): Promise<number> {
	const { split, dump } = parsePlanEvalArguments(argv);
	const heldout = split === "heldout";
	const corpus = {
		graph: heldout ? PLAN_GRAPH_HELDOUT_CASES : PLAN_GRAPH_EVAL_CASES,
		results: heldout ? PLAN_RESULTS_HELDOUT_CASES : PLAN_RESULTS_EVAL_CASES,
		rubric: heldout ? PLAN_RUBRIC_HELDOUT_CASES : PLAN_RUBRIC_EVAL_CASES,
	};
	const cohort = {
		split,
		version: heldout ? PLAN_EVAL_HELDOUT_VERSION : "plan-development-v1",
		sha256: sha256Json(corpus),
	};
	const source = planEvalSource();
	process.stdout.write(`Cohort ${cohort.version} (${cohort.sha256})\n`);
	const sourceState = source.dirty === null ? "dirty state unknown" : source.dirty ? "dirty" : "clean";
	process.stdout.write(`Source revision: ${source.revision ?? "unknown"} (${sourceState})\n`);
	const setup = await resolveSystemOneEvalAdapter();
	if (setup.kind !== "ready") {
		process.stderr.write(`System One is not configured for this user; ${setup.setup}.\n`);
		return 2;
	}
	// The executor's own engine shape: the batched-question engine over the TypeSafe System One decision engine.
	const live = createRetentionDecisionEngine(new TypeSafeSystemOneDecisionEngine(setup.adapter));
	process.stdout.write(`Configured model: ${live.model ?? "unreported"}\n`);
	type Observation = {
		program: DecisionEngineProgram;
		state: Record<string, unknown> | undefined;
		model: string | undefined;
		answers: Record<string, RetentionAnswer> | null;
	};
	const observations: Observation[] = [];
	const engine: DecisionEngine = !dump
		? live
		: {
				...live,
				async evaluate(program, state, options) {
					const row: Observation = { program, state, model: live.model, answers: null };
					observations.push(row);
					const evaluation = await live.evaluate(program, state, options);
					row.answers = evaluation.answers ?? null;
					row.model = evaluation.model ?? live.model;
					return evaluation;
				},
			};
	const summary = await runPlanGraphEval(engine, corpus.graph);
	process.stdout.write(`${formatPlanGraphEval(summary)}\n`);
	const results = await measurePlanResults(engine, corpus.results);
	process.stdout.write(`\n${formatPlanResultsEval(results)}\n`);
	const rubric = await measurePlanRubric(engine, corpus.rubric);
	process.stdout.write(`\n${formatPlanRubricEval(rubric)}\n`);
	if (dump)
		writeFileSync(
			dump,
			`${JSON.stringify({ cohort, source, model: live.model, ...summary, results, rubric, observations }, null, 2)}\n`,
		);
	return planGraphEvalPasses(summary) && planResultsEvalPasses(results) && planRubricEvalPasses(rubric) ? 0 : 1;
}

runEvalCliEntry(import.meta.url, main);
