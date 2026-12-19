import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { OrchestrationEventStore } from "../src/core/orchestration/event-store.ts";
import { DurableTaskRuntime } from "../src/core/orchestration/task-runtime.ts";
import { PlanExecutor, type PlanExecutorDeps } from "../src/core/plan/plan-executor.ts";
import { PLAN_RECORD_VERSION, type PlanNodeSpec, type PlanRecord } from "../src/core/plan/plan-graph.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";

function updateFixture() {
	const node = {
		id: "a",
		kind: "work",
		intent: "Investigate",
		inputs: [],
		after: [],
		writeScope: [],
		requirementIds: [],
		effort: "normal",
		since: 1,
	};
	const snapshot = {
		plans: {
			p: {
				record: {
					v: PLAN_RECORD_VERSION,
					planId: "p",
					version: 1,
					title: "Plan",
					status: "active",
					unjudged: true,
					nodes: [node],
					final: "a",
					rootOwned: [],
					origins: [{ version: 1, origin: { sessionId: "parent", leafId: "owner" } }],
				},
				nodes: { a: { since: 1, held: { reason: "replan", detail: "revise", generation: 1 } } },
				retired: [],
			},
		},
		tasks: {},
		attempts: {},
		agents: {},
		objectives: {},
		notifications: {},
	};
	const alarms: { fire: () => void; delay: number }[] = [];
	const timers = {
		now: () => 0,
		setTimeout: (fire: () => void, delay: number) => {
			alarms.push({ fire, delay });
			return alarms.length;
		},
		clearTimeout: vi.fn(),
	};
	const delivered = new Set<string>();
	let leafId = "owner";
	const deliver = vi.fn<PlanExecutorDeps["deliverParentInput"]>();
	const deps = {
		runtime: () => ({ getSnapshot: () => snapshot }),
		sessionId: () => "parent",
		timers: () => timers,
		fleet: () => ({}),
		goal: () => undefined,
		deliverParentInput: deliver,
		isDelivered: (id: string) => delivered.has(id),
		captureOrigin: () => ({ sessionId: "parent", leafId }),
	} as unknown as PlanExecutorDeps;
	const create = () => {
		const executor = new PlanExecutor(deps);
		const internal = executor as unknown as {
			deliverUpdates: (updates: unknown[]) => void;
			requestDrain: () => void;
		};
		const drain = vi.spyOn(internal, "requestDrain").mockImplementation(() => {});
		return { executor, internal, drain };
	};
	const update = { planId: "p", input: { kind: "replan", nodeId: "a", sequence: 1, since: 1 } };
	return {
		create,
		deliver,
		delivered,
		alarms,
		timers,
		update,
		setLeaf: (next: string) => {
			leafId = next;
		},
	};
}

it("retries a rejected update after an intervening event and stops its alarm on disposal", async () => {
	const f = updateFixture();
	let reject!: (error: Error) => void;
	f.deliver
		.mockImplementationOnce(
			() =>
				new Promise((_resolve, fail) => {
					reject = fail;
				}),
		)
		.mockRejectedValue(new Error("still unavailable"));
	const { executor, internal, drain } = f.create();
	internal.deliverUpdates([f.update]);
	internal.deliverUpdates([f.update]); // a change while the first delivery is still in flight
	expect(f.deliver).toHaveBeenCalledTimes(1);
	reject(new Error("transient"));
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(f.alarms[0]).toBeDefined();
	f.alarms[0]!.fire();
	expect(drain).toHaveBeenCalledTimes(1);
	internal.deliverUpdates([f.update]);
	expect(f.deliver).toHaveBeenCalledTimes(2);
	await new Promise<void>((resolve) => setImmediate(resolve));
	executor.dispose();
	expect(f.timers.clearTimeout).toHaveBeenCalledWith(2);
});

