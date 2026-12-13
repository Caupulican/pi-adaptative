/** Capacity refusals remain retryable at local and remote start boundaries, with direct callers retaining the explanation. */
import { expect, it, vi } from "vitest";
import { type WorkerStartPhasePort, WorkerStartPhases } from "../src/core/delegation/worker-start-phases.ts";
import type { FleetDispatch } from "../src/core/fleet/fleet-types.ts";
import { refusalForSkip } from "../src/core/fleet/local-admit.ts";
import { decideRemoteAdmit, type RemoteBackendPort } from "../src/core/fleet/remote-admit.ts";
import { WORK_TREE_CAPACITY_EXHAUSTED, WorkTreeCapacityError } from "../src/core/orchestration/work-tree-capacity.ts";

const dispatch: FleetDispatch = {
	idempotencyKey: "capacity-check",
	instructions: "Read the configuration",
	demand: {
		nodeId: "node",
		objectiveId: "goal",
		subtreeId: "",
		priority: 1,
		onCriticalPath: false,
		writes: false,
		heavy: false,
	},
	writeScope: [],
	isolation: "shared",
	requirementIds: [],
	dependsOnTaskIds: [],
	thinking: "inherit",
};

function local(error: Error) {
	const release = vi.fn(() => undefined);
	const unused = (): never => {
		throw new Error("Unexpected fixture operation");
	};
	const port: WorkerStartPhasePort<null> = {
		closed: new AbortController().signal,
		capture: (request) => request,
		admitted: async (run) => run(),
		admittedNow: (run) => run(),
		prepare: async () => ({ kind: "fresh", admission: null, release }),
		materialize: () => {
			throw error;
		},
		sessionCwd: () => process.cwd(),
		admissionModel: unused,
		admittedAuthority: unused,
		admittedPlacement: unused,
		planVerifierPreset: unused,
		parentCeilingHolds: () => undefined,
		similarLaneIds: () => [],
		currentRecord: () => undefined,
		withWaitReason: (record) => record,
		activeAttempt: () => undefined,
		waitState: () => undefined,
	};
	return { phases: new WorkerStartPhases(port), release };
}

it("releases a refused local preparation and classifies its tree limit as capacity", async () => {
	const { phases, release } = local(new WorkTreeCapacityError(1));
	await expect(phases.prepare(dispatch)).resolves.toEqual({ ok: true });
	expect(phases.materialize(dispatch)).toEqual({ started: false, skipReason: WORK_TREE_CAPACITY_EXHAUSTED });
	expect(refusalForSkip(WORK_TREE_CAPACITY_EXHAUSTED)).toEqual({
		kind: "refused",
		reason: "ceiling",
		blocker: "capacity_unavailable",
		detail: WORK_TREE_CAPACITY_EXHAUSTED,
	});
	expect(release).toHaveBeenCalledExactlyOnceWith(undefined, "sync");
	expect(phases.materialize(dispatch)).toBeUndefined();
});

it("keeps the useful tree-limit error for a direct worker start and releases its allocation", async () => {
	const error = new WorkTreeCapacityError(1);
	const { phases, release } = local(error);
	await expect(phases.start({ instructions: "Read" }, undefined, new Map(), undefined)).rejects.toBe(error);
	expect(release).toHaveBeenCalledOnce();
});

function remote(error: Error) {
	const port: RemoteBackendPort = {
		status: () => ({ linked: true, held: false, online: true, offlineHoldMs: 1000 }),
		prepare: async () => ({ ok: true }),
		commit: () => {
			throw error;
		},
		boundMachine: () => undefined,
		release: () => undefined,
		cancel: () => false,
		cancelPlan: () => 0,
	};
	return () =>
		decideRemoteAdmit({
			port,
			dispatch,
			machineId: "linked",
			now: 0,
			weight: "read",
			source: { key: "machine:linked", room: () => ({ slots: 1 }), subscribe: () => () => undefined },
		});
}

it("parks remote admission on hub tree capacity without a placement fallback or timer", () => {
	expect(remote(new WorkTreeCapacityError(1))()).toEqual({
		kind: "refused",
		reason: "ceiling",
		blocker: "capacity_unavailable",
		detail: WORK_TREE_CAPACITY_EXHAUSTED,
	});
});

it("keeps other remote commit failures visible", () => {
	const error = new Error("Invalid durable record");
	expect(remote(error)).toThrow(error);
});
