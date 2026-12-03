import type { TSchema } from "typebox";
import type { AgentTool } from "../../kernel/index.ts";
import { pureWireMetadata } from "../../kernel/provider-tool-projection.ts";
import { nativeParallelDispatchMetadata } from "../codemode/receipt.ts";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";

/** Wrap a ToolDefinition into an AgentTool for the core runtime. */
export function wrapToolDefinition<TParameters extends TSchema, TDetails = unknown>(
	definition: ToolDefinition<TParameters, TDetails>,
	ctxFactory?: () => ExtensionContext,
): AgentTool<TParameters, TDetails> {
	return {
		...pureWireMetadata(definition),
		...nativeParallelDispatchMetadata(definition),
		name: definition.name,
		label: definition.label,
		description: definition.description,
		providerDescription: definition.promptSnippet,
		parameters: definition.parameters,
		prepareArguments: definition.prepareArguments,
		backgroundArguments: definition.backgroundArguments?.bind(definition),
		sessionIdentity: definition.sessionIdentity,
		failureRecovery: definition.failureRecovery,
		bindInvocation: definition.bindInvocation?.bind(definition),
		executionMode: definition.executionMode,
		...(definition.readOnly !== undefined ? { readOnly: definition.readOnly } : {}),
		...(definition.neverDefer === true ? { neverDefer: true } : {}),
		mutationTarget: definition.mutationTarget?.bind(definition),
		execute: (toolCallId, params, signal, onUpdate) =>
			definition.execute(toolCallId, params, signal, onUpdate, ctxFactory?.() as ExtensionContext),
	};
}

/** Wrap multiple ToolDefinitions into AgentTools for the core runtime. */
export function wrapToolDefinitions(
	definitions: ToolDefinition<any, any>[],
	ctxFactory?: () => ExtensionContext,
): AgentTool<any>[] {
	return definitions.map((definition) => wrapToolDefinition(definition, ctxFactory));
}

/**
 * Synthesize a minimal ToolDefinition from an AgentTool.
 *
 * This keeps AgentSession's internal registry definition-first even when a caller
 * provides plain AgentTool overrides that do not include prompt metadata or renderers.
 */
export function createToolDefinitionFromAgentTool<TParameters extends TSchema, TDetails>(
	tool: AgentTool<TParameters, TDetails>,
): ToolDefinition<TParameters, TDetails> {
	return {
		...pureWireMetadata(tool),
		...nativeParallelDispatchMetadata(tool),
		name: tool.name,
		label: tool.label,
		description: tool.description,
		promptSnippet: tool.providerDescription,
		parameters: tool.parameters,
		prepareArguments: tool.prepareArguments,
		backgroundArguments: tool.backgroundArguments?.bind(tool),
		sessionIdentity: tool.sessionIdentity,
		failureRecovery: tool.failureRecovery,
		bindInvocation: tool.bindInvocation?.bind(tool),
		executionMode: tool.executionMode,
		...(tool.readOnly !== undefined ? { readOnly: tool.readOnly } : {}),
		...(tool.neverDefer === true ? { neverDefer: true } : {}),
		mutationTarget: tool.mutationTarget?.bind(tool),
		execute: async (toolCallId, params, signal, onUpdate) => tool.execute(toolCallId, params, signal, onUpdate),
	};
}
