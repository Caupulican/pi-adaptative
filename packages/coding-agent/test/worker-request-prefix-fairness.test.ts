import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
	type Api,
	type AssistantMessage,
	AssistantMessageEventStream,
	type Context,
	createEmptyUsage,
	type Message,
	type Model,
} from "@caupulican/pi-ai";
import { observeHistoryWork, providerMessagePrefix } from "@caupulican/pi-ai/history-work";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { hasSharedWorkerPrefix } from "../../ai/src/prompt-cache-reservation.ts";
import { ContextPipeline } from "../src/core/context-pipeline.ts";
import type { WorkerAttemptExecutorOptions } from "../src/core/delegation/worker-attempt-executor.ts";
import { createWorkerAttemptRequestPlanner } from "../src/core/delegation/worker-attempt-request-planner.ts";
import { WorkerContextForkStore } from "../src/core/delegation/worker-context-fork-store.ts";
import {
	type WorkerConversationRetentionPolicy,
	WorkerConversationStore,
} from "../src/core/delegation/worker-conversation-store.ts";
import { matchWorkerBirthPrefix, reserveWorkerPrefix } from "../src/core/delegation/worker-prefix-warmer.ts";
import { prepareWorkerAttemptPrompt } from "../src/core/delegation/worker-system-prompt.ts";
import { MetacognitiveSteering } from "../src/core/execution/metacognitive-delivery.ts";
import { ModelRegistry } from "../src/core/models/model-registry.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { ReflectionController } from "../src/core/reflection-controller.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { METACOGNITIVE_STEERING_CUSTOM_TYPE } from "../src/core/steering/metacognitive-steering.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";
import { AuthStorage } from "../src/core/storage/auth-storage.ts";
import { Agent } from "../src/kernel/agent.ts";
import type {
	AgentContext,
	AgentContextPlan,
	AgentContextWire,
	AgentLoopConfig,
	ProviderRequestSnapshotContext,
	SettledProviderTurn,
} from "../src/kernel/loop-config.ts";
import { immutableHistoryMessage } from "../src/kernel/message-revision.ts";
import { convertToLlm } from "../src/kernel/messages.ts";
import { startPlannedAgentProviderRequestWithId } from "../src/kernel/provider-request-planner.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import type { AgentMessage, AgentRequestId } from "../src/kernel/types.ts";

const openaiModel: Model<Api> = {
	id: "worker-fairness-openai",
	name: "Worker fairness OpenAI fixture",
	api: "openai-responses",
	provider: "fixture",
	baseUrl: "https://unused.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 100_000,
	maxTokens: 1_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

const anthropicModel: Model<Api> = {
	...openaiModel,
	id: "worker-fairness-anthropic",
	api: "anthropic-messages",
	provider: "anthropic",
};

function fixtureWorkspace(name: string, model: Model<Api> = openaiModel, files: Record<string, string> = {}) {
	const root = mkdtempSync(join(tmpdir(), `pi-worker-${name}-`));
	const agentDir = join(root, "agent");
	const cwd = join(root, "workspace");
	mkdirSync(cwd, { recursive: true });
	for (const [path, contents] of Object.entries(files)) {
		const file = join(cwd, path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, contents);
	}
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd);
	const parentSessionId = manager.getSessionId();
	const settings = SettingsManager.inMemory({ contextGc: { enabled: false } });
	const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
	const pipeline = new ContextPipeline({
		getTurnIndex: () => 1,
		getSessionManager: () => manager,
		getSettingsManager: () => settings,
		getModelRegistry: () => registry,
		getModel: () => model,
		getAgentDir: () => agentDir,
		getCwd: () => cwd,
		getActiveToolNames: () => [],
		isDisposed: () => false,
		getMemoryManager: () => ({ getContextMarkers: () => [] }),
		addSpawnedUsage: () => undefined,
		runIsolatedCompletion: async () => {
			throw new Error("Curation model is not used in prefix fairness fixtures.");
		},
	});
	function dispose() {
		pipeline.clearWorkerContextPolicyLanes();
		pipeline.releaseContextStorageOnDispose();
		rmSync(root, { recursive: true, force: true });
	}
	return { agentDir, cwd, parentSessionId, manager, settings, pipeline, dispose };
}

function assistantReply(model: Model<Api>, text: string, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: [{ type: "text", text }],
		usage: createEmptyUsage(),
		stopReason: "stop",
		timestamp,
	};
}

function blockedTurn(requestId: string, model: Model<Api>): SettledProviderTurn {
	return {
		requestId: requestId as AgentRequestId,
		assistant: assistantReply(model, "Blocked.", 1),
		verificationBlocksCompletion: true,
		toolResults: [],
	};
}

