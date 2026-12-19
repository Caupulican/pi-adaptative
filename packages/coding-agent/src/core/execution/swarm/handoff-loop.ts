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
import { OrchestrationContextStore, OrchestrationContextStoreError } from "./context-store.ts";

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function failResult(
	finalAgentId: string,
	finalText: string,
	handoffs: readonly SwarmHandoffRecord[],
	contextStore: OrchestrationContextStore,
	code: string,
	message: string,
	aborted?: boolean,
): SwarmRunResult {
	return {
		finalAgentId,
		finalText,
		handoffCount: handoffs.length,
		handoffs,
		contextSnapshot: contextStore.snapshot(),
		...(aborted ? { aborted: true } : {}),
		error: { code, message },
	};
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
		if (!isPlainObject(args.contextPatch))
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

		if (!Object.hasOwn(options.agents, options.entryAgentId)) {
			const message = `Entry agent '${options.entryAgentId}' does not exist in Swarm agents.`;
			yield { type: "error", code: "missing_entry_agent", message, timestamp: now() };
			return failResult(options.entryAgentId, "", handoffs, contextStore, "missing_entry_agent", message);
		}

		let activeAgent = options.agents[options.entryAgentId]!;
		let handoffDepth = 0;
		let totalTurns = 0;
		let agentTurns = 0;
		let seq = 0;
		let lastText = "";
		const messages: SwarmMessage[] = [{ role: "user", content: options.input }];

		yield {
			type: "start",
			entryAgentId: activeAgent.id,
			contextRevision: contextStore.getRevision(),
			timestamp: now(),
		};
		yield { type: "agent_switch", toAgentId: activeAgent.id, handoffDepth, timestamp: now() };

		while (true) {
			if (options.signal?.aborted) {
				const message = "Swarm execution aborted by caller signal.";
				yield { type: "error", agentId: activeAgent.id, code: "aborted", message, timestamp: now() };
				return failResult(activeAgent.id, lastText, handoffs, contextStore, "aborted", message, true);
			}
			const perAgentLimit = activeAgent.maxTurns ?? defaultMaxTurnsPerAgent;
			if (totalTurns >= maxTotalTurns || agentTurns >= perAgentLimit) {
				const code = totalTurns >= maxTotalTurns ? "max_total_turns" : "max_agent_turns";
				const message =
					code === "max_total_turns"
						? `Swarm exceeded max total turns (${maxTotalTurns}).`
						: `Agent '${activeAgent.id}' exceeded max turns (${perAgentLimit}).`;
				yield { type: "error", agentId: activeAgent.id, code, message, timestamp: now() };
				return failResult(activeAgent.id, lastText, handoffs, contextStore, code, message);
			}

			totalTurns += 1;
			agentTurns += 1;
			const handoffTools = this.buildHandoffTools(activeAgent);
			const turn = await options.runAgentTurn({
				agent: activeAgent,
				messages,
				contextVariables: contextStore.getAll(),
				contextRevision: contextStore.getRevision(),
				handoffTools,
				handoffDepth,
				signal: options.signal,
			});
			if (turn.text) {
				lastText = turn.text;
				messages.push({ role: "assistant", agentId: activeAgent.id, content: turn.text });
			}
			if (turn.stopReason === "error") {
				const message = turn.error ?? `Agent '${activeAgent.id}' failed without an error message.`;
				yield { type: "error", agentId: activeAgent.id, code: "agent_turn_error", message, timestamp: now() };
				return failResult(activeAgent.id, lastText, handoffs, contextStore, "agent_turn_error", message);
			}

			const toolCalls = turn.toolCalls ?? [];
			if (toolCalls.length === 0) {
				yield {
					type: "complete",
					finalAgentId: activeAgent.id,
					finalText: lastText,
					handoffCount: handoffs.length,
					contextRevision: contextStore.getRevision(),
					timestamp: now(),
				};
				return {
					finalAgentId: activeAgent.id,
					finalText: lastText,
					handoffCount: handoffs.length,
					handoffs,
					contextSnapshot: contextStore.snapshot(),
				};
			}

			let nextHandoff: { target: string; reason: string; patchedKeys: readonly string[] } | undefined;
			for (const call of toolCalls) {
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
					toolResult = await options.executeTool({
						agent: activeAgent,
						toolName: call.name,
						args: call.arguments,
						contextStore,
						signal: options.signal,
					});
				} else {
					const message = `No executor configured for tool '${call.name}'.`;
					yield { type: "error", agentId: activeAgent.id, code: "unknown_tool", message, timestamp: now() };
					messages.push({ role: "tool", agentId: activeAgent.id, toolName: call.name, content: message });
					continue;
				}

				let patchedKeys: readonly string[] = [];
				if (toolResult.contextPatch) {
					try {
						const receipt = contextStore.applyPatch(toolResult.contextPatch, activeAgent.id, ++seq);
						patchedKeys = [...receipt.patchedKeys, ...receipt.deletedKeys];
						yield {
							type: "context_patch",
							actor: receipt.actor,
							seq: receipt.seq,
							revision: receipt.revision,
							patchedKeys: receipt.patchedKeys,
							deletedKeys: receipt.deletedKeys,
							timestamp: now(),
						};
					} catch (error) {
						const message = error instanceof OrchestrationContextStoreError ? error.message : String(error);
						yield {
							type: "error",
							agentId: activeAgent.id,
							code: "context_patch_rejected",
							message,
							timestamp: now(),
						};
						return failResult(
							activeAgent.id,
							lastText,
							handoffs,
							contextStore,
							"context_patch_rejected",
							message,
						);
					}
				}

				yield {
					type: "tool_result",
					agentId: activeAgent.id,
					toolName: call.name,
					value: toolResult.value,
					...(toolResult.handoffTo !== undefined ? { handoffTo: toolResult.handoffTo } : {}),
					timestamp: now(),
				};
				messages.push({ role: "tool", agentId: activeAgent.id, toolName: call.name, content: toolResult.value });

				if (toolResult.handoffTo !== undefined) {
					const targetId = toolResult.handoffTo;
					const allowed = activeAgent.allowedHandoffs.includes(targetId);
					if (!allowed || !Object.hasOwn(options.agents, targetId)) {
						const code = allowed ? "missing_handoff_target" : "handoff_denied";
						const message =
							code === "handoff_denied"
								? `Agent '${activeAgent.id}' is not allowed to hand off to '${targetId}'.`
								: `Handoff target '${targetId}' does not exist in Swarm agents.`;
						yield { type: "error", agentId: activeAgent.id, code, message, timestamp: now() };
						return failResult(activeAgent.id, lastText, handoffs, contextStore, code, message);
					}
					if (handoffDepth >= maxHandoffs) {
						const message = `Swarm reached maxHandoffs (${maxHandoffs}) before transferring to '${targetId}'.`;
						yield { type: "error", agentId: activeAgent.id, code: "max_handoffs", message, timestamp: now() };
						return failResult(activeAgent.id, lastText, handoffs, contextStore, "max_handoffs", message);
					}
					nextHandoff = {
						target: targetId,
						reason: toolResult.handoffReason ?? `Transferred from '${activeAgent.id}' to '${targetId}'.`,
						patchedKeys,
					};
					break;
				}
			}

			if (nextHandoff) {
				const fromAgentId = activeAgent.id;
				handoffDepth += 1;
				const record: SwarmHandoffRecord = {
					seq: ++seq,
					fromAgentId,
					toAgentId: nextHandoff.target,
					reason: nextHandoff.reason,
					contextRevision: contextStore.getRevision(),
					patchedKeys: nextHandoff.patchedKeys,
					timestamp: now(),
				};
				handoffs.push(record);
				await options.onHandoff?.(record);
				activeAgent = options.agents[nextHandoff.target]!;
				agentTurns = 0;
				messages.push({
					role: "user",
					content: `[Handoff from ${fromAgentId} to ${activeAgent.id}] ${record.reason}`,
				});
				yield { type: "handoff", record, handoffDepth };
				yield { type: "agent_switch", fromAgentId, toAgentId: activeAgent.id, handoffDepth, timestamp: now() };
			}
		}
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
