import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { LinkedLeaderPort } from "../src/core/delegation/leader-controller-ports.ts";
import type { ManagedLaneBinding } from "../src/core/delegation/worker-lifecycle.ts";
import { remoteRefusal } from "../src/core/fleet/remote-admit.ts";
import { EMPTY_ATTEMPT_USAGE } from "../src/core/orchestration/attempt-usage.ts";
import { remoteJobAuthorization } from "../src/core/orchestration/linked-placement.ts";
import type { AttemptRuntimeState } from "../src/core/orchestration/task-runtime.ts";
import type { RemotePlacementSession } from "../src/core/remote/abandoned-placements.ts";
import { type FleetMachine, FleetMachines } from "../src/core/remote/fleet-machines.ts";
import { type PreparedOffer, RemoteJobClient } from "../src/core/remote/job-client.ts";
import { digestOffer, JOB_REFUSALS, type JobOffer, parseJobOffer } from "../src/core/remote/job-protocol.ts";
import { recordFileName } from "../src/core/remote/job-record-name.ts";
import { JobStore, outDir, type PlacerJobRecord, remoteRecordName } from "../src/core/remote/job-store.ts";
import { linkedLeaderPort } from "../src/core/remote/leader-placement.ts";
import type { RemoteJobs } from "../src/core/remote/remote-jobs.ts";
import { SYSTEM_TIMER_PORT } from "../src/kernel/timer-port.ts";

const offer: JobOffer = {
	v: 1,
	jobId: "linked-turn",
	kind: "leader",
	leader: { objectiveId: "goal-one", role: "leader" },
	label: "Inspect the evidence",
	instructions: "Read the checkout and report.",
	envelope: { writes: false },
	deadlineMs: 60_000,
	hops: ["hub-one"],
};
const record: PlacerJobRecord = {
	v: 1,
	jobId: offer.jobId,
	offer,
	offerDigest: "digest",
	deadlineAt: 61_000,
	executorId: "machine-one",
	executorName: "joiner",
	ownerSession: "owner-session",
	laneId: `remote-${offer.jobId}`,
	attemptId: "attempt-one",
	placement: { idempotencyKey: "placement-one" },
	state: "pending",
	createdAt: 1_000,
	lastSeq: 0,
};

function linkedAttempt(change: Partial<AttemptRuntimeState> = {}): AttemptRuntimeState {
	return {
		attemptId: "attempt-one",
		taskId: "task-one",
		status: "running",
		createdAt: new Date(1_000).toISOString(),
		updatedAt: new Date(1_000).toISOString(),
		checkpointIds: [],
		dispatch: {
			taskId: "task-one",
			instructions: offer.instructions,
			resourcePointerIds: [],
			profileId: "remote-leader",
			executionKind: "managed-process",
			provider: "link",
			logicalLaneId: "remote-linked-turn",
			authorizationId: remoteJobAuthorization("machine-one"),
			placement: { idempotencyKey: "placement-one" },
			turnOrigin: { v: 1, k: "worker-result", thirdParty: true },
		},
		...change,
	};
}

