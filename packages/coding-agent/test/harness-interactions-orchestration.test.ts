import "./fixtures/harness/builtin-install.ts";
import { describe, it } from "vitest";
import { runJourney2 } from "./fixtures/harness/journeys/journey-2.ts";
import { runJourney3 } from "./fixtures/harness/journeys/journey-3.ts";
import { runJourney6 } from "./fixtures/harness/journeys/journey-6.ts";
import { runJourney8 } from "./fixtures/harness/journeys/journey-8.ts";
import { runJourney10 } from "./fixtures/harness/journeys/journey-10.ts";
import { runWorkerModelHandoffJourney } from "./fixtures/harness/journeys/journey-11-model-handoff.ts";
import { runWorkerModelHandoffRecovery } from "./fixtures/harness/journeys/journey-12-restart-handoff.ts";

describe("Adaptive harness composed journeys", () => {
	it("orchestration: goal, three delegated agents, blocked report, follow-up reply, goal completion", async () => {
		await runJourney2();
	}, 360_000);

	it("mixed: a root lane and a worker lane in separate worktrees, a real conflict, explicit resolution, integration, owner edits kept", async () => {
		await runJourney3();
	}, 360_000);

	it("plan lanes: steps that change files work in their own worktree lanes and a merge join lands them on main in order", async () => {
		await runJourney6();
	}, 360_000);

	it("fleet: a rate refusal narrows an account, the day budget and the spend brake hold paid work, the emergency stop holds and releases the queue", async () => {
		await runJourney8();
	}, 360_000);

	it("linked machines: a hub and a joiner pair over a sealed link, place read-only work and plans with closed-gate fallback and remote cancel, and exchange ask replies", async () => {
		await runJourney10();
	}, 360_000);

	it("worker handoff: a running or blocked writer transfers the same dirty workspace to one exact successor", async () => {
		await runWorkerModelHandoffJourney();
	}, 360_000);

	it("worker handoff recovery: a reopened parent reclaims a suspended source for its reserved successor, and a request's bounded wait on its worker holds for the owner and settles on the report", async () => {
		await runWorkerModelHandoffRecovery();
	}, 360_000);
});