function actionRecoveryFixture() {
	const node = (id: string) => ({
		id,
		kind: "work",
		intent: id,
		inputs: [],
		after: [],
		writeScope: [],
		requirementIds: [],
		effort: "normal",
		since: 1,
	});
	const outcome = {
		v: 1,
		outcomeId: "outcome-a",
		generation: 1,
		status: "succeeded",
		nextAction: { kind: "accept" },
		attempts: [],
		coverage: { required: [], covered: [], uncovered: [] },
		changedFiles: [],
	};
	const current = {
		plans: {
			p: {
				record: {
					v: PLAN_RECORD_VERSION,
					planId: "p",
					objectiveId: "objective",
					version: 1,
					title: "Plan",
					status: "active",
					unjudged: true,
					nodes: [node("a"), node("final")],
					final: "final",
					rootOwned: [],
					revisedAt: "2026-11-20T00:00:00.000Z",
				},
				nodes: {
					a: {
						since: 1,
						release: { taskId: "work", version: 1, placement: { kind: "local_worker" }, exit: "here" },
					},
					final: { since: 1, held: { reason: "replan", detail: "waiting", generation: 1 } },
				},
				retired: [{ nodeId: "old", taskId: "old-task", reason: "superseded" }],
			},
		},
		tasks: {
			work: { task: { status: "completed" }, attemptIds: [], outcome },
			"old-task": { task: { status: "running" }, attemptIds: ["old-attempt"] },
		},
		attempts: { "old-attempt": { status: "running", taskId: "old-task" } },
		objectives: {},
		notifications: {},
		agents: {},
	};
	const alarms: { fire: () => void; delay: number }[] = [];
	const timers = {
		now: () => 0,
		setTimeout: (fire: () => void, delay: number) => {
			alarms.push({ fire, delay });
			return alarms.length;
		},
		clearTimeout: vi.fn(),
	};
	const settle = vi
		.fn()
		.mockImplementation(() => {
			Object.assign(current.plans.p.nodes.a, { settled: { outcomeId: "outcome-a", generation: 1 } });
		})
		.mockImplementationOnce(() => {
			throw new Error("transient settlement write");
		});
	const hold = vi.fn();
	const cancel = vi.fn();
	const runtime = { getSnapshot: () => current, settlePlanNode: settle, holdPlanNode: hold };
	const deps = {
		runtime: () => runtime,
		subscribeStore: () => () => {},
		fleet: () => ({ cancel }),
		sessionId: () => "parent",
		timers: () => timers,
		goal: () => undefined,
		engine: () => undefined,
		workerClaim: () => undefined,
		isDelivered: () => true,
		acknowledge: vi.fn(),
		planChanged: vi.fn(),
		observeNotice: vi.fn(),
	} as unknown as PlanExecutorDeps;
	return { executor: new PlanExecutor(deps), current, outcome, settle, hold, cancel, alarms };
}

it("retries a failed durable settlement without a new store event or repeating a live cancel", async () => {
	const f = actionRecoveryFixture();
	f.executor.start();
	await Promise.resolve();
	expect(f.settle).toHaveBeenCalledTimes(1);
	expect(f.cancel).toHaveBeenCalledTimes(1);
	expect(f.alarms.map((alarm) => alarm.delay)).toEqual([1000]);
	f.alarms[0]!.fire();
	await Promise.resolve();
	expect(f.settle).toHaveBeenCalledTimes(2);
	expect(f.current.plans.p.nodes.a).toMatchObject({ settled: { outcomeId: "outcome-a", generation: 1 } });
	expect(f.cancel).toHaveBeenCalledTimes(1);
	f.executor.dispose();
});

it("rechecks the current outcome before retrying a failed settlement", async () => {
	const f = actionRecoveryFixture();
	f.executor.start();
	await Promise.resolve();
	expect(f.settle).toHaveBeenCalledTimes(1);
	// No event is sent: the timer must derive its action from the latest facts.
	f.current.tasks.work.outcome = {
		...f.outcome,
		generation: 2,
		outcomeId: "outcome-b",
		nextAction: { kind: "ask_root", question: "Choose a direction" },
	} as typeof f.outcome;
	f.alarms[0]!.fire();
	await Promise.resolve();
	expect(f.settle).toHaveBeenCalledTimes(1);
	expect(f.hold).toHaveBeenCalledWith(
		expect.objectContaining({ planId: "p", nodeId: "a", generation: 2, reason: "root" }),
	);
	expect(f.cancel).toHaveBeenCalledTimes(1);
	f.executor.dispose();
});