function fixture() {
	let at = 1_000;
	let target: FleetMachine | undefined = {
		machineId: "machine-one",
		name: "joiner",
		role: "joiner",
		online: true,
		facts: {
			os: "linux",
			arch: "x64",
			shell: "posix",
			checkouts: [],
			tools: [],
			models: [],
			room: 1,
			accepts: { jobs: true, writes: false, leader: true },
			capRev: 1,
		},
	};
	const prepared: PreparedOffer = {
		kind: "offer",
		machine: target,
		jobId: offer.jobId,
		turn: 1,
		offer,
		deadlineMs: offer.deadlineMs,
		placement: { idempotencyKey: "placement-one" },
	};
	const status = { linked: true, held: false, online: true, offlineHoldMs: 10_000 };
	const remote = {
		start: vi.fn(),
		machines: { byName: vi.fn(() => target) },
		status: vi.fn(() => status),
		room: vi.fn(() => ({ slots: 1 })),
		projectOn: vi.fn<RemoteJobs["projectOn"]>(async () => undefined),
		client: {
			prepareOffer: vi.fn<RemoteJobClient["prepareOffer"]>(async () => prepared),
			commitOffer: vi.fn<RemoteJobClient["commitOffer"]>(() => ({
				kind: "placed",
				record,
				attemptId: "attempt-one",
				taskId: "task-one",
			})),
			cancelOn: vi.fn<RemoteJobClient["cancelOn"]>(() => true),
			list: vi.fn<RemoteJobClient["list"]>(() => []),
		},
	};
	const input: Parameters<LinkedLeaderPort["place"]>[0] = {
		alias: "joiner",
		machineId: "machine-one",
		objectiveId: "goal-one",
		role: "leader",
		instructions: offer.instructions,
		idempotencyKey: "placement-one",
		origin: { sessionId: "owner-session", leafId: "owner-input" },
		isCurrent: vi.fn(() => true),
	};
	return {
		remote,
		input,
		status,
		prepared,
		port: linkedLeaderPort(
			() => remote as unknown as RemoteJobs,
			() => at,
		),
		advance: (ms: number) => {
			at += ms;
		},
		target: () => target!,
		setTarget: (next: FleetMachine | undefined) => {
			target = next;
		},
	};
}

it("keeps the delegated objective in trusted leadership metadata and preserves its owner receipt", async () => {
	const f = fixture();
	expect(await f.port.place({ ...f.input, budgetUsd: 0.1 })).toBe("placed");
	const [dispatch, placement, options] = f.remote.client.prepareOffer.mock.calls[0]!;
	expect(dispatch).toEqual({
		idempotencyKey: f.input.idempotencyKey,
		instructions: f.input.instructions,
		writeScope: [],
		receiptOrigin: f.input.origin,
	});
	expect(placement).toEqual({ kind: "remote_machine", machineId: "machine-one" });
	expect(options?.leader).toEqual({ objectiveId: "goal-one", role: "leader", budgetUsd: 0.1 });
	expect(options).not.toHaveProperty("goalId");
});

it.each(["checkout", "offer"] as const)("discards a goal invalidated during %s preparation", async (stage) => {
	const f = fixture();
	let current = true;
	if (stage === "checkout")
		f.remote.projectOn.mockImplementation(async () => {
			current = false;
			return undefined;
		});
	else
		f.remote.client.prepareOffer.mockImplementation(async () => {
			current = false;
			return f.prepared;
		});
	expect(await f.port.place({ ...f.input, isCurrent: () => current })).toBe("stale");
	expect(f.remote.client.commitOffer).not.toHaveBeenCalled();
});

it.each(["identity", "capability", "hold"] as const)("refuses %s changes during offer preparation", async (change) => {
	const f = fixture();
	f.remote.client.prepareOffer.mockImplementation(async () => {
		if (change === "identity") f.setTarget({ ...f.target(), machineId: "machine-replacement" });
		else if (change === "capability") f.setTarget({ ...f.target(), role: "hub" });
		else f.status.held = true;
		return f.prepared;
	});
	expect(await f.port.place(f.input)).toHaveProperty("refused");
	expect(f.remote.client.commitOffer).not.toHaveBeenCalled();
});

it("charges pending placements against room while replaying an existing attempt without another slot", async () => {
	const f = fixture();
	f.remote.room.mockReturnValue({ slots: 0 });
	expect(await f.port.place(f.input)).toBe("busy");
	expect(f.remote.client.commitOffer).not.toHaveBeenCalled();
	f.remote.client.prepareOffer.mockResolvedValue({ kind: "existing", record });
	expect(await f.port.place(f.input)).toBe("placed");
	expect(f.remote.client.commitOffer).toHaveBeenCalledWith({ kind: "existing", record });
});

