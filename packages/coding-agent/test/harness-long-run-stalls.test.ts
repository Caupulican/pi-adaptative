import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, createEmptyUsage } from "@caupulican/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { AgentSessionMessageDelivery } from "../src/core/agent-session-message-delivery.ts";
import {
	DEFAULT_SELF_COMPACTION_SETTINGS,
	deriveSelfCompactionState,
	SELF_COMPACTION_RELEASED_CUSTOM_TYPE,
	SELF_COMPACTION_REQUEST_CUSTOM_TYPE,
} from "../src/core/compaction/self-compaction.ts";
import { SelfCompactionController } from "../src/core/compaction/self-compaction-controller.ts";
import { sessionSemanticUsageOf } from "../src/core/cost/semantic-usage-delivery.ts";
import {
	captureGoalContextProjection,
	injectCompactGoalContext,
	stripHistoricalGoalContinuationPayloads,
} from "../src/core/goals/compact-goal-context.ts";
import { GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE } from "../src/core/goals/goal-continuation-prompt.ts";
import { createGoalState } from "../src/core/goals/goal-state.ts";
import {
	CONTINUOUS_CHAT_ACCOUNTING_REPAIR_TOKEN,
	continuousChatAccountingNotice,
} from "../src/core/memory/continuous-chat-accounting-health.ts";
import {
	type ContinuousChatAppendInput,
	normalizeContinuousChatAppend,
} from "../src/core/memory/continuous-chat-contracts.ts";
import { ContinuousChatIngestor } from "../src/core/memory/continuous-chat-ingest.ts";
import { ContinuousChatRecordProjection } from "../src/core/memory/continuous-chat-record-projection.ts";
import { ContinuousChatStore } from "../src/core/memory/continuous-chat-store.ts";
import {
	ContinuousChatNodeCache,
	type ContinuousChatTreeNode,
	continuousChatNodeKey,
	createContinuousChatLeaf,
	createContinuousChatParent,
} from "../src/core/memory/continuous-chat-tree.ts";
import {
	advanceContinuousChatView,
	catchUpContinuousChatView,
	continuousChatViewBytes,
	createContinuousChatView,
	refreshContinuousChatView,
} from "../src/core/memory/continuous-chat-view.ts";
import { DecisionLedgerStore } from "../src/core/operator-projection/decision-ledger-store.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { projectParentInputs } from "../src/core/parent-input-projection.ts";
import { RuntimeSupervisor } from "../src/core/runtime-supervisor.ts";
import { SessionCacheController, type SessionCacheControllerDeps } from "../src/core/session-cache-controller.ts";
import type { AgentContextPlanFn, AgentMessage } from "../src/kernel/index.ts";
import { type OwnerInputId, stampOwnerInput } from "../src/kernel/owner-input-stamp.ts";
import { parentNoteMarker } from "../src/kernel/session/parent-input-ledger.ts";
import { SessionMutationBusyError } from "../src/kernel/session/session-append-order.ts";
import type { SessionEntry } from "../src/kernel/session/session-entries.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { adaptHostTransients } from "../src/kernel/transient-records.ts";
import { handleMemoryCommand } from "../src/modes/interactive/memory-commands.ts";
import { QueuedMessageController, type QueuedMessageHost } from "../src/modes/interactive/queued-message-controller.ts";

function assistantAnswer(
	text: string,
	timestamp: number,
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-5",
		usage: createEmptyUsage(),
		stopReason,
		timestamp,
	};
}

