import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
	BackgroundToolTaskController,
	type BackgroundToolTaskRef,
} from "../src/core/execution/background-tool-task-controller.ts";
import { decideGoalCompletion, prepareGoalCompletion } from "../src/core/goals/goal-completion-admission.ts";
import { createGoalState } from "../src/core/goals/goal-state.ts";
import { sessionGoalCompletionSources } from "../src/core/goals/session-goal-completion.ts";
import { goalObjectiveId } from "../src/core/orchestration/work-state-projection.ts";
import { createSessionVerificationHost } from "../src/core/system-one/session-verification-host.ts";
import { VerificationCoordinator } from "../src/core/system-one/verification-coordinator.ts";
import { createGoalToolDefinition } from "../src/core/tools/goal.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { SYSTEM_TIMER_PORT } from "../src/kernel/timer-port.ts";
import { VerificationObligationTracker } from "../src/kernel/verification-obligations.ts";

it("rechecks late semantic findings and keeps identically named command failures independent", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-verification-goal-"));
	try {
		const now = "2026-11-26T12:00:00.000Z";
		const goal = createGoalState({ goalId: "review", userGoal: "Review the change", now });
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(cwd), cwd);
		const checks = new VerificationObligationTracker();
		const verification = new VerificationCoordinator(
			createSessionVerificationHost(
				() => manager,
				() => cwd,
			),
			async () => {
				throw new Error("Reading findings must not trigger evaluation");
			},
		);
		const sources = sessionGoalCompletionSources(
			{
				getWorkerLaneRecords: () => [],
				getVerificationTracker: () => checks,
				getBackgroundToolTasks: () => [],
				getSystemOneController: () => ({ verification }),
				getTaskStepsStateSnapshot: () => undefined,
				getPipelineRunSnapshot: () => undefined,
			},
			() => cwd,
		);
		const decide = () => decideGoalCompletion(goal, sources, now);
		expect(decide().ok).toBe(true);
		// Completion's own findings are reconsidered by its transaction, outside deterministic admission.
		await verification.syncCompletionFindings(["Review final response"], "initial-review", true);
		expect(verification.status().obligations).toHaveLength(1);
		const prepared = prepareGoalCompletion(goalObjectiveId(goal.goalId), () => goal, sources);
		if (!prepared) throw new Error("Missing goal admission");
		expect(prepared.refusal).toBeUndefined();
		prepared.assertCurrent();

		verification.require("peer", ["Check focus"]);
		expect(() => prepared.assertCurrent()).toThrow(/goal_changed/);
		const id = verification.status().obligations.find((item) => item.source === "peer")!.id;
		const semanticOnly = decide();
		if (semanticOnly.ok) throw new Error("A late finding must block completion");
		expect(semanticOnly.error).toContain(`/verification (${id})`);
		expect(semanticOnly.error).not.toContain("/verify");

		const command = (status: "failed" | "passed") =>
			checks.record([
				{
					role: "toolResult",
					toolCallId: status,
					toolName: "bash",
					timestamp: 1,
					content: [],
					isError: status === "failed",
					details: { piVerification: { version: 1, id, status, outcome: "executed" } },
				},
			]);
		command("failed");
		const saveGoalState = vi.fn();
		const tool = createGoalToolDefinition({
			...sources,
			getGoalState: () => goal,
			saveGoalState,
			admitRequirementCheck: () => undefined,
			now: () => now,
		});
		const blocked = await tool.execute(
			"finish",
			{ action: "complete" },
			undefined,
			undefined,
			{} as Parameters<typeof tool.execute>[4],
		);
		expect(blocked.isError).toBe(true);
		expect(saveGoalState).not.toHaveBeenCalled();
		expect(blocked.details).toMatchObject({
			applied: false,
			error: expect.stringContaining("active verification obligation(s) remain"),
		});
		expect(blocked.content[0]).toMatchObject({ text: expect.stringContaining(`/verify (${id})`) });
		expect(blocked.content[0]).toMatchObject({ text: expect.stringContaining(`/verification (${id})`) });

		verification.waive([id], "Reviewed manually");
		const commandOnly = decide();
		if (commandOnly.ok) throw new Error("A semantic waiver cannot clear a command failure");
		expect(commandOnly.error).toContain(`/verify (${id})`);
		expect(commandOnly.error).not.toContain("/verification");
		command("passed");
		expect(decide().ok).toBe(true);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

it("holds completion between a background failure and its handoff, unless newer proof supersedes it", () => {
	const now = "2026-11-26T12:00:00.000Z";
	const goal = createGoalState({ goalId: "review", userGoal: "Review the change", now });
	const task: BackgroundToolTaskRef = {
		taskId: "tool-task-1",
		toolCallId: "run-check",
		goalId: goal.goalId,
		status: "failed",
		terminalDelivery: "pending",
		piVerification: { version: 1, id: "check", status: "failed", originTaskId: "tool-task-1" },
	};
	const result = { role: "toolResult" as const, toolName: "bash", timestamp: 1, content: [], isError: false };
	const tracker = new VerificationObligationTracker();
	const tasks: BackgroundToolTaskRef[] = [];
	const sources = { getVerificationTracker: () => tracker, getBackgroundToolTasks: () => tasks };
	const decide = () => decideGoalCompletion(goal, sources, now);
	const admission = prepareGoalCompletion(goalObjectiveId(goal.goalId), () => goal, sources);
	if (!admission) throw new Error("Missing goal admission");
	admission.assertCurrent();
	tracker.record([
		{
			...result,
			toolCallId: task.toolCallId,
			details: { taskId: task.taskId, sessionId: "session", status: "running" },
		},
	]);
	tasks.push(task);
	expect(tracker.getActiveIds()).toEqual([]);
	expect(() => admission.assertCurrent()).toThrow(/goal_changed/);
	expect(decide()).toMatchObject({ ok: false, error: expect.stringContaining("awaits delivery (tool-task-1)") });

	task.goalId = "other";
	expect(decide().ok).toBe(true);
	const cited = {
		...goal,
		evidence: [{ id: "proof", kind: "tool" as const, uri: task.toolCallId, summary: "Run", createdAt: now }],
	};
	expect(decideGoalCompletion(cited, sources, now).ok).toBe(false);
	task.goalId = goal.goalId;
	tasks[0] = { ...task, terminalDelivery: "delivered" };
	expect(decide().ok).toBe(true);
	tasks[0] = task;
	tracker.record([
		{
			...result,
			toolCallId: "recheck",
			details: { piVerification: { version: 1, id: "check", status: "passed", outcome: "executed" } },
		},
	]);
	admission.assertCurrent();
	expect(decide().ok).toBe(true);
});

it.each([1, 3])("holds this session's pending check through wait and cache eviction (%i)", async (limit) => {
	const now = "2026-11-26T12:00:00.000Z";
	const goal = createGoalState({ goalId: "review", userGoal: "Review the change", now });
	const pending = (sessionId: string, taskId: string) => ({
		sessionId,
		taskId,
		toolCallId: taskId,
		toolName: "bash",
		goalId: goal.goalId,
		startedAt: now,
		completedAt: now,
		elapsedBeforeHandoffMs: 0,
		status: "failed",
		terminalDelivery: "pending",
		summary: "Check failed",
		output: "Failed",
		piVerification: { version: 1, id: taskId, status: "failed", originTaskId: taskId },
	});
	const delivery = Promise.withResolvers<void>();
	const onActivityChanged = vi.fn();
	const tasks = new BackgroundToolTaskController({
		onActivityChanged,
		getSessionId: () => "child",
		getSessionLineageIds: () => ["child", "parent"],
		getArtifactStore: () => undefined,
		maxRetainedTerminalTasks: limit,
		loadPersistedRecordsNewestFirst: () => [
			{ ...pending("child", "tool-task-3"), terminalDelivery: "delivered" },
			pending("child", "tool-task-2"),
			pending("parent", "tool-task-1"),
		],
		persist: vi.fn(),
		notifyTerminal: () => delivery.promise,
		timers: SYSTEM_TIMER_PORT,
	});
	try {
		const tracker = new VerificationObligationTracker();
		const sources = {
			getBackgroundToolTasks: () => tasks.listForGoalCompletion(),
			getVerificationTracker: () => tracker,
		};
		const decide = () => decideGoalCompletion(goal, sources, now);
		expect(tasks.list()).toHaveLength(limit);
		expect(decide()).toMatchObject({ ok: false, error: expect.stringContaining("awaits delivery (tool-task-2)") });
		const { record } = await tasks.wait("tool-task-2", { steer: { mode: "exempt", reason: "terminal available" } });
		expect(decide().ok).toBe(false);
		const result = {
			role: "toolResult" as const,
			toolCallId: "wait",
			toolName: "tool_task",
			content: [],
			timestamp: 1,
		};
		tracker.record([{ ...result, isError: true, details: record }]);
		expect(tasks.getRunningTaskCount()).toBe(0);
		expect(tasks.hasActivity).toBe(true);
		onActivityChanged.mockImplementationOnce(() => {
			throw new Error("activity listener failed");
		});
		onActivityChanged.mockClear();
		delivery.resolve();
		await tasks.waitForNotifications();
		expect(tasks.hasActivity).toBe(false);
		expect(onActivityChanged).toHaveBeenCalled();
		expect(decide()).toMatchObject({ ok: false, error: expect.stringContaining("/verify (tool-task-2)") });
		tracker.record([
			{
				...result,
				toolName: "bash",
				toolCallId: "recheck",
				isError: false,
				details: { piVerification: { version: 1, id: "tool-task-2", status: "passed", outcome: "executed" } },
			},
		]);
		expect(decide().ok).toBe(true);
	} finally {
		delivery.resolve();
		await tasks.shutdown();
	}
});