it("caps the committed duration to the time left after preparation", async () => {
	const f = fixture();
	f.remote.client.prepareOffer.mockImplementation(async () => {
		f.advance(750);
		return f.prepared;
	});
	expect(await f.port.place({ ...f.input, deadlineAt: new Date(2_000).toISOString() })).toBe("placed");
	expect(f.remote.client.commitOffer).toHaveBeenCalledWith(
		expect.objectContaining({
			deadlineMs: 250,
			offer: expect.objectContaining({ deadlineMs: 250 }),
		}),
	);
});

it("keeps a runtime replacement retryable without reporting the turn as placed", async () => {
	const f = fixture();
	f.remote.client.commitOffer.mockReturnValueOnce({ kind: "runtime_replacing" });
	expect(await f.port.place(f.input)).toBe("busy");
	expect(await f.port.place(f.input)).toBe("placed");
});

it("refuses a deadline that expires while the offer is prepared", async () => {
	const f = fixture();
	f.remote.client.prepareOffer.mockImplementation(async () => {
		f.advance(1_000);
		return f.prepared;
	});
	expect(await f.port.place({ ...f.input, deadlineAt: new Date(2_000).toISOString() })).toHaveProperty("refused");
	expect(f.remote.client.commitOffer).not.toHaveBeenCalled();
});

it("queues an offline target only within the existing offline hold", async () => {
	const f = fixture();
	f.setTarget({ ...f.target(), online: false, offlineSince: 0 });
	f.status.online = false;
	f.remote.room.mockReturnValue({ slots: 0 });
	expect(f.port.machine("joiner")).toBe("machine-one");
	expect(await f.port.place(f.input)).toBe("placed");
	f.advance(9_000);
	expect(f.port.machine("joiner")).toBeUndefined();
	expect(await f.port.place(f.input)).toHaveProperty("refused");
});

it("accepts subminute durations only for the leadership wire kind", () => {
	expect(parseJobOffer({ ...offer, deadlineMs: 250 })?.deadlineMs).toBe(250);
	expect(parseJobOffer({ ...offer, kind: "task", leader: undefined, deadlineMs: 250 })).toBeUndefined();
	expect(parseJobOffer({ ...offer, kind: "ask", leader: undefined, deadlineMs: 250 })).toBeUndefined();
	expect(parseJobOffer({ ...offer, deadlineMs: 0 })).toBeUndefined();
});

it("stops only fully pinned leadership jobs, including executors whose local lease already ended", () => {
	const f = fixture();
	const attempt = linkedAttempt();
	const stopped = f.port.stop(
		"machine-one",
		[
			attempt,
			{ ...attempt, status: "completed", dispatch: { ...attempt.dispatch, logicalLaneId: "remote-ended-lease" } },
			{ ...attempt, dispatch: { ...attempt.dispatch, authorizationId: remoteJobAuthorization("other-machine") } },
			{ ...attempt, dispatch: { ...attempt.dispatch, profileId: "remote-job" } },
			{ ...attempt, dispatch: { ...attempt.dispatch, turnOrigin: undefined } },
		],
		"owner",
	);
	expect(stopped).toEqual(["attempt-one"]);
	expect(f.remote.client.cancelOn.mock.calls).toEqual([
		["machine-one", "linked-turn", "owner"],
		["machine-one", "ended-lease", "owner"],
	]);
});

