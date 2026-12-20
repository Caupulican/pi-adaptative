/**
 * Pure Layer 0 contracts for Swarm agent handoffs, bounded shared context variables,
 * structured handoff stream events, and declarative orchestrator profiles (v2).
 * Imports nothing from `core/` so every layer shares one contract vocabulary.
 */

import type { ThinkingLevel } from "./types.ts";

/** Hard UTF-8 byte cap for serialized shared Swarm context variables (64 KiB). */
export const SWARM_CONTEXT_MAX_BYTES = 64 * 1024;
/** Current schema version for declarative orchestrator profile documents. */
export const ORCHESTRATOR_PROFILE_V2_SCHEMA_VERSION = 2 as const;
export const ORCHESTRATOR_PROFILE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
/** Default maximum number of direct agent-to-agent handoffs per Swarm run. */
export const DEFAULT_SWARM_MAX_HANDOFFS = 12;
/** Maximum nesting depth allowed when validating Swarm JSON values. */
export const SWARM_JSON_MAX_DEPTH = 32;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue };

/** Shared key-value state carried across Swarm agent handoffs (JSON-serializable only). */
export type ContextVariables = Record<string, JsonValue>;
/** Patch applied atomically to Swarm context variables; `null` deletes the named key. */
export type SwarmContextPatch = Record<string, JsonValue | null>;

/** Role vocabulary aligned with orchestration worker roles without importing `core/`. */
export type SwarmWorkerRole =
	| "orchestrator"
	| "planner"
	| "explorer"
	| "implementer"
	| "operator"
	| "verifier"
	| "database";

export interface SwarmModelCandidate {
	readonly provider: string;
	readonly modelId: string;
	readonly thinkingLevel: ThinkingLevel;
}

export interface SwarmModelPolicy {
	readonly mode: "fixed" | "ordered-fallback";
	readonly candidates: readonly SwarmModelCandidate[];
}

/** Lightweight tool declaration generated for direct Swarm agent handoffs. */
export interface SwarmHandoffToolSpec {
	readonly name: string;
	readonly description: string;
	readonly kind: "transfer" | "handoff";
	readonly targetAgentId?: string;
	readonly parameters: Record<string, unknown>;
}

/** Runtime Swarm agent definition participating in direct handoff execution. */
export interface SwarmAgent {
	readonly id: string;
	readonly role: SwarmWorkerRole;
	readonly description?: string;
	readonly instructions: string;
	readonly allowedHandoffs: readonly string[];
	readonly modelPolicy: SwarmModelPolicy;
	readonly readOnly?: boolean;
	readonly maxTurns?: number;
}

/** Result returned by a Swarm tool invocation, optionally patching context or transferring control. */
export interface SwarmToolResult {
	readonly value: string;
	readonly handoffTo?: string;
	readonly contextPatch?: SwarmContextPatch;
	readonly handoffReason?: string;
}

/** Durable audit record emitted whenever one Swarm agent transfers control directly to another. */
export interface SwarmHandoffRecord {
	readonly seq: number;
	readonly fromAgentId: string;
	readonly toAgentId: string;
	readonly reason: string;
	readonly contextRevision: number;
	readonly patchedKeys: readonly string[];
	readonly timestamp: string;
}

/** Crash-safe snapshot of `OrchestrationContextStore` state. */
export interface SwarmContextSnapshot {
	readonly revision: number;
	readonly variables: ContextVariables;
	readonly lastActor?: string;
	readonly lastSeq?: number;
}

