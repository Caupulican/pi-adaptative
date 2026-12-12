import { expect, it } from "vitest";
import { ExecutionStore } from "../src/core/system-one/execution-state.ts";
import {
	decideFinalCompletion,
	evaluateDeterministicCompletionGates,
	unavailableCompletionStage,
} from "../src/core/system-one/policy.ts";

it("assigns failed checks to a single required gate in verdict order and keeps source order within each gate", () => {
	const state = new ExecutionStore({
		run_id: "fixture",
		repo: { root: "/fixture", baseline_revision: "base" },
		objective: {
			request: "Verify the change",
			normalized_goal: "Verify the change",
			acceptance_criteria: [{ id: "check", text: "Show the result" }],
		},
	}).snapshot();
	const timestamp = "2026-12-01T00:00:00Z";
	state.verification.push(
		{ id: "lint", kind: "lint", status: "failed", timestamp },
		{ id: "integration", kind: "integration_test", status: "failed", timestamp },
		{ id: "skip", kind: "unit_test", status: "skipped", timestamp },
		{ id: "compile", kind: "compile", status: "failed", timestamp },
		{ id: "unit", kind: "unit_test", status: "failed", timestamp },
	);
	const { passed, gates, failedReasons } = evaluateDeterministicCompletionGates(state);
	expect(passed).toBe(false);
	expect(gates.map((gate) => gate.id)).toEqual([
		"G-OBJ",
		"G-CONSTRAINTS",
		"G-TEST",
		"G-BUILD",
		"G-VERIFY",
		"G-EVIDENCE",
		"G-RISK",
	]);
	expect(gates[5]).toEqual({ id: "G-EVIDENCE", kind: "evidence", required: true, status: "passed" });
	expect(failedReasons.map((failure) => failure.id)).toEqual(["G-OBJ", "G-TEST", "G-BUILD", "G-VERIFY"]);
	expect(failedReasons[1].reason).toBe("Tests failed: integration, unit.");
	state.objective.acceptance_criteria[0].status = "waived";
	state.verification = [];
	expect(evaluateDeterministicCompletionGates(state).passed).toBe(true);
});

it("keeps a bounded stage failure once and adds only the missing peer diagnostic", () => {
	const failure = unavailableCompletionStage("completion", "x".repeat(501));
	const result = decideFinalCompletion({
		deterministicGates: [],
		primaryAnswers: undefined,
		challengeAnswers: undefined,
		unavailable: [failure],
	});
	expect(result.verdict).toBe("blocked_external");
	expect(result.failed_gates.map((gate) => gate.reason)).toEqual([
		`completion evaluation unavailable: ${"x".repeat(500)}`,
		"completion_challenge evaluation is unavailable; the objective remains open.",
	]);
});
