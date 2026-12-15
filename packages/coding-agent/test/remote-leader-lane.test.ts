import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usageReceiptOf } from "../src/core/cost/usage-receipt.ts";
import { sumMeteredSpendUsd } from "../src/core/delegation/delegation-spend.ts";
import { ManagedLaneController } from "../src/core/delegation/managed-lane-controller.ts";
import { WorkerLifecycle } from "../src/core/delegation/worker-lifecycle.ts";
import type { ManagedLaneEvent, ManagedLaneHostFacts } from "../src/core/extensions/managed-lane-records.ts";
import { createGoalState, type GoalState } from "../src/core/goals/goal-state.ts";
import { recordedAttemptCostUsd } from "../src/core/orchestration/attempt-usage.ts";
import { remoteJobAuthorization } from "../src/core/orchestration/linked-placement.ts";
import { placedJobTurnOrigin } from "../src/core/remote/job-protocol.ts";
import { linkedTurnLiabilities } from "../src/core/remote/leader-liabilities.ts";
import { ownerOrchestrationHome, ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

const OBJECTIVE = "delegation-remote-lane";
let root: string;
let lifecycle: WorkerLifecycle;
let controller: ManagedLaneController;
let foreground: ReturnType<typeof vi.fn<() => GoalState | undefined>>;
let manager: SessionManager;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-remote-leader-lane-"));
	manager = SessionManager.inMemory(ownerSessionStorageRoots(root), root);
	lifecycle = new WorkerLifecycle({
		orchestrationHome: ownerOrchestrationHome(root),
		sessionId: manager.getSessionId(),
	});
	foreground = vi.fn(() =>
		createGoalState({ goalId: "foreground", userGoal: "Inspect the remote work", now: "2026-01-01T00:00:00.000Z" }),
	);
	controller = new ManagedLaneController(
		{
			isDisposed: () => false,
			getAgentDir: () => root,
			getCwd: () => root,
			getSessionManager: () => manager,
			getGoalStateSnapshot: foreground,
			getCapabilityEnvelope: () => ({ id: "remote-leader-fixture", capabilities: [] }),
			saveWorkerClaimSnapshot: vi.fn(),
		},
		lifecycle,
		vi.fn(),
	);
	lifecycle.ledger.runtime.createObjective({
		objectiveId: OBJECTIVE,
		title: "Remote goal",
		description: "Read-only goal",
	});
});

afterEach(() => {
	controller.release();
	rmSync(root, { recursive: true, force: true });
});

function dispatch(profileId = "remote-leader"): Extract<ManagedLaneEvent, { phase: "dispatch" }> {
	return {
		laneId: "remote-turn",
		phase: "dispatch",
		dispatch: {
			sequence: 1,
			instructions: "Find the cause and report the next action.",
			profileId,
			provider: "link",
			authorizationId: remoteJobAuthorization("linked-machine"),
			authorizationKind: "profile-derived",
			allowedTools: ["read"],
			writePaths: [],
			leaseTtlMs: 60_000,
		},
	};
}

function host(): ManagedLaneHostFacts {
	return {
		linkedJob: true,
		delegationObjectiveId: OBJECTIVE,
		placement: { idempotencyKey: "remote-leader-turn-1" },
		turnOrigin: placedJobTurnOrigin("linked-machine", "remote-turn"),
	};
}

it("files leader work under its existing delegation without consulting the foreground goal or binding a native agent", () => {
	const event = dispatch();
	controller.record(event, host());
	const attempt = lifecycle.getManagedAttempt(event.laneId)!;
	const snapshot = lifecycle.getTaskRuntimeSnapshot();
	expect(snapshot.tasks[attempt.taskId]!.task.objectiveId).toBe(OBJECTIVE);
	expect(attempt.agentId).toBeUndefined();
	expect(attempt.dispatch.turnOrigin?.thirdParty).toBe(true);
	expect(foreground).not.toHaveBeenCalled();
	const ordinal = snapshot.lastOrdinal;
	expect(controller.record(event, host())).toBeUndefined();
	expect(lifecycle.getTaskRuntimeSnapshot().lastOrdinal).toBe(ordinal);
	const otherObjective = "delegation-other";
	lifecycle.ledger.runtime.createObjective({ objectiveId: otherObjective, title: "Other", description: "Other goal" });
	expect(() => controller.record(event, { ...host(), delegationObjectiveId: otherObjective })).toThrow(
		"another delegation",
	);
});

