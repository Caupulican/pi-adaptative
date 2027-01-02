/** Linked leadership preserves its durable goal across asynchronous placement, owner controls and restart. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { LeaderController } from "../src/core/delegation/leader-controller.ts";
import type { LeaderControllerDeps, LinkedLeaderPort } from "../src/core/delegation/leader-controller-ports.ts";
import { leadRequestFrom } from "../src/core/delegation/leader-delegation.ts";
import { RequestCostBounds } from "../src/core/delegation/request-cost-bounds.ts";
import { OrchestrationEventStore } from "../src/core/orchestration/event-store.ts";
import {
	type AttemptRuntimeState,
	DurableTaskRuntime,
	type TaskRuntimeProjection,
} from "../src/core/orchestration/task-runtime.ts";
import { linkedTurnLiabilities } from "../src/core/remote/leader-liabilities.ts";
import { ownerOrchestrationHome } from "../src/kernel/session/session-bundle-paths.ts";
import { waitForCondition } from "./fixtures/wait-for-condition.ts";

type PlacementInput = Parameters<LinkedLeaderPort["place"]>[0];
type PlacementResult = Awaited<ReturnType<LinkedLeaderPort["place"]>>;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture() {
	const directory = mkdtempSync(join(tmpdir(), "pi-linked-leader-controller-"));
	let now = Date.parse("2026-12-13T12:00:00.000Z");
	let machineId: string | undefined = "installation-one";
	const store = new OrchestrationEventStore({
		orchestrationHome: ownerOrchestrationHome(directory),
		sessionId: "hub-session",
		now: () => new Date(now).toISOString(),
	});
	const runtime = new DurableTaskRuntime({ store, now: () => now });
	const placements: { input: PlacementInput; resolve: (result: PlacementResult) => void }[] = [];
	const linked: LinkedLeaderPort = {
		machine: () => machineId,
		place: (input) => new Promise((resolve) => placements.push({ input, resolve })),
		stop: vi.fn<LinkedLeaderPort["stop"]>((_machine, attempts) => attempts.map((attempt) => attempt.attemptId)),
	};
	const costs = new RequestCostBounds({
		snapshot: () => runtime.getSnapshot(),
		linkedLiabilities: linkedTurnLiabilities,
		isSubscription: () => false,
		findModel: () => undefined,
		goalMailSpentUsd: () => 0,
	});
	const deps: LeaderControllerDeps = {
		reserveLinkedTurn: (input) => costs.reserveLinkedTurn(input),
		refreshLinkedTurnBudgets: () => costs.refreshLinkedTurnBudgets(),
		linked,
		runtime: () => runtime,
		snapshot: () => runtime.getSnapshot(),
		subscribe: (listener) => store.subscribe(() => queueMicrotask(listener)),
		bots: () => [
			{ agentId: "reader", displayName: "Reader", leader: true, canWrite: true, retired: false, remote: true },
		],
		createGoalLeader: () => {
			throw new Error("A named linked leader needs no new bot.");
		},
		directBotOf: () => undefined,
		runtimesOf: () => [],
		workers: () => [],
		send: vi.fn(async () => undefined),
		stop: vi.fn(),
		retire: vi.fn(() => ({ retired: true, detail: "Retired" })),
		acknowledge: vi.fn(),
		deliver: vi.fn(async () => undefined),
		origin: () => ({ sessionId: "hub-session", leafId: "owner-request" }),
		hasDelivered: () => false,
		hasAcceptedParentNotice: () => false,
		maxDepth: () => 2,
		prepareLeaderRuntime: vi.fn(() => true),
		openSubtree: vi.fn(),
		closeSubtree: vi.fn(),
		subscriptionExhausted: () => false,
		isMeteredAttempt: () => true,
		hasPendingDelegatedMessage: () => false,
		botAnswersInSession: () => false,
		botHoldsMail: () => false,
		mail: {
			subscribe: () => () => undefined,
			goalMails: () => [],
			openMail: () => undefined,
			getMail: () => undefined,
			goalSpentUsd: () => 0,
			awaited: vi.fn(),
			ended: vi.fn(),
			retainGoals: vi.fn(),
		},
		reconcileDelegatedMessages: vi.fn(),
		now: () => now,
		timers: { now: () => now, setTimeout: vi.fn(() => ({})), clearTimeout: vi.fn() },
	};
	let controller = new LeaderController(deps);
	controller.start();
	cleanups.push(async () => {
		controller.dispose();
		for (const placement of placements) placement.resolve("stale");
		await new Promise<void>((resolve) => setImmediate(resolve));
		rmSync(directory, { recursive: true, force: true });
	});
	return {
		get controller() {
			return controller;
		},
		deps,
		runtime,
		placements,
		setMachine: (value: string | undefined) => {
			machineId = value;
		},
		advance: (milliseconds: number) => {
			now += milliseconds;
		},
		async prepared(count = 1) {
			await waitForCondition(
				`linked leader placement ${count} after durable reconciliation`,
				() => placements.length === count,
			);
			expect(placements).toHaveLength(count);
			return placements[count - 1]!;
		},
		restart() {
			controller.dispose();
			controller = new LeaderController(deps);
			controller.start();
		},
	};
}

function request(extra: Partial<Parameters<typeof leadRequestFrom>[0]> = {}) {
	return leadRequestFrom({ agentId: "reader", goal: "Explain the retry policy", files: ["src/retry.ts"], ...extra });
}

it("refuses an unsupported linked leader before writing a delegation", () => {
	const f = fixture();
	f.setMachine(undefined);
	expect(() => f.controller.delegate(request(), "unsupported")).toThrow();
	expect(f.controller.snapshot()).toEqual([]);
	expect(f.placements).toEqual([]);
});

it("pins the installation, narrows writes and nesting, and dispatches through the linked port", async () => {
	const f = fixture();
	const result = f.controller.delegate(request({ budgetUsd: 0.25, minutes: 2 }), "pinned");
	const prepared = await f.prepared();
	expect(result.envelope).toMatchObject({ leaderMayWrite: false, writePaths: [], remainingDepth: 0 });
	expect(result.envelope.capabilities).not.toContain("write");
	expect(result.envelope.capabilities).not.toContain("delegate");
	expect(result.envelope.chain.at(-1)).toMatchObject({ machineId: "installation-one", leader: "reader" });
	expect(prepared.input).toMatchObject({
		alias: "reader",
		machineId: "installation-one",
		role: "leader",
		budgetUsd: 0.25,
		deadlineAt: "2026-12-13T12:02:00.000Z",
		origin: { sessionId: "hub-session", leafId: "owner-request" },
	});
	expect(prepared.input.isCurrent()).toBe(true);
	expect(f.deps.send).not.toHaveBeenCalled();
	expect(f.deps.prepareLeaderRuntime).not.toHaveBeenCalled();
	expect(f.deps.openSubtree).not.toHaveBeenCalled();
});

it.each(["pause", "cancel"] as const)("fences a preparing linked turn when the owner chooses %s", async (control) => {
	const f = fixture();
	f.controller.delegate(request(), control);
	const prepared = await f.prepared();
	if (control === "pause") f.controller.pause("reader");
	else await f.controller.cancel("reader");
	expect(prepared.input.isCurrent()).toBe(false);
	expect(f.controller.snapshot()[0]).toMatchObject({ state: control === "pause" ? "paused" : "closed" });
	// The pending preparation is fenced before it has a durable attempt to cancel.
	expect(f.deps.linked!.stop).not.toHaveBeenCalled();
	expect(f.deps.stop).not.toHaveBeenCalled();
	prepared.resolve("stale");
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(f.placements).toHaveLength(1);
});

it("supersedes a preparation with one keyed update and keeps a duplicate update idempotent", async () => {
	const f = fixture();
	f.controller.delegate(request(), "update-goal");
	const original = await f.prepared();
	await f.controller.update("reader", "Include the backoff interval", undefined, "owner-answer");
	expect(original.input.isCurrent()).toBe(false);
	original.resolve("stale");
	const updated = await f.prepared(2);
	expect(updated.input.objectiveId).toBe(original.input.objectiveId);
	expect(updated.input.idempotencyKey).not.toBe(original.input.idempotencyKey);
	expect(updated.input.instructions).toContain("Include the backoff interval");
	await f.controller.update("reader", "Include the backoff interval", undefined, "owner-answer");
	await expect(f.controller.update("reader", "Different answer", undefined, "owner-answer")).rejects.toThrow(
		"different words",
	);
	expect(f.controller.currentFor("reader")?.updates).toEqual(["Include the backoff interval"]);
	expect(updated.input.isCurrent()).toBe(true);
	expect(f.placements).toHaveLength(2);
	expect(f.deps.send).not.toHaveBeenCalled();
});

it("rejects an unsendable brief or update before persisting any clipped owner words", async () => {
	const f = fixture();
	expect(() => f.controller.delegate(request({ goal: "中".repeat(4000), context: "中".repeat(4000) }))).toThrow(
		"little room",
	);
	expect(f.controller.snapshot()).toEqual([]);
	f.controller.delegate(request({ goal: "中".repeat(4000) }), "bounded-update");
	const original = await f.prepared();
	await expect(f.controller.update("reader", "x".repeat(2001))).rejects.toThrow("2000");
	await expect(f.controller.update("reader", "中".repeat(1200))).rejects.toThrow("little room");
	expect(f.controller.currentFor("reader")?.updates).toEqual([]);
	expect(original.input.isCurrent()).toBe(true);
});

it("resumes with a fresh placement identity and recovers that same identity after a restart", async () => {
	const f = fixture();
	f.controller.delegate(request(), "resume-goal");
	const original = await f.prepared();
	f.controller.pause("reader");
	await f.controller.resume("reader", "resume-command");
	await f.controller.resume("reader", "resume-command");
	expect(original.input.isCurrent()).toBe(false);
	original.resolve("stale");
	const resumed = await f.prepared(2);
	expect(resumed.input.idempotencyKey).not.toBe(original.input.idempotencyKey);
	expect(resumed.input.isCurrent()).toBe(true);
	f.restart();
	expect(resumed.input.isCurrent()).toBe(false);
	resumed.resolve("stale");
	const recovered = await f.prepared(3);
	expect(recovered.input.idempotencyKey).toBe(resumed.input.idempotencyKey);
	expect(recovered.input.objectiveId).toBe(original.input.objectiveId);
	expect(recovered.input.isCurrent()).toBe(true);
	expect(f.deps.send).not.toHaveBeenCalled();
});

it("closes an expired goal before a held preparation can publish work", async () => {
	const f = fixture();
	f.controller.delegate(request({ minutes: 1 }), "deadline-goal");
	const prepared = await f.prepared();
	f.advance(60_001);
	expect(prepared.input.isCurrent()).toBe(false);
	f.controller.recheckMail();
	prepared.resolve("stale");
	await waitForCondition("durable leader deadline closure", () => {
		const record = f.controller.snapshot()[0];
		return record?.state === "closed" && record.closeReason === "deadline";
	});
	expect(f.controller.snapshot()[0]).toMatchObject({ state: "closed", closeReason: "deadline" });
	expect(f.placements).toHaveLength(1);
	expect(f.deps.linked!.stop).not.toHaveBeenCalled();
});

async function pausedFixture(minutes?: number) {
	const f = fixture();
	f.controller.delegate(request(minutes === undefined ? {} : { minutes }), "quiet-paused-goal");
	const pending = await f.prepared();
	f.controller.pause("reader");
	pending.resolve("stale");
	await new Promise<void>((resolve) => setImmediate(resolve));
	const objectiveId = f.controller.currentFor("reader")!.objectiveId;
	let turns: AttemptRuntimeState[] = [];
	f.deps.snapshot = (): TaskRuntimeProjection => {
		const snapshot = f.runtime.getSnapshot();
		return {
			...snapshot,
			tasks: {
				...snapshot.tasks,
				...Object.fromEntries(turns.map((turn) => [turn.taskId, { task: { objectiveId } }])),
			},
			attempts: Object.fromEntries(turns.map((turn) => [turn.attemptId, turn])),
		} as TaskRuntimeProjection;
	};
	const turn = (id: string): AttemptRuntimeState => ({
		attemptId: id,
		taskId: id,
		status: "running",
		createdAt: "2026-12-13T12:00:00.000Z",
		updatedAt: "2026-12-13T12:00:00.000Z",
		checkpointIds: [],
		dispatch: {
			taskId: id,
			instructions: "Read",
			resourcePointerIds: [],
			executionKind: "managed-process",
			provider: "link",
			profileId: "remote-leader",
			logicalLaneId: `remote-${id}`,
			authorizationId: "remote-job:installation-one",
			placement: { idempotencyKey: id },
			turnOrigin: { v: 1, k: "worker-result", thirdParty: true },
		},
	});
	const stop = vi.mocked(f.deps.linked!.stop);
	stop.mockClear();
	return Object.assign(f, {
		stop,
		setTurns: (...ids: string[]) => {
			turns = ids.map(turn);
		},
		async reconcile() {
			f.controller.recheckMail();
			await new Promise<void>((resolve) => setImmediate(resolve));
		},
	});
}

it.each([
	["deadline", "deadline"],
	["leader_unavailable", "revoked"],
] as const)("retains the %s stop reason for late attempts after closure", async (closeReason, cause) => {
	const f = await pausedFixture(1);
	if (closeReason === "deadline") f.advance(60_001);
	else f.setMachine(undefined);
	await f.controller.resume("reader", "continue");
	await f.reconcile();
	expect(f.controller.snapshot()[0]).toMatchObject({ state: "closed", closeReason });
	f.setTurns("late");
	await f.reconcile();
	expect(f.stop).toHaveBeenCalledExactlyOnceWith(
		"installation-one",
		[expect.objectContaining({ attemptId: "late" })],
		cause,
	);
});

it("records an externally cancelled objective and releases its held messages once", async () => {
	const f = await pausedFixture();
	const id = f.controller.currentFor("reader")!.objectiveId;
	vi.mocked(f.deps.reconcileDelegatedMessages).mockClear();
	f.runtime.cancelObjective(id);
	await f.reconcile();
	await f.reconcile();
	expect(f.controller.snapshot()[0]).toMatchObject({ state: "closed", closeReason: "cancelled" });
	expect(f.deps.reconcileDelegatedMessages).toHaveBeenCalledExactlyOnceWith(id);
	expect(f.deps.deliver).toHaveBeenCalledTimes(1);
});

it("remembers confirmed paused stops while discovering late placements and recovering after restart", async () => {
	const f = await pausedFixture();
	f.setTurns("first");
	await f.reconcile();
	await f.reconcile();
	expect(f.stop).toHaveBeenCalledTimes(1);
	f.setTurns("first", "late");
	await f.reconcile();
	expect(f.stop.mock.calls.at(-1)?.[1].map((attempt) => attempt.attemptId)).toEqual(["late"]);
	await f.reconcile();
	expect(f.stop).toHaveBeenCalledTimes(2);
	f.restart();
	await f.reconcile();
	expect(f.stop.mock.calls.at(-1)?.[1].map((attempt) => attempt.attemptId)).toEqual(["first", "late"]);
	expect(f.stop).toHaveBeenCalledTimes(3);
});

it.each(["unconfirmed", "thrown"] as const)(
	"retries a paused %s cancellation before remembering it",
	async (failure) => {
		const f = await pausedFixture();
		f.setTurns("pending");
		f.stop.mockImplementationOnce(() => {
			if (failure === "thrown") throw new Error("Cancel record is locked");
			return [];
		});
		await f.reconcile();
		expect(f.stop).toHaveBeenCalledTimes(1);
		f.advance(60_001);
		await f.reconcile();
		expect(f.stop).toHaveBeenCalledTimes(2);
		await f.reconcile();
		expect(f.stop).toHaveBeenCalledTimes(2);
	},
);

it("reissues a paused stop after the goal resumes into a new generation", async () => {
	const f = await pausedFixture();
	f.setTurns("existing");
	await f.reconcile();
	expect(f.stop).toHaveBeenCalledTimes(1);
	await f.controller.resume("reader", "another-run");
	f.controller.pause("reader");
	// The direct pause confirms the new generation's cancellation before reconciliation.
	f.stop.mockClear();
	await f.reconcile();
	expect(f.stop).not.toHaveBeenCalled();
	await f.reconcile();
	expect(f.stop).not.toHaveBeenCalled();
});

it.each(["unconfirmed", "thrown"] as const)(
	"keeps retrying a closed goal's %s stop after delivering its outcome",
	async (failure) => {
		const f = await pausedFixture();
		f.setTurns("pending");
		f.stop.mockImplementation(() => {
			if (failure === "thrown") throw new Error("Cancel record is locked");
			return [];
		});
		await f.controller.cancel("reader");
		await f.reconcile();
		expect(f.controller.snapshot()[0]).toMatchObject({ state: "closed", closeReason: "cancelled" });
		expect(f.deps.deliver).toHaveBeenCalledTimes(1);
		const beforeRetry = f.stop.mock.calls.length;
		f.stop.mockImplementation((_machine, attempts) => attempts.map((attempt) => attempt.attemptId));
		f.advance(60_001);
		await f.reconcile();
		expect(f.stop).toHaveBeenCalledTimes(beforeRetry + 1);
		expect(f.deps.deliver).toHaveBeenCalledTimes(1);
		await f.reconcile();
		expect(f.stop).toHaveBeenCalledTimes(beforeRetry + 1);
	},
);

it("adopts closed-goal stops after restart and confirms newly visible attempts once", async () => {
	const f = await pausedFixture();
	f.setTurns("first");
	await f.controller.cancel("reader");
	await f.reconcile();
	expect(f.stop).toHaveBeenCalledTimes(1);
	expect(f.deps.deliver).toHaveBeenCalledTimes(1);
	f.setTurns("first", "late");
	await f.reconcile();
	expect(f.stop.mock.calls.at(-1)?.[1].map((attempt) => attempt.attemptId)).toEqual(["late"]);
	await f.reconcile();
	expect(f.stop).toHaveBeenCalledTimes(2);
	f.restart();
	await f.reconcile();
	expect(f.stop.mock.calls.at(-1)?.[1].map((attempt) => attempt.attemptId)).toEqual(["first", "late"]);
	expect(f.stop).toHaveBeenCalledTimes(3);
});
