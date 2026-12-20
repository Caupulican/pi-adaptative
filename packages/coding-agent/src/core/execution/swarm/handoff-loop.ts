/**
 * Direct agent-to-agent Swarm handoff loop with bounded context patching and event streaming.
 *
 * Inspired by OpenAI Swarm: specialist agents transfer control directly to an allowed target
 * without bouncing through a root orchestrator. Every handoff is allowlist-gated against
 * `agent.allowedHandoffs`, bounded by `maxHandoffs`, atomically patches the shared
 * `OrchestrationContextStore`, emits structured `SwarmEvent`s, and optionally persists
 * durable `SwarmHandoffRecord` entries.
 */

import {
	type ContextVariables,
	DEFAULT_SWARM_MAX_HANDOFFS,
	type SwarmAgent,
	type SwarmContextPatch,
	type SwarmContextSnapshot,
	type SwarmEvent,
	type SwarmHandoffRecord,
	type SwarmHandoffToolSpec,
	type SwarmToolResult,
} from "../../../kernel/swarm-contracts.ts";
import { raceAbort } from "../../../kernel/tool-contracts/abortable-queue-wait.ts";
import { isNonNegativeSafeInteger, isPlainRecord } from "../../../kernel/utils/value-guards.ts";
import {
	type ContextPatchReceipt,
	OrchestrationContextStore,
	OrchestrationContextStoreError,
} from "./context-store.ts";

const DEFAULT_MAX_TURNS_PER_AGENT = 12;
const DEFAULT_MAX_TOTAL_TURNS = 64;
const TRANSFER_TOOL_PREFIX = "transfer_to_";
const UNIFIED_HANDOFF_TOOL = "handoff";

export interface SwarmMessage {
	readonly role: "user" | "assistant" | "tool";
	readonly agentId?: string;
	readonly content: string;
	readonly toolName?: string;
}

export interface SwarmPendingToolCall {
	readonly id?: string;
	readonly name: string;
	readonly arguments: Record<string, unknown>;
}

export interface SwarmAgentTurnInput {
	readonly agent: SwarmAgent;
	readonly messages: readonly SwarmMessage[];
	readonly contextVariables: ContextVariables;
	readonly contextRevision: number;
	readonly handoffTools: readonly SwarmHandoffToolSpec[];
	readonly handoffDepth: number;
	readonly signal?: AbortSignal;
}

export interface SwarmAgentTurnOutput {
	readonly text?: string;
	readonly toolCalls?: readonly SwarmPendingToolCall[];
	readonly stopReason?: "stop" | "tool_use" | "error";
	readonly error?: string;
}

export interface SwarmToolExecutionInput {
	readonly agent: SwarmAgent;
	readonly toolName: string;
	readonly args: Record<string, unknown>;
	readonly contextStore: OrchestrationContextStore;
	readonly signal?: AbortSignal;
}

export interface SwarmRunOptions {
	readonly agents: Readonly<Record<string, SwarmAgent>>;
	readonly entryAgentId: string;
	readonly input: string;
	readonly contextStore?: OrchestrationContextStore;
	readonly maxHandoffs?: number;
	readonly maxTurnsPerAgent?: number;
	readonly maxTotalTurns?: number;
	readonly signal?: AbortSignal;
	readonly now?: () => string;
	readonly runAgentTurn: (input: SwarmAgentTurnInput) => Promise<SwarmAgentTurnOutput>;
	readonly executeTool?: (input: SwarmToolExecutionInput) => Promise<SwarmToolResult>;
	readonly onHandoff?: (record: SwarmHandoffRecord) => void | Promise<void>;
}

export interface SwarmRunResult {
	readonly finalAgentId: string;
	readonly finalText: string;
	readonly handoffCount: number;
	readonly handoffs: readonly SwarmHandoffRecord[];
	readonly contextSnapshot: SwarmContextSnapshot;
	readonly aborted?: boolean;
	readonly error?: { readonly code: string; readonly message: string };
}

export interface ParsedHandoffCall {
	readonly target: string;
	readonly reason: string;
	readonly contextPatch?: SwarmContextPatch;
}

function sanitizeToolSuffix(id: string): string {
	return id
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_]+/g, "_")
		.replace(/^_+|_+$/g, "");
}