it.each(["missing", "paused", "ordinary"])("refuses a %s objective before creating a managed task", (kind) => {
	let objective = "delegation-missing";
	if (kind === "paused") {
		objective = OBJECTIVE;
		lifecycle.ledger.runtime.pauseObjective(objective);
	} else if (kind === "ordinary") {
		objective = "session-ordinary";
		lifecycle.ledger.runtime.createObjective({
			objectiveId: objective,
			title: "Other",
			description: "Unrelated work",
		});
	}
	const ordinal = lifecycle.getTaskRuntimeSnapshot().lastOrdinal;
	expect(() => controller.record(dispatch(), { ...host(), delegationObjectiveId: objective })).toThrow(
		"existing active delegation",
	);
	expect(lifecycle.getTaskRuntimeSnapshot().lastOrdinal).toBe(ordinal);
	expect(lifecycle.getManagedAttempt("remote-turn")).toBeUndefined();
});

it("requires the trusted placer facts and refuses writable leader grants", () => {
	expect(() => controller.record(dispatch(), {})).toThrow("host-owned delegation");
	expect(() => controller.record(dispatch(), { ...host(), turnOrigin: undefined })).toThrow("third-party origin");
	expect(() => controller.record(dispatch(), { ...host(), placement: undefined })).toThrow("third-party origin");
	const write = dispatch();
	write.dispatch.allowedTools = ["edit"];
	expect(() => controller.record(write, host())).toThrow("read-only execution grant");
});

it("refuses an extension's forged remote-job dispatch before creating an invoice owner", () => {
	const ordinal = lifecycle.getTaskRuntimeSnapshot().lastOrdinal;
	expect(() => controller.record(dispatch("remote-job"), {})).toThrow("host-owned linked-job placer");
	expect(lifecycle.getTaskRuntimeSnapshot().lastOrdinal).toBe(ordinal);
});

it("persists only an accepted successful leader action, charges its receipt and ignores an exact terminal replay", () => {
	controller.record(dispatch(), host());
	const terminal = {
		phase: "terminal",
		laneId: "remote-turn",
		dispatchSequence: 1,
		status: "succeeded",
		summary: "Need clarification.",
	} as const;
	const action = { action: "ask_root", question: "Which requirement takes priority?" } as const;
	controller.record(terminal, { leaderAction: action, receipt: { costUsd: 0.01 } });
	const attempt = lifecycle.getManagedAttempt("remote-turn")!;
	expect(attempt.result?.leaderAction).toEqual(action);
	expect(attempt.result?.usage.costUsd).toBe(0.01);
	const ordinal = lifecycle.getTaskRuntimeSnapshot().lastOrdinal;
	expect(controller.record(terminal, { leaderAction: action, receipt: { costUsd: 0.01 } })).toBeUndefined();
	expect(lifecycle.getTaskRuntimeSnapshot().lastOrdinal).toBe(ordinal);
	expect(controller.record(terminal, { leaderAction: { action: "delegate", tasks: ["Read more"] } })).toBeUndefined();
	expect(lifecycle.getTaskRuntimeSnapshot().lastOrdinal).toBe(ordinal);
	expect(lifecycle.getManagedAttempt("remote-turn")!.result?.leaderAction).toEqual(action);
});

it("charges a cancelled linked turn's late receipt to its original objective and preserves it after reopening", () => {
	controller.record(dispatch(), host());
	controller.record({ phase: "terminal", laneId: "remote-turn", dispatchSequence: 1, status: "canceled" }, {});
	const ended = lifecycle.getManagedAttempt("remote-turn")!;
	const charge = {
		laneId: "remote-turn",
		attemptId: ended.attemptId,
		placement: host().placement,
		receipt: { costUsd: 0.04, totalTokens: 73 },
	};
	expect(controller.chargeLateReceipt(charge)).toBe("charged");
	const charged = lifecycle.getManagedAttempt("remote-turn")!;
	expect(charged.status).toBe("cancelled");
	expect(charged.result?.leaderAction).toBeUndefined();
	expect(recordedAttemptCostUsd(charged)).toBe(0.04);
	expect(charged.usageAccounting?.total.totalTokens).toBe(73);
	expect(Object.keys(charged.usageReceipts ?? {})).toEqual([]);
	expect(lifecycle.getTaskRuntimeSnapshot().tasks[charged.taskId]?.task.objectiveId).toBe(OBJECTIVE);
	const ordinal = lifecycle.getTaskRuntimeSnapshot().lastOrdinal;
	expect(controller.chargeLateReceipt(charge)).toBe("charged");
	expect(lifecycle.getTaskRuntimeSnapshot().lastOrdinal).toBe(ordinal);
	controller.release();
	lifecycle = new WorkerLifecycle({
		orchestrationHome: ownerOrchestrationHome(root),
		sessionId: manager.getSessionId(),
	});
	controller = new ManagedLaneController(
		{
			isDisposed: () => false,
			getAgentDir: () => root,
			getCwd: () => root,
			getSessionManager: () => manager,
			getGoalStateSnapshot: () => undefined,
			getCapabilityEnvelope: () => ({ id: "reopened", capabilities: [] }),
			saveWorkerClaimSnapshot: vi.fn(),
		},
		lifecycle,
		vi.fn(),
	);
	expect(controller.chargeLateReceipt(charge)).toBe("charged");
	expect(lifecycle.getTaskRuntimeSnapshot().lastOrdinal).toBe(ordinal);
	expect(recordedAttemptCostUsd(lifecycle.getManagedAttempt("remote-turn")!)).toBe(0.04);
	expect(Object.keys(lifecycle.getManagedAttempt("remote-turn")!.usageReceipts ?? {})).toEqual([]);
	expect(manager.getEntries().map(usageReceiptOf).filter(Boolean)).toHaveLength(1);
});

