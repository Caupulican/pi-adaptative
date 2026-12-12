import { expect, it } from "vitest";
import { admitWorkerAuthority } from "../src/core/delegation/worker-delegation-request.ts";
import { pinnedModelSkipReason, type ResolvedWorkerModelPin } from "../src/core/orchestration/worker-model-pins.ts";

it("only treats omitted delegation authority as absent", () => {
	expect(admitWorkerAuthority(undefined)).toEqual({ ok: true, authority: undefined });
	for (const invalid of [null, false, "", 0, { unknown: true }]) {
		expect(admitWorkerAuthority(invalid)).toMatchObject({
			ok: false,
			skipReason: expect.stringMatching(/^orchestration_authority_invalid:/),
		});
	}
});

it("attributes a model refusal to the actual pin and preserves unrelated refusals", () => {
	const pin: ResolvedWorkerModelPin = {
		tier: "leader",
		source: "global",
		binding: { provider: "fixture", modelId: "fixture", thinkingLevel: "off" },
	};
	const reason = "orchestration_model_unavailable:provider:held";
	expect(pinnedModelSkipReason(pin, "explorer", reason)).toBe("worker_model_pin_unavailable:leader:provider:held");
	expect(pinnedModelSkipReason({ ...pin, tier: "default" }, "explorer", reason)).toBe(
		"worker_model_pin_unavailable:explorer:provider:held",
	);
	expect(pinnedModelSkipReason(undefined, "explorer", reason)).toBe(reason);
	expect(pinnedModelSkipReason(pin, "explorer", "worker_model_disallowed")).toBe("worker_model_disallowed");
});