/** Generate typed `transfer_to_<role>` and unified `handoff` tool specs strictly from `agent.allowedHandoffs`. */
export function buildHandoffTools(agent: SwarmAgent): SwarmHandoffToolSpec[] {
	const allowed = [...new Set(agent.allowedHandoffs)];
	if (allowed.length === 0) return [];
	const specs: SwarmHandoffToolSpec[] = [];
	const usedNames = new Set<string>([UNIFIED_HANDOFF_TOOL]);
	const patchProp = {
		type: "object",
		description: "Optional JSON patch applied atomically to shared context (null deletes key).",
	};
	for (const targetId of allowed) {
		const candidate = `${TRANSFER_TOOL_PREFIX}${sanitizeToolSuffix(targetId)}`;
		if (candidate === TRANSFER_TOOL_PREFIX || usedNames.has(candidate)) continue;
		usedNames.add(candidate);
		specs.push({
			name: candidate,
			description: `Transfer control directly to '${targetId}'.`,
			kind: "transfer",
			targetAgentId: targetId,
			parameters: {
				type: "object",
				additionalProperties: false,
				properties: { reason: { type: "string", description: "Reason for transfer." }, contextPatch: patchProp },
			},
		});
	}
	specs.push({
		name: UNIFIED_HANDOFF_TOOL,
		description: "Transfer control directly to an allowed target agent with optional context updates.",
		kind: "handoff",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["target"],
			properties: {
				target: { type: "string", enum: allowed, description: "Allowed destination agent id." },
				reason: { type: "string", description: "Reason for transfer." },
				contextPatch: patchProp,
			},
		},
	});
	return specs;
}

/** Resolve whether a pending tool call is a built-in handoff tool and parse its payload. */
export function parseHandoffToolCall(
	handoffTools: readonly SwarmHandoffToolSpec[],
	toolName: string,
	args: Record<string, unknown>,
): ParsedHandoffCall | { error: string } | undefined {
	const spec = handoffTools.find((entry) => entry.name === toolName);
	if (!spec) return undefined;
	const reason =
		typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : `Transferred via ${toolName}`;
	let contextPatch: SwarmContextPatch | undefined;
	if (args.contextPatch !== undefined) {
		if (!isPlainRecord(args.contextPatch))
			return { error: `Tool '${toolName}' contextPatch must be a plain object.` };
		contextPatch = args.contextPatch as SwarmContextPatch;
	}
	if (spec.kind === "transfer") {
		if (!spec.targetAgentId) return { error: `Transfer tool '${toolName}' is missing its target agent.` };
		return { target: spec.targetAgentId, reason, ...(contextPatch ? { contextPatch } : {}) };
	}
	if (typeof args.target !== "string" || !args.target.trim()) {
		return { error: `Tool '${UNIFIED_HANDOFF_TOOL}' requires a non-empty target string.` };
	}
	return { target: args.target.trim(), reason, ...(contextPatch ? { contextPatch } : {}) };
}

/** Direct agent-to-agent Swarm execution engine. */
export class SwarmHandoffLoop {
	buildHandoffTools(agent: SwarmAgent): SwarmHandoffToolSpec[] {
		return buildHandoffTools(agent);
	}

