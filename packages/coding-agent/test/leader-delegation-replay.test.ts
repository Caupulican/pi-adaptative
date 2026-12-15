import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { LeaderController } from "../src/core/delegation/leader-controller.ts";
import type { LeaderControllerDeps } from "../src/core/delegation/leader-controller-ports.ts";
import { leadRequestFrom } from "../src/core/delegation/leader-delegation.ts";
import { OrchestrationEventStore } from "../src/core/orchestration/event-store.ts";
import { DurableTaskRuntime } from "../src/core/orchestration/task-runtime.ts";
import { ownerOrchestrationHome } from "../src/kernel/session/session-bundle-paths.ts";

it("replays only the same normalized leader charter after restart", () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-leader-charter-replay-"));
	const controllers: LeaderController[] = [];
	try {
		const openController = () => {
			const store = new OrchestrationEventStore({
				orchestrationHome: ownerOrchestrationHome(directory),
				sessionId: "owner-session",
				now: () => "2026-01-01T00:00:00.000Z",
			});
			const runtime = new DurableTaskRuntime({ store, now: () => 1_000 });
			const controller = new LeaderController({
				runtime: () => runtime,
				now: () => 1_000,
				timers: { now: () => 1_000, setTimeout: () => 0, clearTimeout: () => undefined },
				maxDepth: () => 1,
				bots: () => [{ agentId: "lead", displayName: "Lead", leader: true, canWrite: false, retired: false }],
			} as unknown as LeaderControllerDeps);
			vi.spyOn(controller as unknown as { trigger(): void }, "trigger").mockImplementation(() => undefined);
			controllers.push(controller);
			return controller;
		};
		const request = leadRequestFrom({
			agentId: " lead ",
			goal: " Review evidence ",
			files: ["./src/file.ts", "src/file.ts"],
			requirements: [{ id: " proof ", text: " Cite sources " }],
			constraints: [" No publishing "],
			context: " Pilot ",
			budgetUsd: 1,
			minutes: 10,
		});
		const first = openController().delegate(request, "invocation");
		const restored = openController();
		const equivalent = leadRequestFrom({
			agentId: "lead",
			goal: "Review evidence",
			files: ["src/file.ts"],
			requirements: [{ id: "proof", text: "Cite sources" }],
			constraints: ["No publishing"],
			context: "Pilot",
			budgetUsd: 1,
			minutes: 10,
		});
		expect(restored.delegate(equivalent, "invocation")).toEqual(first);
		for (const changed of [
			{ ...equivalent, goal: "Another goal" },
			{ ...equivalent, agentId: "other" },
			{ ...equivalent, files: [] },
			{ ...equivalent, requirements: [] },
			{ ...equivalent, constraints: [] },
			{ ...equivalent, budgetUsd: 2 },
			{ ...equivalent, minutes: 11 },
			{ ...equivalent, context: undefined },
		])
			expect(() => restored.delegate(changed, "invocation")).toThrow(/different goal or charter/);
		expect(restored.snapshot()).toHaveLength(1);
		const minimal = leadRequestFrom({ agentId: "lead", goal: "A second goal" });
		const second = restored.delegate(minimal, "older-invocation");
		const reread = openController();
		expect(reread.delegate({ ...minimal, context: undefined, minutes: undefined }, "older-invocation")).toMatchObject(
			{
				leader: second.leader,
				envelope: second.envelope,
			},
		);
	} finally {
		for (const controller of controllers) controller.dispose();
		rmSync(directory, { recursive: true, force: true });
	}
});