it("keeps unknown receipt fields absent and refuses attribution to another managed lane", () => {
	controller.record(dispatch(), host());
	controller.record(
		{ phase: "terminal", laneId: "remote-turn", dispatchSequence: 1, status: "succeeded" },
		{
			receipt: { totalTokens: 17 },
		},
	);
	const ended = lifecycle.getManagedAttempt("remote-turn")!;
	expect(ended.result?.usage.costUsd).toBeUndefined();
	expect(
		controller.chargeLateReceipt({
			laneId: "other-lane",
			attemptId: ended.attemptId,
			placement: host().placement,
			receipt: { costUsd: 90 },
		}),
	).toBe("unattributed");
	expect(
		controller.chargeLateReceipt({
			laneId: "remote-turn",
			attemptId: ended.attemptId,
			placement: host().placement,
			receipt: { costUsd: 90 },
		}),
	).toBe("charged");
	const receipt = manager.getEntries().map(usageReceiptOf).find(Boolean)!;
	expect(receipt.costUsd).toBeUndefined();
	expect(receipt.totalTokens).toBe(17);
	expect(lifecycle.getManagedAttempt("remote-turn")!.result?.usage.costUsd).toBeUndefined();
	expect(lifecycle.getManagedAttempt("remote-turn")!.usageAccounting?.total.costUsd).toBe(0);
});

it("does not confirm a final invoice against a token-only receipt", () => {
	controller.record(dispatch(), host());
	controller.record(
		{ phase: "terminal", laneId: "remote-turn", dispatchSequence: 1, status: "succeeded" },
		{ receipt: { totalTokens: 17 } },
	);
	const attempt = lifecycle.getManagedAttempt("remote-turn")!;
	const invoice = { costUsd: 0.1, meteredCostUsd: 0.1, totalTokens: 17 };
	expect(() =>
		controller.chargeLateReceipt({
			laneId: "remote-turn",
			attemptId: attempt.attemptId,
			placement: host().placement,
			receipt: invoice,
			requireDurableMatch: true,
		}),
	).toThrow("different usage receipt");
	expect(lifecycle.getManagedAttempt("remote-turn")!.usageAccounting?.total.costUsd).toBe(0);
});

it("does not confirm a final invoice from an in-memory session", () => {
	controller.record(dispatch(), host());
	controller.record({ phase: "terminal", laneId: "remote-turn", dispatchSequence: 1, status: "canceled" }, {});
	const attempt = lifecycle.getManagedAttempt("remote-turn")!;
	expect(() =>
		controller.chargeLateReceipt({
			laneId: "remote-turn",
			attemptId: attempt.attemptId,
			placement: host().placement,
			receipt: { costUsd: 0.1, meteredCostUsd: 0.1 },
			requireDurableMatch: true,
		}),
	).toThrow("not yet persisted");
	expect(lifecycle.getManagedAttempt("remote-turn")!.usageAccounting?.total.costUsd).toBe(0);
});

