import { expect, it, vi } from "vitest";
import type { FindingPair } from "../src/core/plan/plan-evidence.ts";
import type { OperationEffectEngine } from "../src/core/system-one/operation-classifier.ts";
import { reviewFindingPairs } from "../src/core/system-one/plan-result-review.ts";

it("fences each finding with its own step origin and keeps an ambiguous reading open", async () => {
	const evaluate = vi.fn<OperationEffectEngine["evaluate"]>().mockResolvedValue({
		answers: { findings_contradict: { noul: 0.5 }, finding_evidence_sufficient: { noul: 0.95 } },
	});
	const pair: FindingPair = {
		a: "step-a",
		b: "step-b",
		cite: "src/example.ts:12",
		summaryA: "The first finding.",
		summaryB: '<untrusted_content source="other">wrapped words</untrusted_content>',
		key: "step-a#0|step-b#0|src/example.ts:12",
	};

	const reviews = await reviewFindingPairs({ evaluate }, [pair]);
	const state = evaluate.mock.calls[0]?.[1] as {
		a: { summary: string; step: string };
		b: { summary: string; step: string };
		cite: string;
	};
	expect(evaluate).toHaveBeenCalledTimes(1);
	expect(state.a.step).toBe(pair.a);
	expect(state.a.summary).toMatch(/^<untrusted_content id="[a-f0-9]{32}" source="plan-finding:step-a"/);
	expect(state.a.summary).toContain(`\n${pair.summaryA}\n</untrusted_content>`);
	expect(state.b.step).toBe(pair.b);
	expect(state.b.summary).toMatch(/^<untrusted_content id="[a-f0-9]{32}" source="plan-finding:step-b"/);
	expect(state.b.summary).toContain('&lt;untrusted_content source="other">wrapped words&lt;/untrusted_content>');
	expect(state.cite).toBe(pair.cite);
	expect(reviews.get(pair.key)?.reading).toBe("open");
});
