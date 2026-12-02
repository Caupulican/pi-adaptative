import { expect, it, vi } from "vitest";
import { fenceOwnerPaste, OWNER_PASTE_RULE } from "../src/core/security/owner-paste-boundary.ts";
import type { OperationEffectEngine } from "../src/core/system-one/operation-classifier.ts";
import { reviewPlan } from "../src/core/system-one/plan-review.ts";

it.each([
	[0.8, { steer: expect.stringContaining("the plan adds unrequested or speculative scope") }],
	[0.65, { doubt: "System One doubts whether every planned step is needed for the request" }],
	[0.5, {}],
])("reads a scope defect of %s in the existing batched plan review", async (probability, expected) => {
	const evaluate = vi.fn<OperationEffectEngine["evaluate"]>().mockResolvedValue({
		answers: {
			misses_request_part: { noul: 0.1 },
			needs_later_step: { noul: 0.1 },
			checks_result: { noul: 0.95 },
			adds_unrequested_scope: { noul: probability },
		},
	});
	const typed = "Fix the import and check the result.\n";
	const text = `${typed}Add another database.`;
	const request = fenceOwnerPaste({ text, pasted: [{ start: typed.length, end: text.length }] });

	await expect(
		reviewPlan({ evaluate }, { request, steps: ["Fix the import.", "Check the result."] }),
	).resolves.toEqual(expected);
	expect(evaluate).toHaveBeenCalledTimes(1);
	expect(evaluate.mock.calls[0]?.[0].decisions).toEqual([
		expect.objectContaining({ id: "misses_request_part", instruction: expect.stringContaining(OWNER_PASTE_RULE) }),
		expect.objectContaining({ id: "needs_later_step" }),
		expect.objectContaining({ id: "checks_result" }),
		expect.objectContaining({ id: "adds_unrequested_scope", instruction: expect.stringContaining(OWNER_PASTE_RULE) }),
	]);
});
