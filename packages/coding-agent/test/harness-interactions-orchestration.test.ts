import "./fixtures/harness/builtin-install.ts";
import { describe, it } from "vitest";
import { runJourney2 } from "./fixtures/harness/journeys/journey-2.ts";
import { runJourney3 } from "./fixtures/harness/journeys/journey-3.ts";
import { runJourney6 } from "./fixtures/harness/journeys/journey-6.ts";
import { runJourney8 } from "./fixtures/harness/journeys/journey-8.ts";
import { runJourney10 } from "./fixtures/harness/journeys/journey-10.ts";
import { runWorkerModelHandoffJourney } from "./fixtures/harness/journeys/journey-11-model-handoff.ts";
import { runWorkerModelHandoffRecovery } from "./fixtures/harness/journeys/journey-12-restart-handoff.ts";
import { JOURNEY_TIMEOUT_MS } from "./fixtures/harness/journeys/shared.ts";

describe("Adaptive harness composed journeys", () => {
	it(
		"orchestration: goal, three delegated agents, blocked report, follow-up reply, goal completion",
		runJourney2,
		JOURNEY_TIMEOUT_MS,
	);

	it(
		"mixed: a root lane and a worker lane in separate worktrees, a real conflict, explicit resolution, integration, owner edits kept",
		runJourney3,
		JOURNEY_TIMEOUT_MS,
	);

	it(
		"plan lanes: steps that change files work in their own worktree lanes and a merge join lands them on main in order",
		runJourney6,
		JOURNEY_TIMEOUT_MS,
	);

	it(
		"fleet: a rate refusal narrows an account, the day budget and the spend brake hold paid work, the emergency stop holds and releases the queue",
		runJourney8,
		JOURNEY_TIMEOUT_MS,
	);

	it(
		"linked machines: a hub and a joiner pair over a sealed link, place read-only work and plans with closed-gate fallback and remote cancel, and exchange ask replies",
		runJourney10,
		JOURNEY_TIMEOUT_MS,
	);

	it(
		"worker handoff: a running or blocked writer transfers the same dirty workspace to one exact successor",
		runWorkerModelHandoffJourney,
		JOURNEY_TIMEOUT_MS,
	);

	it(
		"worker handoff recovery: a reopened parent reclaims a suspended source for its reserved successor, and a request's bounded wait on its worker holds for the owner and settles on the report",
		runWorkerModelHandoffRecovery,
		JOURNEY_TIMEOUT_MS,
	);
});