async function withClient(
	run: (input: {
		client: RemoteJobClient;
		store: JobStore;
		prepared: Extract<PreparedOffer, { kind: "offer" }>;
		stored: PlacerJobRecord;
		dispatch: Parameters<RemoteJobClient["prepareOffer"]>[0];
		recordLane: ReturnType<typeof vi.fn<RemotePlacementSession["recordManagedLane"]>>;
		bindings: Map<string, ManagedLaneBinding>;
		directory: string;
		create: (change?: Partial<PlacerJobRecord>) => PlacerJobRecord;
	}) => Promise<void>,
) {
	const directory = mkdtempSync(join(tmpdir(), "pi-leader-replay-"));
	const machines = new FleetMachines(directory);
	vi.spyOn(machines, "get").mockReturnValue(fixture().target());
	const bindings = new Map<string, ManagedLaneBinding>();
	const recordLane = vi.fn<RemotePlacementSession["recordManagedLane"]>();
	const client = new RemoteJobClient({
		agentDir: directory,
		selfId: () => "hub-one",
		sessionId: () => "owner-session",
		machines,
		timers: { ...SYSTEM_TIMER_PORT, now: () => 1_000 },
		session: {
			recordManagedLane: recordLane,
			managedLaneBindings: () => bindings,
			chargeLateReceipt: () => "unattributed",
		},
	});
	try {
		const store = new JobStore(directory);
		const dispatch = { idempotencyKey: "same-key", instructions: offer.instructions, writeScope: [] };
		const prepared = await client.prepareOffer(
			dispatch,
			{ kind: "remote_machine", machineId: "machine-one" },
			{
				leader: { objectiveId: "goal-one", role: "leader", budgetUsd: 0.2 },
				deadlineMs: 60_000,
			},
		);
		if (prepared.kind !== "offer") throw new Error("Expected a prepared leader offer.");
		const stored: PlacerJobRecord = {
			...record,
			jobId: prepared.jobId,
			laneId: `remote-${prepared.jobId}`,
			offer: prepared.offer,
			offerDigest: digestOffer(prepared.offer),
			placement: prepared.placement,
		};
		const create = (change: Partial<PlacerJobRecord> = {}) => {
			const next = { ...stored, ...change };
			store.createPlaced(next);
			bindings.set(next.laneId, {
				attemptId: "attempt-one",
				taskId: "task-one",
				dispatchSequence: 1,
				authorizationId: remoteJobAuthorization("machine-one"),
				placement: prepared.placement,
				ended: false,
			});
			return next;
		};
		await run({ client, store, prepared, stored, dispatch, recordLane, create, bindings, directory });
	} finally {
		client.dispose();
		rmSync(directory, { recursive: true, force: true });
	}
}

function orphanBinding(prepared: Extract<PreparedOffer, { kind: "offer" }>, ended = true): ManagedLaneBinding {
	return {
		attemptId: `attempt-${prepared.turn}`,
		taskId: `task-${prepared.turn}`,
		dispatchSequence: prepared.turn,
		authorizationId: remoteJobAuthorization(prepared.machine.machineId),
		placement: prepared.placement,
		ended,
	};
}

it("recovers consecutive crashes before raising the placement turn without reusing an ended lane", async () =>
	withClient(async ({ client, store, prepared, dispatch, bindings, recordLane }) => {
		let previous = prepared;
		for (let turn = 1; turn <= 3; turn++) {
			expect(previous.turn).toBe(turn);
			bindings.set(`remote-${previous.jobId}`, orphanBinding(previous));
			const next = await client.prepareOffer(
				dispatch,
				{ kind: "remote_machine", machineId: "machine-one" },
				{
					leader: prepared.offer.leader,
					deadlineMs: prepared.deadlineMs,
				},
			);
			if (next.kind !== "offer") throw new Error("Expected the next unspent offer.");
			expect(next.jobId).not.toBe(previous.jobId);
			previous = next;
		}
		expect(previous.turn).toBe(4);
		expect(store.readPlacementTurn("machine-one", dispatch.idempotencyKey).kind).toBe("absent");
		expect(client.commitOffer(prepared)).toMatchObject({ kind: "refused", code: "lane_ended" });
		expect(recordLane).not.toHaveBeenCalled();
	}));

