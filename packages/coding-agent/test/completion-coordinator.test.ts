import "./setup-tool-catalog.ts";
import { expect, it, vi } from "vitest";
import { compileExecutionCharter } from "../src/core/autonomy/execution-charter.ts";
import {
	CompletionCoordinator,
	type CompletionEvaluationContext,
} from "../src/core/objective-execution/completion-coordinator.ts";
import { finalizeDelivery } from "../src/core/objective-execution/finalization-coordinator.ts";
import { ObjectiveExecutionController } from "../src/core/objective-execution/objective-execution-controller.ts";
import { emptyProjection } from "../src/core/orchestration/task-runtime-projection.ts";
import {
	DEFAULT_STEERING_POLICY,
	SteeringJudgmentUnavailableError,
	SystemOneSteeringPlane,
} from "../src/core/steering/index.ts";
import { SystemOneDisabledError } from "../src/core/system-one/access.ts";
import { ExecutionStore } from "../src/core/system-one/execution-state.ts";
import { certificate } from "./fixtures/steering-certificate.ts";

function context(): CompletionEvaluationContext {
	const at = "2026-01-01T00:00:00Z";
	const store = new ExecutionStore({
		run_id: "proof",
		objective: { request: "Deliver", normalized_goal: "Deliver", acceptance_criteria: [] },
		repo: { root: process.cwd(), baseline_revision: "base" },
	});
	return {
		objective: {
			objective: {
				schemaVersion: 1,
				objectiveId: "work",
				title: "Deliver",
				description: "Deliver",
				status: "active",
				constraints: [],
				riskBudget: {},
				acceptanceCriteria: [],
				createdAt: at,
				updatedAt: at,
			},
			taskIds: [],
			evidence: [],
		},
		sourceRevision: "revision",
		isCandidateCurrent: async () => true,
		candidateSnapshot: {
			repoRoot: process.cwd(),
			baseRevision: "base",
			candidateRevision: "revision",
			trackedDiffBytes: Buffer.alloc(0),
			untracked: [],
			digest: "fixture",
		},
		hasCalibratedEngine: true,
		executionState: store.snapshot(),
		artifacts: [{ path: "artifact" }],
		limitations: ["limit"],
		reviewer: { review: vi.fn(() => ({ passed: true, reviewerRef: "review" })) },
		semanticEvaluator: { evaluateCompletion: vi.fn(async () => ({ passed: true, decisionRef: "decision" })) },
	};
}

it.each([
	["JEV-024", "completion_not_plausible"],
	["JEV-025", "primary_completion_failed"],
	["JEV-026", "adversarial_completion_failed"],
	["JEV-028", "release_readiness_rejected"],
	["required", "system_one_required_but_unavailable"],
	["optional", "complete"],
	["transaction", "complete"],
] as const)("settles objective completion in proof order for %s", async (stop, reason) => {
	const signal = new AbortController().signal;
	const runtime = emptyProjection();
	runtime.objectives = { work: context().objective };
	const steeringPlane = new SystemOneSteeringPlane({
		policy: { ...DEFAULT_STEERING_POLICY, mode: stop === "required" ? "system_one_required" : "system_one_optional" },
	});
	vi.spyOn(steeringPlane, "requireCertificates").mockResolvedValue([]);
	const judge = vi.spyOn(steeringPlane, "requireCertificate").mockImplementation(async (id) => {
		if ((stop === "required" || stop === "optional") && id === "JEV-024")
			throw new SteeringJudgmentUnavailableError(id, "objective_transition", "unavailable");
		return {
			...certificate(id),
			objective_id: "work",
			checkpoint_id: id,
			evidence_revision: 7,
			semantic_outcome: id === stop && id !== "JEV-024" ? "fail" : "pass",
			directive: id === "JEV-024" && id !== stop ? "completion_candidate" : "other",
			failed_semantic_predicates: id === stop ? ["missing"] : [],
		};
	});
	const controller = new ObjectiveExecutionController({
		runtime: { reconcileObjective: async () => runtime, getEvidenceRevision: () => 7 },
		steeringPlane,
		systemOne:
			stop === "transaction"
				? { executeCompletionTransaction: async () => ({ verdict: "complete", failed_gates: [] }) }
				: undefined,
		executionCharter:
			stop === "JEV-028"
				? compileExecutionCharter({
						objectiveId: "work",
						initialGrants: { release: { deploy_targets: ["fixture"] } },
					})
				: undefined,
	});
	vi.spyOn(controller, "evaluateRouteOnce").mockResolvedValue({
		schema_version: "1.0",
		cycle_id: "c",
		objective_id: "work",
		route: "completion_candidate",
		reason_codes: [],
	});
	const result = await controller.runCycles("work", 1, signal);
	const ids = judge.mock.calls.map(([id]) => id);
	for (const [, , options] of judge.mock.calls)
		expect(options).toMatchObject({ objectiveId: "work", evidenceRevision: 7, signal, requirePass: false });
	if (stop === "required") {
		expect(ids).toEqual(["JEV-024"]);
		expect(result).toMatchObject({
			status: "semantic_gate_unavailable",
			reasonCodes: [reason, "jev_024_unavailable"],
		});
	} else if (stop === "optional" || stop === "transaction") {
		expect(result?.status).toBe("complete");
		expect(ids).toEqual(
			stop === "transaction" ? ["JEV-024", "JEV-027"] : ["JEV-024", "JEV-025", "JEV-026", "JEV-027"],
		);
		expect(result?.deliveryBundle?.steering_certificate_refs).toEqual(stop === "transaction" ? ids : ids.slice(1));
		if (stop === "optional") {
			expect(result?.deliveryBundle?.limitations).toEqual([expect.stringContaining("jev_024_unavailable")]);
			expect(judge.mock.calls[1][1]).toHaveProperty("evalResultDetails");
			expect(judge.mock.calls[2][1]).toHaveProperty("coldChallenge", true);
			expect(judge.mock.calls[2][1]).not.toHaveProperty("evalResultDetails");
		}
	} else {
		const order: string[] = ["JEV-024", "JEV-025", "JEV-026", "JEV-028"];
		expect(ids).toEqual(order.slice(0, order.indexOf(stop) + 1));
		expect(result).toMatchObject({ status: "incomplete", reasonCodes: [reason, "missing"] });
	}
});

