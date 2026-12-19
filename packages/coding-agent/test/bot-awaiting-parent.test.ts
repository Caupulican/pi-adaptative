import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BotRoster, type BotRosterHost } from "../src/core/bots/bot-roster.ts";
import { BOT_RUNTIME_BINDINGS_CUSTOM_TYPE, BotRuntimeBindings } from "../src/core/bots/bot-runtime-bindings.ts";
import { botLiveState, indexBotViewState } from "../src/core/delegation/persistent-bot-view-state.ts";
import { WorkerAgentMailbox, type WorkerAgentView } from "../src/core/delegation/worker-agent-control.ts";
import { parseThirdPartyTurnAndOwnerDirect } from "../src/core/delegation/worker-agent-message-options.ts";
import { sessionRootWorkerMessageOptions } from "../src/core/delegation/worker-control-mailbox-admission.ts";
import { WorkerLifecycle } from "../src/core/delegation/worker-lifecycle.ts";
import { WorkerNotificationCoordinator } from "../src/core/delegation/worker-notification-coordinator.ts";
import { WorkerRecoveryCoordinator } from "../src/core/delegation/worker-recovery-coordinator.ts";
import { ForegroundTerminalHandoffController } from "../src/core/foreground-terminal-handoff-controller.ts";
import { ORCHESTRATION_SCHEMA_VERSION } from "../src/core/orchestration/contracts.ts";
import { createWorkerExecutionContract } from "../src/core/orchestration/worker-execution-contract.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";
import { createBotToolDefinition } from "../src/core/tools/bot.ts";
import { SYSTEM_TIMER_PORT } from "../src/core/util/timer-port.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

function fixtureExecutionContract(now: string) {
	const profile = {
		schemaVersion: 1 as const,
		profileId: "bot-owner-direct-fixture",
		description: "Bot worker fixture for owner-direct provenance tests.",
		role: "implementer" as const,
		modelPolicy: {
			mode: "fixed" as const,
			candidates: [{ provider: "fixture", modelId: "model", thinkingLevel: "off" as const }],
		},
		capabilityCeiling: [],
		toolNames: [],
		resourceProfileNames: [],
		dispatchProfileIds: [],
		budget: { maxAttempts: 2 },
		maxConcurrent: 1,
		leaseTtlMs: 60_000,
		requireIndependentVerification: false,
		createdAt: now,
		updatedAt: now,
	};
	return createWorkerExecutionContract({
		worker: {
			profile,
			modelBinding: { provider: "fixture", modelId: "model", thinkingLevel: "off" },
			authority: {
				cwd: "/workspace",
				capabilities: [],
				toolNames: [],
				readPaths: ["/workspace"],
				writePaths: [],
				deniedPaths: [],
				budget: { maxAttempts: 2 },
			},
			resourcePointers: [],
		},
	});
}

function bindTestGrant(
	lifecycle: WorkerLifecycle,
	attempt: { readonly attemptId: string; readonly taskId: string; readonly agentId?: string },
	now: string,
): void {
	const objectiveId = lifecycle.getTaskRuntimeSnapshot().tasks[attempt.taskId]!.task.objectiveId;
	lifecycle.bindGrant(attempt.attemptId, {
		schemaVersion: 1,
		grantId: `grant-${attempt.attemptId}`,
		objectiveId,
		taskId: attempt.taskId,
		attemptId: attempt.attemptId,
		subjectId: attempt.agentId ?? attempt.taskId,
		role: "implementer",
		capabilities: [],
		allowedTools: [],
		resources: [],
		readPaths: [],
		writePaths: [],
		deniedPaths: [],
		budget: { maxAttempts: 2 },
		policyVersion: "fixture",
		decisionTrace: [],
		issuedAt: now,
	});
}

