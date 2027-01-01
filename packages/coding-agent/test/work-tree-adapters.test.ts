/** Capacity refusals remain retryable at local and remote start boundaries, with direct callers retaining the explanation. */
import { expect, it, vi } from "vitest";
import type { WorkerDelegationRequest } from "../src/core/delegation/worker-delegation-request.ts";
import {
	observeWorkerAdmission,
	type WorkerStartPhasePort,
	WorkerStartPhases,
} from "../src/core/delegation/worker-start-phases.ts";
import type { FleetDispatch } from "../src/core/fleet/fleet-types.ts";
import { refusalForSkip } from "../src/core/fleet/local-admit.ts";
import { decideRemoteAdmit, type RemoteBackendPort } from "../src/core/fleet/remote-admit.ts";
import { WORK_TREE_CAPACITY_EXHAUSTED, WorkTreeCapacityError } from "../src/core/orchestration/work-tree-capacity.ts";
import { createAssignToolDefinition } from "../src/core/tools/assign.ts";
import { createDelegateToolDefinition } from "../src/core/tools/delegate.ts";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";
import { bindToolCallBatch } from "../src/kernel/tool-call-batch.ts";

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

function local(materialize: Error | WorkerStartPhasePort<null>["materialize"], closed = new AbortController().signal) {
	const release = vi.fn(() => undefined);
	const unused = (): never => {
		throw new Error("Unexpected fixture operation");
	};
	const port: WorkerStartPhasePort<null> = {
		closed,
		capture: (request) => request,
		admitted: async (run) => run(),
		admittedNow: (run) => run(),
		prepare: async () => ({ kind: "fresh", admission: null, release }),
		materialize:
			materialize instanceof Error
				? () => {
						throw materialize;
					}
				: materialize,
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

it("releases assign siblings after fresh admission while the first credential check remains pending", async () => {
	const credentials = Promise.withResolvers<[]>();
	const starts: WorkerDelegationRequest[] = [];
	const { phases } = local((request) => {
		starts.push(request);
		const id = starts.length;
		if (id === 1) return { started: false, skipReason: "worker_dispatch_queue_full" };
		return {
			started: true,
			record: { laneId: `task-${id}`, agentId: `worker-${id}`, type: "worker", status: "running" },
			startSettled: credentials.promise,
		};
	});
	const delegated: AbortSignal[] = [];
	const delegate = createDelegateToolDefinition({
		caller: { kind: "session_root" },
		startWorkerDelegation(request, signal) {
			delegated.push(signal!);
			return phases.start(request, signal, new Map(), request.instructions);
		},
	});
	const assign = wrapToolDefinition(createAssignToolDefinition(delegate));
	const calls = ["a", "b", "c", "d"].map((id) => ({ type: "toolCall" as const, id, name: "assign", arguments: {} }));
	const shared = bindToolCallBatch(undefined, calls);
	const pending = Promise.all(calls.map(({ id }) => assign.execute(id, { task: `Read section ${id}` }, shared)));
	try {
		// Drain the admission microtasks without releasing any credential result.
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(starts.map((request) => request.parallelWork?.independentOf)).toEqual([
			undefined,
			undefined,
			["worker-2"],
			["worker-2"],
		]);
		expect(new Set(delegated).size).toBe(4);
		expect(delegated).not.toContain(shared);
	} finally {
		credentials.resolve([]);
	}
	expect((await pending).map((result) => result.details)).toMatchObject([
		{ started: false },
		{ agentId: "worker-2" },
		{ agentId: "worker-3" },
		{ agentId: "worker-4" },
	]);
});

it("isolates throwing admission observers and falls back to laneId when agentId is omitted", async () => {
	const credentials = Promise.withResolvers<[]>();
	const { phases } = local(() => ({
		started: true,
		record: { laneId: "lane-only-1", type: "worker", status: "running" },
		startSettled: credentials.promise,
	}));
	const signal = new AbortController().signal;
	const seen: string[] = [];
	observeWorkerAdmission(signal, (id) => {
		seen.push(id);
		throw new Error("observer failure");
	});
	const pending = phases.start({ instructions: "Read" }, signal, new Map(), "replay-1");
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(seen).toEqual(["lane-only-1"]);
	credentials.resolve([]);
	await expect(pending).resolves.toMatchObject({ started: true, record: { laneId: "lane-only-1" } });
});

it("clears admission observers on closed starts and notifies only live coalesced callers", async () => {
	const disposed = new AbortController();
	disposed.abort();
	const closedPhases = local(
		() => ({ started: true, record: { laneId: "never", agentId: "never", type: "worker", status: "running" } }),
		disposed.signal,
	).phases;
	const reusedSignal = new AbortController().signal;
	const staleObserver = vi.fn();
	observeWorkerAdmission(reusedSignal, staleObserver);
	await expect(closedPhases.start({ instructions: "Read" }, reusedSignal, new Map(), undefined)).resolves.toEqual({
		started: false,
		skipReason: "session_disposed",
	});
	const credentials = Promise.withResolvers<[]>();
	const livePhases = local(() => ({
		started: true,
		record: { laneId: "lane-live", agentId: "worker-live", type: "worker", status: "running" },
		startSettled: credentials.promise,
	})).phases;
	const stale = livePhases.start({ instructions: "Read" }, reusedSignal, new Map(), undefined);
	expect(staleObserver).not.toHaveBeenCalled();

	const inFlight = new Map();
	const firstCaller = new AbortController();
	const secondCaller = new AbortController();
	const firstNotify = vi.fn();
	const secondNotify = vi.fn();
	observeWorkerAdmission(firstCaller.signal, firstNotify);
	observeWorkerAdmission(secondCaller.signal, secondNotify);
	const request: WorkerDelegationRequest = { instructions: "Coalesced read" };
	const firstStart = livePhases.start(request, firstCaller.signal, inFlight, "replay-coalesce");
	const secondStart = livePhases.start(request, secondCaller.signal, inFlight, "replay-coalesce");
	firstCaller.abort();
	await expect(firstStart).resolves.toEqual({ started: false, skipReason: "worker_start_aborted" });
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(firstNotify).not.toHaveBeenCalled();
	expect(secondNotify).toHaveBeenCalledWith("worker-live");
	credentials.resolve([]);
	await stale;
	expect(staleObserver).not.toHaveBeenCalled();
	await expect(secondStart).resolves.toMatchObject({ started: true, record: { agentId: "worker-live" } });
});

it("resolves cleanly when startSettled rejects after admission", async () => {
	const rejecting = Promise.reject(new Error("settlement boom"));
	const { phases } = local(() => ({
		started: true,
		record: { laneId: "lane-rej", agentId: "worker-rej", type: "worker", status: "running" },
		startSettled: rejecting,
	}));
	await expect(phases.start({ instructions: "Read" }, undefined, new Map(), undefined)).resolves.toMatchObject({
		started: true,
		record: { agentId: "worker-rej" },
	});
});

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
