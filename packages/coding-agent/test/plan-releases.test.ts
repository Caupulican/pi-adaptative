import { expect, it, vi } from "vitest";
import { workerAgentMessageId } from "../src/core/delegation/worker-agent-control.ts";
import { type FleetDispatch, fleetWorkerReplayKey, type RoomSnapshot } from "../src/core/fleet/fleet-types.ts";
import {
	PLACEMENT_ABANDONED,
	remoteJobAuthorization,
	remoteJobLaneId,
} from "../src/core/orchestration/linked-placement.ts";
import type {
	AttemptRuntimeState,
	DurableTaskRuntime,
	TaskRuntimeProjection,
} from "../src/core/orchestration/task-runtime.ts";
import { emptyProjection } from "../src/core/orchestration/task-runtime-projection.ts";
import { WORK_TREE_CAPACITY_EXHAUSTED, WorkTreeCapacityError } from "../src/core/orchestration/work-tree-capacity.ts";
import { PLAN_RECORD_VERSION, type PlanNodeSpec, planReleaseKey } from "../src/core/plan/plan-graph.ts";
import { type PlanBotTarget, placementFor } from "../src/core/plan/plan-placement.ts";
import { type PlanReleasePorts, PlanReleases } from "../src/core/plan/plan-releases.ts";

const planId = "pl-abcdef01";
const at = "2026-12-13T12:00:00.000Z";

function fixture(pin: PlanNodeSpec["pin"] = { target: { botId: "reader" }, mode: "must" }) {
	const node: PlanNodeSpec = {
		id: "inspect",
		kind: "work",
		intent: "Read the parser",
		inputs: [],
		after: [],
		writeScope: [],
		requirementIds: [],
		effort: "normal",
		since: 1,
		...(pin ? { pin } : {}),
	};
	let snapshot: TaskRuntimeProjection = {
		...emptyProjection(),
		plans: {
			[planId]: {
				record: {
					v: PLAN_RECORD_VERSION,
					planId,
					version: 1,
					objectiveId: "goal:one",
					title: "Read",
					nodes: [node],
					rootOwned: [],
					final: node.id,
					status: "active",
					unjudged: true,
					judgments: [],
					createdAt: at,
					revisedAt: at,
				},
				nodes: { [node.id]: { since: 1 } },
				retired: [],
			},
		},
	};
	let headroom = 4;
	let target: PlanBotTarget | undefined = { kind: "local", botId: "reader", canWrite: false };
	const releasePlanNode = vi.fn<DurableTaskRuntime["releasePlanNode"]>();
	const runtime = {
		getSnapshot: () => snapshot,
		workTreeHeadroom: () => headroom,
		releasePlanNode,
	} as unknown as DurableTaskRuntime;
	const roomListeners = new Set<(snapshot: RoomSnapshot) => void>();
	const candidateListeners = new Set<() => void>();
	const room: RoomSnapshot = {
		runnableNow: 4,
		readyWindowFree: 4,
		queued: 0,
		throughputPerMin: 1,
		etaMs: () => 0,
		perAccount: [],
		revision: 0,
	};
	const fleet = {
		prepare: vi.fn<ReturnType<PlanReleasePorts["fleet"]>["prepare"]>().mockResolvedValue({ kind: "prepared" }),
		admit: vi.fn<ReturnType<PlanReleasePorts["fleet"]>["admit"]>().mockReturnValue({
			kind: "run",
			taskId: "task-one",
			attemptId: "attempt-one",
			laneId: "worker-one",
			backend: "in_process_lane",
			accountKey: "fixture",
			modelRef: "fixture/model",
			weight: "read",
		}),
		cancel: vi.fn(),
		room: vi.fn(() => room),
		releasePrepared: vi.fn(),
		boundMachine: vi.fn(() => undefined),
		hasRemoteBackend: vi.fn(() => true),
		placementCandidates: vi.fn(() => [
			{ machineId: "machine-one", slots: 1 },
			{ machineId: "machine-two", slots: 1 },
		]),
		subscribeRoom: vi.fn(
			(
				_query: Parameters<ReturnType<PlanReleasePorts["fleet"]>["subscribeRoom"]>[0],
				notify: (snapshot: RoomSnapshot) => void,
			) => {
				roomListeners.add(notify);
				return () => roomListeners.delete(notify);
			},
		),
		subscribeCandidates: vi.fn((notify: () => void) => {
			candidateListeners.add(notify);
			return () => candidateListeners.delete(notify);
		}),
	};
	const namedBot = vi.fn(() => target);
	const wake = vi.fn();
	const hold = vi.fn();
	const abort = new AbortController();
	const owner = new PlanReleases(
		{ runtime: () => runtime, fleet: () => fleet, sessionId: () => "owner-session", namedBot },
		abort.signal,
		wake,
		hold,
	);
	const dispatch: FleetDispatch = {
		idempotencyKey: planReleaseKey(planId, node.id, node.since),
		plan: { planId, nodeId: node.id, version: node.since },
		instructions: node.intent,
		demand: {
			nodeId: node.id,
			objectiveId: "goal:one",
			subtreeId: "",
			priority: 1,
			onCriticalPath: true,
			writes: false,
			heavy: false,
		},
		writeScope: [],
		isolation: "shared",
		requirementIds: [],
		dependsOnTaskIds: [],
		thinking: "inherit",
	};
	return {
		owner,
		node,
		dispatch,
		fleet,
		runtime,
		releasePlanNode,
		namedBot,
		wake,
		hold,
		roomListeners,
		candidateListeners,
		abort,
		get snapshot() {
			return snapshot;
		},
		setSnapshot: (value: TaskRuntimeProjection) => {
			snapshot = value;
		},
		setHeadroom: (value: number) => {
			headroom = value;
		},
		setTarget: (value: PlanBotTarget | undefined) => {
			target = value;
		},
	};
}

