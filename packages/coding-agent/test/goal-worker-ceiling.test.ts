import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ownerOrchestrationHome } from "../src/core/agent-paths.ts";
import {
	goalScopedShipment,
	goalWorkerAdmission,
	goalWorkerCeiling,
	goalWorkerDispatchCompatible,
	goalWorkerWriteRoots,
} from "../src/core/delegation/goal-worker-ceiling.ts";
import { leadRequestFrom, rootLeaderEnvelope } from "../src/core/delegation/leader-delegation.ts";
import { LeaderDelegationLedger } from "../src/core/delegation/leader-delegation-ledger.ts";
import { buildWorkerExecutionPlan } from "../src/core/delegation/worker-execution-policy.ts";
import { relocatedInto } from "../src/core/delegation/worker-lane-isolation.ts";
import { childWriteRoots } from "../src/core/delegation/worker-nested-start.ts";
import type { ResolvedWorkerProfile } from "../src/core/delegation/worker-profile-resolver.ts";
import {
	ORCHESTRATION_SCHEMA_VERSION,
	type OrchestrationDispatchRequest,
	type OrchestrationProfile,
} from "../src/core/orchestration/contracts.ts";
import { OrchestrationEventStore } from "../src/core/orchestration/event-store.ts";
import { DurableTaskRuntime } from "../src/core/orchestration/task-runtime.ts";
import type { TaskRuntimeProjection } from "../src/core/orchestration/task-runtime-state.ts";
import { resolveWorkerDelegationSettings } from "../src/core/settings/worker-delegation-settings.ts";

const goalId = "delegation-ceiling";
const at = "2026-01-01T00:00:00.000Z";
const cwd = "/project";

function fixture(directory: string) {
	const runtime = new DurableTaskRuntime({
		store: new OrchestrationEventStore({ orchestrationHome: ownerOrchestrationHome(directory), sessionId: "hub" }),
	});
	const ledger = new LeaderDelegationLedger(
		() => runtime,
		() => Date.parse(at),
	);
	ledger.open(goalId, {
		v: 1,
		leader: "lead",
		appointedBy: "owner",
		lead: leadRequestFrom({ goal: "Change the one file" }),
		envelope: {
			...rootLeaderEnvelope(2),
			writePaths: ["src/a.ts"],
			chain: [{ machineId: "local", objectiveId: goalId, leader: "lead" }],
		},
		clipped: [],
		createdAt: at,
	});
	return { runtime, ledger };
}

it("compiles exact goal files, reserves them and keeps the shell read-only in normal and YOLO modes", () => {
	const profile: OrchestrationProfile = {
		schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
		profileId: "writer",
		description: "writer",
		role: "implementer",
		modelPolicy: { mode: "fixed", candidates: [{ provider: "openai", modelId: "model", thinkingLevel: "off" }] },
		capabilityCeiling: ["filesystem.read", "filesystem.write", "process.exec"],
		toolNames: ["read", "write", "edit", "bash"],
		writePaths: ["/outside"],
		resourceProfileNames: [],
		dispatchProfileIds: [],
		budget: {},
		maxConcurrent: 1,
		leaseTtlMs: 60_000,
		requireIndependentVerification: false,
		createdAt: at,
		updatedAt: at,
	};
	const shipment = goalScopedShipment({ profile } as ResolvedWorkerProfile, ["/project/src/a.ts"], cwd);
	for (const yolo of [false, true]) {
		const plan = buildWorkerExecutionPlan({
			profile: shipment.profile,
			settings: { ...resolveWorkerDelegationSettings({}), writeEnabled: true },
			cwd,
			yolo,
			deniedPaths: [],
			memoryEnabled: false,
			parentCeiling: goalWorkerCeiling("unbounded", ["/project/src/a.ts"]),
		});
		expect(plan.writePaths).toEqual(["/project/src/a.ts"]);
		expect(plan.writeReservationPaths).toEqual(["/project/src/a.ts"]);
		expect(plan.shellReadOnly).toBe(true);
	}
	const readOnly = goalScopedShipment({ profile } as ResolvedWorkerProfile, [], cwd);
	const plan = buildWorkerExecutionPlan({
		profile: readOnly.profile,
		settings: { ...resolveWorkerDelegationSettings({}), writeEnabled: true },
		cwd,
		yolo: true,
		deniedPaths: [],
		memoryEnabled: false,
		parentCeiling: goalWorkerCeiling("unbounded", []),
	});
	expect(plan.writePaths).toEqual([]);
	expect(plan.readOnly).toBe(true);
});