function createWorkerFixture(
	{ agentDir, cwd, parentSessionId, pipeline }: ReturnType<typeof fixtureWorkspace>,
	input: {
		agentId: string;
		model: Model<Api>;
		birthMessages: readonly Extract<Message, { role: "user" | "assistant" }>[];
		view: boolean;
		forkMode: { kind: "none" } | { kind: "last_user_turns"; count: number };
		knowledgeText?: () => string;
		steering?: MetacognitiveSteering;
		retentionPolicy?: WorkerConversationRetentionPolicy;
		recordCompactionOutcome?: WorkerAttemptExecutorOptions["recordCompactionOutcome"];
		warn?: WorkerAttemptExecutorOptions["warn"];
	},
) {
	const orchestrationHome = ownerOrchestrationHome(agentDir);
	const forkRef =
		input.birthMessages.length > 0
			? new WorkerContextForkStore({
					orchestrationHome,
					parentSessionId,
				}).capture({
					logicalAgentId: input.agentId,
					messages: input.birthMessages,
					view: input.view,
					forkMode: input.forkMode,
				})
			: undefined;
	const conversation = new WorkerConversationStore().create({
		agentDir,
		orchestrationHome,
		parentSessionId,
		logicalAgentId: input.agentId,
		cwd,
		resourceProfileNames: [],
		contextPointers: [],
		...(forkRef ? { birthContextForkReference: forkRef } : {}),
	});
	const prompt = prepareWorkerAttemptPrompt(
		{
			parentSessionId,
			model: input.model,
			toolSurface: { allowedTools: [] },
			workerContextFiles: [],
			laneCapability: undefined,
		},
		"Execute the delegated task.",
		[],
		() => true,
	);
	const options = {
		agentId: input.agentId,
		parentSessionId,
		model: input.model,
		grant: { role: "implementer", capabilities: [], budget: { maxTokens: 100_000 } },
		reportCapabilities: { rootAnswer: false },
		executionPlan: { readOnly: true, shellReadOnly: true, writePaths: [] },
		toolSurface: {
			allowedTools: [],
			tools: [],
			assertHealthy: () => undefined,
			pendingInvocations: () => undefined,
			gateway: input.retentionPolicy
				? undefined
				: { remainingAttemptTokenBudget: () => 50_000, remainingContextTokenBudget: () => 50_000 },
		},
		durableHandle: { attemptId: `attempt-${input.agentId}` },
		conversation,
		steering: input.steering,
		retentionPolicy: input.retentionPolicy,
		recordCompactionOutcome: input.recordCompactionOutcome,
		warn: input.warn ?? vi.fn(),
		knowledgeBroker: input.knowledgeText
			? {
					projectKnowledge: () => ({
						revision: 1,
						text: input.knowledgeText!(),
						includedCount: 1,
						omittedCount: 0,
						references: [],
						isCurrent: () => true,
					}),
				}
			: undefined,
		knowledgeCompactionReserveTokens: 0,
		planRequest: (messages: AgentMessage[], sentPrefixCount: number, signal?: AbortSignal, wire?: AgentContextWire) =>
			pipeline.planWorkerRequest(
				{
					agentId: input.agentId,
					model: input.model,
					compactionTriggerTokens: undefined,
					messages,
					sentPrefixCount,
					toolNames: [],
					...(signal ? { signal } : {}),
					...(wire ? { wire } : {}),
				},
				() => [],
			),
	} as unknown as WorkerAttemptExecutorOptions;
	const checkpointUsage = vi.fn();
	// Exercise the provider preflight and usage recording even on a deterministic fallback.
	const summarize = vi.fn<WorkerAttemptExecutorOptions["runIsolatedCompletion"]>(async (request) => {
		await request.requestPreflight!({
			model: input.model,
			context: request.requestContext ?? { systemPrompt: request.systemPrompt, messages: request.messages },
			maxTokens: request.maxTokens,
		});
		return {
			text: "Summarizer unavailable.",
			stopReason: "error",
			usage: { ...createEmptyUsage(), output: 7, totalTokens: 7 },
		};
	});
	const planner = createWorkerAttemptRequestPlanner(options, {
		attemptTools: [],
		checkpointUsage,
		runIsolatedCompletion: summarize,
		filesChanged: () => 0,
		progressFor: () => undefined,
	});
	return { conversation, prompt, planner, checkpointUsage, summarize };
}

function fixtureReflection(
	{ agentDir, manager, settings }: ReturnType<typeof fixtureWorkspace>,
	dispatched: Context[],
	reply: (turn: number) => AssistantMessage,
) {
	const agent = new Agent({
		initialState: { model: openaiModel },
		streamFn: (_model, context) => {
			dispatched.push(context);
			const stream = new AssistantMessageEventStream();
			const msg = reply(dispatched.length);
			stream.push({ type: "start", partial: msg });
			stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
			return stream;
		},
	});
	agent.resolveProviderRequestAuth = () => ({ apiKey: "fixture", providerAccountKey: "acct-inc" });
	return new ReflectionController({
		isDisposed: () => true,
		getAgentDir: () => agentDir,
		getReflectionSignal: () => new AbortController().signal,
		getAgent: () => agent,
		getSessionManager: () => manager,
		getSettingsManager: () => settings,
		ensureModelReady: async () => {},
		isRawStreamSimple: () => false,
		resolveTextToolCallProtocol: () => undefined,
	} as unknown as ConstructorParameters<typeof ReflectionController>[0]);
}

function createSteeringHost(sessionId: string) {
	return {
		getSessionId: () => sessionId,
		getSettings: () => ({ metacognition: { enabled: true } }),
		isDisposed: () => false,
		getLedger: () => undefined,
	};
}