function committedAttempt(
	dispatch: FleetDispatch,
	change: Partial<AttemptRuntimeState["dispatch"]> = {},
): AttemptRuntimeState {
	return {
		attemptId: "native-attempt",
		taskId: "native-task",
		status: "running",
		checkpointIds: [],
		createdAt: at,
		updatedAt: at,
		dispatch: {
			taskId: "native-task",
			instructions: "Original captured bot brief and memory",
			profileId: "reader",
			resourcePointerIds: [],
			executionKind: "in-process",
			placement: { idempotencyKey: dispatch.idempotencyKey, plan: dispatch.plan, botId: "reader" },
			controlMessageId: workerAgentMessageId("owner-session", fleetWorkerReplayKey(dispatch.idempotencyKey)),
			...change,
		},
	};
}

it("adopts the exact named native receipt after a crash without consulting changed roster, memory or room", () => {
	const f = fixture();
	f.setHeadroom(0);
	f.setTarget(undefined);
	const attempt = committedAttempt(f.dispatch);
	f.setSnapshot({ ...f.snapshot, attempts: { [attempt.attemptId]: attempt } });
	f.owner.begin(f.snapshot);
	expect(f.owner.ready(f.snapshot, planId, f.node)).toBe(false);
	expect(f.releasePlanNode).toHaveBeenCalledWith({
		...f.dispatch.plan,
		taskId: "native-task",
		placement: { kind: "bot", botId: "reader" },
		exit: "pin_bot_local",
	});
	expect(f.namedBot).not.toHaveBeenCalled();
	expect(f.fleet.room).not.toHaveBeenCalled();
	expect(f.fleet.prepare).not.toHaveBeenCalled();
	f.owner.dispose();
});

it.each(["control", "plan-version", "node", "bot"] as const)(
	"holds a conflicting %s recovery receipt before preparing another worker",
	(field) => {
		const f = fixture();
		const attempt = committedAttempt(
			f.dispatch,
			field === "control"
				? { controlMessageId: "wrong-control-key" }
				: {
						placement: {
							idempotencyKey: f.dispatch.idempotencyKey,
							botId: field === "bot" ? "other-reader" : "reader",
							plan: {
								...f.dispatch.plan!,
								...(field === "plan-version" ? { version: 2 } : field === "node" ? { nodeId: "other" } : {}),
							},
						},
					},
		);
		f.setSnapshot({ ...f.snapshot, attempts: { [attempt.attemptId]: attempt } });
		f.owner.begin(f.snapshot);
		expect(f.owner.ready(f.snapshot, planId, f.node)).toBe(false);
		expect(f.hold).toHaveBeenCalledWith(planId, f.node.id, 1, expect.stringContaining("conflicting plan evidence"));
		expect(f.releasePlanNode).not.toHaveBeenCalled();
		expect(f.fleet.prepare).not.toHaveBeenCalled();
		f.owner.dispose();
	},
);

it("waits for durable headroom and a settings increase before beginning another preparation", async () => {
	const f = fixture();
	f.setHeadroom(0);
	f.owner.begin(f.snapshot);
	for (let i = 0; i < 4; i++) expect(f.owner.ready(f.snapshot, planId, f.node)).toBe(false);
	expect(f.fleet.prepare).not.toHaveBeenCalled();
	f.setHeadroom(1);
	f.owner.reconsider();
	f.owner.begin(f.snapshot);
	expect(f.owner.ready(f.snapshot, planId, f.node)).toBe(true);
	f.owner.start(f.node, f.dispatch);
	await f.owner.settleStarts();
	expect(f.fleet.prepare).toHaveBeenCalledTimes(1);
	expect(f.releasePlanNode).toHaveBeenCalledTimes(1);
	f.owner.dispose();
});