it("moves past a pruned raised turn and a subsequent unraised abandoned lane", async () =>
	withClient(async ({ client, store, prepared, dispatch, bindings }) => {
		expect(store.raisePlacementTurn("machine-one", dispatch.idempotencyKey, 1)).toBe(true);
		const second = await client.prepareOffer(dispatch, { kind: "remote_machine", machineId: "machine-one" });
		if (second.kind !== "offer") throw new Error("Expected the second offer.");
		expect(second.turn).toBe(2);
		bindings.set(`remote-${second.jobId}`, orphanBinding(second));
		const third = await client.prepareOffer(dispatch, { kind: "remote_machine", machineId: "machine-one" });
		expect(third).toMatchObject({ kind: "offer", turn: 3 });
		expect(store.readPlacementTurn("machine-one", dispatch.idempotencyKey)).toEqual({ kind: "valid", record: 1 });
		expect(third).not.toHaveProperty("jobId", prepared.jobId);
	}));

it("keeps a live unraised lane on its original turn", async () =>
	withClient(async ({ client, prepared, dispatch, bindings }) => {
		bindings.set(`remote-${prepared.jobId}`, orphanBinding(prepared, false));
		const replay = await client.prepareOffer(
			dispatch,
			{ kind: "remote_machine", machineId: "machine-one" },
			{
				leader: prepared.offer.leader,
				deadlineMs: prepared.deadlineMs,
			},
		);
		expect(replay).toMatchObject({ kind: "offer", jobId: prepared.jobId, turn: 1 });
	}));

it.each(["authorization", "sequence", "placement"] as const)(
	"refuses an abandoned lane with a conflicting %s fence",
	async (field) =>
		withClient(async ({ client, prepared, dispatch, bindings }) => {
			const binding = orphanBinding(prepared);
			bindings.set(`remote-${prepared.jobId}`, {
				...binding,
				...(field === "authorization" ? { authorizationId: remoteJobAuthorization("other-machine") } : {}),
				...(field === "sequence" ? { dispatchSequence: 9 } : {}),
				...(field === "placement" ? { placement: { idempotencyKey: "other-key" } } : {}),
			});
			expect(
				await client.prepareOffer(dispatch, { kind: "remote_machine", machineId: "machine-one" }),
			).toMatchObject({
				kind: "refused",
				code: "record_unreadable",
			});
		}),
);

it("does not skip an existing or unreadable record even when its unraised lane ended", async () =>
	withClient(async ({ client, prepared, dispatch, create, bindings, directory }) => {
		const stored = create();
		bindings.set(stored.laneId, orphanBinding(prepared));
		const options = { leader: prepared.offer.leader, deadlineMs: prepared.deadlineMs };
		expect(
			await client.prepareOffer(dispatch, { kind: "remote_machine", machineId: "machine-one" }, options),
		).toEqual({ kind: "existing", record: stored });
		writeFileSync(join(outDir(directory), recordFileName(remoteRecordName("machine-one", prepared.jobId))), "{");
		expect(
			await client.prepareOffer(dispatch, { kind: "remote_machine", machineId: "machine-one" }, options),
		).toMatchObject({ kind: "refused", code: "record_unreadable" });
	}));

it.each(["instructions", "role", "objective", "kind", "budget", "deadline"] as const)(
	"refuses a reused leader key with changed %s at preparation and commit",
	async (change) =>
		withClient(async ({ client, prepared, dispatch, recordLane, create }) => {
			create();
			const leader = { ...prepared.offer.leader! };
			if (change === "role") leader.role = "helper";
			if (change === "objective") leader.objectiveId = "other-goal";
			if (change === "budget") leader.budgetUsd = 0.1;
			const changed = {
				...prepared.offer,
				instructions: change === "instructions" ? "Perform different work." : prepared.offer.instructions,
				kind: change === "kind" ? ("task" as const) : ("leader" as const),
				leader: change === "kind" ? undefined : leader,
				deadlineMs: change === "deadline" ? 30_000 : prepared.deadlineMs,
			};
			expect(
				await client.prepareOffer(
					{ ...dispatch, instructions: changed.instructions },
					{ kind: "remote_machine", machineId: "machine-one" },
					{ leader: changed.leader, deadlineMs: changed.deadlineMs },
				),
			).toMatchObject({ kind: "refused", code: "placement_conflict" });
			expect(client.commitOffer({ ...prepared, offer: changed, deadlineMs: changed.deadlineMs })).toMatchObject({
				kind: "refused",
				code: "placement_conflict",
			});
			expect(recordLane).not.toHaveBeenCalled();
		}),
);