function wireText(message: Message | undefined): string {
	if (!message || !("content" in message)) return "";
	if (typeof message.content === "string") return message.content;
	return message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

async function dispatchPlannedWorkerTurn(input: {
	worker: ReturnType<typeof createWorkerFixture>;
	model: Model<Api>;
	reasoning?: AgentLoopConfig["reasoning"];
	account?: string;
	overrideHistory?: AgentMessage[];
	tools?: AgentContext["tools"];
	textToolCallProtocol?: AgentLoopConfig["textToolCallProtocol"];
	usePrefix?: boolean;
	commitTransients?: boolean;
	persistSnapshot?: boolean;
	timestamp?: number;
}) {
	const { history, cursor } = input.worker.conversation.beginTranscriptCommit();
	const activeHistory = input.overrideHistory ?? history;
	const prefix = input.usePrefix ? input.worker.conversation.requestPrefix(history, cursor) : undefined;
	const birthPrefix = input.worker.conversation.readBirthPrefix();
	const activeBirth = matchWorkerBirthPrefix(activeHistory, birthPrefix)?.birth;
	const cache = input.worker.prompt.cacheOptions(activeHistory, false, activeBirth);
	const snapshots: ProviderRequestSnapshotContext[] = [];
	const dispatched: Context[] = [];
	let returnedPlanHead: number | undefined;
	try {
		const hooks = input.worker.planner.completionHooks(new AbortController().signal, vi.fn(), cache, birthPrefix);
		const started = await startPlannedAgentProviderRequestWithId(
			{
				systemPrompt: input.worker.prompt.systemPrompt,
				messages: activeHistory,
				tools: input.tools ?? [],
			},
			{
				model: input.model,
				...(input.reasoning !== undefined ? { reasoning: input.reasoning } : {}),
				...(input.textToolCallProtocol !== undefined ? { textToolCallProtocol: input.textToolCallProtocol } : {}),
				convertToLlm,
				resolveProviderRequestAuth: () => ({
					apiKey: "fixture",
					providerAccountKey: input.account ?? "acct",
				}),
				...(prefix ? { ...prefix.historyState, providerMessageProjectionOwner: prefix.state } : {}),
				admitProviderRequest: hooks.admitProviderRequest,
				planContext: async (request) => {
					const planned = await hooks.planContext(request);
					// The provider planner treats an absent count as a fully compactable history.
					returnedPlanHead = planned.nonCompactableHead ?? 0;
					return planned;
				},
				...(input.commitTransients
					? {
							onTransientRecordsCommitted: (records) => {
								for (const record of records) {
									if (
										record.role === "custom" ||
										record.role === "user" ||
										record.role === "assistant" ||
										record.role === "toolResult"
									) {
										input.worker.conversation.appendMessage(record);
									}
								}
							},
						}
					: {}),
				onProviderRequestSnapshot: (snapshot) => {
					snapshots.push(snapshot);
					if (input.persistSnapshot) input.worker.conversation.appendRequestSnapshot(snapshot);
				},
			},
			undefined,
			(_model, context) => {
				dispatched.push(context);
				const stream = new AssistantMessageEventStream();
				stream.push({
					type: "done",
					reason: "stop",
					message: assistantReply(input.model, "Done.", input.timestamp ?? 30),
				});
				return stream;
			},
			Boolean(input.usePrefix),
		);
		await started.stream.result();
	} finally {
		input.worker.conversation.abortTranscriptCommit(cursor);
	}
	return {
		worker: input.worker,
		cache,
		head: returnedPlanHead,
		snapshot: snapshots[0]!,
		dispatched: dispatched[0]!,
	};
}

function timerFixture() {
	return { now: Date.now, setTimeout: vi.fn(), clearTimeout: vi.fn() };
}

describe("worker request prefix fairness", () => {
	it("keeps shared ICM birth view unaliased and ahead of per-worker requestOnly projections, aliases worker tails, and coalesces only equal prefixes", async () => {
		const sharedRelPath = "packages/coding-agent/src/very-long-shared-module-name/shared-fixture.ts";
		const taskARelPath = "packages/coding-agent/src/very-long-worker-alpha-module/alpha-target.ts";
		const taskBRelPath = "packages/coding-agent/src/very-long-worker-beta-module/beta-target.ts";
		const parentRelPath = "packages/coding-agent/src/very-long-parent-alias-module/parent-minted.ts";
		const workspace = fixtureWorkspace("fairness", openaiModel, {
			[sharedRelPath]: "export const shared = true;\n",
			[taskARelPath]: "export const alpha = true;\n",
			[taskBRelPath]: "export const beta = true;\n",
			[parentRelPath]: "export const parent = true;\n",
		});
		const { cwd, parentSessionId, pipeline } = workspace;
		try {
			// Seed one real parent-minted path alias through PathAliasRuntime.
			const parentSync = pipeline.applyPathAliases([
				immutableHistoryMessage({ role: "user", content: `Parent inspected ${parentRelPath}.`, timestamp: 1 })!,
			]);
			parentSync.commitTable?.();
			const parentEntry = pipeline
				.peekPathAliasTable("foreground")
				.entries.find((entry) => entry.path === parentRelPath);
			expect(parentEntry).toBeDefined();

			const birthView: Extract<Message, { role: "user" }> = {
				role: "user",
				content: `<chat>\nShared view mentions ${sharedRelPath} and parent alias ${parentEntry!.id}.\n</chat>`,
				timestamp: 10,
			};
			const differentBirthView: Extract<Message, { role: "user" }> = {
				role: "user",
				content: `<chat>\nDifferent view mentions ${sharedRelPath}.\n</chat>`,
				timestamp: 10,
			};

			// Seed real metacognitive steering for worker A only.
			const steeringA = MetacognitiveSteering.worker(createSteeringHost(parentSessionId), "attempt-w-a", cwd)!;
			const seedPlan = steeringA.plan<AgentContextPlan>(
				{ messages: [] },
				{ requestId: () => "seed-a" as AgentRequestId },
			);
			seedPlan.commit?.();
			seedPlan.acceptProviderHistory?.(1);
			seedPlan.observeSettledTurn?.(blockedTurn("seed-a", openaiModel));

			const workerA = createWorkerFixture(workspace, {
				agentId: "w-a",
				model: openaiModel,
				birthMessages: [birthView],
				view: true,
				forkMode: { kind: "none" },
				knowledgeText: () => "Knowledge unique to worker alpha.",
				steering: steeringA,
			});
			const workerB = createWorkerFixture(workspace, {
				agentId: "w-b",
				model: openaiModel,
				birthMessages: [birthView],
				view: true,
				forkMode: { kind: "none" },
				knowledgeText: () => "Knowledge unique to worker beta.",
			});
			const workerC = createWorkerFixture(workspace, {
				agentId: "w-c",
				model: openaiModel,
				birthMessages: [differentBirthView],
				view: true,
				forkMode: { kind: "none" },
				knowledgeText: () => "Knowledge unique to worker gamma.",
			});

			workerA.conversation.appendMessage({
				role: "user",
				content: `Inspect ${taskARelPath} and keep ${taskARelPath} minimal.`,
				timestamp: 20,
			});
			workerB.conversation.appendMessage({
				role: "user",
				content: `Inspect ${taskBRelPath} and keep ${taskBRelPath} minimal.`,
				timestamp: 21,
			});
			workerC.conversation.appendMessage({
				role: "user",
				content: `Inspect ${taskARelPath}.`,
				timestamp: 22,
			});

			const runOne = (
				worker: typeof workerA,
				reasoning: AgentLoopConfig["reasoning"] = undefined,
				account = "acct-shared",
			) =>
				dispatchPlannedWorkerTurn({
					worker,
					model: openaiModel,
					reasoning,
					account,
					usePrefix: true,
					commitTransients: true,
					persistSnapshot: true,
					timestamp: 30,
				});

			const resA = await runOne(workerA);
			const resB = await runOne(workerB);
			const resC = await runOne(workerC);

			expect(resA.head).toBe(1);
			expect(resB.head).toBe(1);
			expect(resA.snapshot.requestOnlyMessageRange?.start).toBe(1);
			expect(resB.snapshot.requestOnlyMessageRange?.start).toBe(1);
			expect(resA.snapshot.requestOnlyCustomTypes).toContain(METACOGNITIVE_STEERING_CUSTOM_TYPE);
			expect(resA.snapshot.requestOnlyCustomTypes).toContain("knowledge_context");
			expect(resB.snapshot.requestOnlyCustomTypes).toEqual(["knowledge_context"]);

			// Birth row at index 0 stays byte-identical, unaliased, and marked with cacheBoundary across siblings.
			expect(resA.dispatched.messages[0]).toEqual({
				...birthView,
				content: [{ type: "text", text: birthView.content, cacheBoundary: true }],
			});
			expect(resB.dispatched.messages[0]).toEqual(resA.dispatched.messages[0]);

			// Per-worker requestOnly projections sit after birthView and ahead of the worker task.
			expect(wireText(resA.dispatched.messages[1])).toContain("Verify end-to-end");
			expect(wireText(resA.dispatched.messages[2])).toContain("Knowledge unique to worker alpha.");
			expect(wireText(resB.dispatched.messages[1])).toContain("Knowledge unique to worker beta.");
			expect(wireText(resA.dispatched.messages[3])).not.toContain(taskARelPath);
			expect(wireText(resB.dispatched.messages[2])).not.toContain(taskBRelPath);

			// Parent-minted alias referenced inside birthView is defined in the worker's tail legend.
			const legendA1 = wireText(resA.dispatched.messages.at(-1));
			expect(legendA1).toContain(`${parentEntry!.id}=${parentRelPath}`);

			// Turn 2 on worker A does not duplicate the parent-minted alias in the legend.
			workerA.conversation.appendMessage(assistantReply(openaiModel, "Done.", 30));
			workerA.conversation.appendMessage({ role: "user", content: "Follow up.", timestamp: 31 });
			const resA2 = await runOne(workerA);
			expect(resA2.dispatched.messages[0]).toEqual(resA.dispatched.messages[0]);
			const legendMatchesA2 = resA2.dispatched.messages.filter((message) =>
				wireText(message).includes(`${parentEntry!.id}=${parentRelPath}`),
			);
			expect(legendMatchesA2).toHaveLength(1);

			// Equal shared prefix coalesces on reserveWorkerPrefix and shares promptCacheKey.
			expect(resA.cache.promptCacheKey).toBe(resB.cache.promptCacheKey);
			expect(resC.cache.promptCacheKey).not.toBe(resA.cache.promptCacheKey);
			const timers = { now: Date.now, setTimeout: vi.fn(), clearTimeout: vi.fn() };
			const controller = new AbortController();
			const holder = await reserveWorkerPrefix(resA.snapshot, controller.signal, timers);
			const siblingAdmitted = vi.fn();
			const waiter = reserveWorkerPrefix(resB.snapshot, controller.signal, timers)?.then(siblingAdmitted);
			await setImmediate();
			expect(siblingAdmitted).not.toHaveBeenCalled();

			// Unequal birthView / account must NOT coalesce against worker A's held prefix.
			const differentBirthHolder = await reserveWorkerPrefix(resC.snapshot, controller.signal, timers);
			differentBirthHolder?.release(false);
			const differentAccount = await reserveWorkerPrefix(
				{ ...resA.snapshot, providerAccountKey: "acct-other" },
				controller.signal,
				timers,
			);
			differentAccount?.release(false);

			holder?.release(true);
			await waiter;
			expect(siblingAdmitted).toHaveBeenCalledOnce();
		} finally {
			workspace.dispose();
		}
	});

	it("preserves incremental provider projection without custom converter fallback across turns and requestOnly replacement", async () => {
		const workspace = fixtureWorkspace("incremental");
		const { cwd, parentSessionId } = workspace;
		const dispatched: Context[] = [];
		const reflection = fixtureReflection(workspace, dispatched, () =>
			assistantReply(openaiModel, "Ack.", Date.now()),
		);
		try {
			let knowledge = "Initial worker knowledge.";
			const steering = MetacognitiveSteering.worker(createSteeringHost(parentSessionId), "attempt-inc", cwd)!;
			const birthView: Extract<Message, { role: "user" }> = {
				role: "user",
				content: "<chat>\nStable shared birth view.\n</chat>",
				timestamp: 10,
			};
			const worker = createWorkerFixture(workspace, {
				agentId: "inc",
				model: openaiModel,
				birthMessages: [birthView],
				view: true,
				forkMode: { kind: "none" },
				knowledgeText: () => knowledge,
				steering,
			});
			worker.conversation.appendMessage({ role: "user", content: "Turn 1 task.", timestamp: 11 });

			const runTurn = async () => {
				const { history, cursor } = worker.conversation.beginTranscriptCommit();
				const prefix = worker.conversation.requestPrefix(history, cursor);
				const birthPrefix = worker.conversation.readBirthPrefix();
				const activeBirth = matchWorkerBirthPrefix(history, birthPrefix)?.birth;
				const cache = worker.prompt.cacheOptions(history, false, activeBirth);
				let snapshot: ProviderRequestSnapshotContext | undefined;
				try {
					await reflection.runIsolatedCompletion({
						prefixState: prefix.state,
						historyState: prefix.historyState,
						returnMessageSuffix: true,
						systemPrompt: worker.prompt.systemPrompt,
						history,
						messages: [],
						model: openaiModel,
						tools: [],
						...cache,
						laneKind: "worker",
						conversationId: `${parentSessionId}/worker:inc`,
						...worker.planner.completionHooks(new AbortController().signal, vi.fn(), cache, birthPrefix),
						onProviderRequestSnapshot: (next) => {
							snapshot = next;
							worker.conversation.appendRequestSnapshot(next);
						},
						onMessage: (message) => {
							worker.conversation.appendMessage(message);
						},
					});
				} finally {
					worker.conversation.abortTranscriptCommit(cursor);
				}
				return snapshot!;
			};

			const snap1 = await runTurn();
			expect(snap1.requestOnlyMessageRange?.start).toBe(1);
			// Turn 2 replaces knowledge_context AND enables metacognitive steering.
			const seedPlan = steering.plan<AgentContextPlan>(
				{ messages: [] },
				{ requestId: () => "seed-inc" as AgentRequestId },
			);
			seedPlan.commit?.();
			seedPlan.acceptProviderHistory?.(1);
			seedPlan.observeSettledTurn?.(blockedTurn("seed-inc", openaiModel));
			knowledge = "Updated worker knowledge.";
			worker.conversation.appendMessage({ role: "user", content: "Turn 2 task.", timestamp: 12 });

			const work = observeHistoryWork(worker.conversation);
			const snap2 = await runTurn();
			expect(snap2.requestOnlyMessageRange?.start).toBe(1);
			expect(dispatched[1]!.messages[0]).toEqual(dispatched[0]!.messages[0]);
			expect(wireText(dispatched[1]!.messages[1])).toContain("Verify end-to-end");
			expect(wireText(dispatched[1]!.messages[2])).toContain("Updated worker knowledge.");
			// Replacing request-only knowledge invalidates the snapshot's full-append proof. The
			// converter still has to reuse the shared birth and the unchanged provider history.
			expect([...work.fallbacks]).toEqual([["request-snapshot-history-unproven", 1]]);
			expect(providerMessagePrefix(dispatched[1]!.messages)?.count ?? 0).toBeGreaterThanOrEqual(1);
			expect(work.oldRowsRead).toBeLessThanOrEqual(16);
			expect(work.projectedRows).toBeLessThanOrEqual(6);
			expect(work.providerRowsConverted).toBeLessThanOrEqual(6);
		} finally {
			reflection.dispose();
			workspace.dispose();
		}
	});

	it("handles multi-message ICM birth, non-ICM forks, and post-compaction fallback", async () => {
		const workspace = fixtureWorkspace("birth-shapes");
		try {
			const birthView: Extract<Message, { role: "user" }> = {
				role: "user",
				content: "<chat>\nShared view.\n</chat>",
				timestamp: 1,
			};
			const u1: Extract<Message, { role: "user" }> = { role: "user", content: "Fork user 1.", timestamp: 2 };
			const a1 = assistantReply(openaiModel, "Fork assistant 1.", 3);
			const u2: Extract<Message, { role: "user" }> = { role: "user", content: "Fork user 2.", timestamp: 2 };
			const a2 = assistantReply(openaiModel, "Fork assistant 2.", 3);

			const runShape = async (
				agentId: string,
				birthMessages: readonly Extract<Message, { role: "user" | "assistant" }>[],
				view: boolean,
				forkMode: { kind: "none" } | { kind: "last_user_turns"; count: number },
				overrideHistory?: AgentMessage[],
			) => {
				const worker = createWorkerFixture(workspace, {
					agentId,
					model: openaiModel,
					birthMessages,
					view,
					forkMode,
					knowledgeText: () => `Knowledge ${agentId}.`,
				});
				worker.conversation.appendMessage({ role: "user", content: "Task.", timestamp: 4 });
				return dispatchPlannedWorkerTurn({
					worker,
					model: openaiModel,
					account: "acct",
					overrideHistory,
					timestamp: 5,
				});
			};

			const viewOnly = await runShape("view-only", [birthView], true, { kind: "none" });
			const icmForkA = await runShape("icm-fork-a", [birthView, u1, a1], true, {
				kind: "last_user_turns",
				count: 1,
			});
			const icmForkB = await runShape("icm-fork-b", [birthView, u1, a1], true, {
				kind: "last_user_turns",
				count: 1,
			});
			expect(icmForkA.head).toBe(3);
			expect(icmForkA.snapshot.requestOnlyMessageRange?.start).toBe(3);
			expect(icmForkA.dispatched.messages[0]).toEqual({
				...birthView,
				content: [{ type: "text", text: birthView.content, cacheBoundary: true }],
			});
			expect(icmForkA.dispatched.messages[1]).toEqual(u1);
			expect(icmForkA.dispatched.messages[2]).toEqual(a1);
			expect(wireText(icmForkA.dispatched.messages[3])).toContain("Knowledge icm-fork-a.");
			expect(icmForkA.cache.promptCacheKey).toBe(icmForkB.cache.promptCacheKey);
			expect(icmForkA.cache.promptCacheKey).not.toBe(viewOnly.cache.promptCacheKey);

			const nonIcmA = await runShape("non-icm-a", [u1, a1], false, { kind: "last_user_turns", count: 1 });
			const nonIcmB = await runShape("non-icm-b", [u1, a1], false, { kind: "last_user_turns", count: 1 });
			const nonIcmC = await runShape("non-icm-c", [u2, a2], false, { kind: "last_user_turns", count: 1 });
			expect(nonIcmA.head).toBe(2);
			expect(nonIcmA.snapshot.requestOnlyMessageRange?.start).toBe(2);
			expect(nonIcmA.dispatched.messages[0]).toEqual(u1);
			expect(nonIcmA.dispatched.messages[1]).toEqual(a1);
			expect(wireText(nonIcmA.dispatched.messages[2])).toContain("Knowledge non-icm-a.");
			expect(nonIcmA.cache.promptCacheKey).toBe(nonIcmB.cache.promptCacheKey);
			expect(nonIcmA.cache.promptCacheKey).not.toBe(nonIcmC.cache.promptCacheKey);

			// Post-compaction history without birth prefix falls back cleanly to head=0 and base promptCacheKey.
			const compacted = await runShape("compacted", [birthView], true, { kind: "none" }, [
				{ role: "compactionSummary", summary: "Compacted earlier task.", tokensBefore: 100, timestamp: 10 },
				{ role: "user", content: "Continue after compaction.", timestamp: 11 },
			]);
			expect(compacted.head).toBe(0);
			expect(compacted.snapshot.requestOnlyMessageRange?.start).toBe(0);
			expect(compacted.dispatched.messages.some((row) => wireText(row).includes(String(birthView.content)))).toBe(
				false,
			);
			expect(compacted.cache.promptCacheKey).toBe(compacted.worker.prompt.promptCacheKey);
		} finally {
			workspace.dispose();
		}
	});

	it("marks shared Anthropic worker prefix and aligns text-protocol primer before birth boundary", async () => {
		const workspace = fixtureWorkspace("anthropic-text", anthropicModel);
		try {
			const birthView: Extract<Message, { role: "user" }> = {
				role: "user",
				content: "<chat>\nShared provider birth view.\n</chat>",
				timestamp: 1,
			};
			const anthropicWorker = createWorkerFixture(workspace, {
				agentId: "anthropic",
				model: anthropicModel,
				birthMessages: [birthView],
				view: true,
				forkMode: { kind: "none" },
				knowledgeText: () => "Anthropic knowledge.",
			});
			anthropicWorker.conversation.appendMessage({ role: "user", content: "Task.", timestamp: 2 });
			const { snapshot: antSnapshot } = await dispatchPlannedWorkerTurn({
				worker: anthropicWorker,
				model: anthropicModel,
				account: "acct",
				timestamp: 3,
			});
			const antTimers = timerFixture();
			expect(reserveWorkerPrefix(antSnapshot, new AbortController().signal, antTimers)).toBeUndefined();
			expect(hasSharedWorkerPrefix(antSnapshot.context)).toBe(true);
			expect(antSnapshot.context.messages[0]).toEqual({
				...birthView,
				content: [{ type: "text", text: birthView.content, cacheBoundary: true }],
			});

			const textWorker = createWorkerFixture(workspace, {
				agentId: "text-proto",
				model: openaiModel,
				birthMessages: [birthView],
				view: true,
				forkMode: { kind: "none" },
				knowledgeText: () => "Text protocol knowledge.",
			});
			textWorker.conversation.appendMessage({ role: "user", content: "Task.", timestamp: 2 });
			const { snapshot: textSnapshot } = await dispatchPlannedWorkerTurn({
				worker: textWorker,
				model: openaiModel,
				account: "acct",
				tools: [
					{
						name: "lookup",
						label: "Lookup",
						description: "Read a file.",
						parameters: {},
						execute: async () => ({ content: [], details: undefined }),
					},
				],
				textToolCallProtocol: true,
				timestamp: 3,
			});
			expect(textSnapshot.requestOnlyMessageRange?.start).toBe(2);
			expect(textSnapshot.context.messages[1]).toEqual({
				...birthView,
				content: [{ type: "text", text: birthView.content, cacheBoundary: true }],
			});
			expect(wireText(textSnapshot.context.messages[2])).toContain("Text protocol knowledge.");

			const timers = timerFixture();
			const signal = new AbortController().signal;
			const held = await reserveWorkerPrefix(textSnapshot, signal, timers);
			const waiterDone = vi.fn();
			const waiting = reserveWorkerPrefix(
				{
					...textSnapshot,
					context: {
						...textSnapshot.context,
						messages: [
							textSnapshot.context.messages[0]!,
							textSnapshot.context.messages[1]!,
							{ role: "user", content: "Different request-only knowledge.", timestamp: 99 },
						],
					},
				},
				signal,
				timers,
			)?.then(waiterDone);
			await setImmediate();
			expect(waiterDone).not.toHaveBeenCalled();
			held?.release(true);
			await waiting;
			expect(waiterDone).toHaveBeenCalledOnce();
		} finally {
			workspace.dispose();
		}
	});

	it("bypasses unknown accounts, ignores non-wire metadata when coalescing, and keeps legacy cacheBoundary fallback", async () => {
		const workspace = fixtureWorkspace("account-bypass");
		try {
			const u1a: Extract<Message, { role: "user" }> = { role: "user", content: "Shared fork user.", timestamp: 1 };
			const a1a: AssistantMessage = {
				...assistantReply(openaiModel, "Shared fork assistant.", 2),
				usage: { ...createEmptyUsage(), input: 500, totalTokens: 500 },
			};
			const u1b: Extract<Message, { role: "user" }> = { role: "user", content: "Shared fork user.", timestamp: 99 };
			const a1b: AssistantMessage = {
				...assistantReply(openaiModel, "Shared fork assistant.", 100),
				usage: { ...createEmptyUsage(), input: 9_000, totalTokens: 9_000 },
			};
			const forkA = createWorkerFixture(workspace, {
				agentId: "meta-a",
				model: openaiModel,
				birthMessages: [u1a, a1a],
				view: false,
				forkMode: { kind: "last_user_turns", count: 1 },
				knowledgeText: () => "Meta A.",
			});
			const forkB = createWorkerFixture(workspace, {
				agentId: "meta-b",
				model: openaiModel,
				birthMessages: [u1b, a1b],
				view: false,
				forkMode: { kind: "last_user_turns", count: 1 },
				knowledgeText: () => "Meta B.",
			});
			const viewOnly = createWorkerFixture(workspace, {
				agentId: "view-flag",
				model: openaiModel,
				birthMessages: [{ role: "user", content: "Identical text.", timestamp: 1 }],
				view: true,
				forkMode: { kind: "none" },
			});
			const noView = createWorkerFixture(workspace, {
				agentId: "no-view-flag",
				model: openaiModel,
				birthMessages: [{ role: "user", content: "Identical text.", timestamp: 1 }],
				view: false,
				forkMode: { kind: "last_user_turns", count: 1 },
			});
			forkA.conversation.appendMessage({ role: "user", content: "Task A.", timestamp: 10 });
			forkB.conversation.appendMessage({ role: "user", content: "Task B.", timestamp: 11 });
			viewOnly.conversation.appendMessage({ role: "user", content: "Task.", timestamp: 12 });
			noView.conversation.appendMessage({ role: "user", content: "Task.", timestamp: 13 });

			const resA = await dispatchPlannedWorkerTurn({ worker: forkA, model: openaiModel, account: "acct-meta" });
			const resB = await dispatchPlannedWorkerTurn({ worker: forkB, model: openaiModel, account: "acct-meta" });
			const resView = await dispatchPlannedWorkerTurn({
				worker: viewOnly,
				model: openaiModel,
				account: "acct-meta",
			});
			const resNoView = await dispatchPlannedWorkerTurn({
				worker: noView,
				model: openaiModel,
				account: "acct-meta",
			});

			// Non-wire timestamp/usage differences do not split sibling promptCacheKey or prefix coalescing.
			expect(resA.cache.promptCacheKey).toBe(resB.cache.promptCacheKey);
			// view=true and view=false remain distinct cache keys even with identical user text.
			expect(resView.cache.promptCacheKey).not.toBe(resNoView.cache.promptCacheKey);

			const timers = timerFixture();
			const signal = new AbortController().signal;
			// Mandatory unknown-account bypass for non-Anthropic reservations.
			expect(
				reserveWorkerPrefix({ ...resA.snapshot, providerAccountKey: undefined }, signal, timers),
			).toBeUndefined();
			expect(reserveWorkerPrefix({ ...resA.snapshot, providerAccountKey: "" }, signal, timers)).toBeUndefined();
			expect(reserveWorkerPrefix({ ...resA.snapshot, providerAccountKey: "   " }, signal, timers)).toBeUndefined();

			// Equal wire prefix with different non-wire metadata coalesces under the same account.
			const holder = await reserveWorkerPrefix(resA.snapshot, signal, timers);
			const siblingAdmitted = vi.fn();
			const waiter = reserveWorkerPrefix(resB.snapshot, signal, timers)?.then(siblingAdmitted);
			await setImmediate();
			expect(siblingAdmitted).not.toHaveBeenCalled();

			// Distinct account does NOT coalesce against holder.
			const otherAcct = await reserveWorkerPrefix(
				{ ...resA.snapshot, providerAccountKey: "acct-other" },
				signal,
				timers,
			);
			otherAcct?.release(false);

			holder?.release(true);
			await waiter;
			expect(siblingAdmitted).toHaveBeenCalledOnce();

			// Legacy cacheBoundary fallback remains active when requestOnlyMessageRange.start === 0.
			const marked = (text: string, tail: string, timestamp: number): ProviderRequestSnapshotContext => ({
				...resA.snapshot,
				providerAccountKey: "acct-legacy-boundary",
				requestOnlyMessageRange: { start: 0, count: 0 },
				context: {
					...resA.snapshot.context,
					messages: [
						{ role: "user", content: [{ type: "text", text, cacheBoundary: true }], timestamp },
						{ role: "user", content: tail, timestamp: timestamp + 1 },
					],
				},
			});
			const legacyA = await reserveWorkerPrefix(marked("Legacy view", "Task 1", 1), signal, timers);
			const legacyBAdmitted = vi.fn();
			const legacyB = reserveWorkerPrefix(marked("Legacy view", "Task 2", 50), signal, timers)?.then(
				legacyBAdmitted,
			);
			await setImmediate();
			expect(legacyBAdmitted).not.toHaveBeenCalled();
			const legacyDifferent = await reserveWorkerPrefix(
				marked("Different legacy view", "Task 1", 1),
				signal,
				timers,
			);
			legacyDifferent?.release(false);
			legacyA?.release(true);
			await legacyB;
			expect(legacyBAdmitted).toHaveBeenCalledOnce();
		} finally {
			workspace.dispose();
		}
	});

	it("stays on the compacted view after mid-attempt compaction and invalidates mutable birth head cache", async () => {
		const workspace = fixtureWorkspace("compaction-state");
		const { parentSessionId } = workspace;
		try {
			const birthView: Extract<Message, { role: "user" }> = {
				role: "user",
				content: "<chat>\nShared view before compaction.\n</chat>",
				timestamp: 1,
			};
			const recordCompactionOutcome = vi.fn();
			const worker = createWorkerFixture(workspace, {
				agentId: "compact-mid",
				model: openaiModel,
				birthMessages: [birthView],
				view: true,
				forkMode: { kind: "none" },
				retentionPolicy: { maxContextTokens: 5_000, keepRecentTokens: 16 },
				recordCompactionOutcome,
			});
			worker.conversation.appendMessage({ role: "user", content: "Turn 1 task.", timestamp: 2 });

			const birthPrefix = worker.conversation.readBirthPrefix();
			const cache = worker.prompt.cacheOptions(
				worker.conversation.getProviderContext().messages,
				false,
				birthPrefix,
			);
			const failure = vi.fn();
			const hooks = worker.planner.completionHooks(new AbortController().signal, failure, cache, birthPrefix);
			for (let step = 0; step < 6; step++) {
				worker.conversation.appendMessage({
					role: "user",
					content: `Step ${step}: ${"detail ".repeat(32)}`,
					timestamp: 10 + step * 2,
				});
				worker.conversation.appendMessage(assistantReply(openaiModel, `Done step ${step}.`, 11 + step * 2));
			}
			worker.conversation.appendMessage({ role: "user", content: "Look up the two values.", timestamp: 30 });
			const dispatched: Context[] = [];
			const reflection = fixtureReflection(workspace, dispatched, (turn) => {
				const reply = assistantReply(openaiModel, "Done.", 30 + turn);
				if (turn > 2) return reply;
				return {
					...reply,
					content: [{ type: "toolCall", id: `lookup-${turn}`, name: "lookup", arguments: { turn } }],
					stopReason: "toolUse",
					usage: {
						...createEmptyUsage(),
						input: turn === 1 ? 70_000 : 300,
						totalTokens: turn === 1 ? 70_000 : 300,
					},
				};
			});
			const { history, cursor } = worker.conversation.beginTranscriptCommit();
			const prefix = worker.conversation.requestPrefix(history, cursor);
			const snapshots: ProviderRequestSnapshotContext[] = [];
			try {
				const response = await reflection.runIsolatedCompletion({
					prefixState: prefix.state,
					historyState: prefix.historyState,
					returnMessageSuffix: true,
					systemPrompt: worker.prompt.systemPrompt,
					history,
					messages: [],
					model: openaiModel,
					tools: [
						{
							name: "lookup",
							label: "Lookup",
							description: "Look up one value.",
							parameters: Type.Object({ turn: Type.Number() }),
							execute: async (id) => ({
								content: [{ type: "text", text: `value-${id}` }],
								details: undefined,
							}),
						},
					],
					maxTurns: 4,
					...cache,
					...hooks,
					laneKind: "worker",
					conversationId: `${parentSessionId}/worker:compact-mid`,
					onProviderRequestSnapshot: (next) => {
						snapshots.push(next);
						worker.conversation.appendRequestSnapshot(next);
					},
					onMessage: (message) => {
						worker.conversation.appendMessage(message);
					},
				});
				expect(response.stopReason).toBe("stop");
				expect(
					worker.conversation.commitTranscript(cursor, response.messageSuffix!, { appendMissing: false }),
				).toBe(0);
				expect(response.messageSuffix!.filter((message) => message.role === "toolResult").map(wireText)).toEqual([
					"value-lookup-1",
					"value-lookup-2",
				]);
			} finally {
				reflection.dispose();
				worker.conversation.abortTranscriptCommit(cursor);
			}
			expect(dispatched).toHaveLength(3);
			expect(snapshots).toHaveLength(3);
			expect(dispatched[0]!.messages[0]).toEqual({
				...birthView,
				content: [{ type: "text", text: birthView.content, cacheBoundary: true }],
			});
			const [, after, next] = snapshots;
			expect(after!.sourceContext.messages[0]?.role).toBe("compactionSummary");
			expect(next!.sourceContext.messages[0]).toBe(after!.sourceContext.messages[0]);
			for (const snapshot of [after!, next!]) {
				expect(snapshot.requestOnlyMessageRange?.start ?? 0).toBe(0);
				expect(snapshot.context.messages.some((m) => wireText(m) === birthView.content)).toBe(false);
			}
			expect(
				dispatched[2]!.messages.some((row) => row.role === "toolResult" && wireText(row) === "value-lookup-2"),
			).toBe(true);
			expect(
				worker.conversation.getProviderContext().messages.filter((row) => row.role === "compactionSummary"),
			).toHaveLength(1);
			expect(recordCompactionOutcome).toHaveBeenCalledTimes(1);
			expect(worker.summarize).toHaveBeenCalledTimes(1);
			expect(worker.checkpointUsage).toHaveBeenCalledTimes(1);
			expect(recordCompactionOutcome).toHaveBeenCalledWith(expect.objectContaining({ outputTokens: 7 }));
			expect(failure).not.toHaveBeenCalled();

			// Even if a caller hands it the old loop buffer, a failed reread must prevent dispatch.
			const readError = new Error("Canonical transcript unavailable");
			vi.spyOn(worker.conversation, "compactProviderContext").mockRejectedValueOnce(readError);
			await expect(
				startPlannedAgentProviderRequestWithId(
					{ systemPrompt: worker.prompt.systemPrompt, messages: [birthView], tools: [] },
					{ model: openaiModel, convertToLlm, ...hooks },
					undefined,
					() => {
						throw new Error("Stale dispatch");
					},
				),
			).rejects.toBe(readError);
			expect(failure).toHaveBeenCalledWith(readError);

			// Mutable birth row edited in place must not reuse a stale resolveBirthHead cache entry.
			const mutableWorker = createWorkerFixture(workspace, {
				agentId: "mutable-head",
				model: openaiModel,
				birthMessages: [birthView],
				view: true,
				forkMode: { kind: "none" },
			});
			const mutableBirth: Extract<Message, { role: "user" }> = { ...birthView };
			const mutableMessages: AgentMessage[] = [
				mutableBirth,
				{ role: "user", content: "Mutable task.", timestamp: 2 },
			];
			const { planContext: mutablePlanFn } = mutableWorker.planner.completionHooks(
				new AbortController().signal,
				vi.fn(),
				cache,
				mutableWorker.conversation.readBirthPrefix(),
			);
			const beforeMutation = await mutablePlanFn({
				model: openaiModel,
				messages: mutableMessages,
				sentPrefixCount: 0,
				attempt: 0,
				wire: {},
			});
			expect(beforeMutation.nonCompactableHead).toBe(1);
			mutableBirth.content = "Mutated in place.";
			const afterMutation = await mutablePlanFn({
				model: openaiModel,
				messages: mutableMessages,
				sentPrefixCount: 0,
				attempt: 0,
				wire: {},
			});
			expect(afterMutation.nonCompactableHead ?? 0).toBe(0);
		} finally {
			workspace.dispose();
		}
	});

	it("ignores forked parent assistant usage before the worker replies and compacts once worker usage exceeds limit", async () => {
		const workspace = fixtureWorkspace("fork-usage");
		try {
			const u1: Extract<Message, { role: "user" }> = { role: "user", content: "Parent question.", timestamp: 1 };
			const a1: AssistantMessage = {
				...assistantReply(openaiModel, "Parent answer.", 2),
				usage: { ...createEmptyUsage(), input: 120_000, totalTokens: 120_000 },
			};
			const recordCompactionOutcome = vi.fn();
			const worker = createWorkerFixture(workspace, {
				agentId: "fork-usage",
				model: openaiModel,
				birthMessages: [u1, a1],
				view: false,
				forkMode: { kind: "last_user_turns", count: 1 },
				retentionPolicy: { maxContextTokens: 10_000, keepRecentTokens: 16 },
				recordCompactionOutcome,
			});
			worker.conversation.appendMessage({ role: "user", content: "Worker task.", timestamp: 3 });

			const policy = { maxContextTokens: 10_000, keepRecentTokens: 16 };
			const beforeReply = await worker.conversation.compactProviderContext(policy);
			expect(beforeReply.status).toBe("within_limit");
			expect(beforeReply.contextUsage.usageTokens).toBe(0);
			expect(beforeReply.contextUsage.tokens).toBeLessThan(10_000);

			const turn1 = await dispatchPlannedWorkerTurn({ worker, model: openaiModel, account: "acct-usage" });
			expect(turn1.head).toBe(2);
			expect(recordCompactionOutcome).not.toHaveBeenCalled();

			// Once the worker appends its own oversized assistant usage, compaction triggers.
			worker.conversation.appendMessage({
				...assistantReply(openaiModel, "Worker reply.", 4),
				usage: { ...createEmptyUsage(), input: 12_000, totalTokens: 12_000 },
			});
			worker.conversation.appendMessage({
				role: "user",
				content: `Worker follow-up: ${"detail ".repeat(32)}`,
				timestamp: 5,
			});
			const afterReply = await worker.conversation.compactProviderContext(policy);
			expect(afterReply.status).toBe("compacted_deterministic");
			expect(afterReply.context.messages[0]?.role).toBe("compactionSummary");
		} finally {
			workspace.dispose();
		}
	});
});
