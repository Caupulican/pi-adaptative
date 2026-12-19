import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AgentSessionMessageDelivery } from "../src/core/agent-session-message-delivery.ts";
import { AgentSessionWorkState } from "../src/core/agent-session-work-state.ts";
import { runningBackgroundToolTaskCount } from "../src/core/execution/background-tool-task-views.ts";
import { FailureCorpusRecorder } from "../src/core/failure-corpus.ts";
import { ForegroundRecoveryController } from "../src/core/foreground-recovery-controller.ts";
import { ModelRegistry } from "../src/core/models/model-registry.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import {
	createProactiveAngleExecutionPolicyState,
	PROACTIVE_ANGLE_CUSTOM_TYPE,
} from "../src/core/proactivity/active-work-proactivity.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { AuthStorage } from "../src/core/storage/auth-storage.ts";
import {
	RuntimeGenerationAdmission,
	type RuntimeMutationHandoff,
} from "../src/core/util/runtime-generation-admission.ts";
import { Agent, AgentBusyError } from "../src/kernel/agent.ts";
import { SessionAppendCommittedError } from "../src/kernel/session/session-append-receipt.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

it("distinguishes an executing nudge from the worker wait before and after a failed wake", async () => {
	const policy = createProactiveAngleExecutionPolicyState();
	const session = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
	let retrying = false;
	let compacting = false;
	const work = new AgentSessionWorkState({
		getForegroundActivity: () => ({ sessionId: session.getSessionId(), busy: policy.isActive() }),
		backgroundLanes: () => ({ getLaneRecords: () => [{ laneId: "one", type: "worker", status: "running" }] }),
		backgroundToolTasks: () => ({ getRunningTaskCount: () => 0 }),
		hasPendingIdleContinuation: () => false,
		getGoalStateSnapshot: () => undefined,
		isProactiveAngleActive: policy.isActive,
		isStreaming: policy.isActive,
		isCompacting: () => compacting,
		isRetrying: () => retrying,
		foregroundRecovery: () => ({ isRunActive: policy.isActive() }),
		semanticPlane: () => ({ health: { getHealth: () => ({ state: "idle" }) } }),
		sessionManager: () => session,
	} as never);
	const waiting = { phase: "waiting_worker", busy: true, foregroundBusy: false, hasRunningWorker: true };
	expect(work.getSessionWorkState()).toMatchObject(waiting);
	const failure = new Error("interrupted");
	await expect(
		policy.wrap([{ customType: PROACTIVE_ANGLE_CUSTOM_TYPE }], async () => {
			expect(work.getSessionWorkState()).toMatchObject({
				phase: "proactive_nudge",
				busy: true,
				foregroundBusy: true,
				hasRunningWorker: true,
			});
			retrying = true;
			expect(work.getSessionWorkState()).toMatchObject({ phase: "retrying", isProactiveAngleActive: true });
			compacting = true;
			expect(work.getSessionWorkState()).toMatchObject({ phase: "compacting", isProactiveAngleActive: true });
			retrying = false;
			compacting = false;
			throw failure;
		}),
	).rejects.toBe(failure);
	expect(work.getSessionWorkState()).toMatchObject(waiting);
});

