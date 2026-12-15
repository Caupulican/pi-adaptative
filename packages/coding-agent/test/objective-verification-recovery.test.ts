import { expect, it, vi } from "vitest";
import { ObjectiveExecutionController } from "../src/core/objective-execution/objective-execution-controller.ts";
import { evidenceMarkerOf } from "../src/core/objective-execution/objective-stall-fingerprint.ts";
import type { EvidenceContract } from "../src/core/orchestration/contracts.ts";
import { emptyProjection } from "../src/core/orchestration/task-runtime-projection.ts";
import { sameLaneVerificationDirective } from "../src/core/system-one/control-directive.ts";

it("does not renew an unchanged finding for unrelated observations, changes, or untrusted evidence", async () => {
	const runtime = emptyProjection();
	const evidence: EvidenceContract[] = [];
	runtime.objectives = {
		goal: {
			objective: { description: "Repair the goal", acceptanceCriteria: [] },
			evidence,
		} as never,
	};
	const state = { observations: [] as unknown[], verification: [] as unknown[], changes: [] as unknown[] };
	let directive = sameLaneVerificationDirective(["Confirm the failing behavior"]);
	const root = vi.fn(async () => {
		state.observations.push({ id: `unrelated-${state.observations.length}`, text: "Unrelated" });
		state.changes.push({ id: `change-${state.changes.length}`, path: "unrelated" });
	});
	const controller = new ObjectiveExecutionController({
		runtime: { reconcileObjective: async () => runtime },
		systemOne: { peekControlDirective: () => directive, snapshot: () => state as never },
		rootExecutor: { execute: root },
		checkpoints: {
			recordRoute: async () => {},
			recentRoutes: async () =>
				[0, 1].map(() => ({
					route: "deterministic_test",
					reasonCodes: directive.reasonCodes,
					evidenceMarker: evidenceMarkerOf(runtime, "goal"),
					executor: "root",
				})),
		},
	});
	await controller.runCycles("goal", 1);
	expect(root).toHaveBeenCalledOnce();
	const held = await controller.runCycles("goal", 1);
	expect(held).toMatchObject({
		status: "blocked",
		reasonCodes: expect.arrayContaining(["same_lane_verification_recovery_exhausted"]),
	});
	evidence.push({
		evidenceId: "untrusted",
		kind: "observation",
		summary: "Claim",
		trusted: false,
		createdAt: "2026-01-01T00:00:00.000Z",
		artifactIds: [],
	});
	expect(await controller.runCycles("goal", 1)).toMatchObject({ status: "blocked" });
	expect(root).toHaveBeenCalledOnce();
	evidence.push({
		evidenceId: "trusted",
		kind: "command",
		summary: "Host receipt",
		trusted: true,
		createdAt: "2026-01-01T00:00:00.000Z",
		artifactIds: [],
	});
	await controller.runCycles("goal", 1);
	expect(root).toHaveBeenCalledTimes(2);
	directive = sameLaneVerificationDirective(["Confirm a different finding"]);
	await controller.runCycles("goal", 1);
	expect(root).toHaveBeenCalledTimes(3);
});