it.each([
	["mechanical", "mechanical"],
	["mechanical_plus_reviewer", "mechanical_plus_reviewer"],
	["system_one_required", "system_one_required"],
	["semantic_enhanced", "semantic_enhanced"],
	["semantic_enhanced", "mechanical"],
	["semantic_enhanced", "mechanical_plus_reviewer"],
] as const)("binds %s to the evidence accepted under %s", async (requested, used) => {
	const input = context();
	const fallback = used === "mechanical" || used === "mechanical_plus_reviewer" ? used : undefined;
	const result = await CompletionCoordinator.evaluate(
		requested,
		requested === used ? input : { ...input, semanticEvaluator: undefined, fallbackPolicy: fallback },
	);
	const semantic = used === "semantic_enhanced" || used === "system_one_required";
	const reviewed = used === "mechanical_plus_reviewer";
	const snapshot = requested === "mechanical" || requested === "system_one_required";
	expect(result).toMatchObject({
		verdict: "complete",
		assuranceProfileRequested: requested,
		assuranceProfileUsed: used,
		fallbackChain:
			requested !== "semantic_enhanced" ? [] : requested === used ? [requested] : [requested, `fallback_to:${used}`],
		deliveryBundle: {
			objective_id: "work",
			terminal_status: "complete",
			source_revision: "revision",
			assurance_profile_requested: requested,
			assurance_profile_used: used,
			verification: result.deterministicGateRecords,
			artifacts: [{ path: "artifact" }],
			limitations: ["limit"],
		},
	});
	expect(result.deliveryBundle?.decision_refs).toEqual(semantic ? ["decision"] : undefined);
	expect(result.deliveryBundle?.reviewer_refs).toEqual(reviewed ? ["review"] : undefined);
	expect(result.deliveryBundle?.diff_digest).toEqual(snapshot ? "fixture" : undefined);
	expect(result.candidateSnapshot).toBe(snapshot ? input.candidateSnapshot : undefined);
	expect(result.deliveryBundle?.artifacts).toBe(input.artifacts);
	expect(result.deliveryBundle?.limitations).toBe(input.limitations);
	expect(input.reviewer?.review).toHaveBeenCalledTimes(Number(reviewed));
	expect(input.semanticEvaluator?.evaluateCompletion).toHaveBeenCalledTimes(Number(semantic));
});

it("never downgrades a semantic refusal or a missing mandatory engine", async () => {
	const input = context();
	const refusal = await CompletionCoordinator.evaluate("semantic_enhanced", {
		...input,
		fallbackPolicy: "mechanical_plus_reviewer",
		semanticEvaluator: { evaluateCompletion: async () => ({ passed: false, failedGates: ["refused"] }) },
	});
	expect(refusal).toMatchObject({ verdict: "not_complete", failedGates: ["refused"] });
	expect(refusal.deliveryBundle).toBeUndefined();
	expect(input.reviewer?.review).not.toHaveBeenCalled();
	const unavailable = await CompletionCoordinator.evaluate("system_one_required", {
		...input,
		semanticEvaluator: undefined,
	});
	expect(unavailable.verdict).toBe("semantic_gate_unavailable");
	expect(unavailable.deliveryBundle).toBeUndefined();
});