describe("bot awaiting_parent resolution and create contract", () => {
	it("tracks current bindings by conversation and preserves old ownership only on its branch", () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
		const bindings = new BotRuntimeBindings(
			() => manager,
			() => ({
				getBot: (agentId) => (agentId === "helper" ? { agentId } : undefined),
			}),
		);
		bindings.bind("helper", "rt-first");
		const first = manager.getLeafId();
		const revision = bindings.revision();
		expect(bindings.alias("rt-first", {})).toBe("helper");
		bindings.generationContext("rt-first").agentId = "changed";
		expect(bindings.alias("rt-first")).toBe("helper");
		expect(() => bindings.bind("other", "rt-first")).toThrow("Worker already belongs to another bot");
		bindings.bind("helper", "rt-second");
		bindings.bind("helper", "rt-team", "crew", "v2");
		expect(bindings.revision()).not.toBe(revision);
		expect(bindings.alias("rt-first")).toBeUndefined();
		expect(bindings.generationContext("rt-first")).toEqual({ agentId: "helper" });
		expect(bindings.alias("rt-team", {})).toBeUndefined();
		expect(bindings.alias("rt-team", { teamId: "crew", teamIncarnationId: "v1" })).toBeUndefined();
		expect(bindings.alias("rt-team", { teamId: "crew", teamIncarnationId: "v2" })).toBe("helper");
		expect(bindings.runtimes("helper")).toEqual(["helper", "rt-first", "rt-second", "rt-team"]);
		manager.branch(first);
		expect(bindings.alias("rt-first")).toBe("helper");
		expect(bindings.alias("rt-team")).toBeUndefined();
		expect(bindings.generationContext("rt-second")).toEqual({ agentId: "rt-second" });
		expect(bindings.runtimes("helper")).toEqual(["helper", "rt-first"]);
	});

	it("rejects a replayed binding snapshot with a worker shared by two bots", () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
		const bindings = new BotRuntimeBindings(
			() => manager,
			() => ({ getBot: (agentId) => ({ agentId }) }),
		);
		manager.appendCustomEntry(BOT_RUNTIME_BINDINGS_CUSTOM_TYPE, {
			version: 1,
			sessionId: manager.getSessionId(),
			bindings: { helper: "one-worker", other: "one-worker" },
		});
		expect(() => bindings.alias("one-worker")).toThrow("Ambiguous bot runtime bindings");
		expect(() => bindings.runtime("helper")).toThrow("Ambiguous bot runtime bindings");
	});

	it("indexes roster teams and enabled direct and team routines once per projection", () => {
		const teams = [
			{ teamId: "z-team", memberAgentIds: ["bot-a", "bot-a"] },
			{ teamId: "a-team", memberAgentIds: ["bot-a", "bot-b"] },
		];
		const routines = [
			{ enabled: true, target: { kind: "bot", agentId: "bot-a" } },
			{ enabled: false, target: { kind: "bot", agentId: "bot-a" } },
			{ enabled: true, target: { kind: "team", teamId: "z-team" } },
			{ enabled: true, target: { kind: "team", teamId: "z-team" } },
		] as const;
		const indexed = indexBotViewState(new Set(["bot-a", "bot-b"]), teams, routines);
		expect(indexed.get("bot-a")).toEqual({
			teamIds: ["z-team", "a-team"],
			routineCount: 3,
		});
		expect(indexed.get("bot-b")).toEqual({ teamIds: ["a-team"], routineCount: 0 });
	});

	it("does not scan teams or routines for an empty roster", () => {
		const unscanned = { [Symbol.iterator]: vi.fn<() => Iterator<never>>() };
		expect(indexBotViewState(new Set(), unscanned, unscanned)).toEqual(new Map());
		expect(unscanned[Symbol.iterator]).not.toHaveBeenCalled();
	});

	it("prefers failed status over awaiting_parent in botLiveState", () => {
		const failedWorker: WorkerAgentView = {
			agentId: "bot-1",
			rootAgentId: "bot-1",
			depth: 1,
			role: "implementer",
			status: "registered",
			activity: "idle",
			awaitingParent: true,
			lastResult: { status: "failed", reasonCode: "unparseable_output" },
			controllable: true,
			createdAt: "2026-12-03T00:00:00.000Z",
			updatedAt: "2026-12-03T00:00:01.000Z",
		};
		expect(botLiveState(failedWorker, undefined, undefined)).toBe("failed");
		expect(
			botLiveState(
				{ ...failedWorker, lastResult: { status: "blocked", reasonCode: "blocked" } },
				undefined,
				undefined,
			),
		).toBe("awaiting_parent");
	});

	it("persists ownerDirect cleanly in WorkerAgentMailbox and omits it for non-owner-direct messages", () => {
		const dir = mkdtempSync(path.join(tmpdir(), "pi-bot-mailbox-od-"));
		try {
			const agentDir = dir;
			const orchestrationHome = ownerOrchestrationHome(dir);
			const parentSessionId = "sess-mailbox-od";
			const mailbox = new WorkerAgentMailbox({ agentDir, orchestrationHome, parentSessionId, agentId: "bot-a" });
			const directOpts = sessionRootWorkerMessageOptions({ ownerDirect: true }, "session_root", undefined);
			const routineOpts = sessionRootWorkerMessageOptions({}, "session_root", undefined);
			expect(directOpts.ownerDirect).toBe(true);
			expect(routineOpts.ownerDirect).toBeUndefined();
			expect(() => parseThirdPartyTurnAndOwnerDirect(undefined, "invalid" as never, "enqueue")).toThrow();
			expect(() => parseThirdPartyTurnAndOwnerDirect(undefined, false as never, "mailbox")).toThrow();

			const direct = mailbox.enqueueWithReceipt({ kind: "follow_up", content: "owner chat", ...directOpts });
			const routine = mailbox.enqueueWithReceipt({ kind: "follow_up", content: "routine chat", ...routineOpts });
			const reopened = new WorkerAgentMailbox({ agentDir, orchestrationHome, parentSessionId, agentId: "bot-a" });
			expect(reopened.getMessage(direct.messageId)?.ownerDirect).toBe(true);
			expect(reopened.getMessage(routine.messageId)?.ownerDirect).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("suppresses awaiting_parent in BotRoster when workerAgentView omits awaitingParent on owner-direct or session is idle", () => {
		const liveAgents: WorkerAgentView[] = [
			{
				agentId: "rt-1",
				rootAgentId: "rt-1",
				depth: 1,
				role: "implementer",
				status: "registered",
				activity: "idle",
				attemptId: "att-direct",
				controllable: true,
				createdAt: "2026-12-03T00:00:00.000Z",
				updatedAt: "2026-12-03T00:00:01.000Z",
			},
			{
				agentId: "rt-2",
				rootAgentId: "rt-2",
				depth: 1,
				role: "implementer",
				status: "registered",
				activity: "idle",
				attemptId: "att-session",
				awaitingParent: true,
				controllable: true,
				createdAt: "2026-12-03T00:00:00.000Z",
				updatedAt: "2026-12-03T00:00:01.000Z",
			},
		];
		const bots = [
			{
				agentId: "bot-direct",
				displayName: "bot-direct",
				provider: "openai",
				modelId: "gpt-5",
				soul: "helper",
				createdBy: "root",
				createdAt: "2026-12-03T00:00:00.000Z",
				updatedAt: "2026-12-03T00:00:01.000Z",
			},
			{
				agentId: "bot-session",
				displayName: "bot-session",
				provider: "openai",
				modelId: "gpt-5",
				soul: "helper",
				createdBy: "root",
				createdAt: "2026-12-03T00:00:00.000Z",
				updatedAt: "2026-12-03T00:00:01.000Z",
			},
		];
		const runtimeMap = new Map([
			["rt-1", "bot-direct"],
			["rt-2", "bot-session"],
		]);
		const revision = {};
		const host = {
			store: () => ({
				getTeam: () => undefined,
				projectBotViews: (agents: WorkerAgentView[]) =>
					bots.map((b) => {
						const match = agents.find((a) => a.agentId === b.agentId);
						return {
							agentId: b.agentId,
							displayName: b.displayName,
							provider: b.provider,
							modelId: b.modelId,
							modelRef: `${b.provider}/${b.modelId}`,
							state: botLiveState(match, undefined, b),
							teamIds: [],
							persistent: true,
							controllable: true,
							updatedAt: b.updatedAt,
						};
					}),
			}),
			bindings: () => ({
				revision: () => revision,
				alias: (rt: string) => runtimeMap.get(rt),
			}),
			isDelegateToolActive: () => true,
			hasWorkerState: () => true,
			listWorkerAgents: () => liveAgents,
			laneRecords: () => [],
			remoteWords: () => ({ connected: false, jobs: [] }),
			botSessions: {
				stateOf: (id: string) => (id === "bot-session" ? "idle" : undefined),
				liveWatches: () => 0,
				goalOf: () => undefined,
			},
		} as unknown as BotRosterHost;

		const roster = new BotRoster(host);
		const projection = vi.spyOn(host, "listWorkerAgents");
		const views = roster.list("openai/gpt-5");
		expect(views.find((v) => v.agentId === "bot-direct")?.state).toBe("idle");
		expect(views.find((v) => v.agentId === "bot-session")?.state).toBe("idle");
		views.pop();
		expect(roster.chatCount("openai/gpt-5")).toBe(2);
		expect(projection).toHaveBeenCalledOnce();
		Object.assign(bots[0]!, { retired: true });
		roster.invalidate();
		expect(roster.chatCount("openai/gpt-5")).toBe(1);
		expect(roster.list("openai/gpt-5")).toHaveLength(2);
		expect(projection).toHaveBeenCalledTimes(2);
	});

	it("rejects message on bot action create instead of silently dropping it", async () => {
		const tool = createBotToolDefinition({
			teams: { list: () => [], read: vi.fn() as never, create: vi.fn() as never, ask: vi.fn() as never },
			create: vi.fn() as never,
			list: vi.fn() as never,
			ask: vi.fn() as never,
			retire: vi.fn() as never,
			lead: vi.fn() as never,
		});
		await expect(
			tool.execute(
				"tc-1",
				{ action: "create", agentId: "worker-a", soul: "helper", message: "do work" },
				undefined,
				undefined,
				{} as never,
			),
		).rejects.toThrow("Create only creates an idle bot");
	});

	it("persists ownerDirect across orchestration storage reopen without falsely marking routine dispatches or suppressing failed wakes", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "pi-bot-od-reopen-"));
		const now = "2026-12-03T00:00:00.000Z";
		const sessionId = "sess-od-reopen";
		const orchestrationHome = ownerOrchestrationHome(dir);
		try {
			const contract = fixtureExecutionContract(now);
			const lifecycle = new WorkerLifecycle({
				orchestrationHome,
				sessionId,
				now: () => Date.parse(now),
			});
			const resumeContext = {
				provider: "pi" as const,
				sessionId,
				cwd: "/workspace",
				resourceProfileNames: [],
				contextPointers: [],
			};

			// 1. Fresh owner-direct worker start + continuation agent turn
			lifecycle.ensureAgent({ agentId: "bot-direct", role: "implementer", resumeContext });
			const direct = lifecycle.prepare(
				{
					instructions: "Answer owner directly",
					executionContract: contract,
					requiredCapabilities: [],
					ownerDirect: true,
				},
				"bot-direct",
			);
			bindTestGrant(lifecycle, direct.attempt, now);
			const directLease = lifecycle.ledger.start(direct.attempt.attemptId, 60_000);
			lifecycle.finish(
				{
					schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
					resultId: "res-direct-blocked",
					objectiveId: lifecycle.getTaskRuntimeSnapshot().tasks[direct.attempt.taskId]!.task.objectiveId,
					taskId: direct.attempt.taskId,
					attemptId: direct.attempt.attemptId,
					leaseId: directLease.leaseId,
					fencingToken: directLease.fencingToken,
					status: "blocked",
					reasonCode: "blocked",
					summary: "Need owner input in bot chat",
					artifacts: [],
					evidence: [],
					errors: [],
					usage: { wallClockMs: 1, toolCalls: 0 },
					createdAt: "2026-12-03T00:00:02.000Z",
				},
				{ notify: false },
			);

			// 2. Routine / non-owner-direct worker start must NOT receive ownerDirect
			lifecycle.ensureAgent({ agentId: "bot-routine", role: "implementer", resumeContext });
			const routine = lifecycle.prepare(
				{
					instructions: "Run routine check",
					executionContract: contract,
					requiredCapabilities: [],
				},
				"bot-routine",
			);
			bindTestGrant(lifecycle, routine.attempt, now);
			const routineLease = lifecycle.ledger.start(routine.attempt.attemptId, 60_000);
			lifecycle.finish(
				{
					schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
					resultId: "res-routine-blocked",
					objectiveId: lifecycle.getTaskRuntimeSnapshot().tasks[routine.attempt.taskId]!.task.objectiveId,
					taskId: routine.attempt.taskId,
					attemptId: routine.attempt.attemptId,
					leaseId: routineLease.leaseId,
					fencingToken: routineLease.fencingToken,
					status: "blocked",
					reasonCode: "blocked",
					summary: "Needs parent review",
					artifacts: [],
					evidence: [],
					errors: [],
					usage: { wallClockMs: 1, toolCalls: 0 },
					createdAt: "2026-12-03T00:00:03.000Z",
				},
				{ notify: false },
			);

			// 3. prepareAgentTurn keyed replay enforces ownerDirect identity and rejects mismatch
			const nextDirect = lifecycle.prepareAgentTurn({
				agentId: "bot-direct",
				instructions: "Follow up owner direct",
				controlMessageId: "msg-od-1",
				ownerDirect: true,
			});
			expect(nextDirect.created).toBe(true);
			expect(nextDirect.record.ownerDirect).toBe(true);
			expect(() =>
				lifecycle.prepareAgentTurn({
					agentId: "bot-direct",
					instructions: "Follow up owner direct",
					controlMessageId: "msg-od-1",
				}),
			).toThrow("conflicting dispatch evidence");
			bindTestGrant(lifecycle, nextDirect.attempt, now);
			const nextDirectLease = lifecycle.ledger.start(nextDirect.attempt.attemptId, 60_000);
			lifecycle.finish(
				{
					schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
					resultId: "res-direct-failed",
					objectiveId: lifecycle.getTaskRuntimeSnapshot().tasks[nextDirect.attempt.taskId]!.task.objectiveId,
					taskId: nextDirect.attempt.taskId,
					attemptId: nextDirect.attempt.attemptId,
					leaseId: nextDirectLease.leaseId,
					fencingToken: nextDirectLease.fencingToken,
					status: "failed",
					reasonCode: "unparseable_output",
					summary: "Crash",
					artifacts: [],
					evidence: [],
					errors: [],
					usage: { wallClockMs: 1, toolCalls: 0 },
					createdAt: "2026-12-03T00:00:04.000Z",
				},
				{ notify: false },
			);

			// Reopen fresh WorkerLifecycle from storage (zero sideband custom entries)
			const reopened = new WorkerLifecycle({
				orchestrationHome,
				sessionId,
				now: () => Date.parse(now),
			});
			const pending = reopened.getPendingTerminalNotifications();
			const replayedDirect = pending.find((n) => n.record.attemptId === direct.attempt.attemptId)!;
			const replayedFailedDirect = pending.find((n) => n.record.attemptId === nextDirect.attempt.attemptId)!;
			const replayedRoutine = pending.find((n) => n.record.attemptId === routine.attempt.attemptId)!;
			expect(replayedDirect.record.ownerDirect).toBe(true);
			expect(replayedFailedDirect.record.ownerDirect).toBe(true);
			expect(replayedRoutine.record.ownerDirect).toBeUndefined();

			const coordinator = new WorkerNotificationCoordinator({
				timers: SYSTEM_TIMER_PORT,
				isReady: () => false,
				getWorkerRecords: () => [],
				emitStatus: vi.fn(),
				notify: vi.fn(async () => {}),
				warn: vi.fn(),
				markDurableDelivered: vi.fn(),
			});
			coordinator.recordTerminal(replayedDirect.record, replayedDirect.notificationId);
			coordinator.recordTerminal(replayedFailedDirect.record, replayedFailedDirect.notificationId);
			coordinator.recordTerminal(replayedRoutine.record, replayedRoutine.notificationId);
			const [directOutstanding, failedOutstanding, routineOutstanding] = coordinator.getOutstandingRecords();
			expect(directOutstanding?.ownerDirect).toBe(true);
			expect(failedOutstanding?.ownerDirect).toBe(true);
			expect(routineOutstanding?.ownerDirect).toBeUndefined();
			coordinator.dispose();

			const wakes: boolean[] = [];
			const handoffs: string[] = [];
			let leaseSeq = 0;
			const handoffCheck = new ForegroundTerminalHandoffController({
				foreground: {
					acquireSubmission: async () => ({ id: `l-${++leaseSeq}` }),
					releaseSubmission: vi.fn(),
				} as never,
				isDisposed: () => false,
				getGoalStateSnapshot: () => undefined,
				getTaskRuntimeSnapshot: () => reopened.getTaskRuntimeSnapshot(),
				startCustomMessageTurn: async (message) => {
					wakes.push(true);
					handoffs.push(String(message.content));
					return { completion: Promise.resolve() };
				},
				enqueueCustomMessageTurn: vi.fn(async () => {}),
				sendCustomMessage: vi.fn(async () => {
					wakes.push(false);
				}),
				flushOwnerItems: vi.fn(async () => {}),
				warn: vi.fn(),
			});
			await handoffCheck.notifyWorkers([directOutstanding!]);
			await handoffCheck.notifyWorkers([failedOutstanding!]);
			await handoffCheck.notifyWorkers([routineOutstanding!]);
			expect(wakes).toEqual([false, true, true]);
			expect(handoffs[0]).toContain('Transcript agentId="bot-direct"');
			expect(handoffs[1]).toContain('Transcript agentId="bot-routine"');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("preserves ownerDirect in WorkerRecoveryCoordinator.recoveredRequest for idle mailbox promotion and reopened nonterminal attempts", () => {
		const dir = mkdtempSync(path.join(tmpdir(), "pi-bot-recovered-req-"));
		const now = "2026-12-03T00:00:00.000Z";
		const sessionId = "sess-recovered-req";
		const orchestrationHome = ownerOrchestrationHome(dir);
		try {
			const contract = fixtureExecutionContract(now);
			const lifecycle = new WorkerLifecycle({
				orchestrationHome,
				sessionId,
				now: () => Date.parse(now),
			});
			const resumeContext = {
				provider: "pi" as const,
				sessionId,
				cwd: "/workspace",
				resourceProfileNames: [],
				contextPointers: [],
			};
			lifecycle.ensureAgent({ agentId: "bot-direct", role: "implementer", resumeContext });
			const initial = lifecycle.prepare(
				{
					instructions: "Initial owner direct work",
					executionContract: contract,
					requiredCapabilities: [],
					ownerDirect: true,
				},
				"bot-direct",
			);
			bindTestGrant(lifecycle, initial.attempt, now);
			const initialLease = lifecycle.ledger.start(initial.attempt.attemptId, 60_000);
			lifecycle.finish(
				{
					schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
					resultId: "res-init",
					objectiveId: lifecycle.getTaskRuntimeSnapshot().tasks[initial.attempt.taskId]!.task.objectiveId,
					taskId: initial.attempt.taskId,
					attemptId: initial.attempt.attemptId,
					leaseId: initialLease.leaseId,
					fencingToken: initialLease.fencingToken,
					status: "completed",
					reasonCode: "done",
					summary: "Initial turn done",
					artifacts: [],
					evidence: [],
					errors: [],
					usage: { wallClockMs: 1, toolCalls: 0 },
					createdAt: "2026-12-03T00:00:01.000Z",
				},
				{ notify: false },
			);

			// Idle mailbox promotion while still queued
			const promoted = lifecycle.prepareAgentTurn({
				agentId: "bot-direct",
				instructions: "Queued owner follow-up",
				controlMessageId: "msg-od-queued",
				ownerDirect: true,
			});
			const makeRecovery = (lc: WorkerLifecycle) =>
				new WorkerRecoveryCoordinator({
					timers: SYSTEM_TIMER_PORT,
					lifecycle: lc,
					scheduler: { enqueue: vi.fn() },
					recoverWriteReservations: vi.fn(),
					publishTerminalRecord: vi.fn(),
					dispatchVerification: vi.fn(() => ({ started: false, skipReason: "unused" })),
					recoverTaskBearingMailboxTurns: vi.fn(),
					recoverSessionRootReplies: vi.fn(),
					warn: vi.fn(),
				});
			const liveRecovered = makeRecovery(lifecycle).recoveredRequest(promoted.attempt);
			expect(liveRecovered.ownerDirect).toBe(true);

			// Non-owner-direct attempt must remain unmarked
			lifecycle.ensureAgent({ agentId: "bot-routine", role: "implementer", resumeContext });
			const routine = lifecycle.prepare(
				{
					instructions: "Queued routine work",
					executionContract: contract,
					requiredCapabilities: [],
				},
				"bot-routine",
			);
			expect(makeRecovery(lifecycle).recoveredRequest(routine.attempt).ownerDirect).toBeUndefined();

			// Reopen fresh storage while both queued nonterminal attempts await dispatch
			const reopened = new WorkerLifecycle({
				orchestrationHome,
				sessionId,
				now: () => Date.parse(now),
			});
			const snapshot = reopened.getTaskRuntimeSnapshot();
			const reopenedDirect = snapshot.attempts[promoted.attempt.attemptId]!;
			const reopenedRoutine = snapshot.attempts[routine.attempt.attemptId]!;
			expect(makeRecovery(reopened).recoveredRequest(reopenedDirect).ownerDirect).toBe(true);
			expect(makeRecovery(reopened).recoveredRequest(reopenedRoutine).ownerDirect).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