/** Structured events yielded by `SwarmHandoffLoop.runAndStream`. */
export type SwarmEvent =
	| {
			readonly type: "start";
			readonly entryAgentId: string;
			readonly contextRevision: number;
			readonly timestamp: string;
	  }
	| {
			readonly type: "agent_switch";
			readonly fromAgentId?: string;
			readonly toAgentId: string;
			readonly handoffDepth: number;
			readonly timestamp: string;
	  }
	| { readonly type: "handoff"; readonly record: SwarmHandoffRecord; readonly handoffDepth: number }
	| {
			readonly type: "context_patch";
			readonly actor: string;
			readonly seq: number;
			readonly revision: number;
			readonly patchedKeys: readonly string[];
			readonly deletedKeys: readonly string[];
			readonly timestamp: string;
	  }
	| {
			readonly type: "tool_result";
			readonly agentId: string;
			readonly toolName: string;
			readonly value: string;
			readonly handoffTo?: string;
			readonly timestamp: string;
	  }
	| {
			readonly type: "complete";
			readonly finalAgentId: string;
			readonly finalText: string;
			readonly handoffCount: number;
			readonly contextRevision: number;
			readonly timestamp: string;
	  }
	| {
			readonly type: "error";
			readonly agentId?: string;
			readonly code: string;
			readonly message: string;
			readonly timestamp: string;
	  };

/** Declarative per-agent budget ceilings inside an orchestrator profile. */
export interface OrchestratorRiskBudget {
	readonly maxTokens?: number;
	readonly maxWallClockMs?: number;
	readonly maxCostUsd?: number;
	readonly maxAttempts?: number;
	readonly maxToolCalls?: number;
	readonly maxMeteredCostUsd?: number;
}

/** Sparse model-router overlay emitted by an orchestrator profile. */
export interface OrchestratorModelRouterOverlay {
	readonly enabled?: boolean;
	readonly selectionMode?: "manual" | "auto" | "hybrid";
	readonly poolPreference?: "subscription-first" | "balanced";
	readonly cheapModel?: string;
	readonly mediumModel?: string;
	readonly expensiveModel?: string;
	readonly cheapThinking?: ThinkingLevel;
	readonly mediumThinking?: ThinkingLevel;
	readonly expensiveThinking?: ThinkingLevel;
	readonly hmoePreset?: string;
	readonly hmoeTeamStrategy?: string;
	readonly hmoeIndependence?: string;
	readonly hmoeWeights?: Readonly<Record<string, number>>;
}

/** Sparse peer-advisor overlay emitted by an orchestrator profile. */
export interface OrchestratorAdvisorOverlay {
	readonly enabled?: boolean;
	readonly model?: string;
	readonly thinkingLevel?: ThinkingLevel;
	readonly planThinkingLevel?: ThinkingLevel;
	readonly timeoutMs?: number;
}

/** Declarative configuration for one named agent inside an `OrchestratorProfileV2`. */
export interface OrchestratorAgentConfig {
	readonly role: SwarmWorkerRole;
	readonly description: string;
	readonly instructions?: string;
	readonly modelPolicy: SwarmModelPolicy;
	readonly allowedHandoffs: readonly string[];
	readonly capabilities: readonly string[];
	readonly toolNames: readonly string[];
	readonly readOnly?: boolean;
	readonly shellReadOnly?: boolean;
	readonly requireIndependentProviderFrom?: readonly string[];
	readonly requireIndependentVerification?: boolean;
	readonly verificationAgentId?: string;
	readonly budget?: OrchestratorRiskBudget;
	readonly maxConcurrent?: number;
	readonly leaseTtlMs?: number;
	readonly maxTurns?: number;
}

export type OrchestratorProfileScope = "bundled" | "global" | "project";

/** Declarative multi-agent orchestrator profile (schema v2). */
export interface OrchestratorProfileV2 {
	readonly schemaVersion: typeof ORCHESTRATOR_PROFILE_V2_SCHEMA_VERSION;
	readonly profileId: string;
	readonly name: string;
	readonly description: string;
	readonly entryAgent: string;
	readonly maxHandoffs: number;
	readonly maxTurnsPerAgent?: number;
	readonly warmSpecialistLimit?: number;
	readonly modelRouter?: OrchestratorModelRouterOverlay;
	readonly advisor?: OrchestratorAdvisorOverlay;
	readonly agents: Readonly<Record<string, OrchestratorAgentConfig>>;
	readonly sourceScope?: OrchestratorProfileScope;
	readonly sourcePath?: string;
}