it("keeps one foreground lease across recovery and cleanup, then fences stale callbacks", async () => {
	using home = mkdtempDisposableSync(join(tmpdir(), "pi-foreground-lease-"));
	const agent = new Agent();
	const prompt = vi.spyOn(agent, "prompt").mockResolvedValue(undefined);
	const resume = vi.spyOn(agent, "continue").mockResolvedValue(undefined);
	const abort = vi.spyOn(agent, "abort");
	const runtimeAdmission = new RuntimeGenerationAdmission();
	let expired: (() => RuntimeMutationHandoff) | undefined;
	let released = 0;
	const foreground = new ForegroundRecoveryController({
		agent,
		runtimeAdmission,
		settingsManager: SettingsManager.inMemory(),
		modelRegistry: ModelRegistry.inMemory(AuthStorage.inMemory()),
		failureCorpus: new FailureCorpusRecorder({ filePath: join(home.path, "failures.jsonl") }),
		getContextWindow: () => 8192,
		getInheritedOrigin: () => undefined,
		emit: () => {},
		checkCompaction: async () => false,
		onSuccessfulAssistant: () => {},
		applyFailoverModel: () => undefined,
		prepareRun: async () => {},
		settleRuntimeUpdate: async (_, begin) => {
			expect(foreground.hasLiveConsumer).toBe(true);
			expect(() => foreground.beginHistoryRewrite()).toThrow(/while a turn is running/);
			if (expired) {
				expect(expired).toThrow(AgentBusyError);
				return undefined;
			}
			expired = begin;
			runtimeAdmission.tryBeginMutation({ action: "update", ownerHandoff: begin() }).release();
			return "continue";
		},
		afterRun: async (begin) => {
			expect(foreground.isRunActive).toBe(true);
			expect(foreground.hasLiveConsumer).toBe(false);
			expect(foreground.tryAcquireSubmission()).toBeUndefined();
			foreground.beginHistoryRewrite().release();
			runtimeAdmission.tryBeginMutation({ action: "reload", ownerHandoff: begin() }).release();
			expired = begin;
		},
		onSubmissionReleased: (lease) => {
			expect(foreground.ownsSubmission(lease)).toBe(true);
			if (++released === 1) expect(() => foreground.releaseSubmission(lease)).toThrow(AgentBusyError);
			if (released === 3) expect(() => foreground.beginHistoryRewrite()).toThrow(/while a turn is running/);
		},
	});
	const stale = new AbortController();
	const lease = foreground.tryAcquireSubmission()!;
	const detach = foreground.bindSubmissionSignal(stale.signal);
	try {
		foreground.beginHistoryRewrite().release();
		foreground.beginTurnPreparation(lease);
		expect(() => foreground.beginHistoryRewrite()).toThrow(/while a turn is running/);
		const completion = foreground.runAgentPrompt({ role: "user", content: "work", timestamp: 1 }, lease);
		expect(() => foreground.releaseSubmission(lease)).toThrow(AgentBusyError);
		expect(foreground.hasLiveConsumer).toBe(false);
		const idle = vi.fn();
		const settled = foreground.waitForIdle().then(idle);
		await completion;
		expect(prompt).toHaveBeenCalledOnce();
		expect(resume).toHaveBeenCalledOnce();
		expect(expired).toThrow(AgentBusyError);
		expect(foreground.getResourceSnapshot()).toMatchObject({ submissionEpoch: lease.epoch, activeRuns: 0 });
		expect(idle).not.toHaveBeenCalled();
		foreground.releaseSubmission(lease);
		await settled;
		expect(idle).toHaveBeenCalledOnce();
		const reader = runtimeAdmission.tryAdmitWork({ kind: "foreground", label: "borrowed" })!;
		const next = foreground.tryAcquireSubmission(reader)!;
		expect(next.epoch).toBeGreaterThan(lease.epoch);
		stale.abort();
		expect(abort).not.toHaveBeenCalled();
		expect(() => foreground.releaseSubmission(lease)).toThrow(/another caller/);
		expect(foreground.ownsSubmission(next)).toBe(true);
		const rewrite = foreground.beginHistoryRewrite();
		const cancelled = foreground.runAgentContinuation(next);
		foreground.abortSubmission("cancel history wait");
		rewrite.release();
		await cancelled;
		expect(abort).toHaveBeenCalledExactlyOnceWith("cancel history wait");
		expect(resume).toHaveBeenCalledOnce();
		expect(foreground.getResourceSnapshot()).toMatchObject({ activeRuns: 0, idleWaiters: 0 });
		foreground.releaseSubmission(next);
		expect(released).toBe(2);
		reader.assertCurrent();
		reader.release();
		const undispatched = foreground.tryAcquireSubmission()!;
		foreground.beginTurnPreparation(undispatched);
		foreground.releaseSubmission(undispatched);
		expect(released).toBe(3);
		foreground.beginHistoryRewrite().release();
		runtimeAdmission.tryBeginMutation({ action: "check release" }).release();
	} finally {
		detach();
		foreground.shutdown();
	}
});

