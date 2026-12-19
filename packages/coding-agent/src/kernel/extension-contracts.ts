/** Pure L0 extension, tool-definition, memory-provider, and audit contracts for lower layers. */

import type { Static, TSchema } from "typebox";
import type { AgentMessage, AgentTool, AgentToolResult, AgentToolUpdateCallback } from "./types.ts";

export interface ContextUsageContract {
	/** Estimated context tokens, or null if unknown (e.g. right after compaction, before next LLM response). */
	tokens: number | null;
	contextWindow: number;
	/** Context usage as percentage of context window, or null if tokens is unknown. */
	percent: number | null;
}

/** Minimal continuous-chat audit shape shared between `core/memory` and `core/extensions/builtin.ts`. */
export type ContinuousChatAuditContract =
	| { turn: undefined; blockedReason?: string }
	| { turn: { turnId: number; frame: AgentMessage[]; start: { entryId: string } | { unresolved: string } } };

/** Pure L0 structural contract for `ToolDefinition` (from `core/extensions/types.ts`). `execute` uses method syntax so callers remain bivariantly compatible with `ExtensionContext` without widening to `any` or importing L3 extension types into L0/L2A. */
export interface ToolDefinitionContract<TParams extends TSchema = TSchema, TDetails = unknown, TContext = unknown> {
	name: string;
	label: string;
	description: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	parameters: TParams;
	renderShell?: "default" | "self";
	prepareArguments?: (args: unknown) => Static<TParams>;
	sessionIdentity?: readonly string[];
	readOnly?: boolean;
	neverDefer?: boolean;
	executionMode?: AgentTool["executionMode"];
	foregroundWait?(args: Static<TParams>): boolean;
	repositoryEffect?: "none" | "observe" | "typed_paths";
	mutationTarget?(args: Static<TParams>): string | undefined;
	execute(
		toolCallId: string,
		params: Static<TParams>,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
		ctx: TContext,
	): Promise<AgentToolResult<TDetails>>;
}

export type MemoryProviderEgressContract = "local" | "external";

export interface MemoryCapabilitiesContract {
	surfaces: ("context" | "routing" | "tooling" | "parametric")[];
}

export interface MemoryPromptBudgetContract {
	enabled?: boolean;
	maxChars?: number;
	maxTokens?: number;
	compact?: boolean;
}

export interface MemoryLifecycleContextContract {
	readsOwnerMemory: boolean;
	ownsMemoryWrites: boolean;
	ownsHistory: boolean;
	agentDir: string;
	cwd: string;
	isChildSession: boolean;
}

/** Pure L0 structural contract for `MemoryProvider` (from `core/extensions/types.ts`). */
export interface MemoryProviderContract<
	TContext extends MemoryLifecycleContextContract = MemoryLifecycleContextContract,
	TTool extends ToolDefinitionContract = ToolDefinitionContract,
> {
	readonly name: string;
	readonly egress?: MemoryProviderEgressContract;
	isAvailable(): boolean | Promise<boolean>;
	getCapabilities(): MemoryCapabilitiesContract;
	initialize(sessionId: string, ctx: TContext): Promise<void>;
	shutdown(): Promise<void>;
	systemPromptBlock?(budget?: MemoryPromptBudgetContract): string;
	systemPromptBlockKey?(): string;
	prefetch?(query: string): Promise<string>;
	syncTurn?(user: string, assistant: string): Promise<void>;
	onPreCompress?(): Promise<string>;
	onSessionEnd?(): Promise<void>;
	getToolDefinitions?(): TTool[];
	getContextMarkers?(): string[];
	onSystemPromptBlockFrozen?(renderedBlock: string): void;
}