it.each(["typed-error", "typed-refusal"] as const)(
	"parks a capacity race from %s until headroom returns",
	async (kind) => {
		const f = fixture();
		if (kind === "typed-error") f.fleet.prepare.mockRejectedValueOnce(new WorkTreeCapacityError(1));
		else
			f.fleet.prepare.mockResolvedValueOnce({
				kind: "refused",
				reason: "ceiling",
				blocker: "capacity_unavailable",
				detail: WORK_TREE_CAPACITY_EXHAUSTED,
			});
		f.owner.begin(f.snapshot);
		expect(f.owner.ready(f.snapshot, planId, f.node)).toBe(true);
		f.owner.start(f.node, f.dispatch);
		await f.owner.settleStarts();
		f.setHeadroom(0);
		f.owner.begin(f.snapshot);
		expect(f.owner.ready(f.snapshot, planId, f.node)).toBe(false);
		f.owner.subscribe();
		expect(f.fleet.subscribeRoom).not.toHaveBeenCalled();
		expect(f.fleet.subscribeCandidates).not.toHaveBeenCalled();
		f.setHeadroom(1);
		f.owner.begin(f.snapshot);
		expect(f.owner.ready(f.snapshot, planId, f.node)).toBe(true);
		f.owner.start(f.node, f.dispatch);
		await f.owner.settleStarts();
		expect(f.releasePlanNode).toHaveBeenCalledTimes(1);
		f.owner.dispose();
	},
);

it("releases a preparation whose plan version changed before admission", async () => {
	const f = fixture();
	const pending = Promise.withResolvers<Awaited<ReturnType<typeof f.fleet.prepare>>>();
	f.fleet.prepare.mockReturnValueOnce(pending.promise);
	f.owner.begin(f.snapshot);
	f.owner.start(f.node, f.dispatch);
	const settled = f.owner.settleStarts();
	const current = f.snapshot.plans[planId]!;
	f.setSnapshot({ ...f.snapshot, plans: { [planId]: { ...current, nodes: { [f.node.id]: { since: 2 } } } } });
	f.owner.begin(f.snapshot);
	pending.resolve({ kind: "prepared" });
	await settled;
	expect(f.fleet.releasePrepared).toHaveBeenCalledWith(f.dispatch.idempotencyKey);
	expect(f.fleet.admit).not.toHaveBeenCalled();
	expect(f.releasePlanNode).not.toHaveBeenCalled();
	f.owner.dispose();
});

it("joins pending preparation cleanup after disposal", async () => {
	const f = fixture();
	const pending = Promise.withResolvers<Awaited<ReturnType<typeof f.fleet.prepare>>>();
	f.fleet.prepare.mockReturnValueOnce(pending.promise);
	f.owner.begin(f.snapshot);
	f.owner.start(f.node, f.dispatch);
	f.owner.dispose();
	let ended = false;
	const settling = f.owner.settleStarts().then(() => {
		ended = true;
	});
	await Promise.resolve();
	expect(ended).toBe(false);
	pending.resolve({ kind: "prepared" });
	await settling;
	expect(f.fleet.releasePrepared).toHaveBeenCalledTimes(1);
	expect(f.fleet.admit).not.toHaveBeenCalled();
	expect(f.releasePlanNode).not.toHaveBeenCalled();
});

it("revalidates a named linked alias after preparation before committing the old machine", async () => {
	const f = fixture();
	f.setTarget({ kind: "remote", machineId: "machine-one" });
	const pending = Promise.withResolvers<Awaited<ReturnType<typeof f.fleet.prepare>>>();
	f.fleet.prepare.mockReturnValueOnce(pending.promise);
	f.owner.begin(f.snapshot);
	f.owner.start(f.node, f.dispatch);
	f.setTarget({ kind: "remote", machineId: "machine-two" });
	pending.resolve({ kind: "prepared" });
	await f.owner.settleStarts();
	expect(f.fleet.releasePrepared).toHaveBeenCalledWith(f.dispatch.idempotencyKey);
	expect(f.fleet.admit).not.toHaveBeenCalled();
	expect(f.releasePlanNode).not.toHaveBeenCalled();
	f.owner.dispose();
});

