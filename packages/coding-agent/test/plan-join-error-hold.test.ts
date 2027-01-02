import "./setup-tool-catalog.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { OrchestrationEventStore } from "../src/core/orchestration/event-store.ts";
import { DurableTaskRuntime } from "../src/core/orchestration/task-runtime.ts";
import { storedOutcomeFromValue } from "../src/core/orchestration/worker-outcome-codec.ts";
import { decideCodeJoin, settleVote } from "../src/core/plan/joins.ts";
import { PlanExecutor, type PlanExecutorDeps } from "../src/core/plan/plan-executor.ts";
import {
	PLAN_RECORD_VERSION,
	type PlanNodeSpec,
	type PlanRecord,
	planTopologicalOrder,
} from "../src/core/plan/plan-graph.ts";
import { MergeLandings } from "../src/core/plan/plan-merge.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";

const at = "2026-11-20T00:00:00.000Z";
const eventTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

it.each(["vote", "merge"] as const)(
	"holds a failed async %s settlement until a new explicit node version",
	async (kind) => {
		await checkErrorHold(kind, false);
	},
);

it.each(["vote", "merge"] as const)("does not redrain %s when writing its failure hold also throws", async (kind) => {
	await checkErrorHold(kind, true);
});

it.each(["vote", "merge"] as const)(
	"retries only the failed %s hold and records it after the cooldown",
	async (kind) => {
		await checkErrorHold(kind, true, "retry");
	},
);

it.each(["vote", "merge"] as const)("cancels the failed %s hold retry on disposal", async (kind) => {
	await checkErrorHold(kind, true, "dispose");
});

