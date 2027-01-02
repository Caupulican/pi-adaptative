import "./setup-tool-catalog.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	type Api,
	type AssistantMessage,
	AssistantMessageEventStream,
	createEmptyUsage,
	type Model,
} from "@caupulican/pi-ai";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { AgentSessionMessageDelivery } from "../src/core/agent-session-message-delivery.ts";
import { compactionPricingFor } from "../src/core/compaction/early-compaction-economics.ts";
import {
	DEFAULT_SELF_COMPACTION_SETTINGS,
	deriveSelfCompactionState,
	SELF_COMPACTION_ABANDONED_CUSTOM_TYPE,
	SELF_COMPACTION_HANDOFF_CUSTOM_TYPE,
	SELF_COMPACTION_OWNER_REQUEST_CUSTOM_TYPE,
	SELF_COMPACTION_RELEASED_CUSTOM_TYPE,
	SELF_COMPACTION_REQUEST_CUSTOM_TYPE,
} from "../src/core/compaction/self-compaction.ts";
import {
	createSelfCompactToolDefinition,
	SelfCompactionController,
	type SelfCompactionControllerDeps,
} from "../src/core/compaction/self-compaction-controller.ts";
import { CompactionController, type CompactionControllerDeps } from "../src/core/compaction-controller.ts";
import { CacheLaneGuard } from "../src/core/context/cache-lane-guard.ts";
import { cacheLaneKey } from "../src/core/context/cache-observation-recorder.ts";
import { ContextEngine, laneFingerprintForModel } from "../src/core/context-engine/index.ts";
import { sessionSemanticUsageOf } from "../src/core/cost/semantic-usage-delivery.ts";
import { WorkerConversationStore } from "../src/core/delegation/worker-conversation-store.ts";
import { goalContextRecord } from "../src/core/goals/compact-goal-context.ts";
import { applyGoalEvent, createGoalState, parseGoalState, serializeGoalState } from "../src/core/goals/goal-state.ts";
import { appendGoalStateSnapshot, getLatestGoalStateSnapshot } from "../src/core/goals/session-goal-state.ts";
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
import { stopSessionTurn } from "../src/core/session-turn-boundary.ts";
import { SessionUnsettledLadderController } from "../src/core/session-unsettled-ladder-controller.ts";
import { BashExecutionController } from "../src/core/tools/bash-execution-controller.ts";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";
import { runAgentLoop } from "../src/kernel/agent-loop.ts";
import { estimateCharacterTokens, estimateContextTokens } from "../src/kernel/compaction/compaction.ts";
import { getMessageFromEntryForCompaction } from "../src/kernel/compaction/extraction.ts";
import type { AgentContextPlanFn, AgentMessage } from "../src/kernel/index.ts";
import { convertToLlm } from "../src/kernel/messages.ts";
import { type OwnerInputId, ownerInputIdOf, stampOwnerInput } from "../src/kernel/owner-input-stamp.ts";
import {
	GOAL_CONTINUATION_EVENT,
	GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE,
} from "../src/kernel/session/parent-input-custom-types.ts";
import { parentNoteMarker } from "../src/kernel/session/parent-input-ledger.ts";
import { SessionMutationBusyError } from "../src/kernel/session/session-append-order.ts";
import {
	captureSessionAppendIdentity,
	SessionAppendCommittedError,
} from "../src/kernel/session/session-append-receipt.ts";
import { COMPACTION_PREPARED_CUSTOM_TYPE, type SessionEntry } from "../src/kernel/session/session-entries.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { adaptHostTransients, reconcileTransientRecords } from "../src/kernel/transient-records.ts";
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

const handoffModel: Model<Api> = {
	api: "openai-responses",
	provider: "openai",
	id: "origin",
	name: "Handoff fixture",
	baseUrl: "https://unused.invalid",
	input: ["text"],
	reasoning: true,
	contextWindow: 100_000,
	maxTokens: 16_384,
	cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1.25 },
};

function handoffController(manager: SessionManager, overrides: Partial<SelfCompactionControllerDeps> = {}) {
	return new SelfCompactionController({
		getSessionManager: () => manager,
		getSettings: () => DEFAULT_SELF_COMPACTION_SETTINGS,
		isToolActive: () => true,
		getContextUsage: () => ({ tokens: 70_000, contextWindow: 100_000, percent: 70 }),
		getCachedTokens: () => null,
		getTriggerTokens: () => ({ hard: 90_000 }),
		hasCompactableHistory: () => true,
		releasesAtTurnEnd: () => true,
		turnReleaseContext: () => ({ floorTokens: 4_000 }),
		compact: async () => {
			throw new Error("Unexpected compaction during ICM release");
		},
		deliverNote: async (message) => {
			manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
			manager.appendMessage(assistantAnswer("Resumed", 2));
		},
		askForHandoff: async (message) => {
			manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
		},
		continueFromHandoff: async () => undefined,
		isForegroundBusy: () => false,
		waitForForegroundIdle: async () => undefined,
		isDisposed: () => false,
		isAwaitingOwner: () => false,
		onHandoffSettled: () => undefined,
		warn: vi.fn(),
		...overrides,
	});
}

function backgroundManager(): SessionManager {
	const dir = mkdtempSync(join(tmpdir(), "pi-handoff-fence-"));
	const manager = SessionManager.create(dir, ownerSessionStorageRoots(dir));
	onTestFinished(async () => {
		await manager.settleBackgroundAppends();
		rmSync(dir, { recursive: true, force: true });
	});
	manager.flushBufferedEntries();
	manager.enableBackgroundAppends();
	return manager;
}

// The worker's disk receipt releases the real FIFO. Synchronous calls and microtasks can enqueue before it arrives.
function holdHandoffWrites(manager: SessionManager): Promise<string[]> {
	return manager.appendMessageBatchAwaitable(
		[[{ kind: "message", message: { role: "user", content: "Foreground work", timestamp: 1 } }]],
		(failure) => {
			if (failure) throw failure.error;
			return [];
		},
	);
}

function stopHandoff(
	controller: SelfCompactionController,
	abort: () => Promise<void>,
	holdFailed: (error: unknown) => void,
) {
	return stopSessionTurn(
		{
			selfCompactionHandoff: controller.handoff,
			abort,
			getGoalStateSnapshot: () => undefined,
			saveGoalStateSnapshot: vi.fn(),
		},
		{ reason: "time limit", goalHold: "turn_time_bound: time limit" },
		holdFailed,
	);
}

