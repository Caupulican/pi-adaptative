/** Plans each worker request against its lane, retaining bounded history before fitting steering and task knowledge. */

import type { Api, AssistantMessage, Model, Usage } from "@caupulican/pi-ai";
import { countHistoryWork, inheritHistoryWork } from "@caupulican/pi-ai/history-work";
import { compact } from "../../kernel/compaction/compaction.ts";
import type { AgentContextPlan, AgentContextPlanRequest, AgentContextWire } from "../../kernel/index.ts";
import type { IsolatedCompletionOptions, IsolatedCompletionResult } from "../../kernel/isolated-completion.ts";
import type { ProviderRequestSnapshotContext, RequestPreflightContext } from "../../kernel/loop-config.ts";
import {
	createVersionedMessageHistory,
	isImmutableHistoryMessage,
	type MessageHistoryVersion,
	messageHistoryVersion,
	unchangedMessagePrefix,
} from "../../kernel/message-revision.ts";
import { RANKED_THINKING_LEVELS } from "../../kernel/thinking-level.ts";
import { raceAbort } from "../../kernel/tool-contracts/abortable-queue-wait.ts";
import { sanitizeToolFailureContext } from "../../kernel/tool-failure-memory.ts";
import type { AgentMessage, AgentTool } from "../../kernel/types.ts";
import { addUsage, createEmptyUsage } from "../../kernel/usage.ts";
import { frozenPrefixLength } from "../context/prefix-stability.ts";
import { type LastSentRequest, sessionLaneSummarizerRequest } from "../models/compaction-support.ts";
import { resolveWorkerOutputTokenCeiling } from "../models/model-capability.ts";
import type { ProviderBudgetReservation } from "../orchestration/capability-gateway.ts";
import type { ProgressWindowFacts } from "../supervision/progress-observation-window.ts";
import type { WorkerAttemptExecutorOptions } from "./worker-attempt-executor.ts";
import type { WorkerBirthPrefix } from "./worker-context-fork-store.ts";
import type { WorkerConversationRetentionPolicy } from "./worker-conversation-store.ts";
import { WRITE_TOOL_NAMES } from "./worker-execution-policy.ts";
import { appendWorkerKnowledgeContext } from "./worker-knowledge-context.ts";
import {
	estimateWorkerContextTokens,
	type MatchedWorkerBirthPrefix,
	matchWorkerBirthPrefix,
} from "./worker-prefix-warmer.ts";
import { WorkerProviderTurnProtocol, workerProviderBilling } from "./worker-provider-turn-protocol.ts";
import { wrapPlanRequestWithEdgeScope } from "./worker-request-planner.ts";
import { workerCompletionCallbackFailure } from "./worker-runner.ts";
import { projectWorkerTaskMessages } from "./worker-task-provider-projection.ts";

type WorkerCache = Pick<IsolatedCompletionOptions, "cacheRetention" | "promptCacheKey">;

interface VersionedHistoryProjectionState {
	readonly prefix: readonly AgentMessage[];
	readonly sourceOffset: number;
	readonly sourceVersion: MessageHistoryVersion;
	readonly sourceLength: number;
	readonly rows: AgentMessage[];
	readonly rowsVersion: MessageHistoryVersion;
}

