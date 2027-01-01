import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import {
	type Api,
	type AssistantMessage,
	AssistantMessageEventStream,
	createEmptyUsage,
	type Model,
} from "@caupulican/pi-ai";
import { observeHistoryWork } from "@caupulican/pi-ai/history-work";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { describe, expect, it, vi } from "vitest";
import { hostFinding } from "../src/core/autonomy/host-findings.ts";
import {
	acknowledgeWorkerClaimReview,
	appendWorkerClaimSnapshot,
	getLatestWorkerClaimSnapshot,
} from "../src/core/delegation/session-worker-claim.ts";
import { readWorkerActionMutationProgress, WorkerActionJournal } from "../src/core/delegation/worker-action-journal.ts";
import {
	type WorkerWriteEvidence,
	workerExecutionEvidence,
	workerToolCompletionNote,
	workerWriteCitation,
} from "../src/core/delegation/worker-attempt-tools.ts";
import { normalizeWorkerClaimForHost } from "../src/core/delegation/worker-claim.ts";
import {
	WORKER_ATTEMPT_USAGE_BOUNDARY_CUSTOM_TYPE,
	WorkerConversation,
	WorkerConversationStore,
} from "../src/core/delegation/worker-conversation-store.ts";
import {
	retainCancelledWorkerMutationClaim,
	WorkerMutationEvidence,
} from "../src/core/delegation/worker-mutation-evidence.ts";
import { reserveWorkerPrefix, WorkerPrefixReservation } from "../src/core/delegation/worker-prefix-warmer.ts";
import { runProviderCompletionWithBackoff } from "../src/core/delegation/worker-provider-backoff.ts";
import { commandReceiptFor, receiptAlias, workerCommandCheckCitation } from "../src/core/delegation/worker-receipts.ts";
import {
	buildNeedsMoreRequest,
	buildReportRequest,
	createSubmitReportTool,
	hostVerifiedChecks,
	judgeSubmittedReport,
	resolvedCheckReceipt,
	type WorkerReportCapture,
} from "../src/core/delegation/worker-report.ts";
import { createWorkerReportFollowUp } from "../src/core/delegation/worker-report-follow-up.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { createWorkerResultContract } from "../src/core/orchestration/worker-result-adapter.ts";
import { ReflectionController } from "../src/core/reflection-controller.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";
import { getActiveSessionBranchEntries } from "../src/core/storage/session-snapshot.ts";
import { Agent } from "../src/kernel/agent.ts";
import { createAgentLoopContinuationState, runAgentLoop } from "../src/kernel/agent-loop.ts";
import type { WorkerClaim, WorkerRequest } from "../src/kernel/autonomy-contracts.ts";
import type { AgentContext } from "../src/kernel/loop-config.ts";
import { advanceMessageContentRevision } from "../src/kernel/message-revision.ts";
import { convertToLlm } from "../src/kernel/messages.ts";
import { renderPathAliasLegend } from "../src/kernel/path-alias-legend.ts";
import { MAX_SESSION_ENTRY_VISIT_COUNT, SessionManager } from "../src/kernel/session/session-manager.ts";
import { reconcileTransientRecords, recordedTransientKinds } from "../src/kernel/transient-records.ts";
import type { AgentMessage } from "../src/kernel/types.ts";

const updatedAt = "2026-11-17T20:53:54.000Z";
const request: WorkerRequest = {
	id: "task",
	instructions: "Update the report.",
	route: { tier: "medium", risk: "scoped-write", confidence: 1, reasonCode: "fixture", reasons: [] },
	envelope: { id: "grant", capabilities: ["filesystem.write"], allowedPaths: [process.cwd()] },
};

function sessionManager(): SessionManager {
	return SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
}

function workerConversation(session: SessionManager): WorkerConversation {
	return new WorkerConversation(session, {
		provider: "pi",
		sessionId: session.getSessionId(),
		cwd: process.cwd(),
		resourceProfileNames: [],
		contextPointers: [],
	});
}

