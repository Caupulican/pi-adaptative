import { expect, it } from "vitest";
import {
	PLAN_GRAPH_HELDOUT_CASES,
	PLAN_RESULTS_HELDOUT_CASES,
	PLAN_RUBRIC_HELDOUT_CASES,
} from "../src/core/system-one/evals/plan-eval-heldout-cases.ts";
import { planGraphEvalPasses, runPlanGraphEval } from "../src/core/system-one/evals/plan-graph-eval.ts";
import { parsePlanEvalArguments, planEvalSource } from "../src/core/system-one/evals/plan-graph-eval-cli.ts";
import {
	measurePlanResults,
	PLAN_RESULTS_QUESTIONS,
	planResultsEvalPasses,
} from "../src/core/system-one/evals/plan-results-eval.ts";
import { measurePlanRubric, planRubricEvalPasses } from "../src/core/system-one/evals/plan-rubric-eval-cases.ts";
import type { OperationEffectEngine } from "../src/core/system-one/operation-classifier.ts";
import { PLAN_GRAPH_REVIEW_LIMITS } from "../src/core/system-one/plan-graph-review.ts";

it("requires an explicit held-out selection and rejects ambiguous evaluation requests", () => {
	expect(parsePlanEvalArguments([]).split).toBe("development");
	expect(parsePlanEvalArguments(["--dump", "eval.json", "--split", "heldout"])).toEqual({
		split: "heldout",
		dump: "eval.json",
	});
	for (const argv of [
		["--split"],
		["--split", "all"],
		["--dump", "--split"],
		["--split", "heldout", "--split", "development"],
	])
		expect(() => parsePlanEvalArguments(argv)).toThrow();
});

it("attributes source to its tracked checkout and preserves unknown provenance", () => {
	const revision = "a".repeat(40);
	const calls: { root: string; args: readonly string[] }[] = [];
	const git = (root: string, args: readonly string[]) => {
		calls.push({ root, args });
		if (args[0] === "rev-parse") return `${revision}\n`;
		if (args[0] === "status") return "?? new-file\n";
		return "tracked\n";
	};
	expect(planEvalSource("/checkout/src/eval.ts", () => "/checkout", git)).toEqual({ revision, dirty: true });
	expect(calls[0]).toEqual({ root: "/checkout", args: ["ls-files", "--error-unmatch", "--", "src/eval.ts"] });
	expect(planEvalSource("/elsewhere/eval.ts", () => undefined, git)).toEqual({ revision: null, dirty: null });
	expect(
		planEvalSource(
			"/checkout/eval.ts",
			() => "/checkout",
			() => {
				throw new Error("unavailable");
			},
		),
	).toEqual({ revision: null, dirty: null });
	expect(
		planEvalSource(
			"/checkout/eval.ts",
			() => "/checkout",
			(_root, args) => {
				if (args[0] === "status") throw new Error("unavailable");
				return args[0] === "rev-parse" ? revision : "tracked";
			},
		),
	).toEqual({ revision, dirty: null });
});

it("cannot pass an empty graph, result or vote evaluation", async () => {
	const engine: OperationEffectEngine = {
		async evaluate() {
			return { answers: { misses_request_part: true } };
		},
	};
	expect(planGraphEvalPasses(await runPlanGraphEval(engine, []))).toBe(false);
	expect(planResultsEvalPasses(await measurePlanResults(engine, []))).toBe(false);
	expect(planRubricEvalPasses(await measurePlanRubric(engine, []))).toBe(false);
	const graph = await runPlanGraphEval(engine, [{ ...PLAN_GRAPH_HELDOUT_CASES[0], pairs: [], thin: [] }]);
	expect(graph.agreement.coverage).toBe(1);
	expect(graph.agreement.dependency).toBe(0);
	expect(graph.agreement.brief).toBe(0);
	expect(planGraphEvalPasses(graph)).toBe(false);
});

it("never credits an independent label beyond the production pair limit", async () => {
	const engine: OperationEffectEngine = {
		async evaluate() {
			return { answers: { misses_request_part: false, needs_output_of: false, pair_evidence_sufficient: true } };
		},
	};
	const nodes = Array.from({ length: PLAN_GRAPH_REVIEW_LIMITS.pairs + 2 }, (_, i) => ({
		id: `step-${i}`,
		intent: `Document module ${i}`,
	}));
	const pairs = nodes.slice(1).map(({ id }) => ({ earlier: nodes[0].id, later: id, needs: false }));
	const graph = await runPlanGraphEval(engine, [
		{ id: "bounded", language: "en", request: "Document every module", nodes, pairs, gap: false, thin: [] },
	]);
	expect(graph.cases[0].pairs[0].reading).toBe("independent");
	expect(graph.cases[0].pairs.at(-1)).toMatchObject({ reading: "open", correct: false });
	expect(graph.open).toBe(1);
});

it("exercises every question and counts unanswered held-out labels as misses", async () => {
	const states: unknown[] = [];
	const engine: OperationEffectEngine = {
		async evaluate(_program, state) {
			states.push(state);
			return { answers: {} };
		},
	};
	const graph = await runPlanGraphEval(engine, PLAN_GRAPH_HELDOUT_CASES);
	const results = await measurePlanResults(engine, PLAN_RESULTS_HELDOUT_CASES);
	const rubric = await measurePlanRubric(engine, PLAN_RUBRIC_HELDOUT_CASES);
	expect(graph.agreement).toEqual({ coverage: 0, dependency: 0, brief: 0 });
	expect(graph.open).toBe(13);
	const answers = results.cases.flatMap((row) => row.answers);
	for (const question of PLAN_RESULTS_QUESTIONS) {
		expect(new Set(answers.filter((a) => a.question === question).map((a) => a.label))).toEqual(
			new Set([true, false]),
		);
		expect(results.agreement[question]).toBe(0);
	}
	expect(results.open).toBe(answers.length);
	expect(rubric.open).toBe(4);
	expect(rubric.agreement).toBe(0);
	expect(rubric.sufficient).toBe(0);
	expect(states.length).toBeGreaterThan(0);
	expect(JSON.stringify(states)).not.toMatch(/heldout-|"labels":|"gap":|"selfContained":|"needs":/);
});