it("requires a running durable goal for admission and exact task plus contract for reuse", () => {
	using directory = mkdtempDisposableSync(join(tmpdir(), "goal-worker-ceiling-"));
	const { runtime, ledger } = fixture(directory.path);
	expect(goalWorkerWriteRoots(runtime.getSnapshot(), goalId, cwd)).toBeUndefined();
	ledger.markDispatched(goalId);
	const snapshot = {
		...runtime.getSnapshot(),
		tasks: { task: { task: { objectiveId: goalId } } },
	} as unknown as TaskRuntimeProjection;
	const dispatch = {
		taskId: "task",
		executionContract: {
			worker: {
				profile: { shellReadOnly: true },
				authority: {
					cwd,
					toolNames: ["write"],
					writePaths: ["/project/src/a.ts"],
					capabilities: ["filesystem.write"],
				},
			},
		},
	} as unknown as OrchestrationDispatchRequest;
	expect(goalWorkerWriteRoots(snapshot, goalId, cwd)).toEqual(["/project/src/a.ts"]);
	expect(goalWorkerDispatchCompatible(snapshot, goalId, cwd, dispatch)).toBe(true);
	expect(goalWorkerDispatchCompatible(snapshot, "delegation-other", cwd, dispatch)).toBe(false);
	expect(goalWorkerDispatchCompatible(snapshot, goalId, cwd, { ...dispatch, executionContract: undefined })).toBe(
		false,
	);
	const widened = {
		...dispatch,
		executionContract: {
			...dispatch.executionContract!,
			worker: {
				...dispatch.executionContract!.worker,
				authority: { ...dispatch.executionContract!.worker.authority, writePaths: [cwd] },
			},
		},
	};
	expect(goalWorkerDispatchCompatible(snapshot, goalId, cwd, widened)).toBe(false);
	const lanes = { goalLaneOf: () => (entry: string) => relocatedInto(cwd, "/lane", entry) };
	const inLane = {
		...dispatch,
		executionContract: {
			...dispatch.executionContract!,
			worker: {
				...dispatch.executionContract!.worker,
				authority: {
					...dispatch.executionContract!.worker.authority,
					cwd: "/lane",
					writePaths: ["/lane/src/a.ts"],
				},
			},
		},
	};
	expect(goalWorkerDispatchCompatible(snapshot, goalId, cwd, inLane, lanes)).toBe(true);
	expect(goalWorkerDispatchCompatible(snapshot, goalId, cwd, inLane)).toBe(false);
	expect(
		goalWorkerDispatchCompatible(snapshot, goalId, cwd, inLane, { goalLaneOf: () => ({ unplaced: "missing" }) }),
	).toBe(false);
	expect(
		goalWorkerAdmission(
			{ instructions: "lane", delegationObjectiveId: goalId },
			undefined,
			snapshot,
			cwd,
			undefined,
			"/lane",
			lanes,
		),
	).toEqual({ ok: true, roots: ["/lane/src/a.ts"] });
	expect(
		goalWorkerAdmission(
			{ instructions: "lane", delegationObjectiveId: goalId },
			undefined,
			snapshot,
			cwd,
			inLane.executionContract,
			"/lane",
			lanes,
		).ok,
	).toBe(true);
	expect(
		goalWorkerAdmission(
			{ instructions: "resume", delegationObjectiveId: goalId },
			undefined,
			snapshot,
			cwd,
			widened.executionContract,
		).ok,
	).toBe(false);
	const unsafeShell = {
		...dispatch,
		executionContract: {
			...dispatch.executionContract!,
			worker: {
				...dispatch.executionContract!.worker,
				authority: { ...dispatch.executionContract!.worker.authority, toolNames: ["python"] },
			},
		},
	};
	expect(goalWorkerDispatchCompatible(snapshot, goalId, cwd, unsafeShell)).toBe(false);
	expect(
		childWriteRoots({
			profile: { writePaths: [cwd] },
			authority: { cwd, writePaths: ["/project/src/a.ts"] },
		} as never),
	).toEqual(["/project/src/a.ts"]);
	expect(
		goalWorkerAdmission(
			{ instructions: "x", delegationObjectiveId: "delegation-missing" },
			undefined,
			snapshot,
			cwd,
			undefined,
		).ok,
	).toBe(false);
	ledger.pause(goalId);
	expect(goalWorkerWriteRoots(runtime.getSnapshot(), goalId, cwd)).toBeUndefined();
});