it("bounds repeated settlement failures without repeating a live cancel", async () => {
	const f = actionRecoveryFixture();
	f.settle.mockReset().mockImplementation(() => {
		throw new Error("unavailable");
	});
	f.executor.start();
	await Promise.resolve();
	for (let index = 0; index < 5; index++) {
		expect(f.alarms[index]).toBeDefined();
		f.alarms[index]!.fire();
		await Promise.resolve();
	}
	expect(f.alarms.map((alarm) => alarm.delay)).toEqual([1000, 2000, 4000, 8000, 16000]);
	expect(f.settle).toHaveBeenCalledTimes(6);
	expect(f.cancel).toHaveBeenCalledTimes(1);
	f.executor.dispose();
});

it("keeps concurrent update cooldowns independent and drops a superseded failure", async () => {
	const f = updateFixture();
	const rejects: ((error: Error) => void)[] = [];
	f.deliver.mockImplementation(
		() =>
			new Promise((_resolve, reject) => {
				rejects.push(reject);
			}),
	);
	const { executor, internal } = f.create();
	const first = f.update;
	const second = { ...first, input: { ...first.input, sequence: 2 } };
	internal.deliverUpdates([first]);
	rejects[0]!(new Error("first failed"));
	await new Promise<void>((resolve) => setImmediate(resolve));
	internal.deliverUpdates([first, second]);
	expect(f.deliver).toHaveBeenCalledTimes(2);
	rejects[1]!(new Error("second failed"));
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(f.alarms.map((entry) => entry.delay)).toEqual([1000, 1000]);
	f.alarms[0]!.fire();
	internal.deliverUpdates([first, second]);
	expect(f.deliver).toHaveBeenCalledTimes(3);
	// A newer result replaces the first while its retry is in flight.
	internal.deliverUpdates([second]);
	rejects[2]!(new Error("obsolete"));
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(f.alarms).toHaveLength(2);
	executor.dispose();
});

it("refuses a superseded update before the parent input append", async () => {
	const f = updateFixture();
	let reject!: (error: Error) => void;
	f.deliver.mockImplementation(
		() =>
			new Promise((_resolve, fail) => {
				reject = fail;
			}),
	);
	const { executor, internal } = f.create();
	internal.deliverUpdates([f.update]);
	const options = f.deliver.mock.calls[0]![1];
	internal.deliverUpdates([]);
	const append = vi.fn(() => ({}) as never);
	expect(() => options.withAppend!(append)).toThrow("The plan update changed before delivery.");
	expect(append).not.toHaveBeenCalled();
	reject(new Error("superseded"));
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(f.alarms).toHaveLength(0);
	executor.dispose();
});

it("does not append an accepted update again after rejection, retry, or restart", async () => {
	const f = updateFixture();
	const append = vi.fn(() => ({}) as never);
	f.deliver.mockImplementation(async (delivery, options) => {
		options.withAppend!(append);
		f.delivered.add(delivery.deliveryId);
		throw new Error("acceptance response lost");
	});
	const first = f.create();
	first.internal.deliverUpdates([f.update]);
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(append).toHaveBeenCalledTimes(1);
	expect(f.alarms[0]).toBeDefined();
	f.alarms[0]!.fire();
	first.internal.deliverUpdates([f.update]);
	expect(f.deliver).toHaveBeenCalledTimes(1);
	first.executor.dispose();
	const reopened = f.create();
	reopened.internal.deliverUpdates([f.update]);
	expect(f.deliver).toHaveBeenCalledTimes(1);
	expect(append).toHaveBeenCalledTimes(1);
	reopened.executor.dispose();
});

it("uses the current delivery origin after navigation while retaining the served input", async () => {
	const f = updateFixture();
	f.deliver.mockRejectedValueOnce(new Error("temporary")).mockResolvedValue(undefined);
	const { executor, internal } = f.create();
	internal.deliverUpdates([f.update]);
	await new Promise<void>((resolve) => setImmediate(resolve));
	f.setLeaf("other-branch");
	f.alarms[0]!.fire();
	internal.deliverUpdates([f.update]);
	const [first, second] = f.deliver.mock.calls.map(([delivery]) => delivery);
	expect(first!.origin).toEqual({ sessionId: "parent", leafId: "owner" });
	expect(second!.origin).toEqual({ sessionId: "parent", leafId: "other-branch" });
	expect(first!.message.details).toMatchObject({ served: { sessionId: "parent", leafId: "owner" } });
	expect(second!.message.details).toMatchObject({ served: { sessionId: "parent", leafId: "owner" } });
	expect(second!.deliveryId).toBe(first!.deliveryId);
	await new Promise<void>((resolve) => setImmediate(resolve));
	executor.dispose();
});

