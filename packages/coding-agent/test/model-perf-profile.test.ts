import { expect, it } from "vitest";
import { hasUsableModelPerfSample, updateModelPerfProfile } from "../src/core/models/perf-profile.ts";

it("admits the same observations it applies and preserves the priority of measurements over stalls", () => {
	const at = "2026-01-01T00:00:00Z";
	const invalid = { promptTokens: 0, connectStallMs: 100, completionTokens: 7, firstTokenToDoneMs: 100 };
	expect(hasUsableModelPerfSample(invalid)).toBe(false);
	const stall = { promptTokens: 8, connectStallMs: 100, firstProgressStallMs: 200 };
	expect(hasUsableModelPerfSample(stall)).toBe(true);
	const stalled = updateModelPerfProfile(undefined, stall, at);
	expect(stalled).toEqual({
		connectStall: { elapsedMs: 100, promptTokens: 8, consecutive: 1, observedAt: at },
		samples: 0,
		updatedAt: at,
	});
	expect(updateModelPerfProfile(stalled, invalid, at)).toBe(stalled);
	const measured = { ...stall, completionTokens: 8, firstTokenToDoneMs: 100 };
	expect(hasUsableModelPerfSample(measured)).toBe(true);
	expect(updateModelPerfProfile(stalled, measured, at)).toEqual({
		decodeTokensPerSecond: 80,
		samples: 1,
		updatedAt: at,
	});
});