it("checks foreground custody and any turn armed by the watchdog before settlement", async () => {
	let busy = true;
	let pending = false;
	let deliverable = 0;
	let delivery = false;
	let wake!: () => void;
	const off = vi.fn();
	const emitSettled = vi.fn(async () => {});
	const work = new AgentSessionWorkState({
		isDisposed: () => false,
		foregroundRecovery: () => ({
			isForegroundOccupied: busy,
			subscribeActivity: (listener: () => void) => {
				wake = listener;
				return off;
			},
		}),
		backgroundLanes: () => ({ hasActivity: false }),
		backgroundToolTasks: () => ({ hasActivity: delivery }),
		emitSettled,
		isCompacting: () => false,
		deliverablePendingMessageCount: () => deliverable,
		hasPendingIdleContinuation: () => pending,
	} as never);
	const watchdog = vi
		.spyOn(work, "checkOrphanedObjectiveWatchdog")
		.mockImplementationOnce(() => {
			pending = true;
			return false;
		})
		.mockReturnValue(false);
	const prompt = new AbortController();
	await work.settlePrompt(prompt.signal, () => {});
	expect(work.isSettled()).toBe(false);
	busy = false;
	deliverable = 1;
	wake();
	await Promise.resolve();
	expect(work.isSettled()).toBe(false);
	expect(watchdog).not.toHaveBeenCalled();
	deliverable = 0;
	wake();
	await Promise.resolve();
	expect(work.isSettled()).toBe(false);
	expect(watchdog).toHaveBeenCalledTimes(1);
	pending = false;
	delivery = true;
	wake();
	await Promise.resolve();
	expect(emitSettled).not.toHaveBeenCalled();
	delivery = false;
	work.backgroundChanged();
	work.backgroundChanged();
	await Promise.resolve();
	await Promise.resolve();
	expect(work.isSettled()).toBe(true);
	expect(emitSettled).toHaveBeenCalledOnce();
	expect(off).toHaveBeenCalledOnce();

	busy = true;
	let stale = false;
	await work.settlePrompt(prompt.signal, () => {
		if (stale) throw new Error("branch changed");
	});
	stale = true;
	busy = false;
	wake();
	await Promise.resolve();
	expect(off).toHaveBeenCalledTimes(2);
	busy = true;
	await work.settlePrompt(prompt.signal, () => {});
	wake();
	prompt.abort();
	busy = false;
	await Promise.resolve();
	expect(off).toHaveBeenCalledTimes(3);
	expect(emitSettled).toHaveBeenCalledOnce();
	stale = false;
	watchdog.mockImplementationOnce(() => {
		stale = true;
		return false;
	});
	await work.settlePrompt(new AbortController().signal, () => {
		if (stale) throw new Error("navigated during recovery");
	});
	expect(off).toHaveBeenCalledTimes(4);
	expect(emitSettled).toHaveBeenCalledOnce();

	// A manually driven goal must stay manual when a detached delivery finishes later.
	watchdog.mockClear();
	delivery = true;
	await work.settlePrompt(new AbortController().signal, () => {}, false);
	expect(emitSettled).toHaveBeenCalledOnce();
	delivery = false;
	work.backgroundChanged();
	await Promise.resolve();
	await Promise.resolve();
	expect(watchdog).not.toHaveBeenCalled();
	expect(emitSettled).toHaveBeenCalledTimes(2);
	expect(off).toHaveBeenCalledTimes(5);
});

