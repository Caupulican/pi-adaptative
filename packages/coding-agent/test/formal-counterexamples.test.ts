import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Api, type AssistantMessage, createEmptyUsage, type Model } from "@caupulican/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PromptOptions } from "../src/core/agent-session-contracts.ts";
import { queueInBotInbox } from "../src/core/bots/bot-inbox-send.ts";
import { LinkedSessionNotices } from "../src/core/bots/bot-link-notices.ts";
import { BotOwnerError } from "../src/core/bots/bot-owner-error.ts";
import { BotSessionHost } from "../src/core/bots/bot-session-host.ts";
import { type BotSender, type BotSessionHostPorts, inboxSender } from "../src/core/bots/bot-session-host-ports.ts";
import type { BotSessionEntry } from "../src/core/bots/bot-session-load.ts";
import { ownBotSessionKey } from "../src/core/bots/bot-session-profile.ts";
import { UnrecordedBotStops, writeOwnerStop } from "../src/core/bots/bot-stop.ts";
import {
	createOwnerMeteredMoveGate,
	readBatchOutcome,
	settleOwnerReplyUsd,
} from "../src/core/channels/batch-outcome.ts";
import { ChannelJournal } from "../src/core/channels/channel-journal.ts";
import { readChannelReply } from "../src/core/channels/channel-message.ts";
import {
	reconcileDeadAndLandedAcceptedBatches,
	type SupervisedOwnerRunLike,
	superviseRecoverableOwnerBatches,
} from "../src/core/channels/channel-outbox-helpers.ts";
import { resolveChannelPolicies } from "../src/core/channels/channel-policy.ts";
import { OWNER_CHANNEL_REVOCATION_TYPE, type OwnerQuotaAllowance } from "../src/core/channels/owner-channel-types.ts";
import { routeLateAnswers } from "../src/core/channels/owner-late-answers.ts";
import { OwnerMeteredMoves, type OwnerMoveRun } from "../src/core/channels/owner-metered-moves.ts";
import { CacheCustody } from "../src/core/context/cache-custody.ts";
import { PersistentBotTeamStore } from "../src/core/delegation/persistent-bot-team-store.ts";
import { OWNER_STOPPED_REASON, WHOLE_FLEET_STOP_SCOPE } from "../src/core/delegation/worker-fleet-stop.ts";
import { BackgroundToolTaskController } from "../src/core/execution/background-tool-task-controller.ts";
import { DecisionLedgerStore } from "../src/core/operator-projection/decision-ledger-store.ts";
import { ORDINARY_WORK_CONTINUATION_TYPE } from "../src/core/orchestration/ordinary-work-policy.ts";
import { OrdinaryWorkController } from "../src/core/ordinary-work-controller.ts";
import { resumeRecoveredOrdinaryWork } from "../src/core/ordinary-work-resume.ts";
import { OwnerChannelSession } from "../src/core/owner-channel-session.ts";
import { UsageResetResume } from "../src/core/provider-admission/usage-reset-resume.ts";
import { ownerChannelTurnOrigin, RunTurnOrigin } from "../src/core/turn-origin.ts";
import { SYSTEM_TIMER_PORT, SYSTEM_TIMER_SOURCE } from "../src/core/util/timer-port.ts";
import type { BackgroundToolCallCompletion, BackgroundToolCallContext } from "../src/kernel/loop-config.ts";
import type { OwnerInputId } from "../src/kernel/owner-input-ledger.ts";
import { stampOwnerInput } from "../src/kernel/owner-input-stamp.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { stampTurnOrigin } from "../src/kernel/turn-origin-stamp.ts";
import { latestUsageWake } from "../src/kernel/usage-wake-record.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
	const dir = mkdtempSync(path.join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

const fixtureModel: Model<Api> = {
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://unused.invalid",
	id: "fixture-model",
	name: "Fixture Model",
	input: ["text"],
	reasoning: true,
	contextWindow: 128_000,
	maxTokens: 4_096,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function createBotHostTestFixture(options?: { readonly acceptPrompt?: boolean }) {
	const dir = createTempDir("pi-bot-give-");
	const warnings: string[] = [];
	const store = new PersistentBotTeamStore(dir);
	const bot = store.createBotIfAbsent({
		agentId: "helper-bot",
		displayName: "Helper Bot",
		provider: fixtureModel.provider,
		modelId: fixtureModel.id,
		canWrite: false,
		leader: false,
		createdBy: "root",
	});
	const sender: BotSender = {
		cwd: () => dir,
		settings: () => ({ settings: {} as never, release: () => {} }),
		hostSessionId: () => "root-session-1",
		hostKeepsFile: () => false,
		warn: (message) => warnings.push(message),
		reportUsage: () => ({ status: "persisted" }) as never,
		chargesHeld: async () => ({ totalUsd: 0, entryIds: [] }) as never,
		chargesPersisted: () => () => {},
	};
	const ports: BotSessionHostPorts = {
		agentDir: () => dir,
		sender: () => sender,
		senderIn: () => sender,
		store: () => store,
		modelRegistry: () =>
			({ find: () => fixtureModel, hasConfiguredAuth: () => true, isUsingSubscription: () => false }) as never,
		systemOne: () => ({}) as never,
		timers: () => SYSTEM_TIMER_SOURCE,
		warn: (message) => warnings.push(message),
		modelRefusal: () => undefined,
		spendCeilings: () => [],
		usageRules: () => ({}) as never,
		hostKind: () => "session",
	};
	const host = new BotSessionHost(ports, {
		unrecorded: new UnrecordedBotStops(dir),
		links: new LinkedSessionNotices(),
		notMoved: new Set(),
	});

	let resolveTurnEnding!: () => void;
	const turnEnding = new Promise<void>((resolve) => {
		resolveTurnEnding = resolve;
	});
	const promptSpy = vi.fn(async (_text: string, promptOptions?: PromptOptions) => {
		if (options?.acceptPrompt) promptOptions?.preflightResult?.(true);
	});
	const sessionManager = SessionManager.inMemory(ownerSessionStorageRoots(dir), dir);
	const entry: BotSessionEntry = {
		agentId: bot.agentId,
		session: {
			sessionId: sessionManager.getSessionId(),
			model: fixtureModel,
			messages: [],
			deliverablePendingMessageCount: 0,
			isStreaming: false,
			isPreparingSubmission: false,
			getSessionWorkState: () => ({
				busy: false,
				busyBesideWorkers: false,
				hasRunningWorker: false,
				workerLanes: { kind: "none" },
			}),
			getGoalStateSnapshot: () => undefined,
			saveGoalStateSnapshot: () => "saved",
			backgroundLanes: {
				ownWatches: () => ({
					subscribe: () => () => {},
					endArmedByStop: () => ({ ended: 0, settled: 0 }),
				}),
				cancelOwnFleet: () => ({ remote: [], managed: [], failed: [], stopped: 0 }),
			},
			abort: async () => {},
			disposeAndWait: async () => {},
			prompt: promptSpy,
		} as never,
		sessionManager: sessionManager as never,
		lock: { release: async () => {} } as never,
		releaseSettings: () => {},
		stateWriter: { publish: () => {}, clear: () => {} } as never,
		modelRef: `${fixtureModel.provider}/${fixtureModel.id}`,
		sender,
		builtFor: sender,
		cwd: dir,
		profileKey: ownBotSessionKey(bot),
		spendBudget: {},
		unsubscribe: () => {},
		inFlight: 0,
		turnEnding,
		turnSince: undefined,
		recheckWhenIdle: false,
		turns: { ended: async () => {}, close: () => {} } as never,
		meteredSpendOf: () => 0,
		meteredRuns: () => ({ totalUsd: 0, entries: [] }) as never,
		idleTimer: undefined,
	};
	(host as unknown as { entries: Map<string, BotSessionEntry> }).entries.set(bot.agentId, entry);
	return { host, bot, entry, sender, promptSpy, resolveTurnEnding, warnings, dir };
}

describe("formal counterexample regressions", () => {
	it("preserves sibling-lane reasoning sanction tokens across intervening lane classify calls", () => {
		const custody = new CacheCustody();
		// Lane A establishes "high" as its baseline sent level.
		expect(custody.admitReasoning(undefined, "lane-a", "high", "high", () => false)).toBe("high");
		expect(custody.classify({ lane: "lane-a", reasoning: "high", prefixIntact: "unknown" })).toEqual({
			classification: "first",
		});

		// Owner changes reasoning on lane-a to "low" before snapshot/classify, then that request aborts.
		expect(custody.admitReasoning(undefined, "lane-a", "low", "low", () => false)).toBe("low");

		// Intervening request on sibling lane-b must NOT delete lane-a's scoped token.
		expect(custody.classify({ lane: "lane-b", reasoning: "medium", prefixIntact: "unknown" })).toEqual({
			classification: "first",
		});

		// Switching back to lane-a keeps adjusted === state.sent ("low") and consumes its preserved token.
		expect(custody.admitReasoning(undefined, "lane-a", "low", "low", () => false)).toBe("low");
		expect(custody.classify({ lane: "lane-a", reasoning: "low", prefixIntact: true })).toMatchObject({
			classification: "sanctioned",
			kind: "reasoning",
		});

		// Unscoped conversation-wide tokens are still consumed on the very next classify call.
		custody.sanction("date", "cold moment");
		expect(custody.classify({ lane: "lane-b", reasoning: "medium", prefixIntact: false })).toMatchObject({
			classification: "sanctioned",
			kind: "date",
		});
		expect(custody.classify({ lane: "lane-b", reasoning: "medium", prefixIntact: false })).toMatchObject({
			classification: "unsanctioned",
		});
	});

	it("reserves BotSessionHost inFlight across turnEnding and refuses prompt submission after close", async () => {
		const { host, bot, entry, promptSpy, resolveTurnEnding } = createBotHostTestFixture();

		const pendingDeliver = host.deliver(bot.agentId, "next step", { mode: "follow_up", showsWaits: false }, "owner");
		// Yield microtasks so deliver() clears open() and enters give() before await entry.turnEnding.
		for (let i = 0; i < 10 && entry.inFlight === 0; i++) await Promise.resolve();
		expect(entry.inFlight).toBe(1);
		expect(host.isActive(bot.agentId)).toBe(true);

		const stopPromise = host.stop();
		await Promise.resolve();
		resolveTurnEnding();

		await expect(pendingDeliver).rejects.toBeInstanceOf(BotOwnerError);
		await stopPromise;
		expect(promptSpy).not.toHaveBeenCalled();
		expect(entry.inFlight).toBe(0);
	});

	it("fences BotSessionHost deliveries awaiting turnEnding during targeted interrupt() while keeping later deliveries eligible", async () => {
		const { host, bot, entry, promptSpy, resolveTurnEnding, warnings } = createBotHostTestFixture({
			acceptPrompt: true,
		});

		const waitingDeliver = host.deliver(
			bot.agentId,
			"stale before stop",
			{ mode: "follow_up", showsWaits: false },
			"owner",
		);
		for (let i = 0; i < 10 && entry.inFlight === 0; i++) await Promise.resolve();
		expect(entry.inFlight).toBe(1);

		const stopResult = host.interrupt(bot.agentId);
		expect(stopResult.stopped).toBe(true);
		expect(warnings).toEqual([]);

		const subsequentDeliver = host.deliver(
			bot.agentId,
			"fresh after stop",
			{ mode: "follow_up", showsWaits: false },
			"owner",
		);
		await expect(subsequentDeliver).resolves.toMatchObject({ agentId: bot.agentId });
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(promptSpy.mock.calls[0]?.[0]).toBe("fresh after stop");

		resolveTurnEnding();

		await expect(waitingDeliver).rejects.toBeInstanceOf(BotOwnerError);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(warnings).toEqual([]);
		await vi.waitFor(() => expect(entry.inFlight).toBe(0));
	});

	it("fences late settle and settleRejected writes after BackgroundToolTaskController.shutdown exits", async () => {
		for (const rejectLate of [false, true]) {
			const persistSpy = vi.fn();
			const artifactStoreSpy = vi.fn(() => undefined);
			const notifySpy = vi.fn();
			const controller = new BackgroundToolTaskController({
				getSessionId: () => "sess-1",
				getArtifactStore: artifactStoreSpy,
				persist: persistSpy,
				notifyTerminal: notifySpy,
				timers: SYSTEM_TIMER_PORT,
				cancelGraceMs: 10,
			});

			let resolveCompletion!: (value: BackgroundToolCallCompletion) => void;
			let rejectCompletion!: (error: unknown) => void;
			const completion = new Promise<BackgroundToolCallCompletion>((resolve, reject) => {
				resolveCompletion = resolve;
				rejectCompletion = reject;
			});

			const handoffContext: BackgroundToolCallContext = {
				trigger: "requested",
				elapsedMs: 0,
				completion,
				cancel: () => {
					// Intentionally ignore cancellation past cancelGraceMs.
				},
				requestId: "req-1" as never,
				assistantMessage: { role: "assistant", content: [], timestamp: 1 } as never,
				toolCall: { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "sleep 10" } },
				args: { command: "sleep 10" },
				context: { systemPrompt: "", messages: [] },
			};

			const handoff = controller.handoff(handoffContext);
			expect(handoff).toBeDefined();
			expect(persistSpy).toHaveBeenCalledTimes(1);

			await expect(controller.shutdown()).rejects.toThrow("Background tool execution settlement failed");
			persistSpy.mockClear();
			artifactStoreSpy.mockClear();
			notifySpy.mockClear();

			if (rejectLate) rejectCompletion(new Error("late failure after disposal"));
			else {
				resolveCompletion({
					toolCall: handoffContext.toolCall,
					isError: false,
					result: {
						content: [{ type: "text", text: "late output" }],
						details: {
							piToolInvocation: {
								version: 1,
								requestId: handoffContext.requestId,
								execution: "completed",
								operationStatus: "success",
								postprocessingFailures: [],
							},
						},
					},
				});
			}

			// Await definitive execution settlement instead of a fixed timer delay.
			await controller.settleExecutions();
			await Promise.resolve();
			expect(persistSpy).not.toHaveBeenCalled();
			expect(artifactStoreSpy).not.toHaveBeenCalled();
			expect(notifySpy).not.toHaveBeenCalled();
		}
	});

	it("resumes late-owed owner work through resumeRecoveredOrdinaryWork while keeping live/full tool gates closed", async () => {
		const dir = createTempDir("pi-late-owed-m1-");
		const ledger = new DecisionLedgerStore({ databasePath: path.join(dir, "decisions.sqlite") });
		try {
			const roots = ownerSessionStorageRoots(dir);
			const manager = SessionManager.create(dir, roots);
			const origin = ownerChannelTurnOrigin({ channel: "telegram", ref: "batch-late-1" });
			const opening = { role: "user" as const, content: "Finish late work", timestamp: 1 };
			const inputId = "prompt:late-1" as OwnerInputId;
			stampOwnerInput(opening, inputId);
			stampTurnOrigin(opening, origin);
			const openingEntryId = manager.appendMessage(opening);

			const work = new OrdinaryWorkController({
				getSessionManager: () => manager,
				getStore: () => ledger.ordinaryWork,
				isEnabled: () => true,
			});
			const enrolled = work.noteOwnerInput({ id: inputId, entryId: openingEntryId, message: opening })!;
			work.checkpoint(enrolled, { status: "unverified", reason: "process_interrupted" });

			let releasePrompt!: () => void;
			const promptDispatched = new Promise<void>((resolve) => {
				releasePrompt = resolve;
			});
			const resumedPrompts: unknown[] = [];
			let activeRunAuthorized: (() => boolean) | undefined;
			const turnOrigin = new RunTurnOrigin();
			const foreground = {
				turnOrigin,
				wakeIdleWaiters: () => {},
				acquireSubmission: async () => ({ id: "lease-late-1", signal: new AbortController().signal }),
				beginTurnPreparation: () => {},
				getTranscriptTail: () => undefined,
				assertSubmissionCurrent: () => {},
				ownsSubmission: () => true,
				releaseSubmission: () => {},
				abortSubmission: () => {},
				abortRetry: () => {},
				currentRunAuthorized: () => activeRunAuthorized,
				assertRunAuthorized: () => {
					if (activeRunAuthorized?.() === false) throw new Error("Foreground run authority is no longer active.");
				},
				runAgentPrompt: async (
					msg: unknown,
					_lease: unknown,
					_sig: unknown,
					_onD: unknown,
					isAuth?: () => boolean,
				) => {
					activeRunAuthorized = isAuth;
					resumedPrompts.push(msg);
					releasePrompt();
				},
			};

			let ownerChannel!: OwnerChannelSession;
			ownerChannel = new OwnerChannelSession(
				{
					prompt: async () => {},
					ordinaryWork: work,
					restoreOrdinaryWorkAfterResume: () =>
						resumeRecoveredOrdinaryWork(
							work,
							foreground as never,
							{
								decideOrdinaryWorkStop: async () => ({
									summary: "Finish late answer",
									responseMode: "answer_only",
								}),
							} as never,
							{ manager, ownerChannel, warn: vi.fn() },
						),
					agent: { subscribe: () => () => {}, abort: () => {} },
					getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
					emitHostWarning: () => {},
					modelRegistry: { find: () => undefined } as never,
					holdMeteredMoves: () => () => {},
				},
				() => foreground as never,
				() => {},
				() => manager,
				() => false,
				() => ({ kind: "unknown", cause: "noReader", subscription: false }),
				() => [],
			);

			const journal = new ChannelJournal(dir, "telegram");
			const now = 10_000;
			journal.update(now, (state) => {
				state.holder = { sessionId: manager.getSessionId(), pid: process.pid };
				state.batches.push({
					id: "batch-late-1",
					owner: true,
					sessionId: manager.getSessionId(),
					ownerSessionId: manager.getSessionId(),
					senderDigest: "sender-1",
					conversationKey: "conv-1",
					address: "addr-1",
					eventDigests: ["ev-1"],
					allowlisted: true,
					state: "replied",
					acceptedAt: now - 5_000,
					lateAnswerAfter: "ans-1",
				});
			});
			const resolved = resolveChannelPolicies([
				{ telegram: { mode: "explicit", ownerSenders: ["12345"], ownerAuthority: "full" } },
			]).get("telegram");
			if (resolved?.kind !== "policy") throw new Error("expected explicit telegram policy");
			const policy = resolved.policy;
			const ownerRuns = new Map<string, SupervisedOwnerRunLike>();
			const resumeSpy = vi.spyOn(ownerChannel, "resumeRecoverableBatch");
			let ownerLive = true;

			superviseRecoverableOwnerBatches({
				name: "telegram",
				policy,
				journal,
				sessionId: manager.getSessionId(),
				expectedHolder: { sessionId: manager.getSessionId(), pid: process.pid },
				now,
				ownerRuns,
				source: {
					ownerDelivery: ownerChannel,
					getSessionManager: () => manager,
					getOwnerSessionManager: () => manager,
				},
				ownerLive: () => () => ownerLive,
				hasRoom: () => true,
				perTurnLimitUsd: policy.ownerMaxUsdPerTurn,
				onUsage: () => {},
				onStarted: () => {},
				onStop: () => {},
			});

			expect(resumeSpy).toHaveBeenCalledTimes(1);
			expect(ownerRuns.has("batch-late-1")).toBe(true);
			await promptDispatched;
			expect(resumedPrompts).toHaveLength(1);
			expect(ownerChannel.isOwnerChannelRecoverable(origin)).toBe(true);
			expect(ownerChannel.isOwnerChannelLive(origin)).toBe(false);
			expect(ownerChannel.isOwnerChannelFull(origin)).toBe(false);
			expect(ownerChannel.ownerChannelSender(origin)).toBeUndefined();

			// Second supervisor scan skips the already-supervised batch rather than re-dispatching.
			superviseRecoverableOwnerBatches({
				name: "telegram",
				policy,
				journal,
				sessionId: manager.getSessionId(),
				expectedHolder: { sessionId: manager.getSessionId(), pid: process.pid },
				now: now + 100,
				ownerRuns,
				source: {
					ownerDelivery: ownerChannel,
					getSessionManager: () => manager,
					getOwnerSessionManager: () => manager,
				},
				ownerLive: () => () => ownerLive,
				hasRoom: () => true,
				perTurnLimitUsd: policy.ownerMaxUsdPerTurn,
				onUsage: () => {},
				onStarted: () => {},
				onStop: () => {},
			});
			expect(resumeSpy).toHaveBeenCalledTimes(1);

			// Dropping owner liveness surfaces refusal via activeRunAuthorized.
			ownerLive = false;
			expect(ownerChannel.isOwnerChannelRecoverable(origin)).toBe(false);
			expect(() => foreground.assertRunAuthorized()).toThrow("Foreground run authority is no longer active.");
		} finally {
			ledger.close();
		}
	});

	it("preserves historic metered spend after a failed quota write, restart onto subscription, and mixed activity", () => {
		const dir = createTempDir("pi-m2-metered-restart-");
		const roots = ownerSessionStorageRoots(dir);
		const manager = SessionManager.create(dir, roots);
		const sessionId = manager.getSessionId();
		const journal = new ChannelJournal(dir, "telegram");
		const resolved = resolveChannelPolicies([
			{ telegram: { mode: "explicit", ownerSenders: ["12345"], ownerMaxUsdPerTurn: 0.5, ownerMaxUsdPerDay: 1 } },
		]).get("telegram");
		if (resolved?.kind !== "policy") throw new Error("expected explicit telegram policy");
		const policy = resolved.policy;
		const now = 50_000;
		journal.update(now, (state) => {
			state.batches.push({
				id: "batch-m2",
				owner: true,
				quota: true,
				sessionId,
				pid: 999_999_999,
				ownerSessionId: sessionId,
				senderDigest: "sender-1",
				conversationKey: "conv-1",
				address: "addr-1",
				eventDigests: ["ev-1"],
				allowlisted: true,
				state: "accepted",
				acceptedAt: now,
			});
		});

		const ownerRuns = new Map<string, OwnerMoveRun>([["batch-m2", { name: "telegram", accepted: true }]]);
		const failingJournal = {
			path: journal.path,
			read: () => journal.read(),
			update: () => {
				throw new Error("simulated journal write failure");
			},
		} as unknown as ChannelJournal;
		const moves = new OwnerMeteredMoves({
			runs: ownerRuns,
			policy: () => policy,
			journal: () => failingJournal,
			sessionId: () => sessionId,
			started: () => true,
			now: () => now,
			warn: () => {},
		});
		const gate = createOwnerMeteredMoveGate(
			moves,
			ownerRuns,
			() => journal,
			() => manager,
		);
		expect(gate.reserve("charge")).toBe(true);
		expect(gate.reserve("charge")).toBe(true);
		expect(ownerRuns.get("batch-m2")?.metered).toBe(true);
		expect(journal.read().result.batches[0]?.quota).toBe(true);

		const opening = { role: "user" as const, content: "Switch to metered then crash", timestamp: now };
		stampTurnOrigin(opening, ownerChannelTurnOrigin({ channel: "telegram", ref: "batch-m2" }));
		const openId = manager.appendMessage(opening);
		manager.appendRequestSnapshot({
			requestId: "req-metered-1",
			reason: "initial",
			api: "anthropic-messages",
			provider: "anthropic",
			modelId: "claude-metered",
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [openId],
			metered: true,
		});
		const toolUseAssistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "a.ts" } }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-metered",
			usage: {
				...createEmptyUsage(),
				cost: { ...createEmptyUsage().cost, output: 0.04, total: 0.04 },
			},
			stopReason: "toolUse",
			timestamp: now + 10,
		};
		manager.appendMessage(toolUseAssistant);

		// Crash before completion: waiting adoption keeps quota: true on disk.
		journal.update(now + 20, (state) => {
			reconcileDeadAndLandedAcceptedBatches({
				name: "telegram",
				state,
				sessionId,
				now: now + 20,
				batchMayAnswer: () => false,
				source: {
					ownerDelivery: {
						holdsForeground: () => true,
						isAnsweringBatch: () => false,
						isBatchInActiveRun: () => false,
						isBatchRevoked: () => false,
						hasRecoverableBatch: () => true,
					},
					getSessionManager: () => manager,
					getOwnerSessionManager: () => manager,
				},
			});
		});
		expect(journal.read().result.batches[0]?.recovering).toBe(true);
		expect(journal.read().result.batches[0]?.quota).toBe(true);

		// Restart onto a subscription model (no volatile run.metered flag).
		manager.appendRequestSnapshot({
			requestId: "req-sub-2",
			reason: "resume",
			api: "anthropic-messages",
			provider: "anthropic",
			modelId: "claude-sub",
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [openId],
			metered: false,
		});
		const finalAssistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Finished on subscription" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sub",
			usage: {
				...createEmptyUsage(),
				cost: { ...createEmptyUsage().cost, output: 0.06, total: 0.06 },
			},
			stopReason: "stop",
			timestamp: now + 30,
		};
		manager.appendMessage(finalAssistant);

		const outcome = readBatchOutcome(
			{
				getSessionManager: () => manager,
				getOwnerSessionManager: () => manager,
				getModelRegistry: () => ({
					find: () => undefined,
					isUsingSubscription: (m) => m.id === "claude-sub",
				}),
			},
			"telegram",
			journal.read().result.batches[0]!,
			now + 40,
		);
		expect(outcome).toMatchObject({ kind: "answered", usd: 0.04, meteredEvidence: "recorded" });
		expect(settleOwnerReplyUsd(journal.read().result.batches[0]!, true, undefined, outcome)).toBe(0.04);

		// Purely mixed metered + subscription branch evidence preserves metered spend even without the custom entry.
		expect(settleOwnerReplyUsd({ quota: true }, true, undefined, { usd: 0.04, meteredEvidence: "mixed" })).toBe(0.04);

		// Purely quota-covered turn without metered provenance settles at $0.
		expect(settleOwnerReplyUsd({ quota: true }, true, undefined, { usd: 0.06 })).toBe(0);
	});

	it("preserves paid-only recovered answer spend without branch marker or second subscription request (M2)", () => {
		const dir = createTempDir("pi-m2-paid-only-");
		const roots = ownerSessionStorageRoots(dir);
		const manager = SessionManager.create(dir, roots);
		const sessionId = manager.getSessionId();
		const journal = new ChannelJournal(dir, "telegram");
		const now = 60_000;
		journal.update(now, (state) => {
			state.batches.push({
				id: "batch-m2-paid-only",
				owner: true,
				quota: true,
				sessionId,
				pid: 999_999_999,
				ownerSessionId: sessionId,
				senderDigest: "sender-1",
				conversationKey: "conv-1",
				address: "addr-1",
				eventDigests: ["ev-1"],
				allowlisted: true,
				state: "accepted",
				acceptedAt: now,
			});
		});

		// Metered move journal write AND branch marker append both failed; only the paid metered snapshot persisted.
		const opening = { role: "user" as const, content: "Paid answer before crash", timestamp: now };
		stampTurnOrigin(opening, ownerChannelTurnOrigin({ channel: "telegram", ref: "batch-m2-paid-only" }));
		const openId = manager.appendMessage(opening);
		manager.appendRequestSnapshot({
			requestId: "req-paid-only",
			reason: "initial",
			api: "anthropic-messages",
			provider: "anthropic",
			modelId: "claude-metered",
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [openId],
			metered: true,
		});
		const paidAnswer: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Answer already recorded on disk" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-metered",
			usage: {
				...createEmptyUsage(),
				cost: { ...createEmptyUsage().cost, output: 0.04, total: 0.04 },
			},
			stopReason: "stop",
			timestamp: now + 10,
		};
		manager.appendMessage(paidAnswer);

		// Crash before ordinary-work review finishes: pending review keeps outcome as waiting, adoption retains quota: true.
		journal.update(now + 20, (state) => {
			reconcileDeadAndLandedAcceptedBatches({
				name: "telegram",
				state,
				sessionId,
				now: now + 20,
				batchMayAnswer: () => false,
				source: {
					ownerDelivery: {
						holdsForeground: () => true,
						isAnsweringBatch: () => false,
						isBatchInActiveRun: () => false,
						isBatchRevoked: () => false,
						hasRecoverableBatch: () => true,
						hasPendingReplyReview: () => true,
					},
					getSessionManager: () => manager,
					getOwnerSessionManager: () => manager,
				},
			});
		});
		const recoveredBatch = journal.read().result.batches[0]!;
		expect(recoveredBatch.recovering).toBe(true);
		expect(recoveredBatch.quota).toBe(true);

		// Restart under subscription: ordinary-work review marks the stored answer fulfilled without a 2nd provider call.
		const outcome = readBatchOutcome(
			{
				getSessionManager: () => manager,
				getOwnerSessionManager: () => manager,
				ownerDelivery: {
					holdsForeground: () => false,
					isAnsweringBatch: () => false,
					isPendingReplyReview: () => false,
					hasPendingReplyReview: () => false,
					isInProcessSubmittedBatch: () => false,
				} as never,
			},
			"telegram",
			recoveredBatch,
			now + 30,
		);
		if (outcome.kind !== "answered") throw new Error(`Expected answered outcome, got ${outcome.kind}`);
		expect(outcome.usd).toBe(0.04);
		expect(outcome.meteredEvidence).toBe("snapshot");
		expect(settleOwnerReplyUsd(recoveredBatch, true, undefined, outcome)).toBe(0.04);

		// Live unrecovered in-process submission under mocked subscriptionAllowance still settles at $0 when unmetered.
		const liveOutcome = readBatchOutcome(
			{
				getSessionManager: () => manager,
				getOwnerSessionManager: () => manager,
				ownerDelivery: {
					holdsForeground: () => false,
					isAnsweringBatch: () => false,
					hasPendingReplyReview: () => false,
					isInProcessSubmittedBatch: () => true,
				},
			},
			"telegram",
			{ ...recoveredBatch, recovering: undefined },
			now + 30,
		);
		expect(settleOwnerReplyUsd({ quota: true }, true, undefined, liveOutcome)).toBe(0);
	});

	it("keeps restored usage-reset waits authorized for supervised authorityEnded batches while fencing unsupervised/revoked runs", async () => {
		const dir = createTempDir("pi-m1-usage-reset-");
		const ledger = new DecisionLedgerStore({ databasePath: path.join(dir, "decisions.sqlite") });
		try {
			const roots = ownerSessionStorageRoots(dir);
			const manager = SessionManager.create(dir, roots);
			const origin = ownerChannelTurnOrigin({ channel: "telegram", ref: "batch-ur-late" });
			const opening = { role: "user" as const, content: "Finish after usage reset", timestamp: 1 };
			const inputId = "prompt:ur-late" as OwnerInputId;
			stampOwnerInput(opening, inputId);
			stampTurnOrigin(opening, origin);
			const openId = manager.appendMessage(opening);

			const work = new OrdinaryWorkController({
				getSessionManager: () => manager,
				getStore: () => ledger.ordinaryWork,
				isEnabled: () => true,
			});
			const enrolled = work.noteOwnerInput({ id: inputId, entryId: openId, message: opening })!;
			work.checkpoint(enrolled, { status: "unverified", reason: "process_interrupted" });

			manager.appendCustomMessageEntry(ORDINARY_WORK_CONTINUATION_TYPE, "Continue after crash", false, {
				sessionId: manager.getSessionId(),
				openingEntryId: openId,
				generation: enrolled.generation + 1,
				revision: enrolled.revision + 1,
				responseMode: "answer_only",
			});
			manager.appendRequestSnapshot({
				requestId: "req-ur-1",
				reason: "resume",
				api: "anthropic-messages",
				provider: "anthropic",
				modelId: "claude-sub",
				effectiveConfigFingerprint: "cfg",
				systemFingerprint: "sys",
				toolsFingerprint: "tools",
				historyFingerprint: "hist",
				messageEntryIds: [openId],
				requestOwnerChannel: { channel: "telegram", ref: "batch-ur-late" },
			});
			const refusal: AssistantMessage = {
				role: "assistant",
				content: [],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sub",
				usage: createEmptyUsage(),
				stopReason: "error",
				errorMessage: "Rate limit exceeded. Please try again in 5 minutes.",
				timestamp: 1_000,
			};
			manager.appendMessage(refusal);

			const turnOrigin = new RunTurnOrigin();
			const foreground = {
				turnOrigin,
				abortSubmission: () => {},
				abortRetry: () => {},
			};
			const ownerChannel = new OwnerChannelSession(
				{
					prompt: async () => {},
					ordinaryWork: work,
					restoreOrdinaryWorkAfterResume: () => {},
					agent: { subscribe: () => () => {}, abort: () => {} },
					getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
					emitHostWarning: () => {},
					modelRegistry: { find: () => undefined } as never,
					holdMeteredMoves: () => () => {},
				},
				() => foreground as never,
				() => {},
				() => manager,
				() => false,
				() => ({ kind: "unknown", cause: "noReader", subscription: false }),
				() => [],
			);

			let ownerLive = true;
			// Without supervision in `runs`, scope refuses authorization (unsupervised live control).
			const unsupervisedScope = ownerChannel.restoredRefusalScope(refusal);
			expect(unsupervisedScope?.isAuthorized?.()).toBe(false);

			// Supervise as authorityEnded late-owed batch: tool/edge gates stay closed, usage-reset continuation stays authorized.
			expect(
				ownerChannel.resumeRecoverableBatch(
					{ channel: "telegram", ref: "batch-ur-late", senderDigest: "sender-1", full: true },
					() => ownerLive,
					{ authorityEnded: true },
				),
			).toBe(true);
			expect(ownerChannel.isOwnerChannelLive(origin)).toBe(false);
			expect(ownerChannel.isOwnerChannelFull(origin)).toBe(false);

			const subModel: Model<Api> = {
				...fixtureModel,
				api: "anthropic-messages",
				provider: "anthropic",
				id: "claude-sub",
			};
			let continuedWithAuth = false;
			let finished!: () => void;
			const wakeDone = new Promise<void>((resolve) => {
				finished = resolve;
			});
			const resume = new UsageResetResume({
				enabled: true,
				clock: { ...SYSTEM_TIMER_PORT, now: () => 1_000_000 },
				modelRegistry: {
					find: () => subModel,
					isUsingSubscription: () => true,
					getApiKeyAndHeaders: async () => ({
						ok: true,
						model: subModel,
						providerAccountKey: "sub-account",
						headers: {},
					}),
				},
				inRunRetryMaxMs: () => 0,
				modelExhaustion: () => undefined,
				transcript: {
					agent: { state: { model: subModel, messages: [opening, refusal] } },
					sessionManager: manager,
				},
				waitForIdle: async () => {},
				isDisposed: () => false,
				goals: () => ({ getState: () => undefined, resumeUsageLimitedGoal: () => false }),
				continueTurn: async (isCurrent, isAuthorized) => {
					continuedWithAuth = Boolean(isAuthorized?.()) && isCurrent();
					finished();
					return continuedWithAuth;
				},
				restoredRefusalScope: (msg) => ownerChannel.restoredRefusalScope(msg),
				warn: () => {},
			});
			expect(resume.restoreWait(undefined)).toBeDefined();
			await wakeDone;
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(continuedWithAuth).toBe(true);
			expect(latestUsageWake(manager)?.outcome).toBe("resumed");

			// Loss of liveness or durable revocation closes continuation authorization cleanly.
			ownerLive = false;
			expect(ownerChannel.restoredRefusalScope(refusal)?.isAuthorized?.()).toBe(false);
			ownerLive = true;
			manager.appendCustomEntry(OWNER_CHANNEL_REVOCATION_TYPE, {
				source: "host",
				channel: "telegram",
				ref: "batch-ur-late",
				reason: "owner_stopped",
			});
			expect(ownerChannel.restoredRefusalScope(refusal)?.isAuthorized?.()).toBe(false);
		} finally {
			ledger.close();
		}
	});

	it("fences BotSessionHost deliveries awaiting turnEnding on remote stop take while keeping post-stop inbox deliveries eligible (L1)", async () => {
		const { host, bot, entry, sender, promptSpy, resolveTurnEnding, warnings, dir } = createBotHostTestFixture({
			acceptPrompt: true,
		});

		const waitingDeliver = host.deliver(
			bot.agentId,
			"stale before remote stop",
			{ mode: "follow_up", showsWaits: false },
			"owner",
		);
		for (let i = 0; i < 10 && entry.inFlight === 0; i++) await Promise.resolve();
		expect(entry.inFlight).toBe(1);

		// Another host records a whole-bot stop and an eligible post-stop inbox message arrives after it.
		const unwritten = writeOwnerStop(
			dir,
			{
				agentId: bot.agentId,
				reasonCode: OWNER_STOPPED_REASON,
				from: { pid: process.pid + 999, cwd: dir },
				at: Date.now() - 1_000,
				scope: WHOLE_FLEET_STOP_SCOPE,
			},
			(msg) => warnings.push(msg),
		);
		expect(unwritten).toBeUndefined();
		queueInBotInbox(
			dir,
			bot.agentId,
			"post-stop inbox work",
			"follow_up",
			inboxSender(sender),
			entry.modelRef,
			false,
			"owner",
		);

		// Drain applies the remote stop first (advancing stopEpochs before draining), then runs post-stop inbox work.
		await (host as unknown as { inbox: { drain(id: string): Promise<void> } }).inbox.drain(bot.agentId);
		expect(warnings).toEqual([]);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(promptSpy.mock.calls[0]?.[0]).toBe("post-stop inbox work");

		resolveTurnEnding();
		await expect(waitingDeliver).rejects.toBeInstanceOf(BotOwnerError);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		await vi.waitFor(() => expect(entry.inFlight).toBe(0));
	});

	it("preserves paid-only truncated (stopReason=length) recovered spend through readChannelReply and settleOwnerReplyUsd (M2 Round 3)", () => {
		const dir = createTempDir("pi-m2-truncated-");
		const roots = ownerSessionStorageRoots(dir);
		const manager = SessionManager.create(dir, roots);
		const sessionId = manager.getSessionId();
		const journal = new ChannelJournal(dir, "telegram");
		const now = 70_000;
		journal.update(now, (state) => {
			state.batches.push({
				id: "batch-m2-truncated",
				owner: true,
				quota: true,
				sessionId,
				pid: 999_999_999,
				ownerSessionId: sessionId,
				senderDigest: "sender-1",
				conversationKey: "conv-1",
				address: "addr-1",
				eventDigests: ["ev-1"],
				allowlisted: true,
				state: "accepted",
				recovering: true,
				acceptedAt: now,
			});
		});

		const opening = { role: "user" as const, content: "Truncated paid answer before crash", timestamp: now };
		stampTurnOrigin(opening, ownerChannelTurnOrigin({ channel: "telegram", ref: "batch-m2-truncated" }));
		const openId = manager.appendMessage(opening);
		manager.appendRequestSnapshot({
			requestId: "req-paid-trunc",
			reason: "initial",
			api: "anthropic-messages",
			provider: "anthropic",
			modelId: "claude-metered",
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [openId],
			metered: true,
		});
		const truncatedPaidAnswer: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Partial paid response" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-metered",
			usage: {
				...createEmptyUsage(),
				cost: { ...createEmptyUsage().cost, output: 0.04, total: 0.04 },
			},
			stopReason: "length",
			timestamp: now + 10,
		};
		manager.appendMessage(truncatedPaidAnswer);

		const batch = journal.read().result.batches[0]!;
		const source = {
			getSessionManager: () => manager,
			getOwnerSessionManager: () => manager,
			ownerDelivery: {
				holdsForeground: () => false,
				isAnsweringBatch: () => false,
				hasPendingReplyReview: () => false,
				isInProcessSubmittedBatch: () => false,
			} as never,
		};
		const directOutcome = readBatchOutcome(source, "telegram", batch, now + 30);
		expect(directOutcome.kind).toBe("answered");

		const channelOutcome = readChannelReply(source, "telegram", batch, now + 30);
		if (channelOutcome.kind !== "answered") throw new Error(`Expected answered outcome, got ${channelOutcome.kind}`);
		expect(channelOutcome.truncated).toBe(true);
		expect(channelOutcome.text).toContain("Partial paid response");
		expect(channelOutcome.usd).toBe(0.04);
		expect(channelOutcome.meteredEvidence).toBe("snapshot");
		expect(Object.keys(channelOutcome)).not.toContain("meteredEvidence");
		expect(settleOwnerReplyUsd(batch, true, undefined, channelOutcome)).toBe(0.04);
	});

	it("preserves late-answer cursor and usage-reset custody across routeLateAnswers, exhausted subscription supervision, and restored wake (M1 Round 3)", async () => {
		const dir = createTempDir("pi-m1-round3-");
		const ledger = new DecisionLedgerStore({ databasePath: path.join(dir, "decisions.sqlite") });
		try {
			const roots = ownerSessionStorageRoots(dir);
			const manager = SessionManager.create(dir, roots);
			const sessionId = manager.getSessionId();
			const origin = ownerChannelTurnOrigin({ channel: "telegram", ref: "batch-m1-custody" });
			const opening = { role: "user" as const, content: "Check long work and reply", timestamp: 1 };
			const inputId = "prompt:m1-r3" as OwnerInputId;
			stampOwnerInput(opening, inputId);
			stampTurnOrigin(opening, origin);
			const openId = manager.appendMessage(opening);

			const work = new OrdinaryWorkController({
				getSessionManager: () => manager,
				getStore: () => ledger.ordinaryWork,
				isEnabled: () => true,
			});
			const enrolled = work.noteOwnerInput({ id: inputId, entryId: openId, message: opening })!;

			const interimAnswer: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "Working on it" }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sub",
				usage: createEmptyUsage(),
				stopReason: "stop",
				timestamp: 20,
			};
			const interimId = manager.appendMessage(interimAnswer);
			manager.appendCustomMessageEntry(ORDINARY_WORK_CONTINUATION_TYPE, "Continue final report", false, {
				sessionId,
				openingEntryId: openId,
				generation: enrolled.generation + 1,
				revision: enrolled.revision + 1,
				responseMode: "answer_only",
			});
			manager.appendRequestSnapshot({
				requestId: "req-m1-r3",
				reason: "resume",
				api: "anthropic-messages",
				provider: "anthropic",
				modelId: "claude-sub",
				effectiveConfigFingerprint: "cfg",
				systemFingerprint: "sys",
				toolsFingerprint: "tools",
				historyFingerprint: "hist",
				messageEntryIds: [openId],
				requestOwnerChannel: { channel: "telegram", ref: "batch-m1-custody" },
			});
			const refusal: AssistantMessage = {
				role: "assistant",
				content: [],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sub",
				usage: createEmptyUsage(),
				stopReason: "error",
				errorMessage: "Rate limit exceeded. Please try again in 5 minutes.",
				timestamp: 1_000,
			};
			const refusalId = manager.appendMessage(refusal);
			// Clean shutdown checkpoint leaves `unverified/process_interrupted` with lateAnswerAfter intact.
			work.checkpoint(enrolled, { status: "unverified", reason: "process_interrupted" });

			const journal = new ChannelJournal(dir, "telegram");
			journal.update(2_000, (state) => {
				state.holder = { sessionId, pid: process.pid, gen: "gen-1" };
				state.batches.push({
					id: "batch-m1-custody",
					owner: true,
					quota: true,
					sessionId,
					pid: process.pid,
					holderGen: "gen-1",
					ownerSessionId: sessionId,
					senderDigest: "sender-1",
					conversationKey: "conv-1",
					address: "addr-1",
					eventDigests: ["ev-1"],
					allowlisted: true,
					state: "replied",
					lateAnswerAfter: interimId,
					acceptedAt: 500,
				});
			});

			let nowMs = 1_000_000;
			const ownerLive = true;
			let quota: OwnerQuotaAllowance = {
				kind: "exhausted",
				cause: { kind: "limit", detail: "rate_limit" },
				usedPercent: 100,
				retryAt: nowMs + 60_000,
			};
			const subModel: Model<Api> = {
				...fixtureModel,
				api: "anthropic-messages",
				provider: "anthropic",
				id: "claude-sub",
			};
			const scheduledCallbacks: Array<{ at: number; fn: () => void }> = [];
			const clock = {
				...SYSTEM_TIMER_PORT,
				now: () => nowMs,
				setTimeout: (fn: () => void, ms: number) => {
					const entry = { at: nowMs + ms, fn };
					scheduledCallbacks.push(entry);
					return entry as never;
				},
				clearTimeout: () => {},
			};

			let resumeRef!: UsageResetResume;
			const foreground = {
				turnOrigin: new RunTurnOrigin(),
				abortSubmission: () => {},
				abortRetry: () => {},
			};
			const ownerChannel = new OwnerChannelSession(
				{
					prompt: async () => {},
					ordinaryWork: work,
					restoreOrdinaryWorkAfterResume: () => {},
					agent: { subscribe: () => () => {}, abort: () => {} },
					getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
					emitHostWarning: () => {},
					modelRegistry: { find: () => subModel } as never,
					holdMeteredMoves: () => () => {},
					hasPendingUsageResetFor: (msg) => resumeRef.hasPendingResetFor(msg),
				},
				() => foreground as never,
				() => {},
				() => manager,
				() => false,
				() => quota,
				() => [],
			);

			let finalizedAnswer = false;
			resumeRef = new UsageResetResume({
				enabled: true,
				clock,
				modelRegistry: {
					find: () => subModel,
					isUsingSubscription: () => true,
					getApiKeyAndHeaders: async () => ({
						ok: true,
						model: subModel,
						providerAccountKey: "sub-account",
						headers: {},
					}),
				},
				inRunRetryMaxMs: () => 0,
				modelExhaustion: () => undefined,
				transcript: {
					agent: { state: { model: subModel, messages: [opening, interimAnswer, refusal] } },
					sessionManager: manager,
				},
				waitForIdle: async () => {},
				isDisposed: () => false,
				goals: () => ({ getState: () => undefined, resumeUsageLimitedGoal: () => false }),
				continueTurn: async (isCurrent, isAuthorized) => {
					if (!isCurrent() || !isAuthorized?.()) return false;
					const finalMsg: AssistantMessage = {
						role: "assistant",
						content: [{ type: "text", text: "Final recovered answer after reset" }],
						api: "anthropic-messages",
						provider: "anthropic",
						model: "claude-sub",
						usage: createEmptyUsage(),
						stopReason: "stop",
						timestamp: nowMs + 1,
					};
					manager.appendMessage(finalMsg);
					work.checkpoint(work.current()!, { status: "fulfilled", reason: "fulfilled" });
					finalizedAnswer = true;
					return true;
				},
				restoredRefusalScope: (msg) => ownerChannel.restoredRefusalScope(msg),
				warn: () => {},
			});
			expect(resumeRef.restoreWait(undefined)).toBeDefined();

			// Step 1: Real channel late-answer pass MUST see `pending` for unverified/process_interrupted and keep cursor intact.
			const sentLate: string[] = [];
			await routeLateAnswers(
				{
					name: "telegram",
					journal,
					now: nowMs,
					sessionId,
					control: () => ownerChannel.control(),
					meteredUsd: () => 0,
				},
				journal.read().result.batches,
				async (_b, text) => {
					sentLate.push(text);
				},
			);
			expect(sentLate).toEqual([]);
			expect(journal.read().result.batches[0]?.lateAnswerAfter).toBe(interimId);

			// Step 2: Supervision under exhausted subscription quota preserves custody without quota-stopping or revoking!
			const resolved = resolveChannelPolicies([
				{
					telegram: {
						mode: "explicit",
						allowedSenders: ["1001"],
						ownerSenders: ["1001"],
						ownerMaxUsdPerDay: 5,
						ownerMaxUsdPerTurn: 2,
						ownerQuotaMaxUsedPercent: 80,
					},
				},
			]).get("telegram");
			if (resolved?.kind !== "policy")
				throw new Error(`expected explicit telegram policy: ${JSON.stringify(resolved)}`);
			const policy = resolved.policy;
			const ownerRuns = new Map<string, SupervisedOwnerRunLike>();
			const stops: Array<{ ref: string; why: string | undefined }> = [];
			superviseRecoverableOwnerBatches({
				name: "telegram",
				policy,
				journal,
				sessionId,
				expectedHolder: { sessionId, pid: process.pid, gen: "gen-1" },
				now: nowMs,
				readNow: () => nowMs,
				ownerRuns,
				source: {
					getSessionManager: () => manager,
					getOwnerSessionManager: () => manager,
					ownerDelivery: ownerChannel,
				},
				ownerLive: () => () => ownerLive,
				hasRoom: () => quota.kind !== "exhausted",
				readQuota: () => quota,
				onUsage: () => {},
				onStarted: () => {},
				onStop: (ref, run, why) => {
					stops.push({ ref, why });
					run.stopped = { reason: why ?? "stopped", ordinaryWork: "hold" };
					ownerChannel.abortRun(ref, run.stopped, "telegram");
				},
			});
			expect(stops).toEqual([]);
			expect(ownerRuns.has("batch-m1-custody")).toBe(true);
			expect(ownerChannel.isBatchRevoked("telegram", "batch-m1-custody")).toBe(false);
			expect(ownerChannel.hasPendingUsageResetForEntry(refusalId)).toBe(true);

			// Step 3: Wake after subscription resets passes wake-time admission, finishes ordinary work, and delivers late answer.
			quota = { kind: "room", usedPercent: 10 };
			nowMs += 400_000;
			expect(scheduledCallbacks.length).toBeGreaterThan(0);
			scheduledCallbacks[0]!.fn();
			await vi.waitFor(() => expect(finalizedAnswer).toBe(true));
			await vi.waitFor(() => expect(latestUsageWake(manager)?.outcome).toBe("resumed"));

			await routeLateAnswers(
				{
					name: "telegram",
					journal,
					now: nowMs,
					sessionId,
					control: () => ownerChannel.control(),
					meteredUsd: () => 0,
				},
				journal.read().result.batches,
				async (_b, text) => {
					sentLate.push(text);
				},
			);
			expect(sentLate).toEqual(["Final recovered answer after reset"]);
			expect(journal.read().result.batches[0]?.lateAnswerAfter).toBeUndefined();

			// Step 4: Wake-time admission check still blocks and revokes if quota remains exhausted at wake.
			const mgr2 = SessionManager.create(dir, roots);
			const sid2 = mgr2.getSessionId();
			const origin2 = ownerChannelTurnOrigin({ channel: "telegram", ref: "batch-m1-still-exhausted" });
			const open2 = { role: "user" as const, content: "Check while still exhausted", timestamp: 1 };
			const in2 = "prompt:m1-exhausted" as OwnerInputId;
			stampOwnerInput(open2, in2);
			stampTurnOrigin(open2, origin2);
			const open2Id = mgr2.appendMessage(open2);
			const work2 = new OrdinaryWorkController({
				getSessionManager: () => mgr2,
				getStore: () => ledger.ordinaryWork,
				isEnabled: () => true,
			});
			const rec2 = work2.noteOwnerInput({ id: in2, entryId: open2Id, message: open2 })!;
			mgr2.appendRequestSnapshot({
				requestId: "req-m1-exhausted",
				reason: "resume",
				api: "anthropic-messages",
				provider: "anthropic",
				modelId: "claude-sub",
				effectiveConfigFingerprint: "cfg",
				systemFingerprint: "sys",
				toolsFingerprint: "tools",
				historyFingerprint: "hist",
				messageEntryIds: [open2Id],
				requestOwnerChannel: { channel: "telegram", ref: "batch-m1-still-exhausted" },
			});
			const refusal2: AssistantMessage = {
				...refusal,
				timestamp: 2_000,
			};
			mgr2.appendMessage(refusal2);
			work2.checkpoint(rec2, { status: "unverified", reason: "process_interrupted" });
			const j2 = new ChannelJournal(dir, "telegram");
			j2.update(2_500, (state) => {
				state.holder = { sessionId: sid2, pid: process.pid, gen: "gen-1" };
				state.batches = [
					{
						id: "batch-m1-still-exhausted",
						owner: true,
						quota: true,
						sessionId: sid2,
						pid: process.pid,
						holderGen: "gen-1",
						ownerSessionId: sid2,
						senderDigest: "sender-1",
						conversationKey: "conv-1",
						address: "addr-1",
						eventDigests: ["ev-2"],
						allowlisted: true,
						state: "accepted",
						recovering: true,
						acceptedAt: 500,
					},
				];
			});
			const q2: OwnerQuotaAllowance = {
				kind: "exhausted",
				cause: { kind: "limit", detail: "rate_limit" },
				usedPercent: 100,
				retryAt: nowMs + 10_000,
			};
			const callbacks2: Array<() => void> = [];
			let resume2!: UsageResetResume;
			const oc2 = new OwnerChannelSession(
				{
					prompt: async () => {},
					ordinaryWork: work2,
					restoreOrdinaryWorkAfterResume: () => {},
					agent: { subscribe: () => () => {}, abort: () => {} },
					getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
					emitHostWarning: () => {},
					modelRegistry: { find: () => subModel } as never,
					holdMeteredMoves: () => () => {},
					hasPendingUsageResetFor: (msg) => resume2.hasPendingResetFor(msg),
				},
				() => ({ turnOrigin: new RunTurnOrigin(), abortSubmission: () => {}, abortRetry: () => {} }) as never,
				() => {},
				() => mgr2,
				() => false,
				() => q2,
				() => [],
			);
			resume2 = new UsageResetResume({
				enabled: true,
				clock: {
					...SYSTEM_TIMER_PORT,
					now: () => nowMs,
					setTimeout: (fn: () => void) => {
						callbacks2.push(fn);
						return {} as never;
					},
					clearTimeout: () => {},
				},
				modelRegistry: {
					find: () => subModel,
					isUsingSubscription: () => true,
					getApiKeyAndHeaders: async () => ({
						ok: true,
						model: subModel,
						providerAccountKey: "sub-account",
						headers: {},
					}),
				},
				inRunRetryMaxMs: () => 0,
				modelExhaustion: () => undefined,
				transcript: {
					agent: { state: { model: subModel, messages: [open2, refusal2] } },
					sessionManager: mgr2,
				},
				waitForIdle: async () => {},
				isDisposed: () => false,
				goals: () => ({ getState: () => undefined, resumeUsageLimitedGoal: () => false }),
				continueTurn: async (isCurrent, isAuthorized) => Boolean(isCurrent() && isAuthorized?.()),
				restoredRefusalScope: (msg) => oc2.restoredRefusalScope(msg),
				warn: () => {},
			});
			expect(resume2.restoreWait(undefined)).toBeDefined();
			const runs2 = new Map<string, SupervisedOwnerRunLike>();
			const stops2: Array<{ ref: string; why: string | undefined }> = [];
			superviseRecoverableOwnerBatches({
				name: "telegram",
				policy,
				journal: j2,
				sessionId: sid2,
				expectedHolder: { sessionId: sid2, pid: process.pid, gen: "gen-1" },
				now: nowMs,
				readNow: () => nowMs,
				ownerRuns: runs2,
				source: { getSessionManager: () => mgr2, getOwnerSessionManager: () => mgr2, ownerDelivery: oc2 },
				ownerLive: () => () => true,
				canAdmit: () => q2.kind !== "exhausted",
				hasRoom: () => q2.kind !== "exhausted",
				readQuota: () => q2,
				onUsage: () => {},
				onStarted: () => {},
				onStop: (ref, run, why) => {
					stops2.push({ ref, why });
					run.stopped = { reason: why ?? "stopped", ordinaryWork: "hold" };
					oc2.abortRun(ref, run.stopped, "telegram");
				},
			});
			expect(stops2).toEqual([]);
			nowMs += 400_000;
			callbacks2[0]!();
			await vi.waitFor(() => expect(latestUsageWake(mgr2)?.outcome).toBe("lapsed"));
			expect(stops2).toEqual([{ ref: "batch-m1-still-exhausted", why: "quota" }]);
			expect(oc2.isBatchRevoked("telegram", "batch-m1-still-exhausted")).toBe(true);
		} finally {
			ledger.close();
		}
	});

	it("discards stale BotInboxDrain snapshot items after an interrupting stop while still running eligible post-stop items (M14)", async () => {
		const { host, bot, entry, sender, promptSpy, resolveTurnEnding, warnings, dir } = createBotHostTestFixture({
			acceptPrompt: true,
		});
		queueInBotInbox(dir, bot.agentId, "pre-stop A", "follow_up", inboxSender(sender), entry.modelRef, false, "owner");
		queueInBotInbox(dir, bot.agentId, "pre-stop B", "follow_up", inboxSender(sender), entry.modelRef, false, "owner");
		await new Promise((resolve) => setTimeout(resolve, 10));

		const drainPromise = (host as unknown as { inbox: { drain(id: string): Promise<void> } }).inbox.drain(
			bot.agentId,
		);
		for (let i = 0; i < 20 && entry.inFlight === 0; i++) await Promise.resolve();
		expect(entry.inFlight).toBe(1);

		const stopResult = host.interrupt(bot.agentId);
		expect(stopResult.stopped).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 10));
		queueInBotInbox(
			dir,
			bot.agentId,
			"post-stop C",
			"follow_up",
			inboxSender(sender),
			entry.modelRef,
			false,
			"owner",
		);

		resolveTurnEnding();
		await drainPromise;
		await vi.waitFor(() => expect(promptSpy).toHaveBeenCalledTimes(1));
		expect(promptSpy.mock.calls[0]?.[0]).toBe("post-stop C");
		expect(warnings).toEqual([]);
		expect(host.readInbox(bot.agentId).refused.map((item) => item.message.text)).toEqual(
			expect.arrayContaining(["pre-stop A", "pre-stop B"]),
		);
	});

	it("labels concurrent steer-mode sends to an idle bot as started then steered (L1 Round 3)", async () => {
		const { host, bot, entry, resolveTurnEnding } = createBotHostTestFixture({ acceptPrompt: true });

		const first = host.deliver(bot.agentId, "first steer send", { mode: "follow_up", showsWaits: false }, "owner");
		const second = host.deliver(bot.agentId, "second steer send", { mode: "follow_up", showsWaits: false }, "owner");
		for (let i = 0; i < 10 && entry.inFlight < 2; i++) await Promise.resolve();
		expect(entry.inFlight).toBe(2);

		resolveTurnEnding();
		const [firstResult, secondResult] = await Promise.all([first, second]);
		expect(firstResult.mode).toBe("started");
		expect(secondResult.mode).toBe("steered");
		await vi.waitFor(() => expect(entry.inFlight).toBe(0));
	});
});
