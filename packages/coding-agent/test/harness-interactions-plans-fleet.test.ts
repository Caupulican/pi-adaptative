import "./fixtures/harness/builtin-install.ts";
import { describe, it } from "vitest";
import { runJourney4 } from "./fixtures/harness/journeys/journey-4.ts";
import { runJourney5 } from "./fixtures/harness/journeys/journey-5.ts";
import { runJourney7 } from "./fixtures/harness/journeys/journey-7.ts";
import { runJourney9 } from "./fixtures/harness/journeys/journey-9.ts";
import { JOURNEY_TIMEOUT_MS } from "./fixtures/harness/journeys/shared.ts";

describe("Adaptive harness composed journeys", () => {
	it(
		"orchestration gate: the root orchestrates, a refused edit and build are delegated, a worker does them and its handoff wakes the root",
		runJourney4,
		JOURNEY_TIMEOUT_MS,
	);

	it(
		"plans: a root plan runs parallel steps, joins their results, verifies, and holds on a rejected check",
		runJourney5,
		JOURNEY_TIMEOUT_MS,
	);

	it(
		"bots and leaders: a root creates and asks a bot, the owner writes to a bot and a group, a leader runs a subtree",
		runJourney7,
		JOURNEY_TIMEOUT_MS,
	);

	it(
		"ladder: a worker that falls short is answered by the exit its outcome selects, and a host check the worker skipped is run by the host",
		runJourney9,
		JOURNEY_TIMEOUT_MS,
	);
});