it("keeps a detached tool busy and queues notices until its result, even under an owned lease", async () => {
	const session = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
	const record = { taskId: "tool-1", status: "running" };
	const getRunningTaskCount = vi.fn(() => runningBackgroundToolTaskCount([{ record }]));
	const getHealth = vi.fn(() => ({ state: "idle" }));
	const lanes = { getLaneRecords: () => [], hasPendingWorkerHandoff: false, goalAutoContinueHold: vi.fn() };
	let goalStatus = "blocked";
	const work = new AgentSessionWorkState({
		getForegroundActivity: () => ({ sessionId: session.getSessionId(), busy: false }),
		backgroundLanes: () => lanes,
		backgroundToolTasks: () => ({ getRunningTaskCount }),
		hasPendingIdleContinuation: () => false,
		getGoalStateSnapshot: () => ({ status: goalStatus }),
		isProactiveAngleActive: () => false,
		isStreaming: () => false,
		isCompacting: () => false,
		isRetrying: () => false,
		foregroundRecovery: () => ({ isRunActive: false }),
		semanticPlane: () => ({ health: { getHealth } }),
		sessionManager: () => session,
	} as never);
	const steer = vi.fn();
	const appendMessage = vi.fn();
	const emit = vi.fn();
	const lease = {};
	const releaseSubmission = vi.fn();
	const delivery = new AgentSessionMessageDelivery({
		foregroundRecovery: () => ({
			tryAcquireSubmission: () => lease,
			ownsSubmission: (value: unknown) => value === lease,
			releaseSubmission,
		}),
		queueSessionMutation: async (commit: () => void) => commit(),
		getSessionWorkState: () => work.getSessionWorkState(),
		agent: () => ({ steer, appendMessage }),
		foregroundLifecycle: () => ({
			appendCustomMessage: () => {
				throw new SessionAppendCommittedError(
					{
						attempt: Symbol(),
						sessionId: session.getSessionId(),
						sessionFile: undefined,
						entries: [],
						durability: "memory",
					},
					new Error("published"),
				);
			},
		}),
		emit,
	} as never);
	const notice = { customType: "notice", content: "status", display: true };
	const deliver = () =>
		delivery.deliverCustomMessage(notice, { triggerTurn: false }, undefined, { assertCurrent: vi.fn() } as never);
	await deliver();
	expect(releaseSubmission).toHaveBeenCalledExactlyOnceWith(lease);
	expect(getRunningTaskCount).toHaveBeenCalledTimes(1);
	expect(getHealth).toHaveBeenCalledTimes(1);
	expect(steer).toHaveBeenCalledTimes(1);
	expect(appendMessage).not.toHaveBeenCalled();
	expect(work.getSessionWorkState()).toMatchObject({
		phase: "blocked",
		foregroundBusy: false,
		busyBesideWorkers: true,
	});
	record.status = "completed";
	expect(work.getSessionWorkState().busyBesideWorkers).toBe(false);
	await expect(deliver()).rejects.toThrow("published");
	expect(releaseSubmission).toHaveBeenCalledTimes(2);
	expect(appendMessage).toHaveBeenCalledTimes(1);
	expect(emit.mock.calls.map(([event]) => event.type)).toEqual(["message_start", "message_end"]);

	goalStatus = "active";
	for (const hold of ["off", "interrupted"]) {
		lanes.goalAutoContinueHold.mockReturnValue(hold);
		expect(work.checkOrphanedObjectiveWatchdog()).toBe(false);
		expect(work.getSessionWorkState().phase).toBe("idle");
	}
	lanes.goalAutoContinueHold.mockReturnValue(undefined);
	lanes.hasPendingWorkerHandoff = true;
	expect(work.getSessionWorkState().phase).toBe("waiting_worker");
	lanes.hasPendingWorkerHandoff = false;
	expect(work.getSessionWorkState().livenessFault).toBe(true);
});
