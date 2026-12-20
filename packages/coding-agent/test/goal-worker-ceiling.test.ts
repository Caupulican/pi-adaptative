import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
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
import {
	childWriteRoots,
	nestedWorkerOrigin,
	nestedWorkerRequest,
} from "../src/core/delegation/worker-nested-start.ts";
import type { ResolvedWorkerProfile } from "../src/core/delegation/worker-profile-resolver.ts";
import {
	ORCHESTRATION_SCHEMA_VERSION,
	type OrchestrationDispatchRequest,
	type OrchestrationProfile,
} from "../src/core/orchestration/contracts.ts";
import { OrchestrationEventStore } from "../src/core/orchestration/event-store.ts";
import { parseOrchestrationProfile } from "../src/core/orchestration/profile-registry.ts";
import { DurableTaskRuntime } from "../src/core/orchestration/task-runtime.ts";
import type { TaskRuntimeProjection } from "../src/core/orchestration/task-runtime-state.ts";
import { assertWorkerReceiptAdmission } from "../src/core/orchestration/worker-receipt-origin.ts";
import { resolveWorkerDelegationSettings } from "../src/core/settings/worker-delegation-settings.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";

const goalId = "delegation-ceiling";
const at = "2026-01-01T00:00:00.000Z";
const cwd = join(tmpdir(), "pi-goal-project");
const goalFile = join(cwd, "src", "a.ts");
const laneRoot = join(tmpdir(), "pi-goal-lane");
const laneFile = join(laneRoot, "src", "a.ts");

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

function writerProfile(): OrchestrationProfile {
	return {
		schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
		profileId: "writer",
		description: "writer",
		role: "implementer",
		modelPolicy: { mode: "fixed", candidates: [{ provider: "openai", modelId: "model", thinkingLevel: "off" }] },
		capabilityCeiling: ["filesystem.read", "filesystem.write", "process.exec"],
		toolNames: ["read", "write", "edit", "bash"],
		writePaths: [join(tmpdir(), "pi-goal-outside")],
		resourceProfileNames: [],
		dispatchProfileIds: [],
		budget: {},
		maxConcurrent: 1,
		leaseTtlMs: 60_000,
		requireIndependentVerification: false,
		createdAt: at,
		updatedAt: at,
	};
}

it("keeps an admitted role's tool and capability limits when reconstructing a YOLO plan", () => {
	const planFor = (profile: OrchestrationProfile) =>
		buildWorkerExecutionPlan({
			profile: parseOrchestrationProfile(JSON.parse(JSON.stringify(profile))),
			yolo: true,
			settings: { ...resolveWorkerDelegationSettings({}), writeEnabled: true },
			cwd,
			deniedPaths: [],
			memoryEnabled: false,
			workerToolAdapterNames: ["webfetch"],
			parentCeiling: "unbounded",
		});
	const writer = writerProfile();
	const restricted = { ...writer, preserveExecutionCeiling: true as const };
	for (const profile of [
		{ ...restricted, toolNames: ["read", "bash"] },
		{ ...restricted, toolNames: ["read", "bash"], capabilityCeiling: ["filesystem.read", "process.exec"] as const },
		{ ...restricted, readOnly: true },
	]) {
		const plan = planFor(profile);
		const tools = plan.toolManifests.map((item) => item.toolName);
		expect(tools).toContain("read");
		expect(tools).not.toContain("write");
		expect(tools).not.toContain("edit");
		expect(tools).not.toContain("webfetch");
		expect(plan.writeEnabled).toBe(false);
		expect(plan.writePaths).toEqual([]);
	}
	expect(planFor({ ...writer, toolNames: ["read", "bash"] }).writeEnabled).toBe(true);
	expect(() => parseOrchestrationProfile({ ...writer, preserveExecutionCeiling: false })).toThrow();
});

it("compiles exact goal files, reserves them and keeps the shell read-only in normal and YOLO modes", () => {
	const profile = writerProfile();
	const shipment = goalScopedShipment({ profile } as ResolvedWorkerProfile, [goalFile], cwd);
	for (const yolo of [false, true]) {
		const plan = buildWorkerExecutionPlan({
			profile: shipment.profile,
			settings: { ...resolveWorkerDelegationSettings({}), writeEnabled: true },
			cwd,
			yolo,
			deniedPaths: [],
			memoryEnabled: false,
			parentCeiling: goalWorkerCeiling("unbounded", [goalFile]),
		});
		expect(plan.writePaths).toEqual([goalFile]);
		expect(plan.writeReservationPaths).toEqual([goalFile]);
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
					writePaths: [goalFile],
					capabilities: ["filesystem.write"],
				},
			},
		},
	} as unknown as OrchestrationDispatchRequest;
	expect(goalWorkerWriteRoots(snapshot, goalId, cwd)).toEqual([goalFile]);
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
	const lanes = { goalLaneOf: () => (entry: string) => relocatedInto(cwd, laneRoot, entry) };
	const inLane = {
		...dispatch,
		executionContract: {
			...dispatch.executionContract!,
			worker: {
				...dispatch.executionContract!.worker,
				authority: {
					...dispatch.executionContract!.worker.authority,
					cwd: laneRoot,
					writePaths: [laneFile],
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
			laneRoot,
			lanes,
		),
	).toEqual({ ok: true, roots: [laneFile] });
	expect(
		goalWorkerAdmission(
			{ instructions: "lane", delegationObjectiveId: goalId },
			undefined,
			snapshot,
			cwd,
			inLane.executionContract,
			laneRoot,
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
			authority: { cwd, writePaths: [goalFile] },
		} as never),
	).toEqual([goalFile]);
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

it("keeps the final admission of each pending helper independent from its siblings", () => {
	const parent = { sessionId: "parent", leafId: "anchor" };
	const current = new Set(["one", "two"]);
	const start = (id: string) => {
		const request = nestedWorkerRequest({
			parentAgentId: "leader",
			delegationObjectiveId: goalId,
			instructions: "Review",
			assertAdmission: () => {
				if (!current.has(id)) throw new Error("Recipient changed");
			},
		});
		expect(request.delegationObjectiveId).toBe(goalId);
		return nestedWorkerOrigin(parent, request.assertReceiptAdmission);
	};
	const one = start("one");
	const two = start("two");
	expect(one).toEqual(parent);
	expect(one).not.toBe(parent);
	current.delete("one");
	expect(() => assertWorkerReceiptAdmission(one, { taskId: "one", attemptId: "first" })).toThrow("Recipient changed");
	expect(() => assertWorkerReceiptAdmission(two, { taskId: "two", attemptId: "second" })).not.toThrow();
	expect(() => assertWorkerReceiptAdmission(parent)).not.toThrow();
	expect(() => nestedWorkerOrigin(undefined, () => {})).toThrow(/receipt origin/);
});