async function checkErrorHold(kind: "vote" | "merge", holdFails: boolean, mode?: "retry" | "dispose"): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "pi-plan-join-hold-"));
	const home = ownerOrchestrationHome(dir);
	const store = new OrchestrationEventStore({ orchestrationHome: home, sessionId: "parent" });
	const runtime = new DurableTaskRuntime({ store });
	const { objectiveId } = runtime.createObjective({
		title: "Combine two reports",
		description: "Keep the requested result bounded",
	});
	const planId = "pl-12345678";
	const memberIds = ["first", "second"];
	const memberNodes: PlanNodeSpec[] = memberIds.map((id) => ({
		id,
		kind: "work",
		intent: `Report ${id}`,
		inputs: [],
		after: [],
		writeScope: [],
		requirementIds: [],
		effort: "normal",
		since: 1,
	}));
	const joinNode: PlanNodeSpec = {
		id: "combine",
		kind,
		intent: "Combine the reports",
		inputs: memberIds,
		after: [],
		writeScope: [],
		requirementIds: [],
		effort: "normal",
		since: 1,
		join: { members: memberIds, ...(kind === "vote" ? { criteria: ["Report is complete"] } : {}) },
	};
	const record: PlanRecord = {
		v: PLAN_RECORD_VERSION,
		planId,
		objectiveId,
		version: 1,
		title: "Two reports",
		nodes: [...memberNodes, joinNode],
		final: "combine",
		rootOwned: [],
		status: "active",
		unjudged: true,
		judgments: [],
		createdAt: at,
		revisedAt: at,
	};
	runtime.recordPlan(record);
	for (const nodeId of memberIds) {
		const taskId = `task-${nodeId}`;
		runtime.prepareTaskAttempt(
			{ taskId, objectiveId, title: nodeId, description: `Report ${nodeId}`, role: "explorer" },
			{ taskId, profileId: "reader", instructions: `Report ${nodeId}`, resourcePointerIds: [] },
		);
		runtime.releasePlanNode({
			planId,
			nodeId,
			version: 1,
			taskId,
			placement: { kind: "local_worker" },
			exit: "here",
		});
		const outcome = runtime.recordTaskOutcome(taskId, ({ generation, outcomeId }) => ({
			v: 1,
			outcomeId,
			generation,
			nodeId,
			taskId,
			objectiveId,
			scope: "lane",
			status: "succeeded",
			blocker: "none",
			attribution: "none",
			sourceCodes: [],
			coverage: { required: [], covered: [], uncovered: [] },
			assurance: "host_verified",
			artifacts: [],
			changedFiles: [],
			cost: { usd: 0, metered: false, inputTokens: 0, outputTokens: 0 },
			durationMs: 0,
			attempts: [],
			nextAction: { kind: "accept" },
			ladder: { rung: 0, exit: "accept" },
			recordedAt: at,
		}))!;
		runtime.settlePlanNode({ planId, nodeId, outcomeId: outcome.outcomeId, generation: outcome.generation });
	}
	if (kind === "vote") {
		const snapshot = runtime.getSnapshot();
		const plan = snapshot.plans[planId]!;
		const identity = { outcomeId: "outcome-vote", generation: 1, recordedAt: at, artifact: "vote.json" };
		const decision = decideCodeJoin(snapshot, plan, record, joinNode, identity);
		if (decision.kind !== "rubric") throw new Error("Expected the two eligible candidates to require judgment");
		const winner = settleVote(decision.candidates, plan, record, joinNode, identity, {
			kind: "winner",
			memberId: "second",
		});
		expect(winner).toMatchObject({ winner: "second", members: [{ nodeId: "second" }] });
		const result = settleVote(decision.candidates, plan, record, joinNode, identity, {
			kind: "read_all",
			gaps: ["The vote received no rubric judgment."],
		});
		expect(result.outcome).toMatchObject({
			status: "partial",
			blocker: "needs_root_answer",
			attribution: "task",
			assurance: "unverified",
			nextAction: { kind: "ask_root" },
		});
		expect(result.members.map((member) => member.nodeId)).toEqual(memberIds);
		expect(storedOutcomeFromValue(result.outcome, "inconclusive vote")).toEqual(result.outcome);
	}
	const unrelated: PlanRecord = { ...record, planId: "pl-abcdef01", nodes: [memberNodes[0]!], final: "first" };
	runtime.recordPlan(unrelated);
	runtime.holdPlanNode({
		planId: unrelated.planId,
		nodeId: "first",
		reason: "replan",
		detail: "Unrelated held work",
		generation: 1,
	});
	let candidateChange: (() => void) | undefined;
	const alarms = new Map<number, () => void>();
	let alarmId = 0;
	const timers = {
		now: () => 0,
		setTimeout: vi.fn((callback: () => void) => {
			const id = ++alarmId;
			alarms.set(id, callback);
			return id;
		}),
		clearTimeout: vi.fn((id: unknown) => {
			alarms.delete(id as number);
		}),
	};
	const unexpectedRelease = vi.fn((): never => {
		throw new Error("No new worker belongs to a failed join");
	});
	const fleet: ReturnType<PlanExecutorDeps["fleet"]> = {
		prepare: unexpectedRelease,
		admit: unexpectedRelease,
		cancel: vi.fn(),
		releasePrepared: vi.fn(),
		room: () => ({
			runnableNow: 1,
			readyWindowFree: 1,
			queued: 0,
			throughputPerMin: 1,
			etaMs: () => 0,
			perAccount: [],
			revision: 1,
		}),
		subscribeRoom: () => () => {},
		placementCandidates: () => [],
		boundMachine: () => undefined,
		hasRemoteBackend: () => false,
		subscribeCandidates: (listener) => {
			candidateChange = listener;
			return () => {
				candidateChange = undefined;
			};
		},
	};
	const deps: PlanExecutorDeps = {
		runtime: () => runtime,
		subscribeStore: (listener) => store.subscribe(() => listener()),
		fleet: () => fleet,
		workerWrites: unexpectedRelease,
		engine: () => undefined,
		goal: () => undefined,
		sessionId: () => "parent",
		orchestrationHome: () => home,
		rootEntries: () => [],
		captureOrigin: () => ({ sessionId: "parent", leafId: "owner" }),
		workerClaim: () => undefined,
		deliverParentInput: async () => undefined,
		isDelivered: () => true,
		acknowledge: vi.fn(),
		retireWorker: vi.fn(),
		planChanged: vi.fn(),
		observeNotice: vi.fn(),
		timers: () => timers,
	};
	const executor = new PlanExecutor(deps);
	let joins = 0;
	let intendedVersion = 1;
	let nextAttempt!: () => void;
	const attempted = () =>
		new Promise<void>((resolve) => {
			nextAttempt = resolve;
		});
	const settle = vi.spyOn(runtime, "settlePlanJoin").mockImplementation(() => {
		joins++;
		if (joins > intendedVersion) executor.dispose();
		nextAttempt();
		throw new Error("scripted join commit failure");
	});
	const originalHold = runtime.holdPlanNode.bind(runtime);
	let holdAttempts = 0;
	const hold = holdFails
		? vi.spyOn(runtime, "holdPlanNode").mockImplementation((input) => {
				holdAttempts++;
				if (mode !== "retry" || holdAttempts === 1) throw new Error("scripted hold commit failure");
				return originalHold(input);
			})
		: undefined;
	const landing =
		kind === "merge"
			? vi.spyOn(MergeLandings.prototype, "start").mockResolvedValue({ kind: "landed", files: [] })
			: undefined;
	try {
		let pending = attempted();
		executor.start();
		await pending;
		await eventTurn();
		expect(joins).toBe(1);
		const held = () => runtime.getSnapshot().plans[planId]?.nodes.combine?.held;
		if (holdFails) expect(held()).toBeUndefined();
		else
			expect(held()).toMatchObject({
				reason: "replan",
				detail: expect.stringContaining("scripted join commit failure"),
			});
		if (mode) {
			expect(hold).toHaveBeenCalledTimes(1);
			expect(timers.setTimeout).toHaveBeenCalledWith(expect.any(Function), 1_000);
			expect(alarms.size).toBe(1);
			const [id, callback] = [...alarms.entries()][0]!;
			if (mode === "dispose") {
				executor.dispose();
				expect(timers.clearTimeout).toHaveBeenCalledWith(id);
				expect(alarms.size).toBe(0);
				callback();
				await eventTurn();
				expect(hold).toHaveBeenCalledTimes(1);
				expect(joins).toBe(1);
				return;
			}
			alarms.delete(id);
			callback();
			await eventTurn();
			expect(hold).toHaveBeenCalledTimes(2);
			expect(held()).toMatchObject({
				reason: "replan",
				detail: expect.stringContaining("scripted join commit failure"),
			});
			expect(joins).toBe(1);
			expect(alarms.size).toBe(0);
			if (landing) expect(landing).toHaveBeenCalledTimes(1);
			callback();
			await eventTurn();
			expect(hold).toHaveBeenCalledTimes(2);
			expect(joins).toBe(1);
		}
		for (let event = 0; event < 3; event++) {
			runtime.recordPlan({ ...unrelated, version: event + 2 });
			candidateChange?.();
			executor.reconsider();
			await eventTurn();
		}
		expect(joins).toBe(1);
		if (!holdFails) {
			const reopened = new DurableTaskRuntime({
				store: new OrchestrationEventStore({ orchestrationHome: home, sessionId: "parent" }),
			});
			expect(reopened.getSnapshot().plans[planId]?.nodes.combine?.held).toEqual(held());
		}
		const oldAlarm = holdFails && !mode ? [...alarms.keys()][0] : undefined;
		if (holdFails && !mode) expect(oldAlarm).toBeDefined();
		intendedVersion = 2;
		pending = attempted();
		runtime.recordPlan({
			...record,
			version: 2,
			nodes: [...memberNodes, { ...joinNode, since: 2 }],
			revisedAt: "2026-11-20T00:01:00.000Z",
		});
		await pending;
		await eventTurn();
		expect(joins).toBe(2);
		if (oldAlarm !== undefined) {
			expect(timers.clearTimeout).toHaveBeenCalledWith(oldAlarm);
			expect(alarms.has(oldAlarm)).toBe(false);
		}
		expect(unexpectedRelease).not.toHaveBeenCalled();
	} finally {
		executor.dispose();
		settle.mockRestore();
		hold?.mockRestore();
		landing?.mockRestore();
		rmSync(dir, { recursive: true, force: true });
	}
}

it("orders repeated edges once and keeps self dependencies blocked", () => {
	const nodes = [
		{ id: "a", inputs: [], after: [] },
		{ id: "b", inputs: ["a"], after: ["a", "external"] },
		{ id: "c", inputs: [], after: [] },
		{ id: "d", inputs: ["b"], after: ["c"] },
	];
	expect(planTopologicalOrder(nodes)).toEqual({
		acyclic: true,
		order: ["a", "c", "b", "d"],
		levels: new Map([
			["a", 0],
			["c", 0],
			["b", 1],
			["d", 2],
		]),
	});
	expect(planTopologicalOrder([...nodes, { id: "e", inputs: ["e"], after: ["e"] }])).toEqual({
		acyclic: false,
		cycle: ["e"],
	});
});
