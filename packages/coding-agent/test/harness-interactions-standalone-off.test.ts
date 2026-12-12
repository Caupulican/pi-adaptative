import "./fixtures/harness/builtin-install.ts";
import { describe, it } from "vitest";
import { runJourney1, STANDALONE_TIMEOUT_MS } from "./fixtures/harness/journeys/journey-1.ts";

describe("Adaptive harness composed journeys", () => {
	it(
		"standalone root conversation: greeting, task with tools and memory, compaction, queued input, continuation",
		() => runJourney1([false]),
		STANDALONE_TIMEOUT_MS,
	);
});