function syncVersionedHistory(
	state: VersionedHistoryProjectionState | undefined,
	work: readonly AgentMessage[],
	prefix: readonly AgentMessage[],
	source: AgentMessage[],
	sourceOffset: number,
): { rows: AgentMessage[]; state: VersionedHistoryProjectionState | undefined } {
	const sourceVersion = messageHistoryVersion(source);
	const immutablePrefix = sourceVersion !== undefined && prefix.every(isImmutableHistoryMessage);
	const samePrefix =
		state !== undefined &&
		state.sourceOffset === sourceOffset &&
		state.prefix.length === prefix.length &&
		state.prefix.every((row, index) => row === prefix[index]);
	if (
		immutablePrefix &&
		samePrefix &&
		state &&
		unchangedMessagePrefix(state.sourceVersion, sourceVersion) >= state.sourceLength &&
		messageHistoryVersion(state.rows) === state.rowsVersion
	) {
		if (source.length > state.sourceLength) {
			const added = source.length - state.sourceLength;
			for (let index = state.sourceLength; index < source.length; index++) {
				state.rows.push(source[index]!);
			}
			countHistoryWork(work, "copiedRows", added);
		}
		inheritHistoryWork(work, state.rows);
		return {
			rows: state.rows,
			state: {
				prefix,
				sourceOffset,
				sourceVersion,
				sourceLength: source.length,
				rows: state.rows,
				rowsVersion: messageHistoryVersion(state.rows)!,
			},
		};
	}
	const items =
		prefix.length === 0 && sourceOffset === 0
			? source.slice()
			: prefix.length === 0
				? source.slice(sourceOffset)
				: [...prefix, ...(sourceOffset === 0 ? source : source.slice(sourceOffset))];
	if (immutablePrefix) {
		let predecessor: { version: MessageHistoryVersion; prefix: number } | undefined;
		if (samePrefix && state && messageHistoryVersion(state.rows) === state.rowsVersion) {
			const unchanged = unchangedMessagePrefix(state.sourceVersion, sourceVersion);
			const carried = prefix.length + Math.max(0, unchanged - sourceOffset);
			if (carried > 0) {
				predecessor = {
					version: state.rowsVersion,
					prefix: Math.min(carried, items.length, state.rows.length),
				};
			}
		}
		const rows = createVersionedMessageHistory(items, predecessor);
		countHistoryWork(work, "copiedRows", rows.length);
		inheritHistoryWork(work, rows);
		const rowsVersion = messageHistoryVersion(rows);
		return {
			rows,
			state: rowsVersion
				? { prefix, sourceOffset, sourceVersion, sourceLength: source.length, rows, rowsVersion }
				: undefined,
		};
	}
	countHistoryWork(work, "copiedRows", items.length);
	inheritHistoryWork(work, items);
	return { rows: items, state: undefined };
}

