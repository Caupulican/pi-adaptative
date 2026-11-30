import "./fixtures/harness/builtin-install.ts";
import { describe, it } from "vitest";
import { JOURNEY_1_MODE_BUDGET_MS, runJourney1 } from "./fixtures/harness/journeys/journey-1.ts";

describe("Adaptive harness composed journeys", () => {
	it(
		"standalone root conversation: greeting, task with tools and memory, compaction, queued input, continuation",
		async () => {
			await runJourney1([false], JOURNEY_1_MODE_BUDGET_MS);
		},
		JOURNEY_1_MODE_BUDGET_MS + 15_000,
	);
});