it("requires a physically persisted final invoice and replays the same charge", () => {
	controller.release();
	manager = SessionManager.create(root, ownerSessionStorageRoots(root));
	lifecycle = new WorkerLifecycle({
		orchestrationHome: ownerOrchestrationHome(root),
		sessionId: manager.getSessionId(),
	});
	lifecycle.ledger.runtime.createObjective({
		objectiveId: OBJECTIVE,
		title: "Remote goal",
		description: "Read-only goal",
	});
	controller = new ManagedLaneController(
		{
			isDisposed: () => false,
			getAgentDir: () => root,
			getCwd: () => root,
			getSessionManager: () => manager,
			getGoalStateSnapshot: foreground,
			getCapabilityEnvelope: () => ({ id: "remote-leader-fixture", capabilities: [] }),
			saveWorkerClaimSnapshot: vi.fn(),
		},
		lifecycle,
		vi.fn(),
	);
	controller.record(dispatch(), host());
	controller.record({ phase: "terminal", laneId: "remote-turn", dispatchSequence: 1, status: "canceled" }, {});
	const attempt = lifecycle.getManagedAttempt("remote-turn")!;
	const charge = {
		laneId: "remote-turn",
		attemptId: attempt.attemptId,
		placement: host().placement,
		receipt: { costUsd: 0.12, meteredCostUsd: 0, totalTokens: 19 },
		requireDurableMatch: true,
	};
	expect(controller.chargeLateReceipt(charge)).toBe("charged");
	const entry = manager
		.getEntries()
		.find((item) => usageReceiptOf(item)?.reportId === `managed-worker:${attempt.attemptId}`)!;
	expect(manager.isEntryPersisted(entry.id)).toBe(true);
	const ordinal = lifecycle.getTaskRuntimeSnapshot().lastOrdinal;
	expect(controller.chargeLateReceipt(charge)).toBe("charged");
	expect(lifecycle.getTaskRuntimeSnapshot().lastOrdinal).toBe(ordinal);
	expect(() => controller.chargeLateReceipt({ ...charge, receipt: { ...charge.receipt, costUsd: 0.13 } })).toThrow(
		"different usage receipt",
	);
	const sessionFile = manager.getSessionFile()!;
	controller.release();
	manager = SessionManager.open(sessionFile, ownerSessionStorageRoots(root));
	lifecycle = new WorkerLifecycle({
		orchestrationHome: ownerOrchestrationHome(root),
		sessionId: manager.getSessionId(),
	});
	controller = new ManagedLaneController(
		{
			isDisposed: () => false,
			getAgentDir: () => root,
			getCwd: () => root,
			getSessionManager: () => manager,
			getGoalStateSnapshot: foreground,
			getCapabilityEnvelope: () => ({ id: "remote-leader-fixture", capabilities: [] }),
			saveWorkerClaimSnapshot: vi.fn(),
		},
		lifecycle,
		vi.fn(),
	);
	expect(controller.chargeLateReceipt(charge)).toBe("charged");
	expect(lifecycle.getTaskRuntimeSnapshot().lastOrdinal).toBe(ordinal);
	expect(manager.getEntries().map(usageReceiptOf).filter(Boolean)).toHaveLength(1);
});

it.each(["remote-leader", "remote-job"])("preserves a subscription invoice on a %s managed lane", (profile) => {
	const facts = host();
	controller.record(
		dispatch(profile),
		profile === "remote-job" ? { ...facts, delegationObjectiveId: undefined } : facts,
	);
	const receipt = { costUsd: 0.12, meteredCostUsd: 0, totalTokens: 19 };
	const terminal = { phase: "terminal", laneId: "remote-turn", dispatchSequence: 1, status: "succeeded" } as const;
	controller.record(terminal, { receipt });
	const ended = lifecycle.getManagedAttempt("remote-turn")!;
	expect(ended.result?.usage.costUsd).toBe(0.12);
	expect(recordedAttemptCostUsd(ended)).toBe(0.12);
	expect(ended.usageAccounting?.total.meteredCostUsd).toBe(0);
	expect(sumMeteredSpendUsd([ended], () => true)).toBe(0);
	expect(manager.getEntries().map(usageReceiptOf).find(Boolean)).toMatchObject(receipt);
	const ordinal = lifecycle.getTaskRuntimeSnapshot().lastOrdinal;
	expect(controller.record(terminal, { receipt })).toBeUndefined();
	expect(lifecycle.getTaskRuntimeSnapshot().lastOrdinal).toBe(ordinal);
	expect(Object.keys(lifecycle.getManagedAttempt("remote-turn")!.usageReceipts ?? {})).toEqual([]);
});