	/** Execute the Swarm loop, yielding structured `SwarmEvent`s and returning `SwarmRunResult`. */
	async *runAndStream(options: SwarmRunOptions): AsyncGenerator<SwarmEvent, SwarmRunResult, void> {
		const now = options.now ?? (() => new Date().toISOString());
		const contextStore = options.contextStore ?? new OrchestrationContextStore();
		const maxHandoffs = options.maxHandoffs ?? DEFAULT_SWARM_MAX_HANDOFFS;
		const defaultMaxTurnsPerAgent = options.maxTurnsPerAgent ?? DEFAULT_MAX_TURNS_PER_AGENT;
		const maxTotalTurns = options.maxTotalTurns ?? DEFAULT_MAX_TOTAL_TURNS;
		const handoffs: SwarmHandoffRecord[] = [];

		const { signal } = options;
		const turns = new Map<string, number>();
		let totalTurns = 0;
		let cursor = contextStore.cursor;
		let lastText = "";
		let activeAgent = Object.hasOwn(options.agents, options.entryAgentId)
			? options.agents[options.entryAgentId]
			: undefined;
		const messages: SwarmMessage[] = [{ role: "user", content: options.input }];

		function* fail(code: string, message: string): Generator<SwarmEvent, SwarmRunResult, void> {
			const agentId = activeAgent?.id;
			const contextSnapshot = contextStore.snapshot();
			yield { type: "error", ...(agentId ? { agentId } : {}), code, message, timestamp: now() };
			return {
				finalAgentId: agentId ?? options.entryAgentId,
				finalText: lastText,
				handoffCount: handoffs.length,
				handoffs,
				contextSnapshot,
				...(code === "aborted" ? { aborted: true } : {}),
				error: { code, message },
			};
		}

		const stale = () => fail("context_changed", "Shared context changed while this Swarm run was pending.");

		function turnLimit(agent: SwarmAgent) {
			if (!isNonNegativeSafeInteger(maxTotalTurns) || totalTurns >= maxTotalTurns)
				return fail("max_total_turns", `Swarm exceeded max total turns (${maxTotalTurns}).`);
			const limit = agent.maxTurns ?? defaultMaxTurnsPerAgent;
			if (!isNonNegativeSafeInteger(limit) || (turns.get(agent.id) ?? 0) >= limit)
				return fail("max_agent_turns", `Agent '${agent.id}' exceeded max turns (${limit}).`);
			return undefined;
		}

		async function waitForStep<T>(pending: Promise<T>): Promise<T | undefined> {
			try {
				return await raceAbort(pending, signal);
			} catch (error) {
				if (!signal?.aborted) throw error;
				return undefined;
			}
		}

		if (!activeAgent)
			return yield* fail(
				"missing_entry_agent",
				`Entry agent '${options.entryAgentId}' does not exist in Swarm agents.`,
			);
		if (!signal?.aborted) {
			yield {
				type: "start",
				entryAgentId: activeAgent.id,
				contextRevision: contextStore.getRevision(),
				timestamp: now(),
			};
			if (!signal?.aborted)
				yield { type: "agent_switch", toAgentId: activeAgent.id, handoffDepth: 0, timestamp: now() };
		}

		run: while (!signal?.aborted) {
			if (cursor !== contextStore.cursor) return yield* stale();
			const limit = turnLimit(activeAgent);
			if (limit) return yield* limit;
			totalTurns += 1;
			turns.set(activeAgent.id, (turns.get(activeAgent.id) ?? 0) + 1);
			const handoffTools = this.buildHandoffTools(activeAgent);
			const turn = await waitForStep(
				options.runAgentTurn({
					agent: activeAgent,
					messages,
					contextVariables: contextStore.getAll(),
					contextRevision: contextStore.getRevision(),
					handoffTools,
					handoffDepth: handoffs.length,
					signal,
				}),
			);
			if (!turn || signal?.aborted) break;
			if (cursor !== contextStore.cursor) return yield* stale();
			if (turn.text) {
				lastText = turn.text;
				messages.push({ role: "assistant", agentId: activeAgent.id, content: turn.text });
			}
			if (turn.stopReason === "error") {
				const message = turn.error ?? `Agent '${activeAgent.id}' failed without an error message.`;
				return yield* fail("agent_turn_error", message);
			}

			const toolCalls = turn.toolCalls ?? [];
			if (toolCalls.length === 0) {
				const contextSnapshot = contextStore.snapshot();
				yield {
					type: "complete",
					finalAgentId: activeAgent.id,
					finalText: lastText,
					handoffCount: handoffs.length,
					contextRevision: contextSnapshot.revision,
					timestamp: now(),
				};
				return {
					finalAgentId: activeAgent.id,
					finalText: lastText,
					handoffCount: handoffs.length,
					handoffs,
					contextSnapshot,
				};
			}

			for (const call of toolCalls) {
				if (signal?.aborted) break run;
				if (cursor !== contextStore.cursor) return yield* stale();
				const parsedHandoff = parseHandoffToolCall(handoffTools, call.name, call.arguments);
				let toolResult: SwarmToolResult;
				if (parsedHandoff !== undefined) {
					if ("error" in parsedHandoff) {
						yield {
							type: "error",
							agentId: activeAgent.id,
							code: "invalid_handoff_args",
							message: parsedHandoff.error,
							timestamp: now(),
						};
						messages.push({
							role: "tool",
							agentId: activeAgent.id,
							toolName: call.name,
							content: parsedHandoff.error,
						});
						continue;
					}
					toolResult = {
						value: `Requested handoff to '${parsedHandoff.target}': ${parsedHandoff.reason}`,
						handoffTo: parsedHandoff.target,
						handoffReason: parsedHandoff.reason,
						...(parsedHandoff.contextPatch ? { contextPatch: parsedHandoff.contextPatch } : {}),
					};
				} else if (options.executeTool) {
					const result = await waitForStep(
						options.executeTool({
							agent: activeAgent,
							toolName: call.name,
							args: call.arguments,
							contextStore,
							signal,
						}),
					);
					if (!result || signal?.aborted) break run;
					if (cursor !== contextStore.cursor) return yield* stale();
					toolResult = result;
				} else {
					const message = `No executor configured for tool '${call.name}'.`;
					yield { type: "error", agentId: activeAgent.id, code: "unknown_tool", message, timestamp: now() };
					messages.push({ role: "tool", agentId: activeAgent.id, toolName: call.name, content: message });
					continue;
				}

				const targetId = toolResult.handoffTo;
				if (targetId !== undefined) {
					if (!activeAgent.allowedHandoffs.includes(targetId))
						return yield* fail(
							"handoff_denied",
							`Agent '${activeAgent.id}' is not allowed to hand off to '${targetId}'.`,
						);
					if (!Object.hasOwn(options.agents, targetId))
						return yield* fail(
							"missing_handoff_target",
							`Handoff target '${targetId}' does not exist in Swarm agents.`,
						);
					if (!isNonNegativeSafeInteger(maxHandoffs) || handoffs.length >= maxHandoffs)
						return yield* fail(
							"max_handoffs",
							`Swarm reached maxHandoffs (${maxHandoffs}) before transferring to '${targetId}'.`,
						);
					const targetLimit = turnLimit(options.agents[targetId]!);
					if (targetLimit) return yield* targetLimit;
				}

				// Commit the admitted transfer and patch together before a consumer can pause the stream.
				const actor = activeAgent.id;
				let receipt: ContextPatchReceipt | undefined;
				if (toolResult.contextPatch !== undefined || targetId !== undefined) {
					try {
						receipt = contextStore.commitStep(actor, toolResult.contextPatch, targetId !== undefined);
						cursor = contextStore.cursor;
					} catch (error) {
						const message = error instanceof OrchestrationContextStoreError ? error.message : String(error);
						return yield* fail("context_patch_rejected", message);
					}
				}
				let record: SwarmHandoffRecord | undefined;
				if (targetId !== undefined) {
					record = {
						seq: cursor.lastSeq!,
						fromAgentId: actor,
						toAgentId: targetId,
						reason: toolResult.handoffReason ?? `Transferred from '${actor}' to '${targetId}'.`,
						contextRevision: contextStore.getRevision(),
						patchedKeys: receipt ? [...receipt.patchedKeys, ...receipt.deletedKeys] : [],
						timestamp: now(),
					};
					handoffs.push(record);
					activeAgent = options.agents[targetId]!;
					if (options.onHandoff) await waitForStep(Promise.resolve(options.onHandoff(record)));
				}
				if (receipt) {
					yield {
						type: "context_patch",
						actor,
						seq: receipt.seq,
						revision: receipt.revision,
						patchedKeys: receipt.patchedKeys,
						deletedKeys: receipt.deletedKeys,
						timestamp: now(),
					};
				}
				yield {
					type: "tool_result",
					agentId: actor,
					toolName: call.name,
					value: toolResult.value,
					...(targetId !== undefined ? { handoffTo: targetId } : {}),
					timestamp: now(),
				};
				messages.push({ role: "tool", agentId: actor, toolName: call.name, content: toolResult.value });
				if (record) {
					messages.push({
						role: "user",
						content: `[Handoff from ${actor} to ${activeAgent.id}] ${record.reason}`,
					});
					yield { type: "handoff", record, handoffDepth: handoffs.length };
					if (signal?.aborted) break run;
					if (cursor !== contextStore.cursor) return yield* stale();
					yield {
						type: "agent_switch",
						fromAgentId: actor,
						toAgentId: activeAgent.id,
						handoffDepth: handoffs.length,
						timestamp: now(),
					};
					break;
				}
			}
		}
		return yield* fail("aborted", "Swarm execution aborted by caller signal.");
	}

	/** Drain `runAndStream` and return the final result alongside all captured events. */
	async run(options: SwarmRunOptions): Promise<SwarmRunResult & { readonly events: readonly SwarmEvent[] }> {
		const events: SwarmEvent[] = [];
		const iterator = this.runAndStream(options);
		while (true) {
			const step = await iterator.next();
			if (step.done) return { ...step.value, events };
			events.push(step.value);
		}
	}
}