describe("harness long-run stall and failure regressions", () => {
	it("caches absent ICM tree nodes and clears negative lookups only when node arrives or cache resets", () => {
		const cache = new ContinuousChatNodeCache(4, 3);
		cache.rememberAbsent("0:0");
		expect(cache.isAbsent("0:0")).toBe(true);
		expect(cache.isAbsent("0:99")).toBe(false);

		cache.rememberAbsent("0:1");
		cache.rememberAbsent("0:2");
		cache.rememberAbsent("0:3");
		expect(cache.isAbsent("0:1")).toBe(false);
		expect(cache.isAbsent("0:0")).toBe(true);

		cache.remember("0:0", {
			schemaVersion: 1,
			level: 0,
			ordinal: 0,
			text: "user: hello",
			size: 11,
			date: "2026-11-29T00:00:00.000Z",
		});
		expect(cache.isAbsent("0:0")).toBe(false);
		expect(cache.get("0:0")?.text).toBe("user: hello");

		cache.clear();
		expect(cache.get("0:0")).toBeUndefined();
		expect(cache.isAbsent("0:2")).toBe(false);

		const staleGeneration = cache.generation;
		cache.clear();
		cache.rememberAbsent("0:5", staleGeneration);
		expect(cache.isAbsent("0:5")).toBe(false);
	});

	it("batches queued entries in ContinuousChatIngestor via appendMany", async () => {
		const entry1: SessionEntry = {
			type: "message",
			id: "e1",
			parentId: null,
			timestamp: "2026-11-29T00:00:01.000Z",
			message: { role: "user", content: "one", timestamp: 1 },
		};
		const entry2: SessionEntry = {
			type: "message",
			id: "e2",
			parentId: "e1",
			timestamp: "2026-11-29T00:00:02.000Z",
			message: { role: "user", content: "two", timestamp: 2 },
		};
		const entries = new Map<string, SessionEntry>([
			[entry1.id, entry1],
			[entry2.id, entry2],
		]);
		const append = vi.fn(async () => {
			throw new Error("single append should not run for a multi-entry queue burst");
		});
		let nextId = 0;
		const appendMany = vi.fn(async (inputs: readonly ContinuousChatAppendInput[]) =>
			inputs.map((input) => ({
				revision: 1,
				deduplicated: false,
				records: normalizeContinuousChatAppend(input).map((unit) => ({
					id: nextId++,
					schemaVersion: 1 as const,
					kind: unit.kind,
					date: unit.date,
					text: unit.text,
					textBytes: unit.textBytes,
					sourceKey: unit.sourceKey,
					source: unit.source,
				})),
			})),
		);
		const ingestor = new ContinuousChatIngestor({
			readEntry: (id) => entries.get(id),
			getParentInputConsumptionSource: () => ({
				sessionId: "s1",
				readEntries: async () => new Map(),
				findAncestors: async () => [],
				isAncestor: async () => false,
			}),
			appender: { append, appendMany },
			warn: () => {},
		});

		ingestor.ingestEntries("s1", [entry1.id, entry2.id]);
		await ingestor.flush();

		expect(append).not.toHaveBeenCalled();
		expect(appendMany).toHaveBeenCalledTimes(1);
		expect(appendMany.mock.calls[0]?.[0]).toHaveLength(2);
	});

	it("restores queued messages to the editor if Send Now aborts before agent.prompt() runs", async () => {
		let editorText = "";
		let shownStatus = "";
		const host = {
			session: {
				isCompacting: false,
				takeQueuedMessages: () => ({
					steering: [{ text: "keep me", pasted: [] }],
					followUp: [],
				}),
				abort: vi.fn(async () => {}),
				waitForForegroundIdle: vi.fn(async () => {}),
				prompt: vi.fn(async () => {
					// Resolves without invoking onDispatched, simulating SubmissionPreflightAborted / isClosing.
				}),
				getSteeringMessages: () => [],
				getFollowUpMessages: () => [],
				getQueuedExtensionCommands: () => [],
			},
			ui: { requestRender: vi.fn() },
			editor: {
				getText: () => editorText,
				getExpandedText: () => editorText,
				getPastedRanges: () => [],
				setText: (next: string) => {
					editorText = next;
				},
			},
			chatContainer: { clear: vi.fn(), addChild: vi.fn() },
			pendingMessagesContainer: { clear: vi.fn(), addChild: vi.fn() },
			activityLane: undefined,
			extensionRunner: undefined,
			clipboardQueue: { pending: [] },
			clipboardImageStore: undefined,
			pendingBashComponents: [],
			compactionQueuedMessages: [],
			showStatus: (message: string) => {
				shownStatus = message;
			},
			showError: vi.fn(),
			refreshAutonomyFooterStatus: vi.fn(),
			getAppKeyDisplay: () => "alt+x",
		} as unknown as QueuedMessageHost;

		const controller = new QueuedMessageController(host);
		await controller.sendQueuedMessagesNow();

		expect(editorText).toContain("keep me");
		expect(shownStatus.length).toBeGreaterThan(0);
	});

	it("refuses to steer triggerTurn custom messages when no live consumer is running and abandons stale compacted handoffs on assistant reply", async () => {
		const steer = vi.fn();
		const runAgentPrompt = vi.fn(async () => {
			throw new Error("foreground busy");
		});
		const delivery = new AgentSessionMessageDelivery({
			runtimeAdmission: () =>
				({
					run: async (_kind: string, _label: string, fn: (lease: unknown) => Promise<void>) => fn({}),
				}) as never,
			foregroundRecovery: () =>
				({
					tryAcquireSubmission: () => undefined,
					releaseSubmission: () => {},
					hasLiveConsumer: false,
					ownsSubmission: () => false,
					runAgentPrompt,
				}) as never,
			foregroundLifecycle: () => ({ appendCustomMessage: vi.fn() }) as never,
			queueSessionMutation: async (fn) => fn(),
			backgroundToolTasks: () => ({ list: () => [] }) as never,
			agent: () => ({ steer, followUp: vi.fn(), appendMessage: vi.fn() }) as never,
			pendingNextTurnMessages: () => [],
			getSessionWorkState: () =>
				({
					phase: "system_one_evaluating",
					busy: true,
					foregroundBusy: true,
					label: "System One evaluating",
				}) as never,
			sendCustomMessage: vi.fn(async () => {}),
			emit: vi.fn(),
			promptWithRuntimeLease: vi.fn(async () => {}),
		});

		await expect(
			delivery.deliverCustomMessageWithLease(
				{ customType: "self_compaction_handoff", content: "resume", display: true },
				{ triggerTurn: true },
			),
		).rejects.toThrow("foreground busy");
		expect(steer).not.toHaveBeenCalled();
		expect(runAgentPrompt).toHaveBeenCalledTimes(1);

		const reqEntry: SessionEntry = {
			type: "custom",
			id: "r1",
			parentId: null,
			timestamp: "2026-11-28T05:23:44.000Z",
			customType: SELF_COMPACTION_REQUEST_CUSTOM_TYPE,
			data: {
				id: "h1",
				note: "handoff note",
				requestedAt: "2026-11-28T05:23:44.000Z",
				level: "notice",
				tokens: 1000,
			},
		};
		const relEntry: SessionEntry = {
			type: "custom",
			id: "r2",
			parentId: "r1",
			timestamp: "2026-11-28T05:23:44.500Z",
			customType: SELF_COMPACTION_RELEASED_CUSTOM_TYPE,
			data: { handoffId: "h1" },
		};
		const userEntry: SessionEntry = {
			type: "message",
			id: "u1",
			parentId: "r2",
			timestamp: "2026-11-28T10:29:30.000Z",
			message: { role: "user", content: "status?", timestamp: 1 },
		};
		const assistantEntry: SessionEntry = {
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: "2026-11-28T10:42:23.000Z",
			message: assistantAnswer("done", 2),
		};
		expect(deriveSelfCompactionState([reqEntry, relEntry]).status).toBe("compacted");
		expect(deriveSelfCompactionState([reqEntry, relEntry, userEntry]).status).toBe("compacted");
		expect(deriveSelfCompactionState([reqEntry, relEntry, userEntry, assistantEntry]).status).toBe("abandoned");
	});

	it("does not latch a permanent ledger fence on transient SessionMutationBusyError", async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-usage-busy-"));
		try {
			const agentDir = join(directory, "agent");
			const sessionDir = join(directory, "sessions");
			const manager = SessionManager.create(directory, ownerSessionStorageRoots(agentDir), sessionDir);
			manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
			manager.flushBufferedEntries();

			const origAppend = manager.appendCustomEntry.bind(manager);
			let busyOnce = true;
			vi.spyOn(manager, "appendCustomEntry").mockImplementation((customType, data) => {
				if (busyOnce) {
					busyOnce = false;
					throw new SessionMutationBusyError();
				}
				return origAppend(customType, data);
			});

			const delivery = sessionSemanticUsageOf(manager);
			const usage = {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0.0001, output: 0.0001, cacheRead: 0, cacheWrite: 0, total: 0.0002 },
			};
			const lease = delivery.begin("knowledge_collection");
			const first = lease.record({
				receiptId: "r-busy-1",
				provider: "typesafe",
				model: "jev-1.13.0",
				attempt: 1,
				route: "knowledge_collection",
				usage,
				costStatus: "catalog_priced",
				priceKnown: true,
			});
			lease.release();
			expect(first.kind).toBe("durably_pending");
			expect("cause" in first ? first.cause : "").toContain("Session");

			// Wait for whenMutationIdle() microtask reconcile to persist the retried report.
			await new Promise((resolve) => setTimeout(resolve, 20));
			const lease2 = delivery.begin("knowledge_collection");
			const second = lease2.record({
				receiptId: "r-busy-2",
				provider: "typesafe",
				model: "jev-1.13.0",
				attempt: 1,
				route: "knowledge_collection",
				usage,
				costStatus: "catalog_priced",
				priceKnown: true,
			});
			lease2.release();
			expect(second.kind).toBe("physically_recorded");
			expect(delivery.snapshot().retained).toBe(0);
			delivery.dispose();
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("preserves prefix stability for goal_continuation_trigger and parent-note-selection across tool-loop turns", async () => {
		const goal = createGoalState({ goalId: "g1", userGoal: "Finish task", now: "2026-11-29T00:00:00.000Z" });
		const triggerTimestamp = 1000;
		const routed = {
			goalId: "g1",
			content: "Autonomous continuation directive",
			timestamp: triggerTimestamp,
		};
		const liveTrigger: AgentMessage = {
			role: "custom",
			customType: GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE,
			content: routed.content,
			display: false,
			timestamp: triggerTimestamp,
		};
		const request1History = [liveTrigger];
		const projection1 = captureGoalContextProjection(request1History, routed);
		const preGc1 = stripHistoricalGoalContinuationPayloads(request1History, goal, projection1).filtered;
		expect(preGc1).toBe(request1History);
		const out1 = injectCompactGoalContext(preGc1, goal, projection1);
		const adapted1 = adaptHostTransients(out1.slice(preGc1.length));
		expect(adapted1.passThrough).toHaveLength(0);
		expect(out1[0]).toBe(liveTrigger);

		const request2History = [...request1History, assistantAnswer("step 1", 1010)];
		const projection2 = captureGoalContextProjection(request2History, routed);
		const preGc2 = stripHistoricalGoalContinuationPayloads(request2History, goal, projection2).filtered;
		expect(preGc2).toBe(request2History);
		const out2 = injectCompactGoalContext(preGc2, goal, projection2);
		const adapted2 = adaptHostTransients(out2.slice(preGc2.length));
		expect(adapted2.passThrough).toHaveLength(0);
		expect(out2[0]).toBe(liveTrigger);

		const ownerMessage: AgentMessage = { role: "user", content: "please check the note", timestamp: 2000 };
		stampOwnerInput(ownerMessage, "owner-in-1" as OwnerInputId);
		const noteMessage: AgentMessage = {
			role: "custom",
			customType: "parent-note",
			content: "note body",
			display: false,
			timestamp: 1500,
		};
		const selection = {
			ownerInputId: "owner-in-1",
			inputs: [{ entryId: "n1", deliveryId: "d1", payloadDigest: "dig" }],
			messages: [noteMessage],
			selectionId: "sel-1",
			isCurrent: () => true,
		};
		const basePlan: AgentContextPlanFn = async (request) => ({ messages: request.messages });
		const wrapped = projectParentInputs(
			basePlan,
			{
				captureParentNotes: () => selection,
				getPendingParentInputs: () => [],
				getActiveParentInputWake: () => undefined,
				getSkippedParentInputIds: () => new Set(),
				getMessageEntryId: () => undefined,
			},
			() => 1,
		);
		const plan1 = await wrapped({ messages: [ownerMessage], attempt: 0, sentPrefixCount: 0 });
		const plan2 = await wrapped({
			messages: [ownerMessage, assistantAnswer("checking", 2100)],
			attempt: 0,
			sentPrefixCount: 1,
		});
		expect(plan1.messages[0]).toBe(ownerMessage);
		expect(plan1.messages[1]?.role).toBe("custom");
		expect(String(plan1.messages[1]?.role === "custom" ? plan1.messages[1].content : "")).toContain(
			parentNoteMarker("sel-1"),
		);
		expect(plan2.messages.slice(0, 3)).toEqual(plan1.messages);
		expect(plan2.messages[3]?.role).toBe("assistant");
	});

	it("matches iterative advance+refresh in catchUpContinuousChatView with and without mergeable parents", () => {
		const nodes = new Map<string, ContinuousChatTreeNode>();
		const leaves: ContinuousChatTreeNode[] = [];
		for (let id = 0; id < 8; id++) {
			const leaf = createContinuousChatLeaf(
				{
					schemaVersion: 1,
					id,
					kind: "user",
					date: "2026-11-29T10:00:00.000Z",
					text: `msg-${id}-${"x".repeat(40)}`,
					textBytes: 46,
					sourceKey: `k:${id}`,
				},
				`user: summary ${id}`,
			);
			leaves.push(leaf);
			if (id < 2) nodes.set(continuousChatNodeKey(leaf), leaf);
		}
		const iterCatchUp = (initial: ReturnType<typeof createContinuousChatView>, target: number) => {
			let next = initial;
			while (next.totalMessages < target) next = advanceContinuousChatView(next, next.totalMessages, nodes);
			return refreshContinuousChatView(next, nodes, "background");
		};

		// Fast path (no mergeable parents): both below and above highBytes -> batchPending transitions.
		const tightBase = { ...createContinuousChatView("turn"), lowBytes: 120, highBytes: 220 };
		const partialFast = catchUpContinuousChatView(tightBase, 3, nodes);
		const partialRef = iterCatchUp(tightBase, 3);
		expect(partialFast).toEqual(partialRef);
		expect(continuousChatViewBytes(partialFast)).toBe(continuousChatViewBytes(partialRef));

		const fullFast = catchUpContinuousChatView(partialFast, 8, nodes);
		const fullRef = iterCatchUp(partialFast, 8);
		expect(fullFast).toEqual(fullRef);
		expect(fullFast.batchPending).toBe(true);
		expect(continuousChatViewBytes(fullFast)).toBe(continuousChatViewBytes(fullRef));

		// Fallback path (mergeable level-1 parent exists for leaves 0+1).
		const parent = createContinuousChatParent(leaves[0]!, leaves[1]!, "user: merged 0+1");
		nodes.set(continuousChatNodeKey(parent), parent);
		const mergedFast = catchUpContinuousChatView(tightBase, 8, nodes);
		const mergedRef = iterCatchUp(tightBase, 8);
		expect(mergedFast).toEqual(mergedRef);
		expect(continuousChatViewBytes(mergedFast)).toBe(continuousChatViewBytes(mergedRef));
	});

	it("deduplicates via batch lookup and indexes new records directly into projection on appendMany", async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-store-batch-"));
		const store = new ContinuousChatStore({ agentDir: directory, projectKey: "0123456789abcdef" });
		try {
			await store.acquireRuntimeLease({ label: "test", onLost: () => {} });
			const first = await store.appendMany([
				{ kind: "user", date: "2026-11-29T10:00:00.000Z", text: "alpha", sourceKey: "s:0" },
				{ kind: "pi", date: "2026-11-29T10:00:01.000Z", text: "beta", sourceKey: "s:1" },
			]);
			expect(first.map((r) => [r.deduplicated, r.records[0]?.id])).toEqual([
				[false, 0],
				[false, 1],
			]);

			// Mix an already-published sourceKey with a new sourceKey across a fresh batch lookup handle.
			const second = await store.appendMany([
				{ kind: "user", date: "2026-11-29T10:00:00.000Z", text: "alpha", sourceKey: "s:0" },
				{ kind: "user", date: "2026-11-29T10:00:02.000Z", text: "gamma", sourceKey: "s:2" },
			]);
			expect(second.map((r) => [r.deduplicated, r.records[0]?.id])).toEqual([
				[true, 0],
				[false, 2],
			]);
			await store.releaseRuntimeLease();

			const projection = new ContinuousChatRecordProjection(join(store.rootDir, "projection.sqlite"), false);
			try {
				expect(projection.meta().indexedThrough).toBe(3);
			} finally {
				projection.close();
			}
		} finally {
			await store.releaseRuntimeLease().catch(() => undefined);
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("surfaces startup deadline reason when RuntimeSupervisor terminates an unready child", async () => {
		let expired: (() => void) | undefined;
		let finishChild!: (exit: { code: number; signal?: NodeJS.Signals }) => void;
		const reported: string[] = [];
		const supervisor = new RuntimeSupervisor({
			capture: async () => "art-1",
			retire: async () => undefined,
			record: () => undefined,
			watch: (_ms, cb) => {
				expired = cb;
				return () => undefined;
			},
			report: (message) => reported.push(message),
			launch: () => ({
				terminal: new Promise((resolve) => {
					finishChild = resolve;
				}),
				onMessage: () => () => undefined,
				send: () => undefined,
				stop: () => finishChild({ code: 143, signal: "SIGTERM" }),
			}),
		});
		const exitPromise = supervisor.run("art-0");
		expired?.();
		expect(await exitPromise).toBe(143);
		expect(reported).toEqual([
			"pi: Runtime generation did not become ready before its startup deadline. (the runtime process was terminated by SIGTERM (exit status 143) and left no message.)",
		]);
	});

	it("sanctions the next compaction break when self_compact releases ICM turn context", async () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots("/tmp"), "/tmp");
		manager.appendMessage({ role: "user", content: "hi", timestamp: 1 });
		const cache = new SessionCacheController({
			getSessionManager: () => manager,
			getSessionId: () => "sess-sc",
			getCwd: () => "/tmp",
			getMessages: () => [],
			getForegroundLineage: () => "fg",
			setMessages: () => undefined,
			getModel: () => undefined,
			getContextUsage: () => undefined,
			getDecisionLedger: () => undefined,
			advancePromptDate: () => false,
			refreshBaseSystemPrompt: () => undefined,
			resetSanitizerPrefixHorizon: () => undefined,
			previewWorkerModel: () => undefined,
			getGoalState: () => undefined,
			getObjective: () => undefined,
			executeObjectiveRootRoute: async () => undefined,
			runWorkerDelegationOnce: async () => ({ status: "failed", reason: "unused" }) as never,
			sendNextTurnCustomMessage: async () => undefined,
			warn: () => undefined,
		} as unknown as SessionCacheControllerDeps);

		let awaitingNote = true;
		const controller = new SelfCompactionController({
			getSessionManager: () => manager,
			getSettings: () => DEFAULT_SELF_COMPACTION_SETTINGS,
			isToolActive: () => true,
			getContextUsage: () => ({ tokens: 1000, contextWindow: 100_000, percent: 1 }),
			getCachedTokens: () => null,
			getHardTriggerTokens: () => 90_000,
			getEarlyTriggerTokens: () => undefined,
			hasCompactableHistory: () => true,
			releasesAtTurnEnd: () => true,
			turnReleaseFloorTokens: () => undefined,
			compact: async () => {
				throw new Error("ICM turn release should not run foreground compact()");
			},
			deliverNote: async () => {
				awaitingNote = false;
			},
			askForHandoff: async () => undefined,
			continueFromHandoff: async () => undefined,
			isForegroundBusy: () => false,
			waitForForegroundIdle: async () => undefined,
			isDisposed: () => !awaitingNote,
			isAwaitingOwner: () => false,
			onTurnContextReleased: () => cache.onSelfCompactionTurnReleased(),
			onHandoffSettled: () => undefined,
			warn: () => undefined,
		});

		const outcome = controller.request("Goal and NEXT ACTION: verify custody.");
		expect(outcome.accepted).toBe(true);
		controller.schedule();
		await controller.whenSettled();

		expect(
			cache.custody.classify({
				lane: "openai/gpt-5",
				prefixIntact: false,
				firstDivergentKind: "user",
				firstDivergentIndex: 1,
			}),
		).toMatchObject({
			classification: "sanctioned",
			kind: "compaction",
		});
	});

	it("records compaction_outcomes into DecisionLedgerStore when ICM self_compact releases at turn end", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-icm-outcome-"));
		let ledger: DecisionLedgerStore | undefined;
		try {
			ledger = new DecisionLedgerStore({ databasePath: join(dir, "decisions.sqlite") });
			const manager = SessionManager.inMemory(ownerSessionStorageRoots(dir), dir);
			const model = {
				api: "openai-responses",
				provider: "openai",
				id: "gpt-5",
				input: ["text"],
				reasoning: true,
				contextWindow: 100_000,
				maxTokens: 16_384,
				cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1.25 },
			} as never;
			const cache = new SessionCacheController({
				getSessionManager: () => manager,
				getSessionId: () => "sess-icm-outcome",
				getCwd: () => "/tmp",
				getMessages: () => [],
				getForegroundLineage: () => "fg",
				setMessages: () => undefined,
				getModel: () => model,
				getContextUsage: () => ({ tokens: 60_000, contextWindow: 100_000, percent: 60 }),
				getDecisionLedger: () => ledger,
				advancePromptDate: () => false,
				refreshBaseSystemPrompt: () => undefined,
				resetSanitizerPrefixHorizon: () => undefined,
				previewWorkerModel: () => undefined,
				getGoalState: () => undefined,
				getObjective: () => undefined,
				executeObjectiveRootRoute: async () => undefined,
				runWorkerDelegationOnce: async () => ({ status: "failed", reason: "unused" }) as never,
				sendNextTurnCustomMessage: async () => undefined,
				warn: () => undefined,
			} as unknown as SessionCacheControllerDeps);

			let awaitingNote = true;
			const controller = new SelfCompactionController({
				getSessionManager: () => manager,
				getSettings: () => DEFAULT_SELF_COMPACTION_SETTINGS,
				isToolActive: () => true,
				getContextUsage: () => ({ tokens: 60_000, contextWindow: 100_000, percent: 60 }),
				getCachedTokens: () => null,
				getHardTriggerTokens: () => 90_000,
				getEarlyTriggerTokens: () => undefined,
				hasCompactableHistory: () => true,
				releasesAtTurnEnd: () => true,
				turnReleaseFloorTokens: () => 4_000,
				compact: async () => {
					throw new Error("ICM turn release should not run foreground compact()");
				},
				deliverNote: async () => {
					awaitingNote = false;
				},
				askForHandoff: async () => undefined,
				continueFromHandoff: async () => undefined,
				isForegroundBusy: () => false,
				waitForForegroundIdle: async () => undefined,
				isDisposed: () => !awaitingNote,
				isAwaitingOwner: () => false,
				onTurnContextReleased: (outcome) => cache.onSelfCompactionTurnReleased(outcome),
				onHandoffSettled: () => undefined,
				warn: () => undefined,
			});

			const outcome = controller.request("Goal and NEXT ACTION: record ICM compaction economics.");
			expect(outcome.accepted).toBe(true);
			controller.schedule();
			await controller.whenSettled();

			const rows = ledger.compactionOutcomesSince(0);
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				sessionId: "sess-icm-outcome",
				tokensBefore: 60_000,
			});
			expect(rows[0]!.tokensAfter).toBeGreaterThan(4_000);
			expect(rows[0]!.tokensAfter).toBeLessThan(60_000);
			expect(cache.compactionEconomics(model, Date.now()).outcome).toBeDefined();
		} finally {
			ledger?.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("surfaces accounting hold notices and clears them through /memory history repair-accounting", async () => {
		const diagnostic = {
			reasonKey: "abcd1234abcd1234",
			count: 1,
			oldestDay: "2026-11-13",
			sessionIds: ["01a1d4f4-c36d-7dce-8777-96081b86f5c"],
			circuits: [],
		};
		const notice = continuousChatAccountingNotice(diagnostic);
		expect(typeof notice).toBe("object");
		if (typeof notice === "object" && !("scope" in notice)) {
			expect(notice.reason).toBe("unresolved:abcd1234abcd1234");
			expect(notice.text).toContain(CONTINUOUS_CHAT_ACCOUNTING_REPAIR_TOKEN);
			expect(notice.text).toContain("2026-11-13");
		}
		expect(continuousChatAccountingNotice(undefined)).toBe("clear");

		const shown: string[] = [];
		const errors: string[] = [];
		const statuses: string[] = [];
		let repaired = false;
		const host = {
			getTranscriptHistoryStatus: () => ({ system: "icm" }) as never,
			getKnowledgeCollectionStatus: () => ({}) as never,
			memoryDriftReport: async () => [],
			memoryAcceptDrift: async () => ({ ok: true, message: "" }),
			memoryRestoreManaged: async () => ({ ok: true, message: "" }),
			forgetHistorySession: async () => ({ ok: true, message: "" }),
			repairHistoryForgetState: async () => ({ ok: true, message: "" }),
			getContinuousChatAccountingDiagnostic: () => (repaired ? undefined : diagnostic),
			repairHistoryAccountingState: async () => {
				repaired = true;
				return { ok: true, message: "Cleared 1 unresolved summary accounting hold." };
			},
			getMemorySystem: () => "icm" as const,
			setMemorySystem: async () => ({ ok: true, message: "" }),
			showStatus: (msg: string) => statuses.push(msg),
			showError: (msg: string) => errors.push(msg),
			showText: (msg: string) => shown.push(msg),
		};

		await handleMemoryCommand(host, "/memory history");
		expect(shown[0]).toContain(CONTINUOUS_CHAT_ACCOUNTING_REPAIR_TOKEN);

		await handleMemoryCommand(host, "/memory history repair-accounting");
		expect(errors).toHaveLength(1);
		expect(repaired).toBe(false);

		await handleMemoryCommand(host, `/memory history repair-accounting ${CONTINUOUS_CHAT_ACCOUNTING_REPAIR_TOKEN}`);
		expect(repaired).toBe(true);
		expect(statuses[0]).toContain("Cleared 1");
	});
});