it("replays the original limits for the same work without rewriting a durable offer", async () =>
	withClient(async ({ client, prepared, dispatch, create, store }) => {
		const original = create();
		expect(
			await client.prepareOffer(
				dispatch,
				{ kind: "remote_machine", machineId: "machine-one" },
				{
					leader: { ...prepared.offer.leader!, budgetUsd: 0.4 },
					deadlineMs: 120_000,
				},
			),
		).toMatchObject({ kind: "existing", record: original });
		expect(store.placedState("machine-one", prepared.jobId)).toEqual({ kind: "valid", record: original });
	}));

it("keeps completed work replayable under a lower remaining goal budget", async () =>
	withClient(async ({ client, prepared, dispatch, create }) => {
		create({ state: "terminal", outcome: { status: "succeeded", summary: "Done." } });
		expect(
			await client.prepareOffer(
				dispatch,
				{ kind: "remote_machine", machineId: "machine-one" },
				{
					leader: { ...prepared.offer.leader!, budgetUsd: 0.01 },
					deadlineMs: 1,
				},
			),
		).toHaveProperty("kind", "existing");
	}));

it("refuses a conflicting record created during the managed lane write", async () =>
	withClient(async ({ client, prepared, recordLane, create, store }) => {
		const otherOffer = { ...prepared.offer, instructions: "Different concurrently placed work." };
		recordLane.mockImplementation(() => {
			create({ offer: otherOffer, offerDigest: digestOffer(otherOffer) });
			return undefined;
		});
		expect(client.commitOffer(prepared)).toMatchObject({ kind: "refused", code: "placement_conflict" });
		expect(recordLane).toHaveBeenCalledTimes(1);
		expect(store.placedState("machine-one", prepared.jobId)).toMatchObject({
			kind: "valid",
			record: { offer: otherOffer },
		});
	}));

it("revalidates cached leadership work before returning an existing commit", async () =>
	withClient(async ({ client, prepared, dispatch, create, store }) => {
		create();
		const replay = await client.prepareOffer(
			dispatch,
			{ kind: "remote_machine", machineId: "machine-one" },
			{
				leader: prepared.offer.leader,
				deadlineMs: prepared.deadlineMs,
			},
		);
		if (replay.kind !== "existing") throw new Error("Expected an existing leadership placement.");
		const different = { ...prepared.offer, leader: { ...prepared.offer.leader!, role: "helper" as const } };
		store.updatePlaced("machine-one", prepared.jobId, (current) => ({
			...current,
			offer: different,
			offerDigest: digestOffer(different),
		}));
		expect(client.commitOffer(replay)).toMatchObject({ kind: "refused", code: "placement_conflict" });
	}));

it("preserves ordinary task replay behavior and classifies leadership conflicts as permanent preflight failures", async () =>
	withClient(async ({ client, prepared, dispatch, create }) => {
		const task = { ...prepared.offer, kind: "task" as const, leader: undefined };
		create({ offer: task, offerDigest: digestOffer(task) });
		expect(
			await client.prepareOffer(
				{ ...dispatch, instructions: "An ordinary replay's changed text." },
				{ kind: "remote_machine", machineId: "machine-one" },
			),
		).toHaveProperty("kind", "existing");
		expect(remoteRefusal("placement_conflict", "different work", 1_000)).toEqual({
			kind: "refused",
			reason: "preflight",
			blocker: "preflight_failed",
			detail: "different work",
		});
	}));