it.each(["revised", "closed", "unchanged"] as const)(
	"checks the live plan at append before the queued drain (%s)",
	async (change) => {
		const dir = mkdtempSync(join(tmpdir(), "pi-plan-update-boundary-"));
		const home = ownerOrchestrationHome(dir);
		const store = new OrchestrationEventStore({ orchestrationHome: home, sessionId: "parent" });
		const runtime = new DurableTaskRuntime({ store });
		const { objectiveId } = runtime.createObjective({ title: "Plan", description: "Recover a hold" });
		const now = "2026-11-20T00:00:00.000Z";
		const heldNode: PlanNodeSpec = {
			id: "held",
			kind: "work",
			intent: "Investigate",
			inputs: [],
			after: [],
			writeScope: [],
			requirementIds: [],
			effort: "normal",
			since: 1,
		};
		const finalNode: PlanNodeSpec = {
			...heldNode,
			id: "final",
			intent: "Finish",
			after: ["held"],
		};
		const record: PlanRecord = {
			v: PLAN_RECORD_VERSION,
			planId: "pl-12345678",
			objectiveId,
			version: 1,
			title: "Plan",
			nodes: [heldNode, finalNode],
			final: "final",
			rootOwned: [],
			status: "active",
			unjudged: true,
			judgments: [],
			createdAt: now,
			revisedAt: now,
		};
		runtime.recordPlan(record);
		runtime.holdPlanNode({
			planId: record.planId,
			nodeId: "held",
			reason: "replan",
			detail: "revise",
			generation: 1,
		});
		let rejectDelivery!: (reason: Error) => void;
		const deliver = vi.fn<PlanExecutorDeps["deliverParentInput"]>(
			() =>
				new Promise((_resolve, reject) => {
					rejectDelivery = reject;
				}),
		);
		const deps = {
			runtime: () => runtime,
			subscribeStore: (listener: () => void) => store.subscribe(() => listener()),
			fleet: () => ({ subscribeCandidates: () => () => {} }),
			goal: () => undefined,
			engine: () => undefined,
			workerClaim: () => undefined,
			sessionId: () => "parent",
			orchestrationHome: () => home,
			rootEntries: () => [],
			captureOrigin: () => ({ sessionId: "parent", leafId: "owner" }),
			deliverParentInput: deliver,
			isDelivered: () => false,
			acknowledge: vi.fn(),
			planChanged: vi.fn(),
			observeNotice: vi.fn(),
		} as unknown as PlanExecutorDeps;
		const executor = new PlanExecutor(deps);
		try {
			executor.start();
			await Promise.resolve();
			expect(deliver).toHaveBeenCalledOnce();
			const options = deliver.mock.calls[0]![1];
			if (change === "closed") {
				runtime.closePlan({ planId: record.planId, status: "cancelled", reason: "owner cancelled" });
			} else {
				runtime.recordPlan({
					...record,
					version: 2,
					nodes:
						change === "revised"
							? [{ ...heldNode, since: 2, intent: "Revised investigation" }, finalNode]
							: [heldNode, { ...finalNode, since: 2, intent: "Revised finish" }],
					revisedAt: "2026-11-20T00:01:00.000Z",
				});
			}
			// The store listener queued a drain, but this append runs in the same turn before it.
			const append = vi.fn(() => ({}) as never);
			if (change === "unchanged") {
				expect(options.withAppend!(append)).toBeDefined();
				expect(append).toHaveBeenCalledOnce();
			} else {
				expect(() => options.withAppend!(append)).toThrow("The plan update changed before delivery.");
				expect(append).not.toHaveBeenCalled();
			}
			rejectDelivery(new Error("fixture closed"));
		} finally {
			executor.dispose();
			rmSync(dir, { recursive: true, force: true });
		}
	},
);