it("distinguishes an unavailable reviewer from a rejected review", async () => {
	const input = { ...context(), semanticEvaluator: undefined, fallbackPolicy: "mechanical_plus_reviewer" as const };
	const absent = await CompletionCoordinator.evaluate("semantic_enhanced", { ...input, reviewer: undefined });
	expect(absent.failedGates).toEqual(["reviewer_unavailable"]);
	const rejected = await CompletionCoordinator.evaluate("mechanical_plus_reviewer", {
		...input,
		reviewer: { review: () => ({ passed: false, reviewerRef: "r", blockingIssues: ["unproved"] }) },
	});
	expect(rejected).toMatchObject({
		verdict: "not_complete",
		failedGates: ["reviewer_rejected", "unproved"],
		reviewerRefs: ["r"],
	});
	expect(rejected.deliveryBundle).toBeUndefined();
});

it("stops before review when a required criterion has no evidence", async () => {
	const input = context();
	input.objective.objective.acceptanceCriteria = [{ id: "goal", description: "Deliver", required: true }];
	const result = await CompletionCoordinator.evaluate("mechanical_plus_reviewer", input);
	expect(result.failedGates).toEqual(["criterion_unresolved:goal"]);
	expect(result.deliveryBundle).toBeUndefined();
	expect(input.reviewer?.review).not.toHaveBeenCalled();
});

it("does not substitute a later snapshot when required evidence could not be captured", async () => {
	const input = context();
	const result = await CompletionCoordinator.evaluate("system_one_required", {
		...input,
		repoRoot: process.cwd(),
		candidateSnapshot: undefined,
	});
	expect(result).toMatchObject({
		verdict: "semantic_gate_unavailable",
		failedGates: ["candidate_snapshot_unavailable"],
	});
	expect(input.semanticEvaluator?.evaluateCompletion).not.toHaveBeenCalled();
});

it("propagates cancellation during semantic review without taking a fallback", async () => {
	const input = context();
	const controller = new AbortController();
	await expect(
		CompletionCoordinator.evaluate(
			"semantic_enhanced",
			{
				...input,
				fallbackPolicy: "mechanical_plus_reviewer",
				semanticEvaluator: {
					evaluateCompletion: async () => {
						controller.abort();
						return { passed: true };
					},
				},
			},
			{ signal: controller.signal },
		),
	).rejects.toMatchObject({ name: "AbortError" });
	expect(input.reviewer?.review).not.toHaveBeenCalled();
});

it.each(["mechanical", "mechanical_plus_reviewer", "semantic_enhanced", "system_one_required"] as const)(
	"refuses a stale candidate after %s assurance",
	async (profile) => {
		const input = context();
		const result = await CompletionCoordinator.evaluate(profile, {
			...input,
			isCandidateCurrent: async () => {
				if (profile === "system_one_required" || profile === "semantic_enhanced")
					expect(input.semanticEvaluator?.evaluateCompletion).toHaveBeenCalledTimes(1);
				return false;
			},
		});
		expect(result).toMatchObject({ verdict: "not_complete", failedGates: ["candidate_changed"] });
		expect(result.deliveryBundle).toBeUndefined();
	},
);

it("holds required completion if System One disappears after evaluation or during terminal admission", async () => {
	const result = await CompletionCoordinator.evaluate("system_one_required", context());
	if (!result.deliveryBundle) throw new Error("expected successful evaluation");
	const input = {
		bundle: { ...result.deliveryBundle, final_commit: "abc" },
		evidenceRevision: 1,
		holdOnUnsettled: true,
	};
	for (const systemOne of [
		undefined,
		{
			commitTerminalCompletion: async () => {
				throw new SystemOneDisabledError();
			},
		},
	]) {
		expect(await finalizeDelivery({ ...input, systemOne })).toMatchObject({
			status: "semantic_gate_unavailable",
			bundle: { terminal_status: "semantic_gate_unavailable", final_commit: "abc" },
		});
	}
	const commitTerminalCompletion = vi.fn(async () => {});
	expect((await finalizeDelivery({ ...input, systemOne: { commitTerminalCompletion } })).status).toBe("complete");
	expect(commitTerminalCompletion).toHaveBeenCalledOnce();
});