it.each(["missing", "uncanceled-end", "canceled", "executor-terminal"] as const)(
	"confirms paused cancellation only from durable %s evidence",
	(evidence) => {
		const f = fixture();
		f.remote.client.cancelOn.mockReturnValue(false);
		f.remote.client.list.mockReturnValue(
			evidence === "missing"
				? []
				: [
						{
							...record,
							jobId: "linked-turn",
							...(evidence === "canceled"
								? { state: "ended" as const, cancel: "owner" as const }
								: evidence === "executor-terminal"
									? { state: "terminal" as const, outcome: { status: "succeeded" as const, summary: "Done" } }
									: { state: "ended" as const, ending: "remote_lost" as const }),
						},
					],
		);
		const attempt = linkedAttempt();
		expect(f.port.stop("machine-one", [attempt], "owner")).toEqual(
			evidence === "canceled" || evidence === "executor-terminal" ? ["attempt-one"] : [],
		);
	},
);

it.each(JOB_REFUSALS)("confirms a never-started %s refusal only when admission is definitive", (refusal) => {
	const f = fixture();
	f.remote.client.cancelOn.mockReturnValue(false);
	f.remote.client.list.mockReturnValue([{ ...record, state: "refused", refusal }]);
	expect(f.port.stop("machine-one", [linkedAttempt()], "owner")).toEqual(
		refusal === "duplicate_conflict" || refusal === "bad_offer" ? [] : ["attempt-one"],
	);
});

it.each(["sequence", "progress"] as const)("keeps a refused job with observed %s pending", (evidence) => {
	const f = fixture();
	f.remote.client.cancelOn.mockReturnValue(false);
	f.remote.client.list.mockReturnValue([
		{
			...record,
			state: "refused",
			refusal: "no_model",
			...(evidence === "sequence" ? { lastSeq: 1 } : { progress: { seq: 1, phase: "running" as const } }),
		},
	]);
	expect(f.port.stop("machine-one", [linkedAttempt()], "owner")).toEqual([]);
});

it.each([
	{ evidence: "paid terminal invoice", status: "completed", costUsd: 0.03, confirmed: true },
	{ evidence: "known zero terminal invoice", status: "cancelled", costUsd: 0, meteredCostUsd: 0, confirmed: true },
	{ evidence: "running positive usage", status: "running", costUsd: 0.03, confirmed: false },
	{ evidence: "running known zero usage", status: "running", costUsd: 0, meteredCostUsd: 0, confirmed: false },
	{ evidence: "synthetic terminal zero", status: "expired", costUsd: 0, confirmed: false },
	{ evidence: "token-only terminal usage", status: "completed", costUsd: 0, totalTokens: 23, confirmed: false },
] as const)("handles $evidence after the job record is pruned", async (evidence) =>
	withClient(async ({ client, store, create }) => {
		const stored = create({ state: "ended", ending: "remote_lost", appliedAt: 1_000 });
		store.prune(8 * 24 * 60 * 60_000, vi.fn());
		expect(store.placedState("machine-one", stored.jobId)).toEqual({ kind: "absent" });
		const total = {
			...EMPTY_ATTEMPT_USAGE,
			costUsd: evidence.costUsd,
			...("meteredCostUsd" in evidence ? { meteredCostUsd: evidence.meteredCostUsd } : {}),
			...("totalTokens" in evidence ? { totalTokens: evidence.totalTokens } : {}),
		};
		const attempt = linkedAttempt({ status: evidence.status, usageAccounting: { total, generations: {} } });
		attempt.dispatch = { ...attempt.dispatch, logicalLaneId: stored.laneId };
		const f = fixture();
		const port = linkedLeaderPort(
			() => ({ ...f.remote, client }) as unknown as RemoteJobs,
			() => 1_000,
		);
		expect(port.stop("machine-one", [attempt], "owner")).toEqual(evidence.confirmed ? ["attempt-one"] : []);
	}),
);