describe("harness long-run stall and failure regressions", () => {
	it("caches absent ICM tree nodes and clears negative lookups only when node arrives or cache resets", () => {
		const cache = new ContinuousChatNodeCache(4, 3);
		cache.rememberAbsent("0:0");
		expect(cache.isAbsent("0:0")).toBe(true);
		expect(cache.isAbsent("0:99")).toBe(false);

		cache.rememberAbsent("0:1");
		cache.rememberAbsent("0:2");
		expect(cache.isAbsent("0:0")).toBe(true);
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
		const source = {
			sessionId: "s1",
			readEntries: async () => new Map(),
			findAncestors: async () => [],
			isAncestor: async () => false,
			entries: {
				async *[Symbol.asyncIterator]() {
					yield* entries.values();
				},
			},
			close: async () => {},
		};
		const ingestor = new ContinuousChatIngestor({
			readEntry: (id) => entries.get(id),
			getParentInputConsumptionSource: () => source,
			appender: { append, appendMany },
			warn: () => {},
		});

		ingestor.ingestEntries("s1", [entry1.id, entry2.id]);
		await ingestor.flush();

		expect(append).not.toHaveBeenCalled();
		expect(appendMany).toHaveBeenCalledTimes(1);
		expect(appendMany.mock.calls[0]?.[0]).toHaveLength(2);
		await ingestor.recoverSession("s1", source, "parent");
		expect(appendMany).toHaveBeenCalledTimes(1);
		await ingestor.recoverSession("s1", source, "canonical");
		expect(appendMany.mock.calls[1]?.[0]).toEqual(appendMany.mock.calls[0]?.[0]);
		ingestor.dispose();
		await expect(ingestor.recoverSession("s1", source, "parent")).rejects.toThrow("closed");
	});

	it("restores queued messages to the editor if Send Now aborts before agent.prompt() runs", async () => {
		let editorText = "";
		let shownStatus = "";
		const host = {
			runtimeHost: { isReplacing: false },
			botTeamChat: { isRootDraftActive: () => true },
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
			clipboardQueue: { pendingClipboardImages: [], clipboardImageCounter: 0 },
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

	it("drops an answer judgment when the owner request changes during evaluation", async () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
		const opening: AgentMessage = { role: "user", content: "Review this change", timestamp: 1 };
		let request = "Review this change";
		const ladder = new SessionUnsettledLadderController({
			getSessionManager: () => manager,
			getLastUserRequest: () => request,
			getMessages: () => [opening, assistantAnswer("Checks passed", 2)],
		} as never);
		const answers = vi.spyOn(ladder.answerClaims, "answers").mockImplementation(async () => {
			request = "Review a different change";
			return {};
		});
		const judge = vi.spyOn(ladder.answerClaims, "judge");
		await expect(ladder.claimCorrection(opening)).resolves.toBeUndefined();
		expect(answers).toHaveBeenCalledOnce();
		expect(judge).not.toHaveBeenCalled();
	});

	it("releases a command if shell setup fails before dispatch", async () => {
		const commands = new BashExecutionController({
			getSettingsManager: () => {
				throw new Error("settings unavailable");
			},
		} as never);
		await expect(commands.executeBash("echo test")).rejects.toThrow("settings unavailable");
		expect(commands.isBashRunning).toBe(false);
		expect(commands.hasPendingBashMessages).toBe(false);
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
			expect("cause" in first ? first.cause : "").toBe(new SessionMutationBusyError().message);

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

	it("preserves owner quotations while dropping old host instructions during conversion and compaction", () => {
		const owner: AgentMessage = {
			role: "user",
			content:
				"Goal continuation context\n=========================\n\nAction: continue\nReason: goal_active\nMessage: Check again",
			timestamp: 1000,
		};
		const unstamped = { ...owner };
		stampOwnerInput(owner, "owner-quoted-header" as OwnerInputId);
		const quotation = {
			...owner,
			content: "Goal continuation context\n=========================\nWhy was this repeated?",
		};
		expect(convertToLlm([unstamped, owner, quotation])).toEqual([owner, quotation]);
		const entry: SessionEntry = {
			id: "legacy",
			parentId: null,
			timestamp: new Date(1000).toISOString(),
			type: "message",
			message: { ...unstamped, content: [{ type: "text", text: owner.content as string }] },
		};
		expect(getMessageFromEntryForCompaction(entry)).toBeUndefined();
		const restored = getMessageFromEntryForCompaction({
			...entry,
			ownerInputId: "quoted",
			message: { ...entry.message },
		});
		expect(restored && convertToLlm([restored])).toEqual([entry.message]);
	});

	it("preserves prefix stability for goal_continuation_trigger and parent-note-selection across tool-loop turns", async () => {
		const goal = createGoalState({ goalId: "g1", userGoal: "Finish task", now: "2026-11-29T00:00:00.000Z" });
		const liveTrigger: AgentMessage = {
			role: "custom",
			customType: GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE,
			content: "System One route: retrieve. Change nothing this turn.",
			display: false,
			timestamp: 1000,
		};
		const route = {
			schema_version: "1.0" as const,
			cycle_id: "cycle-2",
			objective_id: "objective-1",
			route: "implement" as const,
			reason_codes: ["implementation_required"],
			target_requirement_ids: ["req<1>"],
		};
		const previous = goalContextRecord(
			goal,
			{ goalId: goal.goalId, route: { ...route, cycle_id: "cycle-1", route: "retrieve" } },
			undefined,
			undefined,
		);
		if (!previous) throw new Error("active goal must have a previous projection");
		const previousRecords = reconcileTransientRecords([], adaptHostTransients([previous]).slots, []).records;
		const preGc1 = [liveTrigger, ...previousRecords];
		const event = { role: "user", content: [{ type: "text", text: GOAL_CONTINUATION_EVENT }], timestamp: 1000 };
		expect(convertToLlm(preGc1)[0]).toEqual(event);
		const current = goalContextRecord(goal, { goalId: goal.goalId, route }, undefined, undefined);
		if (!current) throw new Error("active goal must have a projection");
		const adapted1 = adaptHostTransients([current]);
		expect(adapted1.passThrough).toHaveLength(0);
		const firstRecords = reconcileTransientRecords(preGc1, adapted1.slots, preGc1).records;
		expect(firstRecords).toHaveLength(1);
		const firstRecord = firstRecords[0];
		if (firstRecord?.role !== "custom" || typeof firstRecord.content !== "string")
			throw new Error("goal projection must be a text record");
		expect(firstRecord.content.match(/System One route:/g)).toHaveLength(1);
		expect(firstRecord.content).toContain("System One route: implement");
		expect(firstRecord.content).toContain('Target requirements: "req\\u003c1\\u003e"');
		expect(firstRecord.content).toContain("Advance only this assigned scope");
		expect(firstRecord.content).not.toContain("System One route: retrieve");
		expect(firstRecord.content).toContain("Earlier goal routes and continuation instructions are historical.");

		const preGc2 = [...preGc1, ...firstRecords, assistantAnswer("step 1", 1010)];
		const adapted2 = adaptHostTransients([current]);
		expect(reconcileTransientRecords(preGc2, adapted2.slots, preGc2).records).toEqual([]);
		expect(preGc2[0]).toBe(liveTrigger);
		const staleTrigger = { ...liveTrigger, timestamp: 2000 };
		const wire = convertToLlm([...preGc2, staleTrigger]);
		expect(wire.slice(0, preGc1.length)).toEqual(convertToLlm(preGc1));
		expect(wire.at(-1)).toEqual({ ...event, timestamp: 2000 });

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
				getBoundParentNotes: () => [],
				getParentNoteOwnerId: ownerInputIdOf,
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

	it("drains deferred skills once without flushing the prompt until compaction", () => {
		const engine = new ContextEngine({
			laneFingerprint: laneFingerprintForModel(handoffModel),
			warm: true,
			sentPrefixCount: 4,
		});
		const pending = ["changed skill"];
		const advancePromptDate = vi.fn(() => true);
		const refreshBaseSystemPrompt = vi.fn();
		const cache = new SessionCacheController({
			contextEngine: engine,
			drainDeferredSkills: () => pending.splice(0),
			getModel: () => handoffModel,
			advancePromptDate,
			refreshBaseSystemPrompt,
		} as unknown as SessionCacheControllerDeps);
		const flush = vi.spyOn(cache.custody, "flushColdMoment");
		cache.finishForegroundTurn();
		cache.finishForegroundTurn();
		expect(engine.currentPrefix).toMatchObject({ epoch: { epoch: 1 }, warm: true, sentPrefixCount: 4 });
		expect(flush).not.toHaveBeenCalled();
		expect(advancePromptDate).not.toHaveBeenCalled();
		cache.onSelfCompactionTurnReleased();
		expect(flush).toHaveBeenCalledExactlyOnceWith("self-compaction");
		expect(advancePromptDate).toHaveBeenCalledTimes(1);
		expect(refreshBaseSystemPrompt).toHaveBeenCalledTimes(1);
		expect(engine.currentPrefix).toMatchObject({ epoch: { epoch: 2 }, warm: false, sentPrefixCount: 0 });
	});

	it("skips transcript and lineage reads when idle compaction lacks usage or a learned outcome", () => {
		const history = vi.fn(() => []);
		const cache = new SessionCacheController({
			getDecisionLedger: () => undefined,
			getSessionId: () => "idle",
			getForegroundLineage: () => "root",
		} as unknown as SessionCacheControllerDeps);
		const outcome = vi.spyOn(cache.knowledge, "compactionOutcome");
		const lineage = vi.spyOn(cache.knowledge, "lineage");
		const retention = vi.spyOn(cache.knowledge, "currentRetention");
		const controller = new CompactionController({
			agent: {
				state: {
					get messages() {
						return history();
					},
				},
			},
			sessionManager: { getActiveParentInputWake: () => undefined },
			getModel: () => handoffModel,
			getExtensionRunner: () => ({ hasHandlers: () => false }),
			getAdaptedSettings: () => ({ enabled: true, keepRecentTokens: 50 }),
			getCacheEconomics: cache.compactionEconomics.bind(cache),
		} as unknown as CompactionControllerDeps);
		const answer = assistantAnswer("done", 10);
		controller.onLaneIdle(answer);
		expect(outcome).not.toHaveBeenCalled();
		answer.usage.input = 100;
		controller.onLaneIdle(answer);
		expect(outcome).toHaveBeenCalledTimes(1);
		expect(retention).not.toHaveBeenCalled();
		expect(history).not.toHaveBeenCalled();
		expect(lineage).not.toHaveBeenCalled();
		expect(controller.getIdlePreparationView()).toBeUndefined();
	});

	it("replays a legacy self-compaction request and sanctions release without a live floor", async () => {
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
			refreshBaseSystemPrompt: () => false,
			resetSanitizerPrefixHorizon: () => undefined,
			previewWorkerModel: () => undefined,
			getGoalState: () => undefined,
			getObjective: () => undefined,
			executeObjectiveRootRoute: async () => undefined,
			runWorkerDelegationOnce: async () => ({ status: "failed", reason: "unused" }) as never,
			sendNextTurnCustomMessage: async () => undefined,
			warn: () => undefined,
		} as unknown as SessionCacheControllerDeps);

		manager.appendCustomEntry(SELF_COMPACTION_REQUEST_CUSTOM_TYPE, {
			id: "legacy-note",
			level: "warning",
			requestedAt: new Date().toISOString(),
			tokens: 70_000,
			note: "Continue the review",
		});
		const released = vi.fn((outcome) => cache.onSelfCompactionTurnReleased(outcome));
		const controller = handoffController(manager, {
			turnReleaseContext: () => undefined,
			onTurnContextReleased: released,
		});
		controller.schedule();
		await controller.whenSettled();

		expect(released).toHaveBeenCalledExactlyOnceWith(undefined);
		expect(controller.state().status).toBe("answered");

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

	it.each(["matched", "switched", "missing", "oversized"])(
		"records ICM learning only for a verified origin (%s)",
		async (scenario) => {
			const dir = mkdtempSync(join(tmpdir(), "pi-icm-outcome-"));
			let ledger: DecisionLedgerStore | undefined;
			try {
				ledger = new DecisionLedgerStore({ databasePath: join(dir, "decisions.sqlite") });
				const manager = SessionManager.inMemory(ownerSessionStorageRoots(dir), dir);
				const modelId = `custom-${"m".repeat(300)}`;
				const model = { ...handoffModel, id: modelId };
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

				const lane = cacheLaneKey("openai-responses", "openai", modelId);
				const origins: Record<string, string | undefined> = {
					matched: lane,
					switched: cacheLaneKey("openai-responses", "openai", "other-model"),
					oversized: cacheLaneKey("openai-responses", "openai", "x".repeat(2048)),
					missing: undefined,
				};
				const origin = origins[scenario];
				let floor: number | undefined = 4_000;
				const controller = handoffController(manager, {
					turnReleaseContext: () => (floor === undefined ? undefined : { floorTokens: floor, laneKey: origin }),
					waitForForegroundIdle: async () => {
						floor = undefined;
					},
					onTurnContextReleased: (outcome) => cache.onSelfCompactionTurnReleased(outcome),
				});
				const note = "Goal and NEXT ACTION: record ICM compaction economics.";
				const outcome = await controller.request(note);
				expect(outcome).toMatchObject({
					accepted: true,
					record: { releaseEvidence: { floorTokens: 4_000, tokensBefore: 70_000 } },
				});
				expect(controller.state().request?.releaseEvidence?.laneKey).toBe(
					scenario === "oversized" ? undefined : origin,
				);
				controller.schedule();
				await controller.whenSettled();

				const rows = ledger.compactionOutcomesSince(0);
				if (scenario !== "matched") {
					expect(rows).toHaveLength(0);
				} else {
					const noteTokens = Math.ceil(note.length / 4);
					expect(rows).toHaveLength(1);
					expect(rows[0]).toMatchObject({
						sessionId: "sess-icm-outcome",
						basis: "icm_note",
						lane,
						tokensBefore: 66_000,
						tokensAfter: noteTokens,
						outputTokens: noteTokens,
					});
					const learned = cache.compactionEconomics(model, Date.now()).outcome!;
					expect(
						compactionPricingFor({
							model,
							summarizer: model,
							summarizerSharesLane: true,
							prefixTokens: 70_000,
							nonCompactableTokens: 4_000,
							facts: { remainingRequests: 1, outcome: learned },
						}),
					).toMatchObject({ compactedTokens: 4_000 + noteTokens, summaryOutputTokens: noteTokens });
				}
				expect(cache.custody.classify({ lane, prefixIntact: false })).toMatchObject({
					classification: "sanctioned",
					kind: "compaction",
				});
			} finally {
				ledger?.close();
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform !== "linux")("stops release while the session writer holds admission", async () => {
		const manager = backgroundManager();
		const released = vi.fn();
		const controller = handoffController(manager, { onTurnContextReleased: released });
		const admissionFence = holdHandoffWrites(manager);
		const pending = controller.request("Finish the review");
		expect(controller.state().status).toBe("none");
		await admissionFence;
		expect((await pending).accepted).toBe(true);
		const fence = holdHandoffWrites(manager);
		const queued = vi.spyOn(manager, "queueMutation");
		controller.schedule();
		await Promise.resolve();
		expect(queued).toHaveBeenCalledTimes(1);
		const abort = vi.fn(async () => undefined);
		const failed = vi.fn();
		const stopped = stopHandoff(controller, abort, failed);
		expect(abort).toHaveBeenCalledExactlyOnceWith("time limit", { ordinaryWork: "hold" });
		expect(controller.handoff.state().continues).toBe(false);
		expect(controller.schedule()).toBe(false);
		expect(controller.state().status).toBe("abandoned");
		expect(deriveSelfCompactionState(manager.getBranch()).status).toBe("pending");
		await Promise.all([fence, stopped, controller.whenSettled()]);
		expect(deriveSelfCompactionState(manager.getBranch()).status).toBe("abandoned");
		expect(released).not.toHaveBeenCalled();
		expect(failed).not.toHaveBeenCalled();
	});

	it.skipIf(process.platform !== "linux")(
		"invalidates a fenced replacement and admits fresh work after stop",
		async () => {
			const manager = backgroundManager();
			const controller = handoffController(manager);
			expect((await controller.request("Original work")).accepted).toBe(true);
			const fence = holdHandoffWrites(manager);
			const replacing = controller.request("Stale replacement");
			const stopped = controller.handoff.stop("stop original");
			await Promise.all([fence, stopped]);
			expect(await replacing).toMatchObject({ accepted: false });
			expect(controller.state()).toMatchObject({ status: "abandoned", request: { note: "Original work" } });
			expect(await controller.request("Fresh replacement")).toMatchObject({ accepted: true, replaced: false });
			expect(controller.schedule()).toBe(true);
			await controller.whenSettled();
			expect(controller.state()).toMatchObject({ status: "answered", request: { note: "Fresh replacement" } });
		},
	);

	it("keeps every ambiguous raw self_compact call in the foreground before argument repair", () => {
		const { executionMode } = createSelfCompactToolDefinition(() => undefined);
		if (typeof executionMode !== "function") throw new Error("expected argument-dependent execution mode");
		expect(executionMode({})).toBe("parallel");
		for (const args of [
			{ note_to_self: "continue" },
			{ NOTE_TO_SELF: "continue" },
			{ unknown: 1 },
			[],
			null,
			undefined,
			"note",
		]) {
			expect(executionMode(args as Record<string, unknown>)).toBe("foreground_barrier");
		}
	});

	it("blocks a preceding sibling when a later note key will be repaired", () => {
		const controller = handoffController(SessionManager.inMemory(ownerSessionStorageRoots(tmpdir())));
		const read = { type: "toolCall" as const, id: "read", name: "read", arguments: {} };
		const note = {
			type: "toolCall" as const,
			id: "note",
			name: "self_compact",
			arguments: { NOTE_TO_SELF: "Resume" },
		};
		const reply = { ...assistantAnswer("", 2, "toolUse"), content: [read, note] };
		expect(controller.gateToolCall("read", reply)).toMatchObject({
			block: true,
			failureCode: "self_compaction_pending",
			terminate: true,
		});
		const blankCanonical = { ...note, arguments: { ...note.arguments, note_to_self: "" } };
		expect(controller.gateToolCall("read", { ...reply, content: [read, blankCanonical] })).toBeUndefined();
	});

	it("repairs a note in the agent loop without offering it to the background host", async () => {
		const controller = handoffController(SessionManager.inMemory(ownerSessionStorageRoots(tmpdir())));
		const tool = wrapToolDefinition(createSelfCompactToolDefinition(() => controller));
		const subscribe = vi.fn(() => () => {});
		const call = {
			type: "toolCall" as const,
			id: "note",
			name: tool.name,
			arguments: { NOTE_TO_SELF: "Resume the review" },
		};
		const reply = { ...assistantAnswer("", 2, "toolUse"), content: [call] };
		await runAgentLoop(
			[{ role: "user", content: "Save a note", timestamp: 1 }],
			{ systemPrompt: "Follow the owner.", messages: [], tools: [tool] },
			{
				model: handoffModel,
				convertToLlm,
				toolArgumentRepairEnabled: true,
				maxProviderTurns: 1,
				backgroundHandoff: { canHandOff: () => true, handoff: () => undefined },
				subscribeToolCallHandoffRequest: subscribe,
			},
			() => {},
			undefined,
			() => {
				const stream = new AssistantMessageEventStream();
				stream.push({ type: "done", reason: "toolUse", message: reply });
				return stream;
			},
		);
		expect(controller.state()).toMatchObject({ status: "pending", request: { note: "Resume the review" } });
		expect(subscribe).not.toHaveBeenCalled();
	});

	it.skipIf(process.platform !== "linux")(
		"keeps a note in the foreground and rejects fenced admission after stop",
		async () => {
			const manager = backgroundManager();
			const controller = handoffController(manager);
			const fence = holdHandoffWrites(manager);
			const admission = controller.request("Stopped before admission", new AbortController().signal);
			await stopHandoff(controller, async () => undefined, vi.fn());
			await fence;
			expect(await admission).toMatchObject({ accepted: false });
			expect(controller.state().status).toBe("none");
		},
	);

	it.skipIf(process.platform !== "linux")("refuses queued admission after queued branch navigation", async () => {
		const manager = backgroundManager();
		manager.appendMessage({ role: "user", content: "Original branch", timestamp: 1 });
		const controller = handoffController(manager);
		const fence = holdHandoffWrites(manager);
		const navigation = manager.queueMutation(() => manager.resetLeaf());
		const admission = controller.request("Work on the original branch");
		await Promise.all([fence, navigation]);
		expect(await admission).toMatchObject({ accepted: false });
		expect(controller.state().status).toBe("none");
	});

	it.skipIf(process.platform !== "linux").each(["unchanged", "progress", "resume", "replacement"])(
		"holds only the same goal execution after a queued %s while abort starts immediately",
		async (change) => {
			const manager = backgroundManager();
			const goal = createGoalState({
				goalId: "held-goal",
				userGoal: "Finish the review",
				now: new Date(0).toISOString(),
			});
			appendGoalStateSnapshot(manager, goal);
			const abort = vi.fn(async () => undefined);
			const failed = vi.fn();
			const fence = holdHandoffWrites(manager);
			const update = manager.queueMutation(() => {
				const now = new Date(2).toISOString();
				if (change === "progress") {
					let latest = goal;
					for (let i = 0; i < 130; i++) latest = applyGoalEvent(latest, { type: "progress", now });
					appendGoalStateSnapshot(manager, latest);
				}
				if (change === "resume") {
					const paused = applyGoalEvent(goal, { type: "pause_goal", now });
					const resumed = applyGoalEvent(paused, { type: "resume_goal", source: "owner", now });
					appendGoalStateSnapshot(manager, applyGoalEvent(resumed, { type: "progress", now }));
				}
				if (change === "replacement") {
					appendGoalStateSnapshot(manager, createGoalState({ goalId: "replacement", userGoal: "New work", now }));
				}
			});
			const port =
				change === "unchanged"
					? { sessionManager: manager }
					: { queueMutation: manager.queueMutation.bind(manager) };
			const stopped = stopSessionTurn(
				{
					...port,
					selfCompactionHandoff: handoffController(manager).handoff,
					getGoalStateSnapshot: () => getLatestGoalStateSnapshot(manager),
					saveGoalStateSnapshot: (state) => appendGoalStateSnapshot(manager, state),
					abort,
				},
				{ reason: "time limit", goalHold: "turn_time_bound: time limit" },
				failed,
			);
			expect(abort).toHaveBeenCalledTimes(1);
			expect(getLatestGoalStateSnapshot(manager)?.status).toBe("active");
			await Promise.all([stopped, fence, update]);
			const reopened = SessionManager.open(manager.getSessionFile()!, ownerSessionStorageRoots(manager.getCwd()));
			expect(getLatestGoalStateSnapshot(reopened)).toMatchObject({
				lifecycleEpoch: change === "resume" ? 1 : 0,
				goalId: change === "replacement" ? "replacement" : goal.goalId,
				status: change === "replacement" || change === "resume" ? "active" : "blocked",
			});
			expect(failed).not.toHaveBeenCalled();
		},
	);

	it("carries a legacy goal's lifecycle epoch through reopening and checkpoint decoding", () => {
		const now = new Date(0).toISOString();
		const { lifecycleEpoch: _epoch, ...legacy } = createGoalState({ goalId: "g", userGoal: "Review", now });
		const completed = applyGoalEvent(legacy, { type: "complete_goal_manually", now });
		const reopened = applyGoalEvent(completed, { type: "reopen_unproven_completion", reason: "Missing proof", now });
		const progressed = applyGoalEvent(reopened, { type: "progress", now });
		expect(parseGoalState(serializeGoalState(progressed))?.lifecycleEpoch).toBe(1);
		expect(parseGoalState(JSON.stringify({ ...progressed, lifecycleEpoch: -1 }))).toBeUndefined();
	});

	it("propagates abort failure to supervision separately from persistence errors", async () => {
		const controller = handoffController(SessionManager.inMemory(ownerSessionStorageRoots(tmpdir())));
		const failed = vi.fn();
		const error = new Error("abort failed");
		await expect(stopHandoff(controller, () => Promise.reject(error), failed)).rejects.toBe(error);
		expect(failed).not.toHaveBeenCalled();
	});

	it("wakes the destination branch when navigation interrupts foreground release", async () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
		const idle = Promise.withResolvers<void>();
		const warn = vi.fn();
		const wait = vi.fn<() => Promise<void>>(async () => undefined).mockImplementationOnce(() => idle.promise);
		const released = vi.fn();
		let foregroundBusy = true;
		const controller = handoffController(manager, {
			isForegroundBusy: () => foregroundBusy,
			waitForForegroundIdle: wait,
			warn,
			onTurnContextReleased: released,
		});
		await controller.request("Destination handoff");
		const destination = manager.getLeafId()!;
		manager.resetLeaf();
		controller.resetBranchState();
		await controller.request("Original handoff");
		const original = manager.getLeafId()!;
		controller.schedule();
		expect(wait).toHaveBeenCalledTimes(1);
		manager.branch(destination);
		controller.resetBranchState();
		controller.schedule();
		foregroundBusy = false;
		idle.resolve();
		await controller.whenSettled();
		expect(controller.state()).toMatchObject({ status: "answered", request: { note: "Destination handoff" } });
		expect(released).toHaveBeenCalledTimes(1);
		expect(warn).not.toHaveBeenCalled();
		manager.branch(original);
		controller.resetBranchState();
		expect(controller.state().status).toBe("pending");
	});

	it("reconciles committed admission, release, and abandonment when publication fails", async () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
		const append = manager.appendCustomEntry.bind(manager);
		vi.spyOn(manager, "appendCustomEntry").mockImplementation((type, data) => {
			const id = append(type, data);
			const identity = captureSessionAppendIdentity(manager.getSessionId(), manager.getSessionFile(), [
				manager.getEntry(id)!,
			]);
			throw new SessionAppendCommittedError({ ...identity, durability: "memory" }, new Error("publication failed"));
		});
		const warn = vi.fn();
		const released = vi.fn();
		const controller = handoffController(manager, { warn, onTurnContextReleased: released });
		expect(await controller.request("Continue after release")).toMatchObject({ accepted: true });
		controller.schedule();
		await controller.whenSettled();
		expect(controller.state().status).toBe("answered");
		expect(released).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledTimes(2);
		expect(await controller.request("Stop this note")).toMatchObject({ accepted: true });
		const failed = vi.fn();
		await controller.handoff.stop("time limit", failed);
		expect(failed).toHaveBeenCalledExactlyOnceWith(expect.any(SessionAppendCommittedError));
		expect(deriveSelfCompactionState(manager.getBranch()).status).toBe("abandoned");
		expect(controller.schedule()).toBe(false);
	});

	it.each(
		[
			null,
			[],
			{ floorTokens: -1 },
			{ floorTokens: Infinity },
			{ floorTokens: 0, tokensBefore: NaN },
			{ floorTokens: 0, laneKey: "" },
			{ floorTokens: 0, laneKey: "a".repeat(2049) },
		].map((releaseEvidence) => ({ releaseEvidence })),
	)("ignores a persisted request with malformed release evidence (%j)", ({ releaseEvidence }) => {
		const entry = {
			type: "custom",
			customType: SELF_COMPACTION_REQUEST_CUSTOM_TYPE,
			id: "row",
			parentId: null,
			timestamp: new Date(0).toISOString(),
			data: {
				id: "note",
				requestedAt: new Date(0).toISOString(),
				note: "Continue the review",
				level: "notice",
				tokens: 70_000,
				releaseEvidence,
			},
		} as const;
		expect(deriveSelfCompactionState([entry]).status).toBe("none");
	});

	it("unlocks a failed stop and retries abandonment only on return to its originating branch", async () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
		const ask = vi.fn<SelfCompactionControllerDeps["askForHandoff"]>(async () => undefined);
		const controller = handoffController(manager, { askForHandoff: ask });
		expect((await controller.request("Work to stop")).accepted).toBe(true);
		const shared = manager.getLeafId()!;
		const error = new Error("session write failed");
		const blocked = vi.spyOn(manager, "appendCustomEntry").mockImplementation(() => {
			throw error;
		});
		const failed = vi.fn();
		await stopHandoff(controller, async () => undefined, failed);
		expect(failed).toHaveBeenCalledExactlyOnceWith(error);
		expect(controller.state().status).toBe("abandoned");
		expect(controller.gateToolCall("read", assistantAnswer("read", 2))).toBeUndefined();
		expect(await controller.compactNow()).toEqual({ kind: "asked" });
		expect(ask).toHaveBeenCalledTimes(1);
		const original = manager.appendMessage({ role: "user", content: "Later on the original branch", timestamp: 3 });
		manager.branch(shared);
		controller.resetBranchState();
		blocked.mockRestore();
		expect(controller.schedule()).toBe(false);
		expect(manager.getLeafId()).toBe(shared);
		manager.appendMessage({ role: "user", content: "Sibling branch", timestamp: 4 });
		expect(await controller.compactNow()).toEqual({ kind: "asked" });
		expect(ask).toHaveBeenCalledTimes(2);
		expect(ask.mock.lastCall?.[0]).not.toHaveProperty("details.supersedesHandoffId");
		expect(deriveSelfCompactionState(manager.getBranch()).status).toBe("pending");
		manager.branch(original);
		controller.resetBranchState();
		expect(deriveSelfCompactionState(manager.getBranch()).status).toBe("pending");
		expect(controller.state().status).toBe("abandoned");
		expect(controller.schedule()).toBe(false);
		expect(deriveSelfCompactionState(manager.getBranch()).status).toBe("abandoned");
	});

	it.skipIf(process.platform !== "linux").each(["retry", "join", "navigate"])(
		"settles a fenced stop before queueing the owner request (%s)",
		async (scenario) => {
			const manager = backgroundManager();
			const ask = vi.fn(async () => {
				expect(manager.getLeafEntry()).toMatchObject({ customType: SELF_COMPACTION_ABANDONED_CUSTOM_TYPE });
			});
			const controller = handoffController(manager, { askForHandoff: ask });
			await controller.request("Work to stop");
			vi.spyOn(manager, "appendCustomEntry").mockImplementationOnce(() => {
				throw new Error("write failed");
			});
			await controller.handoff.stop("stop original");
			const fence = holdHandoffWrites(manager);
			const navigation = scenario === "navigate" ? manager.queueMutation(() => manager.resetLeaf()) : undefined;
			if (scenario === "join") controller.schedule();
			const outcome = controller.compactNow();
			expect(ask).not.toHaveBeenCalled();
			await Promise.all([fence, navigation]);
			expect(await outcome).toMatchObject({ kind: scenario === "navigate" ? "refused" : "asked" });
			expect(ask).toHaveBeenCalledTimes(scenario === "navigate" ? 0 : 1);
			if (scenario !== "navigate") {
				expect(deriveSelfCompactionState(manager.getBranch())).toMatchObject({
					status: "abandoned",
					abandonmentRecorded: true,
				});
			}
		},
	);

	it.skipIf(process.platform !== "linux")("renews abandonment after navigation overtakes a queued retry", async () => {
		const manager = backgroundManager();
		const controller = handoffController(manager);
		await controller.request("Stopped handoff");
		vi.spyOn(manager, "appendCustomEntry").mockImplementationOnce(() => {
			throw new Error("write failed");
		});
		await controller.handoff.stop("time limit");
		const selected = manager.getLeafId()!;
		manager.resetLeaf();
		controller.resetBranchState();
		manager.branch(selected);
		controller.resetBranchState();

		const fence = holdHandoffWrites(manager);
		const navigate = manager.queueMutation(() => {
			const departed = manager.getLeafId()!;
			manager.resetLeaf();
			controller.resetBranchState();
			return departed;
		});
		const stale = vi.fn();
		const retry = controller.handoff.stop("time limit", stale);
		await Promise.all([retry, fence]);
		expect(stale).toHaveBeenCalledTimes(1);
		expect(manager.getLeafId()).toBeNull();
		manager.branch(await navigate);
		controller.resetBranchState();
		expect(deriveSelfCompactionState(manager.getBranch()).status).toBe("pending");
		expect(controller.schedule()).toBe(false);
		expect(deriveSelfCompactionState(manager.getBranch()).status).toBe("abandoned");
	});

	it("stops a shared request on the selected branch and retains the first branch's pending stop", async () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
		const controller = handoffController(manager);
		await controller.request("Shared note");
		const shared = manager.getLeafId()!;
		vi.spyOn(manager, "appendCustomEntry").mockImplementationOnce(() => {
			throw new Error("first write failed");
		});
		const failed = vi.fn();
		await controller.handoff.stop("stop A", failed);
		expect(failed).toHaveBeenCalledTimes(1);
		const first = manager.appendMessage({ role: "user", content: "Branch A", timestamp: 2 });
		manager.branch(shared);
		controller.resetBranchState();
		await controller.handoff.stop("stop C", failed);
		expect(handoffController(manager).state().status).toBe("abandoned");
		expect(manager.getLeafEntry()).toMatchObject({ data: { reason: "its turn was stopped: stop C" } });
		manager.branch(first);
		controller.resetBranchState();
		expect(handoffController(manager).state().status).toBe("pending");
		expect(controller.state().status).toBe("abandoned");
		expect(controller.schedule()).toBe(false);
		expect(manager.getLeafEntry()).toMatchObject({ data: { reason: "its turn was stopped: stop A" } });
		expect(failed).toHaveBeenCalledTimes(1);
	});

	it.each(["pending", "compacted"])(
		"retries independent failed stops at a shared %s entry and its descendant",
		async (phase) => {
			const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
			const controller = handoffController(manager);
			const saved = await controller.request("Shared note");
			if (!saved.accepted) throw new Error(saved.reason);
			if (phase === "compacted")
				manager.appendCustomEntry(SELF_COMPACTION_RELEASED_CUSTOM_TYPE, { handoffId: saved.record.id });
			const shared = manager.getLeafId()!;
			const failing = vi.spyOn(manager, "appendCustomEntry").mockImplementation(() => {
				throw new Error("write failed");
			});
			const failed = vi.fn();
			await controller.handoff.stop("stop A", failed);
			const first = manager.appendMessage({ role: "user", content: "Branch A", timestamp: 2 });
			manager.branch(shared);
			controller.resetBranchState();
			await controller.handoff.stop("stop C", failed);
			expect(failed).toHaveBeenCalledTimes(2);
			failing.mockRestore();

			for (const [leaf, reason] of [
				[first, "stop A"],
				[shared, "stop C"],
			] as const) {
				manager.branch(leaf);
				controller.resetBranchState();
				expect(deriveSelfCompactionState(manager.getBranch()).status).toBe(phase);
				expect(controller.state().status).toBe("abandoned");
				expect(controller.schedule()).toBe(false);
				expect(manager.getLeafEntry()).toMatchObject({ data: { reason: `its turn was stopped: ${reason}` } });
				expect(controller.state().status).toBe("abandoned");
			}
		},
	);

	it("retires a returned stop only once its replacement commits", async () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
		const controller = handoffController(manager);
		await controller.request("First note");
		const first = manager.getLeafId()!;
		const failing = vi.spyOn(manager, "appendCustomEntry").mockImplementation(() => {
			throw new Error("write failed");
		});
		await controller.handoff.stop("stop first");
		manager.resetLeaf();
		manager.branch(first);
		controller.resetBranchState();
		expect((await controller.request("New note")).accepted).toBe(false);
		expect(controller.state().status).toBe("abandoned");
		failing.mockRestore();
		expect((await controller.request("New note")).accepted).toBe(true);
		manager.branch(first);
		controller.resetBranchState();
		expect(controller.state().status).toBe("pending");
	});

	it("suppresses automatic abandonment before a failing write and retries its terminal reason", async () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
		let history = true;
		const controller = handoffController(manager, {
			releasesAtTurnEnd: () => false,
			hasCompactableHistory: () => history,
		});
		await controller.request("Saved before history disappeared");
		history = false;
		vi.spyOn(manager, "appendCustomEntry").mockImplementationOnce(() => {
			throw new Error("write failed");
		});
		controller.schedule();
		await controller.whenSettled();
		expect(handoffController(manager).state().status).toBe("pending");
		expect(controller.gateToolCall("read", assistantAnswer("read", 2))).toBeUndefined();
		controller.resetBranchState();
		expect(controller.state().status).toBe("abandoned");
		expect(controller.schedule()).toBe(false);
		expect(manager.getLeafEntry()).toMatchObject({ data: { reason: "there is nothing left to compact" } });
	});

	it.each(["still suppressed", "retry committed", "assistant cleared"])(
		"replays a legacy owner request below notice (%s)",
		async (phase) => {
			const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
			let tokens = 70_000;
			const controller = handoffController(manager, {
				getContextUsage: () => ({ tokens, contextWindow: 100_000, percent: tokens / 1000 }),
			});
			await controller.request("Original work");
			const shared = manager.getLeafId()!;
			const failing = vi.spyOn(manager, "appendCustomEntry").mockImplementation(() => {
				throw new Error("write failed");
			});
			await controller.handoff.stop("stop original");
			manager.appendMessage({ role: "user", content: "Branch A", timestamp: 2 });
			manager.branch(shared);
			controller.resetBranchState();
			tokens = 100;
			manager.appendCustomMessageEntry(SELF_COMPACTION_OWNER_REQUEST_CUSTOM_TYPE, "Write a note", true);
			expect(controller.state().ownerRequested).toBe(true);
			failing.mockRestore();
			if (phase === "retry committed") {
				await controller.handoff.stop("stop this branch");
				expect(handoffController(manager).state()).toMatchObject({ status: "abandoned", ownerRequested: true });
			} else if (phase === "assistant cleared") {
				manager.appendMessage(assistantAnswer("Finished", 3));
				expect(controller.state().ownerRequested).toBe(false);
			}
			expect((await controller.request("Owner's new work")).accepted).toBe(phase !== "assistant cleared");
		},
	);

	it.each(["compacted", "delivered"])(
		"preserves the owner request across a suppressed %s tool reply",
		async (phase) => {
			const dir = mkdtempSync(join(tmpdir(), "pi-reopen-handoff-"));
			onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
			const roots = ownerSessionStorageRoots(dir);
			const manager = SessionManager.create(dir, roots);
			let tokens = 70_000;
			const usage = { getContextUsage: () => ({ tokens, contextWindow: 100_000, percent: tokens / 1000 }) };
			const controller = handoffController(manager, usage);
			const original = await controller.request("First note");
			if (!original.accepted) throw new Error(original.reason);
			const details = { handoffId: original.record.id };
			manager.appendCustomEntry(SELF_COMPACTION_RELEASED_CUSTOM_TYPE, details);
			if (phase === "delivered")
				manager.appendCustomMessageEntry(SELF_COMPACTION_HANDOFF_CUSTOM_TYPE, "First note", true, details);
			manager.appendCustomMessageEntry(SELF_COMPACTION_OWNER_REQUEST_CUSTOM_TYPE, "Earlier request", true, {
				supersedesHandoffId: "another-handoff",
			});
			expect(controller.state()).toMatchObject({ status: phase, ownerRequested: false });
			const failing = vi.spyOn(manager, "appendCustomEntry").mockImplementation(() => {
				throw new Error("write failed");
			});
			await controller.handoff.stop("stop first");
			tokens = 100;
			expect(await controller.compactNow()).toEqual({ kind: "asked" });
			manager.appendMessage({
				...assistantAnswer("", 3, "toolUse"),
				content: [{ type: "toolCall", id: "next", name: "self_compact", arguments: { note_to_self: "Follow up" } }],
			});
			expect(deriveSelfCompactionState(manager.getBranch())).toMatchObject({
				status: "abandoned",
				abandonmentRecorded: true,
				ownerRequested: true,
			});
			failing.mockRestore();
			manager.flushBufferedEntries();
			const reopened = handoffController(SessionManager.open(manager.getSessionFile()!, roots), usage);
			expect(reopened.state()).toMatchObject({ status: "abandoned", ownerRequested: true });
			expect((await reopened.request("Follow up")).accepted).toBe(true);
		},
	);

	it.skipIf(process.platform !== "linux")("publishes the release on its origin before queued navigation", async () => {
		const manager = backgroundManager();
		const observed: string[] = [];
		const warn = vi.fn();
		const controller = handoffController(manager, {
			warn,
			onTurnContextReleased: () => {
				observed.push(deriveSelfCompactionState(manager.getBranch()).status);
				throw new Error("listener failed");
			},
		});
		await controller.request("Release here");
		const fence = holdHandoffWrites(manager);
		controller.schedule();
		await Promise.resolve();
		const navigation = manager.queueMutation(() => manager.resetLeaf());
		await Promise.all([fence, navigation, controller.whenSettled()]);
		expect(observed).toEqual(["compacted"]);
		expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("listener failed"));
		expect(controller.state().status).toBe("none");
	});

	it.each([
		"close",
		"abort",
		"start error",
		"checkpoint error",
		"close on start receipt",
		"close on checkpoint receipt",
		"missing epoch",
		"stale epoch",
		"changed endpoint",
	] as const)("owns prepared compaction across %s", async (action) => {
		const receipt =
			action === "close on start receipt"
				? "compaction_start"
				: action === "close on checkpoint receipt"
					? "compaction"
					: undefined;
		const manager = receipt ? backgroundManager() : SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
		const settings = { enabled: true, keepRecentTokens: 0, reserveTokens: 1000, triggerPercent: 0.9 };
		const messages = [
			{ role: "user" as const, content: "older history", timestamp: 1 },
			{ role: "user" as const, content: "current request", timestamp: 2 },
		];
		manager.appendMessage(messages[0]!);
		const firstKeptEntryId = manager.appendMessage(messages[1]!);
		const { api, provider, id } = handoffModel;
		const engine = new ContextEngine({ laneFingerprint: laneFingerprintForModel(handoffModel) });
		manager.appendCustomEntry(COMPACTION_PREPARED_CUSTOM_TYPE, {
			...(action === "missing epoch" ? {} : { prefixEpoch: engine.epoch }),
			result: {
				summary: "prepared",
				firstKeptEntryId,
				tokensBefore: 50000,
				deterministic: { cause: "capacity" },
			},
			lane: { api, provider, id },
			preparedAt: 1,
			settingsKey: JSON.stringify({ settings, compactionModel: "", parentInputProjection: 1 }),
		});
		if (action === "stale epoch") engine.resetHistory();
		const requestModel =
			action === "changed endpoint" ? { ...handoffModel, baseUrl: "https://different.invalid" } : handoffModel;
		function publicationFailure(entryId: string): never {
			const identity = captureSessionAppendIdentity(manager.getSessionId(), manager.getSessionFile(), [
				manager.getEntry(entryId)!,
			]);
			throw new SessionAppendCommittedError({ ...identity, durability: "memory" }, new Error("publication failed"));
		}
		if (action === "checkpoint error") {
			const append = manager.appendCompaction.bind(manager);
			vi.spyOn(manager, "appendCompaction").mockImplementation((...args) => publicationFailure(append(...args)));
		} else if (action === "start error") {
			const append = manager.appendCompactionStart.bind(manager);
			vi.spyOn(manager, "appendCompactionStart").mockImplementation((...args) =>
				publicationFailure(append(...args)),
			);
		}
		let joined: Promise<boolean> | undefined;
		const started: boolean[] = [];
		const ended: boolean[] = [];
		const controller = new CompactionController({
			sessionManager: manager,
			agent: { state: { messages, tools: [] }, hasQueuedMessages: () => false },
			getPrefixEpoch: (model: Model<Api>) => engine.epochFor(model),
			getAdaptedSettings: () => settings,
			getCompactionModelSetting: () => "",
			getModel: () => handoffModel,
			resolveModel: () => handoffModel,
			getCacheEconomics: () => ({
				retained: { retained: 0, standardError: 0 },
				remainingRequests: 1,
				outcome: { afterRatio: 0.1, outputRatio: 0.01 },
			}),
			emit(event: Parameters<CompactionControllerDeps["emit"]>[0]) {
				if (event.type === "compaction_start") {
					started.push(controller.isCompacting);
					if (action === "checkpoint error") joined = controller.runAuto("threshold", false);
					if (action === "close" || action === "abort") controller[action]();
				}
				if (event.type === "compaction_end") ended.push(event.aborted);
			},
		} as unknown as CompactionControllerDeps);
		let closedOnReceipt = false;
		if (receipt)
			manager.onEntriesPersisted((event) => {
				if (event.entryIds.some((entryId) => manager.getEntry(entryId)?.type === receipt)) {
					closedOnReceipt = true;
					controller.close();
				}
			});
		const decision = await controller.admitProviderRequest({
			model: requestModel,
			nonCompactableTokens: 1000,
			requestTokens: 50000,
			attempt: 0,
		});
		await controller.settled();
		if (action === "missing epoch" || action === "stale epoch" || action === "changed endpoint") {
			expect(decision.action).toBe("send");
			expect(started).toEqual([]);
			expect(manager.getBranch().some((entry) => entry.type === "compaction")).toBe(false);
			return;
		}
		expect(started).toEqual([true]);
		expect(closedOnReceipt).toBe(Boolean(receipt));
		if (action === "checkpoint error") expect(await joined).toBe(false);
		expect(controller.isCompacting).toBe(false);
		const entries = manager.getBranch();
		const checkpoints = entries.filter((entry) => entry.type === "compaction");
		const starts = entries.filter((entry) => entry.type === "compaction_start");
		const ends = entries.filter((entry) => entry.type === "compaction_end");
		if (action === "close" || action === "abort") {
			expect(ended).toEqual([true]);
			expect([...starts, ...ends, ...checkpoints]).toHaveLength(0);
		} else {
			expect(ended).toEqual([receipt === "compaction_start"]);
			expect(starts).toHaveLength(1);
			expect(ends).toHaveLength(1);
			expect(ends[0]?.compactionId).toBe(starts[0]?.compactionId);
			if (action === "checkpoint error" || receipt === "compaction") {
				expect(decision.action).toBe("replan");
				expect(checkpoints).toHaveLength(1);
				expect(ends[0]).toMatchObject({
					outcome: "fallback",
					error: "capacity",
					compactionEntryId: checkpoints[0]?.id,
				});
			} else {
				expect(checkpoints).toHaveLength(0);
				expect(ends[0]?.outcome).toBe(receipt ? "cancelled" : "failure");
			}
		}
	});

	it("captures the releasing lane and floor from the admitted request despite a model switch", async () => {
		const origin = handoffModel;
		let selected = origin;
		let turn: object | undefined = {};
		const compaction = new CompactionController({
			getContinuousChatTurn: () => turn,
			getContinuousChatWire: () => ({}),
			getAdaptedSettings: () => ({ enabled: false }),
			getModel: () => selected,
		} as unknown as CompactionControllerDeps);
		await compaction.admitProviderRequest({
			model: origin,
			nonCompactableTokens: 4000,
			requestTokens: 70_000,
			attempt: 0,
		});
		selected = { ...origin, id: "switched" };
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
		const controller = handoffController(manager, {
			turnReleaseContext: () => compaction.turnRequestReleaseContext(),
		});
		expect(await controller.request("Continue the review")).toMatchObject({
			accepted: true,
			record: {
				releaseEvidence: { floorTokens: 4000, laneKey: cacheLaneKey(origin.api, origin.provider, origin.id) },
			},
		});
		await compaction.admitProviderRequest({ nonCompactableTokens: 1234, requestTokens: 45_000, attempt: 0 });
		expect(compaction.turnRequestReleaseContext()).toEqual({
			floorTokens: 1234,
			laneKey: cacheLaneKey(selected.api, selected.provider, selected.id),
		});
		turn = undefined;
		expect(compaction.turnRequestFloorTokens()).toBeUndefined();
		expect(await controller.request("Stale request")).toMatchObject({ accepted: false });
	});

	describe("worker early compaction pricing", () => {
		function pricingFixture(ledger?: DecisionLedgerStore) {
			const guard = new CacheLaneGuard({
				getSessionId: () => "owner",
				getCwd: () => tmpdir(),
				getDecisionLedger: () => ledger,
			});
			vi.spyOn(guard.knowledge, "compactionOutcome").mockReturnValue({
				afterRatio: 0.5,
				outputRatio: 0.1,
				laneEffectiveN: 10,
			});
			vi.spyOn(guard.knowledge, "lineage").mockReturnValue({ elapsed: 1, remaining: 31, lineages: 1 });
			const record = vi.spyOn(guard, "recordDecision");
			const messages: AgentMessage[] = [{ role: "user", content: "x".repeat(8_000), timestamp: 1 }];
			const messageOnly = estimateContextTokens(messages).tokens;
			const snapshot = {
				requestId: "first",
				reason: "initial" as const,
				api: handoffModel.api,
				provider: handoffModel.provider,
				modelId: handoffModel.id,
				effectiveConfigFingerprint: "config",
				systemFingerprint: "system",
				toolsFingerprint: "tools",
				historyFingerprint: "history",
				messageEntryIds: [],
			};
			return {
				record,
				admit: (id: string, tokens = messageOnly) =>
					guard.admitWorkerEarlyCompaction(id, handoffModel, tokens, messages),
				observe: (id: string, tokens: number) => guard.observeWorkerRequest(id, snapshot, tokens),
			};
		}

		const missingEnvelope = "insufficient_evidence: worker request envelope has not been measured yet";

		it("does not read worker messages, retention or lineage until there is compaction evidence", () => {
			const guard = new CacheLaneGuard({
				getSessionId: () => "owner",
				getCwd: () => tmpdir(),
				getDecisionLedger: () => undefined,
			});
			const history = vi.fn(() => "history");
			const messages: AgentMessage[] = [
				{
					role: "user",
					get content() {
						return history();
					},
					timestamp: 1,
				},
			];
			const retention = vi.spyOn(guard.knowledge, "currentRetention");
			const lineage = vi.spyOn(guard.knowledge, "lineage");
			expect(guard.admitWorkerEarlyCompaction("worker", handoffModel, 70_000, messages)).toBe(false);
			expect(history).not.toHaveBeenCalled();
			expect(retention).not.toHaveBeenCalled();
			expect(lineage).not.toHaveBeenCalled();
			vi.spyOn(guard.knowledge, "compactionOutcome").mockReturnValue({
				afterRatio: 0.5,
				outputRatio: 0.1,
				laneEffectiveN: 1,
			});
			guard.admitWorkerEarlyCompaction("worker", handoffModel, 70_000, messages);
			expect(history).toHaveBeenCalledOnce();
			guard.admitWorkerEarlyCompaction("worker", handoffModel, 70_000, messages);
			expect(history).toHaveBeenCalledOnce();
			expect(retention).toHaveBeenCalledTimes(2);
			expect(lineage).toHaveBeenCalledTimes(2);
		});

		it("defers without envelope evidence and gives current request overhead precedence", () => {
			const { record, admit, observe } = pricingFixture();
			expect(admit("worker")).toBe(false);
			expect(record.mock.lastCall?.[0].reason).toBe(missingEnvelope);
			observe("worker", 68_000);
			expect(admit("worker")).toBe(false);
			expect(record.mock.lastCall?.[0].detail).toMatchObject({ prefixTokens: 70_000, compactedTokens: 69_000 });
			// Save 1,000 cached tokens on 30 reads, pay a cold write for 69,000 and generate 200.
			expect(record.mock.lastCall?.[0].savingUsd).toBeCloseTo((30 * 1_000 * 0.1 - 69_000 * 1.25 - 200) / 1e6, 8);
			expect(admit("worker", 2_100)).toBe(true);
			expect(record.mock.lastCall?.[0].detail).toMatchObject({ prefixTokens: 2_100, compactedTokens: 1_100 });
			expect(admit("other-worker")).toBe(false);
			expect(record.mock.lastCall?.[0].reason).toBe(missingEnvelope);
		});

		it("prices a first request from the ledger median until the worker measures its own envelope", () => {
			const ledger = new DecisionLedgerStore({ databasePath: ":memory:" });
			onTestFinished(() => ledger.close());
			const now = Date.now();
			for (const prefixTokens of [40_000, 58_000, 80_000]) {
				ledger.recordWorkerPrefix({ sessionId: "previous", lane: "lane", observedAt: now, prefixTokens });
			}
			const { record, admit, observe } = pricingFixture(ledger);
			expect(admit("new-worker")).toBe(false);
			expect(record.mock.lastCall?.[0].detail).toMatchObject({ prefixTokens: 60_000, compactedTokens: 59_000 });
			observe("new-worker", 100);
			expect(admit("new-worker")).toBe(true);
			expect(record.mock.lastCall?.[0].detail).toMatchObject({ prefixTokens: 2_100, compactedTokens: 1_100 });
		});

		it("evicts the oldest of 128 worker envelopes and early verdicts, refreshing overwrites", () => {
			const { record, admit, observe } = pricingFixture();
			for (let i = 0; i < 128; i++) {
				observe(String(i), 68_000);
				admit(String(i));
			}
			observe("0", 100);
			expect(admit("0")).toBe(true);
			observe("128", 68_000);
			admit("128");
			record.mockClear();
			// Repeating a measured rejection records it again only if its verdict was evicted.
			admit("1", 70_000);
			expect(record).toHaveBeenCalledTimes(1);
			expect(admit("1")).toBe(false);
			expect(record.mock.lastCall?.[0].reason).toBe(missingEnvelope);
			expect(admit("0")).toBe(true);
			// Changing the supplied context forces a fresh verdict for this retained worker.
			expect(admit("128", 2_100)).toBe(true);
			expect(admit("128")).toBe(false);
			expect(record.mock.lastCall?.[0].detail).toMatchObject({ prefixTokens: 70_000, compactedTokens: 69_000 });
		});
	});

	it("keeps the worker capacity estimate out of its compactable learning sample", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-worker-compaction-basis-"));
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		const conversation = new WorkerConversationStore().create({
			...ownerSessionStorageRoots(dir),
			parentSessionId: "owner-session",
			logicalAgentId: "review-worker",
			cwd: dir,
			resourceProfileNames: [],
			contextPointers: [],
		});
		const start = Date.now();
		for (let turn = 0; turn < 6; turn++) {
			conversation.appendMessage({
				role: "user",
				content: `Review item ${turn}: ${"detail ".repeat(32)}`,
				timestamp: start + turn * 2,
			});
			conversation.appendMessage({
				...assistantAnswer(`Reviewed item ${turn}`, start + turn * 2 + 1),
				usage: { ...createEmptyUsage(), input: 70_000, totalTokens: 70_000 },
			});
		}
		const before = conversation.getProviderContext().messages;
		const tokensBefore = estimateCharacterTokens(before);
		expect(estimateContextTokens(before).tokens).toBeGreaterThan(tokensBefore);
		const retained = await conversation.compactProviderContext({ maxContextTokens: 1_000, keepRecentTokens: 16 });
		expect(retained.status).toBe("compacted_deterministic");
		expect(retained.compacted).toMatchObject({
			tokensBefore,
			tokensAfter: estimateCharacterTokens(retained.context.messages),
		});
		expect(retained.contextUsage).toEqual(estimateContextTokens(retained.context.messages));
	});

	it("migrates floor-inclusive ledger history and learns only from rows with a known basis", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-compaction-basis-"));
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		const path = join(dir, "ledger.sqlite");
		const old = new DatabaseSync(path);
		const now = Date.now();
		try {
			old.exec(`CREATE TABLE compaction_outcomes (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
				lane TEXT NOT NULL, observed_at INTEGER NOT NULL, tokens_before INTEGER NOT NULL, tokens_after INTEGER NOT NULL, output_tokens INTEGER NOT NULL)`);
			old.prepare("INSERT INTO compaction_outcomes VALUES (NULL, 'legacy', 'lane', ?, 70000, 4014, 14)").run(now);
		} finally {
			old.close();
		}
		const ledger = new DecisionLedgerStore({ databasePath: path });
		const compactable = {
			sessionId: "current",
			lane: "lane",
			observedAt: now,
			tokensBefore: 66_000,
			tokensAfter: 4014,
			outputTokens: 14,
		};
		const short = { ...compactable, tokensAfter: 14 };
		try {
			ledger.recordCompactionOutcome(compactable);
			ledger.recordCompactionOutcome(short);
			ledger.recordCompactionOutcome({ ...short, basis: "icm_note" });
		} finally {
			ledger.close();
		}
		const reopened = new DecisionLedgerStore({ databasePath: path });
		try {
			expect(reopened.compactionOutcomesSince(0)).toEqual([
				{ ...compactable, basis: "compactable" },
				{ ...short, basis: "icm_note" },
			]);
		} finally {
			reopened.close();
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