it("keeps an ordinary linked job's unknown invoice unknown across a late receipt and replay", () => {
	controller.record(dispatch("remote-job"), { linkedJob: true });
	controller.record({ phase: "terminal", laneId: "remote-turn", dispatchSequence: 1, status: "canceled" }, {});
	const attempt = lifecycle.getManagedAttempt("remote-turn")!;
	const charge = {
		laneId: "remote-turn",
		attemptId: attempt.attemptId,
		placement: undefined,
		receipt: { costUsd: 0.12 },
	};
	expect(controller.chargeLateReceipt(charge)).toBe("charged");
	const charged = lifecycle.getManagedAttempt("remote-turn")!;
	expect(charged.usageAccounting?.total.costUsd).toBe(0.12);
	expect(charged.usageAccounting?.total.meteredCostUsd).toBeUndefined();
	expect(sumMeteredSpendUsd([charged], () => true)).toBe(0.12);
	const ordinal = lifecycle.getTaskRuntimeSnapshot().lastOrdinal;
	expect(controller.chargeLateReceipt(charge)).toBe("charged");
	expect(lifecycle.getTaskRuntimeSnapshot().lastOrdinal).toBe(ordinal);
});

it.each([{ costUsd: 0, meteredCostUsd: 0, totalTokens: 0 }, { costUsd: 0 }])(
	"records a newly known zero late invoice after cancellation without manufacturing a second charge (%j)",
	(receipt) => {
		controller.record(dispatch(), host());
		controller.record({ phase: "terminal", laneId: "remote-turn", dispatchSequence: 1, status: "canceled" }, {});
		const ended = lifecycle.getManagedAttempt("remote-turn")!;
		expect(linkedTurnLiabilities(lifecycle.getTaskRuntimeSnapshot())[0]?.settled).toBe(false);
		const synthetic = lifecycle.getTaskRuntimeSnapshot();
		expect(
			linkedTurnLiabilities({
				...synthetic,
				attempts: {
					...synthetic.attempts,
					[ended.attemptId]: {
						...ended,
						result: { ...ended.result!, usage: { ...ended.result!.usage, costUsd: 0 } },
					},
				},
			})[0]?.settled,
		).toBe(false);
		const charge = {
			laneId: "remote-turn",
			attemptId: ended.attemptId,
			placement: host().placement,
			receipt,
		};
		expect(controller.chargeLateReceipt(charge)).toBe("charged");
		const snapshot = lifecycle.getTaskRuntimeSnapshot();
		expect(linkedTurnLiabilities(snapshot)[0]).toMatchObject({ spentUsd: 0, settled: true });
		expect(snapshot.attempts[ended.attemptId]?.usageAccounting?.total.meteredCostUsd).toBe(0);
		expect(controller.chargeLateReceipt(charge)).toBe("charged");
		expect(lifecycle.getTaskRuntimeSnapshot().lastOrdinal).toBe(snapshot.lastOrdinal);
		expect(manager.getEntries().map(usageReceiptOf).filter(Boolean)).toHaveLength(1);
	},
);

it.each(["remote-leader-helper", "remote-job"])("refuses action authority on a %s terminal", (profile) => {
	foreground.mockReturnValue(undefined);
	controller.record(
		dispatch(profile),
		profile === "remote-job"
			? { linkedJob: true, placement: host().placement, turnOrigin: host().turnOrigin }
			: host(),
	);
	expect(() =>
		controller.record(
			{ phase: "terminal", laneId: "remote-turn", dispatchSequence: 1, status: "succeeded", summary: "Asked." },
			{ leaderAction: { action: "ask_root", question: "Grant more authority?" } },
		),
	).toThrow("authorized remote leader turn");
	expect(lifecycle.getManagedAttempt("remote-turn")!.status).toBe("running");
});

it("rejects a stale terminal and records late usage without admitting actions after the goal pauses", () => {
	controller.record(dispatch(), host());
	const action = { action: "delegate", tasks: ["Read the first file"] } as const;
	expect(() =>
		controller.record(
			{ phase: "terminal", laneId: "remote-turn", dispatchSequence: 2, status: "succeeded", summary: "Late." },
			{ leaderAction: action },
		),
	).toThrow("sequence");
	lifecycle.ledger.runtime.pauseObjective(OBJECTIVE);
	controller.record(
		{ phase: "terminal", laneId: "remote-turn", dispatchSequence: 1, status: "succeeded", summary: "Late." },
		{ leaderAction: action, receipt: { costUsd: 0.02 } },
	);
	const result = lifecycle.getManagedAttempt("remote-turn")!.result!;
	expect(result.leaderAction).toBeUndefined();
	expect(result.usage.costUsd).toBe(0.02);
});