it("cleans room subscriptions once the waiting plan node is replaced", async () => {
	const f = fixture();
	f.fleet.prepare.mockResolvedValueOnce({
		kind: "refused",
		reason: "ceiling",
		blocker: "capacity_unavailable",
		detail: "waiting for room",
	});
	f.owner.begin(f.snapshot);
	f.owner.start(f.node, f.dispatch);
	await f.owner.settleStarts();
	f.owner.subscribe();
	expect(f.roomListeners.size).toBe(1);
	f.setSnapshot({ ...f.snapshot, plans: {} });
	f.owner.begin(f.snapshot);
	f.owner.subscribe();
	expect(f.roomListeners.size).toBe(0);
	f.owner.dispose();
});

it.each(["native", "legacy", "remote"] as const)(
	"recovers an admitted %s step at a full tree without running it twice",
	(backend) => {
		const remote = backend === "remote";
		const f = fixture(
			remote ? { target: { machineId: "machine-one" }, mode: "prefer" } : { target: "here", mode: "must" },
		);
		const attempt = committedAttempt(f.dispatch, {
			placement:
				backend === "legacy" ? undefined : { idempotencyKey: f.dispatch.idempotencyKey, plan: f.dispatch.plan },
			...(remote
				? {
						controlMessageId: undefined,
						executionKind: "managed-process" as const,
						profileId: "remote-job",
						logicalLaneId: remoteJobLaneId("job-one"),
						authorizationId: remoteJobAuthorization("machine-one"),
						provider: "link",
					}
				: {}),
		});
		f.setHeadroom(0);
		f.setSnapshot({ ...f.snapshot, attempts: { [attempt.attemptId]: attempt } });
		f.owner.begin(f.snapshot);
		expect(f.owner.ready(f.snapshot, planId, f.node)).toBe(false);
		expect(f.releasePlanNode).toHaveBeenCalledWith({
			...f.dispatch.plan,
			taskId: attempt.taskId,
			placement: remote ? { kind: "remote_machine", machineId: "machine-one" } : { kind: "local_worker" },
			exit: remote ? "bound_machine" : "local_replay",
		});
		expect(f.fleet.prepare).not.toHaveBeenCalled();
		expect(f.fleet.placementCandidates).not.toHaveBeenCalled();
		expect(f.fleet.room).not.toHaveBeenCalled();
		f.owner.dispose();
	},
);

it("retries a placement abandoned before publication without adopting its canceled lane", () => {
	const f = fixture({ target: { machineId: "machine-one" }, mode: "prefer" });
	const attempt = committedAttempt(f.dispatch, {
		placement: { idempotencyKey: f.dispatch.idempotencyKey, plan: f.dispatch.plan },
		controlMessageId: undefined,
		executionKind: "managed-process",
		profileId: "remote-job",
		logicalLaneId: remoteJobLaneId("unpublished"),
		authorizationId: remoteJobAuthorization("machine-one"),
		provider: "link",
	});
	f.setSnapshot({
		...f.snapshot,
		attempts: { [attempt.attemptId]: { ...attempt, status: "cancelled", reasonCode: PLACEMENT_ABANDONED } },
	});
	f.owner.begin(f.snapshot);
	expect(f.owner.ready(f.snapshot, planId, f.node)).toBe(true);
	expect(f.releasePlanNode).not.toHaveBeenCalled();
	expect(f.hold).not.toHaveBeenCalled();
	f.owner.dispose();
});

it("requires a known linked bot to wait for its own machine and lets a preference fall back", () => {
	const f = fixture();
	const facts = {
		namedBot: { kind: "remote" as const, machineId: "machine-one" },
		candidates: [],
		localRunnable: 1,
		refused: new Set<string>(),
		remoteBackend: true,
	};
	expect(placementFor(f.node, facts)).toMatchObject({
		placement: { kind: "remote_machine", machineId: "machine-one" },
	});
	expect(placementFor(f.node, { ...facts, namedBot: undefined })).toMatchObject({
		hold: expect.stringContaining("required bot"),
	});
	expect(placementFor({ ...f.node, pin: { target: { botId: "reader" }, mode: "prefer" } }, facts)).toMatchObject({
		placement: { kind: "local_worker" },
	});
	f.owner.dispose();
});

it("surfaces a failed preparation to the owner instead of parking a profile error on a capacity signal", async () => {
	const f = fixture();
	f.fleet.prepare.mockRejectedValueOnce(new Error("profile unavailable"));
	f.owner.begin(f.snapshot);
	f.owner.start(f.node, f.dispatch);
	await f.owner.settleStarts();
	f.owner.subscribe();
	expect(f.hold).toHaveBeenCalledWith(planId, f.node.id, 1, expect.stringContaining("profile unavailable"));
	expect(f.roomListeners.size).toBe(0);
	expect(f.fleet.admit).not.toHaveBeenCalled();
	f.owner.dispose();
});
