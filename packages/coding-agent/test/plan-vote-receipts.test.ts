import "./setup-tool-catalog.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { TaskRuntimeProjection } from "../src/core/orchestration/task-runtime.ts";
import { planStepEvidence } from "../src/core/plan/plan-evidence.ts";
import type { PlanNodeSpec, PlanRecord, PlanRuntimeState } from "../src/core/plan/plan-graph.ts";
import type { OperationEffectEngine } from "../src/core/system-one/operation-classifier.ts";
import { judgeCandidates, judgeVoteStep } from "../src/core/system-one/plan-vote-rubric.ts";
import type { Outcome } from "../src/kernel/worker-outcome-contract.ts";

it("preserves failed and unknown command outcomes through both vote questions", async () => {
	const dir = mkdtempSync(join(tmpdir(), "plan-receipts-"));
	try {
		const digestRef = join(dir, "digest.json");
		writeFileSync(
			digestRef,
			JSON.stringify({
				v: 1,
				outcomeId: "outcome",
				summary: "",
				findings: [],
				receipts: [
					{ command: "over-limit", isError: false, exitCode: 0 },
					{ command: "error-zero", isError: true, exitCode: 0 },
					{ command: "success", isError: false, exitCode: 0 },
					{ command: "failure", isError: false, exitCode: 1 },
					{ command: "missing-exit", isError: false },
					{ command: "malformed-exit", isError: false, exitCode: "0" },
					{ command: "malformed-error", isError: "false", exitCode: 0 },
					{ command: "fractional-exit", isError: false, exitCode: 0.5 },
					{ command: "error-no-exit", isError: true },
				],
			}),
		);
		const outcome = {
			outcomeId: "outcome",
			digestRef,
			status: "succeeded",
			changedFiles: [],
			coverage: { uncovered: [] },
			attempts: [],
			assurance: "unverified",
		} as unknown as Outcome;
		const projection = {} as TaskRuntimeProjection;
		const plan = { nodes: {} } as PlanRuntimeState;
		const evidence = planStepEvidence(projection, plan, "a", outcome, () => undefined);
		expect(evidence.packet.receipts).toEqual([
			{ command: "error-zero", outcome: "failed", exitCode: 0 },
			{ command: "success", outcome: "passed", exitCode: 0 },
			{ command: "failure", outcome: "failed", exitCode: 1 },
			{ command: "missing-exit", outcome: "unknown" },
			{ command: "malformed-exit", outcome: "unknown" },
			{ command: "malformed-error", outcome: "unknown" },
			{ command: "fractional-exit", outcome: "unknown" },
			{ command: "error-no-exit", outcome: "failed" },
		]);
		const evaluate = vi.fn<OperationEffectEngine["evaluate"]>().mockResolvedValue({
			answers: {
				criterion_0: { probabilities: { 3: 1 } },
				candidate_evidence_sufficient: true,
			},
		});
		await judgeCandidates({ evaluate }, ["check"], [evidence]);
		const rubric = evaluate.mock.calls[0]?.[1] as { candidate: { checks: unknown[] } };
		expect(rubric.candidate.checks[0]).toEqual({ command: "error-zero", outcome: "failed", exit_code: 0 });
		expect(rubric.candidate.checks[5]).toEqual({
			command: "malformed-error",
			outcome: "unknown",
			exit_code: undefined,
		});

		const vote: PlanNodeSpec = {
			id: "vote",
			kind: "vote",
			intent: "compare",
			inputs: ["a", "b"],
			after: [],
			writeScope: [],
			requirementIds: [],
			effort: "normal",
			since: 1,
			join: { members: ["a", "b"], criteria: ["check"] },
		};
		const record = {
			planId: "plan",
			nodes: [
				{ id: "a", writeScope: [] },
				{ id: "b", writeScope: [] },
			],
		} as unknown as PlanRecord;
		const judgment = await judgeVoteStep(
			{ evaluate },
			{
				snapshot: projection,
				plan,
				record,
				vote,
				candidates: [
					{ nodeId: "a", outcome },
					{ nodeId: "b", outcome },
				],
				reportOf: () => undefined,
				signal: new AbortController().signal,
			},
		);
		expect(judgment.exit).toEqual({ kind: "V5_choose", eligible: ["a", "b"] });
		const comparison = evaluate.mock.calls.find(([program]) => program.program_id === "JEV-PLAN-VOTE")?.[1] as {
			candidates: { evidence: string }[];
		};
		expect(comparison.candidates[0].evidence).toContain("error-zero (failed)");
		expect(comparison.candidates[0].evidence).toContain("malformed-error (unknown)");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