const workerModel: Model<Api> = {
	id: "worker",
	name: "Worker",
	api: "openai-responses",
	provider: "fixture",
	baseUrl: "https://unused.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 100_000,
	maxTokens: 1_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function prefixContext(messages: AgentMessage[] = []): AgentContext {
	return { messages, systemPrompt: "Worker instructions.", tools: [] };
}

it("releases a waiting worker prefix on real output before the isolated tool loop finishes", async () => {
	const agentDir = mkdtempSync(path.join(tmpdir(), "pi-worker-prefix-"));
	const manager = sessionManager();
	const settings = SettingsManager.inMemory({ memorySystem: "icm" });
	const reservations = new AbortController();
	const { signal } = reservations;
	const stream = new AssistantMessageEventStream();
	const opened = Promise.withResolvers<void>();
	const agent = new Agent({
		initialState: { model: workerModel },
		streamFn: () => {
			opened.resolve();
			return stream;
		},
	});
	const controller = new ReflectionController({
		isDisposed: () => true,
		getAgentDir: () => agentDir,
		getReflectionSignal: () => signal,
		getAgent: () => agent,
		getSessionManager: () => manager,
		getSettingsManager: () => settings,
		ensureModelReady: async () => {},
		isRawStreamSimple: () => false,
		resolveTextToolCallProtocol: () => undefined,
	} as unknown as ConstructorParameters<typeof ReflectionController>[0]);
	const partial: AssistantMessage = {
		role: "assistant",
		api: workerModel.api,
		provider: workerModel.provider,
		model: workerModel.id,
		content: [{ type: "text", text: "" }],
		usage: createEmptyUsage(),
		timestamp: 1,
		stopReason: "stop",
	};
	const timers = { now: Date.now, setTimeout: vi.fn(), clearTimeout: vi.fn() };
	let holder: Awaited<ReturnType<typeof reserveWorkerPrefix>>;
	const admitted = vi.fn();
	const release = vi.fn(() => holder?.release());
	const completion = controller.runIsolatedCompletion({
		laneKind: "worker",
		cacheRetention: "short",
		model: workerModel,
		tools: [],
		systemPrompt: agentDir,
		messages: [{ role: "user", content: "Check cancellation", timestamp: 0 }],
		onProviderRequestSnapshot: async (context) => {
			const bound = { ...context, providerAccountKey: "fixture#isolated" };
			holder = await reserveWorkerPrefix(bound, signal, timers);
			void reserveWorkerPrefix(bound, signal, timers)?.then(admitted);
		},
		onFirstAssistantToken: release,
	});
	try {
		await Promise.race([
			opened.promise,
			completion.then(() => {
				throw new Error("Child loop never opened the stream");
			}),
		]);
		stream.push({ type: "start", partial });
		stream.push({ type: "text_delta", contentIndex: 0, delta: "", partial });
		await setImmediate();
		// The cold owner's expiry and its follower's personal deadline are independent.
		expect(timers.setTimeout).toHaveBeenCalledTimes(2);
		expect(admitted).not.toHaveBeenCalled();
		for (const delta of ["a", "b"]) stream.push({ type: "text_delta", contentIndex: 0, delta, partial });
		await setImmediate();
		expect(release).toHaveBeenCalledTimes(1);
		expect(admitted).toHaveBeenCalledTimes(1);
		expect(timers.clearTimeout).toHaveBeenCalledTimes(2);
	} finally {
		// Also release a waiter that inherited the reservation if an assertion failed early.
		reservations.abort();
		stream.push({ type: "done", reason: "stop", message: { ...partial, content: [{ type: "text", text: "ab" }] } });
		await completion.finally(() => {
			controller.dispose();
			rmSync(agentDir, { recursive: true, force: true });
		});
	}
});

it("clears first-token notification after an empty Turn 1 and aborts the stream if it throws", async () => {
	const agentDir = mkdtempSync(path.join(tmpdir(), "pi-worker-first-token-"));
	const manager = sessionManager();
	const settings = SettingsManager.inMemory({ memorySystem: "icm" });
	const controllerAbort = new AbortController();
	let turn = 0;
	let thrownStreamSignal: AbortSignal | undefined;
	const agent = new Agent({
		initialState: { model: workerModel },
		streamFn: (_model, _context, options) => {
			turn += 1;
			const stream = new AssistantMessageEventStream();
			if (turn === 1) {
				const toolMsg: AssistantMessage = {
					role: "assistant",
					api: workerModel.api,
					provider: workerModel.provider,
					model: workerModel.id,
					content: [{ type: "toolCall", id: "call-1", name: "ping", arguments: {} }],
					usage: createEmptyUsage(),
					timestamp: 1,
					stopReason: "toolUse",
				};
				queueMicrotask(() => {
					stream.push({ type: "done", reason: "toolUse", message: toolMsg });
				});
			} else if (turn === 2) {
				const textMsg: AssistantMessage = {
					role: "assistant",
					api: workerModel.api,
					provider: workerModel.provider,
					model: workerModel.id,
					content: [{ type: "text", text: "ok" }],
					usage: createEmptyUsage(),
					timestamp: 2,
					stopReason: "stop",
				};
				queueMicrotask(() => {
					stream.push({ type: "start", partial: { ...textMsg, content: [{ type: "text", text: "" }] } });
					stream.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: textMsg });
					stream.push({ type: "done", reason: "stop", message: textMsg });
				});
			} else {
				thrownStreamSignal = options?.signal;
				const partial: AssistantMessage = {
					role: "assistant",
					api: workerModel.api,
					provider: workerModel.provider,
					model: workerModel.id,
					content: [{ type: "text", text: "" }],
					usage: createEmptyUsage(),
					timestamp: 3,
					stopReason: "stop",
				};
				queueMicrotask(() => {
					stream.push({ type: "start", partial });
					stream.push({ type: "text_delta", contentIndex: 0, delta: "x", partial });
				});
			}
			return stream;
		},
	});
	const controller = new ReflectionController({
		isDisposed: () => true,
		getAgentDir: () => agentDir,
		getReflectionSignal: () => controllerAbort.signal,
		getAgent: () => agent,
		getSessionManager: () => manager,
		getSettingsManager: () => settings,
		ensureModelReady: async () => {},
		isRawStreamSimple: () => false,
		resolveTextToolCallProtocol: () => undefined,
	} as unknown as ConstructorParameters<typeof ReflectionController>[0]);
	try {
		const onFirstEmpty = vi.fn();
		const result = await controller.runIsolatedCompletion({
			laneKind: "worker",
			cacheRetention: "short",
			model: workerModel,
			tools: [
				{
					name: "ping",
					label: "Ping",
					description: "Ping",
					parameters: Type.Object({}),
					readOnly: true,
					execute: async () => ({ content: [{ type: "text", text: "pong" }], details: {} }),
				},
			],
			systemPrompt: agentDir,
			messages: [{ role: "user", content: "Check empty turn", timestamp: 0 }],
			onFirstAssistantToken: onFirstEmpty,
		});
		expect(result.text).toBe("ok");
		expect(onFirstEmpty).not.toHaveBeenCalled();

		await expect(
			controller.runIsolatedCompletion({
				laneKind: "worker",
				cacheRetention: "short",
				model: workerModel,
				tools: [],
				systemPrompt: agentDir,
				messages: [{ role: "user", content: "Check throw abort", timestamp: 0 }],
				onFirstAssistantToken: () => {
					throw new Error("first-token observer boom");
				},
			}),
		).rejects.toThrow("first-token observer boom");
		expect(thrownStreamSignal?.aborted).toBe(true);
	} finally {
		controller.dispose();
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("skips prefix coordination without a proven account identity", () => {
	const context = {
		model: workerModel,
		context: { systemPrompt: "unbound test", tools: [], messages: [] },
		reasoning: undefined,
	};
	const timers = { now: Date.now, setTimeout: vi.fn(), clearTimeout: vi.fn() };
	const signal = new AbortController().signal;
	for (const providerAccountKey of [undefined, "", " "])
		expect(reserveWorkerPrefix({ ...context, providerAccountKey }, signal, timers)).toBeUndefined();
	expect(timers.setTimeout).not.toHaveBeenCalled();
});

it("reacquires a failed prefix on provider retry and cancels a blocked request before recording it", async () => {
	const context = {
		model: workerModel,
		providerAccountKey: "prefix-retry",
		context: { systemPrompt: "retry-prefix-test", tools: [], messages: [] },
		reasoning: undefined,
	};
	const signal = new AbortController().signal;
	const timers = { now: Date.now, setTimeout: vi.fn(), clearTimeout: vi.fn() };
	const recorded = vi.fn();
	let sibling: ReturnType<typeof reserveWorkerPrefix>;
	let attempt = 0;
	await runProviderCompletionWithBackoff({
		provider: workerModel.provider,
		laneId: "retry-prefix",
		warn: vi.fn(),
		onAttemptFailure: vi.fn(),
		timers: { ...timers, setTimeout: queueMicrotask },
		async attempt() {
			const prefix = new WorkerPrefixReservation();
			try {
				attempt++;
				const pending = prefix.acquire(context, signal, timers);
				if (attempt === 1) {
					await pending;
					recorded();
					sibling = reserveWorkerPrefix(context, signal, timers);
					throw new Error("503 Service Unavailable");
				}
				const owner = await sibling;
				expect(timers.setTimeout).toHaveBeenCalledTimes(4);
				expect(timers.clearTimeout).toHaveBeenCalledTimes(2);
				const aborted = new AbortController();
				const waiting = new WorkerPrefixReservation().acquire(context, aborted.signal, timers).then(recorded);
				aborted.abort(new Error("cancelled before dispatch"));
				await expect(waiting).rejects.toThrow("cancelled before dispatch");
				expect(recorded).toHaveBeenCalledTimes(1);
				owner?.release(false);
				await pending;
				recorded();
				prefix.settle(true);
				return { text: "ok", usage: createEmptyUsage(), stopReason: "stop" };
			} finally {
				prefix.settle(false);
			}
		},
	});
	expect(attempt).toBe(2);
	expect(recorded).toHaveBeenCalledTimes(2);
	expect(timers.setTimeout).toHaveBeenCalledTimes(6);
	expect(timers.clearTimeout).toHaveBeenCalledTimes(6);
});

describe("worker mutation review", () => {
	it.each([100, 1_000, 10_000])("carries the accepted worker mark across %i history rows", async (historySize) => {
		const agentDir = mkdtempSync(path.join(tmpdir(), "pi-worker-request-prefix-"));
		try {
			const options = {
				agentDir,
				orchestrationHome: ownerOrchestrationHome(agentDir),
				parentSessionId: "owner-session",
				logicalAgentId: "worker-request",
				cwd: agentDir,
				resourceProfileNames: [],
				contextPointers: [],
			};
			const resumeContext = new WorkerConversationStore().create(options).getResumeContext();
			const timestamp = "2026-11-17T20:53:54.000Z";
			const id = (index: number) => `seed-${index.toString(16)}`;
			const seed = Array.from({ length: historySize }, (_, index) =>
				JSON.stringify({
					type: "message",
					id: id(index),
					parentId: index === 0 ? null : id(index - 1),
					timestamp,
					message: { role: "user", content: `Worker task ${index}.`, timestamp: index },
				}),
			);
			appendFileSync(resumeContext.sessionFile!, `${seed.join("\n")}\n`);
			const conversation = new WorkerConversationStore().open({
				...options,
				resumeContext,
				expectedLogicalAgentId: options.logicalAgentId,
			});
			const request = async (timestamp: number): Promise<number> => {
				const { history, cursor } = conversation.beginTranscriptCommit();
				const prefix = conversation.requestPrefix(history, cursor);
				let plannedBelow = -1;
				try {
					await runAgentLoop(
						[],
						prefixContext(history),
						{
							model: workerModel,
							convertToLlm,
							resolveProviderRequestAuth: () => ({ apiKey: "fixture", providerAccountKey: "account" }),
							...prefix.historyState,
							borrowProviderSnapshotSource: true,
							providerMessageProjectionOwner: prefix.state,
							planContext: async ({ messages, sentPrefixCount }) => {
								plannedBelow = sentPrefixCount;
								return { messages };
							},
							onProviderRequestSnapshot: (snapshot) => {
								conversation.appendRequestSnapshot(snapshot);
							},
						},
						(event) => {
							if (event.type === "message_end" && event.message.role === "assistant") {
								conversation.cacheResponseHistory();
								conversation.appendMessage(event.message);
							}
						},
						undefined,
						() => {
							const response: AssistantMessage = {
								role: "assistant",
								api: workerModel.api,
								provider: workerModel.provider,
								model: workerModel.id,
								content: [{ type: "text", text: "Done." }],
								usage: createEmptyUsage(),
								stopReason: "stop",
								timestamp,
							};
							const stream = new AssistantMessageEventStream();
							stream.push({ type: "start", partial: response });
							stream.push({ type: "done", reason: "stop", message: response });
							return stream;
						},
						{ ...createAgentLoopContinuationState(), providerRequestPrefixState: prefix.state },
					);
				} finally {
					conversation.abortTranscriptCommit(cursor);
				}
				return plannedBelow;
			};
			expect(await request(historySize)).toBe(0);
			conversation.appendMessage({ role: "user", content: "Continue.", timestamp: historySize + 1 });
			const work = observeHistoryWork(conversation);
			expect(await request(historySize + 2)).toBe(historySize);
			expect(work.oldRowsRead).toBeLessThanOrEqual(5);
			expect(work.coldPayloadLoads).toBe(0);
			expect(work.oldBytesRecompressed).toBe(0);
			expect(work.projectedRows).toBeLessThanOrEqual(2);
			expect(work.providerRowsConverted).toBeLessThanOrEqual(4);
			// The synthetic provider receives one complete array assembled from stable references.
			expect(work.copiedRows).toBeLessThanOrEqual(historySize + 4);
			expect(work.fallbacks.size).toBe(0);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("carries a durable worker's accepted prefix through the next transcript handoff", () => {
		const agentDir = mkdtempSync(path.join(tmpdir(), "pi-worker-prefix-"));
		try {
			const conversation = new WorkerConversationStore().create({
				agentDir,
				orchestrationHome: ownerOrchestrationHome(agentDir),
				parentSessionId: "owner-session",
				logicalAgentId: "warm-worker",
				cwd: agentDir,
				resourceProfileNames: [],
				contextPointers: [],
			});
			for (let index = 0; index < 96; index++) {
				conversation.appendMessage({ role: "user", content: "Historical worker task.", timestamp: index });
			}
			const initial = conversation.beginTranscriptCommit();
			const prefix = conversation.requestPrefix(initial.history, initial.cursor);
			const history = prefix.historyState.workingHistory.refresh(initial.history);
			prefix.state.reconcileRequestScope?.(workerModel, "account", prefixContext(history));
			prefix.state.sentPrefixCount = prefix.state.sanitizerSentPrefixCount = history.length;
			prefix.state.acceptSource?.(history);
			conversation.abortTranscriptCommit(initial.cursor);
			conversation.appendMessage({ role: "user", content: "Next worker task.", timestamp: 96 });

			const work = observeHistoryWork(conversation);
			const resumed = conversation.beginTranscriptCommit();
			conversation.requestPrefix(resumed.history, resumed.cursor);
			const resumedHistory = prefix.historyState.workingHistory.refresh(resumed.history);
			prefix.state.reconcileRequestScope?.(workerModel, "account", prefixContext(resumedHistory));
			expect(resumedHistory).toHaveLength(97);
			expect(prefix.state.sentPrefixCount).toBe(96);
			expect(prefix.state.sanitizerSentPrefixCount).toBe(96);
			expect(work.oldRowsRead).toBeLessThanOrEqual(2);
			expect(work.copiedRows).toBeLessThanOrEqual(2);
			expect(work.oldBytesRecompressed).toBe(0);
			expect(work.fallbacks.size).toBe(0);
			conversation.abortTranscriptCommit(resumed.cursor);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("replays typed worker records across retries without duplicating authority or the alias legend", () => {
		const agentDir = mkdtempSync(path.join(tmpdir(), "pi-worker-records-"));
		try {
			const conversation = new WorkerConversationStore().create({
				agentDir,
				orchestrationHome: ownerOrchestrationHome(agentDir),
				parentSessionId: "owner-session",
				logicalAgentId: "retry-worker",
				cwd: agentDir,
				resourceProfileNames: [],
				contextPointers: [],
			});
			const legend = {
				v: 1,
				k: "path_alias_legend",
				excludesLocalShell: true,
				entries: [{ id: "p1", path: "/project/src" }],
			} as const;
			const slots = [
				{ kind: "authority_context", content: "Scoped write access." },
				{ kind: legend.k, content: renderPathAliasLegend(legend), cumulative: true, record: legend },
			];
			conversation.appendMessage({ role: "user", content: slots[0]!.content, timestamp: 1 });
			const first = conversation.beginTranscriptCommit();
			const prefix = conversation.requestPrefix(first.history, first.cursor);
			const working = prefix.historyState.workingHistory.refresh(first.history);
			prefix.state.reconcileRequestScope?.(workerModel, "account", prefixContext(working));
			const { records } = reconcileTransientRecords(working, slots, working);
			expect(records).toHaveLength(2);
			for (const record of records) {
				if (record.role !== "custom") throw new Error("Expected a typed host record");
				conversation.appendMessage(record);
				working.push(record);
			}
			const wire = convertToLlm(working);
			prefix.state.sentPrefixCount = prefix.state.sanitizerSentPrefixCount = working.length;
			prefix.state.acceptSource?.(working);
			conversation.abortTranscriptCommit(first.cursor);

			const retry = conversation.beginTranscriptCommit();
			conversation.requestPrefix(retry.history, retry.cursor);
			const resumed = prefix.historyState.workingHistory.refresh(retry.history);
			prefix.state.reconcileRequestScope?.(workerModel, "account", prefixContext(resumed));
			expect(prefix.state.sentPrefixCount).toBe(3);
			expect(prefix.state.sanitizerSentPrefixCount).toBe(3);
			const concurrent = conversation.beginTranscriptCommit();
			for (const history of [resumed, concurrent.history]) {
				expect(Object.isFrozen(history[1])).toBe(true);
				expect(recordedTransientKinds(history).get(legend.k)?.record).toEqual(legend);
				expect(reconcileTransientRecords(history, slots, history).records).toEqual([]);
				expect(convertToLlm(history)).toEqual(wire);
				const changed = [{ kind: "authority_context", content: "Read-only access." }];
				expect(reconcileTransientRecords(history, changed, history).records).toHaveLength(1);
			}
			expect(conversation.getProviderMessages()).toEqual(wire);
			conversation.abortTranscriptCommit(concurrent.cursor);
			conversation.abortTranscriptCommit(retry.cursor);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("rejects an untracked nested edit even when both accepted and next history alias it", () => {
		const conversation = workerConversation(sessionManager());
		const history = [{ role: "user" as const, content: [{ type: "text" as const, text: "accepted" }], timestamp: 1 }];
		const prefix = conversation.requestPrefix();
		prefix.state.reconcileRequestScope?.(workerModel, "account", prefixContext(history));
		prefix.state.sentPrefixCount = prefix.state.sanitizerSentPrefixCount = 1;
		prefix.acceptSource(history);
		history[0]!.content[0]!.text = "edited";
		conversation.requestPrefix();
		prefix.state.reconcileRequestScope?.(workerModel, "account", prefixContext(history));
		expect(prefix.state.sentPrefixCount).toBe(0);
		expect(prefix.state.sanitizerSentPrefixCount).toBe(0);
	});

	it("rewinds at a published edit to an aliased accepted row but ignores edits in other conversations", () => {
		const conversation = workerConversation(sessionManager());
		const history = [{ role: "user" as const, content: "accepted", timestamp: 1 }];
		const prefix = conversation.requestPrefix();
		const reconcile = () => prefix.state.reconcileRequestScope?.(workerModel, "account", prefixContext(history));
		reconcile();
		prefix.acceptSource(history);
		prefix.state.sentPrefixCount = prefix.state.sanitizerSentPrefixCount = 1;
		advanceMessageContentRevision({});
		conversation.requestPrefix();
		reconcile();
		expect(prefix.state.sentPrefixCount).toBe(1);
		history[0]!.content = "edited";
		advanceMessageContentRevision(history[0]!);
		conversation.requestPrefix();
		reconcile();
		expect(prefix.state.sentPrefixCount).toBe(0);
		expect(prefix.state.sanitizerSentPrefixCount).toBe(0);
	});

	it("re-anchors carried request marks using exact scalar and compound views within both history lengths", () => {
		const conversation = workerConversation(sessionManager());
		const prefix = conversation.requestPrefix();
		prefix.state.reconcileRequestScope?.(workerModel, "account", prefixContext());
		const reanchor = (next: AgentMessage[]) =>
			conversation.requestPrefix().state.reconcileRequestScope?.(workerModel, "account", prefixContext(next));
		const scalar = { role: "user", content: 'One "quoted"\nline', timestamp: 1 } as const;
		const blocks = [{ type: "text" as const, text: "Original compound view" }];
		prefix.acceptSource([scalar, { role: "user", content: blocks, timestamp: 2 }]);
		prefix.state.sentPrefixCount = prefix.state.sanitizerSentPrefixCount = 3;
		const next = [
			{ ...scalar, timestamp: 3 },
			{ role: "user" as const, content: blocks.map((block) => ({ ...block })), timestamp: 4 },
		];
		reanchor(next);
		expect(prefix.state.sentPrefixCount).toBe(2);
		expect(prefix.state.sanitizerSentPrefixCount).toBe(2);

		blocks[0]!.text = "Edited compound view";
		reanchor(next);
		expect(prefix.state.sentPrefixCount).toBe(1);
		expect(prefix.state.sanitizerSentPrefixCount).toBe(1);
		reanchor([{ ...scalar, content: "Different scalar view" }]);
		expect(prefix.state.sentPrefixCount).toBe(0);
		expect(prefix.state.sanitizerSentPrefixCount).toBe(0);
	});

	it.each([
		{
			previous: { role: "branchSummary", summary: "Before", fromId: "from", timestamp: 1 },
			next: { role: "branchSummary", summary: "After", fromId: "from", timestamp: 1 },
		},
		{
			previous: { role: "compactionSummary", summary: "Before", tokensBefore: 1, timestamp: 1 },
			next: { role: "compactionSummary", summary: "After", tokensBefore: 1, timestamp: 1 },
		},
		{
			previous: {
				role: "bashExecution",
				command: "ls",
				output: "before",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: 1,
			},
			next: {
				role: "bashExecution",
				command: "ls",
				output: "after",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: 1,
			},
		},
	] satisfies { previous: AgentMessage; next: AgentMessage }[])(
		"reopens the carried prefix when $previous.role renders different content",
		({ previous, next }) => {
			const conversation = workerConversation(sessionManager());
			const history: AgentMessage[] = [previous];
			const prefix = conversation.requestPrefix();
			prefix.state.reconcileRequestScope?.(workerModel, "account", prefixContext(history));
			prefix.acceptSource(history);
			prefix.state.sentPrefixCount = prefix.state.sanitizerSentPrefixCount = 1;
			const newHistory: AgentMessage[] = [next];
			conversation.requestPrefix().state.reconcileRequestScope?.(workerModel, "account", prefixContext(newHistory));
			expect(prefix.state.sentPrefixCount).toBe(0);
			expect(prefix.state.sanitizerSentPrefixCount).toBe(0);
		},
	);

	it.each([
		"account",
		"unknown account",
		"model",
		"base URL",
		"prompt",
		"tool provider description",
		"tool disclosure",
		"branch",
	] as const)("clears both carried marks when the worker changes %s", (change) => {
		const manager = sessionManager();
		const root = manager.appendSessionInfo("Original branch");
		manager.appendSessionInfo("Prior leaf");
		const conversation = workerConversation(manager);
		const history: AgentMessage[] = [{ role: "user", content: "Continue work.", timestamp: 1 }];
		const tool = {
			name: "check",
			label: "Check",
			description: "Check the workspace.",
			providerDescription: "Read the workspace status.",
			neverDefer: false,
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: undefined }),
		};
		const context = { ...prefixContext(history), tools: [tool] };
		const prefix = conversation.requestPrefix();
		prefix.state.reconcileRequestScope?.(workerModel, "account", context);
		prefix.acceptSource(history);
		prefix.state.sentPrefixCount = prefix.state.sanitizerSentPrefixCount = 1;
		const previousMemory = prefix.state.sanitizerMemory;
		let model = workerModel;
		let account: string | undefined = "account";
		if (change === "account") account = "other";
		if (change === "unknown account") account = undefined;
		if (change === "model") model = { ...workerModel, id: "other-model" };
		if (change === "base URL") model = { ...workerModel, baseUrl: "https://other.invalid" };
		if (change === "prompt") context.systemPrompt = "Different instructions.";
		if (change === "tool provider description")
			context.tools = [{ ...tool, providerDescription: "A different provider-facing command." }];
		if (change === "tool disclosure") context.tools = [{ ...tool, neverDefer: true }];
		if (change === "branch") {
			manager.branch(root);
			conversation.requestPrefix();
		}
		prefix.state.reconcileRequestScope?.(model, account, context);
		expect(prefix.state.sentPrefixCount).toBe(0);
		expect(prefix.state.sanitizerSentPrefixCount).toBe(0);
		expect(prefix.state.sanitizerMemory).not.toBe(previousMemory);
	});

	it("repairs a subdirectory path from this attempt's evidence without repeating the edit", () => {
		const judge = (changedFiles: string[], files: string[]) =>
			judgeSubmittedReport({
				context: { writeCapable: true, verifier: false, requirementIds: [] },
				cwd: path.resolve("packages/app"),
				receipts: [],
				changedFiles,
				submitted: {
					status: "completed",
					summary: "Updated slugify.",
					blockers: [],
					inconclusive: [],
					findings: [],
					reasonCodes: [],
					report: {
						changes: files.map((file) => ({ file, what: "Updated slugify." })),
						checks: [],
						requirements: [],
						assumptions: [],
						regressions: [],
						remaining: [],
					},
				},
			});
		const changed = ["util.ts"];
		const firstReport = buildReportRequest({
			context: { writeCapable: true, verifier: false, requirementIds: [] },
			receipts: [],
			changedFiles: changed,
		});
		expect(firstReport).toContain("No command receipts were recorded");
		const rejected = judge(changed, ["packages/app/util.ts"]);
		expect(rejected.verdict).toBe("rejected");
		const review = buildNeedsMoreRequest(rejected, [], changed);
		expect(review).toContain("Files the host recorded as changed: 'util.ts'");
		expect(review).toContain("without repeating that edit");
		expect(judge(changed, changed).verdict).toBe("accepted");

		const priorAttemptOnly = judge([], changed);
		expect(priorAttemptOnly.verdict).toBe("rejected");
		const empty = buildReportRequest({
			context: { writeCapable: true, verifier: false, requirementIds: [] },
			receipts: [],
			changedFiles: [],
		});
		expect(empty).toContain("Leave changes empty");
		expect(empty).toContain("unrecorded shell changes or uncertain effects in the summary");
		expect(buildNeedsMoreRequest(priorAttemptOnly, [], [])).toContain("Leave changes empty");
		expect(judge([], []).verdict).toBe("accepted");
	});

	it("accepts the command-result receipt citation without copying command bytes", async () => {
		const receipt = commandReceiptFor({
			requestId: "request",
			toolCallId: "call",
			toolName: "bash",
			args: { command: "printf  'proof'" },
			isError: false,
			result: { details: { exitCode: 0 } },
		})!;
		const citation = JSON.parse(workerCommandCheckCitation(receipt)!);
		const capture: WorkerReportCapture = {};
		const receipts = [receipt];
		const tool = createSubmitReportTool(capture, { rootAnswer: false, progress: false }, () => receipts);
		const base = { status: "completed" as const, summary: "Checked the change." };
		const judge = () =>
			judgeSubmittedReport({
				context: { writeCapable: false, verifier: false, requirementIds: [] },
				cwd: process.cwd(),
				receipts,
				changedFiles: [],
				submitted: capture.submitted!,
			});
		expect(Value.Check(tool.parameters, { ...base, checks: [citation] })).toBe(true);
		await tool.execute("report", { ...base, checks: [citation] });
		const check = capture.submitted!.report.checks[0]!;
		expect(check.commandDigest).toBe(receipt.commandDigest);
		expect(resolvedCheckReceipt(check, receipts)?.receipt).toBe(receipt);
		expect(judge().verdict).toBe("accepted");

		await tool.execute("report", { ...base, checks: [{ ...citation, command: "summarized command" }] });
		expect(capture.submitted!.report.checks[0]).toMatchObject({
			command: receipt.command,
			commandDigest: receipt.commandDigest,
		});
		expect(judge().verdict).toBe("accepted");
		receipts[0] = { ...receipt, commandDigest: "0".repeat(64) };
		expect(judge().reasonCodes).toContain("check_command_mismatch");
		receipts[0] = receipt;
		await tool.execute("report", { ...base, checks: [{ ...citation, receiptId: "c-unknown" }] });
		expect(judge().reasonCodes).toContain("check_unknown_receipt");
		await tool.execute("report", { ...base, checks: [{ ...citation, result: "failed" }] });
		expect(judge().reasonCodes).toContain("check_contradicted_by_receipt");
		receipts.push({ ...receipt });
		await tool.execute("report", { ...base, checks: [citation] });
		expect(judge().reasonCodes).toContain("check_ambiguous_receipt");
		receipts.pop();
		receipts[0] = { ...receipt, exitCode: undefined };
		expect(workerCommandCheckCitation(receipts[0])).toBeUndefined();
		await tool.execute("report", { ...base, checks: [citation] });
		expect(judge().reasonCodes).toContain("check_incomplete_receipt");
		await expect(tool.execute("report", { ...base, checks: [{ result: "passed" }] })).rejects.toThrow(
			"needs a host receiptId or exact command",
		);
	});

	it("keeps early command citations through later work, claim review and attempt replay", async () => {
		const session = sessionManager();
		const conversation = workerConversation(session);
		conversation.beginAttemptUsage("one", "first-owner");
		const history = conversation.commandHistory("one");
		const commands = Array.from(
			{ length: 141 },
			(_, i) =>
				commandReceiptFor({
					requestId: `request-${i}`,
					toolCallId: "call",
					toolName: "bash",
					args: { command: `echo ${i}` },
					isError: false,
					result: { details: { exitCode: 0 } },
				})!,
		);
		for (const receipt of commands.slice(0, 77)) history.push(receipt);
		const capture: WorkerReportCapture = {};
		const tool = createSubmitReportTool(capture, { rootAnswer: false, progress: false }, history.read);
		const base = { status: "completed" as const, summary: "Checked." };
		await tool.execute("report", {
			...base,
			checks: [
				{ receiptId: receiptAlias(commands[0]!), result: "passed" },
				{ receiptId: commands[1]!.id, result: "passed" },
				{ command: "echo 2", result: "passed" },
			],
			requirements: [{ id: "r", status: "met", evidence: [receiptAlias(commands[3]!)] }],
		});
		const submitted = capture.submitted!;
		const review = createWorkerReportFollowUp({
			attemptId: "one",
			cwd: process.cwd(),
			requirementIds: ["r"],
			writeEnabled: false,
			verifier: false,
			capabilities: { rootAnswer: false, progress: false },
			capture,
			receipts: history.read,
			changedFiles: () => [],
		});
		expect(review.followUp({ providerTurns: 1, providerTurnLimit: 0, lastReplyEmpty: false })).toEqual([]);
		for (const receipt of commands.slice(77)) history.push(receipt);
		const { commandReceipts: receipts, hostVerdict } = review.settle();
		expect(hostVerdict).toMatchObject({ verdict: "accepted", coveredRequirementIds: ["r"] });
		expect(receipts).toHaveLength(64);
		expect(receipts.slice(0, 4)).toEqual(commands.slice(0, 4));
		expect(receipts.at(-1)).toEqual(commands.at(-1));
		const claim = normalizeWorkerClaimForHost({
			...base,
			requestId: request.id,
			changedFiles: [],
			commandReceipts: receipts,
			report: submitted.report,
		});
		expect(hostVerifiedChecks(claim)).toEqual(commands.slice(0, 3));
		await expect(
			tool.execute("too-many", {
				...base,
				checks: commands.slice(0, 64).map(({ id }) => ({ receiptId: id, result: "passed" as const })),
				requirements: [{ id: "r", status: "met", evidence: [commands[64]!.id] }],
			}),
		).rejects.toThrow("at most 64 distinct command receipts");
		expect(capture.submitted).toBe(submitted);
		await tool.execute("full", {
			...base,
			checks: [
				...commands.slice(0, 63).map(({ id }) => ({ receiptId: id, result: "passed" as const })),
				{ command: "echo 63", result: "passed" },
			],
			requirements: [{ id: "r", status: "met", evidence: [commands[63]!.id] }],
		});
		expect(review.settle().hostVerdict?.verdict).toBe("accepted");
		history.push(
			commandReceiptFor({
				requestId: "rerun",
				toolCallId: "call",
				toolName: "bash",
				args: { command: "echo 63" },
				isError: true,
				result: { details: { exitCode: 1 } },
			})!,
		);
		const correction = review.followUp({ providerTurns: 2, providerTurnLimit: 0, lastReplyEmpty: false });
		expect(JSON.stringify(correction)).toContain("reduce the citations");
		expect(review.settle()).toMatchObject({
			commandReceipts: [],
			hostVerdict: { verdict: "needs_more", reasonCodes: ["command_receipts_unavailable"] },
		});
		conversation.beginAttemptUsage("two", "next-owner");
		const reopened = workerConversation(session);
		expect(reopened.previousAttemptParentSession("two")).toBe("first-owner");
		expect(reopened.commandHistory("two").read(submitted.report)).toEqual([]);
		const replay = reopened.commandHistory("one", new Map()).read(submitted.report);
		expect(replay.slice(0, 4)).toEqual(commands.slice(0, 4));
		expect(hostVerifiedChecks({ report: submitted.report, commandReceipts: replay })).toEqual(commands.slice(0, 3));
	});

	it("keeps the bounded recovery window independent of host receipt rows", () => {
		const conversation = workerConversation(sessionManager());
		conversation.beginAttemptUsage("long");
		conversation.appendMessage({ role: "user", content: "Inspect files.", timestamp: 1 });
		const history = conversation.commandHistory("long");
		for (let i = 0; i < MAX_SESSION_ENTRY_VISIT_COUNT; i++) {
			history.push(
				commandReceiptFor({
					requestId: "long",
					toolCallId: String(i),
					toolName: "bash",
					args: { command: `echo ${i}` },
					isError: false,
					result: { details: { exitCode: 0 } },
				})!,
			);
		}
		conversation.appendMessage({ role: "user", content: "Finish.", timestamp: 2 });
		expect(conversation.getAttemptTranscript("long")?.messages.map(({ message }) => message.content)).toEqual([
			"Inspect files.",
			"Finish.",
		]);
		expect(history.read()).toHaveLength(64);
	});

	it.each(["cancelled", "failed", "completed"] as const)(
		"retains and acknowledges %s uncertainty without asserting any changed path",
		(status) => {
			const claim: WorkerClaim = {
				requestId: request.id,
				terminalAttemptId: "attempt",
				status,
				summary: "Worker execution ended.",
				changedFiles: [],
				hostFindings: [hostFinding("mutation_uncertain", "An operation did not provide a final file state.")],
				usageReportId: "usage",
				createdAt: updatedAt,
			};
			const result = createWorkerResultContract({
				handle: {
					objectiveId: "objective",
					taskId: request.id,
					attemptId: "attempt",
					leaseId: "lease",
					fencingToken: 1,
					expiresAt: updatedAt,
				},
				claim,
				accepted: false,
				cwd: process.cwd(),
				wallClockMs: 1,
				toolCalls: 1,
				createdAt: updatedAt,
			});
			expect(result.artifacts).toEqual([]);
			expect(result.evidence).toContainEqual(
				expect.objectContaining({ trusted: true, metadata: { observation: "worker_mutation_uncertain" } }),
			);
			expect(result.nextAction).toBe("parent_review");

			const session = sessionManager();
			appendWorkerClaimSnapshot(session, claim, request);
			const latest = () => getLatestWorkerClaimSnapshot(getActiveSessionBranchEntries(session), request.id)?.claim;
			expect(latest()?.parentReviewRequired).toBe(true);
			expect(acknowledgeWorkerClaimReview(session, request.id, () => updatedAt)).toEqual({
				ok: true,
				requestId: request.id,
				reviewedAt: updatedAt,
			});
			expect(latest()?.parentReviewedAt).toBe(updatedAt);
		},
	);
	it.each(["failed", "in_flight", "bash", "python", "run_process"] as const)(
		"rehydrates %s uncertainty separately from successful paths",
		(termination) => {
			const conversation = workerConversation(sessionManager());
			const ownedWrites: string[] = [];
			const open = () =>
				new WorkerMutationEvidence({
					attemptId: "attempt",
					cwd: process.cwd(),
					shellReadOnly: false,
					store: conversation,
					onOwnedWrite: (filePath) => ownedWrites.push(filePath),
					onPersistenceFailure: (message) => {
						throw new Error(message);
					},
				});
			const evidence = open();
			evidence.start("first", "write", { path: "confirmed.txt" });
			expect(evidence.end("first", { content: [] })).toEqual({ recordedPath: "confirmed.txt" });
			evidence.start("read-only", "bash", { command: "ls" });
			expect(evidence.finding()).toBeUndefined();
			switch (termination) {
				case "failed":
					evidence.start("second", "edit", { path: "unconfirmed.txt" });
					expect(evidence.end("second", undefined)).toBeUndefined();
					break;
				case "in_flight":
					evidence.start("second", "write", { path: "unconfirmed.txt" });
					break;
				case "bash":
					evidence.start("second", "bash", { command: "touch unconfirmed.txt" });
					break;
				case "python":
				case "run_process":
					evidence.start("second", termination, {});
					break;
			}
			evidence.seal();
			expect(evidence.end("second", { content: [] })).toBeUndefined();
			expect(ownedWrites).toEqual(["confirmed.txt"]);
			const resumed = open();
			expect([...resumed.changedFiles]).toEqual(["confirmed.txt"]);
			expect(resumed.finding()?.code).toBe("mutation_uncertain");
		},
	);
	it("closes indexed attempts on append and refuses ambiguous recovery without losing the first mutation window", () => {
		const session = sessionManager();
		const conversation = workerConversation(session);
		conversation.beginAttemptUsage("a");
		expect(conversation.getMutationProgress("a").matched).toBe(true);
		conversation.appendMessage({ role: "user", content: "first", timestamp: 1 });
		conversation.recordChangedFile("a", "first.txt");
		conversation.beginAttemptUsage("b");
		conversation.appendMessage({ role: "user", content: "second", timestamp: 2 });
		conversation.recordChangedFile("b", "second.txt");
		expect(conversation.getAttemptTranscript("a")?.messages.map(({ message }) => message.content)).toEqual(["first"]);
		expect(conversation.getAttemptTranscript("b")?.messages.at(-1)?.message.content).toBe("second");
		session.appendCustomEntry(WORKER_ATTEMPT_USAGE_BOUNDARY_CUSTOM_TYPE, { attemptId: "a" });
		conversation.recordChangedFile("a", "later.txt");
		expect(conversation.getAttemptTranscript("a")).toBeUndefined();
		expect(conversation.getMutationProgress("a").changedFiles).toEqual(["first.txt"]);
	});

	it("reconstructs a reviewable cancellation claim from durable write starts without inventing a result", () => {
		const session = sessionManager();
		const conversation = workerConversation(session);
		const writeId = "a6db8338-8672-4b20-95e8-747ed946277d";
		const unfinishedId = "0a15ce61-7b30-42c6-815b-302005855672";
		expect(() => conversation.recordChangedFile("attempt", "")).toThrow(/progress path is invalid/);
		expect(() => conversation.recordNativeWriteProgress("attempt", writeId, "")).toThrow(/progress path is invalid/);
		expect(conversation.getMutationProgress("attempt").matched).toBe(false);
		conversation.recordNativeWriteProgress("attempt", writeId);
		conversation.recordNativeWriteProgress("attempt", writeId, "confirmed.txt");
		conversation.recordNativeWriteProgress("attempt", unfinishedId);

		const reopened = workerConversation(session);
		expect(reopened.getMutationProgress("another-attempt")).toEqual({
			changedFiles: [],
			uncertain: false,
			matched: false,
		});
		const parent = sessionManager();
		const latest = () => getLatestWorkerClaimSnapshot(getActiveSessionBranchEntries(parent), request.id)?.claim;
		const attempt = {
			attemptId: "attempt",
			taskId: request.id,
			agentId: "worker",
			status: "cancelled" as const,
			dispatch: {
				taskId: request.id,
				profileId: "implementer",
				instructions: request.instructions,
				resourcePointerIds: [],
			},
			checkpointIds: [],
			executionStartedAt: updatedAt,
			createdAt: updatedAt,
			updatedAt,
		};
		const recover = () =>
			retainCancelledWorkerMutationClaim({
				attempt,
				hasClaim: () => latest() !== undefined,
				openConversation: () => reopened,
				saveClaim: (claim) => {
					appendWorkerClaimSnapshot(parent, claim);
				},
				warn: (message) => {
					throw new Error(message);
				},
			});
		expect(recover()).toBe(true);
		expect(latest()).toMatchObject({
			terminalAttemptId: "attempt",
			status: "cancelled",
			changedFiles: ["confirmed.txt"],
			hostFindings: [{ code: "mutation_uncertain" }],
			parentReviewRequired: true,
		});
		expect(acknowledgeWorkerClaimReview(parent, request.id, () => updatedAt).ok).toBe(true);
		expect(recover()).toBe(true);
		expect(latest()?.parentReviewedAt).toBe(updatedAt);
	});

	function nativeWriteAttempt() {
		const cwd = process.cwd();
		const conversation = workerConversation(sessionManager());
		const warnings: string[] = [];
		const tracker = new WorkerMutationEvidence({
			attemptId: "current",
			cwd,
			shellReadOnly: true,
			store: {
				getMutationProgress: (id) => conversation.getMutationProgress(id),
				recordChangedFile: (id, file) => conversation.recordChangedFile(id, file),
				recordUncertainMutation: (id) => conversation.recordUncertainMutation(id),
				recordNativeWriteProgress: (id, writeId, file) => {
					if (file === "in-doubt.ts") throw new Error("unavailable");
					return conversation.recordNativeWriteProgress(id, writeId, file);
				},
			},
			onPersistenceFailure: (message) => warnings.push(message),
		});
		return { cwd, conversation, warnings, tracker };
	}

	it("exposes the exact recorded path only when that call's completion was persisted", () => {
		const { cwd, conversation, warnings, tracker } = nativeWriteAttempt();
		tracker.start("success", "edit", { path: path.join(cwd, "util.ts") });
		expect(tracker.end("success", { content: [] })).toEqual({ recordedPath: "util.ts" });
		expect(tracker.end("success", { content: [] })).toBeUndefined();
		tracker.start("spaced", "write", { path: path.join(cwd, "nested", "file with spaces.ts") });
		expect(tracker.end("spaced", { content: [] })).toEqual({ recordedPath: "nested/file with spaces.ts" });

		tracker.start("in-doubt", "write", { path: "in-doubt.ts" });
		expect(tracker.end("in-doubt", { content: [] })).toEqual({ recordedPath: undefined });
		expect(conversation.getMutationProgress("current").changedFiles).toEqual([
			"util.ts",
			"nested/file with spaces.ts",
		]);
		expect(warnings).toHaveLength(1);
	});

	function observedWrites(reportHandshake = true) {
		const attempt = nativeWriteAttempt();
		const successfulMutations = new Map<string, WorkerWriteEvidence>();
		const observer = workerExecutionEvidence({
			admittedCalls: new Set(["a", "b", "direct"]),
			mutations: attempt.tracker,
			successfulMutations,
			commandReceipts: [],
			reportHandshake,
			reportCapture: {},
			requestId: () => "request",
		});
		return { ...attempt, observer, successfulMutations };
	}

	it("cites completed writes once on their own execute result even if the script discards output or fails", () => {
		const { observer, successfulMutations } = observedWrites();
		const result = { content: [], details: {} };
		const nestedNotes: string[] = [];
		observer.start("a", "execute", {});
		observer.start("b", "execute", {});
		observer.start("a1", "write", { path: "nested/file with spaces.ts" }, "a");
		observer.start("b1", "edit", { path: "other.ts" }, "b");
		observer.end("b1", result);
		observer.end("a1", result, (note) => nestedNotes.push(note));
		observer.start("a2", "edit", { path: "nested/file with spaces.ts" }, "a");
		observer.end("a2", result);
		observer.start("a3", "write", { path: "second.ts" }, "a");
		observer.end("a3", result);
		observer.end("b", result);
		observer.end("a", { ...result, isError: true });
		expect(nestedNotes).toEqual([]);
		expect(successfulMutations.size).toBe(2);
		expect(successfulMutations.get("a")).toEqual({
			kind: "carrier",
			paths: ["nested/file with spaces.ts", "second.ts"],
		});
		expect(workerWriteCitation(successfulMutations.get("a"), true)).toContain(
			'"nested/file with spaces.ts", "second.ts"',
		);
		expect(workerWriteCitation(successfulMutations.get("b"), false)).toContain(
			'Use "other.ts" as submit_report.changes[].file.',
		);
	});

	it("keeps late, failed and unpersisted writes out of a reused carrier's citations without dropping evidence", () => {
		const { observer, successfulMutations, tracker, warnings } = observedWrites();
		const result = { content: [], details: {} };
		observer.start("a", "execute", {});
		observer.start("late", "edit", { path: "earlier.ts" }, "a");
		observer.end("a", undefined);
		observer.start("a", "execute", {});
		observer.end("late", result);
		observer.start("failed", "write", { path: "failed.ts" }, "a");
		observer.end("failed", { ...result, isError: true });
		observer.start("unpersisted", "edit", { path: "in-doubt.ts" }, "a");
		observer.end("unpersisted", result);
		observer.end("a", {
			content: [],
			details: { tools: ["edit"], outcomes: { ok: 1 }, changedPaths: ["in-doubt.ts"] },
		});
		expect(successfulMutations.size).toBe(0);
		expect([...tracker.changedFiles]).toEqual(["earlier.ts", "in-doubt.ts"]);
		expect(tracker.finding()?.code).toBe("mutation_uncertain");
		expect(warnings).toHaveLength(1);
	});

	it("keeps direct review separate and skips carrier citations when reporting is disabled", () => {
		const { observer, successfulMutations, tracker } = observedWrites(false);
		const result = { content: [], details: {} };
		observer.start("a", "execute", {});
		observer.start("nested", "edit", { path: "nested.ts" }, "a");
		observer.end("nested", result);
		observer.end("a", result);
		observer.start("direct", "write", { path: "direct.ts" });
		observer.end("direct", result);
		expect([...tracker.changedFiles]).toEqual(["nested.ts", "direct.ts"]);
		expect(successfulMutations.has("a")).toBe(false);
		const direct = successfulMutations.get("direct");
		expect(direct).toEqual({ kind: "direct", recordedPath: "direct.ts" });
		expect(workerWriteCitation(direct, true)).toBeUndefined();
		expect(workerWriteCitation(direct, false)).toContain('Use "direct.ts" as submit_report.changes[].file.');
		expect(workerWriteCitation(direct, false)).toContain('{ file: "direct.ts", what: "<short summary>" }');
	});

	it("keeps command receipts and uncertainty for opaque help commands without claiming a file change", () => {
		const { observer, successfulMutations, tracker } = observedWrites();
		const notes: string[] = [];
		observer.start("a", "execute", {});
		observer.start("command", "run_process", { executable: "external-cli", args: ["--help"] }, "a");
		observer.end("command", { content: [], details: { exitCode: 0 } }, (note) => notes.push(note));
		observer.end("a", { content: [], details: {} });
		expect(notes).toEqual([expect.stringContaining("Host command receipt")]);
		expect(successfulMutations.size).toBe(0);
		expect(tracker.finding()?.code).toBe("mutation_uncertain");
	});

	it("bounds carrier citations without inventing shortened paths", () => {
		const longPath = `${"a".repeat(1_990)}.ts`;
		const note = workerWriteCitation({ kind: "carrier", paths: [longPath, "extra-file.ts", "another.ts"] }, false);
		expect(note).toContain(JSON.stringify(longPath));
		expect(note).not.toContain("extra");
		expect(note).toContain("Additional recorded paths omitted (2)");
	});

	it.each(["edit", "bash", "python", "run_process"])(
		"refuses %s before running when evidence cannot persist",
		(tool) => {
			const fail = () => {
				throw new Error("mutation journal unavailable");
			};
			const tracker = new WorkerMutationEvidence({
				attemptId: "attempt",
				cwd: process.cwd(),
				shellReadOnly: false,
				store: {
					getMutationProgress: () => ({ changedFiles: [], uncertain: false, matched: false }),
					recordChangedFile: fail,
					recordNativeWriteProgress: fail,
					recordUncertainMutation: fail,
				},
				onPersistenceFailure: fail,
			});
			expect(() => tracker.start("call", tool, { path: "file.txt", command: "touch file.txt" })).toThrow(
				"mutation journal unavailable",
			);
			expect(tracker.end("call", { content: [] })).toBeUndefined();
			expect(tracker.finding()).toBeUndefined();
		},
	);
	it("recovers structured-action effects from the journal at the exact attempt", () => {
		const agentDir = mkdtempSync(path.join(tmpdir(), "pi-worker-action-evidence-"));
		try {
			const scope = {
				agentDir,
				orchestrationHome: ownerOrchestrationHome(agentDir),
				parentSessionId: "owner-session",
				taskId: request.id,
				attemptId: "attempt",
				fencingToken: 1,
			};
			const journal = new WorkerActionJournal(scope);
			const record = (index: number, file: string) =>
				journal.begin({
					index,
					action: { op: "write", path: file, content: "fixture" },
					targetPath: path.join(agentDir, file),
				});
			const confirmed = record(0, "confirmed.txt");
			if (confirmed.kind !== "execute") throw new Error("Expected fresh structured action intent.");
			journal.recordSucceeded(confirmed);
			expect(record(1, "unknown.txt").kind).toBe("execute");
			expect(readWorkerActionMutationProgress({ ...scope, cwd: agentDir })).toEqual({
				changedFiles: ["confirmed.txt"],
				uncertain: true,
			});
			expect(readWorkerActionMutationProgress({ ...scope, cwd: agentDir, attemptId: "different-attempt" })).toEqual({
				changedFiles: [],
				uncertain: false,
			});
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("does not mark read-only git ls-remote inspection as an uncertain mutation", () => {
		const conversation = workerConversation(sessionManager());
		const tracker = new WorkerMutationEvidence({
			attemptId: "git-ls-remote",
			cwd: process.cwd(),
			shellReadOnly: false,
			store: conversation,
			onPersistenceFailure: (message) => {
				throw new Error(message);
			},
		});
		tracker.start("call-ls-remote", "bash", { command: "git ls-remote --exit-code origin refs/heads/main" });
		tracker.end("call-ls-remote", { content: [], isError: false });
		tracker.seal();
		expect(tracker.finding()).toBeUndefined();
		expect(conversation.getMutationProgress("git-ls-remote").uncertain).toBe(false);
	});

	it("uses readOnlyShellPrograms for bash mutation uncertainty and surfaces actionable empty-receipt checks", () => {
		const conversation = workerConversation(sessionManager());
		const tracker = new WorkerMutationEvidence({
			attemptId: "ro-bash",
			cwd: process.cwd(),
			shellReadOnly: false,
			store: conversation,
			onPersistenceFailure: (message) => {
				throw new Error(message);
			},
		});
		tracker.start("ro-1", "bash", { command: "git status && rg -n foo src" });
		tracker.end("ro-1", { content: [], isError: false });
		tracker.seal();
		expect(tracker.finding()).toBeUndefined();

		const mutating = workerConversation(sessionManager());
		const mutTracker = new WorkerMutationEvidence({
			attemptId: "rw-bash",
			cwd: process.cwd(),
			shellReadOnly: false,
			store: mutating,
			onPersistenceFailure: (message) => {
				throw new Error(message);
			},
		});
		mutTracker.start("rw-1", "bash", { command: "touch created.txt" });
		mutTracker.end("rw-1", { content: [], isError: false });
		mutTracker.seal();
		expect(mutTracker.finding()?.code).toBe("mutation_uncertain");

		const carrierReceipts = new Map<string, string>([
			[
				"exec-1",
				'Host command receipts recorded in this execute call (last 12): {"receiptId":"c-abc","result":"passed"}.',
			],
		]);
		const note = workerToolCompletionNote({
			toolCallId: "exec-1",
			carrierReceipts,
			duplicateNote: "dup note",
			mutation: { kind: "direct", recordedPath: "a.ts" },
			isError: false,
			reportHandshake: true,
		});
		expect(note).toContain("dup note");
		expect(note).toContain("c-abc");
		expect(note).toContain('{ file: "a.ts", what: "<short summary>" }');
		expect(carrierReceipts.has("exec-1")).toBe(false);

		const capture: WorkerReportCapture = {};
		const tool = createSubmitReportTool(capture, { rootAnswer: false, progress: false }, () => []);
		expect(
			Value.Check(tool.parameters, { status: "completed", summary: "ok", changes: [{ file: "a.ts", what: "" }] }),
		).toBe(false);
		expect(
			Value.Check(tool.parameters, {
				status: "completed",
				summary: "ok",
				findings: [{ summary: "f", confidence: 1.5 }],
			}),
		).toBe(false);
		const emptyVerdict = judgeSubmittedReport({
			context: { writeCapable: false, verifier: false, requirementIds: [] },
			cwd: process.cwd(),
			receipts: [],
			changedFiles: [],
			submitted: {
				status: "completed",
				summary: "read only",
				blockers: [],
				inconclusive: [],
				findings: [],
				reasonCodes: [],
				report: {
					requirements: [],
					checks: [{ command: "Command unavailable for cited receipt", receiptId: "c-missing", result: "passed" }],
					changes: [],
					assumptions: [],
					regressions: [],
					remaining: [],
				},
			},
		});
		expect(emptyVerdict.reasonCodes).toContain("check_unknown_receipt");
		expect(emptyVerdict.missing[0]).not.toContain("Command unavailable for cited receipt");
		expect(emptyVerdict.missing[0]).toContain("Resubmit with checks: []");
		expect(buildNeedsMoreRequest(emptyVerdict, [], [])).toContain("Resubmit with checks: []");
	});
});
