import "./setup-tool-catalog.ts";
import { expect, it, vi } from "vitest";
import {
	buildRetentionProgram,
	type DecisionEngine,
	EvidenceRetentionPlanner,
	type ToolCallResultPair,
} from "../src/core/compaction/evidence-retention-planner.ts";
import {
	collectToolCallResultPairs,
	findLastCompactionBoundary,
} from "../src/core/compaction/evidence-retention-projection.ts";
import { verdictFromEvaluation } from "../src/core/system-one/semantic-evaluation-ledger.ts";
import { createDecisionEvaluation } from "../src/kernel/decision/evaluation.ts";
import type { SessionEntry } from "../src/kernel/session/session-entries.ts";
import { createEmptyUsage } from "../src/kernel/usage.ts";

function makePair(id: string, text = "small result"): ToolCallResultPair {
	return { callId: id, toolName: "read", callPayload: { path: `${id}.txt` }, resultPayload: text };
}

it("includes explicit true/false criteria on keep_call and keep_result questions", () => {
	const program = buildRetentionProgram([makePair("c1")]);
	expect(program.decisions).toHaveLength(2);
	for (const decision of program.decisions as Array<{ id: string; criteria?: { true?: string; false?: string } }>) {
		expect(decision.criteria?.true?.length).toBeGreaterThan(10);
		expect(decision.criteria?.false?.length).toBeGreaterThan(10);
	}
});

it("caps concurrent retention requests at 4, sets selfSettledMiddleBand, keeps small pairs eligible, and traces advisory cuts", async () => {
	let inFlight = 0;
	let maxInFlight = 0;
	const seenOptions: Array<{ selfSettledMiddleBand?: boolean }> = [];
	const noteTrace = vi.fn();
	const engine: DecisionEngine = {
		model: "test-jev",
		noteTrace,
		async evaluate(program, _state, options) {
			seenOptions.push({ selfSettledMiddleBand: options?.selfSettledMiddleBand });
			inFlight++;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await Promise.resolve();
			await Promise.resolve();
			inFlight--;
			const answers: Record<string, { type: string; noul: number }> = {};
			const judgments = (program.decisions as Array<{ id: string }>).map((d) => {
				answers[d.id] = { type: "noul", noul: 0.5 };
				return { id: d.id, kind: "yes_no" as const, p: 0.5, band: "ambiguous" };
			});
			return { answers, evaluationId: `eval-${seenOptions.length}`, judgments };
		},
	};
	// 6 batches of 12 pairs = 72 small (<256B) eligible pairs.
	const pairs = Array.from({ length: 72 }, (_, i) => makePair(`c${i}`, `tiny-${i}`));
	const planner = new EvidenceRetentionPlanner();
	const result = await planner.plan({
		toolPairs: pairs,
		decisionEngine: engine,
		preserveRecentCount: 0,
		enableRetentionEvalV2: true,
	});
	expect(result.stats.eligiblePairs).toBe(72);
	expect(result.stats.systemOneRequestCount).toBe(6);
	expect(maxInFlight).toBeLessThanOrEqual(4);
	expect(seenOptions.every((opt) => opt.selfSettledMiddleBand === true)).toBe(true);
	expect(noteTrace).toHaveBeenCalledTimes(6);
	for (const call of noteTrace.mock.calls) {
		const trace = call[1] as { judgments?: Array<{ family?: string; direction?: string; band?: string }> };
		expect(trace.judgments?.every((j) => j.family === "advisory" && j.direction === "required_true")).toBe(true);
	}
});

it("slices tool call/result pairs from the last whole-path compaction boundary", () => {
	const base = { timestamp: "2026-12-19T00:00:00Z" };
	const assistant = (id: string, parentId: string | null, callId: string): SessionEntry => ({
		...base,
		id,
		parentId,
		type: "message",
		message: {
			role: "assistant",
			api: "openai-responses",
			provider: "openai",
			model: "fixture",
			usage: createEmptyUsage(),
			stopReason: "toolUse",
			timestamp: 1,
			content: [{ type: "toolCall", id: callId, name: "read", arguments: { path: `${callId}.txt` } }],
		},
	});
	const result = (id: string, parentId: string, callId: string): SessionEntry => ({
		...base,
		id,
		parentId,
		type: "message",
		message: {
			role: "toolResult",
			toolCallId: callId,
			toolName: "read",
			content: [{ type: "text", text: `result-${callId}` }],
			isError: false,
			timestamp: 2,
		},
	});
	const branch: SessionEntry[] = [
		assistant("a1", null, "old"),
		result("r1", "a1", "old"),
		{
			...base,
			id: "c1",
			parentId: "r1",
			type: "compaction",
			summary: "prior",
			firstKeptEntryId: "a2",
			tokensBefore: 10,
		},
		assistant("a2", "c1", "fresh"),
		result("r2", "a2", "fresh"),
	];
	const boundary = findLastCompactionBoundary(branch);
	expect(boundary).toBe(3);
	expect(collectToolCallResultPairs(branch, {}, { startIndex: boundary }).map((p) => p.callId)).toEqual(["fresh"]);
	expect(collectToolCallResultPairs(branch).map((p) => p.callId)).toEqual(["old", "fresh"]);
});

it("marks ambiguous boolean questions as uncertain: false only when selfSettledMiddleBand is true", () => {
	const evaluation = createDecisionEvaluation({
		programId: "retention_eval_v2",
		programVersion: "1",
		engineId: "typesafe-system-one",
		model: "jev",
		confidenceProvenance: "native_calibrated",
		results: {
			"keep_result::c1": {
				kind: "boolean",
				probabilityTrue: 0.5,
				direction: "required_true",
				band: "ambiguous",
				confidence: { value: 0.5, provenance: "derived_calibrated_probability", isCalibrated: true },
			},
		},
	});
	const defaulted = verdictFromEvaluation(evaluation);
	expect(defaulted.questionStates).toEqual([
		expect.objectContaining({ question: "keep_result::c1", uncertain: true }),
	]);
	const selfSettled = verdictFromEvaluation(evaluation, { selfSettledMiddleBand: true });
	expect(selfSettled.questionStates).toEqual([
		expect.objectContaining({ question: "keep_result::c1", uncertain: false }),
	]);
	expect(selfSettled.reasons[0]?.startsWith("unsure: ")).toBe(false);
});