export function createWorkerAttemptRequestPlanner(
	options: WorkerAttemptExecutorOptions,
	{
		attemptTools,
		checkpointUsage,
		runIsolatedCompletion,
		filesChanged,
		progressFor,
	}: {
		attemptTools: AgentTool[];
		checkpointUsage(summary: string): void;
		runIsolatedCompletion: WorkerAttemptExecutorOptions["runIsolatedCompletion"];
		filesChanged(): number;
		progressFor(requestId: string): ProgressWindowFacts | undefined;
	},
) {
	let retentionWarningEmitted = false;
	/** The worker lane's last request exactly as sent, for its summarizer to extend on the warm cache. */
	let lastSent: LastSentRequest | undefined;
	/** The durable history the request being planned carries (what the last sent request is checked against). */
	let planningMessages: readonly AgentMessage[] = [];
	// A provider completion gets a fresh planContext. Keep the two versioned projections with the
	// attempt so the next completion can prove which rows survived. No match resets both below.
	let tailProjection: VersionedHistoryProjectionState | undefined;
	let combinedProjection: VersionedHistoryProjectionState | undefined;
	const remainingAttemptTokens = (): number | undefined => options.toolSurface.gateway?.remainingAttemptTokenBudget();
	// Cap worker turns at the model's output limit, not the 2048-token lane summary cap.
	const workerOutputTokenCeiling = resolveWorkerOutputTokenCeiling(options.model);
	// The request about to be sent rides with each reservation: a budget that bounds a run's spend prices it.
	const reserveProviderBudget = async (
		requestedMaxTokens: number,
		subject: string,
		signal?: AbortSignal,
		request?: RequestPreflightContext,
	): Promise<ProviderBudgetReservation> => {
		const pending = options.toolSurface.pendingInvocations();
		if (pending) await raceAbort(pending, signal);
		options.toolSurface.assertHealthy();
		if (options.toolSurface.gateway) {
			return options.toolSurface.gateway.reserveProviderBudget(requestedMaxTokens, subject, signal, request);
		}
		if (signal?.aborted) throw signal.reason;
		return { maxTokens: requestedMaxTokens, release: () => undefined };
	};
	const createRetentionPolicy = (
		completeSignal: AbortSignal,
		workerCache: WorkerCache,
		birthPrefix: WorkerBirthPrefix | undefined,
	): WorkerConversationRetentionPolicy | undefined => {
		if (!options.retentionPolicy) return undefined;
		let failedCompactionUsage: Usage | undefined;
		return {
			...options.retentionPolicy,
			birthPrefix: birthPrefix ?? null,
			toolActivationSurface: { model: options.model, tools: attemptTools },
			generateVerifiedCompaction: async (preparation: Parameters<typeof compact>[0]) => {
				const compactionUsage = createEmptyUsage();
				failedCompactionUsage = compactionUsage;
				return compact(
					preparation,
					options.model,
					undefined,
					undefined,
					undefined,
					completeSignal,
					options.thinkingLevel,
					undefined,
					undefined,
					{
						// Summarizer extends the worker lane's own last request on the same cache.
						...(() => {
							const structuredRequest = lastSent
								? sessionLaneSummarizerRequest({
										compactionModel: options.model,
										sessionModel: options.model,
										systemPrompt: lastSent.context.systemPrompt ?? "",
										tools: lastSent.context.tools,
										messagesToSummarize: preparation.messagesToSummarize,
										liveMessages: planningMessages,
										lastSent,
										textToolCallProtocol: undefined,
										sessionId: `${options.parentSessionId}/worker:${options.agentId}`,
									})
								: undefined;
							return structuredRequest ? { structuredRequest } : {};
						})(),
						completion: async (model, context, requestOptions): Promise<AssistantMessage> => {
							const requestSignal = requestOptions.signal ?? completeSignal;
							requestSignal.throwIfAborted();
							if (model.provider !== options.model.provider || model.id !== options.model.id)
								throw new Error("Worker compaction attempted to select a model outside the lane binding.");
							options.toolSurface.gateway?.assertBudgetAvailable("worker_compaction_provider_completion");
							const availableTokens = remainingAttemptTokens();
							if (availableTokens !== undefined && availableTokens <= 0)
								throw new Error("Worker token budget exhausted before compaction provider completion.");
							const requestedMaxTokens = requestOptions.maxTokens;
							const configuredMaxTokens =
								typeof requestedMaxTokens === "number" &&
								Number.isSafeInteger(requestedMaxTokens) &&
								requestedMaxTokens > 0
									? requestedMaxTokens
									: options.laneCapability.laneMaxOutputTokens;
							const maxTokens = Math.min(configuredMaxTokens, availableTokens ?? configuredMaxTokens);
							if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0)
								throw new Error("Worker compaction provider completion has no valid remaining token budget.");
							let preflightFailed = false;
							let preflightFailure: unknown;
							const providerTurn = new WorkerProviderTurnProtocol({
								acquireReservation: (request) =>
									reserveProviderBudget(
										maxTokens,
										"worker_compaction_provider_completion",
										requestSignal,
										request,
									),
								signal: requestSignal,
								onFailure: (error) => {
									if (preflightFailed) return;
									preflightFailed = true;
									preflightFailure = error;
								},
								...workerProviderBilling(options.toolSurface.gateway),
							});
							try {
								let completion: IsolatedCompletionResult;
								try {
									// Structured cached request reuses sent prefix + instruction; otherwise standalone prompt.
									const structured =
										requestOptions.cacheRetention !== undefined && requestOptions.cacheRetention !== "none";
									const target = options.compactionThinkingLevel ?? "low";
									const cap = RANKED_THINKING_LEVELS.indexOf(target);
									const level = options.thinkingLevel;
									const cur = level ? RANKED_THINKING_LEVELS.indexOf(level) : -1;
									const standaloneThinking = level && cap >= 0 && (cur < 0 || cur > cap) ? target : level;
									completion = await runIsolatedCompletion({
										...(structured ? { requestContext: context } : {}),
										systemPrompt: context.systemPrompt ?? "",
										messages: context.messages,
										model: options.model,
										thinkingLevel: structured ? options.thinkingLevel : standaloneThinking,
										maxTokens,
										requestPreflight: (request) => providerTurn.requestPreflight(request),
										borrowProviderSnapshotSource: true,
										signal: requestSignal,
										...(structured
											? {
													...workerCache,
													laneKind: "worker",
													conversationId: `${options.parentSessionId}/worker:${options.agentId}`,
												}
											: { cacheRetention: "none", laneKind: "worker-compaction" }),
									});
								} catch (error) {
									providerTurn.close();
									requestSignal.throwIfAborted();
									if (preflightFailed) throw workerCompletionCallbackFailure(preflightFailure);
									throw error;
								}
								const response: AssistantMessage = {
									role: "assistant",
									content: completion.text ? [{ type: "text", text: completion.text }] : [],
									api: options.model.api,
									provider: options.model.provider,
									model: options.model.id,
									usage: completion.usage,
									stopReason: completion.stopReason,
									timestamp: Date.now(),
									...(completion.stopReason === "error"
										? { errorMessage: completion.text || "Worker compaction provider request failed." }
										: {}),
								};
								addUsage(compactionUsage, completion.usage);
								if (providerTurn.hasOutstandingAssistantReservation())
									providerTurn.accountAssistantMessage(completion);
								else providerTurn.accountUnverifiedResultUsageDelta(completion.usage);
								options.toolSurface.gateway?.flushUsage();
								requestSignal.throwIfAborted();
								checkpointUsage("Persisted worker compaction provider usage before verification.");
								if (providerTurn.hasSuccessfulPreflight()) {
									try {
										providerTurn.consumeTerminalAssistantAndHold();
									} catch (error) {
										if (!preflightFailed) {
											preflightFailed = true;
											preflightFailure = error;
										}
									}
								}
								providerTurn.close();
								requestSignal.throwIfAborted();
								if (preflightFailed) throw workerCompletionCallbackFailure(preflightFailure);
								providerTurn.assertProviderOutputPreflight("compaction");
								return response;
							} finally {
								providerTurn.close();
							}
						},
					},
				);
			},
			getFailedCompactionUsage: () => failedCompactionUsage,
		};
	};

	function completionHooks(
		signal: AbortSignal,
		retainCallbackFailure: (error: unknown) => void,
		workerCache: WorkerCache,
		birthPrefix: WorkerBirthPrefix | undefined,
	): Required<Pick<IsolatedCompletionOptions, "planContext" | "admitProviderRequest">> {
		const retentionPolicy = createRetentionPolicy(signal, workerCache, birthPrefix);
		const planRequest = wrapPlanRequestWithEdgeScope(options);
		let matchedHeadCache:
			| {
					source: readonly AgentMessage[];
					matched: MatchedWorkerBirthPrefix;
			  }
			| undefined;
		// A durable compaction must replace the loop's history through kernel admission. Keep
		// only the pending replacement until the kernel takes it, even across discarded plans.
		let replacement: AgentMessage[] | undefined;
		const resolveBirthHead = (retained: readonly AgentMessage[]): MatchedWorkerBirthPrefix | undefined => {
			if (
				matchedHeadCache &&
				retained.length >= matchedHeadCache.source.length &&
				matchedHeadCache.source.every((row, index) => retained[index] === row)
			) {
				return matchedHeadCache.matched;
			}
			const matched = matchWorkerBirthPrefix(retained, birthPrefix);
			if (!matched) {
				matchedHeadCache = undefined;
				return undefined;
			}
			const source = retained.slice(0, matched.count);
			matchedHeadCache = source.every(isImmutableHistoryMessage) ? { source, matched } : undefined;
			return matched;
		};
		const planContext = async ({
			attempt,
			model: requestModel,
			messages,
			sentPrefixCount,
			wire,
			measureRequest,
		}: AgentContextPlanRequest) => {
			planningMessages = messages;
			const preview = (compacted: AgentMessage[]) =>
				sanitizeToolFailureContext(compacted, "", frozenPrefixLength(messages, sentPrefixCount, compacted))
					.messages;
			const retain = async (
				policy: WorkerConversationRetentionPolicy,
				fallback: AgentMessage[],
			): Promise<AgentMessage[]> => {
				try {
					signal.throwIfAborted();
					const retained = await options.conversation.compactProviderContext(policy, signal);
					signal.throwIfAborted();
					if (retained.contextUsage.tokens > policy.maxContextTokens && !retentionWarningEmitted) {
						retentionWarningEmitted = true;
						options.warn(
							`Worker ${options.laneId} has one retained turn larger than its context policy; the complete request still needs a capacity check.`,
						);
					}
					if (retained.status !== "compacted_verified" && retained.status !== "compacted_deterministic") {
						return fallback;
					}
					if (retained.compacted) {
						options.recordCompactionOutcome?.({
							tokensBefore: retained.compacted.tokensBefore,
							tokensAfter: retained.compacted.tokensAfter,
							outputTokens: retained.compacted.usage?.output ?? 0,
						});
					}
					replacement = retained.context.messages;
					return preview(replacement);
				} catch (error) {
					// The store may have persisted a checkpoint before a read failed. The old
					// loop array cannot prove what is still authorized for the next dispatch.
					retainCallbackFailure(error);
					signal.throwIfAborted();
					throw error;
				}
			};
			let retained = replacement
				? preview(replacement)
				: retentionPolicy && attempt === 0
					? await retain(retentionPolicy, messages)
					: messages;
			let capacityPolicy = retentionPolicy;
			let previousTokens = Number.POSITIVE_INFINITY;
			for (let recovery = 0; ; recovery++) {
				signal.throwIfAborted();
				const frozenBelow = frozenPrefixLength(messages, sentPrefixCount, retained);
				const birthHead = resolveBirthHead(retained);
				let basePlan: AgentContextPlan;
				if (!birthHead) {
					matchedHeadCache = undefined;
					tailProjection = undefined;
					combinedProjection = undefined;
					basePlan = planRequest
						? await planRequest(retained, frozenBelow, signal, wire)
						: { messages: projectWorkerTaskMessages(retained) };
					if (replacement && !basePlan.transientReconciliationBase)
						basePlan = { ...basePlan, transientReconciliationBase: retained };
				} else {
					const tail = syncVersionedHistory(tailProjection, retained, [], retained, birthHead.count);
					tailProjection = tail.state;
					const tailFrozenBelow = Math.max(0, frozenBelow - birthHead.count);
					const tailWire: AgentContextWire = {
						...wire,
						messages: [...birthHead.head, ...(wire?.messages ?? [])],
						frameReused: wire?.frameReused ?? frozenBelow >= birthHead.count,
					};
					const tailPlan: AgentContextPlan = planRequest
						? await planRequest(tail.rows, tailFrozenBelow, signal, tailWire)
						: { messages: projectWorkerTaskMessages(tail.rows) };
					const combined = syncVersionedHistory(
						combinedProjection,
						retained,
						birthHead.head,
						tailPlan.messages,
						0,
					);
					combinedProjection = combined.state;
					basePlan = {
						...tailPlan,
						messages: combined.rows,
						nonCompactableHead: birthHead.count + (tailPlan.nonCompactableHead ?? 0),
						...(tailPlan.acceptProviderHistory
							? {
									acceptProviderHistory: (count) =>
										tailPlan.acceptProviderHistory!(
											count === undefined ? undefined : Math.max(0, count - birthHead.count),
										),
								}
							: {}),
					};
				}
				const before = filesChanged();
				const plan =
					options.steering?.plan(basePlan, wire, signal, () => {
						const requestId = wire?.requestId?.();
						const maximum = options.grant.budget.maxTokens;
						const remaining = remainingAttemptTokens();
						return {
							implementationScope:
								options.grant.role === "implementer" &&
								options.executionPlan.readOnly === false &&
								options.executionPlan.writePaths.length > 0 &&
								attemptTools.some(
									(tool) => !tool.readOnly && WRITE_TOOL_NAMES.some((name) => name === tool.name),
								),
							progress: requestId === undefined ? undefined : progressFor(requestId),
							filesChanged: filesChanged() - before,
							budgetRemaining:
								maximum !== undefined && maximum > 0 && remaining !== undefined
									? remaining / maximum
									: undefined,
						};
					}) ?? basePlan;
				const projectKnowledge = options.knowledgeBroker?.projectKnowledge;
				if (!projectKnowledge) return plan;
				if (!measureRequest) {
					plan.discard?.();
					throw new Error("Worker knowledge requires current request measurement.");
				}
				const fitted = await appendWorkerKnowledgeContext({
					plan,
					model: requestModel ?? options.model,
					measureRequest,
					projectKnowledge,
					compactionReserveTokens: options.knowledgeCompactionReserveTokens ?? 0,
					maxOutputTokens: workerOutputTokenCeiling,
					remainingTokenAllowance: () => options.toolSurface.gateway?.remainingContextTokenBudget(),
					signal,
				});
				if (fitted.kind === "ready") return fitted.plan;
				plan.discard?.();
				if (!capacityPolicy || recovery >= 3 || fitted.promptTokens >= previousTokens)
					throw new Error(
						`Worker context capacity exhausted: current status requires ${fitted.promptTokens} estimated tokens, limit ${fitted.limitTokens}, after ${recovery} retention retries.`,
					);
				previousTokens = fitted.promptTokens;
				const deficit = fitted.promptTokens - fitted.limitTokens;
				const target = Math.max(
					2,
					Math.min(
						capacityPolicy.maxContextTokens - 1,
						estimateWorkerContextTokens(retained, birthPrefix).tokens - deficit,
					),
				);
				capacityPolicy = {
					...capacityPolicy,
					maxContextTokens: target,
					keepRecentTokens: Math.min(capacityPolicy.keepRecentTokens, Math.floor(target / 2)),
				};
				planningMessages = retained;
				retained = await retain(capacityPolicy, retained);
			}
		};
		return {
			planContext,
			admitProviderRequest: ({ sourceContext }) => {
				if (!replacement) return { action: "send" };
				const messages = replacement;
				replacement = undefined;
				return { action: "replan", context: { ...sourceContext, messages } };
			},
		};
	}
	return {
		completionHooks,
		remainingAttemptTokens,
		workerOutputTokenCeiling,
		reserveCompletion: (signal: AbortSignal, request?: RequestPreflightContext) =>
			reserveProviderBudget(workerOutputTokenCeiling, "worker_provider_completion", signal, request),
		rememberSent(context: ProviderRequestSnapshotContext) {
			lastSent = {
				requestOnlyCustomTypes: context.requestOnlyCustomTypes,
				model: context.model as Model<Api>,
				context: context.context,
				sourceBoundary: context.sourceBoundary ?? {
					count: context.sourceContext.messages.length,
					last: context.sourceContext.messages.at(-1),
				},
			};
		},
	};
}
